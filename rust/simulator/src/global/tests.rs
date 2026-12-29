use super::*;
use crate::{
    Room,
    catalog::{Catalog, resolve_operator_char_id as id},
};
use serde_json::json;

fn ids(names: &[&str]) -> Vec<String> {
    names.iter().map(|name| id(name).to_owned()).collect()
}

fn room(name: &str, kind: &str, names: &[&str]) -> Room {
    Room {
        id: name.into(),
        kind: kind.into(),
        operator_ids: ids(names),
        product: "gold".into(),
        level: 3,
        ..Room::default()
    }
}

#[test]
fn successive_frames_resolve_exhaustion_recycling_and_overlaps() {
    let mut f = Frame {
        control: ids(&["夕", "重岳"]),
        rooms: vec![
            room("M", "manufacture", &["迷迭香"]),
            room("T", "trading", &["黑键"]),
        ],
        dorms: vec![room("D", "dormitory", &["爱丽丝"])],
        dormitory_occupant_count: 1,
        active: ids(&["迷迭香", "黑键", "夕", "重岳", "年"])
            .into_iter()
            .collect(),
        ..Frame::default()
    };
    f.levels.insert("office".into(), 3);
    f.levels.insert("recycle".into(), 1);
    f.facilities.insert("office".into(), ids(&["絮雨"]));
    f.facilities.insert("recycle".into(), ids(&["年"]));
    let first = build(&f);
    assert_eq!(first.thought_chain.effective, 35.);
    assert_eq!(first.worldly_fireworks, 15.);
    assert_eq!(first.sui_facilities, 2.);

    f.morale.insert(id("夕").into(), 12.);
    f.morale.insert(id("年").into(), 0.);
    f.zero.extend(ids(&["爱丽丝", "絮雨"]));
    let second = rebuild(&f, first);
    assert_eq!(second.thought_chain.effective, 5.);
    assert_eq!(second.worldly_fireworks, 25.);
    assert_eq!(second.sui_facilities, 2.);
    assert!(includes(&second.assigned_operators, id("爱丽丝")));
    assert!(!includes(&second.assigned_operators, id("年")));

    f.levels.insert("recycle".into(), 0);
    f.active.shift_remove(id("迷迭香"));
    let third = rebuild(&f, second);
    assert_eq!(third.sui_facilities, 1.);
    assert_eq!(third.thought_chain.effective, 0.);
    assert!(!includes(&third.present_operators, id("年")));
    f.dorms[0].operator_ids.push(id("迷迭香").into());
    f.dormitory_occupant_count += 1;
    let overlap = rebuild(&f, third);
    assert_eq!(
        overlap.present_operators,
        ids(&["迷迭香", "黑键", "夕", "重岳", "爱丽丝", "絮雨"])
    );
    assert_eq!(overlap.assigned_operators[0], id("迷迭香"));
    assert_eq!(overlap.elite_facilities, 2.);
    assert_eq!(overlap.thought_chain.effective, 7.);
}

#[test]
fn power_presence_and_active_robots_have_distinct_thresholds() {
    let mut f = Frame {
        rooms: vec![
            room("P1", "power", &["承曦格雷伊"]),
            room("P2", "power", &["Lancet-2"]),
        ],
        control: ids(&["森蚺", "布丁"]),
        active: ids(&["森蚺", "布丁", "承曦格雷伊"]).into_iter().collect(),
        zero: ids(&["Lancet-2"]).into_iter().collect(),
        ..Frame::default()
    };
    let exhausted = build(&f);
    assert_eq!(exhausted.effective_power_stations.count, 5.);
    assert_eq!(exhausted.effective_power_stations.grey_bonus, 1.);
    assert_eq!(exhausted.effective_power_stations.eunectes_bonus, 2.);
    assert_eq!(exhausted.central_manufacture_bonus, 0.);
    f.zero.clear();
    assert_eq!(build_without_active(&f).effective_power_stations.count, 4.);
    f.active.extend(ids(&["Lancet-2", "Castle-3"]));
    f.rooms.push(room("P3", "power", &["Castle-3"]));
    assert_eq!(build(&f).central_manufacture_bonus, 2.);
    f.catalog = Catalog::new(&json!({"operatorInventory":[
        {"operator":"森蚺","elitePhase":0,"level":1}
    ]}))
    .into();
    assert_eq!(build(&f).effective_power_stations.count, 3.);
}

#[test]
fn gold_overrides_keep_distinct_physical_durin_and_kirara_sources() {
    let mut f = Frame {
        rooms: vec![
            room("M1", "manufacture", &[]),
            room("M2", "manufacture", &[]),
            room("T", "trading", &["绮良", "鸿雪"]),
        ],
        dorms: vec![room(
            "D",
            "dormitory",
            &["杜林", "至简", "褐果", "特克诺", "桃金娘"],
        )],
        active: ids(&["绮良", "鸿雪"]).into_iter().collect(),
        resources: json!({"additionalGoldProductionLines":1}),
        ..Frame::default()
    };
    let g = build(&f);
    assert_eq!(g.durin_gold_production_lines, 4.);
    assert_eq!(g.gold_production_lines.derived, 8.);
    assert_eq!(g.gold_production_lines.r#override, Some(3.));
    assert_eq!(g.gold_production_lines.effective, 3.);
    f.resources["additionalGoldProductionLines"] = json!(0);
    f.catalog = Catalog::new(&json!({"operatorInventory":[
        {"operator":"绮良","elitePhase":0,"level":1}
    ]}))
    .into();
    assert_eq!(build(&f).gold_production_lines.effective, 6.);
    f.resources["additionalGoldProductionLines"] = json!(1e-7);
    assert_eq!(
        build(&f).gold_production_lines.details[3],
        "额外赤金线合计 1e-7"
    );
}

#[test]
fn direct_resonance_is_independent_of_perception_and_counts_distinct_residents() {
    let mut f = Frame {
        control: ids(&["夕", "令"]),
        rooms: vec![
            room("M", "manufacture", &["迷迭香"]),
            room("T", "trading", &["黑键"]),
        ],
        dorms: vec![room(
            "D",
            "dormitory",
            &["爱丽丝", "车尔尼", "塑心", "森西", "塑心"],
        )],
        dormitory_occupant_count: 5,
        active: ids(&["迷迭香", "黑键", "令", "夕"]).into_iter().collect(),
        ..Frame::default()
    };
    f.levels.insert("office".into(), 3);
    f.facilities.insert("office".into(), ids(&["深律"]));
    f.morale.insert(LING.into(), 12.);
    f.morale.insert(DUSK.into(), 12.);
    let g = build(&f);
    assert_eq!(g.dream_layers, 3.);
    assert_eq!(g.monster_cuisine, 3.);
    assert_eq!(g.worldly_fireworks, 15.);
    assert_eq!(g.thought_chain.derived, 26.);
    assert_eq!(g.silent_resonance.derived, 60.);
    assert_eq!(g.silent_resonance.details.last().unwrap(), "深律 +30");
    f.resources = json!({"manufacturePerceptionInformation":9,"tradingPerceptionInformation":8});
    let overridden = rebuild(&f, g);
    assert_eq!(overridden.perception_information.effective, 26.);
    assert_eq!(overridden.thought_chain.effective, 9.);
    assert_eq!(overridden.silent_resonance.effective, 8.);
}

#[test]
fn central_manufacture_takes_the_strongest_active_provider() {
    let mut f = Frame {
        control: ids(&["凯尔希", "斩业星熊", "陈", "麒麟R夜刀", "火龙S黑角"]),
        ..Frame::default()
    };
    f.active.extend(f.control.clone());
    let full = build(&f);
    assert_eq!(full.central_manufacture_bonus, 3.);
    assert_eq!(full.wood_catnip, 12.);
    f.active.shift_remove(id("陈"));
    f.active.shift_remove(id("麒麟R夜刀"));
    let reduced = rebuild(&f, full);
    assert_eq!(reduced.central_manufacture_bonus, 2.);
    assert_eq!(reduced.wood_catnip, 4.);
}

#[test]
fn bed_only_updates_follow_durin_presence_and_all_dorm_resources() {
    let mut f = Frame {
        morale_layout_revision: 1,
        rooms: vec![
            room("M1", "manufacture", &["迷迭香"]),
            room("M2", "manufacture", &[]),
            room("T1", "trading", &["鸿雪", "绮良", "乌有"]),
            room("T2", "trading", &["黑键"]),
        ],
        control: ids(&["令", "夕", "重岳"]),
        dorms: vec![room("D1", "dormitory", &[]), room("D2", "dormitory", &[])],
        resources: json!({"extraWorkplaceOperatorIds":ids(&["特克诺"])}),
        ..Frame::default()
    };
    f.active.extend(f.control.clone());
    for r in &f.rooms {
        f.active.extend(r.operator_ids.clone());
    }
    f.facilities.insert("office".into(), ids(&["深律"]));
    f.levels.insert("office".into(), 3);
    f.facilities.insert("recycle".into(), ids(&["逻各斯"]));
    f.levels.insert("recycle".into(), 1);
    f.zero.insert(id("逻各斯").into());
    let mut g = build(&f);
    let baseline = g.worldly_fireworks;
    for (room_index, occupants) in [
        (0, ids(&["爱丽丝", "塑心", "杜林", "年"])),
        (1, ids(&["车尔尼", "森西", "煌", "褐果"])),
        (0, ids(&["至简", "桃金娘"])),
        (1, Vec::new()),
        (0, Vec::new()),
    ] {
        f.dorms[room_index].operator_ids = occupants;
        f.dormitory_occupant_count = f.dorms.iter().map(|r| r.operator_ids.len() as i32).sum();
        g = rebuild_dorms(&f, g);
        assert_eq!(
            g.worldly_fireworks,
            baseline + f.dormitory_occupant_count as f64
        );
        assert_eq!(
            serde_json::to_value(&g).unwrap(),
            serde_json::to_value(build(&f)).unwrap()
        );
    }
}

#[test]
fn transient_resting_overlap_rechecks_provider_until_it_leaves() {
    let mut f = Frame {
        morale_layout_revision: 1,
        rooms: vec![room("M", "manufacture", &["迷迭香"])],
        control: ids(&["令"]),
        dorms: vec![room("D", "dormitory", &["爱丽丝"])],
        dormitory_occupant_count: 1,
        zero: ids(&["迷迭香", "令"]).into_iter().collect(),
        ..Frame::default()
    };
    let before = build(&f);
    f.dorms[0].operator_ids = ids(&["迷迭香", "令", "迷迭香"]);
    f.dormitory_occupant_count = 3;
    let during = rebuild_dorms(&f, before);
    assert_eq!(during.thought_chain.effective, 3.);
    assert_eq!(during.worldly_fireworks, 15.);
    assert_eq!(during.assigned_operators, ids(&["迷迭香", "令"]));
    f.dorms[0].operator_ids.clear();
    f.dormitory_occupant_count = 0;
    let after = rebuild_dorms(&f, during);
    assert_eq!(after.thought_chain.effective, 0.);
    assert_eq!(after.worldly_fireworks, 0.);
    assert!(after.assigned_operators.is_empty());
    assert_eq!(
        serde_json::to_value(&after).unwrap(),
        serde_json::to_value(build(&f)).unwrap()
    );
}

fn check_host_refresh(frame: &mut Frame, only_dorms: bool) {
    let previous = std::mem::take(&mut frame.global);
    frame.global = if only_dorms {
        rebuild_dorms(frame, previous)
    } else {
        rebuild(frame, previous)
    };
    frame.revision += 1;
    assert_eq!(
        serde_json::to_value(&frame.global).unwrap(),
        serde_json::to_value(build(frame)).unwrap()
    );
    assert!(host_counts(frame).is_some());
    let present = &frame.global.present_operators;
    assert_eq!(
        present_sui(frame, true),
        present
            .iter()
            .filter(|id| frame.op(id).is_some_and(|op| op.sui))
            .count()
            .min(4)
    );
    assert_eq!(
        present_wandering(frame, true),
        present
            .iter()
            .filter(|id| crate::dorm::wandering_medic(id))
            .count()
            .min(4)
    );
}

#[test]
fn host_presence_includes_tired_support_and_handles_moving_duplicates() {
    let mut f = Frame {
        morale_layout_revision: 1,
        control: ids(&["夕", "重岳"]),
        rooms: vec![room("T", "trading", &["鸿雪"])],
        dorms: vec![room("D", "dormitory", &[])],
        resources: json!({"extraWorkplaceOperatorIds":ids(&["令","纯烬艾雅法拉","褐果"])}),
        zero: ids(&["令", "褐果", "桑葚", "年", "煌", "夕"])
            .into_iter()
            .collect(),
        active: ids(&["鸿雪"]).into_iter().collect(),
        ..Default::default()
    };
    f.facilities.insert("office".into(), ids(&["桑葚"]));
    f.facilities.insert("reception".into(), ids(&["年"]));
    f.facilities.insert("recycle".into(), ids(&["煌"]));
    f.levels.insert("recycle".into(), 1);
    check_host_refresh(&mut f, false);
    assert_eq!(present_sui(&f, true), 4);
    assert_eq!(present_wandering(&f, true), 3);
    for residents in [
        ids(&["哈洛德", "蜜莓", "余"]),
        ids(&["年", "煌", "褐果"]),
        ids(&["令", "夕", "夕"]),
        ids(&["塑心", "invalid"]),
        vec![],
        ids(&["杜林", "桃金娘"]),
    ] {
        f.dormitory_occupant_count = residents.len() as i32;
        f.dorms[0].operator_ids = residents;
        check_host_refresh(&mut f, true);
    }
    assert_eq!(f.global.durin_gold_production_lines, 3.);
    f.morale_layout_revision += 1;
    f.facilities.shift_remove("office");
    check_host_refresh(&mut f, true);
    assert_eq!(present_wandering(&f, true), 2);
}

#[test]
fn control_snapshot_checks_robot_count_room_balance_stage_and_activity() {
    let mut f = Frame {
        morale_layout_revision: 1,
        control: ids(&["布丁"]),
        active: ids(&["布丁", "Lancet-2", "Castle-3", "望", "凯尔希"])
            .into_iter()
            .collect(),
        rooms: vec![
            room("P1", "power", &["Lancet-2"]),
            room("P2", "power", &["Castle-3"]),
        ],
        ..Default::default()
    };
    check_host_refresh(&mut f, false);
    assert_eq!(f.global.central_manufacture_bonus, 2.);
    f.global.central_manufacture_details[0] = "discard this edited detail".into();
    check_host_refresh(&mut f, false);
    f.active.shift_remove(id("Castle-3"));
    check_host_refresh(&mut f, false);
    assert_eq!(f.global.central_manufacture_bonus, 0.);
    f.control = ids(&["望"]);
    f.rooms[0] = room("M1", "manufacture", &["迷迭香"]);
    check_host_refresh(&mut f, false);
    assert_eq!(f.global.central_manufacture_bonus, 0.);
    f.rooms[1] = room("M2", "manufacture", &[]);
    check_host_refresh(&mut f, false);
    assert_eq!(f.global.central_manufacture_bonus, 2.);
    f.active.shift_remove(id("望"));
    check_host_refresh(&mut f, false);
    assert_eq!(f.global.central_manufacture_bonus, 0.);
    f.control = ids(&["凯尔希"]);
    check_host_refresh(&mut f, false);
    f.catalog = Catalog::new(
        &json!({"operatorInventory":[{"operator":"凯尔希","elitePhase":0,"level":1}]}),
    )
    .into();
    check_host_refresh(&mut f, false);
    assert_eq!(f.global.central_manufacture_bonus, 0.);
}

#[test]
fn standalone_edits_with_no_layout_require_a_fresh_read() {
    let mut f = Frame {
        control: ids(&["令", "余"]),
        ..Default::default()
    };
    f.global = build(&f);
    assert_eq!(present_sui(&f, true), 2);
    f.global.present_operators = ids(&["褐果", "桑葚"]);
    assert_eq!(present_wandering(&f, true), 2);
    assert_eq!(present_sui(&f, true), 0);
    f.resources = json!({"worldlyFireworks":17,"extraWorkplaceOperatorIds":ids(&["年"])});
    f.control = ids(&["重岳"]);
    let old = std::mem::take(&mut f.global);
    f.global = rebuild_dorms(&f, old);
    assert_eq!(f.global.worldly_fireworks, 17.);
    assert_eq!(f.global.present_operators, ids(&["重岳", "年"]));
}

#[test]
fn public_recovery_observes_edits_even_when_revisions_are_set() {
    let mut frame = Frame {
        revision: 7,
        morale_layout_revision: 1,
        dorms: vec![room("dormitory_1", "dormitory", &["余", "芬"])],
        morale: ids(&["余", "芬"]).into_iter().map(|id| (id, 24.)).collect(),
        ..Default::default()
    };
    let w = crate::World::default();
    frame.global = build(&frame);
    let mut recovery = crate::dorm::Recovery::default();
    let before = recovery.rates(&w, &frame);
    frame.global.present_operators = ids(&["余", "夕"]);
    let after = recovery.rates(&w, &frame);
    assert!((after[id("芬")] - before[id("芬")] - 0.06).abs() < 1e-12);
    frame.global.present_operators = ids(&["桑葚", "褐果"]);
    assert_eq!(present_wandering(&frame, false), 2);
}

#[test]
fn compiled_providers_match_fresh_snapshots_through_work_and_bed_changes() {
    let mut f = Frame {
        revision: 1,
        morale_layout_revision: 1,
        control: ids(&["令", "夕", "重岳", "森蚺"]),
        rooms: vec![
            room("M1", "manufacture", &["迷迭香"]),
            room("M2", "manufacture", &[]),
            room("T1", "trading", &["绮良", "鸿雪", "黑键"]),
            room("T2", "trading", &["乌有"]),
            room("P1", "power", &["承曦格雷伊"]),
            room("P2", "power", &["Lancet-2"]),
        ],
        dorms: vec![room("D1", "dormitory", &[]), room("D2", "dormitory", &[])],
        resources: json!({"extraWorkplaceOperatorIds":ids(&["杜林"])}),
        ..Default::default()
    };
    f.dorms[1].level = 5;
    f.active.extend(f.control.clone());
    for room in &f.rooms {
        f.active.extend(room.operator_ids.clone());
    }
    f.levels.insert("recycle".into(), 1);
    f.levels.insert("office".into(), 3);
    f.facilities.insert("recycle".into(), ids(&["年"]));
    f.active.insert(id("年").to_owned());
    let normal = f.catalog.clone();
    let early: Arc<Catalog> = Catalog::new(&json!({"operatorInventory":[
        {"operator":"令","elitePhase":0,"level":1},
        {"operator":"爱丽丝","elitePhase":0,"level":1},
        {"operator":"鸿雪","elitePhase":0,"level":1},
        {"operator":"绮良","elitePhase":0,"level":1},
        {"operator":"森蚺","elitePhase":0,"level":1}
    ]}))
    .into();
    let compare = |f: &Frame, g: &Global| {
        let fresh = build(f);
        assert_eq!(
            serde_json::to_value(g).unwrap(),
            serde_json::to_value(&fresh).unwrap(),
            "revision {}",
            f.revision
        );
        assert_eq!(g.worldly_fireworks, derive_worldly_fireworks(f, &f.active));
        let active_here = |name: &str, kind: &str| {
            includes(&g.assigned_operators, id(name))
                && f.rooms
                    .iter()
                    .any(|r| r.kind == kind && includes(&r.operator_ids, id(name)))
        };
        assert_eq!(
            g.thought_chain.derived,
            if active_here("迷迭香", "manufacture") {
                g.perception_information.derived
            } else {
                0.
            }
        );
        let from_durins = if active_here("鸿雪", "trading")
            && f.has(id("鸿雪"), "trade_ord_line_durin[010]")
        {
            g.present_operators
                .iter()
                .filter(|id| f.op(id).unwrap().tag("durin"))
                .count()
                .min(4) as f64
        } else {
            0.
        };
        assert_eq!(g.durin_gold_production_lines, from_durins);
    };
    let mut g = Global::default();
    let beds = [
        ids(&["爱丽丝", "塑心", "褐果"]),
        ids(&["爱丽丝", "塑心", "煌"]),
        ids(&["爱丽丝", "塑心", "unknown"]),
        ids(&["塑心", "塑心", "迷迭香", "令"]),
        ids(&["车尔尼", "森西"]),
        ids(&["杜林", "年", "爱丽丝"]),
        ids(&["桃金娘"]),
        Vec::new(),
    ];
    for i in 0..32 {
        f.catalog = if i % 7 < 3 {
            early.clone()
        } else {
            normal.clone()
        };
        if i % 9 == 0 {
            f.morale_layout_revision += 1;
        }
        f.morale
            .insert(LING.into(), if i & 1 == 0 { 12. } else { 12.001 });
        f.morale
            .insert(DUSK.into(), if i & 2 == 0 { 12. } else { 12.001 });
        f.rooms[0].product = if i & 4 == 0 { "gold" } else { "exp" }.into();
        f.rooms[0].operator_ids = if i & 8 == 0 {
            ids(&["迷迭香"])
        } else {
            ids(&["黑键"])
        };
        f.rooms[2].operator_ids = if i & 8 == 0 {
            ids(&["绮良", "鸿雪", "黑键"])
        } else {
            ids(&["绮良", "鸿雪", "迷迭香"])
        };
        f.facilities
            .insert("office".into(), ids(&[["深律", "絮雨", "桑葚"][i % 3]]));
        let training = if i & 1 == 0 {
            ids(&["煌"])
        } else {
            Vec::new()
        };
        f.resources["trainingOperatorIds"] = json!(&training);
        f.facilities.insert("training".into(), training);
        for (name, bit) in [
            ("迷迭香", 1),
            ("令", 2),
            ("鸿雪", 4),
            ("绮良", 8),
            ("Lancet-2", 16),
        ] {
            if i & bit == 0 {
                f.active.insert(id(name).to_owned());
                f.zero.shift_remove(id(name));
            } else {
                f.active.shift_remove(id(name));
                f.zero.insert(id(name).to_owned());
            }
        }
        f.revision += 1;
        g = rebuild_host(&f, g);
        compare(&f, &g);
        for (j, residents) in beds.iter().enumerate() {
            f.dorms[0].operator_ids.clone_from(residents);
            f.dorms[1].operator_ids = if (i + j) % 3 == 0 {
                ids(&["车尔尼", "森西"])
            } else {
                Vec::new()
            };
            f.dormitory_occupant_count = f.dorms.iter().map(|d| d.operator_ids.len() as i32).sum();
            f.revision += 1;
            g = rebuild_dorms(&f, g);
            compare(&f, &g);
        }
    }
}
