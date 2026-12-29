//! Mower observes the same physical orders and counters as the event clock.
use super::{Production, Station};
use crate::{Frame, World};
use anyhow::{Context, Result, ensure};

impl Production {
    pub fn native_has_trade(&self, room: &str) -> bool {
        self.stations.contains_key(room)
    }
    pub fn native_has_manufacture(&self, room: &str) -> bool {
        self.factories.contains_key(room)
    }

    pub fn native_pending_trade_orders(&self, room: Option<&str>) -> i32 {
        if let Some(id) = room {
            self.stations.get(id).map_or(0, Station::pending)
        } else {
            self.stations.values().map(Station::pending).sum()
        }
    }

    pub fn native_pending_manufacturing_items(&self) -> i32 {
        self.factories.values().map(|m| m.pending).sum()
    }

    pub fn native_pending_recycle_items(&self) -> i32 {
        self.recycle.as_ref().map_or(0, |r| r.pending)
    }

    pub fn native_remaining_seconds(&self, room: &str, f: &Frame) -> Result<f64> {
        let (index, _, station) = self
            .stations
            .get_full(room)
            .with_context(|| format!("Native trade facility is unavailable: {room}"))?;
        let Some(active) = &station.active else {
            return Ok(0.0);
        };
        let clock = &self.trade_clocks[index];
        let factor = if !active.affected() {
            1.0
        } else if self.cached.matches(f) {
            clock.factor
        } else {
            f.evaluations[room].efficiency_percent / 100.0
        };
        ensure!(factor > 0.0, "Native trade timer is unavailable: {room}");
        Ok((clock.remaining / factor * 60.0).max(0.0))
    }

    pub fn native_collect_recycle_items(&mut self, w: &mut World) -> Result<()> {
        self.mutation += 1;
        if let Some(r) = &mut self.recycle {
            r.collect(w, &mut self.ledger);
        }
        Ok(())
    }

    pub fn native_collect_trade_orders(&mut self, w: &mut World, f: &Frame) -> Result<()> {
        self.mutation += 1;
        self.finish(w, f)?;
        self.collect_trading(w);
        self.open_work(w, f)
    }

    pub fn native_collect_manufacturing_items(&mut self, w: &mut World, f: &Frame) -> Result<()> {
        self.mutation += 1;
        self.finish(w, f)?;
        self.collect_manufacturing(w);
        self.open_work(w, f)
    }

    pub fn native_accept_order(&mut self, w: &mut World, room: &str, f: &Frame) -> Result<bool> {
        self.mutation += 1;
        self.finish(w, f)?;
        let station = self
            .stations
            .get_mut(room)
            .with_context(|| format!("Native trade facility is unavailable: {room}"))?;
        let before = station.pending();
        station.collect(w, &mut self.ledger, self.policy.pays_materials(), 1);
        let accepted = station.pending() < before;
        self.open_work(w, f)?;
        Ok(accepted)
    }
}
