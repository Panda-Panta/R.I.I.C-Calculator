//! Rules shared by static validation and dynamic overlay activation.
//! Adapted from Mower alpha 721c6c3 (backup groups), ab0a4e5 (plan merging)
//! and 50e58583 (group tasks). MIT, Copyright 2021 Nano.
use super::*;
use assumptions::{drone_room, file_drone_limit};

pub fn declared_groups(workspace: &Value) -> Set {
    let mut groups = Set::default();
    let mut collect = |slot: &Value, field: &str, bindings: &str| {
        for column in std::iter::once(slot).chain(array(&slot[bindings])) {
            if let Some(group) = column[field].as_str().filter(|s| !s.is_empty()) {
                groups.insert(group.to_owned());
            }
        }
    };
    for (_, facility) in fields(&workspace["mainPlan"]["facilities"]) {
        for slot in array(&facility["slots"]) {
            collect(slot, "groupId", "groupBindings");
        }
    }
    for backup in array(&workspace["compatibility"]["backupPlans"]) {
        for (_, facility) in fields(&backup["plan"]) {
            for slot in array(&facility["plans"]) {
                collect(slot, "group", "group_bindings");
            }
        }
    }
    groups
}

pub fn backup_group_tasks(value: Option<&Value>, groups: Option<&Set>) -> Result<Vec<Value>> {
    let Some(value) = value else {
        return Ok(vec![]);
    };
    let rows = value
        .as_array()
        .ok_or_else(|| anyhow!("绑组任务必须为列表"))?;
    let mut seen = Set::default();
    rows.iter()
        .map(|row| {
            ensure!(row.is_object(), "绑组任务必须为对象");
            let group = text(&row["group"]);
            let action = row.get("action").map_or("off", text);
            let mode = row.get("mode").map_or("once", text);
            ensure!(
                !group.is_empty() && group == group.trim(),
                "绑组任务须填写有效组名"
            );
            ensure!(matches!(action, "on" | "off"), "绑组任务上下班类型无效");
            ensure!(
                matches!(mode, "once" | "while_active" | "forced"),
                "绑组任务执行方式无效"
            );
            ensure!(
                !(action == "on" && mode == "while_active"),
                "上班任务仅支持执行一次或强制保持上班"
            );
            ensure!(
                seen.insert(group.to_owned()),
                "同一副表不能重复安排同一绑组：{group}"
            );
            ensure!(
                groups.is_none_or(|groups| groups.contains(group)),
                "绑组任务组名不存在：{group}"
            );
            Ok(json!({"group":group,"action":action,"mode":mode}))
        })
        .collect()
}

pub fn backup_groups(workspace: &Value) -> Result<Vec<Value>> {
    let raw = &workspace["compatibility"]["unrecognizedFields"]["backup_groups"];
    ensure!(raw.is_null() || raw.is_array(), "副表分组必须为列表");
    let mut ids = Set::default();
    let mut legacy = Set::default();
    for group in array(raw) {
        let id = text(&group["id"]);
        ensure!(
            !id.is_empty() && !text(&group["name"]).is_empty() && ids.insert(id.to_owned()),
            "副表分组名称或标识无效，标识不能重复"
        );
        if id != "default" && group.get("exclusive_with").is_none() {
            legacy.insert(id.to_owned());
        }
    }
    let mut groups = vec![];
    let mut exclusions = Map::<Set>::default();
    for group in array(raw) {
        let id = text(&group["id"]);
        let mut excluded = Set::default();
        if let Some(explicit) = group.get("exclusive_with") {
            ensure!(
                explicit.is_array()
                    && array(explicit).iter().all(|v| {
                        let other = text(v);
                        id != "default"
                            && other != "default"
                            && id != other
                            && ids.contains(other)
                            && excluded.insert(other.to_owned())
                    }),
                "副表分组的互斥对象无效，不能重复、引用自身或默认分组"
            );
        } else if id != "default" {
            excluded.extend(legacy.iter().filter(|v| *v != id).cloned());
        }
        exclusions.insert(id.to_owned(), excluded);
        let mut item = json!({"id":id,"name":group["name"]});
        if let Some(trigger) = group.get("trigger") {
            item["trigger"] = trigger.clone();
        } else if id != "default" {
            item["trigger"] = if legacy.contains(id) {
                json!({})
            } else {
                json!({"left":"True","operator":"","right":""})
            };
        }
        groups.push(item);
    }
    // Mutual exclusion is symmetric. Preserve declaration order on each side.
    for (id, excluded) in exclusions.clone() {
        for other in excluded {
            exclusions[&other].insert(id.clone());
        }
    }
    for group in &mut groups {
        group["exclusive_with"] = json!(exclusions[text(&group["id"])]);
    }
    if !ids.contains("default") {
        groups.insert(
            0,
            json!({"id":"default","name":"默认分组","exclusive_with":[]}),
        );
    } else {
        groups.sort_by_key(|g| g["id"] != "default");
    }
    Ok(groups)
}

pub fn backup_membership(raw: &Value, groups: &[Value]) -> Result<(Vec<String>, String)> {
    let ids = if raw["group_ids"].is_null() {
        vec!["default".to_owned()]
    } else {
        array(&raw["group_ids"])
            .iter()
            .map(|v| text(v).to_owned())
            .collect()
    };
    let kind = if raw["type"].is_null() {
        "global"
    } else {
        text(&raw["type"])
    };
    let mut seen = Set::default();
    ensure!(
        !ids.is_empty()
            && ids
                .iter()
                .all(|id| groups.iter().any(|g| g["id"] == id.as_str()) && seen.insert(id.clone()))
            && matches!(kind, "global" | "exclusive"),
        "副表分组或类型无效"
    );
    Ok((ids, kind.to_owned()))
}

pub fn backup_settings(conf: &Value, workspace: &Value) -> Result<Value> {
    let mut out = json!({});
    let free = &conf["free_room"];
    if !free.is_null() {
        out["freeRoom"] = match free {
            Value::Bool(v) => *v,
            Value::Number(n) if n.as_f64() == Some(1.) => true,
            Value::Number(n) if n.as_f64() == Some(0.) => false,
            Value::String(s) => match s.to_ascii_lowercase().as_str() {
                "1" | "true" | "t" | "y" | "yes" | "on" => true,
                "0" | "false" | "f" | "n" | "no" | "off" => false,
                _ => bail!("宿舍不养闲人必须为布尔值"),
            },
            _ => bail!("宿舍不养闲人必须为布尔值"),
        }
        .into();
    }
    if !conf["drone_count_limit"].is_null() {
        out["droneCountLimit"] = file_drone_limit(&conf["drone_count_limit"])?.into();
    }
    if !conf["drone_room"].is_null() {
        out["droneRoom"] = drone_room(&conf["drone_room"], workspace)?;
    }
    Ok(out)
}

pub fn removed_operators(
    value: Option<&Value>,
    mut resolve: impl FnMut(&str) -> Result<String>,
) -> Result<Map<Vec<String>>> {
    let Some(value) = value else {
        return Ok(Map::default());
    };
    ensure!(
        value.is_object(),
        "removed_operators 必须为策略名称到干员名单的映射"
    );
    fields(value)
        .map(|(field, names)| {
            ensure!(
                LIST_FIELDS.contains(&field) && (names.is_string() || names.is_array()),
                "removed_operators 策略格式错误 {field}"
            );
            Ok((
                field.to_owned(),
                operator_list("rest_in_full", names, &mut resolve)?,
            ))
        })
        .collect()
}

fn overrides_dorm_order(backup: &Value) -> bool {
    if !backup["dorm_order_override"].is_null() {
        return backup["dorm_order_override"] == true;
    }
    let order = text(&backup["dorm_order"])
        .split([',', '，'])
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>();
    !order.is_empty() && dorm_order(&order.join(",")) != ROOM_IDS[10..14]
}

pub fn merge_backup_config(base: &mut Value, backup: &Value) -> Result<()> {
    let removed = removed_operators(backup.get("removed_operators"), resolved)?;
    for &field in LIST_FIELDS {
        let mut merged = operator_list(field, &base[field], resolved)?
            .into_iter()
            .collect::<Set>();
        merged.extend(operator_list(field, &backup[field], resolved)?);
        if let Some(excluded) = removed.get(field) {
            merged.retain(|entry| {
                let id = if field == "refresh_trading" {
                    entry.split('(').next().unwrap_or_default().trim()
                } else {
                    entry
                };
                !excluded.iter().any(|op| op == resolve(id))
            });
        }
        base[field] = json!(merged);
    }
    if overrides_dorm_order(backup) {
        base["dorm_order"] = text(&backup["dorm_order"]).into();
        base["dorm_order_override"] = true.into();
    }
    if backup["mood_limits"].is_object() {
        base["mood_limits"] = backup["mood_limits"].clone();
    }
    if backup["operator_mood_limits"].is_object() {
        let mut limits = json!({});
        for (op, limit) in
            fields(&base["operator_mood_limits"]).chain(fields(&backup["operator_mood_limits"]))
        {
            limits[resolve(op)] = limit.clone();
        }
        base["operator_mood_limits"] = limits;
    }
    Ok(())
}

const SUPPORT_ROOMS: [&str; 5] = ["meeting", "factory", "contact", "train", "recycle"];

pub(super) fn capacity(kind: &str, level: f64) -> f64 {
    if level <= 0. {
        return 0.;
    }
    match kind {
        "manufacture" | "trading" | "central" => level,
        "dormitory" => 5.,
        "meeting" | "train" => 2.,
        "recycle" if level == 1. => 1.,
        "recycle" => 2.,
        "power" | "contact" | "factory" | "gaming" => 1.,
        _ => 0.,
    }
}

pub fn backup_room_capacity(workspace: &Value, room: &str) -> Result<usize> {
    let facility = &workspace["mainPlan"]["facilities"][room];
    ensure!(facility.is_object(), "未知副表房间：{room}");
    let level = facility["level"].as_f64().unwrap_or_default();
    let count = array(&facility["slots"]).len();
    let support = SUPPORT_ROOMS.contains(&room);
    if workspace["compatibility"]["unrecognizedFields"]["facility_levels"]
        .get(room)
        .is_some()
    {
        let physical = capacity(text(&facility["type"]), level) as usize;
        return Ok(if support {
            physical
        } else {
            count.min(physical)
        });
    }
    if support {
        return Ok(if matches!(room, "factory" | "contact") {
            1
        } else {
            2
        });
    }
    ensure!(level != 0., "副表房间不在主表设施中：{room}");
    Ok(count)
}

pub fn prepare_backup_room<'a>(
    workspace: &'a mut Value,
    room: &str,
    count: usize,
) -> Result<&'a mut Value> {
    ensure!(
        count <= backup_room_capacity(workspace, room)?,
        "副表岗位数量超出设施容量：{room}"
    );
    let facility = &mut workspace["mainPlan"]["facilities"][room];
    if count > 0 && SUPPORT_ROOMS.contains(&room) {
        if facility["level"].as_f64() == Some(0.) {
            facility["level"] = 3.into();
        }
        let slots = facility["slots"]
            .as_array_mut()
            .ok_or_else(|| anyhow!("房间或岗位数量无效：{room}"))?;
        while slots.len() < count {
            slots.push(json!({"occupant":{"kind":"current"},"groupId":null,"replacements":[]}));
        }
    }
    Ok(facility)
}

pub fn assert_backup_room_owners(base: &Value, effective: &Value) -> Result<()> {
    for room in SUPPORT_ROOMS {
        let original = array(&base["mainPlan"]["facilities"][room]["slots"]).len();
        ensure!(
            !array(&effective["mainPlan"]["facilities"][room]["slots"])
                .iter()
                .skip(original)
                .any(|s| s["occupant"]["kind"] == "current"),
            "副表新增岗位不能使用 Current：{room}"
        );
    }
    Ok(())
}

pub fn assert_backup_task_rooms(effective: &Value, task: &Plan) -> Result<()> {
    for (room, targets) in task {
        let facility = &effective["mainPlan"]["facilities"][room];
        ensure!(
            targets.is_empty()
                || (facility["level"].as_f64() != Some(0.)
                    && targets.len() <= array(&facility["slots"]).len()),
            "副表任务缺少有效排班岗位：{room}"
        );
    }
    Ok(())
}
