//! Task identity, queue admission and dispatch. Based on Mower's scheduler_task.py
//! and base_schedule.py, c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
use crate::{Map, Plan, Set, Value, hours, micros};
use std::sync::atomic::{AtomicU64, Ordering};

mod admission;
mod beds;
mod confirmation;
mod failure;
mod guard;
mod kind;
mod maintenance;
mod orders;
mod protection;
mod releases;
mod scheduling;
#[cfg(test)]
mod tests;
mod wake;

pub use admission::*;
pub use beds::*;
pub use confirmation::*;
pub use failure::*;
pub use kind::Kind;
pub use maintenance::*;
pub use orders::*;
pub use protection::*;
pub use releases::*;
pub use scheduling::*;
pub use wake::*;

pub type ReleaseTargets = Map<(String, usize)>;

#[derive(Clone, Debug, Default)]
pub struct BackupRefreshRule {
    pub drained: bool,
    pub trading: (bool, Vec<String>),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct BackupGroupRequest {
    pub group: String,
    pub action: String,
    pub mode: String,
    pub backup: usize,
}

#[derive(Clone, Debug, Default)]
pub struct PreviewReturnVeto {
    pub conditions: Vec<usize>,
    pub names: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReplacementCheckTarget {
    pub room: String,
    pub index: usize,
    pub owner: String,
    pub cover: String,
}

pub type CheckObservation = (String, i32, Option<f64>, Option<i64>, Option<f64>);
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ReplacementCheckSnapshot {
    pub target: ReplacementCheckTarget,
    pub environment: String,
    pub observations: Map<CheckObservation>,
    pub reservations: (Vec<String>, Vec<String>),
    pub room_observations: Map<Value>,
    pub revision: usize,
}

#[derive(Clone, Debug, Default)]
pub struct ReplacementCheckFailure {
    pub reason: String,
    pub dependency: bool,
    pub snapshot: ReplacementCheckSnapshot,
}

#[derive(Clone, Debug, Default)]
pub struct ReplacementCheckState {
    pub target: ReplacementCheckTarget,
    pub revision: usize,
    /// Absent means a legacy task deadline. Some(None) is explicitly unscheduled.
    pub deadline_micros: Option<Option<i64>>,
    pub read_after_micros: Option<i64>,
    pub source: Option<ReplacementCheckSnapshot>,
    pub failure: Option<ReplacementCheckFailure>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TaskFailureSnapshot {
    pub intent: String,
    pub observations: Map<(String, i32, Option<i64>)>,
}

#[derive(Clone, Debug, Default)]
pub struct ExecutionFailure {
    pub reason: String,
    pub rooms: Vec<String>,
    pub snapshot: TaskFailureSnapshot,
    pub(crate) checked: Option<std::sync::Arc<guard::RetryInputs>>,
}

/// Clones preserve identity so projections and suspended executions can be
/// reconciled even after a stable sort. Independently created tasks get fresh IDs.
#[derive(Clone, Debug)]
pub struct Task {
    pub id: u64,
    pub kind: Kind,
    pub time_micros: i64,
    pub plan: Plan,
    pub metadata: String,
    pub adjusted: bool,
    pub strict_mood_limit: bool,
    pub mood_limit: Option<f64>,
    pub wake_only_completion: bool,
    // Most scheduled actions never need a failure or replacement snapshot.
    // Keep both off the queue's contiguous, frequently sorted task records.
    pub execution_failure: Option<Box<ExecutionFailure>>,
    pub replacement_check: Option<Box<ReplacementCheckState>>,
    pub execution_retained: bool,
    pub derived_correction: bool,
    pub initial_staffing: bool,
    pub correction_skip_dorm: bool,
    pub arrangement_started: bool,
    pub product_shift_locked: bool,
    pub ordinary_coordination: bool,
    pub exhaust_support: bool,
    pub coordination_request_names: Vec<String>,
    pub preferred_replacement_restore: bool,
    pub coordination_dependency_wait: bool,
    pub backup_shift_active: bool,
    pub simple_dorm_fill: bool,
    pub advance_support_swap: bool,
    // These two records are rebuilt much more often than the other
    // optional payloads. A due time needs no heap storage. Recycling a
    // shift can reuse a version map without cloning unrelated metadata.
    pub observed_order_due_micros: Option<i64>,
    pub recovery_position_versions: std::sync::Arc<Map<usize>>,
    pub details: TaskDetails,
}

/// Infrequent backup, coordination and dorm payloads stay out of the hot
/// queue. A preview borrows them until its first change. A task without any
/// related action reads a shared immutable default and allocates nothing.
#[derive(Clone, Debug, Default)]
pub struct TaskExtra {
    pub preview_return_veto: Option<PreviewReturnVeto>,
    pub group_shift_transitions: Map<bool>,
    pub group_shift_expected: Map<String>,
    pub urgent_recovery_request_names: Vec<String>,
    pub urgent_recovery_support_names: Vec<String>,
    pub urgent_recovery_reserved_names: Vec<String>,
    pub urgent_recovery_reserved_slots: Vec<String>,
    pub backup_group_request: Option<BackupGroupRequest>,
    pub waiting_forced_rest: Option<Vec<String>>,
    pub backup_refresh_rules: Option<Map<BackupRefreshRule>>,
    pub backup_explicit_slots: Set,
    pub backup_group: Option<Vec<String>>,
    pub backup_shift_intent: Option<Plan>,
    pub backup_shift_conditions: Option<Vec<bool>>,
    pub dorm_fill_plan: Plan,
    pub arrangement_retry_due_micros: Option<i64>,
    pub dorm_recovery_restore: Vec<String>,
    pub arrangement_retry_room: Option<String>,
    pub arrangement_retry_count: Option<usize>,
    pub dorm_mood_residents: Vec<String>,
    pub idle_dorm_search_names: Plan,
    pub idle_dorm_shift_groups: Option<Plan>,
    pub release_targets: Option<ReleaseTargets>,
    pub release_start_micros: Option<i64>,
    pub mood_limit_deadline_micros: Option<i64>,
    pub product_lock_names: Set,
    pub product_lock_slots: Set,
}

#[derive(Clone, Debug, Default)]
pub struct TaskDetails(Option<std::sync::Arc<TaskExtra>>);
impl std::ops::Deref for TaskDetails {
    type Target = TaskExtra;
    fn deref(&self) -> &Self::Target {
        static EMPTY: std::sync::LazyLock<TaskExtra> = std::sync::LazyLock::new(TaskExtra::default);
        match self.0.as_deref() {
            Some(e) => e,
            None => &EMPTY,
        }
    }
}
impl std::ops::DerefMut for TaskDetails {
    fn deref_mut(&mut self) -> &mut Self::Target {
        std::sync::Arc::make_mut(self.0.get_or_insert_with(Default::default))
    }
}

impl Default for Task {
    fn default() -> Self {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        Self {
            id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
            kind: Default::default(),
            time_micros: Default::default(),
            plan: Default::default(),
            metadata: Default::default(),
            observed_order_due_micros: None,
            recovery_position_versions: Self::empty_versions(),
            details: TaskDetails::default(),
            adjusted: Default::default(),
            strict_mood_limit: Default::default(),
            mood_limit: Default::default(),
            wake_only_completion: Default::default(),
            execution_failure: Default::default(),
            replacement_check: Default::default(),
            execution_retained: Default::default(),
            derived_correction: Default::default(),
            initial_staffing: Default::default(),
            correction_skip_dorm: Default::default(),
            arrangement_started: Default::default(),
            product_shift_locked: Default::default(),
            ordinary_coordination: Default::default(),
            exhaust_support: Default::default(),
            coordination_request_names: Default::default(),
            preferred_replacement_restore: Default::default(),
            coordination_dependency_wait: Default::default(),
            backup_shift_active: Default::default(),
            simple_dorm_fill: Default::default(),
            advance_support_swap: Default::default(),
        }
    }
}

impl Task {
    pub(crate) fn empty_versions() -> std::sync::Arc<Map<usize>> {
        static EMPTY: std::sync::LazyLock<std::sync::Arc<Map<usize>>> =
            std::sync::LazyLock::new(Default::default);
        std::sync::Arc::clone(&EMPTY)
    }
    pub fn new(kind: Kind, time_micros: i64) -> Self {
        Self {
            kind,
            time_micros,
            ..Self::default()
        }
    }
    pub fn time(&self) -> f64 {
        hours(self.time_micros)
    }
    pub fn set_time(&mut self, time: f64) {
        self.time_micros = micros(time);
    }
    pub fn retains_execution(&self) -> bool {
        self.execution_failure.is_some() || self.execution_retained
    }
    pub fn is_run_order(&self) -> bool {
        self.kind.is_run_order()
    }
    pub fn release_dorm_targets(&self) -> ReleaseTargets {
        if self.kind != Kind::ReleaseDorm {
            return ReleaseTargets::default();
        }
        if let Some(targets) = &self.details.release_targets {
            return targets
                .iter()
                .filter(|(_, (room, index))| {
                    self.plan
                        .get(room)
                        .and_then(|row| row.get(*index))
                        .is_some_and(|entry| entry == "Free")
                })
                .map(|(name, position)| (name.clone(), position.clone()))
                .collect();
        }
        if self.metadata.is_empty() || self.metadata.contains(',') {
            return ReleaseTargets::default();
        }
        let mut free = self.plan.iter().flat_map(|(room, row)| {
            row.iter()
                .enumerate()
                .filter(|(_, name)| *name == "Free")
                .map(move |(i, _)| (room, i))
        });
        match (free.next(), free.next()) {
            (Some((room, index)), None) => [(self.metadata.clone(), (room.clone(), index))]
                .into_iter()
                .collect(),
            _ => ReleaseTargets::default(),
        }
    }

    pub fn remove_release_dorm_operator(&mut self, name: &str) {
        let mut targets = self.release_dorm_targets();
        if let Some((room, index)) = targets.shift_remove(name) {
            let row = &mut self.plan[&room];
            row[index] = "Current".to_owned();
            if row.iter().all(|name| name == "Current") {
                self.plan.shift_remove(&room);
            }
        }
        self.metadata = targets
            .keys()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join(",");
        self.details.release_targets = Some(targets);
    }

    pub fn equals(&self, other: &Self) -> bool {
        self.kind == other.kind
            && self.time_micros.abs_diff(other.time_micros) < 1_500_000
            && self.plan == other.plan
    }
}

#[derive(Clone, Debug)]
pub struct Query<'a> {
    pub kind: Option<Kind>,
    pub time_micros: Option<i64>,
    pub comparison: char,
    pub metadata: &'a str,
    pub ignore_run_orders: bool,
}

impl Default for Query<'_> {
    fn default() -> Self {
        Self {
            kind: None,
            time_micros: None,
            comparison: '<',
            metadata: "",
            ignore_run_orders: false,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Queue {
    pub tasks: Vec<Task>,
}
impl std::ops::Deref for Queue {
    type Target = Vec<Task>;
    fn deref(&self) -> &Self::Target {
        &self.tasks
    }
}
impl std::ops::DerefMut for Queue {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.tasks
    }
}

impl Queue {
    pub fn sort(&mut self) {
        self.tasks
            .sort_by_key(|task| (task.execution_failure.is_some(), task.time_micros));
    }
    pub fn first_active(&self) -> Option<&Task> {
        self.tasks.iter().find(|t| t.execution_failure.is_none())
    }
    pub fn find(&self, query: Query<'_>) -> Option<&Task> {
        self.tasks.iter().find(|task| {
            if task.execution_failure.is_some()
                || query.ignore_run_orders && task.is_run_order()
                || query.kind.is_some_and(|k| task.kind != k)
            {
                return false;
            }
            let time_matches = match (query.comparison, query.time_micros) {
                ('=', Some(time)) => task.time_micros.abs_diff(time) < 1_500_000,
                ('=', None) => false,
                (_, None) => true,
                ('>', Some(time)) => task.time_micros > time,
                (_, Some(time)) => task.time_micros < time,
            };
            time_matches && (query.metadata.is_empty() || task.metadata.contains(query.metadata))
        })
    }
    pub fn consume(&mut self, id: u64) {
        self.tasks.retain(|task| task.id != id);
    }
    pub fn remove_derived(&mut self, experimental: bool) {
        self.tasks.retain(|task| {
            task.details.backup_group_request.is_some()
                || task.retains_execution()
                || task.backup_shift_active
                || !task.details.group_shift_expected.is_empty()
                || !matches!(task.kind, Kind::ShiftOn | Kind::ReleaseDorm)
                || experimental && task.product_shift_locked
        });
    }
    pub fn ensure_fallback(
        &mut self,
        now_micros: i64,
        adjust_for_run_orders: bool,
    ) -> Option<&Task> {
        let at = now_micros + 9_000_000_000;
        if self
            .find(Query {
                time_micros: Some(at),
                ignore_run_orders: !adjust_for_run_orders,
                ..Query::default()
            })
            .is_some()
            || !adjust_for_run_orders
                && self
                    .tasks
                    .iter()
                    .any(|t| !t.is_run_order() && t.time_micros == at)
        {
            return None;
        }
        self.tasks.push(Task::new(Kind::NotSpecific, at));
        self.tasks.last()
    }
}

const SECOND: i64 = 1_000_000;
const MINUTE: i64 = 60 * SECOND;

fn minutes(value: f64) -> i64 {
    micros(value / 60.)
}

#[derive(Clone, Debug)]
pub struct SchedulingOptions {
    pub adjust_for_run_orders: bool,
    pub run_order_delay_minutes: Option<f64>,
    pub execution_minutes: Option<f64>,
    pub configured_delay_minutes: Option<f64>,
    pub enable_mastery: bool,
    pub experimental: bool,
    pub alpha: bool,
    pub merge_interval_minutes: Option<f64>,
    pub maintenance: Option<(i64, i64)>,
    pub dorm_durations: Map<Vec<f64>>,
    pub first_daily_reset_micros: Option<i64>,
    pub maintenance_end_micros: Option<i64>,
}

impl Default for SchedulingOptions {
    fn default() -> Self {
        Self {
            adjust_for_run_orders: true,
            run_order_delay_minutes: None,
            execution_minutes: None,
            configured_delay_minutes: None,
            enable_mastery: true,
            experimental: false,
            alpha: false,
            merge_interval_minutes: None,
            maintenance: None,
            dorm_durations: Map::default(),
            first_daily_reset_micros: None,
            maintenance_end_micros: None,
        }
    }
}

impl SchedulingOptions {
    pub fn from_world(w: &crate::World) -> Self {
        Self::from_config(&w.config["mowerTaskScheduling"])
    }

    pub fn from_config(value: &Value) -> Self {
        let time = |n: &Value| n.as_i64().or_else(|| n.as_f64().map(|v| v as i64));
        Self {
            adjust_for_run_orders: value["adjustForRunOrders"].as_bool().unwrap_or(true),
            run_order_delay_minutes: value["runOrderDelayMinutes"].as_f64(),
            execution_minutes: value["executionMinutes"].as_f64(),
            configured_delay_minutes: value["configuredDelayMinutes"].as_f64(),
            enable_mastery: value["enableMastery"].as_bool().unwrap_or(true),
            experimental: value["experimental"].as_bool().unwrap_or(false),
            alpha: value["alpha"].as_bool().unwrap_or(false),
            merge_interval_minutes: value["mergeIntervalMinutes"].as_f64(),
            maintenance: time(&value["maintenance"][0]).zip(time(&value["maintenance"][1])),
            dorm_durations: value["dormDurations"]
                .as_object()
                .into_iter()
                .flatten()
                .map(|(room, durations)| {
                    (
                        room.clone(),
                        durations
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_f64)
                            .collect(),
                    )
                })
                .collect(),
            first_daily_reset_micros: time(&value["firstDailyResetMicros"]),
            maintenance_end_micros: time(&value["maintenanceEndMicros"]),
        }
    }

    fn delay(&self) -> f64 {
        self.run_order_delay_minutes.unwrap_or(5.)
    }
    fn execution(&self) -> f64 {
        self.execution_minutes.unwrap_or(0.75)
    }
    fn configured(&self) -> f64 {
        self.configured_delay_minutes.unwrap_or(3.)
    }
    fn gap(&self) -> i64 {
        minutes((2. * self.delay()).max(10.))
    }
    fn priority(&self, t: &Task) -> bool {
        self.adjust_for_run_orders && t.kind == Kind::RunOrder
            || self.enable_mastery && t.kind == Kind::SwapSupport
    }
}

fn explicit(name: &str) -> bool {
    !matches!(name, "" | "Current" | "Free")
}
fn position(key: &str) -> Option<(&str, usize)> {
    let (room, index) = key.rsplit_once('\0')?;
    Some((room, index.parse().ok()?))
}
