//! Select covers while preserving unfinished personal and group recovery.
use super::{at_post, placeholder, remove_current_rows, set_slot, slot, working};
use crate::mower::{
    backup::forced_work_groups,
    data::{Data, Op, dorm_candidate_mood_for_op, same_group_primary_replacement},
    meta::{
        active_urgent_recovery_names, group_recovery_deadline, group_recovery_workers,
        recovery_mood_complete,
    },
    preview::covered_recovery_pending,
};
use crate::{Plan, Set};
type GroupNames<'a> = indexmap::IndexSet<&'a str, rustc_hash::FxBuildHasher>;

/// Forced work cancels a group wait. A personal full-rest constraint still applies.
pub(super) fn active_group_recovery(data: &mut Data) -> Set {
    let mut required = Set::default();
    if !data.alpha || data.group_recovery_full_members.is_empty() {
        return required;
    }
    let working = forced_work_groups(data);
    // Computing a deadline can consume or replace the saved group entry.
    let groups: Vec<_> = data.group_recovery_full_members.keys().cloned().collect();
    for group in groups {
        if data.group_shift_state.get(&group) == Some(&false) || working.contains(&group) {
            continue;
        }
        required.extend(group_recovery_deadline(data, &group).required_names);
    }
    required
}

fn unfinished_full_rest(data: &Data, required: &Set, op: &Op) -> bool {
    op.is_high()
        && (op.rest_in_full || required.contains(&op.name))
        && !op.workaholic
        && !op.room.starts_with("dorm")
        && !working(op)
        && !(op.rest_mood_limit && data.rest_mood_complete(&op.name))
        && dorm_candidate_mood_for_op(data, op).is_some_and(|mood| mood < op.upper_limit)
}

pub fn off_duty_full_recovery_members(data: &Data, required: &Set) -> Set {
    if !data.alpha {
        return Set::default();
    }
    data.operators
        .values()
        .filter(|op| unfinished_full_rest(data, required, op))
        .map(|op| op.name.clone())
        .collect()
}

pub(super) fn refresh_expiry(op: &Op) -> Option<i64> {
    let interval = match op.native_name.as_str() {
        "歌蕾蒂娅" | "见行者" => 1_800_000_000,
        _ => 9_000_000_000,
    };
    op.time_stamp_micros
        .map(|stamp| stamp.saturating_add(interval))
}

pub(super) fn covered(data: &Data, op: &Op) -> bool {
    !data.backup_explicit_tasks.is_empty() && covered_recovery_pending(data, op)
}

pub fn not_valid(data: &Data, op: &Op) -> bool {
    if !op.is_high() {
        return false;
    }
    if op.is_resting()
        && data.alpha
        && dorm_candidate_mood_for_op(data, op).is_some_and(|m| m < op.upper_limit)
    {
        return false;
    }
    if !working(op) && covered(data, op) {
        return false;
    }
    if op.workaholic {
        return !at_post(op);
    }
    if op.is_resting() && !op.room.starts_with("dorm") {
        return op.mood == -1. || op.mood == 24.;
    }
    !at_post(op) || refresh_expiry(op).is_none_or(|ts| ts < data.now_micros)
}

pub fn is_dorm_replacement(data: &Data, name: &str) -> bool {
    let Some(op) = data.operators.get(name).filter(|op| op.is_resting()) else {
        return false;
    };
    if data.alpha {
        return data.dorm_replacement_for_slot(name, &op.current_room, op.current_index);
    }
    slot(&data.plan, &op.current_room, op.current_index)
        .and_then(|id| data.operators.get(id))
        .is_some_and(|resident| {
            !resident.group.is_empty()
                && resident.native_name != "菲亚梅塔"
                && resident
                    .replacement
                    .iter()
                    .any(|replacement| replacement == name)
        })
}

fn add_workers(data: &Data, group: &str, names: &mut Set) {
    for op in data.operators.values().filter(|op| op.bound_to(group)) {
        if !op.room.starts_with("dorm") && !op.workaholic {
            names.insert(op.name.clone());
        }
    }
}

fn protected_recovery(data: &Data, required: &Set) -> Set {
    if !data.alpha {
        return Set::default();
    }
    let mut protected = active_urgent_recovery_names(data);
    let mut groups = GroupNames::default();
    // Only a resting or unassigned full-rest worker can protect a group.
    // Other groups never need a recovery-worker list in this branch.
    for op in data.operators.values() {
        if unfinished_full_rest(data, required, op) {
            protected.insert(op.name.clone());
        }
        if !op.rest_in_full || working(op) {
            continue;
        }
        if op.multi_group() {
            for binding in &op.group_bindings {
                if !binding.group.is_empty() {
                    groups.insert(binding.group.as_str());
                }
            }
        } else if !op.group.is_empty() {
            groups.insert(op.group.as_str());
        }
    }
    for group in groups {
        let workers = group_recovery_workers(data, group);
        if workers.iter().any(|op| op.is_resting())
            && workers.iter().any(|op| {
                op.rest_in_full
                    && (op.mood_is_prediction
                        || !recovery_mood_complete(data, Some(op))
                            && !(op.current_room.is_empty()
                                && op.rest_mood_limit
                                && data.rest_mood_complete(&op.name)))
            })
        {
            add_workers(data, group, &mut protected);
        }
    }
    // Expand just the initial set. Members introduced by this expansion do
    // not start another, possibly unrelated, group recovery.
    for index in 0..protected.len() {
        let Some(op) = data.operators.get(&protected[index]) else {
            continue;
        };
        if !op.group.is_empty() && data.is_group_shift_anchor(op) {
            add_workers(data, &op.group, &mut protected);
        }
    }
    protected
}

fn resting_workers(data: &Data) -> Set {
    let mut resting = Set::default();
    let mut groups = GroupNames::default();
    for op in data.operators.values() {
        if !op.is_high()
            || op.workaholic
            || op.room.starts_with("dorm")
            || !op.is_resting() && !covered(data, op)
        {
            continue;
        }
        // As with an ordered ledger converted to a map, the final bed
        // wins if a transfer left two observations for the same person.
        let end = data
            .dorms
            .iter()
            .chain(&data.group_dorms)
            .rev()
            .find(|bed| !bed.name.is_empty() && bed.name == op.name)
            .and_then(|bed| bed.time_micros);
        let unfinished = match end {
            Some(end) => end > data.now_micros,
            None => {
                let mood = if data.alpha {
                    dorm_candidate_mood_for_op(data, op)
                } else {
                    Some(op.mood)
                };
                mood.is_some_and(|m| m >= 0. && m < op.upper_limit)
            }
        };
        if unfinished {
            resting.insert(op.name.clone());
            if !op.group.is_empty() && (!data.alpha || data.is_group_shift_anchor(op)) {
                groups.insert(op.group.as_str());
            }
        }
    }
    for group in groups {
        let members = || {
            data.operators.values().filter(|op| {
                if data.alpha {
                    op.bound_to(group)
                } else {
                    op.group == group
                }
            })
        };
        let has_worker = members().any(|op| {
            if op.room.starts_with("dorm") || op.workaholic {
                return false;
            }
            if data.alpha {
                return data.is_group_shift_anchor(op) && working(op);
            }
            !op.is_resting()
                && !(op.current_room.is_empty()
                    && (data.can_standby(op)
                        || op.time_stamp_micros.is_some() && op.mood >= op.upper_limit))
        });
        if has_worker {
            for op in data.operators.values().filter(|op| op.group == group) {
                if !covered(data, op) {
                    resting.shift_remove(&op.name);
                }
            }
        } else {
            for op in members() {
                if !op.room.starts_with("dorm") && !op.workaholic && !resting.contains(&op.name) {
                    resting.insert(op.name.clone());
                }
            }
        }
    }
    resting
}

fn reserved_workers(data: &Data, plan: &Plan, resting: &Set) -> Set {
    let mut reserved: Set = plan
        .values()
        .flatten()
        .filter(|name| !placeholder(name) && !resting.contains(*name))
        .cloned()
        .collect();
    for op in data.operators.values().filter(|op| working(op)) {
        let target = slot(plan, &op.current_room, op.current_index).unwrap_or("Current");
        if target == "Current"
            || target == op.name
            || resting.contains(target) && data.operators[target].replacement.contains(&op.name)
        {
            reserved.insert(op.name.clone());
        }
    }
    reserved
}

fn available_cover(
    data: &Data,
    op: &Op,
    original: &Plan,
    resting: &Set,
    reserved: &Set,
) -> Option<String> {
    data.replacement_candidates(op).into_iter().find(|name| {
        let Some(cover) = data.operators.get(name) else {
            return false;
        };
        if cover.is_high()
            && (!data.alpha || !same_group_primary_replacement(data, op, name, &op.group))
            || reserved.contains(name)
            || resting.contains(name)
            || data.excluded_candidates.contains(name)
            || is_dorm_replacement(data, name)
            || data.busy_resting_names.contains(name)
            || data.alpha && data.replacement_exhausted(name, Some(op))
        {
            return false;
        }
        if !working(cover) || cover.current_room == op.room {
            return true;
        }
        let next = slot(original, &cover.current_room, cover.current_index).unwrap_or("Current");
        !placeholder(next) && !resting.contains(next) && next != cover.name
    })
}

/// Unlike current_operator (first registered), an observed row keeps the last
/// registered occupant of a slot when an arrangement is temporarily in flight.
fn observed<'a>(data: &'a Data, room: &str, index: usize) -> Option<&'a Op> {
    data.operators
        .values()
        .rev()
        .find(|op| op.current_index == index as i32 && op.current_room == room)
}

pub fn prefer_resting_replacements(data: &Data, plan: &mut Plan, required: &Set) {
    if plan.is_empty() {
        return;
    }
    let mut resting = resting_workers(data);
    let protected = protected_recovery(data, required);
    resting.extend(protected.iter().cloned());
    if resting.is_empty() {
        return;
    }
    let mut reserved = None;
    let mut recall = Set::default();
    // Read the entire original plan while choosing covers. Delay only the
    // changed slots, and allocate the reservation set on the first vacancy.
    let mut changes = Vec::new();
    for (row, (room, names)) in plan.iter().enumerate() {
        if room.starts_with("dorm") {
            continue;
        }
        for (index, name) in names.iter().enumerate() {
            if !resting.contains(name) {
                continue;
            }
            let op = &data.operators[name];
            if *room != op.room || index as i32 != op.index {
                continue;
            }
            if observed(data, room, index).is_some_and(|actual| {
                actual.name == *name
                    || op.replacement.contains(&actual.name)
                        && !data.excluded_candidates.contains(&actual.name)
            }) {
                changes.push((row, index, String::from("Current")));
                continue;
            }
            let reserved = reserved.get_or_insert_with(|| reserved_workers(data, plan, &resting));
            if let Some(candidate) = available_cover(data, op, plan, &resting, reserved) {
                reserved.insert(candidate.clone());
                changes.push((row, index, candidate));
            } else if protected.contains(name) {
                changes.push((row, index, String::from("Current")));
            } else if !op.group.is_empty() && (!data.alpha || data.is_group_shift_anchor(op)) {
                recall.insert(op.group.clone());
            } else if data.alpha && op.exhaust_require && op.rest_in_full {
                changes.push((row, index, String::from("Current")));
            }
        }
    }
    for (row, index, next) in changes {
        plan[row][index] = next;
    }
    for group in recall {
        for op in data.operators.values().filter(|op| op.group == group) {
            if !op.room.starts_with("dorm") {
                set_slot(plan, &data.plan, &op.room, op.index, &op.name);
            }
        }
    }
    for (room, names) in plan.iter_mut() {
        for (index, name) in names.iter_mut().enumerate() {
            if !placeholder(name)
                && observed(data, room, index).is_some_and(|actual| {
                    actual.name == *name
                        && !(data.alpha
                            && refresh_expiry(actual).is_none_or(|ts| ts < data.now_micros))
                })
            {
                "Current".clone_into(name);
            }
        }
    }
    remove_current_rows(plan);
}
