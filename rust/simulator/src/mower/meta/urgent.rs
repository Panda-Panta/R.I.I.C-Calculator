//! Resources borrowed from a recall stay reserved until its requester is
//! admitted. Failed projections never acquire an observed recovery owner.
use super::{Data, Task};
use crate::mower::{data::has_observed_full_mood, queue::Kind};
use crate::{Map, Set};

pub fn active_urgent_recovery_names(data: &Data) -> Set {
    data.urgent_recovery_supporters
        .keys()
        .filter(|name| {
            let Some(op) = data.operators.get(*name) else {
                return false;
            };
            op.mood_is_prediction
                || !(has_observed_full_mood(Some(op))
                    || (op.current_room.is_empty() && data.rest_mood_complete(name))
                    || (op.current_room == op.room && op.current_index == op.index))
        })
        .cloned()
        .collect()
}

pub fn reconcile_urgent_recovery(data: &mut Data) {
    if data.urgent_recovery_supporters.is_empty() {
        return;
    }
    let active = active_urgent_recovery_names(data);
    data.urgent_recovery_supporters
        .retain(|name, _| active.contains(name));
}

pub fn urgent_recall_blocked(data: &Data, candidates: &[String], pending: &Set) -> bool {
    candidates.iter().any(|name| {
        pending.contains(name)
            || data
                .urgent_recovery_supporters
                .values()
                .any(|supporters| supporters.contains(name))
    })
}

pub fn urgent_pending_supporters(tasks: &[Task]) -> Set {
    tasks
        .iter()
        .flat_map(|task| task.details.urgent_recovery_support_names.iter().cloned())
        .collect()
}

fn append_distinct(existing: &mut Vec<String>, extra: impl IntoIterator<Item = String>) {
    let items: Set = existing.drain(..).chain(extra).collect();
    existing.extend(items);
}

pub fn record_urgent_support(
    data: &Data,
    task: &mut Task,
    pending: &mut [Task],
    positions: &Map<(String, i32)>,
) {
    if !task.exhaust_support || task.coordination_request_names.is_empty() {
        return;
    }
    let supporters: Vec<_> = data
        .operators
        .values()
        .filter(|op| {
            (data.is_group_shift_anchor(op) || (op.independent_rest() && !data.can_standby(op)))
                && !op.room.starts_with("dorm")
                && positions
                    .get(&op.name)
                    .is_some_and(|(r, _)| r.starts_with("dorm"))
                && op.current_room == op.room
                && op.current_index == op.index
        })
        .collect();
    if supporters.is_empty() {
        return;
    }
    let requested: Set = task.coordination_request_names.iter().cloned().collect();
    let Some(owner) = pending.iter_mut().find(|request| {
        request.id != task.id
            && matches!(request.kind, Kind::ExhaustOff | Kind::ShiftOff)
            && request.ordinary_coordination == task.ordinary_coordination
            && request.coordination_request_names.len() == requested.len()
            && request
                .coordination_request_names
                .iter()
                .all(|name| requested.contains(name))
    }) else {
        return;
    };
    owner.details.urgent_recovery_request_names = task
        .coordination_request_names
        .iter()
        .filter(|name| {
            data.operators.get(*name).is_some_and(|op| {
                data.is_group_shift_anchor(op)
                    || (op.independent_rest() && owner.metadata.split(',').any(|n| n == *name))
            })
        })
        .cloned()
        .collect();
    task.details
        .urgent_recovery_request_names
        .clone_from(&owner.details.urgent_recovery_request_names);
    append_distinct(
        &mut owner.details.urgent_recovery_support_names,
        supporters.iter().map(|op| op.name.clone()),
    );
    append_distinct(
        &mut owner.details.urgent_recovery_reserved_names,
        data.operators
            .values()
            .filter(|op| {
                positions.get(&op.name).is_some_and(|(room, index)| {
                    !room.starts_with("dorm")
                        && supporters
                            .iter()
                            .any(|worker| room == &worker.room && *index == worker.index)
                }) && (op.current_room.is_empty() || op.is_resting())
            })
            .map(|op| op.name.clone()),
    );
    append_distinct(
        &mut owner.details.urgent_recovery_reserved_slots,
        supporters.iter().map(|op| {
            let (room, index) = &positions[&op.name];
            format!("{room}\0{index}")
        }),
    );
}

pub fn record_urgent_recovery(data: &mut Data, task: &Task, pending: &[Task]) {
    for owner in std::iter::once(task).chain(pending) {
        if owner.details.urgent_recovery_support_names.is_empty() {
            continue;
        }
        for name in &owner.details.urgent_recovery_request_names {
            let Some(op) = data.operators.get(name) else {
                continue;
            };
            if !op.mood_is_prediction
                && op.is_resting()
                && (data.is_group_shift_anchor(op) || op.independent_rest())
                && !op.room.starts_with("dorm")
            {
                data.urgent_recovery_supporters.insert(
                    name.clone(),
                    owner.details.urgent_recovery_support_names.clone(),
                );
            }
        }
    }
}

pub fn inherit_urgent_recovery(target: &mut Task, source: &Task) {
    target
        .details
        .urgent_recovery_request_names
        .clone_from(&source.details.urgent_recovery_request_names);
    target
        .details
        .urgent_recovery_support_names
        .clone_from(&source.details.urgent_recovery_support_names);
    target
        .details
        .urgent_recovery_reserved_names
        .clone_from(&source.details.urgent_recovery_reserved_names);
    target
        .details
        .urgent_recovery_reserved_slots
        .clone_from(&source.details.urgent_recovery_reserved_slots);
}
