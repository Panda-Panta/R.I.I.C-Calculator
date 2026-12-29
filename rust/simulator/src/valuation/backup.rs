use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Choice {
    cycle_key: String,
    phases: Vec<Phase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Role {
    Main,
    Backup,
}

#[derive(Deserialize)]
struct Phase {
    role: Role,
    start: f64,
    duration: f64,
}

#[derive(Deserialize)]
struct Backup {
    choices: Vec<Choice>,
    state: Option<Vec<f64>>,
}

struct Curve<'a> {
    points: &'a [f64],
    scores: &'a [f64],
}

impl Curve<'_> {
    fn cumulative(&self, at: f64) -> f64 {
        self.points
            .windows(2)
            .zip(self.scores)
            .fold(0., |sum, (segment, score)| {
                sum + (at.min(segment[1]) - segment[0]).max(0.) * score
            })
    }

    fn coverage(
        &self,
        request: &Request,
        initial: &[f64],
        phases: &[Phase],
        steps: &mut usize,
    ) -> Option<f64> {
        let mut moods = initial.to_vec();
        let mut integral = 0.;
        let mut active = 0.;
        for phase in phases {
            *steps += 1;
            match phase.role {
                Role::Main => recover(&request.actors, &mut moods, phase.duration),
                Role::Backup => {
                    // Every deployment must start fully recovered. An incomplete
                    // recovery at the very end is fine if there is no next call.
                    for (i, actor) in request.actors.iter().enumerate() {
                        if moods[i] < actor.upper_limit - EPS {
                            return None;
                        }
                        moods[i] -= request.rates[i] * phase.duration;
                        if moods[i] < -EPS {
                            return None;
                        }
                    }
                    let lo = (request.window.warmup_hours - phase.start).max(0.);
                    if phase.duration > lo {
                        integral += self.cumulative(phase.duration) - self.cumulative(lo);
                        active += phase.duration - lo;
                    }
                }
            }
        }
        Some(if active > 0. { integral / active } else { 0. })
    }
}

pub(super) fn evaluate(input: &Value, request: &Request, batch: &mut Batch) -> Result<()> {
    let backup = Backup::deserialize(input)?;
    let actors = &request.actors;
    ensure!(
        request.rates.len() == actors.len(),
        "incomplete backup rates"
    );
    let initial: Vec<_> = actors.iter().map(|a| a.upper_limit).collect();
    let Some(points) = backup.state else {
        let maximum = backup
            .choices
            .iter()
            .flat_map(|c| &c.phases)
            .filter(|p| matches!(p.role, Role::Backup))
            .map(|p| p.duration)
            .fold(0., f64::max);
        batch.tick(actors.len());
        let points = cuts(actors, &initial, &request.rates, maximum, false);
        let samples = points
            .windows(2)
            .map(|p| {
                (
                    0.,
                    advance(actors, &initial, &request.rates, (p[0] + p[1]) / 2.),
                )
            })
            .collect();
        batch.actions.push(Action::Scores { samples });
        batch.state = Some(serde_json::to_value(points)?);
        return Ok(());
    };
    ensure!(
        points.len() == request.scores.len() + 1,
        "incomplete backup snapshots"
    );
    let curve = Curve {
        points: &points,
        scores: &request.scores,
    };
    let mut keys = Vec::new();
    let mut scores = serde_json::Map::new();
    let mut steps = 0;
    for choice in backup.choices {
        if let Some(score) = curve.coverage(request, &initial, &choice.phases, &mut steps) {
            scores.insert(choice.cycle_key.clone(), Value::from(score));
            keys.push(choice.cycle_key);
        }
    }
    batch.tick(steps);
    batch.result = Some(json!({"compatibleCycleKeys":keys,"scoreByCycleKey":scores}));
    Ok(())
}
