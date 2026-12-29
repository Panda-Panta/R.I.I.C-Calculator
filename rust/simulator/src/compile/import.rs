//! Native Mower JSON import. Historical alpha migration follows ab0a4e5 (MIT,
//! Copyright 2021 Nano). Unknown fields and retired backups remain in the envelope.
use super::*;
use assumptions::{file_drone_limit, group_thresholds};
use regex::Regex;
use std::sync::LazyLock;

pub fn parse_product(product: &Value) -> Option<&'static str> {
    match text(product) {
        "exp" | "exp3" => Some("exp"),
        "orirock" | "orirock_device" | "fragment" => Some("fragment"),
        "lmd" | "money" => Some("money"),
        "gold" => Some("gold"),
        "orundum" => Some("orundum"),
        _ => None,
    }
}

fn default_facility(id: &str) -> Value {
    let (kind, level, count, product) = match id {
        "room_1_3" | "room_2_3" | "room_3_3" => ("power", 3, 1, None),
        "room_3_1" | "room_3_2" => ("trading", 3, 3, Some("money")),
        "room_2_1" | "room_2_2" => ("manufacture", 3, 3, Some("exp")),
        "room_1_1" | "room_1_2" => ("manufacture", 3, 3, Some("gold")),
        "central" => ("central", 5, 5, None),
        "meeting" | "train" => (id, 3, 2, None),
        "contact" | "factory" => (id, 3, 1, None),
        "recycle" => ("recycle", 0, 0, None),
        id if id.starts_with("dormitory_") => ("dormitory", 5, 5, None),
        _ => ("gaming", 1, 1, None),
    };
    let mut facility = json!({"roomId":id,"type":kind,"level":level});
    if let Some(product) = product {
        facility["product"] = product.into();
    }
    facility["slots"] = Value::Array(vec![
        json!({"occupant":{"kind":"empty"},"groupId":null,"replacements":[]});
        count
    ]);
    facility
}

fn default_workspace() -> Value {
    let mut ws = json!({
        "schemaVersion":8,"name":"默认排班",
        "mainPlan":{"id":"plan1","name":"主力排班","facilities":{},"conf":{
            "ling_xi":1,"exhaust_require":[],"rest_in_full":[],"resting_priority":[],
            "workaholic":[],"refresh_trading":[],"refresh_drained":[],"ope_resting_priority":[]
        }},
        "compatibility":{"defaultPlanKey":"plan1","backupPlans":[],"otherPlans":{},"unrecognizedFields":{}}
    });
    for id in ROOM_IDS {
        ws["mainPlan"]["facilities"][id] = default_facility(id);
    }
    ws
}

/// Retire only a direct op_data.rescue_needed(...) call. Ignore quoted text,
/// comments and incomplete expressions; this never executes the expression.
fn retired_condition(value: &Value) -> bool {
    if value.is_object() {
        return fields(value).any(|(_, v)| retired_condition(v));
    }
    let Some(expr) = value.as_str() else {
        return false;
    };
    if !expr.contains("rescue_needed") {
        return false;
    }
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r##"[rRuUbBfF]{0,2}(?:'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*")|#[^\n]*|[A-Za-z_][A-Za-z_0-9]*|[^\s]"##
    ).expect("Mower trigger token expression")
    });
    let tokens = TOKEN
        .find_iter(expr)
        .map(|s| s.as_str())
        .collect::<Vec<_>>();
    let mut close = vec![];
    for token in &tokens {
        match *token {
            "'" | "\"" => return false,
            "(" => close.push(")"),
            "[" => close.push("]"),
            "{" => close.push("}"),
            ")" | "]" | "}" if close.pop() != Some(*token) => return false,
            _ => {}
        }
    }
    close.is_empty()
        && tokens.windows(4).enumerate().any(|(i, w)| {
            w == ["op_data", ".", "rescue_needed", "("] && (i == 0 || tokens[i - 1] != ".")
        })
}

fn take(value: &mut Value, key: &str) -> Option<Value> {
    value.as_object_mut()?.shift_remove(key)
}

fn migrate(doc: &mut Value, compat: &mut Value) -> Result<()> {
    let mut warnings = vec![];
    let mut retired = vec![];
    if doc["advanced_settings"].is_object() {
        let settings = &mut doc["advanced_settings"];
        if settings["resting_threshold"]
            .as_f64()
            .is_some_and(|n| n < 0.35)
        {
            warnings.push("已保留旧的本地心情阈值，导出到新版 Mower 时最低为 35%".to_owned());
        }
        if let Some(raw) = settings.get("drone_count_limit") {
            let limit = file_drone_limit(raw)?;
            if raw.as_f64() != Some(limit as f64) {
                warnings.push(format!("已按 Mower alpha 迁移无人机使用阈值为 {limit} 架"));
            }
            settings["drone_count_limit"] = limit.into();
        }
        let order = text(&settings["dorm_order"]).to_owned();
        for key in [
            "dorm_order",
            "reload_room",
            "experimental_dorm_logic",
            "refresh_backup_plan_after_mood",
            "workshop_low_priority_rest",
        ] {
            if take(settings, key).is_some() {
                warnings.push(format!(
                    "已按 Mower alpha 迁移退役设置 advanced_settings.{key}"
                ));
            }
        }
        if !order.is_empty() && !truthy(&doc["conf"]["dorm_order"]) {
            if !doc["conf"].is_object() {
                doc["conf"] = json!({});
            }
            doc["conf"]["dorm_order"] = order.into();
        }
    }
    let order = text(&doc["conf"]["dorm_order"]);
    if !order.is_empty() {
        doc["conf"]["dorm_order"] = dorm_order(order).join(",").into();
    }
    if let Some(plans) = doc.get_mut("backup_plans").and_then(Value::as_array_mut) {
        for mut plan in std::mem::take(plans) {
            if retired_condition(&plan["trigger"]) {
                let name = plan["name"].as_str().unwrap_or("未命名");
                warnings.push(format!(
                    "已停用退役救急副表「{name}」；原始内容保留在本地兼容数据中"
                ));
                retired.push(plan);
                continue;
            }
            for key in ["trigger_timing", "exit_trigger_timing"] {
                if take(&mut plan, key).is_some() {
                    warnings.push(format!("已移除副表退役选项 {key}"));
                }
            }
            if plan["conf"].is_object() {
                let conf = &mut plan["conf"];
                let raw = text(&conf["dorm_order"]);
                if !conf["dorm_order_override"].is_null() || !raw.is_empty() {
                    let normalized = if raw.is_empty() {
                        String::new()
                    } else {
                        dorm_order(raw).join(",")
                    };
                    let enabled = if conf["dorm_order_override"].is_null() {
                        !normalized.is_empty() && normalized != ROOM_IDS[10..14].join(",")
                    } else {
                        truthy(&conf["dorm_order_override"])
                    };
                    conf["dorm_order"] = if enabled { normalized } else { String::new() }.into();
                    conf["dorm_order_override"] = enabled.into();
                }
            }
            plans.push(plan);
        }
    }
    if !retired.is_empty() {
        compat["retiredBackupPlans"] = Value::Array(retired);
    }
    if !warnings.is_empty() {
        compat["migrationWarnings"] = json!(warnings);
    }
    Ok(())
}

fn extras(raw: &Value, known: &[&str]) -> Value {
    Value::Object(
        fields(raw)
            .filter(|(k, _)| !known.contains(k))
            .map(|(k, v)| (k.to_owned(), v.clone()))
            .collect(),
    )
}
fn group(raw: &Value) -> Option<&str> {
    raw["group"].as_str().filter(|s| !s.is_empty())
}

fn slot(raw: &Value, room: &str, index: usize) -> Result<Value> {
    ensure!(
        raw.is_object(),
        "Invalid Mower JSON: Slot at index {index} in room \"{room}\" must be an object"
    );
    let agent = text(&raw["agent"]).trim();
    let occupant = match agent.to_ascii_lowercase().as_str() {
        "free" => json!({"kind":"free"}),
        "current" => json!({"kind":"current"}),
        "" => json!({"kind":"empty"}),
        _ => json!({"kind":"operator","operatorId":resolve(agent)}),
    };
    let replacements = array(&raw["replacement"])
        .iter()
        .filter_map(Value::as_str)
        .filter(|v| !v.is_empty())
        .map(resolve)
        .collect::<Vec<_>>();
    let mut result = json!({"occupant":occupant,"groupId":group(raw),"replacements":replacements});
    if let Some(bindings) = raw.get("group_bindings") {
        ensure!(
            bindings.is_array(),
            "Invalid Mower JSON: group_bindings in room \"{room}\" must be an array"
        );
        let mut columns = vec![];
        for binding in array(bindings) {
            ensure!(
                binding.is_object()
                    && (binding["replacement"].is_null() || binding["replacement"].is_array()),
                "Invalid Mower JSON: Invalid group binding in room \"{room}\""
            );
            let ids = array(&binding["replacement"])
                .iter()
                .filter_map(Value::as_str)
                .map(resolve)
                .collect::<Vec<_>>();
            let mut column = json!({"groupId":group(binding),"replacements":ids});
            let extra = extras(binding, &["group", "replacement"]);
            if fields(&extra).next().is_some() {
                column["metadata"] = extra;
            }
            columns.push(column);
        }
        result["groupBindings"] = Value::Array(columns);
    }
    let extra = extras(raw, &["agent", "group", "replacement", "group_bindings"]);
    if fields(&extra).next().is_some() {
        result["metadata"] = extra;
    }
    Ok(result)
}

fn valid_level(value: &Value, max: u8) -> bool {
    value
        .as_f64()
        .is_some_and(|n| n >= 0. && n <= max as f64 && n.fract() == 0.)
}

fn facility(raw: &Value, room: &str, dest: &mut Value) -> Result<Value> {
    ensure!(
        raw.is_object(),
        "Invalid Mower JSON: Room \"{room}\" must be an object"
    );
    if room == "recycle" {
        dest["level"] = if valid_level(&raw["level"], 3) {
            raw["level"].clone()
        } else {
            3.into()
        };
    }
    let mut metadata = extras(raw, &["name", "plans", "product"]);
    match text(&raw["name"]) {
        "制造站" => dest["type"] = "manufacture".into(),
        "贸易站" => dest["type"] = "trading".into(),
        "发电站" => dest["type"] = "power".into(),
        "" => {}
        other => {
            dest["type"] = if room == "recycle" && other == "回收站" {
                "recycle"
            } else {
                ""
            }
            .into();
            metadata["rawName"] = other.into();
        }
    }
    if let Some(product) = parse_product(&raw["product"]) {
        dest["product"] = product.into();
        if raw["product"] == "orirock_device" {
            metadata["rawProduct"] = raw["product"].clone();
        }
    } else {
        take(dest, "product");
        if !text(&raw["product"]).is_empty() {
            metadata["rawProduct"] = raw["product"].clone();
        }
    }
    if let Some(slots) = raw["plans"].as_array() {
        dest["slots"] = Value::Array(
            slots
                .iter()
                .enumerate()
                .map(|(i, s)| slot(s, room, i))
                .collect::<Result<_>>()?,
        );
    }
    Ok(metadata)
}

fn infer_levels(facilities: &mut Value, plan: &Value, levels: Option<&Value>) -> Result<()> {
    for room in ROOM_IDS {
        let f = &mut facilities[room];
        let no_dorm = levels.is_none_or(|l| l.get(room).is_none())
            && f["type"] == "dormitory"
            && !array(&f["slots"]).iter().any(|s| {
                let op = &s["occupant"];
                op["kind"] == "free"
                    || (op["kind"] == "operator"
                        && !matches!(
                            text(&op["operatorId"]).to_ascii_lowercase().as_str(),
                            "" | "free" | "current"
                        ))
            });
        if plan.get(room).is_none() || no_dorm {
            f["level"] = if matches!(room, "meeting" | "factory" | "contact" | "train") {
                3
            } else {
                0
            }
            .into();
            f["slots"] = json!([]);
        }
    }
    if let Some(levels) = levels {
        ensure!(levels.is_object(), "设施等级必须为对象");
        for (room, level) in fields(levels) {
            let max = if room == "central" || room.starts_with("dormitory_") {
                5
            } else {
                3
            };
            ensure!(
                ROOM_IDS.contains(&room) && !room.starts_with("gaming_") && valid_level(level, max),
                "设施 {room} 等级必须为 0–{max} 的整数"
            );
            if truthy(level) && room.starts_with("room_") {
                ensure!(
                    matches!(text(&plan[room]["name"]), "制造站" | "贸易站" | "发电站"),
                    "请先设置 {room} 的设施类别"
                );
            }
            facilities[room]["level"] = level.clone();
        }
    }
    let power = ROOM_IDS[..9]
        .iter()
        .filter(|&&room| {
            let f = &facilities[room];
            truthy(&f["level"]) && f["type"] == "power"
        })
        .count();
    if power == 2 || power == 3 {
        for room in ROOM_IDS {
            let f = &mut facilities[room];
            if !truthy(&f["level"]) || levels.is_some_and(|l| l.get(room).is_some()) {
                continue;
            }
            let level = match room {
                "central" => 5,
                "meeting" | "contact" | "factory" | "train" => 3,
                room if room.starts_with("dormitory_") => {
                    if power == 2 {
                        1
                    } else {
                        5
                    }
                }
                room if room.starts_with("room_") => {
                    if power == 3 || f["type"] == "power" {
                        3
                    } else if matches!(text(&f["type"]), "manufacture" | "trading") {
                        array(&f["slots"])
                            .iter()
                            .filter(|s| s["occupant"]["kind"] != "empty")
                            .count()
                            .clamp(1, 3)
                    } else {
                        continue;
                    }
                }
                _ => continue,
            };
            f["level"] = level.into();
        }
    }
    Ok(())
}

fn import_conf(raw: &Value, target: &mut Value) -> Result<()> {
    ensure!(
        raw.is_object(),
        "Invalid Mower JSON: \"conf\" must be an object"
    );
    if valid_level(&raw["ling_xi"], 3) {
        target["ling_xi"] = raw["ling_xi"].clone();
    }
    for &field in LIST_FIELDS {
        if raw.get(field).is_none() && target.get(field).is_none() {
            continue;
        }
        let values: Vec<_> = if let Some(s) = raw[field].as_str() {
            s.split([',', '，']).collect()
        } else {
            array(&raw[field])
                .iter()
                .filter_map(Value::as_str)
                .collect()
        };
        target[field] = json!(
            values
                .into_iter()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(resolve)
                .collect::<Vec<_>>()
        );
    }
    for (key, v) in fields(raw) {
        if key != "ling_xi" && !LIST_FIELDS.contains(&key) {
            target[key] = v.clone();
        }
    }
    Ok(())
}

pub(super) fn import_mower(raw: &Value) -> Result<Value> {
    ensure!(
        raw.is_object(),
        "Invalid Mower JSON: Root must be an object"
    );
    let mut doc = raw.clone();
    let mut ws = default_workspace();
    let mut compat = ws["compatibility"].take();
    migrate(&mut doc, &mut compat)?;
    if let Some(thresholds) = doc["advanced_settings"].get("group_resting_thresholds") {
        ensure!(
            group_thresholds(thresholds),
            "高级设置中的绑组心情阈值必须为非空绑组名到 35%–100% 的数值映射"
        );
    }
    let default = text(&doc["default"]).trim();
    let default = if default.is_empty() { "plan1" } else { default };
    let plan = doc
        .get(default)
        .ok_or_else(|| anyhow!("Invalid Mower JSON: Main plan \"{default}\" not found"))?;
    ensure!(
        plan.is_object(),
        "Invalid Mower JSON: Main plan \"{default}\" must be an object"
    );
    compat["defaultPlanKey"] = default.into();
    compat["facilityMetadata"] = json!({});
    compat["unrecognizedRooms"] = json!({});
    let mut present = vec![];
    for (room, value) in fields(plan) {
        if !ROOM_IDS.contains(&room) {
            compat["unrecognizedRooms"][room] = value.clone();
            continue;
        }
        present.push(room);
        let metadata = facility(value, room, &mut ws["mainPlan"]["facilities"][room])?;
        if fields(&metadata).next().is_some() {
            compat["facilityMetadata"][room] = metadata;
        }
    }
    compat["importedPresentRooms"] = json!(present);
    infer_levels(
        &mut ws["mainPlan"]["facilities"],
        plan,
        doc.get("facility_levels"),
    )?;
    compat["importedHasConf"] = doc.get("conf").is_some().into();
    if let Some(conf) = doc.get("conf") {
        import_conf(conf, &mut ws["mainPlan"]["conf"])?;
    }
    compat["importedHasBackupPlans"] = doc.get("backup_plans").is_some().into();
    if let Some(backups) = doc.get("backup_plans") {
        ensure!(
            backups.is_array(),
            "Invalid Mower JSON: \"backup_plans\" must be an array"
        );
        compat["backupPlans"] = backups.clone();
    }
    for (key, v) in fields(&doc) {
        if matches!(key, "default" | "conf" | "backup_plans") || key == default {
            continue;
        }
        let dest = if key.starts_with("plan") && v.is_object() {
            "otherPlans"
        } else {
            "unrecognizedFields"
        };
        compat[dest][key] = v.clone();
    }
    ws["compatibility"] = compat;
    let plans = array(&ws["compatibility"]["backupPlans"]);
    if plans.iter().any(|p| p.get("group_tasks").is_some()) {
        let groups = declared_groups(&ws);
        for (i, backup) in plans.iter().enumerate() {
            if let Err(e) = backup_group_tasks(backup.get("group_tasks"), Some(&groups)) {
                let label = backup["name"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("#{}", i + 1));
                bail!("副表 {label}：{e}")
            }
        }
    }
    Ok(ws)
}
