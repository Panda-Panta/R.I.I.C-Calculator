//! Outer Mower run lifecycle and shared startup/resume dispatch.
use super::{
    BackupContext, RunFlags, RunReturn, Scheduler, clock::Clock, dispatch::Decision,
    initial_staffing_blocked,
};
use crate::mower::{
    alpha, correction, io, meta, ordinary, preview,
    queue::{self, Kind},
    rooms,
};
use crate::{Host, World, micros};
use anyhow::{Result, bail};
use serde_json::json;

impl Scheduler {
    pub(super) fn running_wake(&self) -> Option<i64> {
        self.execution
            .as_ref()
            .map(|run| run.wake_micros)
            .or_else(|| self.phase.as_ref().map(|phase| phase.wake_micros))
    }

    fn prune_exhaust(&mut self) -> bool {
        let active = self.execution.as_ref().map(|run| run.task_id);
        let before = self.queue.tasks.len();
        self.queue.tasks.retain(|task| {
            if Some(task.id) == active || task.kind != Kind::ExhaustOff {
                return true;
            }
            if let Some(request) = &task.details.backup_group_request {
                return !self.data.group_is_resting(&request.group);
            }
            let names: Vec<_> = task.metadata.split(',').map(str::to_owned).collect();
            !ordinary::coordination_request_fulfilled(&self.data, &names)
        });
        let mut i = 0;
        while i < self.queue.tasks.len() {
            let task = &self.queue.tasks[i];
            if Some(task.id) != active
                && task.exhaust_support
                && !task.coordination_request_names.is_empty()
                && !self.queue.tasks.iter().any(|request| {
                    request.kind == Kind::ExhaustOff
                        && request
                            .metadata
                            .split(',')
                            .any(|name| task.coordination_request_names.iter().any(|n| n == name))
                })
            {
                self.queue.tasks.remove(i);
            } else {
                i += 1;
            }
        }
        before != self.queue.tasks.len()
    }

    fn correct_dorm(&mut self) {
        let data = &self.data;
        let regular = data.dorms.iter().any(|bed| {
            !bed.name.is_empty()
                && data.operators.get(&bed.name).is_some_and(|op| {
                    !data.recovery_regular_or_group_dorm(bed, &bed.name)
                        || op.current_room != bed.position.0
                        || op.current_index != bed.position.1 as i32
                        || bed.time_micros.is_some_and(|time| time < data.now_micros)
                            && !rooms::settled_idle_bed(data, bed)
                })
        });
        let group = data.group_dorms.iter().any(|bed| {
            !bed.name.is_empty()
                && data.operators.get(&bed.name).is_some_and(|op| {
                    !data.recovery_dorm(bed, &bed.name)
                        || op.current_room != bed.position.0
                        || op.current_index != bed.position.1 as i32
                        || bed.time_micros.is_some_and(|time| time < data.now_micros)
                })
        });
        if regular || group {
            rooms::correct_dorm(&mut self.data);
            self.observation_revision += 1;
        }
    }

    fn prepare_queue(
        &mut self,
        w: &mut World,
        host: &mut Host,
        mut checks_clean: bool,
    ) -> Result<()> {
        if self.resume_group_predecessors() {
            checks_clean = false;
        }
        if self.initial_staffing_pending
            && !initial_staffing_blocked(&self.reservation_tasks(None), self.data.now_micros)
        {
            if let Some(mut correction) = correction::plan_correction(
                &mut self.data,
                &mut self.queue,
                true,
                None,
                false,
                &self.scheduling,
                None,
            ) {
                correction.initial_staffing = true;
                self.update_task(&correction);
            }
            self.initial_staffing_pending = false;
            checks_clean = false;
        }
        if self.sync_group_requests(w, host)? {
            checks_clean = false;
        }
        if !checks_clean {
            self.sync_replacement_checks(w, host)?;
        }
        if self.data.alpha && self.has_empty_dorm_or_fill_task() {
            let mut options = ordinary::build_solver_options(self, w, host);
            let result =
                alpha::fill_alpha_empty_dorms(&mut self.data, &mut self.queue, &mut options, false);
            ordinary::apply_solver_diagnostics(w, options.diagnostics);
            result?;
        }
        // The duration table is shared with every other scheduling decision.
        // Only these three values come from the current roster for this pass.
        let options = &mut self.scheduling;
        let saved = (
            options.alpha,
            options.merge_interval_minutes,
            options.experimental,
        );
        options.alpha = self.data.alpha;
        options.merge_interval_minutes = Some(self.data.merge_interval_minutes);
        options.experimental = self.data.policy.experimental_dorm_logic;
        queue::schedule_tasks(&mut self.queue.tasks, self.data.now_micros, options);
        if !self.data.alpha {
            queue::protect_support_swaps(&mut self.queue.tasks, self.data.now_micros, options);
        }
        (
            options.alpha,
            options.merge_interval_minutes,
            options.experimental,
        ) = saved;
        Ok(())
    }

    /// A BEGINNING activation may replace a queued task. Pick the object
    /// again by identity before entering execution, even for equal plans.
    fn select_task(
        &mut self,
        w: &mut World,
        host: &mut Host,
        clock: Option<Clock>,
    ) -> Result<Option<usize>> {
        let now = self.data.now_micros;
        let Some(id) = self
            .peek()
            .filter(|task| task.time_micros <= now)
            .map(|task| task.id)
        else {
            return Ok(None);
        };
        self.correct_dorm();
        self.run_backup_phase(w, host, "BEGINNING", BackupContext::default())?;
        self.sync_group_requests(w, host)?;
        if let Some(index) = self
            .queue
            .tasks
            .iter()
            .position(|task| task.id == id && task.time_micros <= now)
        {
            return Ok(Some(index));
        }
        self.skip_run_flags();
        self.queue.sort();
        if let Some(clock) = clock
            && self.due()
        {
            self.run_return = Some(RunReturn {
                wake_micros: now + clock.minimum_step,
                finish_fallback: false,
            });
        }
        Ok(None)
    }

    fn non_convergence(&self) -> anyhow::Error {
        let queue: Vec<_> = self
            .queue
            .tasks
            .iter()
            .take(4)
            .map(|t| json!({"type":t.kind.key(),"plan":t.plan,"time":t.time()}))
            .collect();
        let trace:Vec<_> = self.trace.iter().skip(self.trace.len().saturating_sub(5))
            .map(|t|json!({"timeMicros":t.time_micros,"type":t.kind.key(),"plan":t.plan,"metadata":t.metadata})).collect();
        anyhow::anyhow!(
            "Mower source task chain did not converge {}",
            json!({"queue":queue,"trace":trace})
        )
    }

    fn drive_run(
        &mut self,
        w: &mut World,
        host: &mut Host,
        clock: Option<Clock>,
        mut checks_clean: bool,
    ) -> Result<()> {
        if !self.in_flight() {
            self.run_flags = RunFlags::default();
            self.error = false;
            if self
                .party_time_micros
                .is_some_and(|party| party < self.data.now_micros)
            {
                io::clear_expired_party_time(self, w);
                checks_clean = false;
            }
            if clock.is_some() {
                // An ordinary entry only appends a blank task. It cannot
                // introduce a new replacement target or change a reservation.
                let rebuilt = self.prepare_run_entry(self.data.alpha);
                checks_clean = checks_clean
                    && !rebuilt
                    && self
                        .queue
                        .tasks
                        .iter()
                        .all(|t| t.replacement_check.is_none());
            }
        }
        for pass in 0..=256 {
            if pass == 256 {
                return Err(self.non_convergence());
            }
            if self
                .running_wake()
                .is_some_and(|wake| wake > self.data.now_micros)
            {
                break;
            }
            let mut next = None;
            if !self.in_flight() {
                self.prepare_queue(w, host, checks_clean)?;
                next = self.select_task(w, host, clock)?;
                if next.is_none() {
                    break;
                }
            }
            checks_clean = false;
            let (skip_planning, preview_noop) = if self.phase.is_some() {
                (false, false)
            } else {
                match self.dispatch_task(w, host, next)? {
                    Decision::Again => continue,
                    Decision::Stop => break,
                    Decision::Finish {
                        skip_planning,
                        preview_noop,
                    } => (skip_planning, preview_noop),
                }
            };
            if self.continue_run(w, host, clock, skip_planning, preview_noop)? {
                break;
            }
        }
        self.queue.sort();
        self.last_wake_micros = Some(self.data.now_micros);
        Ok(())
    }

    /// Consume just the pending return. If no dispatchable task is due,
    /// waiting for the next deadline must not start an extra empty run.
    fn returned_without_work(&mut self) -> bool {
        let Some(wait) = self.run_return else {
            return false;
        };
        if wait.wake_micros > self.data.now_micros {
            return true;
        }
        if wait.finish_fallback {
            self.run_flags.collect_notification = true;
            self.queue
                .ensure_fallback(self.data.now_micros, self.scheduling.adjust_for_run_orders);
        }
        self.run_return = None;
        self.queue.sort();
        !self.due()
    }

    fn isolated_wait(&self) -> bool {
        !self.initial
            && !self.startup_run_order_check_pending
            && self.run_return.is_none()
            && self.waiting_group_names.is_empty()
            && self.waiting_group_shifts.is_empty()
            && self.waiting_recovery.is_empty()
            && self.data.waiting_recovery_names.is_empty()
            && self.data.urgent_recovery_supporters.is_empty()
            && self.queue.tasks.iter().all(|task| {
                task.execution_failure.is_none()
                    && !task.exhaust_support
                    && task.kind != Kind::ExhaustOff
            })
    }

    fn settle_inner(&mut self, w: &mut World, host: &mut Host) -> Result<()> {
        // Roster replacement synchronizes the entire recovery order. Physical
        // observations update affected operators before reading rates.
        if w.config_revision != self.config_revision {
            self.refresh_after_config(w)?;
            host.invalidate();
        }
        self.data.now_micros = micros(w.time);
        // A device continuation owns its interval even when backup conditions
        // are enabled. Only a parked, failed, or coordinating task could alter
        // its queue before the device resumes. Check again on every yield.
        let isolated = self
            .worker
            .as_mut()
            .and_then(|worker| worker.device_wake.take())
            .or_else(|| self.running_wake().filter(|_| self.isolated_wait()));
        if let Some(wake) = isolated {
            let clock = self.run_clock(w)?;
            let due = wake <= self.data.now_micros;
            if !due || !self.execution.as_ref().is_some_and(|e| e.arranging()) {
                self.sync_pending_group_transitions();
            }
            if !due {
                self.last_wake_micros = Some(self.data.now_micros);
                return Ok(());
            }
            return self.drive_run(w, host, clock, true);
        }
        self.sync_pending_group_transitions();
        self.refresh_group_wait_names();
        if self.continue_startup(w, host)? {
            return Ok(());
        }
        if !self.data.urgent_recovery_supporters.is_empty() {
            meta::reconcile_urgent_recovery(&mut self.data);
        }
        if !self.in_flight() {
            self.resume_group_predecessors();
            self.sync_replacement_checks(w, host)?;
        }
        let mut checks_clean = !self.prune_exhaust();
        if self.try_resume_failed_tasks(w) {
            if !self.in_flight() {
                self.run_return = None;
            }
            checks_clean = false;
        }
        if self.admit_planning_wake() {
            checks_clean = false;
        }
        let clock = self.run_clock(w)?;
        let now = self.data.now_micros;
        if self.in_flight() {
            if self.run_return.is_some() {
                bail!("A pending Mower operation cannot own an outer return");
            }
            if self.running_wake().is_some_and(|wake| wake > now) {
                if !checks_clean {
                    self.queue.sort();
                }
                self.last_wake_micros = Some(now);
                return Ok(());
            }
            return self.drive_run(w, host, clock, checks_clean);
        }
        let observed = if self.run_return.is_some() {
            host.backup.observation_wake_micros(self, w)
        } else {
            None
        };
        if (self.run_return.is_none() || observed.is_some_and(|wake| wake <= now))
            && self.condition_wake_micros.is_some_and(|wake| wake <= now)
        {
            self.condition_wake_micros = None;
            if observed.is_some() {
                self.run_return = None;
            }
            self.run_backup_phase(w, host, "END", BackupContext::default())?;
            checks_clean = false;
        }
        if (!self.waiting_recovery.is_empty() || !self.data.waiting_recovery_names.is_empty())
            && preview::observe_and_resume_preview_recovery(self, w, host)?
        {
            checks_clean = false;
        }
        if self.initial {
            preview::initialize_rooms(self, w, host)?;
            checks_clean = false;
        }
        if self.resume_group_predecessors() {
            checks_clean = false;
        }
        if !checks_clean {
            self.sync_replacement_checks(w, host)?;
            checks_clean = true;
            if self.try_resume_failed_tasks(w) {
                self.run_return = None;
                checks_clean = false;
            }
        }
        if self.run_return.is_some() {
            if self.returned_without_work() {
                return Ok(());
            }
            checks_clean = false;
        }
        self.drive_run(w, host, clock, checks_clean)
    }

    /// The simulation clock reads deadlines on every device wake. Public
    /// roster lists are derived views, unused by physical events or planning.
    pub(crate) fn settle_internal(&mut self, w: &mut World, host: &mut Host) -> Result<()> {
        // Only the internal simulation owns its physical maps between wakes.
        // The public entry point can receive an externally modified world.
        self.room_buffers.managed = true;
        let result = self.settle_inner(w, host);
        self.room_buffers.managed = false;
        result?;
        rooms::project_public_schedule(self, w);
        if let Some(wake) = self.running_wake()
            && self.isolated_wait()
            && let Some(worker) = &mut self.worker
        {
            worker.device_wake = Some(wake);
        }
        Ok(())
    }

    pub fn settle(&mut self, w: &mut World, host: &mut Host) -> Result<()> {
        self.worker = None;
        self.settle_inner(w, host)?;
        rooms::project_public_state(self, w);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mower::queue::Task;

    #[test]
    fn failed_or_coordinating_tasks_keep_the_live_retry_path() {
        let mut s = Scheduler::default();
        let mut task = Task::new(Kind::ShiftOff, 0);
        task.execution_failure = Some(Default::default());
        s.queue.tasks.push(task);
        assert!(!s.isolated_wait());
        s.queue.tasks[0].execution_failure = None;
        s.queue.tasks[0].exhaust_support = true;
        assert!(!s.isolated_wait());
        s.queue.tasks[0].exhaust_support = false;
        s.data.waiting_recovery_names.insert("worker".into());
        assert!(!s.isolated_wait());
        s.data.waiting_recovery_names.clear();
        assert!(s.isolated_wait());
    }
}
