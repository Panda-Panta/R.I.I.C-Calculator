//! Relative, microsecond-quantized scheduler delays and continuous physical
//! hours are different clocks. An order may split a work interval without
//! moving its original endpoint or resampling its morale integral.
use crate::{EPS, World, morale::Motion, request::Limits};

pub(crate) fn snapped(x: f64) -> f64 {
    if x <= EPS {
        0.
    } else if x >= 24. - EPS {
        24.
    } else {
        x
    }
}

#[derive(Default)]
pub(crate) struct Clock {
    resume: Option<Resume>,
    next: Option<f64>,
    endpoint: Vec<(usize, f64)>,
    snapped_revision: Option<u64>,
}
struct Resume {
    end: f64,
    action_at: f64,
}
impl Clock {
    pub fn delay(&mut self, now: f64) -> Option<f64> {
        if let Some(r) = &self.resume {
            Some(r.action_at - now)
        } else {
            self.next.take()
        }
    }
    pub fn remaining(&self, now: f64) -> Option<f64> {
        self.resume.as_ref().map(|r| r.end - now)
    }
    pub fn interrupt(&mut self) {
        self.resume = None;
        self.next = None;
    }
    pub fn split(&mut self, w: &World, slopes: &[Motion], dt: f64, action: f64) {
        if self.resume.is_some() {
            return;
        }
        self.endpoint.clear();
        self.endpoint.extend(
            slopes
                .iter()
                .map(|m| (m.index, snapped(w.morale[m.index] + m.rate * dt))),
        );
        self.resume = Some(Resume {
            end: w.time + dt,
            action_at: w.time + action,
        });
        self.next = None;
    }
    pub fn can_skip_wake(&self, now: f64) -> bool {
        self.resume
            .as_ref()
            .is_some_and(|r| now < r.action_at - EPS)
    }
    pub fn remember(&mut self, delay: f64) {
        if self.resume.is_none() {
            self.next = Some(delay);
        }
    }
    #[inline]
    pub fn advance(
        &mut self,
        w: &mut World,
        dt: f64,
        slopes: &[Motion],
        mut observe: impl FnMut(&Motion, f64),
    ) -> bool {
        w.time += dt;
        let first = self.snapped_revision != Some(w.config_revision);
        if self
            .resume
            .as_ref()
            .is_some_and(|r| (w.time - r.end).abs() <= EPS)
        {
            let r = self.resume.take().unwrap();
            w.time = r.end;
            for (i, val) in self.endpoint.drain(..) {
                w.morale[i] = val;
            }
            self.next = None;
        } else if first {
            for m in slopes {
                let value = &mut w.morale[m.index];
                *value = snapped(*value + m.rate * dt);
            }
        } else {
            for m in slopes {
                let value = &mut w.morale[m.index];
                *value = snapped(*value + m.rate * dt);
                observe(m, *value);
            }
            return false;
        }
        // A newly loaded plan can contain unplaced morale near zero or full.
        // In that case the caller rebuilds the entire projection. Never publish
        // a partial update before the check, even for a moving operator.
        let mut extra = false;
        if first {
            for value in w.morale.values_mut() {
                let next = snapped(*value);
                extra |= next != *value;
                *value = next;
            }
            self.snapped_revision = Some(w.config_revision);
        }
        if !extra {
            for m in slopes {
                observe(m, w.morale[m.index]);
            }
        }
        extra
    }
}

pub(crate) fn cap(w: &World, limits: Limits, action: f64) -> f64 {
    let mut dt = limits.max_step.min(limits.end - w.time);
    if w.time < limits.warmup - EPS {
        dt = dt.min(limits.warmup - w.time);
    }
    if w.config["mowerPolicy"].is_object() {
        dt = dt.min(action);
    }
    for at in [w.next_planning_time, w.next_fiammetta_check_time]
        .iter()
        .chain(w.return_deadlines.values())
    {
        let until = at - w.time;
        if until > EPS {
            dt = dt.min(until);
        }
    }
    dt
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn subdivision_preserves_original_endpoint() {
        let mut w = World {
            time: 9.45,
            ..Default::default()
        };
        w.morale.insert("placed".into(), 14.2);
        let slopes = [Motion {
            index: 0,
            rate: -0.87,
            mask: 0,
        }];
        let mut c = Clock::default();
        c.split(&w, &slopes, 0.25, 0.3);
        c.advance(&mut w, 0.059, &slopes, |_, _| {});
        assert!(c.can_skip_wake(w.time));
        let dt = c.remaining(w.time).unwrap();
        c.advance(&mut w, dt, &slopes, |_, _| {});
        assert_eq!(w.morale["placed"], 14.2 - 0.87 * 0.25);
        assert_eq!(w.time, 9.45 + 0.25);
        assert!(c.remaining(w.time).is_none());
    }
    #[test]
    fn a_decision_discards_the_old_endpoint() {
        let mut w = World::default();
        w.morale.insert("a".into(), 5.);
        let rates = [Motion {
            index: 0,
            rate: -1.,
            mask: 0,
        }];
        let mut c = Clock::default();
        c.split(&w, &rates, 1., 0.25);
        c.advance(&mut w, 0.25, &rates, |_, _| {});
        assert!(!c.can_skip_wake(w.time));
        c.interrupt();
        w.morale["a"] = 14.;
        c.advance(&mut w, 0.75, &rates, |_, _| {});
        assert_eq!(w.morale["a"], 13.25);
    }

    #[test]
    fn whole_frame_refresh_never_receives_a_partial_clock_update() {
        let mut w = World::default();
        w.morale.insert("a".into(), 0.25);
        w.morale.insert("idle".into(), EPS / 2.);
        let mut clock = Clock::default();
        let moving = [Motion {
            index: 0,
            rate: -1.,
            mask: 0,
        }];
        assert!(clock.advance(&mut w, 0.25, &moving, |_, _| panic!("partial observation")));
        assert_eq!([w.morale[0], w.morale[1]], [0., 0.]);
        let mut observations = vec![];
        assert!(!clock.advance(&mut w, 0.25, &moving, |m, v| {
            observations.push((m.index, v))
        }));
        assert_eq!(observations, [(0, 0.)]);
    }
}
