//! Workbench request, native roster and scheduler configuration boundary.
//! The workspace and its compatibility envelope survive every overlay recompilation.
//! Mower room order follows Plan1 c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88
//! and recycle 9091f2b6b4da2a2fb66c47881a47b82dc0885ad7 (MIT, Copyright 2021 Nano).

mod assumptions;
mod config;
mod import;
mod overlay;
mod validate;

use crate::catalog::{all, game_data_version, resolve_operator_char_id as resolve};
use crate::mower::data::{match_replacements, read_mood_limits};
use crate::{Map, Plan, Set, Value};
use anyhow::{Result, anyhow, bail, ensure};
use serde_json::json;

pub use assumptions::{dorm_order, operator_list};
use assumptions::{initial_assumptions, policies};
pub use config::runtime_config;
pub use import::parse_product;
pub use overlay::*;
pub use validate::{roster_errors, validate};

pub const LIST_FIELDS: &[&str] = &[
    "rest_in_full",
    "exhaust_require",
    "resting_priority",
    "resting_priority_replacement",
    "free_room_exclusions",
    "resting_standby",
    "workaholic",
    "free_blacklist",
    "refresh_trading",
    "refresh_drained",
    "ope_resting_priority",
];

const ROOM_IDS: [&str; 22] = [
    "room_1_1",
    "room_1_2",
    "room_1_3",
    "room_2_1",
    "room_2_2",
    "room_2_3",
    "room_3_1",
    "room_3_2",
    "room_3_3",
    "central",
    "dormitory_1",
    "dormitory_2",
    "dormitory_3",
    "dormitory_4",
    "meeting",
    "factory",
    "contact",
    "train",
    "recycle",
    "gaming_1",
    "gaming_2",
    "gaming_3",
];

pub fn plan_entries(plan: &Value) -> Vec<(&str, &Value)> {
    const ORDER: [&str; 22] = [
        "central",
        "meeting",
        "factory",
        "contact",
        "train",
        "recycle",
        "gaming_1",
        "gaming_2",
        "gaming_3",
        "dormitory_1",
        "dormitory_2",
        "dormitory_3",
        "dormitory_4",
        "room_1_1",
        "room_1_2",
        "room_1_3",
        "room_2_1",
        "room_2_2",
        "room_2_3",
        "room_3_1",
        "room_3_2",
        "room_3_3",
    ];
    let mut entries: Vec<_> = fields(plan).collect();
    entries.sort_by_key(|(name, _)| {
        ORDER
            .iter()
            .position(|id| id == name)
            .unwrap_or(ORDER.len())
    });
    entries
}

fn fields(value: &Value) -> impl Iterator<Item = (&str, &Value)> {
    value
        .as_object()
        .into_iter()
        .flatten()
        .map(|(key, v)| (key.as_str(), v))
}
fn array(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}
fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(v) => *v,
        Value::Number(v) => v.as_f64() != Some(0.),
        Value::String(v) => !v.is_empty(),
        _ => true,
    }
}
fn copy_if_present(target: &mut Value, source: &Value, key: &str) {
    if let Some(v) = source.get(key) {
        target[key] = v.clone();
    }
}
fn extend(target: &mut Value, source: &Value) {
    for (key, v) in fields(source) {
        target[key] = v.clone();
    }
}
fn name(id: &str) -> &str {
    all().get(id).map_or(id, |op| op.name.as_str())
}
fn resolved(id: &str) -> Result<String> {
    Ok(resolve(id).to_owned())
}
pub fn runner(id: &str, trading: bool) -> bool {
    matches!(name(id), "但书" | "龙舌兰" | "佩佩" | "可露希尔")
        || trading && name(id) == "U-Official"
}
fn charge_error(id: &str, can_be_primary: bool) -> Option<String> {
    let op = name(id);
    (!can_be_primary || op == "菲亚梅塔")
        .then(|| format!("菲亚梅塔充能目标 {op} 必须是排班中的其他主班干员。"))
}

fn worker_options(options: &Value) -> Value {
    let supplied = &options["simulationOptions"];
    let mut result = if supplied.is_object() {
        supplied.clone()
    } else {
        json!({"warmupHours":72,"sampleHours":168,"warmupModel":"hourly","recordSegments":true})
    };
    if let Some(v) = [
        &options["jayeElite0"],
        &supplied["jayeElite0"],
        &options["baseConfig"]["jayeElite0"],
    ]
    .into_iter()
    .find(|v| !v.is_null())
    {
        result["jayeElite0"] = v.clone();
    } else if let Some(obj) = result.as_object_mut() {
        obj.shift_remove("jayeElite0");
    }
    if result["production"].is_null() {
        result["production"] =
            json!({"outputMode":"potential","runOrderMode":"ideal","droneTarget":"gold"});
    }
    if result["recordSegments"].is_null() {
        result["recordSegments"] = true.into();
    }
    result
}

/// Worker inputs pass through both workbench bridges. Plain requests only pass
/// through the schedule bridge. An unwrapped Mower file uses the benchmark preset.
pub fn normalize(input: &Value) -> Result<(Value, Value, Value)> {
    // A native document may use "mainPlan" as its default plan key,
    // or retain a "workspace" extension unrelated to the worker envelope.
    let key = text(&input["default"]).trim();
    let native = input
        .get(if key.is_empty() { "plan1" } else { key })
        .is_some();
    let wrapped = !native && input.get("workspace").is_some();
    let raw = if wrapped { &input["workspace"] } else { input };
    let raw_mower = !raw["mainPlan"]["facilities"].is_object();
    let mut workspace = if raw_mower {
        import::import_mower(raw)?
    } else {
        raw.clone()
    };
    let src = &input["options"];
    let worker = wrapped && src["engine"] == "simulation";
    let unwrapped = raw_mower && !wrapped;
    let mut options = json!({"schedulingModel":"mower-alpha"});
    let assumptions = if worker {
        extend(&mut options, &worker_options(src));
        &src["simulationAssumptions"]
    } else if unwrapped {
        extend(
            &mut options,
            &json!({
                "sampleHours":72,"warmupHours":24,"maxStepHours":0.25,"warmupModel":"hourly","recordSegments":true,
                "production":{"outputMode":"potential","runOrderMode":"ideal","droneTarget":"none","seed":42}
            }),
        );
        &Value::Null
    } else {
        extend(&mut options, src);
        &input["assumptions"]
    };
    if let Err(err) = validate(&workspace) {
        if worker {
            bail!("排班存在阻断错误，无法进行收益计算")
        }
        bail!("排班存在阻断错误：{err}")
    }
    if worker
        && workspace["productionWeights"].is_null()
        && let Some(weights) = src["baseConfig"].get("productionWeights")
    {
        workspace["productionWeights"] = weights.clone();
    }
    let mut weights = json!({"exp":1,"gold":0.8,"orders":0.2,"fragments":0,"orundum":0});
    extend(
        &mut weights,
        if options["productionWeights"].is_null() {
            &workspace["productionWeights"]
        } else {
            &options["productionWeights"]
        },
    );
    for key in ["exp", "gold", "orders", "fragments", "orundum"] {
        ensure!(
            weights[key].as_f64().is_some_and(|v| v >= 0.),
            "产出加权系数必须是有限的非负数"
        );
    }
    options["productionWeights"] = weights;
    Ok((
        workspace,
        options,
        if assumptions.is_null() {
            json!({})
        } else {
            assumptions.clone()
        },
    ))
}

fn diagnostic(code: &str, severity: &str, path: &str, message: &str) -> Value {
    json!({"code":code,"severity":severity,"path":path,"message":message})
}

fn unknown(errors: &mut Vec<Value>, id: &str, path: String) {
    errors.push(diagnostic(
        "UNKNOWN_OPERATOR",
        "warning",
        &path,
        &format!("未知干员 {id}"),
    ));
}

#[derive(Default)]
struct Roster {
    rooms: Vec<Value>,
    operators: serde_json::Map<String, Value>,
    rest_pools: Vec<Value>,
    run_orders: Vec<Value>,
    charging: Vec<Value>,
    diagnostics: Vec<Value>,
}

impl Roster {
    fn add_room(&mut self, facility: &Value, assumptions: &Value) -> Result<()> {
        let room = text(&facility["roomId"]);
        let kind = text(&facility["type"]);
        let dorm = kind == "dormitory";
        let mut free = vec![];
        let mut runners = vec![];
        let mut slots = Vec::with_capacity(array(&facility["slots"]).len());
        for (index, slot) in array(&facility["slots"]).iter().enumerate() {
            let occupant = &slot["occupant"];
            let primary = match text(&occupant["kind"]) {
                "operator" => Some(resolve(text(&occupant["operatorId"]))),
                "current" => match assumptions["currentOccupants"][room][index]
                    .as_str()
                    .filter(|v| !v.is_empty())
                {
                    Some(id) => Some(resolve(id)),
                    None => {
                        self.diagnostics.push(diagnostic(
                            "CURRENT_STATE_REQUIRED",
                            "error",
                            &format!("{room}.slots.{index}"),
                            "Current 需要显式当前干员状态",
                        ));
                        None
                    }
                },
                _ => None,
            };
            let fia = primary.is_some_and(|id| name(id) == "菲亚梅塔");
            let role = if occupant["kind"] == "free" {
                free.push(index);
                "free-rest"
            } else if fia {
                "fiammetta"
            } else if dorm {
                "dorm-keeper"
            } else {
                "work"
            };
            let candidates = slot["replacements"]
                .as_array()
                .ok_or_else(|| anyhow!("{room}.slots.{index}.replacements 必须为列表"))?
                .iter()
                .map(|id| resolve(text(id)))
                .collect::<Vec<_>>();
            let mut out = json!({"roomId":room,"slotIndex":index,"occupant":occupant,
                                "primaryOperatorId":primary,"orderedCandidates":candidates});
            copy_if_present(&mut out, slot, "groupId");
            let mut all_candidates = Set::default();
            if kind == "trading" {
                all_candidates.extend(candidates.iter().map(|id| (*id).to_owned()));
            }
            let extras = array(&slot["groupBindings"]);
            if !extras.is_empty() {
                let mut bindings =
                    vec![json!({"group":text(&slot["groupId"]),"replacement":candidates})];
                for (column, binding) in extras.iter().enumerate() {
                    let group = text(&binding["groupId"]);
                    let mut replacements = vec![];
                    for (i, value) in array(&binding["replacements"]).iter().enumerate() {
                        let id = resolve(text(value));
                        if !all().contains_key(id) && !(id == "Free" && dorm && !group.is_empty()) {
                            unknown(
                                &mut self.diagnostics,
                                id,
                                format!(
                                    "{room}.slots.{index}.groupBindings.{column}.replacements.{i}"
                                ),
                            );
                        }
                        replacements.push(id);
                        if kind == "trading" {
                            all_candidates.insert(id.to_owned());
                        }
                    }
                    bindings.push(json!({"group":group,"replacement":replacements}));
                }
                out["groupBindings"] = Value::Array(bindings);
            }
            for (i, &id) in candidates.iter().enumerate() {
                if id == "Free"
                    && dorm
                    && truthy(&slot["groupId"])
                    && primary.is_some_and(|p| !p.is_empty())
                    && !fia
                {
                    continue;
                }
                if !all().contains_key(id) {
                    unknown(
                        &mut self.diagnostics,
                        id,
                        format!("{room}.slots.{index}.replacements.{i}"),
                    );
                }
            }
            if let Some(id) = primary.filter(|v| !v.is_empty()) {
                if !all().contains_key(id) {
                    unknown(
                        &mut self.diagnostics,
                        id,
                        format!("{room}.slots.{index}.occupant"),
                    );
                }
                if fia {
                    self.charging.push(json!({"roomId":room,"slotIndex":index,"operatorId":id,"orderedTargets":candidates}));
                }
                let morale = assumptions["operatorMorale"]
                    .get(id)
                    .filter(|v| !v.is_null())
                    .unwrap_or(&assumptions["initialMorale"]);
                self.operators.insert(
                    id.to_owned(),
                    json!({"operatorId":id,"morale":morale,"roomId":room,"slotIndex":index}),
                );
            }
            runners.extend(all_candidates.into_iter().filter(|id| runner(id, true)));
            out["role"] = role.into();
            if truthy(&slot["metadata"]) {
                out["metadata"] = slot["metadata"].clone();
            }
            slots.push(out);
        }
        if !free.is_empty() {
            self.rest_pools
                .push(json!({"roomId":room,"capacity":free.len(),"freeSlotIndices":free}));
        }
        if !runners.is_empty() {
            self.run_orders
                .push(json!({"roomId":room,"orderedOperatorIds":runners}));
        }
        let mut compiled = json!({"roomId":room,"type":kind,"level":facility["level"]});
        copy_if_present(&mut compiled, facility, "product");
        compiled["capacity"] = slots.len().into();
        compiled["slots"] = Value::Array(slots);
        self.rooms.push(compiled);
        Ok(())
    }

    fn check_targets(&mut self) {
        // A Current slot in a later room may satisfy a charge target.
        for target in &self.charging {
            for (i, id) in array(&target["orderedTargets"])
                .iter()
                .map(text)
                .enumerate()
            {
                if let Some(message) = charge_error(id, self.operators.contains_key(id)) {
                    let path = format!(
                        "{}.slots.{}.replacements.{i}",
                        text(&target["roomId"]),
                        target["slotIndex"]
                    );
                    self.diagnostics.push(diagnostic(
                        "INVALID_FIAMMETTA_TARGET",
                        "error",
                        &path,
                        &message,
                    ));
                }
            }
        }
    }
}

pub fn compile(workspace: &Value, assumptions: &Value) -> Result<Value> {
    let mut roster = Roster::default();
    let (mut settings, defaults) =
        initial_assumptions(workspace, assumptions, &mut roster.diagnostics)?;
    let main = &workspace["mainPlan"];
    let rules = policies(&main["conf"], &mut roster.diagnostics);
    for (_, facility) in plan_entries(&main["facilities"]) {
        if facility["level"].as_f64().is_some_and(|v| v > 0.) {
            roster.add_room(facility, &settings)?;
        }
    }
    roster.check_targets();
    let ids = roster.rest_pools.iter().flat_map(|pool| {
        array(&pool["freeSlotIndices"])
            .iter()
            .map(|i| format!("{}_{i}", text(&pool["roomId"])))
    });
    if let Err(err) = assumptions::check_dorm_order(&settings["dormOrder"], ids) {
        roster.diagnostics.push(diagnostic(
            "INVALID_ASSUMPTION",
            "error",
            "assumptions.dormOrder",
            &err.to_string(),
        ));
    }
    let compat = &workspace["compatibility"];
    settings["dataVersion"] = game_data_version().into();
    settings["compilerVersion"] = "1".into();
    settings["levelSource"] = if fields(&compat["unrecognizedFields"]["facility_levels"])
        .next()
        .is_some()
    {
        "saved-with-inferred-fallback"
    } else {
        "workspace-inferred"
    }
    .into();
    settings["importSource"] = compat["sourceVersion"]
        .as_str()
        .unwrap_or("workspace")
        .into();
    settings["defaultsApplied"] = defaults;
    let mut result = json!({"schemaVersion":1});
    result["rooms"] = Value::Array(roster.rooms);
    result["operators"] = Value::Object(roster.operators);
    result["restPools"] = Value::Array(roster.rest_pools);
    result["policies"] = rules;
    result["rawConf"] = main["conf"].clone();
    result["runOrderPolicies"] = Value::Array(roster.run_orders);
    result["fiammettaPolicies"] = Value::Array(roster.charging);
    result["diagnostics"] = Value::Array(roster.diagnostics);
    result["sourceWorkspace"] = workspace.clone();
    result["assumptions"] = settings;
    Ok(result)
}

#[cfg(test)]
mod tests;
