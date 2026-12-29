//! A row owns its physical values. Consecutive rows can share identical slot
//! assignments and key order without eagerly allocating millions of strings.
use crate::{EPS, Frame, Map, Set, Value, World, stats};
use serde::{Serialize, Serializer, ser::SerializeMap};
use serde_json::json;
use std::sync::Arc;

#[derive(Serialize)]
pub struct Report {
    #[serde(flatten)]
    pub fields: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub production: Option<crate::production::ProductionReport>,
    pub segments: Vec<Segment>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    start: f64,
    end: f64,
    occupants: Arc<Assignments>,
    bed_occupants: Arc<Assignments>,
    morale: Values,
    efficiency_percent: Arc<Values>,
}
struct Values {
    keys: Arc<[String]>,
    values: Box<[f64]>,
}
impl Serialize for Values {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(Some(self.keys.len()))?;
        for (k, v) in self.keys.iter().zip(&self.values) {
            map.serialize_entry(k, v)?;
        }
        map.end()
    }
}
/// A slot confirmation can change a single name in an entire team. Copy
/// pairs of ordinals in original order, sharing the immutable text for JSON.
/// Late registration uses copy-on-write so earlier segments stay immutable.
struct Assignments {
    names: Arc<Set>,
    pairs: Box<[(usize, usize)]>,
}
impl Serialize for Assignments {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(Some(self.pairs.len()))?;
        for &(k, v) in &self.pairs {
            map.serialize_entry(&self.names[k], &self.names[v])?;
        }
        map.end()
    }
}

#[derive(Default)]
pub(crate) struct Timeline {
    names: Arc<Set>,
    last_placement: Option<(u64, u64)>,
    last_frame: u64,
}
impl Timeline {
    fn snapshot(&mut self, map: &Map<String>) -> Arc<Assignments> {
        let mut ordinal = |name: &String| {
            self.names
                .get_index_of(name)
                .unwrap_or_else(|| Arc::make_mut(&mut self.names).insert_full(name.clone()).0)
        };
        let pairs = map.iter().map(|(k, v)| (ordinal(k), ordinal(v))).collect();
        Arc::new(Assignments {
            names: self.names.clone(),
            pairs,
        })
    }
    pub fn record(
        &mut self,
        r: &mut Report,
        w: &World,
        f: &Frame,
        dt: f64,
        physical_revision: u64,
    ) {
        let prev = r.segments.last();
        let placement = (w.config_revision, physical_revision);
        let (occupants, bed_occupants) =
            if let Some(p) = prev.filter(|_| self.last_placement == Some(placement)) {
                (p.occupants.clone(), p.bed_occupants.clone())
            } else {
                self.last_placement = Some(placement);
                (self.snapshot(&w.occupants), self.snapshot(&w.beds))
            };
        let efficiency_percent =
            if let Some(p) = prev.filter(|_| f.revision != 0 && self.last_frame == f.revision) {
                p.efficiency_percent.clone()
            } else {
                self.last_frame = f.revision;
                let recycle = f.level("recycle") > 0;
                let keys = f
                    .evaluations
                    .keys()
                    .map(String::as_str)
                    .chain(recycle.then_some("recycle"));
                let keys = prev
                    .filter(|p| {
                        p.efficiency_percent
                            .keys
                            .iter()
                            .map(String::as_str)
                            .eq(keys.clone())
                    })
                    .map_or_else(
                        || keys.map(str::to_owned).collect(),
                        |p| p.efficiency_percent.keys.clone(),
                    );
                let values = f
                    .evaluations
                    .values()
                    .map(|v| v.efficiency_percent)
                    .chain(recycle.then(|| stats::recycle_efficiency(f)))
                    .collect();
                Arc::new(Values { keys, values })
            };
        // World.morale appends newly observed cards, never reorders existing IDs.
        let keys = prev
            .filter(|p| p.morale.keys.len() == w.morale.len())
            .map_or_else(
                || w.morale.keys().cloned().collect(),
                |p| p.morale.keys.clone(),
            );
        r.segments.push(Segment {
            start: w.time,
            end: w.time + dt,
            occupants,
            bed_occupants,
            morale: Values {
                keys,
                values: w.morale.values().copied().collect(),
            },
            efficiency_percent,
        });
    }
}

impl Report {
    pub(crate) fn diagnostic(&mut self, code: &str, message: &str) {
        let ds = self.fields["diagnostics"]
            .as_array_mut()
            .expect("diagnostics");
        if !ds
            .iter()
            .any(|d| d["code"] == code && d["message"] == message)
        {
            ds.push(json!({"code":code,"message":message}));
        }
    }
    pub(crate) fn merge(&mut self, list: &[Value]) {
        for d in list {
            if let (Some(c), Some(m)) = (d["code"].as_str(), d["message"].as_str()) {
                self.diagnostic(c, m);
            }
        }
    }
}

#[derive(Default)]
pub(crate) struct Deferrals {
    blocked: Map<String>,
    episodes: Vec<Value>,
    pending: Vec<usize>,
}
impl Deferrals {
    pub fn observe(&mut self, w: &mut World, from: usize) {
        if from < w.events.len() {
            self.pending.retain(|&i| {
                let episode = &mut self.episodes[i];
                let ids = episode["operatorIds"].as_array().unwrap();
                if w.events[from..].iter().any(|e| {
                    e["type"] == "shift-off"
                        && e["time"].as_f64().unwrap_or_default()
                            > episode["blockedAt"].as_f64().unwrap() + EPS
                        && e["operators"]
                            .as_array()
                            .is_some_and(|ops| ids.iter().all(|id| ops.contains(id)))
                }) {
                    episode["resolvedAt"] = json!(w.time);
                    false
                } else {
                    true
                }
            });
        }
        for d in w
            .diagnostics
            .iter()
            .filter(|d| d["code"] == "group-blocked")
        {
            let msg = d["message"].as_str().unwrap_or_default();
            let key = msg
                .strip_suffix(
                    ": insufficient available candidates or beds; original occupants retained",
                )
                .unwrap_or_default();
            self.blocked.insert(msg.into(), key.into());
            if key.is_empty() || self.pending.iter().any(|&i| self.episodes[i]["key"] == key) {
                continue;
            }
            let ids: Vec<_> = w
                .positions
                .iter()
                .filter(|p| {
                    !p.dormitory
                        && !p.permanent
                        && if p.group.is_empty() {
                            key.strip_prefix("slot:") == Some(p.id.as_str())
                        } else {
                            key.strip_prefix("group:") == Some(p.group.as_str())
                        }
                })
                .map(|p| &p.primary)
                .collect();
            if !ids.is_empty() {
                self.pending.push(self.episodes.len());
                self.episodes
                    .push(json!({"key":key,"operatorIds":ids,"blockedAt":w.time}));
            }
        }
        w.diagnostics.retain(|d| d["code"] != "group-blocked");
    }
    pub fn finish(self, r: &mut Report) {
        for (msg, key) in self.blocked {
            let mut count = 0;
            let resolved = self.episodes.iter().filter(|e| e["key"] == key).all(|e| {
                count += 1;
                !e["resolvedAt"].is_null()
            });
            if r.fields["success"] == true && resolved && count > 0 {
                r.diagnostic(
                    "SHIFT_DEFERRED_RECOVERED",
                    &format!("{msg}; {count} 次延后均已由后续完整分组下班事件确认恢复"),
                );
            } else {
                r.diagnostic("group-blocked", &msg);
            }
        }
        r.fields["shiftDeferrals"] = Value::Array(self.episodes);
    }
}
