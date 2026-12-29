//! The ledger owns resource counts and the order of production events.
//! Entries reference a compact list of movements. Fairly frequent drone ticks
//! therefore require no per-tick maps or duplicated journal strings.
mod report;
use super::order;
use crate::{Map, Value, World};
use anyhow::{Result, bail, ensure};
pub(super) use report::LedgerReport;
use serde::Serialize;
use std::{borrow::Cow, ops::Range, sync::Arc};

pub(super) const RESOURCES: [&str; 8] = [
    "gold", "lmd", "exp", "fragment", "orundum", "drone", "orirock", "device",
];
const INVENTORY: [(&str, &str); 6] = [
    ("gold", "赤金"),
    ("fragment", "源石碎片"),
    ("orirock", "固源岩"),
    ("device", "装置"),
    ("lmd", "龙门币"),
    ("exp", "全部经验（计算）"),
];

type Movement = (&'static str, f64);

#[derive(Clone)]
struct Entry {
    reason: Cow<'static, str>,
    legs: Range<usize>,
}

#[derive(Clone)]
enum Event {
    Posted {
        time: f64,
        index: usize,
    },
    Started {
        time: f64,
        room: String,
        id: String,
    },
    Order {
        time: f64,
        kind: &'static str,
        snapshot: Arc<order::Snapshot>,
    },
    Action(Box<Action>),
}

// Keep uncommon action payloads out of the dense movement log. Integer
// selections stay distinct from fractional work or elapsed minutes.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Action {
    time: f64,
    #[serde(rename = "type")]
    kind: &'static str,
    room_id: String,
    #[serde(flatten)]
    details: Details,
}

#[derive(Clone, Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub(super) enum Details {
    Count {
        amount: i32,
    },
    Amount {
        amount: f64,
    },
    Switch {
        #[serde(skip_serializing_if = "Option::is_none")]
        amount: Option<f64>,
        from_product: &'static str,
        to_product: &'static str,
    },
    Runners {
        order_id: String,
        operator_ids: Vec<String>,
    },
}

#[derive(Clone)]
struct Snapshot {
    balances: Map<f64>,
    inflows: Map<f64>,
    outflows: Map<f64>,
}

#[derive(Clone)]
pub(super) struct Ledger {
    initial: Map<f64>,
    current: Snapshot,
    opening: Option<Snapshot>,
    materials: Map<f64>,
    entries: Vec<Entry>,
    legs: Vec<Movement>,
    events: Vec<Event>,
    fast: bool,
    deferred_credit: f64,
}

fn add(values: &mut Map<f64>, key: &str, delta: f64) -> f64 {
    if let Some(value) = values.get_mut(key) {
        *value += delta;
        *value
    } else {
        let value = 0.0 + delta;
        values.insert(key.to_owned(), value);
        value
    }
}

pub(super) fn initial_resources(
    schedule: &Value,
    options: &Value,
    potential: bool,
) -> Result<Map<f64>> {
    let mut values = Map::default();
    let assumptions = &schedule["assumptions"];
    for (key, source) in [
        ("gold", "initialGold"),
        ("fragment", "initialFragments"),
        ("drone", "initialDrones"),
    ] {
        values.insert(
            key.to_owned(),
            assumptions[source].as_f64().unwrap_or_default(),
        );
    }
    if let Some(initial) = options["initialResources"].as_object() {
        for (key, n) in initial {
            if !RESOURCES.contains(&key.as_str()) {
                bail!("Unknown initial resource {key}")
            }
            values.insert(key.clone(), n.as_f64().unwrap_or(f64::NAN));
        }
    }
    if potential {
        for key in [
            "gold", "fragment", "lmd", "exp", "orundum", "orirock", "device",
        ] {
            values.insert(key.to_owned(), 0.0);
        }
    }
    for (key, &n) in &values {
        ensure!(n.is_finite() && n >= 0.0, "Invalid resource {key}");
    }
    Ok(values)
}

impl Ledger {
    pub(super) fn new(w: &mut World, initial: Map<f64>, warmup: f64, fast: bool) -> Self {
        for (key, label) in INVENTORY {
            w.inventory.insert(
                label.to_owned(),
                initial.get(key).copied().unwrap_or_default(),
            );
        }
        let current = Snapshot {
            balances: initial.clone(),
            inflows: Map::default(),
            outflows: Map::default(),
        };
        Self {
            initial,
            opening: (warmup == 0.0).then(|| current.clone()),
            current,
            materials: Map::default(),
            entries: Vec::new(),
            legs: Vec::new(),
            events: Vec::new(),
            fast,
            deferred_credit: 0.0,
        }
    }

    fn append(&mut self, time: f64, reason: Cow<'static, str>, delta: &[Movement]) {
        let index = self.entries.len();
        let start = self.legs.len();
        self.legs.extend_from_slice(delta);
        self.entries.push(Entry {
            reason,
            legs: start..self.legs.len(),
        });
        if !self.fast {
            self.events.push(Event::Posted { time, index });
        }
    }

    fn flush(&mut self) {
        let n = std::mem::take(&mut self.deferred_credit);
        if n > 0.0 {
            // A deferred line only exists when detailed events are disabled.
            self.append(0.0, "drone-generated".into(), &[("drone", n)]);
        }
    }

    pub(super) fn serial(&self) -> usize {
        self.entries.len()
    }

    pub(super) fn credit_drones(&mut self, time: f64, n: f64) {
        if n <= 0.0 {
            return;
        }
        add(&mut self.current.balances, "drone", n);
        add(&mut self.current.inflows, "drone", n);
        if self.fast {
            self.deferred_credit += n;
        } else {
            self.append(time, "drone-generated".into(), &[("drone", n)]);
        }
    }

    // A payment can have several legs. Refusal must leave every leg untouched.
    // A zero movement is significant: it creates the corresponding output key.
    pub(super) fn post(
        &mut self,
        w: &mut World,
        reason: impl Into<Cow<'static, str>>,
        delta: &[Movement],
    ) -> bool {
        self.flush();
        for &(key, n) in delta {
            if self.current.balances.get(key).copied().unwrap_or_default() + n < 0.0 {
                return false;
            }
        }
        for &(key, n) in delta {
            let balance = add(&mut self.current.balances, key, n);
            let totals = if n >= 0.0 {
                &mut self.current.inflows
            } else {
                &mut self.current.outflows
            };
            add(totals, key, n.abs());
            if let Some((_, label)) = INVENTORY.iter().find(|(k, _)| *k == key)
                && let Some(value) = w.inventory.get_mut(*label)
            {
                *value = balance;
            }
        }
        self.append(w.time, reason.into(), delta);
        true
    }

    pub(super) fn consume(&mut self, key: &str, n: f64) {
        add(&mut self.materials, key, n);
    }

    pub(super) fn start_order(&mut self, time: f64, room: &str, id: &str) {
        if !self.fast {
            self.events.push(Event::Started {
                time,
                room: room.into(),
                id: id.into(),
            });
        }
    }

    pub(super) fn record_order(
        &mut self,
        time: f64,
        kind: &'static str,
        snapshot: &Arc<order::Snapshot>,
    ) {
        self.events.push(Event::Order {
            time,
            kind,
            snapshot: Arc::clone(snapshot),
        });
    }

    pub(super) fn record(&mut self, time: f64, kind: &'static str, room: &str, details: Details) {
        if !self.fast {
            self.events.push(Event::Action(Box::new(Action {
                time,
                kind,
                room_id: room.into(),
                details,
            })));
        }
    }

    pub(super) fn mark_opening(&mut self) {
        self.flush();
        self.opening = Some(self.current.clone());
    }
}
