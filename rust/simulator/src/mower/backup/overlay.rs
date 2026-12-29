//! Resolve active plan overlays against the immutable main plan. A cached
//! configuration never owns live occupancy, observations or a production ledger.
use super::{Backup, Data, groups::validate_group_tasks, room_context};
use crate::{
    Map, Set, Value, World, compile,
    mower::data::{make_scheduling_data, normalize_recovery_beds},
    strings,
};
use anyhow::{Result, anyhow, ensure};
use serde_json::json;
use std::sync::Arc;

pub(super) struct Snapshot {
    pub schedule: Value,
    pub config: Value,
    pub rooms: Arc<Map<Value>>,
}
pub(super) type Key = (Vec<bool>, Vec<String>);

impl Backup {
    pub(super) fn snapshot(
        &self,
        w: &World,
        conditions: &[bool],
        group: &[String],
    ) -> Result<Arc<Snapshot>> {
        let key = (conditions.to_vec(), group.to_vec());
        if let Some(cached) = self.snapshots.borrow().get(&key) {
            return Ok(cached.clone());
        }
        let snapshot = Arc::new(self.compile_snapshot(w, conditions, group)?);
        self.snapshots.borrow_mut().insert(key, snapshot.clone());
        Ok(snapshot)
    }

    fn compile_snapshot(
        &self,
        w: &World,
        conditions: &[bool],
        group: &[String],
    ) -> Result<Snapshot> {
        ensure!(conditions.len() == self.count, "副表条件长度不一致");
        let base = &self.base;
        let mut workspace = base["sourceWorkspace"].clone();
        workspace["compatibility"]["backupPlans"] = json!([]);
        let mut settings = base["assumptions"].clone();
        let legacy_order = settings["dormOrder"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        let mut dorm_order = base["rawConf"]["dorm_order"]
            .as_str()
            .unwrap_or(&legacy_order)
            .to_owned();
        let mut maintenance_slots = Set::default();
        for (i, plan) in self.tables.plans.iter().enumerate() {
            if !conditions[i] {
                continue;
            }
            let maintenance = plan.expr.flags.maintenance
                || plan.maintenance_groups.iter().any(|id| group.contains(id));
            for (room, count) in &plan.rooms {
                compile::prepare_backup_room(&mut workspace, room, *count)?;
            }
            for slot in &plan.slots {
                workspace["mainPlan"]["facilities"][&slot.room]["slots"][slot.index] =
                    slot.value.clone();
                // Only the final explicit owner can pause a maintenance runner.
                let key = format!("{}\0{}", slot.room, slot.index);
                maintenance_slots.shift_remove(&key);
                if maintenance && compile::runner(&slot.agent, false) {
                    maintenance_slots.insert(key);
                }
            }
            for (room, (product, raw)) in &plan.products {
                workspace["mainPlan"]["facilities"][room]["product"] = Value::from(*product);
                workspace["compatibility"]["facilityMetadata"][room]["rawProduct"] = raw.clone();
            }
            let conf = &mut workspace["mainPlan"]["conf"];
            compile::merge_backup_config(conf, &plan.conf)?;
            if let Some(order) = conf["dorm_order"].as_str() {
                dorm_order = order.into();
            }
            for (k, v) in plan.settings.as_object().into_iter().flatten() {
                settings[k] = v.clone();
            }
        }
        compile::assert_backup_room_owners(&base["sourceWorkspace"], &workspace)?;
        if !legacy_order.is_empty() {
            dorm_order = legacy_order;
        }
        if self.alpha {
            let errors = compile::roster_errors(&workspace);
            ensure!(errors.is_empty(), "副表：{}", errors.join("；"));
            settings["dormOrder"] = Value::from("");
        }
        if w.options["production"]["droneTarget"] == "none" {
            settings["droneRoom"] = Value::Null;
        }
        let mut schedule = compile::compile(&workspace, &settings)?;
        schedule["assumptions"]["defaultsApplied"] = base["assumptions"]["defaultsApplied"].clone();
        if let Some(diags) = schedule["diagnostics"].as_array()
            && diags
                .iter()
                .any(|d| d["severity"] == "error" || d["code"] == "UNKNOWN_OPERATOR")
        {
            return Err(anyhow!(
                "副表：{}",
                diags
                    .iter()
                    .filter_map(|d| d["message"].as_str())
                    .collect::<Vec<_>>()
                    .join("；")
            ));
        }
        let mut config = compile::runtime_config(&schedule)?;
        if self.alpha {
            config["mowerAlpha"] = Value::Bool(true);
            config["mowerDormOrder"] = json!(compile::dorm_order(&dorm_order));
        }
        for key in ["availableIdleOperators", "mowerSingleRecoverySkillNames"] {
            if let Some(v) = w.config.get(key) {
                config[key] = v.clone();
            }
        }
        for key in [
            "adjustForRunOrders",
            "maintenance",
            "maintenanceEndMicros",
            "firstDailyResetMicros",
        ] {
            if let Some(v) = w.config["mowerTaskScheduling"].get(key) {
                config["mowerTaskScheduling"][key] = v.clone();
            }
        }
        config["mowerMaintenanceRunOrderPaused"] = Value::Bool(!maintenance_slots.is_empty());
        if !maintenance_slots.is_empty() {
            config["runOrderPolicies"] = json!([]);
        }
        if let Some(id) = config["fiammetta"]["operatorId"].as_str()
            && !w.catalog.has(id, "dorm_exchangeAp[000]")
        {
            config.as_object_mut().unwrap().shift_remove("fiammetta");
        }

        let mut primary = Set::default();
        let mut groups = Map::<usize>::default();
        for pos in config["positions"].as_array().into_iter().flatten() {
            let id = pos["primary"].as_str().unwrap_or_default();
            if !primary.insert(id.into()) {
                ensure!(!self.alpha, "副表：副表生效组合重复主班");
                let names = self
                    .tables
                    .plans
                    .iter()
                    .zip(conditions)
                    .filter(|(_, v)| **v)
                    .map(|(p, _)| p.name.as_str())
                    .collect::<Vec<_>>();
                return Err(anyhow!("副表：激活组合 {} 重复主班", names.join("、")));
            }
            if !self.alpha
                && pos["dormitory"] != true
                && pos["permanent"] != true
                && let Some(g) = pos["group"].as_str().filter(|g| !g.is_empty())
            {
                *groups.entry(g.to_owned()).or_default() += 1;
            }
        }
        let mut managed = 0;
        if self.alpha {
            normalize_recovery_beds(&mut config);
        }
        for bed in config["beds"].as_array_mut().into_iter().flatten() {
            if self.alpha {
                bed["managedRecovery"] = Value::Bool(true);
            } else {
                let vip = self
                    .recovery_beds
                    .get(bed["id"].as_str().unwrap_or_default());
                bed["managedRecovery"] = Value::Bool(vip.is_some());
                bed["vip"] = Value::Bool(vip.copied().unwrap_or(false));
                managed += usize::from(vip.is_some());
            }
        }
        for (g, count) in groups {
            ensure!(
                count <= managed,
                "副表：{g} 分组需要 {count} 个休息床位，副表仅提供 {managed} 个"
            );
        }
        let rooms = room_context(&schedule);
        Ok(Snapshot {
            schedule,
            config,
            rooms,
        })
    }

    pub fn exhaust_room_context(&self, w: &World, data: &Data) -> Result<Arc<Map<Value>>> {
        if self.noop {
            return Ok(self.base_rooms.clone());
        }
        Ok(self
            .snapshot(w, &data.plan_conditions, &data.backup_group)?
            .rooms
            .clone())
    }

    pub fn swap(
        &self,
        w: &World,
        data: Data,
        conditions: &[bool],
        group: Option<&[String]>,
    ) -> Result<Data> {
        let group = group.unwrap_or(&data.backup_group);
        if self.noop && conditions.is_empty() && group == data.backup_group {
            return Ok(data);
        }
        let snapshot = self.snapshot(w, conditions, group)?;
        // Never copy events or the ledger into a speculative shift. Registration
        // can discover operators and adjust upper limits, so morale is private.
        let mut projected = World {
            config: snapshot.config.clone(),
            time: w.time,
            catalog: w.catalog.clone(),
            morale: w.morale.clone(),
            initial_morale: w.initial_morale.clone(),
            ..Default::default()
        };
        projected.refresh_config()?;
        let mut next = make_scheduling_data(&mut projected, Some(&data));
        next.plan_conditions = conditions.to_vec();
        next.backup_group = group.to_vec();
        validate_group_tasks(&next)?;
        Ok(next)
    }

    pub(super) fn activate_config(
        &mut self,
        s: &mut super::Scheduler,
        w: &mut World,
        conditions: &[bool],
        task: &mut super::Task,
    ) -> Result<()> {
        use super::{
            super::correction::{exhaust_task_signatures, invalidate_exhaust_tasks},
            refresh::capture_refresh_rules,
        };
        let group = task
            .details
            .backup_group
            .as_deref()
            .unwrap_or(&self.active_group);
        let key = (conditions.to_vec(), group.to_vec());
        if self.installed.as_ref() == Some(&key) {
            return Ok(());
        }
        let before_rooms = self.exhaust_room_context(w, &s.data)?;
        let exhaust = exhaust_task_signatures(&s.data, &s.queue.tasks, &before_rooms);
        let snapshot = self.snapshot(w, conditions, group)?;
        let previous = s.data.clone();
        let old_drained = strings(&w.config["mowerSourceRules"]["refreshDrained"]);
        self.active_group = key.1.clone();
        self.events(w, conditions, "END");
        w.config = snapshot.config.clone();
        w.schedule = snapshot.schedule.clone();
        w.refresh_config()?;
        s.refresh_after_config(w)?;
        s.data.plan_conditions.clone_from(&self.active);
        s.data.backup_group.clone_from(&self.active_group);
        invalidate_exhaust_tasks(&s.data, &mut s.queue.tasks, &exhaust, &snapshot.rooms);
        capture_refresh_rules(
            task,
            &previous,
            &s.data,
            &old_drained,
            &strings(&w.config["mowerSourceRules"]["refreshDrained"]),
        );
        self.installed = Some(key);
        Ok(())
    }
}
