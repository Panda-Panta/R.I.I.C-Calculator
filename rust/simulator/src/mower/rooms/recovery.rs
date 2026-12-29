//! Ordering for a single-target recovery provider. Based on dorm_recovery.py
//! in Mower alpha c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
use super::{
    FIA, concrete,
    physical::confirm_physical_room,
    read::{Read, observe, read_current},
};
use crate::{
    Host, World,
    mower::{
        data::{Data, Op, RecoveryManager, dorm_candidate_mood, has_resting_mood, resting_mood},
        queue::{Kind, Task},
        runtime::Scheduler,
    },
};
use anyhow::{Result, bail};
use rustc_hash::FxHashSet;
use serde_json::json;
use std::cmp::Ordering;

fn first_manager<'a>(data: &'a Data, room: &str, names: &[String]) -> Option<(usize, &'a Op)> {
    if names.len() != data.plan.get(room)?.len() {
        return None;
    }
    names.iter().enumerate().find_map(|(i, name)| {
        data.operators
            .get(name)
            .filter(|op| op.single_recovery_manager)
            .map(|op| (i, op))
    })
}

fn managers(data: &Data, room: &str, names: &[String]) -> Vec<RecoveryManager> {
    first_manager(data, room, names)
        .map(|(i, op)| (op.name.clone(), i, op.dorm_position_version))
        .into_iter()
        .collect()
}

fn tier(data: &Data, op: &Op) -> u8 {
    if data.is_free_blacklisted(&op.name) || op.workaholic {
        return 7;
    }
    if data.is_resting_priority(&op.name) {
        return 0;
    }
    if op.room == "train" && op.index == 0 || op.current_room == "train" && op.current_index == 0 {
        return 5;
    }
    if op.is_high() {
        return match op.resting_priority.as_str() {
            "high" => 1,
            "low" => 2,
            _ => 4,
        };
    }
    if op.resting_from_train {
        return 5;
    }
    let referenced = if data.alpha {
        data.has_referenced_replacement(&op.name)
    } else {
        data.operators
            .values()
            .any(|owner| owner.native_name != FIA && owner.replacement.contains(&op.name))
    };
    if referenced { 5 } else { 6 }
}

/// Gaps before the target or a fixed provider require a card whose full
/// mood is actually known. An unregistered idle card cannot establish this.
fn full_padding<'a>(data: &'a Data, excluded: &FxHashSet<&str>, room: &str) -> Vec<&'a str> {
    let residents = data.current_room(room, true, None).unwrap_or_default();
    let support = data.current_operator("train", 0);
    let mut candidates = Vec::new();
    for op in data.operators.values() {
        let name = &op.name;
        if excluded.contains(name.as_str())
            || data.busy_resting_names.contains(name)
            || support.is_some_and(|s| s.name == *name)
            || op.is_high()
            || data.alpha && op.single_recovery_manager
            || !op.current_room.is_empty() && !(residents.contains(name) && op.is_resting())
            || data.rest_mood_complete(name)
            || data.is_free_blacklisted(name)
            || op.workaholic
            || op.rest_mood_limit
        {
            continue;
        }
        let checked = data.policy.experimental_dorm_logic
            && op.current_room.is_empty()
            && op.idle_rest_check.is_some_and(|(limit, mood, stamp)| {
                limit >= op.upper_limit && op.mood == mood && op.time_stamp_micros == stamp
            });
        let mood = resting_mood(Some(op), data.now_micros);
        if !checked && mood < op.upper_limit
            || !has_resting_mood(Some(op), data.now_micros)
            || mood < 24.
        {
            continue;
        }
        let rank = tier(data, op);
        if rank != 7 {
            candidates.push((mood, rank, name));
        }
    }
    candidates.sort_by(|a, b| {
        a.0.partial_cmp(&b.0)
            .unwrap_or(Ordering::Equal)
            .then(a.1.cmp(&b.1))
    });
    candidates
        .into_iter()
        .map(|(_, _, name)| name.as_str())
        .collect()
}

#[derive(Debug)]
pub(super) struct Order {
    pub row: Vec<String>,
    pub target: String,
    pub index: usize,
}

pub(super) fn compute_order<'a>(
    data: &Data,
    room: &str,
    names: &'a [String],
    reserve: impl FnOnce(&mut FxHashSet<&'a str>),
) -> Option<Order> {
    if !room.starts_with("dorm") {
        return None;
    }
    let (manager_index, manager) = first_manager(data, room, names)?;
    let (_, name) = names.iter().enumerate().find(|&(i, name)| {
        if name == &manager.name {
            return false;
        }
        data.dynamic_dorm_position(room, i, name)
            || data.alpha
                && data
                    .group_dorms
                    .iter()
                    .find(|b| b.position.0 == room && b.position.1 == i)
                    .is_some_and(|bed| data.recovery_dorm(bed, name))
    })?;
    let target = data.operators.get(name)?;
    if target.single_recovery_manager || target.mood >= 24. || target.room.starts_with("dorm") {
        return None;
    }
    let index = names.iter().position(|name| name == &target.name)?;
    if target.dorm_recovery_room == room
        && target.dorm_recovery_index == index as i32
        && target.current_room == room
        && target.current_index == index as i32
        && matches!(target.dorm_recovery_fixed.as_slice(),[(name,i,version)]
            if name==&manager.name&&*i==manager_index&&*version==manager.dorm_position_version)
        && manager.current_room == room
        && manager.current_index == manager_index as i32
    {
        return None;
    }
    let mut row = Vec::with_capacity(names.len());
    for (i, name) in names.iter().enumerate() {
        let op = data.operators.get(name);
        let keep = if *name == target.name
            || *name == manager.name
            || op.is_some_and(|o| {
                o.native_name == FIA || data.alpha && i < index && o.single_recovery_manager
            }) {
            true
        } else if data.alpha && i < index {
            dorm_candidate_mood(data, name).is_some_and(|m| m >= 24.)
        } else if data.dynamic_dorm_position(room, i, name)
            || data.dorm_replacement_for_slot(name, room, i)
                && op.is_none_or(|o| o.time_stamp_micros.is_none() || o.mood < 24.)
        {
            false
        } else if !concrete(name) {
            return None;
        } else {
            true
        };
        row.push(if keep { name.clone() } else { String::new() });
    }
    while row.last().is_some_and(String::is_empty) {
        row.pop();
    }
    if row.iter().any(String::is_empty) {
        let mut excluded: FxHashSet<_> = names.iter().map(String::as_str).collect();
        reserve(&mut excluded);
        let mut padding = full_padding(data, &excluded, room).into_iter();
        for gap in row.iter_mut().filter(|n| n.is_empty()) {
            padding.next()?.clone_into(gap);
        }
    }
    Some(Order {
        row,
        target: target.name.clone(),
        index,
    })
}

pub(super) struct Admission {
    pub ordered: bool,
    /// Only set after a temporary selection changed the observed roster.
    pub observed: Option<Vec<String>>,
}

pub(super) fn ensure(
    s: &mut Scheduler,
    w: &mut World,
    host: &mut Host,
    task: &mut Task,
    room: &str,
    names: &[String],
    current: Option<&[String]>,
) -> Result<Admission> {
    let pending = task.details.dorm_recovery_restore.iter().any(|r| r == room);
    let unchanged = Admission {
        ordered: pending,
        observed: None,
    };
    if !room.starts_with("dorm") || task.kind == Kind::Fiammetta {
        return Ok(Admission {
            ordered: false,
            observed: None,
        });
    }
    let Some(Order {
        mut row,
        target,
        index,
    }) = compute_order(&s.data, room, names, |excluded| {
        for other in &s.queue.tasks {
            let owner = if other.id == task.id { &*task } else { other };
            for (key, names) in &owner.plan {
                if owner.id != task.id || key != room {
                    excluded.extend(names.iter().map(String::as_str));
                }
            }
        }
    })
    else {
        return Ok(unchanged);
    };
    if s.queue.iter().any(|other| {
        other.id != task.id
            && other.time_micros >= task.time_micros
            && other.time_micros <= task.time_micros + 1_000_000
            && other
                .plan
                .get(room)
                .and_then(|row| row.get(index))
                .is_some_and(|n| concrete(n) && *n != target)
    }) {
        return Ok(unchanged);
    }
    if !pending {
        task.details.dorm_recovery_restore.push(room.to_owned());
    }
    let current = current.unwrap_or_else(|| {
        read_current(&s.data, room, &mut s.room_buffers.recovery_row).unwrap_or_default()
    });
    let mut same_as_final = names == current;
    let short_len = row.len();
    let mut observed = false;
    if !matches_partial(names.len(), &row, current) {
        s.room_buffers
            .picker
            .select_recovery_names(w, host, &mut s.data, room, &mut row, task)?;
        // Confirmation uses the short list. Only the two observations need
        // trailing empty slots to prove the exact intermediate roster.
        row.resize(names.len(), String::new());
        observe(
            s,
            w,
            host,
            room,
            Some(task),
            Read {
                departing: Some(&row),
                ..Default::default()
            },
        )?;
        confirm_physical_room(s, w, host, room, &row[..short_len]);
        observe(
            s,
            w,
            host,
            room,
            Some(task),
            Read {
                confirmed: Some(&row),
                ..Default::default()
            },
        )?;
        let current =
            read_current(&s.data, room, &mut s.room_buffers.recovery_row).unwrap_or_default();
        if current != row {
            let detail = json!({"room":room,"expected":row,"current":current});
            bail!("Mower dorm recovery ordering observation failed {detail}");
        }
        // The equality check makes the padded row a verified observation.
        observed = true;
        same_as_final = names == current;
    }
    if !same_as_final
        && let Some((_, bed)) = s.data.get_dorm_by_name_mut(&target)
        && bed.name == target
    {
        bed.time_micros = None;
    }
    let selected = &row[..short_len];
    let incomplete = if s.data.alpha {
        selected.iter().take(index).any(|n| {
            !s.data
                .operators
                .get(n)
                .is_some_and(|op| op.native_name == FIA || op.single_recovery_manager)
                && dorm_candidate_mood(&s.data, n).is_none_or(|m| m < 24.)
        })
    } else {
        selected
            .iter()
            .any(|n| !names.contains(n) && s.data.operators.get(n).is_some_and(|op| op.mood < 24.))
    };
    let providers = managers(&s.data, room, names);
    let target_name = target;
    let target = &mut s.data.operators[&target_name];
    if incomplete || target.mood >= 24. {
        target.clear_dorm_recovery();
    } else {
        room.clone_into(&mut target.dorm_recovery_room);
        target.dorm_recovery_index = index as i32;
        target.dorm_recovery_fixed = providers;
    }
    s.data.recovery_order_version += 1;
    w.recovery_order.sync_op(&s.data, &target_name);
    // The version advances even if padding is incomplete or the previous
    // marker had the same recipient. Mower recomputes recovery at this point.
    host.invalidate_rates();
    Ok(Admission {
        ordered: true,
        observed: observed.then_some(row),
    })
}

fn matches_partial(len: usize, row: &[String], current: &[String]) -> bool {
    (0..len)
        .all(|i| current.get(i).map(String::as_str) == Some(row.get(i).map_or("", String::as_str)))
}
