//! Segments are immutable views over a shared set of typed columns.
//! Physical rank, configuration order and morale insertion order differ.
use crate::{
    EPS, Frame, Map, Set, Value, World,
    placement::{Ordered, Placement, UNREGISTERED},
    stats,
};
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

pub struct Segment {
    source: Arc<Columns>,
    index: usize,
}

#[derive(Serialize)]
#[serde(rename = "Segment", rename_all = "camelCase")]
struct SegmentRef<'a> {
    start: f64,
    end: f64,
    occupants: Assignments<'a>,
    bed_occupants: Assignments<'a>,
    morale: Values<'a>,
    efficiency_percent: Values<'a>,
}

struct Values<'a> {
    names: &'a Set,
    keys: &'a [u32],
    values: &'a [f64],
}
impl Serialize for Values<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(Some(self.keys.len()))?;
        for (&k, v) in self.keys.iter().zip(self.values) {
            map.serialize_entry(&self.names[k as usize], v)?;
        }
        map.end()
    }
}

struct Assignments<'a> {
    names: &'a Set,
    pairs: &'a [[u32; 2]],
}
impl Serialize for Assignments<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let mut map = s.serialize_map(Some(self.pairs.len()))?;
        for &[k, v] in self.pairs {
            map.serialize_entry(&self.names[k as usize], &self.names[v as usize])?;
        }
        map.end()
    }
}

fn intern(names: &mut Set, id: &str) -> u32 {
    let index = names
        .get_index_of(id)
        .unwrap_or_else(|| names.insert_full(id.to_owned()).0);
    u32::try_from(index).expect("timeline name table exceeds u32")
}

#[derive(Default)]
struct AssignmentsColumn {
    pairs: Vec<[u32; 2]>,
    blocks: Vec<std::ops::Range<usize>>,
    revision: Option<u64>,
}
impl AssignmentsColumn {
    fn capture(
        &mut self,
        order: &Ordered,
        map: &Map<String>,
        slots: &[u32],
        ids: &[u32],
        names: &mut Set,
    ) {
        if self.revision == Some(order.revision) {
            return;
        }
        self.revision = Some(order.revision);
        let start = self.pairs.len();
        debug_assert_eq!(order.entries.len(), map.len());
        self.pairs
            .extend(order.entries.iter().enumerate().map(|(rank, entry)| {
                let id = if entry.operator == UNREGISTERED {
                    intern(names, map.get_index(rank).unwrap().1)
                } else {
                    ids[entry.operator]
                };
                [slots[entry.slot], id]
            }));
        // A full invalidation can reproduce the very same layout. Compare
        // pairs in physical map order, never as an unordered map.
        if self
            .blocks
            .last()
            .is_some_and(|old| self.pairs[old.clone()] == self.pairs[start..])
        {
            self.pairs.truncate(start);
        } else {
            self.blocks.push(start..self.pairs.len());
        }
    }

    fn view<'a>(&'a self, names: &'a Set, block: usize) -> Assignments<'a> {
        Assignments {
            names,
            pairs: &self.pairs[self.blocks[block].clone()],
        }
    }
}

#[derive(Default)]
struct Efficiencies {
    keys: Vec<Vec<u32>>,
    data: Vec<f64>,
    blocks: Vec<(usize, usize)>,
    revision: u64,
}
impl Efficiencies {
    fn capture(&mut self, f: &Frame, stats: &stats::Stats, names: &mut Set) {
        if f.revision != 0 && f.revision == self.revision {
            return;
        }
        self.revision = f.revision;
        let recycle = f.level("recycle") > 0;
        let keys = f
            .evaluations
            .keys()
            .map(String::as_str)
            .chain(recycle.then_some("recycle"));
        let same_schema = self.keys.last().is_some_and(|old| {
            old.iter()
                .map(|&i| names[i as usize].as_str())
                .eq(keys.clone())
        });
        if !same_schema {
            self.keys
                .push(keys.map(|name| intern(names, name)).collect());
        }
        let start = self.data.len();
        if let Some(values) = stats.ordered_efficiencies() {
            self.data.extend_from_slice(values);
        } else {
            // Nonstandard schedules can omit an evaluated room or declare
            // a level-zero recycle room. Serialize exactly the frame's keys.
            self.data.extend(
                f.evaluations
                    .values()
                    .map(|r| r.efficiency_percent)
                    .chain(recycle.then(|| stats::recycle_efficiency(f))),
            );
        }
        if same_schema
            && self.blocks.last().is_some_and(|&(_, prev)| {
                self.data[prev..start]
                    .iter()
                    .zip(&self.data[start..])
                    .all(|(a, b)| a.to_bits() == b.to_bits())
            })
        {
            self.data.truncate(start);
        } else {
            self.blocks.push((self.keys.len() - 1, start));
        }
    }

    fn view<'a>(&'a self, names: &'a Set, block: usize) -> Values<'a> {
        let (schema, start) = self.blocks[block];
        let keys = &self.keys[schema];
        Values {
            names,
            keys,
            values: &self.data[start..start + keys.len()],
        }
    }
}

struct Row {
    start: f64,
    end: f64,
    work: usize,
    beds: usize,
    efficiency: usize,
    page: usize,
    offset: usize,
    count: usize,
}

#[derive(Default)]
struct Columns {
    rows: Vec<Row>,
    names: Set,
    work: AssignmentsColumn,
    beds: AssignmentsColumn,
    efficiency: Efficiencies,
    operators: Vec<u32>,
    morale: Vec<Vec<f64>>,
}

impl Serialize for Segment {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let c = &self.source;
        let row = &c.rows[self.index];
        SegmentRef {
            start: row.start,
            end: row.end,
            occupants: c.work.view(&c.names, row.work),
            bed_occupants: c.beds.view(&c.names, row.beds),
            morale: Values {
                names: &c.names,
                keys: &c.operators[..row.count],
                values: &c.morale[row.page][row.offset..row.offset + row.count],
            },
            efficiency_percent: c.efficiency.view(&c.names, row.efficiency),
        }
        .serialize(s)
    }
}

#[derive(Default)]
pub(crate) struct Timeline {
    columns: Columns,
    slots: Vec<u32>,
    last_placement: Option<(u64, u64)>,
}

impl Timeline {
    pub fn record(
        &mut self,
        w: &World,
        f: &Frame,
        dt: f64,
        physical_revision: u64,
        placement: &Placement,
        stats: &stats::Stats,
    ) {
        let c = &mut self.columns;
        // No earlier row sees an operator registered after that row.
        if c.operators.len() != w.morale.len() {
            c.operators.extend(
                w.morale
                    .keys()
                    .skip(c.operators.len())
                    .map(|id| intern(&mut c.names, id)),
            );
        }
        let key = (w.config_revision, physical_revision);
        if self.last_placement != Some(key) {
            if self
                .last_placement
                .is_none_or(|(config, _)| config != w.config_revision)
            {
                self.slots.clear();
            }
            self.slots.extend(
                placement
                    .keys()
                    .skip(self.slots.len())
                    .map(|key| intern(&mut c.names, key)),
            );
            c.work.capture(
                &placement.work_order,
                &w.occupants,
                &self.slots,
                &c.operators,
                &mut c.names,
            );
            c.beds.capture(
                &placement.bed_order,
                &w.beds,
                &self.slots,
                &c.operators,
                &mut c.names,
            );
            self.last_placement = Some(key);
        }
        c.efficiency.capture(f, stats, &mut c.names);
        // Fixed-size pages avoid re-copying the entire history when the
        // vector grows. Never split a single physical row between pages.
        let values = w.morale.as_slice();
        if c.morale
            .last()
            .is_none_or(|p| p.capacity() - p.len() < values.len())
        {
            let size = if c.morale.is_empty() { 4096 } else { 65536 };
            c.morale.push(Vec::with_capacity(size.max(values.len())));
        }
        let page = c.morale.len() - 1;
        let offset = c.morale[page].len();
        c.morale[page].extend_from_slice(values);
        c.rows.push(Row {
            // The clock can snap the next start to a different endpoint.
            start: w.time,
            end: w.time + dt,
            work: c.work.blocks.len() - 1,
            beds: c.beds.blocks.len() - 1,
            efficiency: c.efficiency.blocks.len() - 1,
            page,
            offset,
            count: values.len(),
        });
    }

    pub fn finish(self, r: &mut Report) {
        if self.columns.rows.is_empty() {
            return;
        }
        // Preserve the public Vec<Segment> and individually serializable
        // rows. Only one allocation owns the shared archive.
        let source = Arc::new(self.columns);
        r.segments = (0..source.rows.len())
            .map(|index| Segment {
                source: Arc::clone(&source),
                index,
            })
            .collect();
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Evaluation, stats::Stats};

    #[test]
    fn timeline_matches_ordered_physical_rows_across_moves_and_late_registrations()
    -> anyhow::Result<()> {
        let mut w = World::new(
            json!({"rooms":[{"roomId":"r","type":"manufacture"},{"roomId":"s","type":"power"},{"roomId":"recycle","type":"recycle"}]}),
            json!({"positions":[{"id":"a","roomId":"r","primary":"first"},{"id":"b","roomId":"s","primary":"second"}],"beds":[]}),
            json!({"recordSegments":true}),
            Default::default(),
        )?;
        let mut placement = Placement::default();
        let mut f = Frame::default();
        f.levels.insert("recycle".into(), 3);
        for key in ["r", "s"] {
            f.evaluations.insert(key.into(), Evaluation::default());
        }
        let mut timeline = Timeline::default();
        let mut stats = Stats::new(&w);
        let mut rates: Map<f64> = w.morale.keys().map(|id| (id.clone(), 0.)).collect();
        let mut expected = Vec::new();
        let mut physical = 0;
        for i in 0..12 {
            match i {
                1 => {
                    // Two intermediate moves restore the name, but not the order.
                    w.occupants["a"] = "second".into();
                    placement.touch("a");
                    w.occupants.move_index(0, 1);
                    placement.refresh(&w);
                    w.occupants["a"] = "first".into();
                    placement.touch("a");
                    physical += 2;
                }
                2 => {
                    w.beds.insert("dynamic".into(), "first".into());
                    placement.touch("dynamic");
                    physical += 1;
                }
                3 => {
                    w.occupants["a"] = "late".into();
                    placement.touch("a");
                    physical += 1;
                }
                4 => {
                    w.morale.insert("late".into(), 8.);
                    rates.insert("late".into(), 0.);
                }
                5 => {
                    w.beds.clear();
                    placement.touch("dynamic");
                    w.occupants.shift_remove("a");
                    placement.touch("a");
                    w.occupants.insert("unknown".into(), "".into());
                    placement.touch("unknown");
                    physical += 1;
                }
                6 => {
                    f.evaluations.swap_indices(0, 1);
                }
                7 => {
                    f.evaluations["r"].efficiency_percent = -0.;
                }
                8 => {
                    w.config_revision += 1;
                    w.positions.reverse();
                }
                9 => {
                    f.levels["recycle"] = 0;
                }
                10 => {
                    w.occupants.clear();
                    placement.invalidate();
                    physical += 1;
                }
                _ => (),
            }
            placement.refresh(&w);
            w.time = i as f64 * 0.1 + (i as f64) * 1.0e-12;
            w.morale["first"] = 24. - w.time;
            f.time = w.time;
            f.revision = if i == 7 { 0 } else { i + 1 };
            stats.advance_placed(&w, &f, 0.1, &rates, physical, &placement)?;
            timeline.record(&w, &f, 0.1, physical, &placement, &stats);
            let morale: Map<f64> = w.morale.iter().map(|(k, v)| (k.clone(), *v)).collect();
            let mut efficiency: Map<f64> = f
                .evaluations
                .iter()
                .map(|(k, v)| (k.clone(), v.efficiency_percent))
                .collect();
            if f.level("recycle") > 0 {
                efficiency.insert("recycle".into(), 120.);
            }
            expected.push(serde_json::to_string(&json!({
                "start":w.time,"end":w.time+0.1,"occupants":w.occupants,
                "bedOccupants":w.beds,"morale":morale,"efficiencyPercent":efficiency
            }))?);
        }
        assert_eq!(timeline.columns.work.blocks.len(), 5);
        assert_eq!(timeline.columns.beds.blocks.len(), 3);
        assert_eq!(timeline.columns.efficiency.blocks.len(), 4);
        let mut r = Report {
            fields: json!({}),
            production: None,
            segments: vec![],
        };
        timeline.finish(&mut r);
        assert_eq!(r.segments.len(), expected.len());
        for (i, (row, raw)) in r.segments.iter().zip(expected).enumerate() {
            assert_eq!(serde_json::to_string(row)?, raw, "row {i}");
        }
        Ok(())
    }
}
