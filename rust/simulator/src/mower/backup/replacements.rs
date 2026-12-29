//! Mower alpha ab0a4e5 preserve_backup_replacements and
//! 80c97ee604375af144090656ef84b083acd6dc7f restored group members (MIT).
use super::super::{
    alpha::{alpha_position, dorm_task_reservations},
    data::{
        Data, Dorm, Op, match_replacements, resting_binding_groups, same_group_primary_replacement,
        shared_replacements,
    },
    ordinary::{RestingOptions, get_resting_plan},
    queue::{Kind, Task},
    rooms::project_arrangements,
};
use crate::{Map, Plan, Set};

type Position = (String, usize);

pub(super) fn assign(plan: &mut Plan, data: &Data, room: &str, index: usize, name: &str) {
    if let Some(slots) = data.plan.get(room)
        && index < slots.len()
    {
        let row = plan
            .entry(room.to_string())
            .or_insert_with(|| vec!["Current".into(); slots.len()]);
        if row.len() < slots.len() {
            row.resize(slots.len(), "Current".into());
        }
        row[index] = name.to_owned();
    }
}

pub(super) fn explicit(name: &str) -> bool {
    !matches!(name, "" | "Current" | "Free")
}

pub(super) fn joins_resting(previous: &Data, next: &Data, owner: &Op, protected: &Set) -> bool {
    previous
        .operators
        .get(&owner.name)
        .is_none_or(|op| !op.is_high() || op.group != owner.group)
        && next.is_group_shift_anchor(owner)
        && !owner.group.is_empty()
        && next.group_is_resting(&owner.group)
        && (owner.current_room.is_empty() || owner.is_resting())
        && !protected.contains(&owner.name)
}

// Extend the already maximal cover matching with the owner's return as a
// last resort. Keep candidate preference stable when displacing a cover.
fn reserve(name: &str, options: &Plan, owners: &mut Map<String>, seen: &mut Set) -> bool {
    for cover in &options[name] {
        if !owners.contains_key(cover) {
            owners.insert(cover.clone(), name.into());
            return true;
        }
    }
    for cover in &options[name] {
        if !seen.insert(cover.clone()) {
            continue;
        }
        let owner = owners[cover].clone();
        if reserve(&owner, options, owners, seen) {
            owners.insert(cover.clone(), name.into());
            return true;
        }
    }
    false
}

pub(super) fn preserve(
    data: &Data,
    plan: &mut Plan,
    positions: &[Position],
    previous_dorms: &[Dorm],
) -> bool {
    if positions.is_empty() {
        return true;
    }
    let mut owners = Map::default();
    for (room, index) in positions {
        if plan
            .get(room)
            .and_then(|row| row.get(*index))
            .is_none_or(|n| n == "Current")
        {
            owners.insert(data.plan[room][*index].clone(), (room.clone(), *index));
        }
    }
    let assigned: Set = plan
        .values()
        .flatten()
        .filter(|n| explicit(n))
        .cloned()
        .collect();
    let mut reserved = assigned.clone();
    reserved.extend(data.reserved_product_replacements.iter().cloned());
    let beds: Map<_> = previous_dorms
        .iter()
        .filter(|d| !d.name.is_empty())
        .map(|d| (format!("{}_{}", d.position.0, d.position.1), &d.name))
        .collect();
    let mut movable = Set::default();
    for (room, row) in plan.iter() {
        for (index, name) in row.iter().enumerate() {
            if name != "Current"
                && data
                    .current_operator(room, index)
                    .is_none_or(|op| op.name != *name)
            {
                movable.insert(format!("{room}_{index}"));
            }
        }
    }
    let mut options = Plan::default();
    let mut changes = vec![];
    for (name, (room, index)) in &owners {
        let owner = &data.operators[name];
        let actual = data.current_operator(room, *index);
        if actual.is_some_and(|op| op.name == *name) {
            continue;
        }
        let key = format!("{room}_{index}");
        if data.reserved_product_beds.contains_key(&key) {
            if let Some(op) = actual
                && owner.replacement.contains(&op.name)
            {
                reserved.insert(op.name.clone());
                continue;
            }
            return false;
        }
        if room.starts_with("dorm")
            && !owner.group.is_empty()
            && owner.replacement.iter().any(|n| n == "Free")
        {
            if actual.is_none() {
                changes.push((room.clone(), *index, "Free".to_owned()));
            }
            continue;
        }
        options.insert(name.clone(), vec![]);
        movable.insert(key);
    }

    let transitions = Map::default();
    for (name, choices) in &mut options {
        let owner = &data.operators[name];
        let (room, index) = &owners[name];
        let mut candidates = if owner.multi_group() {
            shared_replacements(owner, &resting_binding_groups(data, owner, &transitions))
                .into_iter()
                .filter(|n| n != "Free")
                .collect()
        } else {
            data.replacement_candidates(owner)
        };
        if let Some(actual) = data.current_operator(room, *index)
            && let Some(i) = candidates.iter().position(|c| *c == actual.name)
        {
            candidates[..=i].rotate_right(1);
        }
        let key = format!("{room}_{index}");
        for candidate in candidates {
            let Some(cover) = data.operators.get(&candidate) else {
                continue;
            };
            if cover.current_room == *room
                && cover.current_index == *index as i32
                && !assigned.contains(&candidate)
            {
                choices.push(candidate);
                continue;
            }
            if reserved.contains(&candidate)
                || owners.contains_key(&candidate)
                || data.is_run_order_replacement(&candidate)
                || data.excluded_candidates.contains(&candidate)
                || data.busy_resting_names.contains(&candidate)
                || cover.is_high()
                    && (!same_group_primary_replacement(data, owner, &candidate, &owner.group)
                        || cover.current_room == cover.room && cover.current_index == cover.index)
                || data.replacement_exhausted(&candidate, Some(owner))
                || cover.rest_in_full
                    && cover.is_resting()
                    && cover.current_mood(data.now_micros) < cover.upper_limit
            {
                continue;
            }
            if !movable.contains(&format!("{}_{}", cover.current_room, cover.current_index))
                && (data.dorm_replacement_for_slot(
                    &candidate,
                    &cover.current_room,
                    cover.current_index,
                ) || !cover.current_room.is_empty() && !cover.is_resting())
            {
                continue;
            }
            if beds.get(&key).is_some_and(|n| **n != candidate) {
                continue;
            }
            choices.push(candidate);
        }
    }

    let Some(matching) = match_replacements(&options, true, &Set::default()) else {
        return false;
    };
    let mut cover_owners: Map<_> = matching
        .into_iter()
        .map(|(name, cover)| (cover, name))
        .collect();
    for (name, choices) in &mut options {
        let owner = &data.operators[name];
        let (room, index) = &owners[name];
        if !reserved.contains(name)
            && !data.busy_resting_names.contains(name)
            && (!owner.multi_group()
                || resting_binding_groups(data, owner, &transitions).is_empty())
            && !data
                .reserved_product_beds
                .contains_key(&format!("{}_{}", owner.current_room, owner.current_index))
            && (owner.current_room.is_empty() || owner.is_resting())
            && !beds.contains_key(&format!("{room}_{index}"))
        {
            choices.push(name.clone());
        }
    }
    for name in options.keys() {
        if !cover_owners.values().any(|n| n == name)
            && !reserve(name, &options, &mut cover_owners, &mut Set::default())
        {
            return false;
        }
    }
    for (cover, name) in cover_owners {
        let (room, index) = &owners[&name];
        changes.push((room.clone(), *index, cover));
    }
    for (room, index, name) in changes {
        if data
            .current_operator(&room, index)
            .is_none_or(|op| op.name != name)
        {
            assign(plan, data, &room, index, &name);
        }
    }
    true
}

/// A restored primary joins an already-resting group only if both a legal
/// cover and a bed can be reserved in the same private projection.
pub(super) fn preserve_joins(
    data: &Data,
    plan: &mut Plan,
    positions: &[Position],
    previous_dorms: &[Dorm],
    joining: &Set,
    tasks: &[Task],
    protected: &Set,
) -> bool {
    let pending_tasks = tasks
        .iter()
        .filter(|t| t.kind != Kind::ShiftOn || t.product_shift_locked)
        .cloned()
        .collect::<Vec<_>>();
    let mut reserved = dorm_task_reservations(data, &pending_tasks);
    let explicit_names: Set = plan
        .values()
        .flatten()
        .filter(|n| explicit(n))
        .cloned()
        .collect();
    for (room, row) in plan.iter().filter(|(r, _)| r.starts_with("dorm")) {
        for (i, n) in row.iter().enumerate() {
            if n != "Current" {
                reserved.slots.insert(alpha_position(room, i));
            }
        }
    }
    let mut projection = project_arrangements(data, &[]);
    let mut pending = plan.clone();
    projection
        .reserved_product_replacements
        .extend(reserved.names.iter().chain(protected).cloned());
    if !preserve(&projection, &mut pending, positions, previous_dorms) {
        return false;
    }
    let mut simulation = project_arrangements(&projection, &[&pending]);
    let mut missing = joining
        .iter()
        .filter(|name| {
            let op = &simulation.operators[*name];
            !op.group.is_empty()
                && simulation.group_is_resting(&op.group)
                && !explicit_names.contains(*name)
                && simulation.get_dorm_by_name(name).is_none()
                && !(op.current_room.is_empty()
                    && op.time_stamp_micros.is_some()
                    && op.mood >= op.upper_limit)
        })
        .cloned()
        .collect::<Vec<_>>();
    missing.sort();
    if missing.iter().any(|n| {
        let op = &simulation.operators[n];
        reserved.names.contains(n) || reserved.slots.contains(&alpha_position(&op.room, op.index))
    }) {
        return false;
    }
    if !missing.is_empty() {
        let mut existing = pending
            .values()
            .flatten()
            .filter(|n| explicit(n))
            .cloned()
            .collect();
        let mut options = RestingOptions {
            mastery_busy: protected
                .iter()
                .chain(&simulation.busy_resting_names)
                .cloned()
                .collect(),
            reserved_slots: reserved.slots,
            ..Default::default()
        };
        if !get_resting_plan(
            &mut simulation,
            &missing,
            &mut existing,
            &mut pending,
            &mut options,
        ) {
            return false;
        }
        for bed in simulation.all_dorms().filter(|d| missing.contains(&d.name)) {
            assign(
                &mut pending,
                data,
                &bed.position.0,
                bed.position.1,
                &bed.name,
            );
        }
    }
    *plan = pending;
    true
}
