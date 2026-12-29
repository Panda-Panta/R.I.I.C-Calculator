//! Mower alpha 721c6c3 group and plan precedence. Selection is also used in
//! speculative shifts, which must not consume a live observation edge.
use super::{Backup, Data, Scheduler, Selection, expression::Expression};
use crate::{Set, World, hours, micros, mower::queue::Kind};

fn condition(
    expr: &Expression,
    label: &str,
    w: &World,
    data: &Data,
    time: f64,
    messages: &mut Vec<String>,
) -> bool {
    match expr.evaluate(w, Some(data), time) {
        Ok(enabled) => enabled,
        Err(e) => {
            let message = format!("条件「{label}」求值失败，本次不触发：{e}");
            if !messages.contains(&message) {
                messages.push(message);
            }
            false
        }
    }
}

fn record(w: &mut World, messages: Vec<String>) {
    for message in messages {
        w.diagnostic("MOWER_BACKUP_CONDITION_ERROR", &message);
    }
}

fn blocked(s: &Scheduler, w: &World) -> bool {
    let now = micros(w.time);
    s.queue.tasks.iter().any(|t| {
        t.kind == Kind::Fiammetta && s.active_task == Some(t.id)
            || t.execution_failure.is_none()
                && (t.backup_shift_active || t.kind == Kind::Fiammetta && t.time_micros <= now)
    })
}

impl Backup {
    pub fn select_with_diagnostics(
        &self,
        w: &World,
        data: &Data,
        messages: &mut Vec<String>,
    ) -> Selection {
        let time = if self.alpha {
            hours(data.now_micros)
        } else {
            w.time
        };
        let mut groups = Set::default();
        groups.insert("default".into());
        for g in &self.tables.groups {
            if condition(&g.expr, &g.name, w, data, time, messages)
                && !g.excluded.iter().any(|id| groups.contains(id))
            {
                groups.insert(g.id.clone());
            }
        }
        let mut conditions: Vec<_> = self
            .tables
            .plans
            .iter()
            .map(|p| {
                p.groups.iter().any(|id| groups.contains(id))
                    && condition(&p.expr, &p.name, w, data, time, messages)
            })
            .collect();
        if self.grouped {
            let mut occupied = Set::default();
            for incumbent in [true, false] {
                for (i, p) in self.tables.plans.iter().enumerate() {
                    if !conditions[i]
                        || !p.exclusive
                        || data.plan_conditions.get(i).copied().unwrap_or(false) != incumbent
                    {
                        continue;
                    }
                    let enabled = || p.groups.iter().filter(|id| groups.contains(*id));
                    if enabled().any(|id| occupied.contains(id)) {
                        conditions[i] = false;
                    } else {
                        occupied.extend(enabled().cloned());
                    }
                }
            }
        }
        Selection {
            group_id: groups.into_iter().collect(),
            conditions,
        }
    }

    pub fn select(&self, w: &mut World, data: &Data) -> Selection {
        let mut messages = vec![];
        let selected = self.select_with_diagnostics(w, data, &mut messages);
        record(w, messages);
        selected
    }

    fn signature(&self, w: &mut World, data: &Data) -> Vec<bool> {
        let mut messages = vec![];
        let plans = self
            .tables
            .plans
            .iter()
            .filter(|p| p.flags.observed())
            .map(|p| (&p.expr, &p.name));
        let groups = self
            .tables
            .groups
            .iter()
            .filter(|g| g.expr.flags.observed())
            .map(|g| (&g.expr, &g.name));
        let signature = plans
            .chain(groups)
            .map(|(expr, label)| condition(expr, label, w, data, w.time, &mut messages))
            .collect();
        record(w, messages);
        signature
    }

    pub(super) fn observe_phase(&mut self, s: &Scheduler, w: &mut World) -> bool {
        if self.noop || blocked(s, w) {
            return false;
        }
        if self.observed {
            self.observed_conditions = Some(self.signature(w, &s.data));
        }
        true
    }

    pub fn observation_wake_micros(&self, s: &Scheduler, w: &mut World) -> Option<i64> {
        if !self.observed || blocked(s, w) {
            return None;
        }
        let next = self.signature(w, &s.data);
        (self.observed_conditions.as_ref() != Some(&next)).then(|| micros(w.time))
    }

    pub fn next_condition_wake_micros(&self, data: &Data) -> Option<i64> {
        (self.alpha && (self.tables.flags.mood || self.maintenance_start.is_some()))
            .then(|| data.now_micros + 1_000_000)
    }

    pub fn next_idle_condition_wake_micros(&self, data: &Data) -> Option<i64> {
        (self.alpha
            && self
                .maintenance_start
                .is_some_and(|start| data.now_micros as f64 <= start * 3_600_000_000.))
        .then(|| data.now_micros + 1_000_000)
    }
}
