//! Ordinary Mower shifts, recovery and replacement checks.
//! Based on the local TypeScript adaptation of ArkMowers/arknights-mower
//! c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
use super::{
    data::Data,
    meta,
    queue::{Kind, Queue, SchedulingOptions, Task},
    runtime::{RuntimeError, Scheduler},
};
use crate::{Host, Map, Plan, Set, World, hours, micros, strings};
use anyhow::Result;

mod admission;
mod check;
mod coordination;
mod exhaust;
mod ranking;
mod reorder;

/// Reuse registration indices and scratch buffers for checks and ordinary
/// shifts. A configuration refresh replaces the roster and resets this cache.
/// Shared bindings are evaluated against live group transitions.
#[derive(Default, Debug)]
pub struct ReplacementCache {
    roster: Option<(u64, usize, usize)>,
    candidates: Vec<usize>,
    shared: bool,
    planning: ranking::PlanningIndex,
    targets_revision: Option<u64>,
    targets: Vec<String>,
    bed_occupants: Vec<usize>,
}

pub use admission::get_resting_plan;
pub use check::{invalidate_replacement_checks, run_replacement_check, sync_replacement_checks};
pub use coordination::{
    Reservations, coordination_primary_replacement, coordination_request_fulfilled,
    plan_preferred_replacement_restore, plan_replacement_handoff, recall_can_sustain,
    recall_mood_admissible, replacement_dependency_names, replacement_reservations,
};
pub use exhaust::{
    exhaust_groups, ordinary_coordination_needed, pending_exhaust, pending_exhaust_index,
};
pub use reorder::try_reorder;

#[derive(Clone, Default)]
pub struct RestingOptions<'a> {
    pub request_names: Option<Vec<String>>,
    pub urgent_exhaust: bool,
    pub urgent_recovery_pending_supporters: Set,
    pub returning: Set,
    pub returning_groups: Set,
    pub tasks: Vec<Task>,
    pub fia_targets: Vec<String>,
    pub has_active_mastery: bool,
    pub mastery_busy: Set,
    pub dorm_replacements: Option<Set>,
    pub reserved_names: Set,
    pub reserved_slots: Set,
    pub priority_scheduling: SchedulingOptions,
    pub dorm_admissions: Map<String>,
    pub diagnostics: SolverDiagnostics,
    pub world: Option<&'a World>,
    pub host: Option<&'a Host>,
}

#[derive(Clone, Debug, Default)]
pub struct SolverDiagnostics(Vec<(&'static str, String)>);

impl SolverDiagnostics {
    pub fn on_blocked(&mut self, data: &Data, names: &[String]) {
        let Some(op) = names.first().and_then(|name| data.operators.get(name)) else {
            return;
        };
        let key = if op.group.is_empty() {
            format!("slot:{}_{}", op.room, op.index)
        } else {
            format!("group:{}", op.group)
        };
        self.0.push((
            "group-blocked",
            format!(
                "{key}: insufficient available candidates or beds; original occupants retained"
            ),
        ));
    }
    pub fn extend(&mut self, other: Self) {
        self.0.extend(other.0)
    }
}

pub fn apply_solver_diagnostics(w: &mut World, diagnostics: SolverDiagnostics) {
    for (code, message) in diagnostics.0 {
        if code == "group-blocked" {
            w.diagnostic(code, &message);
        } else {
            w.diagnostics
                .push(serde_json::json!({"code":code,"message":message}));
        }
    }
}

fn has_dorm_group(data: &Data) -> bool {
    data.plan.iter().any(|(room, row)| {
        room.starts_with("dorm")
            && row.iter().any(|name| {
                data.operators
                    .get(name)
                    .is_some_and(|op| !op.group.is_empty())
            })
    })
}

pub fn dorm_replacements(data: &Data) -> Set {
    // Only a configured group owner can have a cover in a dorm.
    if !has_dorm_group(data) {
        return Set::default();
    }
    data.operators
        .values()
        .filter(|op| op.is_resting() && super::correction::is_dorm_replacement(data, &op.name))
        .map(|op| op.name.clone())
        .collect()
}

/// Ordinary planning needs the active reservations as they existed before
/// metadata derives new tasks. The other solver settings are needed only by
/// previews and exhaust support, so avoid copying their maps on each wake.
fn ordinary_options<'a>(
    s: &Scheduler,
    w: &'a World,
    host: &'a Host,
    active: Option<&Task>,
) -> RestingOptions<'a> {
    let pending = s.reservation_tasks(s.active_task);
    let reservations = replacement_reservations(
        &s.data,
        &pending,
        active.map_or(&[], |t| t.details.urgent_recovery_request_names.as_slice()),
    );
    RestingOptions {
        world: Some(w),
        host: Some(host),
        reserved_names: reservations.reserved_names,
        reserved_slots: reservations.reserved_slots,
        mastery_busy: s.data.busy_resting_names.clone(),
        ..Default::default()
    }
}

pub fn build_solver_options<'a>(s: &Scheduler, w: &'a World, host: &'a Host) -> RestingOptions<'a> {
    let active = s
        .active_task
        .and_then(|id| s.queue.tasks.iter().find(|t| t.id == id));
    RestingOptions {
        urgent_recovery_pending_supporters: meta::urgent_pending_supporters(&s.queue.tasks),
        urgent_exhaust: active.is_some_and(|t| {
            !t.ordinary_coordination && (t.kind == Kind::ExhaustOff || t.exhaust_support)
        }),
        fia_targets: strings(&w.config["fiammetta"]["orderedTargets"]),
        priority_scheduling: s.scheduling.clone(),
        dorm_replacements: Some(dorm_replacements(&s.data)),
        ..ordinary_options(s, w, host, active)
    }
}

fn plan_metadata(data: &mut Data, q: &mut Queue, options: &RestingOptions) -> Result<()> {
    if let (Some(w), Some(h)) = (options.world, options.host) {
        meta::plan_metadata(
            data,
            q,
            Some(&|d, retained, candidate, pending| {
                super::preview::verified_recovery_dependency_return(
                    d, retained, candidate, pending, w, h,
                )
            }),
        )
    } else {
        meta::plan_metadata(data, q, None)
    }
}

pub fn resting(data: &mut Data, q: &mut Queue, options: &mut RestingOptions) -> Result<Plan> {
    ranking::resting(data, q, options, false, None)
}

pub fn plan_ordinary(s: &mut Scheduler, w: &mut World, host: &mut Host) -> Result<Option<Plan>> {
    let active = s
        .active_task
        .and_then(|id| s.queue.tasks.iter().find(|t| t.id == id));
    let mut options = ordinary_options(s, w, host, active);
    if !s.data.alpha {
        options.dorm_replacements = Some(dorm_replacements(&s.data));
    }
    let cache = &mut s.replacement_cache;
    if cache.targets_revision != Some(w.config_revision) {
        cache.targets_revision = Some(w.config_revision);
        cache.targets = strings(&w.config["fiammetta"]["orderedTargets"]);
    }
    options.fia_targets = std::mem::take(&mut cache.targets);
    if s.data.alpha {
        cache.planning.prepare(&s.data, s.config_revision);
    }
    let result = plan_ordinary_inner(&mut s.data, &mut s.queue, &mut options, Some(cache));
    cache.targets = options.fia_targets;
    let diagnostics = options.diagnostics;
    apply_solver_diagnostics(w, diagnostics);
    result
}

pub fn plan_ordinary_with(
    data: &mut Data,
    q: &mut Queue,
    options: &mut RestingOptions,
) -> Result<Option<Plan>> {
    plan_ordinary_inner(data, q, options, None)
}

fn plan_ordinary_inner(
    data: &mut Data,
    q: &mut Queue,
    options: &mut RestingOptions,
    mut cache: Option<&mut ReplacementCache>,
) -> Result<Option<Plan>> {
    if q.tasks
        .iter()
        .any(|t| t.execution_failure.is_none() && t.kind == Kind::ShiftOff)
    {
        return Ok(None);
    }
    let restores = |q: &Queue| {
        q.tasks
            .iter()
            .filter(|t| t.preferred_replacement_restore)
            .count()
    };
    let before = if data.alpha { restores(q) } else { 0 };
    let planned = plan_metadata(data, q, options).and_then(|()| {
        let prepared = !data.alpha || restores(q) <= before;
        ranking::resting(
            data,
            q,
            options,
            prepared,
            cache.as_deref_mut().map(|c| &mut c.planning),
        )
    });
    let mut plan = match planned {
        Ok(plan) => plan,
        Err(e)
            if matches!(
                e.downcast_ref::<RuntimeError>(),
                Some(RuntimeError::Fatal(_))
            ) =>
        {
            return Err(e);
        }
        Err(e) => {
            options
                .diagnostics
                .0
                .push(("mower-plan-solver-exception", e.to_string()));
            Plan::default()
        }
    };
    if !data.alpha && data.policy.experimental_dorm_logic {
        anyhow::bail!("Experimental recovery prioritization requires its source port")
    }
    if let Some(reorder) =
        reorder::try_reorder_indexed(data, &plan, cache.map(|c| &mut c.bed_occupants))
            .filter(|p| !p.is_empty())
    {
        if plan.is_empty() {
            q.tasks.push(Task {
                plan: reorder,
                ..Task::new(Kind::NotSpecific, data.now_micros)
            });
        } else {
            // TypeScript shares the plan with the just-created shift task.
            // The two Rust maps already agree on every preexisting destination.
            if let Some(t) = q.tasks.last_mut().filter(|t| t.kind == Kind::ShiftOff) {
                overlay(&mut t.plan, &reorder);
            }
            for (room, row) in reorder {
                if let Some(dest) = plan.get_mut(&room) {
                    if dest.len() < row.len() {
                        dest.resize(row.len(), "Current".into());
                    }
                    for (target, name) in dest.iter_mut().zip(row) {
                        if name != "Current" {
                            *target = name;
                        }
                    }
                } else {
                    plan.insert(room, row);
                }
            }
        }
    }
    Ok(Some(plan))
}

pub fn planning_has_near_task(data: &Data, q: &Queue, options: &SchedulingOptions) -> bool {
    let limit = micros(hours(data.now_micros + 15_000_000));
    q.tasks.iter().any(|t| {
        t.execution_failure.is_none()
            && (options.adjust_for_run_orders || !t.is_run_order())
            && t.time_micros < limit
    })
}

/// Write only explicit destinations. A Current marker must not undo an earlier change.
fn overlay(target: &mut Plan, source: &Plan) {
    for (room, row) in source {
        let Some(dest) = target.get_mut(room) else {
            target.insert(room.clone(), row.clone());
            continue;
        };
        if dest.len() < row.len() {
            dest.resize(row.len(), "Current".into())
        }
        for (slot, name) in dest.iter_mut().zip(row) {
            if name != "Current" {
                slot.clone_from(name)
            }
        }
    }
}

fn write_slot(plan: &mut Plan, room: &str, length: usize, index: usize, name: &str) {
    if let Some(row) = plan.get_mut(room) {
        if index >= row.len() {
            row.resize_with(index + 1, || "Current".into())
        }
        name.clone_into(&mut row[index]);
    } else {
        let row = (0..length.max(index + 1))
            .map(|i| {
                if i == index {
                    name.to_owned()
                } else {
                    "Current".into()
                }
            })
            .collect();
        plan.insert(room.to_owned(), row);
    }
}

fn slot<'a>(plan: &'a Plan, room: &str, index: impl TryInto<usize>) -> Option<&'a str> {
    plan.get(room)?
        .get(index.try_into().ok()?)
        .map(String::as_str)
}

#[cfg(test)]
mod tests;
