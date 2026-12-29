//! Freeze sample differences and the complete journal before handing the
//! result to callers. Serialization only projects this data into the wire
//! shape: a posted event and its ledger entry share the same movement range.
use super::super::Completed;
use super::{Action, Entry, Event, Ledger, Movement, RESOURCES, Snapshot, order};
use crate::Map;
use serde::{Serialize, Serializer};

struct Difference([f64; RESOURCES.len()]);
impl Difference {
    fn new(end: &Map<f64>, start: &Map<f64>) -> Self {
        Self(RESOURCES.map(|key| {
            end.get(key).copied().unwrap_or_default() - start.get(key).copied().unwrap_or_default()
        }))
    }
}

impl Serialize for Difference {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_map(RESOURCES.into_iter().zip(self.0))
    }
}

pub struct LedgerReport {
    completed: Completed,
    opening: Map<f64>,
    inflows: Difference,
    outflows: Difference,
    net: Difference,
    initial: Map<f64>,
    current: Snapshot,
    materials: Map<f64>,
    events: Vec<Event>,
    entries: Vec<Entry>,
    legs: Vec<Movement>,
}

impl Ledger {
    pub fn finish(mut self, completed: Completed) -> LedgerReport {
        self.flush();
        let start = self.opening.unwrap_or_else(|| Snapshot {
            balances: self.current.balances.clone(),
            inflows: Map::default(),
            outflows: Map::default(),
        });
        LedgerReport {
            completed,
            inflows: Difference::new(&self.current.inflows, &start.inflows),
            outflows: Difference::new(&self.current.outflows, &start.outflows),
            net: Difference::new(&self.current.balances, &start.balances),
            opening: start.balances,
            initial: self.initial,
            current: self.current,
            materials: self.materials,
            events: self.events,
            entries: self.entries,
            legs: self.legs,
        }
    }
}

impl LedgerReport {
    pub fn event_count(&self) -> usize {
        self.events.len()
    }

    fn delta(&self, entry: &Entry) -> Delta<'_> {
        Delta(&self.legs[entry.legs.clone()])
    }
}

struct Delta<'a>(&'a [Movement]);
impl Serialize for Delta<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_map(self.0.iter().copied())
    }
}

// The reason prefix is a one-based journal position in both output arrays.
struct Reason<'a>(usize, &'a str);
impl Serialize for Reason<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(&format_args!("{}:{}", self.0 + 1, self.1))
    }
}

struct Reasons<'a>(&'a [Entry]);
impl Serialize for Reasons<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_seq(self.0.iter().enumerate().map(|(i, e)| Reason(i, &e.reason)))
    }
}

struct Entries<'a>(&'a LedgerReport);
impl Serialize for Entries<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct Line<'a> {
            reason: Reason<'a>,
            delta: Delta<'a>,
        }
        serializer.collect_seq(self.0.entries.iter().enumerate().map(|(i, e)| Line {
            reason: Reason(i, &e.reason),
            delta: self.0.delta(e),
        }))
    }
}

struct Events<'a>(&'a LedgerReport);
impl Serialize for Events<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        #[serde(untagged, rename_all_fields = "camelCase")]
        enum Item<'a> {
            Posted {
                time: f64,
                #[serde(rename = "type")]
                kind: &'a str,
                delta: Delta<'a>,
            },
            Order {
                time: f64,
                #[serde(rename = "type")]
                kind: &'a str,
                room_id: &'a str,
                order_id: &'a str,
                #[serde(skip_serializing_if = "Option::is_none")]
                order: Option<&'a order::Snapshot>,
            },
            Action(&'a Action),
        }
        serializer.collect_seq(self.0.events.iter().map(|event| match event {
            Event::Posted { time, index } => {
                let e = &self.0.entries[*index];
                Item::Posted {
                    time: *time,
                    kind: &e.reason,
                    delta: self.0.delta(e),
                }
            }
            Event::Started { time, room, id } => Item::Order {
                time: *time,
                kind: "order-started",
                room_id: room,
                order_id: id,
                order: None,
            },
            Event::Order {
                time,
                kind,
                snapshot,
            } => Item::Order {
                time: *time,
                kind,
                room_id: &snapshot.room_id,
                order_id: &snapshot.id,
                order: Some(snapshot),
            },
            Event::Action(action) => Item::Action(action),
        }))
    }
}

impl Serialize for LedgerReport {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        struct Sample<'a> {
            completed: &'a Completed,
            opening: &'a Map<f64>,
            closing: &'a Map<f64>,
            inflows: &'a Difference,
            outflows: &'a Difference,
            net: &'a Difference,
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Journal<'a> {
            initial: &'a Map<f64>,
            balances: &'a Map<f64>,
            inflows: &'a Map<f64>,
            outflows: &'a Map<f64>,
            entries: Entries<'a>,
            applied_reasons: Reasons<'a>,
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Fields<'a> {
            sample: Sample<'a>,
            materials_consumed: &'a Map<f64>,
            events: Events<'a>,
            ledger: Journal<'a>,
        }

        Fields {
            sample: Sample {
                completed: &self.completed,
                opening: &self.opening,
                closing: &self.current.balances,
                inflows: &self.inflows,
                outflows: &self.outflows,
                net: &self.net,
            },
            materials_consumed: &self.materials,
            events: Events(self),
            ledger: Journal {
                initial: &self.initial,
                balances: &self.current.balances,
                inflows: &self.current.inflows,
                outflows: &self.current.outflows,
                entries: Entries(self),
                applied_reasons: Reasons(&self.entries),
            },
        }
        .serialize(serializer)
    }
}
