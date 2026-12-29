use super::*;
use crate::mower::{
    alpha::alpha_position,
    data::{BackupGroupTask, Dorm, GroupBinding, Op, commit_group_shifts},
    queue::ExecutionFailure,
    rooms::project_arrangements,
};

fn names(values: &[&str]) -> Vec<String> {
    values.iter().map(|s| s.to_string()).collect()
}

pub(super) fn worker(
    name: &str,
    room: &str,
    index: i32,
    group: &str,
    covers: &[&str],
    mood: f64,
) -> Op {
    Op {
        alpha: true,
        room: room.into(),
        index,
        group: group.into(),
        replacement: names(covers),
        current_room: room.into(),
        current_index: index,
        mood,
        time_stamp_micros: Some(0),
        operator_type: if room.is_empty() { "low" } else { "high" }.into(),
        resting_priority: "high".into(),
        ..Op::new(name)
    }
}

fn paired(beds: usize) -> Data {
    let mut data = Data {
        alpha: true,
        ..Default::default()
    };
    data.policy.alpha = true;
    data.plan.insert("room_1_1".into(), names(&["A", "B"]));
    data.plan
        .insert("dormitory_1".into(), vec!["Free".into(); beds]);
    data.dorms = (0..beds).map(|i| Dorm::new("dormitory_1", i)).collect();
    for op in [
        worker("A", "room_1_1", 0, "G", &["X", "B"], 12.),
        worker("B", "room_1_1", 1, "G", &["Y"], 20.),
        worker("X", "", -1, "", &[], 24.),
        worker("Y", "", -1, "", &[], 24.),
    ] {
        data.sync_operator_registration(op);
    }
    data
}

#[test]
fn complete_match_uses_configured_order_then_tries_working_primary_if_beds_run_out() {
    for (beds, covers, admitted) in [(2, ["X", "Y"], vec!["A", "B"]), (1, ["B", "Y"], vec!["A"])] {
        let mut data = paired(beds);
        let mut plan = Plan::default();
        let mut selected = Vec::new();
        assert!(get_resting_plan(
            &mut data,
            &names(&["A", "B"]),
            &mut selected,
            &mut plan,
            &mut Default::default()
        ));
        assert_eq!(plan["room_1_1"], covers);
        assert_eq!(selected, covers);
        assert_eq!(
            data.dorms
                .iter()
                .map(|b| b.name.as_str())
                .collect::<Vec<_>>(),
            admitted
        );
        assert_eq!(data.operators["B"].current_index, 1);
        assert!(data.group_shift_state.is_empty());
    }
}

#[test]
fn rejected_admission_leaves_groups_plan_and_beds_unchanged() {
    for beds in [0, 2] {
        let mut data = paired(beds);
        let mut options = RestingOptions::default();
        if beds == 2 {
            options.reserved_slots.insert(alpha_position("room_1_1", 1));
        }
        let mut selected = Vec::new();
        let mut plan = Plan::default();
        assert!(!get_resting_plan(
            &mut data,
            &names(&["A", "B"]),
            &mut selected,
            &mut plan,
            &mut options
        ));
        assert!(plan.is_empty() && selected.is_empty() && options.dorm_admissions.is_empty());
        assert!(data.dorms.iter().all(|bed| bed.name.is_empty()));
        assert!(data.group_shift_state.is_empty());
    }
}

#[test]
fn keep_active_recovery_and_its_cover_while_remaining_worker_rests() {
    let mut data = paired(2);
    data.operators["B"].set_position("dormitory_1", 0);
    data.operators["Y"].set_position("room_1_1", 1);
    data.operators["A"].replacement = names(&["B", "X"]);
    data.dorms[0].name = "B".into();
    data.dorms[0].time_micros = Some(micros(1.));
    let mut q = Queue::default();
    let plan = resting(&mut data, &mut q, &mut Default::default()).unwrap();
    assert_eq!(plan["room_1_1"], ["X", "Current"]);
    assert_eq!(data.dorms[0].name, "B");
    assert_eq!(data.dorms[0].time_micros, Some(micros(1.)));
    assert_eq!(data.dorms[1].name, "A");
    let task = q.tasks.iter().find(|t| t.kind == Kind::ShiftOff).unwrap();
    assert_eq!(task.coordination_request_names, ["A"]);
}

#[test]
fn forced_work_blocks_until_deactivated_then_reorder_enters_the_queued_plan() {
    let mut data = paired(2);
    data.plan_conditions = vec![true];
    data.backup_group_tasks = vec![vec![BackupGroupTask {
        group: "G".into(),
        action: "on".into(),
        mode: "forced".into(),
    }]];
    let mut q = Queue::default();
    let request = names(&["A"]);
    assert!(!ordinary_coordination_needed(&data, &request));
    assert!(
        resting(&mut data, &mut q, &mut Default::default())
            .unwrap()
            .is_empty()
    );
    assert!(
        !q.tasks
            .iter()
            .any(|t| matches!(t.kind, Kind::ShiftOff | Kind::ExhaustOff))
    );
    data.plan_conditions[0] = false;
    assert!(ordinary_coordination_needed(&data, &request));
    let plan = plan_ordinary_with(&mut data, &mut q, &mut Default::default())
        .unwrap()
        .unwrap();
    assert_eq!(plan["room_1_1"], ["X", "Y"]);
    assert_eq!(plan["dormitory_1"], ["A", "B"]);
    assert_eq!(
        q.tasks
            .iter()
            .find(|t| t.kind == Kind::ShiftOff)
            .unwrap()
            .plan,
        plan
    );
    assert!(
        plan_ordinary_with(&mut data, &mut q, &mut Default::default())
            .unwrap()
            .is_none()
    );
    let projected = project_arrangements(&data, &[&plan]);
    assert!(coordination_request_fulfilled(&projected, &request));
    assert!(!coordination_request_fulfilled(&data, &request));
}

#[test]
fn retained_exhaust_owns_its_exact_request_but_does_not_wake_the_planner() {
    let mut q = Queue::default();
    q.tasks.push(Task {
        kind: Kind::ExhaustOff,
        metadata: "AB,C".into(),
        execution_failure: Some(Box::<ExecutionFailure>::default()),
        ..Default::default()
    });
    assert!(pending_exhaust(&q.tasks, "A").is_none());
    assert_eq!(pending_exhaust_index(&q.tasks, "C"), Some(0));
    let data = paired(2);
    let opts = SchedulingOptions::default();
    q.tasks.push(Task::new(Kind::ShiftOn, 15_000_000));
    assert!(!planning_has_near_task(&data, &q, &opts));
    q.tasks[1].time_micros -= 1;
    assert!(planning_has_near_task(&data, &q, &opts));
}

#[test]
fn closure_follows_reverse_owners_and_live_binding_changes_in_registration_order() {
    let mut data = Data::default();
    for op in [
        worker("A", "work", 0, "g", &["X"], 12.),
        worker("B", "work", 1, "h", &["X", "Y"], 12.),
        worker("C", "work", 2, "g", &["Z"], 12.),
        worker("Unrelated", "work", 3, "q", &["Q"], 12.),
    ] {
        data.sync_operator_registration(op);
    }
    assert_eq!(
        replacement_dependency_names(&data, ["B"])
            .into_iter()
            .collect::<Vec<_>>(),
        ["B", "X", "Y", "A", "C", "Z"]
    );
    data.operators["B"].replacement.clear();
    data.operators["A"].group_bindings = vec![
        GroupBinding {
            group: "g".into(),
            replacement: names(&["Free"]),
        },
        GroupBinding {
            group: "h".into(),
            replacement: names(&["Y"]),
        },
    ];
    commit_group_shifts(
        &mut data,
        &[("g".into(), true), ("h".into(), false)]
            .into_iter()
            .collect(),
    );
    let before = replacement_dependency_names(&data, ["C"]);
    assert!(!before.contains("Free") && !before.contains("Y"));
    commit_group_shifts(
        &mut data,
        &[("g".into(), false), ("h".into(), true)]
            .into_iter()
            .collect(),
    );
    assert!(replacement_dependency_names(&data, ["C"]).contains("Y"));
}

#[test]
fn shared_bed_admissions_survive_the_next_group_in_the_same_round() {
    let mut data = Data {
        alpha: true,
        ..Default::default()
    };
    data.policy.alpha = true;
    data.plan.insert("w1".into(), names(&["A"]));
    data.plan.insert("w2".into(), names(&["B"]));
    data.plan
        .insert("dormitory_1".into(), names(&["F", "Free", "Free"]));
    data.dorms = (0..3).map(|i| Dorm::new("dormitory_1", i)).collect();
    data.dorms[0].auto_free = true;
    for op in [
        worker("A", "w1", 0, "first", &["X"], 5.),
        worker("B", "w2", 0, "second", &["Y"], 5.),
        worker("F", "dormitory_1", 0, "first", &["Free"], 24.),
        worker("X", "", -1, "", &[], 24.),
        worker("Y", "", -1, "", &[], 24.),
    ] {
        data.sync_operator_registration(op);
    }
    data.operators["F"].group_bindings = ["first", "third"]
        .into_iter()
        .map(|group| GroupBinding {
            group: group.into(),
            replacement: names(&["Free"]),
        })
        .collect();
    let mut q = Queue::default();
    let plan = resting(&mut data, &mut q, &mut Default::default()).unwrap();
    let reorder = try_reorder(&mut data, &plan).unwrap();
    let projected = project_arrangements(&data, &[&plan, &reorder]);
    assert_eq!(projected.operators["A"].current_room, "dormitory_1");
    assert_eq!(projected.operators["B"].current_room, "dormitory_1");
    assert_ne!(
        projected.operators["A"].current_index,
        projected.operators["B"].current_index
    );
    assert_eq!(plan["w1"], ["X"]);
    assert_eq!(plan["w2"], ["Y"]);
    assert!(data.group_shift_state.is_empty());
}

fn compare_indexed_planning(
    data: &Data,
    cache: &mut ReplacementCache,
    revision: u64,
) -> Option<Plan> {
    let run = |cache: Option<&mut ReplacementCache>| {
        let mut copy = data.clone();
        let mut queue = Queue::default();
        let mut options = RestingOptions::default();
        let result = plan_ordinary_inner(&mut copy, &mut queue, &mut options, cache).unwrap();
        let tasks = queue
            .tasks
            .into_iter()
            .map(|t| {
                (
                    t.kind,
                    t.time_micros,
                    t.plan,
                    t.metadata,
                    t.ordinary_coordination,
                    t.coordination_request_names,
                )
            })
            .collect::<Vec<_>>();
        let beds = copy
            .dorms
            .into_iter()
            .map(|b| (b.position, b.name, b.time_micros))
            .collect::<Vec<_>>();
        (result, tasks, beds, options.diagnostics.0)
    };
    cache.planning.prepare(data, revision);
    let actual = run(Some(cache));
    let expected = run(None);
    assert_eq!(actual, expected);
    actual.0
}

#[test]
fn indexed_ranking_tracks_mood_expiry_positions_and_configuration() {
    let mut data = paired(2);
    let mut cache = ReplacementCache::default();
    data.operators["A"].mood = 20.;
    data.operators["A"].depletion_rate = 2.;
    assert!(
        compare_indexed_planning(&data, &mut cache, 1)
            .unwrap()
            .is_empty()
    );
    data.now_micros = micros(4.);
    assert!(
        !compare_indexed_planning(&data, &mut cache, 1)
            .unwrap()
            .is_empty()
    );
    data.dorm_mood_estimates
        .insert("A".into(), (23., data.now_micros));
    assert!(
        compare_indexed_planning(&data, &mut cache, 1)
            .unwrap()
            .is_empty()
    );
    data.now_micros += micros(1.);
    assert!(
        !compare_indexed_planning(&data, &mut cache, 1)
            .unwrap()
            .is_empty()
    );
    data.operators["A"].set_position("factory", 0);
    assert!(
        compare_indexed_planning(&data, &mut cache, 1)
            .unwrap()
            .is_empty()
    );
    data.operators["A"].set_position("room_1_1", 0);
    data.operators["B"].exhaust_require = true;
    assert!(
        compare_indexed_planning(&data, &mut cache, 2)
            .unwrap()
            .is_empty()
    );
    data.operators["B"].exhaust_require = false;
    assert!(
        !compare_indexed_planning(&data, &mut cache, 3)
            .unwrap()
            .is_empty()
    );
    // Re-registering the same name changes the roster epoch, not the count.
    data.sync_operator_registration(worker("A", "room_1_1", 0, "G", &["X"], 22.));
    assert!(
        compare_indexed_planning(&data, &mut cache, 3)
            .unwrap()
            .is_empty()
    );
    data.operators["B"].mood = 10.;
    assert!(
        !compare_indexed_planning(&data, &mut cache, 3)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn indexed_bed_lookup_rechecks_reservations_and_live_positions() {
    let mut data = paired(2);
    let mut indices = Vec::new();
    data.operators["X"].set_position("dormitory_1", 0);
    data.operators["Y"].set_position("dormitory_1", 1);
    data.dorms[0].name = "X".into();
    data.dorms[1].name = "Y".into();
    let mut check = |data: &Data| {
        let plan = Plan::default();
        let result = reorder::try_reorder_indexed(&mut data.clone(), &plan, Some(&mut indices));
        assert_eq!(result, try_reorder(&mut data.clone(), &plan));
        result.unwrap()
    };
    assert!(check(&data).is_empty());
    data.dorms[0].name = "Y".into();
    data.dorms[1].name = "X".into();
    check(&data);
    data.operators["X"].set_position("dormitory_1", 1);
    data.operators["Y"].set_position("dormitory_1", 0);
    assert!(check(&data).is_empty());
    data.dorms[0].name = "unknown".into();
    assert!(check(&data).is_empty());
}

#[test]
fn singleton_covers_cannot_be_reused_and_conflicts_still_augment() {
    for (a, b, expected) in [
        (vec!["X"], vec!["X"], None),
        (vec!["X"], vec!["Y"], Some(["X", "Y"])),
        (vec!["X", "Y"], vec!["X"], Some(["Y", "X"])),
        (vec!["X"], vec!["X", "Y"], Some(["X", "Y"])),
        (vec!["X", "Y"], vec!["X", "Y"], Some(["Y", "X"])),
    ] {
        let mut data = paired(2);
        data.operators["A"].replacement = names(&a);
        data.operators["B"].replacement = names(&b);
        let mut plan = Plan::default();
        let mut options = RestingOptions {
            fia_targets: names(&["B"]),
            ..Default::default()
        };
        let admitted = get_resting_plan(
            &mut data,
            &names(&["A", "B"]),
            &mut Vec::new(),
            &mut plan,
            &mut options,
        );
        assert_eq!(admitted, expected.is_some());
        if let Some(row) = expected {
            assert_eq!(plan["room_1_1"], row);
        } else {
            assert!(plan.is_empty() && data.dorms.iter().all(|bed| bed.name.is_empty()));
        }
    }
}

#[test]
fn indexed_capacity_respects_protected_and_takeover_beds() {
    let mut data = paired(2);
    data.operators["A"].replacement = names(&["X"]);
    for (i, name) in ["C", "D"].into_iter().enumerate() {
        let mut op = worker(name, "office", i as i32, "", &[], 18.);
        op.set_position("dormitory_1", i as i32);
        data.sync_operator_registration(op);
        data.dorms[i].name = name.into();
    }
    let mut cache = ReplacementCache::default();
    assert!(
        compare_indexed_planning(&data, &mut cache, 1)
            .unwrap()
            .is_empty()
    );
    data.operators["C"].mood = 24.;
    data.operators["D"].mood = 24.;
    compare_indexed_planning(&data, &mut cache, 1);
    // A confirmed low-priority replacement and a completed resident can
    // coexist. A product lock must still protect the reserved destination.
    data.operators["D"].operator_type = "low".into();
    data.operators["D"].mood = 15.;
    data.reserved_product_beds
        .insert(alpha_position("dormitory_1", 1), "D".into());
    compare_indexed_planning(&data, &mut cache, 2);
    data.reserved_product_beds.clear();
    compare_indexed_planning(&data, &mut cache, 2);
}

#[test]
fn compiled_covers_follow_live_positions_reservations_and_request_order() {
    let mut data = paired(2);
    data.operators["A"].replacement = names(&["X"]);
    data.plan["room_1_1"].pop();
    data.plan.insert("room_1_2".into(), names(&["B"]));
    let second = &mut data.operators["B"];
    second.room = "room_1_2".into();
    second.index = 0;
    second.set_position("room_1_2", 0);

    let members = names(&["A", "B"]);
    let compiled = admission::FixedPosts::compile(&data, &members).unwrap();
    let compare = |source: &Data, options: &RestingOptions| {
        let run = |fixed| {
            let mut data = source.clone();
            let mut plan = Plan::default();
            let mut covers = Vec::new();
            let mut admissions = Map::default();
            let ok = admission::alpha_plan(
                &mut data,
                &members,
                &mut covers,
                &mut plan,
                Some("G"),
                &mut admission::AdmissionContext {
                    options,
                    tasks: &options.tasks,
                    admissions: &mut admissions,
                    fixed,
                },
            );
            let rows = plan.into_iter().collect::<Vec<_>>();
            let beds = data
                .dorms
                .into_iter()
                .map(|b| (b.name, b.time_micros))
                .collect::<Vec<_>>();
            (
                ok,
                covers,
                rows,
                admissions.into_iter().collect::<Vec<_>>(),
                beds,
            )
        };
        let actual = run(Some(&compiled));
        assert_eq!(actual, run(None));
        actual
    };

    let mut options = RestingOptions {
        fia_targets: names(&["B"]),
        ..Default::default()
    };
    let initial = compare(&data, &options);
    assert!(initial.0);
    assert_eq!(initial.1, ["Y", "X"]);
    assert_eq!(initial.2[0].0, "room_1_2");
    options.fia_targets.clear();
    assert_eq!(compare(&data, &options).1, ["X", "Y"]);
    data.operators["X"].set_position("dormitory_1", 0);
    data.dorms[0].name = "X".into();
    data.free_room_exclusions.push("X".into());
    compare(&data, &options);
    options.dorm_replacements = Some(Set::from_iter(["X".into()]));
    assert!(!compare(&data, &options).0);
    options.dorm_replacements = None;
    options.reserved_names.insert("Y".into());
    assert!(!compare(&data, &options).0);
    options.reserved_names.clear();
    options.mastery_busy.insert("X".into());
    assert!(!compare(&data, &options).0);
    options.mastery_busy.clear();
    data.operators["X"].set_position("office", 0);
    assert!(!compare(&data, &options).0);
    data.operators["A"].set_position("", -1);
    data.operators["X"].set_position("room_1_1", 0);
    data.dorms[0].reset();
    compare(&data, &options);
    options.tasks.push(Task {
        plan: Plan::from_iter([("dormitory_1".into(), names(&["B", "Current"]))]),
        ..Task::new(Kind::ShiftOff, 1)
    });
    compare(&data, &options);
}

#[test]
fn compiled_cover_mask_falls_back_for_conflicting_and_out_of_range_ids() {
    let mut data = paired(2);
    let members = names(&["A", "B"]);
    assert!(admission::FixedPosts::compile(&data, &members).is_none());
    data.operators["A"].replacement = names(&["Y"]);
    assert!(admission::FixedPosts::compile(&data, &members).is_none());
    data.operators["A"].replacement = names(&["B"]);
    assert!(admission::FixedPosts::compile(&data, &members).is_none());
    for i in data.operators.len()..=127 {
        data.sync_operator_registration(worker(&format!("cover{i}"), "", -1, "", &[], 24.));
    }
    data.operators["A"].replacement = names(&["cover127"]);
    assert!(admission::FixedPosts::compile(&data, &members).is_some());
    let mut cache = ReplacementCache::default();
    compare_indexed_planning(&data, &mut cache, 1);
    data.sync_operator_registration(worker("cover128", "", -1, "", &[], 24.));
    data.operators["A"].replacement = names(&["cover128"]);
    assert!(admission::FixedPosts::compile(&data, &members).is_none());
    compare_indexed_planning(&data, &mut cache, 2);
}
