//! Per-simulation memoization for output rooms. Staff, activity and product
//! are compared exactly before reusing a placement. Repeated placements and
//! combinations of skill inputs are bounded independently for each room.
//! The live value stays in Frame so production need not clone a cached result.

use super::{evaluate, inputs::Inputs};
use crate::{Evaluation, Frame, Room, catalog::Catalog};
use indexmap::IndexMap;
use rustc_hash::FxBuildHasher;
use std::sync::Arc;

const MAX_CREWS: usize = 32;
const MAX_RESULTS: usize = 128;

struct Residents {
    ids: Vec<String>,
    active: Vec<bool>,
}

impl Residents {
    fn new(f: &Frame, ids: &[String]) -> Self {
        Self {
            ids: ids.to_vec(),
            active: ids.iter().map(|id| f.active.contains(id)).collect(),
        }
    }
    fn matches(&self, f: &Frame, ids: &[String]) -> bool {
        self.ids == ids
            && self
                .active
                .iter()
                .zip(ids)
                .all(|(&yes, id)| f.active.contains(id) == yes)
    }
}

struct Crew {
    residents: Residents,
    product: String,
    inputs: Inputs,
}

impl Crew {
    fn matches(&self, f: &Frame, room: &Room) -> bool {
        self.product == room.product && self.residents.matches(f, &room.operator_ids)
    }
}

struct Slot {
    id: String,
    kind: String,
    level: i32,
    quality: String,
    special: String,
    manual: f64,
    crews: Vec<Crew>,
    current: usize,
    key: Vec<u64>,
    results: IndexMap<Vec<u64>, Evaluation, FxBuildHasher>,
    live: Option<usize>,
}

impl Slot {
    fn new(room: &Room) -> Self {
        Self {
            id: room.id.clone(),
            kind: room.kind.clone(),
            level: room.level,
            quality: room.quality.clone(),
            special: room.special_order.clone(),
            manual: room.skill_bonus,
            crews: Vec::new(),
            current: 0,
            key: vec![0; 3],
            results: IndexMap::default(),
            live: None,
        }
    }
    fn matches(&self, room: &Room) -> bool {
        self.id == room.id
            && self.kind == room.kind
            && self.level == room.level
            && self.quality == room.quality
            && self.special == room.special_order
            && self.manual.to_bits() == room.skill_bonus.to_bits()
    }

    fn select(&mut self, f: &Frame, room: &Room) {
        if self
            .crews
            .get(self.current)
            .is_some_and(|c| c.matches(f, room))
        {
            return;
        }
        if let Some(index) = self.crews.iter().position(|c| c.matches(f, room)) {
            self.current = index;
            return;
        }
        if self.crews.len() == MAX_CREWS {
            self.crews.clear();
            self.results.clear();
            self.live = None;
        }
        self.current = self.crews.len();
        self.crews.push(Crew {
            residents: Residents::new(f, &room.operator_ids),
            product: room.product.clone(),
            inputs: Inputs::compile(f, room),
        });
    }

    fn resolve(&mut self, f: &Frame, room: &Room, out: &mut Evaluation, warmup: bool) {
        let next = if let Some(index) = self.results.get_index_of(self.key.as_slice()) {
            let cached = std::mem::take(&mut self.results[index]);
            (index, cached)
        } else {
            let computed = evaluate(f, room);
            if warmup && computed.temporal_plan.is_none() {
                // Clocks that cannot be reduced to an additive plan must
                // always be re-evaluated at the actual session time.
                self.leave(out);
                *out = computed;
                return;
            }
            if self.results.len() == MAX_RESULTS {
                self.results.clear();
                self.live = None;
            }
            let index = self.results.len();
            self.results.insert(self.key.clone(), Evaluation::default());
            (index, computed)
        };
        self.leave(out);
        self.live = Some(next.0);
        *out = next.1;
    }

    fn leave(&mut self, out: &mut Evaluation) {
        if let Some(index) = self.live.take() {
            self.results[index] = std::mem::take(out);
        }
    }

    fn update(
        &mut self,
        f: &Frame,
        room: &Room,
        out: &mut Evaluation,
        control: usize,
        audience: u64,
        dorm_only: bool,
    ) {
        if !dorm_only {
            self.select(f, room);
        }
        let inputs = &self.crews[self.current].inputs;
        if inputs.external {
            self.leave(out);
            *out = evaluate(f, room);
            return;
        }
        let warmup = inputs.warmup;
        let head = if inputs.control {
            [self.current as u64, control as u64, audience]
        } else {
            [self.current as u64, 0, 0]
        };
        let changed = inputs.refresh(f, room, &mut self.key, dorm_only);
        if changed || self.live.is_none() || self.key[..3] != head {
            self.key[..3].copy_from_slice(&head);
            self.resolve(f, room, out, warmup);
        }
        // A stored plan is independent of the current clock and hourly mode.
        // Replaying it also handles a work session restarted in the same slot.
        if warmup && let Some(plan) = &out.temporal_plan {
            out.skill_bonus = plan.skill_bonus(room, &f.work_hours, f.hourly);
            out.efficiency_percent = 100. + out.staff_bonus + out.skill_bonus;
        }
    }
}

/// Use one cache per persistent frame. Reset it on a configuration change,
/// including replacement of the schedule or inventory.
#[derive(Default)]
pub struct EvaluationCache {
    catalog: Option<Arc<Catalog>>,
    slots: Vec<Slot>,
    controls: Vec<Residents>,
    control: usize,
    audience: bool,
    unknown: Vec<String>,
}

impl EvaluationCache {
    #[cfg(test)]
    pub(super) fn retained_states(&self) -> usize {
        self.slots.iter().map(|slot| slot.results.len()).sum()
    }

    fn valid(&self, f: &Frame) -> bool {
        self.catalog
            .as_ref()
            .is_some_and(|c| Arc::ptr_eq(c, &f.catalog))
            && self.slots.len() == f.rooms.len()
            && f.evaluations.len() == f.rooms.len()
            && self.unknown == f.global.unquantified_control_skills
    }

    fn reset(&mut self, f: &mut Frame) {
        self.catalog = Some(f.catalog.clone());
        self.unknown
            .clone_from(&f.global.unquantified_control_skills);
        self.slots = f.rooms.iter().map(Slot::new).collect();
        self.controls.clear();
        self.control = 0;
        f.evaluations.clear();
        for r in &f.rooms {
            f.evaluations.insert(r.id.clone(), Evaluation::default());
        }
    }

    fn select_control(&mut self, f: &mut Frame) {
        if self
            .controls
            .get(self.control)
            .is_some_and(|r| r.matches(f, &f.control))
        {
            return;
        }
        self.audience = f
            .control
            .iter()
            .any(|id| id == "char_4184_dolris" && f.active.contains(id));
        if let Some(index) = self.controls.iter().position(|r| r.matches(f, &f.control)) {
            self.control = index;
        } else {
            if self.controls.len() == MAX_CREWS {
                self.reset(f);
            }
            self.control = self.controls.len();
            self.controls.push(Residents::new(f, &f.control));
        }
    }

    fn update(&mut self, f: &mut Frame, dorm_only: bool) {
        let audience = if self.audience {
            f.dormitory_occupant_count as u64
        } else {
            0
        };
        let mut output = std::mem::take(&mut f.evaluations);
        for ((slot, room), out) in self.slots.iter_mut().zip(&f.rooms).zip(output.values_mut()) {
            slot.update(f, room, out, self.control, audience, dorm_only);
        }
        f.evaluations = output;
    }
}

/// Called after rebuilding global resources. Output order follows the physical
/// rooms, as in the initial projection.
pub fn evaluate_all(f: &mut Frame, cache: &mut EvaluationCache) {
    if !cache.valid(f)
        || cache
            .slots
            .iter()
            .zip(&f.rooms)
            .zip(f.evaluations.keys())
            .any(|((s, r), key)| s.id != *key || !s.matches(r))
    {
        cache.reset(f);
        if f.evaluations.len() != f.rooms.len() {
            // For duplicate IDs follow the ordinary evaluator's last write.
            for room in &f.rooms {
                let result = evaluate(f, room);
                f.evaluations.insert(room.id.clone(), result);
            }
            return;
        }
    }
    cache.select_control(f);
    cache.update(f, false);
}

/// Layout guarantees unchanged work assignments, activity, products, mood
/// bands and configuration for a dorm-only mutation. Global resources and
/// work clocks can still change, as can the set of resting operators.
pub fn evaluate_dorms(f: &mut Frame, cache: &mut EvaluationCache) {
    if cache.valid(f) {
        cache.update(f, true)
    } else {
        evaluate_all(f, cache)
    }
}
