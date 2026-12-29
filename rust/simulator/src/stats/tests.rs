use super::*;
use crate::{
    Evaluation, Room,
    catalog::{self, Catalog},
};
use std::sync::Arc;

fn close(a: f64, b: f64) {
    assert!((a - b).abs() < 1e-12, "{a:?} vs {b:?}");
}

fn named(name: &str) -> String {
    catalog::find_operator_by_name(name)
        .unwrap()
        .char_id
        .clone()
}

fn assigned(f: &mut Frame, room: &str, names: &[&str]) {
    let ids = names.iter().map(|name| named(name)).collect();
    if room == "central" {
        f.control = ids;
    } else {
        f.facilities.insert(room.to_owned(), ids);
    }
}

fn reception(names: &[&str]) -> Frame {
    let mut f = Frame::default();
    for key in ["central", "office", "reception"] {
        f.levels.insert(key.into(), 3);
    }
    f.dorms.push(Room {
        level: 5,
        ..Default::default()
    });
    assigned(&mut f, "reception", names);
    f
}

fn stage(f: &mut Frame, operator: &str, elite: i32, level: i32) {
    f.catalog = Arc::new(Catalog::new(&json!({
        "operatorInventory":[{"operator":operator,"elitePhase":elite,"level":level}]
    })));
}

#[test]
fn duty_is_per_operator_but_rooms_record_physical_slots() -> Result<()> {
    let schedule = json!({"rooms":[
        {"roomId":"recycle","type":"recycle"},
        {"roomId":"a","type":"manufacture"},
        {"roomId":"dorm","type":"dormitory"},
        {"roomId":"b","type":"power"}
    ],"assumptions":{"initialMorale":19}});
    let config = json!({"positions":[
        {"id":"A","roomId":"a","primary":"p","permanent":true,"candidates":["sub"]},
        {"id":"B","roomId":"b","primary":"q"},
        {"id":"D","roomId":"dorm","primary":"helper","dormitory":true}
    ],"beds":[{"id":"D1","roomId":"dorm"}],"initialMorale":{"p":0}});
    let mut w = World::new(
        schedule,
        config,
        json!({"warmupHours":2}),
        Default::default(),
    )?;
    let mut f = Frame::default();
    f.evaluations.insert(
        "a".into(),
        Evaluation {
            efficiency_percent: 137.2,
            ..Default::default()
        },
    );
    f.levels.insert("recycle".into(), 3);
    let mut stats = Stats::new(&w);
    let mut rates = Rates::default();
    stats.advance_with_rates(&w, &f, 2., &rates)?;
    w.time = 2.;
    // Simultaneously assigned to a second job: only the first counts as work.
    w.occupants.insert("B".into(), "p".into());
    stats.advance_with_rates(&w, &f, 0.1, &rates)?;
    w.time += 0.1;
    rates.work.insert("p".into(), -0.25);
    stats.advance_with_rates(&w, &f, 0.2, &rates)?;
    w.time += 0.2;
    w.beds.insert("D1".into(), "p".into());
    stats.advance_with_rates(&w, &f, 0.3, &rates)?;
    w.time += 0.3;
    w.occupants.insert("A".into(), "sub".into());
    w.occupants.insert("B".into(), "new".into());
    w.morale.insert("new".into(), 17.);
    w.beds.clear();
    stats.advance_with_rates(&w, &f, 0.4, &rates)?;
    w.time += 0.4;
    w.occupants.shift_remove("A");
    w.occupants.insert("D".into(), "p".into());
    w.beds.insert("D1".into(), "p".into());
    stats.advance_with_rates(&w, &f, 1., &rates)?;

    let mut report = json!({});
    stats.finish(&w, &mut report);
    let ops = &report["operators"];
    assert_eq!(report["observedHours"], 2.);
    assert_eq!(ops[0]["operatorId"], "p");
    assert_eq!(ops[0]["mainWorkHours"], 0.2);
    assert_eq!(ops[0]["workHours"], 0.2);
    assert_eq!(ops[0]["exhaustedHours"], 0.1);
    assert_eq!(ops[0]["permanentPrimaryOccupancyHours"], 0.1 + 0.2);
    assert_eq!(ops[0]["restHours"], 1.3);
    assert_eq!(ops[0]["idleHours"], 2. - 0.2 - 0.1 - 1.3);
    assert_eq!(ops[0]["workFraction"], 0.1);
    assert_eq!(ops[0]["workRestRatio"], 0.2 / 1.3);
    assert_eq!(ops[1]["substituteWorkHours"], 0.4);
    assert_eq!(ops[1]["workRestRatio"], Value::Null);
    assert_eq!(ops[2]["idleHours"], 2.);
    assert_eq!(ops[3]["restHours"], 1.);
    assert_eq!(ops[4]["operatorId"], "new");
    assert_eq!(ops[4]["initialMorale"], 19.);
    assert_eq!(ops[4]["finalMorale"], 17.);
    assert_eq!(ops[4]["substituteWorkHours"], 1.4);

    let rooms = &report["rooms"];
    assert_eq!(rooms.as_array().unwrap().len(), 3);
    assert_eq!(rooms[0]["roomId"], "a");
    assert_eq!(rooms[0]["occupiedHours"], 1.);
    let weighted = 137.2 * 0.1 + 137.2 * 0.2 + 137.2 * 0.3 + 137.2 * 0.4 + 137.2;
    assert_eq!(rooms[0]["efficiencyPercentHours"], weighted);
    assert_eq!(rooms[0]["averageEfficiencyPercent"], weighted / 2.);
    assert_eq!(rooms[0]["teams"][0]["hours"], 0.1 + 0.2 + 0.3);
    assert_eq!(rooms[0]["teams"][1]["operatorIds"], json!(["sub"]));
    assert_eq!(rooms[0]["teams"][2]["operatorIds"], json!([]));
    assert_eq!(rooms[0]["teams"][2]["fraction"], 0.5);
    assert_eq!(rooms[1]["teams"][0]["operatorIds"], json!(["p"]));
    assert_eq!(rooms[2]["roomType"], "recycle");
    assert_eq!(rooms[2]["averageEfficiencyPercent"], 120.);
    assert_eq!(rooms[2]["occupiedHours"], 0.);
    Ok(())
}

#[test]
fn team_identity_is_sorted_and_retains_first_seen_order() {
    let mut room = RoomStats::new("manufacture");
    let mut ops = Set::default();
    for name in ["b", "a"] {
        ops.insert(name.into());
    }
    for (ids, t) in [
        (&["b", "a"][..], 1.),
        (&[][..], 0.5),
        (&["a", "b"][..], 1.5),
    ] {
        for id in ids {
            room.place(id, ops.get_index_of(*id), &ops);
        }
        room.refresh_team();
        room.sample(100., t);
    }
    let report = room.report("test", 3., &ops);
    assert_eq!(report["teams"].as_array().unwrap().len(), 2);
    assert_eq!(report["teams"][0]["operatorIds"], json!(["a", "b"]));
    assert_eq!(report["teams"][0]["hours"], 2.5);
    assert_eq!(report["teams"][1]["hours"], 0.5);
}

#[test]
fn no_samples_and_epsilon_rest_do_not_invent_ratios() {
    let mut w = World {
        schedule: json!({"rooms":[{"roomId":"b","type":"trading"}]}),
        ..Default::default()
    };
    w.morale.insert("p".into(), 18.);
    let mut stats = Stats::new(&w);
    let mut report = json!({});
    stats.finish(&w, &mut report);
    assert_eq!(report["observedHours"], 0.);
    assert_eq!(report["operators"][0]["workFraction"], 0.);
    assert_eq!(report["operators"][0]["workRestRatio"], Value::Null);
    assert_eq!(report["rooms"][0]["averageEfficiencyPercent"], 0.);
    assert_eq!(report["rooms"][0]["teams"], json!([]));
    let mut op = OperatorStats {
        rest: EPS,
        ..Default::default()
    };
    assert_eq!(op.report("p", &w, 1.)["workRestRatio"], Value::Null);
    op.rest += EPS;
    assert_eq!(op.report("p", &w, 1.)["workRestRatio"], 0.);
}

#[test]
fn every_pinned_reception_and_recycle_stage_has_known_semantics() -> Result<()> {
    for op in catalog::all().values() {
        for skill in op.skill_slots.iter().flatten() {
            if !matches!(skill.room_type.as_str(), "MEETING" | "RECYCLE") {
                continue;
            }
            let mut f = reception(&[&op.name]);
            stage(&mut f, &op.char_id, skill.unlock_phase, skill.unlock_level);
            assert!(
                f.has(&op.char_id, &skill.buff_id),
                "{} at {}",
                op.name,
                skill.buff_id
            );
            if skill.room_type == "MEETING" {
                assert!(clues::efficiency(&f, 0.)? > 1., "{}", skill.buff_id);
            } else {
                f.levels.insert("recycle".into(), 3);
                assigned(&mut f, "recycle", &[&op.name]);
                f.active.insert(op.char_id.clone());
                assert!(matches!(try_recycle_efficiency(&f, false)?, 141. | 151.));
            }
        }
    }
    Ok(())
}

#[test]
fn recycle_checks_physical_capacity_before_exhaustion_and_requires_active_staff() -> Result<()> {
    let mut f = Frame::default();
    assigned(&mut f, "recycle", &["旅骨", "芬"]);
    let home = named("旅骨");
    f.active.insert(home.clone());
    assert_eq!(try_recycle_efficiency(&f, false)?, 0.);
    f.levels.insert("recycle".into(), 1);
    assert!(try_recycle_efficiency(&f, false).is_err());
    f.levels.insert("recycle".into(), 2);
    assert_eq!(recycle_efficiency(&f), 131.);
    assert!(try_recycle_efficiency(&f, true).is_err());
    f.levels.insert("recycle".into(), 3);
    stage(&mut f, "旅骨", 0, 1);
    assert_eq!(recycle_efficiency(&f), 141.);
    f.active.insert(named("芬"));
    assert_eq!(try_recycle_efficiency(&f, true)?, 192.);
    f.zero.insert(home.clone());
    f.workaholic.insert(home.clone());
    assert_eq!(recycle_efficiency(&f), 121.);
    f.zero.clear();
    f.morale.insert(home, 0.);
    assert_eq!(recycle_efficiency(&f), 121.);
    assigned(&mut f, "recycle", &["芬", "芬"]);
    assert_eq!(recycle_efficiency(&f), 121.);
    Ok(())
}

#[test]
fn clue_rarity_promotion_and_ambient_bonuses_survive_exhaustion() -> Result<()> {
    let mut f = reception(&["塞雷娅"]);
    close(clues::efficiency(&f, 0.)?, 1.62);
    f.morale.insert(named("塞雷娅"), 0.);
    close(clues::efficiency(&f, 0.)?, 1.47);
    f.levels.insert("reception".into(), 1);
    f.dorms[0].level = 2;
    close(clues::efficiency(&f, 0.)?, 1.33);
    f.levels.insert("reception".into(), 0);
    assert_eq!(clues::efficiency(&f, 0.)?, 0.);
    assert_eq!(clues::efficiency(&reception(&[]), 0.)?, 0.);
    for (name, elite, level, expected) in [
        ("塞雷娅", 0, 1, 1.46),
        ("跃跃", 0, 1, 1.43),
        ("跃跃", 1, 1, 1.81),
        ("跃跃", 2, 1, 1.89),
        ("响石", 1, 1, 1.43),
        ("响石", 2, 1, 1.81),
        ("虎狼丸", 0, 1, 1.31),
        ("虎狼丸", 0, 30, 1.61),
    ] {
        let mut f = reception(&[name]);
        stage(&mut f, name, elite, level);
        close(clues::efficiency(&f, 0.)?, expected);
    }
    Ok(())
}

#[test]
fn active_peers_control_personal_and_faction_effects() -> Result<()> {
    for (name, both, alone) in [("予愿安洁莉娜", 1.88, 2.23), ("克莱门莎", 2.23, 1.93)] {
        let mut f = reception(&[name, "塞雷娅"]);
        close(clues::efficiency(&f, 0.)?, both);
        f.zero.insert(named("塞雷娅"));
        close(clues::efficiency(&f, 0.)?, alone);
    }
    // Compare the provider's speed increment against each coworker alone
    // so the coworker's own skill and rarity cancel.
    for (provider, peer, expected) in [
        ("忍冬", "铃兰", 0.30),
        ("提丰", "远山", 0.05),
        ("寻澜", "雷蛇", 0.20),
        ("奥尔佳", "真理", 0.20),
    ] {
        let mut pair = reception(&[provider, peer]);
        let mut solo = reception(&[peer]);
        let both = clues::efficiency(&pair, 0.)? - clues::efficiency(&solo, 0.)?;
        pair.zero.insert(named(peer));
        solo.zero.insert(named(peer));
        close(
            both - (clues::efficiency(&pair, 0.)? - clues::efficiency(&solo, 0.)?),
            expected,
        );
    }
    Ok(())
}

#[test]
fn control_maximum_and_presence_based_effects_stack_once() -> Result<()> {
    let mut f = reception(&["伊内丝", "真理"]);
    let base = clues::efficiency(&f, 0.)?;
    assigned(&mut f, "central", &["老鲤", "魔王", "维什戴尔", "怒潮凛冬"]);
    close(clues::efficiency(&f, 0.)?, base + 0.4);
    f.zero.insert(named("老鲤"));
    close(clues::efficiency(&f, 0.)?, base + 0.3);
    f.zero.insert(named("伊内丝"));
    f.zero.insert(named("真理"));
    let passive = clues::efficiency(&f, 0.)?;
    f.control.clear();
    close(passive - clues::efficiency(&f, 0.)?, 0.3);
    for name in ["乌有", "隐现", "乌啾", "月禾"] {
        let mut f = reception(&["塞雷娅"]);
        assigned(&mut f, "office", &[name]);
        close(clues::efficiency(&f, 0.)?, 1.72);
        f.zero.insert(named(name));
        close(clues::efficiency(&f, 0.)?, 1.62);
    }
    Ok(())
}

#[test]
fn global_resources_and_unlocked_dorm_skills_are_distinct() -> Result<()> {
    let mut f = reception(&["塞雷娅"]);
    assigned(&mut f, "central", &["摆渡人"]);
    f.dorms[0].operator_ids = ["帕拉斯", "火神", "铸铁", "埃拉托", "断罪者"]
        .map(named)
        .to_vec();
    f.global = crate::global::build(&f);
    for (elite, expected) in [(0, 1.82), (1, 1.87)] {
        stage(&mut f, "摆渡人", elite, 1);
        close(clues::efficiency(&f, 0.)?, expected);
    }
    let mut f = reception(&["莱欧斯"]);
    f.dorms[0].operator_ids = vec![named("森西")];
    for (elite, expected) in [(0, 1.71), (1, 1.71), (2, 1.81)] {
        stage(&mut f, "森西", elite, 1);
        close(clues::efficiency(&f, 0.)?, expected);
    }
    f.resources = json!({"monsterCuisine":3});
    close(clues::efficiency(&f, 0.)?, 1.77);
    let mut f = reception(&["赤刃明霄陈"]);
    let base = clues::efficiency(&f, 0.)?;
    f.global.worldly_fireworks = 39.9;
    close(clues::efficiency(&f, 0.)?, base + 0.03);
    Ok(())
}

#[test]
fn reception_ramp_splits_at_cap_and_restarts_using_confirmed_session() -> Result<()> {
    let mut w = World::default();
    let mut f = reception(&["伊内丝"]);
    let mut timeline = clues::Reception::default();
    let id = named("伊内丝");
    w.work_sessions.insert(id.clone(), 0.);
    timeline.observe(&w, &f, 10., 0.)?;
    close(timeline.report()["progress"].as_f64().unwrap(), 17.95 / 20.);
    w.time = 10.;
    w.work_sessions.insert(id.clone(), 10.);
    timeline.observe(&w, &f, 11., 0.)?;
    close(
        timeline.report()["progress"].as_f64().unwrap(),
        (17.95 + 1.73) / 20.,
    );
    w.time = 11.;
    f.zero.insert(id.clone());
    timeline.observe(&w, &f, 12., 0.)?;
    assert_eq!(timeline.report()["completed"], 1);
    close(
        timeline.report()["progress"].as_f64().unwrap(),
        (17.95 + 1.73 + 1.47) / 20. - 1.,
    );
    w.time = 0.;
    f.zero.clear();
    w.work_sessions.insert(id, -5.);
    let mut imported = clues::Reception::default();
    imported.observe(&w, &f, 1., 0.)?;
    close(imported.report()["progress"].as_f64().unwrap(), 0.091);
    Ok(())
}

#[test]
fn reception_carries_unfinished_warmup_through_an_empty_interval() -> Result<()> {
    let mut w = World::default();
    let f = reception(&["塞雷娅"]);
    let mut timeline = clues::Reception::default();
    timeline.observe(&w, &f, 20., 20.)?;
    w.time = 20.;
    timeline.observe(&w, &reception(&[]), 30., 20.)?;
    w.time = 30.;
    timeline.observe(&w, &f, 50., 20.)?;
    assert_eq!(timeline.report()["completed"], 2);
    close(timeline.report()["progress"].as_f64().unwrap(), 0.24);
    let mut long = clues::Reception::default();
    w.time = 0.;
    long.observe(&w, &f, 72. + 28. * 24., 72.)?;
    assert_eq!(long.report()["completed"], 55);
    close(long.report()["progress"].as_f64().unwrap(), 0.264);
    Ok(())
}

#[test]
fn indexed_samples_reuse_assignments_but_not_morale_or_efficiency() -> Result<()> {
    let mut w = World::new(
        json!({"rooms":[{"roomId":"room","type":"manufacture"}]}),
        json!({"positions":[{"id":"slot","roomId":"room","primary":"a"}],"beds":[]}),
        json!({}),
        Default::default(),
    )?;
    let mut f = Frame::default();
    f.evaluations.insert(
        "room".into(),
        Evaluation {
            efficiency_percent: 100.,
            ..Default::default()
        },
    );
    let slopes = Map::default();
    let mut stats = Stats::new(&w);
    stats.advance_indexed(&w, &f, 1., &slopes, 0)?;
    w.morale.insert("a".into(), 0.);
    f.evaluations["room"].efficiency_percent = 120.;
    stats.advance_indexed(&w, &f, 1., &slopes, 0)?;
    w.morale.insert("a".into(), 18.);
    w.config["positions"][0]["primary"] = "sub".into();
    w.refresh_config()?;
    stats.advance_indexed(&w, &f, 1., &slopes, 0)?;
    w.beds.insert("bed".into(), "a".into());
    stats.advance_indexed(&w, &f, 1., &slopes, 1)?;
    let mut report = json!({});
    stats.finish(&w, &mut report);
    let op = &report["operators"][0];
    assert_eq!(op["mainWorkHours"], 1.);
    assert_eq!(op["substituteWorkHours"], 1.);
    assert_eq!(op["restHours"], 1.);
    assert_eq!(op["exhaustedHours"], 1.);
    assert_eq!(report["rooms"][0]["teams"][0]["hours"], 4.);
    assert_eq!(report["rooms"][0]["averageEfficiencyPercent"], 115.);
    Ok(())
}

#[test]
fn clues_use_midpoint_when_production_keeps_start_frame() -> Result<()> {
    let mut w = World::default();
    let mut f = reception(&["塞雷娅"]);
    let id = named("塞雷娅");
    w.morale.insert(id.clone(), 0.);
    f.morale = w.morale.clone();
    f.zero.insert(id.clone());
    let mut slopes = Map::default();
    slopes.insert(id.clone(), 0.5);
    let mut stats = Stats::new(&w);
    stats.advance_indexed(&w, &f, 1., &slopes, 0)?;
    let mut report = json!({});
    stats.finish(&w, &mut report);
    close(
        report["receptionClues"]["progress"].as_f64().unwrap(),
        1.62 / 20.,
    );
    assert!(f.zero.contains(&id));
    assert_eq!(f.mood(&id), 0.);
    Ok(())
}

#[test]
fn team_survives_late_registration_and_extended_rosters() {
    let mut room = RoomStats::new("manufacture");
    let mut ops = Set::default();
    ops.insert("a".into());
    for crew in [
        &["a", "b"][..],
        &["b", "a"],
        &["d", "b", "a", "c"],
        &["a", "b", "c", "d"],
    ] {
        for id in crew {
            room.place(id, ops.get_index_of(*id), &ops);
        }
        room.refresh_team();
        room.sample(120., 1.);
        for name in ["b", "c", "d"] {
            ops.insert(name.into());
        }
    }
    let report = room.report("test", 4., &ops);
    assert_eq!(
        report["teams"],
        json!([
            {"operatorIds":["a","b"],"hours":2.0,"fraction":0.5},
            {"operatorIds":["a","b","c","d"],"hours":2.0,"fraction":0.5}
        ])
    );
}

#[test]
fn cached_clue_speed_tracks_morale_crossings_session_resets_and_slope_reordering() -> Result<()> {
    let mut w = World::default();
    let mut f = reception(&["伊内丝", "塞雷娅"]);
    assigned(&mut f, "central", &["老鲤"]);
    let ines = named("伊内丝");
    let saria = named("塞雷娅");
    let lee = named("老鲤");
    w.work_sessions.insert(ines.clone(), -6.);
    for id in [&ines, &saria, &lee] {
        w.morale.insert(id.clone(), 24.);
    }
    let mut slopes = Map::default();
    slopes.insert(ines.clone(), -1.);
    slopes.insert(lee.clone(), -0.8);
    let mut cached = Stats::new(&w);
    let mut uncached = Stats::new(&w);
    let mut generation = 1;
    for i in 0..125 {
        if i == 3 {
            w.work_sessions.insert(ines.clone(), w.time);
        }
        if i == 10 {
            generation += 1;
            w.morale[&saria] = 0.;
            f.zero.insert(saria.clone());
        }
        if i == 12 {
            slopes.insert(saria.clone(), 0.25);
        }
        if i == 18 {
            slopes.swap_indices(0, 2);
        }
        if i == 30 {
            slopes[&saria] = -0.5;
        }
        if i == 54 {
            generation += 1;
            f.control.clear();
        }
        f.morale.clone_from(&w.morale);
        f.time = w.time;
        f.revision = generation;
        cached.advance_indexed(&w, &f, 0.13, &slopes, generation)?;
        f.revision = 0;
        uncached.advance_indexed(&w, &f, 0.13, &slopes, generation)?;
        w.time += 0.13;
        assert_eq!(
            cached.clues.report(),
            uncached.clues.report(),
            "interval {i}"
        );
    }
    Ok(())
}

#[test]
fn native_sampling_matches_fresh_frames_across_independent_revisions() -> Result<()> {
    let mut w = World::new(
        json!({"rooms":[{"roomId":"r","type":"manufacture"},{"roomId":"recycle","type":"recycle"}]}),
        json!({"positions":[
            {"id":"r0","roomId":"r","primary":"a","permanent":true},
            {"id":"r1","roomId":"r","primary":"b","candidates":["c"]},
            {"id":"d0","roomId":"d","primary":"d","dormitory":true}
        ],"beds":[{"id":"d1","roomId":"d"}]}),
        json!({"warmupHours":0.5}),
        Default::default(),
    )?;
    let mut f = reception(&["塞雷娅"]);
    assigned(&mut f, "central", &["老鲤"]);
    assigned(&mut f, "office", &["乌有"]);
    f.levels.insert("recycle".into(), 3);
    f.evaluations.insert("r".into(), Evaluation::default());
    let lee = named("老鲤");
    for name in ["塞雷娅", "老鲤", "乌有", "摆渡人", "莱欧斯"] {
        w.morale.insert(named(name), 24.);
    }
    let mut rates: Map<f64> = w.morale.keys().map(|id| (id.clone(), -1.)).collect();
    let mut placement = Placement::default();
    let mut native = Stats::new(&w);
    let mut fresh = Stats::new(&w);
    let mut physical = 0;
    for i in 0..256 {
        if i % 17 == 0 {
            physical += 1;
            placement.touch("r1");
            placement.touch("d1");
            w.occupants["r1"] = ["b", "c", "a", "c"][physical as usize % 4].into();
            if physical % 3 == 0 {
                w.beds.insert("d1".into(), "a".into());
            } else {
                w.beds.clear();
            }
        }
        match i {
            51 => {
                w.occupants["r0"] = "new".into();
                placement.touch("r0");
            }
            53 => {
                w.morale.insert("new".into(), 2.);
                rates.insert("new".into(), 0.);
            }
            81 => {
                w.config["positions"][0]["primary"] = "new".into();
                w.refresh_config()?;
            }
            85 | 90 => {
                physical += 1;
                placement.touch("d1");
                if i == 85 {
                    w.beds.insert("d1".into(), "new".into());
                } else {
                    w.beds.clear();
                }
            }
            104 => assigned(&mut f, "central", &["摆渡人"]),
            115 => f.global.present_operators.push(named("帕拉斯")),
            128 => assigned(&mut f, "central", &["老鲤"]),
            134 => assigned(&mut f, "reception", &["莱欧斯"]),
            147 => f.dorms[0].operator_ids.push(named("森西")),
            158 => assigned(&mut f, "reception", &["塞雷娅"]),
            _ => (),
        }
        w.morale["a"] = if i % 4 == 0 { 0. } else { 20. };
        rates["a"] = if i % 8 == 0 { 1. } else { -1. };
        w.morale[&lee] = if i % 11 == 0 { 0. } else { 24. };
        rates[&lee] = if i % 22 == 0 { 1. } else { -1. };
        f.morale.clone_from(&w.morale);
        f.time = w.time;
        f.revision = i + 1;
        placement.refresh(&w);
        f.evaluations["r"].efficiency_percent = 107.8 + (i % 7) as f64 * 0.125;
        for dt in [0.113, 0.011, 0.00035] {
            f.time = w.time;
            native.advance_placed(&w, &f, dt, &rates, physical, &placement)?;
            let revision = std::mem::take(&mut f.revision);
            fresh.advance_indexed(&w, &f, dt, &rates, i)?;
            f.revision = revision;
            w.time += dt;
        }
        let mut actual = json!({});
        let mut expected = json!({});
        native.finish(&w, &mut actual);
        fresh.finish(&w, &mut expected);
        assert_eq!(actual, expected, "frame {i}");
    }
    Ok(())
}
