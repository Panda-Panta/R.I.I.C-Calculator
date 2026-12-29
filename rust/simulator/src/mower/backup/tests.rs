use super::*;
use crate::{
    catalog::{Catalog, resolve_operator_char_id as resolve},
    compile,
    mower::{
        data::{self, BackupGroupTask, Op},
        queue::{Kind, Queue},
    },
};
use serde_json::json;

fn fixture(alpha: bool, plans: Value, groups: Value) -> Result<(World, Scheduler, Backup)> {
    let doc = json!({
        "plan1":{
            "room_1_1":{"name":"制造站","product":"gold","plans":[{"agent":"芬","group":"甲","replacement":["香草"]}]},
            "room_1_2":{"name":"贸易站","product":"lmd","plans":[{"agent":"砾","replacement":["斑点"]}]},
            "room_1_3":{"name":"发电站","plans":[]}, "room_2_3":{"name":"发电站","plans":[]},
            "dormitory_1":{"plans":[{"agent":"Free"},{"agent":"Free"},{"agent":"Free"}]}
        }
    });
    let (mut ws, opts, assumptions) = compile::normalize(&doc)?;
    // These are already workspace triggers. Do not run obsolete-timing migration
    // on timings which the default scheduler still accepts from its API.
    ws["compatibility"]["backupPlans"] = plans;
    ws["compatibility"]["unrecognizedFields"]["backup_groups"] = groups;
    let compiled = compile::compile(&ws, &assumptions)?;
    let mut config = compile::runtime_config(&compiled)?;
    config["mowerAlpha"] = alpha.into();
    config["mowerTaskScheduling"]["adjustForRunOrders"] = false.into();
    let mut w = World::new(compiled, config, opts, Arc::new(Catalog::default()))?;
    let backup = Backup::new(&mut w)?;
    let mut s = Scheduler::default();
    s.data = data::make_scheduling_data(&mut w, None);
    backup.init_data(&mut s.data);
    Ok((w, s, backup))
}

#[test]
fn parallel_groups_keep_an_incumbent_across_all_its_memberships() -> Result<()> {
    let (mut w, mut s, b) = fixture(
        true,
        json!([
            {"trigger":true,"type":"exclusive","group_ids":["a"]},
            {"trigger":true,"type":"exclusive","group_ids":["b"]},
            {"trigger":true,"type":"exclusive","group_ids":["a","b"]},
            {"trigger":true,"group_ids":["c"]},
            {"trigger":true}
        ]),
        json!([
            {"id":"a","name":"A","exclusive_with":[]},
            {"id":"b","name":"B","exclusive_with":[]},
            {"id":"c","name":"C","exclusive_with":["a"]}
        ]),
    )?;
    let selected = b.select(&mut w, &s.data);
    assert_eq!(selected.group_id, ["default", "a", "b"]);
    assert_eq!(selected.conditions, [true, true, false, false, true]);
    s.data.plan_conditions[2] = true;
    assert_eq!(
        b.select(&mut w, &s.data).conditions,
        [false, false, true, false, true]
    );
    Ok(())
}

#[test]
fn switch_recompiles_the_plan_without_moving_physical_operators() -> Result<()> {
    let (mut w, mut s, mut b) = fixture(
        true,
        json!([{
            "name":"库存","trigger":"op_data.inventory_count('赤金') >= 4",
            "conf":{"free_room":false,"drone_room":"room_1_1","drone_count_limit":77},
            "plan":{"room_1_1":{"plans":[{"agent":"德克萨斯","replacement":["香草"]}],"product":"exp3"}}
        }]),
        json!([]),
    )?;
    let old = w.occupants.clone();
    let old_config = w.config.clone();
    w.inventory.insert("赤金".into(), 6.);
    w.morale.insert(resolve("芬").into(), 13.);
    s.data.operators[resolve("芬")].set_position("room_1_1", 0);
    let selected = b.select(&mut w, &s.data);
    let projection = b.swap(
        &w,
        s.data.clone(),
        &selected.conditions,
        Some(&selected.group_id),
    )?;
    assert_eq!(projection.plan["room_1_1"][0], resolve("德克萨斯"));
    assert_eq!(w.config, old_config);
    assert!(w.events.is_empty());
    assert_eq!(b.observation_wake_micros(&s, &mut w), Some(0));
    let result = b.phase(
        &mut s,
        &mut w,
        "BEGINNING",
        BackupContext {
            custom_time_micros: Some(7),
            ..Default::default()
        },
    )?;
    assert!(result.changed);
    assert_eq!(result.generated.len(), 2);
    assert!(result.generated.iter().all(|t| t.time_micros == 7));
    assert_eq!(result.generated[0].plan["room_1_1"][0], resolve("德克萨斯"));
    assert_eq!(w.occupants, old);
    assert_eq!(w.morale[resolve("芬")], 13.);
    assert_eq!(
        w.schedule["sourceWorkspace"]["mainPlan"]["facilities"]["room_1_1"]["product"],
        "exp"
    );
    assert_eq!(w.config["mowerPolicy"]["freeRoom"], false);
    assert!(w.config["mowerDroneRoom"].is_null());
    assert_eq!(w.config["mowerDroneCountLimit"], 77);
    assert_eq!(w.events[0]["timing"], "BEGINNING");
    assert_eq!(b.observation_wake_micros(&s, &mut w), None);
    w.inventory.insert("赤金".into(), 3.);
    assert_eq!(b.observation_wake_micros(&s, &mut w), Some(0));
    b.phase(&mut s, &mut w, "END", BackupContext::default())?;
    assert_eq!(s.data.plan["room_1_1"][0], resolve("芬"));
    assert_eq!(
        w.schedule["sourceWorkspace"]["mainPlan"]["facilities"]["room_1_1"]["product"],
        "gold"
    );
    assert_eq!(w.events[1]["active"], false);
    Ok(())
}

#[test]
fn errors_are_local_and_speculation_cannot_consume_an_observation() -> Result<()> {
    let (mut w, mut s, mut b) = fixture(
        true,
        json!([
            {"name":"bad","trigger":"1 / 0 > 1"},
            {"name":"ok","trigger":"op_data.facility_operator_count(room_1_1) > 0"}
        ]),
        json!([]),
    )?;
    s.data.operators[resolve("芬")].set_position("room_1_1", 0);
    assert_eq!(b.select(&mut w, &s.data).conditions, [false, true]);
    assert_eq!(b.observation_wake_micros(&s, &mut w), Some(0));
    let mut lock = Task::new(Kind::ShiftOff, 0);
    lock.backup_shift_active = true;
    s.queue.tasks.push(lock);
    assert_eq!(b.observation_wake_micros(&s, &mut w), None);
    assert!(
        !b.phase(&mut s, &mut w, "END", BackupContext::default())?
            .changed
    );
    s.queue.tasks.clear();
    assert_eq!(b.observation_wake_micros(&s, &mut w), Some(0));
    b.phase(&mut s, &mut w, "END", BackupContext::default())?;
    assert_eq!(
        w.diagnostics
            .iter()
            .filter(|d| d["code"] == "MOWER_BACKUP_CONDITION_ERROR")
            .count(),
        1
    );
    assert_eq!(w.events.len(), 1);
    assert_eq!(w.events[0]["backupName"], "ok");
    assert!(fixture(true, json!([{"trigger":"1 +"}]), json!([])).is_err());
    Ok(())
}

#[test]
fn default_tasks_respect_entry_and_exit_phases() -> Result<()> {
    let (mut w, mut s, mut b) = fixture(
        false,
        json!([{
            "trigger":"op_data.inventory_count('赤金') == 1",
            "trigger_timing":"BEFORE_DORM","exit_trigger_timing":"END",
            "task":{"room_1_1":["香草"]}
        }]),
        json!([]),
    )?;
    let ctx = BackupContext {
        restore_on_deactivate: true,
        custom_time_micros: Some(55),
        ..Default::default()
    };
    w.inventory.insert("赤金".into(), 1.);
    assert!(
        b.phase(&mut s, &mut w, "BEFORE_WORK", ctx)?
            .generated
            .is_empty()
    );
    let enter = b.phase(&mut s, &mut w, "BEFORE_DORM", ctx)?;
    assert_eq!(enter.generated[0].plan["room_1_1"][0], resolve("香草"));
    assert_eq!(enter.generated[0].time_micros, 55);
    w.inventory.insert("赤金".into(), 0.);
    assert!(
        b.phase(&mut s, &mut w, "AFTER_PLANNING", ctx)?
            .generated
            .is_empty()
    );
    let exit = b.phase(&mut s, &mut w, "END", ctx)?;
    assert_eq!(exit.generated[0].plan["room_1_1"][0], resolve("芬"));
    assert_eq!(w.events[1]["active"], false);
    Ok(())
}

fn group_data() -> Data {
    let mut d = Data::default();
    d.plan
        .insert("room_1_1".into(), vec!["A".into(), "B".into()]);
    for (i, (name, group)) in [("A", "g"), ("B", "h")].into_iter().enumerate() {
        let mut op = Op {
            operator_type: "high".into(),
            room: "room_1_1".into(),
            group: group.into(),
            index: i as i32,
            replacement: vec![format!("{name}2")],
            ..Op::new(name)
        };
        op.set_position("room_1_1", i as i32);
        d.operators.insert(name.to_owned(), op);
    }
    d.backup_group_tasks = vec![vec![BackupGroupTask {
        group: "g".into(),
        action: "off".into(),
        mode: "once".into(),
    }]];
    d.plan_conditions = vec![true];
    d
}

#[test]
fn once_group_requests_are_rearmed_only_after_deactivation() -> Result<()> {
    let mut d = group_data();
    let (mut q, mut issued, mut parked) = (Queue::default(), Set::default(), vec![]);
    sync_group_tasks(&d, &mut q, &mut issued, &mut parked)?;
    assert_eq!(q.tasks[0].kind, Kind::ExhaustOff);
    assert_eq!(q.tasks[0].metadata, "A");
    q.tasks.clear();
    sync_group_tasks(&d, &mut q, &mut issued, &mut parked)?;
    assert!(q.tasks.is_empty());
    d.plan_conditions[0] = false;
    sync_group_tasks(&d, &mut q, &mut issued, &mut parked)?;
    d.plan_conditions[0] = true;
    sync_group_tasks(&d, &mut q, &mut issued, &mut parked)?;
    assert_eq!(q.tasks.len(), 1);
    Ok(())
}

#[test]
fn forced_off_filters_just_the_held_part_of_a_merged_return() -> Result<()> {
    let mut d = group_data();
    d.backup_group_tasks[0][0].mode = "forced".into();
    d.group_shift_state.insert("g".into(), true);
    d.operators["A"].set_position("dormitory_1", 0);
    let mut cover = Op::new("A2");
    cover.set_position("room_1_1", 0);
    d.operators.insert("A2".into(), cover);
    let mut q = Queue::default();
    let mut t = Task::new(Kind::ShiftOn, 0);
    t.plan = d.plan.clone();
    t.details.backup_shift_conditions = Some(vec![true]);
    q.tasks.push(t);
    sync_group_tasks(&d, &mut q, &mut Set::default(), &mut vec![])?;
    assert_eq!(q.tasks[0].plan["room_1_1"], ["Current", "B"]);
    assert!(q.tasks[0].details.backup_shift_conditions.is_none());
    assert!(forced_group_covers(&d, None).0.contains("A2"));
    assert!(forced_group_covers(&d, Some("room_1_1\x000")).0.is_empty());
    Ok(())
}

#[test]
fn incompatible_group_actions_fail_validation_before_queue_mutation() {
    let mut d = group_data();
    d.backup_group_tasks.push(vec![BackupGroupTask {
        group: "g".into(),
        action: "on".into(),
        mode: "forced".into(),
    }]);
    d.plan_conditions.push(true);
    let mut q = Queue::default();
    assert!(sync_group_tasks(&d, &mut q, &mut Set::default(), &mut vec![]).is_err());
    assert!(q.tasks.is_empty());
}

#[test]
fn oscillating_group_membership_does_not_commit_a_preview() -> Result<()> {
    let (mut w, mut s, mut backup) = fixture(
        true,
        json!([{
            "trigger":"op_data.group_min_mood('甲') < 12",
            "plan":{"room_1_1":{"plans":[{"agent":"香草","group":"甲","replacement":["芬"]}]}}
        }]),
        json!([]),
    )?;
    let old = w.occupants.clone();
    let config = w.config.clone();
    let owner = &mut s.data.operators[resolve("芬")];
    owner.mood = 5.;
    owner.time_stamp_micros = Some(0);
    owner.depletion_rate = 0.;
    w.morale.insert(owner.name.clone(), 5.);
    assert_eq!(backup.select(&mut w, &s.data).conditions, [true]);
    let result = backup.phase(&mut s, &mut w, "END", BackupContext::default())?;
    assert!(!result.changed && result.generated.is_empty());
    assert_eq!(w.config, config);
    assert_eq!(w.occupants, old);
    assert_eq!(backup.active, [false]);
    assert!(s.queue.tasks.is_empty() && w.events.is_empty());
    assert!(
        w.diagnostics
            .iter()
            .any(|d| d["code"] == "mower-backup-cycle")
    );
    Ok(())
}

#[test]
fn cover_changes_are_matched_as_a_unit_or_left_untouched() {
    let mut data = group_data();
    data.operators["A"].replacement = vec!["C".into(), "D".into()];
    data.operators["B"].replacement = vec!["C".into()];
    data.operators["A"].set_position("dormitory_1", 0);
    data.operators["B"].set_position("dormitory_1", 1);
    for name in ["C", "D"] {
        data.operators.insert(name.into(), Op::new(name));
    }
    let positions = [("room_1_1".into(), 0), ("room_1_1".into(), 1)];
    let mut plan = crate::Plan::default();
    assert!(replacements::preserve(&data, &mut plan, &positions, &[]));
    assert_eq!(plan["room_1_1"], ["D", "C"]);
    // Neither owner may be recalled. One remaining candidate cannot cover two posts.
    data.busy_resting_names
        .extend(["A".to_string(), "B".to_string()]);
    data.reserved_product_replacements.insert("D".into());
    let mut pending = crate::Plan::default();
    pending.insert("train".into(), vec!["Current".into()]);
    let before = pending.clone();
    assert!(!replacements::preserve(
        &data,
        &mut pending,
        &positions,
        &[]
    ));
    assert_eq!(pending, before);
}

#[test]
fn forced_work_cancels_only_unstarted_exhaust_requests() -> Result<()> {
    let mut d = group_data();
    let request = &mut d.backup_group_tasks[0][0];
    request.action = "on".into();
    request.mode = "forced".into();
    d.operators["A"].set_position("dormitory_1", 0);
    d.group_shift_state.insert("g".into(), true);
    let mut q = Queue::default();
    for (name, retained) in [("A", false), ("A", true), ("B", false)] {
        let mut t = Task::new(Kind::ExhaustOff, 0);
        t.metadata = name.into();
        t.execution_retained = retained;
        q.tasks.push(t);
    }
    sync_group_tasks(&d, &mut q, &mut Set::default(), &mut vec![])?;
    assert_eq!(q.tasks.len(), 3);
    assert!(q.tasks[0].execution_retained);
    assert_eq!(q.tasks[1].metadata, "B");
    assert_eq!(q.tasks[2].kind, Kind::ShiftOn);
    assert_eq!(q.tasks[2].plan["room_1_1"], ["A", "Current"]);
    let working = forced_work_groups(&d);
    assert!(forced_work_return(&d, "A", &working));
    assert!(!forced_work_return(&d, "B", &working));
    Ok(())
}

#[test]
fn dependencies_include_hidden_queries_and_ignore_quoted_text() {
    let mut ws = json!({"compatibility":{
        "backupPlans":[{"trigger":"\"op_data.inventory_count('赤金')\""}],
        "unrecognizedFields":{"backup_groups":[{"id":"default","trigger":"op_data.inventory_count('装置')"}]}
    }});
    assert_eq!(observation_flags(&ws), (false, false));
    ws["compatibility"]["backupPlans"][0]["trigger"] =
        json!("True or op_data.facility_product_count(gold)");
    ws["compatibility"]["unrecognizedFields"]["backup_groups"][0]["id"] = json!("active");
    assert_eq!(observation_flags(&ws), (true, true));
}
