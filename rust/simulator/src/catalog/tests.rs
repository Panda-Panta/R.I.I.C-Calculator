use super::{resolve_operator_char_id as id, *};
use serde_json::{Value, json};

fn op(name: &str) -> &'static Operator {
    find_operator_by_name(name).unwrap()
}

#[test]
fn every_maximum_stage_reproduces_the_embedded_snapshot() {
    let mut slots = 0;
    let mut versions = 0;
    for op in all().values() {
        let selected = op.at_stage(op.elite_phase, op.level).unwrap();
        assert_eq!(selected.skills.len(), op.skills.len(), "{}", op.name);
        for (actual, expected) in selected.skills.iter().zip(&op.skills) {
            assert_eq!(actual.buff_id, expected.buff_id, "{}", op.name);
            assert_eq!(actual.room_type, expected.room_type);
            assert_eq!(actual.name, expected.name);
            assert_eq!(actual.description, expected.description);
            assert_eq!(actual.skill_icon, expected.skill_icon);
            assert_eq!(actual.unlock_phase, expected.unlock_phase);
            assert_eq!(actual.unlock_level, expected.unlock_level);
        }
        slots += op.skill_slots.len();
        versions += op.skill_slots.iter().map(Vec::len).sum::<usize>();
    }
    assert_eq!((all().len(), slots, versions), (441, 774, 951));
}

#[test]
fn individual_slots_unlock_or_upgrade_at_the_correct_stage() {
    let low = op("杜林").at_stage(0, 29).unwrap();
    assert!(low.has("dorm_rec_all&oneself[000]"));
    assert!(!low.has("dorm_rec_all&oneself[001]"));
    let high = low.at_stage(0, 30).unwrap();
    assert!(high.has("dorm_rec_all&oneself[001]"));
    assert!(!high.has("dorm_rec_all&oneself[000]"));
    assert_eq!(op("Lancet-2").at_stage(0, 29).unwrap().skills.len(), 1);
    assert_eq!(op("Lancet-2").at_stage(0, 30).unwrap().skills.len(), 2);
    assert_eq!(
        op("砾").at_stage(0, 45).unwrap().skills[0].room_type,
        "WORKSHOP"
    );
    assert_eq!(op("砾").at_stage(1, 1).unwrap().skills.len(), 2);
    assert!(op("砾").at_stage(0, 46).is_none());
    assert!(op("芬").at_stage(2, 1).is_none());
}

#[test]
fn owned_ranks_are_scoped_to_one_simulation() {
    let options = json!({"operatorInventory":[
        {"operator": "\u{feff} 但书 ", "elitePhase":0.0, "level":1.0},
        {"operator": id("龙舌兰"), "elitePhase":1, "level":70},
    ]});
    let low = Catalog::new(&options);
    let full = Catalog::new(&json!({}));
    assert!(low.validate(&Value::Null, &options).is_empty());
    assert_eq!(low.idle_ids(), [id("但书"), id("龙舌兰")]);
    assert_eq!(low.phase(id("龙舌兰")), Some(1));
    assert_eq!(low.phase(id("砾")), None);
    assert_eq!(low.get(id("砾")).unwrap().elite_phase, 2);
    assert!(low.has(id("但书"), "trade_ord_law[000]"));
    for (name, kind) in [("但书", "proviso"), ("龙舌兰", "tequila")] {
        assert_eq!(low.run_order_skill_rank(id(name), kind), 1);
        assert_eq!(full.run_order_skill_rank(id(name), kind), 2);
    }
    assert_eq!(full.run_order_skill_rank(id("砾"), "proviso"), 0);
}

#[test]
fn idle_only_admission_checks_resources_once_in_reference_order() {
    let schedule = json!({"rooms":[{"operatorIds":[id("砾")]}]});
    let mut options = json!({"efficiencyResources":{
        "extraWorkplaceOperatorIds":[id("孑"),id("但书")],
        "trainingOperatorIds":[id("孑"),"missing"],
    }});
    let full = Catalog::new(&options);
    assert!(!full.has_inventory());
    assert_eq!(full.idle_ids().len(), all().len());
    assert!(full.validate(&schedule, &options).is_empty());
    options["operatorInventory"] = json!([]);
    let empty = Catalog::new(&options);
    assert!(empty.has_inventory());
    assert!(empty.idle_ids().is_empty());
    assert!(empty.get(id("砾")).is_some());
    let diag = empty.validate(&schedule, &options);
    assert_eq!(diag.len(), 3);
    for (issue, name) in diag.iter().zip(["孑", "但书", "missing"]) {
        assert_eq!(
            issue,
            &json!({"code":"INVENTORY_OPERATOR_NOT_OWNED", "message":format!("{name}：参与排班或联动，但未录入干员库")})
        );
    }
    options["operatorInventory"] = json!([{"operator":"孑","elitePhase":0,"level":1}]);
    assert_eq!(
        Catalog::new(&options).validate(&schedule, &options),
        diag[1..]
    );
}

#[test]
fn invalid_rows_stop_admission_with_original_line_numbers() {
    let options = json!({
        "operatorInventory":[
            {"operator":"Texas", "elitePhase":0,"level":1},
            {"operator":"芬", "elitePhase":0,"level":41},
            {"operator":id("芬"), "elitePhase":0,"level":1},
            {"operator":"砾", "elitePhase":"0","level":1},
            {"operator":"杜林", "elitePhase":0,"level":1.5},
            null
        ],
        "efficiencyResources":{"trainingOperatorIds":[id("孑")]}
    });
    let diag = Catalog::new(&options).validate(&Value::Null, &options);
    let expected = [
        "第 1 行：未知干员",
        "第 2 行：芬：无效精英阶段或等级",
        "第 3 行：芬 重复录入",
        "第 4 行：砾：无效精英阶段或等级",
        "第 5 行：杜林：无效精英阶段或等级",
        "第 6 行：未知干员",
    ];
    assert_eq!(diag.len(), expected.len());
    for (issue, message) in diag.iter().zip(expected) {
        assert_eq!(
            issue,
            &json!({"code":"INVENTORY_INVALID","message":message})
        );
    }
    let malformed = json!({"operatorInventory":null});
    assert_eq!(
        Catalog::new(&malformed).validate(&Value::Null, &malformed),
        [json!({"code":"INVENTORY_INVALID","message":"干员库必须为数组"})]
    );
}

#[test]
fn identifier_aliases_preserve_unknowns_and_placeholders() {
    assert_eq!(id("tExAs"), "char_102_texas");
    assert_eq!(get_operator_name("char_102_texas"), "德克萨斯");
    assert_eq!(get_operator_name("current"), "Current");
    assert_eq!(get_operator_name("FREE"), "FREE");
    assert_eq!(id(" Texas "), " Texas ");
    assert!(find_operator_by_name("Texas").is_none());
    assert_eq!(restore_operator_mower_name("Texas"), "Texas");
    assert_eq!(restore_operator_mower_name(id("德克萨斯")), "德克萨斯");
}

#[test]
fn identity_uses_tooltip_membership_and_keeps_dimensions_distinct() {
    assert_eq!(op("归溟幽灵鲨").group_id, "abyssal");
    assert!(!op("归溟幽灵鲨").faction("abyssal"));
    assert!(op("幽灵鲨").faction("abyssal"));
    assert!(op("荒芜拉普兰德").identity("nationId", "siracusa"));
    assert!(op("烛煌").identity("groupId", "elite"));
    assert!(!op("烛煌").identity("nationId", "rhodes"));
    assert!(op("初雪").identity("groupId", "karlan"));
    assert!(!op("初雪").identity("groupId", "kjerag"));
    assert!(op("诗怀雅").faction("lgd"));
    assert!(!op("诗怀雅").identity("nationId", "lgd"));
    assert!(op("新约能天使").tag("exusiai"));
    assert!(op("耀骑士临光").tag("knight"));
    assert!(op("GALLUS²").tag("workPlatform"));
    assert!(op("杜林").tag("durin"));
}
