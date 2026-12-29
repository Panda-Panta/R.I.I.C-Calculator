//! Conditional Free slots are recovery quotas, independent of physical bed order.
//! Based on Mower alpha 94a49b4c, Operators.dorm_capacity_allows (MIT).
use super::{Data, Dorm, Map, Op, Plan, Set, alpha_resting_tier, at, effective, occupant};
use crate::mower::data::{arrangement_group_transitions, match_replacements};

pub(super) fn offers_free(op: &Op) -> bool {
    op.replacement.iter().any(|n| n == "Free")
        || op
            .group_bindings
            .iter()
            .any(|b| b.replacement.iter().any(|n| n == "Free"))
}

pub fn may_have_conditional_beds(data: &Data) -> bool {
    data.has_referenced_replacement("Free")
        || data
            .operators
            .values()
            .any(|op| op.native_name == "菲亚梅塔" && offers_free(op))
}

pub(super) fn has_conditional_dorm(data: &Data) -> bool {
    data.plan.iter().any(|(room, row)| {
        room.starts_with("dorm")
            && row
                .iter()
                .any(|name| name != "Free" && data.operators.get(name).is_some_and(offers_free))
    })
}

fn projected_groups(
    data: &Data,
    plan: &Plan,
    active_groups: &Set,
    transitions: &Map<bool>,
) -> (Set, Set) {
    let mut merged = data.pending_group_transitions.clone();
    merged.extend(transitions.iter().map(|(g, &v)| (g.clone(), v)));
    if !plan.is_empty() {
        merged.extend(arrangement_group_transitions(data, plan))
    }
    merged.extend(active_groups.iter().map(|g| (g.clone(), true)));
    let (mut inactive, mut active) = (Set::default(), Set::default());
    for (group, resting) in merged {
        if resting {
            active.insert(group);
        } else {
            inactive.insert(group);
        }
    }
    (inactive, active)
}

pub(super) fn slot_effective(data: &Data, bed: &Dorm, groups: &Set, plan: &Plan) -> bool {
    match at(&data.plan, &bed.position.0, bed.position.1) {
        None => return false,
        Some("Free") => return true,
        _ if !bed.auto_free => return false,
        _ => (),
    }
    if data.pending_group_transitions.is_empty() && plan.is_empty() && groups.is_empty() {
        return effective(data, bed);
    }
    let (inactive, active) = projected_groups(data, plan, groups, &Map::default());
    data.effective_free_slot(bed, &inactive, &active)
}

fn conditional_groups(data: &Data, owner: &str, active: &Set, inactive: &Set) -> Set {
    let mut allowed = Set::default();
    if let Some(op) = data.operators.get(owner) {
        let mut add = |group: &str| {
            if op.replacements_for_group(group).iter().any(|n| n == "Free")
                && !inactive.contains(group)
                && (active.contains(group) || data.group_is_resting(group))
            {
                allowed.insert(group.to_owned());
            }
        };
        if op.multi_group() {
            for binding in &op.group_bindings {
                add(&binding.group)
            }
        } else {
            add(&op.group)
        }
    }
    allowed
}

fn eligible_for(op: Option<&Op>, groups: &Set) -> bool {
    let Some(op) = op else { return false };
    if groups.is_empty() || !op.is_high() || op.room.starts_with("dorm") {
        return false;
    }
    if op.multi_group() {
        op.group_bindings
            .iter()
            .any(|binding| groups.contains(&binding.group))
    } else {
        groups.contains(&op.group)
    }
}

pub fn dorm_capacity_allows(
    data: &Data,
    name: &str,
    position: (&str, usize),
    plan: &Plan,
    active_groups: &Set,
    group_transitions: &Map<bool>,
) -> bool {
    // Owners with no Free alternative cannot make a conditional quota, even
    // if the same marker occurs in the replacement list of a non-dorm post.
    if !data.alpha || !has_conditional_dorm(data) || alpha_resting_tier(data, name) > 3 {
        return true;
    }
    let (inactive, active) = projected_groups(data, plan, active_groups, group_transitions);
    let moving: std::collections::HashSet<&str> = plan
        .values()
        .flatten()
        .map(String::as_str)
        .filter(|n| occupant(n))
        .collect();
    let mut capacities: Vec<Option<Set>> = Vec::new();
    let mut residents: Vec<&str> = Vec::new();
    for (room, row) in &data.plan {
        if !room.starts_with("dorm") {
            continue;
        }
        for (index, owner) in row.iter().enumerate() {
            let actual = data
                .current_operator(room, index)
                .map_or("", |op| op.name.as_str());
            let temporary;
            let bed = if let Some(bed) = data
                .dorms
                .iter()
                .rev()
                .find(|b| b.position.0 == *room && b.position.1 == index)
            {
                bed
            } else {
                temporary = Dorm {
                    position: (room.clone(), index),
                    name: actual.to_owned(),
                    auto_free: true,
                    ..Default::default()
                };
                &temporary
            };
            if !data.effective_free_slot(bed, &inactive, &active) {
                continue;
            }
            capacities.push(
                (owner != "Free").then(|| conditional_groups(data, owner, &active, &inactive)),
            );
            let resident = if (room.as_str(), index) == position {
                name
            } else {
                match at(plan, room, index).unwrap_or("Current") {
                    "Current" if actual == name || moving.contains(actual) => "",
                    "Current" => actual,
                    explicit => explicit,
                }
            };
            if !resident.is_empty()
                && resident != owner
                && data.operators.contains_key(resident)
                && alpha_resting_tier(data, resident) <= 3
            {
                residents.push(resident);
            }
        }
    }
    residents.push(name);
    residents.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    residents.dedup();
    if residents.len() > capacities.len() {
        return false;
    }
    if capacities.iter().all(Option::is_none) {
        return true;
    }
    let preferred: Set = capacities
        .iter()
        .enumerate()
        .filter(|(_, c)| c.is_some())
        .map(|(i, _)| i.to_string())
        .collect();
    let mut choices = Plan::default();
    for resident in residents {
        let op = data.operators.get(resident);
        choices.insert(
            resident.to_owned(),
            capacities
                .iter()
                .enumerate()
                .filter(|(_, cap)| cap.as_ref().is_none_or(|groups| eligible_for(op, groups)))
                .map(|(i, _)| i.to_string())
                .collect(),
        );
    }
    match_replacements(&choices, false, &preferred).is_some()
}
