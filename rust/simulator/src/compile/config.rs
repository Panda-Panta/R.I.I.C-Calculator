//! Convert compiled slots to runtime positions and preserve the native plan.
//! Mower alpha init_mood_limit at b2d9ac8 (MIT, Copyright 2021 Nano).
use super::*;

fn includes(list: &Value, needle: &str) -> bool {
    array(list).iter().any(|item| item == needle)
}

fn position(room: &Value, slot: &Value, rules: &Value) -> Value {
    let kind = text(&room["type"]);
    let id = text(&room["roomId"]);
    let primary = text(&slot["primaryOperatorId"]);
    let keeper = slot["role"] == "dorm-keeper";
    let group = text(&slot["groupId"]);
    let mut candidates = vec![];
    if !keeper && slot["role"] != "fiammetta" {
        candidates.extend(
            array(&slot["orderedCandidates"])
                .iter()
                .map(text)
                .filter(|op| {
                    !matches!(name(op), "但书" | "龙舌兰")
                        && !(kind == "trading" && runner(op, true))
                }),
        );
    }
    let mut p = json!({"id":format!("{}_{}",id,slot["slotIndex"]),"roomId":id,"primary":primary,"candidates":candidates});
    if !group.trim().is_empty() {
        p["group"] = group.trim().into();
    }
    p["dormitory"] = (kind == "dormitory").into();
    let passive = matches!(id, "factory" | "train") && group.is_empty();
    if keeper || includes(&rules["workaholic"], primary) || passive {
        p["permanent"] = true.into();
    }
    if includes(&rules["exhaust_require"], primary) {
        p["exhaustRequired"] = true.into();
    }
    if includes(&rules["rest_in_full"], primary) {
        p["restToFull"] = true.into();
    }
    p["restingPriority"] = if includes(&rules["resting_priority"], primary) {
        "low"
    } else {
        "high"
    }
    .into();
    p["lowerLimit"] = 0.into();
    p["upperLimit"] = 24.into();
    p
}

fn named(positions: &[Value], name: &str) -> Option<usize> {
    let id = resolve(name);
    positions.iter().position(|p| p["primary"] == id)
}

fn mood_limits(positions: &mut [Value], mode: f64, slots: &[&Value]) -> Option<Value> {
    let mut rest_limits = None;
    if mode == 1. || mode == 2. {
        let (low, high) = if mode == 1. {
            ("令", "夕")
        } else {
            ("夕", "令")
        };
        let mut groups = Set::default();
        if let Some(i) = named(positions, low) {
            positions[i]["upperLimit"] = 12.into();
            positions[i]["restMoodLimit"] = true.into();
            if let Some(group) = positions[i]["group"].as_str() {
                groups.insert(group.to_owned());
            }
        }
        if let Some(i) = named(positions, high) {
            positions[i]["lowerLimit"] = 12.into();
            if let Some(group) = positions[i]["group"].as_str() {
                groups.insert(group.to_owned());
            }
        }
        for p in positions.iter_mut() {
            if groups.contains(text(&p["group"]))
                && !matches!(name(text(&p["primary"])), "令" | "夕")
            {
                p["lowerLimit"] = 12.into();
            }
        }
        let limited = resolve(low);
        if slots.iter().any(|s| {
            s["primaryOperatorId"] == limited || includes(&s["orderedCandidates"], limited)
        }) {
            rest_limits = Some(json!({(limited):12}));
        }
    }
    if let Some(i) = named(positions, "铅踝") {
        let paired = named(positions, "红云")
            .is_some_and(|other| positions[i]["roomId"] == positions[other]["roomId"]);
        positions[i]["lowerLimit"] = if paired { 8 } else { 20 }.into();
        positions[i]["upperLimit"] = if paired { 12 } else { 24 }.into();
    }
    rest_limits
}

fn thresholds(positions: &mut [Value], settings: &Value, slots: &[&Value]) {
    let global = settings["restingThreshold"].as_f64().unwrap_or(0.65);
    let groups = &settings["groupRestingThresholds"];
    let shared: Set = if groups.is_object() {
        slots
            .iter()
            .filter(|s| array(&s["groupBindings"]).len() > 1)
            .filter_map(|s| s["primaryOperatorId"].as_str().map(str::to_owned))
            .collect()
    } else {
        Set::default()
    };
    let exhausted: Set = positions
        .iter()
        .filter(|p| p["exhaustRequired"] == true)
        .filter_map(|p| p["group"].as_str().map(str::to_owned))
        .collect();
    for p in positions {
        let group = text(&p["group"]);
        let lower = p["lowerLimit"].as_f64().unwrap_or(0.);
        let upper = p["upperLimit"].as_f64().unwrap_or(24.);
        let ratio = if group.is_empty() || shared.contains(text(&p["primary"])) {
            global
        } else {
            groups[group].as_f64().unwrap_or(global)
        };
        let off = if p["exhaustRequired"] == true {
            lower
        } else if exhausted.contains(group) {
            -1.
        } else {
            ((upper - lower) * ratio + lower).floor()
        };
        p["shiftOffThreshold"] = (off as i64).into();
    }
}

fn recovery_beds(schedule: &Value) -> Result<Value> {
    let mut beds = vec![];
    for pool in array(&schedule["restPools"]) {
        let room = text(&pool["roomId"]);
        for (index, id) in array(&pool["freeSlotIndices"]).iter().enumerate() {
            beds.push(json!({"id":format!("{room}_{id}"),"roomId":room,"vip":index==0}));
        }
    }
    let order = &schedule["assumptions"]["dormOrder"];
    if text(order).split(',').any(|id| !id.is_empty()) {
        assumptions::check_dorm_order(order, beds.iter().map(|bed| text(&bed["id"]).to_owned()))?;
        let names: Set = text(order)
            .split(',')
            .filter(|s| !s.is_empty())
            .map(String::from)
            .collect();
        let count = beds
            .iter()
            .map(|bed| text(&bed["roomId"]).to_owned())
            .collect::<Set>()
            .len();
        beds.sort_by_key(|bed| names.get_index_of(text(&bed["id"])));
        for (i, bed) in beds.iter_mut().enumerate() {
            bed["vip"] = (i < count).into();
        }
    }
    Ok(Value::Array(beds))
}

fn initial_morale(schedule: &Value, positions: &[Value]) -> Value {
    let settings = &schedule["assumptions"];
    let mut result = json!({});
    for (id, state) in fields(&schedule["operators"]) {
        result[id] = state["morale"].clone();
    }
    let names = positions
        .iter()
        .flat_map(|p| array(&p["candidates"]))
        .chain(
            array(&schedule["runOrderPolicies"])
                .iter()
                .flat_map(|p| array(&p["orderedOperatorIds"])),
        )
        .chain(
            array(&schedule["fiammettaPolicies"])
                .iter()
                .flat_map(|p| array(&p["orderedTargets"])),
        )
        .chain(array(&settings["idleOperators"]));
    for id in names.map(text) {
        if result[id].is_null() {
            result[id] = settings["initialMorale"].clone();
        }
    }
    extend(&mut result, &settings["operatorMorale"]);
    result
}

fn source_slot(slot: &Value) -> Value {
    let agent =
        slot["primaryOperatorId"]
            .as_str()
            .unwrap_or(if slot["occupant"]["kind"] == "free" {
                "Free"
            } else {
                "Current"
            });
    let mut result = json!({"agent":agent,"group":text(&slot["groupId"]),"replacement":slot["orderedCandidates"]});
    copy_if_present(&mut result, slot, "groupBindings");
    result
}

fn source_rules(rules: &Value, mode: f64) -> (Value, Set) {
    let source_list = |key: &str| -> Vec<String> {
        if let Some(raw) = rules[key].as_str() {
            return raw
                .split(',')
                .filter(|s| !s.is_empty())
                .map(|s| resolve(s).to_owned())
                .collect();
        }
        array(&rules[key])
            .iter()
            .map(text)
            .filter(|s| !s.is_empty())
            .map(|s| resolve(s).to_owned())
            .collect()
    };
    let workaholic = source_list("workaholic");
    let free = source_list("free_blacklist")
        .into_iter()
        .chain(workaholic.iter().cloned())
        .collect::<Set>();
    let source = json!({
        "workaholic":workaholic,"exhaustRequire":source_list("exhaust_require"),
        "restInFull":source_list("rest_in_full"),"lowPriority":source_list("resting_priority"),
        "refreshDrained":source_list("refresh_drained"),"refreshTrading":source_list("refresh_trading"),
        "lingMode":mode,"standby":source_list("resting_standby"),
        "priorityReplacement":source_list("resting_priority_replacement"),
        "freeRoomExclusions":source_list("free_room_exclusions")
    });
    (source, free)
}

fn ling_mode(v: &Value) -> f64 {
    match v {
        Value::Null => 1.,
        Value::String(s) if s.trim().is_empty() => 0.,
        Value::String(s) => s.trim().parse().unwrap_or(f64::NAN),
        Value::Bool(v) => {
            if *v {
                1.
            } else {
                0.
            }
        }
        _ => v.as_f64().unwrap_or(f64::NAN),
    }
}

pub fn runtime_config(schedule: &Value) -> Result<Value> {
    let a = &schedule["assumptions"];
    let rules = &schedule["policies"];
    let raw = &schedule["rawConf"];
    let rooms = array(&schedule["rooms"]);
    let mode = ling_mode(&rules["ling_xi"]);
    let mut positions = vec![];
    let mut plan = json!({});
    let mut all_slots = vec![];
    for room in rooms {
        let slots = array(&room["slots"]);
        all_slots.extend(slots.iter());
        if matches!(text(&room["type"]), "gaming" | "") {
            continue;
        }
        for slot in slots {
            if truthy(&slot["primaryOperatorId"]) {
                positions.push(position(room, slot, rules));
            }
        }
        // Empty holes before the final staffed/Free slot become Current. Trailing
        // empty slots are omitted from Mower's native source plan.
        if let Some(last) = slots
            .iter()
            .rposition(|s| truthy(&s["primaryOperatorId"]) || s["occupant"]["kind"] == "free")
        {
            plan[text(&room["roomId"])] =
                Value::Array(slots[..=last].iter().map(source_slot).collect());
        }
    }
    let rest_limits = mood_limits(&mut positions, mode, &all_slots);
    thresholds(&mut positions, a, &all_slots);
    let mut result = json!({});
    if let Some(groups) = a.get("dormIsolation") {
        result["mowerDormIsolation"] = groups.clone();
    }
    let order = if truthy(&a["dormOrder"]) {
        &a["dormOrder"]
    } else {
        &raw["dorm_order"]
    };
    result["mowerDormOrder"] = json!(dorm_order(text(order)));
    for key in [
        "majorMaintenanceStartHours",
        "majorMaintenanceDurationHours",
    ] {
        copy_if_present(&mut result, a, key);
    }
    let limits = read_mood_limits(raw, resolved)?;
    if !limits.is_null() {
        result["mowerMoodLimits"] = limits;
    }
    result["mowerDroneRoom"] = a["droneRoom"].clone();
    result["mowerRunOrderEnabled"] = (a["idealRunOrderWakeOnly"] != false).into();
    result["mowerServices"] = json!({
        "enableParty":false,"leifengMode":a["leifengMode"].as_bool().unwrap_or(true),
        "droneIntervalHours":a["droneIntervalHours"],"reloadRooms":a["reloadRooms"],"maaGapHours":a["maaGapHours"]
    });
    result["mowerDeviceTiming"] = json!({"roomReturnMicros":500_000});
    result["mowerTaskScheduling"] =
        json!({"configuredDelayMinutes":3,"enableMastery":a["enableMastery"]});
    result["mowerDroneCountLimit"] = a["droneCountLimit"].clone();
    if rooms.iter().any(|r| r["type"] == "recycle") {
        result["mowerRecycleBuilt"] = true.into();
    }
    result["mowerRunLoopClock"] =
        json!({"minimumClockStepMicros":1,"notificationSleepMicros":1_000_000});
    result["mowerSourcePlan"] = plan;
    let (source, free) = source_rules(rules, mode);
    result["mowerSourceRules"] = source;
    copy_if_present(&mut result, a, "idleOperators");
    result["freeBlacklist"] = json!(free);
    let mut policy = json!({});
    for key in [
        "groupRestInFullOnMoodGap",
        "groupMoodGapThresholdMinutes",
        "groupMoodGapMaxExtraWaitHours",
        "groupMoodGapExclusions",
        "mergeIntervalMinutes",
    ] {
        copy_if_present(&mut policy, a, key);
    }
    if let Some(limits) = rest_limits {
        policy["restMoodLimits"] = limits;
    }
    for key in [
        "restingThreshold",
        "groupRestingThresholds",
        "freeRoom",
        "rescueThreshold",
    ] {
        copy_if_present(&mut policy, a, key);
    }
    policy["taskBuffers"] = true.into();
    policy["powerPlantCount"] = rooms.iter().filter(|r| r["type"] == "power").count().into();
    policy["opeRestingPriority"] = rules["ope_resting_priority"].clone();
    result["mowerPolicy"] = policy;
    let morale = initial_morale(schedule, &positions);
    result["positions"] = Value::Array(positions);
    result["beds"] = recovery_beds(schedule)?;
    result["initialMorale"] = morale;
    result["mowerInitialMorale"] = json!({
        "fromUpperLimit":includes(&a["defaultsApplied"],"initialMorale"),
        "explicitOperators":fields(&a["operatorMorale"]).map(|(id,_)|id).collect::<Vec<_>>()
    });
    if let Some(fia) = array(&schedule["fiammettaPolicies"]).first() {
        let threshold = if a["fiammettaFool"] == false {
            a["fiammettaThreshold"].as_f64().unwrap_or(0.9)
        } else {
            0.9
        };
        result["fiammetta"] = json!({"operatorId":fia["operatorId"],"orderedTargets":fia["orderedTargets"],
            "threshold":threshold*24.,"fool":a.get("fiammettaFool").filter(|v|!v.is_null()).unwrap_or(&Value::Bool(true))});
    }
    let mut excluded: Set = ["但书", "龙舌兰"]
        .map(|op| resolve(op).to_owned())
        .into_iter()
        .collect();
    for policy in array(&schedule["runOrderPolicies"]) {
        excluded.extend(
            array(&policy["orderedOperatorIds"])
                .iter()
                .map(|id| text(id).to_owned()),
        );
    }
    result["excludedCandidates"] = json!(excluded);
    result["runOrderPolicies"] = schedule["runOrderPolicies"].clone();
    Ok(result)
}
