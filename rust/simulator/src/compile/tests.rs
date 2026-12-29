use super::*;

fn native() -> Value {
    json!({
        "plan1":{
            "room_1_1":{"name":"制造站","product":"orirock_device","plans":[{"agent":"芬"},{"agent":"红云"}]},
            "room_1_2":{"name":"贸易站","product":"lmd","plans":[{"agent":"令","replacement":["龙舌兰","佩佩","U-Official","香草"]}]},
            "room_1_3":{"name":"发电站","plans":[]},
            "room_2_3":{"name":"发电站","plans":[]},
            "dormitory_1":{"plans":[{"agent":"菲亚梅塔","replacement":["芬"]},{"agent":"Free"},{"agent":"Free"}]}
        }
    })
}

#[test]
fn native_file_migrates_old_settings_and_keeps_unrecognized_data() -> Result<()> {
    let mut doc = native();
    doc["advanced_settings"] = json!({
        "drone_count_limit":"4.0","resting_threshold":0.2,
        "dorm_order":"dormitory_2_4,dormitory_4_low,dormitory_1","reload_room":["room_1_1"]
    });
    doc["plan1"]["new_room"] = json!({"extension":true});
    doc["plan1"]["room_1_1"]["plans"][0]["comment"] = "future".into();
    doc["backup_plans"] = json!([
        {"trigger":"op_data.rescue_needed(1)"},
        {"trigger":"\"op_data.rescue_needed(1)\"","trigger_timing":"BEGINNING"}
    ]);
    let (ws, options, args) = normalize(&doc)?;
    let compat = &ws["compatibility"];
    assert_eq!(compat["retiredBackupPlans"][0], doc["backup_plans"][0]);
    assert_eq!(
        compat["backupPlans"],
        json!([{"trigger":"\"op_data.rescue_needed(1)\""}])
    );
    assert_eq!(
        compat["unrecognizedRooms"]["new_room"],
        doc["plan1"]["new_room"]
    );
    assert_eq!(
        compat["facilityMetadata"]["room_1_1"]["rawProduct"],
        "orirock_device"
    );
    assert_eq!(options["production"]["seed"], 42);
    let compiled = compile(&ws, &args)?;
    let settings = &compiled["assumptions"];
    assert_eq!(settings["droneCountLimit"], 20);
    assert_eq!(settings["restingThreshold"], 0.2);
    let room = array(&compiled["rooms"])
        .iter()
        .find(|r| r["roomId"] == "room_1_1")
        .unwrap();
    assert_eq!(room["level"], 2);
    assert_eq!(room["product"], "fragment");
    assert_eq!(room["slots"][0]["metadata"]["comment"], "future");
    let runtime = runtime_config(&compiled)?;
    assert_eq!(
        runtime["mowerDormOrder"],
        json!([
            "dormitory_2",
            "dormitory_4_low",
            "dormitory_1",
            "dormitory_3",
            "dormitory_4"
        ])
    );
    Ok(())
}

#[test]
fn worker_and_plain_requests_keep_their_own_defaults() -> Result<()> {
    let mut request = json!({"workspace":native(),"options":{"engine":"simulation","baseConfig":{"jayeElite0":true,"productionWeights":{"exp":2}}}});
    let (ws, options, _) = normalize(&request)?;
    assert_eq!(ws["productionWeights"]["exp"], 2);
    assert_eq!(options["productionWeights"]["exp"], 2);
    assert_eq!(options["productionWeights"]["gold"], 0.8);
    assert_eq!(options["schedulingModel"], "mower-alpha");
    assert_eq!(options["warmupHours"], 72);
    assert_eq!(options["sampleHours"], 168);
    assert_eq!(options["jayeElite0"], true);
    assert_eq!(options["production"]["droneTarget"], "gold");
    request["options"]["simulationOptions"] =
        json!({"jayeElite0":false,"recordSegments":false,"sampleHours":10});
    let (_, options, _) = normalize(&request)?;
    assert_eq!(options["jayeElite0"], false);
    assert_eq!(options["recordSegments"], false);
    assert!(options.get("warmupHours").is_none());
    request["options"] = json!({"sampleHours":10});
    let (_, options, _) = normalize(&request)?;
    assert!(options.get("production").is_none());
    assert_eq!(options["productionWeights"]["exp"], 1);
    request["options"]["productionWeights"] = json!({"exp":-1});
    assert_eq!(
        normalize(&request).unwrap_err().to_string(),
        "产出加权系数必须是有限的非负数"
    );
    Ok(())
}

#[test]
fn current_is_resolved_before_charge_validation_and_initial_morale() -> Result<()> {
    let mut doc = native();
    doc["plan1"]["room_1_1"]["plans"][0]["agent"] = "Current".into();
    let (ws, _, _) = normalize(&doc)?;
    let missing = compile(&ws, &json!({}))?;
    assert_eq!(missing["diagnostics"][0]["code"], "CURRENT_STATE_REQUIRED");
    assert_eq!(
        missing["diagnostics"][1]["code"],
        "INVALID_FIAMMETTA_TARGET"
    );
    let id = resolve("芬");
    let schedule = compile(
        &ws,
        &json!({
            "currentOccupants":{"room_1_1":["芬"]},"initialMorale":18,"operatorMorale":{(id):11},
            "fiammettaFool":false,"fiammettaThreshold":0.75,"enableParty":true,"masteryPlanPresent":true,
            "dormOrder":"dormitory_1_2,dormitory_1_1"
        }),
    )?;
    assert!(array(&schedule["diagnostics"]).is_empty());
    assert!(schedule["assumptions"].get("masteryPlanPresent").is_none());
    let config = runtime_config(&schedule)?;
    assert_eq!(config["initialMorale"][id], 11);
    assert_eq!(config["mowerInitialMorale"]["fromUpperLimit"], false);
    assert_eq!(config["fiammetta"]["orderedTargets"], json!([id]));
    assert_eq!(config["fiammetta"]["threshold"].as_f64(), Some(18.));
    assert_eq!(config["mowerServices"]["enableParty"], false);
    assert_eq!(config["beds"][0]["id"], "dormitory_1_2");
    assert_eq!(config["beds"][0]["vip"], true);
    Ok(())
}

#[test]
fn ordered_run_markers_include_all_bindings_but_never_replace_trade_staff() -> Result<()> {
    let (mut ws, _, _) = normalize(&native())?;
    let slot = &mut ws["mainPlan"]["facilities"]["room_1_2"]["slots"][0];
    slot["groupId"] = "first".into();
    slot["groupBindings"] = json!([{"groupId":"second","replacements":["佩佩","但书","可露希尔"]}]);
    let schedule = compile(&ws, &json!({"groupRestingThresholds":{"first":0.9}}))?;
    let config = runtime_config(&schedule)?;
    let markers = ["龙舌兰", "佩佩", "U-Official", "但书", "可露希尔"].map(resolve);
    assert_eq!(
        config["runOrderPolicies"][0]["orderedOperatorIds"],
        json!(markers)
    );
    let position = array(&config["positions"])
        .iter()
        .find(|p| p["primary"] == resolve("令"))
        .unwrap();
    assert_eq!(position["candidates"], json!([resolve("香草")]));
    assert_eq!(position["upperLimit"], 12);
    assert_eq!(position["shiftOffThreshold"], 7);
    assert_eq!(
        config["mowerSourcePlan"]["room_1_2"][0]["groupBindings"][1]["group"],
        "second"
    );
    Ok(())
}

#[test]
fn conflicting_groups_need_a_real_cover_and_enough_beds() -> Result<()> {
    let (mut ws, _, _) = normalize(&native())?;
    let rooms = &mut ws["mainPlan"]["facilities"];
    for slot in rooms["room_1_1"]["slots"].as_array_mut().unwrap() {
        slot["groupId"] = "team".into();
        slot["replacements"] = json!(["香草", "佩佩"]);
    }
    assert_eq!(
        roster_errors(&ws),
        ["team 分组无法排班：替班名单不能覆盖所有成员。"]
    );
    ws["mainPlan"]["facilities"]["room_1_1"]["slots"][1]["replacements"] = json!(["翎羽"]);
    validate(&ws)?;
    ws["mainPlan"]["facilities"]["dormitory_1"]["slots"]
        .as_array_mut()
        .unwrap()
        .pop();
    assert_eq!(
        roster_errors(&ws),
        ["team 分组无法排班：有效宿舍床位不足。"]
    );
    Ok(())
}

#[test]
fn overlays_keep_explicit_false_and_empty_room_and_respect_explicit_levels() -> Result<()> {
    let mut doc = native();
    doc["facility_levels"] = json!({"recycle":1});
    let (mut ws, _, _) = normalize(&doc)?;
    let backup = json!({"free_room":"off","drone_count_limit":4,"drone_room":"","refresh_trading":"龙舌兰(2)","removed_operators":{"refresh_trading":"芬"}});
    assert_eq!(
        backup_settings(&backup, &ws)?,
        json!({"freeRoom":false,"droneCountLimit":20,"droneRoom":null})
    );
    let mut base = json!({"refresh_trading":["芬(1)"]});
    merge_backup_config(&mut base, &backup)?;
    assert_eq!(base["refresh_trading"], json!(["龙舌兰(2)"]));
    assert!(prepare_backup_room(&mut ws, "recycle", 2).is_err());
    ws["compatibility"]["backupPlans"] =
        json!([{"trigger":false,"plan":{"train":{"plans":[{"agent":"Current"}]}}}]);
    validate(&ws)?;
    ws["compatibility"]["backupPlans"][0]["trigger"] = true.into();
    assert_eq!(
        validate(&ws).unwrap_err().to_string(),
        "副表 1：副表新增岗位不能使用 Current：train"
    );
    Ok(())
}

#[test]
fn native_plan_keys_and_extensions_do_not_select_the_worker_path() -> Result<()> {
    let doc = json!({"default":"mainPlan","mainPlan":native()["plan1"],"workspace":{"extension":"saved"}});
    let (ws, options, _) = normalize(&doc)?;
    assert_eq!(ws["compatibility"]["defaultPlanKey"], "mainPlan");
    assert_eq!(
        ws["compatibility"]["unrecognizedFields"]["workspace"],
        doc["workspace"]
    );
    assert_eq!(options["production"]["seed"], 42);
    Ok(())
}
