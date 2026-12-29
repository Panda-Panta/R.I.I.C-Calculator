//! Reservations held by interrupted execution, including the occupants of
//! reserved slots and their groups. A proven dependency releases only the
//! exact moves it established.
use super::{Data, Task};
use crate::mower::alpha::{Reservations, alpha_position};
use crate::{Plan, Set};
use std::collections::HashMap;

fn reserve(reserved: &mut Reservations, position: String, name: &str) {
    if name == "Current" {
        return;
    }
    reserved.slots.insert(position);
    if !matches!(name, "" | "Free") {
        reserved.names.insert(name.to_owned());
    }
}

pub fn retained_task_reservations(
    data: &Data,
    tasks: &[Task],
    current_task: Option<&Task>,
    returning_groups: &Set,
    own_recovery: Option<&[String]>,
) -> Reservations {
    let mut result = Reservations::default();
    let others = tasks
        .iter()
        .filter(|task| current_task.is_none_or(|c| c.id != task.id));
    if !returning_groups.is_empty() {
        for task in others.filter(|t| t.retains_execution()) {
            let mut reserved = retained_task_reservations(
                data,
                std::slice::from_ref(task),
                None,
                &Set::default(),
                None,
            );
            for group in returning_groups {
                if !retained_recovery_may_return(data, task, group) {
                    continue;
                }
                for name in data.shift_group_members(group) {
                    reserved.names.shift_remove(&name);
                    if let Some(op) = data.operators.get(&name) {
                        reserved
                            .slots
                            .shift_remove(&alpha_position(&op.room, op.index));
                        reserved
                            .slots
                            .shift_remove(&alpha_position(&op.current_room, op.current_index));
                    }
                }
            }
            result.names.extend(reserved.names);
            result.slots.extend(reserved.slots);
        }
        return result;
    }
    let own = own_recovery
        .or_else(|| current_task.map(|t| t.details.urgent_recovery_request_names.as_slice()))
        .unwrap_or_default();
    for task in others {
        if task.retains_execution() {
            for (room, row) in &task.plan {
                for (index, name) in row.iter().enumerate() {
                    if name != "Current" {
                        reserve(&mut result, alpha_position(room, index), name);
                    }
                }
            }
            for (position, name) in &task.details.group_shift_expected {
                reserve(&mut result, position.clone(), name);
            }
            result.names.extend(task.release_dorm_targets().into_keys());
        }
        if (!task.details.urgent_recovery_reserved_names.is_empty()
            || !task.details.urgent_recovery_reserved_slots.is_empty())
            && (own.is_empty()
                || own.len() != task.details.urgent_recovery_request_names.len()
                || !task
                    .details
                    .urgent_recovery_request_names
                    .iter()
                    .all(|name| own.contains(name)))
        {
            result
                .names
                .extend(task.details.urgent_recovery_reserved_names.iter().cloned());
            result
                .slots
                .extend(task.details.urgent_recovery_reserved_slots.iter().cloned());
        }
    }
    if !result.slots.is_empty() {
        for op in data.operators.values() {
            if result
                .slots
                .contains(&alpha_position(&op.current_room, op.current_index))
            {
                result.names.insert(op.name.clone());
            }
        }
    }
    if result.names.is_empty() {
        return result;
    }
    let mut groups = Set::default();
    for name in &result.names {
        let Some(op) = data.operators.get(name) else {
            continue;
        };
        if op.multi_group() {
            groups.extend(
                op.group_bindings
                    .iter()
                    .filter(|b| !b.group.is_empty())
                    .map(|b| b.group.clone()),
            );
        } else if !op.group.is_empty() {
            groups.insert(op.group.clone());
        }
    }
    for group in groups {
        result.names.extend(data.group(&group));
    }
    for name in &result.names {
        if let Some(op) = data.operators.get(name)
            && !op.current_room.is_empty()
            && op.current_index >= 0
        {
            result
                .slots
                .insert(alpha_position(&op.current_room, op.current_index));
        }
    }
    result
}

pub fn suppress_retained_arrangements(
    data: &Data,
    plan: &mut Plan,
    pending: &[Task],
    dependency_proofs: &HashMap<u64, Plan>,
) {
    let mut returning = Set::default();
    for (room, row) in plan.iter() {
        let Some(primary) = data.plan.get(room) else {
            continue;
        };
        for (name, owner) in row.iter().zip(primary) {
            if let Some(op) = data.operators.get(owner)
                && !op.group.is_empty()
                && data.is_group_shift_anchor(op)
                && name == &op.name
            {
                returning.insert(op.group.clone());
            }
        }
    }
    let mut proved = Vec::new();
    let reserved = if dependency_proofs.is_empty() {
        retained_task_reservations(data, pending, None, &returning, None)
    } else {
        let mut unproved = vec![];
        for task in pending {
            if let Some(proof) = dependency_proofs.get(&task.id) {
                let claims = retained_task_reservations(
                    data,
                    std::slice::from_ref(task),
                    None,
                    &returning,
                    None,
                );
                proved.push((proof, claims));
            } else if task.retains_execution()
                || !task.details.urgent_recovery_reserved_names.is_empty()
                || !task.details.urgent_recovery_reserved_slots.is_empty()
            {
                unproved.push(task.clone());
            }
        }
        retained_task_reservations(data, &unproved, None, &returning, None)
    };
    let has_claims = !reserved.names.is_empty() || !reserved.slots.is_empty() || !proved.is_empty();
    plan.retain(|room, row| {
        let mut keep = false;
        for (index, name) in row.iter_mut().enumerate() {
            if name == "Current" {
                continue;
            }
            if has_claims {
                let pos = alpha_position(room, index);
                let blocked = reserved.slots.contains(&pos)
                    || reserved.names.contains(name.as_str())
                    || proved.iter().any(|(proof, claims)| {
                        (claims.slots.contains(&pos) || claims.names.contains(name.as_str()))
                            && proof.get(room).and_then(|row| row.get(index)) != Some(&*name)
                    });
                if blocked {
                    *name = "Current".into();
                    continue;
                }
            }
            keep = true;
        }
        keep
    });
}

pub fn retained_recovery_may_return(data: &Data, task: &Task, group: &str) -> bool {
    if task.execution_failure.is_none()
        || task.backup_shift_active
        || task.product_shift_locked
        || !task.details.dorm_recovery_restore.is_empty()
    {
        return false;
    }
    let intent = task
        .details
        .backup_shift_intent
        .as_ref()
        .unwrap_or(&task.plan);
    let members: Set = data.shift_group_members(group).into_iter().collect();
    if members.is_empty()
        || task
            .release_dorm_targets()
            .keys()
            .any(|n| members.contains(n))
    {
        return false;
    }
    for (room, row) in intent {
        let dorm = room.starts_with("dorm");
        for (index, name) in row.iter().enumerate() {
            if matches!(name.as_str(), "Current" | "") {
                continue;
            }
            let owner = data
                .plan
                .get(room)
                .and_then(|r| r.get(index))
                .and_then(|n| data.operators.get(n));
            let explicit = !task.details.backup_explicit_slots.is_empty()
                && task
                    .details
                    .backup_explicit_slots
                    .contains(&alpha_position(room, index));
            if owner.is_some_and(|op| {
                members.contains(&op.name)
                    && (!dorm || op.room == *room && op.index == index as i32)
            }) {
                return false;
            }
            if let Some(op) = data.operators.get(name)
                && members.contains(&op.name)
                && (!dorm || !data.can_standby(op) || explicit)
            {
                return false;
            }
            if explicit
                && data
                    .current_operator(room, index)
                    .is_some_and(|op| members.contains(&op.name))
            {
                return false;
            }
        }
    }
    true
}

pub fn reconcile_retained_recovery(data: &Data, task: &mut Task) {
    let Some(failure) = task.execution_failure.as_ref() else {
        return;
    };
    let returned = |op: &super::Op| {
        op.current_room == op.room && op.current_index == op.index && !op.mood_is_prediction
    };
    let mut groups = Set::default();
    for op in data.operators.values() {
        if op.group.is_empty()
            || groups.contains(&op.group)
            || !data.is_group_shift_anchor(op)
            || !returned(op)
            || !failure
                .snapshot
                .observations
                .get(&op.name)
                .is_some_and(|prev| prev.0.starts_with("dorm"))
            || !retained_recovery_may_return(data, task, &op.group)
        {
            continue;
        }
        if data
            .shift_group_members(&op.group)
            .iter()
            .filter_map(|n| data.operators.get(n))
            .filter(|o| data.is_group_shift_anchor(o))
            .all(returned)
        {
            groups.insert(op.group.clone());
        }
    }
    let names: Set = groups
        .iter()
        .flat_map(|g| data.shift_group_members(g))
        .filter(|name| {
            data.operators
                .get(name)
                .is_some_and(|op| !op.room.starts_with("dorm") && returned(op))
        })
        .collect();
    if names.is_empty() {
        return;
    }
    let prune = |plan: &mut Plan| {
        plan.retain(|room, row| {
            if !room.starts_with("dorm") {
                return true;
            }
            for name in row.iter_mut() {
                if names.contains(name.as_str()) {
                    *name = "Current".into();
                }
            }
            row.iter().any(|n| !matches!(n.as_str(), "Current" | ""))
        })
    };
    prune(&mut task.plan);
    if let Some(intent) = &mut task.details.backup_shift_intent {
        prune(intent);
    }
    prune(&mut task.details.dorm_fill_plan);
    task.details
        .group_shift_expected
        .retain(|position, name| !position.starts_with("dorm") || !names.contains(name.as_str()));
    for group in groups {
        task.details.group_shift_transitions.shift_remove(&group);
    }
}
