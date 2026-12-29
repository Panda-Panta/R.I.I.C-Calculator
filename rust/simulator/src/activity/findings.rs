//! Only an explicit ID, an exact unambiguous name, or the current membership
//! of a diagnosed group links a historical constraint to an operator.
use super::{event_ids, name};
use crate::{Map, Set, Value, World, catalog, mower::runtime::Scheduler};
use regex::Regex;
use serde::Serialize;
use std::{cmp::Reverse, sync::LazyLock};

const LIMIT: usize = 6;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Finding {
    code: String,
    pub kind: &'static str,
    message: String,
    pub operator_ids: Set,
}

fn add(out: &mut Vec<Finding>, code: &str, kind: &'static str, message: String, ids: Set) {
    if out.len() < LIMIT && !out.iter().any(|f| f.code == code && f.message == message) {
        out.push(Finding {
            code: code.to_owned(),
            kind,
            message,
            operator_ids: ids,
        });
    }
}

fn unique_name(scheduler: &Scheduler, native: &str) -> Option<String> {
    let mut matches = catalog::find_operator_by_name(native)
        .map(|op| &op.char_id)
        .into_iter()
        .chain(
            scheduler
                .data
                .operators
                .values()
                .filter(|op| op.native_name == native)
                .map(|op| &op.name),
        );
    let first = matches.next()?;
    matches.all(|id| id == first).then(|| first.clone())
}

fn group_detail(world: &World, scheduler: &Scheduler, text: &str, ids: &mut Set) -> Option<String> {
    let (kind, key) = text
        .strip_suffix(": insufficient available candidates or beds; original occupants retained")?
        .split_once(':')?;
    if key.is_empty() || !matches!(kind, "group" | "slot") {
        return None;
    }
    for p in &world.positions {
        if !p.dormitory
            && !p.permanent
            && (if kind == "group" {
                p.group == key
            } else {
                p.id == key
            })
        {
            ids.insert(p.primary.clone());
        }
    }
    let mut detail = format!("{} {key}", if kind == "group" { "绑组" } else { "岗位" });
    if !ids.is_empty() {
        detail.push_str("；当前关联干员：");
        detail.push_str(
            &ids.iter()
                .map(|id| name(scheduler, id))
                .collect::<Vec<_>>()
                .join("、"),
        );
    }
    Some(detail)
}

fn constraints(out: &mut Vec<Finding>, world: &World, scheduler: &Scheduler) {
    // JavaScript word boundaries are ASCII, including beside Chinese text.
    static ID: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?-u:\bchar_[0-9]+_[a-zA-Z0-9_]+\b)").expect("valid character ID pattern")
    });
    for record in world.diagnostics.iter().rev().take(64) {
        if out.len() == LIMIT {
            break;
        }
        let (Some(code), Some(text)) = (record["code"].as_str(), record["message"].as_str()) else {
            continue;
        };
        let label = match code {
            "group-blocked" => "可用替班或床位不足，原在岗安排保留",
            "mower-shift-bed-conflict" => "强制宿舍任务等待有效恢复床位",
            "mower-backup-cycle" => "副表预演循环",
            "mower-backup-deferred" => "副表切换暂缓",
            "mower-task-exception" => "任务异常",
            "mower-plan-solver-exception" => "排班规划异常",
            "mower-planning-exception" => "调度规划异常",
            _ => continue,
        };
        let mut ids = Set::default();
        let mut detail = text.to_owned();
        if code == "group-blocked" {
            if let Some(group) = group_detail(world, scheduler, text, &mut ids) {
                detail = group;
            }
        } else {
            if code == "mower-shift-bed-conflict"
                && let Some(names) = text
                    .strip_suffix(": forced dorm task waits for valid recovery beds")
                    .filter(|names| !names.is_empty())
            {
                ids.extend(names.split('、').filter_map(|n| unique_name(scheduler, n)));
                detail = names.to_owned();
            }
            if detail.contains("char_") {
                detail = ID
                    .replace_all(&detail, |m: &regex::Captures<'_>| {
                        let id = &m[0];
                        if catalog::all().contains_key(id)
                            || scheduler.data.operators.contains_key(id)
                        {
                            ids.insert(id.to_owned());
                            name(scheduler, id).to_owned()
                        } else {
                            id.to_owned()
                        }
                    })
                    .into_owned();
            }
        }
        if detail.len() > 400 {
            detail = String::from_utf16_lossy(&detail.encode_utf16().take(400).collect::<Vec<_>>());
        }
        add(
            out,
            code,
            "constraint",
            format!("曾报告{label}：{detail}。此记录不表示当前仍未解决。"),
            ids,
        );
    }
}

// Number(value.toFixed(n)) for nonnegative observations. Compare the exact
// binary input with the decimal midpoint before rounding (ties go up).
fn fixed(value: f64, scale: f64) -> String {
    let lower = (value * scale).floor();
    let nearest = if value.mul_add(scale, -(lower + 0.5)) >= 0. {
        lower + 1.
    } else {
        lower
    };
    if nearest == 0. {
        "0".into()
    } else {
        (nearest / scale).to_string()
    }
}

fn span(events: &[&Value]) -> String {
    let mut times = events.iter().filter_map(|e| e["time"].as_f64());
    let Some(first) = times.next() else {
        return String::new();
    };
    let (min, max) = times.fold((first, first), |(min, max), time| {
        (min.min(time), max.max(time))
    });
    format!("，模拟时间跨度 {} 分钟", fixed((max - min) * 60., 100.))
}

fn participants(events: &[&Value]) -> Set {
    events
        .iter()
        .flat_map(|event| event_ids(event).map(str::to_owned))
        .collect()
}

fn small_charge(event: &Value) -> Option<(&str, f64, f64)> {
    let target = event["operators"][1].as_str()?;
    let before = event["moraleBefore"][1].as_f64()?;
    let after = event["moraleAfter"][1].as_f64()?;
    (!target.is_empty() && before >= 0. && after >= before && after <= 24. && after - before <= 1.)
        .then_some((target, before, after))
}

pub(super) fn collect(world: &World, scheduler: &Scheduler, events: &[Value]) -> Vec<Finding> {
    let mut out = Vec::new();
    constraints(&mut out, world, scheduler);
    if out.len() == LIMIT {
        return out;
    }

    let mut shifts = Map::<Vec<&Value>>::default();
    let mut backups = Map::<Vec<&Value>>::default();
    let mut charges = Vec::new();
    for event in events {
        match event["type"].as_str() {
            Some("shift-on" | "shift-off") if event["reason"] != "position-correction" => {
                for id in event_ids(event) {
                    shifts.entry(id.to_owned()).or_default().push(event);
                }
            }
            Some("backup-plan") => {
                if let Some(key) = event["backupIndex"]
                    .as_u64()
                    .map(|i| i.to_string())
                    .or_else(|| event["backupName"].as_str().map(str::to_owned))
                {
                    backups.entry(key).or_default().push(event);
                }
            }
            Some("fiammetta") => charges.push(event),
            _ => (),
        }
    }
    shifts.sort_by_key(|_, history| Reverse(history.len()));
    for (id, history) in shifts {
        let on = history.iter().filter(|e| e["type"] == "shift-on").count();
        let off = history.len() - on;
        if on >= 2 && off >= 2 {
            let message = format!(
                "近期记录 {} 上班 {on} 次、下班 {off} 次{}；仅描述活动，原因未确定。",
                name(scheduler, &id),
                span(&history)
            );
            add(
                &mut out,
                "repeated-shifts",
                "activity",
                message,
                Set::from_iter([id]),
            );
        }
    }
    backups.sort_by_key(|_, history| Reverse(history.len()));
    for (_, history) in backups {
        if history.len() >= 3 {
            let label = history[0]["backupName"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| {
                    format!(
                        "副表 {}",
                        history[0]["backupIndex"]
                            .as_u64()
                            .unwrap()
                            .saturating_add(1)
                    )
                });
            let message = format!(
                "近期记录 {label} 切换 {} 次{}；仅描述活动，原因未确定。",
                history.len(),
                span(&history)
            );
            add(
                &mut out,
                "repeated-backup-switches",
                "activity",
                message,
                participants(&history),
            );
        }
    }
    if charges.len() >= 3 {
        let message = format!(
            "近期记录菲亚充能 {} 次{}；仅描述活动，原因未确定。",
            charges.len(),
            span(&charges)
        );
        add(
            &mut out,
            "repeated-fiammetta",
            "activity",
            message,
            participants(&charges),
        );
    }
    let small: Vec<_> = charges.into_iter().filter_map(small_charge).collect();
    if let Some(&(target, before, after)) = small.last() {
        let message = format!(
            "近期 {} 次菲亚充能的目标心情增量不超过 1；最近一次 {}：{} → {}，增加 {}。此数值不表示充能无效或解释演算变慢。",
            small.len(),
            name(scheduler, target),
            fixed(before, 1000.),
            fixed(after, 1000.),
            fixed(after - before, 1000.)
        );
        add(
            &mut out,
            "small-fiammetta-charge",
            "activity",
            message,
            small.into_iter().map(|(id, _, _)| id.to_owned()).collect(),
        );
    }
    out
}
