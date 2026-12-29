//! Services shared by the scheduler and event clock. All state is scoped to
//! one simulation, including mutable order snapshots and dorm assignments.
use crate::{
    Frame, Map, Rates, Value, World, catalog,
    dorm::Recovery,
    efficiency, global,
    layout::{Change, Layout},
    morale,
    mower::backup::Backup,
    placement::Placement,
    production::Production,
    projection::{self, Sessions},
};
use anyhow::Result;
use serde_json::json;

pub struct Host {
    pub production: Option<Production>,
    pub backup: Backup,
    pub(crate) sessions: Sessions,
    pub(crate) motion: morale::Kinematics,
    masks: Map<u8>,
    pub(crate) zero: Frame,
    pub(crate) rates: Rates,
    recovery: Recovery,
    layout: Layout,
    pub(crate) placement: Placement,
    bound_at: f64,
    check_sessions: bool,
    work_dirty: bool,
    evaluation_cache: efficiency::EvaluationCache,
    projected: bool,
    rated: bool,
    config_revision: u64,
    pub(crate) diagnostics: Vec<Value>,
}

fn override_rates(dst: &mut Map<f64>, source: &Value) {
    if let Some(overrides) = source.as_object() {
        for (id, x) in overrides {
            if let Some(value) = x.as_f64() {
                dst.insert(id.clone(), value);
            }
        }
    }
}
fn issue(issues: &mut Vec<Value>, code: &str, message: &str) {
    if !issues
        .iter()
        .any(|d| d["code"] == code && d["message"] == message)
    {
        issues.push(json!({"code":code,"message":message}));
    }
}

fn fill_work(w: &World, work: &mut Map<f64>, mut diagnostics: Option<&mut Vec<Value>>) {
    override_rates(work, &w.options["consumptionOverrides"]);
    for p in &w.positions {
        if p.dormitory {
            continue;
        }
        let Some(id) = w.occupants.get(&p.id).filter(|id| !id.is_empty()) else {
            continue;
        };
        if work.contains_key(id) {
            continue;
        }
        let passive = matches!(p.room_id.as_str(), "factory" | "train");
        let empty = w.morale.get(id) == Some(&0.);
        if let Some(out) = diagnostics.as_deref_mut() {
            if passive {
                issue(
                    out,
                    "PASSIVE_AUXILIARY_OCCUPANCY",
                    &format!(
                        "{} / {}：本次只模拟闲置进驻，不执行加工或训练任务，心情消耗 0/h",
                        p.room_id,
                        catalog::get_operator_name(id)
                    ),
                );
            } else if !empty {
                issue(
                    out,
                    "UNQUANTIFIED_WORK_RATE",
                    &format!(
                        "{} / {}：尚未建模该设施的任务心情消耗；当前按未执行任务的 0/h",
                        p.room_id,
                        catalog::get_operator_name(id)
                    ),
                );
            }
        } else if !passive && !empty {
            continue;
        }
        work.insert(id.clone(), 0.);
    }
}

impl Host {
    pub fn new(w: &mut World, backup: Backup) -> Result<Self> {
        let mut sessions = Sessions::default();
        let mut placement = Placement::default();
        placement.refresh(w);
        sessions.refresh(w, 0, &placement);
        let production = if w.options["production"].is_object() {
            Some(Production::new(w)?)
        } else {
            None
        };
        Ok(Self {
            production,
            backup,
            sessions,
            placement,
            motion: morale::Kinematics::default(),
            masks: Map::default(),
            zero: Frame::default(),
            rates: Rates::default(),
            recovery: Recovery::default(),
            layout: Layout::default(),
            bound_at: f64::NEG_INFINITY,
            check_sessions: true,
            work_dirty: true,
            evaluation_cache: Default::default(),
            projected: false,
            rated: false,
            config_revision: 0,
            diagnostics: Vec::new(),
        })
    }
    pub(crate) fn needs_frame(&self) -> bool {
        !self.projected
    }
    pub fn invalidate_rates(&mut self) {
        self.rated = false;
    }
    pub fn invalidate(&mut self) {
        self.projected = false;
        self.rated = false;
        self.check_sessions = true;
        self.layout.invalidate();
        self.placement.invalidate();
    }
    pub(crate) fn slot_changed(&mut self, slot: &str) {
        self.placement.touch(slot);
        self.check_sessions |= self.layout.touch(slot);
        self.projected = false;
        self.rated = false;
    }
    pub fn refresh_sessions(&mut self, w: &mut World, from: usize) {
        if !std::mem::take(&mut self.check_sessions)
            && w.config_revision == self.config_revision
            && !w.events[from..]
                .iter()
                .any(|event| event["type"] == "fiammetta")
        {
            return;
        }
        self.placement.refresh(w);
        if self.sessions.refresh(w, from, &self.placement) {
            self.projected = false;
            self.rated = false;
        }
    }
    fn ensure_frame(&mut self, w: &World) {
        if self.projected && w.config_revision == self.config_revision && w.time == self.zero.time {
            return;
        }
        self.rated = false;
        self.placement.refresh(w);
        let actual = self.production.as_ref().map(Production::actual_products);
        let revision = self.zero.revision;
        let old_dorm_count = self.zero.dormitory_occupant_count;
        let changed = if w.config_revision != self.config_revision || revision == 0 {
            self.layout = Layout::compile(w);
            self.zero = projection::project(w, actual);
            self.zero.dorm_revisions = vec![revision + 1; self.zero.dorms.len()];
            self.zero.morale_layout_revision = revision + 1;
            self.evaluation_cache = Default::default();
            Change::Global
        } else {
            self.layout
                .refresh(w, &mut self.zero, actual, &self.sessions)
        };
        if changed != Change::None {
            let f = &mut self.zero;
            // Dorm-only swaps affect workplace morale through occupied-bed
            // counts and Gladiia's fully rested Abyssal Hunters.
            self.work_dirty |= changed == Change::Global
                || f.control.iter().any(|id| id == "char_474_glady")
                || old_dorm_count != f.dormitory_occupant_count
                    && (f.control.iter().any(|id| id == "char_4184_dolris")
                        || f.rooms.iter().any(|r| {
                            r.kind == "trading"
                                && r.operator_ids.iter().any(|id| id == "char_455_nothin")
                        }));
            if changed == Change::Temporal {
                projection::temporal(f);
            } else {
                projection::evaluate_cached(f, &mut self.evaluation_cache, changed);
                self.masks = morale::rate_masks(f);
            }
            for (id, ev) in &f.evaluations {
                for text in &ev.unquantified_skills {
                    issue(
                        &mut self.diagnostics,
                        "UNQUANTIFIED_EFFICIENCY",
                        &format!("{id}: {text}"),
                    );
                }
            }
            f.revision = revision + 1;
        }
        self.config_revision = w.config_revision;
        self.projected = true;
    }
    pub fn frame(&mut self, w: &World) -> &Frame {
        self.ensure_frame(w);
        &self.zero
    }
    pub fn production_and_frame(&mut self, w: &World) -> (Option<&mut Production>, &Frame) {
        self.ensure_frame(w);
        (self.production.as_mut(), &self.zero)
    }
    pub fn forecast_rates(&self, w: &World) -> Rates {
        let mut f =
            projection::project(w, self.production.as_ref().map(Production::actual_products));
        let zero = std::mem::take(&mut f.zero);
        f.global = global::build_without_active(&f);
        let mut recovery = self.recovery.forecast(w, &f);
        override_rates(&mut recovery, &w.options["recoveryOverrides"]);
        f.zero = zero;
        let mut work = morale::work_rates(&f);
        fill_work(w, &mut work, None);
        Rates { work, recovery }
    }
    pub fn rates(&mut self, w: &World) -> &Rates {
        self.ensure_frame(w);
        if !self.rated {
            let f = &mut self.zero;
            let work = &mut self.rates.work;
            if self.work_dirty {
                morale::fill_work_rates(f, work);
            }
            // At an exact threshold use a one-sided limit solely for rate evaluation.
            // Restore physical values before production, observations or reporting.
            let nudged = morale::nudge_boundaries_masked(
                f,
                work,
                &w.options["consumptionOverrides"],
                &self.masks,
            );
            let original = if nudged {
                morale::fill_work_rates(f, work);
                let replacement = global::build_without_active(f);
                Some(std::mem::replace(&mut f.global, replacement))
            } else {
                None
            };
            if self.work_dirty || nudged {
                fill_work(w, work, Some(&mut self.diagnostics));
                self.motion.work_changed();
            }
            self.work_dirty = nudged;
            self.recovery.update_rates(w, f, &mut self.rates.recovery);
            if let Some(old) = original {
                f.global = old;
                f.morale.clone_from(&w.morale);
            }
            for message in &self.recovery.unquantified {
                issue(&mut self.diagnostics, "UNQUANTIFIED_RECOVERY", message);
            }
            override_rates(&mut self.rates.recovery, &w.options["recoveryOverrides"]);
            self.motion
                .refresh(w, &self.rates, f, &self.masks, &self.placement.moving);
            self.bound_at = f64::NEG_INFINITY;
            self.rated = true;
        }
        &self.rates
    }
    pub fn next_morale_hours(&mut self, w: &World) -> f64 {
        self.cap_morale(w, f64::INFINITY)
    }
    pub(crate) fn cap_morale(&mut self, w: &World, dt: f64) -> f64 {
        self.rates(w);
        // A cached absolute time only rules out distant events. Recompute from
        // the current physical mood before selecting any actual cut.
        if self.bound_at - w.time > dt + 0.00001 {
            return dt;
        }
        let next = self.motion.next(w);
        self.bound_at = w.time + next;
        next.min(dt)
    }
    pub(crate) fn settle_facilities(&mut self, w: &mut World) -> Result<()> {
        if self.production.is_none() {
            return Ok(());
        }
        self.ensure_frame(w);
        if self.production.as_mut().unwrap().settle(w, &self.zero)? {
            self.invalidate();
            self.ensure_frame(w);
            self.production.as_mut().unwrap().settle(w, &self.zero)?;
        }
        Ok(())
    }
    pub(crate) fn varying(&self, w: &World) -> bool {
        !self.zero.hourly && self.sessions.varying(w.time)
    }
    pub(crate) fn cap_production(&self, w: &World, dt: f64) -> Result<f64> {
        let Some(prod) = &self.production else {
            return Ok(dt);
        };
        prod.next_step(w, dt, &self.zero, self.varying(w), |t| {
            projection::at_offset(w, &self.zero, &self.motion.slopes, t).evaluations
        })
    }
    pub(crate) fn advanced(&mut self, w: &mut World, clock: &mut crate::clock::Clock, dt: f64) {
        let f = &mut self.zero;
        let before = self.motion.bands(f);
        let old = f.time;
        let mut zero_changed = false;
        let extra = clock.advance(w, dt, &self.motion.moving, |m, v| {
            let prev = &mut f.morale[m.index];
            if *prev == v {
                return;
            }
            if (*prev == 0.) != (v == 0.) {
                zero_changed = true;
            }
            let mask = m.mask;
            if morale::rate_band(mask, *prev) != morale::rate_band(mask, v) {
                self.rated = false;
                self.work_dirty |= mask != 0 || f.control.iter().any(|id| id == "char_474_glady");
            }
            *prev = v;
        });
        if extra {
            self.invalidate();
            return;
        }
        f.time = w.time;
        if zero_changed {
            projection::activity(w, f);
            self.rated = false;
        }
        for (id, h) in &mut f.work_hours {
            *h = (w.time - w.work_sessions[id]).max(0.);
        }
        if zero_changed || before != self.motion.bands(f) {
            self.rated = false;
            self.work_dirty = true;
            f.revision += 1;
            projection::evaluate_cached(f, &mut self.evaluation_cache, Change::Global);
        } else if self.sessions.changed(w, old, f.hourly) {
            f.revision += 1;
            projection::temporal(f);
        }
    }
}
