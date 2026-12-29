//! One paid unit at a time, including partial progress across roster changes.
use super::{
    clock::FactoryClock,
    ledger::{Details, Ledger},
};
use crate::{EPS, Map, World};
use anyhow::{Result, ensure};
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Formula {
    Gold,
    Exp,
    Rock,
    Device,
}

impl Formula {
    pub fn parse(id: &str) -> Option<Self> {
        match id {
            "gold" => Some(Self::Gold),
            "exp3" => Some(Self::Exp),
            "orirock" => Some(Self::Rock),
            "orirock_device" => Some(Self::Device),
            _ => None,
        }
    }
    pub fn id(self) -> &'static str {
        match self {
            Self::Gold => "gold",
            Self::Exp => "exp3",
            Self::Rock => "orirock",
            Self::Device => "orirock_device",
        }
    }
    pub fn product(self) -> &'static str {
        match self {
            Self::Gold => "gold",
            Self::Exp => "exp",
            _ => "fragment",
        }
    }
    pub fn level(self) -> i32 {
        match self {
            Self::Gold | Self::Exp => 1,
            Self::Rock | Self::Device => 3,
        }
    }
    pub fn duration(self) -> f64 {
        match self {
            Self::Gold => 72.0,
            Self::Exp => 180.0,
            _ => 60.0,
        }
    }
    pub fn weight(self) -> f64 {
        match self {
            Self::Gold => 2.0,
            Self::Exp => 5.0,
            _ => 3.0,
        }
    }
    fn costs(self) -> &'static [(&'static str, f64)] {
        match self {
            Self::Rock => &[("orirock", -2.0), ("lmd", -1600.0)],
            Self::Device => &[("device", -1.0), ("lmd", -1000.0)],
            _ => &[],
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct PendingSwitch {
    pub target: Formula,
    pub accelerated: bool,
    pub ready_at: Option<f64>,
}

#[derive(Clone)]
pub(super) struct Factory {
    pub id: String,
    pub formula: Formula,
    pub pending_switch: Option<PendingSwitch>,
    pub paid: bool,
    pub pending: i32,
    pub counts: Map<i32>,
    pub opening: Map<i32>,
    capacity: f64,
    stored: f64,
    blocked: bool,
    blocked_hours: f64,
    unfunded_hours: f64,
    completed: i32,
}

impl Factory {
    pub fn new(id: &str, formula: Formula) -> Self {
        Self {
            id: id.into(),
            formula,
            pending_switch: None,
            paid: false,
            pending: 0,
            counts: Map::default(),
            opening: Map::default(),
            capacity: 0.0,
            stored: 0.0,
            blocked: false,
            blocked_hours: 0.0,
            unfunded_hours: 0.0,
            completed: 0,
        }
    }
    pub fn running(&self) -> bool {
        self.paid && !self.blocked
    }

    pub fn set_capacity(&mut self, capacity: f64) {
        self.capacity = capacity;
        self.refresh_storage();
    }

    pub fn refresh_storage(&mut self) {
        // Already paid work is never discarded after a capacity reduction.
        if !self.paid {
            self.blocked = self.stored + self.formula.weight() > self.capacity + EPS;
        }
    }

    pub fn needs_settlement(&self) -> bool {
        !self.paid && !self.blocked
    }

    pub fn fund(&mut self, w: &mut World, ledger: &mut Ledger, finite: bool) {
        if self.paid
            || self.pending_switch.is_some()
            || self.stored + self.formula.weight() > self.capacity + EPS
        {
            return;
        }
        let costs = self.formula.costs();
        if !costs.is_empty() {
            if finite && !ledger.post(w, format!("manufacture-start:{}", self.id), costs) {
                return;
            }
            for &(key, n) in costs {
                ledger.consume(key, -n);
            }
        }
        self.blocked = self.capacity - self.stored + EPS < self.formula.weight();
        if !self.blocked {
            // A new clock already holds one full unit after creation, completion or a switch.
            self.paid = true;
        }
    }

    fn count(&mut self, items: i32) {
        let key = self.formula.product();
        if let Some(n) = self.counts.get_mut(key) {
            *n += items;
        } else {
            self.counts.insert(key.to_owned(), items);
        }
    }

    fn finish(&mut self, clock: &mut FactoryClock) {
        self.stored += self.formula.weight();
        self.pending += 1;
        self.completed += 1;
        clock.remaining = self.formula.duration();
        self.paid = false;
        self.blocked = false;
        self.count(1);
    }

    pub fn advance(&mut self, clock: &mut FactoryClock, hours: f64, percent: f64) -> Result<()> {
        if self.blocked {
            self.blocked_hours += hours;
        } else if !self.paid {
            self.unfunded_hours += hours;
        } else {
            // Manufacture uses percent after the multiplication, unlike trade.
            let work = hours * 60.0 * percent / 100.0;
            ensure!(work.is_finite() && work >= 0.0, "Invalid baseMinutes");
            clock.remaining -= work;
            if clock.remaining <= EPS {
                self.finish(clock);
            }
        }
        Ok(())
    }

    // Return consumed and unused work separately. A new unit needs its own
    // storage check and payment even during a single drone action.
    pub fn extra_work(&mut self, clock: &mut FactoryClock, work: f64) -> (f64, f64) {
        let mut used = 0.0;
        if self.running() {
            used = work.min(clock.remaining);
            clock.remaining -= used;
            if clock.remaining <= EPS {
                self.finish(clock);
                return (used, work - used);
            }
        }
        self.count(0);
        (used, work - used)
    }

    pub fn max_drone_work(&self, clock: &FactoryClock) -> f64 {
        if !self.running() {
            return 0.0;
        }
        let batches = if self.pending_switch.is_some() {
            1.0
        } else {
            ((self.capacity - self.stored + EPS) / self.formula.weight())
                .floor()
                .max(0.0)
        };
        if batches == 0.0 {
            0.0
        } else {
            clock.remaining + (batches - 1.0) * self.formula.duration()
        }
    }

    pub fn collect(&mut self, w: &mut World, ledger: &mut Ledger) {
        if self.pending == 0 {
            return;
        }
        let n = self.pending as f64
            * if self.formula == Formula::Exp {
                1000.0
            } else {
                1.0
            };
        ledger.post(
            w,
            format!("collect-manufacture:{}", self.id),
            &[(self.formula.product(), n)],
        );
        self.pending = 0;
        self.stored = 0.0;
        self.blocked = false;
    }

    pub fn switch(
        &mut self,
        clock: &mut FactoryClock,
        w: &mut World,
        ledger: &mut Ledger,
        target: Formula,
        direct: bool,
    ) {
        let old = self.formula;
        if direct && self.paid {
            ledger.record(
                w.time,
                "product-switch-cancelled-work",
                &self.id,
                Details::Switch {
                    amount: Some(old.duration() - clock.remaining),
                    from_product: old.id(),
                    to_product: target.id(),
                },
            );
        }
        self.collect(w, ledger);
        self.formula = target;
        clock.remaining = target.duration();
        self.paid = false;
        self.blocked = false;
        self.pending_switch = None;
        ledger.record(
            w.time,
            "product-switched",
            &self.id,
            Details::Switch {
                amount: None,
                from_product: old.id(),
                to_product: target.id(),
            },
        );
    }

    pub fn report(mut self, clock: FactoryClock) -> Report {
        for (key, count) in &mut self.counts {
            *count -= self.opening.get(key).copied().unwrap_or_default();
        }
        Report {
            room_id: self.id,
            product: self.formula.product(),
            completed_items: self.completed,
            sample_completed_items: self.counts.values().sum(),
            sample_completed_by_product: self.counts,
            pending_items: self.pending,
            remaining_base_minutes: clock.remaining,
            blocked_hours: self.blocked_hours,
            blocked_material_hours: self.unfunded_hours,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Report {
    room_id: String,
    product: &'static str,
    completed_items: i32,
    sample_completed_items: i32,
    sample_completed_by_product: Map<i32>,
    pending_items: i32,
    remaining_base_minutes: f64,
    blocked_hours: f64,
    blocked_material_hours: f64,
}
