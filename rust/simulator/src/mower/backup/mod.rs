//! Mower backup plans, groups, triggers and physical hand-off.
//! Adapted via backupPlans.ts from ArkMowers/arknights-mower (MIT, Copyright 2021 Nano).
mod expression;
mod groups;
mod overlay;
mod phase;
mod plans;
mod refresh;
mod replacements;
mod selection;
mod transition;
pub use super::runtime::{BackupContext, BackupResult};
use super::{data::Data, queue::Task, runtime::Scheduler};
use crate::{Map, Set, Value, World, catalog::get_operator_name};
use anyhow::{Result, ensure};
use expression::Expression;
pub use groups::{
    GroupTaskState, forced_group_covers, forced_work_groups, forced_work_return, held_rest_groups,
    sync_group_tasks,
};
use overlay::{Key, Snapshot};
use plans::Plans;
pub use refresh::{inherit_refresh_rules, merge_refresh_rule};
use std::{cell::RefCell, sync::Arc};

#[derive(Clone, Debug)]
pub struct Selection {
    pub group_id: Vec<String>,
    pub conditions: Vec<bool>,
}

#[derive(Clone, Default)]
pub struct Backup {
    pub noop: bool,
    pub observed: bool,
    pub count: usize,
    pub active: Vec<bool>,
    pub observation_names: Vec<String>,
    pub condition_observation_names: Vec<Vec<String>>,
    active_group: Vec<String>,
    observed_conditions: Option<Vec<bool>>,
    maintenance_start: Option<f64>,
    alpha: bool,
    grouped: bool,
    tables: Arc<Plans>,
    base: Arc<Value>,
    base_rooms: Arc<Map<Value>>,
    recovery_beds: Map<bool>,
    snapshots: RefCell<rustc_hash::FxHashMap<Key, Arc<Snapshot>>>,
    installed: Option<Key>,
}

fn room_context(schedule: &Value) -> Arc<Map<Value>> {
    let facilities = &schedule["sourceWorkspace"]["mainPlan"]["facilities"];
    Arc::new(
        facilities
            .as_object()
            .into_iter()
            .flatten()
            .map(|(room, f)| (room.clone(), serde_json::json!([f["type"], f["product"]])))
            .collect(),
    )
}

/// Inventory and observed product state are required even if a short circuit
/// skips the actual query for the current operator positions.
pub fn observation_flags(workspace: &Value) -> (bool, bool) {
    let c = &workspace["compatibility"];
    let mut inventory = false;
    let mut product = false;
    for plan in c["backupPlans"].as_array().into_iter().flatten() {
        if let Ok(expr) = Expression::compile(&plan["trigger"]) {
            inventory |= expr.flags.inventory;
            product |= expr.flags.product;
        }
    }
    for group in c["unrecognizedFields"]["backup_groups"]
        .as_array()
        .into_iter()
        .flatten()
    {
        if group["id"] != "default"
            && let Ok(expr) = Expression::compile(&group["trigger"])
        {
            inventory |= expr.flags.inventory;
        }
    }
    (inventory, product)
}

impl Backup {
    pub fn new(w: &mut World) -> Result<Self> {
        let tables = Plans::parse(&w.schedule["sourceWorkspace"])?;
        let alpha = w.config["mowerAlpha"] == true;
        let count = tables.plans.len();
        let grouped = !tables.groups.is_empty() || tables.plans.iter().any(|p| p.exclusive);
        let noop = count == 0 && !grouped;
        let active = vec![false; count];
        let active_group = vec!["default".to_string()];
        let base_rooms = room_context(&w.schedule);
        if noop {
            return Ok(Self {
                alpha,
                noop,
                active_group,
                base_rooms,
                ..Default::default()
            });
        }
        ensure!(
            alpha || tables.plans.iter().all(|p| p.group_tasks.is_empty()),
            "副表：绑组任务需要 Mower alpha 调度"
        );
        let start = w.schedule["assumptions"]["majorMaintenanceStartHours"].as_f64();
        if tables.flags.crafting {
            w.diagnostic(
                "MOWER_CRAFTING_PLAN_ASSUMPTION",
                "本次模拟按无自动养成合成计划处理，不模拟加工站材料准备与合成进度",
            );
        }
        if start.is_none() && tables.plans.iter().any(|p| p.flags.maintenance) {
            w.diagnostic(
                "MOWER_MAINTENANCE_ASSUMPTION",
                "未提供维护时间，本次模拟没有停服窗口",
            );
        }
        if tables.plans.iter().any(|p| p.flags.mastery) {
            w.diagnostic(
                "MOWER_MASTERY_PLAN_ASSUMPTION",
                "本次模拟固定为无未完成的训练计划且未在训练，不模拟训练进度或计划完成时刻",
            );
        }
        let maintenance_start = if tables.flags.maintenance {
            start
        } else {
            None
        };
        let assumptions = &w.schedule["assumptions"];
        for id in &tables.participants {
            let morale = *w.morale.entry(id.clone()).or_insert_with(|| {
                if get_operator_name(id) == "菲亚梅塔" {
                    16.
                } else {
                    assumptions["operatorMorale"][id]
                        .as_f64()
                        .or_else(|| assumptions["initialMorale"].as_f64())
                        .unwrap_or(24.)
                }
            });
            w.initial_morale.entry(id.clone()).or_insert(morale);
        }
        let group_names: Set = tables
            .groups
            .iter()
            .flat_map(|g| g.expr.names.iter().cloned())
            .collect();
        let mut observed: Set = tables
            .plans
            .iter()
            .flat_map(|p| p.names.iter().cloned())
            .collect();
        observed.extend(group_names.iter().cloned());
        let group_waitable = tables.groups.iter().all(|g| g.expr.flags.operators_only);
        let condition_observation_names = tables
            .plans
            .iter()
            .map(|p| {
                if !p.flags.operators_only || !group_waitable {
                    return vec![];
                }
                let mut names = p.names.clone();
                names.extend(group_names.iter().cloned());
                names.into_iter().collect()
            })
            .collect();
        let mut recovery_beds = Map::default();
        if !alpha {
            let original = crate::compile::runtime_config(&w.schedule)?;
            for bed in original["beds"].as_array().into_iter().flatten() {
                if let Some(id) = bed["id"].as_str() {
                    recovery_beds.insert(id.to_owned(), bed["vip"] == true);
                }
            }
        }
        let mut snapshots = rustc_hash::FxHashMap::default();
        let mut installed = None;
        if count == 0 {
            let key = (active.clone(), active_group.clone());
            snapshots.insert(
                key.clone(),
                Arc::new(Snapshot {
                    config: w.config.clone(),
                    schedule: w.schedule.clone(),
                    rooms: base_rooms.clone(),
                }),
            );
            installed = Some(key);
        }
        Ok(Self {
            noop,
            observed: tables.flags.observed(),
            count,
            active,
            active_group,
            alpha,
            grouped,
            base_rooms,
            observation_names: observed.into_iter().collect(),
            condition_observation_names,
            tables: Arc::new(tables),
            base: Arc::new(w.schedule.clone()),
            recovery_beds,
            maintenance_start,
            observed_conditions: None,
            snapshots: RefCell::new(snapshots),
            installed,
        })
    }
    pub fn init_data(&self, data: &mut Data) {
        data.plan_conditions.clone_from(&self.active);
        data.backup_group.clone_from(&self.active_group);
        if self.alpha && !self.noop {
            data.backup_explicit_tasks = self.tables.plans.iter().map(|p| p.task.clone()).collect();
            if self.tables.plans.iter().any(|p| !p.group_tasks.is_empty()) {
                data.backup_group_tasks = self
                    .tables
                    .plans
                    .iter()
                    .map(|p| p.group_tasks.clone())
                    .collect();
            }
        }
    }
}

#[cfg(test)]
mod tests;
