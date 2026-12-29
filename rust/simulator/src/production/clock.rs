//! Durations are hours, workloads are base minutes. The event search keeps the
//! reference operation order: minutes * percent / 100 for manufacturing, but
//! minutes * (percent / 100) for trade. These differ by an ulp at some ties.
use super::{Production, drones::Drones};
use crate::{EPS, Evaluation, Frame, Map, World, stats};
use anyhow::Result;

/// Only a stable native frame can keep indexed rates. A branch with dynamic
/// product selection always revalidates its targets during settlement.
#[derive(Default, Clone, Copy)]
pub(super) struct CachedFrame {
    revision: u64,
    pub mutation: u64,
    pub needs_settlement: bool,
    charge_rate: f64,
    recycle_pct: f64,
    max_pct: f64,
    max_factor: f64,
    minimum: f64,
}

impl CachedFrame {
    #[inline]
    pub fn matches(&self, frame: &Frame) -> bool {
        self.revision != 0 && frame.revision == self.revision
    }

    pub fn settled(&mut self, mutation: u64) {
        self.minimum = 0.0;
        self.mutation = mutation;
        self.needs_settlement = false;
    }

    fn before_any_completion(&self, dt: f64) -> bool {
        let minutes = dt * 60.0;
        minutes * self.max_pct / 100.0 < self.minimum && minutes * self.max_factor < self.minimum
    }
}

#[derive(Clone, Copy)]
enum Kind {
    Factory,
    Trade,
    Fixed,
}

#[derive(Clone, Copy)]
struct Timer<'a> {
    room: &'a str,
    kind: Kind,
    distance: f64,
    pct: f64,
}

impl Timer<'_> {
    fn work(self, h: f64, pct: f64) -> f64 {
        match self.kind {
            Kind::Factory => h * 60.0 * pct / 100.0,
            Kind::Trade => h * 60.0 * (pct / 100.0),
            Kind::Fixed => h * 60.0,
        }
    }

    fn constant_deadline(self, dt: f64, pct: f64) -> f64 {
        let rate = self.work(1.0, pct);
        if rate <= 0.0 || self.work(dt, pct) < self.distance {
            return dt;
        }
        let mut exact = self.distance / rate;
        if self.work(exact, pct) < self.distance {
            exact = dt.min(exact * (1.0 + 2.0 * f64::EPSILON));
        }
        dt.min(exact)
    }

    // Solve the integral of a linearly increasing efficiency. Compare the
    // candidate and its left neighbor to real frames before accepting it.
    // Discontinuous copying and falling rates go to the joint binary search.
    fn quadratic(
        self,
        dt: f64,
        initial: f64,
        zero: f64,
        half: f64,
        varied: &mut impl FnMut(f64) -> Map<Evaluation>,
    ) -> Option<f64> {
        if self.distance <= 0.0 || matches!(self.kind, Kind::Fixed) {
            return None;
        }
        if dt == initial && dt * 60.0 * half / 100.0 < self.distance {
            return Some(dt);
        }
        if half < zero || (zero <= 0.0 && half <= zero) {
            return None;
        }
        let slope = (half - zero) / initial;
        let target = self.distance * 100.0 / 60.0;
        let h = if slope == 0.0 {
            target / zero
        } else {
            (2.0 * target) / (zero + (zero * zero + 4.0 * slope * target).sqrt())
        };
        if !h.is_finite() || h <= 0.0 {
            return None;
        }
        let mut crosses = |x: f64| {
            x * 60.0 * varied(x / 2.0)[self.room].efficiency_percent / 100.0 >= self.distance
        };
        let tol = (f64::EPSILON * dt * 8.0).max(1e-14);
        if h <= dt + tol {
            let mut hi = dt.min(h);
            let mut ok = crosses(hi);
            if !ok && hi < dt {
                hi = dt.min(h + (f64::EPSILON * h * 8.0).max(1e-14));
                ok = crosses(hi);
            }
            if ok {
                let lo = (hi - (hi * 1e-12).max(1e-13)).max(0.0);
                if !crosses(lo) {
                    return Some(hi);
                }
            }
            return (hi == dt && !ok).then_some(dt);
        }
        (!crosses(dt)).then_some(dt)
    }
}

impl Production {
    pub(super) fn cache_frame(&mut self, f: &Frame) -> Result<()> {
        if !self.policy.native || self.policy.switching.enabled || f.revision == 0 {
            self.cached.revision = 0;
            return Ok(());
        }
        let mut cached = CachedFrame {
            revision: f.revision,
            mutation: self.mutation,
            charge_rate: Drones::rate(f),
            max_factor: 1.0, // Pepe always progresses at normal speed.
            ..Default::default()
        };
        if self.recycle.is_some() {
            cached.recycle_pct = stats::try_recycle_efficiency(f, false)?;
        }
        for m in self.factories.values() {
            cached.max_pct = cached.max_pct.max(m.pct);
        }
        for t in self.stations.values() {
            cached.max_factor = cached.max_factor.max(t.pct / 100.0);
        }
        self.cached = cached;
        Ok(())
    }

    fn deadlines(&self, time: f64, maximum: f64, zero: &Frame) -> Result<f64> {
        let mut dt = if self.policy.native {
            maximum
        } else {
            maximum.min(self.next_collection - time)
        };
        if self.policy.switching.enabled {
            for pending in self.factories.values().filter_map(|m| m.pending_switch) {
                if let Some(ready) = pending.ready_at {
                    dt = dt.min((ready - time).max(0.0));
                } else if !pending.accelerated {
                    dt = dt.min(1.0 / 60.0);
                }
            }
        }
        if let Some(r) = &self.recycle {
            let speed = if self.cached.matches(zero) {
                self.cached.recycle_pct
            } else {
                stats::try_recycle_efficiency(zero, false)?
            };
            dt = dt.min(r.deadline(speed));
        }
        if !self.policy.native && self.policy.target != "none" {
            let rate = Drones::rate(zero);
            if self.can_spend() && rate > 0.0 && self.drones.stock < self.drones.capacity - EPS {
                dt = dt.min((self.drones.capacity - self.drones.stock) / rate / 60.0);
            }
            if self.next_clear > time + EPS {
                dt = dt.min(self.next_clear - time);
            }
        }
        Ok(dt)
    }

    fn timers(&self) -> impl Iterator<Item = Timer<'_>> {
        let factories = self
            .factories
            .values()
            .filter(|m| m.running())
            .map(|m| Timer {
                room: &m.id,
                kind: Kind::Factory,
                distance: m.remaining,
                pct: m.pct,
            });
        let stations = self.stations.values().filter_map(|t| {
            let active = t.active.as_ref()?;
            Some(Timer {
                room: &t.id,
                kind: if active.affected() {
                    Kind::Trade
                } else {
                    Kind::Fixed
                },
                distance: active.remaining.max(0.0),
                pct: t.pct,
            })
        });
        factories.chain(stations)
    }

    /// The supplied function evaluates the native roster at an offset from
    /// the current time. Constant steps do not allocate any midpoint frame.
    pub fn next_step(
        &self,
        w: &World,
        maximum: f64,
        zero: &Frame,
        temporal: bool,
        mut varied: impl FnMut(f64) -> Map<Evaluation>,
    ) -> Result<f64> {
        let initial = self.deadlines(w.time, maximum, zero)?;
        if initial <= 0.0 {
            return Ok(initial);
        }
        let indexed = !temporal && self.cached.matches(zero);
        if indexed
            && self.cached.mutation == self.mutation
            && self.cached.before_any_completion(initial)
        {
            return Ok(initial);
        }
        let mut dt = initial;
        let half = (temporal && !zero.hourly).then(|| varied(initial / 2.0));
        let evals = half.as_ref().unwrap_or(&zero.evaluations);
        let mut variable = Vec::new();
        for timer in self.timers() {
            let pct = if indexed {
                timer.pct
            } else {
                evals[timer.room].efficiency_percent
            };
            let changes = half.is_some()
                && !matches!(timer.kind, Kind::Fixed)
                && (pct != zero.evaluations[timer.room].efficiency_percent
                    || evals[timer.room].skill_bonus != zero.evaluations[timer.room].skill_bonus);
            if changes || timer.distance <= 0.0 {
                variable.push(timer);
            } else {
                dt = timer.constant_deadline(dt, pct);
            }
        }
        if variable.is_empty() {
            return Ok(dt);
        }
        variable.retain(|timer| {
            let start = zero.evaluations[timer.room].efficiency_percent;
            let middle = evals[timer.room].efficiency_percent;
            if let Some(h) = timer.quadratic(dt, initial, start, middle, &mut varied) {
                dt = dt.min(h);
                false
            } else {
                true
            }
        });
        if !variable.is_empty() {
            let mut crosses = |h: f64| {
                let rates = varied(h / 2.0);
                variable
                    .iter()
                    .any(|t| t.work(h, rates[t.room].efficiency_percent) >= t.distance)
            };
            if crosses(dt) {
                let (mut lo, mut hi) = (0.0, dt);
                for _ in 0..48 {
                    let mid = (lo + hi) / 2.0;
                    if crosses(mid) { hi = mid } else { lo = mid }
                }
                dt = hi;
            }
        }
        Ok(dt)
    }

    pub fn advance(&mut self, w: &mut World, hours: f64, frame: &Frame) -> Result<()> {
        let indexed = self.cached.matches(frame);
        if let Some(r) = &mut self.recycle {
            let rate = if indexed {
                self.cached.recycle_pct
            } else {
                stats::try_recycle_efficiency(frame, false)?
            };
            r.advance(hours, rate)?;
        }
        let charge = if indexed {
            self.cached.charge_rate
        } else {
            Drones::rate(frame)
        };
        self.drones.generate(w, &mut self.ledger, hours, charge)?;
        let mut minimum = f64::INFINITY;
        let mut needs_settlement = false;
        for m in self.factories.values_mut() {
            let pct = if indexed {
                m.pct
            } else if m.running() {
                frame.evaluations[&m.id].efficiency_percent
            } else {
                0.0
            };
            m.advance(hours, pct)?;
            if m.running() {
                if m.remaining < minimum {
                    minimum = m.remaining;
                }
            } else if m.needs_settlement() {
                needs_settlement = true;
            }
        }
        for t in self.stations.values_mut() {
            let pct = if indexed {
                t.pct
            } else if t.active.is_some() {
                frame.evaluations[&t.id].efficiency_percent
            } else {
                0.0
            };
            t.advance(hours, pct)?;
            if let Some(a) = &t.active {
                if a.remaining < minimum {
                    minimum = a.remaining;
                }
                if a.remaining <= EPS {
                    needs_settlement = true;
                }
            }
        }
        self.cached.needs_settlement = needs_settlement;
        self.cached.minimum = minimum;
        Ok(())
    }
}
