//! Physical dormitory recovery, evaluated from a single frame. Fixed and
//! temporary beds share the same ordered room projection. The host applies
//! explicit rate overrides and integrates the resulting rates over time.
mod cache;
mod skills;
mod targets;
#[cfg(test)]
mod tests;

pub use skills::{Skills, compile, has_single, tired_mask};
pub use targets::Order;

use crate::catalog::Operator;
use crate::{EPS, Frame, Map, Room, Set, Value, World};
use skills::Effect;
pub(crate) use skills::wandering_medic;
use targets::Targets;

#[derive(Default, Clone, Debug)]
pub struct Recovery {
    automatic: Targets,
    cache: cache::Cache,
    table: Map<f64>,
    room_count: usize,
    pub unquantified: Set,
}

#[derive(Clone, Copy)]
struct Resident<'a> {
    op: &'a Operator,
    mood: f64,
    /// Slot in the physical projection, including unknown occupants.
    index: usize,
    /// Index of the first occurrence of a known operator. Duplicate entries
    /// count for room formulas but contribute to one rate per operator.
    slot: usize,
}

impl Resident<'_> {
    fn rate(&self, base: f64, central: &Central<'_>, b: Bonus) -> f64 {
        if self.op.dorm.exclusive {
            return 2.;
        }
        let control = if self.op.elite {
            central.elite.max(central.all)
        } else {
            central.all
        };
        base + control + b.all + b.single + b.own + b.fatigue
    }

    fn unfinished(&self) -> bool {
        self.mood < 24.0 - EPS
    }
}

#[derive(Default, Clone, Copy)]
struct Bonus {
    all: f64,
    single: f64,
    own: f64,
    fatigue: f64,
}

#[derive(Default)]
struct Central<'a> {
    all: f64,
    elite: f64,
    warnings: Vec<&'a str>,
}

impl<'a> Central<'a> {
    fn from_frame(f: &'a Frame, forecast: bool) -> Self {
        let mut result = Self::default();
        for id in &f.control {
            let Some(op) = f.op(id) else { continue };
            if f.mood(id) <= 0.0 || (!forecast && f.zero.contains(id)) {
                continue;
            }
            result.all = result.all.max(op.dorm.central_all);
            result.elite = result.elite.max(op.dorm.central_elite);
            result
                .warnings
                .extend(op.dorm.control_warnings.iter().map(String::as_str));
        }
        result
    }
}

struct Atmosphere<'a> {
    overrides: &'a Value,
    default_by_level: bool,
    schedule_value: Option<f64>,
}

impl<'a> Atmosphere<'a> {
    fn new(w: &'a World) -> Self {
        let assumptions = &w.schedule["assumptions"];
        let schedule_value = assumptions["dormAtmosphere"].as_f64();
        let default_by_level = assumptions["defaultsApplied"]
            .as_array()
            .map_or(schedule_value.is_none(), |keys| {
                keys.iter().any(|k| k == "dormAtmosphere")
            });
        Self {
            overrides: &w.options["atmosphereByRoom"],
            default_by_level,
            schedule_value,
        }
    }

    fn base(&self, room: &Room) -> (f64, bool) {
        let level = f64::from(room.level);
        let cap = level * 1000.0;
        let atmosphere = self.overrides[&room.id]
            .as_f64()
            .or(if self.default_by_level {
                Some(cap)
            } else {
                self.schedule_value
            });
        let value = atmosphere.unwrap_or(0.0).max(0.0).min(cap);
        (1.5 + level * 0.1 + value * 0.0004, atmosphere.is_some())
    }
}

fn lineup<'a>(f: &'a Frame, room: &Room, residents: &mut Vec<Resident<'a>>) {
    residents.clear();
    residents.reserve(room.operator_ids.len());
    for (index, id) in room.operator_ids.iter().enumerate() {
        let Some(op) = f.op(id) else { continue };
        let slot = residents
            .iter()
            .position(|r| r.op.char_id == op.char_id)
            .unwrap_or(residents.len());
        residents.push(Resident {
            op,
            mood: f.mood(&op.char_id),
            index,
            slot,
        });
    }
}

fn write_rate(table: &mut Map<f64>, id: &str, rate: f64) {
    if let Some(value) = table.get_mut(id) {
        *value = rate;
    } else {
        table.insert(id.to_owned(), rate);
    }
}

struct Dormitory<'a> {
    f: &'a Frame,
    room: &'a Room,
    residents: &'a [Resident<'a>],
    unfinished: usize,
    // Public recovery inputs may edit the presence list after building a frame.
    host: bool,
}

impl Dormitory<'_> {
    fn calculate(
        &self,
        w: &World,
        automatic: &mut Targets,
        requests: &Value,
        bonuses: &mut [Bonus],
    ) {
        for provider in self.residents {
            let target = if has_single(provider.op) {
                automatic.resolve(
                    self.room,
                    self.residents,
                    provider,
                    &w.recovery_order,
                    requests,
                )
            } else {
                None
            };
            self.apply_provider(provider, target, bonuses);
        }
    }

    /// All-room, single-target and fatigue recovery each use a maximum.
    /// Self modifiers add independently and may be negative.
    fn apply_provider(
        &self,
        provider: &Resident<'_>,
        target: Option<usize>,
        bonuses: &mut [Bonus],
    ) {
        let Self {
            f,
            room,
            residents,
            unfinished,
            host,
        } = *self;
        for &effect in &provider.op.dorm.effects {
            let all = match effect {
                Effect::Own(amount) => {
                    bonuses[provider.slot].own += amount;
                    continue;
                }
                Effect::PerRoommate => {
                    bonuses[provider.slot].own += 0.7 + 0.05 * (residents.len() - 1) as f64;
                    continue;
                }
                Effect::Single(amount, extra) => {
                    if let Some(i) = target {
                        let value = amount
                            + if extra.applies(residents[i].op) {
                                0.45
                            } else {
                                0.0
                            };
                        bonuses[i].single = bonuses[i].single.max(value);
                    }
                    continue;
                }
                Effect::SharedPool => {
                    // Fiammetta counts in the pool, but receives only
                    // her fixed rate. A single recipient changes category.
                    for r in residents.iter().filter(|r| r.unfinished()) {
                        let bonus = &mut bonuses[r.slot];
                        if unfinished > 1 {
                            bonus.all = bonus.all.max(0.8 / unfinished as f64);
                        } else if r.slot != provider.slot {
                            bonus.single = bonus.single.max(0.8);
                        }
                    }
                    continue;
                }
                Effect::Laios => {
                    for r in residents {
                        let value = if r.op.tag("dungeon") { 0.30 } else { 0.15 };
                        bonuses[r.slot].all = bonuses[r.slot].all.max(value);
                    }
                    continue;
                }
                Effect::All {
                    amount,
                    others_only,
                } => {
                    let siege_boost = provider.op.name == "推进之王"
                        && residents.iter().any(|r| r.op.dorm.boosts_siege);
                    for r in residents {
                        if others_only && r.slot == provider.slot {
                            continue;
                        }
                        let extra = siege_boost && r.op.identity("groupId", "glasgow");
                        let value = amount + if extra { 0.3 } else { 0.0 };
                        bonuses[r.slot].all = bonuses[r.slot].all.max(value);
                    }
                    continue;
                }
                Effect::Fatigue18 | Effect::Fatigue20 => {
                    let threshold = if matches!(effect, Effect::Fatigue18) {
                        18.0
                    } else {
                        20.0
                    };
                    for r in residents {
                        if r.mood <= threshold {
                            bonuses[r.slot].fatigue = 0.1;
                        }
                    }
                    // Perfumer's ordinary 0.15 comes from another slot.
                    if threshold == 20.0 {
                        continue;
                    }
                    0.15
                }
                Effect::WanderingMedics => 0.06 * cache::wandering(f, host) as f64,
                Effect::Sui => 0.06 * cache::sui(f, host) as f64,
                Effect::Power(base) => base + 0.05 * f.global.effective_power_stations.count,
                Effect::Recruitment { base, step } => {
                    base + step * f64::from((f.level("office") - 1).max(0))
                }
                Effect::Unfinished(base) => base + 0.01 * unfinished as f64,
                Effect::Level => 0.15 + 0.02 * f64::from(room.level),
                Effect::Resonance => {
                    0.2 + 0.01 * (f.global.silent_resonance.effective / 5.0).floor()
                }
            };
            for b in bonuses.iter_mut() {
                b.all = b.all.max(all);
            }
        }
    }
}

impl Recovery {
    /// The host retains this table, including its insertion order, between
    /// evaluations. Revisions come from the physical layout and are local to it.
    pub(crate) fn update_rates(&mut self, w: &World, f: &Frame, rates: &mut Map<f64>) {
        if self.room_count != f.dorms.len() {
            rates.clear();
            self.room_count = f.dorms.len();
        }
        if !self.cache.update(w, f, rates, &mut self.automatic) {
            self.fill_rates(w, f, rates);
        }
    }

    pub fn rates(&mut self, w: &World, f: &Frame) -> Map<f64> {
        let mut rates = std::mem::take(&mut self.table);
        self.fill_rates(w, f, &mut rates);
        self.table = rates;
        self.table.clone()
    }

    /// Full evaluation for standalone callers, explicit recipient requests
    /// and noncanonical frames such as temporarily duplicated transfers.
    pub fn fill_rates(&mut self, w: &World, f: &Frame, rates: &mut Map<f64>) {
        self.cache = Default::default();
        if self.room_count != f.dorms.len() {
            rates.clear();
            self.room_count = f.dorms.len();
        } else {
            rates.values_mut().for_each(|value| *value = 0.0);
        }
        let atmosphere = Atmosphere::new(w);
        let central = Central::from_frame(f, false);
        let requests = &w.options["recoveryTargetByProvider"];
        let mut residents = Vec::new();
        let mut bonuses = Vec::new();
        for room in &f.dorms {
            let mut diagnose = |msg: &str| {
                self.unquantified.insert(format!("{}: {msg}", room.id));
            };
            if room.level == 0 {
                diagnose("宿舍等级缺失");
                continue;
            }
            let (base, specified) = atmosphere.base(room);
            if !specified {
                diagnose("宿舍氛围未指定；当前仅计等级基础，不代表满氛围");
            }
            lineup(f, room, &mut residents);
            if residents.is_empty() {
                continue;
            }
            for warning in &central.warnings {
                diagnose(warning);
            }
            for provider in &residents {
                for warning in &provider.op.dorm.warnings {
                    diagnose(warning);
                }
            }
            bonuses.clear();
            bonuses.resize(residents.len(), Bonus::default());
            let dorm = Dormitory {
                f,
                room,
                residents: &residents,
                host: false,
                unfinished: residents.iter().filter(|r| r.unfinished()).count(),
            };
            dorm.calculate(w, &mut self.automatic, requests, &mut bonuses);
            for resident in &residents {
                let rate = resident.rate(base, &central, bonuses[resident.slot]);
                write_rate(rates, &resident.op.char_id, rate);
            }
        }
        self.automatic.prune(f);
    }

    /// Forecasts retain penalties and fixed rates. Do not advance the live
    /// target selection or assume positive skills will still be available.
    pub fn forecast(&self, w: &World, f: &Frame) -> Map<f64> {
        let mut rates = Map::default();
        if !Central::from_frame(f, true).warnings.is_empty() {
            return rates;
        }
        let atmosphere = Atmosphere::new(w);
        let mut residents = Vec::with_capacity(5);
        let mut penalties = Vec::with_capacity(5);
        for room in &f.dorms {
            let (base, specified) = atmosphere.base(room);
            if room.level == 0 || !specified {
                continue;
            }
            lineup(f, room, &mut residents);
            if residents.iter().any(|r| !r.op.dorm.warnings.is_empty()) {
                continue;
            }
            penalties.clear();
            penalties.resize(residents.len(), 0.0);
            for r in &residents {
                for &effect in &r.op.dorm.effects {
                    if let Effect::Own(value) = effect
                        && value <= 0.0
                    {
                        penalties[r.slot] += value;
                    }
                }
            }
            for r in &residents {
                let rate = if r.op.dorm.exclusive {
                    2.0
                } else {
                    base + penalties[r.slot]
                };
                write_rate(&mut rates, &r.op.char_id, rate);
            }
        }
        rates
    }
}
