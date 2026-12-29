use super::ledger::{Details, Ledger};
use crate::{EPS, World};
use anyhow::{Result, bail, ensure};
use serde::Serialize;

// support-facilities.generated.json: recycleTimeRequirement in seconds.
const DURATION: f64 = 172800.0 / 3600.0;

#[derive(Clone)]
pub(super) struct Recycle {
    capacity: i32,
    pub pending: i32,
    remaining: f64,
    blocked: f64,
    completed: i32,
    opening: i32,
    collected: i32,
}

impl Recycle {
    pub fn new(level: i32) -> Result<Self> {
        let capacity = match level {
            1 => 5,
            2 | 3 => 10,
            _ => bail!("Invalid recycle level: {level}"),
        };
        Ok(Self {
            capacity,
            pending: 0,
            remaining: DURATION,
            blocked: 0.0,
            completed: 0,
            opening: 0,
            collected: 0,
        })
    }

    pub fn deadline(&self, pct: f64) -> f64 {
        if self.pending >= self.capacity || pct <= 0.0 {
            f64::INFINITY
        } else {
            self.remaining / (pct / 100.0)
        }
    }

    pub fn advance(&mut self, mut hours: f64, pct: f64) -> Result<()> {
        ensure!(
            hours.is_finite() && hours >= 0.0 && pct.is_finite() && pct >= 0.0,
            "Invalid recycle work interval"
        );
        let speed = pct / 100.0;
        while hours > 1e-10 {
            if self.pending >= self.capacity {
                self.blocked += hours;
                break;
            }
            if speed == 0.0 {
                break;
            }
            let step = hours.min(self.remaining / speed);
            self.remaining -= step * speed;
            hours -= step;
            if self.remaining <= EPS {
                self.completed += 1;
                self.pending += 1;
                self.remaining = DURATION;
            }
        }
        Ok(())
    }

    pub fn collect(&mut self, w: &World, ledger: &mut Ledger) {
        if self.pending > 0 {
            self.collected += self.pending;
            ledger.record(
                w.time,
                "recycle-collected",
                "recycle",
                Details::Count {
                    amount: self.pending,
                },
            );
            self.pending = 0;
        }
    }

    pub fn mark_opening(&mut self) {
        self.opening = self.completed;
    }

    pub fn report(self) -> Report {
        Report {
            room_id: "recycle",
            capacity: self.capacity,
            completed_items: self.completed,
            sample_completed_items: self.completed - self.opening,
            collected_items: self.collected,
            pending_items: self.pending,
            remaining_base_hours: self.remaining,
            blocked_hours: self.blocked,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Report {
    room_id: &'static str,
    capacity: i32,
    completed_items: i32,
    sample_completed_items: i32,
    collected_items: i32,
    pending_items: i32,
    remaining_base_hours: f64,
    blocked_hours: f64,
}
