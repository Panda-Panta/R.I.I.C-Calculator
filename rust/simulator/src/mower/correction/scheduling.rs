//! Fiammetta target priority follows Mower c6bdbb2 and e470bb9be1. A future
//! saved timestamp is a scheduled read. A full saved card is usable immediately.
use crate::mower::{
    backup::forced_work_groups,
    data::{Data, Op, dorm_candidate_mood},
    ordinary::pending_exhaust_index,
    queue::{Kind, Queue, Task},
    rooms::{observe_room, physical_rate},
    runtime::Scheduler,
};
use crate::{Host, World, micros, strings};
use anyhow::{Context, Result};

pub fn fia_targets_full(data: &Data, targets: &[String]) -> bool {
    data.alpha
        && !targets.is_empty()
        && targets
            .iter()
            .all(|name| dorm_candidate_mood(data, name) == Some(24.))
}

fn protected_worker(op: &Op) -> bool {
    op.rest_in_full && op.exhaust_require && !op.is_resting()
}

pub fn select_fia_target(
    data: &Data,
    targets: &[String],
    fool: bool,
    threshold: f64,
) -> Option<String> {
    for name in targets {
        let Some(op) = data.operators.get(name) else {
            continue;
        };
        let mood = op.current_mood(data.now_micros);
        if data.alpha && mood >= 24. || mood > threshold * 24. || protected_worker(op) {
            continue;
        }
        if !op.group.is_empty()
            && data.group(&op.group).iter().any(|member| {
                if member == name {
                    return false;
                }
                let peer = &data.operators[member];
                !peer.multi_group()
                    && !peer.room.starts_with("dorm")
                    && (!peer.workaholic || targets.contains(member))
                    && peer.current_mood(data.now_micros) - peer.lower_limit < mood - op.lower_limit
            })
        {
            continue;
        }
        return Some(name.clone());
    }
    if fool {
        return None;
    }
    // The legacy fallback still picks the first configured target at full mood.
    let mut target = if data.alpha { None } else { targets.first() };
    let mut lowest = 24.;
    for name in targets {
        let Some(op) = data.operators.get(name) else {
            continue;
        };
        if protected_worker(op) {
            continue;
        }
        let mood = op.current_mood(data.now_micros);
        if mood < lowest {
            target = Some(name);
            lowest = mood
        }
    }
    target.cloned()
}

pub(super) fn cached_fia_ready(op: &Op, now: i64) -> Option<i64> {
    if op.mood == 24. {
        Some(now)
    } else {
        op.time_stamp_micros.filter(|&stamp| stamp > now)
    }
}

fn schedule_fiammetta(s: &mut Scheduler, w: &mut World, host: &mut Host) -> Result<()> {
    let fia = &w.config["fiammetta"];
    let Some(id) = fia["operatorId"].as_str() else {
        return Ok(());
    };
    let Some(op) = s
        .data
        .operators
        .get(id)
        .filter(|op| op.room.starts_with("dorm"))
    else {
        return Ok(());
    };
    let targets = strings(&fia["orderedTargets"]);
    let ready = if let Some(ready) = cached_fia_ready(op, s.data.now_micros) {
        ready
    } else {
        let name = id.to_owned();
        let index = if op.current_index == -1 {
            op.index
        } else {
            op.current_index
        };
        let room = op.room.clone();
        observe_room(
            s,
            w,
            host,
            &room,
            None,
            &[index.try_into().context("Invalid Fiammetta bed index")?],
        )?;
        let mood = w.morale.get(&name).context("Missing Fiammetta morale")?;
        s.data.now_micros + micros(((24. - mood) / 2.).max(0.))
    };
    if ready > s.data.now_micros || !fia_targets_full(&s.data, &targets) {
        s.queue.push(Task::new(Kind::Fiammetta, ready));
    }
    Ok(())
}

/// A full-rest group has a 10-minute lead. Other workers use 30 minutes.
/// Keep the unclamped deadline until the caller has checked for an overdue member.
pub(super) fn exhaust_due(data: &Data, op: &Op, rate: f64, mood: f64) -> i64 {
    let full = op.rest_in_full
        || !op.group.is_empty()
            && data.operators.values().any(|peer| {
                peer.rest_in_full && peer.group == op.group && !peer.room.starts_with("dorm")
            });
    let margin = if full { 10. / 60. } else { 30. / 60. };
    let now = data.now_micros;
    if rate > 0. && mood > 0. {
        return now + micros((mood - op.lower_limit) / rate - margin);
    }
    let predicted = op.current_mood(now);
    if predicted > op.lower_limit + 0.25 && op.depletion_rate != 0. {
        return now + micros((predicted - op.lower_limit - 0.25) / op.depletion_rate - margin);
    }
    now
}

pub(super) fn enqueue_exhaust(data: &Data, queue: &mut Queue, op: &Op, due: i64) {
    let due = due.max(data.now_micros);
    let mut shared = false;
    if !op.group.is_empty() {
        for peer in data.group(&op.group) {
            if !data.operators[&peer].exhaust_require {
                continue;
            }
            let Some(index) = pending_exhaust_index(&queue.tasks, &peer) else {
                continue;
            };
            let task = &mut queue.tasks[index];
            if !task.retains_execution() {
                task.time_micros = task.time_micros.min(due);
                if !task.metadata.split(',').any(|name| name == op.name) {
                    task.metadata.push(',');
                    task.metadata.push_str(&op.name);
                }
            }
            shared = true;
        }
    }
    if !shared {
        let mut task = Task::new(Kind::ExhaustOff, due);
        task.metadata = op.name.clone();
        queue.push(task);
    }
}

pub fn schedule_fia_and_exhaust(s: &mut Scheduler, w: &mut World, host: &mut Host) -> Result<()> {
    if !w.config["fiammetta"].is_null() && !s.queue.iter().any(|task| task.kind == Kind::Fiammetta)
    {
        schedule_fiammetta(s, w, host)?;
    }
    let working = forced_work_groups(&s.data);
    // Room reads may also update peers. Check live observations as the scan advances.
    let count = s.data.operators.len();
    for index in 0..count {
        let Some((_, op)) = s.data.operators.get_index(index) else {
            continue;
        };
        if !op.exhaust_require
            || working.contains(&op.group)
            || op.is_resting()
            || !op.is_high()
            || !s.data.plan.contains_key(&op.current_room)
            || op.current_mood(s.data.now_micros) > op.lower_limit + 2.
            || pending_exhaust_index(&s.queue.tasks, &op.name).is_some()
        {
            continue;
        }
        let name = op.name.clone();
        let room = op.current_room.clone();
        let position = op
            .current_index
            .try_into()
            .context("Invalid exhaustion worker position")?;
        observe_room(s, w, host, &room, None, &[position])?;
        let op = &s.data.operators[&name];
        let rate = -physical_rate(w, host, &name, &op.current_room);
        let mood = *w
            .morale
            .get(&name)
            .context("Missing exhaustion worker morale")?;
        let due = exhaust_due(&s.data, op, rate, mood);
        enqueue_exhaust(&s.data, &mut s.queue, op, due);
        if due < s.data.now_micros {
            break;
        }
    }
    Ok(())
}
