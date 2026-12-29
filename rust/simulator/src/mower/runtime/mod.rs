//! Headless infra_main driver. Each positive device delay is a scheduler
//! boundary. Resume the same operation after production and morale have advanced.
//!
//! Based on the TS adapter for ArkMowers/arknights-mower
//! c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
use super::{
    backup::GroupTaskState,
    data::{self, Data},
    preview::RecoveryWait,
    queue::{Kind, PlanningWake, Queue, SchedulingOptions, Task},
};
use crate::{Host, Map, Plan, Set, World, micros};
use anyhow::Result;
use std::{borrow::Cow, collections::VecDeque, fmt};

mod arrangement;
mod clock;
mod dispatch;
mod groups;
mod planning;
mod run;

pub use clock::initial_staffing_blocked;
pub use groups::assert_group_predecessors;

#[derive(Default, Debug, Clone, Copy)]
pub struct RunFlags {
    pub planned: bool,
    pub todo_task: bool,
    pub collect_notification: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct BackupContext {
    pub append_empty_task: bool,
    pub restore_on_deactivate: bool,
    pub custom_time_micros: Option<i64>,
}

impl Default for BackupContext {
    fn default() -> Self {
        Self {
            append_empty_task: true,
            restore_on_deactivate: false,
            custom_time_micros: None,
        }
    }
}

#[derive(Default, Debug)]
pub struct BackupResult {
    pub changed: bool,
    pub generated: Vec<Task>,
}

#[derive(Debug)]
pub enum RuntimeError {
    Preview(String),
    RoomDeferred(String, String),
    Recognize(String),
    ForcedRest(Vec<String>),
    Predecessor(Vec<u64>),
    Fatal(String),
}

impl fmt::Display for RuntimeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Preview(s) | Self::Recognize(s) | Self::Fatal(s) | Self::RoomDeferred(_, s) => {
                f.write_str(s)
            }
            Self::ForcedRest(groups) => write!(
                f,
                "副表要求整组强制下班，等待副表退出：{}",
                groups.join("、")
            ),
            Self::Predecessor(_) => f.write_str("等待前置换班任务实测确认"),
        }
    }
}

impl std::error::Error for RuntimeError {}

#[derive(Debug)]
pub struct GroupWait {
    pub task: Task,
    pub predecessors: Vec<u64>,
}

#[derive(Clone, Copy, Debug)]
pub struct RunReturn {
    pub wake_micros: i64,
    pub finish_fallback: bool,
}

struct Trace {
    time_micros: i64,
    kind: Kind,
    plan: Plan,
    metadata: String,
}

#[derive(Default)]
pub struct Scheduler {
    pub data: Data,
    pub queue: Queue,
    pub initial: bool,
    pub first_init: bool,
    pub error: bool,
    pub active_task: Option<u64>,
    pub startup_run_order_check_pending: bool,
    pub startup_mood_observations: Map<String>,
    pub initial_staffing_pending: bool,
    pub last_arranged_room: String,
    pub arrangement_order_read_done: bool,
    pub base_run_aborted: bool,
    pub last_train_mood_read_micros: Option<i64>,
    pub last_wake_micros: Option<i64>,
    pub last_todo_micros: Option<i64>,
    pub last_clue_micros: Option<i64>,
    pub clue_tap_at_micros: Option<i64>,
    pub party_time_micros: Option<i64>,
    pub drone_time_micros: Option<i64>,
    pub reload_time_micros: Option<i64>,
    pub condition_wake_micros: Option<i64>,
    pub run_flags: RunFlags,
    pub run_return: Option<RunReturn>,
    pub waiting_recovery: Vec<RecoveryWait>,
    pub waiting_group_shifts: Vec<GroupWait>,
    pub waiting_group_names: Set,
    pub backup_group_task_state: GroupTaskState,
    pub planning_mood_refresh_names: Vec<String>,
    pub planning_index: crate::mower::queue::PlanningIndex,
    pub replacement_cache: super::ordinary::ReplacementCache,
    pub planning_wake: Option<PlanningWake>,
    pub scheduling: SchedulingOptions,
    pub config_revision: u64,
    pub observation_revision: u64,
    /// Incremented by physical room commits, including short-lived substitutions.
    pub physical_revision: u64,
    pub(crate) room_buffers: crate::mower::rooms::Buffers,
    /// Only the simulation worker owns the queue and configuration between
    /// calls. A public scheduler must observe independent edits on every call.
    worker: Option<clock::Worker>,
    /// Only one arrangement can be in flight. Preserve the registry and
    /// string capacities between snapshots, never the previous locations.
    arrangement_positions: Map<(String, i32)>,
    empty_correction: Option<planning::EmptyCorrection>,
    execution: Option<dispatch::Execution>,
    phase: Option<planning::Phase>,
    trace: VecDeque<Trace>,
    groups_ready: Option<u64>,
}

impl Scheduler {
    pub(crate) fn new_internal(w: &mut World, host: &mut Host) -> Result<Self> {
        let mut scheduler = Self::new(w, host)?;
        scheduler.data.index_roster();
        scheduler.worker = Some(clock::Worker::default());
        Ok(scheduler)
    }

    pub fn new(w: &mut World, host: &mut Host) -> Result<Self> {
        if host.production.is_some() && w.ui_scene.is_empty() {
            "INFRA_MAIN".clone_into(&mut w.ui_scene);
        }
        let mut data = data::make_scheduling_data(w, None);
        data.now_micros = micros(w.time);
        host.backup.init_data(&mut data);
        if w.recovery_order.sync(&data) {
            host.invalidate();
        }
        let mut queue = Queue::default();
        queue
            .tasks
            .push(Task::new(Kind::NotSpecific, data.now_micros));
        Ok(Self {
            data,
            queue,
            initial: true,
            first_init: true,
            startup_run_order_check_pending: true,
            scheduling: SchedulingOptions::from_world(w),
            config_revision: w.config_revision,
            ..Self::default()
        })
    }

    /// Activate only after the effective roster and the physical slots have
    /// changed. Retained tasks and in-flight restorations survive the swap.
    pub fn refresh_after_config(&mut self, w: &mut World) -> Result<()> {
        let mut next = data::make_scheduling_data(w, Some(&self.data));
        next.now_micros = micros(w.time);
        let paused = w.config["mowerMaintenanceRunOrderPaused"]
            .as_bool()
            .unwrap_or(false);
        let rooms = &next.run_order_rooms;
        let previous = &self.data.run_order_rooms;
        if paused || previous.iter().any(|room| !rooms.contains(room)) {
            self.queue.tasks.retain(|task| {
                !task.is_run_order()
                    || !paused
                        && (!previous.contains(&task.metadata) || rooms.contains(&task.metadata))
                    || self.active_task == Some(task.id)
                    || task.backup_shift_active
                    || task.arrangement_started
                    || task.retains_execution()
                    || !task.plan.is_empty()
            });
        }
        if w.config["mowerServices"]["enableParty"] == false {
            self.party_time_micros = None;
            self.queue
                .tasks
                .retain(|task| !matches!(task.kind, Kind::Clue | Kind::ClueParty));
        }
        w.recovery_order.sync(&next);
        self.data = next;
        self.scheduling = SchedulingOptions::from_world(w);
        self.config_revision = w.config_revision;
        if let Some(worker) = &mut self.worker {
            *worker = clock::Worker::default();
        }
        self.observation_revision += 1;
        self.empty_correction = None;
        self.replacement_cache = Default::default();
        self.groups_ready = None;
        self.first_init = false;
        self.sync_pending_group_transitions();
        self.refresh_group_wait_names();
        Ok(())
    }

    pub fn in_flight(&self) -> bool {
        self.execution.is_some() || self.phase.is_some()
    }

    pub fn update_task(&mut self, task: &Task) {
        if let Some(queued) = self.queue.tasks.iter_mut().find(|q| q.id == task.id) {
            queued.clone_from(task);
        }
    }

    pub fn reservation_tasks(&self, exclude: Option<u64>) -> Cow<'_, [Task]> {
        if self.waiting_group_shifts.is_empty() && self.waiting_recovery.is_empty() {
            // Queue identity is unique. Excluding either endpoint preserves a
            // contiguous slice, which covers the active head in most runs.
            let tasks = self.queue.tasks.as_slice();
            match exclude.and_then(|id| tasks.iter().position(|task| task.id == id)) {
                None => return Cow::Borrowed(tasks),
                Some(0) => return Cow::Borrowed(&tasks[1..]),
                Some(i) if i + 1 == tasks.len() => return Cow::Borrowed(&tasks[..i]),
                _ => {}
            }
        }
        let mut tasks: Vec<Task> = Vec::with_capacity(self.queue.tasks.len());
        for task in self
            .queue
            .tasks
            .iter()
            .chain(self.waiting_group_shifts.iter().map(|wait| &wait.task))
            .chain(self.waiting_recovery.iter().map(|wait| &wait.task))
        {
            if exclude != Some(task.id) && !tasks.iter().any(|other| other.id == task.id) {
                tasks.push(task.clone());
            }
        }
        Cow::Owned(tasks)
    }

    pub fn skip_run_flags(&mut self) {
        self.run_flags = RunFlags {
            planned: true,
            todo_task: true,
            collect_notification: true,
        };
    }

    pub fn try_resume_failed_tasks(&mut self, w: &World) -> bool {
        super::queue::has_failed_tasks(&self.queue.tasks)
            && super::queue::resume_failed_tasks(w, &mut self.data, &mut self.queue)
    }

    fn active(&self) -> Option<&Task> {
        self.active_task
            .and_then(|id| self.queue.tasks.iter().find(|task| task.id == id))
    }
}

#[cfg(test)]
mod tests;
