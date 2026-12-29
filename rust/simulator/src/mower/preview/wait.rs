//! Suspend recoverable previews without losing their original queue identity
//! or deadline. Predictions retain the last observed timestamp and cannot open
//! the gate. An observed change permits a fresh admission check.
use super::*;
use data::Dorm;
use departure::missing_departed_recovery;
use journal::Journal;
use projection::Projection;
use transition::{Model, prepare_backup};

#[derive(Debug, PartialEq, Eq)]
enum Reason {
    Recovery,
    BackupVeto,
    DepartureBed,
}

#[derive(Debug)]
pub struct RecoveryWait {
    pub task: Task,
    pub deadlines: Map<i64>,
    reason: Reason,
    names: Set,
    rooms: Set,
    veto: Option<queue::PreviewReturnVeto>,
    observation: Observation,
    effective_reservations: bool,
    reservations: Option<Reservation>,
}

#[derive(Debug, Default, PartialEq, Eq)]
struct Observation {
    conditions: Vec<Option<bool>>,
    groups: Vec<(String, bool)>,
    operators: Vec<ObservedOp>,
    beds: Vec<ObservedBed>,
}
#[derive(Debug, PartialEq, Eq)]
struct ObservedOp {
    name: String,
    room: String,
    index: i32,
    current_room: String,
    current_index: i32,
    stamp: Option<i64>,
}
#[derive(Debug, PartialEq, Eq)]
struct ObservedBed {
    position: (String, usize),
    name: String,
    time: Option<i64>,
}

impl RecoveryWait {
    fn capture(&self, data: &Data) -> Observation {
        let conditions = if let Some(veto) = &self.veto {
            veto.conditions
                .iter()
                .map(|&i| data.plan_conditions.get(i).copied())
                .collect()
        } else {
            data.plan_conditions.iter().copied().map(Some).collect()
        };
        let mut watched = Set::default();
        for name in &self.names {
            if let Some(op) = data.operators.get(name) {
                if !op.group.is_empty() {
                    watched.insert(op.group.clone());
                }
                watched.extend(
                    op.group_bindings
                        .iter()
                        .map(|b| b.group.clone())
                        .filter(|g| !g.is_empty()),
                );
            }
        }
        let groups = watched
            .into_iter()
            .filter_map(|g| data.group_shift_state.get(&g).map(|&v| (g, v)))
            .collect();
        let operators = data
            .operators
            .values()
            .filter(|op| self.names.contains(&op.name) || self.rooms.contains(&op.current_room))
            .map(|op| {
                let stamp = if self
                    .veto
                    .as_ref()
                    .is_some_and(|v| !v.names.contains(&op.name))
                {
                    None
                } else if op.mood_is_prediction {
                    self.observation
                        .operators
                        .iter()
                        .find(|old| old.name == op.name)
                        .and_then(|old| old.stamp)
                } else {
                    op.time_stamp_micros
                };
                ObservedOp {
                    name: op.name.clone(),
                    room: op.room.clone(),
                    index: op.index,
                    current_room: op.current_room.clone(),
                    current_index: op.current_index,
                    stamp,
                }
            })
            .collect();
        let beds = data
            .all_dorms()
            .filter(|b| self.rooms.contains(&b.position.0))
            .map(|b| ObservedBed {
                position: b.position.clone(),
                name: b.name.clone(),
                time: b.time_micros,
            })
            .collect();
        Observation {
            conditions,
            groups,
            operators,
            beds,
        }
    }

    fn claims(&self, data: &Data, queue: &Queue) -> Reservation {
        let mut beds: Vec<_> = data
            .reserved_product_beds
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let mut replacements: Vec<_> = data.reserved_product_replacements.iter().cloned().collect();
        let other = |t: &Task| t.id != self.task.id;
        let claims = if self.effective_reservations {
            // Empty-plan tasks can still reserve a person. Compare effective
            // claims and ignore incidental order changes in the queue.
            let pending = matching_tasks(&queue.tasks, other);
            let reserved = alpha::dorm_task_reservations(data, &pending);
            let mut names: Vec<_> = reserved
                .names
                .into_iter()
                .filter(|n| self.names.contains(n))
                .collect();
            let mut slots: Vec<_> = reserved
                .slots
                .into_iter()
                .filter(|s| self.rooms.contains(slot_room(s)))
                .collect();
            names.sort_unstable();
            slots.sort_unstable();
            beds.sort_unstable();
            replacements.sort_unstable();
            Claims::Effective { names, slots }
        } else {
            let plans = queue
                .iter()
                .filter(|t| {
                    other(t)
                        && t.plan.iter().any(|(room, row)| {
                            self.rooms.contains(room) || row.iter().any(|n| self.names.contains(n))
                        })
                })
                .map(|t| ClaimedPlan {
                    kind: t.kind,
                    time: t.time_micros,
                    plan: t
                        .plan
                        .iter()
                        .map(|(k, row)| (k.clone(), row.clone()))
                        .collect(),
                    started: t.arrangement_started,
                    locked: t.product_shift_locked,
                })
                .collect();
            Claims::Plans(plans)
        };
        Reservation {
            claims,
            beds,
            replacements,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
struct Reservation {
    claims: Claims,
    beds: Vec<(String, String)>,
    replacements: Vec<String>,
}
#[derive(Debug, PartialEq, Eq)]
enum Claims {
    Plans(Vec<ClaimedPlan>),
    Effective {
        names: Vec<String>,
        slots: Vec<String>,
    },
}
#[derive(Debug, PartialEq, Eq)]
struct ClaimedPlan {
    kind: Kind,
    time: i64,
    plan: Vec<(String, Vec<String>)>,
    started: bool,
    locked: bool,
}

fn slot_room(slot: &str) -> &str {
    slot.split('\0').next().unwrap_or_default()
}

fn sync_names(s: &mut Scheduler) {
    s.data.waiting_recovery_names = s
        .waiting_recovery
        .iter()
        .flat_map(|w| w.task.plan.values().flatten())
        .filter(|n| s.data.operators.contains_key(*n))
        .cloned()
        .collect();
}
fn add_deadline(deadlines: &mut Map<i64>, room: &str, due: i64) {
    let value = deadlines.entry(room.into()).or_insert(due);
    *value = (*value).min(due);
}

fn observed_below_limit(op: &Op) -> bool {
    op.time_stamp_micros.is_some()
        && !op.mood_is_prediction
        && op.mood >= 0.
        && op.mood < op.upper_limit
}

fn recovering(data: &Data, bed: &Dorm, observed_due: Option<i64>) -> Option<i64> {
    let op = data.operators.get(&bed.name)?;
    let due = observed_due?;
    (due > data.now_micros
        && op.is_resting()
        && op.current_room == bed.position.0
        && op.current_index == bed.position.1 as i32
        && observed_below_limit(op))
    .then_some(due)
}

fn can_admit(data: &mut Data, names: &[String], groups: &Set, slots: &Set) -> bool {
    alpha::assign_dorm_group(data, names, Some(groups), None, &Plan::default(), slots).is_some()
}

/// Simulate clearing the beds whose resident has a confirmed future
/// observation, without changing a real occupancy or time.
fn release_recovering(data: &Data, projection: &mut Data, explicit: Option<&Set>) -> Map<i64> {
    let mut deadlines = Map::default();
    let projected_residents: Set = projection
        .operators
        .values()
        .filter(|op| op.is_resting())
        .map(|op| op.name.clone())
        .collect();
    let mut released = Set::default();
    for bed in projection.all_dorms_mut() {
        let observed = if let Some(slots) = explicit {
            if slots.contains(&alpha::alpha_position(&bed.position.0, bed.position.1))
                || !projected_residents.contains(&bed.name)
                || released.contains(&bed.name)
            {
                continue;
            }
            data.get_dorm_by_name(&bed.name)
                .and_then(|(_, b)| b.time_micros)
        } else {
            bed.time_micros
        };
        if let Some(due) = recovering(data, bed, observed) {
            add_deadline(&mut deadlines, &bed.position.0, due);
            released.insert(bed.name.clone());
            bed.reset();
        }
    }
    for name in released {
        if let Some(op) = projection.operators.get_mut(&name) {
            op.set_projected_position("", -1);
        }
    }
    deadlines
}

fn return_deadlines(data: &Data, original: &Task) -> Map<i64> {
    let mut deadlines = Map::default();
    for (room, row) in &original.plan {
        if room.starts_with("dorm") {
            continue;
        }
        for (i, name) in row.iter().enumerate() {
            let Some(op) = data.operators.get(name) else {
                continue;
            };
            if op.room != *room || op.index != i as i32 {
                continue;
            }
            if let Some((_, bed)) = data.get_dorm_by_name(name)
                && bed.name == *name
                && let Some(due) = recovering(data, bed, bed.time_micros)
            {
                add_deadline(&mut deadlines, &op.current_room, due);
            }
        }
    }
    if !deadlines.is_empty() {
        return deadlines;
    }
    let groups: Set = original
        .plan
        .values()
        .flatten()
        .filter_map(|n| data.operators.get(n))
        .filter(|op| !op.group.is_empty() && data.group_is_resting(&op.group))
        .map(|op| op.group.clone())
        .collect();
    let waiting: Vec<_> = data
        .operators
        .values()
        .filter(|op| {
            groups.contains(&op.group)
                && op.is_high()
                && !op.workaholic
                && !op.room.starts_with("dorm")
                && op.current_room.is_empty()
                && observed_below_limit(op)
        })
        .map(|op| op.name.clone())
        .collect();
    if !waiting.is_empty()
        && !can_admit(
            &mut Projection::new(data, &[]),
            &waiting,
            &groups,
            &Set::default(),
        )
    {
        let mut released = Projection::new(data, &[]);
        deadlines = release_recovering(data, &mut released, None);
        if !can_admit(&mut released, &waiting, &groups, &Set::default()) {
            deadlines.clear();
        }
    }
    deadlines
}

pub(super) fn park_empty(
    s: &mut Scheduler,
    task: &mut Task,
    journal: &mut Journal,
    condition_names: &[String],
) -> bool {
    let original = journal.original(&s.queue);
    let data = &s.data;
    if !task.plan.is_empty()
        || !matches!(
            original.kind,
            Kind::ShiftOn | Kind::SelfCorrection | Kind::ReOrder
        )
        || frozen(original)
        || !original.details.dorm_recovery_restore.is_empty()
        || task
            .details
            .backup_shift_conditions
            .as_ref()
            .is_some_and(|c| *c != data.plan_conditions)
    {
        return false;
    }
    let deadlines = return_deadlines(data, original);
    let mut names: Set = original.plan.values().flatten().cloned().collect();
    let mut rooms = Set::default();
    let (reason, veto) = if deadlines.is_empty() {
        let Some(veto) = task
            .details
            .preview_return_veto
            .as_ref()
            .filter(|v| !v.conditions.is_empty())
        else {
            return false;
        };
        names.extend(veto.names.iter().cloned());
        (Reason::BackupVeto, Some(veto.clone()))
    } else {
        names.extend(condition_names.iter().cloned());
        let groups: Set = names
            .iter()
            .filter_map(|n| data.operators.get(n))
            .map(|op| op.group.clone())
            .filter(|g| !g.is_empty())
            .collect();
        for op in data
            .operators
            .values()
            .filter(|op| groups.contains(&op.group))
        {
            names.insert(op.name.clone());
            names.extend(op.replacement.iter().cloned());
        }
        rooms.extend(original.plan.keys().chain(deadlines.keys()).cloned());
        (Reason::Recovery, None)
    };
    task.clone_from(original);
    task.details.preview_return_veto = None;
    journal.restore_pending(&mut s.queue);
    s.queue.consume(task.id);
    let mut wait = RecoveryWait {
        task: task.clone(),
        reason,
        veto,
        deadlines,
        names,
        rooms,
        observation: Default::default(),
        effective_reservations: false,
        reservations: None,
    };
    wait.observation = wait.capture(data);
    s.waiting_recovery.push(wait);
    sync_names(s);
    true
}

fn reserved_name(failure: &RecoveryBlocked) -> bool {
    missing_departed_recovery(&failure.projection, &failure.names)
        .any(|n| failure.reserved_names.contains(n))
}
fn extend_watches(wait: &mut RecoveryWait, data: &Data, failure: &RecoveryBlocked) {
    let projected = &failure.projection;
    for op in projected.operators.values() {
        if data.operators.get(&op.name).is_some_and(|old| {
            old.current_room != op.current_room || old.current_index != op.current_index
        }) {
            wait.names.insert(op.name.clone());
        }
    }
    wait.names
        .extend(wait.task.plan.values().flatten().cloned());
    for name in &failure.names {
        if let Some(op) = projected.operators.get(name) {
            wait.names.extend(op.replacement.iter().cloned());
        }
    }
    wait.rooms.extend(wait.task.plan.keys().cloned());
    wait.rooms
        .extend(projected.all_dorms().map(|bed| bed.position.0.clone()));
    wait.rooms.extend(
        failure
            .reserved_slots
            .iter()
            .map(|s| slot_room(s).to_owned()),
    );
}

pub fn park_backup_departure_recovery(
    s: &mut Scheduler,
    task: &Task,
    failure: &RecoveryBlocked,
    condition_names: &[String],
) -> bool {
    if frozen(task) {
        return false;
    }
    let projection = &failure.projection;
    let name_reserved = reserved_name(failure);
    let mut deadlines = Map::default();
    if !name_reserved {
        let groups: Set = failure
            .names
            .iter()
            .filter_map(|n| projection.operators.get(n))
            .map(|op| op.group.clone())
            .filter(|g| !g.is_empty())
            .collect();
        let all = failure
            .reserved_slots
            .iter()
            .chain(&failure.explicit_slots)
            .cloned()
            .collect();
        let possible = |slots: &Set| {
            can_admit(
                &mut Projection::new(projection, &[]),
                &failure.names,
                &groups,
                slots,
            )
        };
        if possible(&all) {
            return false;
        }
        let reservation_only =
            !failure.reserved_slots.is_empty() && possible(&failure.explicit_slots);
        let mut released = Projection::new(projection, &[]);
        deadlines = release_recovering(&s.data, &mut released, Some(&failure.explicit_slots));
        if !reservation_only
            && (deadlines.is_empty()
                || !can_admit(
                    &mut released,
                    &failure.names,
                    &groups,
                    &failure.explicit_slots,
                ))
        {
            return false;
        }
    }
    let mut wait = RecoveryWait {
        task: task.clone(),
        reason: Reason::DepartureBed,
        veto: None,
        deadlines,
        names: failure
            .names
            .iter()
            .chain(condition_names)
            .cloned()
            .collect(),
        rooms: Set::default(),
        observation: Default::default(),
        effective_reservations: name_reserved,
        reservations: None,
    };
    extend_watches(&mut wait, &s.data, failure);
    s.queue.consume(task.id);
    wait.observation = wait.capture(&s.data);
    wait.reservations = Some(wait.claims(&s.data, &s.queue));
    s.waiting_recovery.push(wait);
    sync_names(s);
    true
}

fn refresh_departure(
    wait: &mut RecoveryWait,
    data: &Data,
    queue: &Queue,
    failure: &RecoveryBlocked,
) {
    wait.deadlines.retain(|room, due| {
        if *due > data.now_micros {
            return true;
        }
        let mut matured = wait
            .observation
            .beds
            .iter()
            .filter(|b| b.position.0 == *room && b.time == Some(*due))
            .peekable();
        matured.peek().is_none()
            || !matured.all(|b| {
                data.operators.get(&b.name).is_some_and(|op| {
                    !op.mood_is_prediction
                        && op.time_stamp_micros.is_some_and(|stamp| stamp >= *due)
                        && (0.0..=24.0).contains(&op.mood)
                })
            })
    });
    wait.effective_reservations = reserved_name(failure);
    wait.names.extend(failure.names.iter().cloned());
    extend_watches(wait, data, failure);
    if !wait.effective_reservations {
        for bed in data.all_dorms() {
            if !wait.rooms.contains(&bed.position.0)
                || failure
                    .explicit_slots
                    .contains(&alpha::alpha_position(&bed.position.0, bed.position.1))
            {
                continue;
            }
            if let Some(due) = recovering(data, bed, bed.time_micros) {
                add_deadline(&mut wait.deadlines, &bed.position.0, due);
            }
        }
    }
    wait.observation = wait.capture(data);
    wait.reservations = Some(wait.claims(data, queue));
}

fn retry(
    data: &Data,
    task: &Task,
    pending: &[Task],
    model: &mut Model<'_>,
) -> Result<Option<RecoveryBlocked>> {
    if model.backup.count == 0 {
        return Ok(None);
    }
    let projected = Projection::new(data, &[]);
    let mut probe = task.clone();
    let pending = matching_tasks(pending, |t| t.id != task.id);
    match prepare_backup(&projected, &mut probe, model, &pending) {
        Ok(()) => Ok(None),
        Err(e) => e.downcast::<RecoveryBlocked>().map(Some),
    }
}

pub(super) fn resume_with(
    s: &mut Scheduler,
    mut admit: impl FnMut(&Data, &Task, &[Task]) -> Result<Option<RecoveryBlocked>>,
) -> Result<bool> {
    let mut resumed = Vec::new();
    // Examine all changed claims before re-inserting any waiting task.
    for wait in &mut s.waiting_recovery {
        if wait.observation == wait.capture(&s.data)
            && !wait
                .reservations
                .as_ref()
                .is_some_and(|prev| *prev != wait.claims(&s.data, &s.queue))
        {
            continue;
        }
        if wait.reason == Reason::DepartureBed
            && let Some(failure) = admit(&s.data, &wait.task, &s.queue.tasks)?
        {
            refresh_departure(wait, &s.data, &s.queue, &failure);
            continue;
        }
        resumed.push(wait.task.id);
    }
    if !resumed.is_empty() {
        for mut wait in std::mem::take(&mut s.waiting_recovery) {
            if !resumed.contains(&wait.task.id) {
                s.waiting_recovery.push(wait);
            } else if !s.queue.iter().any(|t| t.id == wait.task.id) {
                wait.task.execution_retained = true;
                s.queue.push(wait.task);
            }
        }
    }
    sync_names(s);
    for id in &resumed {
        if let Some(i) = s.queue.iter().position(|t| t.id == *id) {
            let mut task = s.queue[i].clone();
            if correction::refresh_derived_correction(&mut s.data, &mut task, &s.queue.tasks) {
                s.queue[i] = task;
            }
        }
    }
    Ok(!resumed.is_empty())
}

pub fn resume_preview_recovery(s: &mut Scheduler, w: &mut World, host: &Host) -> Result<bool> {
    if s.waiting_recovery.is_empty() && s.data.waiting_recovery_names.is_empty() {
        return Ok(false);
    }
    let mut model = Model::new(w, host);
    let result = resume_with(s, |data, task, pending| {
        retry(data, task, pending, &mut model)
    });
    for message in model.diagnostics {
        w.diagnostic("MOWER_BACKUP_CONDITION_ERROR", &message);
    }
    result
}

pub fn next_preview_recovery_observation(s: &Scheduler) -> i64 {
    s.waiting_recovery
        .iter()
        .flat_map(|wait| wait.deadlines.values())
        .copied()
        .min()
        .unwrap_or(i64::MAX)
}

pub fn observe_and_resume_preview_recovery(
    s: &mut Scheduler,
    w: &mut World,
    host: &mut Host,
) -> Result<bool> {
    let mut changed = false;
    let due: Set = s
        .waiting_recovery
        .iter()
        .flat_map(|wait| &wait.deadlines)
        .filter(|(_, time)| **time <= s.data.now_micros)
        .map(|(room, _)| room.clone())
        .collect();
    for room in due {
        rooms::invalidate_dorm_time(&mut s.data, &room);
        let indexes: Vec<_> = (0..s.data.plan.get(&room).map_or(0, Vec::len)).collect();
        rooms::observe_room(s, w, host, &room, None, &indexes)?;
        changed = true;
    }
    if resume_preview_recovery(s, w, host)? {
        s.run_return = None;
        s.queue.sort();
        changed = true;
    }
    Ok(changed)
}
