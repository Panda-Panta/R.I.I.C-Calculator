//! Group confirmation waits are gated by predecessor identity. An expired
//! task deadline alone cannot release a pending physical arrangement.
use super::{BackupContext, BackupResult, GroupWait, RuntimeError, Scheduler};
use crate::mower::{
    backup, correction,
    data::{self, Data},
    meta, preview,
    queue::{self, Kind, Task},
};
use crate::{Host, Map, Set, World};
use anyhow::Result;

fn group_predecessors(data: &Data, task: &mut Task, pending: &[Task]) -> Vec<u64> {
    if !data.alpha
        || matches!(task.kind, Kind::Fiammetta | Kind::ReleaseDorm)
        || task.plan.is_empty()
    {
        return Vec::new();
    }
    queue::prepare_group_execution_targets(data, task);
    if !pending
        .iter()
        .any(|t| t.id != task.id && !t.details.group_shift_expected.is_empty())
    {
        return Vec::new();
    }
    let mut transitions = task.details.group_shift_transitions.clone();
    transitions.extend(data::arrangement_group_transitions(data, &task.plan));
    queue::group_shift_predecessors(
        data,
        task,
        &task.plan,
        &transitions,
        pending,
        Some(&data.busy_resting_names),
        None,
    )
}

pub fn assert_group_predecessors(data: &Data, task: &mut Task, pending: &[Task]) -> Result<()> {
    let predecessors = group_predecessors(data, task, pending);
    if predecessors.is_empty() {
        Ok(())
    } else {
        Err(RuntimeError::Predecessor(predecessors).into())
    }
}

fn transition_names(task: &Task) -> impl Iterator<Item = &String> {
    task.plan
        .values()
        .flatten()
        .chain(task.details.group_shift_expected.values())
}

pub(super) fn merge_transitions(target: &mut Map<bool>, updates: &Map<bool>) {
    for (group, value) in updates {
        if let Some(previous) = target.get_mut(group) {
            *previous = *value;
        } else {
            target.insert(group.clone(), *value);
        }
    }
}

fn apply_transitions(data: &Data, transitions: &mut Map<bool>, task: &Task) {
    merge_transitions(transitions, &task.details.group_shift_transitions);
    if !task.plan.is_empty() {
        transitions.extend(data::arrangement_group_transitions(data, &task.plan));
    }
}

impl Scheduler {
    pub fn sync_pending_group_transitions(&mut self) {
        self.sync_transitions_with(self.active_task);
    }

    fn sync_transitions_with(&mut self, active: Option<u64>) {
        let mut transitions = std::mem::take(&mut self.data.pending_group_transitions);
        transitions.clear();
        let mut last = None;
        let mut current = None;
        for task in &self.queue.tasks {
            if active == Some(task.id) {
                current = Some(task);
            }
            if !task.details.group_shift_expected.is_empty() {
                apply_transitions(&self.data, &mut transitions, task);
                last = Some(task.id);
            }
        }
        if active != last
            && let Some(task) = current
        {
            apply_transitions(&self.data, &mut transitions, task);
        }
        self.data.pending_group_transitions = transitions;
    }

    pub(super) fn finish_transitions(&mut self, task: &Task) {
        self.sync_transitions_with(None);
        let mut transitions = std::mem::take(&mut self.data.pending_group_transitions);
        apply_transitions(&self.data, &mut transitions, task);
        self.data.pending_group_transitions = transitions;
    }

    pub(super) fn refresh_group_wait_names(&mut self) {
        if self.waiting_group_names.is_empty() && self.waiting_group_shifts.is_empty() {
            return;
        }
        let recovery_names: Set = self
            .waiting_recovery
            .iter()
            .flat_map(|wait| transition_names(&wait.task))
            .cloned()
            .collect();
        for name in &self.waiting_group_names {
            if !recovery_names.contains(name) {
                self.data.waiting_recovery_names.shift_remove(name);
            }
        }
        self.waiting_group_names = self
            .waiting_group_shifts
            .iter()
            .flat_map(|wait| transition_names(&wait.task))
            .filter(|name| self.data.operators.contains_key(*name))
            .cloned()
            .collect();
        self.data
            .waiting_recovery_names
            .extend(self.waiting_group_names.iter().cloned());
    }

    pub(super) fn park_group_predecessors(&mut self, task: &Task, predecessors: Vec<u64>) {
        self.queue.tasks.retain(|candidate| candidate.id != task.id);
        if let Some(wait) = self
            .waiting_group_shifts
            .iter_mut()
            .find(|wait| wait.task.id == task.id)
        {
            wait.predecessors = predecessors;
            wait.task.clone_from(task);
        } else {
            self.waiting_group_shifts.push(GroupWait {
                task: task.clone(),
                predecessors,
            });
        }
        self.refresh_group_wait_names();
    }

    pub(super) fn resume_group_predecessors(&mut self) -> bool {
        if self.initial
            || self.in_flight()
            || self.waiting_group_shifts.is_empty() && self.waiting_group_names.is_empty()
        {
            return false;
        }
        let mut resumed = false;
        let mut i = 0;
        while i < self.waiting_group_shifts.len() {
            let wait = &mut self.waiting_group_shifts[i];
            if self.queue.tasks.iter().any(|t| {
                !t.details.group_shift_expected.is_empty() && wait.predecessors.contains(&t.id)
            }) {
                i += 1;
                continue;
            }
            correction::refresh_derived_correction(
                &mut self.data,
                &mut wait.task,
                &self.queue.tasks,
            );
            wait.predecessors = group_predecessors(&self.data, &mut wait.task, &self.queue.tasks);
            if !wait.predecessors.is_empty() {
                i += 1;
                continue;
            }
            let task = self.waiting_group_shifts.remove(i).task;
            if !self.queue.tasks.iter().any(|queued| queued.id == task.id) {
                self.queue.tasks.push(task);
            }
            resumed = true;
        }
        self.refresh_group_wait_names();
        if resumed {
            self.run_return = None;
            self.queue.sort();
        }
        resumed
    }

    pub(super) fn plan_metadata(&mut self, w: &World, host: &Host) -> Result<()> {
        let dependency = |data: &Data, retained: &Task, candidate: &Task, pending: &[Task]| {
            if !data.alpha {
                return Ok(false);
            }
            preview::verified_recovery_dependency_return(
                data, retained, candidate, pending, w, host,
            )
        };
        meta::plan_metadata(&mut self.data, &mut self.queue, Some(&dependency))
    }

    pub fn sync_group_requests(&mut self, w: &World, host: &Host) -> Result<bool> {
        if self.data.backup_group_tasks.is_empty() {
            return Ok(false);
        }
        let mut parked: Vec<Task> = self
            .waiting_recovery
            .iter()
            .map(|wait| wait.task.clone())
            .chain(
                self.waiting_group_shifts
                    .iter()
                    .map(|wait| wait.task.clone()),
            )
            .collect();
        backup::sync_group_tasks(
            &self.data,
            &mut self.queue,
            &mut self.backup_group_task_state.issued,
            &mut parked,
        )?;
        self.waiting_recovery
            .retain(|wait| parked.iter().any(|t| t.id == wait.task.id));
        self.waiting_group_shifts
            .retain(|wait| parked.iter().any(|t| t.id == wait.task.id));
        let held = backup::held_rest_groups(&self.data, false);
        let released = self
            .backup_group_task_state
            .held
            .iter()
            .any(|group| !held.contains(group));
        if released
            || self
                .queue
                .tasks
                .iter()
                .any(|task| task.details.waiting_forced_rest.is_some())
        {
            self.try_resume_failed_tasks(w);
        }
        if released {
            self.plan_metadata(w, host)?;
        }
        self.backup_group_task_state.held = held;
        Ok(true)
    }

    pub fn run_backup_phase(
        &mut self,
        w: &mut World,
        host: &mut Host,
        phase: &str,
        context: BackupContext,
    ) -> Result<BackupResult> {
        if host.backup.noop
            || self
                .active()
                .is_some_and(|task| task.kind == Kind::Fiammetta)
            || self.queue.tasks.iter().any(|task| {
                task.execution_failure.is_none()
                    && (task.backup_shift_active
                        || task.kind == Kind::Fiammetta && task.time_micros <= self.data.now_micros)
            })
        {
            return Ok(BackupResult::default());
        }
        let previous = self.config_revision;
        let result = host.backup.phase(self, w, phase, context)?;
        let reconfigured = previous != self.config_revision;
        if reconfigured || result.changed {
            host.invalidate();
        }
        if !result.generated.is_empty() {
            self.sync_pending_group_transitions();
            self.refresh_group_wait_names();
            for task in &result.generated {
                if !self.queue.tasks.iter().any(|queued| queued.id == task.id) {
                    self.queue.tasks.push(task.clone());
                }
            }
        }
        if reconfigured
            && self
                .queue
                .tasks
                .iter()
                .any(|task| matches!(task.kind, Kind::ShiftOn | Kind::ReleaseDorm))
        {
            self.plan_metadata(w, host)?;
        }
        Ok(result)
    }
}
