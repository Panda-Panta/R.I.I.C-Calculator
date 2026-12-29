//! Mower run entry, stale-task preservation and event deadlines. The outer
//! clock advances only between scheduler calls, never inside a room action.
use super::{RunReturn, Scheduler};
use crate::mower::{
    ordinary, preview,
    queue::{self, Kind, Query, Queue, Task},
};
use crate::{Host, Set, Value, World, hours, micros};
use anyhow::{Result, ensure};

const STALE_US: i64 = 900_000_000;
const NEVER: i64 = i64::MAX;

#[derive(Clone, Copy, Debug)]
pub(super) struct Clock {
    pub minimum_step: i64,
    notification_sleep: i64,
}

/// All entries are discarded on roster replacement. Defer reading the
/// timings until the original call site so invalid clocks fail at the same
/// step, including configurations that never perform an arrangement.
#[derive(Default)]
pub(super) struct Worker {
    clock: Option<Clock>,
    room_delay: Option<i64>,
    pub device_wake: Option<i64>,
}

fn safe_duration(value: &Value) -> Option<i64> {
    let n = value.as_f64()?;
    (n.fract() == 0. && (0.0..=9_007_199_254_740_991.0).contains(&n)).then_some(n as i64)
}

impl Clock {
    pub fn read(w: &World) -> Result<Option<Self>> {
        let clock = &w.config["mowerRunLoopClock"];
        if clock.is_null() {
            return Ok(None);
        }
        let step = safe_duration(&clock["minimumClockStepMicros"]).unwrap_or(0);
        let sleep = safe_duration(&clock["notificationSleepMicros"]);
        ensure!(step >= 1 && sleep.is_some(), "Invalid Mower outer clock");
        Ok(Some(Self {
            minimum_step: step,
            notification_sleep: sleep.unwrap(),
        }))
    }

    pub fn room_delay(w: &World) -> Result<i64> {
        let delay = &w.config["mowerDeviceTiming"]["roomReturnMicros"];
        if delay.is_null() {
            return Ok(0);
        }
        safe_duration(delay).ok_or_else(|| anyhow::anyhow!("Invalid Mower device clock"))
    }
}

pub fn initial_staffing_blocked(tasks: &[Task], now: i64) -> bool {
    tasks.iter().any(|task| {
        task.backup_shift_active
            || matches!(
                task.kind,
                Kind::ShiftOn | Kind::ShiftOff | Kind::SelfCorrection
            ) && !task.plan.is_empty()
                && task.time_micros <= now
    })
}

fn preserved(task: &Task, alpha: bool) -> bool {
    task.retains_execution()
        || matches!(
            task.kind,
            Kind::SkillUpgrade | Kind::SwapSupport | Kind::RefreshTime | Kind::SwitchProduct
        )
        || alpha
            && (task.kind == Kind::Fiammetta
                || task.strict_mood_limit
                || task.replacement_check.is_some()
                || !task.details.group_shift_expected.is_empty())
}

fn future_task(kind: Kind) -> bool {
    matches!(
        kind,
        Kind::RunOrder | Kind::Furniture | Kind::Depot | Kind::Clue | Kind::Workshop
    )
}

fn counted(task: &Task, adjust_orders: bool) -> bool {
    task.execution_failure.is_none() && (adjust_orders || !task.is_run_order())
}

fn recovery_micros(queue: &Queue, now: i64, alpha: bool, adjust_orders: bool) -> i64 {
    let mut next = NEVER;
    for task in queue
        .tasks
        .iter()
        .filter(|task| counted(task, adjust_orders))
    {
        if task.time_micros > now {
            next = next.min(task.time_micros);
        }
        if !preserved(task, alpha) {
            next = next.min(task.time_micros.saturating_add(STALE_US + 1));
        }
    }
    if next == NEVER {
        now + 1
    } else {
        next.max(now + 1)
    }
}

impl Scheduler {
    pub(super) fn run_clock(&mut self, w: &World) -> Result<Option<Clock>> {
        let Some(worker) = &mut self.worker else {
            return Clock::read(w);
        };
        if worker.clock.is_none() {
            worker.clock = Clock::read(w)?;
        }
        Ok(worker.clock)
    }

    pub(super) fn room_delay(&mut self, w: &World) -> Result<i64> {
        let Some(worker) = &mut self.worker else {
            return Clock::room_delay(w);
        };
        if let Some(delay) = worker.room_delay {
            return Ok(delay);
        }
        let delay = Clock::room_delay(w)?;
        worker.room_delay = Some(delay);
        Ok(delay)
    }

    pub(super) fn prepare_run_entry(&mut self, alpha: bool) -> bool {
        let now = self.data.now_micros;
        let before = micros(hours(now));
        let mut covered = false;
        let mut rebuild = false;
        for task in self
            .queue
            .tasks
            .iter()
            .filter(|task| counted(task, self.scheduling.adjust_for_run_orders))
        {
            covered |= task.time_micros < before || task.kind == Kind::SkillUpgrade;
            // The legacy variant can rebuild on stale preserved tasks. Alpha
            // retains their ownership without triggering a fresh run.
            if task.time_micros < now - STALE_US
                && !(if alpha {
                    preserved(task, true)
                } else {
                    task.retains_execution()
                })
            {
                rebuild = true;
                break;
            }
        }
        if rebuild {
            self.queue.tasks.retain(|task| {
                preserved(task, alpha) || alpha && task.time_micros > now && future_task(task.kind)
            });
        }
        if rebuild || !covered {
            self.queue.tasks.push(Task::new(Kind::NotSpecific, now));
        }
        rebuild
    }

    pub(super) fn roster_head(&self) -> Option<&Task> {
        self.queue.find(Query {
            ignore_run_orders: !self.scheduling.adjust_for_run_orders,
            ..Default::default()
        })
    }

    pub(super) fn has_pending(&self, time: f64) -> bool {
        self.queue
            .find(Query {
                time_micros: Some(micros(time)),
                ignore_run_orders: !self.scheduling.adjust_for_run_orders,
                ..Default::default()
            })
            .is_some()
    }

    pub(super) fn peek(&self) -> Option<&Task> {
        let first = self.queue.first_active()?;
        if first.kind == Kind::RefreshTime {
            queue::next_order_read_task(&self.queue, self.data.now_micros, &self.scheduling)
        } else {
            Some(first)
        }
    }

    pub(super) fn due(&self) -> bool {
        self.peek()
            .is_some_and(|task| task.time_micros <= self.data.now_micros)
    }

    fn has_due_dispatch(&self) -> bool {
        let now = self.data.now_micros;
        let mut refresh_due = false;
        for task in &self.queue.tasks {
            if task.execution_failure.is_none() && task.time_micros <= now {
                if task.kind != Kind::RefreshTime {
                    return true;
                }
                refresh_due = true;
            }
        }
        refresh_due
            && queue::order_read_priority_tasks(&self.queue.tasks, now, &self.scheduling, false)
                .is_empty()
    }

    fn preview_noop_decision_only(&self) -> bool {
        let now = self.data.now_micros;
        let mut found = false;
        for task in queue::order_read_dispatch_tasks(&self.queue.tasks, now, &self.scheduling) {
            if task.time_micros > now
                || !self.scheduling.adjust_for_run_orders && task.is_run_order()
            {
                continue;
            }
            if !matches!(
                task.kind,
                Kind::ShiftOn
                    | Kind::ShiftOff
                    | Kind::ExhaustOff
                    | Kind::SelfCorrection
                    | Kind::ReOrder
                    | Kind::FillDorm
                    | Kind::NotSpecific
            ) {
                return false;
            }
            found = true;
        }
        found
    }

    fn next_decision_micros(&mut self, w: &mut World, host: &mut Host) -> i64 {
        self.sync_pending_group_transitions();
        self.refresh_group_wait_names();
        let now = self.data.now_micros;
        let queued = recovery_micros(
            &self.queue,
            now,
            self.data.alpha,
            self.scheduling.adjust_for_run_orders,
        );
        let morale = host.next_morale_hours(w);
        let boundary = if morale.is_finite() {
            now.saturating_add(micros(morale).max(1))
        } else {
            NEVER
        };
        queued
            .min(boundary)
            .min(
                host.backup
                    .next_condition_wake_micros(&self.data)
                    .unwrap_or(NEVER),
            )
            .min(
                host.backup
                    .observation_wake_micros(self, w)
                    .unwrap_or(NEVER),
            )
    }

    pub(super) fn finish_clock(
        &mut self,
        w: &mut World,
        host: &mut Host,
        clock: Clock,
        skip_planning: bool,
        preview_noop: bool,
    ) {
        if self.error {
            self.prepare_run_entry(self.data.alpha);
        }
        let notification = !self.run_flags.collect_notification
            && !skip_planning
            && !self.has_pending(w.time + 1.0 / 60.0);
        if preview_noop && self.preview_noop_decision_only() {
            self.run_return = Some(RunReturn {
                wake_micros: self.next_decision_micros(w, host),
                finish_fallback: false,
            });
        } else if notification && clock.notification_sleep > 0 {
            self.run_return = Some(RunReturn {
                wake_micros: self.data.now_micros + clock.notification_sleep,
                finish_fallback: true,
            });
        } else {
            self.run_flags.collect_notification = true;
            self.queue
                .ensure_fallback(self.data.now_micros, self.scheduling.adjust_for_run_orders);
            if self.has_due_dispatch() {
                self.run_return = Some(RunReturn {
                    wake_micros: self.data.now_micros + clock.minimum_step,
                    finish_fallback: false,
                });
            }
        }
    }

    pub(super) fn sync_replacement_checks(&mut self, w: &mut World, host: &mut Host) -> Result<()> {
        if !self.data.alpha || self.in_flight() {
            return Ok(());
        }
        let next = if self.initial {
            self.queue
                .tasks
                .iter()
                .filter(|task| task.replacement_check.is_some() && task.execution_failure.is_none())
                .map(|task| task.time_micros)
                .min()
        } else {
            ordinary::sync_replacement_checks(self, w, host)?
        };
        if let (Some(next), Some(wait)) = (next, &mut self.run_return) {
            let now = self.data.now_micros;
            let wake = if next <= now {
                now + Clock::read(w)?.map_or(1, |clock| clock.minimum_step)
            } else {
                next
            };
            wait.wake_micros = wait.wake_micros.min(wake);
        }
        Ok(())
    }

    pub(super) fn admit_planning_wake(&mut self) -> bool {
        let now = self.data.now_micros;
        if self.in_flight()
            || self.run_return.is_some()
            || !self
                .planning_wake
                .as_ref()
                .is_some_and(|wake| wake.time_micros <= now)
        {
            return false;
        }
        let wake = self.planning_wake.take().unwrap();
        let mut merged: Set = self.planning_mood_refresh_names.drain(..).collect();
        merged.extend(wake.names);
        self.planning_mood_refresh_names = merged.into_iter().collect();
        let empty_due = self.queue.tasks.iter().any(|task| {
            task.kind == Kind::NotSpecific && task.plan.is_empty() && task.time_micros <= now
        });
        if !empty_due {
            self.queue.tasks.push(Task::new(Kind::NotSpecific, now));
        }
        self.queue.sort();
        !empty_due
    }

    /// Until the next worker settlement only the physical clock can move.
    /// A certified device wait has no suspended task to retry. Subtract the
    /// freshly rounded clock, even after a production split or a half tie.
    #[inline]
    pub(crate) fn next_action_internal(&mut self, w: &mut World, host: &mut Host) -> Result<f64> {
        if let Some(wake) = self.worker.as_ref().and_then(|worker| worker.device_wake)
            && self.config_revision == w.config_revision
        {
            let now = micros(w.time);
            self.data.now_micros = now;
            return Ok(hours((wake - now).max(0)));
        }
        self.planning_index.observe_layout(self.physical_revision);
        self.next_action_hours(w, host)
    }

    /// New physical observations may interrupt an outer sleep. A room or
    /// native service owns its whole interval until the scheduled observation.
    pub fn next_action_hours(&mut self, w: &mut World, host: &mut Host) -> Result<f64> {
        let now = micros(w.time);
        self.data.now_micros = now;
        if let Some(wake) = self.running_wake() {
            if self.try_resume_failed_tasks(w) {
                self.queue.sort();
            }
            return Ok(hours((wake - now).max(0)));
        }
        self.sync_pending_group_transitions();
        self.refresh_group_wait_names();
        self.resume_group_predecessors();
        self.sync_replacement_checks(w, host)?;
        if self.resume_preview_recovery(w, host)? {
            self.run_return = None;
        }
        if self.try_resume_failed_tasks(w) {
            self.run_return = None;
        }
        self.queue.sort();
        let running = self.run_return.map(|wait| wait.wake_micros);
        if running.is_none() && self.condition_wake_micros.is_none() {
            self.condition_wake_micros = host.backup.next_idle_condition_wake_micros(&self.data);
        }
        let observation = host.backup.observation_wake_micros(self, w);
        if let Some(wake) = observation {
            self.condition_wake_micros =
                Some(self.condition_wake_micros.unwrap_or(NEVER).min(wake));
        }
        let preview_due = if self.waiting_recovery.is_empty() {
            NEVER
        } else {
            preview::next_preview_recovery_observation(self)
        };
        if running.is_none()
            && !self.scheduling.adjust_for_run_orders
            && self
                .planning_wake
                .as_ref()
                .is_none_or(|wake| wake.time_micros > now + 1)
        {
            let rates = host.rates(w);
            queue::refresh_planning_wake(
                &mut self.planning_index,
                &mut self.planning_wake,
                w,
                &self.data,
                &rates.work,
            );
        }
        let dispatch = running.unwrap_or_else(|| {
            let queued = self.peek().map_or(NEVER, |task| task.time_micros);
            queued
                .min(
                    self.planning_wake
                        .as_ref()
                        .map_or(NEVER, |wake| wake.time_micros),
                )
                .min(self.condition_wake_micros.unwrap_or(NEVER))
        });
        let due = dispatch.min(observation.unwrap_or(NEVER)).min(preview_due);
        Ok(if due == NEVER {
            f64::INFINITY
        } else {
            hours((due - now).max(0))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_rebuild_respects_alpha_retention_and_future_tasks() {
        let mut s = Scheduler::default();
        s.data.now_micros = STALE_US + 1;
        let mut retained = Task::new(Kind::ShiftOn, 0);
        retained
            .details
            .group_shift_expected
            .insert("central_0".into(), "worker".into());
        s.queue.tasks = vec![retained, Task::new(Kind::Clue, STALE_US + 2)];
        s.prepare_run_entry(true);
        assert_eq!(s.queue.tasks.len(), 2);
        s.queue.tasks.push(Task::new(Kind::ShiftOff, 0));
        s.prepare_run_entry(true);
        let keys: Vec<_> = s.queue.tasks.iter().map(|task| task.kind).collect();
        assert_eq!(keys, [Kind::ShiftOn, Kind::Clue, Kind::NotSpecific]);
        assert_eq!(s.queue.tasks.last().unwrap().time_micros, STALE_US + 1);
    }

    #[test]
    fn stale_deadline_is_strict_and_ignores_virtual_orders() {
        let mut queue = Queue::default();
        queue.tasks.push(Task::new(Kind::RunOrder, 10));
        queue.tasks.push(Task::new(Kind::ShiftOff, 0));
        assert_eq!(recovery_micros(&queue, 1, true, false), STALE_US + 1);
        assert_eq!(recovery_micros(&queue, 1, true, true), 10);
        assert_eq!(
            recovery_micros(&queue, STALE_US + 2, true, false),
            STALE_US + 3
        );
    }

    #[test]
    fn planning_boundary_merges_observations_without_duplicate_wakes() {
        let mut s = Scheduler::default();
        s.data.now_micros = 10;
        s.queue.tasks.push(Task::new(Kind::NotSpecific, 9));
        s.planning_mood_refresh_names.push("a".to_owned());
        s.planning_wake = Some(queue::PlanningWake {
            time_micros: 10,
            names: vec!["a".to_owned(), "b".to_owned()],
        });
        assert!(!s.admit_planning_wake());
        assert_eq!(s.planning_mood_refresh_names, ["a", "b"]);
        assert_eq!(s.queue.tasks.len(), 1);
        assert!(s.planning_wake.is_none());
    }
}
