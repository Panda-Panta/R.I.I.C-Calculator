use super::*;
use serde_json::json;

fn input_tasks(input: &Value) -> Vec<Task> {
    input
        .as_array()
        .unwrap()
        .iter()
        .map(|v| {
            let hours = v["time"]
                .as_f64()
                .unwrap_or_else(|| v["seconds"].as_f64().unwrap() / 3600.);
            Task {
                kind: Kind::from_key(v["type"].as_str().unwrap()),
                time_micros: micros(hours),
                metadata: v["metadata"].as_str().unwrap().into(),
                adjusted: v["adjusted"].as_bool().unwrap_or(false),
                strict_mood_limit: v["strict"].as_bool().unwrap_or(false),
                plan: v
                    .get("plan")
                    .map(|p| serde_json::from_value(p.clone()).unwrap())
                    .unwrap_or_default(),
                ..Task::default()
            }
        })
        .collect()
}

fn ids(tasks: &[Task]) -> Vec<u64> {
    tasks.iter().map(|t| t.id).collect()
}

#[test]
fn pinned_mower_schedules() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../src/scheduler/fixtures/mower-task-scheduling-alpha.json"
    ))
    .unwrap();
    for case in fixture["cases"].as_array().unwrap() {
        let input = &case["input"];
        let mut tasks = input_tasks(&input["tasks"]);
        let original = ids(&tasks);
        let locate = |id| original.iter().position(|&n| id == n).unwrap();
        let mut options = SchedulingOptions::from_config(input);
        options.maintenance = options.maintenance.map(|(a, b)| (a * SECOND, b * SECOND));
        let conflict = schedule_tasks(&mut tasks, input["nowMicros"].as_i64().unwrap(), &options)
            .map(|(a, b)| [locate(a), locate(b)]);
        let rows:Vec<_>=tasks.iter().map(|task|json!({
            "originalIndex":locate(task.id),"type":task.kind.key(),"timeMicros":task.time_micros,
            "metadata":task.metadata,"adjusted":task.adjusted,"plan":task.plan
        })).collect();
        assert_eq!(
            json!({"tasks":rows,"conflict":conflict}),
            case["output"],
            "{}",
            case["name"]
        );
    }
}

#[test]
fn pinned_alpha_protection() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../src/scheduler/fixtures/mower-alpha-task-protection.json"
    ))
    .unwrap();
    let options = SchedulingOptions {
        alpha: true,
        ..Default::default()
    };
    for case in fixture["cases"].as_array().unwrap() {
        let mut tasks = input_tasks(&case["input"]);
        let original = ids(&tasks);
        if case["name"] == "fill-simplification" {
            tasks[0]
                .details
                .dorm_fill_plan
                .insert("dormitory_1".into(), vec!["Current".into(), "B".into()]);
        }
        schedule_tasks(&mut tasks, 0, &options);
        if case["name"] == "strict-deadline-stable" {
            schedule_tasks(&mut tasks, 0, &options);
        }
        let rows:Vec<_>=tasks.iter().map(|task|json!({
            "index":original.iter().position(|&id|id==task.id),"type":task.kind.key(),"timeMicros":task.time_micros,
            "metadata":task.metadata,"plan":task.plan,"simple":task.simple_dorm_fill,"targets":task.release_dorm_targets()
        })).collect();
        assert_eq!(json!(rows), case["output"], "{}", case["name"]);
    }
}

#[test]
fn pinned_run_order_refresh() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../../../src/scheduler/fixtures/mower-run-order-refresh-alpha.json"
    ))
    .unwrap();
    for case in fixture["queries"].as_array().unwrap() {
        let spec = refresh_trading_spec(
            case["name"].as_str().unwrap(),
            &crate::strings(&case["rules"]),
        );
        assert_eq!(json!(spec), case["output"]);
    }
    for case in fixture["cases"].as_array().unwrap() {
        let input = &case["input"];
        let mut q = Queue {
            tasks: input_tasks(&input["tasks"]),
        };
        let original = ids(&q);
        refresh_run_order_time(&mut q, 0, input["room"].as_str().unwrap());
        let rows:Vec<_>=q.iter().map(|task|json!({
            "originalIndex":original.iter().position(|&id|id==task.id),"type":task.kind.key(),
            "timeMicros":task.time_micros,"metadata":task.metadata
        })).collect();
        assert_eq!(json!(rows), case["output"], "{}", case["name"]);
    }
}

#[test]
fn queue_preserves_identity_and_strict_clock_edges() {
    let a = Task {
        metadata: "A,B".into(),
        ..Task::new(Kind::ShiftOn, micros(2.))
    };
    let b = Task::new(a.kind, a.time_micros);
    assert_ne!(a.id, b.id);
    assert!(a.equals(&b));
    let mut q = Queue {
        tasks: vec![a.clone(), b.clone(), a.clone()],
    };
    let query = Query {
        time_micros: Some(a.time_micros),
        ..Query::default()
    };
    assert!(q.find(query.clone()).is_none());
    assert!(
        q.find(Query {
            comparison: '>',
            ..query
        })
        .is_none()
    );
    let eq = Query {
        time_micros: Some(a.time_micros + 1_499_999),
        comparison: '=',
        metadata: "B",
        ..query
    };
    assert_eq!(q.find(eq.clone()).unwrap().id, a.id);
    assert!(
        q.find(Query {
            time_micros: Some(a.time_micros + 1_500_000),
            ..eq
        })
        .is_none()
    );
    q.consume(a.id);
    assert_eq!(ids(&q), vec![b.id]);
    q.remove_derived(false);
    q.push(Task::new(Kind::RefreshTime, MINUTE));
    assert!(q.ensure_fallback(0, true).is_none());
    assert_eq!(
        q.ensure_fallback(0, false).unwrap().time_micros,
        micros(2.5)
    );
    assert!(q.ensure_fallback(0, false).is_none());
}

#[test]
fn explicit_maintenance_windows_and_daily_reset_preserve_order() {
    let reset = micros(13.);
    let now = micros(12.);
    assert_eq!(next_daily_reset(now, None), None);
    assert_eq!(next_daily_reset(reset, Some(reset)), Some(micros(37.)));
    let mut opts = SchedulingOptions {
        alpha: true,
        first_daily_reset_micros: Some(reset),
        ..Default::default()
    };
    let mut swaps = vec![
        Task::new(Kind::SwapSupport, micros(12.95)),
        Task::new(Kind::SwapSupport, reset),
    ];
    let original = ids(&swaps);
    for _ in 0..2 {
        schedule_tasks(&mut swaps, now, &opts);
        assert_eq!(ids(&swaps), original);
        assert_eq!(swaps[0].time_micros, reset - 722 * SECOND);
        assert_eq!(swaps[1].time_micros, reset - 661 * SECOND);
    }
    let start = reset - 900 * SECOND;
    opts.maintenance = Some((start, reset));
    opts.maintenance_end_micros = Some(micros(14.));
    let mut tasks = vec![
        Task::new(Kind::RunOrder, reset),
        Task::new(Kind::SwapSupport, micros(13.5)),
    ];
    schedule_tasks(&mut tasks, now, &opts);
    assert_eq!(tasks[0].time_micros, start - 661 * SECOND);
    assert_eq!(tasks[1].time_micros, start - 601 * SECOND);
}

#[test]
fn ideal_merge_preserves_targets_and_failures() {
    let failed = Task {
        execution_failure: Some(Default::default()),
        ..Task::new(Kind::ShiftOn, -1)
    };
    let a = Task {
        metadata: "A".into(),
        plan: serde_json::from_value(json!({"dormitory_1":["Free","Current"]})).unwrap(),
        ..Task::new(Kind::ReleaseDorm, micros(1.))
    };
    let b = Task {
        metadata: "B".into(),
        plan: serde_json::from_value(json!({"dormitory_1":["Current","Free"]})).unwrap(),
        ..Task::new(Kind::ReleaseDorm, micros(1.1))
    };
    let order = Task::new(Kind::RefreshTime, b.time_micros);
    let expected = vec![b.id, order.id, failed.id];
    let mut tasks = vec![failed, order, a, b];
    schedule_tasks(
        &mut tasks,
        0,
        &SchedulingOptions {
            alpha: true,
            adjust_for_run_orders: false,
            ..Default::default()
        },
    );
    assert_eq!(ids(&tasks), expected);
    assert_eq!(tasks[0].details.release_start_micros, Some(micros(1.)));
    assert_eq!(tasks[0].metadata, "A,B");
    tasks[0].remove_release_dorm_operator("A");
    assert_eq!(tasks[0].metadata, "B");
    assert_eq!(tasks[0].plan["dormitory_1"], ["Current", "Free"]);
    tasks[0].remove_release_dorm_operator("B");
    assert!(tasks[0].plan.is_empty());
}

use crate::World;
use crate::mower::alpha::alpha_position;
use crate::mower::data::{BackupGroupTask, Data, Dorm, GroupBinding, Op};

fn worker(name: &str, room: &str, index: i32, group: &str) -> Op {
    Op {
        name: name.into(),
        room: room.into(),
        index,
        group: group.into(),
        current_room: room.into(),
        current_index: index,
        operator_type: "high".into(),
        mood: 8.,
        time_stamp_micros: Some(0),
        ..Op::default()
    }
}

fn group_fixture() -> (Data, Task) {
    let a = Op {
        replacement: vec!["R".into()],
        ..worker("A", "work", 0, "G")
    };
    let r = Op {
        name: "R".into(),
        time_stamp_micros: Some(0),
        ..Default::default()
    };
    let manager = worker("Manager", "dormitory_1", 0, "");
    let mut data = Data {
        alpha: true,
        plan: serde_json::from_value(json!({"work":["A"],"dormitory_1":["Manager","Free","Free"]}))
            .unwrap(),
        ..Data::default()
    };
    data.operators
        .extend([a, r, manager].into_iter().map(|op| (op.name.clone(), op)));
    data.group_shift_state.insert("G".into(), false);
    let mut task = Task {
        plan: serde_json::from_value(json!({"work":["R"],"dormitory_1":["Current","A","Current"]}))
            .unwrap(),
        ..Task::new(Kind::ShiftOff, micros(2.))
    };
    task.details
        .group_shift_transitions
        .insert("G".into(), true);
    (data, task)
}

#[test]
fn planning_clock_checks_live_rates_groups_and_roster_order() {
    let mut data = Data {
        alpha: true,
        ..Default::default()
    };
    data.policy.resting_threshold = 0.5;
    data.policy
        .group_resting_thresholds
        .insert("b".into(), 0.25);
    data.operators
        .insert("B".into(), worker("B", "room_b", 0, "b"));
    data.operators
        .insert("A".into(), worker("A", "room_a", 0, "a"));
    let mut w = World::default();
    w.occupants.insert("room_a_0".into(), "A".into());
    w.occupants.insert("room_b_0".into(), "B".into());
    w.morale.insert("A".into(), 14.);
    w.morale.insert("B".into(), 8.);
    let mut rates = Map::default();
    rates.insert("A".into(), 1.);
    rates.insert("B".into(), 1.);
    let wake = next_mood_planning_wake(&w, &data, &rates).unwrap();
    assert_eq!(wake.time_micros, micros(2.));
    assert_eq!(wake.names, ["B", "A"]);
    data.busy_resting_names.insert("B".into());
    assert_eq!(
        next_mood_planning_wake(&w, &data, &rates).unwrap().names,
        ["A"]
    );
    data.operators.insert(
        "C".into(),
        Op {
            exhaust_require: true,
            ..worker("C", "room_c", 0, "a")
        },
    );
    assert!(next_mood_planning_wake(&w, &data, &rates).is_none());
    data.busy_resting_names.clear();
    rates["B"] = 2.;
    w.morale["B"] = 6. + 1e-11;
    w.time = 7.5 / 3_600_000_000.;
    data.now_micros = micros(w.time);
    assert_eq!(
        next_mood_planning_wake(&w, &data, &rates)
            .unwrap()
            .time_micros,
        9
    );
    w.morale["B"] = 6.;
    assert!(next_mood_planning_wake(&w, &data, &rates).is_none());
}

#[test]
fn predecessor_owns_completed_slots_and_shared_members_until_full_confirmation() {
    let (mut data, mut task) = group_fixture();
    remember_group_targets(&data, &mut task);
    task.plan.clear();
    data.operators["A"].set_position("dormitory_1", 1);
    let missing = complete_group_confirmation(&mut data, &mut task);
    assert!(!missing.complete);
    assert_eq!(missing.differences.len(), 1);
    assert_eq!(missing.missing["work"], ["R"]);
    assert!(!data.group_shift_state["G"]);
    assert_eq!(task.time_micros, micros(2.));
    let successor = Task {
        plan: serde_json::from_value(json!({"dormitory_1":["Current","Free"]})).unwrap(),
        ..Task::default()
    };
    let blocked = |d: &Data, t: &Task, c: &Task, p: Option<&Set>| {
        group_shift_predecessors(
            d,
            c,
            &c.plan,
            &c.details.group_shift_transitions,
            std::slice::from_ref(t),
            p,
            None,
        )
    };
    assert_eq!(blocked(&data, &task, &successor, None), [task.id]);
    let member = Op {
        group_bindings: vec![
            GroupBinding {
                group: "G".into(),
                replacement: vec!["R".into()],
            },
            GroupBinding {
                group: "H".into(),
                replacement: vec!["S".into()],
            },
        ],
        ..worker("F", "other", 0, "G")
    };
    data.operators.insert("F".into(), member);
    let other = Task {
        plan: serde_json::from_value(json!({"other":["S"]})).unwrap(),
        ..Task::default()
    };
    assert_eq!(blocked(&data, &task, &other, None), [task.id]);
    let protected = Set::from_iter(["F".to_owned()]);
    assert!(blocked(&data, &task, &other, Some(&protected)).is_empty());
    data.operators["R"].set_position("work", 0);
    assert!(complete_group_confirmation(&mut data, &mut task).complete);
    assert!(data.group_shift_state["G"]);
    assert!(task.details.group_shift_expected.is_empty());
    assert!(blocked(&data, &task, &successor, None).is_empty());
}

#[test]
fn recovery_targets_cancel_only_at_dynamic_beds() {
    let (mut data, mut task) = group_fixture();
    task.plan["dormitory_1"][0] = "Manager".into();
    remember_group_targets(&data, &mut task);
    for name in ["Manager", "A"] {
        let op = &mut data.operators[name];
        op.mood = 12.;
        op.upper_limit = 12.;
        op.rest_mood_limit = true;
        cancel_released_group_targets(&data, std::slice::from_mut(&mut task), name);
    }
    assert_eq!(task.plan["dormitory_1"], ["Manager", "Current", "Current"]);
    assert_eq!(
        task.details.group_shift_expected[&alpha_position("dormitory_1", 0)],
        "Manager"
    );
    assert!(
        !task
            .details
            .group_shift_expected
            .contains_key(&alpha_position("dormitory_1", 1))
    );
    assert_eq!(task.plan["work"], ["R"]);
}

#[test]
fn relocation_never_certifies_a_row_that_needs_repair() {
    let (data, mut task) = group_fixture();
    let dorm = "dormitory_1";
    let choices = ["Manager", "A", "R", "Current", "Free", ""];
    let mut certified = 0;
    let mut repaired = 0;
    for a in choices {
        for b in choices {
            for c in choices {
                let mut row = vec![a.to_owned(), b.to_owned(), c.to_owned()];
                task.plan.insert(dorm.into(), row.clone());
                task.details.group_shift_expected = Map::from_iter([
                    (alpha_position("work", 0), "R".into()),
                    (alpha_position(dorm, 0), "Manager".into()),
                    (alpha_position(dorm, 2), "A".into()),
                ]);
                let complete = relocate_and_check_group_targets(&mut task, dorm, &row);
                let changed = enforce_group_targets(&data, &mut task, dorm, &mut row);
                if complete {
                    assert!(!changed);
                    certified += 1;
                }
                if changed {
                    repaired += 1;
                }
                assert_eq!(
                    task.details.group_shift_expected[&alpha_position("work", 0)],
                    "R"
                );
            }
        }
    }
    assert!(certified > 0 && repaired > 0);
}

#[test]
fn bed_preflight_relocates_without_committing_and_respects_pending_slots() {
    let (mut data, mut task) = group_fixture();
    data.alpha = false;
    data.operators["A"].resting_priority = "high".into();
    data.operators["A"].set_position("dormitory_1", 1);
    data.operators["R"].set_position("work", 0);
    data.operators.insert("N".into(), Op::new("N"));
    data.plan.insert("dormitory_2".into(), vec!["Free".into()]);
    data.dorms = vec![
        Dorm {
            position: ("dormitory_1".into(), 1),
            name: "A".into(),
            time_micros: Some(90 * SECOND),
            ..Default::default()
        },
        Dorm {
            position: ("dormitory_2".into(), 0),
            ..Default::default()
        },
    ];
    task.plan = serde_json::from_value(json!({"dormitory_1":["Current","N","Current"]})).unwrap();
    let ShiftBedPreparation::Ready { plan, relocated } = prepare_shift_beds(&data, &task, &[])
    else {
        panic!("second bed should be available")
    };
    assert_eq!(relocated, ["A"]);
    assert_eq!(plan["dormitory_2"], ["A"]);
    let blocked = Task {
        plan: serde_json::from_value(json!({"dormitory_2":["N"]})).unwrap(),
        ..Task::default()
    };
    let ShiftBedPreparation::Waiting {
        names,
        retry_at_micros,
    } = prepare_shift_beds(&data, &task, &[blocked])
    else {
        panic!("pending bed must be reserved")
    };
    assert_eq!(names, ["A"]);
    assert_eq!(retry_at_micros, 91 * SECOND);
    assert_eq!(data.operators["A"].current_room, "dormitory_1");
    assert_eq!(data.dorms[0].name, "A");
    assert!(!task.plan.contains_key("dormitory_2"));
}

#[test]
fn derived_returns_keep_independent_slots_and_never_break_a_dependency_proof() {
    let (mut data, mut retained) = group_fixture();
    data.operators["A"].set_position("dormitory_1", 1);
    data.operators["R"].set_position("work", 0);
    data.operators
        .insert("B".into(), worker("B", "work", 1, "H"));
    data.operators["B"].set_position("dormitory_1", 2);
    data.plan["work"].push("B".into());
    retained.plan = serde_json::from_value(json!({"work":["A","Current"]})).unwrap();
    retained.execution_retained = true;
    let candidate = Task {
        plan: serde_json::from_value(json!({"work":["A","B"]})).unwrap(),
        ..Task::new(Kind::ShiftOn, 0)
    };
    let mut pending = vec![retained];
    let independent = admit_derived_tasks(&data, &pending, vec![candidate.clone()], None);
    assert_eq!(independent[0].plan["work"], ["Current", "B"]);
    let proof = |_: &Data, task: &Task, _: &Task, _: &[Task]| task.kind == Kind::ShiftOff;
    let allowed = admit_derived_tasks(&data, &pending, vec![candidate.clone()], Some(&proof));
    assert_eq!(allowed[0].plan["work"], ["A", "B"]);
    let other = Task {
        plan: serde_json::from_value(json!({"work":["Current","B"]})).unwrap(),
        execution_retained: true,
        ..Task::new(Kind::SelfCorrection, 0)
    };
    pending.push(other);
    assert!(admit_derived_tasks(&data, &pending, vec![candidate.clone()], Some(&proof)).is_empty());
    data.waiting_recovery_names.insert("A".into());
    let allowed = admit_derived_tasks(&data, &[], vec![candidate], None);
    assert_eq!(allowed[0].plan["work"], ["Current", "B"]);
}

#[test]
fn failed_task_retries_only_on_relevant_evidence_preserving_identity_and_deadline() {
    for change in [
        "measurement",
        "product",
        "replacement",
        "position",
        "reservation",
    ] {
        let (mut data, mut task) = group_fixture();
        let mut w = World {
            config: json!({"mowerSourcePlan":{"work":[{"agent":"A","replacement":["R"]}]}}),
            ..Default::default()
        };
        w.products.insert("work".into(), "gold".into());
        let id = task.id;
        let at = task.time_micros;
        retain_failed_task(&w, &data, &[], &mut task, "failed preview", None);
        let mut queue = Queue { tasks: vec![task] };
        w.time = 4.;
        data.now_micros = micros(w.time);
        data.operators["A"].mood_is_prediction = true;
        data.operators["A"].time_stamp_micros = Some(data.now_micros);
        data.plan_conditions = vec![true];
        data.operators
            .insert("X".into(), worker("X", "other", 0, ""));
        w.products.insert("other".into(), "exp3".into());
        assert!(!resume_failed_tasks(&w, &mut data, &mut queue), "{change}");
        assert!(queue.first_active().is_none());
        match change {
            "measurement" => data.operators["A"].mood_is_prediction = false,
            "product" => w.products["work"] = "exp3".into(),
            "replacement" => w.config["mowerSourcePlan"]["work"][0]["replacement"] = json!([]),
            "position" => data.operators["R"].set_position("work", 0),
            "reservation" => {
                data.reserved_product_replacements.insert("R".into());
            }
            _ => unreachable!(),
        }
        assert!(resume_failed_tasks(&w, &mut data, &mut queue), "{change}");
        assert_eq!(queue[0].id, id);
        assert_eq!(queue[0].time_micros, at);
        assert!(queue[0].execution_retained);
        assert!(!has_failed_tasks(&queue));
    }
}

#[test]
fn suspended_shared_follower_watches_the_active_binding_only() {
    let (mut data, mut task) = group_fixture();
    data.group_shift_state.insert("H".into(), false);
    data.plan.insert("follower".into(), vec!["F".into()]);
    data.operators.insert(
        "F".into(),
        Op {
            group_bindings: vec![
                GroupBinding {
                    group: "G".into(),
                    replacement: vec!["C".into()],
                },
                GroupBinding {
                    group: "H".into(),
                    replacement: vec!["D".into()],
                },
            ],
            ..worker("F", "follower", 0, "G")
        },
    );
    for name in ["C", "D"] {
        data.operators.insert(
            name.into(),
            Op {
                current_room: "train".into(),
                time_stamp_micros: Some(0),
                ..Op::new(name)
            },
        );
    }
    let w = World::default();
    retain_failed_task(
        &w,
        &data,
        &[],
        &mut task,
        "implicit shared replacement busy",
        None,
    );
    let mut queue = Queue { tasks: vec![task] };
    data.operators["D"].set_position("", -1);
    assert!(!resume_failed_tasks(&w, &mut data, &mut queue));
    data.operators["C"].set_position("", -1);
    assert!(resume_failed_tasks(&w, &mut data, &mut queue));
}

#[test]
fn forced_rest_and_replacement_checks_keep_their_own_retry_gate() {
    let (mut data, mut task) = group_fixture();
    data.backup_group_tasks = vec![vec![BackupGroupTask {
        group: "G".into(),
        action: "off".into(),
        mode: "forced".into(),
    }]];
    data.plan_conditions = vec![true];
    task.details.waiting_forced_rest = Some(vec!["G".into()]);
    let w = World::default();
    retain_failed_task(&w, &data, &[], &mut task, "forced", None);
    let check = Task {
        execution_failure: Some(Default::default()),
        replacement_check: Some(Default::default()),
        ..Default::default()
    };
    let mut queue = Queue {
        tasks: vec![check, task],
    };
    data.operators["A"].time_stamp_micros = Some(300);
    assert!(!resume_failed_tasks(&w, &mut data, &mut queue));
    data.plan_conditions[0] = false;
    assert!(resume_failed_tasks(&w, &mut data, &mut queue));
    assert!(queue[0].execution_failure.is_some());
    assert!(queue[1].execution_retained);
    assert!(queue[1].details.waiting_forced_rest.is_none());
    assert!(!has_failed_tasks(&queue));
}

#[test]
fn read_priority_defers_refresh_without_consuming_it() {
    let refresh = Task::new(Kind::RefreshTime, 0);
    let order = Task::new(Kind::RunOrder, MINUTE);
    let mut queue = Queue {
        tasks: vec![refresh, order],
    };
    let mut options = SchedulingOptions {
        alpha: true,
        ..Default::default()
    };
    assert_eq!(
        order_read_priority_tasks(&queue, 0, &options, true).len(),
        1
    );
    assert!(order_read_priority_tasks(&queue, 0, &options, false).is_empty());
    queue[1].metadata = "room_1_1".into();
    assert_eq!(
        next_order_read_task(&queue, 0, &options).unwrap().kind,
        Kind::RunOrder
    );
    assert_eq!(queue[0].time_micros, 0);
    options.adjust_for_run_orders = false;
    assert_eq!(
        next_order_read_task(&queue, 0, &options).unwrap().kind,
        Kind::RefreshTime
    );
    queue.push(Task {
        strict_mood_limit: true,
        plan: serde_json::from_value(json!({"dormitory_1":["Free"]})).unwrap(),
        ..Task::new(Kind::ReleaseDorm, MINUTE)
    });
    assert_eq!(order_read_dispatch_tasks(&queue, 0, &options).len(), 2);
    protect_read_priorities(&mut queue, 0, &options);
    assert_eq!(queue[0].kind, Kind::ReleaseDorm);
    assert!(queue[0].time_micros < 0);
    assert_eq!(queue[1].kind, Kind::RefreshTime);
    assert_eq!(queue[1].time_micros, 0);
}

#[test]
fn skipped_training_slots_and_facility_adapter_remove_only_protected_targets() {
    let (mut data, mut task) = group_fixture();
    data.plan
        .insert("train".into(), vec!["X".into(), "Y".into()]);
    task.plan
        .insert("train".into(), vec!["X".into(), "Y".into()]);
    let suppress = |plan: &mut Plan| {
        if let Some(train) = plan.get_mut("train") {
            assert_eq!(train[0], "Current");
            train[1] = "Current".into();
        }
    };
    remember_group_targets_with(
        &data,
        &mut task,
        GroupConfirmationOptions {
            training_skipped_slots: &[0, 99],
            suppress_facility_arrangement: Some(&suppress),
        },
    );
    assert_eq!(data.plan["train"], ["X", "Y"]);
    assert_eq!(task.plan["train"], ["Current", "Current"]);
    assert_eq!(task.details.group_shift_expected.len(), 2);
    assert_eq!(
        task.details.group_shift_expected[&alpha_position("work", 0)],
        "R"
    );
    assert_eq!(
        task.details.group_shift_expected[&alpha_position("dormitory_1", 1)],
        "A"
    );
    task.details
        .group_shift_expected
        .insert(alpha_position("train", 0), "X".into());
    let mut agents = vec!["Y".into()];
    assert!(!enforce_group_targets(
        &data,
        &mut task,
        "train",
        &mut agents
    ));
    assert_eq!(agents, ["Y"]);
}

#[test]
fn protected_facility_leaves_no_position_claim_and_does_not_force_staff() {
    let (data, mut previous) = group_fixture();
    remember_group_targets(&data, &mut previous);
    let successor = Task {
        plan: serde_json::from_value(json!({"work":["S"]})).unwrap(),
        ..Task::default()
    };
    let blocked = |suppress: Option<&dyn Fn(&mut Plan)>| {
        group_shift_predecessors(
            &data,
            &successor,
            &successor.plan,
            &successor.details.group_shift_transitions,
            std::slice::from_ref(&previous),
            None,
            suppress,
        )
    };
    let suppress = |plan: &mut Plan| {
        plan.shift_remove("work");
    };
    assert_eq!(blocked(None), [previous.id]);
    assert!(blocked(Some(&suppress)).is_empty());
    assert_eq!(successor.plan["work"], ["S"]);
    let options = GroupConfirmationOptions {
        suppress_facility_arrangement: Some(&suppress),
        ..Default::default()
    };
    let mut agents = vec!["S".into()];
    assert!(!enforce_group_targets_with(
        &data,
        &mut previous,
        "work",
        &mut agents,
        options
    ));
    assert_eq!(agents, ["S"]);
    assert_eq!(previous.plan["work"], ["R"]);
    assert!(enforce_group_targets(
        &data,
        &mut previous,
        "work",
        &mut agents
    ));
    assert_eq!(agents, ["R"]);
}

#[test]
fn reused_planning_index_reads_new_ordinals_and_live_thresholds() {
    let mut data = Data {
        alpha: true,
        ..Default::default()
    };
    data.policy.resting_threshold = 0.5;
    let mut w = World::default();
    let mut work = Map::default();
    for (name, room) in [("A", "room_1"), ("B", "room_2")] {
        data.operators
            .insert(name.into(), worker(name, room, 0, "G"));
        w.occupants.insert(format!("{room}_0"), name.into());
        w.morale.insert(name.into(), 14.);
        work.insert(name.into(), 1.);
    }
    let mut index = PlanningIndex::default();
    let mut wake = None;
    for i in 0..6 {
        match i {
            0 => {}
            1 => data.operators.swap_indices(0, 1),
            2 => {
                w.morale.swap_indices(0, 1);
                work.swap_indices(0, 1);
                work["A"] = 2.;
            }
            3 => {
                data.busy_resting_names.insert("A".into());
                data.policy.resting_threshold = 0.25;
            }
            4 => {
                w.occupants["room_2_0"] = "A".into();
            }
            5 => {
                data.busy_resting_names.clear();
                data.operators["A"].exhaust_require = true;
            }
            _ => unreachable!(),
        }
        refresh_planning_wake(&mut index, &mut wake, &w, &data, &work);
        assert_eq!(wake, next_mood_planning_wake(&w, &data, &work));
        match i {
            0 => assert_eq!(wake.as_ref().unwrap().names, ["A", "B"]),
            1 => assert_eq!(wake.as_ref().unwrap().names, ["B", "A"]),
            2 => assert_eq!(wake.as_ref().unwrap().time_micros, micros(1.)),
            3 => assert_eq!(wake.as_ref().unwrap().time_micros, micros(8.)),
            4 => assert!(wake.is_none()),
            5 => assert_eq!(wake.as_ref().unwrap().names, ["A"]),
            _ => unreachable!(),
        }
    }
}

#[test]
fn cached_exhaustion_retries_match_complete_evidence_checks() {
    let cases = [
        ("clock_only", false),
        ("forecast", false),
        ("unrelated_product", false),
        ("elsewhere", false),
        ("measured", true),
        ("new_occupant", true),
        ("new_dependency", true),
        ("new_dorm", true),
        ("forced_reservation", true),
        ("new_binding", true),
        ("source_plan", true),
        ("live_plan", true),
        ("new_metadata", true),
        ("new_request", true),
        ("new_expected", true),
        ("product", true),
        ("reserved_bed", true),
        ("busy", true),
        ("removed_operator", true),
        ("locked_product", true),
    ];
    for (case, expected) in cases {
        let (mut data, _) = group_fixture();
        data.operators
            .insert("X".into(), worker("X", "unrelated", 0, "other"));
        let mut w = World {
            config: json!({"mowerSourcePlan":{"work":[{"agent":"A","replacement":["R"]}]}}),
            ..Default::default()
        };
        let mut task = Task {
            coordination_request_names: vec!["A".into()],
            metadata: "A".into(),
            ..Task::new(Kind::ExhaustOff, micros(8.))
        };
        retain_failed_task(
            &w,
            &data,
            &[],
            &mut task,
            "check cover",
            Some(&["work".into()]),
        );
        let mut q = Queue { tasks: vec![task] };
        assert!(!resume_failed_tasks(&w, &mut data, &mut q));
        assert!(q[0].execution_failure.as_ref().unwrap().checked.is_some());
        match case {
            "clock_only" => {
                w.time = 12.;
                data.now_micros = micros(w.time);
            }
            "forecast" => {
                data.operators["A"].mood_is_prediction = true;
                data.operators["A"].time_stamp_micros = Some(micros(7.));
            }
            "unrelated_product" => {
                w.products.insert("unrelated".into(), "gold".into());
            }
            "elsewhere" => data.operators["X"].set_position("another", 0),
            "measured" => data.operators["R"].time_stamp_micros = Some(1),
            "new_occupant" => data.operators["X"].set_position("dormitory_1", 2),
            "new_dependency" => data.operators["X"].replacement.push("A".into()),
            "new_dorm" => {
                data.plan.insert("dormitory_2".into(), vec!["Free".into()]);
            }
            "forced_reservation" => {
                let mut claim = Task::new(Kind::ShiftOff, 0);
                claim
                    .details
                    .urgent_recovery_reserved_names
                    .push("R".into());
                q.push(claim);
            }
            "new_binding" => data.operators["A"].group_bindings.push(GroupBinding {
                group: "G".into(),
                replacement: vec![],
            }),
            "source_plan" => w.config["mowerSourcePlan"]["work"][0]["replacement"] = json!(["X"]),
            "live_plan" => data.plan["work"][0] = "R".into(),
            "new_metadata" => q[0].metadata = "B".into(),
            "new_request" => q[0].coordination_request_names.push("X".into()),
            "new_expected" => {
                q[0].details
                    .group_shift_expected
                    .insert(alpha_position("work", 0), "X".into());
            }
            "product" => {
                w.products.insert("work".into(), "exp3".into());
            }
            "reserved_bed" => {
                data.reserved_product_beds
                    .insert(alpha_position("dormitory_1", 2), "R".into());
            }
            "busy" => {
                data.busy_resting_names.insert("R".into());
            }
            "removed_operator" => {
                data.operators.shift_remove("R");
            }
            "locked_product" => {
                let mut lock = Task::new(Kind::SwitchProduct, 0);
                lock.product_shift_locked = true;
                lock.details
                    .product_lock_slots
                    .insert(alpha_position("work", 0));
                q.push(lock);
            }
            _ => unreachable!(),
        }
        let mut uncached = q.clone();
        uncached[0].execution_failure.as_mut().unwrap().checked = None;
        let slow = resume_failed_tasks(&w, &mut data.clone(), &mut uncached);
        assert_eq!(slow, expected, "{case}");
        assert_eq!(resume_failed_tasks(&w, &mut data, &mut q), slow, "{case}");
        assert_eq!(q[0].time_micros, micros(8.));
        if case == "forecast" {
            // First real sample is fresh evidence even if its time is reused.
            data.operators["A"].mood_is_prediction = false;
            data.operators["A"].time_stamp_micros = Some(0);
            assert!(resume_failed_tasks(&w, &mut data, &mut q));
        }
    }
}

#[test]
fn payloads_are_shared_only_until_the_first_mutation() {
    let mut live = Task::new(Kind::ShiftOff, 10);
    assert!(live.details.group_shift_expected.is_empty());
    assert!(live.details.0.is_none());
    live.details
        .group_shift_expected
        .insert("room_1".into(), "A".into());
    live.details.backup_shift_conditions = Some(vec![true, false]);
    let mut projected = live.clone();
    assert_eq!(projected.id, live.id);
    assert!(std::sync::Arc::ptr_eq(
        live.details.0.as_ref().unwrap(),
        projected.details.0.as_ref().unwrap()
    ));
    projected.details.group_shift_expected["room_1"] = "B".into();
    projected
        .details
        .backup_shift_conditions
        .as_mut()
        .unwrap()
        .reverse();
    assert_eq!(live.details.group_shift_expected["room_1"], "A");
    assert_eq!(
        live.details.backup_shift_conditions.as_deref(),
        Some(&[true, false][..])
    );
    assert_eq!(projected.details.group_shift_expected["room_1"], "B");
    assert_eq!(
        projected.details.backup_shift_conditions.as_deref(),
        Some(&[false, true][..])
    );
}

#[test]
fn dependency_admission_distinguishes_blocked_from_unexpected_failure() {
    let (data, mut retained) = group_fixture();
    retained.execution_retained = true;
    let pending = [retained];
    let candidate = Task {
        plan: serde_json::from_value(json!({"work":["A"]})).unwrap(),
        ..Task::new(Kind::ShiftOn, 0)
    };
    let blocked = |_: &Data, _: &Task, _: &Task, _: &[Task]| Ok(false);
    assert!(
        try_admit_derived_tasks(&data, &pending, vec![candidate.clone()], Some(&blocked))
            .unwrap()
            .is_empty()
    );
    let approved = |_: &Data, _: &Task, _: &Task, _: &[Task]| Ok(true);
    let accepted =
        try_admit_derived_tasks(&data, &pending, vec![candidate.clone()], Some(&approved)).unwrap();
    assert_eq!(accepted[0].id, candidate.id);
    let calls = std::cell::Cell::new(0);
    let fail = |_: &Data, _: &Task, _: &Task, _: &[Task]| {
        calls.set(calls.get() + 1);
        anyhow::bail!("unexpected preview failure")
    };
    let result = try_admit_derived_tasks(
        &data,
        &pending,
        vec![candidate.clone(), candidate],
        Some(&fail),
    );
    assert_eq!(
        result.unwrap_err().to_string(),
        "unexpected preview failure"
    );
    assert_eq!(calls.get(), 1);
    assert!(pending[0].retains_execution());
}

#[test]
fn owned_mood_clock_follows_registration_layout_and_binding_changes() {
    let mut data = Data {
        alpha: true,
        ..Default::default()
    };
    data.policy.resting_threshold = 0.5;
    let mut w = World::default();
    let mut work = Map::default();
    for (name, room) in [("A", "a"), ("B", "b")] {
        data.sync_operator_registration(worker(name, room, 0, "G"));
        w.occupants.insert(format!("{room}_0"), name.into());
        work.insert(name.into(), 1.);
        w.morale.insert(name.into(), 14.);
    }
    let mut index = PlanningIndex::default();
    let mut wake = None;
    let mut physical = 0;
    for i in 0..10 {
        match i {
            0 => {}
            1 => {
                data.busy_resting_names.insert("A".into());
            }
            2 => {
                work.swap_indices(0, 1);
                work["B"] = 2.;
                w.morale.swap_indices(0, 1);
            }
            3 => {
                data.busy_resting_names.clear();
                w.occupants["b_0"] = "A".into();
                physical += 1;
            }
            4 => {
                data.policy.resting_threshold = 0.25;
                w.config_revision += 1;
            }
            5 => {
                let mut op = worker("A", "a", 0, "G");
                op.exhaust_require = true;
                data.sync_operator_registration(op);
            }
            6 => {
                w.occupants["b_0"] = "B".into();
                physical += 1;
            }
            7 => {
                let mut op = worker("B", "b", 0, "G");
                op.group_bindings = vec![
                    GroupBinding {
                        group: "G".into(),
                        ..Default::default()
                    },
                    GroupBinding {
                        group: "H".into(),
                        ..Default::default()
                    },
                ];
                data.sync_operator_registration(op);
            }
            8 => {
                data.operators["B"].group = "H".into();
            }
            9 => {
                data.operators["B"].set_position("dormitory_1", 0);
            }
            _ => unreachable!(),
        }
        index.observe_layout(physical);
        refresh_planning_wake(&mut index, &mut wake, &w, &data, &work);
        assert_eq!(
            wake,
            next_mood_planning_wake(&w, &data, &work),
            "observation {i}"
        );
        if i == 8 {
            assert_eq!(wake.as_ref().unwrap().names, ["B"]);
        }
        if i == 9 {
            assert_eq!(wake.as_ref().unwrap().names, ["A"]);
        }
    }
}

#[test]
fn retained_claims_recheck_occupants_and_copy_on_write_payloads() {
    for change in ["outside", "plan", "lock", "release", "retained"] {
        let (mut data, _) = group_fixture();
        data.operators
            .insert("X".into(), worker("X", "other", 0, "G"));
        let mut pending = Task {
            plan: serde_json::from_value(json!({"other":["Free"]})).unwrap(),
            execution_retained: true,
            ..Task::new(Kind::ShiftOff, 0)
        };
        if change == "lock" {
            pending.plan.clear();
            pending.product_shift_locked = true;
            pending.details.product_lock_names.insert("A".into());
        }
        if change == "release" {
            pending.kind = Kind::ReleaseDorm;
            pending.plan = serde_json::from_value(json!({"dormitory_1":["Free"]})).unwrap();
            pending.metadata = "A".into();
        }
        let w = World::default();
        let mut blocked = Task {
            plan: serde_json::from_value(json!({"work":["A"]})).unwrap(),
            ..Task::new(Kind::ShiftOn, MINUTE)
        };
        retain_failed_task(
            &w,
            &data,
            std::slice::from_ref(&pending),
            &mut blocked,
            "held",
            None,
        );
        let mut q = Queue {
            tasks: vec![blocked, pending],
        };
        assert!(!resume_failed_tasks(&w, &mut data, &mut q));
        let checked = q[0]
            .execution_failure
            .as_ref()
            .unwrap()
            .checked
            .clone()
            .unwrap();
        // Order deadlines and restoration bookkeeping are not evidence
        // about handoff eligibility, even on a task that holds a claim.
        q[1].observed_order_due_micros = Some(10);
        std::sync::Arc::make_mut(&mut q[1].recovery_position_versions).insert("X".into(), 4);
        assert!(!resume_failed_tasks(&w, &mut data, &mut q));
        assert!(std::sync::Arc::ptr_eq(
            &checked,
            q[0].execution_failure
                .as_ref()
                .unwrap()
                .checked
                .as_ref()
                .unwrap()
        ));
        match change {
            "outside" => data.operators["X"].set_position("spare", 0),
            "plan" => q[1].plan["other"][0] = "Current".into(),
            "lock" => q[1].details.product_lock_names.clear(),
            "release" => q[1].metadata = "R".into(),
            "retained" => q[1].execution_retained = false,
            _ => unreachable!(),
        }
        assert!(resume_failed_tasks(&w, &mut data, &mut q), "{change}");
        assert!(q[0].execution_failure.is_none());
    }
}

#[test]
fn serialized_retry_intent_preserves_ordered_source_and_live_rows() {
    let (mut data, mut task) = group_fixture();
    data.operators["A"].group_bindings.push(GroupBinding {
        group: "G".into(),
        replacement: vec!["R".into(), "Free".into()],
    });
    let mut w = World {
        config: json!({"mowerSourcePlan":{"work":[{"agent":"A","replacement":["R"]}]}}),
        ..Default::default()
    };
    w.products.insert("work".into(), "gold".into());
    task.plan = serde_json::from_value(json!({"work":["R"]})).unwrap();
    retain_failed_task(
        &w,
        &data,
        &[],
        &mut task,
        "wait",
        Some(&["missing".into(), "work".into()]),
    );
    let expected = json!({
        "plan":{"work":["R"]},"metadata":"","expected":{},"correctionGroups":[],
        "effectivePlan":{"work":[{"agent":"A","replacement":["R"]}]},
        "livePlan":{"missing":[],"work":[{"agent":"A","group":"G","replacement":["R"],"groupBindings":[{"group":"G","replacement":["R","Free"]}]}]},
        "products":{"missing":null,"work":"gold"},"shared":[],"eligibility":[["R",false,false,false]],"reservedSlots":[]
    });
    assert_eq!(
        task.execution_failure.unwrap().snapshot.intent,
        expected.to_string()
    );
}
