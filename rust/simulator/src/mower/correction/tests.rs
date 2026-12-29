//! Small deterministic versions of the scheduler's correction, off-duty,
//! Fiammetta and alpha exhaust-support regression fixtures.
use super::scheduling::{cached_fia_ready, enqueue_exhaust, exhaust_due};
use super::*;
use crate::mower::{
    alpha::alpha_position,
    data::{Data, Dorm, GroupBinding, Op},
    ordinary::RestingOptions,
    queue::{Kind, Queue, SchedulingOptions, Task},
    rooms::project_arrangements,
};
use crate::{Map, Set, micros};
use serde_json::json;

fn names(values: &[&str]) -> Vec<String> {
    values.iter().map(|v| (*v).to_owned()).collect()
}

fn role(name: &str, room: &str, index: i32, covers: &[&str], mood: f64) -> Op {
    Op {
        alpha: true,
        room: room.into(),
        index,
        current_room: room.into(),
        current_index: index,
        operator_type: if room.is_empty() { "low" } else { "high" }.into(),
        replacement: names(covers),
        mood,
        time_stamp_micros: Some(0),
        ..Op::new(name)
    }
}

fn roster(ops: Vec<Op>, dorm_capacity: usize) -> Data {
    let mut data = Data {
        alpha: true,
        ..Default::default()
    };
    for op in ops {
        if !op.room.is_empty() {
            let row = data.plan.entry(op.room.clone()).or_default();
            if row.len() <= op.index as usize {
                row.resize(op.index as usize + 1, "Free".into())
            }
            row[op.index as usize] = op.name.clone();
        }
        data.sync_operator_registration(op);
    }
    if dorm_capacity > 0 {
        let room = "dormitory_1";
        let row = data.plan.entry(room.into()).or_default();
        for _ in 0..dorm_capacity {
            data.dorms.push(Dorm {
                position: (room.into(), row.len()),
                ..Default::default()
            });
            row.push("Free".into());
        }
    }
    data
}

fn correction(data: &mut Data) -> Plan {
    correction_plan(data, false, &Set::default(), &[], None, None)
}

fn task(kind: Kind, room: &str, row: &[&str]) -> Task {
    Task {
        plan: [(room.into(), names(row))].into_iter().collect(),
        ..Task::new(kind, 0)
    }
}

#[test]
fn full_saved_fia_is_ready_before_a_future_timer() {
    let mut op = Op::new("Fia");
    for (mood, stamp, expected) in [
        (24., Some(0), Some(10)),
        (24., Some(20), Some(10)),
        (12., Some(20), Some(20)),
        (12., Some(10), None),
        (12., None, None),
        (12., Some(0), None),
    ] {
        op.mood = mood;
        op.time_stamp_micros = stamp;
        assert_eq!(cached_fia_ready(&op, 10), expected);
    }
}

#[test]
fn fia_threshold_fallback_uses_only_eligible_observed_moods_for_fullness() {
    let mut data = roster(
        vec![
            role("A", "work", 0, &[], 24.),
            role("B", "work", 1, &[], 12.),
        ],
        0,
    );
    let targets = names(&["A", "B"]);
    data.operators["B"].exhaust_require = true;
    data.operators["B"].rest_in_full = true;
    assert_eq!(select_fia_target(&data, &targets, false, 1.), None);
    data.operators["A"].mood = 23.;
    assert_eq!(select_fia_target(&data, &targets, true, 0.9), None);
    assert_eq!(
        select_fia_target(&data, &targets, false, 0.9).as_deref(),
        Some("A")
    );
    data.operators["B"].set_projected_position("dormitory_1", 0);
    assert_eq!(
        select_fia_target(&data, &targets, true, 0.9).as_deref(),
        Some("B")
    );
    data.operators["A"].mood = 24.;
    data.operators["B"].upper_limit = 12.;
    assert!(!fia_targets_full(&data, &targets));
    data.operators["B"].mood = 24.;
    assert!(fia_targets_full(&data, &targets));
    data.operators["B"].time_stamp_micros = None;
    assert!(!fia_targets_full(&data, &targets));
    data.alpha = false;
    assert_eq!(
        select_fia_target(&data, &targets, false, 0.9).as_deref(),
        Some("A")
    );
}

#[test]
fn fia_group_priority_ignores_shared_followers_and_compares_mood_above_limit() {
    let mut data = roster(
        vec![
            role("A", "central", 0, &[], 10.),
            role("F", "work", 0, &[], 5.),
        ],
        0,
    );
    data.operators["A"].group = "g".into();
    data.operators["F"].group = "g".into();
    let targets = names(&["A"]);
    assert_eq!(select_fia_target(&data, &targets, true, 0.9), None);
    data.operators["A"].lower_limit = 6.;
    assert_eq!(
        select_fia_target(&data, &targets, true, 0.9).as_deref(),
        Some("A")
    );
    data.operators["A"].lower_limit = 0.;
    data.operators["F"].group_bindings = ["g", "h"]
        .iter()
        .map(|name| GroupBinding {
            group: (*name).into(),
            replacement: names(&["X"]),
        })
        .collect();
    assert_eq!(
        select_fia_target(&data, &targets, true, 0.9).as_deref(),
        Some("A")
    );
}

#[test]
fn exhaust_lead_uses_group_full_rest_and_preserves_overdue_signal() {
    let mut data = roster(
        vec![
            role("A", "work", 0, &[], 1.),
            role("B", "central", 0, &[], 8.),
        ],
        0,
    );
    data.now_micros = micros(4.);
    for op in data.operators.values_mut() {
        op.group = "team".into();
    }
    assert_eq!(
        exhaust_due(&data, &data.operators["A"], 1., 1.),
        micros(4.5)
    );
    data.operators["B"].rest_in_full = true;
    assert_eq!(
        exhaust_due(&data, &data.operators["A"], 1., 1.),
        micros(5.) - 600_000_000
    );
    data.operators["A"].time_stamp_micros = Some(data.now_micros);
    data.operators["A"].depletion_rate = 1.;
    assert_eq!(
        exhaust_due(&data, &data.operators["A"], 0., 0.),
        micros(4.75) - 600_000_000
    );
    let due = exhaust_due(&data, &data.operators["A"], 1., 0.01);
    assert!(due < data.now_micros);
    let mut q = Queue::default();
    enqueue_exhaust(&data, &mut q, &data.operators["A"], due);
    assert_eq!(q[0].time_micros, data.now_micros);
}

#[test]
fn exhaust_group_merges_exact_members_and_never_retimes_retained_execution() {
    let mut data = roster(
        vec![role("A", "work", 0, &[], 1.), role("B", "work", 1, &[], 1.)],
        0,
    );
    for op in data.operators.values_mut() {
        op.group = "g".into();
        op.exhaust_require = true;
    }
    let mut q = Queue::default();
    q.push(Task {
        metadata: "AA".into(),
        ..Task::new(Kind::ExhaustOff, 90)
    });
    enqueue_exhaust(&data, &mut q, &data.operators["A"], 80);
    enqueue_exhaust(&data, &mut q, &data.operators["B"], 30);
    assert_eq!(q.len(), 2);
    assert_eq!((q[1].time_micros, q[1].metadata.as_str()), (30, "A,B"));
    q[1].metadata = "A".into();
    q[1].execution_retained = true;
    enqueue_exhaust(&data, &mut q, &data.operators["B"], 5);
    assert_eq!(q.len(), 2);
    assert_eq!((q[1].time_micros, q[1].metadata.as_str()), (30, "A"));
}

#[test]
fn exhaust_deadlines_depend_on_effective_roles_and_product_not_observations() {
    let mut data = roster(
        vec![
            role("A", "work", 0, &[], 1.),
            role("B", "central", 0, &[], 1.),
            role("C", "train", 0, &[], 1.),
        ],
        0,
    );
    data.operators["A"].group = "g".into();
    data.operators["B"].group = "g".into();
    let reserve = |name: &str| Task {
        metadata: name.into(),
        ..Task::new(Kind::ExhaustOff, 50)
    };
    let mut tasks = vec![reserve("A"), reserve("C"), reserve("A"), reserve("A")];
    tasks[2].execution_retained = true;
    tasks[3].plan.insert("work".into(), names(&["C"]));
    let mut rooms = Map::default();
    rooms.insert("central".into(), json!(["manufacture", "gold"]));
    let before = exhaust_task_signatures(&data, &tasks, &rooms);
    assert_eq!(before.len(), 2);
    data.operators["B"].mood = 0.;
    data.operators["B"].set_position("", -1);
    invalidate_exhaust_tasks(&data, &mut tasks, &before, &rooms);
    assert_eq!(tasks.len(), 4);
    let mut changed = tasks.clone();
    data.operators["B"].rest_in_full = true;
    invalidate_exhaust_tasks(&data, &mut changed, &before, &rooms);
    assert_eq!(changed.len(), 3);
    data.operators["B"].rest_in_full = false;
    rooms.insert("central".into(), json!(["manufacture", "exp3"]));
    invalidate_exhaust_tasks(&data, &mut tasks, &before, &rooms);
    assert_eq!(
        tasks.iter().map(|t| t.id).collect::<Vec<_>>(),
        changed.iter().map(|t| t.id).collect::<Vec<_>>()
    );
    assert_eq!(tasks[0].metadata, "C");
    assert!(tasks[1].execution_retained);
    assert!(!tasks[2].plan.is_empty());
}

#[test]
fn correction_expiration_is_strict_for_observations_and_precedes_recovery() {
    let mut data = roster(
        vec![
            role("A", "work", 0, &["R"], 22.),
            role("R", "", -1, &[], 12.),
            role("B", "work", 1, &[], 22.),
        ],
        1,
    );
    data.operators["A"].set_position("dormitory_1", 0);
    data.operators["A"].depletion_rate = -2.;
    data.operators["R"].set_position("work", 0);
    data.dorms[0].name = "A".into();
    data.dorms[0].time_micros = Some(micros(2.));
    let check = |data: &mut Data| {
        let mut meta = CorrectionMeta::default();
        let plan = correction_plan(data, true, &Set::default(), &[], None, Some(&mut meta));
        (plan, meta.valid_until_micros)
    };
    assert_eq!(check(&mut data), (Plan::default(), Some(micros(1.) - 1)));
    data.operators["B"].native_name = "歌蕾蒂娅".into();
    data.now_micros = micros(0.5);
    assert_eq!(check(&mut data), (Plan::default(), Some(micros(0.5))));
    data.now_micros += 1;
    assert_eq!(check(&mut data).0["work"], names(&["Current", "B"]));
}

#[test]
fn explicit_backup_positions_keep_vacancies_and_remove_duplicate_destinations() {
    let mut data = roster(vec![role("A", "work", 0, &[], 24.)], 2);
    let explicit: Set = [alpha_position("dormitory_1", 0)].into_iter().collect();
    let check = |data: &mut Data| correction_plan(data, true, &explicit, &[], None, None);
    assert_eq!(check(&mut data)["dormitory_1"], names(&["Free", "Current"]));
    data.operators["A"].set_position("dormitory_1", 0);
    let plan = check(&mut data);
    assert_eq!(plan.len(), 1);
    assert_eq!(plan["dormitory_1"], names(&["A", "Current"]));
    assert_eq!(data.operators["A"].current_room, "dormitory_1");
}

#[test]
fn nearby_order_defers_native_correction_but_ideal_order_is_transparent() {
    let mut data = roster(
        vec![role("A", "work", 0, &[], 24.), role("B", "", -1, &[], 24.)],
        0,
    );
    data.operators["A"].set_position("", -1);
    data.operators["B"].set_position("work", 0);
    let mut queue = Queue::default();
    queue.push(Task::new(Kind::RunOrder, 10_000_000));
    let mut meta = CorrectionMeta::default();
    let mut options = SchedulingOptions::default();
    assert!(
        plan_correction(
            &mut data,
            &mut queue,
            false,
            None,
            false,
            &options,
            Some(&mut meta)
        )
        .is_none()
    );
    assert!(meta.skipped);
    options.adjust_for_run_orders = false;
    let added = plan_correction(&mut data, &mut queue, false, None, false, &options, None).unwrap();
    assert_eq!(added.plan["work"], names(&["A"]));
    assert_eq!(added.time_micros, 0);
    assert_eq!(
        plan_correction(&mut data, &mut queue, true, None, false, &options, None)
            .unwrap()
            .id,
        added.id
    );
    assert_eq!(queue.len(), 2);
}

#[test]
fn forced_correction_can_pass_only_its_own_shift_off() {
    let mut data = roster(vec![role("A", "work", 0, &[], 24.)], 0);
    data.operators["A"].set_position("", -1);
    let mut queue = Queue::default();
    let active = Task::new(Kind::ShiftOff, 30);
    queue.push(active.clone());
    let options = SchedulingOptions::default();
    assert!(plan_correction(&mut data, &mut queue, true, None, false, &options, None).is_none());
    assert!(
        plan_correction(
            &mut data,
            &mut queue,
            true,
            Some(&active),
            false,
            &options,
            None
        )
        .is_some()
    );
}

fn off_duty() -> Data {
    let mut data = roster(
        vec![
            role("A", "central", 0, &["R"], 10.187),
            role("B", "meeting", 0, &["S"], 24.),
            role("K", "dormitory_1", 0, &[], 24.),
            role("R", "", -1, &[], 24.),
            role("S", "", -1, &[], 24.),
        ],
        2,
    );
    let a = &mut data.operators["A"];
    a.group = "g".into();
    a.upper_limit = 12.;
    a.rest_mood_limit = true;
    a.rest_in_full = true;
    a.set_position("", -1);
    data.operators["R"].set_position("central", 0);
    data.group_shift_state.insert("g".into(), true);
    data
}

#[test]
fn off_duty_recovery_uses_a_real_observation_and_leaves_occupancy_untouched() {
    let mut data = off_duty();
    data.operators["A"].time_stamp_micros = None;
    let unknown = correction(&mut data);
    assert!(!unknown.contains_key("dormitory_1"));
    data.dorm_mood_estimates.insert("A".into(), (10.187, 0));
    let plan = correction(&mut data);
    let projected = project_arrangements(&data, &[&plan]);
    assert!(projected.operators["A"].is_resting());
    assert_eq!(projected.current_operator("central", 0).unwrap().name, "R");
    assert!(data.operators["A"].current_room.is_empty());
    assert!(data.dorms.iter().all(|bed| bed.name.is_empty()));
}

#[test]
fn saved_recall_restores_recovery_and_preserves_existing_dorm_assignment() {
    let mut data = off_duty();
    let mut saved = task(Kind::SelfCorrection, "central", &["A"]);
    saved.derived_correction = true;
    saved.time_micros = -100;
    saved.details.backup_shift_intent = Some(saved.plan.clone());
    saved.details.backup_shift_conditions = Some(vec![]);
    saved
        .plan
        .insert("dormitory_1".into(), names(&["Current", "S", "Current"]));
    let id = saved.id;
    assert!(prepare_correction_recovery(&mut data, &mut saved, &[]));
    assert_eq!(saved.plan["dormitory_1"], names(&["Current", "S", "A"]));
    assert!(
        saved.details.backup_shift_intent.is_none()
            && saved.details.backup_shift_conditions.is_none()
    );
    assert_eq!((saved.id, saved.time_micros), (id, -100));
    assert!(data.dorms.iter().all(|bed| bed.name.is_empty()));
}

#[test]
fn reserved_beds_do_not_block_independent_correction_or_partially_admit_a_group() {
    let mut data = off_duty();
    data.operators["B"].workaholic = true;
    data.operators["B"].set_position("", -1);
    let fill = task(Kind::FillDorm, "dormitory_1", &["Current", "R", "S"]);
    let plan = correction_plan(&mut data, false, &Set::default(), &[fill], None, None);
    assert_eq!(plan["meeting"], names(&["B"]));
    assert!(!plan.values().flatten().any(|name| name == "A"));
    let mut data = off_duty();
    data.operators["B"].group = "g".into();
    data.operators["B"].mood = 10.;
    data.operators["B"].rest_in_full = true;
    data.operators["B"].set_position("", -1);
    data.operators["S"].set_position("meeting", 0);
    data.dorms.pop();
    let plan = correction(&mut data);
    assert!(
        !plan
            .values()
            .flatten()
            .any(|name| name == "A" || name == "B")
    );
}

#[test]
fn derived_refresh_preserves_started_explicit_and_locked_requests() {
    let mut data = roster(vec![role("A", "work", 0, &[], 24.)], 0);
    let mut saved = task(Kind::SelfCorrection, "work", &["A"]);
    saved.derived_correction = true;
    saved.arrangement_started = true;
    assert!(!refresh_derived_correction(&mut data, &mut saved, &[]));
    saved.arrangement_started = false;
    saved
        .details
        .backup_explicit_slots
        .insert(alpha_position("work", 0));
    assert!(!refresh_derived_correction(&mut data, &mut saved, &[]));
    saved.details.backup_explicit_slots.clear();
    saved.details.product_lock_names.insert("A".into());
    assert!(!refresh_derived_correction(&mut data, &mut saved, &[]));
    assert_eq!(saved.plan["work"], names(&["A"]));
    saved.details.product_lock_names.clear();
    assert!(refresh_derived_correction(&mut data, &mut saved, &[]));
    assert!(saved.plan.is_empty());
}

fn support_roster(alpha: bool, alternate: bool, matching: bool) -> Data {
    let mut data = roster(
        vec![
            role(
                "A",
                "room_1_1",
                0,
                if matching { &["X", "Y"] } else { &["X"] },
                4.,
            ),
            role("X", "", -1, &[], 10.),
            role("Y", "", -1, &[], 10.),
            role(
                "B",
                "room_1_2",
                0,
                if alternate { &["X", "Y"] } else { &["X"] },
                4.,
            ),
            role("K1", "dormitory_1", 0, &[], 4.),
            role("K2", "dormitory_1", 1, &[], 4.),
        ],
        3,
    );
    data.alpha = alpha;
    for op in data.operators.values_mut() {
        op.alpha = alpha;
    }
    data.operators["A"].resting_priority = "high".into();
    data.operators["A"].exhaust_require = true;
    data.operators["B"].resting_priority = "high".into();
    if !matching {
        data.operators["B"].set_position("dormitory_1", 2);
        data.operators["X"].set_position("room_1_2", 0);
        data.dorms[0].name = "B".into();
        data.dorms[0].time_micros = Some(micros(2.));
    }
    data.dorms
        .truncate(if alternate || matching { 2 } else { 1 });
    data
}

#[test]
fn alpha_joint_matching_finds_no_support_move_and_does_not_reserve_trial_beds() {
    let data = support_roster(true, false, true);
    let candidates = names(&["A", "B"]);
    let options = RestingOptions::default();
    assert_eq!(
        plan_exhaust_support(&data, &candidates, &options),
        Some(Plan::default())
    );
    assert!(validate_coordination_support(
        &data,
        &Plan::default(),
        &candidates,
        &options
    ));
    assert!(data.dorms.iter().all(|bed| bed.name.is_empty()));
}

#[test]
fn prefer_alternate_cover_before_recalling_or_displacing_a_resting_owner() {
    let candidates = names(&["A"]);
    for alpha in [false, true] {
        let data = support_roster(alpha, true, false);
        let options = RestingOptions::default();
        let plan = plan_exhaust_support(&data, &candidates, &options).unwrap();
        assert_eq!(plan.len(), 1);
        assert_eq!(plan["room_1_2"], names(&["Y"]));
        assert!(data.operators["B"].is_resting());
        assert_eq!(data.operators["X"].current_room, "room_1_2");
        assert_eq!(data.dorms[0].name, "B");
        if alpha {
            assert!(validate_coordination_support(
                &data,
                &plan,
                &candidates,
                &options
            ));
            let mut locked = options;
            locked.reserved_slots.insert(alpha_position("room_1_2", 0));
            assert!(!validate_coordination_support(
                &data,
                &plan,
                &candidates,
                &locked
            ));
        }
    }
}

#[test]
fn alpha_requires_exhaustion_endurance_and_rejects_reserved_or_exhausted_alternates() {
    let candidates = names(&["A"]);
    let options = RestingOptions::default();
    let mut data = support_roster(true, false, false);
    assert!(plan_exhaust_support(&data, &candidates, &options).is_none());
    data.operators["B"].exhaust_require = true;
    data.operators["B"].rest_in_full = true;
    assert!(plan_exhaust_support(&data, &candidates, &options).is_none());
    let mut data = support_roster(true, true, false);
    data.operators["Y"].mood = 0.;
    assert!(plan_exhaust_support(&data, &candidates, &options).is_none());
    data.operators["Y"].mood = 10.;
    data.reserved_product_replacements.insert("X".into());
    assert!(plan_exhaust_support(&data, &candidates, &options).is_none());
}

#[test]
fn legacy_exhaust_support_recalls_ordinary_owner_but_protects_exhaust_and_full_rest() {
    let mut data = support_roster(false, false, false);
    data.operators["B"].rest_in_full = true;
    let candidates = names(&["A"]);
    let options = RestingOptions::default();
    let plan = plan_exhaust_support(&data, &candidates, &options).unwrap();
    assert_eq!(plan["room_1_2"], names(&["B"]));
    data.operators["B"].exhaust_require = true;
    assert!(plan_exhaust_support(&data, &candidates, &options).is_none());
}

#[test]
fn forced_work_releases_group_gap_but_preserves_personal_recovery() {
    use crate::mower::data::BackupGroupTask;
    let mut data = roster(
        vec![
            role("A", "central", 0, &["C"], 18.),
            role("B", "contact", 0, &["D"], 18.),
            role("C", "", -1, &[], 24.),
            role("D", "", -1, &[], 24.),
        ],
        2,
    );
    for name in ["A", "B"] {
        data.operators[name].group = "g".into();
        data.operators[name].set_projected_position("", -1);
    }
    data.operators["C"].set_projected_position("central", 0);
    data.operators["D"].set_projected_position("contact", 0);
    data.group_shift_state.insert("g".into(), true);
    data.group_recovery_full_members
        .insert("g".into(), names(&["A", "B"]));
    data.plan_conditions = vec![true];
    data.backup_group_tasks = vec![vec![BackupGroupTask {
        group: "g".into(),
        action: "on".into(),
        mode: "forced".into(),
    }]];
    let forced = correction(&mut data);
    assert_eq!(forced["central"], names(&["A"]));
    assert_eq!(forced["contact"], names(&["B"]));
    data.operators["A"].rest_in_full = true;
    let personal = correction(&mut data);
    assert!(personal["dormitory_1"].iter().any(|n| n == "A"));
    data.plan_conditions[0] = false;
    let mut group = correction(&mut data);
    group["dormitory_1"].sort_unstable();
    assert_eq!(group["dormitory_1"], names(&["A", "B"]));
}

#[test]
fn urgent_shared_dependencies_are_recalled_jointly_without_claiming_a_live_bed() {
    let mut data = roster(
        vec![
            role("A", "room_1_1", 0, &["X"], 0.),
            role("B", "room_1_2", 0, &["Y"], 1.),
            role("C", "room_1_3", 0, &["Z"], 1.),
            role("S", "meeting", 0, &["V"], 23.),
            role("S2", "contact", 0, &["V2"], 23.),
            role("K1", "dormitory_1", 0, &[], 24.),
            role("K2", "dormitory_1", 1, &[], 24.),
        ],
        3,
    );
    for name in ["X", "Y", "Z", "U", "V", "U2", "V2"] {
        data.sync_operator_registration(role(name, "", -1, &[], 24.));
    }
    for (name, group) in [("A", "a"), ("B", "b"), ("C", "c")] {
        let op = &mut data.operators[name];
        op.group = group.into();
        op.exhaust_require = true;
        op.resting_priority = "high".into();
        data.group_shift_state.insert(group.into(), name != "A");
    }
    for (name, group, cover, alternative) in [("S", "b", "U", "V"), ("S2", "c", "U2", "V2")] {
        let op = &mut data.operators[name];
        op.resting_priority = "standby".into();
        op.set_projected_position("", -1);
        op.group_bindings = [("", alternative), ("a", alternative), (group, cover)]
            .into_iter()
            .map(|(group, replacement)| GroupBinding {
                group: group.into(),
                replacement: names(&[replacement]),
            })
            .collect();
        let room = op.room.clone();
        data.operators[cover].set_projected_position(&room, 0);
    }
    for (bed, name, cover) in [(0, "B", "Y"), (1, "C", "Z")] {
        let room = data.operators[name].room.clone();
        data.operators[name].set_projected_position("dormitory_1", bed as i32 + 2);
        data.dorms[bed].name = name.into();
        data.dorms[bed].time_micros = Some(micros(23. / 4.));
        data.operators[cover].set_projected_position(&room, 0);
    }
    let candidates = data.shift_group_members("a");
    let mut options = RestingOptions {
        urgent_exhaust: true,
        ..Default::default()
    };
    let plan = plan_exhaust_support(&data, &candidates, &options).unwrap();
    assert_eq!(plan["room_1_2"], names(&["B"]));
    assert_eq!(plan["room_1_3"], names(&["C"]));
    assert!(validate_coordination_support(
        &data,
        &plan,
        &candidates,
        &options
    ));
    assert!(data.operators["B"].is_resting() && data.operators["C"].is_resting());
    assert_eq!(data.dorms[0].name, "B");
    assert_eq!(data.dorms[1].name, "C");
    assert!(data.dorms[2].name.is_empty());
    options
        .urgent_recovery_pending_supporters
        .insert("A".into());
    assert!(plan_exhaust_support(&data, &candidates, &options).is_none());
}

#[test]
fn scheduler_observes_fia_and_exhaust_once_and_uses_the_physical_rates() -> anyhow::Result<()> {
    use crate::{
        Host, World,
        mower::{backup::Backup, runtime::Scheduler},
    };
    let mut w = World {
        config: json!({"mowerAlpha":true,"mowerSourcePlan":{"work":[],"dormitory_1":[]},
            "mowerSourceRules":{"refreshDrained":[]},"mowerServices":{"enableParty":false},
            "fiammetta":{"operatorId":"Fia","orderedTargets":["A"]}}),
        schedule: json!({"rooms":[]}),
        options: json!({"consumptionOverrides":{"A":1.0}}),
        ..Default::default()
    };
    w.morale.insert("A".into(), 1.5);
    w.morale.insert("Fia".into(), 16.);
    w.occupants.insert("dormitory_1_0".into(), "Fia".into());
    w.occupants.insert("work_0".into(), "A".into());
    let backup = Backup::new(&mut w)?;
    let mut host = Host::new(&mut w, backup)?;
    let mut scheduler = Scheduler::default();
    scheduler.data = roster(
        vec![
            role("A", "work", 0, &[], 1.5),
            role("Fia", "dormitory_1", 0, &["A"], 16.),
        ],
        1,
    );
    scheduler.data.operators["Fia"].native_name = "菲亚梅塔".into();
    scheduler.data.operators["A"].exhaust_require = true;
    schedule_fia_and_exhaust(&mut scheduler, &mut w, &mut host)?;
    assert_eq!(scheduler.queue.len(), 2);
    assert_eq!(
        (scheduler.queue[0].kind, scheduler.queue[0].time_micros),
        (Kind::Fiammetta, micros(4.))
    );
    assert_eq!(
        (scheduler.queue[1].kind, scheduler.queue[1].time_micros),
        (Kind::ExhaustOff, micros(1.))
    );
    let revision = scheduler.observation_revision;
    assert_eq!(revision, 2);
    schedule_fia_and_exhaust(&mut scheduler, &mut w, &mut host)?;
    assert_eq!(scheduler.queue.len(), 2);
    assert_eq!(scheduler.observation_revision, revision);
    Ok(())
}

#[test]
fn settled_posts_agree_with_ordered_correction_for_interleaved_groups() {
    // Three groups registered in two passes. A group can be wholly working,
    // wholly covered or split, independently of both other groups.
    for mask in 0..64 {
        let mut ops = Vec::new();
        for i in 0..6 {
            let mut op = role(
                &format!("worker{i}"),
                &format!("room{}", i / 3),
                i % 3,
                &[&format!("cover{i}")],
                23.,
            );
            let mut cover = role(&format!("cover{i}"), "", -1, &[], 12.);
            op.group = format!("group{}", i % 3);
            if mask & (1 << i) != 0 {
                cover.set_position(&op.room, op.index);
                op.set_position("dormitory_1", i);
                op.depletion_rate = -1.;
            }
            ops.extend([op, cover]);
        }
        let mut data = roster(ops, 6);
        for (index, bed) in data.dorms.iter_mut().enumerate() {
            if mask & (1 << index) != 0 {
                bed.name = format!("worker{index}");
                bed.time_micros = Some(micros(2.));
            }
        }
        let until = posts::Posts::read(&data).settled_posts(true);
        let mixed = mask & 7 != mask >> 3;
        assert_eq!(
            until,
            (!mixed).then(|| if mask == 0 {
                micros(2.5)
            } else {
                micros(1.) - 1
            }),
            "mask {mask}"
        );
        let plan = correction(&mut data);
        // A reservation unrelated to any operator disables the shortcut
        // while leaving the ordered correction decisions unchanged.
        data.busy_resting_names.insert("unregistered".into());
        assert!(plan.iter().eq(correction(&mut data).iter()), "mask {mask}");
    }
}

#[test]
fn overflow_positions_preserve_last_occupant_and_group_checks() {
    let mut ops = Vec::new();
    for i in 0..26 {
        let mut op = role(&format!("primary{i}"), &format!("room{i}"), 0, &[], 12.);
        op.group = format!("group{i}");
        ops.push(op);
    }
    for i in 1..=5 {
        let mut op = role(&format!("extra{i}"), "room0", i, &[], 12.);
        op.group = "group25".into();
        ops.push(op)
    }
    let mut data = roster(ops, 0);
    assert_eq!(
        posts::Posts::read(&data).settled_posts(true),
        Some(micros(2.5))
    );
    for (room, index, original) in [("room0", 5, "extra5"), ("room25", 0, "primary25")] {
        let mut additional = role("late", "", -1, &[], 10.);
        additional.set_position(room, index);
        data.sync_operator_registration(additional);
        let observed = posts::Posts::read(&data);
        assert!(observed.settled_posts(true).is_none());
        assert_eq!(observed.correct_rows()[room][index as usize], original);
        assert_eq!(data.current_operator(room, index).unwrap().name, original);
    }
    data.operators["late"].set_position("absent", 0);
    let mut outside = role("outside", "", -1, &[], 10.);
    outside.set_position("absent", 0);
    data.sync_operator_registration(outside);
    assert!(posts::Posts::read(&data).settled_posts(true).is_none());
}

#[test]
fn exhaust_trial_reuse_keeps_reservations_and_beds_local_to_each_attempt() {
    let names = names(&["A", "B"]);
    for i in 0..8 {
        let mut data = support_roster(true, false, true);
        if i % 2 == 1 {
            data.operators.swap_indices(0, 2)
        }
        let free = RestingOptions::default();
        assert_eq!(
            plan_exhaust_support(&data, &names, &free),
            Some(Plan::default())
        );
        let blocked = RestingOptions {
            dorm_replacements: Some(["X".to_owned()].into_iter().collect()),
            ..Default::default()
        };
        assert!(plan_exhaust_support(&data, &names, &blocked).is_none());
        data.dorms.clear();
        assert!(plan_exhaust_support(&data, &names, &free).is_none());
        assert!(data.dorms.is_empty());
    }
}

#[test]
fn empty_refresh_does_not_detach_a_shared_task_payload() {
    let mut data = roster(vec![role("A", "work", 0, &[], 24.)], 0);
    let mut saved = task(Kind::SelfCorrection, "work", &["A"]);
    saved.derived_correction = true;
    saved.observed_order_due_micros = Some(20);
    let copy = saved.clone();
    assert!(refresh_derived_correction(&mut data, &mut saved, &[]));
    assert!(saved.plan.is_empty());
    assert!(std::ptr::eq(&*copy.details, &*saved.details));
}
