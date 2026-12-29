use super::*;
use crate::{
    Position, micros,
    mower::{
        backup::Backup,
        data::{GroupBinding, Op},
    },
};

fn fixture() -> (Monitor, World, Host, Scheduler) {
    let mut world = World::default();
    let host = Host::new(&mut world, Backup::default()).unwrap();
    (Monitor::default(), world, host, Scheduler::default())
}

#[test]
fn capture_is_throttled_and_slowdown_expires() {
    let (mut m, mut w, host, s) = fixture();
    let first = m.capture(0., &w, &host, &s, 20).unwrap();
    assert_eq!(first["status"], "running");
    assert_eq!(first["iterations"], 0);
    assert!(first.get("findings").is_none() && first.get("task").is_none());
    assert!(m.capture(999., &w, &host, &s, 22).is_none());
    w.time = 0.25;
    let partial = m.capture(1_000., &w, &host, &s, 25).unwrap();
    assert_eq!(partial["iterations"], 5);
    assert_eq!(partial["capturedHours"], 0.25);
    assert_eq!(
        m.capture(15_000., &w, &host, &s, 26).unwrap()["status"],
        "running"
    );
    let slow = m.capture(16_000., &w, &host, &s, 42).unwrap();
    assert_eq!(slow["status"], "slow");
    assert_eq!(slow["windowSeconds"], 15.);
    assert_eq!(slow["advancedHours"], 0.);
    assert_eq!(slow["iterations"], 17);
    w.time += 1.;
    let resumed = m.capture(17_000., &w, &host, &s, 48).unwrap();
    assert_eq!(resumed["status"], "running");
    assert_eq!(resumed["advancedHours"], 1.);
}

#[test]
fn event_window_keeps_the_left_boundary_without_recounting_and_bounds_bursts() {
    let (mut m, mut w, host, s) = fixture();
    for i in 0..300 {
        let id = if i < 44 {
            "expired".into()
        } else {
            format!("person-{}", i % 8)
        };
        w.events
            .push(json!({"type":"shift-on", "operators":[id,id]}));
    }
    for wall in [0., 1_000., 15_000.] {
        let snapshot = m.capture(wall, &w, &host, &s, 10).unwrap();
        assert_eq!(
            snapshot["recentEvents"],
            json!([{"label":"上班","count":256}])
        );
        let people = snapshot["operators"].as_array().unwrap();
        assert_eq!(people.len(), 5);
        assert_eq!(people[0]["id"], "person-4");
        assert!(people.iter().all(|op| op["eventCount"] == 32));
    }
    w.events.push(json!({"type":"shift-off","operators":["B"]}));
    let now = m.capture(16_000., &w, &host, &s, 15).unwrap();
    assert_eq!(now["recentEvents"], json!([{"label":"下班","count":1}]));
    assert_eq!(now["operators"][0]["id"], "B");
    assert_eq!(now["operators"].as_array().unwrap().len(), 1);
}

#[test]
fn queued_and_active_tasks_are_read_in_place_with_current_bindings() {
    let (mut m, mut w, host, mut s) = fixture();
    let id = catalog::resolve_operator_char_id("令");
    let mut later = Task::new(Kind::Fiammetta, micros(30.));
    later.metadata = format!("{id},  A");
    later.plan.insert(
        "dormitory_1".to_owned(),
        vec!["Current".into(), "Free".into()],
    );
    let mut sooner = Task::new(Kind::ShiftOn, micros(10.));
    sooner.plan.insert("room_1_1".to_owned(), vec!["A".into()]);
    s.queue.tasks = vec![later, sooner, Task::new(Kind::ShiftOff, micros(10.))];
    let order: Vec<_> = s.queue.tasks.iter().map(|t| t.id).collect();
    w.morale.insert("A".into(), 9.);
    w.morale.insert(id.into(), 8.);
    w.beds.insert("dormitory_3_1".into(), id.into());
    w.occupants.insert("dormitory_3_1".into(), "A".into());
    s.data.operators.insert(
        "A".into(),
        Op {
            native_name: "原生甲".into(),
            current_room: "dormitory_2".into(),
            upper_limit: 12.,
            group: "main".into(),
            group_bindings: ["shared", "main"]
                .into_iter()
                .map(|x| GroupBinding {
                    group: x.into(),
                    ..Default::default()
                })
                .collect(),
            ..Op::new("A")
        },
    );
    let queued = m.capture(0., &w, &host, &s, 100).unwrap();
    assert_eq!(
        queued["task"],
        json!({"source":"queued","label":"上班","rooms":["room_1_1"],
        "metadata":"","dueHours":10.0})
    );
    assert_eq!(
        queued["operators"],
        json!([{"id":"A","name":"原生甲","room":"dormitory_2",
        "groups":["main","shared"],"morale":9.0,"upperLimit":12.0,"eventCount":0}])
    );
    s.active_task = Some(order[0]);
    let active = m.capture(1_000., &w, &host, &s, 101).unwrap();
    assert_eq!(
        active["task"],
        json!({"source":"active","label":"菲亚充能","rooms":["dormitory_1"],
        "metadata":"令,  A","dueHours":30.0})
    );
    assert_eq!(active["operators"][0]["name"], "令");
    assert_eq!(active["operators"][0]["room"], "dormitory_3");
    assert!(s.queue.tasks.iter().map(|t| t.id).eq(order));
    assert_eq!(w.morale["A"], 9.);
}

#[test]
fn historical_constraints_take_priority_without_guessing_from_text_or_group_names() {
    let (mut m, mut w, host, mut s) = fixture();
    let id = catalog::resolve_operator_char_id("远牙");
    w.positions = vec![
        Position {
            group: "main".into(),
            primary: "A".into(),
            ..Default::default()
        },
        Position {
            group: "main".into(),
            primary: "D".into(),
            permanent: true,
            ..Default::default()
        },
    ];
    w.events.push(json!({"type":"shift-on","operators":["B"]}));
    for name in ["E", "F"] {
        s.data.operators.insert(
            name.into(),
            Op {
                native_name: "重复".into(),
                ..Op::new(name)
            },
        );
    }
    s.data.operators.insert(
        "A".into(),
        Op {
            native_name: "原生甲".into(),
            ..Op::new("A")
        },
    );
    w.diagnostics = vec![
        json!({"code":"group-blocked","message":format!("group:{id}: insufficient available candidates or beds; original occupants retained")}),
        json!({"code":"mower-backup-cycle","message":"副表条件循环，令当前预演终止"}),
        json!({"code":"mower-shift-bed-conflict","message":"重复、原生甲: forced dorm task waits for valid recovery beds"}),
        json!({"code":"mower-task-exception","message":format!("预演异常{id}未完成")}),
        json!({"code":"group-blocked","message":"group:main: insufficient available candidates or beds; original occupants retained"}),
    ];
    let before = w.diagnostics.clone();
    let snapshot = m.capture(0., &w, &host, &s, 0).unwrap();
    let f = &snapshot["findings"];
    assert_eq!(f[0]["operatorIds"], json!(["A"]));
    assert!(
        f[0]["message"]
            .as_str()
            .unwrap()
            .contains("当前关联干员：原生甲")
    );
    assert_eq!(f[1]["operatorIds"], json!([id]));
    assert!(
        f[1]["message"]
            .as_str()
            .unwrap()
            .contains("预演异常远牙未完成")
    );
    assert_eq!(f[2]["operatorIds"], json!(["A"]));
    assert_eq!(f[3]["operatorIds"], json!([]));
    assert_eq!(f[4]["operatorIds"], json!([]));
    assert_eq!(snapshot["operators"][0]["id"], "A");
    assert_eq!(snapshot["operators"][2]["id"], "B");
    assert_eq!(w.diagnostics, before);
}

#[test]
fn findings_count_observed_activity_and_exclude_position_corrections() {
    let (mut m, mut w, host, s) = fixture();
    w.diagnostic("mower-backup-cycle", "循环");
    for (i, kind) in ["shift-off", "shift-on", "shift-off", "shift-on"]
        .into_iter()
        .enumerate()
    {
        w.events
            .push(json!({"type":kind,"time": i as f64 / 100., "operators":["A","A"]}));
    }
    w.events.push(
        json!({"type":"shift-on","reason":"position-correction","time":3.,"operators":["A"]}),
    );
    for i in 0..3 {
        w.events.push(json!({"time":i,"type":"backup-plan","backupIndex":0,"backupName":"库存副表","operators":[]}));
        w.events
            .push(json!({"time":i,"type":"fiammetta","operators":["F","A"]}));
    }
    let snapshot = m.capture(0., &w, &host, &s, 0).unwrap();
    let f = &snapshot["findings"];
    assert_eq!(f.as_array().unwrap().len(), 4);
    assert!(
        f[1]["message"]
            .as_str()
            .unwrap()
            .contains("A 上班 2 次、下班 2 次，模拟时间跨度 1.8 分钟")
    );
    assert!(
        f[2]["message"]
            .as_str()
            .unwrap()
            .contains("库存副表 切换 3 次，模拟时间跨度 120 分钟")
    );
    assert_eq!(f[3]["code"], "repeated-fiammetta");
    assert_eq!(f[3]["operatorIds"], json!(["F", "A"]));
    let expired = m.capture(16_000., &w, &host, &s, 1).unwrap();
    assert_eq!(expired["findings"].as_array().unwrap().len(), 1);
    assert!(
        expired["findings"][0]["message"]
            .as_str()
            .unwrap()
            .contains("曾报告")
    );
}

#[test]
fn small_charges_require_both_measured_values_on_the_same_target() {
    let (mut m, mut w, host, s) = fixture();
    for (before, after) in [
        (None, 24.),
        (Some(24.), 23.),
        (Some(-1.), 0.),
        (Some(24.), 25.),
        (Some(22.9), 24.),
    ] {
        w.events
            .push(json!({"type":"fiammetta","operators":["F","A"],
            "moraleBefore":[24,before],"moraleAfter":[23,after]}));
    }
    let initial = m.capture(0., &w, &host, &s, 0).unwrap();
    assert_eq!(initial["findings"].as_array().unwrap().len(), 1);
    w.events
        .push(json!({"type":"fiammetta","operators":["F","B"],
            "moraleBefore":[24,23.9],"moraleAfter":[23.9,24]}));
    let actual = m.capture(1_000., &w, &host, &s, 0).unwrap();
    let finding = &actual["findings"][1];
    assert_eq!(finding["code"], "small-fiammetta-charge");
    assert_eq!(finding["operatorIds"], json!(["B"]));
    assert!(
        finding["message"]
            .as_str()
            .unwrap()
            .contains("B：23.9 → 24，增加 0.1")
    );
}

#[test]
fn findings_are_bounded_and_deduplicated_in_newest_first_order() {
    let (mut m, mut w, host, s) = fixture();
    for i in 0..10 {
        w.diagnostic("mower-task-exception", &format!("预演异常 {i}"));
    }
    w.diagnostics.push(w.diagnostics.last().unwrap().clone());
    let snapshot = m.capture(0., &w, &host, &s, 0).unwrap();
    let f = snapshot["findings"].as_array().unwrap();
    assert_eq!(f.len(), 6);
    assert!(f[0]["message"].as_str().unwrap().contains("预演异常 9"));
    assert!(f[5]["message"].as_str().unwrap().contains("预演异常 4"));
}
