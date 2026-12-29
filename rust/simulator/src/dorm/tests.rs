use super::*;
use crate::catalog::{Catalog, all, resolve_operator_char_id as id};
use crate::mower::data::{Data, Op};
use serde_json::json;
use std::sync::Arc;

fn ids(names: &[&str]) -> Vec<String> {
    names.iter().map(|name| id(name).to_owned()).collect()
}

fn dorm(names: &[&str]) -> (World, Frame, Recovery) {
    let f = Frame {
        morale: names
            .iter()
            .map(|name| (id(name).to_owned(), 24.))
            .collect(),
        dorms: vec![Room {
            id: "dormitory_1".into(),
            kind: "dormitory".into(),
            level: 5,
            operator_ids: ids(names),
            ..Room::default()
        }],
        ..Frame::default()
    };
    let w = World::new(
        json!({"assumptions":{"dormAtmosphere":0,"defaultsApplied":["dormAtmosphere"]}}),
        json!({"positions":[],"beds":[]}),
        json!({}),
        f.catalog.clone(),
    )
    .unwrap();
    (w, f, Recovery::default())
}

fn check(rates: &Map<f64>, name: &str, expected: f64) {
    let value = rates[id(name)];
    assert!(
        (value - expected).abs() < 1e-12,
        "{name}: {value} != {expected}"
    );
}

#[test]
fn all_catalog_recovery_stages_are_recognized() {
    for op in all().values() {
        for skill in op
            .skill_slots
            .iter()
            .flatten()
            .filter(|s| s.room_type == "DORMITORY" || s.room_type == "CONTROL")
        {
            let selected = op.at_stage(skill.unlock_phase, skill.unlock_level).unwrap();
            assert!(selected.dorm.warnings.is_empty(), "{}", op.name);
            assert!(selected.dorm.control_warnings.is_empty(), "{}", op.name);
        }
    }
}

#[test]
fn atmosphere_provenance_and_conservative_forecast() {
    let (mut w, mut f, mut r) = dorm(&["杜林", "斯卡蒂", "菲亚梅塔", "芬"]);
    f.dorms[0].level = 2;
    let rates = r.rates(&w, &f);
    check(&rates, "芬", 2.75);
    check(&rates, "杜林", 2.65);
    check(&rates, "斯卡蒂", 3.75);
    check(&rates, "菲亚梅塔", 2.0);
    w.schedule["assumptions"]["defaultsApplied"] = json!([]);
    check(&r.rates(&w, &f), "芬", 1.95);
    w.options["atmosphereByRoom"] = json!({"dormitory_1":1000});
    let forecast = r.forecast(&w, &f);
    check(&forecast, "杜林", 2.0);
    check(&forecast, "斯卡蒂", 2.1);
    check(&forecast, "菲亚梅塔", 2.0);
    check(&r.rates(&w, &f), "芬", 2.35);
    w.options["atmosphereByRoom"]["dormitory_1"] = json!(5000);
    check(&r.rates(&w, &f), "芬", 2.75);
    f.dorms[0].level = 0;
    check(&r.rates(&w, &f), "芬", 0.0);
    assert!(r.unquantified.contains("dormitory_1: 宿舍等级缺失"));
    assert!(r.forecast(&w, &f).is_empty());
}

#[test]
fn named_and_tagged_recipients_and_room_effects() {
    for (provider, recipient, rate) in [
        ("黑", "锡兰", 5.0),
        ("特米米", "嘉维尔", 5.0),
        ("深靛", "蓝毒", 5.0),
        ("新约能天使", "送葬人", 5.0),
        ("新约能天使", "能天使", 4.55),
        ("寒檀", "远山", 5.0),
        ("罗德岛隐秘队", "麒麟R夜刀", 5.0),
        ("罗德岛隐秘队", "焰狐龙梓兰", 5.0),
        ("罗德岛隐秘队", "芬", 4.55),
        ("森西", "莱欧斯", 4.3),
        ("森西", "芬", 4.15),
    ] {
        let (w, mut f, mut r) = dorm(&[provider, recipient]);
        f.morale.insert(id(recipient).into(), 0.0);
        check(&r.rates(&w, &f), recipient, rate);
    }
    let (w, f, mut r) = dorm(&["摩根", "推进之王", "芬", "芳汀"]);
    let rates = r.rates(&w, &f);
    check(&rates, "摩根", 4.5);
    check(&rates, "芬", 4.2);
    check(&rates, "芳汀", 5.05);
}

#[test]
fn single_eligibility_uses_active_skill_and_counts_only_unfinished_recipients() {
    let (mut w, mut f, mut r) = dorm(&["闪灵", "深靛", "芬", "菲亚梅塔"]);
    f.morale.insert(id("闪灵").into(), 0.0);
    f.morale.insert(id("深靛").into(), 1.0);
    f.morale.insert(id("菲亚梅塔").into(), 1.0);
    let first = r.rates(&w, &f);
    check(&first, "闪灵", 4.55);
    check(&first, "深靛", 4.75);
    f.morale.insert(id("芬").into(), 15.0);
    let second = r.rates(&w, &f);
    check(&second, "闪灵", 4.0);
    check(&second, "深靛", 4.0);
    check(&second, "芬", 4.75);
    for invalid in ["深靛", "菲亚梅塔", "黑键", "闪灵"] {
        w.options["recoveryTargetByProvider"] = json!({(id("闪灵")):id(invalid)});
        check(&r.rates(&w, &f), "芬", 4.55);
    }
    f.dorms[0].operator_ids = ids(&["闪灵", "蜜莓", "芬"]);
    w.options["recoveryTargetByProvider"] = json!({(id("闪灵")):id("蜜莓")});
    f.morale.insert(id("蜜莓").into(), 8.0);
    check(&r.rates(&w, &f), "蜜莓", 4.0);
    f.catalog = Arc::new(Catalog::new(&json!({"operatorInventory":[
        {"operator":"蜜莓","elitePhase":0,"level":1}
    ]})));
    check(&r.rates(&w, &f), "蜜莓", 4.75);
}

#[test]
fn selection_survives_crossings_until_full_or_provider_departure() {
    let (w, mut f, mut r) = dorm(&["闪灵", "芬", "香草"]);
    f.morale.insert(id("芬").into(), 5.0);
    f.morale.insert(id("香草").into(), 5.0);
    check(&r.rates(&w, &f), "芬", 4.75);
    f.morale.insert(id("芬").into(), 18.0);
    check(&r.forecast(&w, &f), "芬", 4.0);
    check(&r.rates(&w, &f), "芬", 4.75);
    f.morale.insert(id("芬").into(), 24.0 - EPS);
    check(&r.rates(&w, &f), "香草", 4.75);
    f.morale.insert(id("芬").into(), 3.0);
    check(&r.rates(&w, &f), "香草", 4.75);
    f.dorms[0].operator_ids.remove(0);
    check(&r.rates(&w, &f), "闪灵", 0.0);
    f.dorms[0].operator_ids.insert(0, id("闪灵").into());
    check(&r.rates(&w, &f), "芬", 4.75);
}

#[test]
fn mower_confirmation_and_round_trip_invalidation() {
    let (mut w, mut f, mut r) = dorm(&["闪灵", "芬", "香草"]);
    let mut data = Data::default();
    for (index, name) in f.dorms[0].operator_ids.iter().enumerate() {
        let mut op = Op::new(name);
        op.set_position("dormitory_1", index as i32);
        op.single_recovery_manager = index == 0;
        data.operators.insert(name.clone(), op);
    }
    let version = data.operators[id("闪灵")].dorm_position_version;
    let fang = &mut data.operators[id("芬")];
    fang.dorm_recovery_room = "dormitory_1".into();
    fang.dorm_recovery_index = 1;
    fang.dorm_recovery_fixed = vec![(id("闪灵").into(), 0, version)];
    assert!(w.recovery_order.sync(&data));
    assert!(!w.recovery_order.sync(&data));
    data.operators.swap_indices(1, 2);
    assert!(!w.recovery_order.sync(&data));
    f.morale.insert(id("芬").into(), 15.0);
    f.morale.insert(id("香草").into(), 5.0);
    check(&r.rates(&w, &f), "芬", 4.75);
    w.options["recoveryTargetByProvider"] = json!({(id("闪灵")):id("香草")});
    check(&r.rates(&w, &f), "香草", 4.75);
    w.options = json!({});
    let manager = &mut data.operators[id("闪灵")];
    manager.set_current_index(-1);
    manager.set_current_index(0);
    let prior = w.clone();
    assert!(w.recovery_order.sync_op(&data, id("闪灵")));
    assert!(!w.recovery_order.sync_op(&data, id("闪灵")));
    assert!(!w.recovery_order.sync(&data));
    check(&r.rates(&prior, &f), "芬", 4.75);
    check(&r.rates(&w, &f), "香草", 4.75);
    f.morale.insert(id("芬").into(), 3.0);
    for (name, index, selected) in [("芬", 1, "香草"), ("香草", 2, "芬")] {
        let op = &mut data.operators[id(name)];
        op.set_current_index(-1);
        op.set_current_index(index);
        assert!(w.recovery_order.sync_op(&data, id(name)));
        assert!(!w.recovery_order.sync(&data));
        check(&r.rates(&w, &f), selected, 4.75);
    }
    let version = data.operators[id("闪灵")].dorm_position_version;
    let vanilla = &mut data.operators[id("香草")];
    vanilla.dorm_recovery_room = "dormitory_1".into();
    vanilla.dorm_recovery_index = 2;
    vanilla.dorm_recovery_fixed = vec![(id("闪灵").into(), 0, version)];
    assert!(w.recovery_order.sync_op(&data, id("香草")));
    check(&r.rates(&w, &f), "香草", 4.75);
    data.operators[id("香草")].clear_dorm_recovery();
    assert!(w.recovery_order.sync_op(&data, id("香草")));
    assert!(!w.recovery_order.sync(&data));
    check(&r.rates(&w, &f), "芬", 4.75);
}

#[test]
fn observation_between_rate_evaluations_invalidates_the_recorded_bed() {
    // Physical arrival precedes the two observations. Their order can reverse
    // by the next rate boundary, even though neither resident is full.
    let (mut w, mut f, mut r) = dorm(&["闪灵", "琴柳", "红云", "酒神"]);
    let mut data = Data::default();
    for (index, name) in f.dorms[0].operator_ids.iter().enumerate() {
        let mut op = Op::new(name);
        if index < 2 {
            op.set_position("dormitory_1", index as i32);
        }
        data.operators.insert(name.clone(), op);
        assert!(w.recovery_order.sync_op(&data, name));
    }
    assert!(!w.recovery_order.sync(&data));
    f.morale.insert(id("琴柳").into(), 18.77);
    f.morale.insert(id("红云").into(), 23.224);
    f.morale.insert(id("酒神").into(), 23.225);
    f.dorm_revisions = vec![1];
    f.morale_layout_revision = 1;
    let mut rates = Map::default();
    r.update_rates(&w, &f, &mut rates);
    check(&rates, "红云", 4.75);
    check(&rates, "酒神", 4.0);
    for (name, slot) in [("红云", 2), ("酒神", 3)] {
        data.operators[id(name)].set_position("dormitory_1", slot);
        assert!(w.recovery_order.sync_op(&data, id(name)));
    }
    assert!(!w.recovery_order.sync(&data));
    f.morale.insert(id("红云").into(), 23.249708430111333);
    f.morale.insert(id("酒神").into(), 23.245786629224597);
    r.update_rates(&w, &f, &mut rates);
    check(&rates, "红云", 4.0);
    check(&rates, "酒神", 4.75);
    let version = data.operators[id("闪灵")].dorm_position_version;
    let target = &mut data.operators[id("红云")];
    target.dorm_recovery_index = 2;
    target.dorm_recovery_room = "dormitory_1".to_string();
    target.dorm_recovery_fixed = vec![(id("闪灵").into(), 0, version)];
    assert!(w.recovery_order.sync_op(&data, id("红云")));
    r.update_rates(&w, &f, &mut rates);
    check(&rates, "红云", 4.75);
    let manager = &mut data.operators[id("闪灵")];
    manager.set_current_index(-1);
    manager.set_current_index(0);
    assert!(w.recovery_order.sync_op(&data, id("闪灵")));
    r.update_rates(&w, &f, &mut rates);
    check(&rates, "酒神", 4.75);
}

#[test]
fn shared_pool_changes_category_and_excludes_sole_provider() {
    let (w, mut f, mut r) = dorm(&["冰酿", "菲亚梅塔", "杜林", "闪灵", "芬"]);
    f.morale.insert(id("芬").into(), 10.0);
    for (fia, expected) in [(10.0, 5.15), (24.0 - EPS, 5.05)] {
        f.morale.insert(id("菲亚梅塔").into(), fia);
        let rates = r.rates(&w, &f);
        check(&rates, "芬", expected);
        check(&rates, "菲亚梅塔", 2.0);
    }
    f.dorms[0].operator_ids = ids(&["冰酿"]);
    f.morale.insert(id("冰酿").into(), 1.0);
    check(&r.rates(&w, &f), "冰酿", 4.0);
}

#[test]
fn fatigue_stacks_separately_and_observes_both_directional_thresholds() {
    let (w, mut f, mut r) = dorm(&["刺玫", "撷英调香师", "杜林", "芬"]);
    assert_eq!(tired_mask(&f, &f.dorms[0]), 6);
    for (mood, expected) in [(18.0, 4.35), (20.0, 4.35), (20.0 + 2.0 * EPS, 4.25)] {
        f.morale.insert(id("芬").into(), mood);
        check(&r.rates(&w, &f), "芬", expected);
    }
    f.dorms[0].operator_ids.remove(1);
    assert_eq!(tired_mask(&f, &f.dorms[0]), 2);
    for (mood, expected) in [(18.0, 4.35), (18.0 + 2.0 * EPS, 4.25)] {
        f.morale.insert(id("芬").into(), mood);
        check(&r.rates(&w, &f), "芬", expected);
    }
}

#[test]
fn presence_power_and_control_use_different_activity_rules() {
    let (w, mut f, mut r) = dorm(&["纯烬艾雅法拉", "煌", "芬"]);
    f.control = ids(&["电弧", "焰影苇草", "妮芙"]);
    f.global.present_operators = ids(&["纯烬艾雅法拉", "褐果", "桑葚", "蜜莓", "哈洛德", "闪灵"]);
    f.zero = f.global.present_operators.iter().cloned().collect();
    let rates = r.rates(&w, &f);
    check(&rates, "煌", 4.34);
    check(&rates, "芬", 4.29);
    f.zero.insert(id("电弧").to_owned());
    check(&r.rates(&w, &f), "煌", 4.29);
    f.control.clear();
    f.dorms[0].operator_ids = ids(&["余", "芬"]);
    f.global.present_operators = ids(&["余", "夕", "令", "闪灵"]);
    check(&r.rates(&w, &f), "芬", 4.18);
    f.dorms[0].operator_ids = ids(&["流明", "芬"]);
    f.global.effective_power_stations.count = 3.0;
    check(&r.rates(&w, &f), "芬", 4.3);
    f.global.effective_power_stations.count = 1.0;
    check(&r.rates(&w, &f), "芬", 4.2);
}

#[test]
fn cached_rooms_match_full_evaluation_across_transfers_and_mood_bands() {
    let (mut w, mut f, mut cached) = dorm(&["闪灵", "纯烬艾雅法拉", "芬", "香草", "刺玫"]);
    f.dorms.push(Room {
        id: "dormitory_2".into(),
        level: 4,
        operator_ids: ids(&["余", "深靛", "蓝毒", "流明", "响石"]),
        ..Room::default()
    });
    for name in &f.dorms[1].operator_ids {
        f.morale.insert(name.clone(), 24.);
    }
    f.dorm_revisions = vec![1, 1];
    f.morale_layout_revision = 1;
    let mut full = Recovery::default();
    let mut output = Map::default();
    let mut expected = Map::default();
    let mut compare = |w: &World, f: &Frame| {
        full.fill_rates(w, f, &mut expected);
        cached.update_rates(w, f, &mut output);
        assert!(output.iter().eq(expected.iter()));
        cached.update_rates(w, f, &mut output);
        assert_eq!(output, expected);
    };
    for (i, value) in [15., 17.5, 18., 18. + EPS, 20., 23., 24. - EPS, 24.]
        .into_iter()
        .enumerate()
    {
        f.morale[id("芬")] = value;
        f.morale[id("香草")] = 23. - i as f64;
        f.morale[id("蓝毒")] = value;
        compare(&w, &f);
        f.global.present_operators = if i % 2 == 0 {
            ids(&["纯烬艾雅法拉", "蜜莓", "令", "余"])
        } else {
            ids(&["余"])
        };
        compare(&w, &f);
        f.global.effective_power_stations.count = (i % 4) as f64;
        compare(&w, &f);
        f.levels.insert("office".into(), (i % 3) as i32 + 1);
        f.morale.swap_indices(1, 5);
        f.morale_layout_revision += 1;
        w.options["atmosphereByRoom"] = json!({"dormitory_2":i*500});
        compare(&w, &f);
    }
    f.dorms[1].operator_ids.swap(0, 3);
    f.dorm_revisions[1] += 1;
    compare(&w, &f);
    let mut right_slot = f.dorms[1].operator_ids.pop().unwrap();
    std::mem::swap(&mut f.dorms[0].operator_ids[1], &mut right_slot);
    f.dorm_revisions[0] += 1;
    f.dorm_revisions[1] += 1;
    compare(&w, &f);
    f.dorms[1].operator_ids.push(right_slot);
    f.dorm_revisions[1] += 1;
    compare(&w, &f);
    f.dorms[1].operator_ids[1] = id("闪灵").into();
    f.dorm_revisions[1] += 1;
    compare(&w, &f);
    f.dorms[0].operator_ids[0] = id("深靛").into();
    f.dorm_revisions[0] += 1;
    compare(&w, &f);
    f.dorms.pop();
    f.dorm_revisions.pop();
    f.morale_layout_revision += 1;
    compare(&w, &f);
}

#[test]
fn dynamic_effects_and_transfers_keep_last_room_precedence() {
    let (w, mut f, mut r) = dorm(&["芬", "响石"]);
    f.levels.insert("office".to_string(), 3);
    f.global.silent_resonance.effective = 14.99;
    f.morale.insert(id("芬").into(), 1.0);
    for (provider, expected) in [
        ("响石", 4.25),
        ("波卜", 4.21),
        ("隐德来希", 4.3),
        ("塑心", 4.22),
    ] {
        f.dorms[0].operator_ids[1] = id(provider).to_owned();
        check(&r.rates(&w, &f), "芬", expected);
    }
    f.dorms.push(Room {
        id: "dormitory_2".into(),
        level: 1,
        operator_ids: ids(&["香草"]),
        ..Room::default()
    });
    r.rates(&w, &f);
    f.dorms[0].operator_ids[0] = id("香草").into();
    let rates = r.rates(&w, &f);
    check(&rates, "芬", 0.0);
    check(&rates, "香草", 2.0);
    f.dorms[1].operator_ids[0] = id("芬").into();
    let rates = r.rates(&w, &f);
    check(&rates, "芬", 2.0);
    check(&rates, "香草", 4.22);
}
