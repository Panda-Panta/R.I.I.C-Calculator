//! Runtime boundary: make observations and split independent work before
//! opening the rollback journal. Activation happens after successful preview.
use super::*;
use crate::mower::io;
use data::{arrangement_group_transitions, commit_group_shifts, normalize_shared_arrangement};
use journal::Journal;
use transition::Model;

#[derive(Debug)]
pub struct PreviewResult {
    pub parked: bool,
    pub preview_noop: bool,
}
#[derive(Debug)]
pub struct DispatchResult {
    pub parked: bool,
    pub skip_planning: bool,
}

pub fn initialize_rooms(s: &mut Scheduler, w: &mut World, host: &mut Host) -> Result<()> {
    let rooms: Vec<_> = s.data.plan.keys().cloned().collect();
    for room in rooms {
        let startup = s.startup_mood_observations.get(&room);
        if io::can_reuse_startup_mood(&s.data, &room, startup) {
            continue;
        }
        let indexes = if room == "central" || startup.is_some() {
            (0..s.data.plan[&room].len()).collect()
        } else {
            Vec::new()
        };
        rooms::observe_room(s, w, host, &room, None, &indexes)?;
    }
    s.initial = false;
    s.first_init = false;
    s.initial_staffing_pending = s.data.alpha;
    s.startup_mood_observations.clear();
    Ok(())
}

/// Expand each original requester under the *current* group bindings. A retry
/// after a table switch can have a different list of participants.
pub fn coordination_members(data: &Data, request_names: &[String]) -> Vec<String> {
    let mut members = Set::default();
    for name in request_names {
        if let Some(op) = data.operators.get(name) {
            if op.group.is_empty() {
                members.insert(name.clone());
            } else {
                members.extend(data.shift_group_members(&op.group));
            }
        }
    }
    members.into_iter().collect()
}

fn normalize(data: &Data, task: &mut Task) -> Result<()> {
    if !normalize_shared_arrangement(
        data,
        &mut task.plan,
        &task.details.group_shift_transitions,
        &task.details.backup_explicit_slots,
    ) {
        return Err(veto(SHARED_CONFLICT));
    }
    Ok(())
}

fn forced_groups(data: &Data, rules: &Data, task: &Task) -> Result<()> {
    if task.arrangement_started {
        return Ok(());
    }
    let forced = backup::held_rest_groups(rules, true);
    let working = backup::forced_work_groups(rules);
    if !working.is_empty() || !forced.is_empty() {
        let projected = arrangement_group_transitions(rules, &task.plan);
        if working.iter().any(|group| {
            task.details
                .group_shift_transitions
                .get(group)
                .or_else(|| projected.get(group))
                == Some(&true)
        }) {
            return Err(veto(FORCED_WORK));
        }
        let blocked: Vec<_> = projected
            .into_iter()
            .filter(|(group, resting)| {
                !resting && data.group_is_resting(group) && forced.contains(group)
            })
            .map(|(group, _)| group)
            .collect();
        if !blocked.is_empty() {
            return Err(RuntimeError::ForcedRest(blocked).into());
        }
    }
    Ok(())
}

fn validate_coordination(s: &Scheduler, task: &Task, model: &Model<'_>, host: &Host) -> Result<()> {
    let data = &s.data;
    if task.exhaust_support && !task.coordination_request_names.is_empty() {
        let projected = projection::Projection::new(data, &[&task.plan]);
        let recalls = data.operators.values().any(|op| {
            op.is_high()
                && op.is_resting()
                && !op.room.starts_with("dorm")
                && projected
                    .operators
                    .get(&op.name)
                    .is_some_and(|p| p.current_room == op.room)
        });
        drop(projected);
        if recalls
            && task.ordinary_coordination
            && task
                .details
                .backup_shift_conditions
                .as_ref()
                .is_some_and(|c| *c != data.plan_conditions)
        {
            return Err(veto("副表改变召回条件，保留任务等待实际配置确认"));
        }
        let effective = task
            .details
            .backup_shift_conditions
            .as_ref()
            .map(|c| model.effective(data, c, task.details.backup_group.as_deref()))
            .transpose()?;
        let rules = effective.as_deref().unwrap_or(data);
        let mut opts = ordinary::build_solver_options(s, model.w, host);
        opts.request_names = Some(task.coordination_request_names.clone());
        let members = coordination_members(rules, &task.coordination_request_names);
        if !correction::validate_coordination_support(rules, &task.plan, &members, &opts) {
            return Err(veto("替班交接条件已变化，保留原任务等待依赖释放"));
        }
    }
    if task.preferred_replacement_restore
        && let Some(conditions) = &task.details.backup_shift_conditions
    {
        let effective = model.effective(data, conditions, task.details.backup_group.as_deref())?;
        let reserved = ordinary::replacement_reservations(
            &effective,
            &s.reservation_tasks(Some(task.id)),
            &[],
        );
        let current = ordinary::plan_preferred_replacement_restore(
            &effective,
            &reserved.reserved_names,
            &reserved.reserved_slots,
        );
        if task.plan.iter().any(|(room, row)| {
            row.iter().enumerate().any(|(i, name)| {
                name != "Current"
                    && !task
                        .details
                        .backup_explicit_slots
                        .contains(&alpha::alpha_position(room, i))
                    && at(&current, room, i) != Some(name.as_str())
            })
        }) {
            return Err(veto("副表改变首选替班，等待实际配置后重新协调"));
        }
    }
    Ok(())
}

fn preview(
    s: &mut Scheduler,
    task: &mut Task,
    journal: &mut Journal,
    host: &Host,
    model: &mut Model<'_>,
    options: &mut ordinary::RestingOptions,
) -> Result<PreviewResult> {
    commit_group_shifts(&mut s.data, &Map::default());
    let transitions = arrangement_group_transitions(&s.data, &task.plan);
    if frozen(task) {
        if !transitions.is_empty() {
            task.details.group_shift_transitions.extend(transitions);
        }
        normalize(&s.data, task)?;
    } else if !transitions.is_empty() || !task.details.group_shift_transitions.is_empty() {
        task.details.group_shift_transitions = transitions;
    }
    let proofs = dependency::dependency_proofs(&s.data, task, &s.queue.tasks, model)?;
    cycle::prepare_cycle(
        &mut s.data,
        task,
        &mut s.queue,
        model,
        options,
        &proofs,
        Some(journal),
    )?;
    let data = &s.data;
    let effective = if let Some(conditions) = &task.details.backup_shift_conditions {
        let unchanged = model.unchanged(data, conditions, task.details.backup_group.as_deref())
            && data.pending_group_transitions.is_empty()
            && !data.has_multi_group()
            && task.details.group_shift_expected.is_empty()
            && s.queue
                .iter()
                .all(|t| t.details.group_shift_expected.is_empty());
        if unchanged {
            None
        } else {
            Some(model.effective(data, conditions, task.details.backup_group.as_deref())?)
        }
    } else {
        None
    };
    let rules = effective.as_deref().unwrap_or(data);
    normalize(rules, task)?;
    forced_groups(data, rules, task)?;
    runtime::assert_group_predecessors(rules, task, &s.queue.tasks)?;
    let preview_noop = task.plan.is_empty();
    if preview_noop && wait::park_empty(s, task, journal, &model.backup.observation_names) {
        return Ok(PreviewResult {
            parked: true,
            preview_noop,
        });
    }
    validate_coordination(s, task, model, host)?;
    Ok(PreviewResult {
        parked: false,
        preview_noop,
    })
}

pub fn preview_shift_task(
    s: &mut Scheduler,
    w: &mut World,
    host: &mut Host,
    task: &mut Task,
) -> Result<PreviewResult> {
    if !task.initial_staffing {
        if correction::prepare_correction_recovery(&mut s.data, task, &s.queue.tasks) {
            s.update_task(task);
        }
        rooms::read_missing_return_recovery(s, w, host, task)?;
        correction::prepare_correction_recovery(&mut s.data, task, &s.queue.tasks);
    }
    runtime::assert_group_predecessors(&s.data, task, &s.queue.tasks)?;
    let mut independent = Vec::new();
    if !task.initial_staffing {
        let unfinished = meta::unfinished_return_members(&mut s.data, task, &s.scheduling);
        meta::split_recovery_task(&s.data, task, &mut independent, &unfinished);
    }
    s.update_task(task);
    let mut journal = Journal::new(&s.data, task, host.backup.noop);
    let mut model = Model::new(w, host);
    let mut options = ordinary::build_solver_options(s, w, host);
    let result = preview(s, task, &mut journal, host, &mut model, &mut options);
    let messages = model.diagnostics;
    let diagnostics = options.diagnostics;
    for message in messages {
        w.diagnostic("MOWER_BACKUP_CONDITION_ERROR", &message);
    }
    ordinary::apply_solver_diagnostics(w, diagnostics);
    if result.is_err() {
        journal.rollback(&mut s.data, task, &mut s.queue);
    }
    // These rooms were split before the transaction and survive every outcome.
    s.queue.extend(independent);
    if let Ok(outcome) = &result
        && !outcome.parked
        && let Some(conditions) = task.details.backup_shift_conditions.clone()
    {
        // A no-op backup still locks the accepted plan. Only an actual
        // activation reads the queue or can change the physical configuration.
        if !host.backup.noop || !conditions.is_empty() {
            s.update_task(task);
            host.backup.activate(s, w, &conditions, task)?;
            host.invalidate();
        }
        task.backup_shift_active = true;
    }
    s.update_task(task);
    result
}

fn defer_support(s: &mut Scheduler, w: &World, task: &mut Task, members: &[String], reason: &str) {
    let mut rooms = Set::default();
    for name in ordinary::replacement_dependency_names(&s.data, members) {
        if let Some(op) = s.data.operators.get(&name) {
            if !op.room.is_empty() {
                rooms.insert(op.room.clone());
            }
            if !op.current_room.is_empty() {
                rooms.insert(op.current_room.clone());
            }
        }
    }
    rooms.extend(s.data.all_dorms().map(|b| b.position.0.clone()));
    let rooms: Vec<_> = rooms.into_iter().collect();
    queue::retain_failed_task(w, &s.data, &s.queue.tasks, task, reason, Some(&rooms));
    task.coordination_dependency_wait = true;
    s.update_task(task);
}

pub fn dispatch_exhaust_off_task(
    s: &mut Scheduler,
    w: &mut World,
    host: &mut Host,
    task: &mut Task,
) -> Result<DispatchResult> {
    let names = if task.coordination_request_names.is_empty() {
        task.metadata.split(',').map(str::to_owned).collect()
    } else {
        task.coordination_request_names.clone()
    };
    let members = coordination_members(&s.data, &names);
    if s.queue.iter().any(|t| {
        t.id != task.id
            && t.exhaust_support
            && t.coordination_request_names
                .iter()
                .any(|n| members.contains(n))
    }) {
        task.coordination_request_names = names;
        defer_support(s, w, task, &members, "等待已排定的替班交接");
        return Ok(DispatchResult {
            parked: true,
            skip_planning: false,
        });
    }
    let mut options = ordinary::build_solver_options(s, w, host);
    options.request_names = Some(names.clone());
    let mut plan = Plan::default();
    ordinary::get_resting_plan(
        &mut s.data,
        &members,
        &mut Vec::new(),
        &mut plan,
        &mut options,
    );
    let skip_planning = plan.is_empty();
    if !skip_planning {
        if let Some(reorder) = ordinary::try_reorder(&mut s.data, &plan) {
            plan.extend(reorder);
        }
        let mut departure = Task::new(Kind::ShiftOff, crate::micros(w.time));
        departure.plan = plan;
        meta::inherit_urgent_recovery(&mut departure, task);
        departure.details.backup_group_request = task.details.backup_group_request.clone();
        departure.ordinary_coordination = task.ordinary_coordination;
        if task.ordinary_coordination {
            departure.coordination_request_names = names;
        }
        s.queue.push(departure);
    } else if let Some(support) =
        correction::plan_exhaust_support(&s.data, &members, &options).filter(|p| !p.is_empty())
    {
        let mut follow = Task {
            plan: support,
            exhaust_support: true,
            ordinary_coordination: task.ordinary_coordination,
            coordination_request_names: names.clone(),
            ..Task::new(Kind::SelfCorrection, crate::micros(w.time))
        };
        if task.details.backup_group_request.is_some() {
            follow.details.backup_group_request = task.details.backup_group_request.clone();
        }
        s.queue.push(follow);
        task.coordination_request_names = names;
        defer_support(s, w, task, &members, "等待替班交接完成");
    } else {
        options.diagnostics.on_blocked(&s.data, &members);
        defer_support(s, w, task, &members, "替班或床位依赖尚未释放");
    }
    ordinary::apply_solver_diagnostics(w, options.diagnostics);
    if task.execution_failure.is_none() {
        s.queue.consume(task.id);
    }
    let query = queue::Query {
        ignore_run_orders: !s.scheduling.adjust_for_run_orders,
        ..Default::default()
    };
    if s.queue.find(query).is_some_and(|t| t.kind == Kind::ShiftOn) {
        s.run_backup_phase(w, host, "AFTER_PLANNING", Default::default())?;
    }
    Ok(DispatchResult {
        parked: false,
        skip_planning,
    })
}
