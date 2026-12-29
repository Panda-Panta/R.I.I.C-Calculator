//! Mower alpha 3de2b2ac6f1aeff6513b63faaeea4b2369cf8856 dorm isolation (MIT).
use super::{
    Data, Map, Plan, Set, actual_at, alpha_resting_tier, at, effective, key, occupant,
    order::BedGroups, order_alpha_dorm_indices, write_bed,
};
use crate::mower::{
    data::{has_resting_mood, resting_mood},
    rooms::project_arrangements,
};
use std::collections::HashSet;

/// Reservations share a room with physical occupants, except for people
/// explicitly moving to a different post in the tentative plan.
pub fn dorm_roommates(data: &Data, room: &str, index: Option<usize>, plan: &Plan) -> Vec<String> {
    let mut names = Vec::new();
    for slot in 0..data.plan.get(room).map_or(0, Vec::len) {
        if Some(slot) == index {
            continue;
        }
        let name = match at(plan, room, slot) {
            Some(n) if n != "Current" => n,
            _ => {
                let reserved = data
                    .all_dorms()
                    .filter(|b| b.position.0 == room && b.position.1 == slot)
                    .last()
                    .map(|b| b.name.as_str())
                    .filter(|n| !n.is_empty());
                let Some(n) = reserved
                    .or_else(|| data.current_operator(room, slot).map(|op| op.name.as_str()))
                else {
                    continue;
                };
                if plan.values().flatten().any(|v| v == n) {
                    continue;
                }
                n
            }
        };
        if occupant(name) {
            names.push(name.to_owned())
        }
    }
    names
}

pub fn dorm_isolation_cost(
    data: &Data,
    name: &str,
    room: &str,
    index: Option<usize>,
    plan: &Plan,
) -> usize {
    if data.dorm_isolation.is_empty() {
        return 0;
    }
    let roommates = dorm_roommates(data, room, index, plan);
    data.dorm_isolation
        .iter()
        .filter(|group| group.iter().any(|n| n == name))
        .map(|group| {
            group
                .iter()
                .filter(|n| n.as_str() != name && roommates.contains(*n))
                .collect::<HashSet<_>>()
                .len()
        })
        .sum()
}

pub fn plan_dorm_isolation(
    data: &Data,
    plan: &Plan,
    reserved_slots: &Set,
    reserved_names: &Set,
) -> Plan {
    if data.dorm_isolation.is_empty() || plan.is_empty() {
        return plan.clone();
    }
    let newcomers: HashSet<_> = plan
        .iter()
        .filter(|(room, _)| room.starts_with("dorm"))
        .flat_map(|(_, row)| row)
        .map(String::as_str)
        .filter(|n| data.operators.get(*n).is_some_and(|op| !op.is_resting()))
        .collect();
    if newcomers.is_empty() {
        return plan.clone();
    }
    let projected = project_arrangements(data, &[plan]);
    let beds: Vec<_> = order_alpha_dorm_indices(&projected, None)
        .into_iter()
        .map(|i| &projected.dorms[i])
        .filter(|b| effective(&projected, b))
        .collect();
    let groups = BedGroups::new(&beds);
    let mut reserved = reserved_slots.clone();
    reserved.extend(data.reserved_product_beds.keys().cloned());
    let mut protected = reserved_names.clone();
    for bed in &data.dorms {
        if data
            .operators
            .get(&bed.name)
            .is_some_and(|op| !actual_at(op, bed))
            && !plan.values().flatten().any(|n| n == &bed.name)
        {
            reserved.insert(key(bed));
            protected.insert(bed.name.clone());
        }
    }
    let movable: Vec<_> = (0..beds.len())
        .filter(|&i| {
            let b = beds[i];
            !reserved.contains(&key(b))
                && !protected.contains(&b.name)
                && (b.name.is_empty()
                    || projected.operators.contains_key(&b.name)
                        && !projected.free_room_excluded(&b.name)
                        && alpha_resting_tier(&projected, &b.name) != 7)
                && (!groups.first[i] || newcomers.contains(b.name.as_str()))
        })
        .collect();
    if movable.len() < 2 {
        projected.release_projection();
        return plan.clone();
    }

    // Each hypothetical exchange only moves names among dynamic beds.
    // The fixed roommates and each person's recovery tier remain constant.
    let mut fixed = Map::default();
    for bed in &beds {
        let (room, slot) = &bed.position;
        let row = fixed
            .entry(room.clone())
            .or_insert_with(|| projected.current_room(room, true, None).unwrap_or_default());
        if let Some(name) = row.get_mut(*slot) {
            name.clear();
        }
    }
    let mut placed: Vec<_> = (0..beds.len()).collect();
    let room_cost = |room: &str, placed: &[usize]| -> i32 {
        let mut names: HashSet<_> = fixed[room]
            .iter()
            .map(String::as_str)
            .filter(|n| occupant(n))
            .collect();
        for (idx, b) in beds.iter().enumerate() {
            if b.position.0 == room && occupant(&beds[placed[idx]].name) {
                names.insert(beds[placed[idx]].name.as_str());
            }
        }
        data.dorm_isolation
            .iter()
            .map(|group| {
                let count = group
                    .iter()
                    .filter(|n| names.contains(n.as_str()))
                    .collect::<HashSet<_>>()
                    .len() as i32;
                count * (count - 1) / 2
            })
            .sum()
    };
    let tiers: Vec<_> = beds
        .iter()
        .map(|bed| {
            let op = projected.operators.get(&bed.name);
            if op.is_none_or(|v| {
                has_resting_mood(op, projected.now_micros)
                    && resting_mood(op, projected.now_micros) >= v.upper_limit
            }) {
                8
            } else {
                alpha_resting_tier(&projected, &bed.name)
            }
        })
        .collect();
    let recovery_score = |placed: &[usize]| {
        let mut score: Vec<_> = placed.iter().map(|&id| tiers[id]).collect();
        for slots in groups.groups() {
            score[slots].sort_unstable();
        }
        score
    };
    let mut result = plan.clone();
    for _ in 0..movable.len().pow(2) {
        let mut best = None;
        let mut best_key = (0, recovery_score(&placed), 0, 0);
        for (i, &a) in movable.iter().enumerate() {
            for &b in &movable[i + 1..] {
                let (room_a, room_b) = (&beds[a].position.0, &beds[b].position.0);
                let (left, right) = (beds[placed[a]].name.as_str(), beds[placed[b]].name.as_str());
                let targets = u8::from(groups.first[a]) + u8::from(groups.first[b]);
                if left == right || room_a == room_b && targets == 0 {
                    continue;
                }
                let cost = |ids: &[usize]| {
                    room_cost(room_a, ids)
                        + if room_a == room_b {
                            0
                        } else {
                            room_cost(room_b, ids)
                        }
                };
                let before = cost(&placed);
                placed.swap(a, b);
                let delta = cost(&placed) - before;
                if delta < 0 || delta == 0 && targets > 0 {
                    let residents = [left, right]
                        .into_iter()
                        .filter(|&n| !n.is_empty() && !newcomers.contains(n))
                        .count();
                    let score = (delta, recovery_score(&placed), targets, residents);
                    if score < best_key {
                        best_key = score;
                        best = Some((a, b));
                    }
                }
                placed.swap(a, b);
            }
        }
        let Some((a, b)) = best else { break };
        placed.swap(a, b);
        for i in [a, b] {
            write_bed(&projected, &mut result, beds[i], &beds[placed[i]].name)
        }
    }
    projected.release_projection();
    result
}
