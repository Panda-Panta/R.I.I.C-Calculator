//! Stable native task scheduling. Port of scheduler_task.scheduling.
//! Upstream c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
use super::maintenance::adjust_maintenance;
use super::protection::{excluded, ordinary_minutes, room_minutes, sorted_indices};
use super::{
    Kind, MINUTE, SECOND, SchedulingOptions, Task, advance_maintenance_orders,
    alpha_support_swap_micros, merge_alpha_releases, minutes, protect_alpha_tasks,
    sort_alpha_dispatch,
};
use crate::Plan;

pub type Conflict = (u64, u64);

fn remove_from_dorm(merged: &mut Plan, name: &str) {
    if matches!(name, "" | "Current" | "Free") {
        return;
    }
    for destination in merged.values_mut().flatten() {
        if destination == name {
            *destination = "Free".to_owned();
        }
    }
}

/// Consecutive deferrals combine dorm rows into the first downshift. Explicit
/// group requests cannot be coalesced, since they need independent confirmation.
fn merge_deferred_dorm_schedules(tasks: &mut Vec<Task>) {
    if tasks
        .iter()
        .any(|t| t.details.backup_group_request.is_some())
    {
        return;
    }
    let mergeable = |t: &Task| matches!(t.kind, Kind::ShiftOn | Kind::ShiftOff | Kind::ReOrder);
    let dorm = |room: &str| room.starts_with("dormitory_");
    let dorm_tasks: Vec<_> = (0..tasks.len())
        .filter(|&i| mergeable(&tasks[i]) && tasks[i].plan.keys().any(|r| dorm(r)))
        .collect();
    let first_shift = dorm_tasks
        .iter()
        .copied()
        .find(|&i| tasks[i].kind == Kind::ShiftOff);
    if dorm_tasks.len() < 2 && first_shift.is_none() {
        return;
    }
    let anchor = first_shift.unwrap_or_else(|| *dorm_tasks.last().unwrap());
    let mut merged = Plan::default();
    for task in tasks.iter().filter(|t| mergeable(t)) {
        for (_, row) in task.plan.iter().filter(|(r, _)| !dorm(r)) {
            for name in row {
                remove_from_dorm(&mut merged, name);
            }
        }
        for (room, row) in task.plan.iter().filter(|(r, _)| dorm(r)) {
            let target = merged.entry(room.clone()).or_default();
            if target.len() < row.len() {
                target.resize(row.len(), "Current".into());
            }
            for (index, name) in row.iter().enumerate() {
                if name == "Current" {
                    continue;
                }
                remove_from_dorm(&mut merged, name);
                merged[room][index] = name.clone();
            }
        }
    }
    for &i in &dorm_tasks {
        tasks[i].plan.retain(|room, _| !dorm(room));
    }
    tasks[anchor].plan.extend(merged);
    let mut remove = vec![false; tasks.len()];
    for &i in &dorm_tasks {
        let task = &tasks[i];
        if i == anchor || task.kind == Kind::ShiftOff || !task.plan.is_empty() {
            continue;
        }
        remove[i] = true;
        if task.kind == Kind::ReOrder
            && tasks.get(i + 1).is_some_and(|next| {
                next.kind == Kind::NotSpecific
                    && next.plan.is_empty()
                    && next.time_micros == task.time_micros
            })
        {
            remove[i + 1] = true;
        }
    }
    let mut indices = remove.into_iter();
    tasks.retain(|_| !indices.next().unwrap());
}

fn estimate(task: &Task, options: &SchedulingOptions) -> f64 {
    match task.kind {
        Kind::Fiammetta | Kind::ClueParty => 3.,
        Kind::Furniture => 31.,
        _ if task.plan.is_empty() => 1.,
        _ if options.experimental || options.alpha => room_minutes(task, options),
        _ => task.plan.len() as f64 * options.execution(),
    }
}

fn schedule_orders(
    tasks: &mut Vec<Task>,
    now: i64,
    options: &SchedulingOptions,
) -> Option<Conflict> {
    if tasks.is_empty() {
        return None;
    }
    if options.alpha {
        advance_maintenance_orders(tasks, now, options);
    } else if let Some(window) = options.maintenance {
        adjust_maintenance(tasks, options.gap(), window);
    }
    tasks.sort_by_key(|t| t.time_micros);
    let mut previous: Option<usize> = None;
    let mut total = 0.;
    for i in 0..tasks.len() {
        let task = &tasks[i];
        if task.kind == Kind::RunOrder {
            if !options.alpha
                && !task.adjusted
                && let Some(prev) = previous
            {
                let prior = &tasks[prev];
                if task.time_micros - prior.time_micros < minutes(options.delay())
                    && now < prior.time_micros
                {
                    return Some((prior.id, task.id));
                }
            }
            previous = Some(i);
            total = 0.;
            continue;
        }
        let Some(next) = (i + 1..tasks.len()).find(|&j| tasks[j].kind == Kind::RunOrder) else {
            break;
        };
        // The native scan accumulates estimates again for each following
        // suffix, resetting only across an idle gap or an actual order.
        for item in &tasks[i..next] {
            let cost = estimate(item, options);
            if now + minutes(total + cost) < item.time_micros {
                total = 0.;
            } else {
                total += cost;
            }
        }
        let order_time = tasks[next].time_micros;
        if now + minutes(total) <= order_time {
            continue;
        }
        if order_time - now > 10 * MINUTE {
            break;
        }
        let mut pending: Vec<_> = tasks.drain(i..next).collect();
        if options.experimental || options.alpha {
            merge_deferred_dorm_schedules(&mut pending);
        }
        let mut cursor = order_time;
        for item in &mut pending {
            if !item.adjusted {
                cursor += SECOND;
                item.time_micros = cursor;
            }
        }
        tasks.splice(i..i, pending);
        break;
    }
    tasks.sort_by_key(|t| t.time_micros);
    None
}

fn swap_gap(options: &SchedulingOptions) -> i64 {
    minutes(
        10_f64
            .max(options.delay() * 2.)
            .max(options.configured() * 2.),
    )
}

fn protect_swaps(tasks: &mut [Task], now: i64, options: &SchedulingOptions) -> Option<Conflict> {
    let gap = swap_gap(options);
    let mut conflict = None;
    for swap in sorted_indices(tasks, |t| t.kind == Kind::SwapSupport, false) {
        let due = tasks[swap].time_micros;
        let swap_id = tasks[swap].id;
        if options.adjust_for_run_orders {
            for task in tasks
                .iter_mut()
                .filter(|t| t.kind == Kind::RunOrder && !t.metadata.is_empty())
            {
                if now.max(task.time_micros) + gap <= due || task.time_micros > due + gap {
                    continue;
                }
                if now + gap < due {
                    conflict.get_or_insert((task.id, swap_id));
                } else {
                    task.time_micros = now.max(due) + gap + SECOND;
                }
            }
        }
        let mut cursor = now;
        for i in sorted_indices(
            tasks,
            |t| !excluded(t, options) && !t.strict_mood_limit && t.time_micros <= due,
            false,
        ) {
            let task = &mut tasks[i];
            let finish =
                cursor.max(task.time_micros) + minutes(ordinary_minutes(task, options.execution()));
            if finish >= due - MINUTE {
                task.time_micros = now.max(due) + 3 * MINUTE;
            } else {
                cursor = finish;
            }
        }
    }
    tasks.sort_by_key(|t| t.time_micros);
    conflict
}

pub fn protect_support_swaps(
    tasks: &mut Vec<Task>,
    now: i64,
    options: &SchedulingOptions,
) -> Option<Conflict> {
    let failed: Vec<_> = tasks
        .extract_if(.., |t| t.execution_failure.is_some())
        .collect();
    let conflict = if !options.alpha && options.enable_mastery {
        protect_swaps(tasks, now, options)
    } else {
        None
    };
    tasks.extend(failed);
    conflict
}

/// Run the native projection on a filtered list and write the effects back in
/// original order. Removed jobs remain removed, equal jobs retain distinct IDs.
pub(super) fn filtered<T>(
    tasks: &mut Vec<Task>,
    exclude: impl Fn(&Task) -> bool,
    run: impl FnOnce(&mut Vec<Task>) -> T,
) -> T {
    let order: Vec<_> = tasks.iter().map(|t| t.id).collect();
    let held: Vec<_> = tasks.extract_if(.., |t| exclude(t)).collect();
    let result = run(tasks);
    tasks.extend(held);
    tasks.sort_by_key(|t| order.iter().position(|&id| id == t.id).unwrap());
    result
}

fn schedule_active(
    tasks: &mut Vec<Task>,
    now: i64,
    options: &SchedulingOptions,
) -> Option<Conflict> {
    if options.alpha {
        merge_alpha_releases(
            tasks,
            options.merge_interval_minutes.unwrap_or(10.),
            options,
        );
        // Without protected jobs, merge_alpha_releases has already established
        // stable ordinary-first ordering across the ideal production clock.
        if !options.adjust_for_run_orders
            && !tasks
                .iter()
                .any(|t| t.strict_mood_limit || t.kind == Kind::SwapSupport)
        {
            return None;
        }
    }
    let fixed = |t: &Task| {
        t.strict_mood_limit
            || (options.alpha || options.experimental) && t.kind == Kind::FillDorm
            || options.enable_mastery && t.kind == Kind::SwapSupport
    };
    let conflict = if !options.adjust_for_run_orders {
        None
    } else if tasks.iter().any(fixed) {
        filtered(tasks, fixed, |ordinary| {
            schedule_orders(ordinary, now, options)
        })
    } else {
        schedule_orders(tasks, now, options)
    };
    if options.alpha {
        protect_alpha_tasks(tasks, now, options);
        if options.enable_mastery
            && tasks.iter().any(|t| {
                t.kind == Kind::SwapSupport
                    && t.time_micros <= now + alpha_support_swap_micros(t, options) + MINUTE
            })
        {
            return None;
        }
        sort_alpha_dispatch(tasks, now, options);
    } else {
        if options.enable_mastery {
            let swap_conflict = protect_swaps(tasks, now, options);
            if swap_conflict.is_some()
                || tasks.iter().any(|t| {
                    t.kind == Kind::SwapSupport && t.time_micros <= now + swap_gap(options)
                })
            {
                return swap_conflict;
            }
        }
        tasks.sort_by_key(|t| t.time_micros);
    }
    conflict
}

pub fn schedule_tasks(
    tasks: &mut Vec<Task>,
    now: i64,
    options: &SchedulingOptions,
) -> Option<Conflict> {
    if options.alpha
        && !options.adjust_for_run_orders
        && tasks.iter().all(|t| {
            t.execution_failure.is_none()
                && !t.strict_mood_limit
                && !matches!(t.kind, Kind::ReleaseDorm | Kind::SwapSupport)
        })
    {
        tasks.sort_by_key(|t| (t.time_micros, t.is_run_order()));
        return None;
    }
    let failed: Vec<_> = tasks
        .extract_if(.., |t| t.execution_failure.is_some())
        .collect();
    let conflict = schedule_active(tasks, now, options);
    tasks.extend(failed);
    conflict
}
