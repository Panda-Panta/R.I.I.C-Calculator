//! Resident-preserving release batches from generate_plan_by_drom and merge_release_dorm.
//! Upstream c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
use super::{Kind, MINUTE, ReleaseTargets, SECOND, SchedulingOptions, Task, minutes};
use std::collections::BTreeMap;

pub fn merge_release_dorm(tasks: &mut [Task], interval_minutes: f64) {
    let interval = minutes(interval_minutes);
    for i in (0..tasks.len().saturating_sub(1)).rev() {
        let task = &tasks[i];
        if task.kind != Kind::ReleaseDorm
            || task.strict_mood_limit
            || tasks[..i].iter().any(|other| {
                other.kind != Kind::ReleaseDorm && other.time_micros > task.time_micros - MINUTE
            })
        {
            continue;
        }
        if task.time_micros + interval > tasks[i + 1].time_micros {
            tasks[i].time_micros = tasks[i + 1].time_micros + SECOND;
            tasks.swap(i, i + 1);
        }
    }
}

fn ordinary_release(task: &Task) -> Option<(&str, ReleaseTargets)> {
    if task.kind != Kind::ReleaseDorm
        || task.strict_mood_limit
        || task.product_shift_locked
        || task.plan.len() != 1
    {
        return None;
    }
    let (room, row) = task.plan.first()?;
    let mut free = 0;
    for name in row {
        match name.as_str() {
            "Free" => free += 1,
            "Current" => {}
            _ => return None,
        }
    }
    if free == 0 {
        return None;
    }
    let targets = task.release_dorm_targets();
    (targets.len() == free).then_some((room.as_str(), targets))
}

/// Build batches backwards. The latest ordinary release in each room retains
/// identity, but its original start constrains future merges across schedules.
pub fn merge_alpha_releases(
    tasks: &mut Vec<Task>,
    interval_minutes: f64,
    options: &SchedulingOptions,
) {
    if tasks.len() <= 1 {
        return;
    }
    let ideal = !options.adjust_for_run_orders;
    if !tasks.iter().any(|task| task.kind == Kind::ReleaseDorm) {
        tasks.sort_by_key(|t| (t.time_micros, ideal && t.is_run_order()));
        return;
    }
    tasks.sort_by_key(|task| task.time_micros);
    let interval = minutes(interval_minutes);
    let mut rooms = BTreeMap::<String, Task>::new();
    let mut latest = 0;
    let mut orders = Vec::new();
    let mut reversed = Vec::with_capacity(tasks.len());
    let flush = |rooms: &mut BTreeMap<String, Task>, latest: i64, reversed: &mut Vec<Task>| {
        for mut task in std::mem::take(rooms).into_values().rev() {
            task.details
                .release_start_micros
                .get_or_insert(task.time_micros);
            task.time_micros = latest;
            reversed.push(task);
        }
    };
    while let Some(task) = tasks.pop() {
        if ideal && task.is_run_order() {
            orders.push(task);
            continue;
        }
        let Some((room, mut targets)) = ordinary_release(&task) else {
            flush(&mut rooms, latest, &mut reversed);
            reversed.push(task);
            continue;
        };
        let start = task
            .details
            .release_start_micros
            .unwrap_or(task.time_micros);
        let existing = rooms.get(room).map(Task::release_dorm_targets);
        let conflict = latest != start && latest - start >= interval
            || existing.as_ref().is_some_and(|previous| {
                targets.iter().any(|(name, position)| {
                    previous.contains_key(name) || previous.values().any(|pos| pos == position)
                })
            });
        if !rooms.is_empty() && conflict {
            flush(&mut rooms, latest, &mut reversed);
        }
        if rooms.is_empty() {
            latest = task.time_micros;
        }
        if let Some(batch) = rooms.get_mut(room) {
            let source = &task.plan[room];
            let dest = &mut batch.plan[room];
            for (idx, name) in source.iter().enumerate() {
                if name == "Free" {
                    if idx >= dest.len() {
                        dest.resize(idx + 1, "Current".into());
                    }
                    dest[idx] = "Free".into();
                }
            }
            targets.extend(existing.unwrap());
            batch.metadata = targets
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>()
                .join(",");
            batch.details.release_targets = Some(targets);
            batch.details.release_start_micros = Some(
                start.min(
                    batch
                        .details
                        .release_start_micros
                        .unwrap_or(batch.time_micros),
                ),
            );
        } else {
            rooms.insert(room.to_owned(), task);
        }
    }
    flush(&mut rooms, latest, &mut reversed);
    reversed.reverse();
    if !orders.is_empty() {
        reversed.extend(orders.into_iter().rev());
        reversed.sort_by_key(|t| t.time_micros);
    }
    *tasks = reversed;
}
