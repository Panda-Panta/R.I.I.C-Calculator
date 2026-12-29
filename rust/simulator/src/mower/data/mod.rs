//! Decision state for the Mower simulator. Reservations and occupied beds differ.
//! Adapted from the TypeScript port of Mower alpha c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88
//! (MIT, Copyright 2021 Nano).
use crate::{Map, Plan, Set, Value};

#[derive(Debug, Default)]
pub struct GroupBinding {
    pub group: String,
    pub replacement: Vec<String>,
}

#[derive(Debug, Default)]
pub struct BackupGroupTask {
    pub group: String,
    pub action: String,
    pub mode: String,
}

pub type RecoveryManager = (String, usize, usize);

#[derive(Debug)]
pub struct Op {
    pub membership: Membership,
    pub name: String,
    pub native_name: String,
    pub alpha: bool,
    pub room: String,
    pub index: i32,
    pub group: String,
    pub replacement: Vec<String>,
    pub group_bindings: Vec<GroupBinding>,
    pub shift_group: String,
    /// After registration, use the position setters to keep room membership
    /// and observation versions consistent even during a staged move.
    pub current_room: String,
    pub current_index: i32,
    pub operator_type: String,
    pub resting_priority: String,
    pub temporary_dorm_fill: bool,
    pub dorm_mood_fallback: String,
    pub dorm_mood_peers: Map<Option<i64>>,
    pub rest_mood_release_limit: Option<f64>,
    pub mood_is_prediction: bool,
    pub custom_mood_limit: bool,
    pub dorm_recovery_observation: Option<(String, usize, i64, i64)>,
    pub mood: f64,
    pub dorm_position_version: usize,
    pub position_generation: usize,
    pub dorm_recovery_room: String,
    pub dorm_recovery_index: i32,
    pub dorm_recovery_fixed: Vec<RecoveryManager>,
    pub single_recovery_manager: bool,
    pub resting_from_train: bool,
    pub idle_rest_check: Option<(f64, f64, Option<i64>)>,
    pub time_stamp_micros: Option<i64>,
    pub depletion_rate: f64,
    pub exhaust_time_micros: Option<i64>,
    pub refresh_order_rooms: (bool, Vec<String>),
    pub lower_limit: f64,
    pub upper_limit: f64,
    pub workaholic: bool,
    pub exhaust_require: bool,
    pub rest_in_full: bool,
    pub rest_mood_limit: bool,
    pub standby_low_priority: bool,
    pub workshop: bool,
}

#[derive(Debug, Default)]
pub struct Dorm {
    pub position: (String, usize),
    pub name: String,
    pub time_micros: Option<i64>,
    pub auto_free: bool,
}

#[derive(Debug)]
pub struct MoodPolicy {
    pub resting_threshold: f64,
    pub group_resting_thresholds: Map<f64>,
    pub rescue_threshold: f64,
    pub experimental_dorm_logic: bool,
    pub alpha: bool,
}

#[derive(Debug)]
pub struct Data {
    pub live_rooms: LiveRooms,
    pub alpha_meta_cache: crate::mower::meta::AlphaMetaCache,
    pub backup_group_tasks: Vec<Vec<BackupGroupTask>>,
    pub backup_explicit_tasks: Vec<Plan>,
    pub adjust_for_run_orders: bool,
    pub dorm_isolation: Vec<Vec<String>>,
    pub alpha: bool,
    pub priority_replacement: Vec<String>,
    pub free_room_exclusions: Vec<String>,
    pub dorm_order: Vec<String>,
    pub standby_names: Vec<String>,
    pub plan: Plan,
    /// A live roster keeps its registration order. Add or replace operators
    /// through sync_operator_registration once the plan has been built.
    pub operators: Map<Op>,
    pub dorms: Vec<Dorm>,
    pub now_micros: i64,
    pub party_time: Value,
    pub run_order_rooms: Set,
    pub recovery_order_version: usize,
    pub pos_mutation_epoch: usize,
    pub idle_dorm_refresh_epoch: usize,
    pub policy: MoodPolicy,
    pub free_room: bool,
    pub power_plant_count: usize,
    pub plan_conditions: Vec<bool>,
    pub backup_group: Vec<String>,
    pub urgent_recovery_supporters: Plan,
    pub group_recovery_full_members: Plan,
    pub group_recovery_return_micros: Map<i64>,
    pub group_dorms: Vec<Dorm>,
    pub pending_group_transitions: Map<bool>,
    pub group_shift_state: Map<bool>,
    pub group_mood_gap_threshold_minutes: f64,
    pub group_rest_in_full_on_mood_gap: bool,
    pub group_mood_gap_max_extra_wait_hours: f64,
    pub group_mood_gap_exclusions: Vec<String>,
    pub merge_interval_minutes: f64,
    pub waiting_recovery_names: Set,
    pub busy_resting_names: Set,
    pub excluded_candidates: Set,
    pub resting_priority_names: Vec<String>,
    pub free_blacklist: Vec<String>,
    pub recent_shift_on_by_rest_unit: Map<i64>,
    pub unregistered_idle_names: Vec<String>,
    pub dorm_mood_estimates: Map<(f64, i64)>,
    pub idle_dorm_search_exhausted: bool,
    pub idle_dorm_search_stopped_at_micros: Option<i64>,
    pub reserved_product_replacements: Set,
    pub reserved_product_beds: Map<String>,
    pub emergency_dorm_agents: Set,
}

#[derive(Clone, Debug, Default)]
pub struct OrdinaryRoster {
    pub rest: Vec<usize>,
    pub idle: Vec<usize>,
    pub preferred: Vec<usize>,
    pub correction: Option<CorrectionRoster>,
}

#[derive(Clone, Debug, Default)]
pub struct CorrectionRoster {
    pub workers: Vec<usize>,
    pub residents: Vec<usize>,
}

impl Default for Op {
    fn default() -> Self {
        Self {
            membership: Default::default(),
            name: String::new(),
            native_name: String::new(),
            alpha: false,
            room: String::new(),
            index: -1,
            group: String::new(),
            replacement: Vec::new(),
            group_bindings: Vec::new(),
            shift_group: String::new(),
            current_room: String::new(),
            current_index: -1,
            operator_type: "low".into(),
            resting_priority: "low".into(),
            temporary_dorm_fill: false,
            dorm_mood_fallback: String::new(),
            dorm_mood_peers: Default::default(),
            rest_mood_release_limit: None,
            mood_is_prediction: false,
            custom_mood_limit: false,
            dorm_recovery_observation: None,
            mood: 24.0,
            dorm_position_version: 1,
            position_generation: 0,
            dorm_recovery_room: String::new(),
            dorm_recovery_index: -1,
            dorm_recovery_fixed: Vec::new(),
            single_recovery_manager: false,
            resting_from_train: false,
            idle_rest_check: None,
            time_stamp_micros: None,
            depletion_rate: 0.0,
            exhaust_time_micros: None,
            refresh_order_rooms: Default::default(),
            lower_limit: 0.0,
            upper_limit: 24.0,
            workaholic: false,
            exhaust_require: false,
            rest_in_full: false,
            rest_mood_limit: false,
            standby_low_priority: false,
            workshop: false,
        }
    }
}

impl Default for Data {
    fn default() -> Self {
        Self {
            live_rooms: Default::default(),
            alpha_meta_cache: Default::default(),
            backup_group_tasks: Vec::new(),
            backup_explicit_tasks: Vec::new(),
            adjust_for_run_orders: true,
            dorm_isolation: Vec::new(),
            alpha: false,
            priority_replacement: Vec::new(),
            free_room_exclusions: Vec::new(),
            dorm_order: Vec::new(),
            standby_names: Vec::new(),
            plan: Default::default(),
            operators: Default::default(),
            dorms: Vec::new(),
            now_micros: 0,
            party_time: Default::default(),
            run_order_rooms: Default::default(),
            recovery_order_version: 0,
            pos_mutation_epoch: 0,
            idle_dorm_refresh_epoch: 0,
            policy: Default::default(),
            free_room: false,
            power_plant_count: 2,
            plan_conditions: Vec::new(),
            backup_group: vec!["default".into()],
            urgent_recovery_supporters: Default::default(),
            group_recovery_full_members: Default::default(),
            group_recovery_return_micros: Default::default(),
            group_dorms: Vec::new(),
            pending_group_transitions: Default::default(),
            group_shift_state: Default::default(),
            group_mood_gap_threshold_minutes: 60.,
            group_rest_in_full_on_mood_gap: true,
            group_mood_gap_max_extra_wait_hours: 0.0,
            group_mood_gap_exclusions: Vec::new(),
            merge_interval_minutes: 10.,
            waiting_recovery_names: Default::default(),
            busy_resting_names: Default::default(),
            excluded_candidates: Default::default(),
            resting_priority_names: Vec::new(),
            free_blacklist: Vec::new(),
            recent_shift_on_by_rest_unit: Default::default(),
            unregistered_idle_names: Vec::new(),
            dorm_mood_estimates: Default::default(),
            idle_dorm_search_exhausted: false,
            idle_dorm_search_stopped_at_micros: None,
            reserved_product_replacements: Default::default(),
            reserved_product_beds: Default::default(),
            emergency_dorm_agents: Default::default(),
        }
    }
}

impl Default for MoodPolicy {
    fn default() -> Self {
        Self {
            resting_threshold: 0.65,
            group_resting_thresholds: Default::default(),
            rescue_threshold: 0.75,
            experimental_dorm_logic: false,
            alpha: false,
        }
    }
}

mod index;
mod positions;
pub use positions::{LiveRooms, Membership};
mod operator;
mod projection;
pub use operator::*;
mod mood;
pub use mood::*;
mod groups;
pub use groups::*;
mod beds;
mod roster;
pub use beds::normalize_recovery_beds;
mod init;
pub use init::make_scheduling_data;
#[cfg(test)]
mod tests;
