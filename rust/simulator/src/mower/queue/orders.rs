//! Read priority from Mower alpha f19abfa3 and refresh_run_order_time from
//! c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
use super::scheduling::filtered;
use super::{
    Kind, MINUTE, Query, Queue, SECOND, SchedulingOptions, Task, protect_alpha_tasks,
    protect_support_swaps,
};

fn priority(t: &Task, now: i64, options: &SchedulingOptions, startup: bool) -> bool {
    t.execution_failure.is_none()
        && t.time_micros <= now + MINUTE
        && (options.adjust_for_run_orders
            && t.kind == Kind::RunOrder
            && (startup || !t.metadata.is_empty())
            || options.enable_mastery && t.kind == Kind::SwapSupport
            || t.strict_mood_limit && !t.plan.is_empty())
}

pub fn order_read_priority_tasks<'a>(
    tasks: &'a [Task],
    now: i64,
    options: &SchedulingOptions,
    startup: bool,
) -> Vec<&'a Task> {
    tasks
        .iter()
        .filter(|t| priority(t, now, options, startup))
        .collect()
}

pub fn order_read_dispatch_tasks<'a>(
    tasks: &'a [Task],
    now: i64,
    options: &SchedulingOptions,
) -> Vec<&'a Task> {
    let blocked = tasks.iter().any(|t| priority(t, now, options, false));
    tasks
        .iter()
        .filter(|t| t.execution_failure.is_none() && (!blocked || t.kind != Kind::RefreshTime))
        .collect()
}

pub fn next_order_read_task<'a>(
    queue: &'a Queue,
    now: i64,
    options: &SchedulingOptions,
) -> Option<&'a Task> {
    let first = queue.first_active()?;
    if first.kind == Kind::RefreshTime && queue.iter().any(|t| priority(t, now, options, false)) {
        return queue
            .iter()
            .find(|t| t.execution_failure.is_none() && t.kind != Kind::RefreshTime);
    }
    Some(first)
}

/// Actual refresh reads consume the protection budget even in the ideal model.
/// The ideal order completion wake itself has no execution cost.
pub fn protect_read_priorities(queue: &mut Queue, now: i64, options: &SchedulingOptions) {
    let read_options = SchedulingOptions {
        adjust_for_run_orders: true,
        ..options.clone()
    };
    filtered(
        &mut queue.tasks,
        |t| {
            t.execution_failure.is_some()
                || !options.adjust_for_run_orders && t.kind == Kind::RunOrder
        },
        |active| {
            if options.alpha {
                protect_alpha_tasks(active, now, &read_options);
            } else {
                protect_support_swaps(active, now, &read_options);
            }
        },
    );
    queue.sort();
}

pub fn refresh_trading_spec(name: &str, config: &[String]) -> (bool, Vec<String>) {
    let Some(entry) = config.iter().find(|s| s.to_lowercase().contains(name)) else {
        return (false, vec![]);
    };
    let rooms = entry.replace(name, "");
    (
        true,
        if rooms.is_empty() {
            vec![]
        } else {
            rooms.split(',').map(str::to_owned).collect()
        },
    )
}

/// The native list.remove matches the first equal task, even when it is a
/// different room's object. Queue::consume instead matches by task identity.
fn first_equal(queue: &Queue, task: &Task) -> usize {
    queue
        .iter()
        .position(|other| other.id == task.id || other.equals(task))
        .expect("refresh task belongs to queue")
}

pub fn refresh_run_order_time(queue: &mut Queue, now: i64, room: &str) {
    let query = Query {
        kind: Some(Kind::RunOrder),
        metadata: room,
        time_micros: Some(now + 15 * MINUTE),
        ..Query::default()
    };
    if let Some(distant) = queue.find(Query {
        comparison: '>',
        ..query
    }) {
        let idx = first_equal(queue, distant);
        queue.remove(idx);
    }
    if let Some(near) = queue.find(query)
        && near.time_micros > now
    {
        let idx = first_equal(queue, near);
        let time_micros = queue
            .first()
            .filter(|t| t.kind != Kind::Fiammetta)
            .map_or(now, |task| task.time_micros - SECOND);
        queue.remove(idx);
        queue.push(Task {
            kind: Kind::RefreshTime,
            metadata: room.into(),
            time_micros,
            ..Task::default()
        });
    }
}
