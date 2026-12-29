//! The host revisions certify room membership and dense morale indices. A
//! placement is evaluated immediately, even if Mower has yet to observe it.
//! Ordinary observation writes are considered on the next rate evaluation.
use super::{
    Atmosphere, Bonus, Central, Dormitory, EPS, Effect, Frame, Map, Order, Resident, Room, Targets,
    Value, World, has_single,
};
use crate::catalog::Catalog;
use std::sync::Arc;

pub(super) use crate::global::{present_sui as sui, present_wandering as wandering};

const BEDS: usize = 5;

#[derive(Default, Debug, Clone)]
pub(super) struct Cache {
    catalog: Option<Arc<Catalog>>,
    source: Option<Arc<()>>,
    layout: u64,
    rooms: Vec<Entry>,
    occupied: Vec<bool>,
    control: Vec<String>,
    central: Vec<(usize, f64, f64)>,
}

impl Cache {
    fn reset(&mut self, w: &World, f: &Frame, rates: &mut Map<f64>) -> bool {
        if f.morale_layout_revision == 0
            || f.dorms.len() != f.dorm_revisions.len()
            || !w.options["recoveryTargetByProvider"].is_null()
        {
            return false;
        }
        self.layout = f.morale_layout_revision;
        self.catalog = Some(f.catalog.clone());
        self.source = Some(w.recovery_order.source().clone());
        self.control.clear();
        self.central.clear();
        self.occupied.clear();
        self.occupied.resize(f.morale.len(), false);
        self.rooms.clear();
        let atmosphere = Atmosphere::new(w);
        for r in &f.dorms {
            let (base, specified) = atmosphere.base(r);
            if !specified || r.level == 0 || !r.id.starts_with("dorm") {
                return false;
            }
            self.rooms.push(Entry {
                base,
                ..Default::default()
            });
        }
        rates.values_mut().for_each(|r| *r = 0.);
        true
    }

    // Most control-room lineups have no dorm skills. Only those able to
    // supply a bonus need a morale or exhausted-state check on each read.
    fn control(&mut self, f: &Frame) -> Option<Central<'static>> {
        if self.control != f.control {
            self.control.clone_from(&f.control);
            self.central.clear();
            for id in &f.control {
                let Some(op) = f.op(id) else { continue };
                let d = &op.dorm;
                if !d.control_warnings.is_empty() {
                    return None;
                }
                if d.central_all != 0. || d.central_elite != 0. {
                    self.central
                        .push((f.morale.get_index_of(id)?, d.central_all, d.central_elite));
                }
            }
        }
        let mut central = Central::default();
        for &(i, all, elite) in &self.central {
            let (id, &mood) = f.morale.get_index(i)?;
            if mood > 0. && !f.zero.contains(id) {
                central.all = central.all.max(all);
                central.elite = central.elite.max(elite);
            }
        }
        Some(central)
    }

    pub fn update(
        &mut self,
        w: &World,
        f: &Frame,
        rates: &mut Map<f64>,
        targets: &mut Targets,
    ) -> bool {
        let reset = self.layout != f.morale_layout_revision
            || self.rooms.len() != f.dorms.len()
            || f.dorms.len() != f.dorm_revisions.len()
            || !self
                .catalog
                .as_ref()
                .is_some_and(|c| Arc::ptr_eq(c, &f.catalog))
            || !self
                .source
                .as_ref()
                .is_some_and(|s| Arc::ptr_eq(s, w.recovery_order.source()));
        if reset && !self.reset(w, f, rates) {
            return false;
        }
        let Some(central) = self.control(f) else {
            return false;
        };
        // Clear every old bed before publishing any arrivals. In particular,
        // a move to an earlier room must survive the old room's next refresh.
        let mut prune = reset;
        for (entry, &revision) in self.rooms.iter_mut().zip(&f.dorm_revisions) {
            if revision == 0 {
                return false;
            }
            if entry.revision == revision {
                continue;
            }
            for i in 0..entry.len {
                self.occupied[entry.mood[i]] = false;
                rates[entry.output[i]] = 0.;
            }
            entry.revision = revision;
            entry.changed = true;
        }
        // Reject duplicates before resolving targets, as the general path
        // must handle a single operator present in several rooms in order.
        for (e, r) in self.rooms.iter_mut().zip(&f.dorms) {
            if !e.changed {
                continue;
            }
            let prior = e.needs.providers;
            let old = e.mood;
            if !e.bind(f, r, &mut self.occupied) {
                return false;
            }
            // Swapping ordinary residents cannot remove a retained provider.
            prune |= prior & !e.needs.providers != 0
                || (0..e.len).any(|i| prior & (1 << i) != 0 && old[i] != e.mood[i]);
        }
        for (e, r) in self.rooms.iter_mut().zip(&f.dorms) {
            e.update(w, f, r, &central, targets, rates);
        }
        if prune {
            targets.prune(f);
        }
        true
    }
}

#[derive(Default, Debug, Clone)]
struct Entry {
    base: f64,
    revision: u64,
    changed: bool,
    len: usize,
    mood: [usize; BEDS],
    output: [usize; BEDS],
    needs: Dependencies,
    inputs: Inputs,
    aligned: bool,
}

#[derive(Default, Debug, Clone, Copy)]
struct Dependencies {
    providers: u8,
    tired: u8,
    unfinished: bool,
    wandering: bool,
    sui: bool,
    power: bool,
    resonance: bool,
}

#[derive(Default, Debug, Clone, Copy, PartialEq)]
struct Inputs {
    order: u64,
    moods: u16,
    central_all: f64,
    central_elite: f64,
    wandering: usize,
    sui: usize,
    power: f64,
    resonance: f64,
}

impl Entry {
    fn bind(&mut self, f: &Frame, r: &Room, occupied: &mut [bool]) -> bool {
        self.len = r.operator_ids.len();
        if self.len > BEDS {
            return false;
        }
        let mut needs = Dependencies::default();
        for (i, id) in r.operator_ids.iter().enumerate() {
            let Some(index) = f.morale.get_index_of(id) else {
                return false;
            };
            if std::mem::replace(&mut occupied[index], true) {
                return false;
            }
            self.mood[i] = index;
            let Some(op) = f.op(id) else {
                return false;
            };
            if !op.dorm.warnings.is_empty() {
                return false;
            }
            if has_single(op) {
                needs.providers |= 1 << i;
            }
            for effect in &op.dorm.effects {
                match effect {
                    Effect::Fatigue18 => needs.tired |= 2,
                    Effect::Fatigue20 => needs.tired |= 4,
                    Effect::SharedPool | Effect::Unfinished(_) => needs.unfinished = true,
                    Effect::Power(_) => needs.power = true,
                    Effect::Resonance => needs.resonance = true,
                    Effect::WanderingMedics => needs.wandering = true,
                    Effect::Sui => needs.sui = true,
                    _ => {}
                }
            }
        }
        needs.unfinished |= needs.providers != 0;
        self.needs = needs;
        true
    }

    fn inputs(&self, f: &Frame, r: &Room, central: &Central<'_>, order: &Order) -> Inputs {
        let n = self.needs;
        let mut moods = 0;
        // A crossing between two unfinished residents keeps the automatic
        // recipient. Only eligibility and actual threshold changes matter.
        if n.unfinished || n.tired != 0 {
            for &index in &self.mood[..self.len] {
                let m = f.morale[index];
                let mut band = u16::from(n.unfinished && m < 24. - EPS);
                if n.tired & 2 != 0 && m <= 18. {
                    band |= 2;
                }
                if n.tired & 4 != 0 && m <= 20. {
                    band |= 4;
                }
                moods = (moods << 3) | band;
            }
        }
        Inputs {
            moods,
            order: if n.providers != 0 {
                order.revision(&r.id)
            } else {
                0
            },
            central_all: central.all,
            central_elite: central.elite,
            wandering: if n.wandering { wandering(f, true) } else { 0 },
            sui: if n.sui { sui(f, true) } else { 0 },
            power: if n.power {
                f.global.effective_power_stations.count
            } else {
                0.
            },
            resonance: if n.resonance {
                (f.global.silent_resonance.effective / 5.).floor()
            } else {
                0.
            },
        }
    }

    fn update(
        &mut self,
        w: &World,
        f: &Frame,
        room: &Room,
        central: &Central<'_>,
        targets: &mut Targets,
        rates: &mut Map<f64>,
    ) {
        let changed = std::mem::take(&mut self.changed);
        if self.len == 0 {
            return;
        }
        let order = &w.recovery_order;
        let now = self.inputs(f, room, central, order);
        if !changed && self.aligned && self.inputs == now {
            return;
        }
        if changed || !self.aligned || self.inputs.order != now.order {
            self.aligned = self.needs.providers == 0 || order.aligned(room);
        }
        self.inputs = now;
        // bind checked the catalog entries and ruled out duplicate IDs.
        let resident = |i: usize| Resident {
            op: f.op(&room.operator_ids[i]).unwrap(),
            mood: f.morale[self.mood[i]],
            index: i,
            slot: i,
        };
        let mut stack = [resident(0); BEDS];
        let residents = &mut stack[..self.len];
        for (i, slot) in residents.iter_mut().enumerate().skip(1) {
            *slot = resident(i);
        }
        let mut bonuses = [Bonus::default(); BEDS];
        let dorm = Dormitory {
            f,
            room,
            residents,
            host: true,
            unfinished: residents.iter().filter(|r| r.unfinished()).count(),
        };
        dorm.calculate(w, targets, &Value::Null, &mut bonuses[..self.len]);
        for (i, resident) in residents.iter().enumerate() {
            let rate = resident.rate(self.base, central, bonuses[i]);
            if changed {
                let id = &resident.op.char_id;
                self.output[i] = if let Some((idx, _, v)) = rates.get_full_mut(id) {
                    *v = rate;
                    idx
                } else {
                    rates.insert_full(id.clone(), rate).0
                };
            } else {
                rates[self.output[i]] = rate;
            }
        }
    }
}
