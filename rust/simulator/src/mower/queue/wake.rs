//! Wake ordinary planning on downward threshold crossings only.
use crate::mower::data::{Data, Op, resting_threshold_for};
use crate::{Map, World};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PlanningWake {
    pub time_micros: i64,
    pub names: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default)]
struct Candidate {
    operator: usize,
    threshold: f64,
    mood: usize,
    rate: usize,
}

/// Only the built-in scheduler owns the revisions of both registrations and
/// physical slots. Public queries rebuild from the caller's live roster.
#[derive(Clone, Debug, Default)]
pub struct PlanningIndex {
    observed_layout: Option<u64>,
    roster: Option<(u64, usize, usize)>,
    layout: Option<(u64, usize)>,
    thresholds: Vec<Option<f64>>,
    exhaust_groups: Vec<usize>,
    candidates: Vec<Candidate>,
    ties: Vec<usize>,
}

impl PlanningIndex {
    pub(crate) fn observe_layout(&mut self, physical_revision: u64) {
        self.observed_layout = Some(physical_revision);
    }

    fn prepare(&mut self, w: &World, data: &Data) {
        let layout = self.observed_layout.take().map(|r| (r, w.occupants.len()));
        let roster = (
            w.config_revision,
            data.pos_mutation_epoch,
            data.operators.len(),
        );
        if layout.is_none() || self.roster != Some(roster) {
            self.exhaust_groups.clear();
            let mut shared = false;
            for (i, op) in data.operators.values().enumerate() {
                shared |= op.multi_group();
                if op.exhaust_require && !op.group.is_empty() {
                    self.exhaust_groups.push(i);
                }
            }
            // A shared follower may change its active binding between two
            // position updates. Its group threshold and exhaust peers then
            // change too, so do not reuse that registration across queries.
            self.roster = (layout.is_some() && !shared).then_some(roster);
            self.thresholds.clear();
            self.thresholds.extend(
                data.operators
                    .values()
                    .map(|op| threshold(data, op, &self.exhaust_groups)),
            );
            self.layout = None;
        }
        if layout.is_some() && self.layout == layout {
            return;
        }
        self.layout = layout;
        self.candidates.clear();
        for (slot, name) in &w.occupants {
            let Some((room, _)) = slot.rsplit_once('_') else {
                continue;
            };
            if room.is_empty() || room.starts_with("dorm") || room == "factory" || room == "train" {
                continue;
            }
            let Some(operator) = data.operators.get_index_of(name) else {
                continue;
            };
            let Some(threshold) = self.thresholds[operator] else {
                continue;
            };
            self.candidates.push(Candidate {
                operator,
                threshold,
                ..Default::default()
            });
        }
    }
}

fn lookup<'a>(map: &'a Map<f64>, name: &str, ordinal: &mut usize) -> Option<&'a f64> {
    if let Some((key, value)) = map.get_index(*ordinal)
        && key == name
    {
        return Some(value);
    }
    let (i, _, value) = map.get_full(name)?;
    *ordinal = i;
    Some(value)
}

fn threshold(data: &Data, op: &Op, exhaust_groups: &[usize]) -> Option<f64> {
    let room = &op.room;
    if !op.is_high()
        || op.workaholic
        || room.is_empty()
        || room.starts_with("dorm")
        || room.starts_with("factory")
        || room.starts_with("train")
    {
        return None;
    }
    if op.exhaust_require {
        return Some(op.lower_limit + 2.);
    }
    if !op.group.is_empty()
        && exhaust_groups
            .iter()
            .any(|&i| data.operators[i].group == op.group)
    {
        return None;
    }
    let limit = op.lower_limit
        + (op.upper_limit - op.lower_limit) * resting_threshold_for(op, &data.policy);
    Some(if data.alpha && op.custom_mood_limit {
        limit
    } else {
        limit.floor().min(op.upper_limit - 2.)
    })
}

/// Rates and morale are a single physical observation. Ceil the absolute
/// deadline so a split integration interval cannot move the wake by a tick.
pub fn refresh_planning_wake(
    index: &mut PlanningIndex,
    wake: &mut Option<PlanningWake>,
    w: &World,
    data: &Data,
    work: &Map<f64>,
) {
    index.prepare(w, data);
    let mut best = None;
    let ties = &mut index.ties;
    ties.clear();
    for candidate in &mut index.candidates {
        let (name, op) = data
            .operators
            .get_index(candidate.operator)
            .expect("candidate has a current roster ordinal");
        let Some(&mood) = lookup(&w.morale, name, &mut candidate.mood) else {
            continue;
        };
        if mood <= candidate.threshold
            || op.is_resting()
            || !data.busy_resting_names.is_empty() && data.busy_resting_names.contains(&op.name)
            || op.current_room.is_empty() && data.is_standby(&op.name)
        {
            continue;
        }
        let Some(&rate) = lookup(work, name, &mut candidate.rate) else {
            continue;
        };
        if !rate.is_finite() || rate <= 0. {
            continue;
        }
        let at = (data.now_micros + 1)
            .max(((w.time + (mood - candidate.threshold) / rate) * 3_600_000_000.).ceil() as i64);
        if best.is_none_or(|time| at < time) {
            best = Some(at);
            ties.clear();
            ties.push(candidate.operator);
        } else if best == Some(at) {
            ties.push(candidate.operator);
        }
    }
    let Some(time_micros) = best else {
        *wake = None;
        return;
    };
    ties.sort_unstable();
    ties.dedup();
    let result = wake.get_or_insert_with(PlanningWake::default);
    result.time_micros = time_micros;
    result.names.resize_with(ties.len(), String::new);
    for (previous, &i) in result.names.iter_mut().zip(ties.iter()) {
        let name = &data.operators[i].name;
        if previous != name {
            previous.clone_from(name)
        }
    }
}

pub fn next_mood_planning_wake(w: &World, data: &Data, work: &Map<f64>) -> Option<PlanningWake> {
    let mut wake = None;
    refresh_planning_wake(&mut PlanningIndex::default(), &mut wake, w, data, work);
    wake
}
