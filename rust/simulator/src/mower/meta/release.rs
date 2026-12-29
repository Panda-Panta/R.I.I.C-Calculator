use super::{
    Data, Op, Queue, Task, group_recovery_deadline, recovery_mood_complete, recovery_ready,
};
use crate::Plan;
use crate::mower::queue::{Kind, Query, ReleaseTargets, SchedulingOptions};
use crate::mower::runtime::RuntimeError;
use anyhow::Result;

pub fn plan_mood_limit_releases(data: &Data) -> Vec<Task> {
    let mut tasks = Vec::new();
    for bed in &data.dorms {
        let Some(op) = data
            .operators
            .get(&bed.name)
            .filter(|op| op.rest_mood_limit)
        else {
            continue;
        };
        let (room, index) = &bed.position;
        if op.current_room != *room
            || op.current_index != *index as i32
            || !data.recovery_regular_dorm(bed, &op.name)
        {
            continue;
        }
        let due = if data.rest_mood_complete(&op.name) {
            data.now_micros
        } else if let Some(due) = bed.time_micros {
            due.max(data.now_micros)
        } else {
            continue;
        };
        let mut plan = Plan::default();
        if free_slot(data, &mut plan, room, *index) {
            tasks.push(Task {
                plan,
                metadata: op.name.clone(),
                strict_mood_limit: true,
                mood_limit: Some(op.upper_limit),
                ..Task::new(Kind::ReleaseDorm, due)
            });
        }
    }
    tasks
}

fn free_slot(data: &Data, plan: &mut Plan, room: &str, index: usize) -> bool {
    let Some(row) = data.plan.get(room) else {
        return false;
    };
    if index >= row.len() {
        return false;
    }
    let slots = plan
        .entry(room.to_owned())
        .or_insert_with(|| vec!["Current".into(); row.len()]);
    slots[index] = "Free".into();
    true
}

fn matches_limit(task: &Task, op: Option<&Op>) -> bool {
    op.is_some_and(|op| {
        op.rest_mood_limit && task.mood_limit.is_none_or(|limit| limit == op.upper_limit)
    })
}

fn target(task: &Task) -> Option<(&str, usize)> {
    let (room, row) = task.plan.first()?;
    if room.is_empty() {
        return None;
    }
    Some((room, row.iter().position(|name| name == "Free")?))
}

fn reject(task: &mut Task) -> bool {
    task.plan.clear();
    false
}

pub fn mandatory_release_names(data: &mut Data, task: &Task) -> Vec<String> {
    if !data.alpha || task.strict_mood_limit {
        return vec![];
    }
    let mut required = vec![];
    for (name, (room, index)) in task.release_dorm_targets() {
        let Some(op) = data.operators.get(&name) else {
            continue;
        };
        if op.current_room != room
            || op.current_index != index as i32
            || data.skip_idle_dorm_release(&name)
        {
            continue;
        }
        if op.rest_in_full {
            required.push(name);
            continue;
        }
        if op.multi_group() {
            continue;
        }
        // Use the original memberships for this decision. Computing a deadline
        // may update the live list as earlier residents leave.
        let groups: Vec<_> = data
            .group_recovery_full_members
            .iter()
            .filter(|(_, names)| names.contains(&name))
            .map(|(group, _)| group.clone())
            .collect();
        if groups.iter().any(|group| {
            group_recovery_deadline(data, group)
                .required_names
                .contains(&name)
        }) {
            required.push(name);
        }
    }
    required
}

pub fn prepare_release(
    data: &mut Data,
    queue: &mut Queue,
    task: &mut Task,
    options: &SchedulingOptions,
) -> Result<bool> {
    if !data.alpha {
        return Ok(prepare_standard_release(data, queue, task));
    }
    // Check all mandatory names before changing a merged task or its peers.
    for name in mandatory_release_names(data, task) {
        let op = &data.operators[&name];
        if recovery_ready(data, Some(op), options) {
            continue;
        }
        let due = data
            .get_dorm_by_name(&name)
            .and_then(|(_, bed)| bed.time_micros);
        if due.is_none_or(|t| t <= data.now_micros) {
            return Err(RuntimeError::Preview(format!(
                "组员尚未确认回满心情，保留释放任务并等待有效恢复观察：{}",
                op.native_name
            ))
            .into());
        }
    }
    if task.details.release_targets.is_none() {
        return Ok(prepare_alpha_member(data, queue, task));
    }
    let mut plan = Plan::default();
    let mut valid = ReleaseTargets::default();
    let mut ready = false;
    for (name, (room, index)) in task.release_dorm_targets() {
        let mut member = Task {
            metadata: name.clone(),
            strict_mood_limit: task.strict_mood_limit,
            mood_limit: task.mood_limit,
            ..Task::new(Kind::ReleaseDorm, task.time_micros)
        };
        if !free_slot(data, &mut member.plan, &room, index) {
            continue;
        }
        ready |= prepare_alpha_member(data, queue, &mut member);
        if !member.plan.is_empty() {
            free_slot(data, &mut plan, &room, index);
            valid.insert(name, (room, index));
        }
    }
    task.plan = plan;
    task.metadata = valid
        .keys()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .join(",");
    task.details.release_targets = Some(valid);
    Ok(ready)
}

fn prepare_standard_release(data: &mut Data, queue: &mut Queue, task: &mut Task) -> bool {
    if task.strict_mood_limit && !matches_limit(task, data.operators.get(&task.metadata)) {
        return reject(task);
    }
    let Some((room, index)) = target(task) else {
        return reject(task);
    };
    let op = if task.metadata.is_empty()
        && !data.policy.experimental_dorm_logic
        && !task.strict_mood_limit
    {
        data.current_operator(room, index)
    } else {
        data.operators.get(&task.metadata)
    };
    let Some(op) = op.filter(|op| op.current_room == room && op.current_index == index as i32)
    else {
        return reject(task);
    };
    if task.metadata.is_empty() {
        task.metadata = op.name.clone();
    }
    complete_release_marker(data, queue, &task.metadata, task.strict_mood_limit);
    true
}

fn prepare_alpha_member(data: &mut Data, queue: &mut Queue, task: &mut Task) -> bool {
    let op = data.operators.get(&task.metadata);
    let strict = task.strict_mood_limit;
    if (strict && !matches_limit(task, op))
        || (!strict && data.skip_idle_dorm_release(&task.metadata))
    {
        return reject(task);
    }
    let Some((room, index)) = target(task) else {
        return reject(task);
    };
    if !op.is_some_and(|op| op.current_room == room && op.current_index == index as i32) {
        return reject(task);
    }
    // A personal upper limit is allowed to depart early and does not depend
    // on the group's ordinary wait. Revalidate other residents individually.
    let mandatory = mandatory_release_names(data, task).contains(&task.metadata);
    if (mandatory || !strict) && !recovery_mood_complete(data, data.operators.get(&task.metadata)) {
        let Some(due) = data
            .get_dorm_by_name(&task.metadata)
            .and_then(|(_, bed)| bed.time_micros)
        else {
            return reject(task);
        };
        if due > data.now_micros {
            queue.tasks.push(Task {
                plan: std::mem::take(&mut task.plan),
                metadata: task.metadata.clone(),
                strict_mood_limit: strict,
                mood_limit: task.mood_limit,
                ..Task::new(task.kind, due)
            });
            return false;
        }
    }
    complete_release_marker(data, queue, &task.metadata, strict);
    true
}

fn complete_release_marker(data: &mut Data, queue: &mut Queue, name: &str, strict: bool) {
    if !data
        .operators
        .get(name)
        .is_some_and(|op| op.is_high() && op.mood > 0.)
    {
        return;
    }
    let Some((idx, bed)) = data.get_dorm_by_name(name) else {
        return;
    };
    let stamp = bed.time_micros;
    let marker = format!("dorm{idx}");
    let Some(id) = queue
        .find(Query {
            kind: Some(Kind::ShiftOn),
            metadata: &marker,
            ..Query::default()
        })
        .map(|t| t.id)
    else {
        return;
    };
    let Some(task) = queue.tasks.iter_mut().find(|t| t.id == id) else {
        return;
    };
    let mut labels: Vec<&str> = task.metadata.split(',').collect();
    if data.alpha {
        labels.retain(|label| *label != marker);
    } else {
        // The pinned legacy code uses splice(indexOf(marker),1), including
        // its -1 behavior when the queue matched only part of another label.
        let index = labels
            .iter()
            .position(|label| *label == marker)
            .unwrap_or(labels.len() - 1);
        labels.remove(index);
    }
    task.metadata = labels.join(",");
    if !data.alpha || !strict {
        let op = &mut data.operators[name];
        op.mood = op.upper_limit;
        op.time_stamp_micros = stamp;
        if data.alpha {
            op.mood_is_prediction = true;
        }
    }
}
