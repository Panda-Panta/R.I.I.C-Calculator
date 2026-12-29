use super::{evaluate, manufacturing_capacity, temporal_boundaries, trade_order_capacity};
use crate::{
    Frame, Room,
    catalog::{Catalog, resolve_operator_char_id as id},
    global,
};
use serde_json::json;

fn ids(names: &[&str]) -> Vec<String> {
    names.iter().map(|name| id(name).to_owned()).collect()
}

fn frame(kind: &str, names: &[&str], controls: &[&str]) -> Frame {
    let room = Room {
        id: "target".into(),
        kind: kind.into(),
        level: 3,
        operator_ids: ids(names),
        product: "gold".into(),
        quality: "normal".into(),
        special_order: "none".into(),
        ..Default::default()
    };
    let control = ids(controls);
    let active = room.operator_ids.iter().chain(&control).cloned().collect();
    let mut frame = Frame {
        rooms: vec![room],
        control,
        active,
        ..Default::default()
    };
    frame.global = global::build(&frame);
    frame
}

#[test]
fn warmup_copy_uses_the_current_session_and_does_not_exceed_the_cap() {
    let mut f = frame("manufacture", &["槐琥", "阿罗玛"], &[]);
    assert_eq!(
        temporal_boundaries(&f.catalog, id("阿罗玛")),
        (1..=10).map(f64::from).collect::<Vec<_>>()
    );
    for (hours, hourly, expected) in [
        (0., true, 152.),
        (2.5, true, 156.),
        (2.5, false, 162.),
        (12., false, 187.),
        (0., false, 152.),
    ] {
        f.work_hours.insert(id("阿罗玛").into(), hours);
        f.hourly = hourly;
        assert_eq!(evaluate(&f, &f.rooms[0]).efficiency_percent, expected);
    }
}

#[test]
fn delayed_bonus_uses_the_unlocked_buff_at_exactly_twelve_hours() {
    let mut f = frame("manufacture", &["机械师"], &[]);
    f.rooms[0].product = "exp".into();
    let op = id("机械师");
    assert_eq!(temporal_boundaries(&f.catalog, op), [12.]);
    for (h, expected) in [(11.999, 131.), (12., 141.)] {
        f.work_hours.insert(op.into(), h);
        assert_eq!(evaluate(&f, &f.rooms[0]).efficiency_percent, expected);
    }
    f.catalog = Catalog::new(
        &json!({"operatorInventory":[{"operator":"机械师","elitePhase":0,"level":1}]}),
    )
    .into();
    assert!(temporal_boundaries(&f.catalog, op).is_empty());
}

#[test]
fn warehouse_conversion_distinguishes_personal_increases_from_net_capacity() {
    for (names, delta, bonus) in [
        (vec!["泡泡", "火神"], 29., 62.),
        (vec!["泡泡", "红云", "泡普卡"], 6., 43.),
        (vec!["红云", "泡普卡"], -4., 17.),
    ] {
        let f = frame("manufacture", &names, &[]);
        let result = evaluate(&f, &f.rooms[0]);
        assert_eq!(manufacturing_capacity(&f, &f.rooms[0]), delta);
        assert_eq!(result.manufacturing_capacity, Some(delta));
        assert_eq!(result.skill_bonus, bonus);
    }
}

#[test]
fn totter_morale_threshold_moves_speed_and_capacity_together() {
    let mut f = frame("manufacture", &["铅踝"], &[]);
    for (mood, speed, capacity) in [(12., 15., 0.), (11.999, 25., 6.), (8., 20., 6.)] {
        f.morale.insert(id("铅踝").into(), mood);
        let e = evaluate(&f, &f.rooms[0]);
        assert_eq!(e.skill_bonus, speed);
        assert_eq!(e.manufacturing_capacity, Some(capacity));
    }
}

#[test]
fn class_conversion_and_automation_respect_facility_bonuses() {
    let converted = frame("manufacture", &["多萝西", "水月", "海沫"], &[]);
    assert_eq!(
        evaluate(&converted, &converted.rooms[0]).efficiency_percent,
        198.
    );
    let mut f = frame("manufacture", &["温蒂", "清流", "阿罗玛"], &[]);
    f.global.effective_power_stations.count = 3.;
    f.global.trade_station_count = 2.;
    f.work_hours.insert(id("阿罗玛").into(), 10.);
    // 3 staff, 3 plants * 15, 2 trading posts * 20, no Aroma bonus.
    assert_eq!(evaluate(&f, &f.rooms[0]).efficiency_percent, 188.);
}

#[test]
fn exhausted_hunters_receive_the_external_grant_but_cannot_be_copied() {
    let mut f = frame(
        "manufacture",
        &["斯卡蒂", "乌尔比安", "槐琥"],
        &["歌蕾蒂娅"],
    );
    f.rooms.push(Room {
        kind: "manufacture".into(),
        operator_ids: ids(&["安哲拉", "幽灵鲨"]),
        ..Default::default()
    });
    f.active.shift_remove(id("斯卡蒂"));
    f.active.shift_remove(id("乌尔比安"));
    let result = evaluate(&f, &f.rooms[0]);
    assert_eq!(result.staff_bonus, 1.);
    assert_eq!(result.skill_bonus, 80.);
    f.active.shift_remove(id("歌蕾蒂娅"));
    assert_eq!(evaluate(&f, &f.rooms[0]).skill_bonus, 0.);
}

#[test]
fn jaye_resolves_copy_and_personal_support_before_deducting_capacity() {
    for (partners, controls, elite_zero, expected, limit) in [
        (["孑", "雪雉", "能天使"], vec![], false, 185., 3.),
        (["孑", "雪雉", "能天使"], vec![], true, 213., 10.),
        (["孑", "银灰", "崖心"], vec!["灵知"], false, 228., 30.),
        (["孑", "银灰", "崖心"], vec!["阿米娅"], false, 205., 15.),
        // Swire's +16 from SilverAsh's four extra slots does not reduce
        // Jaye's capacity. 10 + 4 - floor((20 + 20) / 10) = 10.
        (["孑", "银灰", "琳琅诗怀雅"], vec![], false, 199., 10.),
    ] {
        let mut f = frame("trading", &partners, &controls);
        f.jaye_elite0 = elite_zero;
        let room = &f.rooms[0];
        let e = evaluate(&f, room);
        assert_eq!(e.efficiency_percent, expected);
        f.evaluations.insert(room.id.clone(), e);
        assert_eq!(trade_order_capacity(&f, room), Ok(limit));
    }
}

#[test]
fn shamare_clears_efficiency_without_claiming_a_resolved_jaye_limit() {
    let f = frame("trading", &["孑", "巫恋", "能天使"], &[]);
    let e = evaluate(&f, &f.rooms[0]);
    assert_eq!(e.efficiency_percent, 193.);
    assert_eq!(
        e.trade_order_capacity,
        Some(Err("JAYE_SHAMARE_CAPACITY_UNVERIFIED"))
    );
    assert_eq!(e.quality, "alpha");
}

#[test]
fn lappland_uses_physical_texas_but_only_an_active_lappland_supplies_capacity() {
    let mut f = frame("trading", &["拉普兰德", "琳琅诗怀雅", "德克萨斯"], &[]);
    f.active.shift_remove(id("德克萨斯"));
    for (stage, limit, speed) in [(0, 12., 130.), (2, 14., 138.)] {
        f.catalog = Catalog::new(
            &json!({"operatorInventory":[{"operator":"拉普兰德","elitePhase":stage,"level":1}]}),
        )
        .into();
        let e = evaluate(&f, &f.rooms[0]);
        assert_eq!(e.efficiency_percent, speed);
        assert_eq!(e.trade_order_capacity, Some(Ok(limit)));
    }
    f.active.shift_remove(id("拉普兰德"));
    let e = evaluate(&f, &f.rooms[0]);
    assert_eq!(e.skill_bonus, 20.);
    assert_eq!(e.trade_order_capacity, Some(Ok(10.)));
}

#[test]
fn order_quality_and_special_order_use_active_providers_and_priority() {
    let mut f = frame("trading", &["柏喙", "但书", "龙舌兰"], &[]);
    let e = evaluate(&f, &f.rooms[0]);
    assert_eq!(e.quality, "beta");
    assert_eq!(e.special_order, "provisoBeta");
    f.rooms[0].special_order = "shiftRun".into();
    f.active.shift_remove(id("柏喙"));
    let e = evaluate(&f, &f.rooms[0]);
    assert_eq!(e.quality, "normal");
    assert_eq!(e.special_order, "shiftRun");
    let mut f = frame("trading", &["佩佩", "可露希尔", "U-Official"], &[]);
    for (name, expected) in [
        ("佩佩", "pepe"),
        ("可露希尔", "closure"),
        ("U-Official", "uofficial"),
    ] {
        assert_eq!(evaluate(&f, &f.rooms[0]).special_order, expected);
        f.active.shift_remove(id(name));
    }
}

#[test]
fn power_counts_the_correct_workplace_and_current_warmup() {
    let mut f = frame("power", &["埃癸斯"], &[]);
    f.rooms.push(Room {
        kind: "trading".into(),
        operator_ids: ids(&["结城理"]),
        ..Default::default()
    });
    assert_eq!(evaluate(&f, &f.rooms[0]).efficiency_percent, 120.);
    f.rooms[1].kind = "manufacture".into();
    assert_eq!(evaluate(&f, &f.rooms[0]).efficiency_percent, 125.);
    let mut f = frame("power", &["空构"], &[]);
    f.work_hours.insert(id("空构").into(), 2.25);
    assert_eq!(evaluate(&f, &f.rooms[0]).efficiency_percent, 122.25);
    f.hourly = true;
    assert_eq!(evaluate(&f, &f.rooms[0]).efficiency_percent, 122.);
}

#[test]
fn unresolved_skill_is_visible_and_active_support_recomputes_it() {
    let mut f = frame("trading", &["铎铃"], &[]);
    assert_eq!(
        evaluate(&f, &f.rooms[0]).unquantified_skills,
        ["铎铃·万里传书"]
    );
    f.rooms[0].operator_ids.push(id("莫菲丝").into());
    f.active.insert(id("莫菲丝").into());
    f.dorms.push(Room {
        level: 5,
        operator_ids: ids(&["爱丽丝"]),
        ..Default::default()
    });
    f.global = global::build(&f);
    let result = evaluate(&f, &f.rooms[0]);
    assert!(result.unquantified_skills.is_empty());
    assert_eq!(result.skill_bonus, 40.);
}

#[test]
fn advancing_only_the_clock_preserves_copy_rounding_and_capacity() {
    let mut f = frame("manufacture", &["槐琥", "机械师", "芬"], &[]);
    f.temporal.insert("target".into());
    f.work_hours.insert(id("机械师").into(), 0.);
    f.work_hours.insert(id("芬").into(), 0.);
    let room = &f.rooms[0];
    let initial = evaluate(&f, room);
    assert!(initial.temporal_plan.is_some());
    f.evaluations.insert(room.id.clone(), initial);
    for (elapsed, speed) in [
        (0., 143.),
        (4.75, 147.75),
        (5., 153.),
        (11.999, 153.),
        (12., 173.),
    ] {
        f.work_hours.values_mut().for_each(|value| *value = elapsed);
        let advanced = super::at_time(&f, room);
        assert_eq!(advanced.efficiency_percent, speed);
        assert_eq!(
            advanced.efficiency_percent,
            evaluate(&f, room).efficiency_percent
        );
        assert_eq!(advanced.manufacturing_capacity, Some(0.));
    }
    let mut f = frame("manufacture", &["温蒂", "阿罗玛"], &[]);
    f.temporal.insert("target".into());
    f.work_hours.insert(id("阿罗玛").into(), 0.);
    let e = evaluate(&f, &f.rooms[0]);
    assert!(e.temporal_plan.is_none());
    assert_eq!(e.efficiency_percent, 102.);
}

#[test]
fn a_power_plant_clock_keeps_the_unlocked_ramp_in_continuous_and_hourly_modes() {
    let mut f = frame("power", &["空构"], &[]);
    f.temporal.insert("target".into());
    f.work_hours.insert(id("空构").into(), 0.);
    let room = &f.rooms[0];
    let initial = evaluate(&f, room);
    assert!(initial.temporal_plan.is_some());
    f.evaluations.insert(room.id.clone(), initial);
    for (elapsed, hourly, expected) in [(1.75, false, 121.75), (1.75, true, 121.), (8., true, 125.)]
    {
        f.work_hours.insert(id("空构").into(), elapsed);
        f.hourly = hourly;
        assert_eq!(super::at_time(&f, room).efficiency_percent, expected);
    }
}

fn compare_cached(f: &mut Frame, cache: &mut super::EvaluationCache) {
    f.global = global::build(f);
    super::evaluate_all(f, cache);
    assert_current(f);
}

fn assert_current(f: &Frame) {
    assert_eq!(f.evaluations.len(), f.rooms.len());
    for r in &f.rooms {
        let expected = evaluate(f, r);
        let actual = &f.evaluations[&r.id];
        assert_eq!(
            actual.efficiency_percent, expected.efficiency_percent,
            "{} {:?}",
            r.id, r.operator_ids
        );
        assert_eq!(actual.skill_bonus, expected.skill_bonus);
        assert_eq!(actual.staff_bonus, expected.staff_bonus);
        assert_eq!(actual.quality, expected.quality);
        assert_eq!(actual.special_order, expected.special_order);
        assert_eq!(actual.unquantified_skills, expected.unquantified_skills);
        assert_eq!(actual.trade_order_capacity, expected.trade_order_capacity);
        assert_eq!(
            actual.manufacturing_capacity,
            expected.manufacturing_capacity
        );
        assert_eq!(
            actual.temporal_plan.is_some(),
            expected.temporal_plan.is_some()
        );
    }
}

#[test]
fn incremental_results_follow_partial_swaps_and_warmup_resets() {
    let mut cache = super::EvaluationCache::default();
    let mut f = frame("manufacture", &["阿罗玛", "槐琥", "迷迭香"], &["灵知"]);
    f.temporal.insert("target".into());
    for (name, kind, team) in [
        ("net", "manufacture", vec!["铅踝", "红云"]),
        ("post", "trading", vec!["孑", "银灰", "崖心"]),
        ("quality", "trading", vec!["柏喙", "黑键"]),
        ("plant", "power", vec!["PhonoR-0"]),
    ] {
        let mut r = frame(kind, &team, &[]).rooms.remove(0);
        r.id = name.into();
        f.active.extend(r.operator_ids.iter().cloned());
        f.rooms.push(r);
    }
    for (elapsed, occupancy) in [(0., 1), (2.75, 1), (2.75, 5), (10., 5), (0., 5)] {
        f.dormitory_occupant_count = occupancy;
        f.work_hours.insert(id("阿罗玛").into(), elapsed);
        compare_cached(&mut f, &mut cache);
    }
    f.rooms[0].operator_ids.swap(0, 2);
    f.work_hours.insert(id("阿罗玛").into(), 3.5);
    compare_cached(&mut f, &mut cache);
    f.rooms[0].product = "exp".into();
    f.hourly = true;
    compare_cached(&mut f, &mut cache);
    for value in [12., 11.999, 8., 4.] {
        f.morale.insert(id("铅踝").into(), value);
        compare_cached(&mut f, &mut cache);
    }
    for name in ["灵知", "柏喙", "银灰", "阿罗玛"] {
        f.active.shift_remove(id(name));
        compare_cached(&mut f, &mut cache);
        f.active.insert(id(name).into());
        compare_cached(&mut f, &mut cache);
    }
    let baseline = f.evaluations["plant"].skill_bonus;
    f.facilities.insert("training".into(), ids(&["逻各斯"]));
    compare_cached(&mut f, &mut cache);
    assert_eq!(f.evaluations["plant"].skill_bonus, baseline + 5.);
    f.facilities.clear();
    compare_cached(&mut f, &mut cache);
    assert_eq!(f.evaluations["plant"].skill_bonus, baseline);
    f.resources = json!({"trainingOperatorIds": [id("逻各斯")]});
    compare_cached(&mut f, &mut cache);
    assert_eq!(f.evaluations["plant"].skill_bonus, baseline + 5.);
    f.jaye_elite0 = true;
    compare_cached(&mut f, &mut cache);
    f.catalog =
        Catalog::new(&json!({"operatorInventory":[{"operator":"柏喙","elitePhase":0,"level":1}]}))
            .into();
    compare_cached(&mut f, &mut cache);
}

#[test]
fn retained_rooms_do_not_hide_cross_station_presence_or_control_grants() {
    let mut cache = super::EvaluationCache::default();
    let mut f = frame("manufacture", &["野鬃", "斯卡蒂"], &["歌蕾蒂娅"]);
    for (name, kind) in [("power", "power"), ("other", "manufacture")] {
        f.rooms.push(Room {
            id: name.into(),
            kind: kind.into(),
            level: 3,
            ..Default::default()
        });
    }
    f.active.extend(ids(&["正义骑士号", "埃癸斯"]));
    for (plant, factory) in [
        ("埃癸斯", "结城理"),
        ("埃癸斯", "幽灵鲨"),
        ("正义骑士号", "幽灵鲨"),
        ("正义骑士号", "结城理"),
    ] {
        f.rooms[1].operator_ids = ids(&[plant]);
        f.rooms[2].operator_ids = ids(&[factory]);
        compare_cached(&mut f, &mut cache);
    }
    // The second factory no longer has a cross-room skill. Its only
    // changing input is the number of beds occupied alongside Doloris.
    f.rooms[2].operator_ids = ids(&["芬"]);
    f.rooms[2].product = "gold".into();
    f.active.insert(id("芬").to_string());
    f.control = ids(&["丰川祥子", "三角初华"]);
    f.active.extend(f.control.iter().cloned());
    let values = [0, 20, 19].map(|n| {
        f.dormitory_occupant_count = n;
        compare_cached(&mut f, &mut cache);
        f.evaluations["other"].skill_bonus
    });
    assert_eq!(values[0] + 1., values[1]);
    assert_eq!(values[0], values[2]);
}

#[test]
fn dorm_swaps_revisit_exact_room_inputs_at_the_current_clock() {
    let mut f = frame(
        "manufacture",
        &["迷迭香", "阿罗玛", "槐琥"],
        &["丰川祥子", "三角初华"],
    );
    f.temporal.insert("target".to_owned());
    for (room_id, kind, team) in [
        ("post", "trading", vec!["黑键", "摩根", "推进之王"]),
        (
            "formula",
            "manufacture",
            vec!["娜斯提", "多萝西", "淬羽赫默"],
        ),
        ("knights", "manufacture", vec!["野鬃", "远牙", "灰毫"]),
        ("power", "power", vec!["正义骑士号"]),
    ] {
        let mut room = frame(kind, &team, &[]).rooms.remove(0);
        room.id = room_id.to_string();
        f.active.extend(room.operator_ids.iter().cloned());
        f.rooms.push(room);
    }
    f.dorms.push(Room {
        level: 5,
        ..Default::default()
    });
    let mut cache = super::EvaluationCache::default();
    compare_cached(&mut f, &mut cache);
    let states = [
        ids(&["爱丽丝", "塞雷娅"]),
        ids(&["爱丽丝", "陈"]),
        ids(&["车尔尼"]),
        vec![],
    ];
    let mut first_cycle = 0;
    for step in 0..32 {
        f.dorms[0]
            .operator_ids
            .clone_from(&states[step % states.len()]);
        f.dormitory_occupant_count = f.dorms[0].operator_ids.len() as i32;
        f.hourly = step % 3 == 1;
        f.work_hours
            .insert(id("阿罗玛").into(), (step % 13) as f64 + 0.25);
        let old = std::mem::take(&mut f.global);
        f.global = global::rebuild_dorms(&f, old);
        super::evaluate_dorms(&mut f, &mut cache);
        assert_current(&f);
        if step == states.len() - 1 {
            first_cycle = cache.retained_states();
            assert!(first_cycle > f.rooms.len());
        } else if step >= states.len() {
            // Re-entering the same exact states needs no further templates.
            assert_eq!(cache.retained_states(), first_cycle);
        }
    }
}

#[test]
fn all_output_skill_inputs_survive_resource_changes_and_eviction() {
    // Vary the resource vector independently of the local operators. A
    // changed control crew or central bonus would mask a missing selector.
    for (kind, skill_type) in [
        ("manufacture", "MANUFACTURE"),
        ("trading", "TRADING"),
        ("power", "POWER"),
    ] {
        let mut f = frame(kind, &[], &[]);
        f.temporal.insert("target".into());
        f.dorms.push(Room::default());
        let mut cache = super::EvaluationCache::default();
        for op in crate::catalog::all()
            .values()
            .filter(|o| o.skills.iter().any(|s| s.room_type == skill_type))
        {
            f.rooms[0].operator_ids = vec![op.char_id.clone()];
            f.active.insert(op.char_id.clone());
            f.work_hours.insert(op.char_id.clone(), 3.75);
            for high in [false, true, false] {
                let raw = if high { 24. } else { 0. };
                f.levels.insert("training".into(), if high { 3 } else { 1 });
                f.levels
                    .insert("reception".into(), if high { 3 } else { 1 });
                f.dorms[0].level = if high { 5 } else { 1 };
                f.jaye_elite0 = high;
                f.morale.insert(id("铅踝").into(), raw);
                let g = &mut f.global;
                g.effective_power_stations.count = raw;
                g.trade_station_count = raw;
                g.engineering_robots = raw;
                g.wood_catnip = raw;
                g.ursu_special_drink = raw;
                g.monster_cuisine = raw;
                g.worldly_fireworks = raw;
                g.dream_layers = raw;
                g.gold_production_lines.effective = raw;
                g.sui_facilities = raw;
                g.elite_facilities = raw;
                g.drone_capacity = raw;
                g.thought_chain.effective = raw;
                g.silent_resonance.effective = raw;
                g.present_operators = if high {
                    ids(&["塞雷娅", "乌尔比安", "伺夜"])
                } else {
                    vec![]
                };
                super::evaluate_all(&mut f, &mut cache);
                assert_current(&f);
            }
        }
    }
    let mut f = frame("manufacture", &["迷迭香"], &[]);
    let mut cache = super::EvaluationCache::default();
    for value in (0..150).chain(0..12) {
        f.global.thought_chain.effective = f64::from(value);
        super::evaluate_all(&mut f, &mut cache);
        assert_current(&f);
    }
    for i in 0..40 {
        f.control = vec![format!("unknown-{i}")];
        f.global.thought_chain.effective = f64::from(i);
        super::evaluate_all(&mut f, &mut cache);
        assert_current(&f);
    }
}
