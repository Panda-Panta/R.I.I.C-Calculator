//! Select and preflight a task once. The continuation owns retries and
//! device waits until completion, even if scheduling has reordered the queue.
use super::{
    RuntimeError, Scheduler, Trace,
    arrangement::{Arrangement, Outcome},
};
use crate::mower::{
    correction, data,
    io::Job,
    meta, ordinary, preview,
    queue::{self, Kind, Queue, ShiftBedPreparation, Task},
};
use crate::{Host, Plan, World, strings};
use anyhow::{Context, Result};
use serde_json::json;

pub(super) struct Execution {
    pub wake_micros: i64,
    pub task_id: u64,
    // Room continuations use the live queue entry. An IO job can continue
    // after a plan removes its task, so retain its original task as fallback.
    detached: Option<Box<Task>>,
    work: Work,
}

impl Execution {
    pub(super) fn arranging(&self) -> bool {
        matches!(self.work, Work::Rooms(_))
    }
}

enum Work {
    Native(Job),
    Rooms(Arrangement),
}

pub(super) enum Decision {
    Again,
    Stop,
    Finish {
        skip_planning: bool,
        preview_noop: bool,
    },
}

fn request_names(task: &Task) -> Vec<String> {
    if task.coordination_request_names.is_empty() {
        task.metadata.split(',').map(str::to_owned).collect()
    } else {
        task.coordination_request_names.clone()
    }
}

fn defer_retry(task: &mut Task, queue: &mut Queue, room: &str, now: i64) {
    let count = 1 + if task.details.arrangement_retry_room.as_deref() == Some(room) {
        task.details.arrangement_retry_count.unwrap_or(0)
    } else {
        0
    };
    task.details
        .arrangement_retry_due_micros
        .get_or_insert(task.time_micros);
    task.details.arrangement_retry_room = Some(room.into());
    task.details.arrangement_retry_count = Some(count);
    task.time_micros = now + count.min(5) as i64 * 60_000_000;
    if let Some(queued) = queue.tasks.iter_mut().find(|q| q.id == task.id) {
        queued.clone_from(task);
    }
    queue.sort();
}

fn empty_plan(task: &Task) -> bool {
    task.plan.is_empty()
        && !task.backup_shift_active
        && task.details.group_shift_expected.is_empty()
        && task.details.group_shift_transitions.is_empty()
        && !task.exhaust_support
        && task.details.urgent_recovery_request_names.is_empty()
        && task.details.urgent_recovery_support_names.is_empty()
}

impl Scheduler {
    pub(crate) fn activity_task(&self) -> Option<&Task> {
        self.active().or_else(|| {
            let execution = self.execution.as_ref()?;
            self.queue
                .tasks
                .iter()
                .find(|task| task.id == execution.task_id)
                .or(execution.detached.as_deref())
        })
    }

    fn recover_task_error(
        &mut self,
        w: &mut World,
        host: &Host,
        task: &mut Task,
        error: anyhow::Error,
    ) -> Result<Decision> {
        let runtime = error.downcast_ref::<RuntimeError>();
        if !(self.data.alpha
            && matches!(
                runtime,
                Some(RuntimeError::RoomDeferred(..) | RuntimeError::Predecessor(_))
            ))
        {
            task.backup_shift_active = false;
        }
        if matches!(runtime, Some(RuntimeError::Fatal(_))) {
            return Err(error);
        }
        if let Some(RuntimeError::Predecessor(predecessors)) = runtime {
            self.park_group_predecessors(task, predecessors.clone());
            self.error = false;
            return Ok(Decision::Again);
        }
        let recovery = error.downcast_ref::<preview::RecoveryBlocked>();
        if let Some(blocked) = recovery
            && preview::park_backup_departure_recovery(
                self,
                task,
                blocked,
                &host.backup.observation_names,
            )
        {
            self.error = false;
            return Ok(Decision::Again);
        }
        let message = error.to_string();
        w.diagnostics
            .push(json!({"code":"mower-task-exception","message":message}));
        self.skip_run_flags();
        if self.data.alpha
            && let Some(RuntimeError::RoomDeferred(room, _)) = runtime
        {
            defer_retry(task, &mut self.queue, room, self.data.now_micros);
            if !w.ui_scene.is_empty() {
                "INFRA_MAIN".clone_into(&mut w.ui_scene);
                w.ui_last_room.clear();
            }
        } else {
            self.error = true;
            if recovery.is_some()
                || matches!(
                    runtime,
                    Some(RuntimeError::Preview(_) | RuntimeError::ForcedRest(_))
                )
            {
                queue::retain_failed_task(w, &self.data, &self.queue.tasks, task, &message, None);
                if let Some(RuntimeError::ForcedRest(groups)) = runtime {
                    task.details.waiting_forced_rest = Some(groups.clone());
                }
                self.error = false;
                self.update_task(task);
                return Ok(Decision::Again);
            }
            self.update_task(task);
        }
        Ok(Decision::Finish {
            skip_planning: true,
            preview_noop: false,
        })
    }

    fn select_fiammetta(&mut self, w: &World, task: &Task) -> Result<()> {
        let fia = &w.config["fiammetta"];
        if let Some(id) = fia["operatorId"].as_str() {
            let targets = strings(&fia["orderedTargets"]);
            let threshold = fia["threshold"].as_f64().unwrap_or(21.6);
            let fool = fia["fool"].as_bool().unwrap_or(true);
            if let Some(target) =
                correction::select_fia_target(&self.data, &targets, fool, threshold / 24.)
            {
                let room = &self
                    .data
                    .operators
                    .get(id)
                    .context("Missing Fiammetta operator")?
                    .room;
                let mut charge = Task::new(Kind::Fiammetta, task.time_micros);
                charge.metadata.clone_from(&target);
                charge
                    .plan
                    .insert(room.clone(), vec![target.clone(), id.to_owned()]);
                self.queue.tasks.push(charge);
                if let Some(old) = self.queue.tasks.iter_mut().find(|other| {
                    other.kind == Kind::ShiftOn
                        && other.plan.values().flatten().any(|name| *name == target)
                }) {
                    old.set_time(task.time() + 1. / 3600.);
                    self.queue.sort();
                }
            } else if !correction::fia_targets_full(&self.data, &targets) {
                let delay = (24. - threshold) / 2.;
                if delay > 0. {
                    let mut retry = Task::new(Kind::Fiammetta, task.time_micros);
                    retry.set_time(task.time() + delay);
                    self.queue.tasks.push(retry);
                }
            }
        }
        self.queue.consume(task.id);
        Ok(())
    }

    fn refresh_support_plan(&mut self, w: &mut World, host: &Host, task: &mut Task) {
        let names = preview::coordination_members(&self.data, &task.coordination_request_names);
        task.plan = if names.is_empty() {
            Plan::default()
        } else {
            let mut options = ordinary::build_solver_options(self, w, host);
            options.request_names = Some(task.coordination_request_names.clone());
            let plan = correction::plan_exhaust_support(&self.data, &names, &options);
            ordinary::apply_solver_diagnostics(w, options.diagnostics);
            plan.unwrap_or_default()
        };
        if task.details.backup_shift_intent.is_some() {
            task.details.backup_shift_intent = Some(task.plan.clone());
        }
        task.details.group_shift_transitions =
            data::arrangement_group_transitions(&self.data, &task.plan);
        self.update_task(task);
    }

    fn refresh_preferred_restore(&self, task: &mut Task) {
        let mut protected = ordinary::replacement_reservations(
            &self.data,
            &self.reservation_tasks(Some(task.id)),
            &[],
        );
        for other in &self.queue.tasks {
            if other.id != task.id
                && other.kind == Kind::ExhaustOff
                && other.time_micros <= self.data.now_micros
            {
                protected
                    .reserved_names
                    .extend(ordinary::replacement_dependency_names(
                        &self.data,
                        other.metadata.split(','),
                    ));
            }
        }
        task.plan = ordinary::plan_preferred_replacement_restore(
            &self.data,
            &protected.reserved_names,
            &protected.reserved_slots,
        );
    }

    fn preflight(
        &mut self,
        w: &mut World,
        host: &mut Host,
        task: &mut Task,
        noop: &mut bool,
    ) -> Result<Option<Decision>> {
        if task.replacement_check.is_some() {
            if ordinary::run_replacement_check(self, w, host, task)? {
                self.queue.consume(task.id);
            } else {
                self.update_task(task);
            }
            self.queue.sort();
            return Ok(Some(Decision::Again));
        }
        if !task.backup_shift_active
            && !task.product_shift_locked
            && task.details.backup_explicit_slots.is_empty()
            && task.ordinary_coordination
            && (task.exhaust_support || matches!(task.kind, Kind::ShiftOff | Kind::ExhaustOff))
            && !ordinary::ordinary_coordination_needed(&self.data, &request_names(task))
        {
            self.queue.consume(task.id);
            return Ok(Some(Decision::Again));
        }
        if self.data.alpha
            && task.exhaust_support
            && !task.arrangement_started
            && !task.backup_shift_active
            && !task.product_shift_locked
        {
            self.refresh_support_plan(w, host, task);
        }
        if task.preferred_replacement_restore {
            self.refresh_preferred_restore(task);
            if task.plan.is_empty() {
                self.queue.consume(task.id);
                return Ok(Some(Decision::Again));
            }
            self.update_task(task);
        }
        if self.data.alpha
            && !task.plan.is_empty()
            && matches!(
                task.kind,
                Kind::ShiftOn
                    | Kind::ShiftOff
                    | Kind::ExhaustOff
                    | Kind::SelfCorrection
                    | Kind::ReOrder
            )
        {
            let result = preview::preview_shift_task(self, w, host, task)?;
            *noop = result.preview_noop;
            if result.parked {
                self.update_task(task);
                return Ok(Some(Decision::Again));
            }
            if task.plan.is_empty() {
                self.update_task(task);
            }
        }
        if queue::protected_shift(task) && !self.data.alpha {
            match queue::prepare_shift_beds(&self.data, task, &self.queue.tasks) {
                ShiftBedPreparation::Ready { plan, .. } => {
                    task.plan = plan;
                    self.update_task(task);
                }
                ShiftBedPreparation::Waiting {
                    names,
                    retry_at_micros,
                } => {
                    task.time_micros = retry_at_micros;
                    self.update_task(task);
                    self.queue.sort();
                    let labels = names
                        .iter()
                        .filter_map(|name| self.data.operators.get(name))
                        .map(|op| op.native_name.as_str())
                        .collect::<Vec<_>>()
                        .join("、");
                    w.diagnostic(
                        "mower-shift-bed-conflict",
                        &format!("{labels}: forced dorm task waits for valid recovery beds"),
                    );
                    self.active_task = None;
                    self.skip_run_flags();
                    return Ok(Some(if self.due() {
                        Decision::Again
                    } else {
                        Decision::Stop
                    }));
                }
            }
        }
        self.last_arranged_room.clear();
        self.arrangement_order_read_done = false;
        // Protected arrangements keep the live mutable plan in the executor.
        // If preview left the original rows untouched, move the queue's copy
        // into the shared diagnostic and shift-intent snapshot.
        let plan = if !task.plan.is_empty()
            && queue::protected_shift(task)
            && let Some(queued) = self.queue.tasks.iter_mut().find(|t| t.id == task.id)
            && queued.plan.iter().eq(task.plan.iter())
        {
            std::mem::take(&mut queued.plan)
        } else {
            task.plan.clone()
        };
        self.trace.push_back(Trace {
            time_micros: self.data.now_micros,
            kind: task.kind,
            plan,
            metadata: task.metadata.clone(),
        });
        if self.trace.len() > 5 {
            self.trace.pop_front();
        }
        Ok(None)
    }

    fn run_empty_task(&mut self, w: &mut World, host: &mut Host, task: &Task) -> Result<()> {
        if self.data.alpha && self.groups_ready != Some(self.config_revision) {
            data::commit_group_shifts(&mut self.data, &Default::default());
            if !self
                .data
                .operators
                .values()
                .any(|op| op.multi_group() || !op.shift_group.is_empty())
            {
                self.groups_ready = Some(self.config_revision);
            }
        }
        self.consume_and_check_return(w, host, task)?;
        if self.data.alpha {
            if self
                .queue
                .tasks
                .iter()
                .any(|other| !other.details.urgent_recovery_support_names.is_empty())
            {
                meta::record_urgent_recovery(&mut self.data, task, &self.queue.tasks);
            }
            if !self.data.urgent_recovery_supporters.is_empty() {
                meta::reconcile_urgent_recovery(&mut self.data);
            }
        }
        Ok(())
    }

    fn run_order_wake(&mut self, task: &mut Task) -> Result<()> {
        if task.wake_only_completion {
            self.queue.consume(task.id);
        } else {
            let due = task
                .observed_order_due_micros
                .context("Wake-only order has no observed completion deadline")?;
            task.wake_only_completion = true;
            task.plan.clear();
            task.time_micros = (self.data.now_micros + 1).max(due);
            self.update_task(task);
            self.queue.sort();
        }
        Ok(())
    }

    fn execute_task(
        &mut self,
        w: &mut World,
        host: &mut Host,
        task: &mut Task,
        running: Option<Work>,
    ) -> Result<Decision> {
        let mut preview_noop = false;
        let resuming = running.is_some();
        let mut work = if let Some(work) = running {
            work
        } else {
            if let Some(decision) = self.preflight(w, host, task, &mut preview_noop)? {
                return Ok(decision);
            }
            match task.kind {
                Kind::Clue | Kind::ClueParty => Work::Native(Job::clue_task(task)),
                Kind::RefreshTime if host.production.is_some() => {
                    Work::Native(Job::refresh_task(task))
                }
                Kind::RunOrder => {
                    self.run_order_wake(task)?;
                    return Ok(Decision::Finish {
                        skip_planning: false,
                        preview_noop,
                    });
                }
                Kind::Fiammetta if task.plan.is_empty() => {
                    self.select_fiammetta(w, task)?;
                    return Ok(Decision::Finish {
                        skip_planning: false,
                        preview_noop,
                    });
                }
                Kind::ExhaustOff if task.plan.is_empty() => {
                    let dispatch = preview::dispatch_exhaust_off_task(self, w, host, task)?;
                    self.update_task(task);
                    if dispatch.parked {
                        return Ok(Decision::Again);
                    }
                    return Ok(Decision::Finish {
                        skip_planning: dispatch.skip_planning,
                        preview_noop,
                    });
                }
                _ if empty_plan(task) => {
                    self.run_empty_task(w, host, task)?;
                    return Ok(Decision::Finish {
                        skip_planning: task.kind == Kind::ReOrder,
                        preview_noop,
                    });
                }
                _ => Work::Rooms(self.start_arrangement(w, host, task)?),
            }
        };
        let result = match &mut work {
            Work::Native(job) => match job.step(self, w, host)? {
                Some(delay) => Outcome::Wait(delay),
                None => Outcome::Complete(false),
            },
            Work::Rooms(state) => self.advance_arrangement(w, host, task, state, resuming)?,
        };
        match result {
            Outcome::Wait(delay) => {
                let task_id = task.id;
                let detached = if matches!(work, Work::Rooms(_))
                    && let Some(live) = self.queue.tasks.iter_mut().find(|t| t.id == task_id)
                {
                    std::mem::swap(live, task);
                    None
                } else {
                    Some(Box::new(std::mem::take(task)))
                };
                self.execution = Some(Execution {
                    wake_micros: self.data.now_micros + delay,
                    task_id,
                    detached,
                    work,
                });
                Ok(Decision::Stop)
            }
            Outcome::Complete(skip_planning) => Ok(Decision::Finish {
                skip_planning,
                preview_noop,
            }),
        }
    }

    pub(super) fn dispatch_task(
        &mut self,
        w: &mut World,
        host: &mut Host,
        selected: Option<usize>,
    ) -> Result<Decision> {
        let (mut task, work) = if let Some(execution) = self.execution.take() {
            let Execution {
                task_id,
                detached,
                work,
                ..
            } = execution;
            let task = match self.queue.tasks.iter().position(|t| t.id == task_id) {
                Some(index) => match &work {
                    Work::Rooms(state)
                        if state.can_borrow_room_task(&self.queue.tasks[index], self, host) =>
                    {
                        let live = &mut self.queue.tasks[index];
                        // During a room operation the full task is passed directly
                        // to the room reader. Queue lookups need only identity,
                        // scheduling and release metadata. Store the updated task
                        // back in this slot before returning to the outer clock.
                        let header = Task {
                            id: task_id,
                            kind: live.kind,
                            time_micros: live.time_micros,
                            backup_shift_active: live.backup_shift_active,
                            arrangement_started: live.arrangement_started,
                            strict_mood_limit: live.strict_mood_limit,
                            advance_support_swap: live.advance_support_swap,
                            metadata: live.metadata.clone(),
                            ..Task::default()
                        };
                        std::mem::replace(live, header)
                    }
                    _ => self.queue.tasks[index].clone(),
                },
                None => *detached.context("In-flight arrangement lost its queue entry")?,
            };
            (task, Some(work))
        } else {
            let index = selected.context("Missing dispatch task")?;
            let task = &self.queue.tasks[index];
            // Blank wakeups never enter preview, replacement checks or an
            // arrangement. Take the queue entry already slated for consumption.
            let task = if task.kind == Kind::NotSpecific
                && !task.preferred_replacement_restore
                && task.replacement_check.is_none()
                && empty_plan(task)
            {
                self.queue.tasks.remove(index)
            } else {
                task.clone()
            };
            (task, None)
        };
        self.active_task = Some(task.id);
        let decision = match self.execute_task(w, host, &mut task, work) {
            Ok(decision) => decision,
            Err(error) => self.recover_task_error(w, host, &mut task, error)?,
        };
        if matches!(decision, Decision::Again) {
            self.active_task = None;
        }
        Ok(decision)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_delays_preserve_original_deadline_and_room_ownership() {
        let mut task = Task::new(Kind::ShiftOff, 42);
        let mut q = Queue::default();
        q.tasks.push(task.clone());
        for attempt in 1..=7 {
            defer_retry(&mut task, &mut q, "central", 100);
            assert_eq!(task.time_micros, 100 + attempt.min(5) * 60_000_000);
            assert_eq!(q.tasks[0].time_micros, task.time_micros);
            assert_eq!(task.details.arrangement_retry_due_micros, Some(42));
        }
        defer_retry(&mut task, &mut q, "meeting", 110);
        assert_eq!(task.details.arrangement_retry_count, Some(1));
        assert_eq!(task.time_micros, 60_000_110);
    }
}
