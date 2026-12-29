//! Startup reads and the post-arrangement read batch follow Mower alpha
//! f19abfa3 (MIT, Copyright 2021 Nano). Ideal orders have two wakes and no
//! physical runner. Their collection is owned by production and notifications.
use super::{MAIN, Step, enter_room};
use crate::{
    Host, World, micros,
    mower::{
        data::Data,
        queue::{self, Kind, Query, Task},
        rooms,
        runtime::{RuntimeError, Scheduler},
    },
};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::collections::VecDeque;

fn mood_signature(data: &Data, room: &str) -> String {
    let mut occupants: Vec<_> = data
        .operators
        .values()
        .filter(|op| op.current_room == room)
        .map(|op| (&op.name, op.current_index, op.time_stamp_micros))
        .collect();
    // The signature is compared locally; ordering must be independent of
    // operator registration order and include both seat and sample time.
    occupants.sort_unstable_by_key(|row| row.0);
    serde_json::to_string(&occupants).expect("operator names and integers serialize")
}

pub fn can_reuse_startup_mood(data: &Data, room: &str, signature: Option<&String>) -> bool {
    let Some(recorded) = signature else {
        return false;
    };
    *recorded == mood_signature(data, room)
        && data
            .operators
            .values()
            .filter(|op| op.current_room == room)
            .all(|op| {
                let age = micros(
                    if matches!(op.native_name.as_str(), "歌蕾蒂娅" | "见行者") {
                        0.5
                    } else {
                        2.5
                    },
                );
                !op.mood_is_prediction
                    && (0.0..=24.0).contains(&op.mood)
                    && op
                        .time_stamp_micros
                        .is_some_and(|at| at <= data.now_micros && at > data.now_micros - age)
            })
}

fn observe_startup(s: &mut Scheduler, w: &mut World, host: &mut Host, room: &str) -> Result<()> {
    let count = s.data.plan.get(room).map_or(5, Vec::len);
    let names = rooms::physical_room(w, room, count);
    if names.iter().filter(|name| !name.is_empty()).any(|name| {
        !w.morale
            .get(name)
            .is_some_and(|mood| (0.0..=24.0).contains(mood))
    }) {
        return Err(RuntimeError::Recognize(format!("启动读单未核实槽位心情：{room}")).into());
    }
    let indexes: Vec<_> = (0..names.len()).collect();
    rooms::observe_room(s, w, host, room, None, &indexes)?;
    for (index, name) in names.iter().enumerate() {
        if !name.is_empty()
            && !s.data.operators.get(name).is_some_and(|op| {
                !op.mood_is_prediction
                    && op.time_stamp_micros == Some(s.data.now_micros)
                    && op.current_room == room
                    && op.current_index == index as i32
            })
        {
            return Err(RuntimeError::Recognize(format!("启动读单未核实实际驻员：{room}")).into());
        }
    }
    s.startup_mood_observations
        .insert(room.into(), mood_signature(&s.data, room));
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TailResult {
    Noop,
    MutatedNoop,
    NeedsIo,
}

fn due_refresh(s: &Scheduler, task: &Task, now: i64) -> bool {
    task.kind == Kind::RefreshTime
        && task.execution_failure.is_none()
        && task.time_micros <= now
        && s.data.run_order_rooms.contains(&task.metadata)
}

fn blocked(s: &Scheduler, now: i64, startup: bool) -> bool {
    !queue::order_read_priority_tasks(&s.queue.tasks, now, &s.scheduling, startup).is_empty()
}

/// The order gate needs occupancy only. Match current_room's last registered
/// operator per slot, including a later empty name clearing an occupied slot.
fn dorms_ready_for_orders(data: &Data) -> bool {
    data.plan.iter().all(|(room, row)| {
        if !room.contains("dormitory") {
            return true;
        }
        if row.len() != 5 {
            return false;
        }
        let mut occupied = [false; 5];
        for op in data.operators.values() {
            let i = op.current_index as usize;
            if i < occupied.len() && op.current_room == *room {
                occupied[i] = !op.name.is_empty();
            }
        }
        occupied.into_iter().all(|slot| slot)
    })
}

/// Failed tasks may resume even if a priority task blocks every read.
pub fn try_run_order_tail_sync(s: &mut Scheduler, w: &World) -> TailResult {
    if s.data.run_order_rooms.is_empty() || !dorms_ready_for_orders(&s.data) {
        return TailResult::Noop;
    }
    let mut changed = s.try_resume_failed_tasks(w);
    let now = micros(w.time);
    for room in &s.data.run_order_rooms {
        if !s.queue.iter().any(|task| {
            task.is_run_order() && (task.metadata == *room || task.plan.contains_key(room))
        }) {
            let mut task = Task::new(Kind::RefreshTime, now);
            task.metadata.clone_from(room);
            s.queue.push(task);
            changed = true;
        }
    }
    if s.queue.iter().any(|task| due_refresh(s, task, now)) && !blocked(s, now, false) {
        TailResult::NeedsIo
    } else if changed {
        TailResult::MutatedNoop
    } else {
        TailResult::Noop
    }
}

#[derive(Debug, Clone)]
enum Mode {
    Startup,
    Tail(String),
    Refresh,
}

#[derive(Debug, Clone)]
struct Visit {
    room: String,
    refresh: Option<u64>,
}

#[derive(Debug, Clone)]
struct Returning {
    visit: Visit,
    // An ordinary failure retains its refresh; a successful ready order has
    // a deadline at or before the return time and consumes its refresh.
    deadline: Option<i64>,
}

#[derive(Debug, Clone)]
pub(super) struct Orders {
    mode: Mode,
    started: bool,
    observed_any: bool,
    visits: VecDeque<Visit>,
    returning: Option<Returning>,
    provisional: Vec<Task>,
    delay_minutes: f64,
}

impl Orders {
    fn new(mode: Mode) -> Self {
        Self {
            mode,
            started: false,
            observed_any: false,
            visits: VecDeque::new(),
            returning: None,
            provisional: Vec::new(),
            delay_minutes: 3.0,
        }
    }
    pub(super) fn startup() -> Self {
        Self::new(Mode::Startup)
    }
    pub(super) fn tail(last: &str) -> Self {
        Self::new(Mode::Tail(last.to_owned()))
    }
    pub(super) fn refresh(task: &Task) -> Self {
        let mut job = Self::new(Mode::Refresh);
        job.visits.push_back(Visit {
            room: task.metadata.clone(),
            refresh: Some(task.id),
        });
        job
    }

    fn begin(&mut self, s: &mut Scheduler, w: &mut World, host: &Host) -> bool {
        self.started = true;
        self.delay_minutes = s.scheduling.configured_delay_minutes.unwrap_or(3.0);
        match &self.mode {
            Mode::Startup => {
                if !std::mem::take(&mut s.startup_run_order_check_pending) {
                    return false;
                }
                if host.production.is_none() {
                    if !s.data.run_order_rooms.is_empty() {
                        w.diagnostic("mower-run-order-io-unavailable","Native run-order lifecycle observations are absent; full Mower parity is unavailable");
                    }
                    return false;
                }
                if s.queue.iter().any(|task| task.kind == Kind::RunOrder)
                    || w.config["mowerMaintenanceRunOrderPaused"] == true
                {
                    return false;
                }
                self.visits
                    .extend(s.data.run_order_rooms.iter().map(|room| Visit {
                        room: room.clone(),
                        refresh: None,
                    }));
            }
            Mode::Tail(last) => {
                if try_run_order_tail_sync(s, w) != TailResult::NeedsIo {
                    return false;
                }
                let now = micros(w.time);
                self.visits
                    .extend(
                        s.queue
                            .iter()
                            .filter(|task| due_refresh(s, task, now))
                            .map(|task| Visit {
                                room: task.metadata.clone(),
                                refresh: Some(task.id),
                            }),
                    );
                self.visits
                    .make_contiguous()
                    .sort_by_key(|visit| visit.room != *last);
            }
            Mode::Refresh => {}
        }
        true
    }

    fn finish(&mut self, s: &mut Scheduler, now: i64) {
        match self.mode {
            Mode::Startup => {
                let limit = now + micros((self.delay_minutes * 2.0).max(10.0) / 60.0);
                for task in self.provisional.drain(..) {
                    if task.time_micros <= limit
                        && !s
                            .queue
                            .iter()
                            .any(|t| t.kind == Kind::RunOrder && t.metadata == task.metadata)
                    {
                        s.queue.retain(|t| {
                            t.kind != Kind::RefreshTime
                                || t.metadata != task.metadata
                                || t.execution_failure.is_some()
                        });
                        s.queue.push(task);
                    }
                }
                s.queue.sort();
            }
            Mode::Tail(_) if self.observed_any => {
                let mut options = s.scheduling.clone();
                options.alpha = s.data.alpha;
                options.experimental = false;
                options.configured_delay_minutes = Some(self.delay_minutes);
                queue::schedule_tasks(&mut s.queue.tasks, now, &options);
            }
            _ => {}
        }
    }

    fn consume(&self, s: &mut Scheduler, visit: &Visit) {
        if let Some(id) = visit.refresh {
            s.queue.consume(id);
        }
        if matches!(self.mode, Mode::Refresh) {
            s.run_flags.todo_task = true;
            s.run_flags.collect_notification = true;
        }
    }

    fn returned(&mut self, s: &mut Scheduler, w: &mut World, returning: Returning) {
        MAIN.clone_into(&mut w.ui_scene);
        let Some(due) = returning.deadline else {
            return;
        };
        if due > micros(w.time) {
            let mut task = Task::new(Kind::RunOrder, due - micros(self.delay_minutes / 60.0));
            task.metadata.clone_from(&returning.visit.room);
            task.observed_order_due_micros = Some(due);
            if matches!(self.mode, Mode::Startup) {
                self.provisional.push(task);
            } else {
                s.queue.push(task);
            }
        }
        self.consume(s, &returning.visit);
    }

    fn read(s: &mut Scheduler, w: &mut World, host: &mut Host, visit: &Visit) -> Result<i64> {
        let room = &visit.room;
        ensure!(
            visit.refresh.is_none() || w.config["mowerSourcePlan"].get(room).is_some(),
            "Native run-order room is absent from the plan: {room}"
        );
        enter_room(w, room);
        if visit.refresh.is_none() {
            observe_startup(s, w, host, room)?;
        }
        let (prod, frame) = host.production_and_frame(w);
        let seconds = prod
            .context("Missing native production")?
            .native_remaining_seconds(room, frame)?;
        ensure!(
            seconds.is_finite() && seconds.abs() <= 9_007_199_254.740991,
            "Invalid Mower task time: {}",
            seconds / 3600.0
        );
        let due = micros(w.time) + micros(seconds / 3600.0);
        ensure!(
            due.unsigned_abs() <= 9_007_199_254_740_991,
            "Native absolute order deadline observation is required"
        );
        Ok(due)
    }

    fn failed(s: &mut Scheduler, w: &mut World, visit: &Visit, message: &str) {
        let room = &visit.room;
        let code = if let Some(id) = visit.refresh {
            let mut task = s
                .queue
                .iter()
                .find(|t| t.id == id)
                .cloned()
                .unwrap_or_else(|| {
                    let mut task = Task::new(Kind::RefreshTime, s.data.now_micros);
                    task.id = id;
                    task.metadata.clone_from(room);
                    s.queue.push(task.clone());
                    task
                });
            queue::retain_failed_task(
                w,
                &s.data,
                &s.queue.tasks,
                &mut task,
                message,
                Some(std::slice::from_ref(room)),
            );
            s.update_task(&task);
            "mower-order-read-failed"
        } else {
            "mower-startup-order-read-failed"
        };
        w.diagnostics
            .push(json!({"code":code,"message":format!("{room}: {message}")}));
    }

    pub(super) fn step(&mut self, s: &mut Scheduler, w: &mut World, host: &mut Host) -> Step {
        if !self.started && !self.begin(s, w, host) {
            return Ok(None);
        }
        if let Some(returning) = self.returning.take() {
            self.returned(s, w, returning);
        }
        let now = micros(w.time);
        while let Some(visit) = self.visits.pop_front() {
            let room = &visit.room;
            match self.mode {
                Mode::Startup => {
                    if blocked(s, now, true) {
                        break;
                    }
                    if s.queue.iter().any(|task| {
                        task.kind == Kind::RefreshTime
                            && task.metadata == *room
                            && task.execution_failure.is_some()
                    }) {
                        continue;
                    }
                }
                Mode::Tail(_) => {
                    if self.observed_any {
                        let mut options = s.scheduling.clone();
                        options.alpha = s.data.alpha;
                        queue::protect_read_priorities(&mut s.queue, now, &options);
                    }
                    if blocked(s, now, false) {
                        break;
                    }
                    self.observed_any = true;
                }
                Mode::Refresh => {}
            }
            if visit.refresh.is_some()
                && s.queue
                    .find(Query {
                        kind: Some(Kind::RunOrder),
                        metadata: room,
                        ..Query::default()
                    })
                    .is_some()
            {
                self.consume(s, &visit);
                continue;
            }
            let deadline = match Self::read(s, w, host, &visit) {
                Ok(due) => Some(due),
                Err(error)
                    if matches!(
                        error.downcast_ref::<RuntimeError>(),
                        Some(RuntimeError::Fatal(_))
                    ) =>
                {
                    return Err(error);
                }
                Err(error) => {
                    Self::failed(s, w, &visit, &error.to_string());
                    None
                }
            };
            let returning = Returning { visit, deadline };
            let delay = w.config["mowerDeviceTiming"]["roomReturnMicros"]
                .as_f64()
                .unwrap_or_default();
            ensure!(
                delay.fract() == 0. && (0.0..=9_007_199_254_740_991.0).contains(&delay),
                "Invalid native scheduling I/O duration"
            );
            let delay = delay as i64;
            if delay > 0 {
                self.returning = Some(returning);
                return Ok(Some(delay));
            }
            self.returned(s, w, returning);
        }
        self.finish(s, now);
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mower::{data::Op, queue::ExecutionFailure};

    fn visit(room: &str, deadline: i64) -> Returning {
        Returning {
            visit: Visit {
                room: room.into(),
                refresh: None,
            },
            deadline: Some(deadline),
        }
    }

    #[test]
    fn startup_buffers_until_all_visits_then_keeps_only_imminent_wakes() {
        let mut s = Scheduler::default();
        let mut w = World::default();
        let mut job = Orders::startup();
        let refresh = Task {
            kind: Kind::RefreshTime,
            metadata: "A".into(),
            ..Task::default()
        };
        let retained = Task {
            kind: Kind::RefreshTime,
            metadata: "A".into(),
            execution_failure: Some(Box::<ExecutionFailure>::default()),
            ..Task::default()
        };
        s.queue.push(refresh);
        s.queue.push(retained.clone());
        let deadline = micros(13.0 / 60.0);
        job.returned(&mut s, &mut w, visit("A", deadline));
        job.returned(&mut s, &mut w, visit("B", deadline + 1));
        job.returned(&mut s, &mut w, visit("C", 0));
        assert_eq!(s.queue.len(), 2);
        assert!(s.queue.iter().all(|task| task.kind == Kind::RefreshTime));
        job.finish(&mut s, 0);
        assert_eq!(s.queue.len(), 2);
        assert_eq!(s.queue[0].metadata, "A");
        assert_eq!(s.queue[0].time_micros, micros(10.0 / 60.0));
        assert_eq!(s.queue[0].observed_order_due_micros, Some(deadline));
        assert_eq!(s.queue[1].id, retained.id);
    }

    #[test]
    fn expedited_mood_checks_are_strict_and_slot_specific() {
        let mut data = Data::default();
        let mut op = Op::new("agent");
        op.native_name = "歌蕾蒂娅".into();
        op.set_position("A", 1);
        op.time_stamp_micros = Some(0);
        data.operators.insert(op.name.clone(), op);
        let signature = mood_signature(&data, "A");
        data.now_micros = micros(0.5) - 1;
        assert!(can_reuse_startup_mood(&data, "A", Some(&signature)));
        data.now_micros += 1;
        assert!(!can_reuse_startup_mood(&data, "A", Some(&signature)));
        data.operators["agent"].native_name = "芬".into();
        assert!(can_reuse_startup_mood(&data, "A", Some(&signature)));
        data.operators["agent"].mood_is_prediction = true;
        assert!(!can_reuse_startup_mood(&data, "A", Some(&signature)));
        data.operators["agent"].mood_is_prediction = false;
        data.operators["agent"].set_current_index(2);
        assert!(!can_reuse_startup_mood(&data, "A", Some(&signature)));
    }

    #[test]
    fn order_gate_matches_full_room_reads_for_gaps_collisions_and_room_sizes() {
        let mut data = Data::default();
        let room = "dormitory_1";
        data.plan.insert("room_1_1".into(), Vec::new());
        assert!(dorms_ready_for_orders(&data));
        for i in 0..5 {
            let op = Op::new(format!("op{i}"));
            data.operators.insert(op.name.clone(), op);
        }
        data.operators.insert("collision".into(), Op::new(""));
        for size in 0..=6 {
            data.plan.insert(room.into(), vec!["Free".into(); size]);
            for mask in 0..32 {
                for (i, op) in data.operators.values_mut().take(5).enumerate() {
                    op.set_position(room, if mask & (1 << i) == 0 { -1 } else { i as i32 });
                }
                for collision in [-1, 0, 3, 5] {
                    data.operators["collision"].set_position(room, collision);
                    let observed = data
                        .current_room(room, false, None)
                        .is_some_and(|v| v.len() == 5);
                    assert_eq!(
                        dorms_ready_for_orders(&data),
                        observed,
                        "size {size}, occupancy {mask}, collision {collision}"
                    );
                }
            }
        }
    }

    #[test]
    fn incomplete_dorm_defers_the_order_without_inserting_a_refresh() {
        let w = World::default();
        let mut s = Scheduler::default();
        s.data.run_order_rooms.insert("A".into());
        for room in ["dormitory_1", "dormitory_2"] {
            s.data.plan.insert(room.into(), vec!["Free".into(); 5]);
            for i in 0..5 {
                let mut op = Op::new(format!("{room}_{i}"));
                op.set_position(room, i);
                s.data.operators.insert(op.name.clone(), op);
            }
        }
        s.data.operators["dormitory_2_0"].set_current_index(4);
        assert_eq!(try_run_order_tail_sync(&mut s, &w), TailResult::Noop);
        assert!(s.queue.is_empty());
        s.data.operators["dormitory_2_0"].set_current_index(0);
        assert_eq!(try_run_order_tail_sync(&mut s, &w), TailResult::NeedsIo);
        assert_eq!(s.queue.len(), 1);
        assert_eq!(s.queue[0].metadata, "A");
    }

    #[test]
    fn priority_blocks_the_read_but_keeps_the_same_refresh() {
        let w = World::default();
        let mut s = Scheduler::default();
        s.data.run_order_rooms.insert("A".into());
        s.queue.push(Task::new(Kind::SwapSupport, 60_000_000));
        assert_eq!(try_run_order_tail_sync(&mut s, &w), TailResult::MutatedNoop);
        let id = s.queue[1].id;
        assert_eq!(try_run_order_tail_sync(&mut s, &w), TailResult::Noop);
        s.queue[0].time_micros += 1;
        assert_eq!(try_run_order_tail_sync(&mut s, &w), TailResult::NeedsIo);
        assert_eq!(s.queue[1].id, id);
        assert_eq!(s.queue.len(), 2);
    }
}
