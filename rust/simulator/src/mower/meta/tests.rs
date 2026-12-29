use super::*;
use crate::mower::data::{Dorm, GroupBinding};
use crate::mower::queue::{ExecutionFailure, Kind, SchedulingOptions};
use crate::{Map, Plan, Set, micros};
use serde_json::json;

fn group_fixture(times: &[f64]) -> Data {
    let mut data = Data {
        alpha: true,
        ..Data::default()
    };
    let mut row = vec![];
    for (idx, &hours) in times.iter().enumerate() {
        let name = ((b'A' + idx as u8) as char).to_string();
        data.sync_operator_registration(Op {
            room: "central".into(),
            index: idx as i32,
            operator_type: "high".into(),
            resting_priority: "high".into(),
            group: "G".into(),
            current_room: "dormitory_1".into(),
            current_index: idx as i32,
            mood: 12.,
            time_stamp_micros: Some(0),
            ..Op::new(&name)
        });
        data.dorms.push(Dorm {
            position: ("dormitory_1".into(), idx),
            name: name.clone(),
            time_micros: hours.is_finite().then(|| micros(hours)),
            auto_free: false,
        });
        row.push(name);
    }
    data.group_shift_state.insert("G".into(), true);
    data.plan.insert("central".into(), row);
    data.plan
        .insert("dormitory_1".into(), vec!["Free".into(); times.len()]);
    data
}

#[test]
fn gap_threshold_and_cap_apply_to_automatic_wait_only() {
    let mut data = group_fixture(&[1., 2.]);
    data.group_mood_gap_max_extra_wait_hours = 1.;
    assert_eq!(group_recovery_deadline(&mut data, "G"), Deadline::default());
    data.dorms[1].time_micros = Some(micros(2.) + 1);
    let cap = micros(2.) - EIGHT_MINUTES;
    assert_eq!(
        group_recovery_deadline(&mut data, "G").time_micros,
        Some(cap)
    );
    data.now_micros = cap - 1;
    assert_eq!(
        group_recovery_deadline(&mut data, "G").required_names,
        ["A", "B"]
    );
    data.now_micros = cap;
    assert!(
        group_recovery_deadline(&mut data, "G")
            .required_names
            .is_empty()
    );
    data.operators["B"].rest_in_full = true;
    data.dorms[1].time_micros = Some(micros(6.));
    assert_eq!(
        group_recovery_deadline(&mut data, "G"),
        Deadline {
            required_names: vec!["B".into()],
            time_micros: Some(micros(6.))
        }
    );
}

#[test]
fn unknown_priority_anchor_delays_cap_and_exclusion_clears_memory() {
    let mut d = group_fixture(&[1., f64::NAN, 4.]);
    d.group_mood_gap_max_extra_wait_hours = 1.;
    d.operators["A"].resting_priority = "low".into();
    d.operators["B"].rest_in_full = true;
    d.operators["C"].resting_priority = "low".into();
    let deadline = group_recovery_deadline(&mut d, "G");
    assert_eq!(deadline.required_names, ["B", "A", "C"]);
    assert_eq!(deadline.time_micros, Some(micros(4.)));
    assert!(d.group_recovery_return_micros.is_empty());
    d.dorms[1].time_micros = Some(micros(3.));
    assert_eq!(
        group_recovery_deadline(&mut d, "G").time_micros,
        Some(micros(4.) - EIGHT_MINUTES)
    );
    d.group_mood_gap_exclusions.push("G".into());
    assert_eq!(group_recovery_deadline(&mut d, "G").required_names, ["B"]);
    assert!(d.group_recovery_return_micros.is_empty() && d.group_recovery_full_members.is_empty());
}

#[test]
fn gap_members_retain_order_and_capacity_until_membership_changes() {
    let mut data = group_fixture(&[1., 3., 5.]);
    let expected = group_recovery_deadline(&mut data, "G");
    let members = data.group_recovery_full_members["G"].as_ptr();
    let anchor = data.group_recovery_return_micros["G"];
    assert_eq!(expected.required_names, ["A", "B", "C"]);
    assert_eq!(group_recovery_deadline(&mut data, "G"), expected);
    assert_eq!(members, data.group_recovery_full_members["G"].as_ptr());
    data.operators["B"].set_position("central", 1);
    assert_eq!(
        group_recovery_deadline(&mut data, "G").required_names,
        ["A", "C"]
    );
    assert_eq!(data.group_recovery_full_members["G"], ["A", "C"]);
    data.operators["A"].set_position("central", 0);
    data.operators["C"].set_position("central", 2);
    assert_eq!(group_recovery_deadline(&mut data, "G"), Deadline::default());
    assert!(data.group_recovery_full_members["G"].is_empty());
    assert_eq!(data.group_recovery_return_micros["G"], anchor);
    data.operators["A"].set_position("dormitory_1", 0);
    assert_eq!(
        group_recovery_deadline(&mut data, "G").required_names,
        ["A"]
    );
}

#[test]
fn multi_binding_independent_rest_standby_and_workaholic_are_not_anchors() {
    let mut d = group_fixture(&[1., 4., 12., 13., 14., 15.]);
    d.operators["C"].resting_priority = "standby".into();
    d.operators["D"].workaholic = true;
    d.operators["E"].room = "dormitory_2".into();
    d.operators["F"].group_bindings = vec![
        GroupBinding {
            group: "G".into(),
            ..Default::default()
        },
        GroupBinding::default(),
    ];
    let workers = group_recovery_workers(&d, "G");
    assert_eq!(
        workers
            .iter()
            .map(|op| op.name.as_str())
            .collect::<Vec<_>>(),
        ["A", "B"]
    );
    assert_eq!(
        group_recovery_deadline(&mut d, "G").time_micros,
        Some(micros(4.))
    );
}

#[test]
fn near_full_requires_a_valid_read_and_a_future_deadline() {
    let mut d = group_fixture(&[1.]);
    let options = SchedulingOptions::default();
    d.now_micros = micros(1.) - 90 * SECOND;
    let ready = |data: &Data| recovery_ready(data, data.operators.get("A"), &options);
    assert!(ready(&d));
    d.now_micros -= 1;
    assert!(!ready(&d));
    d.now_micros += 1;
    d.operators["A"].mood_is_prediction = true;
    assert!(!ready(&d));
    d.operators["A"].mood_is_prediction = false;
    d.dorm_mood_estimates
        .insert("A".into(), (22., d.now_micros));
    assert!(!ready(&d));
    d.dorm_mood_estimates.clear();
    d.now_micros = micros(1.);
    assert!(!ready(&d));
    d.operators["A"].mood = 24.;
    assert!(ready(&d));
}

#[test]
fn unchanged_queue_preserves_identity_and_stable_ties_until_metadata_changes() {
    let mut data = group_fixture(&[1., 2.]);
    data.group_rest_in_full_on_mood_gap = false;
    data.operators["A"].resting_priority = "low".into();
    let retained = Task {
        execution_retained: true,
        ..Task::new(Kind::NotSpecific, micros(1.))
    };
    let a = Task::new(Kind::NotSpecific, micros(3.));
    let b = Task::new(Kind::NotSpecific, micros(3.));
    let mut queue = Queue {
        tasks: vec![retained.clone(), a.clone(), b.clone()],
    };
    for _ in 0..2 {
        plan_metadata(&mut data, &mut queue, None).unwrap();
    }
    let shift = queue
        .iter()
        .find(|t| t.kind == Kind::ShiftOn)
        .unwrap()
        .clone();
    let due = micros(2.) - EIGHT_MINUTES;
    assert_eq!(shift.time_micros, due);
    let ids = [shift.id, b.id, a.id, retained.id];
    queue.tasks = vec![retained, b, shift, a];
    plan_metadata(&mut data, &mut queue, None).unwrap();
    assert_eq!(queue.iter().map(|t| t.id).collect::<Vec<_>>(), ids);
    queue[0].time_micros += 1;
    plan_metadata(&mut data, &mut queue, None).unwrap();
    assert_eq!(queue[0].time_micros, due);
    assert_ne!(queue[0].id, ids[0]);
    data.dorms[1].time_micros = Some(micros(2.5));
    plan_metadata(&mut data, &mut queue, None).unwrap();
    assert_eq!(queue[0].time_micros, micros(2.5) - EIGHT_MINUTES);
}

#[test]
fn previous_return_used_once_only_for_same_bed_version() {
    let mut data = group_fixture(&[2.]);
    let mut queue = Queue::default();
    plan_metadata(&mut data, &mut queue, None).unwrap();
    let due = micros(2.) - EIGHT_MINUTES;
    assert_eq!(queue[0].time_micros, due);
    data.dorms[0].time_micros = None;
    for _ in 0..3 {
        plan_metadata(&mut data, &mut queue, None).unwrap();
        assert_eq!(queue[0].time_micros, due);
    }
    data.operators["A"].set_position("", -1);
    data.operators["A"].set_position("dormitory_1", 0);
    plan_metadata(&mut data, &mut queue, None).unwrap();
    assert!(queue.is_empty());
}

#[test]
fn history_prefers_the_last_work_assignment_even_if_stale() {
    for fixed in [true, false] {
        let mut data = group_fixture(&[f64::NAN]);
        if !fixed {
            data.waiting_recovery_names.insert("outside".into());
        }
        let make = |room: &str, hours: f64, stale: bool| {
            let mut task = Task::new(Kind::ShiftOn, micros(hours));
            task.plan.insert(room.to_string(), vec!["A".to_string()]);
            if stale {
                std::sync::Arc::make_mut(&mut task.recovery_position_versions)
                    .insert("A".to_string(), usize::MAX);
            }
            task
        };
        let mut q = Queue {
            tasks: vec![
                make("central", 3., false),
                make("backup", 4., false),
                make("dormitory_1", 5., true),
            ],
        };
        plan_metadata(&mut data, &mut q, None).unwrap();
        assert_eq!(q[0].time_micros, micros(4.));
        q.tasks.push(make("backup", 5., true));
        plan_metadata(&mut data, &mut q, None).unwrap();
        assert!(q.is_empty());
    }
}

fn release_fixture(count: usize) -> Data {
    let mut data = Data {
        alpha: true,
        free_room: true,
        now_micros: micros(1.),
        ..Data::default()
    };
    data.plan
        .insert("dormitory_1".into(), vec!["Free".into(); count]);
    for idx in 0..count {
        let name = ((b'A' + idx as u8) as char).to_string();
        data.sync_operator_registration(Op {
            current_room: "dormitory_1".into(),
            current_index: idx as i32,
            mood: 24.,
            time_stamp_micros: Some(data.now_micros - SECOND),
            depletion_rate: 0.5,
            ..Op::new(&name)
        });
        data.dorms.push(Dorm {
            position: ("dormitory_1".into(), idx),
            name,
            time_micros: Some(micros(2.)),
            auto_free: false,
        });
    }
    data
}

#[test]
fn merged_release_checks_observed_mood_and_each_original_slot() {
    let mut data = release_fixture(3);
    let mut q = Queue::default();
    plan_metadata(&mut data, &mut q, None).unwrap();
    assert_eq!(q.len(), 1);
    let mut task = q.pop().unwrap();
    assert_eq!(task.time_micros, data.now_micros);
    assert_eq!(task.release_dorm_targets().len(), 3);
    data.operators["B"].mood = 23.9;
    data.operators["C"].set_position("dormitory_2", 2);
    assert!(prepare_release(&mut data, &mut q, &mut task, &SchedulingOptions::default()).unwrap());
    assert_eq!(task.metadata, "A");
    assert_eq!(task.plan["dormitory_1"], ["Free", "Current", "Current"]);
    assert_eq!(q.len(), 1);
    assert_eq!(
        (&q[0].metadata, q[0].time_micros),
        (&"B".to_owned(), micros(2.))
    );
    assert_eq!(q[0].plan["dormitory_1"], ["Current", "Free", "Current"]);
}

#[test]
fn overdue_mandatory_member_preserves_whole_release_before_deferral() {
    let mut data = release_fixture(2);
    let mut q = Queue::default();
    plan_metadata(&mut data, &mut q, None).unwrap();
    let mut task = q.pop().unwrap();
    let before = task.clone();
    data.operators["A"].mood = 23.;
    data.operators["B"].mood_is_prediction = true;
    data.operators["B"].rest_in_full = true;
    data.dorms[1].time_micros = Some(data.now_micros);
    let error =
        prepare_release(&mut data, &mut q, &mut task, &SchedulingOptions::default()).unwrap_err();
    assert!(error.to_string().contains("尚未确认回满心情"));
    assert_eq!(task.plan, before.plan);
    assert_eq!(task.metadata, before.metadata);
    assert!(q.is_empty());
}

#[test]
fn personal_limit_can_depart_early_and_stale_limit_is_rejected() {
    let mut data = release_fixture(1);
    let op = &mut data.operators["A"];
    op.rest_mood_limit = true;
    op.upper_limit = 12.;
    op.mood = 11.8;
    op.rest_in_full = true;
    let mut q = Queue::default();
    plan_metadata(&mut data, &mut q, None).unwrap();
    let mut task = q.pop().unwrap();
    assert!(task.strict_mood_limit);
    assert_eq!(task.mood_limit, Some(12.));
    assert!(prepare_release(&mut data, &mut q, &mut task, &SchedulingOptions::default()).unwrap());
    assert_eq!(data.operators["A"].mood, 11.8);
    data.operators["A"].upper_limit = 20.;
    assert!(!prepare_release(&mut data, &mut q, &mut task, &SchedulingOptions::default()).unwrap());
    assert!(task.plan.is_empty());
}

#[test]
fn urgent_support_belongs_to_complete_original_request_after_real_admission() {
    let mut d = group_fixture(&[1., 2.]);
    d.operators["A"].group = "a".into();
    d.operators["B"].group = "b".into();
    d.operators["A"].set_position("central", 0);
    d.sync_operator_registration(Op {
        current_room: "central".into(),
        current_index: 1,
        ..Op::new("Y")
    });
    let positions: Map<_> = d
        .operators
        .values()
        .map(|op| (op.name.clone(), (op.current_room.clone(), op.current_index)))
        .collect();
    d.operators["B"].set_position("central", 1);
    d.operators["Y"].set_position("", -1);
    let mut support = Task {
        exhaust_support: true,
        coordination_request_names: vec!["A".into()],
        ..Task::new(Kind::SelfCorrection, 0)
    };
    let original = Task {
        metadata: "A".into(),
        coordination_request_names: vec!["A".into()],
        ..Task::new(Kind::ExhaustOff, 0)
    };
    let partial = Task {
        coordination_request_names: vec!["A".into(), "B".into()],
        ..Task::new(Kind::ExhaustOff, 0)
    };
    let mut pending = vec![Task::new(Kind::ExhaustOff, micros(2.)), partial, original];
    record_urgent_support(&d, &mut support, &mut pending, &positions);
    assert!(
        pending[0].details.urgent_recovery_support_names.is_empty()
            && pending[1].details.urgent_recovery_support_names.is_empty()
    );
    assert_eq!(pending[2].details.urgent_recovery_support_names, ["B"]);
    assert_eq!(pending[2].details.urgent_recovery_reserved_names, ["Y"]);
    assert_eq!(
        pending[2].details.urgent_recovery_reserved_slots,
        ["dormitory_1\u{0}1"]
    );
    record_urgent_recovery(&mut d, &support, &pending);
    assert!(d.urgent_recovery_supporters.is_empty());
    d.operators["A"].set_position("dormitory_1", 0);
    record_urgent_recovery(&mut d, &support, &pending);
    assert!(urgent_recall_blocked(&d, &["B".into()], &Set::default()));
    d.operators["A"].mood = 24.;
    d.operators["A"].mood_is_prediction = true;
    reconcile_urgent_recovery(&mut d);
    assert!(d.urgent_recovery_supporters.contains_key("A"));
    d.operators["A"].mood_is_prediction = false;
    reconcile_urgent_recovery(&mut d);
    assert!(d.urgent_recovery_supporters.is_empty());
}

#[test]
fn retained_slots_expand_to_groups_but_incidental_dorm_reorder_does_not_block_returns() {
    let mut d = group_fixture(&[1., 2.]);
    d.operators["B"].resting_priority = "standby".into();
    d.plan["dormitory_1"].push("Free".into());
    let mut task = Task {
        execution_failure: Some(Box::<ExecutionFailure>::default()),
        plan: serde_json::from_value(json!({"other":["X"],"dormitory_1":["Y","Current","B"]}))
            .unwrap(),
        ..Task::new(Kind::ShiftOff, -SECOND)
    };
    task.execution_failure
        .as_mut()
        .unwrap()
        .snapshot
        .observations
        .insert("A".into(), ("dormitory_1".into(), 0, Some(0)));
    task.details
        .group_shift_transitions
        .insert("G".into(), true);
    let pending = std::slice::from_ref(&task);
    let all = retained_task_reservations(&d, pending, None, &Set::default(), None);
    assert!(["A", "B", "X", "Y"].iter().all(|n| all.names.contains(*n)));
    assert!(all.slots.contains("dormitory_1\u{0}1"));
    let returning: Set = ["G".to_owned()].into_iter().collect();
    let released = retained_task_reservations(&d, pending, None, &returning, None);
    assert!(!released.names.contains("A") && !released.names.contains("B"));
    assert!(released.names.contains("X") && released.names.contains("Y"));
    let mut plan: Plan =
        serde_json::from_value(json!({"other":["X"],"central":["A","B"]})).unwrap();
    suppress_retained_arrangements(&d, &mut plan, pending, &Default::default());
    assert_eq!(json!(plan), json!({"central":["A","B"]}));
    d.operators["A"].set_position("central", 0);
    d.operators["B"].set_position("central", 1);
    reconcile_retained_recovery(&d, &mut task);
    assert_eq!(task.plan["dormitory_1"], ["Y", "Current", "Current"]);
    assert!(task.details.group_shift_transitions.is_empty());
    assert_eq!(task.time_micros, -SECOND);
}

#[test]
fn split_tracks_transitive_group_and_occupant_dependencies() {
    let mut d = group_fixture(&[1., 2.]);
    d.operators["A"].room = "room_a".into();
    d.operators["B"].room = "room_b".into();
    d.operators["B"].index = 0;
    d.sync_operator_registration(Op {
        group: "H".into(),
        current_room: "room_b".into(),
        current_index: 0,
        ..Op::new("X")
    });
    d.sync_operator_registration(Op {
        group: "H".into(),
        room: "room_c".into(),
        index: 0,
        ..Op::new("C")
    });
    d.sync_operator_registration(Op {
        room: "room_d".into(),
        index: 0,
        ..Op::new("D")
    });
    let mut task = Task {
        plan: serde_json::from_value(
            json!({"room_c":["C"],"room_a":["A"],"room_b":["B"],"room_d":["D"]}),
        )
        .unwrap(),
        ..Task::new(Kind::ShiftOn, 1234)
    };
    std::sync::Arc::make_mut(&mut task.recovery_position_versions).insert("A".into(), 11);
    std::sync::Arc::make_mut(&mut task.recovery_position_versions).insert("D".into(), 12);
    let mut pending = vec![];
    let unfinished: Set = ["A".to_owned()].into_iter().collect();
    split_recovery_task(&d, &mut task, &mut pending, &unfinished);
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].time_micros, 1234);
    assert_eq!(json!(pending[0].plan), json!({"room_d":["D"]}));
    assert_eq!(
        json!(pending[0].recovery_position_versions),
        json!({"D":12})
    );
    assert_eq!(task.plan.len(), 3);
    assert!(task.plan.contains_key("room_c"));
}

#[test]
fn partial_execution_preserves_ordinary_queue_while_updating_personal_release() {
    for backup in [false, true] {
        let mut data = group_fixture(&[3.]);
        data.operators["A"].rest_mood_limit = true;
        let mut active = Task::new(Kind::ShiftOn, micros(1.));
        if backup {
            active.backup_shift_active = true;
        } else {
            active
                .details
                .group_shift_expected
                .insert("central\u{0}0".into(), "A".into());
        }
        let ordinary = Task::new(Kind::ShiftOn, micros(8.));
        let old = Task {
            strict_mood_limit: true,
            metadata: "A".into(),
            ..Task::new(Kind::ReleaseDorm, micros(9.))
        };
        let ids = [active.id, ordinary.id, old.id];
        let mut queue = Queue {
            tasks: vec![active, ordinary, old],
        };
        plan_metadata(&mut data, &mut queue, None).unwrap();
        assert_eq!(queue.len(), 3);
        assert_eq!(queue[0].id, ids[0]);
        assert_eq!(queue[1].id, ids[1]);
        assert_ne!(queue[2].id, ids[2]);
        assert!(queue[2].strict_mood_limit);
        assert_eq!(queue[2].time_micros, micros(3.));
    }
}

#[test]
fn unknown_full_member_preserves_old_later_deadline() {
    let mut data = group_fixture(&[2., 4.]);
    for op in data.operators.values_mut() {
        op.rest_in_full = true;
    }
    let mut q = Queue::default();
    plan_metadata(&mut data, &mut q, None).unwrap();
    assert_eq!(q[0].time_micros, micros(4.));
    data.dorms[1].time_micros = None;
    plan_metadata(&mut data, &mut q, None).unwrap();
    assert_eq!(q[0].time_micros, micros(4.));
    data.dorms[1].time_micros = Some(micros(3.));
    plan_metadata(&mut data, &mut q, None).unwrap();
    assert_eq!(q[0].time_micros, micros(3.));
}

#[test]
fn explicit_work_slots_override_unfinished_returns_but_not_other_rooms() {
    let mut d = group_fixture(&[2., 4.]);
    d.operators["B"].rest_in_full = true;
    let mut task = Task::new(Kind::ShiftOn, 0);
    task.plan
        .insert("central".into(), vec!["A".into(), "Current".into()]);
    let options = SchedulingOptions::default();
    let unfinished = unfinished_return_members(&mut d, &task, &options);
    assert!(unfinished.contains("B"));
    task.details
        .backup_explicit_slots
        .insert("central\u{0}0".into());
    assert!(unfinished_return_members(&mut d, &task, &options).is_empty());
    task.plan["central"][1] = "B".into();
    assert!(unfinished_return_members(&mut d, &task, &options).contains("B"));
}

#[test]
fn fixed_returns_match_general_planning_with_ties_and_changes() {
    for flags in 0..64 {
        let mut d = group_fixture(&[2., 3., 2., 2., 4., 2., 2.]);
        d.plan.clear();
        for (idx, (group, room)) in [
            ("X", "trade"),
            ("Y", "trade"),
            ("X", "power"),
            ("", "power"),
            ("Y", "central"),
            ("", "central"),
            ("Z", "central"),
        ]
        .iter()
        .enumerate()
        {
            let op = &mut d.operators[idx];
            op.room = room.to_string();
            op.group = group.to_string();
            let row = d.plan.entry(op.room.clone()).or_default();
            op.index = row.len() as i32;
            row.push(op.name.clone());
        }
        d.plan.insert("dormitory_1".into(), vec!["Free".into(); 7]);
        d.group_rest_in_full_on_mood_gap = flags & 1 != 0;
        d.group_mood_gap_max_extra_wait_hours = if flags & 2 == 0 { 0. } else { 1. };
        d.adjust_for_run_orders = flags & 4 == 0;
        if flags & 8 != 0 {
            d.operators["A"].rest_in_full = true;
            d.operators["E"].rest_in_full = true;
        }
        if flags & 16 != 0 {
            d.operators["C"].resting_priority = "standby".into();
            d.operators["F"].resting_priority = "low".into();
        }
        if flags & 32 != 0 {
            d.now_micros = micros(5.);
            d.dorms.reverse();
        }
        let mut other = d.clone();
        // A wait with no matching physical or planned operator sends the entire
        // candidate through shared admission without changing any plan slot.
        other
            .waiting_recovery_names
            .insert("unassigned-name".into());
        let mut fast = Queue {
            tasks: vec![
                Task::new(Kind::RunOrder, micros(2.) - EIGHT_MINUTES),
                Task::new(Kind::NotSpecific, micros(2.)),
            ],
        };
        let mut general = fast.clone();
        for round in 0..4 {
            if round == 2 {
                d.dorms[1].time_micros = None;
                d.dorms[2].time_micros = Some(micros(3.));
                other.dorms.clone_from(&d.dorms);
            }
            if round == 3 {
                d.operators["A"].set_position("", -1);
                other.operators["A"].set_position("", -1);
                d.dorms
                    .iter_mut()
                    .find(|b| b.name == "A")
                    .unwrap()
                    .name
                    .clear();
                other.dorms.clone_from(&d.dorms);
            }
            assert!(super::fixed::FixedReturns::default().prepare(&d, &fast));
            assert!(!super::fixed::FixedReturns::default().prepare(&other, &general));
            plan_metadata(&mut d, &mut fast, None).unwrap();
            plan_metadata(&mut other, &mut general, None).unwrap();
            let tasks = |queue: &Queue| {
                queue
                    .iter()
                    .map(|task| {
                        // Serialize ordered room entries explicitly. Map equality alone
                        // would not catch a difference in the order rooms are read.
                        json!([
                            task.kind.key(),
                            task.time_micros,
                            task.metadata,
                            task.plan.iter().collect::<Vec<_>>(),
                            task.recovery_position_versions.iter().collect::<Vec<_>>()
                        ])
                    })
                    .collect::<Vec<_>>()
            };
            assert_eq!(tasks(&fast), tasks(&general), "case {flags} round {round}");
            assert_eq!(
                d.group_recovery_full_members,
                other.group_recovery_full_members
            );
            assert_eq!(
                d.group_recovery_return_micros,
                other.group_recovery_return_micros
            );
        }
    }
}

#[test]
fn recycled_rows_preserve_allocation_but_never_old_task_identity_or_extra_actions() {
    let mut d = group_fixture(&[2., 3.]);
    d.group_rest_in_full_on_mood_gap = false;
    let mut q = Queue::default();
    plan_metadata(&mut d, &mut q, None).unwrap();
    let first = q[0].id;
    let allocation = q[0].plan["central"].as_ptr();
    // The row is still correct but an edited version map is backwards.
    std::sync::Arc::make_mut(&mut q[0].recovery_position_versions).swap_indices(0, 1);
    d.dorms[0].time_micros = Some(micros(2.5));
    plan_metadata(&mut d, &mut q, None).unwrap();
    assert_ne!(q[0].id, first);
    assert_eq!(q[0].plan["central"].as_ptr(), allocation);
    assert_eq!(q[0].time_micros, micros(2.5) - EIGHT_MINUTES);
    assert!(
        q[0].recovery_position_versions
            .keys()
            .map(String::as_str)
            .eq(["A", "B"])
    );
    q[0].plan.insert("other".into(), vec!["unrelated".into()]);
    d.dorms[0].time_micros = Some(micros(1.5));
    plan_metadata(&mut d, &mut q, None).unwrap();
    assert_eq!(q[0].plan.len(), 1);
    assert_eq!(q[0].plan["central"], ["A", "B"]);
    assert_eq!(q[0].time_micros, micros(1.5) - EIGHT_MINUTES);
}

#[test]
fn fills_need_a_target_and_every_bed_vacant_except_for_protected_restores() {
    let mut d = group_fixture(&[2.]);
    for index in 1..4 {
        d.plan["dormitory_1"].push("Free".into());
        d.dorms.push(Dorm {
            position: ("dormitory_1".into(), index),
            ..Dorm::default()
        });
    }
    let make = |kind, targets: &[usize]| {
        let mut t = Task::new(kind, 0);
        let mut row: Vec<String> = vec!["Current".into(); 4];
        for &target in targets {
            row[target] = "X".into();
        }
        t.plan.insert("dormitory_1".into(), row);
        t
    };
    let manual = make(Kind::NotSpecific, &[2]);
    let valid = make(Kind::FillDorm, &[1, 3]);
    let mut restored = make(Kind::FillDorm, &[0]);
    restored.details.dorm_recovery_restore.push("A".into());
    let mut locked = make(Kind::FillDorm, &[2]);
    locked.product_shift_locked = true;
    let mut separate = make(Kind::FillDorm, &[0]);
    separate.details.dorm_fill_plan = make(Kind::FillDorm, &[3]).plan;
    let expected = [manual.id, valid.id, restored.id, locked.id, separate.id];
    let mut q = Queue {
        tasks: vec![
            manual,
            make(Kind::FillDorm, &[]),
            make(Kind::FillDorm, &[0]),
            valid,
            make(Kind::FillDorm, &[1, 2]),
            restored,
            locked,
            separate,
        ],
    };
    plan_metadata(&mut d, &mut q, None).unwrap();
    assert!(
        q.iter()
            .filter(|t| t.kind != Kind::ShiftOn)
            .map(|t| t.id)
            .eq(expected)
    );
}

#[test]
fn preferred_owner_scan_honors_protected_replacements() {
    for fixed in [true, false] {
        for protected in [true, false] {
            let mut d = group_fixture(&[2.]);
            d.operators["A"].replacement = vec!["X".into(), "Y".into()];
            d.sync_operator_registration(Op {
                time_stamp_micros: Some(0),
                ..Op::new("X")
            });
            d.sync_operator_registration(Op {
                time_stamp_micros: Some(0),
                current_room: "central".into(),
                current_index: 0,
                ..Op::new("Y")
            });
            if !fixed {
                d.waiting_recovery_names.insert("outside".into());
            }
            if protected {
                d.reserved_product_replacements.insert("X".into());
            }
            let mut q = Queue::default();
            assert_eq!(super::fixed::FixedReturns::default().prepare(&d, &q), fixed);
            plan_metadata(&mut d, &mut q, None).unwrap();
            let restore = q.iter().find(|task| task.preferred_replacement_restore);
            assert_eq!(restore.is_some(), !protected);
            if let Some(task) = restore {
                assert_eq!(task.kind, Kind::SelfCorrection);
                assert_eq!(task.plan["central"], ["X"]);
            }
        }
    }
}

#[test]
fn retained_order_is_stable_after_active_run_order_ties() {
    let mut data = Data {
        alpha: true,
        adjust_for_run_orders: false,
        ..Data::default()
    };
    let make_retained = |kind, time| Task {
        execution_retained: true,
        ..Task::new(kind, time)
    };
    let retained = make_retained(Kind::ReleaseDorm, 100);
    let earlier = make_retained(Kind::ShiftOn, -100);
    let active = Task::new(Kind::NotSpecific, 1);
    let order = Task::new(Kind::RunOrder, 1);
    let expected = [active.id, order.id, retained.id, earlier.id];
    let mut queue = Queue {
        tasks: vec![retained, order, earlier, active],
    };
    plan_metadata(&mut data, &mut queue, None).unwrap();
    assert!(queue.iter().map(|t| t.id).eq(expected));
}
