use super::*;
use crate::{World, micros};
use serde_json::json;

fn setup(mut config: Value) -> (World, Data) {
    if config["positions"].is_null() {
        config["positions"] = json!([]);
    }
    if config["beds"].is_null() {
        config["beds"] = json!([]);
    }
    if config["mowerAlpha"].is_null() {
        config["mowerAlpha"] = json!(true);
    }
    let mut w = World::new(Value::Null, config, Value::Null, Default::default()).unwrap();
    let data = make_scheduling_data(&mut w, None);
    (w, data)
}

#[test]
fn observation_expiry_and_prediction_bounds() {
    let mut data = Data::default();
    let mut op = Op::new("A");
    op.mood = 2.;
    op.depletion_rate = 1.;
    assert_eq!(resting_mood(Some(&op), 0), 24.);
    op.time_stamp_micros = Some(0);
    assert_eq!(op.current_mood(micros(1.)), 1.);
    assert_eq!(op.current_mood(micros(3.)), 2.);
    assert_eq!(op.predict_exhaust(0), micros(1.5));
    op.exhaust_time_micros = Some(micros(1.));
    assert_eq!(op.predict_exhaust(0), micros(1.));
    data.sync_operator_registration(op);
    data.dorm_mood_estimates
        .insert("A".into(), (5., micros(0.5)));
    data.now_micros = micros(1.5) - 1;
    assert_eq!(
        scheduling_mood_observation(&data, "A"),
        Some((5., micros(0.5)))
    );
    data.now_micros += 1;
    assert_eq!(dorm_candidate_mood(&data, "A"), Some(0.5));
    data.operators["A"].set_position("dormitory_1", 0);
    assert_eq!(dorm_candidate_mood(&data, "A"), Some(2.));
    data.operators["A"].mood_is_prediction = true;
    assert_eq!(dorm_candidate_mood(&data, "A"), None);
}

#[test]
fn collisions_preserve_first_operator_but_last_room_read() {
    let mut data = Data::default();
    data.plan
        .insert("work".into(), vec!["A".into(), "B".into()]);
    for name in ["A", "B"] {
        let mut op = Op::new(name);
        op.set_position("work", 0);
        data.sync_operator_registration(op);
    }
    assert!(data.has_collision());
    assert_eq!(data.current_operator("work", 0).unwrap().name, "A");
    assert_eq!(
        data.current_room("work", false, Some(&[0])).unwrap(),
        ["B", ""]
    );
    assert!(data.current_room("work", false, None).is_none());
    let mut projected = data.clone_for_projection();
    projected.operators["B"].set_current_index(1);
    assert_eq!(
        projected.current_room("work", false, None).unwrap(),
        ["A", "B"]
    );
    assert_eq!(projected.position_epoch(), 1);
    assert!(data.has_collision());
    assert!(!projected.has_collision());
}

#[test]
fn projected_room_changes_preserve_recovery_until_the_index_changes() {
    let mut op = Op::new("A");
    op.alpha = true;
    op.set_position("dormitory_1", 2);
    op.dorm_recovery_observation = Some((op.current_room.clone(), 2, 5, 10));
    op.temporary_dorm_fill = true;
    op.dorm_mood_fallback = op.current_room.clone();
    let original = op.dorm_position_version;
    op.set_projected_position("work", 2);
    assert!(op.dorm_recovery_observation.is_some());
    assert_eq!(op.dorm_position_version, original);
    op.set_projected_position("work", 1);
    assert!(op.dorm_recovery_observation.is_none());
    assert_eq!(op.dorm_position_version, original + 1);
    op.set_position("meeting", 0);
    assert_eq!(op.dorm_position_version, original + 3);
    assert!(op.dorm_mood_fallback.is_empty());
    assert!(!op.temporary_dorm_fill);
}

#[test]
fn mood_limits_validate_defaults_and_numeric_text() {
    let config = read_mood_limits(
        &json!({"operator_mood_limits":{"A":{"upper":" 1.2e1 "}}}),
        |n| Ok(n.into()),
    )
    .unwrap();
    assert_eq!(config["operators"]["A"]["lower"].as_f64(), Some(0.));
    assert_eq!(config["operators"]["A"]["upper"].as_f64(), Some(12.));
    for v in [
        json!({"lower":12,"upper":12}),
        json!({"lower":null}),
        json!({"upper":"Infinity"}),
        json!({"upper":25}),
    ] {
        assert!(read_mood_limits(&json!({"mood_limits":v}), |n| Ok(n.into())).is_err());
    }
}

#[test]
fn plan_switch_updates_limits_without_losing_actual_morale_or_observations() {
    let (mut w, mut first) = setup(json!({
        "mowerSourcePlan":{"central":[{"agent":"令","group":"g"},{"agent":"夕","group":"g"},{"agent":"A","group":"g"}],
            "room_1_1":[{"agent":"B","replacement":["R"]}],"dormitory_1":[{"agent":"Free"}]},
        "beds":[{"id":"dormitory_1_0","roomId":"dormitory_1"}],
        "initialMorale":{"B":8},"idleOperators":["idle"],"mowerInitialMorale":{"fromUpperLimit":true,"explicitOperators":["B"]}
    }));
    first.operators["B"].set_position("dormitory_1", 0);
    first.operators["B"].time_stamp_micros = Some(0);
    first.operators["B"].mood = 8.;
    first.dorms[0].name = "B".into();
    first.dorms[0].time_micros = Some(micros(4.));
    first.waiting_recovery_names.insert("B".into());
    w.config["mowerSourceRules"] = json!({"lingMode":1});
    w.config["mowerMoodLimits"] =
        json!({"all":{"lower":2,"upper":18},"operators":{"A":{"lower":5,"upper":19}}});
    let next = make_scheduling_data(&mut w, Some(&first));
    let limits = |id: &str| {
        let op = &next.operators[id];
        (op.lower_limit, op.upper_limit, op.rest_mood_limit)
    };
    assert_eq!(limits("令"), (0., 12., true));
    assert_eq!(limits("夕"), (12., 24., false));
    assert_eq!(limits("A"), (5., 19., true));
    assert_eq!(limits("R"), (2., 18., false));
    assert_eq!(limits("idle"), (0., 24., false));
    assert_eq!(next.dorms[0].time_micros, Some(micros(2.5)));
    assert_eq!(next.operators["B"].mood, 8.);
    assert_eq!(w.morale["B"], 8.);
    assert!(next.waiting_recovery_names.contains("B"));
}

#[test]
fn registration_order_and_runner_scope_include_secondary_bindings() {
    let (_, data) = setup(json!({"mowerSourcePlan":{
        "room_1_2":[{"agent":"B","replacement":["U-Official"]}],
        "room_1_1":[{"agent":"A","group":"g","replacement":["C"],"groupBindings":[
            {"group":"g","replacement":["C"]},{"group":"h","replacement":["但书","X"]}]}],
        "central":[{"agent":"C","replacement":["Y"]}],"dormitory_1":[{"agent":"菲亚梅塔","replacement":["unknown"]}]
    },"idleOperators":["idle","X"]}));
    assert_eq!(
        data.operators
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        [
            "C",
            "菲亚梅塔",
            "A",
            "B",
            "Y",
            "但书",
            "X",
            "U-Official",
            "idle"
        ]
    );
    assert!(data.operators["C"].is_high());
    assert_eq!(
        data.run_order_rooms.into_iter().collect::<Vec<_>>(),
        ["room_1_1"]
    );
}

#[test]
fn group_confirmation_preserves_binding_order_and_unaffected_recovery() {
    let mut data = Data::default();
    for (name, group) in [("A", "b"), ("B", "a"), ("C", "b")] {
        let mut op = Op::new(name);
        op.group = group.into();
        op.operator_type = "high".into();
        op.room = "room_1_1".into();
        if name == "A" {
            op.set_position("dormitory_1", 0);
        }
        data.sync_operator_registration(op);
    }
    let mut follower = Op::new("F");
    follower.room = "dormitory_1".into();
    follower.group_bindings = ["a", "c"]
        .map(|group| GroupBinding {
            group: group.into(),
            replacement: vec![format!("cover-{group}")],
        })
        .into();
    data.sync_operator_registration(follower);
    for group in ["a", "b", "c"] {
        data.group_recovery_full_members
            .insert(group.into(), vec!["X".into()]);
        data.group_recovery_return_micros.insert(group.into(), 42);
    }
    let transitions = Map::from_iter([("b".into(), true), ("a".into(), true)]);
    commit_group_shifts(&mut data, &transitions);
    assert!(
        data.group_shift_state
            .keys()
            .map(String::as_str)
            .eq(["b", "a", "c"])
    );
    assert_eq!(
        data.group_shift_state.values().copied().collect::<Vec<_>>(),
        [true, true, false]
    );
    assert!(!data.group_recovery_full_members.contains_key("a"));
    assert!(!data.group_recovery_return_micros.contains_key("a"));
    assert_eq!(data.group_recovery_return_micros["b"], 42);
    assert_eq!(data.group_recovery_full_members["c"], ["X"]);
    assert_eq!(data.operators["F"].replacement, ["cover-a"]);
    data.operators["F"].replacement.clear();
    data.group_recovery_return_micros.insert("a".into(), 84);
    commit_group_shifts(&mut data, &transitions);
    assert_eq!(data.operators["F"].replacement, ["cover-a"]);
    assert_eq!(data.group_recovery_return_micros["a"], 84);
}

#[test]
fn shared_free_bed_becomes_fixed_under_pending_transition() {
    let (mut w, mut data) = setup(json!({"mowerSourcePlan":{
        "dormitory_1":[{"agent":"F","group":"a","replacement":["C"],"groupBindings":[
            {"group":"a","replacement":["C"]},{"group":"b","replacement":["Free"]}]}]
    }}));
    normalize_recovery_beds(&mut w.config);
    assert_eq!(w.config["beds"].as_array().unwrap().len(), 1);
    let resting = Map::from_iter([("b".into(), true), ("a".into(), false)]);
    commit_group_shifts(&mut data, &resting);
    assert!(data.dorms[0].auto_free);
    assert!(data.dynamic_dorm_position("dormitory_1", 0, "C"));
    assert!(!data.dynamic_dorm_position("dormitory_1", 0, "Current"));
    assert!(!data.dynamic_dorm_position("dormitory_1", 0, "F"));
    data.pending_group_transitions = Map::from_iter([("b".into(), false), ("a".into(), true)]);
    assert!(!data.dynamic_dorm_position("dormitory_1", 0, "C"));
    assert!(data.dorm_replacement_for_slot("C", "dormitory_1", 0));
    assert!(data.group_is_resting("b"));
}

#[test]
fn group_only_bed_is_not_a_free_bed_or_physical_reservation() {
    let (_, mut data) = setup(json!({"mowerSourcePlan":{
        "room_1_1":[{"agent":"A","group":"g","replacement":["F"]}],
        "dormitory_1":[{"agent":"F","group":"g","replacement":["A"]}]
    }}));
    assert!(data.dorms.is_empty());
    data.group_dorms[0].name = "A".into();
    assert!(data.get_dorm_by_name("A").is_none());
    data.operators["A"].set_position("dormitory_1", 0);
    assert!(data.get_dorm_by_name("A").is_some());
    assert!(!data.dynamic_dorm_position("dormitory_1", 0, "A"));
    assert!(data.recovery_dorm(&data.group_dorms[0], "A"));
}

#[test]
fn shared_matching_is_global_and_failure_preserves_its_input() {
    let (_, mut data) = setup(json!({"mowerSourcePlan":{
        "room_1_1":[{"agent":"A","group":"a","replacement":["X"]}],
        "room_1_2":[{"agent":"B","group":"b","replacement":["Y"]}],
        "room_1_3":[
          {"agent":"F","group":"a","replacement":["C","D"],"groupBindings":[
            {"group":"a","replacement":["C","D"]},{"group":"b","replacement":["D","E"]}]},
          {"agent":"G","group":"a","replacement":["C"],"groupBindings":[
            {"group":"a","replacement":["C"]},{"group":"b","replacement":["C"]}]}
        ]
    }}));
    let mut plan = Plan::from_iter([("room_1_1".into(), vec!["X".into()])]);
    let transitions = arrangement_group_transitions(&data, &plan);
    assert!(normalize_shared_arrangement(
        &data,
        &mut plan,
        &transitions,
        &Set::default()
    ));
    assert_eq!(plan["room_1_3"], ["D", "C"]);
    assert!(data.group_shift_state.is_empty());
    data.operators["F"].group_bindings[1].replacement = vec!["E".into()];
    plan.insert("room_1_2".into(), vec!["Y".into()]);
    let original = plan.clone();
    let transitions = arrangement_group_transitions(&data, &plan);
    assert!(!normalize_shared_arrangement(
        &data,
        &mut plan,
        &transitions,
        &Set::default()
    ));
    assert_eq!(plan, original);
}

#[test]
fn ordinary_worker_order_and_stable_exhaustion_priority() {
    let (_, mut data) = setup(json!({"mowerSourcePlan":{
        "room_1_1":[{"agent":"A","group":"g","replacement":["R","unknown","Y"]},
        {"agent":"B","replacement":["R","但书"]},{"agent":"C","group":"g"}]
    }}));
    let roster = data.ordinary_roster();
    assert_eq!(roster.correction.unwrap().workers, [1, 0, 2]);
    assert_eq!(roster.preferred, [0, 1]);
    data.operators["R"].time_stamp_micros = Some(0);
    data.operators["R"].mood = 0.;
    assert_eq!(
        data.replacement_candidates(&data.operators["A"]),
        ["unknown", "Y", "R"]
    );
    assert!(!data.replacement_exhausted("R", Some(&data.operators["B"])));
    assert_eq!(
        data.replacement_candidates(&data.operators["B"]),
        ["R", "但书"]
    );
}

#[test]
fn unknown_operator_is_reported_before_invalid_limit() {
    let errors = read_mood_limits(
        &json!({"operator_mood_limits":{"Unknown":{"upper":-1}}}),
        |name| anyhow::bail!("Unknown mood-limit operator: {name}"),
    );
    assert_eq!(
        errors.unwrap_err().to_string(),
        "Unknown mood-limit operator: Unknown"
    );
}

#[test]
fn borrowed_primary_uses_its_normal_group_until_its_cover_is_released() {
    let (_, mut data) = setup(json!({
        "mowerSourcePlan":{
            "meeting":[{"agent":"A","group":"cover","replacement":["F"]}],
            "contact":[{"agent":"F","group":"cover","replacement":["X"],"groupBindings":[
                {"group":"cover","replacement":["X"]},{"group":"rest","replacement":["Y"]}]}]
        },
        "mowerPolicy":{"groupRestingThresholds":{"cover":0.2,"rest":0.8}}
    }));
    let primary = &data.operators["F"];
    assert_eq!(primary.shift_group, "rest");
    assert_eq!(primary.replacement, ["Y"]);
    assert_eq!(resting_threshold_for(primary, &data.policy), 0.8);
    assert_eq!(data.group("cover"), ["A"]);
    assert_eq!(data.shift_group_members("cover"), ["A", "F"]);
    data.operators["F"].set_position("meeting", 0);
    let departing = Set::from_iter(["F".into()]);
    assert!(working_replacement_blocked(
        &data,
        &departing,
        &Plan::default()
    ));
    let release = Plan::from_iter([("meeting".into(), vec!["A".into()])]);
    assert!(!working_replacement_blocked(&data, &departing, &release));
}

#[test]
fn personal_binding_and_timed_idle_refresh_preserve_unrelated_cards() {
    let (_, mut data) = setup(json!({
        "mowerSourcePlan":{"contact":[{"agent":"F","group":"a","replacement":["X"],"groupBindings":[
            {"group":"a","replacement":["X"]},{"group":"","replacement":["P"]}]}]},
        "mowerPolicy":{"groupRestingThresholds":{"a":0.9},"restingThreshold":0.4}
    }));
    commit_group_shifts(&mut data, &Map::from_iter([("a".into(), true)]));
    let primary = &data.operators["F"];
    assert!(primary.independent_rest());
    assert_eq!(primary.replacement, ["P"]);
    assert_eq!(resting_threshold_for(primary, &data.policy), 0.4);
    data.dorm_mood_estimates = Map::from_iter([("X".into(), (5., 0)), ("P".into(), (9., 0))]);
    data.stop_idle_dorm_search();
    data.now_micros = micros(1.) - 1;
    assert!(!data.refresh_idle_dorm_search("", None));
    assert!(data.refresh_idle_dorm_search("observed", Some(&Set::from_iter(["X".into()]))));
    assert_eq!(dorm_candidate_mood(&data, "X"), None);
    assert_eq!(dorm_candidate_mood(&data, "P"), Some(9.));
    data.stop_idle_dorm_search();
    data.now_micros += micros(1.);
    assert!(data.refresh_idle_dorm_search("", None));
    assert_eq!(data.idle_dorm_refresh_epoch, 2);
    assert!(data.dorm_mood_estimates.is_empty());
}

#[test]
fn completed_previews_reuse_capacity_without_sharing_mutable_state() {
    let (_, data) = setup(json!({
        "mowerSourcePlan":{"central":[{"agent":"Primary","replacement":["Backup"]}]},
        "availableIdleOperators":["Idle"]
    }));
    let mut preview = data.clone_for_projection();
    let agent_buffer = preview.operators["Primary"].name.as_ptr();
    let replacement_buffer = preview.operators["Primary"].replacement[0].as_ptr();
    let idle_buffer = preview.unregistered_idle_names[0].as_ptr();
    preview.operators["Primary"].set_position("dormitory_1", 1);
    preview.operators["Primary"].mood = 3.;
    preview.operators["Primary"].replacement[0].clear();
    preview.unregistered_idle_names[0].clear();
    preview
        .group_recovery_return_micros
        .insert("gone".into(), 42);
    preview.release_projection();

    let mut next = data.clone_for_projection();
    assert_eq!(agent_buffer, next.operators["Primary"].name.as_ptr());
    assert_eq!(
        replacement_buffer,
        next.operators["Primary"].replacement[0].as_ptr()
    );
    assert_eq!(idle_buffer, next.unregistered_idle_names[0].as_ptr());
    assert_eq!(next.operators["Primary"].replacement, ["Backup"]);
    assert_eq!(next.unregistered_idle_names, ["Idle"]);
    assert_eq!(next.operators["Primary"].mood, 24.);
    assert!(next.operators["Primary"].current_room.is_empty());
    assert!(next.group_recovery_return_micros.is_empty());
    let nested = next.clone_for_projection();
    next.operators["Primary"].set_position("meeting", 0);
    next.release_projection();
    assert!(nested.operators["Primary"].current_room.is_empty());
    assert!(data.operators["Primary"].current_room.is_empty());
}

#[test]
fn recycled_dorm_positions_retain_their_room_buffers() {
    let mut data = Data::default();
    let mut op = Op::new("A");
    op.dorm_recovery_observation = Some(("dormitory_1".into(), 1, 10, 12));
    op.dorm_recovery_fixed = vec![("Alice".into(), 0, 5)];
    data.sync_operator_registration(op);
    data.dorms.push(Dorm {
        position: ("dormitory_1".into(), 1),
        name: "First".into(),
        ..Default::default()
    });
    let preview = data.clone_for_projection();
    let room_buffer = preview.dorms[0].position.0.as_ptr();
    let saved = &preview.operators["A"];
    let observation_buffer = saved.dorm_recovery_observation.as_ref().unwrap().0.as_ptr();
    let manager_buffer = saved.dorm_recovery_fixed[0].0.as_ptr();
    preview.release_projection();
    data.dorms[0].position = ("dormitory_2".into(), 3);
    data.dorms[0].name = "Other".into();
    data.dorms[0].auto_free = true;
    data.dorms[0].time_micros = Some(12);
    let source = &mut data.operators["A"];
    source.dorm_recovery_observation = Some(("dormitory_2".into(), 3, 11, 15));
    source.dorm_recovery_fixed = vec![("Erica".into(), 1, 6), ("Bob".into(), 2, 7)];
    let next = data.clone_for_projection();
    let bed = &next.dorms[0];
    assert_eq!(bed.position, data.dorms[0].position);
    assert_eq!(bed.time_micros, Some(12));
    assert_eq!(bed.name, "Other");
    assert!(bed.auto_free);
    assert_eq!(bed.position.0.as_ptr(), room_buffer);
    let actual = &next.operators["A"];
    let expected = &data.operators["A"];
    assert_eq!(
        actual.dorm_recovery_observation,
        expected.dorm_recovery_observation
    );
    assert_eq!(actual.dorm_recovery_fixed, expected.dorm_recovery_fixed);
    assert_eq!(
        actual
            .dorm_recovery_observation
            .as_ref()
            .unwrap()
            .0
            .as_ptr(),
        observation_buffer
    );
    assert_eq!(actual.dorm_recovery_fixed[0].0.as_ptr(), manager_buffer);
    next.release_projection();
    data.operators["A"].clear_dorm_recovery();
    let cleared = data.clone_for_projection();
    assert!(cleared.operators["A"].dorm_recovery_observation.is_none());
    assert!(cleared.operators["A"].dorm_recovery_fixed.is_empty());
}

#[test]
fn recycled_projection_refreshes_every_key_in_effective_plan_order() {
    let (_, mut data) = setup(json!({
        "mowerSourcePlan":{"central":[{"agent":"A","replacement":["X"]}]},
        "availableIdleOperators":["Old"]
    }));
    data.sync_operator_registration(Op::new("previous-only"));
    data.clone_for_projection().release_projection();
    let (_, other) = setup(json!({
        "mowerSourcePlan":{"meeting":[{"agent":"X","replacement":["A"]}]},
        "availableIdleOperators":["New"]
    }));
    let next = other.clone_for_projection();
    assert_eq!(
        next.operators
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        ["X", "A"]
    );
    assert!(!next.operators.contains_key("previous-only"));
    assert_eq!(next.operators["X"].name, "X");
    assert_eq!(next.operators["X"].room, "meeting");
    assert_eq!(next.plan["meeting"], ["X"]);
    assert!(!next.plan.contains_key("central"));
    assert_eq!(next.unregistered_idle_names, ["New"]);
}

#[test]
fn live_room_membership_matches_registration_scan_during_moves_and_collisions() {
    fn check(data: &Data) {
        let mut occupants = Vec::new();
        let mut buffer = vec!["stale".to_owned(); 8];
        let mut occupied = std::collections::HashSet::new();
        let collision = data.operators.values().any(|op| {
            !op.current_room.is_empty()
                && op.current_index >= 0
                && !occupied.insert((&op.current_room, op.current_index))
        });
        assert_eq!(data.has_collision(), collision);
        for room in ["central", "meeting", "train", "outside", ""] {
            let expected: Vec<_> = data
                .operators
                .values()
                .enumerate()
                .filter_map(|(id, op)| (op.current_room == room).then_some(id))
                .collect();
            data.current_residents_into(room, &mut occupants);
            assert_eq!(occupants, expected);
            for index in [-1, 0, 1, 2, 65] {
                let first = expected
                    .iter()
                    .map(|&id| &data.operators[id])
                    .find(|op| op.current_index == index);
                assert_eq!(
                    data.current_operator(room, index).map(|op| &op.name),
                    first.map(|op| &op.name)
                );
            }
            if let Some(n) = data.current_room_into(room, &mut buffer) {
                let mut last = vec![String::new(); n];
                for &id in &expected {
                    let op = &data.operators[id];
                    if let Some(value) = last.get_mut(op.current_index as usize) {
                        value.clone_from(&op.name);
                    }
                }
                assert_eq!(&buffer[..n], last.as_slice());
            }
        }
    }
    let (_, mut data) = setup(json!({"mowerSourcePlan":{
        "central":[{"agent":"A"},{"agent":"B"}],"meeting":[{"agent":"C"}],"train":[{"agent":"D"}]
    }}));
    for i in 4..140 {
        let mut op = Op::new(format!("extra{i}"));
        if matches!(i, 63 | 64 | 127 | 128) {
            op.set_position("central", 0);
        }
        data.sync_operator_registration(op);
    }
    check(&data);
    for (i, id) in [0, 1, 2, 63, 64, 127, 128].into_iter().enumerate() {
        data.operators[id].set_current_room(["central", "train", "meeting", "outside"][i % 4]);
        check(&data);
        data.operators[id].set_current_index([0, 1, 65, 65, -1][i % 5]);
        check(&data);
    }
    data.operators[1].set_projected_position("meeting", 0);
    data.operators[3].set_position("outside", 65);
    let mut replacement = Op::new("extra64");
    replacement.set_position("meeting", 0);
    data.sync_operator_registration(replacement);
    check(&data);
    data.operators[64].set_position("", -1);
    check(&data);
    let mut back = Op::new("extra64");
    back.set_position("outside", 2);
    data.sync_operator_registration(back);
    check(&data);
    data.sync_operator_registration(Op::new("extra64"));
    check(&data);
    let mut detached = data.operators[0].clone();
    detached.set_position("meeting", 1);
    let mut preview = data.clone_for_projection();
    preview.operators[1].set_position("central", 0);
    check(&preview);
    check(&data);
    for i in 140..515 {
        data.sync_operator_registration(Op::new(format!("extra{i}")));
    }
    data.operators[513].set_position("central", 0);
    check(&data);
}

#[test]
fn nested_completed_previews_return_independent_buffers() {
    let (_, data) = setup(json!({"mowerSourcePlan":{"central":[{"agent":"A"}]}}));
    let outer = data.clone_for_projection();
    let inner = outer.clone_for_projection();
    let outer_name = outer.operators["A"].name.as_ptr();
    let inner_name = inner.operators["A"].name.as_ptr();
    inner.release_projection();
    outer.release_projection();
    let first = data.clone_for_projection();
    let second = data.clone_for_projection();
    assert_eq!(first.operators["A"].name.as_ptr(), outer_name);
    assert_eq!(second.operators["A"].name.as_ptr(), inner_name);
}

#[test]
fn projected_dorm_mood_drops_work_rate_but_keeps_fresh_estimate() {
    let mut data = Data {
        now_micros: micros(1.),
        ..Default::default()
    };
    let op = Op {
        mood: 12.,
        depletion_rate: 2.,
        time_stamp_micros: Some(0),
        ..Op::new("measured")
    };
    assert_eq!(dorm_candidate_mood_for_op(&data, &op), Some(10.));
    assert_eq!(dorm_candidate_mood_in_dorm(&data, &op), Some(12.));
    data.dorm_mood_estimates
        .insert(op.name.clone(), (11., micros(0.5)));
    assert_eq!(dorm_candidate_mood_in_dorm(&data, &op), Some(11.));
}

#[test]
fn fixed_roster_keeps_plan_group_and_candidate_orders_distinct() {
    let mut data = Data::default();
    data.plan
        .insert("last".into(), vec!["C".into(), "A".into()]);
    data.plan.insert("empty".into(), vec![]);
    data.plan.insert("first".into(), vec!["B".into()]);
    for (name, group, room) in [
        ("A", "z", "last"),
        ("cover", "", ""),
        ("B", "a", "first"),
        ("C", "z", "last"),
        ("但书", "", ""),
        ("菲亚梅塔", "", ""),
    ] {
        let mut op = Op::new(name);
        op.group = group.into();
        op.room = room.into();
        match name {
            "A" => {
                op.operator_type = "high".into();
                op.replacement = vec!["cover".into(), "但书".into(), "cover".into()];
                op.group_bindings.push(GroupBinding {
                    group: "z".into(),
                    replacement: vec!["other-column".into()],
                });
                op.set_position("dormitory_1", 1);
            }
            "B" => op.replacement = vec!["Free".into()],
            "C" => op.replacement = vec!["late".into()],
            "菲亚梅塔" => op.replacement = vec!["charge-target".into()],
            "cover" => {
                op.mood = 0.;
                op.time_stamp_micros = Some(0);
            }
            _ => {}
        }
        data.sync_operator_registration(op);
    }
    let mut original = data.clone();
    assert!(data.primary_ids().is_none());
    data.index_roster();
    assert!(data.has_fixed_roster());
    assert_eq!(data.primary_ids().unwrap(), [0, 2, 3]);
    assert_eq!(data.fixed_position("last", 1), Some(1));
    assert_eq!(data.fixed_position("first", 0), Some(2));
    assert_eq!(data.fixed_position("first", -1), None);
    assert_eq!(data.fixed_position("first", 1), None);
    assert_eq!(data.fixed_position("empty", 0), None);
    assert_eq!(data.fixed_position("unknown", 0), None);
    assert_eq!(data.fixed_group_ids("z").unwrap(), [0, 3]);
    assert_eq!(data.fixed_group_ids("").unwrap(), [1, 4, 5]);
    assert!(data.fixed_group_ids("unknown").unwrap().is_empty());
    assert_eq!(data.group_keys(), ["z", "a"]);
    assert_eq!(data.group_keys(), original.group_keys());
    for group in ["a", "z", "", "unknown"] {
        assert_eq!(data.group(group), original.group(group));
        assert_eq!(
            data.shift_group_members(group),
            original.shift_group_members(group)
        );
        assert_eq!(
            data.group_is_resting(group),
            original.group_is_resting(group)
        );
    }
    assert!(data.has_referenced_replacement("other-column"));
    assert!(!data.has_referenced_replacement("charge-target"));
    assert_eq!(data.candidate_ids(0).unwrap(), [1, 4, 1]);
    assert!(data.candidate_ids(2).is_none());
    assert!(data.candidate_ids(3).is_none());
    assert!(!data.replacement_exhausted("cover", Some(&data.operators["A"])));
    let mut temporary = data.operators["A"].clone();
    temporary.replacement = vec!["cover".into(), "C".into()];
    assert!(data.replacement_exhausted("cover", Some(&temporary)));
    commit_group_shifts(&mut original, &Map::default());
    commit_group_shifts(&mut data, &Map::default());
    assert!(
        original
            .group_shift_state
            .iter()
            .eq(data.group_shift_state.iter())
    );
    data.sync_operator_registration(Op::new("late"));
    assert_eq!(data.candidate_ids(3).unwrap(), [6]);
    let mut shared = Op::new("late");
    shared.group_bindings = ["a", "z"]
        .map(|group| GroupBinding {
            group: group.into(),
            ..Default::default()
        })
        .into();
    data.sync_operator_registration(shared);
    assert!(data.has_multi_group());
    assert!(!data.has_fixed_roster());
    assert!(data.candidate_ids(0).is_none());
    assert!(data.fixed_group_ids("z").is_none());
    assert_eq!(data.shift_group_members("z"), ["A", "C", "late"]);
    data.sync_operator_registration(Op::new("late"));
    assert!(data.has_fixed_roster());
    let mut standalone = data.clone();
    assert!(!standalone.has_fixed_roster());
    standalone.operators.swap_indices(0, 3);
    assert_eq!(standalone.group("z"), ["C", "A"]);
}

#[test]
fn fixed_projection_refreshes_like_a_full_projection_and_expires_with_registration() {
    let (mut w, mut data) = setup(json!({
        "mowerSourcePlan": {
            "central":[{"agent":"A","group":"g","replacement":["B"]}],
            "dormitory_1":[{"agent":"Free"}]
        },
        "availableIdleOperators":["Unregistered"]
    }));
    data.index_roster();
    let mut generic = data.clone_for_projection();
    generic.unregistered_idle_names[0].clear();
    generic.operators["A"].replacement[0].clear();
    generic.release_projection();
    let mut first = data.clone_for_fixed_projection();
    assert_eq!(first.unregistered_idle_names, ["Unregistered"]);
    assert_eq!(first.operators["A"].replacement, ["B"]);
    let storage = first.operators["A"].name.as_ptr();
    first.operators["A"].set_projected_position("central", 0);
    first.operators["A"].dorm_mood_fallback = "stale".into();
    first.operators["B"].temporary_dorm_fill = true;
    first.operators["B"].rest_mood_release_limit = Some(14.);
    first.pending_group_transitions.insert("g".into(), false);
    first.group_shift_state.insert("g".into(), true);
    first.dorm_mood_estimates.insert("B".into(), (14., 5));
    first.idle_dorm_refresh_epoch = 5;
    first.pos_mutation_epoch = 7;
    first.recovery_order_version = 9;
    first.release_fixed_projection();
    data.now_micros = micros(2.);
    data.group_dorms.push(Dorm {
        position: ("dormitory_1".into(), 0),
        auto_free: true,
        ..Default::default()
    });
    data.group_recovery_return_micros.insert("g".into(), 70);
    data.waiting_recovery_names.insert("B".into());
    data.pending_group_transitions.insert("g".into(), true);
    data.idle_dorm_search_exhausted = true;
    let op = &mut data.operators["A"];
    op.set_position("dormitory_1", 0);
    op.mood = 9.;
    op.time_stamp_micros = Some(25);
    op.depletion_rate = 0.25;
    op.temporary_dorm_fill = true;
    op.dorm_mood_fallback = "dormitory_1".into();
    op.dorm_mood_peers.insert("B".into(), Some(25));
    op.dorm_recovery_observation = Some(("dormitory_1".into(), 0, 25, 94));
    op.dorm_recovery_fixed.push(("B".into(), 0, 1));
    op.refresh_order_rooms = (true, vec!["central".into()]);
    let mut fast = data.clone_for_fixed_projection();
    let full = data.clone_for_projection();
    assert_eq!(storage, fast.operators["A"].name.as_ptr());
    // Debug shows all observation and planning fields without the private
    // immutable registry. Check both cleared and newly initialized values.
    assert_eq!(format!("{fast:?}"), format!("{full:?}"));
    assert_eq!(
        data.copy_for_projection().operators["A"]
            .refresh_order_rooms
            .1,
        ["central"]
    );
    fast.operators["A"].set_position("central", 0);
    assert_eq!(data.current_operator("dormitory_1", 0).unwrap().name, "A");
    assert!(data.current_operator("central", 0).is_none());
    let nested = fast.clone_for_fixed_projection();
    assert_eq!(nested.current_operator("central", 0).unwrap().name, "A");
    nested.release_fixed_projection();
    fast.release_fixed_projection();
    let mut other = Op::new("A");
    other.replacement = vec!["missing".into()];
    other.native_name = "different".into();
    data.sync_operator_registration(other);
    let changed = data.clone_for_fixed_projection();
    assert_eq!(changed.operators["A"].native_name, "different");
    assert_eq!(changed.operators["A"].replacement, ["missing"]);
    changed.release_fixed_projection();
    w.config["mowerSourcePlan"] = json!({"meeting":[{"agent":"B","replacement":["A"]}]});
    let rebuilt = make_scheduling_data(&mut w, Some(&data));
    assert!(rebuilt.has_fixed_roster());
    let switched = rebuilt.clone_for_fixed_projection();
    assert_eq!(switched.operators[0].name, "B");
    assert_eq!(switched.candidate_ids(0).unwrap(), [1]);
    assert_eq!(switched.fixed_position("meeting", 0), Some(0));
    assert_eq!(switched.fixed_position("central", 0), None);
}
