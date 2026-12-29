use super::*;
use data::Dorm;
use journal::Journal;
use serde_json::json;

const DORM: &str = "dormitory_1";
const DUE: i64 = 17_100_000_000;

fn plan(rows: &[(&str, &[&str])]) -> Plan {
    rows.iter()
        .map(|(room, row)| {
            (
                room.to_string(),
                row.iter().map(|n| n.to_string()).collect(),
            )
        })
        .collect()
}
fn work(kind: Kind, rows: &[(&str, &[&str])]) -> Task {
    Task {
        plan: plan(rows),
        ..Task::new(kind, 0)
    }
}

fn fixture() -> Data {
    let mut data = Data {
        alpha: true,
        plan: plan(&[
            ("central", &["A"]),
            ("meeting", &["B"]),
            (DORM, &["K", "Free"]),
        ]),
        dorms: vec![Dorm::new(DORM, 1)],
        ..Default::default()
    };
    for (name, room, group, cover) in [
        ("A", "central", "g", "R"),
        ("B", "meeting", "g", "S"),
        ("K", DORM, "", ""),
        ("R", "", "", ""),
        ("S", "", "", ""),
    ] {
        let mut op = Op::new(name);
        op.group = group.into();
        op.time_stamp_micros = Some(0);
        if !room.is_empty() {
            op.room = room.into();
            op.index = 0;
            op.set_position(room, 0);
            op.operator_type = "high".into();
        }
        if !cover.is_empty() {
            op.replacement.push(cover.into());
        }
        data.sync_operator_registration(op);
    }
    data.operators["A"].mood = 5.;
    data.group_shift_state.insert("g".into(), false);
    data
}

fn resting() -> Data {
    let mut data = fixture();
    data.operators["A"].set_position(DORM, 1);
    data.operators["R"].set_position("central", 0);
    data.dorms[0].name = "A".into();
    data.dorms[0].time_micros = Some(DUE);
    data.group_shift_state["g"] = true;
    data
}

fn scheduler(data: Data, task: &Task) -> Scheduler {
    let mut s = Scheduler::default();
    s.data = data;
    s.queue.push(task.clone());
    s
}

#[test]
fn explicit_backup_consumes_transitive_overlap_but_preserves_protected_work() {
    let data = fixture();
    let outer = work(Kind::ShiftOff, &[("meeting", &["S"])]);
    let mut bridge = work(Kind::SelfCorrection, &[("central", &["S"])]);
    bridge.time_micros = 90_000_000;
    bridge.details.arrangement_retry_due_micros = Some(60_000_000);
    let mut retained = work(Kind::ReOrder, &[("central", &["A"])]);
    retained.execution_retained = true;
    let mut future = work(Kind::ShiftOn, &[("meeting", &["B"])]);
    future.time_micros = 60_000_001;
    let transition = plan(&[("central", &["R"])]);
    let (combined, consumed) = coalesce_backup_transition(
        &data,
        &transition,
        &[outer.clone(), bridge.clone(), retained, future],
    );
    assert_eq!(
        consumed.iter().map(|t| t.id).collect::<Vec<_>>(),
        [outer.id, bridge.id]
    );
    assert_eq!(combined, transition);
}

#[test]
fn explicit_cover_requires_bed_but_transfer_does_not() {
    let mut data = fixture();
    let explicit = Set::from_iter([alpha::alpha_position("central", 0)]);
    let shift = plan(&[("central", &["R"])]);
    let with_bed =
        departure::complete_backup_departure(&data, &shift, &explicit, &Set::default()).unwrap();
    assert_eq!(with_bed[DORM], ["Current", "A"]);
    assert!(!with_bed.contains_key("meeting"));
    assert_eq!(data.operators["A"].current_room, "central");
    let reserved = Set::from_iter([alpha::alpha_position(DORM, 1)]);
    let err =
        departure::complete_backup_departure(&data, &shift, &explicit, &reserved).unwrap_err();
    assert_eq!(err.downcast_ref::<RecoveryBlocked>().unwrap().names, ["A"]);
    data.dorms.clear();
    let transfer = plan(&[("central", &["R"]), ("meeting", &["A"])]);
    assert_eq!(
        departure::complete_backup_departure(&data, &transfer, &explicit, &reserved).unwrap(),
        transfer
    );
}

#[test]
fn recovery_requires_the_specific_active_cover_and_group() {
    let mut data = resting();
    data.operators["A"].set_position("", -1);
    let pending = |d: &Data| covered_recovery_pending(d, &d.operators["A"]);
    assert!(!pending(&data));
    data.backup_explicit_tasks
        .push(plan(&[("central", &["R"])]));
    assert!(pending(&data));
    data.excluded_candidates.insert("R".into());
    assert!(!pending(&data));
    data.excluded_candidates.clear();
    data.group_shift_state["g"] = false;
    assert!(!pending(&data));
}

#[test]
fn ordinary_batch_under_exhaust_override_retains_explicit_assignments() {
    let mut data = fixture();
    data.operators["A"].exhaust_require = true;
    let mut task = work(
        Kind::ShiftOff,
        &[("central", &["R"]), (DORM, &["Current", "A"])],
    );
    task.ordinary_coordination = true;
    task.coordination_request_names = vec!["A".into()];
    let mut intent = task.plan.clone();
    let mut transitions = Map::from_iter([("g".into(), true)]);
    let protected = Set::from_iter([alpha::alpha_position(DORM, 1)]);
    assert!(!overlay::filter_exhausted_intent(
        &data,
        &data,
        &task,
        &mut intent,
        &mut transitions,
        &protected
    ));
    assert_eq!(intent, task.plan);
    assert!(overlay::filter_exhausted_intent(
        &data,
        &data,
        &task,
        &mut intent,
        &mut transitions,
        &Set::default()
    ));
    assert!(strip_current(intent).is_empty());
    assert!(transitions.is_empty());
}

#[test]
fn rollback_restores_queue_order_first_fallback_and_optional_fields() {
    let mut data = fixture();
    data.operators["R"].dorm_mood_fallback = DORM.into();
    let mut task = work(Kind::ShiftOff, &[("central", &["R"])]);
    let before = task.clone();
    let mut queue = Queue {
        tasks: vec![
            Task::default(),
            task.clone(),
            Task::default(),
            Task::default(),
        ],
    };
    let ids = |q: &Queue| q.iter().map(|t| t.id).collect::<Vec<_>>();
    let expected = ids(&queue);
    let mut journal = Journal::new(&data, &mut task, &mut queue, true);
    let removed = [queue[0].clone(), queue[2].clone()];
    journal.consume(&mut queue, &removed);
    task.plan.clear();
    task.details.backup_refresh_rules = Some(Map::default());
    task.details.preview_return_veto = Some(Default::default());
    journal.set_fallback(&mut data.operators["R"], "dormitory_2");
    journal.set_fallback(&mut data.operators["R"], "");
    journal.rollback(&mut data, &mut task, &mut queue);
    assert_eq!(task.plan, before.plan);
    assert_eq!(task.id, before.id);
    assert!(
        task.details.backup_refresh_rules.is_none() && task.details.preview_return_veto.is_none()
    );
    assert_eq!(ids(&queue), expected);
    assert_eq!(data.operators["R"].dorm_mood_fallback, DORM);
}

#[test]
fn projection_clears_vacated_unmentioned_slots_and_preserves_only_unmoved_timers() {
    let before = resting();
    let mut data = before.clone();
    projection::apply_step(
        &mut data,
        &work(Kind::ReOrder, &[("central", &["B"])]),
        &Map::default(),
        false,
        None,
    );
    assert_eq!(data.dorms[0].time_micros, Some(DUE));
    let changes = projection::delta(&before, &data, &Set::default(), None);
    assert_eq!(
        changes,
        plan(&[("central", &["B"]), ("meeting", &["Free"])])
    );
    projection::apply_step(
        &mut data,
        &work(Kind::ShiftOn, &[("central", &["A"])]),
        &Map::default(),
        false,
        None,
    );
    assert_eq!(data.dorms[0].time_micros, None);
    assert_eq!(data.dorms[0].name, "");
    assert_eq!(before.operators["A"].current_room, DORM);
}

#[test]
fn admission_classifies_idle_fill_and_subsequent_required_resident() {
    let mut data = fixture();
    let mut step = work(Kind::FillDorm, &[(DORM, &["Current", "R"])]);
    projection::apply_step(&mut data, &step, &Map::default(), false, None);
    assert!(data.operators["R"].temporary_dorm_fill);
    step.kind = Kind::ShiftOff;
    projection::apply_step(&mut data, &step, &Map::default(), false, None);
    assert!(!data.operators["R"].temporary_dorm_fill);
}

#[test]
fn predictions_and_elapsed_time_do_not_release_parked_return() {
    let mut task = work(Kind::ShiftOn, &[("central", &["A"])]);
    task.time_micros = -123;
    let mut s = scheduler(resting(), &task);
    let mut journal = Journal::new(&s.data, &mut task, &mut s.queue, false);
    task.plan.clear();
    task.details.backup_refresh_rules = Some(Map::default());
    assert!(wait::park_empty(&mut s, &mut task, &mut journal, &[]));
    assert!(s.queue.is_empty());
    assert!(task.details.backup_refresh_rules.is_none());
    assert_eq!(next_preview_recovery_observation(&s), DUE);
    s.data.now_micros = DUE + 1;
    s.data.operators["A"].mood_is_prediction = true;
    s.data.operators["A"].time_stamp_micros = Some(DUE + 1);
    assert!(!wait::resume_with(&mut s, |_, _, _| panic!()).unwrap());
    s.data.operators["A"].mood_is_prediction = false;
    assert!(wait::resume_with(&mut s, |_, _, _| panic!()).unwrap());
    assert!(s.waiting_recovery.is_empty());
    assert!(s.data.waiting_recovery_names.is_empty());
    assert_eq!(s.queue[0].id, task.id);
    assert_eq!(s.queue[0].time_micros, -123);
    assert!(s.queue[0].execution_retained);
}

#[test]
fn veto_tracks_only_relevant_condition_and_measured_operator() {
    let mut task = work(Kind::SelfCorrection, &[("central", &["A"])]);
    let mut s = scheduler(resting(), &task);
    s.data.plan_conditions = vec![false, false];
    s.data.operators["A"].mood = 24.;
    let mut journal = Journal::new(&s.data, &mut task, &mut s.queue, false);
    task.plan.clear();
    task.details.preview_return_veto = Some(queue::PreviewReturnVeto {
        conditions: vec![0],
        names: vec!["K".into()],
    });
    assert!(wait::park_empty(&mut s, &mut task, &mut journal, &[]));
    assert_eq!(next_preview_recovery_observation(&s), i64::MAX);
    s.data.plan_conditions[1] = true;
    s.data.operators["A"].time_stamp_micros = Some(88);
    assert!(!wait::resume_with(&mut s, |_, _, _| panic!()).unwrap());
    s.data.operators["K"].time_stamp_micros = Some(89);
    assert!(wait::resume_with(&mut s, |_, _, _| panic!()).unwrap());
}

#[test]
fn empty_plan_reservation_changes_require_successful_readmission() {
    let task = work(Kind::SelfCorrection, &[("central", &["R"])]);
    let mut s = scheduler(fixture(), &task);
    let mut owner = Task::new(Kind::SelfCorrection, 10);
    owner
        .details
        .group_shift_expected
        .insert(alpha::alpha_position("central", 0), "A".into());
    s.queue.push(owner);
    let projection = rooms::project_arrangements(&s.data, &[&task.plan]);
    let failure = || RecoveryBlocked {
        projection: projection.clone(),
        names: vec!["A".into()],
        reserved_names: Set::from_iter(["A".into()]),
        explicit_slots: Set::default(),
        reserved_slots: Set::default(),
        message: NO_BED.into(),
    };
    assert!(park_backup_departure_recovery(
        &mut s,
        &task,
        &failure(),
        &[]
    ));
    assert_eq!(next_preview_recovery_observation(&s), i64::MAX);
    assert!(!wait::resume_with(&mut s, |_, _, _| panic!()).unwrap());
    s.queue[0]
        .details
        .urgent_recovery_reserved_names
        .push("R".into());
    let mut count = 0;
    assert!(
        !wait::resume_with(&mut s, |_, _, _| {
            count += 1;
            Ok(Some(failure()))
        })
        .unwrap()
    );
    assert_eq!(count, 1);
    assert!(!wait::resume_with(&mut s, |_, _, _| panic!()).unwrap());
    s.queue[0].details.group_shift_expected.clear();
    assert!(wait::resume_with(&mut s, |_, _, _| Ok(None)).unwrap());
    assert_eq!(s.queue.last().unwrap().id, task.id);
}

#[test]
fn complete_preview_keeps_physical_positions_until_dispatch() -> Result<()> {
    let mut data = fixture();
    data.operators["A"].group.clear();
    data.operators["B"].group.clear();
    let mut task = work(
        Kind::ShiftOff,
        &[("central", &["R"]), (DORM, &["Current", "A"])],
    );
    let mut s = scheduler(data, &task);
    s.active_task = Some(task.id);
    let mut w = World {
        config: json!({"mowerAlpha":true}),
        schedule: json!({"sourceWorkspace":{}}),
        ..Default::default()
    };
    let backup = backup::Backup::new(&mut w)?;
    let mut host = Host::new(&mut w, backup)?;
    let result = preview_shift_task(&mut s, &mut w, &mut host, &mut task)?;
    assert!(!result.parked && !result.preview_noop);
    assert_eq!(at(&task.plan, "central", 0), Some("R"));
    assert_eq!(at(&task.plan, DORM, 1), Some("A"));
    assert_eq!(s.data.operators["A"].current_room, "central");
    assert!(s.data.dorms[0].name.is_empty());
    assert_eq!(s.queue[0].id, task.id);
    assert_eq!(s.queue[0].plan, task.plan);
    Ok(())
}

const FANG: &str = "char_123_fang";
const COVER: &str = "char_240_wyvern";
const PEER: &str = "char_208_melan";
const SPARE: &str = "char_122_beagle";
const WORK: &str = "room_1_1";

fn compiled_alpha(
    workspace: &crate::Value,
    free_blacklist: &[&str],
) -> Result<(Scheduler, World, Host)> {
    let schedule = crate::compile::compile(workspace, &json!({}))?;
    let mut config = crate::compile::runtime_config(&schedule)?;
    config["mowerAlpha"] = true.into();
    config["idleOperators"] = json!([]);
    config["freeBlacklist"] = json!(free_blacklist);
    let mut w = World::new(schedule, config, json!({}), Default::default())?;
    let backup = backup::Backup::new(&mut w)?;
    let mut host = Host::new(&mut w, backup)?;
    let mut s = Scheduler::new(&mut w, &mut host)?;
    s.initial = false;
    s.first_init = false;
    s.initial_staffing_pending = false;
    Ok((s, w, host))
}

// Exercise the native compiler, backup selector and preview against one shared
// physical lineup. The return itself makes the low-morale condition true.
fn configured_return() -> Result<(Scheduler, World, Host, Task)> {
    let slot = |name: &str, group: Option<&str>, replacement: &[&str]| json!({"occupant":{"kind":"operator","operatorId":name},"groupId":group,"replacements":replacement});
    let free = json!({"occupant":{"kind":"free"},"groupId":null,"replacements":[]});
    let workspace = json!({
        "mainPlan":{"conf":{},"facilities":{
            "room_1_1":{"roomId":WORK,"type":"manufacture","level":3,"product":"gold",
                "slots":[slot(FANG,Some("g"),&[COVER])]},
            "recycle":{"roomId":"recycle","type":"recycle","level":1,
                "slots":[slot(PEER,Some("g"),&[SPARE])]},
            "dormitory_1":{"roomId":DORM,"type":"dormitory","level":5,
                "slots":[free,free,slot("char_179_cgbird",None,&[]),
                    slot("char_124_kroos",None,&[]),slot("char_120_hibisc",None,&[])]}
        }},
        "compatibility":{"backupPlans":[{
            "name":"departure",
            "trigger":"op_data.operators['芬'].is_working() and op_data.operators['芬'].current_mood() < 10",
            "plan":{},"task":{"room_1_1":["香草"]}
        }]}
    });
    let (mut s, mut w, host) = compiled_alpha(&workspace, &[SPARE])?;
    for op in s.data.operators.values_mut() {
        let room = op.room.clone();
        op.set_projected_position(&room, op.index);
        op.time_stamp_micros = Some(0);
        op.mood = 24.;
    }
    s.data.operators[FANG].set_projected_position(DORM, 0);
    s.data.operators[FANG].mood = 5.;
    s.data.operators[COVER].set_projected_position(WORK, 0);
    s.data.operators[SPARE].set_projected_position(DORM, 1);
    for op in s.data.operators.values() {
        w.morale.insert(op.name.clone(), op.mood);
        if !op.current_room.is_empty() && !op.is_resting() {
            w.occupants.insert(
                format!("{}_{}", op.current_room, op.current_index),
                op.name.clone(),
            );
        }
    }
    for bed in &mut s.data.dorms {
        let (name, time) = match bed.position.1 {
            0 => (FANG, DUE),
            1 => (SPARE, 0),
            _ => continue,
        };
        bed.name = name.into();
        bed.time_micros = Some(time);
        w.beds
            .insert(format!("{}_{}", DORM, bed.position.1), name.into());
    }
    s.data.group_shift_state.insert("g".into(), true);
    let task = work(Kind::SelfCorrection, &[(WORK, &[FANG])]);
    s.queue.tasks = vec![task.clone()];
    s.active_task = Some(task.id);
    Ok((s, w, host, task))
}

#[test]
fn backup_veto_retains_original_return_until_a_fresh_measurement() -> Result<()> {
    let (mut s, mut w, mut host, mut task) = configured_return()?;
    let result = preview_shift_task(&mut s, &mut w, &mut host, &mut task)?;
    assert!(result.parked && result.preview_noop);
    assert_eq!(next_preview_recovery_observation(&s), DUE);
    s.active_task = None;
    assert!(s.queue.is_empty());
    assert_eq!(s.waiting_recovery[0].task.id, task.id);
    assert_eq!(at(&task.plan, WORK, 0), Some(FANG));
    assert!(task.details.backup_shift_conditions.is_none());
    assert_eq!(s.data.plan_conditions, [false]);

    s.data.now_micros = DUE;
    w.time = crate::hours(DUE);
    assert!(!resume_preview_recovery(&mut s, &mut w, &host)?);
    w.morale.insert(FANG.into(), 24.);
    s.data.operators[FANG].mood = 24.;
    s.data.operators[FANG].time_stamp_micros = Some(DUE);
    assert!(resume_preview_recovery(&mut s, &mut w, &host)?);
    let mut retry = s.queue[0].clone();
    assert_eq!(retry.id, task.id);
    s.active_task = Some(retry.id);
    let result = preview_shift_task(&mut s, &mut w, &mut host, &mut retry)?;
    assert!(!result.parked && !result.preview_noop);
    assert_eq!(at(&retry.plan, WORK, 0), Some(FANG));
    assert_eq!(w.occupants["room_1_1_0"], COVER);
    Ok(())
}

#[test]
fn backup_readmission_rechecks_conflicting_empty_plan_claims() -> Result<()> {
    let (mut s, mut w, mut host, mut task) = configured_return()?;
    let mut owner = Task::new(Kind::SelfCorrection, 5_000_000_000);
    owner
        .details
        .urgent_recovery_reserved_names
        .push(FANG.into());
    s.queue.push(owner);
    let err = preview_shift_task(&mut s, &mut w, &mut host, &mut task).unwrap_err();
    let failure = err.downcast_ref::<RecoveryBlocked>().unwrap();
    assert!(park_backup_departure_recovery(
        &mut s,
        &task,
        failure,
        &host.backup.observation_names
    ));
    s.active_task = None;
    assert_eq!(next_preview_recovery_observation(&s), i64::MAX);
    s.queue[0]
        .details
        .urgent_recovery_reserved_names
        .push(COVER.into());
    assert!(!resume_preview_recovery(&mut s, &mut w, &host)?);
    s.queue[0].details.urgent_recovery_reserved_names.clear();
    assert!(resume_preview_recovery(&mut s, &mut w, &host)?);
    assert_eq!(s.queue.last().unwrap().id, task.id);
    assert!(s.waiting_recovery.is_empty());
    assert_eq!(s.data.plan_conditions, [false]);
    assert_eq!(s.data.operators[FANG].current_room, DORM);
    Ok(())
}

// A and B share a post, but each needs a different cover. A cannot leave
// while B rests. A pending return for B may run if the combined preview
// proves that both tasks can finish, with any new backup owners in effect.
fn shared_departure(changed_owner: bool) -> Result<(Scheduler, World, Host, Task)> {
    use crate::catalog::resolve_operator_char_id as id;
    let slot = |name: &str, group: &str, cover: &str| {
        let covers = if cover.is_empty() {
            vec![]
        } else {
            vec![id(cover)]
        };
        json!({"occupant":{"kind":"operator","operatorId":id(name)},"groupId":group,"replacements":covers})
    };
    let mut shared = slot("调香师", "a", "安赛尔");
    shared["groupBindings"] = json!([{"groupId":"b","replacements":[id("杜林")]}]);
    let free = json!({"occupant":{"kind":"free"},"groupId":null,"replacements":[]});
    let mut workspace = json!({
        "mainPlan":{"conf":{},"facilities":{
            "room_1_1":{"roomId":WORK,"type":"manufacture","level":3,"product":"gold","slots":[slot("芬","a","香草")]},
            "room_1_2":{"roomId":"room_1_2","type":"manufacture","level":3,"product":"gold","slots":[slot("克洛丝","a","翎羽")]},
            "room_1_3":{"roomId":"room_1_3","type":"power","level":3,"slots":[slot("芙蓉","b","安德切尔")]},
            "room_2_1":{"roomId":"room_2_1","type":"manufacture","level":3,"product":"exp","slots":[shared]},
            "dormitory_1":{"roomId":DORM,"type":"dormitory","level":5,"slots":[free,free,free,free,slot("夜莺","","")]}
        }},"compatibility":{"backupPlans":[]}
    });
    if changed_owner {
        workspace["compatibility"]["backupPlans"] = json!([{
            "name":"b resting","trigger":"op_data.operators['芙蓉'].is_working() != True",
            "plan":{"room_1_2":{"plans":[{"agent":"炎熔","group":"b","replacement":["翎羽"]}]}}
        }]);
    }
    let (mut s, mut w, mut host) = compiled_alpha(&workspace, &[])?;
    if changed_owner {
        host.backup
            .activate(&mut s, &mut w, &[true], &mut Task::default())?;
    }
    for op in s.data.operators.values_mut() {
        op.set_projected_position("", -1);
        op.mood = 24.;
        op.time_stamp_micros = Some(0);
    }
    let second = if changed_owner { "翎羽" } else { "克洛丝" };
    for (room, name, index) in [
        (WORK, "芬", 0),
        ("room_1_2", second, 0),
        ("room_1_3", "安德切尔", 0),
        ("room_2_1", "杜林", 0),
        (DORM, "夜莺", 4),
    ] {
        s.data.operators[id(name)].set_projected_position(room, index);
        w.occupants
            .insert(format!("{room}_{index}"), id(name).into());
    }
    let mut resting = vec!["芙蓉", "调香师"];
    if changed_owner {
        resting.insert(1, "炎熔");
    }
    for (i, bed) in s.data.dorms.iter_mut().enumerate() {
        bed.time_micros = Some(0);
        if let Some(name) = resting.get(i) {
            bed.name = id(name).into();
            s.data.operators[id(name)].set_projected_position(DORM, i as i32);
            w.beds.insert(format!("{DORM}_{i}"), id(name).into());
        }
    }
    s.data.operators[FANG].mood = 2.;
    w.morale.insert(FANG.into(), 2.);
    s.data.group_shift_state = Map::from_iter([("a".into(), false), ("b".into(), true)]);
    let mut failed = work(
        Kind::ReOrder,
        &[
            (WORK, &[COVER]),
            ("room_1_2", &[id("翎羽")]),
            (DORM, &["Current", "Current", "Current", FANG, "Current"]),
        ],
    );
    failed.time_micros = -3_600_000_000;
    queue::retain_failed_task(
        &w,
        &s.data,
        &[],
        &mut failed,
        "shared replacement conflict",
        None,
    );
    s.queue.tasks = vec![failed];
    let mut returning = work(Kind::ShiftOn, &[("room_1_3", &[id("芙蓉")])]);
    if changed_owner {
        returning
            .plan
            .insert("room_1_2".into(), vec![id("炎熔").into()]);
    }
    Ok((s, w, host, returning))
}

#[test]
fn shared_cover_release_requires_both_projected_arrangements_to_succeed() -> Result<()> {
    use crate::catalog::resolve_operator_char_id as id;
    for changed_owner in [false, true] {
        let (s, w, host, candidate) = shared_departure(changed_owner)?;
        let failed = &s.queue[0];
        let proofs = dependency::dependency_proofs(
            &s.data,
            &candidate,
            &s.queue.tasks,
            &mut transition::Model::new(&w, &host),
        )?;
        let allowed = &proofs[&failed.id];
        assert_eq!(at(allowed, "room_1_3", 0), Some(id("芙蓉")));
        if changed_owner {
            assert_eq!(at(allowed, "room_1_2", 0), Some(id("克洛丝")));
            assert_eq!(at(&candidate.plan, "room_1_2", 0), Some(id("炎熔")));
            assert_eq!(s.data.plan_conditions, [true]);
        }
        let can_return = |failed: &Task, candidate: &Task| {
            verified_recovery_dependency_return(
                &s.data,
                failed,
                candidate,
                &s.queue.tasks,
                &w,
                &host,
            )
        };
        assert!(can_return(failed, &candidate)?);
        let mut future = candidate.clone();
        future.time_micros = 1;
        assert!(!can_return(failed, &future)?);
        let mut blocked = failed.clone();
        blocked.arrangement_started = true;
        assert!(!can_return(&blocked, &candidate)?);
        blocked.arrangement_started = false;
        blocked
            .plan
            .insert("room_1_3".into(), vec![id("安德切尔").into()]);
        assert!(!can_return(&blocked, &candidate)?);
        assert_eq!(failed.time_micros, -3_600_000_000);
        assert_eq!(s.data.operators[id("芙蓉")].current_room, DORM);
        assert!(s.data.group_is_resting("b"));
    }
    Ok(())
}

#[test]
fn borrowed_pending_interval_detaches_only_for_edits_or_interleaved_claims() {
    let tasks = (0..5)
        .map(|i| Task::new(Kind::ShiftOn, i))
        .collect::<Vec<_>>();
    let mut pending = matching_tasks(&tasks, |t| (1..=3).contains(&t.time_micros));
    assert!(matches!(pending, Cow::Borrowed(_)));
    pending.to_mut()[0]
        .plan
        .insert("meeting".into(), vec!["B".into()]);
    assert!(tasks[1].plan.is_empty());
    let interleaved = matching_tasks(&tasks, |t| t.time_micros % 2 == 0);
    assert!(matches!(interleaved, Cow::Owned(_)));
    assert_eq!(
        interleaved.iter().map(|t| t.id).collect::<Vec<_>>(),
        [tasks[0].id, tasks[2].id, tasks[4].id]
    );
}

#[test]
fn delta_respects_changed_layout_and_first_registered_occupants() {
    let before = fixture();
    let mut after = before.clone();
    after.plan = plan(&[
        ("meeting", &["B", "Free"]),
        (DORM, &["K", "Free"]),
        ("central", &["A"]),
    ]);
    after.operators["R"].set_projected_position("meeting", 0);
    after.operators["S"].set_projected_position("meeting", 8);
    after.operators["A"].set_projected_position(DORM, 1);
    let vacant = Set::from_iter([alpha::alpha_position("meeting", 1)]);
    let delta = projection::delta(&before, &after, &vacant, None);
    let expected = plan(&[
        ("meeting", &["Current", "Free"]),
        (DORM, &["Current", "A"]),
        ("central", &["Free"]),
    ]);
    assert!(delta.iter().eq(expected.iter()));
}

#[test]
fn unexpected_solver_error_is_not_a_rejected_dependency() -> Result<()> {
    let (mut s, w, host, candidate) = shared_departure(false)?;
    s.data.policy.experimental_dorm_logic = true;
    let result = verified_recovery_dependency_return(
        &s.data,
        &s.queue[0],
        &candidate,
        &s.queue.tasks,
        &w,
        &host,
    );
    assert_eq!(
        result.unwrap_err().to_string(),
        "Experimental ordinary resting requires its source port"
    );
    let mut not_due = candidate;
    not_due.time_micros = 1;
    assert!(!verified_recovery_dependency_return(
        &s.data,
        &s.queue[0],
        &not_due,
        &s.queue.tasks,
        &w,
        &host,
    )?);
    Ok(())
}

#[test]
fn failed_metadata_admission_restores_pending_group_state() -> Result<()> {
    let (mut s, _, _, _) = shared_departure(false)?;
    let retained = s.queue[0].id;
    s.data
        .pending_group_transitions
        .insert("pending".into(), true);
    let pending = s.data.pending_group_transitions.clone();
    let error = meta::plan_metadata(
        &mut s.data,
        &mut s.queue,
        Some(&|data, _, _, _| {
            assert_eq!(data.pending_group_transitions, pending);
            anyhow::bail!("invalid dependency")
        }),
    )
    .unwrap_err();
    assert_eq!(error.to_string(), "invalid dependency");
    assert_eq!(s.data.pending_group_transitions, pending);
    assert_eq!(s.queue.len(), 1);
    assert_eq!(s.queue[0].id, retained);

    meta::plan_metadata(&mut s.data, &mut s.queue, Some(&|_, _, _, _| Ok(false)))?;
    assert_eq!(s.data.pending_group_transitions, pending);
    assert!(s.queue.iter().any(|task| task.id == retained));
    Ok(())
}

#[test]
fn departure_without_a_bed_accepts_only_retained_posts_and_transfers() {
    let mut data = fixture();
    data.dorms.clear();
    let departing = Set::from_iter(["A".to_owned()]);
    let can_admit = |transfer: &mut Plan| {
        complete_departed_recovery(&data, transfer, &departing, &[], &Set::default())
    };
    assert!(can_admit(&mut plan(&[("central", &["Current"])])));
    assert!(can_admit(&mut plan(&[
        ("meeting", &["A"]),
        ("central", &["R"])
    ])));
    assert!(!can_admit(&mut plan(&[("central", &["R"])])));
    let mut independent = plan(&[("meeting", &["S"])]);
    assert!(can_admit(&mut independent));
    assert_eq!(independent, plan(&[("meeting", &["S"])]));
}

#[test]
fn private_replay_matches_full_group_processing() -> Result<()> {
    let mut world = World {
        config: json!({"mowerAlpha":true}),
        schedule: json!({"sourceWorkspace":{}}),
        ..Default::default()
    };
    let backup = backup::Backup::new(&mut world)?;
    let host = Host::new(&mut world, backup)?;
    let mut success = 0;
    for grouped in [false, true] {
        for returning in [false, true] {
            for coalesce in [false, true] {
                for mood in [0., 5., 24.] {
                    let mut data = fixture();
                    data.plan[DORM].push("Free".into());
                    data.dorms.push(Dorm::new(DORM, 2));
                    for (i, (name, cover)) in [("A", "R"), ("B", "S")].into_iter().enumerate() {
                        if !grouped {
                            data.operators[name].group.clear();
                        }
                        data.operators[name].mood = mood;
                        if returning {
                            let room = data.operators[name].room.clone();
                            data.operators[name].set_position(DORM, i as i32 + 1);
                            data.operators[cover].set_position(&room, 0);
                            data.dorms[i].name = name.into();
                            data.dorms[i].time_micros = Some(0);
                        }
                    }
                    if grouped {
                        data.group_shift_state["g"] = returning;
                        data.group_recovery_return_micros.insert("g".into(), DUE);
                    }
                    let (mut original, other) = if returning {
                        (
                            work(Kind::ShiftOn, &[("central", &["A"])]),
                            work(Kind::ShiftOn, &[("meeting", &["B"])]),
                        )
                    } else {
                        (
                            work(
                                Kind::ShiftOff,
                                &[("central", &["R"]), (DORM, &["Current", "A", "Current"])],
                            ),
                            work(
                                Kind::ShiftOff,
                                &[("meeting", &["S"]), (DORM, &["Current", "Current", "B"])],
                            ),
                        )
                    };
                    data::commit_group_shifts(&mut data, &Map::default());
                    original.details.group_shift_transitions =
                        data::arrangement_group_transitions(&data, &original.plan);
                    let run = |private: bool| {
                        let mut projected = data.clone();
                        if private {
                            projected.index_roster();
                            assert!(projected.has_fixed_roster());
                        }
                        let mut queue = Queue::default();
                        let mut task = original.clone();
                        queue.push(task.clone());
                        if coalesce {
                            queue.push(other.clone());
                        }
                        let mut journal =
                            Journal::new(&projected, &mut task, &mut queue, host.backup.noop);
                        assert!(journal.simple);
                        journal.simple = private;
                        let result = cycle::prepare_cycle(
                            &mut projected,
                            &mut task,
                            &mut queue,
                            &mut transition::Model::new(&world, &host),
                            &mut Default::default(),
                            &Default::default(),
                            Some(&mut journal),
                        );
                        json!([
                            result.err().map(|e| e.to_string()),
                            task.plan,
                            task.details.backup_shift_intent,
                            task.details.group_shift_transitions,
                            task.details.dorm_fill_plan,
                            task.coordination_request_names,
                            queue.iter().map(|t| t.id).collect::<Vec<_>>(),
                            projected.group_recovery_return_micros,
                            projected.group_shift_state
                        ])
                    };
                    let private = run(true);
                    assert_eq!(
                        private,
                        run(false),
                        "grouped={grouped}, returning={returning}, coalesced={coalesce}, mood={mood}"
                    );
                    if private[0].is_null() {
                        success += 1;
                        if !coalesce {
                            assert_eq!(private[2], json!(original.plan));
                        }
                    }
                }
            }
        }
    }
    assert!(success > 0);
    Ok(())
}

#[test]
fn checkpoint_tracks_split_order_and_peer_removals() {
    let mut task = work(Kind::ShiftOn, &[("central", &["A"]), ("meeting", &["B"])]);
    let mut s = scheduler(resting(), &task);
    let first = Task::default();
    let last = Task::default();
    s.queue.insert(0, first.clone());
    s.queue.push(last.clone());
    // The detached task can change before checkpointing, even if all the
    // individual destinations compare equal to the existing queue entry.
    task.plan = plan(&[("meeting", &["B"]), ("central", &["A"])]);
    task.metadata = "after split".into();
    let expected = task.clone();
    let mut journal = Journal::new(&s.data, &mut task, &mut s.queue, true);
    journal.consume(&mut s.queue, &[first.clone(), last.clone()]);
    assert_eq!(s.queue.len(), 1);
    assert!(
        journal
            .original(&s.queue)
            .plan
            .iter()
            .eq(expected.plan.iter())
    );
    journal.restore_pending(&mut s.queue);
    assert_eq!(journal.original(&s.queue).metadata, "after split");
    journal.consume(&mut s.queue, &[first.clone(), last.clone()]);
    task.plan.clear();
    task.metadata.clear();
    journal.rollback(&mut s.data, &mut task, &mut s.queue);
    assert!(task.plan.iter().eq(expected.plan.iter()));
    assert_eq!(task.metadata, expected.metadata);
    assert_eq!(
        s.queue.iter().map(|t| t.id).collect::<Vec<_>>(),
        [first.id, task.id, last.id]
    );

    s.queue.consume(task.id);
    let journal = Journal::new(&s.data, &mut task, &mut s.queue, true);
    task.plan.clear();
    journal.rollback(&mut s.data, &mut task, &mut s.queue);
    assert!(task.plan.iter().eq(expected.plan.iter()));
    assert_eq!(s.queue.len(), 2);
}

#[test]
fn selective_preview_matches_full_scan_across_collisions_transfers_and_nested_projections() {
    let mut before = fixture();
    // B initially hides R. Moving B exposes R in a room omitted from the plan.
    before.operators["R"].set_position("meeting", 0);
    before.operators["K"].dorm_mood_fallback = "dormitory_2".into();
    before.operators["K"].rest_mood_release_limit = Some(4.);
    before.operators["S"].temporary_dorm_fill = true;
    for id in 0..65 {
        before.sync_operator_registration(Op::new(format!("visitor{id}")));
    }
    before.index_roster();
    let mut selected = projection::Affected::new(&before, true).unwrap();
    let mut indexed = projection::Projection::for_cycle(&before, true);
    let mut full = projection::Projection::new(&before, &[]);
    let steps = [
        work(Kind::ReOrder, &[("central", &["B"])]),
        work(Kind::FillDorm, &[(DORM, &["Current", "visitor64"])]),
        work(Kind::ShiftOn, &[("meeting", &["B"]), ("central", &["A"])]),
        work(Kind::ReOrder, &[(DORM, &["Current", "Free"])]),
    ];
    let mut vacant = Set::default();
    for (pass, step) in steps.iter().enumerate() {
        selected.observe(&before, &step.plan);
        let fresh = (pass == 0).then_some(&selected);
        projection::apply_step(&mut indexed, step, &Map::default(), true, fresh);
        projection::apply_step(&mut full, step, &Map::default(), false, None);
        if pass == 3 {
            vacant.insert(alpha::alpha_position(DORM, 1));
        }
        let delta = projection::delta(&before, &indexed, &vacant, Some(&selected));
        let reference = projection::delta(&before, &full, &vacant, None);
        assert!(delta.iter().eq(reference.iter()), "pass {pass}");
        if pass == 0 {
            assert_eq!(delta["meeting"], ["R"]);
            let mut nested = projection::Projection::for_cycle(&before, true);
            assert_eq!(nested.operators["B"].current_room, "meeting");
            nested.operators["B"].set_position(DORM, 1);
            assert_eq!(indexed.operators["B"].current_room, "central");
        }
        for (a, b) in indexed.operators.values().zip(full.operators.values()) {
            assert_eq!(a.name, b.name);
            assert_eq!(a.current_room, b.current_room);
            assert_eq!(a.current_index, b.current_index);
            assert_eq!(a.position_generation, b.position_generation);
            assert_eq!(a.temporary_dorm_fill, b.temporary_dorm_fill);
            assert_eq!(a.dorm_mood_fallback, b.dorm_mood_fallback);
            assert_eq!(a.rest_mood_release_limit, b.rest_mood_release_limit);
        }
        assert_eq!(indexed.dorms[0].name, full.dorms[0].name);
        assert_eq!(indexed.dorms[0].time_micros, full.dorms[0].time_micros);
        assert_eq!(indexed.recovery_order_version, full.recovery_order_version);
    }
    assert_eq!(before.operators["K"].rest_mood_release_limit, Some(4.));
    assert_eq!(before.operators["B"].current_room, "meeting");
}

#[test]
fn oversized_layout_and_roster_use_full_width_fallbacks() {
    let mut before = fixture();
    before
        .plan
        .insert("extended".into(), vec!["Free".into(); 100]);
    let mut last = Op::new("last");
    last.set_position("extended", 99);
    before.sync_operator_registration(last);
    before.index_roster();
    let step = work(Kind::ReOrder, &[("central", &["last"])]);
    let mut selected = projection::Affected::new(&before, true).unwrap();
    selected.observe(&before, &step.plan);
    let mut sim = projection::Projection::for_cycle(&before, true);
    projection::apply_step(&mut sim, &step, &Map::default(), true, Some(&selected));
    let delta = projection::delta(&before, &sim, &Set::default(), Some(&selected));
    let reference = projection::delta(&before, &sim, &Set::default(), None);
    assert!(delta.iter().eq(reference.iter()));
    assert_eq!(delta["extended"][99], "Free");
    assert_eq!(delta["central"], ["last"]);
    let mut larger = fixture();
    for id in 0..513 {
        larger.sync_operator_registration(Op::new(format!("extra{id}")));
    }
    larger.index_roster();
    assert!(projection::Affected::new(&larger, true).is_none());
}
