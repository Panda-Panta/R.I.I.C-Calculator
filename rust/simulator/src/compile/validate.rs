//! Simulation admission. Only blocking workbench errors abort the bridge.
//! A conditional backup can be valid in combination with another one, so
//! single-plan conflicts block admission only for a lone, always-on overlay.
//! Group semantics follow Mower alpha 50e58583 (MIT, Copyright 2021 Nano).
use super::*;

#[derive(Clone, Copy)]
struct Entry<'a> {
    slot: &'a Value,
    dorm: bool,
    trading: bool,
}

impl<'a> Entry<'a> {
    fn columns(self) -> impl Iterator<Item = &'a Value> {
        std::iter::once(self.slot).chain(array(&self.slot["groupBindings"]))
    }
    fn multi(self) -> bool {
        !array(&self.slot["groupBindings"]).is_empty()
    }
    fn bound(self, group: &str) -> bool {
        self.columns().any(|b| b["groupId"] == group)
    }
}

fn entries(workspace: &Value) -> Vec<Entry<'_>> {
    fields(&workspace["mainPlan"]["facilities"])
        .filter(|(_, f)| f["level"].as_f64().is_some_and(|v| v > 0.))
        .flat_map(|(_, facility)| {
            array(&facility["slots"]).iter().map(move |slot| Entry {
                slot,
                dorm: facility["type"] == "dormitory",
                trading: facility["type"] == "trading",
            })
        })
        .collect()
}

fn replacements(column: &Value) -> impl Iterator<Item = &str> {
    array(&column["replacements"])
        .iter()
        .map(|v| resolve(text(v)))
}

fn policy_names(raw: &Value) -> Set {
    if let Some(s) = raw.as_str() {
        return s
            .split([',', '，'])
            .map(|v| resolve(v.trim()).to_owned())
            .collect();
    }
    array(raw)
        .iter()
        .map(|s| resolve(text(s).trim()).to_owned())
        .collect()
}

pub fn roster_errors(workspace: &Value) -> Vec<String> {
    let mut issues = vec![];
    let conf = &workspace["mainPlan"]["conf"];
    let workaholic = policy_names(&conf["workaholic"]);
    let standby = policy_names(&conf["resting_standby"]);
    let exhaust = policy_names(&conf["exhaust_require"]);
    let rest_full = policy_names(&conf["rest_in_full"]);
    let is_standby = |id: &str| {
        standby.contains(id)
            && !workaholic.contains(id)
            && !exhaust.contains(id)
            && !rest_full.contains(id)
            && !matches!(name(id), "年" | "司霆惊蛰" | "九色鹿")
    };
    let entries = entries(workspace);
    let mut primaries = Map::default();
    let mut groups = Map::<Set>::default();
    let mut shift_groups = Map::<String>::default();
    let mut runners = Set::default();
    let mut has_current = false;
    for &entry in &entries {
        let occupant = &entry.slot["occupant"];
        match text(&occupant["kind"]) {
            "free" => {
                if !entry.dorm {
                    issues.push("Free 只能安排在宿舍。".into());
                }
                if truthy(&entry.slot["groupId"]) || entry.multi() {
                    issues.push("Free 不能配置绑组。".into());
                }
            }
            "current" => has_current = true,
            "operator" => {
                primaries.insert(resolve(text(&occupant["operatorId"])).to_owned(), entry);
            }
            _ => {}
        }
        if entry.trading {
            runners.extend(
                entry
                    .columns()
                    .flat_map(|c| array(&c["replacements"]).iter().map(text))
                    .filter(|id| runner(id, true))
                    .map(|v| resolve(v).to_owned()),
            );
        }
    }
    for (id, entry) in &primaries {
        for column in entry.columns() {
            if let Some(group) = column["groupId"].as_str().filter(|g| !g.is_empty()) {
                groups
                    .entry(group.to_owned())
                    .or_default()
                    .insert(id.clone());
            }
        }
    }
    for (id, &entry) in &primaries {
        let fia = name(id) == "菲亚梅塔";
        if fia && (entry.multi() || truthy(&entry.slot["groupId"])) {
            issues.push("菲亚梅塔不能参与绑组换班。".into());
        }
        if entry.multi() {
            let names = entry
                .columns()
                .map(|c| text(&c["groupId"]).trim().to_owned())
                .collect::<Vec<_>>();
            if names.iter().cloned().collect::<Set>().len() != names.len() {
                issues.push("多绑组的组名不能重复，空组名最多一列。".into());
            }
            if entry.dorm {
                if names.iter().any(String::is_empty) {
                    issues.push(
                        "宿舍多绑组不能配置个人空组名列；个人轮休仅适用于非宿舍工作主班。".into(),
                    );
                }
            } else {
                // A primary covering another member is still working. Only
                // columns in which this operator can rest determine its shift.
                let normal = names
                    .into_iter()
                    .filter(|group| {
                        group.is_empty()
                            || !groups.get(group).into_iter().flatten().any(|owner| {
                                let other = primaries[owner];
                                owner != id
                                    && !other.dorm
                                    && other.columns().any(|b| {
                                        b["groupId"] == group.as_str()
                                            && replacements(b).any(|v| v == id)
                                    })
                            })
                    })
                    .collect::<Vec<_>>();
                if normal.is_empty() && !workaholic.contains(id) {
                    issues.push("多绑组至少需要一个正常下班组，可使用个人空组名列。".into());
                }
                if normal.len() == 1 && !normal[0].is_empty() {
                    shift_groups.insert(id.clone(), normal[0].clone());
                }
            }
        }
        for column in entry.columns() {
            let group = text(&column["groupId"]);
            let optional = !entry.dorm
                && workaholic.contains(id)
                && (group.is_empty()
                    || groups
                        .get(group)
                        .into_iter()
                        .flatten()
                        .all(|op| workaholic.contains(op)));
            if entry.multi() && array(&column["replacements"]).is_empty() && !optional {
                issues.push("多绑组的每一列均需配置替班。".into());
            }
            let mut seen = Set::default();
            for candidate in replacements(column) {
                if !seen.insert(candidate.to_owned()) {
                    issues.push(format!("替补列表中存在重复干员：{}。", name(candidate)));
                }
                if candidate == "Free" {
                    if !entry.dorm || group.is_empty() || fia {
                        issues.push("Free 替补仅用于非菲亚梅塔的宿舍绑组席位。".into());
                    }
                    continue;
                }
                if entry.dorm && fia {
                    if let Some(error) =
                        charge_error(candidate, primaries.contains_key(candidate) || has_current)
                    {
                        issues.push(error);
                    }
                    continue;
                }
                if let Some(cover) = primaries.get(candidate) {
                    let same = candidate != id && !group.is_empty() && cover.bound(group);
                    if !same && !(candidate != id && entry.trading && runner(candidate, true)) {
                        issues.push(format!(
                            "替补干员 {} 必须为同一非空组内的其他主力或未在岗的替补。",
                            name(candidate)
                        ));
                    }
                }
            }
        }
    }
    for (group, members) in &groups {
        let workers = members
            .iter()
            .filter(|id| !primaries[*id].dorm)
            .collect::<Vec<_>>();
        let needs_anchor = workers.is_empty() || workers.iter().any(|id| !workaholic.contains(*id));
        let anchored = workers.iter().any(|id| {
            (!primaries[*id].multi() || shift_groups.get(*id) == Some(group))
                && !workaholic.contains(*id)
                && !is_standby(id)
        });
        if needs_anchor && !anchored {
            issues.push(format!("{group} 缺少决定上下班的工作主班。主班须在本组正常下班，且不能是宿管、零心情工作者或候补。"));
        }
        let zero_mood = members
            .iter()
            .all(|id| workaholic.contains(id) && !primaries[id].dorm);
        let mut options = Plan::default();
        for id in members {
            let entry = primaries[id];
            let candidates = entry
                .columns()
                .find(|b| b["groupId"] == group.as_str())
                .into_iter()
                .flat_map(replacements)
                .filter(|candidate| {
                    !runners.contains(*candidate) && !runner(candidate, entry.trading)
                })
                .map(str::to_owned)
                .collect::<Vec<_>>();
            if (entry.dorm && candidates.iter().any(|op| op == "Free"))
                || (zero_mood && candidates.is_empty())
            {
                continue;
            }
            options.insert(id.clone(), candidates);
        }
        let required = workers
            .into_iter()
            .filter(|id| !workaholic.contains(*id) && !is_standby(id))
            .cloned()
            .collect::<Set>();
        let beds = entries
            .iter()
            .filter(|entry| {
                entry.dorm
                    && (entry.slot["occupant"]["kind"] == "free"
                        || entry.columns().any(|b| {
                            b["groupId"] == group.as_str()
                                && array(&b["replacements"]).iter().any(|v| v == "Free")
                        }))
            })
            .count();
        let assignments = [
            match_replacements(&options, false, &Set::default()),
            match_replacements(&options, false, &required),
        ];
        if assignments.iter().all(Option::is_none) {
            issues.push(format!("{group} 分组无法排班：替班名单不能覆盖所有成员。"));
        } else if !zero_mood
            && assignments.iter().flatten().all(|matching| {
                required
                    .iter()
                    .filter(|op| !matching.values().any(|v| v == *op))
                    .count()
                    > beds
            })
        {
            issues.push(format!("{group} 分组无法排班：有效宿舍床位不足。"));
        }
    }
    issues
}

fn room_name(id: &str) -> String {
    match id {
        "central" => "控制中枢".into(),
        "meeting" => "会客室".into(),
        "factory" => "加工站".into(),
        "contact" => "办公室".into(),
        "train" => "训练室".into(),
        "recycle" => "回收站".into(),
        _ if id.starts_with("room_") => format!("B{}", id[5..].replace('_', "0")),
        _ if id.starts_with("dormitory_") => format!("宿舍{}", &id[10..]),
        _ if id.starts_with("gaming_") => format!("活动室{}", &id[7..]),
        _ => id.to_owned(),
    }
}

fn power_and_primary_checks(facilities: &Value, issues: &mut Vec<String>) -> (i32, i32) {
    let mut primaries = Map::default();
    let (mut supply, mut load) = (0, 0);
    for room in ROOM_IDS {
        let f = &facilities[room];
        let level = f["level"].as_f64().unwrap_or_default();
        if level == 0. {
            continue;
        }
        for slot in array(&f["slots"]) {
            if slot["occupant"]["kind"] != "operator" {
                continue;
            }
            let id = resolve(text(&slot["occupant"]["operatorId"]));
            if matches!(id.to_ascii_lowercase().as_str(), "" | "current" | "free") {
                continue;
            }
            if let Some(&other) = primaries.get(id) {
                issues.push(format!(
                    "干员 {} 在 {} 和 {} 同时在岗，不可重复指派主力。",
                    crate::catalog::get_operator_name(id),
                    room_name(other),
                    room_name(room)
                ));
            } else {
                primaries.insert(id.to_owned(), room);
            }
        }
        if room.starts_with("gaming_") {
            continue;
        }
        let units = |levels: &[i32]| {
            if level.fract() == 0. {
                levels.get(level as usize).copied().unwrap_or(0)
            } else {
                0
            }
        };
        match text(&f["type"]) {
            "power" => supply += units(&[0, 60, 130, 270]),
            "dormitory" => load += units(&[0, 10, 20, 30, 45, 65]),
            "manufacture" | "trading" | "meeting" | "contact" | "train" => {
                load += units(&[0, 10, 30, 60])
            }
            "factory" => load += 10,
            _ => {}
        }
    }
    (supply, load)
}

fn facility_checks(facilities: &Value, issues: &mut Vec<String>) {
    for room in ROOM_IDS {
        let f = &facilities[room];
        if !f.is_object() {
            continue;
        }
        let level = f["level"].as_f64().unwrap_or_default();
        let slots = array(&f["slots"]);
        if level == 0. {
            if slots.iter().any(|s| {
                s["occupant"]["kind"] != "empty"
                    || truthy(&s["groupId"])
                    || !array(&s["replacements"]).is_empty()
            }) {
                issues.push(format!(
                    "{} 未建造，不能配置干员、休息床位或替补。",
                    room_name(room)
                ));
            }
            continue;
        }
        let kind = text(&f["type"]);
        if room.starts_with("room_") {
            if !matches!(kind, "manufacture" | "trading" | "power") {
                issues.push(format!(
                    "{room} 为产出设施，类型必须为制造站、贸易站或发电站，当前为 {kind}。"
                ));
            }
            if !(1.0..=3.).contains(&level) {
                issues.push(format!("{room} 等级必须为 1~3 级，当前为 {level}。"));
            }
            let product = text(&f["product"]);
            if !product.is_empty() {
                if kind == "manufacture" && !matches!(product, "gold" | "exp" | "fragment") {
                    issues.push(format!(
                        "制造站 {room} 产物配置无效：{product}，必须为赤金、作战记录或源石碎片。"
                    ));
                } else if kind == "trading" && !matches!(product, "money" | "orundum") {
                    issues.push(format!(
                        "贸易站 {room} 产物配置无效：{product}，必须为龙门币或源石订单。"
                    ));
                }
            }
        } else if room == "central" {
            if kind != "central" || !(1.0..=5.).contains(&level) {
                issues.push(format!(
                    "控制中枢等级必须为 1~5 级，当前等级 {level}，类型 {kind}。"
                ));
            }
        } else if room.starts_with("dormitory_") {
            if kind != "dormitory" || !(1.0..=5.).contains(&level) {
                issues.push(format!(
                    "宿舍 {room} 等级必须为 1~5 级，当前等级 {level}，类型 {kind}。"
                ));
            }
        } else if !room.starts_with("gaming_") && !(1.0..=3.).contains(&level) {
            issues.push(format!(
                "功能设施 {room} 等级必须为 1~3 级，当前等级 {level}。"
            ));
        }
        let capacity = overlay::capacity(kind, level);
        let active = slots
            .iter()
            .filter(|s| s["occupant"]["kind"] != "empty")
            .count();
        if active as f64 > capacity {
            issues.push(format!(
                "{room} 的在岗人数 ({active}) 超过了设施等级容量 ({capacity})。"
            ));
        }
    }
}

fn main_errors(workspace: &Value) -> Vec<String> {
    let mut issues = vec![];
    let facilities = &workspace["mainPlan"]["facilities"];
    let (supply, load) = power_and_primary_checks(facilities, &mut issues);
    issues.extend(roster_errors(workspace));
    if load > supply {
        issues.push(format!(
            "基建总耗电量 ({load}) 超过总发电量 ({supply})，存在电力赤字。"
        ));
    }
    facility_checks(facilities, &mut issues);
    issues
}

fn overlay_binding(column: &Value) -> Result<Value> {
    let names = &column["replacement"];
    ensure!(
        column.is_object()
            && (names.is_null() || names.is_array() && array(names).iter().all(Value::is_string)),
        "绑组替班必须为干员列表"
    );
    Ok(
        json!({"groupId":column["group"].as_str(),"replacements":array(names).iter().map(|v|resolve(text(v))).collect::<Vec<_>>()}),
    )
}

fn apply_slots(effective: &mut Value, room: &str, raw: &Value) -> Result<()> {
    let slots = raw["plans"]
        .as_array()
        .ok_or_else(|| anyhow!("房间或岗位数量无效：{room}"))?;
    let facility = prepare_backup_room(effective, room, slots.len())?;
    if truthy(&raw["product"]) {
        facility["product"] = parse_product(&raw["product"])
            .ok_or_else(|| anyhow!("未知产物：{}", text(&raw["product"])))?
            .into();
    }
    for (i, slot) in slots.iter().enumerate() {
        let agent = slot["agent"]
            .as_str()
            .ok_or_else(|| anyhow!("岗位干员格式错误"))?;
        if agent == "Current" {
            continue;
        }
        ensure!(
            agent != "Free" || facility["type"] == "dormitory",
            "Free 只能用于宿舍"
        );
        if let Some(bindings) = slot.get("group_bindings") {
            ensure!(bindings.is_array(), "group_bindings 必须为列表");
        }
        let mut result = overlay_binding(slot)?;
        result["occupant"] = if agent == "Free" {
            json!({"kind":"free"})
        } else {
            json!({"kind":"operator","operatorId":resolve(agent)})
        };
        if let Some(bindings) = slot.get("group_bindings") {
            result["groupBindings"] = Value::Array(
                array(bindings)
                    .iter()
                    .map(overlay_binding)
                    .collect::<Result<_>>()?,
            );
        }
        facility["slots"][i] = result;
    }
    Ok(())
}

fn backup_errors(
    workspace: &Value,
    raw: &Value,
    groups: &[Value],
    declared: &mut Option<Set>,
) -> Result<Vec<String>> {
    ensure!(
        raw.is_object()
            && ["plan", "conf", "task"]
                .iter()
                .all(|key| raw.get(*key).is_none_or(Value::is_object)),
        "plan/conf/task 格式错误"
    );
    if let Some(conf) = raw.get("conf") {
        backup_settings(conf, workspace)?;
    }
    let (ids, _) = backup_membership(raw, groups)?;
    if let Some(tasks) = raw.get("group_tasks") {
        backup_group_tasks(
            Some(tasks),
            Some(declared.get_or_insert_with(|| declared_groups(workspace))),
        )?;
    }
    let mut effective = workspace.clone();
    effective["compatibility"]["backupPlans"] = json!([]);
    for (room, room_plan) in fields(&raw["plan"]) {
        apply_slots(&mut effective, room, room_plan)?;
    }
    merge_backup_config(&mut effective["mainPlan"]["conf"], &raw["conf"])?;
    let mut tasks = Plan::default();
    for (room, targets) in fields(&raw["task"]) {
        ensure!(
            targets.is_array()
                && array(targets).iter().all(Value::is_string)
                && array(targets).len() <= backup_room_capacity(workspace, room)?,
            "任务房间或岗位数量无效：{room}"
        );
        tasks.insert(room.to_owned(), crate::strings(targets));
    }
    let trigger = &raw["trigger"];
    let always = trigger == true
        || text(trigger).trim() == "True"
        || (trigger["left"] == "True"
            && ["function", "operator", "right"]
                .iter()
                .all(|k| !truthy(&trigger[*k])));
    if array(&workspace["compatibility"]["backupPlans"]).len() != 1
        || !always
        || !ids.iter().any(|id| id == "default")
    {
        return Ok(vec![]);
    }
    let mut issues = vec![];
    if let Err(e) = assert_backup_room_owners(workspace, &effective)
        .and_then(|_| assert_backup_task_rooms(&effective, &tasks))
    {
        issues.push(e.to_string());
    }
    issues.extend(main_errors(&effective));
    Ok(issues)
}

pub fn validate(workspace: &Value) -> Result<()> {
    ensure!(
        workspace["mainPlan"]["facilities"].is_object()
            && workspace["mainPlan"]["conf"].is_object()
            && workspace["compatibility"].is_object()
            && workspace["compatibility"]["backupPlans"].is_array(),
        "排班工作区格式错误"
    );
    let mut issues = main_errors(workspace);
    match backup_groups(workspace) {
        Err(err) => issues.push(err.to_string()),
        Ok(groups) => {
            let mut declared = None;
            for (i, raw) in array(&workspace["compatibility"]["backupPlans"])
                .iter()
                .enumerate()
            {
                let label = raw["name"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| (i + 1).to_string());
                let messages = backup_errors(workspace, raw, &groups, &mut declared)
                    .unwrap_or_else(|e| vec![e.to_string()]);
                issues.extend(
                    messages
                        .into_iter()
                        .map(|message| format!("副表 {label}：{message}")),
                );
            }
        }
    }
    ensure!(issues.is_empty(), "{}", issues.join("；"));
    Ok(())
}
