//! Phase execution: converge rules in memory, coalesce due tasks and install
//! the accepted configuration before any physical arrangement is attempted.
use super::{
    Backup, BackupContext, BackupResult, Scheduler, Selection, Task, inherit_refresh_rules,
    plans::timing,
};
use crate::{
    Plan, Set, World, micros,
    mower::{
        preview::{RecoveryBlocked, coalesce_backup_transition},
        queue::Kind,
        runtime::RuntimeError,
    },
};
use anyhow::{Result, ensure};
use serde_json::json;

impl Backup {
    pub(super) fn events(&mut self, w: &mut World, next: &[bool], phase: &str) {
        for (index, (&enabled, prev)) in next.iter().zip(&mut self.active).enumerate() {
            if enabled != *prev {
                w.events.push(
                    json!({"time":w.time,"type":"backup-plan","operators":[],"backupIndex":index,
                    "backupName":self.tables.plans[index].name,"active":enabled,"timing":phase}),
                );
                *prev = enabled;
            }
        }
    }

    pub fn activate(
        &mut self,
        s: &mut Scheduler,
        w: &mut World,
        conditions: &[bool],
        task: &mut Task,
    ) -> Result<()> {
        ensure!(conditions.len() == self.count, "副表条件长度不一致");
        if self.noop {
            return Ok(());
        }
        self.activate_config(s, w, conditions, task)
    }

    pub fn phase(
        &mut self,
        s: &mut Scheduler,
        w: &mut World,
        phase: &str,
        context: BackupContext,
    ) -> Result<BackupResult> {
        if !self.observe_phase(s, w) {
            return Ok(BackupResult::default());
        }
        if !self.alpha {
            return self.default_phase(s, w, phase, context);
        }
        let mut selected = self.select(w, &s.data);
        if selected.conditions == self.active {
            if selected.group_id != s.data.backup_group {
                let mut task = Task::new(Kind::NotSpecific, micros(w.time));
                task.details.backup_group = Some(selected.group_id);
                self.activate(s, w, &selected.conditions, &mut task)?;
            }
            return Ok(BackupResult::default());
        }
        let mut seen = vec![self.active.clone()];
        let mut current = s.data.clone();
        for _ in 0..64 {
            if selected.conditions == current.plan_conditions {
                return self.commit_transition(s, w, phase, context, current, selected);
            }
            if seen.contains(&selected.conditions) {
                w.diagnostics.push(json!({"code":"mower-backup-cycle","message":"副表条件在内存演算中出现循环，保持切换前状态"}));
                return Ok(BackupResult::default());
            }
            seen.push(selected.conditions.clone());
            current = self.swap(w, current, &selected.conditions, Some(&selected.group_id))?;
            selected = self.select(w, &current);
        }
        w.diagnostics.push(json!({"code":"mower-backup-cycle","message":"副表条件在 64 次演算内未收敛，保持切换前状态"}));
        Ok(BackupResult::default())
    }

    fn commit_transition(
        &mut self,
        s: &mut Scheduler,
        w: &mut World,
        phase: &str,
        context: BackupContext,
        mut current: super::Data,
        selection: Selection,
    ) -> Result<BackupResult> {
        let conditions = &selection.conditions;
        let pending: Vec<_> = s
            .queue
            .tasks
            .iter()
            .filter(|t| Some(t.id) != s.active_task)
            .cloned()
            .collect();
        let transition = match self.transition(
            w,
            &s.data,
            &mut current,
            &self.active,
            conditions,
            &s.data,
            &pending,
        ) {
            Ok(plan) => plan,
            Err(e)
                if e.is::<RecoveryBlocked>()
                    || matches!(
                        e.downcast_ref::<RuntimeError>(),
                        Some(RuntimeError::Preview(_))
                    ) =>
            {
                w.diagnostics
                    .push(json!({"code":"mower-backup-deferred","message":e.to_string()}));
                return Ok(BackupResult::default());
            }
            Err(e) => return Err(e),
        };
        let (plan, consumed) = coalesce_backup_transition(&current, &transition, &s.queue.tasks);
        let changed = !plan.is_empty();
        let time = context.custom_time_micros.unwrap_or_else(|| micros(w.time));
        let kind = if !changed {
            Kind::NotSpecific
        } else if plan.keys().any(|r| r.starts_with("dorm")) {
            Kind::ReOrder
        } else {
            Kind::SelfCorrection
        };
        let mut task = Task::new(kind, time);
        task.details.backup_group = Some(selection.group_id);
        if changed {
            task.plan = plan;
            task.metadata = "副表内存收敛".into();
            let request_names: Set = consumed
                .iter()
                .filter(|p| p.ordinary_coordination)
                .flat_map(|p| p.coordination_request_names.iter().cloned())
                .collect();
            task.ordinary_coordination = !request_names.is_empty();
            task.coordination_request_names = request_names.into_iter().collect();
            inherit_refresh_rules(&mut task, &consumed);
            task.details.backup_explicit_slots = self.explicit_slots(&self.active, conditions);
            for prev in &consumed {
                for slot in &prev.details.backup_explicit_slots {
                    let Some((room, index)) = slot.split_once('\0') else {
                        continue;
                    };
                    let Ok(i) = index.parse::<usize>() else {
                        continue;
                    };
                    if task.plan.get(room).and_then(|r| r.get(i))
                        == prev.plan.get(room).and_then(|r| r.get(i))
                    {
                        task.details.backup_explicit_slots.insert(slot.clone());
                    }
                }
            }
            s.queue
                .tasks
                .retain(|q| !consumed.iter().any(|t| t.id == q.id));
            s.queue.tasks.push(task.clone());
        }
        self.activate(s, w, conditions, &mut task)?;
        s.data.dorms = current.dorms;
        w.recovery_order.sync(&s.data);
        for event in w.events.iter_mut().rev().take(self.count) {
            if event["type"] == "backup-plan" && event["time"].as_f64() == Some(w.time) {
                event["timing"] = phase.into();
            }
        }
        let mut generated = vec![];
        if changed {
            s.update_task(&task);
            generated.push(task);
        }
        generated.push(Task::new(Kind::NotSpecific, time));
        Ok(BackupResult { changed, generated })
    }

    // The default scheduler honors both entry and exit timing for ungrouped
    // plans. Its recovery pool stays tied to the original physical Free beds.
    fn default_phase(
        &mut self,
        s: &mut Scheduler,
        w: &mut World,
        phase: &str,
        context: BackupContext,
    ) -> Result<BackupResult> {
        let mut selection = self.select(w, &s.data);
        if !self.grouped {
            let limit = timing(phase);
            for (i, enabled) in selection.conditions.iter_mut().enumerate() {
                let p = &self.tables.plans[i];
                if (if *enabled { p.enter } else { p.exit }) > limit {
                    *enabled = self.active[i];
                }
            }
        }
        let conditions = &selection.conditions;
        if *conditions == self.active && selection.group_id == self.active_group {
            return Ok(BackupResult::default());
        }
        let snapshot = self.snapshot(w, conditions, &selection.group_id)?;
        let mut generated = vec![];
        let mut restore = Plan::default();
        let time = context.custom_time_micros.unwrap_or_else(|| micros(w.time));
        for (i, p) in self.tables.plans.iter().enumerate() {
            if self.active[i] == conditions[i] {
                continue;
            }
            if conditions[i] {
                crate::compile::assert_backup_task_rooms(
                    &snapshot.schedule["sourceWorkspace"],
                    &p.task,
                )?;
                if !p.task.is_empty() {
                    let mut task = Task::new(Kind::NotSpecific, time);
                    task.plan = p.task.clone();
                    generated.push(task);
                }
            } else if context.restore_on_deactivate {
                for (room, row) in &p.task {
                    let Some(slots) = snapshot.config["mowerSourcePlan"][room].as_array() else {
                        continue;
                    };
                    for (index, name) in row.iter().enumerate() {
                        if name == "Current" {
                            continue;
                        }
                        if let Some(agent) =
                            slots.get(index).and_then(|slot| slot["agent"].as_str())
                        {
                            restore
                                .entry(room.clone())
                                .or_insert_with(|| vec!["Current".into(); slots.len()])[index] =
                                agent.into();
                        }
                    }
                }
            }
        }
        restore.retain(|_, row| row.iter().any(|n| n != "Current"));
        if !restore.is_empty() {
            let mut task = Task::new(Kind::NotSpecific, time);
            task.plan = restore;
            generated.push(task);
        }
        w.config = snapshot.config.clone();
        w.schedule = snapshot.schedule.clone();
        w.refresh_config()?;
        self.active_group = selection.group_id;
        self.events(w, conditions, phase);
        s.data.plan_conditions.clone_from(&self.active);
        s.refresh_after_config(w)?;
        let changed = !generated.is_empty();
        if !changed && context.append_empty_task {
            generated.push(Task::new(Kind::NotSpecific, micros(w.time)));
        }
        Ok(BackupResult { changed, generated })
    }
}
