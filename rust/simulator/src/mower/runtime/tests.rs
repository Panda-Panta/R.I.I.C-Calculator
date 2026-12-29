//! Scheduler-only regression tests. Drive the public clock at the same
//! microsecond boundaries used by the physical simulation.
use super::*;
use crate::{hours, mower::backup::Backup, request};
use serde_json::json;

pub(super) fn fixture() -> (World, Host, Scheduler) {
    fixture_with(Scheduler::new)
}

fn fixture_with(
    new: fn(&mut World, &mut Host) -> anyhow::Result<Scheduler>,
) -> (World, Host, Scheduler) {
    let input = json!({
        "workspace":{
            "default":"plan1",
            "plan1":{
                "room_1_1":{"name":"制造站","product":"gold","plans":[{"agent":"砾","replacement":["斑点"]}]},
                "room_1_2":{"name":"贸易站","product":"lmd","plans":[{"agent":"芬","replacement":["香草"]}]},
                "room_1_3":{"name":"发电站","plans":[]},
                "dormitory_1":{"name":"","plans":[{"agent":"Free"},{"agent":"Free"},{"agent":"Free"}]}
            },
            "facility_levels":{"room_1_1":1,"room_1_2":1,"room_1_3":3,"dormitory_1":5,
                "meeting":0,"factory":0,"contact":0,"train":0}
        },
        "options":{"sampleHours":24,"warmupHours":0,"warmupModel":"hourly",
            "production":{"outputMode":"potential","runOrderMode":"ideal","droneTarget":"none","seed":42}}
    });
    let (_, _, world) = request::prepare(&input).unwrap();
    let mut w = world.expect("admitted roster");
    let backup = Backup::new(&mut w).unwrap();
    let mut host = Host::new(&mut w, backup).unwrap();
    host.settle_facilities(&mut w).unwrap();
    let scheduler = new(&mut w, &mut host).unwrap();
    (w, host, scheduler)
}

fn settle_at(w: &mut World, host: &mut Host, s: &mut Scheduler, us: i64) -> i64 {
    w.time = hours(us);
    s.settle(w, host).unwrap();
    micros(s.next_action_hours(w, host).unwrap())
}

#[test]
fn startup_retains_room_and_notification_until_their_own_wakes() {
    let (mut w, mut host, mut s) = fixture();
    let initial = s.queue.tasks[0].id;
    assert_eq!(settle_at(&mut w, &mut host, &mut s, 0), 1);
    assert!(!s.queue.tasks.iter().any(|task| task.id == initial));
    assert_eq!(settle_at(&mut w, &mut host, &mut s, 1), 1);
    assert!(w.beds.is_empty());
    assert_eq!(settle_at(&mut w, &mut host, &mut s, 2), 500_000);
    let fill = s.active_task.expect("dorm fill still owned by executor");
    assert!(
        s.queue
            .tasks
            .iter()
            .any(|task| task.id == fill && task.plan.is_empty() && task.backup_shift_active)
    );
    assert_eq!(w.beds.len(), 3);
    assert_eq!(settle_at(&mut w, &mut host, &mut s, 500_001), 1);
    assert_eq!(s.active_task, Some(fill));
    assert_eq!(settle_at(&mut w, &mut host, &mut s, 500_002), 1_000_000);
    assert!(s.active_task.is_none());
    assert!(s.queue.tasks.is_empty());
    assert_eq!(settle_at(&mut w, &mut host, &mut s, 1_500_002), micros(2.5));
    assert!(!s.in_flight());
    assert_eq!(s.queue.tasks[0].kind, Kind::NotSpecific);
    assert_eq!(w.next_planning_time, hours(9_001_500_002));
}

#[test]
fn room_resume_keeps_the_same_task_and_emits_one_confirmed_departure() {
    let (mut w, mut host, mut s) = fixture();
    for t in [0, 1, 2, 500_002, 1_500_002] {
        settle_at(&mut w, &mut host, &mut s, t);
    }
    let now = s.data.now_micros;
    let worker = w.occupants["room_1_1_0"].clone();
    let replacement = w.beds["dormitory_1_0"].clone();
    w.morale[&worker] = 14.;
    s.data.operators[&worker].mood = 14.;
    let mut shift = Task::new(Kind::ShiftOff, now);
    let id = shift.id;
    shift.plan.insert(
        "dormitory_1".into(),
        vec![worker.clone(), "Current".into(), "Current".into()],
    );
    shift
        .plan
        .insert("room_1_1".into(), vec![replacement.clone()]);
    s.queue.tasks = vec![shift];
    let count = w.events.len();
    assert_eq!(settle_at(&mut w, &mut host, &mut s, now), 500_000);
    assert_eq!(s.active_task, Some(id));
    assert_eq!(w.occupants["room_1_1_0"], replacement);
    let active = s.queue.tasks.iter_mut().find(|t| t.id == id).unwrap();
    assert_eq!(active.plan.len(), 1);
    assert!(active.plan.contains_key("dormitory_1"));
    active.metadata = "resumed".into();
    // Reordering while the executor owns a device wait must not switch to
    // another task or restore the original preflight snapshot.
    s.queue
        .tasks
        .insert(0, Task::new(Kind::NotSpecific, now + micros(12.)));
    assert!(!w.beds.values().any(|name| name == &worker));
    assert_eq!(w.events.len(), count);
    assert_eq!(settle_at(&mut w, &mut host, &mut s, now + 500_000), 500_000);
    assert_eq!(s.active_task, Some(id));
    assert_eq!(w.beds["dormitory_1_0"], worker);
    let active = s.queue.tasks.iter().find(|t| t.id == id).unwrap();
    assert_eq!(active.metadata, "resumed");
    assert!(active.plan.is_empty());
    assert_eq!(w.events.len(), count);
    settle_at(&mut w, &mut host, &mut s, now + 1_000_000);
    assert!(!s.queue.tasks.iter().any(|task| task.id == id));
    assert_eq!(w.events.len(), count + 1);
    assert_eq!(w.events[count]["type"], "shift-off");
    assert_eq!(w.events[count]["operators"], json!([worker]));
    assert_eq!(w.events[count]["time"], w.time);
}

#[test]
fn clock_only_projection_matches_public_deadlines_and_physical_effects() {
    let (mut w, mut h, mut public) = fixture();
    let (mut sim, mut sim_host, mut internal) = fixture_with(Scheduler::new_internal);
    for now in [0, 1, 2, 499_999, 500_002, 1_500_002, 9_001_500_002] {
        let wake = settle_at(&mut w, &mut h, &mut public, now);
        sim.time = hours(now);
        internal.settle_internal(&mut sim, &mut sim_host).unwrap();
        let actual_wake = micros(
            internal
                .next_action_internal(&mut sim, &mut sim_host)
                .unwrap(),
        );
        assert_eq!(wake, actual_wake);
        assert_eq!(w.next_planning_time, sim.next_planning_time);
        assert_eq!(w.next_fiammetta_check_time, sim.next_fiammetta_check_time);
        assert_eq!(w.return_deadlines, sim.return_deadlines);
        assert_eq!(w.occupants, sim.occupants);
        assert_eq!(w.beds, sim.beds);
        assert_eq!(w.events, sim.events);
        assert_eq!(w.ui_scene, sim.ui_scene);
        assert_eq!(public.physical_revision, internal.physical_revision);
        assert_eq!(public.observation_revision, internal.observation_revision);
    }
    crate::mower::rooms::project_public_state(&mut internal, &mut sim);
    assert_eq!(w.completed_rest, sim.completed_rest);
    assert_eq!(w.standby_workaholics, sim.standby_workaholics);
    assert_eq!(w.pending_rest, sim.pending_rest);
}

fn worker_room_wait() -> (World, Host, Scheduler) {
    let (mut w, mut host, mut s) = fixture_with(Scheduler::new_internal);
    for now in [0, 1, 2] {
        w.time = hours(now);
        s.settle_internal(&mut w, &mut host).unwrap();
        s.next_action_internal(&mut w, &mut host).unwrap();
    }
    assert_eq!(s.worker.as_ref().unwrap().device_wake, Some(500_002));
    (w, host, s)
}

#[test]
fn device_delay_rechecks_the_rounded_clock_after_each_partial_step() {
    let (mut w, mut host, mut s) = worker_room_wait();
    let active = s.active_task;
    assert!(active.is_some());
    for (raw, rounded) in [
        (170_000.25, 170_000),
        (500_000.5, 500_000),
        (500_001.5, 500_002),
    ] {
        w.time = raw / 3_600_000_000.;
        let before = w.time.to_bits();
        let remaining = s.next_action_internal(&mut w, &mut host).unwrap();
        assert_eq!(remaining.to_bits(), hours(500_002 - rounded).to_bits());
        assert_eq!(s.data.now_micros, rounded);
        assert_eq!(w.time.to_bits(), before);
        assert_eq!(s.active_task, active);
    }
    s.settle_internal(&mut w, &mut host).unwrap();
    assert!(s.active_task.is_none());
    assert_eq!(s.worker.as_ref().unwrap().device_wake, Some(1_500_002));
}

#[test]
fn configuration_replacement_discards_both_device_and_clock_caches() {
    let (mut w, mut host, mut s) = worker_room_wait();
    assert_eq!(s.run_clock(&w).unwrap().unwrap().minimum_step, 1);
    assert_eq!(s.room_delay(&w).unwrap(), 500_000);
    w.config["mowerRunLoopClock"]["minimumClockStepMicros"] = json!(37);
    w.config["mowerDeviceTiming"]["roomReturnMicros"] = json!(41);
    w.refresh_config().unwrap();
    s.refresh_after_config(&mut w).unwrap();
    assert!(s.worker.as_ref().unwrap().device_wake.is_none());
    assert_eq!(s.run_clock(&w).unwrap().unwrap().minimum_step, 37);
    assert_eq!(s.room_delay(&w).unwrap(), 41);
    // Revising timings cannot move the observation the device already owns.
    assert_eq!(
        s.next_action_internal(&mut w, &mut host).unwrap(),
        hours(500_000)
    );
}

#[test]
fn reservations_exclude_the_active_identity_and_keep_queue_order() {
    let mut s = Scheduler::default();
    s.queue.tasks = (1..=3).map(|n| Task::new(Kind::NotSpecific, n)).collect();
    let ids: Vec<_> = s.queue.tasks.iter().map(|t| t.id).collect();
    for (i, id) in ids.iter().enumerate() {
        let remaining = s.reservation_tasks(Some(*id));
        assert!(
            remaining
                .iter()
                .map(|t| t.id)
                .eq(ids.iter().copied().filter(|n| n != id))
        );
        assert_eq!(matches!(remaining, Cow::Borrowed(_)), i != 1);
    }
    let parked = Task::new(Kind::ShiftOff, 4);
    let parked_id = parked.id;
    s.waiting_group_shifts.push(GroupWait {
        task: parked,
        predecessors: vec![ids[1]],
    });
    let remaining = s.reservation_tasks(Some(ids[0]));
    assert!(
        remaining
            .iter()
            .map(|t| t.id)
            .eq([ids[1], ids[2], parked_id])
    );
}

#[test]
fn group_waits_are_released_by_confirmation_not_elapsed_time() {
    let mut scheduler = Scheduler::default();
    scheduler.data.alpha = true;
    let mut predecessor = Task::new(Kind::ShiftOn, 1);
    predecessor
        .details
        .group_shift_expected
        .insert("central\0".into(), "A".into());
    let next = Task::new(Kind::SelfCorrection, 2);
    scheduler.queue.tasks = vec![predecessor.clone(), next.clone()];
    scheduler.park_group_predecessors(&next, vec![predecessor.id]);
    scheduler.data.now_micros = micros(24.);
    assert!(!scheduler.resume_group_predecessors());
    assert_eq!(scheduler.queue.tasks.len(), 1);
    assert_eq!(scheduler.reservation_tasks(None).len(), 2);
    scheduler.queue.tasks[0]
        .details
        .group_shift_expected
        .clear();
    assert!(scheduler.resume_group_predecessors());
    assert_eq!(scheduler.queue.tasks[1].id, next.id);
    assert_eq!(scheduler.queue.tasks[1].time_micros, 2);
    assert!(scheduler.waiting_group_shifts.is_empty());
}
