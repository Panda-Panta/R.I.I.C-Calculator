//! Cheap validity checks for a suspended task on a single-group roster.
//! A cache miss never authorizes a retry. It only requests a fresh comparison
//! against the original execution snapshot.
use super::{ExecutionFailure, Kind, Task, TaskDetails};
use crate::mower::data::{Data, GroupBinding, Op};
use crate::{Map, Plan, Set, Value, World};
use std::sync::Arc;

pub(super) fn reserves(task: &Task) -> bool {
    task.retains_execution()
        || task.backup_shift_active
        || task.product_shift_locked
        || !task.details.dorm_recovery_restore.is_empty()
        || !task.details.urgent_recovery_reserved_names.is_empty()
        || !task.details.urgent_recovery_reserved_slots.is_empty()
        || !task.details.group_shift_expected.is_empty()
}

#[derive(Debug)]
struct Registration {
    name: String,
    room: String,
    group: String,
    replacement: Vec<String>,
    binding: Option<GroupBinding>,
    observation: Option<usize>,
    // Retained plans reserve every occupant of a claimed slot, including
    // operators outside the failing task's own observation scope.
    outside_position: Option<(String, i32)>,
}

impl Registration {
    fn matches(&self, name: &str, op: &Op, scope: &Set, failure: &ExecutionFailure) -> bool {
        self.name == name
            && op.name == name
            && self.room == op.room
            && self.group == op.group
            && self.replacement == op.replacement
            && match (&self.binding, op.group_bindings.as_slice()) {
                (None, []) => true,
                (Some(a), [b]) => a.group == b.group && a.replacement == b.replacement,
                _ => false,
            }
            && if let Some(index) = self.observation {
                // Operator and observation iteration use the same registration
                // order. Check both identities before using an ordinal.
                failure.snapshot.observations.get_index(index).is_some_and(
                    |(watched, (room, pos, time))| {
                        watched == name
                            && op.current_room == *room
                            && op.current_index == *pos
                            && if op.mood_is_prediction {
                                time.is_none()
                            } else {
                                op.time_stamp_micros == *time
                            }
                    },
                )
            } else {
                !scope.contains(&op.current_room)
                    && self
                        .outside_position
                        .as_ref()
                        .is_none_or(|(room, i)| op.current_room == *room && op.current_index == *i)
            }
    }
}

/// Capture only inputs consumed by replacement_reservations. A TaskDetails
/// handle pins the payload, so edits to any cold field force copy-on-write
/// and invalidate the old check without cloning an entire pending task.
#[derive(Debug)]
struct Claim {
    id: u64,
    kind: Kind,
    retained: bool,
    locked: bool,
    active: bool,
    metadata: String,
    plan: Plan,
    details: TaskDetails,
}

impl Claim {
    fn capture(t: &Task) -> Self {
        Self {
            id: t.id,
            kind: t.kind,
            retained: t.retains_execution(),
            locked: t.product_shift_locked,
            active: t.backup_shift_active,
            metadata: t.metadata.clone(),
            plan: t.plan.clone(),
            details: t.details.clone(),
        }
    }

    fn matches(&self, t: &Task) -> bool {
        self.id == t.id
            && self.kind == t.kind
            && self.retained == t.retains_execution()
            && self.locked == t.product_shift_locked
            && self.active == t.backup_shift_active
            && self.metadata == t.metadata
            && self.plan.iter().eq(t.plan.iter())
            && match (&self.details.0, &t.details.0) {
                (None, None) => true,
                (Some(a), Some(b)) => Arc::ptr_eq(a, b),
                _ => false,
            }
    }
}

#[derive(Debug)]
struct Room {
    source: Option<Value>,
    product: Option<String>,
}

// The original snapshot preserves insertion order, including nested bindings.
fn same_source(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .zip(b)
                    .all(|((ka, va), (kb, vb))| ka == kb && same_source(va, vb))
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_source(a, b))
        }
        _ => a == b,
    }
}

/// Exact input comparison avoids reconstructing dependency components, live
/// room plans and serialized evidence while a handoff waits for observations.
#[derive(Debug)]
pub(crate) struct RetryInputs {
    kind: Kind,
    metadata: String,
    coordination: Vec<String>,
    submitted: Plan,
    expected: Map<String>,
    requested: Vec<String>,
    scope: Set,
    rooms: Vec<Room>,
    plan: Plan,
    roster: Vec<Registration>,
    claims: Vec<Claim>,
    busy: Set,
    excluded: Set,
    replacements: Set,
    beds: Set,
}

impl RetryInputs {
    fn eligible(data: &Data, task: &Task) -> bool {
        // Forced covers and derived corrections read additional group state.
        !task.derived_correction && data.backup_group_tasks.is_empty()
    }

    pub(super) fn capture(
        w: &World,
        data: &Data,
        task: &Task,
        others: &[Task],
        scope: Set,
    ) -> Option<Arc<Self>> {
        if !Self::eligible(data, task) || data.has_multi_group() {
            return None;
        }
        let failure = task.execution_failure.as_ref()?;
        let source = &w.config["mowerSourcePlan"];
        let rooms = scope
            .iter()
            .map(|room| Room {
                source: source.get(room).cloned(),
                product: w.products.get(room).cloned(),
            })
            .collect();
        let claims: Vec<_> = others
            .iter()
            .filter(|t| t.id != task.id && reserves(t))
            .map(Claim::capture)
            .collect();
        let roster = data
            .operators
            .values()
            .map(|op| {
                let observation = failure.snapshot.observations.get_index_of(&op.name);
                Registration {
                    name: op.name.clone(),
                    room: op.room.clone(),
                    group: op.group.clone(),
                    replacement: op.replacement.clone(),
                    binding: op.group_bindings.first().cloned(),
                    observation,
                    outside_position: (observation.is_none() && !claims.is_empty())
                        .then(|| (op.current_room.clone(), op.current_index)),
                }
            })
            .collect();
        Some(Arc::new(Self {
            kind: task.kind,
            metadata: task.metadata.clone(),
            coordination: task.coordination_request_names.clone(),
            submitted: task.plan.clone(),
            expected: task.details.group_shift_expected.clone(),
            requested: failure.rooms.clone(),
            scope,
            rooms,
            plan: data.plan.clone(),
            roster,
            claims,
            busy: data.busy_resting_names.clone(),
            excluded: data.excluded_candidates.clone(),
            replacements: data.reserved_product_replacements.clone(),
            beds: data.reserved_product_beds.keys().cloned().collect(),
        }))
    }

    pub(super) fn valid(
        &self,
        w: &World,
        data: &Data,
        task: &Task,
        failure: &ExecutionFailure,
        others: &[Task],
    ) -> bool {
        if !Self::eligible(data, task)
            || self.kind != task.kind
            || self.metadata != task.metadata
            || self.coordination != task.coordination_request_names
            || self.requested != failure.rooms
            || !self.submitted.iter().eq(task.plan.iter())
            || !self
                .expected
                .iter()
                .eq(task.details.group_shift_expected.iter())
            || self.busy != data.busy_resting_names
            || self.excluded != data.excluded_candidates
            || self.replacements != data.reserved_product_replacements
            || !self.beds.iter().eq(data.reserved_product_beds.keys())
            || self.roster.len() != data.operators.len()
            || !self.plan.iter().eq(data.plan.iter())
        {
            return false;
        }
        let mut claims = self.claims.iter();
        for other in others.iter().filter(|t| t.id != task.id && reserves(t)) {
            if !claims.next().is_some_and(|claim| claim.matches(other)) {
                return false;
            }
        }
        if claims.next().is_some() {
            return false;
        }
        if !self
            .roster
            .iter()
            .zip(&data.operators)
            .all(|(r, (name, op))| r.matches(name, op, &self.scope, failure))
        {
            return false;
        }
        let source = &w.config["mowerSourcePlan"];
        self.scope.iter().zip(&self.rooms).all(|(name, room)| {
            w.products.get(name) == room.product.as_ref()
                && match (source.get(name), room.source.as_ref()) {
                    (None, None) => true,
                    (Some(a), Some(b)) => same_source(a, b),
                    _ => false,
                }
        })
    }
}
