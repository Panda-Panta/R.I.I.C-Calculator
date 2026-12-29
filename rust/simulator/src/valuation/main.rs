use super::*;

// Bound the size of a single crossing even with a very small integration step.
const SAMPLES_PER_BATCH: usize = 512;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Main {
    group_id: String,
    exhaust_margin: f64,
    max_phases: f64,
    policy: Policy,
    state: Option<State>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Policy {
    resting_threshold: f64,
    #[serde(default)]
    group_rest_in_full_on_mood_gap: bool,
    #[serde(default)]
    group_mood_gap_exclusions: Vec<String>,
    group_mood_gap_threshold_minutes: Option<f64>,
    group_mood_gap_max_extra_wait_hours: Option<f64>,
}

#[derive(Default, Deserialize, Serialize)]
struct State {
    index: usize,
    time: f64,
    moods: Vec<f64>,
    active: f64,
    integral: f64,
    longest: f64,
    work: Option<Work>,
}

#[derive(Default, Deserialize, Serialize)]
struct Work {
    rates: Vec<f64>,
    duration: f64,
    lo: f64,
    points: Vec<f64>,
    interval: usize,
    step: f64,
    widths: Vec<f64>,
    integral: f64,
}

fn due(actor: &Actor, mood: f64, rate: f64, rules: &Main) -> f64 {
    if rate <= 0. {
        return f64::INFINITY;
    }
    if actor.exhaust_require {
        return ((mood - actor.lower_limit - 2.) / rate)
            .max((mood - actor.lower_limit) / rate - rules.exhaust_margin / 60.)
            .max(0.);
    }
    let target = actor.lower_limit
        + (actor.upper_limit - actor.lower_limit) * rules.policy.resting_threshold;
    let threshold = if actor.custom_mood_limit {
        target
    } else {
        target.floor().min(actor.upper_limit - 2.)
    };
    ((mood - threshold) / rate).max(0.)
}

fn return_duration(actors: &[Actor], moods: &[f64], rules: &Main) -> f64 {
    let mut first = f64::INFINITY;
    let mut first_high: Option<f64> = None;
    let mut last: f64 = 0.;
    let mut strict: Option<f64> = None;
    for (a, &m) in actors.iter().zip(moods) {
        let time = ((a.upper_limit - m) / a.recovery).max(0.);
        first = first.min(time);
        last = last.max(time);
        if a.resting_priority == "high" {
            first_high = Some(first_high.map_or(time, |previous| previous.min(time)));
        }
        if a.rest_in_full {
            strict = Some(strict.unwrap_or(0.).max(time));
        }
    }
    let ordinary = (first_high.unwrap_or(first) - 8. / 60.).max(0.);
    let policy = &rules.policy;
    if policy.group_rest_in_full_on_mood_gap
        && !policy.group_mood_gap_exclusions.contains(&rules.group_id)
        && last - first > policy.group_mood_gap_threshold_minutes.unwrap_or(60.) / 60. + 1e-10
    {
        let cap = policy.group_mood_gap_max_extra_wait_hours.unwrap_or(0.);
        let gap_due = if cap > 0. {
            last.min(ordinary + cap)
        } else {
            last
        };
        strict = Some(strict.unwrap_or(0.).max(gap_due));
    }
    strict.unwrap_or(ordinary)
}

impl Work {
    fn start(
        request: &Request,
        rules: &Main,
        state: &State,
        remaining: f64,
        batch: &mut Batch,
    ) -> Self {
        let actors = &request.actors;
        let rates = &request.rates;
        let mandatory = actors.iter().any(|a| a.exhaust_require);
        let duration = actors
            .iter()
            .enumerate()
            .filter(|(_, a)| !mandatory || a.exhaust_require)
            .map(|(i, a)| due(a, state.moods[i], rates[i], rules))
            .fold(remaining, f64::min);
        // Validate the constant-rate premise on the right of every mood cut,
        // including the opening instant, even during discarded warmup hours.
        batch.tick(actors.len());
        let checks = cuts(actors, &state.moods, rates, duration, false);
        let samples = checks
            .windows(2)
            .map(|pair| advance(actors, &state.moods, rates, (pair[0] + 1e-7).min(duration)))
            .collect();
        batch.actions.push(Action::Verify {
            rates: rates.clone(),
            samples,
        });
        let lo = (request.window.warmup_hours - state.time).max(0.);
        let mut points = Vec::new();
        if duration > lo {
            batch.tick(actors.len());
            points.push(lo);
            points.extend(
                cuts(actors, &state.moods, rates, duration, true)
                    .into_iter()
                    .filter(|&at| at > lo && at < duration),
            );
            points.push(duration);
        }
        Self {
            rates: rates.clone(),
            duration,
            lo,
            points,
            ..Default::default()
        }
    }

    fn absorb(&mut self, scores: &[f64]) -> Result<()> {
        ensure!(
            self.widths.len() == scores.len(),
            "incomplete output snapshots"
        );
        for (width, score) in self.widths.drain(..).zip(scores) {
            self.integral += score * width;
        }
        Ok(())
    }

    fn sample(&mut self, request: &Request, initial: &[f64], batch: &mut Batch) -> bool {
        let temporal = request
            .actors
            .iter()
            .any(|a| a.boundaries.iter().any(|&at| at > 0.));
        let mut samples = Vec::new();
        while self.interval + 1 < self.points.len() && samples.len() < SAMPLES_PER_BATCH {
            let a = self.points[self.interval];
            let b = self.points[self.interval + 1];
            let count = if temporal {
                ((b - a) / request.window.max_integration_step_hours)
                    .ceil()
                    .max(1.)
            } else {
                1.
            };
            // Keep both endpoints and the per-phase subtotal. Reassociating
            // either operation changes coefficients on fractional windows.
            let left = a + (b - a) * self.step / count;
            let right = a + (b - a) * (self.step + 1.) / count;
            let at = (left + right) / 2.;
            let moods = advance(&request.actors, initial, &self.rates, at);
            samples.push((if temporal { at } else { 0. }, moods));
            self.widths.push(right - left);
            self.step += 1.;
            if self.step >= count {
                self.interval += 1;
                self.step = 0.;
            }
        }
        if samples.is_empty() {
            return false;
        }
        batch.actions.push(Action::Scores { samples });
        true
    }
}

fn keyed(actors: &[Actor], values: &[f64]) -> Value {
    Value::Object(
        actors
            .iter()
            .zip(values)
            .map(|(a, &v)| (a.id.clone(), Value::from(v)))
            .collect(),
    )
}

fn finish_phase(
    state: &mut State,
    work: Work,
    actors: &[Actor],
    rules: &Main,
    end: f64,
    batch: &mut Batch,
) {
    let mandatory: Vec<_> = actors
        .iter()
        .filter(|a| a.exhaust_require)
        .map(|a| &a.id)
        .collect();
    let margin = (!mandatory.is_empty()).then_some(rules.exhaust_margin);
    if work.duration > work.lo {
        state.integral += work.integral;
        state.active += work.duration - work.lo;
    }
    batch.phases.push(json!({
        "role":"main","start":state.time,"duration":work.duration,
        "initial":keyed(actors,&state.moods),"rates":keyed(actors,&work.rates),
        "mandatory":mandatory,"marginMinutes":margin
    }));
    state.moods = advance(actors, &state.moods, &work.rates, work.duration);
    state.time += work.duration;
    state.index += 1;
    if state.time >= end - EPS {
        return;
    }
    let rest = return_duration(actors, &state.moods, rules).min(end - state.time);
    if !rest.is_finite() || rest < 0. || work.duration + rest <= EPS {
        batch.unsupported("CREW_STALLED_CYCLE", "孤立工作休息轨迹无法继续。");
        return;
    }
    batch
        .phases
        .push(json!({"role":"backup","start":state.time,"duration":rest}));
    state.longest = state.longest.max(rest);
    recover(actors, &mut state.moods, rest);
    state.time += rest;
}

pub(super) fn evaluate(input: &Value, request: &Request, batch: &mut Batch) -> Result<()> {
    let mut rules = Main::deserialize(input)?;
    let actors = &request.actors;
    let end = request.window.warmup_hours + request.window.sample_hours;
    let state = match rules.state.take() {
        None => State {
            moods: actors.iter().map(|a| a.upper_limit).collect(),
            ..Default::default()
        },
        Some(mut s) => {
            ensure!(s.moods.len() == actors.len(), "incomplete work state");
            let mut work = if let Some(mut work) = s.work.take() {
                ensure!(
                    work.rates.len() == actors.len() && work.interval <= work.points.len(),
                    "invalid work state"
                );
                work.absorb(&request.scores)?;
                work
            } else {
                ensure!(request.rates.len() == actors.len(), "incomplete work rates");
                Work::start(request, &rules, &s, end - s.time, batch)
            };
            if work.sample(request, &s.moods, batch) {
                s.work = Some(work);
                batch.state = Some(serde_json::to_value(s)?);
                return Ok(());
            }
            finish_phase(&mut s, work, actors, &rules, end, batch);
            if batch.error.is_some() {
                return Ok(());
            }
            s
        }
    };
    if state.time >= end - EPS {
        batch.result = Some(json!({
            "u":state.active/request.window.sample_hours,
            "score":if state.active > 0. {state.integral/state.active} else {0.},
            "restHours":state.longest,
            "mainSampleHours":state.active
        }));
    } else {
        batch.tick(1);
        if state.index as f64 >= rules.max_phases {
            batch.unsupported(
                "CREW_PHASE_LIMIT",
                "有限参考事件数超过上限；没有假定已经收敛。",
            );
        } else {
            batch.actions.push(Action::Rates {
                moods: state.moods.clone(),
            });
            batch.state = Some(serde_json::to_value(state)?);
        }
    }
    Ok(())
}
