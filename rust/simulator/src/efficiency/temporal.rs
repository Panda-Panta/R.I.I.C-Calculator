//! A skill's unlocked version determines both its event boundaries and its
//! value. Between roster and morale changes only its work clock advances.

use crate::{Evaluation, Frame, Map, Room, catalog::Catalog};
use std::sync::Arc;

#[derive(Clone, Copy, Debug)]
enum Warmup {
    Linear { initial: f64, slope: f64, cap: f64 },
    Delayed { threshold: f64, bonus: f64 },
}

impl Warmup {
    fn value(self, hours: f64, hourly: bool) -> f64 {
        match self {
            Self::Delayed { threshold, bonus } => {
                if hours >= threshold {
                    bonus
                } else {
                    0.
                }
            }
            Self::Linear {
                initial,
                slope,
                cap,
            } => {
                let elapsed = if hourly { hours.floor() } else { hours };
                (initial + slope * elapsed).min(cap)
            }
        }
    }
}

fn warmup(buff_id: &str) -> Option<Warmup> {
    let (initial, slope, cap) = match buff_id {
        "manu_prod_spd_addition[100]" => (0., 2., 20.),
        "manu_prod_spd_addition[030]" | "manu_prod_spd_addition[031]" => (20., 1., 25.),
        "manu_prod_spd_addition[040]" | "manu_prod_spd_addition[041]" => (15., 2., 25.),
        "power_rec_spd&addition[000]" => (10., 1., 15.),
        "power_rec_spd&addition[001]" => (15., 1., 20.),
        "meet_spd_hast[000]" => (20., 2., 30.),
        "manu_prod_cost_min[001]" => {
            return Some(Warmup::Delayed {
                threshold: 12.,
                bonus: 10.,
            });
        }
        _ => return None,
    };
    Some(Warmup::Linear {
        initial,
        slope,
        cap,
    })
}

pub fn is_warmup_skill(buff_id: &str) -> bool {
    warmup(buff_id).is_some()
}

pub fn temporal_boundaries(catalog: &Catalog, id: &str) -> Vec<f64> {
    let mut events = Vec::new();
    if let Some(operator) = catalog.get(id) {
        for skill in &operator.skills {
            match warmup(&skill.buff_id) {
                Some(Warmup::Linear {
                    initial,
                    slope,
                    cap,
                }) => {
                    let max_hour = ((cap - initial) / slope) as u32;
                    events.extend((1..=max_hour).map(f64::from));
                }
                Some(Warmup::Delayed { threshold, .. }) => events.push(threshold),
                None => (),
            }
        }
    }
    events.sort_unstable_by(f64::total_cmp);
    events.dedup();
    events
}

pub fn temporal_skill_bonus(buff_id: &str, hours: f64, hourly: bool) -> Option<f64> {
    if !hours.is_finite() || hours < 0. {
        return None;
    }
    Some(warmup(buff_id)?.value(hours, hourly))
}

fn copied(value: f64) -> f64 {
    ((value / 5.).floor() * 5.).min(40.)
}

#[derive(Debug)]
struct Term {
    slot: usize,
    curve: Warmup,
    stable: f64,
}

#[derive(Debug)]
struct Plan {
    terms: Vec<Term>,
    fixed: f64,
    fixed_copyable: Option<f64>,
}

/// Immutable for the lifetime of this placement, active set and mood band.
/// Snapshot clones share the same curves, never the advancing work clocks.
#[derive(Clone, Debug)]
pub struct TemporalPlan(Arc<Plan>);

impl TemporalPlan {
    pub fn skill_bonus(&self, room: &Room, work_hours: &Map<f64>, hourly: bool) -> f64 {
        let mut variable = 0.;
        for term in &self.0.terms {
            let hours = work_hours.get(&room.operator_ids[term.slot]);
            variable += match hours {
                Some(&hours) if hours.is_finite() && hours >= 0. => term.curve.value(hours, hourly),
                _ => term.stable,
            };
        }
        let copy = self
            .0
            .fixed_copyable
            .map_or(0., |base| copied(base + variable));
        self.0.fixed + variable + copy
    }
}

/// For an additive room, evaluate the ordinary rules once at the steady
/// value, then strip off each curve and the steady copy in simulator order.
pub(super) struct Builder<'a> {
    frame: &'a Frame,
    room: &'a Room,
    defer: bool,
    terms: Vec<Term>,
}

impl<'a> Builder<'a> {
    pub(super) fn new(frame: &'a Frame, room: &'a Room, additive: bool) -> Self {
        Self {
            frame,
            room,
            defer: additive && frame.temporal.contains(&room.id),
            terms: Vec::new(),
        }
    }

    pub(super) fn value(&mut self, id: &str, buff: &str, stable: f64) -> f64 {
        if self.defer
            && let Some(curve) = warmup(buff)
        {
            let slot = self
                .room
                .operator_ids
                .iter()
                .position(|candidate| candidate == id)
                .expect("active provider must occupy a room slot");
            self.terms.push(Term {
                slot,
                curve,
                stable,
            });
            return stable;
        }
        self.frame
            .work_hours
            .get(id)
            .and_then(|&h| temporal_skill_bonus(buff, h, self.frame.hourly))
            .unwrap_or(stable)
    }

    pub(super) fn finish(self, result: &mut Evaluation, copyable: Option<f64>, support: f64) {
        let copy = copyable.map_or(0., copied);
        result.skill_bonus += copy;
        result.skill_bonus += support;
        if self.terms.is_empty() {
            return;
        }
        let stable_sum: f64 = self.terms.iter().map(|term| term.stable).sum();
        let plan = TemporalPlan(Arc::new(Plan {
            terms: self.terms,
            fixed: result.skill_bonus - stable_sum - copy,
            fixed_copyable: copyable.map(|v| v - stable_sum),
        }));
        result.skill_bonus = plan.skill_bonus(self.room, &self.frame.work_hours, self.frame.hourly);
        result.temporal_plan = Some(plan);
    }
}

/// Re-evaluate only the clock terms. Call evaluate after a placement, product,
/// support, active-provider or mood-band change to rebuild the plan.
pub fn at_time(frame: &Frame, room: &Room) -> Evaluation {
    if let Some(previous) = frame.evaluations.get(&room.id)
        && let Some(plan) = &previous.temporal_plan
    {
        let mut next = previous.clone();
        next.skill_bonus = plan.skill_bonus(room, &frame.work_hours, frame.hourly);
        next.efficiency_percent = 100. + next.staff_bonus + next.skill_bonus;
        next
    } else {
        super::evaluate(frame, room)
    }
}
