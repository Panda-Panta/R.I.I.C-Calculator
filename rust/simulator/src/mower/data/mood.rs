//! Card observations and mood limits from Mower alpha b2d9ac8 (MIT).
use super::{Data, Op, has_resting_mood, resting_mood};
use crate::{Map, Set, Value, micros};
use anyhow::{Result, ensure};
use serde_json::json;

fn observation(
    data: &Data,
    op: Option<&Op>,
    name: &str,
    projected_in_dorm: bool,
) -> Option<(f64, i64)> {
    let now = data.now_micros;
    let measured = op
        .filter(|op| !op.mood_is_prediction && op.known_mood())
        .and_then(|op| {
            op.time_stamp_micros
                .filter(|ts| *ts <= now)
                .map(|ts| (op, ts))
        });
    if let Some(&(mood, stamp)) = data.dorm_mood_estimates.get(name)
        && (0.0..=24.0).contains(&mood)
        && (0..micros(1.)).contains(&(now - stamp))
        && measured.is_none_or(|(_, ts)| stamp > ts)
    {
        return Some((mood, stamp));
    }
    let (op, stamp) = measured?;
    Some((
        if projected_in_dorm || op.is_resting() {
            op.mood
        } else {
            op.current_mood(now)
        },
        stamp,
    ))
}

pub fn scheduling_mood_observation(data: &Data, name: &str) -> Option<(f64, i64)> {
    observation(data, data.operators.get(name), name, false)
}

pub fn dorm_candidate_mood(data: &Data, name: &str) -> Option<f64> {
    scheduling_mood_observation(data, name).map(|v| v.0)
}

pub fn dorm_candidate_mood_for_op(data: &Data, op: &Op) -> Option<f64> {
    observation(data, Some(op), &op.name, false).map(|v| v.0)
}

/// Mood after admission to a bed. Stored measurements and one-hour
/// estimates still apply, but the former work rate no longer does.
pub fn dorm_candidate_mood_in_dorm(data: &Data, op: &Op) -> Option<f64> {
    observation(data, Some(op), &op.name, true).map(|pair| pair.0)
}

impl Data {
    pub fn rest_mood_complete(&self, name: &str) -> bool {
        self.operators
            .get(name)
            .is_some_and(|op| self.rest_mood_complete_for_op(op))
    }

    pub(crate) fn rest_mood_complete_for_op(&self, op: &Op) -> bool {
        op.rest_mood_limit
            && dorm_candidate_mood_for_op(self, op).is_some_and(|mood| {
                mood >= op.upper_limit
                    || self.alpha
                        && op.current_room.is_empty()
                        && op.rest_mood_release_limit == Some(op.upper_limit)
            })
    }

    pub fn free_room_excluded(&self, name: &str) -> bool {
        self.alpha
            && self.is_free_room_excluded_name(name)
            && self.operators.get(name).is_some_and(|op| !op.workaholic)
            && !self.is_free_blacklisted(name)
            && !self.rest_mood_complete(name)
    }

    pub fn idle_rest_checked(&self, name: &str) -> bool {
        self.operators.get(name).is_some_and(|op| {
            op.current_room.is_empty()
                && op.idle_rest_check.is_some_and(|(limit, mood, stamp)| {
                    limit >= op.upper_limit && mood == op.mood && stamp == op.time_stamp_micros
                })
        })
    }

    pub fn stop_idle_dorm_search(&mut self) {
        if !self.idle_dorm_search_exhausted {
            self.idle_dorm_search_exhausted = true;
            self.idle_dorm_search_stopped_at_micros = Some(self.now_micros);
        }
    }

    pub fn refresh_idle_dorm_search(&mut self, reason: &str, names: Option<&Set>) -> bool {
        if reason.is_empty()
            && (!self.idle_dorm_search_exhausted
                || self
                    .idle_dorm_search_stopped_at_micros
                    .is_none_or(|t| self.now_micros - t < micros(1.)))
        {
            return false;
        }
        self.idle_dorm_search_exhausted = false;
        self.idle_dorm_search_stopped_at_micros = None;
        self.idle_dorm_refresh_epoch += 1;
        let clear = |op: &mut Op| {
            op.dorm_mood_fallback.clear();
            op.dorm_mood_peers.clear();
            op.idle_rest_check = None;
        };
        if let Some(names) = names {
            for name in names {
                self.dorm_mood_estimates.shift_remove(name);
                if let Some(op) = self.operators.get_mut(name) {
                    clear(op);
                }
            }
        } else {
            self.dorm_mood_estimates.clear();
            self.operators.values_mut().for_each(clear);
        }
        true
    }

    pub fn skip_idle_dorm_release(&self, name: &str) -> bool {
        if !self.alpha {
            return false;
        }
        self.free_room_excluded(name)
            || self.free_room
                && self.operators.get(name).is_some_and(|op| {
                    op.is_resting()
                        && op.dorm_mood_fallback == op.current_room
                        && !self.is_free_blacklisted(name)
                        && !op.workaholic
                        && has_resting_mood(Some(op), self.now_micros)
                        && resting_mood(Some(op), self.now_micros) >= op.upper_limit
                        && !op.rest_mood_limit
                })
    }
}

fn read_limit(value: &Value) -> Result<Value> {
    ensure!(
        value.is_object(),
        "mood limits must contain lower and upper"
    );
    let number = |key: &str, fallback: f64| match value.get(key) {
        None => fallback,
        Some(Value::Bool(v)) => u8::from(*v) as f64,
        Some(Value::String(v)) => v.trim().parse::<f64>().unwrap_or(f64::NAN),
        Some(v) => v.as_f64().unwrap_or(f64::NAN),
    };
    let lower = number("lower", 0.);
    let upper = number("upper", 24.);
    ensure!(
        lower >= 0. && upper <= 24. && lower < upper,
        "mood limits require 0 <= lower < upper <= 24"
    );
    Ok(json!({"lower":lower,"upper":upper}))
}

pub fn read_mood_limits(conf: &Value, resolve: impl Fn(&str) -> Result<String>) -> Result<Value> {
    let (all, personal) = (&conf["mood_limits"], &conf["operator_mood_limits"]);
    if all.is_null() && personal.is_null() {
        return Ok(Value::Null);
    }
    let mut operators = json!({});
    if !personal.is_null() {
        let Some(limits) = personal.as_object() else {
            anyhow::bail!("operator_mood_limits must be a mapping")
        };
        for (name, limit) in limits {
            let id = resolve(name)?;
            operators[id] = read_limit(limit)?;
        }
    }
    let mut out = json!({});
    if !all.is_null() {
        out["all"] = read_limit(all)?;
    }
    out["operators"] = operators;
    Ok(out)
}

// init_mood_limit's final precedence is personal > Ling/Dusk and their groups >
// global > Totter. Only primaries and their selected replacement columns count.
pub fn initialize_alpha_mood_limits(
    data: &mut Data,
    mode: i32,
    config: &Value,
    previous: &Map<f64>,
) {
    let mut planned: Set = data.plan.values().flatten().cloned().collect();
    for op in data.operators.values() {
        planned.extend(op.replacement.iter().cloned());
    }
    let named = |name: &str| data.operators.values().find(|op| op.native_name == name);
    let ling = named("令");
    let dusk = named("夕");
    let mut special: Map<(f64, f64)> = Map::default();
    if (0..=3).contains(&mode) {
        if let Some(op) = ling {
            special.insert(
                op.name.clone(),
                match mode {
                    1 => (0., 12.),
                    2 => (12., 24.),
                    _ => (0., 24.),
                },
            );
        }
        if let Some(op) = dusk {
            special.insert(
                op.name.clone(),
                match mode {
                    1 => (12., 24.),
                    2 => (0., 12.),
                    _ => (0., 24.),
                },
            );
        }
    }
    for op in [dusk, ling].into_iter().flatten() {
        if !op.room.starts_with("dorm") && !op.group.is_empty() {
            for member in data.operators.values().filter(|m| {
                m.group == op.group
                    && !m.room.starts_with("dorm")
                    && !matches!(m.native_name.as_str(), "令" | "夕")
            }) {
                special.insert(
                    member.name.clone(),
                    (if matches!(mode, 1 | 2) { 12. } else { 0. }, 24.),
                );
            }
        }
    }
    let totter = named("铅踝").filter(|op| op.is_high()).map(|op| {
        let together = named("红云").is_some_and(|other| other.is_high() && op.room == other.room);
        (
            op.name.clone(),
            if together { (8., 12.) } else { (20., 24.) },
        )
    });
    let parse = |value: &Value| Some((value["lower"].as_f64()?, value["upper"].as_f64()?));
    let global = parse(&config["all"]);
    let half = match mode {
        1 => "令",
        2 => "夕",
        _ => "",
    };
    for op in data.operators.values_mut() {
        let enabled = planned.contains(&op.name);
        let personal = parse(&config["operators"][&op.name]);
        op.custom_mood_limit = enabled && (personal.is_some() || global.is_some());
        op.rest_mood_limit = enabled && (personal.is_some() || op.native_name == half);
        (op.lower_limit, op.upper_limit) = if enabled {
            personal
                .or_else(|| special.get(&op.name).copied())
                .or(global)
                .or_else(|| {
                    totter
                        .as_ref()
                        .filter(|(name, _)| *name == op.name)
                        .map(|(_, pair)| *pair)
                })
                .unwrap_or((0., 24.))
        } else {
            (0., 24.)
        };
    }
    for bed in &mut data.dorms {
        let (Some(op), Some(end)) = (data.operators.get_mut(&bed.name), bed.time_micros) else {
            continue;
        };
        let Some(&old) = previous.get(&op.name).filter(|&&old| old != op.upper_limit) else {
            continue;
        };
        if let Some(stamp) = op
            .time_stamp_micros
            .filter(|_| has_resting_mood(Some(op), data.now_micros))
        {
            if op.mood >= op.upper_limit {
                bed.time_micros = Some(data.now_micros);
                continue;
            }
            if old > op.mood {
                let interval = (end - stamp) as f64 * (op.upper_limit - op.mood) / (old - op.mood);
                bed.time_micros = Some(stamp + interval.round_ties_even() as i64);
                continue;
            }
        }
        bed.time_micros = None;
        op.time_stamp_micros = None;
    }
}
