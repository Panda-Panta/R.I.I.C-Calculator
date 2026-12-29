//! RIICIPC1 carries one JSON header followed by the numeric rows of each
//! run. The ordinary JSON serializer and the desktop writer share the same
//! immutable segment columns.
use super::{AssignmentsColumn, Report, Row, Segment, Set, Value};
use anyhow::{Context, Result};
use serde::{Serialize, Serializer, ser::SerializeMap};
use std::{io::Write, sync::Arc};

const MAX_ROWS: usize = 128;
const PREFIX: usize = 16;
const BUFFER: usize = 128 * 1024;

#[derive(Serialize)]
struct Header<'a> {
    report: Summary<'a>,
    runs: Vec<Run<'a>>,
}

#[derive(Serialize)]
struct Summary<'a> {
    #[serde(flatten)]
    fields: &'a Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    production: Option<&'a crate::production::ProductionReport>,
    segments: [(); 0],
}

#[derive(Serialize)]
struct Run<'a> {
    index: usize,
    count: usize,
    first: &'a Segment,
    work: Changes<'a>,
    beds: Changes<'a>,
}

struct Changes<'a> {
    rows: &'a [Segment],
    column: &'a AssignmentsColumn,
    block: fn(&Row) -> usize,
}

impl Serialize for Changes<'_> {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        let c = &self.rows[0].source;
        let mut map = s.serialize_map(None)?;
        let mut previous = (self.block)(&c.rows[self.rows[0].index]);
        for (offset, segment) in self.rows.iter().enumerate().skip(1) {
            let current = (self.block)(&c.rows[segment.index]);
            if current != previous {
                let value = self.column.view(&c.names, current);
                // The public segment vector can be sliced or rearranged.
                // Different blocks can then hold identical ordered maps.
                if value.pairs != self.column.view(&c.names, previous).pairs {
                    map.serialize_entry(&offset, &value)?;
                }
                previous = current;
            }
        }
        map.end()
    }
}

// Object.keys enumerates canonical array indices first in ascending order.
// Other names, including "01", "-0" and "4294967295", retain their order.
fn js_ordered(names: &Set, keys: &[u32]) -> bool {
    let mut previous = None;
    for &key in keys {
        let name = names[key as usize].as_str();
        let index = if name.as_bytes().first().is_some_and(u8::is_ascii_digit)
            && (name.len() == 1 || !name.starts_with('0'))
        {
            name.parse::<u32>().ok().filter(|&n| n != u32::MAX)
        } else {
            None
        };
        let rank = index.unwrap_or(u32::MAX);
        if index.is_some() && previous.is_some_and(|old| old >= rank) {
            return false;
        }
        previous = Some(rank);
    }
    true
}

impl<'a> Run<'a> {
    fn new(rows: &'a [Segment], index: usize) -> Self {
        let first = &rows[0];
        let c = &first.source;
        let row = &c.rows[first.index];
        let schema = c.efficiency.blocks[row.efficiency].0;
        let mut count = 1;
        // The first row is always JSON. If JS would reorder its numeric
        // columns, keep this row alone so no binary values can be misread.
        if js_ordered(&c.names, &c.operators[..row.count])
            && js_ordered(&c.names, &c.efficiency.keys[schema])
        {
            for segment in rows.iter().take(MAX_ROWS).skip(1) {
                if !Arc::ptr_eq(c, &segment.source) {
                    break;
                }
                let next = &c.rows[segment.index];
                // Operators always form a prefix of the same append-only list.
                if next.count != row.count || c.efficiency.blocks[next.efficiency].0 != schema {
                    break;
                }
                count += 1;
            }
        }
        let rows = &rows[..count];
        Self {
            index,
            count,
            first,
            work: Changes {
                rows,
                column: &c.work,
                block: |r| r.work,
            },
            beds: Changes {
                rows,
                column: &c.beds,
                block: |r| r.beds,
            },
        }
    }
}

impl Report {
    /// Write the desktop workbench's RIICIPC1 stream without expanding the
    /// full segment list into JSON or allocating a second numeric timeline.
    pub fn write_desktop(&self, mut out: impl Write) -> Result<()> {
        let mut runs = Vec::new();
        let mut index = 0;
        while index < self.segments.len() {
            let run = Run::new(&self.segments[index..], index);
            index += run.count;
            runs.push(run);
        }
        let header = Header {
            report: Summary {
                fields: &self.fields,
                production: self.production.as_ref(),
                segments: [],
            },
            runs,
        };
        let mut buffer = vec![0; PREFIX];
        buffer[..8].copy_from_slice(b"RIICIPC1");
        serde_json::to_writer(&mut buffer, &header)?;
        let bytes =
            u32::try_from(buffer.len() - PREFIX).context("Desktop report header exceeds 4 GiB")?;
        buffer[8..12].copy_from_slice(&bytes.to_le_bytes());
        buffer.resize(buffer.len().next_multiple_of(8), 0);
        out.write_all(&buffer)?;
        buffer.clear();

        for run in header.runs {
            let c = &run.first.source;
            for segment in &self.segments[run.index + 1..run.index + run.count] {
                let row = &c.rows[segment.index];
                let morale = &c.morale[row.page][row.offset..row.offset + row.count];
                let rates = c.efficiency.view(&c.names, row.efficiency).values;
                buffer.extend_from_slice(&row.start.to_le_bytes());
                buffer.extend_from_slice(&row.end.to_le_bytes());
                for value in morale.iter().chain(rates) {
                    buffer.extend_from_slice(&value.to_le_bytes());
                }
                if buffer.len() >= BUFFER {
                    out.write_all(&buffer)?;
                    buffer.clear();
                }
            }
        }
        out.write_all(&buffer)?;
        out.flush()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Evaluation, Frame, World, placement::Placement, report::Timeline, stats::Stats};
    use serde_json::json;

    fn fixture(count: usize, integer_key: bool) -> Report {
        let mut report = Report {
            fields: json!({"success":true,"events":[{"type":"换班"}]}),
            production: None,
            segments: vec![],
        };
        let mut w = World {
            options: json!({"recordSegments":true}),
            ..Default::default()
        };
        for i in 0..65 {
            w.morale.insert(format!("op{i}"), 24.);
        }
        if integer_key {
            w.morale.insert("2".into(), 13.);
        }
        w.occupants.insert("left".into(), "op0".into());
        w.occupants.insert("right".into(), "op1".into());
        let mut f = Frame::default();
        for id in ["r", "s"] {
            f.evaluations.insert(id.into(), Evaluation::default());
        }
        let stats = Stats::new(&w);
        let mut placement = Placement::default();
        let mut timeline = Timeline::default();
        for i in 0..count {
            match i {
                1 => w.occupants.move_index(0, 1),
                2 => {
                    w.occupants.shift_remove("left");
                }
                3 => {
                    w.beds.insert("bed".into(), "op0".into());
                }
                5 => w.beds.clear(),
                128 => {
                    w.occupants.insert("left".into(), "op3".into());
                }
                130 => {
                    w.morale.insert("new".into(), 3.);
                }
                135 => f.evaluations.swap_indices(0, 1),
                138 => {
                    f.evaluations.shift_remove("s");
                }
                _ => {}
            }
            w.time = i as f64 * 0.1 + i as f64 * 1.0e-12;
            w.morale["op0"] = if i == 2 { -0. } else { 24. - i as f64 * 0.01 };
            f.evaluations["r"].efficiency_percent = 100. + w.time;
            f.revision = i as u64 + 1;
            placement.invalidate();
            placement.refresh(&w);
            timeline.record(&w, &f, 0.1, i as u64, &placement, &stats);
        }
        timeline.finish(&mut report);
        report
    }

    fn read_header(bytes: &[u8]) -> (Value, usize) {
        assert_eq!(&bytes[..8], b"RIICIPC1");
        assert_eq!(bytes[12..16], [0; 4]);
        let end = 16 + u32::from_le_bytes(bytes[8..12].try_into().unwrap()) as usize;
        let offset = end.next_multiple_of(8);
        assert!(bytes[end..offset].iter().all(|&b| b == 0));
        (serde_json::from_slice(&bytes[16..end]).unwrap(), offset)
    }

    #[test]
    fn desktop_matches_json_column_bits_and_order_across_runs() -> Result<()> {
        let report = fixture(267, false);
        let mut bytes = Vec::new();
        report.write_desktop(&mut bytes)?;
        let (header, mut at) = read_header(&bytes);
        let mut expected = serde_json::to_value(&report)?;
        let segments = std::mem::replace(&mut expected["segments"], json!([]));
        assert_eq!(header["report"], expected);
        let runs = header["runs"].as_array().unwrap();
        let counts: Vec<_> = runs
            .iter()
            .map(|run| run["count"].as_u64().unwrap())
            .collect();
        assert_eq!(counts, [128, 2, 5, 3, 128, 1]);
        let mut index = 0;
        for run in runs {
            let count = run["count"].as_u64().unwrap() as usize;
            assert_eq!(run["index"], index);
            assert_eq!(run.as_object().unwrap().len(), 5);
            assert_eq!(run["first"].to_string(), segments[index].to_string());
            for (mapping, field) in [("work", "occupants"), ("beds", "bedOccupants")] {
                let mut changes = json!({});
                for offset in 1..count {
                    let row = &segments[index + offset][field];
                    // Object equality ignores insertion order. Slot order is
                    // part of the wire format, so compare the entry streams.
                    let previous = &segments[index + offset - 1][field];
                    if row
                        .as_object()
                        .unwrap()
                        .iter()
                        .ne(previous.as_object().unwrap().iter())
                    {
                        changes[offset.to_string()] = row.clone();
                    }
                }
                assert_eq!(run[mapping].to_string(), changes.to_string());
            }
            for offset in 1..count {
                let row = &segments[index + offset];
                for value in [&row["start"], &row["end"]]
                    .into_iter()
                    .chain(row["morale"].as_object().unwrap().values())
                    .chain(row["efficiencyPercent"].as_object().unwrap().values())
                {
                    assert_eq!(bytes[at..at + 8], value.as_f64().unwrap().to_le_bytes());
                    at += 8;
                }
            }
            index += count;
        }
        assert_eq!(index, report.segments.len());
        assert_eq!(at, bytes.len());
        Ok(())
    }

    #[test]
    fn desktop_singletons_avoid_javascript_reordering() -> Result<()> {
        let names: Set = ["0", "2", "4294967294", "01", "-0", "+1", "4294967295", "x"]
            .into_iter()
            .map(String::from)
            .collect();
        assert!(js_ordered(&names, &[0, 1, 2, 3, 4, 5, 6, 7]));
        assert!(!js_ordered(&names, &[7, 0]));
        assert!(!js_ordered(&names, &[2, 1]));
        let report = fixture(3, true);
        let mut bytes = Vec::new();
        report.write_desktop(&mut bytes)?;
        let (header, end) = read_header(&bytes);
        assert_eq!(end, bytes.len());
        let runs = header["runs"].as_array().unwrap();
        assert_eq!(runs.len(), 3);
        for (i, run) in runs.iter().enumerate() {
            assert_eq!(run["count"], 1);
            assert_eq!(run["index"], i);
            assert_eq!(run["first"], serde_json::to_value(&report.segments[i])?);
            assert_eq!(run["work"], json!({}));
            assert_eq!(run["beds"], json!({}));
        }
        Ok(())
    }

    #[test]
    fn desktop_empty_report_and_write_errors() -> Result<()> {
        let report = fixture(0, false);
        let mut bytes = Vec::new();
        report.write_desktop(&mut bytes)?;
        let (header, end) = read_header(&bytes);
        assert_eq!(end, bytes.len());
        assert_eq!(header, json!({"report":report,"runs":[]}));
        assert!(report.write_desktop(&mut [0u8; 8][..]).is_err());
        Ok(())
    }
}
