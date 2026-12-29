use super::*;
use crate::catalog::{Catalog, resolve_operator_char_id as id};
use crate::{EPS, Rates, Room, World};
use serde_json::{Value, json};

fn ids(names: &[&str]) -> Vec<String> {
    names.iter().map(|name| id(name).to_owned()).collect()
}

fn room(kind: &str, names: &[&str]) -> Room {
    Room {
        kind: kind.to_owned(),
        level: 3,
        operator_ids: ids(names),
        ..Room::default()
    }
}

fn rate(rates: &Map<f64>, name: &str, expected: f64) {
    let actual = rates[id(name)];
    assert!(
        (actual - expected).abs() < 1e-12,
        "{name}: {actual} != {expected}"
    );
}

#[test]
fn physical_peers_and_active_peers_are_distinct() {
    let mut f = Frame::default();
    f.rooms.push(room("trading", &["拉普兰德", "德克萨斯"]));
    f.rooms.push(room("trading", &["贝洛内", "伺夜"]));
    f.rooms.push(room("manufacture", &["槐琥", "阿罗玛"]));
    f.control = ids(&["阿米娅"]);
    for key in ids(&["德克萨斯", "伺夜", "阿米娅"]) {
        f.morale.insert(key, 0.);
    }
    let r = work_rates(&f);
    rate(&r, "拉普兰德", 0.85);
    rate(&r, "贝洛内", 0.95);
    rate(&r, "阿罗玛", 0.95);
    assert!(!r.contains_key(id("德克萨斯")));
    f.morale.insert(id("槐琥").into(), 0.);
    f.morale.insert(id("伺夜").into(), 10.);
    let r = work_rates(&f);
    rate(&r, "贝洛内", 0.85);
    rate(&r, "阿罗玛", 1.20);
}

#[test]
fn control_stacking_requires_current_skills_and_respects_ling() {
    let mut f = Frame {
        control: ids(&["令", "重岳", "陈", "星熊", "阿"]),
        ..Default::default()
    };
    let r = work_rates(&f);
    rate(&r, "令", 0.75);
    rate(&r, "重岳", 0.75);
    rate(&r, "陈", 2.15);
    f.control = ids(&["灰烬", "闪击", "霜华", "战车"]);
    let r = work_rates(&f);
    let mut expected = 1. - 4. * 0.05;
    for _ in 0..4 {
        expected -= 4. * 0.05;
    }
    assert_eq!(r[id("灰烬")], expected);
    f.control = ids(&["吽", "阿"]);
    let high = work_rates(&f);
    f.catalog =
        Catalog::new(&json!({"operatorInventory":[{"operator":"吽","elitePhase":1,"level":1}]}))
            .into();
    let low = work_rates(&f);
    assert!((low[id("阿")] - high[id("阿")] - 0.5).abs() < 1e-12);
}

#[test]
fn mlynar_competes_with_wisdel_and_chongyue_but_excludes_recycling() {
    let mut f = Frame {
        control: ids(&["玛恩纳", "红", "维什戴尔", "魔王", "重岳"]),
        ..Default::default()
    };
    f.rooms.push(room("manufacture", &["芬"]));
    f.rooms.push(room("power", &["砾"]));
    for (key, name) in [
        ("office", "初旬"),
        ("reception", "克莱门莎"),
        ("recycle", "国度"),
    ] {
        f.levels.insert(key.into(), 3);
        f.facilities.insert(key.into(), ids(&[name]));
    }
    f.resources = json!({"worldlyFireworks":65});
    let r = work_rates(&f);
    rate(&r, "芬", 0.55);
    rate(&r, "砾", 0.55);
    rate(&r, "初旬", 1.55);
    rate(&r, "克莱门莎", 1.55);
    rate(&r, "国度", 0.65);
    f.facilities
        .get_mut("reception")
        .unwrap()
        .push(id("12F").into());
    rate(&work_rates(&f), "克莱门莎", 2.55);
    f.zero.insert(id("12F").into());
    f.zero.insert(id("初旬").into());
    f.levels.insert("recycle".into(), 0);
    let r = work_rates(&f);
    rate(&r, "克莱门莎", 1.55);
    assert!(!r.contains_key(id("初旬")));
    assert!(!r.contains_key(id("国度")));
}

#[test]
fn gladiia_counts_physical_hunters_once_across_transfers() {
    let mut f = Frame {
        control: ids(&["歌蕾蒂娅"]),
        ..Default::default()
    };
    f.rooms.push(room("manufacture", &["斯卡蒂", "归溟幽灵鲨"]));
    f.morale.insert(id("斯卡蒂").into(), 0.);
    f.resources = json!({"extraWorkplaceOperatorIds":ids(&["斯卡蒂"])});
    // Gladiia and Skadi are present. Specter the Unchained is not on the tooltip list.
    rate(&work_rates(&f), "歌蕾蒂娅", 1.9);
    f.dorms.push(room("dormitory", &["安哲拉"]));
    f.morale.insert(id("安哲拉").into(), 10.);
    rate(&work_rates(&f), "歌蕾蒂娅", 1.4);
    f.morale.insert(id("安哲拉").into(), 24. - EPS);
    rate(&work_rates(&f), "歌蕾蒂娅", 0.9);
    // A provisional transfer can leave a stale zero flag alongside a live mood.
    f.zero.insert(id("歌蕾蒂娅").into());
    f.dorms[0].operator_ids.push(id("歌蕾蒂娅").into());
    rate(&work_rates(&f), "歌蕾蒂娅", -0.6);
}

#[test]
fn enthusiasm_uses_built_dorm_capacity_and_mutsumi_reset() {
    let mut f = Frame {
        control: ids(&["丰川祥子", "若叶睦", "三角初华", "祐天寺若麦"]),
        ..Default::default()
    };
    f.dorms = vec![room("dormitory", &[]); 2];
    f.dormitory_occupant_count = 20;
    let r = work_rates(&f);
    rate(&r, "若叶睦", 0.8);
    rate(&r, "丰川祥子", 0.8);
    f.dorms[1].level = 0;
    rate(&work_rates(&f), "丰川祥子", 0.75);
    f.control.remove(0);
    rate(&work_rates(&f), "若叶睦", 0.89);
}

#[test]
fn direction_changes_only_evaluation_copies_and_respects_overrides() {
    let mut f = Frame {
        control: ids(&["令", "夕"]),
        ..Default::default()
    };
    f.rooms = vec![room("manufacture", &["铅踝"]), room("trading", &["铎铃"])];
    f.dorms = vec![room("dormitory", &["刺玫", "撷英调香师", "芬", "砾"])];
    for (name, m) in [
        ("令", 12.),
        ("夕", 12.),
        ("铅踝", 4.),
        ("芬", 18.),
        ("砾", 20.),
    ] {
        f.morale.insert(id(name).into(), m);
    }
    assert_eq!(thresholds(&f, id("芬")), vec![4., 8., 12., 16., 18., 20.]);
    f.fast_screening = true;
    assert_eq!(thresholds(&f, id("令")), vec![12.]);
    assert_eq!(thresholds(&f, id("铅踝")), vec![4., 8., 12., 16., 20.]);
    assert_eq!(thresholds(&f, id("芬")), vec![18., 20.]);
    assert!(thresholds(&f, id("铎铃")).is_empty());
    let work = work_rates(&f);
    rate(&work, "铎铃", 0.78);
    let mut evaluation = f.clone();
    let overrides = json!({(id("令")):-1.});
    assert!(nudge_boundaries(&mut evaluation, &work, &overrides));
    assert_eq!(f.mood(id("令")), 12.);
    assert_eq!(evaluation.mood(id("令")), 12. + 2. * EPS);
    assert_eq!(evaluation.mood(id("夕")), 12. - 2. * EPS);
    assert_eq!(evaluation.mood(id("铅踝")), 4. - 2. * EPS);
    assert_eq!(evaluation.mood(id("芬")), 18. + 2. * EPS);
    assert_eq!(evaluation.mood(id("砾")), 20. + 2. * EPS);
    assert!(!nudge_boundaries(&mut evaluation, &work, &overrides));
    rate(&work_rates(&evaluation), "铎铃", 0.74);
}

fn world(config: Value) -> World {
    World::new(Value::Null, config, Value::Null, Default::default()).unwrap()
}

#[test]
fn transferred_beds_outrank_work_slots_even_at_zero_rate() {
    let mut w = world(json!({
        "positions":[
            {"id":"p","primary":"A"},{"id":"q","primary":"B"},
            {"id":"fixed","primary":"C","dormitory":true}
        ],
        "beds":[{"id":"free"},{"id":"fia-bed"}],
        "fiammetta":{"operatorId":"D","orderedTargets":["B"]},
        "initialMorale":{"A":23.,"B":24.,"C":12.,"D":24.}
    }));
    w.beds.insert("free".into(), "A".into());
    w.beds
        .insert("fixed".into(), w.occupants.shift_remove("fixed").unwrap());
    w.occupants.insert("fia-bed".into(), "D".into());
    let mut rates = Rates::default();
    rates.work.insert("A".into(), 1.);
    rates.work.insert("B".into(), 1.);
    rates.recovery.insert("C".into(), 1.5);
    rates.recovery.insert("D".into(), 5.);
    let d = derivatives(&w, &rates);
    assert_eq!(
        d.iter().map(|(k, v)| (k.as_str(), *v)).collect::<Vec<_>>(),
        vec![("D", 2.), ("B", -1.), ("C", 1.5)]
    );
    rates.recovery.insert("A".into(), 2.);
    let active = derivatives(&w, &rates);
    assert_eq!(active["A"], 2.);
    let f = Frame::default();
    assert_eq!(next_roster_morale_event_hours(&w, &rates, &f, 9.), 0.5);
    assert_eq!(
        next_prepared_morale_event_hours(&w, &rates, &f, 9., &active),
        0.5
    );
    assert_eq!(
        next_prepared_morale_event_hours(&w, &rates, &f, 0.25, &active),
        0.25
    );
}

#[test]
fn clock_preserves_relative_time_and_skips_only_sub_epsilon_delays() {
    let mut w = world(json!({
        "positions":[{"id":"work","primary":"a","lowerLimit":1.,"upperLimit":22.,"exhaustRequired":true}],
        "beds":[], "mowerPolicy":{"taskBuffers":true}, "initialMorale":{"a":3.5},
        "fiammetta":{"operatorId":"b","orderedTargets":["a"]}
    }));
    w.time = 1440.;
    let mut rates = Rates::default();
    let f = Frame::default();
    let cap = f64::INFINITY;
    rates.work.insert("a".into(), 1.);
    assert_eq!(next_roster_morale_event_hours(&w, &rates, &f, cap), 1.75);
    rates.work.insert("a".into(), 3.);
    w.morale.insert("a".into(), 13.);
    let dt = next_roster_morale_event_hours(&w, &rates, &f, cap);
    assert_eq!(dt, 1. / 3.);
    assert_ne!(dt, w.time + dt - w.time);
    w.morale.insert("a".into(), 12. + EPS / 2.);
    assert_eq!(
        next_roster_morale_event_hours(&w, &rates, &f, cap),
        (12. + EPS / 2. - 8.) / 3.
    );
    rates.work.insert("a".into(), 0.125);
    assert_eq!(
        next_roster_morale_event_hours(&w, &rates, &f, cap),
        (12. + EPS / 2. - 12.) / 0.125
    );
    rates.work.insert("a".into(), -2.);
    w.morale.insert("a".into(), 21.);
    assert_eq!(
        next_roster_morale_event_hours(&w, &rates, &f, cap),
        (21.6 - 21.) / 2.
    );
    w.morale.insert("a".into(), 21.6);
    assert_eq!(
        next_roster_morale_event_hours(&w, &rates, &f, cap),
        (22. - 21.6) / 2.
    );
}

#[test]
fn rate_bands_keep_boundary_direction_separate_from_unmasked_events() {
    assert_eq!(rate_band(0, 0.), 0);
    assert_eq!(rate_band(0, 24. - EPS), 3);
    assert_eq!(rate_band(0, 12.), rate_band(0, 11.));
    assert_eq!(rate_band(1, 12.), 1 | 4 | 128);
    assert_eq!(rate_band(1, 12. + EPS / 2.), 1 | 128);
    assert_eq!(rate_band(1, 12. + 2. * EPS), 1);
    assert_eq!(rate_band(6, 18.), 1 | 8 | 16 | 512);
    assert_eq!(rate_band(6, 20.), 1 | 16 | 1024);
    assert_eq!(rate_band(8, 4.), 1 | 2048 | 4096 | 8192 | 4 | 16 | 32);
    let f = Frame {
        control: ids(&["令"]),
        rooms: vec![room("manufacture", &["铅踝"])],
        dorms: vec![room("dormitory", &["铅踝", "刺玫", "令", "撷英调香师"])],
        ..Default::default()
    };
    let masks = rate_masks(&f);
    assert_eq!(masks[id("铅踝")], 8 | 2 | 4);
    assert_eq!(masks[id("令")], 1 | 2 | 4);
    assert_eq!(masks[id("刺玫")], 2 | 4);
}

#[test]
fn indexed_clock_tracks_transfers_buffers_and_reconfiguration() {
    let mut w = world(json!({
        "positions":[{"id":"main","primary":"a","lowerLimit":1.,"upperLimit":22.,"exhaustRequired":true},
        {"id":"away","primary":"b","restToFull":true},{"id":"fixed","primary":"d","dormitory":true}],
        "beds":[{"id":"x"},{"id":"y"}],"mowerPolicy":{"taskBuffers":true},
        "fiammetta":{"operatorId":"c","orderedTargets":["a","b"]},"idleOperators":["new"]
    }));
    let mut indexed = Kinematics::default();
    let mut layout = crate::placement::Placement::default();
    let mut rates = Rates::default();
    let mut f = Frame::default();
    for step in 0..400 {
        if step % 50 == 0 {
            f.fast_screening = !f.fast_screening;
            w.config["mowerPolicy"]["taskBuffers"] = json!(step % 100 == 0);
            w.config["fiammetta"]["threshold"] = json!(19. + step as f64 / 100.);
            w.refresh_config().unwrap();
        }
        if step % 5 == 0 {
            w.beds.clear();
            w.beds
                .insert("x".into(), ["a", "b", "c", "d", "new"][step / 5 % 5].into());
            w.beds
                .insert("y".into(), ["new", "d", "c", "b", "a"][step / 5 % 5].into());
            layout.touch("x");
            layout.touch("y");
        }
        if step == 82 {
            w.morale.insert("observed".into(), 5.);
        }
        for (i, (name, v)) in w.morale.iter_mut().enumerate() {
            *v = match (step + i) % 9 {
                0 => 0.,
                1 => 24.,
                2 => 12. + EPS / 2.,
                3 => 18. - EPS,
                _ => ((step + 7 * i) % 167) as f64 / 7.,
            };
            rates
                .work
                .insert(name.clone(), ((step + i) % 13) as f64 / 4. - 1.);
            rates
                .recovery
                .insert(name.clone(), ((step + 5 * i) % 8) as f64 / 3.);
        }
        layout.refresh(&w);
        indexed.work_changed();
        indexed.refresh(&w, &rates, &f, &rate_masks(&f), &layout.moving);
        let active = derivatives(&w, &rates);
        assert_eq!(indexed.moving.len(), active.len());
        for (name, v) in &indexed.slopes {
            assert_eq!(*v, active.get(name).copied().unwrap_or_default());
        }
        assert_eq!(
            indexed.next(&w),
            next_roster_morale_event_hours(&w, &rates, &f, f64::INFINITY),
            "step {step}"
        );
    }
}

#[test]
fn reused_work_map_matches_fresh_rates_after_turnover() {
    let mut old = Map::default();
    old.insert("old_override".into(), 3.);
    let mut frame = Frame {
        control: ids(&["令", "夕", "重岳", "阿米娅"]),
        rooms: vec![
            room("trading", &["拉普兰德", "德克萨斯"]),
            room("manufacture", &["德克萨斯", "阿罗玛"]),
        ],
        ..Default::default()
    };
    for _ in 0..8 {
        fill_work_rates(&frame, &mut old);
        assert!(old.iter().eq(work_rates(&frame).iter()));
        frame.control.rotate_left(1);
        frame.rooms.rotate_left(1);
        frame.morale.insert(frame.control[0].clone(), 0.);
    }
}
