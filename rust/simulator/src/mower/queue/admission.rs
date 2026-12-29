//! Physical predecessors from Mower alpha ae9fc322 (MIT). Replanning may
//! rebuild ordinary tasks, never the unresolved resources of a retained shift.
use super::{Kind, Task, explicit, position};
use crate::mower::{
    alpha::alpha_position,
    data::{Data, arrangement_group_transitions},
    meta::retained_recovery_may_return,
};
use crate::{Map, Plan, Set};

#[derive(Default)]
struct Footprint {
    groups: Set,
    names: Set,
    slots: Set,
}

impl Footprint {
    fn add_position(&mut self, data: &Data, room: &str, index: i32) {
        if self.slots.insert(alpha_position(room, index))
            && let Some(op) = data.current_operator(room, index)
        {
            self.names.insert(op.name.clone());
        }
    }

    fn intersects(&self, other: &Self) -> bool {
        !self.groups.is_disjoint(&other.groups)
            || !self.names.is_disjoint(&other.names)
            || !self.slots.is_disjoint(&other.slots)
    }

    fn remember(&mut self, data: &Data, name: &str) {
        if !explicit(name) {
            return;
        }
        self.names.insert(name.into());
        if let Some(op) = data.operators.get(name) {
            if op.multi_group() {
                self.groups.extend(
                    op.group_bindings
                        .iter()
                        .filter(|b| !b.group.is_empty())
                        .map(|b| b.group.clone()),
                );
            } else if !op.group.is_empty() {
                self.groups.insert(op.group.clone());
            }
        }
    }

    /// A retained derived reservation also claims the roster's primary at a
    /// named position and the current rooms of every member in its shift.
    fn claim(data: &Data, task: &Task) -> Self {
        let mut claim = Self::default();
        for name in task.release_dorm_targets().keys() {
            claim.remember(data, name);
        }
        for (room, row) in &task.plan {
            for (index, name) in row.iter().enumerate() {
                if matches!(name.as_str(), "Current" | "") {
                    continue;
                }
                claim.slots.insert(alpha_position(room, index));
                claim.remember(data, name);
                if let Some(owner) = data.plan.get(room).and_then(|r| r.get(index)) {
                    claim.remember(data, owner);
                }
                if let Some(current) = data.current_operator(room, index) {
                    claim.remember(data, &current.name);
                }
            }
        }
        for group in &claim.groups {
            claim.names.extend(data.shift_group_members(group));
        }
        for name in &claim.names {
            if let Some(op) = data.operators.get(name)
                && !op.current_room.is_empty()
                && op.current_index >= 0
            {
                claim
                    .slots
                    .insert(alpha_position(&op.current_room, op.current_index));
            }
        }
        claim
    }
}

fn footprint(
    data: &Data,
    input: &Plan,
    shifts: &Map<bool>,
    protected_names: Option<&Set>,
    suppress: Option<&dyn Fn(&mut Plan)>,
) -> Footprint {
    let mut result = Footprint::default();
    let mut filtered;
    let plan = if let Some(suppress) = suppress {
        filtered = input.clone();
        suppress(&mut filtered);
        if filtered.is_empty() {
            return result;
        }
        if !shifts.is_empty() {
            let original = arrangement_group_transitions(data, input);
            let remaining = arrangement_group_transitions(data, &filtered);
            result.groups.extend(
                shifts
                    .keys()
                    .filter(|g| !original.contains_key(*g) || remaining.contains_key(*g))
                    .cloned(),
            );
        }
        &filtered
    } else {
        if input.is_empty() {
            return result;
        }
        result.groups.extend(shifts.keys().cloned());
        input
    };
    for (room, row) in plan {
        for (i, name) in row.iter().enumerate() {
            if name == "Current" {
                continue;
            }
            result.add_position(data, room, i as i32);
            if explicit(name) {
                result.names.insert(name.clone());
            }
        }
    }
    if !result.groups.is_empty() {
        for op in data.operators.values() {
            if op.multi_group()
                && !protected_names.is_some_and(|names| names.contains(&op.name))
                && op
                    .group_bindings
                    .iter()
                    .any(|b| result.groups.contains(&b.group))
            {
                result.names.insert(op.name.clone());
                result.add_position(data, &op.room, op.index);
            }
        }
    }
    result
}

pub fn group_shift_predecessors(
    data: &Data,
    task: &Task,
    plan: &Plan,
    transitions: &Map<bool>,
    pending: &[Task],
    protected_names: Option<&Set>,
    suppress_facility_arrangement: Option<&dyn Fn(&mut Plan)>,
) -> Vec<u64> {
    let mut candidates = pending
        .iter()
        .filter(|t| t.id != task.id && !t.details.group_shift_expected.is_empty())
        .peekable();
    if candidates.peek().is_none() {
        return Vec::new();
    }
    let desired = footprint(
        data,
        plan,
        transitions,
        protected_names,
        suppress_facility_arrangement,
    );
    let mut predecessors = Vec::new();
    for previous in candidates {
        let mut arrangement = previous.plan.clone();
        // Executed rooms may be gone from the plan, but still await a real
        // group confirmation before the names and positions are released.
        for (slot, name) in &previous.details.group_shift_expected {
            let Some((room, index)) = position(slot) else {
                continue;
            };
            let len = data.plan.get(room).map_or(0, Vec::len).max(index + 1);
            let row = arrangement
                .entry(room.into())
                .or_insert_with(|| vec!["Current".into(); len]);
            if row.len() <= index {
                row.resize(index + 1, "Current".into());
            }
            row[index] = name.clone();
        }
        let mut owned = footprint(
            data,
            &arrangement,
            &previous.details.group_shift_transitions,
            protected_names,
            suppress_facility_arrangement,
        );
        for (group, &resting) in transitions {
            if resting || !retained_recovery_may_return(data, previous, group) {
                continue;
            }
            owned.groups.shift_remove(group);
            for name in data.shift_group_members(group) {
                owned.names.shift_remove(&name);
                if let Some(op) = data.operators.get(&name) {
                    owned
                        .slots
                        .shift_remove(&alpha_position(&op.room, op.index));
                    owned
                        .slots
                        .shift_remove(&alpha_position(&op.current_room, op.current_index));
                }
            }
        }
        if desired.intersects(&owned) {
            predecessors.push(previous.id);
        }
    }
    predecessors
}

pub type DependencyReturn<'a> = dyn Fn(&Data, &Task, &Task, &[Task]) -> bool + 'a;
pub type TryDependencyReturn<'a, E = anyhow::Error> =
    dyn Fn(&Data, &Task, &Task, &[Task]) -> Result<bool, E> + 'a;

fn active(row: &[String]) -> bool {
    row.iter()
        .any(|name| !matches!(name.as_str(), "Current" | ""))
}

fn returning_members(data: &Data, task: &Task) -> Plan {
    let mut members = Plan::default();
    if !matches!(task.kind, Kind::ShiftOn | Kind::SelfCorrection) {
        return members;
    }
    let mut groups = Set::default();
    for (room, row) in &task.plan {
        for (idx, name) in row.iter().enumerate() {
            if let Some(op) = data.operators.get(name)
                && !op.group.is_empty()
                && data.is_group_shift_anchor(op)
                && op.room == *room
                && op.index == idx as i32
                && (task.kind == Kind::SelfCorrection || op.is_resting())
            {
                groups.insert(op.group.clone());
            }
        }
    }
    for group in groups {
        for name in data.shift_group_members(&group) {
            members.entry(name).or_default().push(group.clone());
        }
    }
    members
}

fn admit_candidate<E>(
    data: &Data,
    task: &mut Task,
    claims: &[(&Task, Footprint)],
    pending: &[Task],
    dependency_return: Option<&TryDependencyReturn<'_, E>>,
) -> Result<bool, E> {
    if task.retains_execution() {
        return Ok(true);
    }
    let mut released = Vec::new();
    if let Some(admit) = dependency_return {
        for (retained, _) in claims {
            if admit(data, retained, task, pending)? {
                released.push(retained.id);
            }
        }
    }
    let original = (!released.is_empty()).then(|| task.plan.clone());
    let mut releases = task.release_dorm_targets();
    let by_slot: Map<_> = releases
        .iter()
        .map(|(n, (r, i))| (alpha_position(r, i), n.as_str()))
        .collect();
    let members = returning_members(data, task);
    let mut blocked = Set::default();
    task.plan.retain(|room, row| {
        for (index, name) in row.iter_mut().enumerate() {
            if matches!(name.as_str(), "Current" | "") {
                continue;
            }
            let slot = alpha_position(room, index);
            let current = data
                .current_operator(room, index)
                .map(|op| op.name.as_str());
            let actor = if name == "Free" {
                by_slot.get(&slot).copied().or(current)
            } else {
                Some(name.as_str())
            };
            let groups = actor.and_then(|n| members.get(n));
            let conflict = claims.iter().any(|(retained, claim)| {
                if released.contains(&retained.id) {
                    return false;
                }
                let overlap = claim.slots.contains(&slot)
                    || current.is_some_and(|n| claim.names.contains(n))
                    || actor.is_some_and(|n| {
                        claim.names.contains(n)
                            || data.operators.get(n).is_some_and(|op| {
                                !op.group.is_empty() && claim.groups.contains(&op.group)
                            })
                    });
                overlap
                    && !groups.is_some_and(|gs| {
                        gs.iter()
                            .any(|g| retained_recovery_may_return(data, retained, g))
                    })
            });
            if conflict {
                if let Some(groups) = groups {
                    blocked.extend(groups.iter().cloned());
                }
                *name = "Current".into();
            }
        }
        active(row)
    });
    if !blocked.is_empty() {
        task.plan.retain(|room, row| {
            for (index, name) in row.iter_mut().enumerate() {
                let actor = if name == "Free" {
                    by_slot
                        .get(&alpha_position(room, index))
                        .copied()
                        .or_else(|| {
                            data.current_operator(room, index)
                                .map(|op| op.name.as_str())
                        })
                } else {
                    Some(name.as_str())
                };
                if actor
                    .and_then(|n| members.get(n))
                    .is_some_and(|gs| gs.iter().any(|g| blocked.contains(g)))
                {
                    *name = "Current".into();
                }
            }
            active(row)
        });
    }
    // A dependency proof is valid only for the entire original move.
    if original.is_some_and(|plan| plan != task.plan) {
        return Ok(false);
    }
    if task.kind == Kind::ReleaseDorm {
        releases.retain(|_, (room, index)| {
            task.plan
                .get(room.as_str())
                .and_then(|r| r.get(*index))
                .is_some_and(|n| n == "Free")
        });
        task.metadata = releases
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join(",");
        task.details.release_targets = Some(releases);
    }
    Ok(!task.plan.is_empty())
}

pub fn admit_derived_tasks(
    data: &Data,
    pending: &[Task],
    candidates: Vec<Task>,
    dependency_return: Option<&DependencyReturn<'_>>,
) -> Vec<Task> {
    let check = |d: &Data, retained: &Task, candidate: &Task, tasks: &[Task]| {
        Ok::<_, std::convert::Infallible>(
            dependency_return.is_some_and(|f| f(d, retained, candidate, tasks)),
        )
    };
    admit_with(data, pending, candidates, Some(&check)).unwrap_or_else(|never| match never {})
}

/// An infeasible dependency keeps its original reservation. Unexpected
/// preview errors abort admission before any candidates have been published.
pub fn try_admit_derived_tasks(
    data: &Data,
    pending: &[Task],
    candidates: Vec<Task>,
    dependency_return: Option<&TryDependencyReturn<'_>>,
) -> anyhow::Result<Vec<Task>> {
    admit_with(data, pending, candidates, dependency_return)
}

fn admit_with<E>(
    data: &Data,
    pending: &[Task],
    mut candidates: Vec<Task>,
    dependency_return: Option<&TryDependencyReturn<'_, E>>,
) -> Result<Vec<Task>, E> {
    let waiting = &data.waiting_recovery_names;
    let groups: Set = waiting
        .iter()
        .filter_map(|n| data.operators.get(n))
        .filter(|op| !op.group.is_empty())
        .map(|op| op.group.clone())
        .collect();
    candidates.retain_mut(|task| {
        if task.kind != Kind::ShiftOn {
            return true;
        }
        task.plan.retain(|room, row| {
            if !waiting.is_empty() {
                for (index, name) in row.iter_mut().enumerate() {
                    let actor = if name == "Free" {
                        data.current_operator(room, index)
                            .map(|op| op.name.as_str())
                    } else {
                        Some(name.as_str())
                    };
                    if actor.is_some_and(|n| {
                        !n.is_empty()
                            && (waiting.contains(n)
                                || data
                                    .operators
                                    .get(n)
                                    .is_some_and(|op| groups.contains(&op.group)))
                    }) {
                        *name = "Current".into();
                    }
                }
            }
            active(row)
        });
        !task.plan.is_empty()
    });
    let claims: Vec<_> = pending
        .iter()
        .filter(|t| t.retains_execution())
        .map(|t| (t, Footprint::claim(data, t)))
        .collect();
    if !claims.is_empty() {
        let mut accepted = 0;
        for i in 0..candidates.len() {
            if admit_candidate(
                data,
                &mut candidates[i],
                &claims,
                pending,
                dependency_return,
            )? {
                if i != accepted {
                    candidates.swap(i, accepted);
                }
                accepted += 1;
            }
        }
        candidates.truncate(accepted);
    }
    Ok(candidates)
}
