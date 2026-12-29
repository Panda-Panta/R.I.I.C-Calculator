//! Mower maintenance and daily reset timing, 3de2b2ac6f1aeff6513b63faaeea4b2369cf8856 (MIT).
use super::{Kind, MINUTE, SECOND, SchedulingOptions, Task};

/// The reference reset is supplied by the caller. There is no implicit midnight.
pub fn next_daily_reset(now: i64, first_daily_reset_micros: Option<i64>) -> Option<i64> {
    const DAY: i64 = 24 * 60 * MINUTE;
    let first = first_daily_reset_micros?;
    if now < first {
        return Some(first);
    }
    Some(first + ((now - first) / DAY + 1) * DAY)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum WindowKind {
    Orders,
    Swaps,
}

pub fn maintenance_windows(
    now: i64,
    options: &SchedulingOptions,
    kind: WindowKind,
) -> Vec<(i64, i64)> {
    let mut windows = Vec::new();
    if let Some(reset) = next_daily_reset(now, options.first_daily_reset_micros) {
        windows.push((reset, reset));
    }
    if let Some((start, end)) = options.maintenance {
        match kind {
            WindowKind::Orders => windows.push((start, end)),
            WindowKind::Swaps => {
                if let Some(end) = options.maintenance_end_micros {
                    windows.push((start, end));
                }
            }
        }
    }
    windows.sort_by(|a, b| {
        b.0.cmp(&a.0).then_with(|| {
            if kind == WindowKind::Orders {
                b.1.cmp(&a.1)
            } else {
                std::cmp::Ordering::Equal
            }
        })
    });
    windows
}

pub(super) fn adjust_maintenance(tasks: &mut [Task], gap: i64, (start, end): (i64, i64)) {
    let deadline = start - gap;
    let mut affected: Vec<_> = tasks
        .iter_mut()
        .filter(|t| {
            t.kind == Kind::RunOrder && deadline < t.time_micros && t.time_micros < end + gap
        })
        .collect();
    affected.sort_by_key(|t| t.time_micros);
    for (i, task) in affected.into_iter().enumerate() {
        task.time_micros = deadline - (i as i64 + 1) * SECOND;
        task.adjusted = true;
    }
}

pub fn advance_maintenance_orders(tasks: &mut [Task], now: i64, options: &SchedulingOptions) {
    if !options.adjust_for_run_orders {
        return;
    }
    for window in maintenance_windows(now, options, WindowKind::Orders) {
        adjust_maintenance(tasks, options.gap(), window);
    }
}

pub fn advance_maintenance_swaps(
    tasks: &mut [Task],
    now: i64,
    options: &SchedulingOptions,
    duration: impl Fn(&Task) -> i64,
) {
    if !options.enable_mastery {
        return;
    }
    let mut swaps: Vec<_> = tasks
        .iter_mut()
        .filter(|t| t.kind == Kind::SwapSupport)
        .collect();
    swaps.sort_by_key(|t| t.time_micros);
    // Later windows reserve execution first. Each window keeps the original swap order.
    for (start, end) in maintenance_windows(now, options, WindowKind::Swaps) {
        if now >= start {
            continue;
        }
        let initial_deadline = start - options.gap();
        let mut deadline = initial_deadline;
        for swap in swaps.iter_mut().rev() {
            if swap.time_micros <= initial_deadline
                || !(swap.time_micros < end || swap.time_micros == start && start == end)
            {
                continue;
            }
            swap.time_micros = swap
                .time_micros
                .min(now.max(deadline - duration(swap) - SECOND));
            swap.advance_support_swap = true;
            deadline = swap.time_micros;
        }
    }
}
