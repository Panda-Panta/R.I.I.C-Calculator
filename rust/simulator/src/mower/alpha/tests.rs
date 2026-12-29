use super::*;
use crate::micros;
use crate::mower::{
    data::GroupBinding,
    ordinary::RestingOptions,
    queue::{Kind, Queue, SchedulingOptions, Task},
    rooms::project_arrangements,
    runtime::RuntimeError,
};
use std::collections::HashSet;

const D1: &str = "dormitory_1";
const D2: &str = "dormitory_2";

fn names(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| s.to_string()).collect()
}
fn rows(items: &[(&str, &[&str])]) -> Plan {
    items
        .iter()
        .map(|(room, row)| (room.to_string(), names(row)))
        .collect()
}
fn pool(layout: &[(&str, usize)]) -> Data {
    let mut data = Data {
        alpha: true,
        ..Default::default()
    };
    data.policy.alpha = true;
    for &(room, count) in layout {
        data.plan
            .insert(room.to_string(), vec!["Free".into(); count]);
        data.dorms.extend((0..count).map(|i| Dorm::new(room, i)));
    }
    data
}
fn idle(data: &mut Data, name: &str, mood: f64) {
    data.sync_operator_registration(Op {
        mood,
        time_stamp_micros: Some(0),
        ..Op::new(name)
    });
}
fn primary(data: &mut Data, name: &str, room: &str, slot: usize, group: &str, mood: f64) {
    let row = data.plan.entry(room.into()).or_default();
    if row.len() <= slot {
        row.resize(slot + 1, "Current".into())
    }
    row[slot] = name.to_string();
    data.sync_operator_registration(Op {
        room: room.into(),
        index: slot as i32,
        group: group.into(),
        operator_type: "high".into(),
        resting_priority: "high".into(),
        mood,
        time_stamp_micros: Some(0),
        ..Op::new(name)
    });
}
fn place(data: &mut Data, name: &str, bed: usize) {
    let b = &mut data.dorms[bed];
    b.name = name.into();
    data.operators[name].set_position(&b.position.0, b.position.1 as i32);
}
fn find(data: &Data, name: &str, plan: &Plan) -> Option<usize> {
    alpha_find_dorm_slot(data, name, &HashSet::new(), None, Some(plan), None)
}
fn prioritize(data: &Data, plan: &Plan) -> Plan {
    alpha_prioritize_recovery(
        data,
        plan.clone(),
        &Plan::default(),
        &Set::default(),
        &Set::default(),
        false,
    )
}

#[test]
fn dorm_order_migrates_numbered_entries_and_tracks_first_usable_slot() {
    let mut data = pool(&[(D1, 2), (D2, 2)]);
    primary(&mut data, "worker", "work", 0, "", 10.);
    assert_eq!(order_alpha_dorm_indices(&data, None), [0, 2, 1, 3]);
    data.plan[D1][0] = "fixed".into();
    assert_eq!(order_alpha_dorm_indices(&data, None), [1, 2, 3, 0]);
    data.dorm_order = names(&["dormitory_2_low", "dormitory_2_4", D2, "invalid"]);
    assert_eq!(order_alpha_dorm_indices(&data, None), [3, 2, 1, 0]);
    assert_eq!(find(&data, "worker", &Plan::default()), Some(3));
    data.operators["worker"].resting_priority = "low".into();
    assert_eq!(find(&data, "worker", &Plan::default()), Some(3));
}

#[test]
fn observed_full_is_distinct_from_a_card_estimate_and_fixed_post() {
    let mut data = pool(&[(D1, 1)]);
    primary(&mut data, "Resident", "work", 0, "", 20.);
    data.operators["Resident"].upper_limit = 20.;
    data.operators["Resident"].replacement = names(&["R"]);
    idle(&mut data, "R", 23.);
    data.resting_priority_names = names(&["Resident"]);
    place(&mut data, "Resident", 0);
    data.now_micros = micros(0.5);
    assert_eq!(alpha_resting_tier(&data, "Resident"), 6);
    assert!(alpha_bed_takeover_allowed(&data, "R", "Resident"));
    data.operators["Resident"].mood_is_prediction = true;
    data.dorm_mood_estimates
        .insert("Resident".into(), (20., micros(0.25)));
    assert!(!alpha_bed_takeover_allowed(&data, "R", "Resident"));
    data.operators["R"].mood = 19.;
    assert!(alpha_bed_takeover_allowed(&data, "R", "Resident"));
    data.operators["Resident"].room = D1.into();
    assert_eq!(alpha_resting_tier(&data, "Resident"), 0);
    assert!(!alpha_bed_takeover_allowed(&data, "R", "Resident"));
}

#[test]
fn assignment_is_atomic_and_standby_cannot_displace_required_member() {
    let mut data = pool(&[(D1, 1)]);
    primary(&mut data, "A", "work", 0, "g", 12.);
    primary(&mut data, "B", "work", 1, "g", 2.);
    let names = names(&["B", "A"]);
    let plan = rows(&[(D1, &["Current"])]);
    assert!(assign_dorm_group(&mut data, &names, None, None, &plan, &Set::default()).is_none());
    assert!(data.dorms[0].name.is_empty());
    data.operators["B"].resting_priority = "standby".into();
    let admitted =
        assign_dorm_group(&mut data, &names, None, None, &plan, &Set::default()).unwrap();
    assert_eq!(admitted.len(), 1);
    assert_eq!(admitted[0].name, "A");
    assert_eq!(plan[D1], ["Current"]);
    assert!(data.operators["A"].current_room.is_empty());
}

fn conditional_pool() -> Data {
    let mut data = pool(&[(D1, 2)]);
    primary(&mut data, "Keeper", D1, 0, "g", 24.);
    data.operators["Keeper"].replacement = names(&["Free"]);
    data.dorms[0].auto_free = true;
    primary(&mut data, "G", "work_g", 0, "g", 5.);
    data.operators["G"].replacement = names(&["R"]);
    primary(&mut data, "H1", "work_h", 0, "h", 5.);
    primary(&mut data, "H2", "work_h", 1, "h", 5.);
    place(&mut data, "H1", 1);
    idle(&mut data, "R", 5.);
    data.group_shift_state.insert("g".into(), true);
    data.group_shift_state.insert("h".into(), true);
    data.priority_replacement = names(&["R"]);
    data
}

#[test]
fn conditional_quota_follows_group_membership_across_physical_positions() {
    let mut data = conditional_pool();
    assert!(may_have_conditional_beds(&data));
    assert_eq!(find(&data, "H2", &Plan::default()), None);
    assert_eq!(find(&data, "R", &Plan::default()), None);
    assert_eq!(
        find(&data, "H2", &rows(&[("work_h", &["H1", "Current"])])),
        Some(0)
    );
    data.dorms[1].reset();
    place(&mut data, "H1", 0);
    assert_eq!(find(&data, "G", &Plan::default()), Some(1));
    data.operators["H1"].set_position("", -1);
    data.dorms[0].reset();
    let plan = rows(&[("work_h", &["Current", "Current"])]);
    assert!(
        assign_dorm_group(
            &mut data,
            &names(&["H1", "H2"]),
            None,
            None,
            &plan,
            &Set::default()
        )
        .is_none()
    );
    assert!(data.dorms.iter().all(|bed| bed.name.is_empty()));
}

#[test]
fn pending_returns_and_multi_group_bindings_close_conditional_beds() {
    let mut data = conditional_pool();
    data.priority_replacement.clear();
    assert_eq!(find(&data, "R", &Plan::default()), Some(0));
    assert_eq!(find(&data, "R", &rows(&[("work_g", &["G"])])), None);
    data.operators["Keeper"].group_bindings = vec![
        GroupBinding {
            group: "g".into(),
            replacement: names(&["Free"]),
        },
        GroupBinding {
            group: "x".into(),
            replacement: names(&["R"]),
        },
    ];
    data.pending_group_transitions.insert("x".into(), true);
    assert_eq!(find(&data, "R", &Plan::default()), None);
}

#[test]
fn direct_priority_admission_matches_a_full_projection_and_preserves_beds() {
    let mut data = pool(&[(D1, 5)]);
    for (idx, (name, mood)) in [("A", 14.), ("B", 5.), ("C", 9.)].into_iter().enumerate() {
        primary(&mut data, name, "work", idx, "", mood);
        data.operators[name].set_position("work", idx as i32);
    }
    for (i, (name, mood)) in [
        ("full", 24.),
        ("near", 19.),
        ("protected", 22.),
        ("far", 10.),
    ]
    .into_iter()
    .enumerate()
    {
        idle(&mut data, name, mood);
        place(&mut data, name, i);
    }
    data.operators["protected"].operator_type = "high".into();
    data.resting_priority_names = names(&["A"]);
    let plan = rows(&[("work", &["RA", "RB", "RC"])]);
    let arrivals = names(&["A", "B", "C"]);
    for reserved in [false, true] {
        let mut slots = Set::default();
        if reserved {
            slots.insert(alpha_position(D1, 4));
        }
        let quick = try_priority_dorm_admissions(&data, &arrivals, &plan, &slots).unwrap();
        let mut trial = project_arrangements(&data, &[&plan]);
        let full = assign_dorm_group(&mut trial, &arrivals, None, None, &plan, &slots).unwrap();
        let positions = |beds: &[Dorm]| {
            beds.iter()
                .map(|b| (b.name.clone(), b.position.1))
                .collect::<Vec<_>>()
        };
        assert_eq!(positions(&quick), positions(&full));
        assert_eq!(
            quick.iter().map(|b| b.position.1).collect::<Vec<_>>(),
            if reserved { [0, 1, 3] } else { [4, 0, 1] }
        );
    }
    assert!(data.dorms[4].name.is_empty());
    assert_eq!(data.dorms[0].name, "full");
    data.operators["B"].rest_mood_limit = true;
    assert!(try_priority_dorm_admissions(&data, &arrivals, &plan, &Set::default()).is_none());
}

#[test]
fn isolation_considers_pending_moves_and_keeps_locked_beds() {
    let mut data = pool(&[(D1, 3), (D2, 3)]);
    for name in ["A", "B", "C"] {
        idle(&mut data, name, 10.)
    }
    place(&mut data, "A", 0);
    data.dorm_isolation = vec![names(&["A", "B", "B"])];
    assert_eq!(find(&data, "B", &Plan::default()), Some(4));
    assert_eq!(
        dorm_isolation_cost(&data, "B", D1, Some(1), &rows(&[("work", &["A"])])),
        0
    );
    let plan = rows(&[
        (D1, &["Current", "B", "Current"]),
        (D2, &["Current", "C", "Current"]),
    ]);
    let isolated = plan_dorm_isolation(&data, &plan, &Set::default(), &Set::default());
    assert_eq!(isolated[D1], ["Current", "C", "Current"]);
    assert_eq!(isolated[D2], ["Current", "B", "Current"]);
    let slots = Set::from_iter([alpha_position(D1, 1)]);
    assert_eq!(
        plan_dorm_isolation(&data, &plan, &slots, &Set::default()),
        plan
    );
    assert_eq!(data.dorms[0].name, "A");
    assert!(data.operators["B"].current_room.is_empty());
}

#[test]
fn recovery_obeys_explicit_low_order_previous_admissions_and_room_locks() {
    let mut data = pool(&[(D1, 2), (D2, 2)]);
    primary(&mut data, "A", "work", 0, "g", 8.);
    primary(&mut data, "B", "work", 1, "g", 9.);
    data.dorm_order = names(&[D1, "dormitory_1_low", D2]);
    let plan = rows(&[(D1, &["A", "Current"]), (D2, &["B", "Current"])]);
    let result = prioritize(&data, &plan);
    assert_eq!(result[D1], ["A", "B"]);
    assert_eq!(result[D2], ["Free", "Current"]);
    let after = alpha_prioritize_recovery(
        &data,
        Plan::default(),
        &plan,
        &Set::default(),
        &Set::default(),
        false,
    );
    assert_eq!(after[D1], ["Current", "B"]);
    let slots = Set::from_iter([alpha_position(D1, 1)]);
    assert_eq!(
        alpha_prioritize_recovery(
            &data,
            plan.clone(),
            &Plan::default(),
            &slots,
            &Set::default(),
            false
        ),
        plan
    );
    assert!(data.dorms.iter().all(|b| b.name.is_empty()));
}

#[test]
fn recovery_preserves_displaced_resident_on_equal_future_tie() {
    let mut data = pool(&[(D1, 3), (D2, 2)]);
    for (i, name) in ["resident", "other", "first"].into_iter().enumerate() {
        primary(&mut data, name, "work", i, "", 10.);
        if name != "first" {
            data.operators[name].resting_priority = "low".into()
        }
    }
    place(&mut data, "resident", 0);
    let plan = rows(&[(D1, &["other", "first", "resident"])]);
    assert_eq!(prioritize(&data, &plan)[D2][0], "resident");
    data.operators["other"].mood = 9.;
    assert_eq!(prioritize(&data, &plan)[D2][0], "other");
}

#[test]
fn single_target_provider_prefers_a_sole_free_room_and_respects_recovery_tiers() {
    let mut data = pool(&[(D1, 2), (D2, 1)]);
    primary(&mut data, "provider", "work", 0, "", 2.);
    primary(&mut data, "worker", "work", 1, "", 15.);
    data.operators["provider"].single_recovery_manager = true;
    assert_eq!(find(&data, "provider", &Plan::default()), Some(2));
    let plan = rows(&[(D1, &["provider", "Current"]), (D2, &["worker"])]);
    let result = prioritize(&data, &plan);
    assert_eq!(result[D2], ["provider"]);
    assert_eq!(result[D1][0], "worker");
    data.resting_priority_names = names(&["provider"]);
    let result = prioritize(&data, &plan);
    assert_eq!(result[D2], ["worker"]);
    assert_eq!(result[D1], ["Free", "provider"]);
}

#[test]
fn measured_then_estimated_candidates_keep_registration_order_at_equal_deficit() {
    let mut data = pool(&[(D1, 5)]);
    for (name, cap) in [
        ("estA", 24.),
        ("estB", 19.),
        ("obsA", 24.),
        ("obsB", 20.),
        ("estC", 19.),
    ] {
        idle(&mut data, name, cap - 7.);
        data.operators[name].upper_limit = cap;
        if name.starts_with("est") {
            data.operators[name].time_stamp_micros = None;
            data.dorm_mood_estimates.insert(name.into(), (cap - 7., 0));
        }
    }
    let mut q = Queue::default();
    plan_alpha_dorm_fill(&mut data, &mut q, false, &SchedulingOptions::default()).unwrap();
    assert_eq!(
        q.tasks[0].details.dorm_fill_plan[D1],
        ["obsA", "obsB", "estB", "estC", "estA"]
    );
    data.unregistered_idle_names = names(&["new", "full", "unknown"]);
    data.dorm_mood_estimates.insert("new".into(), (3., 0));
    data.dorm_mood_estimates.insert("full".into(), (24., 0));
    let list = alpha_dorm_candidates(&data, &Set::default(), &Set::default());
    assert_eq!(list.estimated_recovering, ["new", "estB", "estC", "estA"]);
    assert_eq!(list.unknown, ["new", "estB", "estC", "estA", "unknown"]);
    assert_eq!(
        registered_dorm_peers(&data),
        list.filling
            .into_iter()
            .filter(|n| data.operators.contains_key(n))
            .collect::<Vec<_>>()
    );
    data.now_micros = micros(1.);
    assert!(
        alpha_dorm_candidates(&data, &Set::default(), &Set::default())
            .estimated_recovering
            .is_empty()
    );
    assert_eq!(data.operators["estA"].time_stamp_micros, None);
}

#[test]
fn unknown_card_requests_a_physical_read_before_full_fallback() {
    let mut data = pool(&[(D1, 1)]);
    idle(&mut data, "full", 24.);
    data.unregistered_idle_names = names(&["unknown"]);
    assert_eq!(alpha_fill_plan(&mut data, &[])[D1], ["Free"]);
    assert!(data.operators["full"].dorm_mood_fallback.is_empty());
    data.unregistered_idle_names.clear();
    assert_eq!(alpha_fill_plan(&mut data, &[])[D1], ["full"]);
    assert_eq!(data.operators["full"].dorm_mood_fallback, D1);
    assert!(data.dorms[0].name.is_empty());
}

#[test]
fn confirmed_destinations_reserve_slots_and_ordinary_future_releases_do_not() {
    let data = pool(&[(D1, 2)]);
    let mut task = Task::new(Kind::ShiftOn, 0);
    task.details
        .group_shift_expected
        .insert(alpha_position(D1, 0), "R".into());
    task.details
        .group_shift_expected
        .insert(alpha_position("work", 0), "S".into());
    let mut release = Task::new(Kind::ReleaseDorm, micros(1.));
    release.metadata = "Q".into();
    release.plan = rows(&[(D1, &["Current", "Free"])]);
    for retained in [false, true] {
        task.execution_retained = retained;
        let reserved = dorm_task_reservations(&data, &[task.clone(), release.clone()]);
        assert_eq!(reserved.names, Set::from_iter(names(&["R", "S"])));
        assert_eq!(reserved.slots, Set::from_iter([alpha_position(D1, 0)]));
    }
    release.strict_mood_limit = true;
    let reserved = dorm_task_reservations(&data, &[release]);
    assert!(reserved.slots.contains(&alpha_position(D1, 1)));
}

#[test]
fn takeover_preserves_the_other_group_member_and_live_beds() {
    let mut data = pool(&[(D1, 2)]);
    primary(&mut data, "A", "work", 0, "g", 24.);
    primary(&mut data, "B", "work", 1, "g", 5.);
    idle(&mut data, "L", 10.);
    place(&mut data, "A", 0);
    place(&mut data, "B", 1);
    data.group_shift_state.insert("g".into(), true);
    let mut q = Queue::default();
    let id = plan_alpha_dorm_fill(&mut data, &mut q, false, &SchedulingOptions::default()).unwrap();
    assert_eq!(id, q.tasks[0].id);
    assert_eq!(q.tasks[0].kind, Kind::NotSpecific);
    assert_eq!(q.tasks[0].plan, rows(&[(D1, &["B", "L"])]));
    assert_eq!(data.dorms[0].name, "A");
    assert_eq!(data.operators["A"].current_room, D1);
    assert!(data.group_shift_state["g"]);
}

#[test]
fn empty_bed_entry_defers_to_an_existing_shift_and_tracks_its_own_task() {
    let mut data = pool(&[(D1, 1)]);
    idle(&mut data, "R", 12.);
    let mut queue = Queue::default();
    queue.tasks.push(Task::new(Kind::ShiftOff, micros(2.)));
    let mut options = RestingOptions::default();
    assert!(!fill_alpha_empty_dorms(&mut data, &mut queue, &mut options, false).unwrap());
    assert_eq!(queue.tasks.len(), 1);
    queue.tasks.clear();
    assert!(fill_alpha_empty_dorms(&mut data, &mut queue, &mut options, true).unwrap());
    assert_eq!(queue.tasks[0].kind, Kind::FillDorm);
    assert_eq!(queue.tasks[0].plan[D1], ["R"]);
    assert!(!fill_alpha_empty_dorms(&mut data, &mut queue, &mut options, true).unwrap());
}

#[test]
fn group_correction_reserves_distinct_covers_and_cancels_on_work_return() {
    let mut data = pool(&[(D1, 2)]);
    primary(&mut data, "P", "work", 0, "g", 10.);
    primary(&mut data, "K1", D1, 0, "g", 20.);
    primary(&mut data, "K2", D1, 1, "g", 20.);
    idle(&mut data, "R1", 24.);
    idle(&mut data, "R2", 24.);
    for name in ["K1", "K2"] {
        data.operators[name].replacement = names(&["R1", "R2"])
    }
    data.group_shift_state.insert("g".into(), true);
    let mut plan = Plan::default();
    alpha_correct_group_dorms(&data, &mut plan, None);
    assert_eq!(plan[D1], ["R1", "R2"]);
    plan.insert("work".into(), names(&["P"]));
    alpha_correct_group_dorms(&data, &mut plan, None);
    assert_eq!(plan[D1], ["K1", "K2"]);
}

#[test]
fn closing_a_temporary_bed_recalls_the_entire_displaced_group() {
    let mut data = pool(&[(D1, 2)]);
    primary(&mut data, "A", "work_a", 0, "g", 24.);
    primary(&mut data, "K", D1, 1, "g", 24.);
    data.operators["K"].replacement = names(&["Free"]);
    data.dorms[1].auto_free = true;
    primary(&mut data, "B", "work_b", 0, "h", 8.);
    primary(&mut data, "C", "work_c", 0, "h", 10.);
    place(&mut data, "B", 0);
    place(&mut data, "C", 1);
    data.dorms[0].time_micros = Some(micros(3.));
    data.dorms[1].time_micros = Some(micros(4.));
    let mut plan = rows(&[("work_a", &["A"]), (D1, &["Current", "K"])]);
    let recalled =
        alpha_rebalance_closing_dorms(&mut data, &mut plan, &Set::from_iter(names(&["A", "K"])));
    assert_eq!(recalled, Set::from_iter(names(&["A", "B", "C", "K"])));
    assert_eq!(plan[D1], ["Free", "K"]);
    assert_eq!(plan["work_b"], ["B"]);
    assert_eq!(plan["work_c"], ["C"]);
    assert!(
        data.dorms
            .iter()
            .all(|b| b.name.is_empty() && b.time_micros.is_none())
    );
}

#[test]
fn migration_keeps_confirmed_recovery_and_rejects_conflicting_group_recalls() {
    let mut data = pool(&[(D1, 1)]);
    primary(&mut data, "A", "work", 0, "g", 2.);
    primary(&mut data, "partner", "work", 1, "g", 7.);
    primary(&mut data, "B", "other", 0, "", 10.);
    place(&mut data, "B", 0);
    let op = &mut data.operators["B"];
    op.dorm_recovery_room = D1.into();
    op.dorm_recovery_index = 0;
    let previous = [
        Dorm {
            position: (D2.into(), 0),
            name: "A".into(),
            time_micros: Some(1),
            ..Dorm::default()
        },
        Dorm {
            position: (D1.into(), 0),
            name: "B".into(),
            time_micros: Some(2),
            ..Dorm::default()
        },
    ];
    let blocked = alpha_rebalance_dorms(
        &mut data,
        &previous,
        &Set::from_iter(names(&["partner"])),
        &Set::default(),
    )
    .unwrap_err();
    assert!(matches!(
        blocked.downcast_ref::<RuntimeError>(),
        Some(RuntimeError::Preview(_))
    ));
    let plan =
        alpha_rebalance_dorms(&mut data, &previous, &Set::default(), &Set::default()).unwrap();
    assert_eq!(plan["work"], ["A", "partner"]);
    assert_eq!(data.dorms[0].name, "B");
    assert_eq!(data.dorms[0].time_micros, Some(2));
    assert_eq!(data.operators["B"].dorm_recovery_room, D1);
}

#[test]
fn default_bed_timeout_is_strict_and_updates_only_the_finished_primary() {
    let mut data = pool(&[(D1, 2)]);
    data.alpha = false;
    data.policy.alpha = false;
    primary(&mut data, "A", "work", 0, "", 10.);
    idle(&mut data, "B", 9.);
    place(&mut data, "A", 0);
    place(&mut data, "B", 1);
    data.operators["A"].depletion_rate = 1.;
    data.dorms[0].time_micros = Some(120);
    data.now_micros = 120;
    assert_eq!(available_free(&mut data, "high", None), 0);
    assert_eq!(active_high_resting_count(&data, None), 1);
    data.now_micros += 1;
    assert_eq!(available_free(&mut data, "high", None), 1);
    assert_eq!(active_high_resting_count(&data, None), 0);
    assert_eq!(data.operators["A"].mood, 24.);
    assert_eq!(data.operators["A"].depletion_rate, 0.);
    assert_eq!(data.operators["A"].time_stamp_micros, Some(121));
    assert_eq!(data.operators["B"].mood, 9.);
}

#[test]
fn unregistered_card_can_use_an_empty_bed_before_the_first_read() {
    let mut data = pool(&[(D1, 1)]);
    data.unregistered_idle_names = names(&["new-card"]);
    let used = HashSet::new();
    assert_eq!(
        find_dorm_slot(&data, "new-card", &used, false, None),
        Some(0)
    );
    data.free_blacklist.push("new-card".into());
    assert_eq!(find_dorm_slot(&data, "new-card", &used, false, None), None);
}

#[test]
fn occupied_priority_scan_keeps_both_priority_lists() {
    let mut data = pool(&[(D1, 1)]);
    idle(&mut data, "full", 24.);
    place(&mut data, "full", 0);
    idle(&mut data, "idle", 8.);
    primary(&mut data, "owner", "work", 0, "", 16.);
    data.operators["owner"].replacement = names(&["idle"]);
    assert!(alpha_fill_plan(&mut data, &[]).is_empty());
    data.priority_replacement = names(&["idle"]);
    assert_eq!(alpha_fill_plan(&mut data, &[])[D1], ["idle"]);
    data.priority_replacement.clear();
    data.resting_priority_names = names(&["idle"]);
    assert_eq!(alpha_fill_plan(&mut data, &[])[D1], ["idle"]);
    data.reserved_product_beds
        .insert(alpha_position(D1, 0), "owner".into());
    assert!(alpha_fill_plan(&mut data, &[]).is_empty());
}

#[test]
fn unknown_fallback_keeps_measured_and_estimated_recovery_candidates() {
    let mut data = pool(&[(D1, 4)]);
    idle(&mut data, "full", 24.);
    idle(&mut data, "observed", 8.);
    idle(&mut data, "estimated", 12.);
    data.operators["estimated"].time_stamp_micros = None;
    data.dorm_mood_estimates
        .insert("estimated".into(), (12., 0));
    data.unregistered_idle_names = names(&["unknown"]);
    let mut queue = Queue::default();
    plan_alpha_dorm_fill(&mut data, &mut queue, true, &SchedulingOptions::default()).unwrap();
    assert_eq!(
        queue.tasks[0].details.dorm_fill_plan[D1],
        ["observed", "estimated", "Free", "Free"]
    );
    assert!(data.operators["full"].dorm_mood_fallback.is_empty());
}

#[test]
fn large_layout_preserves_order_and_reservations_when_requesting_card_reads() {
    let mut data = pool(&[(D1, 21), (D2, 2)]);
    data.dorm_order = names(&[D2, D1]);
    data.unregistered_idle_names = names(&["unknown"]);
    let mut task = Task::new(Kind::ShiftOn, 0);
    task.details
        .group_shift_expected
        .insert(alpha_position(D1, 20), "reserved".into());
    let plan = alpha_fill_plan(&mut data, &[task]);
    assert_eq!(
        plan.keys().map(String::as_str).collect::<Vec<_>>(),
        [D2, D1]
    );
    assert_eq!(plan[D2], ["Free", "Free"]);
    assert!(plan[D1][..20].iter().all(|n| n == "Free"));
    assert_eq!(plan[D1][20], "Current");
}

#[test]
fn fixed_projection_uses_observed_mood_for_incoming_workers() {
    let mut data = pool(&[(D1, 2)]);
    data.now_micros = micros(8.);
    idle(&mut data, "incoming", 15.);
    data.operators["incoming"].set_position("work", 0);
    data.operators["incoming"].depletion_rate = 1.;
    idle(&mut data, "other", 10.);
    let plan = rows(&[(D1, &["incoming", "other"])]);
    let result = prioritize(&data, &plan);
    assert_eq!(result[D1], ["other", "incoming"]);
    // Force the general projection without changing the native Free marker.
    data.dorms[0].auto_free = true;
    assert_eq!(prioritize(&data, &plan), result);
    assert_eq!(data.operators["incoming"].current_room, "work");
}

#[test]
fn fixed_recovery_matches_general_projection_across_departures_locks_and_arrivals() {
    let mut data = pool(&[(D1, 3), (D2, 2)]);
    for (name, mood) in [
        ("A", 8.),
        ("B", 14.),
        ("C", 10.),
        ("D", 24.),
        ("E", 11.),
        ("F", 13.),
    ] {
        idle(&mut data, name, mood);
    }
    data.now_micros = micros(2.);
    place(&mut data, "A", 0);
    place(&mut data, "B", 1);
    place(&mut data, "D", 3);
    data.operators["C"].set_position("train", 0);
    data.operators["E"].rest_mood_limit = true;
    data.operators["E"].rest_mood_release_limit = Some(24.);
    data.operators["F"].set_position("work", 1);
    data.operators["F"].depletion_rate = 2.;
    data.operators["A"].single_recovery_manager = true;
    data.dorm_order = names(&[D2, D1, "dormitory_1_low"]);
    let mut general = data.clone();
    general.dorms[0].auto_free = true;
    let previous = [
        Plan::default(),
        rows(&[(D1, &["Current", "Free", "C"]), (D2, &["A", "Current"])]),
        rows(&[("work", &["B"])]),
    ];
    let incoming = [
        rows(&[(D1, &["A", "C", "Current"]), (D2, &["B", "E"])]),
        rows(&[(D2, &["Free", "F"])]),
        rows(&[(D1, &["A", "B", "A"]), ("work", &["A"])]),
        rows(&[("work", &["B"]), (D2, &["E", "B"])]),
        rows(&[(D1, &["Free", "E", "F"]), (D2, &["C", "A"])]),
    ];
    let reservations = [
        (Set::default(), Set::default()),
        (Set::from_iter([alpha_position(D1, 2)]), Set::default()),
        (Set::default(), Set::from_iter(["E".to_owned()])),
    ];
    for preceding in &previous {
        for plan in &incoming {
            for (slots, operators) in &reservations {
                for changed in [false, true] {
                    let apply = |d: &Data| {
                        alpha_prioritize_recovery(
                            d,
                            plan.clone(),
                            preceding,
                            slots,
                            operators,
                            changed,
                        )
                    };
                    let fast = apply(&data);
                    let expected = apply(&general);
                    assert_eq!(
                        fast, expected,
                        "previous={preceding:?} incoming={plan:?} changed={changed}"
                    );
                    assert!(fast.keys().eq(expected.keys()));
                }
            }
        }
    }
}

#[test]
fn recovery_quota_buffers_accept_extra_imported_positions() {
    let mut data = pool(&[(D1, 21), (D2, 3)]);
    let mut plan = Plan::default();
    for i in 0..data.dorms.len() {
        let name = format!("card{i}");
        idle(&mut data, &name, (23 - i) as f64);
        write_bed(&data, &mut plan, &data.dorms[i], &name);
    }
    let result = prioritize(&data, &plan);
    data.dorms[0].auto_free = true;
    assert_eq!(result, prioritize(&data, &plan));
    assert_eq!(result[D1][0], "card23");
    assert_eq!(result[D2][0], "card22");
    assert_eq!(result.values().flatten().collect::<HashSet<_>>().len(), 24);
}

#[test]
fn peer_index_snapshot_clears_old_entries_and_preserves_registration_ties() {
    let mut data = pool(&[(D1, 1)]);
    idle(&mut data, "later", 12.);
    idle(&mut data, "first", 5.);
    idle(&mut data, "second", 5.);
    let mut ids = vec![usize::MAX];
    registered_dorm_peer_indices(&data, &mut ids);
    assert_eq!(ids, [1, 2, 0]);
    place(&mut data, "first", 0);
    registered_dorm_peer_indices(&data, &mut ids);
    assert_eq!(ids, [2, 0]);
}
