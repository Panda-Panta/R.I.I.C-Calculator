//! Physical rate selection, one-sided evaluation at exact thresholds, and
//! the next morale event shared by scheduler wakes and simulation intervals.
use crate::{EPS, Frame, Map, Position, Rates, Value, World};
use rustc_hash::FxHashSet;

const SUI: u8 = 1;
const TIRED_18: u8 = 2;
const TIRED_20: u8 = 4;
const TOTTER: u8 = 8;
const LIMITS: [(f64, u8); 6] = [
    (4., TOTTER),
    (8., TOTTER),
    (12., SUI | TOTTER),
    (16., TOTTER),
    (18., TIRED_18),
    (20., TIRED_20 | TOTTER),
];

fn clock_mask(masks: Option<&Map<u8>>, id: &str) -> u8 {
    masks.map_or(u8::MAX, |m| m.get(id).copied().unwrap_or(0))
}

/// Exact simulation retains all skill boundaries even for unrelated workers.
/// Only the explicit screening mode narrows the boundary list.
pub fn thresholds(f: &Frame, id: &str) -> Vec<f64> {
    let masks = f.fast_screening.then(|| rate_masks(f));
    let mask = clock_mask(masks.as_ref(), id);
    LIMITS
        .iter()
        .filter_map(|&(m, bits)| (bits & mask != 0).then_some(m))
        .collect()
}

/// Only these operators can change a rate at an internal skill boundary.
/// A zero mask still observes physical empty/full transitions.
pub fn rate_masks(f: &Frame) -> Map<u8> {
    let mut masks = Map::default();
    for id in &f.control {
        if matches!(id.as_str(), "char_2023_ling" | "char_2015_dusk") {
            masks.insert(id.clone(), SUI);
        }
    }
    if f.rooms.iter().any(|r| {
        r.kind == "manufacture" && r.operator_ids.iter().any(|id| id == "char_4062_totter")
    }) {
        masks.insert("char_4062_totter".into(), TOTTER);
    }
    for room in &f.dorms {
        let mask = crate::dorm::tired_mask(f, room);
        if mask != 0 {
            for id in &room.operator_ids {
                *masks.entry(id.clone()).or_default() |= mask;
            }
        }
    }
    masks
}

/// Match the side and proximity bits of rateMoodBandMasked. Arriving at a
/// threshold and departing it are separate transitions, even on the same side.
#[inline]
pub fn rate_band(mask: u8, mood: f64) -> u16 {
    let mut bits = u16::from(mood > 0.) | (u16::from(mood >= 24. - EPS) << 1);
    if mask != 0 {
        const SIDE: [u16; 6] = [2048, 4096, 4, 8192, 8, 16];
        for (i, (limit, required)) in LIMITS.into_iter().enumerate() {
            if mask & required == 0 {
                continue;
            }
            if mood <= limit {
                bits |= SIDE[i];
            }
            if (mood - limit).abs() < EPS {
                bits |= 32 << i;
            }
        }
    }
    bits
}

/// Call only on the evaluation copy, after the first rate calculation.
/// Never nudge the physical state or an isolated recall forecast.
pub fn nudge_boundaries(f: &mut Frame, work: &Map<f64>, overrides: &Value) -> bool {
    let masks = rate_masks(f);
    nudge_boundaries_masked(f, work, overrides, &masks)
}

pub fn nudge_boundaries_masked(
    f: &mut Frame,
    work: &Map<f64>,
    overrides: &Value,
    masks: &Map<u8>,
) -> bool {
    let mut hit = false;
    for (id, &mask) in masks {
        let Some(m) = f.morale.get_mut(id) else {
            continue;
        };
        if !LIMITS
            .iter()
            .any(|&(limit, bits)| mask & bits != 0 && (*m - limit).abs() < EPS)
        {
            continue;
        }
        let resting = f.dorms.iter().any(|r| r.operator_ids.contains(id));
        let rate = overrides[id]
            .as_f64()
            .or_else(|| work.get(id).copied())
            .unwrap_or(0.);
        let direction = if resting {
            1.
        } else if rate == 0. {
            0.
        } else {
            -rate.signum()
        };
        *m += direction * EPS * 2.;
        hit = true;
    }
    hit
}

/// Positive derivatives recover morale. A bed has priority during transfers,
/// even when its rate is zero. Full or empty residents keep their nonzero
/// derivative for split endpoints and same-time scheduler decisions.
fn visit_derivatives<'a>(w: &'a World, rates: &Rates, mut visit: impl FnMut(&'a str, f64)) {
    let fia = w.config["fiammetta"]["operatorId"].as_str();
    let mut placed = FxHashSet::with_capacity_and_hasher(
        w.bed_slots.len() + w.positions.len(),
        Default::default(),
    );
    let mut place = |id: &'a str, resting: bool| {
        if id.is_empty() || !placed.insert(id) || !w.morale.contains_key(id) {
            return;
        }
        let rate = if !resting {
            -rates.work.get(id).copied().unwrap_or(0.)
        } else if fia == Some(id) {
            2.
        } else {
            rates.recovery.get(id).copied().unwrap_or(0.)
        };
        if rate != 0. {
            visit(id, rate);
        }
    };
    for bed in &w.bed_slots {
        if let Some(id) = w.beds.get(&bed.id).or_else(|| w.occupants.get(&bed.id)) {
            place(id, true);
        }
    }
    for p in &w.positions {
        if let Some(id) = w
            .occupants
            .get(&p.id)
            .or_else(|| if p.dormitory { w.beds.get(&p.id) } else { None })
        {
            place(id, p.dormitory);
        }
    }
}

pub fn derivatives(w: &World, rates: &Rates) -> Map<f64> {
    let mut active =
        Map::with_capacity_and_hasher(w.bed_slots.len() + w.positions.len(), Default::default());
    visit_derivatives(w, rates, |id, rate| {
        active.insert(id.to_owned(), rate);
    });
    active
}

struct Clock<'a> {
    world: &'a World,
    rates: &'a Rates,
    masks: Option<Map<u8>>,
    has_policy: bool,
    task_buffers: bool,
    targets: &'a [Value],
    charge_at: f64,
    cap: f64,
}

impl<'a> Clock<'a> {
    fn new(world: &'a World, rates: &'a Rates, frame: &'a Frame, cap: f64) -> Self {
        let fia = &world.config["fiammetta"];
        let policy = &world.config["mowerPolicy"];
        Self {
            world,
            rates,
            masks: frame.fast_screening.then(|| rate_masks(frame)),
            cap,
            has_policy: policy.is_object(),
            task_buffers: policy["taskBuffers"].as_bool().unwrap_or(false),
            targets: fia["orderedTargets"].as_array().map_or(&[], Vec::as_slice),
            charge_at: fia["threshold"].as_f64().unwrap_or(21.6),
        }
    }

    fn primary_limits(&self, p: &Position, id: &str, rate: f64) -> (f64, f64) {
        let upper = if p.shift_off_threshold.is_none() && p.rest_to_full {
            24.
        } else {
            p.upper_limit.unwrap_or(24.)
        };
        let base = p.lower_limit.unwrap_or(0.);
        let shift = if p.exhaust_required && self.task_buffers {
            let work = if rate < 0.
                && !p.dormitory
                && self
                    .world
                    .occupants
                    .get(&p.id)
                    .is_some_and(|occupant| occupant == id)
            {
                -rate
            } else {
                self.rates.work.get(&p.primary).copied().unwrap_or(0.)
            };
            base + (0.25 + work * 0.5).min(2.)
        } else {
            let lower = p
                .shift_off_threshold
                .unwrap_or(if p.exhaust_required { 0. } else { base });
            if self.has_policy && !p.exhaust_required {
                lower.min(upper - 2.)
            } else {
                lower
            }
        };
        (upper, shift)
    }

    fn visit(&mut self, id: &str, rate: f64) {
        let Some(&m) = self.world.morale.get(id) else {
            return;
        };
        if rate == 0. {
            return;
        }
        let mask = clock_mask(self.masks.as_ref(), id);
        let primary = self
            .world
            .primary_indices
            .get(id)
            .map(|&i| self.primary_limits(&self.world.positions[i], id, rate));
        let charge = self
            .targets
            .iter()
            .any(|t| t.as_str() == Some(id))
            .then_some(self.charge_at);
        self.cap = next_limit(m, rate, mask, primary, charge, self.cap);
    }
}

pub fn next_roster_morale_event_hours(w: &World, rates: &Rates, f: &Frame, cap: f64) -> f64 {
    let mut clock = Clock::new(w, rates, f, cap);
    visit_derivatives(w, rates, |id, rate| clock.visit(id, rate));
    clock.cap
}

/// The main loop already needs the active list for physical integration.
pub fn next_prepared_morale_event_hours(
    w: &World,
    rates: &Rates,
    f: &Frame,
    cap: f64,
    active: &Map<f64>,
) -> f64 {
    let mut clock = Clock::new(w, rates, f, cap);
    for (id, &rate) in active {
        clock.visit(id, rate);
    }
    clock.cap
}

/// All bounds use the same direction, EPS and floating point order in both
/// the isolated roster query and the indexed integration path.
#[inline]
fn next_limit(
    m: f64,
    rate: f64,
    mask: u8,
    primary: Option<(f64, f64)>,
    charge: Option<f64>,
    cap: f64,
) -> f64 {
    let mut best = cap;
    let mut consider = |limit: f64| {
        // EPS is a minimum duration, not a distance in morale points.
        let delay = (limit - m) / rate;
        if delay > EPS && delay < best {
            best = delay;
        }
        delay > EPS
    };
    if rate < 0. {
        for &(limit, bits) in LIMITS.iter().rev() {
            if mask & bits != 0 && m > limit && consider(limit) {
                break;
            }
        }
        consider(0.);
    } else {
        for (limit, bits) in LIMITS {
            if mask & bits != 0 && m < limit && consider(limit) {
                break;
            }
        }
        consider(24.);
    }
    if let Some((upper, shift)) = primary {
        consider(upper);
        consider(shift);
    }
    if let Some(limit) = charge {
        consider(limit);
    }
    best
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Motion {
    pub index: usize,
    pub rate: f64,
    pub mask: u8,
}

#[derive(Default)]
struct OperatorClock {
    primary: Option<(f64, f64)>,
    buffered: Option<f64>,
    charge: Option<f64>,
    fia: bool,
    work: f64,
    work_revision: u64,
}

/// World.morale is append-only within one configuration. An integration
/// interval may split at multiple orders. Resolve operator IDs once at a
/// roster change and keep both physical copies in the same slot order.
#[derive(Default)]
pub(crate) struct Kinematics {
    clocks: Vec<OperatorClock>,
    bands: [Option<usize>; 3],
    work_revision: u64,
    pub moving: Vec<Motion>,
    pub slopes: Map<f64>,
    screening: bool,
    config_revision: Option<u64>,
}
impl Kinematics {
    fn compile(&mut self, w: &World, rates: &Rates, f: &Frame) {
        let clock = Clock::new(w, rates, f, f64::INFINITY);
        self.screening = f.fast_screening;
        self.slopes = w.morale.clone();
        self.slopes.values_mut().for_each(|r| *r = 0.);
        self.clocks.clear();
        self.bands = crate::projection::BAND_IDS.map(|id| w.morale.get_index_of(id));
        let fia = w.config["fiammetta"]["operatorId"].as_str();
        for id in w.morale.keys() {
            let position = w.primary_indices.get(id).copied();
            let buffered = position
                .filter(|&i| w.positions[i].exhaust_required && clock.task_buffers)
                .map(|i| w.positions[i].lower_limit.unwrap_or(0.));
            self.clocks.push(OperatorClock {
                primary: position.map(|i| clock.primary_limits(&w.positions[i], id, 0.)),
                buffered,
                charge: clock
                    .targets
                    .iter()
                    .any(|t| t.as_str() == Some(id))
                    .then_some(clock.charge_at),
                fia: fia == Some(id.as_str()),
                work: 0.,
                work_revision: 0,
            });
        }
        self.config_revision = Some(w.config_revision);
        self.work_revision = 1;
    }

    pub fn work_changed(&mut self) {
        self.work_revision += 1;
    }
    #[inline]
    pub fn bands(&self, f: &Frame) -> (bool, bool, i32) {
        crate::projection::skill_bands(self.bands.map(|idx| idx.map_or(24., |i| f.morale[i])))
    }

    pub fn refresh(
        &mut self,
        w: &World,
        rates: &Rates,
        f: &Frame,
        masks: &Map<u8>,
        placed: &[(usize, bool)],
    ) {
        for motion in self.moving.drain(..) {
            self.slopes[motion.index] = 0.;
        }
        if self.config_revision != Some(w.config_revision) || self.slopes.len() != w.morale.len() {
            self.compile(w, rates, f);
        }
        for &(index, rest) in placed {
            let (id, _) = w.morale.get_index(index).unwrap();
            let state = &mut self.clocks[index];
            if (!rest || state.buffered.is_some()) && state.work_revision != self.work_revision {
                state.work = rates.work.get(id).copied().unwrap_or(0.);
                state.work_revision = self.work_revision;
            }
            let rate = if !rest {
                -state.work
            } else if state.fia {
                2.
            } else {
                rates.recovery.get(id).copied().unwrap_or(0.)
            };
            if rate == 0. {
                continue;
            }
            // An exhaust task buffer follows current work consumption, even
            // when the primary is currently replaced or resting.
            if let Some(base) = state.buffered {
                state.primary.as_mut().unwrap().1 = base + (0.25 + state.work * 0.5).min(2.);
            }
            self.slopes[index] = rate;
            let mask = if masks.is_empty() {
                0
            } else {
                masks.get(id).copied().unwrap_or(0)
            };
            self.moving.push(Motion { index, rate, mask });
        }
    }
    pub fn next(&self, w: &World) -> f64 {
        let mut cap = f64::INFINITY;
        for motion in &self.moving {
            let c = &self.clocks[motion.index];
            let mask = if self.screening { motion.mask } else { u8::MAX };
            cap = next_limit(
                w.morale[motion.index],
                motion.rate,
                mask,
                c.primary,
                c.charge,
                cap,
            );
        }
        cap
    }
}
