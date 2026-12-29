//! Read-only workbench activity snapshots. Wall time controls the observation
//! window only. Neither reading a task nor reporting a pause drives the clock.
use crate::{
    Host, Map, Set, Value, World, catalog,
    mower::{
        queue::{Kind, Task},
        runtime::Scheduler,
    },
};
use serde_json::json;
use std::{cmp::Reverse, collections::VecDeque};

mod findings;
#[cfg(test)]
mod tests;

const HEARTBEAT_MS: f64 = 1_000.;
const WINDOW_MS: f64 = 15_000.;
const MAX_EVENTS: usize = 256;

struct Sample {
    wall: f64,
    hours: f64,
    iterations: usize,
    event_start: usize,
}

/// One monitor per simulation. The event journal is append-only until the
/// report is finalized, so the monitor needs only cursors, not event copies.
#[derive(Default)]
pub struct Monitor {
    samples: VecDeque<Sample>,
    event_cursor: usize,
}

impl Monitor {
    /// Capture the first observation immediately, then at most once per second.
    /// Only world diagnostics describe runtime decisions. Host diagnostics
    /// describe the rate model and are merged separately into the report.
    pub fn capture(
        &mut self,
        wall_ms: f64,
        world: &World,
        _host: &Host,
        scheduler: &Scheduler,
        iterations: usize,
    ) -> Option<Value> {
        if !wall_ms.is_finite()
            || self
                .samples
                .back()
                .is_some_and(|s| wall_ms - s.wall < HEARTBEAT_MS)
        {
            return None;
        }
        let cutoff = wall_ms - WINDOW_MS;
        self.samples.push_back(Sample {
            wall: wall_ms,
            hours: world.time,
            iterations,
            event_start: self.event_cursor,
        });
        self.event_cursor = world.events.len();
        // Progress needs the sample immediately preceding an irregular window.
        // Events are inclusive at the left edge and expire strictly before it.
        while self.samples.len() > 2 && self.samples[1].wall <= cutoff {
            self.samples.pop_front();
        }
        let first = &self.samples[0];
        let visible = &self.samples[usize::from(first.wall < cutoff)];
        let start = visible
            .event_start
            .max(self.event_cursor.saturating_sub(MAX_EVENTS));
        let events = world.events.get(start..).unwrap_or_default();
        let seconds = (wall_ms - first.wall) / 1000.;
        let advanced = (world.time - first.hours).max(0.);
        let slow = seconds >= WINDOW_MS / 1000. && advanced < 0.25;
        let mut snapshot = json!({
            "status": if slow { "slow" } else { "running" },
            "message": if slow {
                "演算推进较慢。以下是最近涉及的干员与任务，仅供排查，尚不能确定是哪位干员或配置导致。"
            } else { "演算正在推进。" },
            "capturedHours": world.time,
            "windowSeconds": seconds,
            "advancedHours": advanced,
            "iterations": iterations.saturating_sub(first.iterations),
        });
        let findings = findings::collect(world, scheduler, events);
        let mut ids = Set::default();
        for finding in &findings {
            if finding.kind == "constraint" {
                ids.extend(finding.operator_ids.iter().cloned());
            }
        }
        if !findings.is_empty() {
            snapshot["findings"] = json!(findings);
        }

        let mut counts = Map::<usize>::default();
        let mut kinds = Map::<usize>::default();
        for event in events {
            if let Some(mut label) = event_label(event).map(str::to_owned) {
                if let Some(name) = event["backupName"].as_str().filter(|name| !name.is_empty()) {
                    label.push('：');
                    label.push_str(name);
                }
                *kinds.entry(label).or_default() += 1;
            }
            for id in event_ids(event) {
                *counts.entry(id.to_owned()).or_default() += 1;
            }
        }
        // Equal counts keep the first-seen journal order.
        counts.sort_by_key(|_, count| Reverse(*count));
        kinds.sort_by_key(|_, count| Reverse(*count));
        ids.extend(counts.keys().cloned());
        let active = scheduler.activity_task();
        if let Some(task) =
            active.or_else(|| scheduler.queue.tasks.iter().min_by_key(|t| t.time_micros))
        {
            for id in task
                .plan
                .values()
                .flatten()
                .map(String::as_str)
                .chain(task.metadata.split(','))
            {
                if world.morale.contains_key(id) {
                    ids.insert(id.to_owned());
                }
            }
            snapshot["task"] = task_info(task, active.is_some());
        }
        snapshot["operators"] = Value::Array(
            ids.iter()
                .take(5)
                .map(|id| operator_info(world, scheduler, id, counts.get(id).copied().unwrap_or(0)))
                .collect(),
        );
        snapshot["recentEvents"] = Value::Array(
            kinds
                .into_iter()
                .take(5)
                .map(|(label, count)| json!({"label":label,"count":count}))
                .collect(),
        );
        Some(snapshot)
    }
}

fn event_label(event: &Value) -> Option<&'static str> {
    Some(match event["type"].as_str()? {
        "shift-off" => "下班",
        "shift-on" => "上班",
        "fiammetta" => "菲亚充能",
        "backup-plan" => "副表切换",
        "backup-task" => "副表安排",
        "rest-limit-release" => "宿舍清退",
        "rest-bed-takeover" => "床位接替",
        "exhaust-support" => "耗尽协助",
        _ => return None,
    })
}

fn event_ids(event: &Value) -> impl Iterator<Item = &str> {
    let mut seen = rustc_hash::FxHashSet::default();
    event["operators"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(move |id| seen.insert(*id))
}

fn name<'a>(scheduler: &'a Scheduler, id: &'a str) -> &'a str {
    catalog::all()
        .get(id)
        .map(|op| op.name.as_str())
        .or_else(|| {
            scheduler
                .data
                .operators
                .get(id)
                .map(|op| op.native_name.as_str())
        })
        .unwrap_or(id)
}

fn room<'a>(world: &'a World, id: &str) -> &'a str {
    // A bed overrides a work slot with the same key, preserving key order.
    let key = world
        .occupants
        .iter()
        .find(|(key, value)| world.beds.get(key.as_str()).unwrap_or(value).as_str() == id)
        .or_else(|| world.beds.iter().find(|(_, value)| value.as_str() == id))
        .map_or("", |(key, _)| key.as_str());
    key.rsplit_once('_')
        .filter(|(_, index)| !index.is_empty() && index.bytes().all(|x| x.is_ascii_digit()))
        .map_or(key, |(room, _)| room)
}

fn operator_info(world: &World, scheduler: &Scheduler, id: &str, count: usize) -> Value {
    let op = scheduler.data.operators.get(id);
    let position = world.positions.iter().find(|p| p.primary == id);
    let current = op
        .map(|o| o.current_room.as_str())
        .filter(|r| !r.is_empty())
        .unwrap_or_else(|| room(world, id));
    let upper = op
        .map(|o| o.upper_limit)
        .or_else(|| position.and_then(|p| p.upper_limit))
        .or_else(|| world.config["mowerPolicy"]["restMoodLimits"][id].as_f64())
        .unwrap_or(24.);
    let groups: Set = op
        .map(|o| &o.group)
        .or_else(|| position.map(|p| &p.group))
        .into_iter()
        .chain(
            op.into_iter()
                .flat_map(|o| o.group_bindings.iter().map(|b| &b.group)),
        )
        .filter(|group| !group.is_empty())
        .cloned()
        .collect();
    json!({"id":id, "name":name(scheduler,id), "morale":world.morale.get(id).copied().unwrap_or(0.),
        "upperLimit":upper, "groups":groups, "room":current, "eventCount":count})
}

fn task_info(task: &Task, active: bool) -> Value {
    // Translate only complete comma/whitespace-separated catalog IDs.
    let mut metadata = String::with_capacity(task.metadata.len());
    let mut start = 0;
    for (index, c) in task.metadata.char_indices() {
        if c == ',' || c.is_whitespace() || c == '\u{feff}' {
            metadata.push_str(catalog::restore_operator_mower_name(
                &task.metadata[start..index],
            ));
            metadata.push(c);
            start = index + c.len_utf8();
        }
    }
    metadata.push_str(catalog::restore_operator_mower_name(
        &task.metadata[start..],
    ));
    let label = if task.kind == Kind::Fiammetta {
        "菲亚充能"
    } else {
        task.kind.display_value()
    };
    json!({"label":label, "metadata":metadata, "rooms":task.plan.keys().collect::<Vec<_>>(),
        "dueHours":task.time(), "source":if active { "active" } else { "queued" }})
}
