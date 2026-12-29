//! Planning can yield for an order read, UI return or service visit. Keep
//! the decision that entered the run until its final notification boundary.
use super::{BackupContext, RunReturn, RuntimeError, Scheduler, clock::Clock};
use crate::mower::{
    alpha,
    correction::{self, CorrectionMeta},
    io::{self, Job, TailResult},
    ordinary,
    queue::{Kind, Task},
    rooms,
};
use crate::{Host, Map, Set, World};
use anyhow::Result;
use serde_json::json;

pub(super) struct Phase {
    pub wake_micros: i64,
    skip_planning: bool,
    preview_noop: bool,
    step: Step,
}

enum Step {
    Startup(Job),
    Return(Job),
    Plan { synchronous: bool },
    Tail(Job, PlanningStart),
    Services(Job),
    Done,
}

pub(super) struct EmptyCorrection {
    observation: u64,
    position: usize,
    idle: usize,
    excluded: usize,
    estimates: usize,
    operators: usize,
    until: i64,
}

impl EmptyCorrection {
    fn eligible(s: &Scheduler) -> bool {
        let data = &s.data;
        data.alpha
            && data.waiting_recovery_names.is_empty()
            && data.busy_resting_names.is_empty()
            && data.backup_explicit_tasks.is_empty()
            && data.group_recovery_full_members.is_empty()
            && data.pending_group_transitions.is_empty()
    }

    fn valid(&self, s: &Scheduler) -> bool {
        let data = &s.data;
        self.observation == s.observation_revision
            && self.idle == data.idle_dorm_refresh_epoch
            && data.now_micros < self.until
            && self.excluded == data.excluded_candidates.len()
            && self.estimates == data.dorm_mood_estimates.len()
            && self.operators == data.operators.len()
            && Self::eligible(s)
            && self.position == data.position_epoch()
    }

    fn capture(s: &Scheduler, until: i64) -> Self {
        Self {
            observation: s.observation_revision,
            position: s.data.position_epoch(),
            idle: s.data.idle_dorm_refresh_epoch,
            excluded: s.data.excluded_candidates.len(),
            estimates: s.data.dorm_mood_estimates.len(),
            operators: s.data.operators.len(),
            until,
        }
    }
}

struct PlanningStart {
    observation_revision: u64,
    idle_refresh: usize,
    empty_correction: bool,
}

impl Phase {
    fn new(step: Step, skip_planning: bool, preview_noop: bool) -> Self {
        Self {
            step,
            skip_planning,
            preview_noop,
            wake_micros: 0,
        }
    }
}

fn return_needed(w: &World) -> bool {
    !matches!(w.ui_scene.as_str(), "" | "INFRA_MAIN" | "INFRA_TODOLIST")
}

impl Scheduler {
    pub(super) fn resume_preview_recovery(&mut self, w: &mut World, host: &Host) -> Result<bool> {
        if self.waiting_recovery.is_empty() && self.data.waiting_recovery_names.is_empty() {
            return Ok(false);
        }
        crate::mower::preview::resume_preview_recovery(self, w, host)
    }

    pub(super) fn continue_startup(&mut self, w: &mut World, host: &mut Host) -> Result<bool> {
        if self.execution.is_some() {
            return Ok(false);
        }
        if let Some(phase) = self.phase.as_ref() {
            if !matches!(phase.step, Step::Startup(_)) {
                return Ok(false);
            }
            if phase.wake_micros > self.data.now_micros {
                return Ok(true);
            }
        } else if !self.startup_run_order_check_pending {
            return Ok(false);
        }
        let mut phase = self
            .phase
            .take()
            .unwrap_or_else(|| Phase::new(Step::Startup(Job::startup()), false, false));
        let Step::Startup(job) = &mut phase.step else {
            unreachable!()
        };
        if let Some(delay) = job.step(self, w, host)? {
            phase.wake_micros = self.data.now_micros + delay;
            self.phase = Some(phase);
            return Ok(true);
        }
        self.startup_run_order_check_pending = false;
        Ok(false)
    }

    pub(super) fn has_empty_dorm_or_fill_task(&self) -> bool {
        if self.queue.tasks.iter().any(|task| {
            task.kind == Kind::FillDorm
                && task.time_micros <= self.data.now_micros
                && task.details.arrangement_retry_room.is_none()
                && task.details.dorm_recovery_restore.is_empty()
                && !task.product_shift_locked
                && !task.backup_shift_active
                && !task.strict_mood_limit
        }) {
            return true;
        }
        let empty = Set::default();
        self.data.dorms.iter().any(|bed| {
            bed.name.is_empty()
                && self.data.effective_free_slot(bed, &empty, &empty)
                && self
                    .data
                    .current_operator(&bed.position.0, bed.position.1)
                    .is_none()
        })
    }

    pub(super) fn correction(
        &mut self,
        force: bool,
        current: Option<&Task>,
        skip_dorm: bool,
    ) -> (Option<Task>, CorrectionMeta) {
        let mut meta = CorrectionMeta::default();
        let task = correction::plan_correction(
            &mut self.data,
            &mut self.queue,
            force,
            current,
            skip_dorm,
            &self.scheduling,
            Some(&mut meta),
        );
        if meta.skipped {
            self.skip_run_flags();
        }
        (task, meta)
    }

    fn planning_start(&mut self, w: &mut World, host: &mut Host) -> Result<Option<PlanningStart>> {
        if !self.planning_mood_refresh_names.is_empty() {
            let mut visits = Map::<Vec<usize>>::default();
            for name in self.planning_mood_refresh_names.drain(..) {
                let Some(op) = self
                    .data
                    .operators
                    .get(&name)
                    .filter(|op| !op.current_room.is_empty())
                else {
                    continue;
                };
                visits
                    .entry(op.current_room.clone())
                    .or_default()
                    .push(op.current_index as usize);
            }
            for (room, indexes) in visits {
                rooms::observe_room(self, w, host, &room, None, &indexes)?;
            }
        }
        rooms::read_agent_mood(self, w, host)?;
        let observation_revision = self.observation_revision;
        let idle_refresh = self.data.idle_dorm_refresh_epoch;
        // Reuse only a queue-independent empty scan. The correction solver
        // supplies its earliest mood/bed boundary. Re-read at the boundary.
        let mut empty_correction = self
            .empty_correction
            .as_ref()
            .is_some_and(|c| c.valid(self));
        if !empty_correction {
            self.empty_correction = None;
            let (correction, meta) = self.correction(false, None, true);
            if correction.is_some() {
                return Ok(None);
            }
            empty_correction = meta.empty && !meta.dorm_suppressed && !meta.used_pending;
            if empty_correction
                && !meta.skipped
                && let Some(until) = meta.valid_until_micros
                && until > self.data.now_micros
                && EmptyCorrection::eligible(self)
            {
                self.empty_correction = Some(EmptyCorrection::capture(self, until));
            }
        }
        Ok(Some(PlanningStart {
            observation_revision,
            idle_refresh,
            empty_correction,
        }))
    }

    fn planning_after_order(
        &mut self,
        w: &mut World,
        host: &mut Host,
        ran_tail: bool,
        start: &PlanningStart,
    ) -> Result<()> {
        correction::schedule_fia_and_exhaust(self, w, host)?;
        let ordinary = ordinary::plan_ordinary(self, w, host)?;
        if ordinary.as_ref().is_some_and(|plan| !plan.is_empty()) {
            self.empty_correction = None;
        }
        let mut filled = false;
        let mut dorm_fill = false;
        if self.data.alpha {
            if self.has_empty_dorm_or_fill_task() {
                let mut options = ordinary::RestingOptions {
                    priority_scheduling: self.scheduling.clone(),
                    ..Default::default()
                };
                alpha::fill_alpha_empty_dorms(&mut self.data, &mut self.queue, &mut options, true)?;
                ordinary::apply_solver_diagnostics(w, options.diagnostics);
                filled = true;
            }
            if self.data.free_room || !self.has_pending(w.time + 5.0 / 60.0) {
                dorm_fill = alpha::plan_alpha_dorm_fill(
                    &mut self.data,
                    &mut self.queue,
                    false,
                    &self.scheduling,
                )
                .is_some();
            }
        }
        if !ordinary::planning_has_near_task(&self.data, &self.queue, &self.scheduling) {
            let observed = rooms::read_agent_mood(self, w, host)?;
            let can_reuse = self.data.alpha
                && !observed
                && start.empty_correction
                && !ran_tail
                && !filled
                && !dorm_fill
                && start.observation_revision == self.observation_revision
                && start.idle_refresh == self.data.idle_dorm_refresh_epoch
                && ordinary.as_ref().is_none_or(|plan| plan.is_empty());
            if can_reuse || self.correction(false, None, false).0.is_none() {
                self.run_backup_phase(w, host, "END", BackupContext::default())?;
            }
        }
        Ok(())
    }

    fn advance_planning(
        &mut self,
        w: &mut World,
        host: &mut Host,
        phase: &mut Phase,
    ) -> Result<Option<i64>> {
        match &mut phase.step {
            Step::Plan { synchronous } => {
                if phase.skip_planning || self.has_pending(w.time + 1.0 / 60.0) {
                    self.skip_run_flags();
                }
                if !self.run_flags.planned {
                    if let Some(start) = self.planning_start(w, host)? {
                        let result = if host.production.is_none() {
                            if !self.data.run_order_rooms.is_empty() {
                                w.diagnostic("mower-run-order-io-unavailable",
                                    "Native run-order lifecycle observations are absent; full Mower parity is unavailable");
                            }
                            TailResult::Noop
                        } else if self.arrangement_order_read_done {
                            TailResult::Noop
                        } else if *synchronous {
                            io::try_run_order_tail_sync(self, w)
                        } else {
                            TailResult::NeedsIo
                        };
                        if result == TailResult::NeedsIo {
                            phase.step =
                                Step::Tail(Job::order_tail(&self.last_arranged_room), start);
                            return Ok(None);
                        }
                        self.planning_after_order(
                            w,
                            host,
                            result == TailResult::MutatedNoop,
                            &start,
                        )?;
                    } else {
                        self.skip_run_flags();
                    }
                }
                self.run_flags.planned = true;
                if *synchronous && host.production.is_some() {
                    if !self.run_flags.todo_task && !io::todo_task_needs_io(self, w) {
                        self.run_flags.todo_task = true;
                    }
                    if self.run_flags.todo_task
                        && !self.run_flags.collect_notification
                        && !io::todo_list_visible(w)
                        && !io::no_pending_mower_task(self, w, 1)
                    {
                        self.run_flags.collect_notification = true;
                    }
                }
            }
            Step::Tail(job, start) => {
                if let Some(delay) = job.step(self, w, host)? {
                    return Ok(Some(delay));
                }
                self.planning_after_order(w, host, true, start)?;
                self.run_flags.planned = true;
            }
            _ => unreachable!(),
        }
        // Avoid constructing a service continuation only when its initial
        // return, todo and notification checks would all fall through.
        phase.step = if !return_needed(w)
            && self.run_flags.todo_task
            && (host.production.is_none()
                || self.run_flags.collect_notification && !io::todo_list_visible(w))
        {
            Step::Done
        } else {
            Step::Services(Job::services())
        };
        Ok(None)
    }

    /// Return true at a physical wake or a clocked run boundary. An unclocked
    /// decision-only call may continue directly to the next due task.
    pub(super) fn continue_run(
        &mut self,
        w: &mut World,
        host: &mut Host,
        clock: Option<Clock>,
        skip_planning: bool,
        preview_noop: bool,
    ) -> Result<bool> {
        self.active_task = None;
        if w.config["mowerFastZeroDelayUI"] == true && w.ui_scene == "INFRA_DETAILS" {
            "INFRA_MAIN".clone_into(&mut w.ui_scene);
            w.ui_last_room.clear();
        }
        let mut phase = self.phase.take().unwrap_or_else(|| {
            let step = if return_needed(w) {
                Step::Return(Job::return_main())
            } else {
                Step::Plan { synchronous: true }
            };
            Phase::new(step, skip_planning, preview_noop)
        });
        loop {
            let delay = match &mut phase.step {
                Step::Startup(_) => unreachable!(),
                Step::Done => break,
                Step::Return(job) => {
                    if let Some(delay) = job.step(self, w, host)? {
                        Some(delay)
                    } else {
                        phase.step = Step::Plan { synchronous: false };
                        None
                    }
                }
                Step::Plan { .. } | Step::Tail(..) => {
                    match self.advance_planning(w, host, &mut phase) {
                        Ok(delay) => delay,
                        Err(error)
                            if matches!(
                                error.downcast_ref::<RuntimeError>(),
                                Some(RuntimeError::Fatal(_))
                            ) =>
                        {
                            return Err(error);
                        }
                        Err(error) => {
                            w.diagnostics.push(json!({"code":"mower-planning-exception","message":error.to_string()}));
                            self.error = true;
                            self.run_flags.planned = true;
                            phase.step = Step::Services(Job::services());
                            None
                        }
                    }
                }
                Step::Services(job) => {
                    if let Some(delay) = job.step(self, w, host)? {
                        Some(delay)
                    } else {
                        break;
                    }
                }
            };
            if let Some(delay) = delay {
                phase.wake_micros = self.data.now_micros + delay;
                self.phase = Some(phase);
                return Ok(true);
            }
        }
        self.resume_preview_recovery(w, host)?;
        self.try_resume_failed_tasks(w);
        if self.base_run_aborted {
            self.base_run_aborted = false;
            self.run_return = Some(RunReturn {
                wake_micros: self.data.now_micros + clock.map_or(1, |clock| clock.minimum_step),
                finish_fallback: false,
            });
            return Ok(true);
        }
        if let Some(clock) = clock {
            self.finish_clock(w, host, clock, phase.skip_planning, phase.preview_noop);
            return Ok(true);
        }
        self.run_flags.collect_notification = true;
        if self.error {
            self.prepare_run_entry(false);
        } else {
            self.queue
                .ensure_fallback(self.data.now_micros, self.scheduling.adjust_for_run_orders);
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn empty_correction_expires_on_exact_boundary_or_changed_dependencies() {
        let mut s = Scheduler::default();
        s.data.alpha = true;
        let c = EmptyCorrection::capture(&s, 100);
        s.data.now_micros = 99;
        assert!(c.valid(&s));
        s.data.now_micros = 100;
        assert!(!c.valid(&s));
        s.data.now_micros = 99;
        s.data
            .pending_group_transitions
            .insert("group".into(), true);
        assert!(!c.valid(&s));
        s.data.pending_group_transitions.clear();
        s.data.waiting_recovery_names.insert("A".into());
        assert!(!c.valid(&s));
        s.data.waiting_recovery_names.clear();
        s.data.excluded_candidates.insert("B".into());
        assert!(!c.valid(&s));
        s.data.excluded_candidates.clear();
        assert!(c.valid(&s));
        s.data.pos_mutation_epoch += 1;
        assert!(!c.valid(&s));
        let c = EmptyCorrection::capture(&s, 100);
        s.data.idle_dorm_refresh_epoch += 1;
        assert!(!c.valid(&s));
        let c = EmptyCorrection::capture(&s, 100);
        s.observation_revision += 1;
        assert!(!c.valid(&s));
    }
}
