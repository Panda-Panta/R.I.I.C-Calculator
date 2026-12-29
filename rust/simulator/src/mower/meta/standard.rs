//! Pinned ordinary (non-alpha) metadata behavior.
use super::{
    Data, Dependency, EIGHT_MINUTES, Queue, SECOND, Task,
    dorm_tasks::{Batches, existing_targets, member_plan},
    plan_mood_limit_releases, rest_unit_key,
};
use crate::mower::{
    data::{Dorm, has_resting_mood, resting_threshold_for},
    queue::{Kind, try_admit_derived_tasks},
};
use crate::{Map, Set, micros};

fn recently_returned(data: &Data, key: &str) -> bool {
    data.recent_shift_on_by_rest_unit
        .get(key)
        .is_some_and(|&last| (0..=600 * SECOND).contains(&(data.now_micros - last)))
}

/// A rapid on/off cycle has already been observed. Wait until every worker
/// clears the downshift threshold to avoid immediately starting a new rest.
fn stable_return(data: &Data, beds: &[&Dorm]) -> i64 {
    let now = data.now_micros;
    let mut ready = now;
    for bed in beds {
        let op = &data.operators[&bed.name];
        if !op.is_high()
            || op.workaholic
            || (!op.group.is_empty() && data.can_standby(op))
            || op.exhaust_require
            || ["dorm", "factory", "train"]
                .iter()
                .any(|prefix| op.room.starts_with(prefix))
        {
            continue;
        }
        let mood = op.current_mood(now);
        let threshold = if op.rest_mood_limit {
            op.upper_limit
        } else {
            op.upper_limit.min(
                ((op.upper_limit - op.lower_limit) * resting_threshold_for(op, &data.policy)
                    + op.lower_limit)
                    .floor()
                    + 0.125,
            )
        };
        if mood >= threshold {
            continue;
        }
        let delay = match bed.time_micros {
            Some(time) if time > now && mood < op.upper_limit => {
                let fraction = (threshold - mood) / (op.upper_limit - mood);
                ((time - now) as f64 * fraction).ceil() as i64
            }
            _ => micros(0.5),
        };
        ready = ready.max(now + delay);
    }
    ready
}

fn plan_group(data: &Data, group: &str, beds: &[&Dorm], minimum: i64, batches: &mut Batches) {
    let rank = |bed: &&Dorm| {
        let op = &data.operators[&bed.name];
        if !op.is_high() {
            0
        } else if op.resting_priority == "high" {
            3
        } else if op.resting_priority != "standby" {
            2
        } else if group.is_empty() || !data.can_standby(op) {
            1
        } else {
            0
        }
    };
    let max_rank = beds.iter().map(rank).max().unwrap_or_default();
    if max_rank == 0 {
        return;
    }
    let high: Vec<_> = beds
        .iter()
        .copied()
        .filter(|b| rank(b) == max_rank)
        .collect();
    if group.is_empty() {
        for bed in high {
            let Some(due) = bed.time_micros else {
                continue;
            };
            let op = &data.operators[&bed.name];
            let mut time = if op.rest_in_full {
                due
            } else {
                due.min(minimum)
            };
            if recently_returned(data, &rest_unit_key(op)) {
                let stable = stable_return(data, &[bed]);
                if stable > data.now_micros {
                    time = time.max(stable + EIGHT_MINUTES);
                }
            }
            batches.shift(time, [bed.name.clone()], op.rest_in_full);
        }
        return;
    }
    let mut full = false;
    let mut maximum: Option<i64> = None;
    let mut nearest: Option<i64> = None;
    for bed in &high {
        let in_full = data.operators[&bed.name].rest_in_full;
        full |= in_full;
        if let Some(t) = bed.time_micros {
            nearest = Some(nearest.unwrap_or(t).min(t));
            if in_full {
                maximum = Some(maximum.unwrap_or(t).max(t));
            }
        }
    }
    let first = high[0];
    let early = !data.operators[&first.name].exhaust_require;
    let mut gap = false;
    if !full
        && data.group_rest_in_full_on_mood_gap
        && !data.group_mood_gap_exclusions.iter().any(|g| g == group)
        && let Some(base) = first.time_micros
    {
        let threshold = micros(if data.power_plant_count == 2 { 1.5 } else { 1. });
        if high
            .iter()
            .skip(1)
            .any(|bed| bed.time_micros.is_some_and(|due| base - due > threshold))
        {
            maximum = Some(base);
            gap = true;
        }
    }
    let Some(nearest) = nearest else {
        return;
    };
    let normal = nearest.min(minimum);
    let mut time = match maximum {
        Some(last) => {
            last - if early {
                micros(0.4 * high.len() as f64 / 60.)
            } else {
                0
            }
        }
        None => normal,
    };
    if gap && data.group_mood_gap_max_extra_wait_hours > 0. {
        time = time.clamp(
            normal,
            normal + micros(data.group_mood_gap_max_extra_wait_hours),
        );
    }
    if recently_returned(data, &format!("group:{group}")) {
        let stable = stable_return(data, beds);
        if stable > data.now_micros {
            time = time.max(stable + EIGHT_MINUTES);
        }
    }
    batches.shift(time, high.into_iter().map(|b| b.name.clone()), full);
}

pub(super) fn plan_standard_metadata(
    data: &Data,
    queue: &mut Queue,
    dependency: Dependency<'_>,
) -> anyhow::Result<()> {
    let existing = existing_targets(data, &queue.tasks);
    queue.remove_derived(false);
    let limited = plan_mood_limit_releases(data);
    let now = data.now_micros;
    let mut minimum = data
        .operators
        .values()
        .filter(|op| {
            op.is_high()
                && !op.room.starts_with("dorm")
                && !op.is_resting()
                && (op.group.is_empty() || !data.can_standby(op))
                && !data.is_standby(&op.name)
        })
        .map(|op| op.predict_exhaust(now).max(now + micros(0.5)))
        .min()
        .unwrap_or(i64::MAX);
    let mut grouped: Map<Vec<&Dorm>> = Map::default();
    let mut free = vec![];
    let empty = Set::default();
    for bed in &data.dorms {
        if bed.name.is_empty() || !data.effective_free_slot(bed, &empty, &empty) {
            continue;
        }
        let Some(op) = data.operators.get(&bed.name) else {
            continue;
        };
        grouped.entry(op.group.clone()).or_default().push(bed);
        if !op.is_high() && !op.rest_mood_limit && !data.skip_idle_dorm_release(&op.name) {
            free.push(bed);
        }
    }
    let mut batches = Batches::default();
    for (group, beds) in grouped {
        plan_group(data, &group, &beds, minimum, &mut batches);
    }
    if data.free_room {
        for bed in free {
            minimum = minimum.saturating_add(10 * SECOND);
            if let Some(due) = bed.time_micros
                && due.min(minimum) >= now
            {
                batches.release(due.min(minimum), &bed.name);
            }
        }
    }
    let raw = batches.generate(data, &existing, &[]);
    let generated = try_admit_derived_tasks(data, &queue.tasks, raw, dependency)?;
    let mut returning: Set = generated
        .iter()
        .flat_map(|task| task.plan.values().flatten().cloned())
        .collect();
    queue.tasks.extend(generated);
    for op in data.operators.values() {
        if !op.is_high()
            || op.room.starts_with("dorm")
            || !op.current_room.is_empty()
            || (!op.group.is_empty() && data.can_standby(op))
            || !data.rest_mood_complete(&op.name)
        {
            continue;
        }
        let members = if op.group.is_empty() {
            vec![op.name.clone()]
        } else {
            data.group(&op.group)
        };
        if members
            .iter()
            .any(|name| returning.contains(name) || data.busy_resting_names.contains(name))
        {
            continue;
        }
        if !members
            .iter()
            .filter_map(|name| data.operators.get(name))
            .filter(|worker| {
                !worker.room.starts_with("dorm")
                    && !worker.workaholic
                    && (worker.group.is_empty() || !data.can_standby(worker))
            })
            .all(|worker| {
                worker.current_room.is_empty()
                    && (data.can_standby(worker)
                        || has_resting_mood(Some(worker), now)
                            && worker.current_mood(now) >= worker.upper_limit)
            })
        {
            continue;
        }
        let task = Task {
            plan: member_plan(data, &members),
            ..Task::new(Kind::ShiftOn, now)
        };
        let admitted = try_admit_derived_tasks(data, &queue.tasks, vec![task], dependency)?;
        queue.tasks.extend(admitted);
        returning.extend(members);
    }
    let admitted = try_admit_derived_tasks(data, &queue.tasks, limited, dependency)?;
    queue.tasks.extend(admitted);
    Ok(())
}
