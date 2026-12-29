use super::{Data, EIGHT_MINUTES, Op, Task};
use crate::mower::{
    backup::{forced_work_groups, forced_work_return},
    data::{
        arrangement_group_transitions, dorm_candidate_mood_for_op, scheduling_mood_observation,
    },
    queue::{Kind, SchedulingOptions, alpha_dorm_minutes},
};
use crate::{Map, Set, micros};

pub fn recovery_mood_complete(data: &Data, op: Option<&Op>) -> bool {
    op.is_some_and(|op| dorm_candidate_mood_for_op(data, op).is_some_and(|m| m >= op.upper_limit))
}

pub fn observed_recovery_deadline(data: &Data, op: &Op) -> Option<i64> {
    if let Some((_, bed)) = data.get_dorm_by_name(&op.name) {
        return bed.time_micros;
    }
    let (room, index, stamp, full) = op.dorm_recovery_observation.as_ref()?;
    if op.mood_is_prediction
        || room != &op.current_room
        || *index as i32 != op.current_index
        || op.time_stamp_micros != Some(*stamp)
    {
        return None;
    }
    Some(if op.mood < 24. {
        stamp
            + ((op.upper_limit - op.mood) * (full - stamp) as f64 / (24. - op.mood))
                .round_ties_even() as i64
    } else {
        *full
    })
}

fn recovery_workers<'a>(data: &'a Data, group: &str) -> impl Iterator<Item = &'a Op> + Clone {
    data.operators.values().filter(move |op| {
        op.bound_to(group)
            && op.is_high()
            && !op.room.starts_with("dorm")
            && !op.workaholic
            && !op.independent_rest()
            && (op.shift_group.is_empty() || op.shift_group == group)
            && !data.can_standby(op)
            && (op.is_resting() || op.current_room.is_empty())
    })
}

pub fn group_recovery_workers<'a>(data: &'a Data, group: &str) -> Vec<&'a Op> {
    recovery_workers(data, group).collect()
}

fn completed_at(data: &Data, op: &Op) -> Option<i64> {
    if recovery_mood_complete(data, Some(op))
        || (op.current_room.is_empty()
            && !op.mood_is_prediction
            && data.rest_mood_complete(&op.name))
    {
        Some(data.now_micros)
    } else {
        observed_recovery_deadline(data, op)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Deadline {
    pub required_names: Vec<String>,
    pub time_micros: Option<i64>,
}

impl Deadline {
    fn include(&mut self, due: Option<i64>, now: i64) {
        if let Some(due) = due {
            self.time_micros = Some(due.max(self.time_micros.unwrap_or(now)))
        }
    }
}

enum Memory {
    Unchanged,
    Excluded,
    Remember {
        // None preserves the existing ordered membership. Some(empty)
        // records a real empty membership, still meaningful next time.
        members: Option<Vec<String>>,
        anchor: Option<i64>,
    },
}

/// An earlier primary can trigger an extra wait. Its cap only bounds the
/// automatic wait, never the workers explicitly configured to rest in full.
fn decide_recovery(data: &Data, group: &str) -> (Deadline, Memory) {
    let excluded = data.group_mood_gap_exclusions.iter().any(|g| g == group);
    let previous = if excluded {
        None
    } else {
        data.group_recovery_full_members.get(group)
    };
    let check_gap = !excluded && (previous.is_some() || data.group_rest_in_full_on_mood_gap);
    let mut result = Deadline::default();
    let workers = recovery_workers(data, group);
    let mut first = i64::MAX;
    let mut last = i64::MIN;
    let mut known = 0;
    let mut priority = -1;
    let mut earliest: Option<i64> = None;
    let mut latest: Option<i64> = None;
    let mut unknown = false;
    let now = data.now_micros;
    for op in workers.clone() {
        let anchor = check_gap && data.is_group_shift_anchor(op);
        if !anchor && !op.rest_in_full {
            continue;
        }
        let due = completed_at(data, op);
        if op.rest_in_full {
            result.required_names.push(op.name.clone());
            result.include(due, now);
        }
        if !anchor {
            continue;
        }
        if let Some(t) = due {
            first = first.min(t);
            last = last.max(t);
            known += 1;
        }
        // A high-priority resident with an unknown deadline still outranks
        // lower-priority residents with a known deadline.
        let resident = op.is_resting();
        let rank = if !resident {
            0
        } else if op.resting_priority == "high" {
            2
        } else {
            1
        };
        if rank > priority {
            priority = rank;
            earliest = due;
        } else if rank == priority
            && let Some(t) = due
        {
            earliest = Some(earliest.unwrap_or(t).min(t));
        }
        if !resident && previous.is_some_and(|members| !members.contains(&op.name)) {
            continue;
        }
        if let Some(t) = due {
            latest = Some(latest.unwrap_or(t).max(t));
        } else {
            unknown = true;
        }
    }
    if excluded {
        return (result, Memory::Excluded);
    }
    if previous.is_none()
        && (known < 2 || last - first <= micros(data.group_mood_gap_threshold_minutes / 60.))
    {
        return (result, Memory::Unchanged);
    }
    // Only an activated spread wait persists names. The ordinary pass reads
    // operators directly without allocating a copy of the whole group.
    let selected = workers
        .filter(|op| {
            data.is_group_shift_anchor(op)
                && (op.is_resting() || previous.is_none_or(|members| members.contains(&op.name)))
        })
        .map(|op| &op.name);
    let updated = if previous.is_some_and(|names| names.iter().eq(selected.clone())) {
        None
    } else {
        Some(selected.cloned().collect::<Vec<_>>())
    };
    let gap_names = updated
        .as_ref()
        .or(previous)
        .expect("selected group members");
    if gap_names.is_empty() {
        return (
            result,
            Memory::Remember {
                members: updated,
                anchor: None,
            },
        );
    }
    let old_anchor = data.group_recovery_return_micros.get(group).copied();
    let anchor = old_anchor.or_else(|| earliest.map(|due| now.max(due - EIGHT_MINUTES)));
    let cap = anchor
        .filter(|_| data.group_mood_gap_max_extra_wait_hours > 0.)
        .map(|time| time + micros(data.group_mood_gap_max_extra_wait_hours));
    if cap.is_none_or(|end| now < end) {
        for name in gap_names {
            if !result.required_names.contains(name) {
                result.required_names.push(name.clone());
            }
        }
    }
    // Unknown observations keep members required. Other known deadlines
    // still schedule a wake, as in Mower ae9fc322.
    let gap_due = match cap {
        None => latest,
        Some(end) if unknown => Some(end),
        Some(end) => Some(end.min(latest.unwrap_or(end))),
    };
    result.include(gap_due, now);
    (
        result,
        Memory::Remember {
            members: updated,
            anchor: anchor.filter(|_| old_anchor.is_none()),
        },
    )
}

pub fn preview_group_recovery_deadline(data: &Data, group: &str) -> Deadline {
    decide_recovery(data, group).0
}

pub fn group_recovery_deadline(data: &mut Data, group: &str) -> Deadline {
    let (deadline, memory) = decide_recovery(data, group);
    match memory {
        Memory::Unchanged => {}
        Memory::Excluded => {
            data.group_recovery_full_members.shift_remove(group);
            data.group_recovery_return_micros.shift_remove(group);
        }
        Memory::Remember { members, anchor } => {
            if let Some(members) = members {
                data.group_recovery_full_members
                    .insert(group.to_owned(), members);
            }
            if let Some(t) = anchor {
                data.group_recovery_return_micros
                    .insert(group.to_owned(), t);
            }
        }
    }
    deadline
}

pub fn recovery_ready(data: &Data, op: Option<&Op>, options: &SchedulingOptions) -> bool {
    let Some(op) = op else {
        return false;
    };
    if recovery_mood_complete(data, Some(op)) {
        return true;
    }
    let Some(stamp) = op.time_stamp_micros else {
        return false;
    };
    if op.mood_is_prediction || !(0.0..=24.0).contains(&op.mood) {
        return false;
    }
    if scheduling_mood_observation(data, &op.name).is_some_and(|(_, time)| time > stamp) {
        return false;
    }
    if op.current_room.is_empty() && data.rest_mood_complete(&op.name) {
        return true;
    }
    op.is_resting()
        && observed_recovery_deadline(data, op).is_some_and(|due| {
            due > data.now_micros
                && due - data.now_micros
                    <= micros(alpha_dorm_minutes(&op.current_room, options, 0.75) / 60.)
        })
}

pub fn unfinished_return_members(data: &mut Data, task: &Task, options: &SchedulingOptions) -> Set {
    let mut required = Set::default();
    let working = forced_work_groups(data);
    for (room, row) in &task.plan {
        if room.starts_with("dorm") {
            continue;
        }
        for (index, name) in row.iter().enumerate() {
            if !task.details.backup_explicit_slots.is_empty()
                && task
                    .details
                    .backup_explicit_slots
                    .contains(&format!("{room}\0{index}"))
            {
                continue;
            }
            let Some(op) = data.operators.get(name) else {
                continue;
            };
            if op.room != *room
                || op.index != index as i32
                || (!op.current_room.is_empty() && !op.is_resting())
            {
                continue;
            }
            if !working.is_empty() && forced_work_return(data, name, &working) {
                continue;
            }
            if op.rest_in_full && !op.workaholic {
                required.insert(name.clone());
            }
            if !op.group.is_empty() {
                let group = op.group.clone();
                required.extend(group_recovery_deadline(data, &group).required_names);
            }
        }
    }
    required.retain(|name| !recovery_ready(data, data.operators.get(name), options));
    required
}

fn add_resources(resources: &mut Set, data: &Data, name: &str) {
    let Some(op) = data.operators.get(name) else {
        return;
    };
    resources.insert(format!("operator:{name}"));
    if op.multi_group() {
        for binding in &op.group_bindings {
            if !binding.group.is_empty() {
                resources.insert(format!("group:{}", binding.group));
            }
        }
    } else if !op.group.is_empty() {
        resources.insert(format!("group:{}", op.group));
    }
}

/// Split untouched rooms outside the entire connected set of operators,
/// owners and groups. A partial execution must stay a single task.
pub fn split_recovery_task(
    data: &Data,
    task: &mut Task,
    pending: &mut Vec<Task>,
    unfinished: &Set,
) {
    if unfinished.is_empty()
        || task.plan.len() < 2
        || !matches!(
            task.kind,
            Kind::ShiftOn | Kind::SelfCorrection | Kind::ReOrder
        )
        || !task.metadata.is_empty()
        || task.arrangement_started
        || task.backup_shift_active
        || !task.details.backup_explicit_slots.is_empty()
        || task.details.backup_refresh_rules.is_some()
        || task.product_shift_locked
        || task.exhaust_support
        || task.ordinary_coordination
        || task.preferred_replacement_restore
        || !task.details.dorm_recovery_restore.is_empty()
        || task
            .details
            .arrangement_retry_room
            .as_ref()
            .is_some_and(|r| !r.is_empty())
        || task.details.backup_shift_intent.is_some()
        || task.details.backup_shift_conditions.is_some()
    {
        return;
    }
    let mut involved = Map::default();
    for (room, row) in &task.plan {
        let mut names = Set::default();
        for (index, name) in row.iter().enumerate() {
            if name == "Current" {
                continue;
            }
            add_resources(&mut names, data, name);
            if let Some(occupant) = data.current_operator(room, index) {
                add_resources(&mut names, data, &occupant.name);
            }
            if let Some(owner) = data.plan.get(room).and_then(|row| row.get(index)) {
                add_resources(&mut names, data, owner);
            }
        }
        involved.insert(room.clone(), names);
    }
    let mut blocked = Set::default();
    let mut related = Set::default();
    for name in unfinished {
        add_resources(&mut related, data, name);
    }
    loop {
        let count = blocked.len();
        for (room, names) in &involved {
            if !blocked.contains(room) && !names.is_disjoint(&related) {
                blocked.insert(room.clone());
                related.extend(names.iter().cloned());
            }
        }
        if blocked.len() == count {
            break;
        }
    }
    if blocked.is_empty() || blocked.len() == task.plan.len() {
        return;
    }
    let mut sibling = Task::new(task.kind, task.time_micros);
    sibling.derived_correction = task.derived_correction;
    sibling.correction_skip_dorm = task.correction_skip_dorm;
    for (room, row) in std::mem::take(&mut task.plan) {
        if blocked.contains(&room) {
            task.plan.insert(room, row);
        } else {
            sibling.plan.insert(room, row);
        }
    }
    for (name, version) in task.recovery_position_versions.iter() {
        if sibling.plan.values().any(|row| row.contains(name)) {
            std::sync::Arc::make_mut(&mut sibling.recovery_position_versions)
                .insert(name.clone(), *version);
        }
    }
    task.details.group_shift_transitions = arrangement_group_transitions(data, &task.plan);
    pending.push(sibling);
}
