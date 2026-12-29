//! Group dorm correction and resident migration across product/plan changes.
use super::{
    Data, Dorm, Map, Op, Plan, Set, actual, alpha_position, alpha_resting_key, alpha_resting_tier,
    at, compare_keys, effective, key, occupant, write_bed, write_slot,
};
use crate::mower::{data::same_group_primary_replacement, runtime::RuntimeError};
use anyhow::Result;
use std::collections::HashSet;

fn group_resting(data: &Data, plan: &Plan, group: &str) -> bool {
    data.group_is_resting(group)
        && !data.group(group).iter().any(|name| {
            let op = &data.operators[name];
            !op.room.starts_with("dorm")
                && !op.workaholic
                && at(plan, &op.room, op.index as usize) == Some(name)
        })
}

fn substitute(data: &Data, plan: &Plan, op: &Op, actual: Option<&str>, prior: &[String]) -> String {
    if op.native_name != "菲亚梅塔" && op.replacement.iter().any(|n| n == "Free") {
        return actual
            .filter(|n| *n != op.name)
            .unwrap_or("Free")
            .to_owned();
    }
    let mut candidates = data.replacement_candidates(op);
    if let Some(current) = actual
        && let Some(i) = candidates.iter().position(|n| n == current)
    {
        candidates[..=i].rotate_right(1);
    }
    candidates
        .into_iter()
        .find(|name| {
            let Some(cover) = data.operators.get(name) else {
                return false;
            };
            !data.excluded_candidates.contains(name)
                && !data.busy_resting_names.contains(name)
                && !prior.contains(name)
                && !plan.iter().any(|(room, row)| {
                    row.iter()
                        .enumerate()
                        .any(|(i, n)| (room != &op.room || i as i32 != op.index) && n == name)
                })
                && (!cover.is_high() || same_group_primary_replacement(data, op, name, &op.group))
                && (actual == Some(name)
                    || !data.dorm_replacement_for_slot(
                        name,
                        &cover.current_room,
                        cover.current_index,
                    ) && (cover.current_room.is_empty() || cover.is_resting()))
        })
        .unwrap_or_else(|| op.name.clone())
}

pub fn alpha_correct_group_dorms(data: &Data, plan: &mut Plan, positions: Option<&Set>) {
    let mut groups: Map<Vec<&Op>> = Map::default();
    for op in data.operators.values() {
        if op.group.is_empty()
            || op.multi_group()
            || !op.room.starts_with("dorm")
            || positions.is_some_and(|p| !p.contains(&alpha_position(&op.room, op.index)))
        {
            continue;
        }
        groups.entry(op.group.clone()).or_default().push(op)
    }
    for (group, ops) in groups {
        let resting = group_resting(data, plan, &group);
        // Reserve selected covers immediately within this group, but choose
        // all of them against the original input rows before modifying a row.
        let mut desired = Vec::with_capacity(ops.len());
        let mut actual = Vec::with_capacity(ops.len());
        for op in &ops {
            let current = data
                .current_operator(&op.room, op.index)
                .map(|op| op.name.as_str());
            let next = if resting {
                substitute(data, plan, op, current, &desired)
            } else {
                op.name.clone()
            };
            actual.push(current);
            desired.push(next);
        }
        for ((op, current), name) in ops.into_iter().zip(actual).zip(desired) {
            let same = current == Some(name.as_str());
            if !same || plan.contains_key(&op.room) {
                write_slot(
                    data,
                    plan,
                    &op.room,
                    op.index as usize,
                    if same { "Current" } else { &name },
                )
            }
        }
    }
    plan.retain(|_, row| row.iter().any(|n| n != "Current"));
}

fn native_return(data: &Data, plan: &mut Plan, names: &[String]) {
    for name in names {
        let Some(op) = data.operators.get(name) else {
            continue;
        };
        if op.room.is_empty() || !data.plan.contains_key(&op.room) {
            continue;
        }
        let row = plan
            .entry(op.room.clone())
            .or_insert_with(|| vec!["Current".into(); data.plan[&op.room].len()]);
        if let Some(slot) = row.get_mut(op.index as usize)
            && (*slot == "Current" || *slot == op.name)
        {
            slot.clone_from(name);
        }
    }
}

struct Migration {
    /// Maps destination slot keys to candidates in the sorted prior roster.
    assignments: Map<usize>,
    dropped: Vec<usize>,
    clear: Vec<usize>,
}

impl Migration {
    fn clear_invalidated(&self, data: &mut Data, candidates: &[Dorm]) {
        for &i in &self.clear {
            data.operators[&candidates[i].name].clear_dorm_recovery();
        }
    }
}

fn recovery_assignments(data: &Data, beds: &[&Dorm], candidates: &[Dorm]) -> Migration {
    let protected: Vec<_> = candidates
        .iter()
        .map(|c| {
            let op = &data.operators[&c.name];
            !op.dorm_recovery_room.is_empty()
                && op.current_room == op.dorm_recovery_room
                && op.current_index == op.dorm_recovery_index
        })
        .collect();
    let mut kept: Vec<_> = (0..candidates.len().min(beds.len())).collect();
    for i in kept.len()..candidates.len() {
        if !protected[i] {
            continue;
        }
        let tier = alpha_resting_tier(data, &candidates[i].name);
        if let Some(slot) = kept
            .iter()
            .rposition(|&j| !protected[j] && tier <= alpha_resting_tier(data, &candidates[j].name))
        {
            kept[slot] = i;
        }
    }
    kept.sort_unstable();
    let mut available = beds.to_vec();
    let mut assignments = Map::default();
    let mut assigned = vec![false; candidates.len()];
    // Confirmed single-target room, then same physical bed, then first open bed.
    for pass in 0..3 {
        for &i in &kept {
            if assigned[i] {
                continue;
            }
            let c = &candidates[i];
            let op = &data.operators[&c.name];
            let destination = match pass {
                0 if protected[i] => available
                    .iter()
                    .position(|b| {
                        b.position.0 == op.current_room && b.position.1 as i32 == op.current_index
                    })
                    .or_else(|| {
                        available
                            .iter()
                            .position(|b| b.position.0 == op.dorm_recovery_room)
                    }),
                1 => available.iter().position(|b| b.position == c.position),
                2 if !available.is_empty() => Some(0),
                _ => None,
            };
            if let Some(slot) = destination {
                let b = available.remove(slot);
                assignments.insert(key(b), i);
                assigned[i] = true;
            }
        }
    }
    let dropped = (0..candidates.len()).filter(|&i| !assigned[i]).collect();
    let clear = (0..candidates.len())
        .filter(|&i| {
            if !protected[i] {
                return false;
            }
            let op = &data.operators[&candidates[i].name];
            assignments.get(&alpha_position(&op.current_room, op.current_index)) != Some(&i)
        })
        .collect();
    Migration {
        assignments,
        dropped,
        clear,
    }
}

fn ordered_candidates(data: &Data, original: &[Dorm], excluded: &Set, inactive: &Set) -> Vec<Dorm> {
    let mut seen = HashSet::new();
    let mut candidates: Vec<_> = original
        .iter()
        .filter(|b| {
            !b.name.is_empty()
                && !excluded.contains(&b.name)
                && data
                    .operators
                    .get(&b.name)
                    .is_some_and(|op| op.group.is_empty() || !inactive.contains(&op.group))
                && seen.insert(&b.name)
        })
        .cloned()
        .collect();
    candidates.sort_by(|a, b| {
        compare_keys(
            alpha_resting_key(data, &a.name),
            alpha_resting_key(data, &b.name),
        )
    });
    candidates
}

pub fn alpha_rebalance_dorms(
    data: &mut Data,
    previous: &[Dorm],
    reserved: &Set,
    reserved_slots: &Set,
) -> Result<Plan> {
    let candidates = ordered_candidates(data, previous, reserved, &Set::default());
    let mut plan = Plan::default();
    if candidates.is_empty() {
        return Ok(plan);
    }
    let beds: Vec<_> = data
        .dorms
        .iter()
        .filter(|b| effective(data, b) && !reserved_slots.contains(&key(b)))
        .collect();
    let effective_slots: Set = beds.iter().map(|b| key(b)).collect();
    let migration = recovery_assignments(data, &beds, &candidates);
    migration.clear_invalidated(data, &candidates);
    for &i in &migration.dropped {
        let op = &data.operators[&candidates[i].name];
        if !op.is_high() {
            continue;
        }
        let recalling = if op.group.is_empty() {
            vec![op.name.clone()]
        } else {
            data.group(&op.group)
        };
        if recalling.iter().any(|name| {
            let member = &data.operators[name];
            reserved.contains(name)
                || reserved_slots.contains(&alpha_position(&member.room, member.index))
        }) {
            return Err(
                RuntimeError::Preview("宿舍迁移召回与已确认换人冲突，暂缓切表".into()).into(),
            );
        }
        native_return(data, &mut plan, &recalling);
    }
    for index in 0..data.dorms.len() {
        let bed = &data.dorms[index];
        let pos = key(bed);
        if let Some(&i) = migration.assignments.get(&pos) {
            let c = &candidates[i];
            if actual(data, bed) != c.name {
                write_bed(data, &mut plan, bed, &c.name)
            }
            data.dorms[index].name.clone_from(&c.name);
            data.dorms[index].time_micros = c.time_micros;
        } else if !reserved_slots.contains(&pos) {
            data.dorms[index].reset()
        }
    }
    for c in &candidates {
        let pos = key(c);
        if !migration.assignments.contains_key(&pos)
            && !reserved_slots.contains(&pos)
            && let Some(owner) = at(&data.plan, &c.position.0, c.position.1)
        {
            write_slot(
                data,
                &mut plan,
                &c.position.0,
                c.position.1,
                if effective_slots.contains(&pos) {
                    "Free"
                } else {
                    owner
                },
            );
        }
    }
    plan.retain(|_, row| row.iter().any(|n| n != "Current"));
    Ok(plan)
}

/// A closing conditional bed may recall another whole group. Resolve all
/// resulting closures before clearing any confirmed recovery observations.
pub fn alpha_rebalance_closing_dorms(data: &mut Data, plan: &mut Plan, initial: &Set) -> Set {
    let mut recalled = initial.clone();
    let mut closing: Set = data
        .dorms
        .iter()
        .filter(|b| {
            if !b.auto_free {
                return false;
            }
            let (room, i) = &b.position;
            at(plan, room, *i)
                .is_some_and(|name| occupant(name) && at(&data.plan, room, *i) == Some(name))
        })
        .map(key)
        .collect();
    if closing.is_empty() {
        return recalled;
    }
    let mut inactive: Set = recalled
        .iter()
        .filter_map(|n| data.operators.get(n))
        .filter(|op| !op.group.is_empty())
        .map(|op| op.group.clone())
        .collect();
    let (candidates, migration) = loop {
        let beds: Vec<_> = data
            .dorms
            .iter()
            .filter(|b| {
                !closing.contains(&key(b))
                    && data.effective_free_slot(b, &inactive, &Set::default())
            })
            .collect();
        let candidates = ordered_candidates(data, &data.dorms, &recalled, &inactive);
        let migration = recovery_assignments(data, &beds, &candidates);
        let groups: Set = migration
            .dropped
            .iter()
            .map(|&i| &data.operators[&candidates[i].name])
            .filter(|op| op.is_high() && !op.group.is_empty() && !inactive.contains(&op.group))
            .map(|op| op.group.clone())
            .collect();
        if groups.is_empty() {
            break (candidates, migration);
        }
        for group in groups {
            let members = data.group(&group);
            inactive.insert(group);
            native_return(data, plan, &members);
            for name in members {
                let op = &data.operators[&name];
                if data.dorms.iter().any(|b| {
                    b.auto_free && b.position.0 == op.room && b.position.1 as i32 == op.index
                }) {
                    closing.insert(alpha_position(&op.room, op.index));
                }
                recalled.insert(name);
            }
        }
    };
    migration.clear_invalidated(data, &candidates);
    for i in 0..data.dorms.len() {
        let bed = &data.dorms[i];
        let pos = key(bed);
        if closing.contains(&pos) {
            data.dorms[i].reset();
            continue;
        }
        let next = migration.assignments.get(&pos).map(|&idx| &candidates[idx]);
        let desired = next.map_or("", |c| c.name.as_str());
        if bed.name != desired {
            write_bed(data, plan, bed, desired)
        }
        data.dorms[i].name = desired.to_owned();
        data.dorms[i].time_micros = next.and_then(|c| c.time_micros);
    }
    recalled
}
