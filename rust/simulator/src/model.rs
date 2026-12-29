pub use serde_json::Value;
pub type Map<V> = indexmap::IndexMap<String, V, rustc_hash::FxBuildHasher>;
pub type Set = indexmap::IndexSet<String, rustc_hash::FxBuildHasher>;
pub use crate::{moods::Morale, plan::Plan};
pub const EPS: f64 = 1e-8;
pub fn micros(hours: f64) -> i64 {
    (hours * 3_600_000_000.).round_ties_even() as i64
}
pub fn hours(micros: i64) -> f64 {
    micros as f64 / 3_600_000_000.
}
pub fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|x| x.as_str().map(String::from))
        .collect()
}
use crate::catalog::Catalog;
use std::sync::Arc;
#[derive(Default, Clone, Debug)]
pub struct Room {
    pub id: String,
    pub kind: String,
    pub level: i32,
    pub operator_ids: Vec<String>,
    pub product: String,
    pub strategy: String,
    pub quality: String,
    pub special_order: String,
    pub power_staffed: bool,
    pub skill_bonus: f64,
}
#[derive(Default, Clone, Debug)]
pub struct Evaluation {
    pub efficiency_percent: f64,
    pub staff_bonus: f64,
    pub skill_bonus: f64,
    pub quality: String,
    pub special_order: String,
    pub unquantified_skills: Vec<String>,
    pub temporal_plan: Option<crate::efficiency::TemporalPlan>,
    pub manufacturing_capacity: Option<f64>,
    pub trade_order_capacity: Option<Result<f64, &'static str>>,
}
#[derive(Default, Clone, Debug)]
pub struct Rates {
    pub work: Map<f64>,
    pub recovery: Map<f64>,
}
#[derive(Default, Clone)]
pub struct Frame {
    pub revision: u64,
    /// Host-local revisions. A zero or absent revision requires inspecting
    /// the actual keys, as standalone evaluators accept arbitrary frames.
    pub dorm_revisions: Vec<u64>,
    pub morale_layout_revision: u64,
    pub catalog: Arc<Catalog>,
    pub time: f64,
    pub rooms: Vec<Room>,
    pub dorms: Vec<Room>,
    pub control: Vec<String>,
    pub levels: Map<i32>,
    pub facilities: Plan,
    pub dormitory_occupant_count: i32,
    pub zero: Set,
    pub workaholic: Set,
    pub morale: Morale,
    pub active: Set,
    pub work_hours: Map<f64>,
    pub resources: Value,
    pub jaye_elite0: bool,
    pub hourly: bool,
    pub fast_screening: bool,
    pub temporal: Set,
    pub desired_products: Map<String>,
    pub evaluations: Map<Evaluation>,
    pub global: crate::global::Global,
}
impl Frame {
    pub fn facility(&self, kind: &str) -> &[String] {
        self.facilities.get(kind).map_or(&[], Vec::as_slice)
    }
    pub fn level(&self, kind: &str) -> i32 {
        self.levels.get(kind).copied().unwrap_or(0)
    }
    pub fn mood(&self, id: &str) -> f64 {
        self.morale.get(id).copied().unwrap_or(24.)
    }
    pub fn op(&self, id: &str) -> Option<&crate::catalog::Operator> {
        self.catalog.get(id)
    }
    pub fn has(&self, id: &str, buff: &str) -> bool {
        self.catalog.has(id, buff)
    }
    pub fn resource(&self, key: &str) -> f64 {
        self.resources[key].as_f64().unwrap_or_default()
    }
}

use anyhow::{Context, ensure};
use serde::Deserialize;
use serde_json::json;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Position {
    pub id: String,
    pub room_id: String,
    pub primary: String,
    pub candidates: Vec<String>,
    pub group: String,
    pub shift_off_threshold: Option<f64>,
    pub lower_limit: Option<f64>,
    pub upper_limit: Option<f64>,
    pub exhaust_required: bool,
    pub rest_to_full: bool,
    pub rest_mood_limit: bool,
    pub permanent: bool,
    pub dormitory: bool,
    pub resting_priority: String,
}
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Bed {
    pub id: String,
    pub room_id: String,
    pub vip: bool,
    #[serde(default = "managed")]
    pub managed_recovery: bool,
}
fn managed() -> bool {
    true
}

/// Owned physical state. An operator's planned role and actual location can differ
/// during a swap and across backup-plan transitions.
#[derive(Default, Clone)]
pub struct World {
    pub schedule: Value,
    pub config: Value,
    pub options: Value,
    pub time: f64,
    pub config_revision: u64,
    pub occupants: Map<String>,
    pub beds: Map<String>,
    pub morale: Morale,
    pub initial_morale: Map<f64>,
    pub work_position_changes: Map<f64>,
    pub work_sessions: Map<f64>,
    pub events: Vec<Value>,
    pub diagnostics: Vec<Value>,
    pub primary_indices: Map<usize>,
    pub positions: Vec<Position>,
    pub bed_slots: Vec<Bed>,
    pub catalog: Arc<Catalog>,
    pub inventory: Map<f64>,
    pub products: Map<String>,
    pub facility_types: Map<String>,
    pub ui_scene: String,
    pub ui_last_room: String,
    pub recovery_order: crate::dorm::Order,
    pub completed_rest: Vec<String>,
    pub standby_workaholics: Vec<String>,
    pub pending_rest: Vec<String>,
    pub next_planning_time: f64,
    pub next_fiammetta_check_time: f64,
    pub last_fiammetta_time: Option<f64>,
    pub return_deadlines: Map<f64>,
    pub backup_bed_occupants: Set,
}

impl World {
    pub fn clone_for_projection(&self) -> Self {
        Self {
            schedule: self.schedule.clone(),
            config: self.config.clone(),
            options: self.options.clone(),
            time: self.time,
            config_revision: self.config_revision,
            occupants: self.occupants.clone(),
            beds: self.beds.clone(),
            morale: self.morale.clone(),
            initial_morale: self.initial_morale.clone(),
            work_position_changes: self.work_position_changes.clone(),
            work_sessions: self.work_sessions.clone(),
            events: vec![],
            diagnostics: vec![],
            primary_indices: self.primary_indices.clone(),
            positions: self.positions.clone(),
            bed_slots: self.bed_slots.clone(),
            catalog: self.catalog.clone(),
            inventory: self.inventory.clone(),
            products: self.products.clone(),
            facility_types: self.facility_types.clone(),
            ui_scene: self.ui_scene.clone(),
            ui_last_room: self.ui_last_room.clone(),
            recovery_order: self.recovery_order.clone(),
            completed_rest: self.completed_rest.clone(),
            standby_workaholics: self.standby_workaholics.clone(),
            pending_rest: self.pending_rest.clone(),
            next_planning_time: self.next_planning_time,
            next_fiammetta_check_time: self.next_fiammetta_check_time,
            last_fiammetta_time: self.last_fiammetta_time,
            return_deadlines: self.return_deadlines.clone(),
            backup_bed_occupants: self.backup_bed_occupants.clone(),
        }
    }
    pub fn diagnostic(&mut self, code: &str, message: &str) {
        if !self
            .diagnostics
            .iter()
            .any(|d| d["code"] == code && d["message"] == message)
        {
            self.diagnostics
                .push(json!({"code":code,"message":message}));
        }
    }
    pub fn refresh_config(&mut self) -> anyhow::Result<()> {
        self.positions = serde_json::from_value(self.config["positions"].clone())
            .context("Invalid runtime positions")?;
        self.bed_slots =
            serde_json::from_value(self.config["beds"].clone()).context("Invalid runtime beds")?;
        self.primary_indices.clear();
        for (i, p) in self.positions.iter().enumerate() {
            self.primary_indices.entry(p.primary.clone()).or_insert(i);
        }
        self.config_revision += 1;
        Ok(())
    }
    pub fn new(
        schedule: Value,
        config: Value,
        options: Value,
        catalog: Arc<Catalog>,
    ) -> anyhow::Result<Self> {
        let mut w = Self {
            schedule,
            config,
            options,
            catalog,
            time: 0.,
            config_revision: 0,
            occupants: Map::default(),
            beds: Map::default(),
            morale: Morale::default(),
            initial_morale: Map::default(),
            work_position_changes: Map::default(),
            work_sessions: Map::default(),
            events: Vec::new(),
            diagnostics: Vec::new(),
            primary_indices: Map::default(),
            positions: Vec::new(),
            bed_slots: Vec::new(),
            inventory: Map::default(),
            products: Map::default(),
            facility_types: Map::default(),
            ui_scene: String::new(),
            ui_last_room: String::new(),
            recovery_order: Default::default(),
            completed_rest: vec![],
            standby_workaholics: vec![],
            pending_rest: vec![],
            next_planning_time: f64::INFINITY,
            next_fiammetta_check_time: f64::INFINITY,
            last_fiammetta_time: None,
            return_deadlines: Map::default(),
            backup_bed_occupants: Set::default(),
        };
        w.refresh_config()?;
        let mut ids = Set::default();
        let mut primaries = Set::default();
        for p in &w.positions {
            ensure!(
                w.occupants
                    .insert(p.id.clone(), p.primary.clone())
                    .is_none()
                    && primaries.insert(p.primary.clone()),
                "Duplicate roster occupancy"
            );
            ids.insert(p.primary.clone());
            ids.extend(p.candidates.iter().cloned());
        }
        let beds: Set = w.bed_slots.iter().map(|b| b.id.clone()).collect();
        ensure!(beds.len() == w.bed_slots.len(), "Duplicate bed");
        let c = &w.config;
        if let Some(id) = c["fiammetta"]["operatorId"].as_str() {
            ids.insert(id.into());
            ids.extend(strings(&c["fiammetta"]["orderedTargets"]));
        }
        ids.extend(strings(&c["idleOperators"]));
        for slots in c["mowerSourcePlan"]
            .as_object()
            .into_iter()
            .flat_map(|m| m.values())
        {
            for slot in slots.as_array().into_iter().flatten() {
                if let Some(id) = slot["agent"]
                    .as_str()
                    .filter(|v| !matches!(*v, "Free" | "Current" | ""))
                {
                    ids.insert(id.into());
                }
                ids.extend(strings(&slot["replacement"]));
            }
        }
        for policy in c["runOrderPolicies"].as_array().into_iter().flatten() {
            ids.extend(strings(&policy["orderedOperatorIds"]));
        }
        for id in ids {
            let m = if crate::catalog::get_operator_name(&id) == "菲亚梅塔" {
                16.
            } else {
                c["initialMorale"][&id].as_f64().unwrap_or(24.)
            };
            ensure!((0.0..=24.).contains(&m), "Invalid morale: {id}");
            w.morale.insert(id, m);
        }
        w.initial_morale = w.morale.iter().map(|(id, &m)| (id.clone(), m)).collect();
        Ok(w)
    }
}

/// Match the exponent convention used in serialized Mower configuration and
/// diagnostics. The physical calculations never round through this display.
pub fn js_number(v: f64) -> String {
    if v == 0. {
        return "0".into();
    }
    if !v.is_finite() {
        return if v.is_nan() {
            "NaN"
        } else if v > 0. {
            "Infinity"
        } else {
            "-Infinity"
        }
        .into();
    }
    if (1e-6..1e21).contains(&v.abs()) {
        return v.to_string();
    }
    let text = format!("{v:e}");
    if v.abs() >= 1e21 {
        text.replace("e", "e+")
    } else {
        text
    }
}
