//! Mower backup_group_tasks.py (MIT, Copyright 2021 Nano), ported via
//! mowerBackupGroupTasks.ts. Requests belong to a plan, not to its room overlay.
use super::super::{
    data::{Data, arrangement_group_transitions},
    meta::{urgent_pending_supporters, urgent_recall_blocked},
    queue::{BackupGroupRequest, Kind, Queue, Task},
};
use crate::{Map, Set};
use anyhow::{Context, Result, ensure};

#[derive(Clone, Debug, Default)]
pub struct GroupTaskState {
    pub issued: Set,
    pub held: Set,
}

fn requests(data: &Data) -> impl Iterator<Item = (usize, &super::super::data::BackupGroupTask)> {
    data.backup_group_tasks
        .iter()
        .enumerate()
        .filter(|(i, _)| data.plan_conditions.get(*i) == Some(&true))
        .flat_map(|(i, tasks)| tasks.iter().map(move |task| (i, task)))
}

fn held_groups(data: &Data, action: &str, forced_only: bool) -> Set {
    requests(data)
        .filter(|(_, task)| {
            task.action == action
                && (task.mode == "forced" || (!forced_only && task.mode == "while_active"))
        })
        .map(|(_, task)| task.group.clone())
        .collect()
}

pub fn held_rest_groups(data: &Data, forced_only: bool) -> Set {
    held_groups(data, "off", forced_only)
}

pub fn forced_work_groups(data: &Data) -> Set {
    held_groups(data, "on", true)
}

pub fn forced_work_return(data: &Data, name: &str, working: &Set) -> bool {
    let Some(op) = data.operators.get(name) else {
        return false;
    };
    !op.room.starts_with("dorm")
        && working
            .iter()
            .any(|g| data.shift_group_members(g).iter().any(|m| m == name))
        && (!op.multi_group()
            || op.group_bindings.iter().all(|b| {
                b.group.is_empty() || working.contains(&b.group) || !data.group_is_resting(&b.group)
            }))
}

fn anchor(data: &Data, group: &str) -> Result<String> {
    data.shift_group_members(group)
        .into_iter()
        .find(|name| {
            data.operators
                .get(name)
                .is_some_and(|op| op.group == group && data.is_group_shift_anchor(op))
        })
        .with_context(|| format!("绑组任务找不到工作主班：{group}"))
}

/// Validate a complete set before any read-side scheduling decisions.
pub(super) fn validate_group_tasks(data: &Data) -> Result<()> {
    let mut directions = Map::<&str>::default();
    for (_, task) in requests(data) {
        let group = &task.group;
        ensure!(
            directions
                .insert(group.clone(), &task.action)
                .is_none_or(|prev| prev == task.action),
            "生效副表对同一绑组安排了相反的上下班任务：{group}"
        );
    }
    for group in directions.keys() {
        anchor(data, group)?;
    }
    Ok(())
}

fn request_key(request: &BackupGroupRequest) -> String {
    serde_json::json!([request.backup, request.group, request.action, request.mode]).to_string()
}

pub fn sync_group_tasks(
    data: &Data,
    queue: &mut Queue,
    issued: &mut Set,
    parked: &mut Vec<Task>,
) -> Result<()> {
    validate_group_tasks(data)?;
    let working = forced_work_groups(data);
    let requests: Vec<_> = requests(data)
        .map(|(backup, t)| BackupGroupRequest {
            backup,
            group: t.group.clone(),
            action: t.action.clone(),
            mode: t.mode.clone(),
        })
        .collect();
    let active: Set = requests.iter().map(request_key).collect();
    let keep = |task: &Task| {
        task.details
            .backup_group_request
            .as_ref()
            .is_none_or(|r| active.contains(&request_key(r)))
            || task.arrangement_started
            || task.backup_shift_active
            || !task.details.group_shift_expected.is_empty()
    };
    queue.tasks.retain(|task| {
        keep(task)
            && !(task.kind == Kind::ExhaustOff
                && !working.is_empty()
                && !task.retains_execution()
                && task.details.backup_group_request.is_none()
                && !task.arrangement_started
                && task.plan.is_empty()
                && task.metadata.split(',').any(|name| {
                    data.operators
                        .get(name)
                        .is_some_and(|op| working.contains(&op.group))
                }))
    });
    parked.retain(keep);
    issued.retain(|key| active.contains(key));

    for request in requests {
        let key = request_key(&request);
        if request.mode == "once" && issued.contains(&key) {
            continue;
        }
        if queue.tasks.iter().chain(parked.iter()).any(|task| {
            task.details
                .backup_group_request
                .as_ref()
                .is_some_and(|r| r.group == request.group && r.action == request.action)
        }) {
            continue;
        }
        let off = request.action == "off";
        if data.group_is_resting(&request.group) == off {
            issued.insert(key);
            continue;
        }
        let members = data.shift_group_members(&request.group);
        if off && urgent_recall_blocked(data, &members, &urgent_pending_supporters(&queue.tasks)) {
            continue;
        }
        let mut task = Task::new(
            if off { Kind::ExhaustOff } else { Kind::ShiftOn },
            data.now_micros,
        );
        if off {
            task.metadata = anchor(data, &request.group)?;
        } else {
            for name in members {
                let Some(op) = data.operators.get(&name) else {
                    continue;
                };
                let Some(slots) = data.plan.get(&op.room) else {
                    continue;
                };
                let row = task
                    .plan
                    .entry(op.room.clone())
                    .or_insert_with(|| vec!["Current".into(); slots.len()]);
                if let Some(slot) = row.get_mut(op.index as usize) {
                    *slot = name;
                }
            }
        }
        task.details.backup_group_request = Some(request);
        queue.tasks.push(task);
        issued.insert(key);
    }
    filter_held_returns(data, queue, &held_rest_groups(data, false));
    Ok(())
}

/// A held group cancels its share of an unstarted return only. The other groups
/// in a merged return must retain their slots and get a fresh shift preview.
fn filter_held_returns(data: &Data, queue: &mut Queue, held: &Set) {
    if held.is_empty() {
        return;
    }
    queue.tasks.retain_mut(|task| {
        if task.kind != Kind::ShiftOn
            || task.retains_execution()
            || task.details.backup_group_request.is_some()
            || task.exhaust_support
            || task.backup_shift_active
            || task.arrangement_started
            || task.product_shift_locked
            || !task.details.dorm_recovery_restore.is_empty()
            || !task.details.group_shift_expected.is_empty()
        {
            return true;
        }
        let members: Set = arrangement_group_transitions(data, &task.plan)
            .into_iter()
            .filter(|(g, resting)| !resting && held.contains(g))
            .flat_map(|(g, _)| data.shift_group_members(&g))
            .collect();
        if members.is_empty() {
            return true;
        }
        task.plan.retain(|room, row| {
            for (index, name) in row.iter_mut().enumerate() {
                if members.contains(name.as_str())
                    || room.starts_with("dorm")
                        && data
                            .current_operator(room, index)
                            .is_some_and(|op| members.contains(&op.name))
                {
                    *name = "Current".into();
                }
            }
            row.iter().any(|name| name != "Current")
        });
        if task.plan.is_empty() {
            return false;
        }
        task.details.backup_shift_intent = None;
        task.details.backup_shift_conditions = None;
        task.details.group_shift_transitions.clear();
        true
    });
}

pub fn forced_group_covers(data: &Data, own_slot: Option<&str>) -> (Set, Set) {
    let (mut names, mut slots) = (Set::default(), Set::default());
    for group in held_rest_groups(data, true) {
        if !data.group_is_resting(&group) {
            continue;
        }
        for name in data.shift_group_members(&group) {
            let Some(op) = data.operators.get(&name) else {
                continue;
            };
            let slot = format!("{}\0{}", op.room, op.index);
            if own_slot == Some(&slot) {
                continue;
            }
            let Some(cover) = data.current_operator(&op.room, op.index) else {
                continue;
            };
            if cover.name == name {
                continue;
            }
            names.insert(cover.name.clone());
            slots.insert(slot);
        }
    }
    (names, slots)
}
