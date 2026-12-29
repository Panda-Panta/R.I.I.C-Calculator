//! Convert bed reservations into physical room arrangements.
use super::super::{
    alpha::alpha_prioritize_recovery,
    data::{Data, arrangement_group_transitions},
};
use super::{slot, write_slot};
use crate::{Plan, Set};

pub fn try_reorder(data: &mut Data, new_plan: &Plan) -> Option<Plan> {
    try_reorder_indexed(data, new_plan, None)
}

pub(super) fn try_reorder_indexed(
    data: &mut Data,
    new_plan: &Plan,
    occupants: Option<&mut Vec<usize>>,
) -> Option<Plan> {
    if !new_plan.is_empty() {
        for bed in &mut data.dorms {
            if new_plan.values().any(|row| row.contains(&bed.name)) {
                bed.reset();
            }
        }
    }
    if data.alpha {
        let indices = if let Some(indices) = occupants {
            indices.resize(data.dorms.len(), usize::MAX);
            indices.as_mut_slice()
        } else {
            &mut []
        };
        return Some(alpha_reorder(data, new_plan, indices));
    }
    if !data.plan.keys().any(|room| room.starts_with("dorm")) {
        return None;
    }

    // The picker interprets a non-resident already at full mood as a Free card.
    // Promote names between effective beds without mutating the actual ledger.
    let empty = Set::default();
    let mut destinations = Vec::new();
    let mut names = Vec::new();
    for bed in &data.dorms {
        let mut projected = bed.clone();
        if data
            .operators
            .get(&bed.name)
            .is_some_and(|op| op.mood >= op.upper_limit && !op.room.starts_with("dorm"))
        {
            projected.name.clear();
            projected.time_micros = None;
        }
        if data.effective_free_slot(&projected, &empty, &empty) {
            destinations.push(&bed.position);
            names.push(projected.name);
        }
    }
    let priorities = &data.resting_priority_names;
    names.sort_by_key(|name| {
        if !name.is_empty()
            && let Some(index) = priorities.iter().position(|p| p == name)
        {
            return index;
        }
        priorities.len()
            + match data
                .operators
                .get(name)
                .filter(|op| op.is_high())
                .map(|op| op.resting_priority.as_str())
            {
                Some("high") => 0,
                Some("standby") => 2,
                Some(_) => 1,
                None => 3,
            }
    });
    let mut plan = Plan::default();
    for (name, (room, index)) in names.into_iter().zip(destinations) {
        if let Some(op) = data.operators.get(&name)
            && (op.current_room != *room || op.current_index != *index as i32)
        {
            write_slot(&mut plan, room, 5, *index, &name);
        }
    }
    Some(plan)
}

fn alpha_reorder(data: &Data, new_plan: &Plan, occupants: &mut [usize]) -> Plan {
    let (mut active, mut inactive) = (Set::default(), Set::default());
    // Permanent beds do not consult group transitions for eligibility.
    if !new_plan.is_empty() && data.dorms.iter().any(|b| b.auto_free) {
        for (group, rest) in arrangement_group_transitions(data, new_plan) {
            if rest {
                active.insert(group);
            } else {
                inactive.insert(group);
            }
        }
    }
    let mut result = Plan::default();
    let effective = |b: &&super::super::data::Dorm| {
        !b.name.is_empty() && data.effective_free_slot(b, &inactive, &active)
    };
    for (i, bed) in data.dorms.iter().enumerate() {
        if bed.name.is_empty() {
            continue;
        }
        let (room, index) = &bed.position;
        // Reservations and physical movements can change independently.
        // Validate the key at this index and always read the live position.
        let op = if let Some(cached) = occupants.get_mut(i) {
            if let Some((name, op)) = data.operators.get_index(*cached)
                && *name == bed.name
            {
                op
            } else if let Some((next, _, op)) = data.operators.get_full(&bed.name) {
                *cached = next;
                op
            } else {
                continue;
            }
        } else if let Some(op) = data.operators.get(&bed.name) {
            op
        } else {
            continue;
        };
        if op.current_room == *room && op.current_index == *index as i32
            || !data.effective_free_slot(bed, &inactive, &active)
        {
            continue;
        }
        write_slot(&mut result, room, data.plan[room].len(), *index, &bed.name);
        // Do not vacate the old bed when another reservation already targets it.
        let from = &op.current_room;
        if data.dynamic_dorm_position(from, op.current_index, "")
            && !data
                .dorms
                .iter()
                .filter(effective)
                .any(|b| b.position.0 == *from && b.position.1 as i32 == op.current_index)
            && slot(&data.plan, from, op.current_index).is_some()
        {
            write_slot(
                &mut result,
                from,
                data.plan[from].len(),
                op.current_index as usize,
                "Free",
            );
        }
    }
    if result.is_empty() && new_plan.is_empty() {
        return result;
    }
    alpha_prioritize_recovery(
        data,
        result,
        new_plan,
        &Set::default(),
        &Set::default(),
        false,
    )
}
