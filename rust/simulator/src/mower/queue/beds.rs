//! Protect a complete physical shift until its last room is committed.
//! Mower b2d9ac85fe070e805aadf0d5f44fc095c1e95253 (MIT, Copyright 2021 Nano).
use super::{Kind, MINUTE, SECOND, Task};
use crate::Plan;
use crate::mower::{alpha::find_dorm_slot, data::Data, rooms::project_arrangements};
use std::collections::HashSet;

pub fn protected_shift(task: &Task) -> bool {
    !task.plan.is_empty()
        && matches!(
            task.kind,
            Kind::ShiftOff
                | Kind::ShiftOn
                | Kind::ExhaustOff
                | Kind::SelfCorrection
                | Kind::ReOrder
                | Kind::FillDorm
                | Kind::NotSpecific
        )
}

#[derive(Clone, Debug)]
pub enum ShiftBedPreparation {
    Ready {
        plan: Plan,
        relocated: Vec<String>,
    },
    Waiting {
        names: Vec<String>,
        retry_at_micros: i64,
    },
}

/// Historical non-alpha preflight only. Physical occupancy stays unchanged on
/// both success and retry, including a failure after a partial relocation.
pub fn prepare_shift_beds(data: &Data, task: &Task, pending: &[Task]) -> ShiftBedPreparation {
    let mut plan = task.plan.clone();
    let mut relocated = Vec::new();
    if data.alpha || !plan.keys().any(|room| room.starts_with("dorm")) {
        return ShiftBedPreparation::Ready { plan, relocated };
    }
    let mut projection = plan.clone();
    for (room, row) in &mut projection {
        if room.starts_with("dorm")
            && let Some(slots) = data.plan.get(room)
            && slots.len() > row.len()
        {
            row.resize(slots.len(), "Free".into());
        }
    }
    let mut projected = project_arrangements(data, &[&projection]);
    let displaced: Vec<_> = data
        .operators
        .values()
        .filter(|op| {
            if !op.is_high() || op.workaholic || op.room.starts_with("dorm") || !op.is_resting() {
                return false;
            }
            let unfinished = data
                .get_dorm_by_name(&op.name)
                .and_then(|(_, b)| b.time_micros)
                .map_or(op.mood >= 0. && op.mood < op.upper_limit, |time| {
                    time > data.now_micros
                });
            unfinished
                && projected
                    .operators
                    .get(&op.name)
                    .is_some_and(|after| after.current_room.is_empty())
                && !projected.is_standby(&op.name)
        })
        .collect();
    if displaced.is_empty() {
        return ShiftBedPreparation::Ready { plan, relocated };
    }
    let mut used = HashSet::new();
    for intent in std::iter::once(&projection)
        .chain(pending.iter().filter(|t| t.id != task.id).map(|t| &t.plan))
    {
        for (room, row) in intent.iter().filter(|(r, _)| r.starts_with("dorm")) {
            for (index, name) in row.iter().enumerate() {
                if name != "Current"
                    && let Some(i) = projected
                        .dorms
                        .iter()
                        .position(|b| b.position.0 == *room && b.position.1 == index)
                {
                    used.insert(i);
                }
            }
        }
    }
    for op in &displaced {
        let Some(bed) = find_dorm_slot(&projected, &op.name, &used, !op.group.is_empty(), None)
        else {
            let due = data
                .dorms
                .iter()
                .chain(&projected.dorms)
                .filter_map(|b| b.time_micros)
                .filter(|&time| time > data.now_micros)
                .min()
                .map_or(data.now_micros + 30 * MINUTE, |time| time + SECOND);
            return ShiftBedPreparation::Waiting {
                names: displaced.iter().map(|o| o.name.clone()).collect(),
                retry_at_micros: due.max(data.now_micros + MINUTE),
            };
        };
        used.insert(bed);
        let (room, index) = &projected.dorms[bed].position;
        let len = data.plan.get(room).map_or(0, Vec::len).max(*index + 1);
        let names = plan
            .entry(room.clone())
            .or_insert_with(|| vec!["Current".into(); len]);
        if names.len() <= *index {
            names.resize(index + 1, "Current".into());
        }
        names[*index] = op.name.clone();
        let mut row = vec!["Current".into(); len];
        row[*index] = op.name.clone();
        let movement = [(room.clone(), row)].into_iter().collect();
        projected = project_arrangements(&projected, &[&movement]);
        relocated.push(op.name.clone());
    }
    ShiftBedPreparation::Ready { plan, relocated }
}
