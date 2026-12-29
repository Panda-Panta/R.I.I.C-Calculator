//! Priority scheduling and dorm protection from Mower b2d9ac8 (MIT).
use super::{Kind, MINUTE, SECOND, SchedulingOptions, Task, advance_maintenance_swaps, minutes};
use crate::Plan;
use std::cmp::Reverse;

pub fn alpha_dorm_minutes(room: &str, options: &SchedulingOptions, fallback: f64) -> f64 {
    let observed = options
        .dorm_durations
        .get(room)
        .into_iter()
        .flat_map(|d| d.iter().rev().take(8))
        .copied()
        .fold(0., f64::max);
    (90_f64.max(fallback * 60.).max(observed * 1.2 + 15.)) / 60.
}

pub(super) fn ordinary_minutes(task: &Task, execution: f64) -> f64 {
    if task.kind == Kind::Furniture {
        return 31.;
    }
    let forced = if matches!(task.kind, Kind::Fiammetta | Kind::ClueParty) {
        3.
    } else {
        1.
    };
    let estimate = (task.plan.len() as f64 * execution).max(forced);
    if task.kind == Kind::ShiftOff {
        estimate * 2.
    } else {
        estimate
    }
}

pub(super) fn room_minutes(task: &Task, options: &SchedulingOptions) -> f64 {
    let execution = options.execution();
    task.plan
        .keys()
        .map(|room| {
            if room.starts_with("dormitory_") {
                alpha_dorm_minutes(room, options, execution)
            } else {
                execution
            }
        })
        .sum()
}

pub fn alpha_support_swap_micros(task: &Task, options: &SchedulingOptions) -> i64 {
    minutes(ordinary_minutes(task, options.execution()).max(room_minutes(task, options)))
}

fn dorm_only(task: &Task) -> bool {
    matches!(
        task.kind,
        Kind::ShiftOff
            | Kind::ShiftOn
            | Kind::ReOrder
            | Kind::ReleaseDorm
            | Kind::FillDorm
            | Kind::NotSpecific
    ) && !task.plan.is_empty()
        && task.plan.keys().all(|room| room.starts_with("dormitory_"))
}

fn dorm_duration(task: &Task, options: &SchedulingOptions) -> f64 {
    task.plan
        .keys()
        .map(|room| alpha_dorm_minutes(room, options, 0.75))
        .sum()
}

fn duration(task: &Task, options: &SchedulingOptions) -> f64 {
    if dorm_only(task) {
        dorm_duration(task, options)
    } else {
        ordinary_minutes(task, options.execution())
    }
}

fn priority_times(tasks: &[Task], options: &SchedulingOptions) -> Vec<i64> {
    let mut times: Vec<_> = tasks
        .iter()
        .filter(|t| options.priority(t))
        .map(|t| t.time_micros)
        .collect();
    times.sort_unstable();
    times
}

fn simplify_fill(task: &mut Task, priority: &[i64], now: i64, options: &SchedulingOptions) {
    if task.kind != Kind::FillDorm
        || task.simple_dorm_fill
        || !task.details.dorm_recovery_restore.is_empty()
    {
        return;
    }
    let end = now + minutes(10_f64.max(options.configured() * 2.));
    if !priority
        .iter()
        .any(|&due| due <= end && (task.time_micros <= now || task.time_micros <= due))
    {
        return;
    }
    if !task.details.dorm_fill_plan.is_empty() {
        task.plan = task
            .details
            .dorm_fill_plan
            .iter()
            .filter(|(room, _)| task.plan.contains_key(*room))
            .map(|(room, row)| (room.clone(), row.clone()))
            .collect::<Plan>();
    }
    task.simple_dorm_fill = true;
}

pub fn simplify_alpha_dorm_fill(
    task: &mut Task,
    tasks: &[Task],
    now: i64,
    options: &SchedulingOptions,
) {
    simplify_fill(task, &priority_times(tasks, options), now, options);
}

fn dorm_deadline(
    task: &Task,
    priority: &[i64],
    start: i64,
    duration_minutes: f64,
    now: i64,
) -> Option<i64> {
    if !dorm_only(task) || task.strict_mood_limit || !task.details.dorm_recovery_restore.is_empty()
    {
        return None;
    }
    let finish = start + minutes(duration_minutes + 1.);
    priority
        .iter()
        .copied()
        .find(|&due| (task.time_micros <= now || task.time_micros <= due) && finish >= due)
}

pub fn defer_alpha_dorm(
    task: &mut Task,
    tasks: &mut [Task],
    room: &str,
    now: i64,
    options: &SchedulingOptions,
) -> bool {
    if !room.starts_with("dormitory_") {
        return false;
    }
    let priority = priority_times(tasks, options);
    let Some(deadline) = dorm_deadline(
        task,
        &priority,
        now,
        alpha_dorm_minutes(room, options, 0.75),
        now,
    ) else {
        return false;
    };
    task.time_micros = now.max(deadline) + SECOND;
    if let Some(entry) = tasks.iter_mut().find(|t| t.id == task.id) {
        entry.time_micros = task.time_micros;
    }
    tasks.sort_by_key(|t| t.time_micros);
    true
}

pub fn sort_alpha_dispatch(tasks: &mut [Task], now: i64, options: &SchedulingOptions) {
    tasks.sort_by_key(|task| {
        let due = task.time_micros <= now;
        let advance =
            options.enable_mastery && task.kind == Kind::SwapSupport && task.advance_support_swap;
        (
            task.execution_failure.is_some(),
            !(due && options.priority(task)),
            !(due && advance),
            !(due && task.strict_mood_limit),
            task.time_micros,
        )
    });
}

pub(super) fn sorted_indices(
    tasks: &[Task],
    predicate: impl Fn(&Task) -> bool,
    descending: bool,
) -> Vec<usize> {
    let mut indices: Vec<_> = (0..tasks.len()).filter(|&i| predicate(&tasks[i])).collect();
    if descending {
        indices.sort_by_key(|&i| Reverse(tasks[i].time_micros));
    } else {
        indices.sort_by_key(|&i| tasks[i].time_micros);
    }
    indices
}

pub(super) fn excluded(task: &Task, options: &SchedulingOptions) -> bool {
    matches!(task.kind, Kind::SwapSupport | Kind::RunOrder)
        || !options.adjust_for_run_orders && task.is_run_order()
}

fn protect_swap(tasks: &mut [Task], index: usize, now: i64, options: &SchedulingOptions) {
    let swap_duration = alpha_support_swap_micros(&tasks[index], options);
    for order in sorted_indices(
        tasks,
        |t| options.adjust_for_run_orders && t.kind == Kind::RunOrder && !t.metadata.is_empty(),
        true,
    ) {
        let time = tasks[order].time_micros;
        let start = now.max(time);
        let finish =
            start.max(time + minutes(options.configured())) + minutes(2. * options.execution());
        let swap = &mut tasks[index];
        if finish <= swap.time_micros || start >= now.max(swap.time_micros) + swap_duration {
            continue;
        }
        if swap.time_micros > now {
            swap.time_micros = now.max(time - swap_duration - SECOND);
        }
        swap.advance_support_swap = true;
    }
    let due = tasks[index].time_micros;
    let mut cursor = now;
    for i in sorted_indices(
        tasks,
        |t| !excluded(t, options) && !t.strict_mood_limit && t.time_micros <= due,
        false,
    ) {
        let task = &mut tasks[i];
        let start = cursor.max(task.time_micros);
        if dorm_only(task) {
            let span = dorm_duration(task, options);
            if dorm_deadline(task, &[due], start, span, now).is_some() {
                task.time_micros = now.max(due) + SECOND
            } else {
                cursor = start + minutes(span)
            }
        } else {
            let finish = start + minutes(ordinary_minutes(task, options.execution()));
            if finish >= due - MINUTE {
                task.time_micros = now.max(due) + 3 * MINUTE;
            } else {
                cursor = finish;
            }
        }
    }
}

fn sorted_rooms(task: &Task) -> Vec<&str> {
    let mut rooms: Vec<_> = task.plan.keys().map(String::as_str).collect();
    rooms.sort_unstable();
    rooms
}

/// Reserve strict personal-cap releases backwards from their original deadlines.
/// A blocker that is already overdue still occupies the current execution window.
fn protect_releases(tasks: &mut [Task], now: i64, options: &SchedulingOptions) {
    let mut releases: Vec<_> = (0..tasks.len())
        .filter(|&i| tasks[i].strict_mood_limit && !tasks[i].plan.is_empty())
        .collect();
    if releases.is_empty() {
        return;
    }
    let due = |t: &Task| {
        t.details
            .mood_limit_deadline_micros
            .unwrap_or(t.time_micros)
    };
    releases.sort_by(|&i, &j| {
        let (a, b) = (&tasks[i], &tasks[j]);
        due(b)
            .cmp(&due(a))
            .then_with(|| b.metadata.cmp(&a.metadata))
            .then_with(|| sorted_rooms(b).cmp(&sorted_rooms(a)))
    });
    let blockers = sorted_indices(
        tasks,
        |t| {
            !t.strict_mood_limit
                && (!t.plan.is_empty() || t.kind != Kind::NotSpecific)
                && (options.adjust_for_run_orders || !t.is_run_order())
                && (t.kind != Kind::SwapSupport || options.enable_mastery)
        },
        true,
    );
    let mut next = i64::MAX;
    for i in releases {
        let time = tasks[i].time_micros;
        let deadline = *tasks[i]
            .details
            .mood_limit_deadline_micros
            .get_or_insert(time);
        let span = minutes(dorm_duration(&tasks[i], options));
        let mut start = time.min(deadline.min(next) - span);
        for &j in &blockers {
            let t = &tasks[j];
            if matches!(t.kind, Kind::RunOrder | Kind::SwapSupport) && t.time_micros <= now {
                continue;
            }
            let estimate = match t.kind {
                Kind::RunOrder => {
                    options.delay().max(options.configured()) + 2. * options.execution()
                }
                Kind::SwapSupport => ordinary_minutes(t, options.execution()),
                _ => duration(t, options),
            };
            let blocker_start = now.max(t.time_micros);
            if start <= blocker_start + minutes(estimate) && now.max(start) + span >= blocker_start
            {
                start = start.min(blocker_start - span - SECOND);
            }
        }
        tasks[i].time_micros = start;
        next = start;
    }
}

pub fn protect_alpha_tasks(tasks: &mut [Task], now: i64, options: &SchedulingOptions) {
    let priority = priority_times(tasks, options);
    if !priority.is_empty() {
        for task in tasks.iter_mut() {
            simplify_fill(task, &priority, now, options);
        }
        if options.enable_mastery {
            let swaps = sorted_indices(tasks, |t| t.kind == Kind::SwapSupport, false);
            if !swaps.is_empty() {
                advance_maintenance_swaps(tasks, now, options, |task| {
                    alpha_support_swap_micros(task, options)
                });
                for i in swaps {
                    protect_swap(tasks, i, now, options);
                }
            }
        }
        let priority = priority_times(tasks, options);
        let mut cursor = now;
        for i in sorted_indices(tasks, |t| !excluded(t, options), false) {
            let task = &mut tasks[i];
            let start = cursor.max(task.time_micros);
            let span = duration(task, options);
            if let Some(deadline) = dorm_deadline(task, &priority, start, span, now) {
                task.time_micros = now.max(deadline) + SECOND;
            } else {
                cursor = start + minutes(span);
            }
        }
    }
    protect_releases(tasks, now, options);
    sort_alpha_dispatch(tasks, now, options);
}
