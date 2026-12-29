//! Observed group execution confirmation, Mower alpha ae9fc322 (MIT).
//! Explicit targets survive a partial execution. Only measured positions may
//! commit the group, even when its physical work has already left the queue.
use super::{Task, explicit, position};
use crate::mower::{
    alpha::{alpha_dorm_excluded, alpha_position},
    data::{
        Data, arrangement_group_transitions, commit_group_shifts, resting_binding_groups,
        shared_replacements,
    },
};
use crate::{Map, Plan};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct GroupDifference {
    pub room: String,
    pub index: usize,
    pub expected: String,
    pub actual: String,
}

#[derive(Clone, Debug, Default)]
pub struct GroupConfirmationResult {
    pub complete: bool,
    pub missing: Plan,
    pub differences: Vec<GroupDifference>,
}

fn expected_plan(data: &Data, expected: &Map<String>) -> Plan {
    let mut result = Plan::default();
    for (key, name) in expected {
        if let Some((room, i)) = position(key)
            && let Some(row) = data.plan.get(room)
            && i < row.len()
        {
            result
                .entry(room.into())
                .or_insert_with(|| vec!["Current".into(); row.len()])[i] = name.clone();
        }
    }
    result
}

fn dynamic_position(
    data: &Data,
    room: &str,
    index: usize,
    name: &str,
    transitions: &Map<bool>,
) -> bool {
    if !room.starts_with("dorm") {
        return false;
    }
    let Some(primary) = data.plan.get(room).and_then(|r| r.get(index)) else {
        return false;
    };
    if primary == "Free" {
        return true;
    }
    if !data.alpha {
        return data.dynamic_dorm_position(room, index, name);
    }
    let Some(owner) = data.operators.get(primary) else {
        return false;
    };
    if owner.group.is_empty()
        || !owner.room.starts_with("dorm")
        || owner.native_name == "菲亚梅塔"
        || name == primary
        || name == "Current"
    {
        return false;
    }
    if owner.multi_group() {
        let groups = resting_binding_groups(data, owner, transitions);
        shared_replacements(owner, &groups)
            .iter()
            .any(|n| n == "Free")
    } else {
        owner.replacement.iter().any(|n| n == "Free")
    }
}

fn transitions(data: &Data, task: &Task) -> Map<bool> {
    let mut result = task.details.group_shift_transitions.clone();
    result.extend(arrangement_group_transitions(data, &task.plan));
    result
}

fn cancel_recovery_targets(data: &Data, task: &mut Task, plan: &mut Plan) {
    let shifts = transitions(data, task);
    for (room, row) in plan.iter_mut().filter(|(room, _)| room.starts_with("dorm")) {
        for (i, name) in row.iter_mut().enumerate() {
            if !explicit(name)
                || task.simple_dorm_fill
                    && data
                        .current_operator(room, i)
                        .is_some_and(|op| op.name == *name)
                || !dynamic_position(data, room, i, name, &shifts)
            {
                continue;
            }
            if !alpha_dorm_excluded(data, name) && !data.rest_mood_complete(name) {
                continue;
            }
            let slot = alpha_position(room, i);
            if task.details.group_shift_expected.get(&slot) == Some(name) {
                task.details.group_shift_expected.shift_remove(&slot);
                if let Some(pending) = task.plan.get_mut(room).and_then(|r| r.get_mut(i))
                    && pending == name
                {
                    *pending = "Free".into();
                }
            }
            *name = "Free".into();
        }
    }
}

/// The common case already has canonical expected positions. Only a changed
/// roster or a cancellable recovery target requires rebuilding transitions.
fn needs_refresh(data: &Data, task: &Task) -> bool {
    task.details.group_shift_expected.iter().any(|(key, name)| {
        let Some((room, index)) = position(key) else {
            return true;
        };
        if !explicit(name)
            || room.is_empty()
            || key.ends_with("\0")
            || key.as_bytes().get(room.len() + 1) == Some(&b'0') && key.len() != room.len() + 2
        {
            return true;
        }
        let Some(primary) = data.plan.get(room).and_then(|row| row.get(index)) else {
            return true;
        };
        if !room.starts_with("dorm")
            || task.simple_dorm_fill
                && data
                    .current_operator(room, index)
                    .is_some_and(|op| op.name == *name)
        {
            return false;
        }
        let maybe_dynamic = primary == "Free"
            || !data.alpha
            || data.operators.get(primary).is_some_and(|owner| {
                !owner.group.is_empty()
                    && owner.room.starts_with("dorm")
                    && owner.native_name != "菲亚梅塔"
                    && name != primary
            });
        maybe_dynamic && (alpha_dorm_excluded(data, name) || data.rest_mood_complete(name))
    })
}

/// The training adapter selects one slot at a time. Apply its skipped slots
/// before any other facility-specific suppression, on a copy of the roster.
#[derive(Clone, Copy, Default)]
pub struct GroupConfirmationOptions<'a> {
    pub training_skipped_slots: &'a [usize],
    pub suppress_facility_arrangement: Option<&'a dyn Fn(&mut Plan)>,
}

impl GroupConfirmationOptions<'_> {
    fn active(self) -> bool {
        !self.training_skipped_slots.is_empty() || self.suppress_facility_arrangement.is_some()
    }

    fn suppress(self, plan: &mut Plan) {
        if !self.training_skipped_slots.is_empty()
            && let Some(train) = plan.get_mut("train")
        {
            for &index in self.training_skipped_slots {
                if let Some(name) = train.get_mut(index) {
                    *name = "Current".into();
                }
            }
        }
        if let Some(suppress) = self.suppress_facility_arrangement {
            suppress(plan);
        }
    }
}

/// Suppression does not affect the submitted roster or recreate rooms which
/// have already finished.
pub fn prepare_group_execution_targets_with(
    data: &Data,
    task: &mut Task,
    options: GroupConfirmationOptions<'_>,
) {
    if task.details.group_shift_expected.is_empty() {
        options.suppress(&mut task.plan);
        return;
    }
    if !options.active() && !needs_refresh(data, task) {
        return;
    }
    let mut plan = expected_plan(data, &task.details.group_shift_expected);
    let original = arrangement_group_transitions(data, &plan);
    cancel_recovery_targets(data, task, &mut plan);
    options.suppress(&mut task.plan);
    options.suppress(&mut plan);
    let remaining = arrangement_group_transitions(data, &plan);
    task.details
        .group_shift_transitions
        .retain(|group, _| !original.contains_key(group) || remaining.contains_key(group));
    for (group, resting) in remaining {
        if original.get(&group) != Some(&resting) {
            task.details.group_shift_transitions.insert(group, resting);
        }
    }
    task.details.group_shift_expected.clear();
    for (room, row) in &plan {
        for (i, name) in row.iter().enumerate() {
            if explicit(name) {
                task.details
                    .group_shift_expected
                    .insert(alpha_position(room, i), name.clone());
            }
        }
    }
}

pub fn prepare_group_execution_targets(data: &Data, task: &mut Task) {
    prepare_group_execution_targets_with(data, task, GroupConfirmationOptions::default());
}

pub fn remember_group_targets(data: &Data, task: &mut Task) {
    remember_group_targets_with(data, task, GroupConfirmationOptions::default());
}

pub fn remember_group_targets_with(
    data: &Data,
    task: &mut Task,
    options: GroupConfirmationOptions<'_>,
) {
    if !task.details.group_shift_transitions.is_empty() {
        let expected = &mut task.details.group_shift_expected;
        for (room, row) in &task.plan {
            for (i, name) in row.iter().enumerate() {
                if name == "Current" {
                    continue;
                }
                let slot = alpha_position(room, i);
                expected.shift_remove(&slot);
                if explicit(name) {
                    expected.retain(|_, other| other != name);
                    expected.insert(slot, name.clone());
                }
            }
        }
    }
    prepare_group_execution_targets_with(data, task, options);
}

/// Compact a recovery selection while retaining the original insertion order
/// of all moved keys. Missing names remain outstanding at their previous slots.
pub fn relocate_and_check_group_targets(task: &mut Task, room: &str, agents: &[String]) -> bool {
    // A mutable borrow would detach the shared task details on every room.
    if task.details.group_shift_expected.is_empty() {
        return true;
    }
    let expected = &mut task.details.group_shift_expected;
    let mut complete = true;
    let mut relocated = Map::default();
    expected.retain(|key, name| {
        if !key.rsplit_once('\0').is_some_and(|(r, _)| r == room) {
            return true;
        }
        let Some(index) = agents.iter().position(|agent| agent == name) else {
            complete = false;
            return true;
        };
        if agents[index + 1..].contains(name) {
            complete = false;
        }
        relocated.insert(alpha_position(room, index), name.clone());
        false
    });
    expected.extend(relocated);
    complete
}

pub fn enforce_group_targets(
    data: &Data,
    task: &mut Task,
    room: &str,
    agents: &mut Vec<String>,
) -> bool {
    enforce_group_targets_with(
        data,
        task,
        room,
        agents,
        GroupConfirmationOptions::default(),
    )
}

pub fn enforce_group_targets_with(
    data: &Data,
    task: &mut Task,
    room: &str,
    agents: &mut Vec<String>,
    options: GroupConfirmationOptions<'_>,
) -> bool {
    if room == "train" || task.details.group_shift_expected.is_empty() {
        return false;
    }
    let Some(slots) = data.plan.get(room) else {
        return false;
    };
    let mut protected;
    let required: Vec<_> = if options.suppress_facility_arrangement.is_some() {
        if !task
            .details
            .group_shift_expected
            .keys()
            .any(|key| position(key).is_some_and(|(r, _)| r == room))
        {
            return false;
        }
        protected = expected_plan(data, &task.details.group_shift_expected);
        options.suppress(&mut protected);
        let Some(row) = protected.get(room) else {
            return false;
        };
        row.iter()
            .enumerate()
            .filter(|(_, name)| explicit(name))
            .collect()
    } else {
        task.details
            .group_shift_expected
            .iter()
            .filter_map(|(key, name)| {
                let (r, index) = position(key)?;
                (r == room && index < slots.len() && explicit(name)).then_some((index, name))
            })
            .collect()
    };
    if required.is_empty() {
        return false;
    }
    let conflict = required.iter().any(|&(index, expected)| {
        let agent = agents.get(index).map(String::as_str);
        agent != Some(expected.as_str())
            && !(agent == Some("Current")
                && data
                    .current_operator(room, index)
                    .is_some_and(|op| &op.name == expected))
    });
    let duplicate = |index: usize, name: &String| {
        required.iter().any(|&(_, worker)| worker == name) && !required.contains(&(index, name))
    };
    if !conflict && !agents.iter().enumerate().any(|(i, n)| duplicate(i, n)) {
        return false;
    }
    let row = task
        .plan
        .entry(room.into())
        .or_insert_with(|| agents.clone());
    for target in [agents, row] {
        for (i, n) in target.iter_mut().enumerate() {
            if duplicate(i, n) {
                *n = "Free".into();
            }
        }
        for &(index, name) in &required {
            if target.len() <= index {
                target.resize(index + 1, "Current".into());
            }
            target[index].clone_from(name);
        }
    }
    true
}

pub fn cancel_released_group_targets(data: &Data, tasks: &mut [Task], name: &str) {
    for task in tasks {
        if !task
            .details
            .group_shift_expected
            .values()
            .any(|n| n == name)
        {
            continue;
        }
        let selected: Map<_> = task
            .details
            .group_shift_expected
            .iter()
            .filter(|(_, n)| n.as_str() == name)
            .map(|(k, n)| (k.clone(), n.clone()))
            .collect();
        let mut plan = expected_plan(data, &selected);
        let pending: Vec<_> = selected
            .keys()
            .filter_map(|key| {
                let (room, index) = position(key)?;
                task.plan
                    .get(room)?
                    .get(index)?
                    .eq(name)
                    .then_some((key, room, index))
            })
            .collect();
        cancel_recovery_targets(data, task, &mut plan);
        for (key, room, index) in pending {
            if !task.details.group_shift_expected.contains_key(key)
                && let Some(row) = task.plan.get_mut(room)
            {
                row[index] = "Current".to_owned();
                if row.iter().all(|n| n == "Current") {
                    task.plan.shift_remove(room);
                }
            }
        }
    }
}

pub fn complete_group_confirmation(data: &mut Data, task: &mut Task) -> GroupConfirmationResult {
    let mut missing = Plan::default();
    let mut differences = Vec::new();
    for (key, expected) in &task.details.group_shift_expected {
        let Some((room, index)) = position(key) else {
            continue;
        };
        let actual = data
            .current_operator(room, index)
            .map_or("", |op| op.name.as_str());
        if actual == expected {
            continue;
        }
        let len = data.plan.get(room).map_or(0, Vec::len).max(index + 1);
        let row = missing
            .entry(room.into())
            .or_insert_with(|| vec!["Current".into(); len]);
        if row.len() <= index {
            row.resize(index + 1, "Current".into());
        }
        row[index] = expected.clone();
        differences.push(GroupDifference {
            room: room.into(),
            index,
            expected: expected.clone(),
            actual: actual.into(),
        });
    }
    let complete = differences.is_empty();
    if complete {
        commit_group_shifts(data, &task.details.group_shift_transitions);
        if !task.details.group_shift_expected.is_empty() {
            task.details.group_shift_expected.clear();
        }
    } else {
        task.plan.clone_from(&missing);
    }
    GroupConfirmationResult {
        complete,
        missing,
        differences,
    }
}
