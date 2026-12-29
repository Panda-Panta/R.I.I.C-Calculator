//! Compile one workspace's selectors and ordered overlays. Rooms and explicit
//! tasks are separate: a slot marked Current keeps earlier overlay ownership.
use super::expression::{Expression, Flags};
use crate::{
    Map, Plan, Set, Value,
    catalog::{all, resolve_operator_char_id},
    compile,
    mower::data::BackupGroupTask,
    strings,
};
use anyhow::{Context, Result, anyhow, ensure};
use serde_json::json;

#[derive(Clone)]
pub(super) struct Group {
    pub id: String,
    pub name: String,
    pub excluded: Vec<String>,
    pub expr: Expression,
}

#[derive(Clone)]
pub(super) struct Slot {
    pub room: String,
    pub index: usize,
    pub agent: String,
    pub value: Value,
}

#[derive(Clone)]
pub(super) struct BackupPlan {
    pub name: String,
    pub groups: Vec<String>,
    pub exclusive: bool,
    pub enter: u16,
    pub exit: u16,
    pub expr: Expression,
    pub flags: Flags,
    pub names: Set,
    pub maintenance_groups: Vec<String>,
    pub rooms: Map<usize>,
    pub slots: Vec<Slot>,
    pub products: Map<(&'static str, Value)>,
    pub task: Plan,
    pub group_tasks: Vec<BackupGroupTask>,
    pub conf: Value,
    pub settings: Value,
}

#[derive(Clone, Default)]
pub(super) struct Plans {
    pub groups: Vec<Group>,
    pub plans: Vec<BackupPlan>,
    pub participants: Set,
    pub flags: Flags,
}

pub(super) fn timing(s: &str) -> u16 {
    match s.to_ascii_uppercase().as_str() {
        "BEGINNING" => 0,
        "BEFORE_WORK" => 100,
        "BEFORE_DORM" => 200,
        "BEFORE_PLANNING" => 300,
        "END" => 999,
        _ => 600,
    }
}

fn known(name: &str, participants: &mut Set) -> Result<String> {
    let id = resolve_operator_char_id(name);
    ensure!(all().contains_key(id), "副表：未知干员 {name}");
    participants.insert(id.into());
    Ok(id.into())
}

fn operator(value: &Value, participants: &mut Set) -> Result<String> {
    if value == "Free" {
        return Ok("Free".into());
    }
    let name = value
        .as_str()
        .with_context(|| format!("副表：未知干员 {value}"))?;
    known(name, participants)
}

fn replacements(value: &Value, participants: &mut Set) -> Result<Vec<String>> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .map(|v| operator(v, participants))
        .collect()
}

fn group_id(slot: &Value) -> Value {
    slot["group"].as_str().map_or(Value::Null, Value::from)
}

fn slot(
    raw: &Value,
    room: &str,
    index: usize,
    dorm: bool,
    participants: &mut Set,
) -> Result<Option<Slot>> {
    ensure!(
        raw.is_object()
            && raw["agent"].is_string()
            && (raw["replacement"].is_null() || raw["replacement"].is_array()),
        "副表：计划槽位错误 {room}.{index}"
    );
    if raw["agent"] == "Current" {
        return Ok(None);
    }
    ensure!(
        raw["agent"] != "Free" || dorm,
        "副表：Free 只能用于宿舍 {room}"
    );
    let mut value = json!({});
    if let Some(groups) = raw.get("group_bindings") {
        let bindings = groups
            .as_array()
            .with_context(|| format!("副表：组合列格式错误 {room}.{index}"))?;
        let mut normalized = vec![];
        for (i, b) in bindings.iter().enumerate() {
            ensure!(
                b.is_object() && (b["replacement"].is_null() || b["replacement"].is_array()),
                "副表：组合列格式错误 {room}.{index}.{i}"
            );
            normalized.push(json!({"groupId":group_id(b),"replacements":replacements(&b["replacement"],participants)?}));
        }
        value["groupBindings"] = Value::Array(normalized);
    }
    let agent = operator(&raw["agent"], participants)?;
    value["occupant"] = if agent == "Free" {
        json!({"kind":"free"})
    } else {
        json!({"kind":"operator","operatorId":agent})
    };
    value["groupId"] = group_id(raw);
    value["replacements"] = json!(replacements(&raw["replacement"], participants)?);
    Ok(Some(Slot {
        room: room.into(),
        index,
        agent,
        value,
    }))
}

impl Plans {
    pub fn parse(workspace: &Value) -> Result<Self> {
        let mut out = Self::default();
        let raw_plans = workspace["compatibility"]["backupPlans"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let groups = compile::backup_groups(workspace)?;
        let declared = raw_plans
            .iter()
            .any(|p| p.get("group_tasks").is_some())
            .then(|| compile::declared_groups(workspace));
        for g in groups.iter().filter(|g| g["id"] != "default") {
            let expr = Expression::compile(&g["trigger"])?;
            out.participants.extend(expr.names.iter().cloned());
            out.flags.include(expr.flags);
            out.groups.push(Group {
                id: g["id"].as_str().unwrap().into(),
                name: g["name"].as_str().unwrap().into(),
                excluded: strings(&g["exclusive_with"]),
                expr,
            });
        }
        for (i, raw) in raw_plans.iter().enumerate() {
            ensure!(raw.is_object(), "副表：#{} 格式错误", i + 1);
            let name = raw["name"]
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| format!("#{}", i + 1));
            let (group_ids, kind) = compile::backup_membership(raw, &groups)?;
            let read = || -> Result<BackupPlan> {
                let group_tasks =
                    compile::backup_group_tasks(raw.get("group_tasks"), declared.as_ref())?
                        .into_iter()
                        .map(|v| BackupGroupTask {
                            group: v["group"].as_str().unwrap().into(),
                            action: v["action"].as_str().unwrap().into(),
                            mode: v["mode"].as_str().unwrap().into(),
                        })
                        .collect();
                let expr = Expression::compile(&raw["trigger"])?;
                let mut names = expr.names.clone();
                let mut flags = expr.flags;
                let mut maintenance_groups = vec![];
                for id in &group_ids {
                    if let Some(g) = out.groups.iter().find(|g| &g.id == id) {
                        names.extend(g.expr.names.iter().cloned());
                        flags.include(g.expr.flags);
                        if g.expr.flags.maintenance {
                            maintenance_groups.push(id.clone());
                        }
                    }
                }
                let participants = &mut out.participants;
                participants.extend(names.iter().cloned());
                let enter = timing(raw["trigger_timing"].as_str().unwrap_or_default());
                let exit = raw["exit_trigger_timing"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .map_or(enter, timing);
                ensure!(
                    ["plan", "task", "conf"]
                        .iter()
                        .all(|k| raw.get(*k).is_none_or(Value::is_object)),
                    "副表：plan/task/conf 格式错误"
                );
                let mut rooms = Map::default();
                let mut slots = vec![];
                let mut products = Map::default();
                let facilities = &workspace["mainPlan"]["facilities"];
                for (room, data) in compile::plan_entries(&raw["plan"]) {
                    let facility = &facilities[room];
                    let Some(entries) = data["plans"].as_array() else {
                        return Err(anyhow!("副表：计划房间/槽位错误 {room}"));
                    };
                    ensure!(
                        facility.is_object()
                            && entries.len() <= compile::backup_room_capacity(workspace, room)?,
                        "副表：计划房间/槽位错误 {room}"
                    );
                    rooms.insert(room.to_owned(), entries.len());
                    let p = &data["product"];
                    if !(p.is_null() || p == "" || p == false || p.as_f64() == Some(0.)) {
                        let parsed = compile::parse_product(p).with_context(|| {
                            format!(
                                "副表：未知副表产物 {room}: {}",
                                p.as_str().unwrap_or_default()
                            )
                        })?;
                        products.insert(room.into(), (parsed, p.clone()));
                    }
                    for (index, s) in entries.iter().enumerate() {
                        if let Some(slot) = slot(
                            s,
                            room,
                            index,
                            facility["type"] == "dormitory",
                            participants,
                        )? {
                            slots.push(slot);
                        }
                    }
                }
                let conf = raw.get("conf").cloned().unwrap_or_else(|| json!({}));
                for &key in compile::LIST_FIELDS {
                    compile::operator_list(key, &conf[key], |s| known(s, participants))?;
                }
                compile::removed_operators(conf.get("removed_operators"), |s| {
                    known(s, participants)
                })?;
                let mut task = Plan::default();
                for (room, row) in compile::plan_entries(&raw["task"]) {
                    let facility = &facilities[room];
                    let Some(row) = row.as_array() else {
                        return Err(anyhow!("副表：任务房间/槽位错误 {room}"));
                    };
                    ensure!(
                        facility.is_object()
                            && row.len() <= compile::backup_room_capacity(workspace, room)?,
                        "副表：任务房间/槽位错误 {room}"
                    );
                    let names = row
                        .iter()
                        .map(|v| {
                            if v == "Current" {
                                Ok("Current".into())
                            } else {
                                operator(v, participants)
                            }
                        })
                        .collect::<Result<Vec<_>>>()?;
                    ensure!(
                        facility["type"] == "dormitory" || !names.iter().any(|n| n == "Free"),
                        "副表：任务 Free 只能用于宿舍 {room}"
                    );
                    task.insert(room.into(), names);
                }
                let settings = compile::backup_settings(&conf, workspace)?;
                Ok(BackupPlan {
                    name: name.clone(),
                    groups: group_ids,
                    exclusive: kind == "exclusive",
                    enter,
                    exit,
                    expr,
                    flags,
                    names,
                    maintenance_groups,
                    rooms,
                    slots,
                    products,
                    task,
                    group_tasks,
                    conf,
                    settings,
                })
            };
            let plan = read().map_err(|e| anyhow!("副表：{name}：{e}"))?;
            out.flags.include(plan.flags);
            out.plans.push(plan);
        }
        Ok(out)
    }
}
