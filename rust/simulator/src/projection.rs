//! Project physical slots, including partially completed swaps, onto the
//! skill evaluator. Time-varying skills use uninterrupted work sessions.
use crate::{EPS, Frame, Map, Room, Set, Value, World, efficiency, global, strings};
use serde_json::json;

pub(crate) fn product(s: &str) -> Option<&'static str> {
    match s {
        "exp" | "exp3" => Some("exp"),
        "orirock" | "orirock_device" | "fragment" => Some("fragment"),
        "gold" => Some("gold"),
        "money" | "lmd" => Some("money"),
        "orundum" => Some("orundum"),
        _ => None,
    }
}
fn desired(kind: &str, p: &str, raw: &Value) -> String {
    if let Some(s) = raw.as_str().filter(|s| product(s) == Some(p)) {
        return s.into();
    }
    match (kind, p) {
        ("manufacture", "exp") => "exp3",
        ("manufacture", "fragment") => "orirock",
        ("trading", "money") => "lmd",
        _ => p,
    }
    .into()
}

pub(crate) fn project(w: &World, actual: Option<&Map<String>>) -> Frame {
    let mut f = Frame {
        catalog: w.catalog.clone(),
        time: w.time,
        morale: w.morale.clone(),
        active: w.morale.keys().cloned().collect(),
        workaholic: strings(&w.schedule["policies"]["workaholic"])
            .into_iter()
            .collect(),
        resources: w.options["efficiencyResources"].clone(),
        jaye_elite0: w.options["jayeElite0"] == true,
        hourly: w.options["warmupModel"] == "hourly",
        fast_screening: w.options["fastScreening"] == true,
        ..Default::default()
    };
    for room in w.schedule["rooms"].as_array().into_iter().flatten() {
        let id = room["roomId"].as_str().unwrap_or_default();
        let kind = room["type"].as_str().unwrap_or_default();
        let level = room["level"].as_f64().unwrap_or_default() as i32;
        let ids: Vec<_> = room["slots"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|slot| {
                let key = format!("{}_{}", id, slot["slotIndex"].as_f64()? as usize);
                w.occupants
                    .get(&key)
                    .or_else(|| w.beds.get(&key))
                    .filter(|id| !id.is_empty())
                    .cloned()
            })
            .collect();
        match kind {
            "manufacture" | "trading" | "power" => {
                let base = room["product"].as_str().unwrap_or_default();
                let p = actual
                    .and_then(|a| a.get(id))
                    .and_then(|s| product(s))
                    .unwrap_or(base);
                if kind != "power" {
                    let raw = &w.schedule["sourceWorkspace"]["compatibility"]["facilityMetadata"]
                        [id]["rawProduct"];
                    f.desired_products
                        .insert(id.into(), desired(kind, base, raw));
                }
                f.rooms.push(Room {
                    id: id.into(),
                    kind: kind.into(),
                    level,
                    power_staffed: !ids.is_empty(),
                    operator_ids: ids,
                    product: if matches!(p, "fragment" | "exp") {
                        p
                    } else {
                        "gold"
                    }
                    .into(),
                    strategy: if p == "orundum" { "orundum" } else { "gold" }.into(),
                    quality: "normal".into(),
                    special_order: "none".into(),
                    skill_bonus: 0.,
                });
            }
            "dormitory" => {
                f.dormitory_occupant_count += ids.len() as i32;
                f.dorms.push(Room {
                    id: id.into(),
                    kind: kind.into(),
                    level,
                    operator_ids: ids,
                    ..Default::default()
                });
            }
            "central" => {
                f.levels.entry("central".into()).or_insert(level);
                f.control.extend(ids);
            }
            _ => {
                let key = match kind {
                    "meeting" => "reception",
                    "contact" => "office",
                    "train" => "training",
                    "factory" => "workshop",
                    "recycle" => "recycle",
                    _ => continue,
                };
                f.levels.entry(key.into()).or_insert(level);
                f.facilities.entry(key.into()).or_insert(ids);
            }
        }
    }
    f.levels.entry("central".into()).or_insert(0);
    if f.resources["trainingOperatorIds"].is_null() {
        f.resources["trainingOperatorIds"] = json!(f.facility("training"));
    }
    if f.resources["extraWorkplaceOperatorIds"].is_null() {
        f.resources["extraWorkplaceOperatorIds"] = json!([]);
    }
    for (id, t) in &w.work_sessions {
        if !efficiency::temporal_boundaries(&f.catalog, id).is_empty() {
            f.work_hours.insert(id.clone(), (w.time - t).max(0.));
        }
    }
    for room in &f.rooms {
        if room
            .operator_ids
            .iter()
            .any(|id| f.work_hours.contains_key(id))
        {
            f.temporal.insert(room.id.clone());
        }
    }
    activity(w, &mut f);
    f
}

pub(crate) fn activity(w: &World, f: &mut Frame) {
    for id in f.zero.drain(..) {
        f.active.insert(id);
    }
    for p in &w.positions {
        if !p.dormitory
            && let Some(id) = w.occupants.get(&p.id)
            && f.morale.get(id).copied().unwrap_or_default() <= 0.
        {
            f.zero.insert(id.clone());
            f.active.shift_remove(id);
        }
    }
}

pub(crate) fn evaluate(f: &mut Frame) {
    let previous = std::mem::take(&mut f.global);
    f.global = global::rebuild(f, previous);
    for room in &f.rooms {
        let ev = efficiency::evaluate(f, room);
        if let Some(old) = f.evaluations.get_mut(&room.id) {
            *old = ev;
        } else {
            f.evaluations.insert(room.id.clone(), ev);
        }
    }
}

pub(crate) fn evaluate_cached(
    f: &mut Frame,
    cache: &mut efficiency::EvaluationCache,
    change: crate::layout::Change,
) {
    let previous = std::mem::take(&mut f.global);
    f.global = if change == crate::layout::Change::Dorm {
        global::rebuild_dorms(f, previous)
    } else {
        global::rebuild_host(f, previous)
    };
    if change == crate::layout::Change::Dorm {
        efficiency::evaluate_dorms(f, cache);
    } else {
        efficiency::evaluate_all(f, cache);
    }
}

pub(crate) fn temporal(f: &mut Frame) {
    for room in &f.rooms {
        if f.temporal.contains(&room.id) {
            let ev = efficiency::at_time(f, room);
            if let Some(prev) = f.evaluations.get_mut(&room.id) {
                *prev = ev;
            }
        }
    }
}

/// Used for continuous production integration. Offsets are evaluated from
/// the same starting state, so probing an order endpoint never advances time.
pub(crate) fn at_offset(w: &World, base: &Frame, slopes: &Map<f64>, dt: f64) -> Frame {
    let mut f = base.clone();
    f.revision = 0;
    f.time = w.time + dt;
    for (id, slope) in slopes {
        if *slope == 0. {
            continue;
        }
        if let Some(m) = f.morale.get_mut(id) {
            *m = (w.morale[id] + slope * dt).clamp(0., 24.);
        }
    }
    for (id, h) in &mut f.work_hours {
        *h = (f.time - w.work_sessions[id]).max(0.);
    }
    activity(w, &mut f);
    if f.zero != base.zero || mood_bands(&f) != mood_bands(base) {
        evaluate(&mut f);
    } else {
        temporal(&mut f);
    }
    f
}

/// Only these three skill bands influence a workplace evaluation between
/// physical roster changes. The event clock resolves their indices once.
pub const BAND_IDS: [&str; 3] = ["char_2023_ling", "char_2015_dusk", "char_4062_totter"];
#[inline]
pub(crate) fn skill_bands([ling, dusk, totter]: [f64; 3]) -> (bool, bool, i32) {
    (
        ling > 12.,
        dusk > 12.,
        ((24. - totter).max(0.) / 4.).floor() as i32 * 2 + i32::from(totter < 12.),
    )
}
pub(crate) fn mood_bands(f: &Frame) -> (bool, bool, i32) {
    skill_bands(BAND_IDS.map(|key| f.mood(key)))
}

#[derive(Default)]
struct WorkSession {
    slot: String,
    last: Option<usize>,
    revision: f64,
    boundaries: Option<Vec<f64>>,
}

/// The physical roster may transiently contain duplicate slots during a swap.
/// The last work slot determines its session. Confirmed departures are tracked
/// separately, so a same-tick move away and back still restarts warmup.
/// State is indexed by the append-only physical morale registry, even across
/// config changes. Keep the slot key since a backup plan can reorder slots.
#[derive(Default)]
pub(crate) struct Sessions {
    live: Vec<WorkSession>,
    initialized: bool,
    calendar: Vec<f64>,
    caps: Map<(f64, f64)>,
}
impl Sessions {
    pub fn temporal(&self, id: &str) -> bool {
        !self.caps.is_empty() && self.caps.contains_key(id)
    }
    pub fn starts(&self) -> impl Iterator<Item = (&str, f64)> {
        self.caps.iter().map(|(k, &(start, _))| (k.as_str(), start))
    }
    pub fn refresh(
        &mut self,
        w: &mut World,
        from: usize,
        placement: &crate::placement::Placement,
    ) -> bool {
        let reset: Set = w.events[from..]
            .iter()
            .filter(|e| e["type"] == "fiammetta")
            .filter_map(|e| e["operators"][1].as_str().map(str::to_owned))
            .collect();
        self.live.resize_with(w.morale.len(), WorkSession::default);
        for &(pos, index) in &placement.working {
            self.live[index].last = Some(pos);
        }
        let mut changed = !self.initialized;
        let mut reschedule = false;
        for (state, (id, _)) in self.live.iter_mut().zip(&w.morale) {
            let Some(pos) = state.last.take() else {
                if !state.slot.is_empty() {
                    state.slot.clear();
                    w.work_sessions.shift_remove(id);
                    reschedule |= self.caps.shift_remove(id).is_some();
                    changed = true;
                }
                continue;
            };
            let key = &w.positions[pos].id;
            let revision = w.work_position_changes.get(id).copied().unwrap_or_default();
            let reset_now = !reset.is_empty() && reset.contains(id);
            if !reset_now && state.slot == *key && state.revision == revision {
                continue;
            }
            changed = true;
            state.slot.clone_from(key);
            state.revision = revision;
            let prior = if !self.initialized && !reset_now {
                w.options["initialWorkHours"][id]
                    .as_f64()
                    .unwrap_or_default()
            } else {
                0.
            };
            let start = w.time - prior;
            if let Some(old) = w.work_sessions.get_mut(id) {
                *old = start;
            } else {
                w.work_sessions.insert(id.clone(), start);
            }
            let times = state
                .boundaries
                .get_or_insert_with(|| efficiency::temporal_boundaries(&w.catalog, id));
            if let Some(&cap) = times.last() {
                self.caps.insert(id.clone(), (start, cap));
                reschedule = true;
            }
        }
        self.initialized = true;
        if reschedule {
            self.calendar.clear();
            for (id, (start, _)) in &self.caps {
                let index = w.morale.get_index_of(id).unwrap();
                let times = self.live[index].boundaries.as_ref().unwrap();
                self.calendar.extend(times.iter().map(|t| start + t));
            }
            self.calendar.sort_by(f64::total_cmp);
        }
        changed
    }
    pub fn cap(&self, now: f64, dt: f64) -> f64 {
        let i = self.calendar.partition_point(|t| *t - now <= EPS);
        self.calendar.get(i).map_or(dt, |t| dt.min(t - now))
    }
    pub fn varying(&self, now: f64) -> bool {
        self.caps
            .values()
            .any(|&(at, duration)| at + duration > now)
    }
    pub fn changed(&self, w: &World, old: f64, hourly: bool) -> bool {
        self.caps.values().any(|&(at, last)| {
            // At start+cap the subtraction may still round down. Keep the next
            // change eligible until the elapsed time reaches the final phase.

            let prev = (old - at).max(0.);
            let next = (w.time - at).max(0.);
            prev < last && (!hourly || prev.floor() != next.floor())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn clock_catches_the_last_phase_after_a_rounded_boundary() {
        let mut sessions = Sessions::default();
        let mut w = World::default();
        let start = 127.7;
        w.work_sessions.insert("operator".into(), start);
        sessions.caps.insert("operator".into(), (start, 10.));

        w.time = start + 10.;
        assert!(w.time - start < 10.);
        assert!(!sessions.changed(&w, w.time - 0.01, true));
        let cap = w.time;
        w.time += 0.0625;
        assert!(sessions.changed(&w, cap, true));
        assert!(!sessions.changed(&w, w.time - 0.01, true));
    }

    #[test]
    fn session_follows_real_departures_and_survives_plan_reordering() {
        use crate::{Position, placement::Placement};
        let mut sessions = Sessions::default();
        let mut p = Placement::default();
        let mut w = World {
            options: json!({"initialWorkHours":{"a":3.}}),
            ..Default::default()
        };
        for id in ["a", "b"] {
            w.morale.insert(id.into(), 24.);
            w.positions.push(Position {
                id: id.into(),
                ..Default::default()
            });
            w.occupants.insert(id.into(), id.into());
        }
        p.refresh(&w);
        assert!(sessions.refresh(&mut w, 0, &p));
        assert_eq!(w.work_sessions["a"], -3.);
        w.time = 1.;
        w.positions.reverse();
        w.config_revision += 1;
        p.refresh(&w);
        assert!(!sessions.refresh(&mut w, 0, &p));
        assert_eq!(w.work_sessions["a"], -3.);
        w.work_position_changes.insert("a".into(), 1.);
        assert!(sessions.refresh(&mut w, 0, &p));
        assert_eq!(w.work_sessions["a"], 1.);
        w.occupants.shift_remove("a");
        p.touch("a");
        p.refresh(&w);
        assert!(sessions.refresh(&mut w, 0, &p));
        assert_eq!(
            w.work_sessions
                .keys()
                .map(String::as_str)
                .collect::<Vec<_>>(),
            ["b"]
        );
        w.time = 2.;
        w.events
            .push(json!({"type":"fiammetta","operators":["x","b"]}));
        assert!(sessions.refresh(&mut w, 0, &p));
        assert_eq!(w.work_sessions["b"], 2.);
    }
}
