//! Finite work/rest objective for isolated manufacturing crews. A job owns its
//! entire clock and integral. The host supplies static skill snapshots and
//! observes the original operation budget at the requested checkpoints.
//!
//! A batch ends at a snapshot dependency, so interruption can discard an
//! unfinished column without keeping a live Wasm handle or a partial score.
mod backup;
mod main;
#[cfg(test)]
mod tests;

use anyhow::{Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const EPS: f64 = 1e-8;
const LEVELS: [f64; 8] = [0., 4., 8., 12., 16., 18., 20., 24.];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Actor {
    id: String,
    upper_limit: f64,
    lower_limit: f64,
    custom_mood_limit: bool,
    exhaust_require: bool,
    rest_in_full: bool,
    resting_priority: String,
    recovery: f64,
    #[serde(default)]
    boundaries: Vec<f64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Window {
    warmup_hours: f64,
    sample_hours: f64,
    max_integration_step_hours: f64,
}

#[derive(Deserialize)]
struct Request {
    actors: Vec<Actor>,
    window: Window,
    #[serde(default)]
    rates: Vec<f64>,
    #[serde(default)]
    scores: Vec<f64>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Action {
    Tick {
        count: usize,
    },
    Rates {
        moods: Vec<f64>,
    },
    Verify {
        rates: Vec<f64>,
        samples: Vec<Vec<f64>>,
    },
    Scores {
        samples: Vec<(f64, Vec<f64>)>,
    },
}

#[derive(Serialize, Default)]
struct Batch {
    actions: Vec<Action>,
    phases: Vec<Value>,
    state: Option<Value>,
    result: Option<Value>,
    error: Option<Value>,
}

impl Batch {
    fn tick(&mut self, count: usize) {
        self.actions.push(Action::Tick { count });
    }
    fn unsupported(&mut self, code: &str, message: &str) {
        self.error = Some(json!({"code":code,"message":message}));
    }
}

fn clamp(mood: f64, upper: f64) -> f64 {
    if mood < EPS {
        0.
    } else if mood > upper - EPS {
        upper
    } else {
        mood
    }
}

fn advance(actors: &[Actor], initial: &[f64], rates: &[f64], at: f64) -> Vec<f64> {
    actors
        .iter()
        .enumerate()
        .map(|(i, actor)| clamp(initial[i] - rates[i] * at, actor.upper_limit))
        .collect()
}

fn recover(actors: &[Actor], moods: &mut [f64], hours: f64) {
    for (actor, m) in actors.iter().zip(moods) {
        *m = clamp(*m + actor.recovery * hours, actor.upper_limit);
    }
}

fn cuts(actors: &[Actor], initial: &[f64], rates: &[f64], end: f64, temporal: bool) -> Vec<f64> {
    let mut points = vec![0., end];
    for (i, actor) in actors.iter().enumerate() {
        if rates[i] > 0. {
            for level in LEVELS {
                let at = (initial[i] - level) / rates[i];
                if at > EPS && at < end - EPS {
                    points.push(at);
                }
            }
        }
        if temporal {
            points.extend(
                actor
                    .boundaries
                    .iter()
                    .copied()
                    .filter(|&at| at > 0. && at < end),
            );
        }
    }
    points.sort_unstable_by(f64::total_cmp);
    points.dedup();
    points
}

/// The state belongs to this one request chain. Every returned action is
/// consumed in order before the next call, including checks on cache hits.
pub fn evaluate(input: &Value) -> Result<Value> {
    let request = Request::deserialize(input)?;
    let window = &request.window;
    ensure!(
        window.warmup_hours >= 0.
            && window.sample_hours > 0.
            && (window.warmup_hours + window.sample_hours).is_finite()
            && window.max_integration_step_hours > 0.,
        "invalid valuation window"
    );
    ensure!(
        !request.actors.is_empty() && request.actors.iter().all(|a| a.recovery > 0.),
        "missing crew or recovery"
    );
    ensure!(
        request.rates.iter().all(|&rate| rate >= 0.),
        "negative work rate"
    );
    let mut batch = Batch::default();
    match input["role"].as_str() {
        Some("main") => main::evaluate(input, &request, &mut batch)?,
        Some("backup") => backup::evaluate(input, &request, &mut batch)?,
        _ => bail!("unknown crew role"),
    }
    Ok(serde_json::to_value(batch)?)
}
