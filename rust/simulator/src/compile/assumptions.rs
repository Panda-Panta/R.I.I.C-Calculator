//! Defaults, Mower alpha settings and policy readers. Mood limits follow
//! PlanConfig at b2d9ac8, list handling follows ab0a4e5 (MIT, Copyright 2021 Nano).
use super::*;

pub(super) fn group_thresholds(value: &Value) -> bool {
    value.is_object()
        && fields(value).all(|(group, ratio)| !group.trim().is_empty() && within(ratio, 0.35, 1.))
}

fn within(val: &Value, min: f64, max: f64) -> bool {
    val.as_f64().is_some_and(|x| (min..=max).contains(&x))
}
fn integer(val: &Value, min: f64, max: f64) -> bool {
    within(val, min, max) && val.as_f64().is_some_and(|x| x.fract() == 0.)
}

pub(super) fn drone_room(room: &Value, workspace: &Value) -> Result<Value> {
    let id = room
        .as_str()
        .ok_or_else(|| anyhow!("无人机房间必须为字符串"))?;
    if id.is_empty() {
        return Ok(Value::Null);
    }
    let facility = &workspace["mainPlan"]["facilities"][id];
    ensure!(
        truthy(&facility["level"]) && matches!(text(&facility["type"]), "manufacture" | "trading"),
        "无人机房间必须是已建造的制造站或贸易站"
    );
    Ok(id.into())
}

pub(super) fn file_drone_limit(value: &Value) -> Result<i64> {
    let limit = match value {
        Value::Bool(v) => Some(if *v { 1. } else { 0. }),
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let s = s.trim();
            let unsigned = s.strip_prefix(['-', '+']).unwrap_or(s);
            let (int, fraction_ok) = unsigned.split_once('.').map_or((unsigned, true), |(v, f)| {
                (v, !f.is_empty() && f.bytes().all(|c| c == b'0'))
            });
            if !int.is_empty() && int.bytes().all(|c| c.is_ascii_digit()) && fraction_ok {
                s.parse::<f64>().ok()
            } else {
                None
            }
        }
        _ => None,
    };
    let limit = limit
        .filter(|n| n.fract() == 0. && n.abs() <= 9_007_199_254_740_991.)
        .ok_or_else(|| anyhow!("高级设置中的无人机使用阈值必须为整数"))?;
    Ok((limit as i64).max(20))
}

fn advanced_settings(workspace: &Value, settings: &mut Value) -> Result<()> {
    let raw = &workspace["compatibility"]["unrecognizedFields"]["advanced_settings"];
    if raw.is_null() {
        return Ok(());
    }
    ensure!(raw.is_object(), "高级设置必须为对象");
    for (source, target) in [
        ("dorm_isolation", "dormIsolation"),
        ("resting_threshold", "restingThreshold"),
        ("group_resting_thresholds", "groupRestingThresholds"),
        ("rescue_threshold", "rescueThreshold"),
        ("free_room", "freeRoom"),
        ("group_rest_in_full_on_mood_gap", "groupRestInFullOnMoodGap"),
        (
            "group_mood_gap_threshold_minutes",
            "groupMoodGapThresholdMinutes",
        ),
        (
            "group_mood_gap_max_extra_wait_hours",
            "groupMoodGapMaxExtraWaitHours",
        ),
        ("group_mood_gap_exclusions", "groupMoodGapExclusions"),
        ("merge_interval", "mergeIntervalMinutes"),
        ("fia_fool", "fiammettaFool"),
        ("fia_threshold", "fiammettaThreshold"),
        ("drone_interval", "droneIntervalHours"),
        ("drone_count_limit", "droneCountLimit"),
    ] {
        if let Some(value) = raw.get(source) {
            settings[target] = value.clone();
        }
    }
    if !raw["drone_room"].is_null() {
        settings["droneRoom"] = drone_room(&raw["drone_room"], workspace)?;
    }
    Ok(())
}

pub fn dorm_order(order: &str) -> Vec<String> {
    let default = &ROOM_IDS[10..14];
    let mut result = Set::default();
    for entry in order.split(',') {
        let room = entry
            .rsplit_once('_')
            .filter(|(room, idx)| {
                default.contains(room) && !idx.is_empty() && idx.bytes().all(|c| c.is_ascii_digit())
            })
            .map_or(entry, |(room, _)| room);
        if default.contains(&room.strip_suffix("_low").unwrap_or(room)) {
            result.insert(room.to_owned());
        }
    }
    result.extend(default.iter().map(|v| (*v).to_owned()));
    result.into_iter().collect()
}

pub(super) fn check_dorm_order(order: &Value, ids: impl Iterator<Item = String>) -> Result<()> {
    let order = order
        .as_str()
        .ok_or_else(|| anyhow!("dorm_order must be a string"))?;
    let configured: Set = order
        .split(',')
        .filter(|v| !v.is_empty())
        .map(String::from)
        .collect();
    if !configured.is_empty() {
        ensure!(
            configured == ids.collect::<Set>(),
            "宿舍优先级和当前宿舍不匹配，请清除优先级自动排序或者自己更正"
        );
    }
    Ok(())
}

pub(super) fn initial_assumptions(
    workspace: &Value,
    options: &Value,
    diagnostics: &mut Vec<Value>,
) -> Result<(Value, Value)> {
    let mut settings = json!({
        "schemaVersion":1,"initialMorale":24,"enableParty":false,"leifengMode":true,
        "droneIntervalHours":3,"droneCountLimit":100,"reloadRooms":[],"maaGapHours":3,
        "restingThreshold":0.65,"rescueThreshold":0.75,"freeRoom":false,"dormOrder":"",
        "groupRestInFullOnMoodGap":true,"groupMoodGapThresholdMinutes":60,
        "groupMoodGapMaxExtraWaitHours":0,"groupMoodGapExclusions":[],"mergeIntervalMinutes":10,
        "enableMastery":true,"fiammettaFool":true,"fiammettaThreshold":0.9,
        "operatorMorale":{},"dormAtmosphere":0,"initialGold":0,"initialFragments":0,"initialDrones":0,
        "collectionIntervalHours":0,"operationDurationHours":0,"horizonHours":2160,"elitePhase":2,
        "currentOccupants":{}
    });
    // defaultsApplied tracks explicit simulation arguments, regardless of native settings.
    let defaults = Value::Array(
        fields(&settings)
            .filter(|(k, _)| options.get(*k).is_none())
            .map(|(k, _)| k.into())
            .collect(),
    );
    advanced_settings(workspace, &mut settings)?;
    for (key, v) in fields(options) {
        if matches!(
            key,
            "masteryPlanPresent" | "mowerMasteryPlanPresent" | "schemaVersion" | "enableParty"
        ) || (v.is_null() && matches!(key, "operatorMorale" | "currentOccupants"))
        {
            continue;
        }
        settings[key] = v.clone();
    }
    validate_assumptions(&mut settings, diagnostics)?;
    Ok((settings, defaults))
}

fn validate_assumptions(a: &mut Value, diagnostics: &mut Vec<Value>) -> Result<()> {
    let mut error = |key: &str, message: &str| {
        diagnostics.push(diagnostic(
            "INVALID_ASSUMPTION",
            "error",
            &format!("assumptions.{key}"),
            message,
        ));
    };
    if let Some(groups) = a.get_mut("dormIsolation") {
        if groups.is_array()
            && array(groups).iter().all(|group| {
                group.is_array()
                    && array(group).iter().all(|op| {
                        op.as_str()
                            .is_some_and(|id| all().contains_key(resolve(id)))
                    })
            })
        {
            *groups = Value::Array(
                array(groups)
                    .iter()
                    .map(|g| {
                        json!(
                            array(g)
                                .iter()
                                .map(|op| resolve(text(op)).to_owned())
                                .collect::<Set>()
                        )
                    })
                    .collect(),
            );
        } else {
            error("dormIsolation", "宿舍隔离必须为已知干员名单的分组列表");
        }
    }
    for (key, msg) in [
        (
            "majorMaintenanceStartHours",
            "Maintenance start must be a nonnegative finite hour offset",
        ),
        (
            "majorMaintenanceDurationHours",
            "Maintenance duration must be nonnegative and finite",
        ),
    ] {
        if a.get(key).is_some_and(|x| !within(x, 0., f64::MAX)) {
            error(key, msg);
        }
    }
    if a.get("runOrderSimulationMode")
        .is_some_and(|x| x != "ideal")
    {
        error(
            "runOrderSimulationMode",
            "Invalid simulation run-order mode",
        );
    }
    for key in ["enableMastery", "enableParty", "leifengMode"] {
        if !a[key].is_boolean() {
            error(key, "Native scheduling switch must be boolean");
        }
    }
    for key in ["droneIntervalHours", "maaGapHours"] {
        if !within(&a[key], 0., f64::MAX) {
            error(
                key,
                "Native service interval must be nonnegative and finite",
            );
        }
    }
    if !integer(&a["droneCountLimit"], 0., f64::MAX) {
        error(
            "droneCountLimit",
            "Native drone reserve must be a nonnegative integer",
        );
    }
    let reload = &a["reloadRooms"];
    if !reload.is_null() && (!reload.is_array() || array(reload).iter().any(|r| !r.is_string())) {
        error(
            "reloadRooms",
            "Native reload room list must be null or an array",
        );
    }
    if !integer(&a["groupMoodGapThresholdMinutes"], 1., 1440.) {
        error(
            "groupMoodGapThresholdMinutes",
            "恢复时间差阈值必须为 1–1440 分钟的整数",
        );
    }
    if !a["groupRestInFullOnMoodGap"].is_boolean() {
        error(
            "groupRestInFullOnMoodGap",
            "group_rest_in_full_on_mood_gap must be boolean",
        );
    }
    if !within(&a["groupMoodGapMaxExtraWaitHours"], 0., 24.) {
        error(
            "groupMoodGapMaxExtraWaitHours",
            "group_mood_gap_max_extra_wait_hours must be within 0..24",
        );
    }
    let exclusions = &a["groupMoodGapExclusions"];
    if !exclusions.is_array() || array(exclusions).iter().any(|s| text(s).trim().is_empty()) {
        error("groupMoodGapExclusions", "延后回班排除组必须为非空组名列表");
    } else {
        a["groupMoodGapExclusions"] = json!(
            array(exclusions)
                .iter()
                .map(|s| text(s).to_owned())
                .collect::<Set>()
        );
    }
    if !a["mergeIntervalMinutes"].is_number() {
        error("mergeIntervalMinutes", "merge_interval must be finite");
    }
    if !a["freeRoom"].is_boolean() {
        error("freeRoom", "free_room must be boolean");
    }
    if !within(&a["restingThreshold"], 0., 1.) {
        error("restingThreshold", "Resting threshold must be within 0..1");
    }
    if a.get("groupRestingThresholds")
        .is_some_and(|v| !group_thresholds(v))
    {
        error(
            "groupRestingThresholds",
            "绑组心情阈值必须为非空绑组名到 0.35–1 的有限数映射",
        );
    }
    if !within(&a["initialMorale"], 0., 24.) {
        error("initialMorale", "初始心情必须为 0–24 的有限数");
    }
    if !a["horizonHours"].as_f64().is_some_and(|v| v > 0.) {
        error("horizonHours", "模拟时长必须为正有限数");
    }
    if !within(&a["initialGold"], 0., f64::MAX) {
        error("initialGold", "初始赤金不能为负数");
    }
    for (id, v) in fields(&a["operatorMorale"]) {
        if !within(v, 0., 24.) {
            error(
                &format!("operatorMorale.{id}"),
                "干员心情必须为 0–24 的有限数",
            );
        }
    }
    if !a["idleOperators"].is_null() {
        let idle = a["idleOperators"]
            .as_array()
            .ok_or_else(|| anyhow!("assumptions.idleOperators.map is not a function"))?;
        let ids = idle
            .iter()
            .map(|v| resolve(text(v)).to_owned())
            .collect::<Set>();
        if ids.iter().any(|id| !all().contains_key(id)) {
            error("idleOperators", "Unknown idle operator");
        }
        a["idleOperators"] = json!(ids);
    }
    for key in ["rescueThreshold", "fiammettaThreshold"] {
        if !within(&a[key], 0., 1.) {
            error(key, "Threshold must be within 0..1");
        }
    }
    Ok(())
}

pub fn operator_list(
    field: &str,
    value: &Value,
    mut resolve: impl FnMut(&str) -> Result<String>,
) -> Result<Vec<String>> {
    let mut read = |entry: &str| -> Result<String> {
        let entry = entry.trim();
        if field == "refresh_trading"
            && let Some(i) = entry.find('(')
        {
            let id = resolve(entry[..i].trim())?;
            return Ok(format!("{}{}", name(&id), &entry[i..]));
        }
        resolve(entry)
    };
    match value {
        Value::Null => Ok(vec![]),
        Value::String(s) => s
            .split([',', '，'])
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(read)
            .collect(),
        Value::Array(a) => a
            .iter()
            .map(|v| read(v.as_str().ok_or_else(|| anyhow!("策略格式错误 {field}"))?))
            .collect(),
        _ => bail!("策略格式错误 {field}"),
    }
}

pub(super) fn policies(conf: &Value, diagnostics: &mut Vec<Value>) -> Value {
    let mut policy = conf.clone();
    for &field in LIST_FIELDS {
        match operator_list(field, &conf[field], resolved) {
            Ok(names) => policy[field] = json!(names),
            Err(e) => diagnostics.push(diagnostic(
                "INVALID_POLICY",
                "error",
                &format!("mainPlan.conf.{field}"),
                &e.to_string(),
            )),
        }
    }
    if let Err(e) = read_mood_limits(conf, |input| {
        let id = resolve(input);
        ensure!(
            all().contains_key(id),
            "Unknown mood-limit operator: {input}"
        );
        Ok(id.to_owned())
    }) {
        diagnostics.push(diagnostic(
            "INVALID_MOOD_LIMITS",
            "error",
            "mainPlan.conf",
            &e.to_string(),
        ));
    }
    for (key, _) in fields(conf) {
        if !LIST_FIELDS.contains(&key)
            && !matches!(
                key,
                "ling_xi"
                    | "mood_limits"
                    | "operator_mood_limits"
                    | "dorm_order"
                    | "dorm_order_override"
            )
        {
            diagnostics.push(diagnostic(
                "UNKNOWN_POLICY",
                "warning",
                &format!("mainPlan.conf.{key}"),
                &format!("保留但不执行未知策略 {key}"),
            ));
        }
    }
    policy
}
