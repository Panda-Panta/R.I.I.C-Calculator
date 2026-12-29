use super::{
    FIA, arrange_room_steps, correct_dorm, invalidate_dorm_time,
    observations::{self, Address, measured_dorm_departure, should_read_mood, timer_requested},
    observe_room,
    physical::confirm_physical_room,
    physical_room, project_arrangements, project_public_schedule, project_public_state,
    read_agent_mood, recovery, selection,
};
use crate::{
    Host, Plan, Position, Value, World, micros,
    mower::{
        backup::Backup,
        data::{Data, Dorm, Op},
        queue::{Kind, Task},
        runtime::{RuntimeError, Scheduler},
    },
    strings,
};
use anyhow::Result;
use serde_json::json;

const DORM: &str = "dormitory_1";

fn names(row: &[&str]) -> Vec<String> {
    row.iter().map(|n| n.to_string()).collect()
}

fn update_detail(
    data: &mut Data,
    name: &str,
    mood: f64,
    room: &str,
    index: usize,
    read: bool,
    changed: impl FnOnce(&mut Data, bool),
) -> bool {
    let address = Address::new(
        data,
        data.operators.get_index_of(name).unwrap(),
        name,
        room,
        index,
    );
    observations::update_detail(data, address, mood, read, &mut vec![], changed)
}
fn refresh_dorm_time(data: &mut Data, room: &str, index: usize, name: &str, time: i64) {
    let address = Address::new(
        data,
        data.operators.get_index_of(name).unwrap(),
        name,
        room,
        index,
    );
    observations::refresh_dorm_time(data, address, time, &mut vec![]);
}

fn fixture() -> Result<(Scheduler, World, Host)> {
    let mut w = World {
        config: json!({"mowerAlpha":true,"mowerSourcePlan":{"work":[],"dormitory_1":[]},
            "mowerSourceRules":{"refreshDrained":[]},"mowerServices":{"enableParty":false}}),
        schedule: json!({"rooms":[]}),
        options: json!({"recoveryOverrides":{"A":2.0,"R":2.0,"Q":2.0}}),
        ..Default::default()
    };
    let backup = Backup::new(&mut w)?;
    let host = Host::new(&mut w, backup)?;
    let mut s = Scheduler::default();
    s.data.alpha = true;
    Ok((s, w, host))
}

#[test]
fn prior_selection_cases_and_personal_cap_on_preserved_rows() -> Result<()> {
    let cases: Value = serde_json::from_str(include_str!(
        "../../../../../src/scheduler/fixtures/mower-dorm-selection-alpha.json"
    ))?;
    for case in cases["cases"].as_array().unwrap() {
        let room = case["room"].as_str().unwrap();
        let mut row = strings(&case["names"]);
        let mut d = Data::default();
        let slot = case["slot"]["agent"].as_str().unwrap_or("Free");
        d.plan.insert(room.into(), vec![slot.to_owned(); row.len()]);
        for (name, op) in case["ops"].as_object().unwrap() {
            let mut op = Op {
                room: op["room"].as_str().unwrap().into(),
                mood: op["mood"].as_f64().unwrap(),
                upper_limit: op["upper"].as_f64().unwrap(),
                rest_mood_limit: op["limited"] == true,
                depletion_rate: 3.,
                ..Op::new(name)
            };
            if name == slot {
                op.group = case["slot"]["group"].as_str().unwrap().into();
                op.replacement = strings(&case["slot"]["replacement"]);
            }
            d.sync_operator_registration(op);
        }
        selection::prepare(&mut d, &mut row, room, false, &Task::default())?;
        assert_eq!(row, strings(&case["output"]["names"]), "{}", case["id"]);
        for (name, op) in &d.operators {
            assert_eq!(
                Some(op.depletion_rate),
                case["output"]["rates"][name].as_f64(),
                "{}",
                case["id"]
            );
        }
    }
    let cases: Value = serde_json::from_str(include_str!(
        "../../../../../src/scheduler/fixtures/mower-dorm-selection-preserve-alpha.json"
    ))?;
    for case in cases["cases"].as_array().unwrap() {
        let input = &case["input"];
        let mut row = strings(&input["names"]);
        let name = row[0].clone();
        let mut d = Data::default();
        d.plan.insert(DORM.into(), vec!["Free".into(); row.len()]);
        d.sync_operator_registration(Op {
            room: "work".into(),
            operator_type: "high".into(),
            mood: input["mood"].as_f64().unwrap(),
            upper_limit: input["upper"].as_f64().unwrap(),
            rest_mood_limit: input["lingMode"] == 1,
            time_stamp_micros: Some(0),
            depletion_rate: 3.,
            ..Op::new(&name)
        });
        selection::prepare(
            &mut d,
            &mut row,
            DORM,
            input["preserve"] == true,
            &Task::default(),
        )?;
        assert_eq!(row, strings(&case["output"]["names"]), "{}", input["id"]);
        assert_eq!(
            Some(d.operators[&name].depletion_rate),
            case["output"]["depletionRate"].as_f64()
        );
    }
    Ok(())
}

#[test]
fn fia_read_filters_and_automatic_free_timers() -> Result<()> {
    let cases: Value = serde_json::from_str(include_str!(
        "../../../../../src/scheduler/fixtures/mower-fia-observation-alpha.json"
    ))?;
    for case in cases["cases"].as_array().unwrap() {
        let v = &case["input"];
        let op = Op {
            room: v["nativeRoom"].as_str().unwrap().to_owned(),
            mood: 10.,
            time_stamp_micros: Some(micros(v["observedAtHours"].as_f64().unwrap())),
            ..Op::new(v["name"].as_str().unwrap())
        };
        let task = (!v["currentType"].is_null()).then(|| Task {
            kind: Kind::Fiammetta,
            metadata: v["metadata"].as_str().unwrap().into(),
            ..Default::default()
        });
        let requested = v["readTimeIndices"]
            .as_array()
            .unwrap()
            .contains(&v["index"]);
        let read = should_read_mood(
            micros(v["nowHours"].as_f64().unwrap()),
            &op,
            DORM,
            requested,
            task.as_ref(),
            None,
        );
        assert_eq!(read, case["output"]["shouldReadMood"], "{v}");
    }
    let mut d = Data::default();
    d.sync_operator_registration(Op {
        native_name: FIA.into(),
        ..Op::new("F")
    });
    d.plan
        .insert(DORM.into(), names(&["K", "F", "Free", "Free"]));
    let fia = Task::new(Kind::Fiammetta, 0);
    let timers = |task| {
        (0..4)
            .filter(|&i| timer_requested(&d, DORM, i, task, &[2]))
            .collect::<Vec<_>>()
    };
    assert_eq!(timers(None), vec![1, 2, 3]);
    assert_eq!(timers(Some(&fia)), vec![2]);
    Ok(())
}

#[test]
fn room_setter_precedes_mood_and_index_and_ignores_roundoff() {
    let mut d = Data {
        alpha: true,
        now_micros: micros(1.),
        ..Default::default()
    };
    d.sync_operator_registration(Op {
        current_room: "old".into(),
        current_index: 4,
        mood: 19.,
        time_stamp_micros: Some(0),
        ..Op::new("A")
    });
    update_detail(
        &mut d,
        "A",
        19. - 6e-10,
        "central",
        0,
        true,
        |data, started| {
            let op = &data.operators["A"];
            assert!(!started);
            assert_eq!(
                (op.current_room.as_str(), op.current_index, op.mood),
                ("central", 4, 19.)
            );
        },
    );
    assert_eq!(d.operators["A"].depletion_rate, 0.);
    d.now_micros = micros(2.);
    update_detail(&mut d, "A", 18. - 6e-10, "central", 0, true, |_, _| {
        panic!("same room")
    });
    assert_eq!(d.operators["A"].depletion_rate, 1.);
    d.operators["A"].lower_limit = 6.;
    refresh_dorm_time(&mut d, "central", 0, "A", micros(5.));
    assert_eq!(d.operators["A"].exhaust_time_micros, Some(micros(4.)));
}

#[test]
fn capped_timers_use_ties_to_even_and_are_rebuilt_after_moving() {
    for alpha in [false, true] {
        let mut d = Data {
            alpha,
            ..Default::default()
        };
        d.plan.insert(DORM.into(), names(&["Free", "Free"]));
        d.sync_operator_registration(Op {
            current_room: DORM.into(),
            current_index: 0,
            mood: 20.,
            upper_limit: 22.,
            time_stamp_micros: Some(0),
            ..Op::new("A")
        });
        d.dorms = vec![Dorm::new(DORM, 0), Dorm::new(DORM, 1)];
        refresh_dorm_time(&mut d, DORM, 0, "A", 5);
        assert_eq!(d.dorms[0].time_micros, Some(2));
        invalidate_dorm_time(&mut d, DORM);
        refresh_dorm_time(&mut d, DORM, 0, "A", 7);
        assert_eq!(d.dorms[0].time_micros, Some(4));
        assert_eq!(
            update_detail(&mut d, "A", 20., DORM, 0, true, |_, _| {}),
            !alpha
        );
        assert_eq!(d.dorms[0].time_micros, alpha.then_some(4));
        assert!(update_detail(&mut d, "A", 20., DORM, 1, true, |_, _| {}));
        assert!(d.dorms[0].name.is_empty());
        assert_eq!(d.dorms[1].name, "A");
        refresh_dorm_time(&mut d, DORM, 1, "A", 11);
        d.now_micros = 6;
        correct_dorm(&mut d);
        assert_eq!(d.operators["A"].mood, 20.);
        d.now_micros += 1;
        correct_dorm(&mut d);
        assert_eq!(d.operators["A"].mood, 22.);
        assert_eq!(d.operators["A"].mood_is_prediction, alpha);
    }
}

#[test]
fn projections_distinguish_preserved_and_moved_timers_without_mutating_live_data() {
    for alpha in [false, true] {
        let mut d = Data {
            alpha,
            ..Default::default()
        };
        d.plan.insert(DORM.into(), names(&["Free", "Free", "Free"]));
        d.dorms = (0..3).map(|i| Dorm::new(DORM, i)).collect();
        for (i, name) in ["A", "B"].into_iter().enumerate() {
            d.sync_operator_registration(Op {
                current_room: DORM.into(),
                current_index: i as i32,
                ..Op::new(name)
            });
            d.dorms[i].name = name.into();
            d.dorms[i].time_micros = Some(100 + i as i64);
        }
        let plan = [(DORM.to_owned(), names(&["Current", "Free", "B"]))]
            .into_iter()
            .collect();
        let projected = project_arrangements(&d, &[&plan]);
        assert_eq!(projected.dorms[0].time_micros, Some(100));
        assert_eq!(projected.dorms[1].name, "");
        assert_eq!(projected.dorms[2].name, "B");
        assert_eq!(projected.dorms[2].time_micros, (!alpha).then_some(101));
        assert_eq!(d.operators["B"].current_index, 1);
    }
}

#[test]
fn physical_move_keeps_map_order_and_observations_lag_until_read() -> Result<()> {
    let (mut s, mut w, mut host) = fixture()?;
    s.data.plan.insert("work".into(), names(&["A", "B"]));
    s.data.plan.insert(DORM.into(), names(&["K", "Free"]));
    for (slot, name) in [
        ("work_1", "B"),
        ("other_0", "C"),
        ("work_0", "A"),
        ("dormitory_1_0", "K"),
    ] {
        w.occupants.insert(slot.into(), name.into());
        w.positions.push(Position {
            id: slot.into(),
            dormitory: slot.starts_with("dorm"),
            ..Default::default()
        });
    }
    w.beds.insert("dormitory_1_1".into(), "D".into());
    for (room, index, name) in [
        ("work", 0, "A"),
        ("work", 1, "B"),
        ("other", 0, "C"),
        (DORM, 1, "D"),
    ] {
        s.data.sync_operator_registration(Op {
            current_room: room.into(),
            current_index: index,
            ..Op::new(name)
        });
        w.morale.insert(name.into(), 24.);
    }
    w.recovery_order.sync(&s.data);
    let row = names(&["C", "D"]);
    confirm_physical_room(&mut s, &mut w, &mut host, "work", &row);
    assert_eq!(
        w.work_position_changes.keys().cloned().collect::<Vec<_>>(),
        names(&["B", "C", "A"])
    );
    assert_eq!(
        w.occupants.keys().cloned().collect::<Vec<_>>(),
        names(&["dormitory_1_0", "work_0", "work_1"])
    );
    assert_eq!(physical_room(&w, DORM, 2), names(&["K", ""]));
    assert_eq!(s.data.operators["D"].current_room, DORM);
    let revision = s.observation_revision;
    confirm_physical_room(&mut s, &mut w, &mut host, "work", &row);
    assert_eq!(revision, s.observation_revision);
    assert_eq!(s.physical_revision, 1);
    observe_room(&mut s, &mut w, &mut host, "work", None, &[])?;
    assert!(!w.recovery_order.sync(&s.data));
    assert_eq!(s.physical_revision, 1);
    assert_eq!(s.data.operators["D"].current_room, "work");
    assert_eq!(s.data.operators["A"].current_index, -1);
    confirm_physical_room(&mut s, &mut w, &mut host, "work", &row[..1]);
    assert_eq!(physical_room(&w, "work", 2), names(&["C", ""]));
    assert_eq!(w.work_position_changes["D"], 1.);
    assert_eq!(s.physical_revision, 2);
    Ok(())
}

#[test]
fn confirmed_cap_departure_preserves_only_a_measured_matching_read() {
    let mut d = Data {
        alpha: true,
        ..Default::default()
    };
    let op = Op {
        rest_mood_limit: true,
        upper_limit: 12.,
        mood: 11.,
        time_stamp_micros: Some(0),
        ..Op::new("A")
    };
    let mut task = Task {
        kind: Kind::ReleaseDorm,
        metadata: "A".into(),
        strict_mood_limit: true,
        mood_limit: Some(12.),
        ..Default::default()
    };
    task.plan.insert(DORM.into(), names(&["B", "C"]));
    d.sync_operator_registration(op);
    let observed = names(&["B", "C"]);
    assert!(measured_dorm_departure(
        &d,
        &d.operators["A"],
        DORM,
        &observed,
        Some(&task),
        None
    ));
    assert!(!measured_dorm_departure(
        &d,
        &d.operators["A"],
        DORM,
        &observed,
        Some(&task),
        Some(&names(&["B", ""]))
    ));
    d.operators["A"].mood_is_prediction = true;
    assert!(!measured_dorm_departure(
        &d,
        &d.operators["A"],
        DORM,
        &observed,
        Some(&task),
        None
    ));
}

#[test]
fn stale_primary_and_recent_cover_have_distinct_read_boundaries() -> Result<()> {
    let (mut s, mut w, mut host) = fixture()?;
    s.data.plan.insert("work".into(), names(&["A"]));
    s.data.sync_operator_registration(Op {
        room: "work".into(),
        index: 0,
        time_stamp_micros: Some(0),
        ..Op::new("A")
    });
    s.data.sync_operator_registration(Op {
        current_room: "work".into(),
        current_index: 0,
        time_stamp_micros: Some(0),
        ..Op::new("C")
    });
    w.occupants.insert("work_0".into(), "C".into());
    w.morale.insert("C".into(), 20.);
    s.data.now_micros = micros(2.5) - 1;
    assert!(!read_agent_mood(&mut s, &mut w, &mut host)?);
    s.data.now_micros += 1;
    assert!(read_agent_mood(&mut s, &mut w, &mut host)?);
    assert_eq!(s.data.operators["C"].mood, 20.);
    assert_eq!(s.data.operators["C"].time_stamp_micros, Some(micros(2.5)));
    s.data.operators["A"].time_stamp_micros = Some(s.data.now_micros);
    s.data.operators["C"].time_stamp_micros = None;
    assert!(!read_agent_mood(&mut s, &mut w, &mut host)?);
    assert_eq!(s.data.operators["C"].time_stamp_micros, None);
    Ok(())
}

#[test]
fn single_recovery_temporarily_vacates_trailing_slots_and_reuses_confirmation() -> Result<()> {
    let (mut s, mut w, mut host) = fixture()?;
    let row = names(&["M", "A", "R", "Q"]);
    s.data
        .plan
        .insert(DORM.into(), names(&["M", "Free", "Free", "Free"]));
    for (i, name) in row.iter().enumerate() {
        let mood = [24., 8., 4., 5.][i];
        let assigned = if i == 0 {
            DORM
        } else if i == 1 {
            "work"
        } else {
            ""
        };
        s.data.sync_operator_registration(Op {
            room: assigned.into(),
            index: i as i32,
            single_recovery_manager: i == 0,
            current_room: DORM.into(),
            current_index: i as i32,
            mood,
            time_stamp_micros: Some(0),
            ..Op::new(name)
        });
        w.morale.insert(name.clone(), mood);
        if i > 0 {
            s.data.dorms.push(Dorm {
                name: name.clone(),
                time_micros: Some(micros(3.)),
                ..Dorm::new(DORM, i)
            });
        }
    }
    let mut task = Task::default();
    task.plan.insert(DORM.into(), row.clone());
    s.queue.push(task.clone());
    confirm_physical_room(&mut s, &mut w, &mut host, DORM, &row);
    w.recovery_order.sync(&s.data);
    let order = recovery::ensure(&mut s, &mut w, &mut host, &mut task, DORM, &row, Some(&row))?;
    assert!(order.ordered);
    assert!(!w.recovery_order.sync(&s.data));
    assert_eq!(order.observed, Some(names(&["M", "A", "", ""])));
    assert_eq!(task.plan[DORM], row);
    assert_eq!(s.data.operators["A"].dorm_recovery_index, 1);
    assert_eq!(
        s.data.operators["A"].dorm_recovery_fixed,
        vec![("M".into(), 0, 1)]
    );
    assert_eq!(s.data.dorms[0].time_micros, None);
    assert!(recovery::compute_order(&s.data, DORM, &row, |_| {}).is_none());
    let manager = &mut s.data.operators["M"];
    manager.set_position("", -1);
    manager.set_position(DORM, 0);
    assert!(recovery::compute_order(&s.data, DORM, &row, |_| {}).is_some());
    Ok(())
}

#[test]
fn recovery_order_skips_unverified_or_reserved_padding() {
    let mut d = Data {
        alpha: true,
        ..Default::default()
    };
    let row = names(&["M", "K", "A", "B"]);
    d.plan
        .insert(DORM.into(), names(&["M", "K", "Free", "Free"]));
    for name in ["M", "K", "A", "B", "P"] {
        d.sync_operator_registration(Op {
            single_recovery_manager: name == "M",
            mood: if name == "P" { 24. } else { 8. },
            ..Op::new(name)
        });
    }
    assert!(recovery::compute_order(&d, DORM, &row, |_| {}).is_none());
    d.operators["P"].time_stamp_micros = Some(0);
    assert!(
        recovery::compute_order(&d, DORM, &row, |r| {
            r.insert("P");
        })
        .is_none()
    );
    let order = recovery::compute_order(&d, DORM, &row, |_| {}).unwrap();
    assert_eq!(order.row, names(&["M", "P", "A"]));
    assert_eq!(order.target, "A");
}

#[test]
fn charge_swaps_physical_morale_and_captures_both_restoration_rows() -> Result<()> {
    let (mut s, mut w, mut host) = fixture()?;
    w.config["fiammetta"] = json!({"operatorId":"F"});
    s.data.plan.insert(DORM.into(), names(&["K", "F"]));
    s.data.plan.insert("work".into(), names(&["A"]));
    for (room, i, name, mood) in [
        (DORM, 0, "K", 24.),
        (DORM, 1, "F", 24.),
        ("work", 0, "A", 8.),
    ] {
        w.occupants.insert(format!("{room}_{i}"), name.into());
        w.morale.insert(name.into(), mood);
        s.data.sync_operator_registration(Op {
            room: room.into(),
            index: i,
            current_room: room.into(),
            current_index: i,
            native_name: if name == "F" { FIA.into() } else { name.into() },
            time_stamp_micros: Some(0),
            mood,
            ..Op::new(name)
        });
    }
    let mut task = Task {
        kind: Kind::Fiammetta,
        metadata: "A".into(),
        ..Default::default()
    };
    task.plan.insert(DORM.into(), names(&["A", "F"]));
    let mut restore = Plan::default();
    let mut retry = None;
    assert!(arrange_room_steps(
        &mut s,
        &mut w,
        &mut host,
        DORM,
        false,
        &mut task,
        &mut restore,
        &mut retry
    )?);
    assert_eq!(restore[DORM], names(&["K", "F"]));
    assert_eq!(restore["work"], names(&["A"]));
    assert_eq!(w.morale["A"], 24.);
    assert_eq!(w.morale["F"], 8.);
    assert_eq!(w.events.len(), 1);
    assert_eq!(w.events[0]["operators"], json!(["F", "A"]));
    assert_eq!(s.data.operators["A"].mood, 24.);
    assert_eq!(s.data.operators["F"].mood, 8.);
    Ok(())
}

#[test]
fn unfilled_room_retries_three_times_then_defers_without_losing_task() -> Result<()> {
    let (mut s, mut w, mut host) = fixture()?;
    s.data.plan.insert("work".into(), names(&["A", "C"]));
    s.data.sync_operator_registration(Op {
        current_room: "work".into(),
        current_index: 0,
        ..Op::new("A")
    });
    w.occupants.insert("work_0".into(), "A".into());
    w.morale.insert("A".into(), 24.);
    let mut task = Task::new(Kind::ShiftOff, 0);
    task.plan.insert("work".into(), names(&["B", "Free"]));
    s.queue.push(task.clone());
    let mut retry = None;
    let mut restore = Plan::default();
    for attempt in 1..=3 {
        assert!(!arrange_room_steps(
            &mut s,
            &mut w,
            &mut host,
            "work",
            true,
            &mut task,
            &mut restore,
            &mut retry
        )?);
        assert_eq!(retry, Some(attempt));
    }
    let err = arrange_room_steps(
        &mut s,
        &mut w,
        &mut host,
        "work",
        true,
        &mut task,
        &mut restore,
        &mut retry,
    )
    .unwrap_err();
    assert!(
        matches!(err.downcast_ref::<RuntimeError>(),Some(RuntimeError::RoomDeferred(room,_)) if room=="work")
    );
    assert_eq!(s.queue[0].id, task.id);
    assert_eq!(w.occupants["work_0"], "A");
    Ok(())
}

#[test]
fn free_cards_follow_physical_morale_then_registration_excluding_other_rooms() -> Result<()> {
    let (mut s, mut w, mut host) = fixture()?;
    let mut task = Task::new(Kind::FillDorm, 0);
    task.plan.insert("elsewhere".into(), names(&["Z"]));
    for (name, physical) in [("Z", 1.), ("Y", 3.), ("X", 3.), ("W", 2.)] {
        s.data.sync_operator_registration(Op {
            mood: 24.,
            ..Op::new(name)
        });
        w.morale.insert(name.into(), physical);
    }
    let mut row = names(&["Free", "Free", "Free"]);
    selection::Picker::default().pick_cards(
        &mut w,
        &mut host,
        &mut s.data,
        DORM,
        &mut row,
        &mut task,
        true,
    )?;
    assert_eq!(row, names(&["W", "Y", "X"]));
    assert_eq!(task.details.idle_dorm_search_names[DORM], row);
    Ok(())
}

#[test]
fn projection_reports_off_station_states_and_last_group_deadline() {
    let mut s = Scheduler::default();
    let mut w = World::default();
    for name in ["rested", "waiting", "permanent", "present"] {
        s.data.sync_operator_registration(Op {
            room: "work".into(),
            operator_type: "high".into(),
            group: "group1".into(),
            workaholic: name == "permanent",
            time_stamp_micros: (name == "rested").then_some(0),
            ..Op::new(name)
        });
    }
    w.occupants.insert("work_1".into(), "present".into());
    for (name, time) in [("waiting", 1.), ("rested", 2.)] {
        let mut t = Task::new(Kind::ShiftOn, micros(time));
        t.plan.insert("work".into(), names(&[name]));
        s.queue.push(t);
    }
    s.queue.push(Task::new(Kind::NotSpecific, micros(3.)));
    s.queue.push(Task::new(Kind::Fiammetta, micros(4.)));
    project_public_state(&mut s, &mut w);
    assert_eq!(w.completed_rest, names(&["rested"]));
    assert_eq!(w.standby_workaholics, names(&["permanent"]));
    assert_eq!(w.pending_rest, names(&["waiting"]));
    assert_eq!(w.return_deadlines["group:group1"], 2.);
    assert_eq!(w.next_planning_time, 3.);
    assert_eq!(w.next_fiammetta_check_time, 4.);
}

#[test]
fn ordinary_work_departure_is_measured_but_fia_restoration_does_not_invent_a_read() -> Result<()> {
    for kind in [Kind::ShiftOff, Kind::Fiammetta] {
        let (mut s, mut w, mut host) = fixture()?;
        s.data.plan.insert("work".into(), names(&["A"]));
        s.data.now_micros = micros(1.);
        w.time = 1.;
        s.data.sync_operator_registration(Op {
            room: "work".into(),
            index: 0,
            current_room: "work".into(),
            current_index: 0,
            mood: 16.,
            time_stamp_micros: Some(0),
            depletion_rate: 1.,
            ..Op::new("A")
        });
        s.data.sync_operator_registration(Op::new("R"));
        w.occupants.insert("work_0".into(), "A".into());
        w.morale.insert("A".into(), 5.);
        w.morale.insert("R".into(), 24.);
        let mut task = Task::new(kind, s.data.now_micros);
        task.plan.insert("work".into(), names(&["R"]));
        assert!(arrange_room_steps(
            &mut s,
            &mut w,
            &mut host,
            "work",
            true,
            &mut task,
            &mut Plan::default(),
            &mut None
        )?);
        assert_eq!(w.occupants["work_0"], "R");
        let op = &s.data.operators["A"];
        assert!(op.current_room.is_empty());
        if kind == Kind::ShiftOff {
            assert_eq!(op.time_stamp_micros, Some(s.data.now_micros));
            assert_eq!(op.current_mood(micros(2.)), 5.);
            assert_eq!(op.depletion_rate, 0.);
        } else {
            assert_eq!(op.time_stamp_micros, None);
            assert_eq!(op.mood, 16.);
        }
    }
    Ok(())
}

#[test]
fn identical_dorm_confirmation_refreshes_alpha_timers_except_during_fia_restoration() -> Result<()>
{
    for kind in [Kind::NotSpecific, Kind::Fiammetta] {
        let (mut s, mut w, mut host) = fixture()?;
        let row = names(&["F", "K", "R"]);
        w.config["fiammetta"] = json!({"operatorId":"F"});
        s.data.plan.insert(DORM.into(), names(&["F", "K", "Free"]));
        s.data.now_micros = micros(1.);
        w.time = 1.;
        for (i, name) in row.iter().enumerate() {
            s.data.sync_operator_registration(Op {
                current_room: DORM.into(),
                current_index: i as i32,
                native_name: if name == "F" {
                    FIA.into()
                } else {
                    name.clone()
                },
                time_stamp_micros: Some(0),
                ..Op::new(name)
            });
            w.morale.insert(name.clone(), 24.);
        }
        s.data.dorms.push(Dorm {
            name: "R".into(),
            time_micros: Some(micros(5.)),
            ..Dorm::new(DORM, 2)
        });
        confirm_physical_room(&mut s, &mut w, &mut host, DORM, &row);
        let mut task = Task::new(kind, s.data.now_micros);
        task.plan.insert(DORM.into(), row);
        assert!(arrange_room_steps(
            &mut s,
            &mut w,
            &mut host,
            DORM,
            true,
            &mut task,
            &mut Plan::default(),
            &mut None
        )?);
        let refresh = kind != Kind::Fiammetta;
        assert_eq!(
            s.data.dorms[0].time_micros,
            Some(micros(if refresh { 1. } else { 5. }))
        );
        assert_eq!(
            s.data.operators["R"].time_stamp_micros,
            Some(if refresh { micros(1.) } else { 0 })
        );
    }
    Ok(())
}

#[test]
fn priority_card_cannot_claim_a_different_groups_conditional_recovery_quota() -> Result<()> {
    let (mut s, mut w, mut host) = fixture()?;
    let d = &mut s.data;
    d.plan.insert("work".into(), names(&["H"]));
    d.plan.insert(DORM.into(), names(&["K", "Free"]));
    d.group_shift_state.insert("g".into(), true);
    d.group_shift_state.insert("h".into(), true);
    d.sync_operator_registration(Op {
        room: DORM.into(),
        index: 0,
        group: "g".into(),
        operator_type: "high".into(),
        replacement: names(&["Free"]),
        ..Op::new("K")
    });
    d.sync_operator_registration(Op {
        room: "work".into(),
        index: 0,
        group: "h".into(),
        operator_type: "high".into(),
        replacement: names(&["P"]),
        current_room: DORM.into(),
        current_index: 1,
        mood: 5.,
        time_stamp_micros: Some(0),
        ..Op::new("H")
    });
    d.dorms.push(Dorm {
        name: "H".into(),
        ..Dorm::new(DORM, 1)
    });
    d.priority_replacement = names(&["P"]);
    d.sync_operator_registration(Op::new("P"));
    d.sync_operator_registration(Op::new("X"));
    w.morale.insert("P".into(), 2.);
    w.morale.insert("X".into(), 24.);
    let mut task = Task::default();
    task.details
        .group_shift_transitions
        .insert("g".into(), true);
    let mut row = names(&["Free", "H"]);
    selection::Picker::default()
        .pick_cards(&mut w, &mut host, d, DORM, &mut row, &mut task, true)?;
    assert_eq!(row, names(&["X", "H"]));
    Ok(())
}

#[test]
fn successive_free_cards_include_newly_registered_peers() -> Result<()> {
    let (mut s, mut w, mut host) = fixture()?;
    let ids = ["char_123_fang", "char_237_gravel"];
    w.config["availableIdleOperators"] = json!(ids);
    s.data.plan.insert(DORM.into(), names(&["Free", "Free"]));
    let mut task = Task::new(Kind::FillDorm, 0);
    let mut row = names(&["Free", "Free"]);
    selection::Picker::default().pick_cards(
        &mut w,
        &mut host,
        &mut s.data,
        DORM,
        &mut row,
        &mut task,
        true,
    )?;
    assert_eq!(row, names(&ids));
    assert!(!w.recovery_order.sync(&s.data));
    assert_eq!(
        s.data.operators[ids[1]].dorm_mood_peers.get(ids[0]),
        Some(&None)
    );
    Ok(())
}

#[test]
fn queue_only_projection_updates_times_and_order_after_an_in_place_plan_change() {
    let mut s = Scheduler::default();
    let mut w = World::default();
    for (index, name) in ["A", "B", "C", "D"].into_iter().enumerate() {
        s.data.sync_operator_registration(Op {
            room: "work".into(),
            index: index as i32,
            operator_type: "high".into(),
            group: if index < 2 { "g".into() } else { String::new() },
            ..Op::new(name)
        });
    }
    let mut first = Task::new(Kind::ShiftOn, micros(1.));
    first.plan.insert("work".into(), names(&["A", "C", "D"]));
    let mut second = Task::new(Kind::ShiftOn, micros(2.));
    second.plan.insert("work".into(), names(&["B"]));
    s.queue.extend([
        first,
        second,
        Task::new(Kind::NotSpecific, micros(3.)),
        Task::new(Kind::NotSpecific, micros(5.)),
        Task::new(Kind::Fiammetta, micros(7.)),
        Task::new(Kind::Fiammetta, micros(4.)),
    ]);
    project_public_state(&mut s, &mut w);
    assert_eq!(
        w.return_deadlines.keys().cloned().collect::<Vec<_>>(),
        names(&["group:g", "slot:work_2", "slot:work_3"])
    );
    assert_eq!(w.return_deadlines["group:g"], 2.);
    assert_eq!(w.next_planning_time, 3.);
    assert_eq!(w.next_fiammetta_check_time, 4.);
    let waiting = w.pending_rest.clone();
    s.queue[0].plan["work"] = names(&["D", "Current", "Free", "A", "missing"]);
    s.queue[1].set_time(6.);
    s.queue[2].plan.insert("work".into(), names(&["Current"]));
    s.queue.pop();
    project_public_schedule(&mut s, &mut w);
    assert_eq!(
        w.return_deadlines.keys().cloned().collect::<Vec<_>>(),
        names(&["slot:work_3", "group:g"])
    );
    assert_eq!(w.return_deadlines["group:g"], 6.);
    assert_eq!(w.next_planning_time, 5.);
    assert_eq!(w.next_fiammetta_check_time, 7.);
    assert_eq!(w.pending_rest, waiting);
    s.queue.clear();
    project_public_schedule(&mut s, &mut w);
    assert!(w.return_deadlines.is_empty());
    assert_eq!(w.next_planning_time, f64::INFINITY);
    assert_eq!(w.next_fiammetta_check_time, f64::INFINITY);
}

#[test]
fn projection_follows_actual_placements_after_large_idle_roster_and_repeated_moves() {
    let mut s = Scheduler::default();
    let mut w = World::default();
    for index in 0..150 {
        s.data
            .sync_operator_registration(Op::new(format!("idle{index}")));
    }
    for name in ["A", "B", "C"] {
        s.data.sync_operator_registration(Op {
            room: "work".into(),
            operator_type: "high".into(),
            current_room: "last_seen".into(),
            ..Op::new(name)
        });
    }
    w.occupants.insert("work_0".into(), "A".into());
    w.beds.insert("dormitory_1_1".into(), "B".into());
    project_public_state(&mut s, &mut w);
    assert_eq!(w.pending_rest, names(&["C"]));
    w.occupants.clear();
    w.beds.clear();
    project_public_state(&mut s, &mut w);
    assert_eq!(w.pending_rest, names(&["A", "B", "C"]));
    w.beds.insert("dormitory_1_1".into(), "A".into());
    w.occupants.insert("work_0".into(), "C".into());
    project_public_state(&mut s, &mut w);
    assert_eq!(w.pending_rest, names(&["B"]));
}

#[test]
fn shorter_room_does_not_reuse_a_previous_occupant_or_skip_its_departure() -> Result<()> {
    let (mut s, mut w, mut host) = fixture()?;
    s.data.plan.insert("work".into(), names(&["A", "B"]));
    for (i, name) in ["A", "B"].into_iter().enumerate() {
        s.data.sync_operator_registration(Op::new(name));
        w.occupants.insert(format!("work_{i}"), name.into());
    }
    w.recovery_order.sync(&s.data);
    observe_room(&mut s, &mut w, &mut host, "work", None, &[])?;
    assert_eq!(s.data.operators["B"].current_index, 1);
    s.data.plan["work"].truncate(1);
    w.occupants.shift_remove("work_1");
    observe_room(&mut s, &mut w, &mut host, "work", None, &[])?;
    assert_eq!(s.data.operators["B"].current_index, -1);
    assert!(!w.recovery_order.sync(&s.data));
    s.data.plan["work"].push("B".into());
    w.occupants.insert("work_1".into(), "B".into());
    observe_room(&mut s, &mut w, &mut host, "work", None, &[])?;
    assert_eq!(s.data.operators["B"].current_index, 1);
    assert!(!w.recovery_order.sync(&s.data));
    Ok(())
}

#[test]
fn observed_roster_reuses_strings_preserving_collisions_and_index_filters() {
    let mut data = Data::default();
    data.plan.insert("work".into(), names(&["A", "C", "D"]));
    for name in ["A", "B"] {
        data.sync_operator_registration(Op {
            current_room: "work".into(),
            current_index: 0,
            ..Op::new(name)
        });
    }
    let mut scratch = names(&["stale", "stale", "stale", "stale"]);
    let len = data.current_room_into("work", &mut scratch).unwrap();
    assert_eq!(&scratch[..len], &names(&["B", "", ""]));
    assert_eq!(data.current_operator("work", 0).unwrap().name, "A");
    assert!(data.current_room("work", false, None).is_none());
    assert_eq!(
        data.current_room("work", false, Some(&[0])).unwrap(),
        &scratch[..len]
    );
    assert!(data.current_room("work", false, Some(&[2])).is_none());
    assert!(data.current_room_into("missing", &mut scratch).is_none());
    let len = data.current_room_into("train", &mut scratch).unwrap();
    assert_eq!(&scratch[..len], &names(&["", ""]));
    data.operators["B"].set_position("work", 2);
    let len = data.current_room_into("work", &mut scratch).unwrap();
    assert_eq!(&scratch[..len], &names(&["A", "", "B"]));
}

#[test]
fn repeated_ordinary_arrangements_do_not_consider_stale_rows_when_deduplicating() -> Result<()> {
    let (mut s, mut w, mut host) = fixture()?;
    for name in ["A", "B", "C"] {
        s.data.sync_operator_registration(Op::new(name));
        w.morale.insert(name.into(), 24.);
    }
    s.data.plan.insert("work".into(), names(&["A", "B", "C"]));
    for (requested, expected) in [
        (names(&["A", "B", "C"]), names(&["A", "B", "C"])),
        (names(&["Current", "C", "B"]), names(&["A", "C", "B"])),
        (names(&["B", "Current", "A"]), names(&["B", "C", "A"])),
    ] {
        let mut task = Task::new(Kind::ShiftOn, 0);
        task.plan.insert("work".into(), requested);
        assert!(arrange_room_steps(
            &mut s,
            &mut w,
            &mut host,
            "work",
            false,
            &mut task,
            &mut Plan::default(),
            &mut None
        )?);
        assert_eq!(task.plan["work"], expected);
        assert_eq!(physical_room(&w, "work", 3), expected);
    }
    assert_eq!(s.physical_revision, 3);
    Ok(())
}

#[test]
fn unregistered_idle_exclusions_survive_late_registration_in_both_mood_paths() -> Result<()> {
    for lowered in [false, true] {
        let (mut s, mut w, mut host) = fixture()?;
        let cards = [
            "char_123_fang",
            "char_237_gravel",
            "char_103_angel",
            "char_102_texas",
        ];
        w.config["availableIdleOperators"] = json!(cards);
        w.config["freeBlacklist"] = json!([cards[0]]);
        s.data.plan.insert(DORM.into(), names(&["Free", "Free"]));
        if lowered {
            w.morale.insert(cards[3].into(), 11.);
        }
        let mut task = Task::new(Kind::FillDorm, 0);
        task.plan.insert("target".into(), names(&[cards[1]]));
        let mut row = names(&["Free", "Free"]);
        selection::Picker::default().pick_cards(
            &mut w,
            &mut host,
            &mut s.data,
            DORM,
            &mut row,
            &mut task,
            true,
        )?;
        let expected = if lowered {
            [cards[3], cards[2]]
        } else {
            [cards[2], cards[3]]
        };
        assert_eq!(row, names(&expected));
        assert!(!s.data.operators.contains_key(cards[0]));
        assert!(!s.data.operators.contains_key(cards[1]));
        assert_eq!(
            s.data.operators[&row[1]].dorm_mood_peers.get(&row[0]),
            Some(&None)
        );
    }
    Ok(())
}

#[test]
fn replaced_and_new_slots_append_in_row_order_after_retained_slots() -> Result<()> {
    let (mut s, mut w, mut host) = fixture()?;
    for (key, name) in [
        ("work_3", "D"),
        ("work_0", "A"),
        ("other_1", "M"),
        ("work_2", "C"),
        ("other_0", "G"),
    ] {
        w.occupants.insert(key.into(), name.into());
        w.positions.push(Position {
            id: key.into(),
            ..Default::default()
        });
    }
    let target = names(&["M", "B", "K", "D"]);
    confirm_physical_room(&mut s, &mut w, &mut host, "work", &target);
    assert_eq!(
        w.occupants.keys().cloned().collect::<Vec<_>>(),
        names(&["work_3", "other_0", "work_0", "work_1", "work_2"])
    );
    assert_eq!(
        w.work_position_changes.keys().cloned().collect::<Vec<_>>(),
        names(&["A", "M", "C"])
    );
    w.bed_slots.push(crate::Bed {
        id: "work_2".into(),
        room_id: "work".into(),
        ..Default::default()
    });
    confirm_physical_room(&mut s, &mut w, &mut host, "work", &target);
    assert!(!w.occupants.contains_key("work_2"));
    assert_eq!(w.beds["work_2"], "K");
    assert_eq!(w.work_position_changes["K"], 1.);
    assert_eq!(s.physical_revision, 2);
    confirm_physical_room(&mut s, &mut w, &mut host, "work", &target);
    assert_eq!(s.physical_revision, 2);
    Ok(())
}

#[test]
fn indexed_confirm_matches_generic_across_transfers_short_rows_and_bed_changes() -> Result<()> {
    let (mut fast, mut indexed, mut indexed_host) = fixture()?;
    let (mut slow, mut generic, mut generic_host) = fixture()?;
    let rooms = ["room_1_1", "room_1_2", DORM, "dormitory_2"];
    for (s, w) in [(&mut fast, &mut indexed), (&mut slow, &mut generic)] {
        for (i, room) in rooms.iter().enumerate() {
            let dorm = room.starts_with("dorm");
            let length = if dorm { 5 } else { 3 };
            let mut plan = Vec::new();
            for j in 0..length {
                let name = format!("card_{i}_{j}");
                let id = format!("{room}_{j}");
                w.positions.push(Position {
                    id: id.clone(),
                    room_id: room.to_string(),
                    dormitory: dorm,
                    ..Default::default()
                });
                if dorm && j > 0 {
                    if j == 1 {
                        w.bed_slots.push(crate::Bed {
                            id: id.clone(),
                            room_id: room.to_string(),
                            ..Default::default()
                        });
                    }
                    w.beds.insert(id, name);
                    plan.push("Free".to_owned());
                } else {
                    w.occupants.insert(id, name.clone());
                    plan.push(name);
                }
            }
            s.data.plan.insert(room.to_string(), plan);
        }
    }
    fast.room_buffers.managed = true;
    let mut seed = 0x26a89a27u32;
    let mut draw = |n: usize| {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        (seed >> 8) as usize % n
    };
    let mut candidates: Vec<_> = indexed
        .occupants
        .values()
        .chain(indexed.beds.values())
        .cloned()
        .collect();
    for step in 0..512 {
        let room = rooms[draw(rooms.len())];
        let length = fast.data.plan[room].len();
        let width = if step % 5 == 0 {
            draw(length + 1)
        } else {
            length
        };
        for i in 0..width {
            let slot = i + draw(candidates.len() - i);
            candidates.swap(i, slot);
        }
        if step % 37 == 0 {
            for w in [&mut indexed, &mut generic] {
                w.config_revision += 1;
                w.config["mowerAlpha"] = json!(step % 74 != 0);
            }
        }
        let row = &candidates[..width];
        confirm_physical_room(&mut fast, &mut indexed, &mut indexed_host, room, row);
        confirm_physical_room(&mut slow, &mut generic, &mut generic_host, room, row);
        assert!(
            indexed.occupants.iter().eq(generic.occupants.iter()),
            "occupants on step {step}"
        );
        assert!(
            indexed.beds.iter().eq(generic.beds.iter()),
            "beds on step {step}"
        );
        assert!(
            indexed
                .work_position_changes
                .iter()
                .eq(generic.work_position_changes.iter()),
            "departures on step {step}"
        );
        assert_eq!(fast.physical_revision, slow.physical_revision);
        assert_eq!(fast.observation_revision, slow.observation_revision);
        let mut names = vec![];
        for r in rooms {
            let n = fast.data.plan[r].len();
            assert!(fast.room_buffers.physical.read(&indexed, r, n, &mut names));
            assert_eq!(&names[..n], physical_room(&generic, r, n));
        }
    }
    Ok(())
}

#[test]
fn duplicate_cards_and_custom_prefixes_fall_back_before_mutating_the_index() -> Result<()> {
    let (mut s, mut w, mut host) = fixture()?;
    s.room_buffers.managed = true;
    s.data.plan.insert("work".into(), names(&["A", "B"]));
    confirm_physical_room(&mut s, &mut w, &mut host, "work", &names(&["A", "B"]));
    assert!(s.room_buffers.physical.read(&w, "work", 2, &mut Vec::new()));
    confirm_physical_room(&mut s, &mut w, &mut host, "work", &names(&["A", "A"]));
    assert_eq!(physical_room(&w, "work", 2), names(&["A", "A"]));
    assert!(!s.room_buffers.physical.read(&w, "work", 2, &mut Vec::new()));
    confirm_physical_room(&mut s, &mut w, &mut host, "work", &names(&["A", "B"]));
    w.config_revision += 1;
    s.data.plan.insert("work_alt".into(), names(&["C"]));
    w.occupants.insert("work_alt_0".into(), "C".into());
    confirm_physical_room(&mut s, &mut w, &mut host, "work", &names(&["B", "A"]));
    assert!(!w.occupants.contains_key("work_alt_0"));
    assert_eq!(physical_room(&w, "work", 2), names(&["B", "A"]));
    assert!(!s.room_buffers.physical.read(&w, "work", 2, &mut Vec::new()));
    Ok(())
}

#[test]
fn overlapping_free_and_group_beds_use_first_regular_and_refresh_after_move() -> Result<()> {
    let (mut s, mut w, mut host) = fixture()?;
    s.data.plan.insert(DORM.into(), names(&["Free", "Free"]));
    s.data.dorms = vec![Dorm::new(DORM, 0), Dorm::new(DORM, 0), Dorm::new(DORM, 1)];
    s.data.group_dorms = vec![Dorm::new(DORM, 0)];
    for bed in [&mut s.data.dorms[1], &mut s.data.group_dorms[0]] {
        bed.name = "shadow".into();
        bed.time_micros = Some(77);
    }
    s.data.sync_operator_registration(Op {
        mood: 10.,
        ..Op::new("A")
    });
    w.morale.insert("A".into(), 10.);
    w.beds.insert("dormitory_1_0".into(), "A".into());
    observe_room(&mut s, &mut w, &mut host, DORM, None, &[])?;
    assert_eq!(s.data.dorms[0].name, "A");
    assert_eq!(s.data.dorms[0].time_micros, Some(micros(7.)));
    assert_eq!(s.data.dorms[1].time_micros, Some(77));
    assert_eq!(s.data.group_dorms[0].time_micros, Some(77));
    observations::invalidate_room_timers(
        &mut s.data,
        DORM,
        &mut s.room_buffers.residents,
        &mut s.room_buffers.timer_labels,
    );
    assert!(s.data.all_dorms().all(|b| b.time_micros.is_none()));
    assert!(s.data.operators["A"].dorm_recovery_observation.is_none());
    assert_eq!(s.room_buffers.timer_labels.len(), 1);
    w.beds.shift_remove("dormitory_1_0");
    w.beds.insert("dormitory_1_1".into(), "A".into());
    observe_room(&mut s, &mut w, &mut host, DORM, None, &[])?;
    assert!(s.room_buffers.timer_labels.is_empty());
    assert!(s.data.dorms[0].name.is_empty());
    assert_eq!(s.data.dorms[1].name, "shadow");
    assert_eq!(s.data.group_dorms[0].name, "shadow");
    assert_eq!(s.data.dorms[2].name, "A");
    assert_eq!(s.data.dorms[2].time_micros, Some(micros(7.)));
    assert_eq!(
        s.data.operators["A"].dorm_recovery_observation,
        Some((DORM.into(), 1, 0, micros(7.)))
    );
    Ok(())
}

#[test]
fn indexed_observations_match_live_rooms_during_late_registration_and_transfers() -> Result<()> {
    let mut fast = fixture()?;
    let mut live = fixture()?;
    let idle = "char_123_fang";
    let cards = ["A", "R", "Q", idle, "X"];
    for (s, w, _) in [&mut fast, &mut live] {
        w.config["availableIdleOperators"] = json!([idle]);
        s.data.plan.insert("work".into(), names(&["A", "R", "Q"]));
        s.data
            .plan
            .insert(DORM.into(), names(&["Free", "Free", "Free"]));
        s.data.dorms = (0..3).map(|i| Dorm::new(DORM, i)).collect();
        for name in ["A", "R", "Q", "X", "outgoing"] {
            // Two names start at the same stale position, a third has no slot.
            s.data.sync_operator_registration(Op {
                current_room: DORM.into(),
                current_index: if name == "outgoing" { -1 } else { 0 },
                mood: 24.,
                time_stamp_micros: Some(0),
                ..Op::new(name)
            });
            w.morale.insert(name.into(), 24.);
        }
        w.recovery_order.sync(&s.data);
    }
    fast.0.room_buffers.managed = true;
    fast.0.data.index_roster();
    for step in 0..96 {
        let room = if step % 3 == 1 { "work" } else { DORM };
        let len = if step % 5 == 1 { 1 } else { 3 };
        let row: Vec<String> = (0..len)
            .map(|i| cards[(step + i + 1) % cards.len()].to_owned())
            .collect();
        for (s, w, host) in [&mut fast, &mut live] {
            if step % 17 == 0 {
                w.config_revision += 1;
            }
            s.data.now_micros = micros(step as f64 / 7.);
            w.time = step as f64 / 7.;
            for (i, n) in ["A", "R", "Q"].into_iter().enumerate() {
                w.morale.insert(n.into(), ((step + 3 * i) % 25) as f64);
            }
            let mut task = Task::new(Kind::ShiftOn, s.data.now_micros);
            task.plan.insert(room.to_owned(), row.clone());
            confirm_physical_room(s, w, host, room, &row);
            observe_room(s, w, host, room, Some(&mut task), &[])?;
            if step % 4 == 0 {
                observe_room(s, w, host, room, Some(&mut task), &[])?;
            }
        }
        let a = &fast.0.data;
        let b = &live.0.data;
        assert!(a.operators.keys().eq(b.operators.keys()));
        assert!(a.operators.contains_key(idle));
        for (id, op) in a.operators.values().enumerate() {
            let other = &b.operators[id];
            assert_eq!(
                (
                    &op.current_room,
                    op.current_index,
                    op.dorm_position_version,
                    op.mood.to_bits(),
                    op.depletion_rate.to_bits(),
                    op.time_stamp_micros,
                    op.mood_is_prediction,
                    &op.dorm_recovery_observation,
                    op.resting_from_train,
                    op.temporary_dorm_fill
                ),
                (
                    &other.current_room,
                    other.current_index,
                    other.dorm_position_version,
                    other.mood.to_bits(),
                    other.depletion_rate.to_bits(),
                    other.time_stamp_micros,
                    other.mood_is_prediction,
                    &other.dorm_recovery_observation,
                    other.resting_from_train,
                    other.temporary_dorm_fill
                ),
                "step {step}, {}",
                op.name
            );
        }
        for (x, y) in a.all_dorms().zip(b.all_dorms()) {
            assert_eq!(
                (&x.name, x.time_micros),
                (&y.name, y.time_micros),
                "step {step}"
            );
        }
        assert_eq!(fast.0.observation_revision, live.0.observation_revision);
        assert_eq!(fast.0.physical_revision, live.0.physical_revision);
        assert!(
            fast.0
                .room_buffers
                .physical
                .view(&fast.1, room, 3)
                .is_some()
        );
    }
    Ok(())
}

#[test]
fn indexed_picker_rereads_morale_and_refreshes_account_after_each_registration() -> Result<()> {
    let ids = [
        "char_123_fang",
        "char_237_gravel",
        "char_103_angel",
        "char_102_texas",
    ];
    let mut fast = fixture()?;
    let mut live = fixture()?;
    let mut cached = selection::Picker::default();
    cached.set_managed(true);
    for (s, w, _) in [&mut fast, &mut live] {
        s.data.plan.insert(DORM.into(), names(&["Free", "Free"]));
        w.config["availableIdleOperators"] = json!(ids);
        w.config["freeBlacklist"] = json!([ids[1]]);
        for n in ["A", "B"] {
            s.data.sync_operator_registration(Op::new(n));
            w.morale.insert(n.into(), 24.);
        }
        w.morale.insert(ids[2].into(), 12.);
    }
    for step in 0..48 {
        let mut rows = vec![];
        let mut rebuilt = selection::Picker::default();
        for ((s, w, host), picker) in [(&mut fast, &mut cached), (&mut live, &mut rebuilt)] {
            if step == 2 {
                // No size change. Ranking must still follow live physical mood.
                w.morale.insert(ids[2].into(), 24.);
                w.morale.insert("B".into(), 4.);
            }
            if step == 4 {
                w.config_revision += 1;
                w.config["freeBlacklist"] = json!(["A", ids[2]]);
                w.config["availableIdleOperators"] = json!([ids[3], ids[2], ids[1], ids[0]]);
            }
            if step > 4 {
                w.morale
                    .insert("B".into(), if step % 3 == 0 { 25. } else { 24. });
                w.morale.insert(ids[1].into(), ((step * 7) % 25) as f64);
            }
            let mut row = names(&["Free", "Free"]);
            let mut task = Task::new(Kind::FillDorm, 0);
            if step % 2 == 1 {
                task.plan.insert("work".into(), names(&["B"]));
            }
            picker.pick_cards(w, host, &mut s.data, DORM, &mut row, &mut task, true)?;
            rows.push(row);
        }
        assert_eq!(rows[0], rows[1], "step {step}");
        if step == 0 {
            assert_eq!(rows[0], names(&[ids[2], "A"]));
        }
        if step == 2 {
            assert_eq!(rows[0], names(&["B", "A"]));
        }
        assert!(
            fast.0
                .data
                .operators
                .keys()
                .eq(live.0.data.operators.keys())
        );
        for (a, b) in fast
            .0
            .data
            .operators
            .values()
            .zip(live.0.data.operators.values())
        {
            assert!(a.dorm_mood_peers.iter().eq(b.dorm_mood_peers.iter()));
        }
    }
    Ok(())
}
