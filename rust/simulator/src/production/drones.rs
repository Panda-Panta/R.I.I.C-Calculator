//! Shared physical stock. A successful spend debits once, even if its work
//! covers multiple manufacturing units. Unusable work cannot be refunded.
use super::{
    Production,
    clock::FactoryClock,
    factory::Factory,
    ledger::{Details, Ledger},
};
use crate::{EPS, Frame, World};
use anyhow::{Result, ensure};
use serde::Serialize;

#[derive(Clone, Serialize)]
pub(super) struct Drones {
    pub capacity: f64,
    initial: f64,
    pub stock: f64,
    generated: f64,
    overflow: f64,
    consumed: f64,
}

impl Drones {
    pub fn new(initial: f64, capacity: f64) -> Result<Self> {
        ensure!(
            initial.is_finite() && initial >= 0.0 && initial <= capacity,
            "Invalid drone state"
        );
        Ok(Self {
            capacity,
            initial,
            stock: initial,
            generated: 0.0,
            overflow: 0.0,
            consumed: 0.0,
        })
    }

    pub fn rate(f: &Frame) -> f64 {
        let mut bonus = 0.0;
        for r in f.rooms.iter().filter(|r| r.kind == "power") {
            bonus += (f.evaluations[&r.id].efficiency_percent - 100.0) / 100.0;
        }
        (1.0 + bonus).max(0.0) / 6.0
    }

    pub fn generate(
        &mut self,
        w: &World,
        ledger: &mut Ledger,
        hours: f64,
        rate: f64,
    ) -> Result<()> {
        let minutes = hours * 60.0;
        ensure!(
            minutes.is_finite() && minutes >= 0.0 && rate.is_finite() && rate >= 0.0,
            "Invalid drone generation"
        );
        let generated = minutes * rate;
        let old = self.stock;
        if old == self.capacity && old > 0.0 {
            // A full hangar still accumulates both totals on every physical step.
            self.generated += generated;
            self.overflow += generated;
            return Ok(());
        }
        let accepted = generated.min(self.capacity - old);
        self.stock = old + accepted;
        self.generated += generated;
        self.overflow += generated - accepted;
        // Post the difference after rounding to stored stock.
        ledger.credit_drones(w.time + hours, self.stock - old);
        Ok(())
    }

    pub fn spend(
        &mut self,
        w: &mut World,
        ledger: &mut Ledger,
        n: f64,
        reason: &'static str,
    ) -> Result<f64> {
        ensure!(
            n.fract() == 0.0 && n >= 0.0 && n <= self.stock + EPS,
            "Invalid drone spend"
        );
        self.stock = (self.stock - n).max(0.0);
        self.consumed += n;
        ledger.post(w, reason, &[("drone", -n)]);
        Ok(n * 3.0)
    }
}

fn required(minutes: f64) -> f64 {
    ((minutes - EPS).max(0.0) / 3.0).ceil()
}

fn apply_factory_work(
    w: &mut World,
    ledger: &mut Ledger,
    m: &mut Factory,
    clock: &mut FactoryClock,
    mut work: f64,
    finite: bool,
    collect: bool,
) {
    while work > EPS {
        m.fund(w, ledger, finite);
        let (used, unused) = m.extra_work(clock, work);
        work = unused;
        if collect {
            m.collect(w, ledger);
        }
        m.fund(w, ledger, finite);
        if used == 0.0 || !m.running() {
            break;
        }
    }
    if work > EPS {
        ledger.record(
            w.time,
            "unused-drone-base-minutes",
            &m.id,
            Details::Amount { amount: work },
        );
    }
}

impl Production {
    pub(super) fn target_trade(&self) -> Option<usize> {
        let room = self
            .policy
            .drone_room
            .as_deref()
            .filter(|s| !s.is_empty())
            .or(self.policy.trade_room.as_deref().filter(|s| !s.is_empty()));
        if let Some(room) = room {
            self.stations.get_index_of(room)
        } else {
            (!self.stations.is_empty()).then_some(0)
        }
    }

    pub(super) fn can_spend(&self) -> bool {
        if self.policy.target == "trading" {
            return self
                .target_trade()
                .is_some_and(|i| self.stations[i].active.is_some());
        }
        self.factories
            .values()
            .any(|m| self.policy.targets(m) && m.running())
    }

    pub(super) fn spend_surplus(&mut self, w: &mut World) -> Result<()> {
        if self.policy.target == "none"
            || (w.time < self.next_clear - EPS && self.drones.stock < self.drones.capacity - EPS)
        {
            return Ok(());
        }
        let mut budget = (self.drones.stock + EPS).floor() - self.policy.reserve;
        if budget <= 0.0 {
            return Ok(());
        }
        if self.policy.target == "trading" {
            let Some(index) = self.target_trade() else {
                return Ok(());
            };
            let station = &self.stations[index];
            let clock = &mut self.trade_clocks[index];
            let Some(active) = &station.active else {
                return Ok(());
            };
            if active.pepe() {
                return Ok(());
            }
            while budget > 0.0 && clock.remaining > EPS {
                let n = budget.min(required(clock.remaining));
                if n <= 0.0 {
                    break;
                }
                clock.extra_work(self.drones.spend(w, &mut self.ledger, n, "trade-drone")?);
                budget -= n;
                self.ledger.record(
                    w.time,
                    "trade-drone",
                    &station.id,
                    Details::Amount { amount: n },
                );
            }
            return Ok(());
        }
        let finite = self.policy.pays_materials();
        let collect = self.policy.interval == 0.0;
        for (m, clock) in self.factories.values_mut().zip(&mut self.factory_clocks) {
            if !self.policy.targets(m) {
                continue;
            }
            while budget > 0.0 {
                m.fund(w, &mut self.ledger, finite);
                if !m.running() {
                    break;
                }
                if clock.remaining <= EPS {
                    let work = clock.remaining + EPS;
                    m.extra_work(clock, work);
                    if collect {
                        m.collect(w, &mut self.ledger);
                    }
                    m.fund(w, &mut self.ledger, finite);
                    if !m.running() {
                        break;
                    }
                }
                let n = budget.min(required(clock.remaining).max(1.0));
                let work = self
                    .drones
                    .spend(w, &mut self.ledger, n, "manufacture-drone")?;
                budget -= n;
                apply_factory_work(w, &mut self.ledger, m, clock, work, finite, collect);
                self.ledger.record(
                    w.time,
                    "manufacture-drone",
                    &m.id,
                    Details::Amount { amount: n },
                );
            }
            if budget <= 0.0 {
                break;
            }
        }
        Ok(())
    }

    pub fn native_drone_count(&self) -> i32 {
        (self.drones.stock + EPS).floor() as i32
    }

    pub fn native_manufacture_drone_maximum(&self, room: &str) -> i32 {
        self.factories.get_full(room).map_or(0, |(i, _, m)| {
            self.native_drone_count()
                .min(required(m.max_drone_work(&self.factory_clocks[i])) as i32)
        })
    }

    pub fn native_spend_manufacturing_drones(
        &mut self,
        w: &mut World,
        room: &str,
        count: i32,
    ) -> Result<()> {
        ensure!(
            self.factories.contains_key(room),
            "Native manufacture facility is unavailable: {room}"
        );
        ensure!(
            (0..=self.native_manufacture_drone_maximum(room)).contains(&count),
            "Native manufacture drone selection exceeds available work"
        );
        if count == 0 {
            return Ok(());
        }
        self.mutation += 1;
        let work = self.drones.spend(
            w,
            &mut self.ledger,
            count as f64,
            "native-manufacture-drone",
        )?;
        let (i, _, m) = self.factories.get_full_mut(room).expect("checked factory");
        apply_factory_work(
            w,
            &mut self.ledger,
            m,
            &mut self.factory_clocks[i],
            work,
            self.policy.pays_materials(),
            false,
        );
        self.ledger.record(
            w.time,
            "native-manufacture-drone",
            room,
            Details::Count { amount: count },
        );
        Ok(())
    }

    pub fn native_trade_drone_available(&self, room: &str) -> bool {
        !self
            .stations
            .get(room)
            .and_then(|t| t.active.as_ref())
            .is_some_and(|a| a.pepe())
    }

    pub fn native_trade_required_drones(&self, room: &str) -> i32 {
        self.stations
            .get_full(room)
            .filter(|(_, _, t)| t.active.as_ref().is_some_and(|a| !a.pepe()))
            .map_or(0, |(i, _, _)| {
                required(self.trade_clocks[i].remaining) as i32
            })
    }

    pub fn native_spend_trade_drones(
        &mut self,
        w: &mut World,
        room: &str,
        count: i32,
        f: &Frame,
    ) -> Result<()> {
        let Some((i, active)) = self
            .stations
            .get_full(room)
            .and_then(|(i, _, t)| t.active.as_ref().map(|a| (i, a)))
        else {
            anyhow::bail!("Native drone request requires a current trade order: {room}")
        };
        ensure!(!active.pepe(), "Pepe drone interaction is unverified");
        self.mutation += 1;
        let work = self
            .drones
            .spend(w, &mut self.ledger, count as f64, "native-trade-drone")?;
        self.trade_clocks[i].extra_work(work);
        self.ledger.record(
            w.time,
            "native-trade-drone",
            room,
            Details::Count { amount: count },
        );
        self.finish(w, f)?;
        self.open_work(w, f)
    }
}

impl super::Policy {
    fn targets(&self, m: &Factory) -> bool {
        self.drone_room
            .as_deref()
            .filter(|s| !s.is_empty())
            .map_or_else(|| self.target == m.formula.product(), |id| id == m.id)
    }
}
