//! Default and alpha dorm assignment. The default branch follows Mower
//! c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
use super::capacity::{has_conditional_dorm, slot_effective};
use super::order::single_bed_cost;
use super::{
    Data, Dorm, Map, Op, Plan, Set, actual, actual_at, alpha_bed_takeover_allowed,
    alpha_full_dorm_filler, alpha_full_dynamic_candidate, alpha_resting_key, alpha_resting_tier,
    at, compare_keys, dorm_capacity_allows, dorm_isolation_cost, effective, key,
    order_alpha_dorm_indices, write_bed,
};
use crate::mower::data::{
    dorm_candidate_mood_for_op, has_resting_mood, rescue_mood_threshold, resting_mood,
};
use std::collections::HashSet;

pub fn alpha_slot_takable(
    data: &Data,
    bed: &Dorm,
    requester: Option<&str>,
    active_groups: Option<&Set>,
    plan: Option<&Plan>,
) -> bool {
    let empty_groups = Set::default();
    let empty_plan = Plan::default();
    let groups = active_groups.unwrap_or(&empty_groups);
    let plan = plan.unwrap_or(&empty_plan);
    let requester = requester.filter(|n| !n.is_empty());
    if !slot_effective(data, bed, groups, plan) {
        return false;
    }
    if let Some(name) = requester
        && !dorm_capacity_allows(
            data,
            name,
            (&bed.position.0, bed.position.1),
            plan,
            groups,
            &Map::default(),
        )
    {
        return false;
    }
    if !data.reserved_product_beds.is_empty()
        && let Some(reserved) = data.reserved_product_beds.get(&key(bed))
        && !reserved.is_empty()
        && Some(reserved.as_str()) != requester
        && !requester.is_some_and(|n| matches!(alpha_resting_tier(data, n), 3 | 5 | 6))
    {
        return false;
    }
    let resident = if bed.name.is_empty() {
        let name = actual(data, bed);
        if name.is_empty() || !data.recovery_dorm(bed, name) {
            return true;
        }
        name
    } else {
        bed.name.as_str()
    };
    let Some(incoming) = requester else {
        return false;
    };
    data.operators
        .get(resident)
        .is_some_and(|op| actual_at(op, bed))
        && !data.free_room_excluded(resident)
        && alpha_bed_takeover_allowed(data, incoming, resident)
}

pub fn alpha_find_dorm_slot(
    data: &Data,
    name: &str,
    used: &HashSet<usize>,
    active_groups: Option<&Set>,
    plan: Option<&Plan>,
    reserved_slots: Option<&Set>,
) -> Option<usize> {
    let tier = alpha_resting_tier(data, name);
    if tier == 7 || data.rest_mood_complete(name) {
        return None;
    }
    let indices = order_alpha_dorm_indices(data, active_groups);
    let start = if tier <= 1 || data.dorm_order.iter().any(|room| room.ends_with("_low")) {
        0
    } else {
        data.plan
            .keys()
            .filter(|room| room.starts_with("dorm"))
            .count()
    };
    let empty_groups = Set::default();
    let empty_plan = Plan::default();
    let groups = active_groups.unwrap_or(&empty_groups);
    let plan = plan.unwrap_or(&empty_plan);
    let compatible: Vec<_> = if data
        .operators
        .get(name)
        .is_some_and(|op| op.single_recovery_manager)
    {
        indices
            .iter()
            .map(|&i| &data.dorms[i])
            .filter(|b| slot_effective(data, b, groups, plan))
            .collect()
    } else {
        Vec::new()
    };
    let mut best = None;
    for step in 0..indices.len() {
        let i = indices[(start + step) % indices.len()];
        let bed = &data.dorms[i];
        if used.contains(&i)
            || reserved_slots.is_some_and(|set| !set.is_empty() && set.contains(&key(bed)))
            || !alpha_slot_takable(data, bed, Some(name), active_groups, Some(plan))
        {
            continue;
        }
        let isolation =
            dorm_isolation_cost(data, name, &bed.position.0, Some(bed.position.1), plan);
        let single = single_bed_cost(bed, &compatible);
        // Prefer an empty bed, then an observed full filler. Among occupied
        // beds, the resident's tier takes precedence over isolation.
        let score = if bed.name.is_empty() {
            (0, 0, single, 0, isolation as f64)
        } else {
            let (rank, gap) = alpha_resting_key(data, &bed.name);
            (
                if alpha_full_dorm_filler(data, &bed.name) {
                    1
                } else {
                    2
                },
                -(rank as i8),
                single,
                isolation,
                -gap,
            )
        };
        if best.is_none_or(|(_, previous)| score < previous) {
            best = Some((i, score));
            if score == (0, 0, 0, 0, 0.) {
                break;
            }
        }
    }
    best.map(|(i, _)| i)
}

pub fn standby_can_yield(data: &Data, op: &Op) -> bool {
    data.can_standby(op)
        && has_resting_mood(Some(op), data.now_micros)
        && resting_mood(Some(op), data.now_micros) >= rescue_mood_threshold(op, &data.policy)
}

/// A low-priority vacancy count can be negative when too many residents
/// occupy the ordinary pool. The default policy also records timed-out rests.
pub fn available_free(data: &mut Data, kind: &str, now: Option<i64>) -> i32 {
    let now = now.unwrap_or(data.now_micros);
    let mut rooms = HashSet::new();
    let (mut total, mut high, mut low) = (0, 0, 0);
    for bed in &data.dorms {
        if !effective(data, bed) {
            continue;
        }
        rooms.insert(&bed.position.0);
        total += 1;
        let Some(op) = data.operators.get(&bed.name) else {
            continue;
        };
        let priority = if data.alpha {
            alpha_resting_tier(data, &bed.name) <= 1
        } else {
            if op.workshop {
                continue;
            }
            if bed.time_micros.is_some_and(|end| end < now) {
                if op.is_high() {
                    let op = &mut data.operators[&bed.name];
                    op.mood = op.upper_limit;
                    op.depletion_rate = 0.;
                    op.time_stamp_micros = Some(now);
                }
                continue;
            }
            op.resting_priority == "high"
        };
        if priority { high += 1 } else { low += 1 }
    }
    let count = rooms.len() as i32;
    if kind == "high" {
        (count - high).max(0)
    } else {
        total - low - count.max(high)
    }
}

pub fn active_high_resting_count(data: &Data, now: Option<i64>) -> usize {
    let now = now.unwrap_or(data.now_micros);
    data.dorms
        .iter()
        .filter(|bed| {
            effective(data, bed)
                && data.operators.get(&bed.name).is_some_and(|op| {
                    op.is_high()
                        && if data.alpha {
                            alpha_resting_tier(data, &op.name) != 6
                        } else {
                            !standby_can_yield(data, op)
                                && !op.workshop
                                && bed.time_micros.is_none_or(|end| end >= now)
                        }
                })
        })
        .count()
}

pub fn slot_takable(
    data: &Data,
    bed: &Dorm,
    protect_resting: bool,
    requester: Option<&str>,
) -> bool {
    if data.alpha {
        return alpha_slot_takable(data, bed, requester, None, None);
    }
    if !effective(data, bed) {
        return false;
    }
    let Some(op) = data.operators.get(&bed.name) else {
        return true;
    };
    if data.skip_idle_dorm_release(&op.name) {
        return false;
    }
    if bed.time_micros.is_some_and(|end| end < data.now_micros) {
        return true;
    }
    if let Some(incoming) = requester.and_then(|name| data.operators.get(name)) {
        if standby_can_yield(data, op)
            && incoming.is_high()
            && incoming.resting_priority == "high"
            && !incoming.workshop
        {
            return true;
        }
        if op.workshop {
            return !incoming.workshop
                && (incoming.is_high() || incoming.current_mood(data.now_micros) <= 22.);
        }
    }
    !op.is_high() && !(protect_resting && op.is_resting())
}

pub fn find_dorm_slot(
    data: &Data,
    name: &str,
    used: &HashSet<usize>,
    group_resting: bool,
    departing_names: Option<&Set>,
) -> Option<usize> {
    if data.alpha {
        // Ungrouped cards can be admitted before the first room read registers
        // them. Only a group request needs a roster binding at this stage.
        let active = if group_resting {
            Some(Set::from_iter([data.operators.get(name)?.group.clone()]))
        } else {
            None
        };
        return alpha_find_dorm_slot(data, name, used, active.as_ref(), None, None);
    }
    let op = data.operators.get(name)?;
    if data.rest_mood_complete(name) {
        return None;
    }
    let high = op.resting_priority == "high" && !op.workshop;
    let takeover = high || group_resting && data.can_standby(op);
    let vip = data
        .plan
        .keys()
        .filter(|room| room.starts_with("dorm"))
        .count();
    let len = data.dorms.len();
    let first = if high { len } else { vip.min(len) };
    (first..len).chain(0..first).find(|&i| {
        if used.contains(&i) {
            return false;
        }
        let b = &data.dorms[i];
        // Only a low replacement can voluntarily release an unfinished bed.
        let departing = departing_names.is_some_and(|names| names.contains(&b.name))
            && data
                .operators
                .get(&b.name)
                .is_some_and(|op| !op.is_high() && actual_at(op, b))
            && effective(data, b);
        departing || slot_takable(data, b, !takeover, Some(name))
    })
}

pub fn standby_candidates(data: &Data, names: &[String]) -> Set {
    let required = |op: &Op| {
        if data.alpha {
            !data.can_standby(op)
        } else {
            op.resting_priority == "high"
        }
    };
    let anchors: HashSet<_> = names
        .iter()
        .filter_map(|n| data.operators.get(n))
        .filter(|op| {
            !op.group.is_empty()
                && op.is_high()
                && required(op)
                && !op.workaholic
                && (data.alpha || data.policy.experimental_dorm_logic || !op.workshop)
                && !op.room.starts_with("dorm")
                && op.mood >= 0.
                && op.mood < op.upper_limit
                && op.current_mood(data.now_micros) < op.upper_limit
        })
        .map(|op| op.group.as_str())
        .collect();
    let has_anchor = data.dorms.iter().any(|b| {
        data.operators.get(&b.name).is_some_and(|op| {
            effective(data, b)
                && op.is_high()
                && required(op)
                && (!data.alpha || !data.rest_mood_complete(&op.name))
        })
    });
    names
        .iter()
        .filter_map(|n| data.operators.get(n))
        .filter(|op| {
            data.can_standby(op)
                && (anchors.contains(op.group.as_str())
                    || op.independent_rest()
                        && op
                            .group_bindings
                            .iter()
                            .any(|b| !b.group.is_empty() && anchors.contains(b.group.as_str()))
                    || op.group.is_empty() && has_anchor)
        })
        .map(|op| op.name.clone())
        .collect()
}

/// Permanent Free beds for tier 0/1 workers admit a shared ranking. Any
/// conditional quota, move from a dorm, or non-uniform cost uses projection.
pub fn try_priority_dorm_admissions(
    data: &Data,
    names: &[String],
    plan: &Plan,
    reserved_slots: &Set,
) -> Option<Vec<Dorm>> {
    if names.is_empty()
        || !data.alpha
        || data.policy.experimental_dorm_logic
        || !data.group_dorms.is_empty()
        || !data.dorm_isolation.is_empty()
        || !data.reserved_product_beds.is_empty()
        || !data.pending_group_transitions.is_empty()
        || data.has_multi_group()
        || has_conditional_dorm(data)
    {
        return None;
    }
    for (room, row) in plan {
        if room.is_empty()
            || room.starts_with("dorm")
            || row
                .iter()
                .any(|n| data.operators.get(n).is_some_and(Op::is_resting) || names.contains(n))
        {
            return None;
        }
    }
    let mut workers = Vec::with_capacity(names.len());
    for name in names {
        let op = data.operators.get(name)?;
        if op.name != *name
            || op.multi_group()
            || op.rest_mood_limit
            || op.single_recovery_manager
            || data.can_standby(op)
            || op.is_resting()
            || op.current_room == "train"
        {
            return None;
        }
        let mood = dorm_candidate_mood_for_op(data, op)?;
        if !op.upper_limit.is_finite() || mood >= op.upper_limit {
            return None;
        }
        let tier = alpha_resting_tier(data, name);
        if tier > 1 {
            return None;
        }
        workers.push((name, (tier, mood - op.upper_limit)));
    }
    let mut beds = Vec::with_capacity(data.dorms.len());
    for i in order_alpha_dorm_indices(data, None) {
        let b = &data.dorms[i];
        let (room, slot) = &b.position;
        if b.auto_free
            || !room.starts_with("dorm")
            || at(&data.plan, room, *slot) != Some("Free")
            || actual(data, b) != b.name
        {
            return None;
        }
        if !reserved_slots.is_empty() && reserved_slots.contains(&key(b)) {
            continue;
        }
        if b.name.is_empty() {
            beds.push((b, 0, (0, 0.)));
            continue;
        }
        let op = data.operators.get(&b.name)?;
        if !actual_at(op, b) || op.multi_group() {
            return None;
        }
        if data.free_room_excluded(&b.name) || !alpha_bed_takeover_allowed(data, &names[0], &b.name)
        {
            continue;
        }
        let rank = alpha_resting_key(data, &b.name);
        if !rank.1.is_finite() {
            return None;
        }
        beds.push((
            b,
            if alpha_full_dorm_filler(data, &b.name) {
                1
            } else {
                2
            },
            rank,
        ));
    }
    if beds.len() < workers.len() {
        return None;
    }
    workers.sort_by(|a, b| compare_keys(a.1, b.1));
    beds.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| compare_keys(b.2, a.2)));
    Some(
        workers
            .into_iter()
            .zip(beds)
            .map(|((name, _), (b, _, _))| Dorm {
                position: b.position.clone(),
                name: name.clone(),
                ..Default::default()
            })
            .collect(),
    )
}

pub fn assign_dorm_group(
    data: &mut Data,
    names: &[String],
    active_groups: Option<&Set>,
    departing_names: Option<&Set>,
    plan: &Plan,
    reserved_slots: &Set,
) -> Option<Vec<Dorm>> {
    let mut ordered: Vec<_> = names
        .iter()
        .filter(|n| !data.rest_mood_complete(n))
        .cloned()
        .collect();
    let optional = if ordered
        .iter()
        .any(|n| data.operators.get(n).is_some_and(|op| data.can_standby(op)))
    {
        standby_candidates(data, &ordered)
    } else {
        Set::default()
    };
    if data.alpha {
        ordered.sort_by(|a, b| {
            optional
                .contains(a)
                .cmp(&optional.contains(b))
                .then_with(|| {
                    alpha_full_dynamic_candidate(data, a)
                        .cmp(&alpha_full_dynamic_candidate(data, b))
                })
                .then_with(|| compare_keys(alpha_resting_key(data, a), alpha_resting_key(data, b)))
        });
    } else {
        ordered.sort_by_key(|n| {
            let priority = &data.operators[n].resting_priority;
            (priority == "standby", priority == "high")
        });
    }
    // Admission is atomic. Later requests see tentative assignments, while
    // the caller's plan and real beds stay untouched until the group fits.
    let mut pending = plan.clone();
    let mut used = HashSet::new();
    let mut assignments = Vec::with_capacity(ordered.len());
    for name in ordered {
        let index = if data.alpha {
            alpha_find_dorm_slot(
                data,
                &name,
                &used,
                active_groups,
                Some(&pending),
                Some(reserved_slots),
            )
        } else {
            find_dorm_slot(data, &name, &used, true, departing_names)
        };
        let Some(i) = index else {
            if optional.contains(&name) {
                continue;
            }
            return None;
        };
        used.insert(i);
        write_bed(data, &mut pending, &data.dorms[i], &name);
        assignments.push((i, name));
    }
    Some(
        assignments
            .into_iter()
            .map(|(i, name)| {
                let bed = &mut data.dorms[i];
                bed.name = name;
                bed.time_micros = None;
                bed.clone()
            })
            .collect(),
    )
}

pub fn assign_dorm(data: &mut Data, name: &str, used: &mut HashSet<usize>) -> Option<Dorm> {
    let index = find_dorm_slot(data, name, used, false, None)?;
    used.insert(index);
    let bed = &mut data.dorms[index];
    bed.name = name.to_owned();
    bed.time_micros = None;
    Some(bed.clone())
}

pub fn average_mood(data: &Data) -> f64 {
    let (mut current, mut total) = (0., 0.);
    for op in data.operators.values() {
        if !op.is_high()
            || op.workaholic
            || op.is_resting()
            || !op.group.is_empty() && (op.room.starts_with("dorm") || data.can_standby(op))
            || op.current_room.is_empty() && data.is_standby(&op.name)
        {
            continue;
        }
        current += op.current_mood(data.now_micros) - op.lower_limit;
        total += op.upper_limit - op.lower_limit;
    }
    if total != 0. { current / total } else { 0. }
}
