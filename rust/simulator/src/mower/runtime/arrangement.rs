//! Sequential physical arrangements. Rooms already acknowledged disappear from
//! the pending plan. Keep the original intent and initial positions for group
//! transitions and the final observed shift events.
use super::{BackupContext, Scheduler, assert_group_predecessors};
use crate::mower::{
    data::{self, Data, Op},
    io::Job,
    meta,
    queue::{self, Kind, Task},
    rooms,
};
use crate::{Host, Map, Plan, World};
use anyhow::{Result, ensure};
use serde_json::json;

pub(super) struct Arrangement {
    intent: Plan,
    fixed_groups: Option<(u64, Map<bool>)>,
    sequence: Vec<String>,
    index: usize,
    get_time: bool,
    before_work: bool,
    before_dorm: bool,
    restoration: Plan,
    retry: Option<usize>,
    back: bool,
    tail: Option<Job>,
}

impl Arrangement {
    /// A backup activation or a native order tail can inspect complete tasks.
    /// Only use a temporary queue header for a room with no such callbacks.
    pub(super) fn can_borrow_room_task(&self, task: &Task, s: &Scheduler, host: &Host) -> bool {
        if self.tail.is_some()
            || task.execution_failure.is_some()
            || task.replacement_check.is_some()
        {
            return false;
        }
        if let Some(room) = self.sequence.get(self.index) {
            let entered = if room.starts_with("dormitory_") {
                self.before_dorm
            } else {
                self.before_work
            };
            return task.plan.contains_key(room)
                && (entered
                    || host.backup.noop
                    || task.backup_shift_active
                    || task.kind == Kind::Fiammetta);
        }
        // On the final return, the order reader can only inspect the active
        // task's full plan when a failure might resume or a refresh can run.
        // Still execute the reader. Missing rooms and due reads keep a full
        // queue entry until they have completed.
        if !self.back
            || !task.plan.is_empty()
            || task.kind == Kind::Fiammetta
            || host.production.is_none()
            || s.data.run_order_rooms.is_empty()
        {
            return true;
        }
        s.queue.tasks.iter().all(|t| {
            t.execution_failure.is_none()
                && (t.kind != Kind::RefreshTime || t.time_micros > s.data.now_micros)
        }) && s.data.run_order_rooms.iter().all(|room| {
            s.queue
                .tasks
                .iter()
                .any(|t| t.is_run_order() && (t.metadata == *room || t.plan.contains_key(room)))
        })
    }
}

pub(super) enum Outcome {
    Wait(i64),
    Complete(bool),
}

fn room_sequence(plan: &Plan) -> Vec<String> {
    let mut rooms: Vec<_> = plan.keys().cloned().collect();
    rooms.sort_by_key(|room| {
        let dorm = room.starts_with("dormitory_");
        let order = if dorm {
            room.split('_')
                .nth(1)
                .and_then(|n| n.parse::<u32>().ok())
                .unwrap_or(0)
        } else {
            0
        };
        (dorm, order)
    });
    rooms
}

fn record_dorm_groups(data: &Data, task: &mut Task, intent: &Plan) {
    if !data.alpha
        || task.details.idle_dorm_shift_groups.is_some()
        || !matches!(
            task.kind,
            Kind::ShiftOff | Kind::ExhaustOff | Kind::SelfCorrection | Kind::ReOrder
        )
    {
        return;
    }
    let mut groups = Plan::default();
    for (room, row) in intent {
        if !room.starts_with("dorm") {
            continue;
        }
        for name in row {
            if let Some(op) = data.operators.get(name)
                && op.is_high()
                && !op.group.is_empty()
                && !op.room.starts_with("dorm")
                && !op.workaholic
                && !op.is_resting()
            {
                groups
                    .entry(op.group.clone())
                    .or_default()
                    .push(name.clone());
            }
        }
    }
    groups.retain(|_, members| members.len() >= 2);
    task.details.idle_dorm_shift_groups = Some(groups);
}

/// Idle operators may be registered during the next read. Refresh the
/// existing rows only while the selected registrations match in order.
fn capture_positions<'a>(
    positions: &mut Map<(String, i32)>,
    operators: impl ExactSizeIterator<Item = &'a Op> + Clone,
) {
    if positions.len() != operators.len()
        || !positions.keys().eq(operators.clone().map(|op| &op.name))
    {
        positions.clear();
        positions.extend(
            operators.map(|op| (op.name.clone(), (op.current_room.clone(), op.current_index))),
        );
    } else {
        for ((room, index), op) in positions.values_mut().zip(operators) {
            room.clone_from(&op.current_room);
            *index = op.current_index;
        }
    }
}

impl Scheduler {
    fn read_release_moods(
        &mut self,
        w: &mut World,
        host: &mut Host,
        task: &mut Task,
    ) -> Result<bool> {
        let mut visits = Map::<Vec<usize>>::default();
        for name in meta::mandatory_release_names(&mut self.data, task) {
            if let Some((_, bed)) = self.data.get_dorm_by_name_mut(&name) {
                bed.time_micros = None;
            }
            if let Some(op) = self.data.operators.get(&name) {
                visits
                    .entry(op.current_room.clone())
                    .or_default()
                    .push(op.current_index as usize);
            }
        }
        for (room, indexes) in visits {
            rooms::observe_room(self, w, host, &room, Some(task), &indexes)?;
        }
        meta::prepare_release(&mut self.data, &mut self.queue, task, &self.scheduling)
    }

    fn confirm_arrangement(&mut self, w: &World, task: &mut Task) -> bool {
        if !self.data.alpha
            || self.groups_ready == Some(self.config_revision)
                && task.details.group_shift_expected.is_empty()
                && task.details.group_shift_transitions.is_empty()
        {
            // Empty commits initialize a static roster once. A shared operator
            // or any group target still requires the complete confirmation.
            return true;
        }
        queue::prepare_group_execution_targets(&self.data, task);
        let confirmation = queue::complete_group_confirmation(&mut self.data, task);
        if !confirmation.complete {
            let missing: Vec<_> = confirmation.missing.keys().cloned().collect();
            queue::retain_failed_task(
                w,
                &self.data,
                &self.queue.tasks,
                task,
                "换班实测驻员与目标不一致",
                Some(&missing),
            );
            self.error = false;
        }
        confirmation.complete
    }

    pub(super) fn consume_and_check_return(
        &mut self,
        w: &mut World,
        host: &mut Host,
        task: &Task,
    ) -> Result<()> {
        self.queue.consume(task.id);
        if task.kind != Kind::Fiammetta
            && self
                .roster_head()
                .is_some_and(|next| next.kind == Kind::ShiftOn)
        {
            self.run_backup_phase(w, host, "AFTER_PLANNING", BackupContext::default())?;
        }
        Ok(())
    }

    fn enter_room_phase(
        &mut self,
        w: &mut World,
        host: &mut Host,
        task: &mut Task,
        dorm: bool,
    ) -> Result<bool> {
        if task.backup_shift_active || task.kind == Kind::Fiammetta {
            return Ok(false);
        }
        let phase = if dorm { "BEFORE_DORM" } else { "BEFORE_WORK" };
        let result = self.run_backup_phase(
            w,
            host,
            phase,
            BackupContext {
                append_empty_task: false,
                restore_on_deactivate: true,
                custom_time_micros: Some(task.time_micros - 1),
            },
        )?;
        if !result.changed {
            return Ok(false);
        }
        let generated = result.generated;
        let anchor = self
            .queue
            .tasks
            .iter()
            .filter(|queued| {
                !generated.iter().any(|new| new.id == queued.id)
                    && (self.scheduling.adjust_for_run_orders || !queued.is_run_order())
            })
            .map(|t| t.time_micros)
            .min()
            .unwrap_or(task.time_micros);
        for (offset, new) in generated.iter().rev().enumerate() {
            if let Some(queued) = self.queue.tasks.iter_mut().find(|t| t.id == new.id) {
                queued.time_micros = anchor - offset as i64 - 1;
            }
        }
        for new in &generated {
            for (room, row) in &new.plan {
                if dorm {
                    if room.starts_with("dormitory_") {
                        task.plan.shift_remove(room);
                    }
                } else if let Some(pending) = task.plan.get_mut(room) {
                    for (slot, name) in pending.iter_mut().zip(row) {
                        if name != "Current" {
                            "Current".clone_into(slot);
                        }
                    }
                }
            }
        }
        if !dorm {
            task.plan
                .retain(|_, row| row.iter().any(|name| name != "Current"));
        }
        if task.plan.is_empty() {
            self.queue.consume(task.id);
        } else {
            self.update_task(task);
        }
        Ok(true)
    }

    fn finish_arrangement(
        &mut self,
        w: &mut World,
        host: &mut Host,
        task: &mut Task,
        state: &mut Arrangement,
    ) -> Result<bool> {
        if state.restoration.len() > 1 {
            let time = self
                .roster_head()
                .map_or(task.time_micros, |t| t.time_micros);
            let mut followup = Task::new(Kind::Fiammetta, time);
            followup.plan = std::mem::take(&mut state.restoration);
            self.queue.tasks.push(followup);
            self.skip_run_flags();
        }
        task.backup_shift_active = false;
        if !self.confirm_arrangement(w, task) {
            return Ok(false);
        }
        if state.get_time {
            self.update_task(task);
            let result =
                self.run_backup_phase(w, host, "BEFORE_PLANNING", BackupContext::default())?;
            if !result.changed {
                self.plan_metadata(w, host)?;
            } else if !self.data.alpha && !result.generated.is_empty() {
                let existing: Vec<_> = self.queue.tasks.iter().map(|task| task.id).collect();
                rooms::read_agent_mood(self, w, host)?;
                self.correction(true, Some(task), false);
                let anchor = result
                    .generated
                    .iter()
                    .map(|task| task.time_micros)
                    .min()
                    .unwrap();
                for (i, correction) in self
                    .queue
                    .tasks
                    .iter_mut()
                    .filter(|item| {
                        item.kind == Kind::SelfCorrection && !existing.contains(&item.id)
                    })
                    .enumerate()
                {
                    correction.time_micros = anchor - i as i64 - 1;
                }
            }
        }
        self.consume_and_check_return(w, host, task)?;
        Ok(true)
    }

    fn record_support(&mut self, task: &mut Task) {
        if !self.data.alpha {
            return;
        }
        meta::record_urgent_support(
            &self.data,
            task,
            &mut self.queue.tasks,
            &self.arrangement_positions,
        );
        meta::record_urgent_recovery(&mut self.data, task, &self.queue.tasks);
        if !self.data.urgent_recovery_supporters.is_empty() {
            meta::reconcile_urgent_recovery(&mut self.data);
        }
    }

    fn record_shift_events(&mut self, w: &mut World, task: &Task, state: &Arrangement) {
        let mut off = Vec::new();
        let mut on = Vec::new();
        if self.data.alpha {
            let mut observe = |i: usize, op: &Op| {
                if !op.is_high() || op.room.starts_with("dorm") {
                    return;
                }
                let Some((room, index)) = self
                    .arrangement_positions
                    .get_index(i)
                    .filter(|(name, _)| **name == op.name)
                    .map(|(_, position)| position)
                    .or_else(|| self.arrangement_positions.get(&op.name))
                else {
                    return;
                };
                if !room.is_empty() && !room.starts_with("dorm") && op.is_resting() {
                    off.push(op.name.clone());
                }
                if (*room != op.room || *index != op.index)
                    && op.current_room == op.room
                    && op.current_index == op.index
                {
                    on.push(op.name.clone());
                }
            };
            if let Some(ids) = self.data.primary_ids() {
                for &i in ids {
                    observe(i, &self.data.operators[i]);
                }
            } else {
                for (i, op) in self.data.operators.values().enumerate() {
                    observe(i, op);
                }
            }
        } else if task.kind == Kind::ShiftOff {
            for op in self.data.operators.values() {
                if op.is_high()
                    && !op.room.starts_with("dorm")
                    && state.intent.get(&op.room).is_some_and(|row| {
                        row.get(op.index as usize)
                            .is_none_or(|name| name != "Current" && name != &op.name)
                    })
                {
                    off.push(op.name.clone());
                }
            }
        } else if matches!(task.kind, Kind::ShiftOn | Kind::SelfCorrection) {
            for name in state.intent.values().flatten() {
                if let Some(op) = self
                    .data
                    .operators
                    .get(name)
                    .filter(|op| op.is_high() && !op.room.starts_with("dorm"))
                {
                    on.push(name.clone());
                    if op.current_room == op.room && op.current_index == op.index {
                        self.data
                            .recent_shift_on_by_rest_unit
                            .insert(meta::rest_unit_key(op), self.data.now_micros);
                    }
                }
            }
        }
        if !off.is_empty() {
            w.events
                .push(json!({"time":w.time,"type":"shift-off","operators":off}));
        }
        if !on.is_empty() {
            let mut event = json!({"time":w.time,"type":"shift-on","operators":on});
            if task.kind == Kind::SelfCorrection {
                event["reason"] = json!("position-correction");
            }
            w.events.push(event);
        }
    }

    pub(super) fn start_arrangement(
        &mut self,
        w: &mut World,
        host: &mut Host,
        task: &mut Task,
    ) -> Result<Arrangement> {
        ensure!(
            task.kind != Kind::RunOrder,
            "理想跑单任务仅用于唤醒，不支持实体换人"
        );
        if self.data.alpha {
            assert_group_predecessors(&self.data, task, &self.queue.tasks)?;
            let steps = data::arrangement_group_transitions(&self.data, &task.plan);
            if !steps.is_empty()
                && !steps.iter().all(|(name, step)| {
                    task.details.group_shift_transitions.get(name) == Some(step)
                })
            {
                if task.details.group_shift_transitions.is_empty() {
                    task.details.group_shift_transitions = steps;
                } else {
                    task.details.group_shift_transitions.extend(steps);
                }
            }
            queue::remember_group_targets(&self.data, task);
        }
        // A predecessor check can refresh group targets. Keep this exact
        // intent even if later room reads adjust the pending plan.
        let intent = task.plan.clone();
        // A fixed roster needs only home positions for shift events. A
        // backup may promote an idle operator, and urgent support records
        // the previous cover at every vacated slot. Keep all rows for both.
        if self.data.alpha
            && host.backup.noop
            && !task.exhaust_support
            && let Some(ids) = self.data.primary_ids()
        {
            capture_positions(
                &mut self.arrangement_positions,
                ids.iter().map(|&i| &self.data.operators[i]),
            );
        } else {
            capture_positions(
                &mut self.arrangement_positions,
                self.data.operators.values(),
            );
        }
        // A roster without shared bindings resolves the same original rows
        // identically across room confirmations. Active task overrides remain
        // live. A backup roster replacement invalidates the cached bindings.
        let fixed_groups = (self.groups_ready == Some(self.config_revision)).then(|| {
            (
                self.config_revision,
                data::arrangement_group_transitions(&self.data, &intent),
            )
        });
        self.apply_intent(task, &intent, fixed_groups.as_ref());
        record_dorm_groups(&self.data, task, &intent);
        let empty = task.plan.is_empty() && !task.backup_shift_active;
        let protected = task.backup_shift_active || queue::protected_shift(task);
        task.backup_shift_active |= protected;
        let mut get_time = !empty
            && (task.kind == Kind::ShiftOff
                || protected
                    && (self.data.alpha
                        || task.plan.keys().any(|room| room.starts_with("dormitory_")))
                || self.data.alpha
                    && matches!(
                        task.kind,
                        Kind::SelfCorrection | Kind::ReOrder | Kind::FillDorm | Kind::NotSpecific
                    ));
        if !empty && task.kind == Kind::ReleaseDorm {
            self.update_task(task);
            get_time = self.read_release_moods(w, host, task)?;
            self.update_task(task);
        } else if !host.backup.noop && !task.backup_shift_active {
            self.update_task(task);
        } else if let Some(queued) = self.queue.tasks.iter_mut().find(|q| q.id == task.id) {
            // No activation can see the staged plan. Room callbacks receive
            // the full task directly and only inspect scheduling on the queue.
            queued.backup_shift_active = task.backup_shift_active;
        }
        Ok(Arrangement {
            intent,
            fixed_groups,
            sequence: room_sequence(&task.plan),
            index: 0,
            get_time,
            before_work: false,
            before_dorm: false,
            restoration: Plan::default(),
            retry: None,
            back: false,
            tail: None,
        })
    }

    fn apply_intent(&mut self, task: &Task, intent: &Plan, fixed: Option<&(u64, Map<bool>)>) {
        let mut transitions = if let Some((revision, groups)) = fixed
            && *revision == self.config_revision
            && self.groups_ready == Some(*revision)
        {
            if groups.iter().eq(self.data.pending_group_transitions.iter())
                && task
                    .details
                    .group_shift_transitions
                    .iter()
                    .all(|(group, value)| groups.get(group) == Some(value))
            {
                return;
            }
            groups.clone()
        } else {
            data::arrangement_group_transitions(&self.data, intent)
        };
        super::groups::merge_transitions(&mut transitions, &task.details.group_shift_transitions);
        self.data.pending_group_transitions = transitions;
    }

    pub(super) fn advance_arrangement(
        &mut self,
        w: &mut World,
        host: &mut Host,
        task: &mut Task,
        state: &mut Arrangement,
        resuming: bool,
    ) -> Result<Outcome> {
        if resuming {
            self.apply_intent(task, &state.intent, state.fixed_groups.as_ref());
        }
        loop {
            if state.back {
                state.back = false;
                if !w.ui_scene.is_empty() {
                    "INFRA_MAIN".clone_into(&mut w.ui_scene);
                }
                if state.retry.is_none()
                    && task.plan.is_empty()
                    && task.kind != Kind::Fiammetta
                    && host.production.is_some()
                {
                    self.arrangement_order_read_done = true;
                    state.tail = Some(Job::order_tail(&self.last_arranged_room));
                }
            }
            if let Some(job) = &mut state.tail {
                if let Some(delay) = job.step(self, w, host)? {
                    self.record_support(task);
                    return Ok(Outcome::Wait(delay));
                }
                state.tail = None;
            }
            let Some(room) = state.sequence.get(state.index) else {
                let success = self.finish_arrangement(w, host, task, state)?;
                return Ok(self.end_arrangement(w, task, state, success));
            };
            if state.retry.is_none() {
                let dorm = room.starts_with("dormitory_");
                let before = if dorm {
                    &mut state.before_dorm
                } else {
                    &mut state.before_work
                };
                if !*before {
                    *before = true;
                    if self.enter_room_phase(w, host, task, dorm)? {
                        return Ok(self.end_arrangement(w, task, state, false));
                    }
                }
                if !task.plan.contains_key(room) {
                    state.index += 1;
                    continue;
                }
                if self.data.alpha
                    && queue::defer_alpha_dorm(
                        task,
                        &mut self.queue.tasks,
                        room,
                        self.data.now_micros,
                        &self.scheduling,
                    )
                {
                    return Ok(self.end_arrangement(w, task, state, false));
                }
                if !task.arrangement_started {
                    task.arrangement_started = true;
                    if let Some(queued) = self.queue.tasks.iter_mut().find(|q| q.id == task.id) {
                        queued.arrangement_started = true;
                    }
                }
            }
            let completed = rooms::arrange_room_steps(
                self,
                w,
                host,
                room,
                state.get_time,
                task,
                &mut state.restoration,
                &mut state.retry,
            )?;
            if completed {
                if task.details.arrangement_retry_room.as_ref() == Some(room) {
                    task.details.arrangement_retry_room = None;
                    task.details.arrangement_retry_count = None;
                }
                // The final room can relinquish its snapshot directly. A
                // pending intent or a trace may still hold the original rows.
                if task.plan.len() == 1 && task.plan.contains_key(room) {
                    task.plan = Plan::default();
                } else {
                    task.plan.shift_remove(room);
                }
                if !task.details.dorm_recovery_restore.is_empty() {
                    task.details.dorm_recovery_restore.retain(|r| r != room);
                }
                state.index += 1;
                state.retry = None;
            }
            state.back = true;
            self.record_support(task);
            let delay = self.room_delay(w)?;
            if delay > 0 {
                // The dispatcher moves the live task into the queue on suspension.
                return Ok(Outcome::Wait(delay));
            }
            self.update_task(task);
        }
    }

    fn end_arrangement(
        &mut self,
        w: &mut World,
        task: &mut Task,
        state: &Arrangement,
        success: bool,
    ) -> Outcome {
        self.record_support(task);
        self.update_task(task);
        self.finish_transitions(task);
        if success {
            self.record_support(task);
            self.record_shift_events(w, task, state);
        }
        Outcome::Complete(!success || task.kind == Kind::ReOrder)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frozen_room_bindings_keep_live_overrides_and_expire_with_the_roster() {
        let mut s = Scheduler {
            groups_ready: Some(0),
            ..Default::default()
        };
        let original = (0, Map::from_iter([("A".to_owned(), false)]));
        let mut task = Task::new(Kind::ShiftOff, 0);
        let intent = Plan::default();
        s.apply_intent(&task, &intent, Some(&original));
        assert!(!s.data.pending_group_transitions["A"]);
        task.details
            .group_shift_transitions
            .insert("A".into(), true);
        s.apply_intent(&task, &intent, Some(&original));
        assert!(s.data.pending_group_transitions["A"]);
        task.details.group_shift_transitions.clear();
        s.apply_intent(&task, &intent, Some(&original));
        assert!(!s.data.pending_group_transitions["A"]);
        s.config_revision = 1;
        s.groups_ready = Some(1);
        s.apply_intent(&task, &intent, Some(&original));
        assert!(s.data.pending_group_transitions.is_empty());
    }

    #[test]
    fn terminal_wake_keeps_full_task_for_new_or_due_order_reads() {
        let (mut w, mut host, mut s) = super::super::tests::fixture();
        let mut active = Task::new(Kind::ShiftOff, 0);
        let mut arrangement = s.start_arrangement(&mut w, &mut host, &mut active).unwrap();
        arrangement.back = true;
        s.data.run_order_rooms.insert("A".into());
        assert!(!arrangement.can_borrow_room_task(&active, &s, &host));
        let mut read = Task::new(Kind::RefreshTime, 1);
        read.metadata = "A".into();
        s.queue.tasks.push(read);
        assert!(arrangement.can_borrow_room_task(&active, &s, &host));
        s.data.now_micros = 1;
        assert!(!arrangement.can_borrow_room_task(&active, &s, &host));
        s.queue.tasks.pop();
        let mut order = Task::new(Kind::RunOrder, 5);
        order.metadata = "A".into();
        s.queue.tasks.push(order);
        assert!(arrangement.can_borrow_room_task(&active, &s, &host));
    }

    #[test]
    fn finish_work_before_numeric_dorm_order() {
        let plan = [
            "dormitory_10",
            "room_2_1",
            "dormitory_2",
            "central",
            "room_1_1",
        ]
        .into_iter()
        .map(|room| (room.to_owned(), Vec::new()))
        .collect();
        assert_eq!(
            room_sequence(&plan),
            [
                "room_2_1",
                "central",
                "room_1_1",
                "dormitory_2",
                "dormitory_10"
            ]
        );
    }
}
