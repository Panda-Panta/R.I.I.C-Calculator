use super::{
    concrete,
    observations::invalidate_room_timers,
    physical::{confirm_physical_room, write_name},
    read::{Read, observe, observe_room, read_current},
    recovery,
    selection::{PeerSnapshot, arrangement_read_indexes, prepare, resolve_workshop},
};
use crate::{
    EPS, Host, Plan, World, micros,
    mower::{
        data::Data,
        queue::{
            Kind, Task, enforce_group_targets, prepare_group_execution_targets,
            refresh_run_order_time, relocate_and_check_group_targets,
        },
        runtime::{RuntimeError, Scheduler},
    },
};
use anyhow::{Context, Result, ensure};
use serde_json::json;

fn refresh_indexes(s: &mut Scheduler, room: &str, names: &[String], task: &Task) -> Vec<usize> {
    let data = &mut s.data;
    invalidate_room_timers(
        data,
        room,
        &mut s.room_buffers.residents,
        &mut s.room_buffers.timer_labels,
    );
    let automatic = (task.kind != Kind::Fiammetta)
        .then(|| data.plan.get(room))
        .flatten();
    let mut indexes = Vec::new();
    for (i, bed) in data.all_dorms().enumerate() {
        if bed.position.0 != room {
            continue;
        }
        let idx = bed.position.1;
        if automatic
            .and_then(|row| row.get(idx))
            .is_some_and(|n| n == "Free")
        {
            continue;
        }
        let Some(name) = names.get(idx).filter(|n| !n.is_empty()) else {
            continue;
        };
        let recovers = if i < data.dorms.len() {
            data.recovery_regular_or_group_dorm(bed, name)
        } else {
            data.recovery_group_dorm_bed(bed, name)
        };
        if recovers {
            indexes.push(idx);
        }
    }
    indexes
}

fn free_indexes(data: &Data, room: &str) -> Vec<usize> {
    data.plan
        .get(room)
        .into_iter()
        .flatten()
        .enumerate()
        .filter_map(|(i, n)| (n == "Free").then_some(i))
        .collect()
}

#[derive(Default)]
pub(super) struct Rows {
    current: Vec<String>,
    resolved: Vec<String>,
    prepared: Vec<String>,
    selected: Vec<String>,
    measured: Vec<usize>,
}

fn resolve_row(requested: &[String], current: &[String], resolved: &mut Vec<String>) {
    for (i, wanted) in requested.iter().enumerate() {
        let name = if wanted == "Current" {
            current.get(i).map_or("", String::as_str)
        } else {
            wanted.as_str()
        };
        if name.is_empty()
            || wanted == "Current" && concrete(name) && requested.iter().any(|n| n == name)
            || name != "Free" && resolved[..i].iter().any(|n| n == name)
        {
            write_name(resolved, i, "Free");
        } else {
            write_name(resolved, i, name);
        }
    }
    resolved.truncate(requested.len());
}

fn write_row(task: &mut Task, room: &str, names: &[String]) {
    // An unchanged row is common, and borrowing a shared plan mutably
    // may copy every room in the task.
    match task.plan.get(room) {
        Some(row) if row == names => (),
        Some(_) => names.clone_into(task.plan.get_mut(room).unwrap()),
        None => {
            task.plan.insert(room.to_owned(), names.to_vec());
        }
    }
}

fn charge(
    s: &mut Scheduler,
    w: &mut World,
    host: &mut Host,
    fia: &str,
    target: &str,
) -> Result<()> {
    let old = *w
        .morale
        .get(target)
        .context("missing Fiammetta charge target")?;
    if old >= 24. - EPS && w.morale.get(fia).is_some_and(|&m| m >= 24. - EPS) {
        return Err(RuntimeError::Preview(
            "菲亚梅塔与实际充能目标均已满心情，保留充能任务，等待相关实测或安排更新".into(),
        )
        .into());
    }
    ensure!(
        s.data.operators.contains_key(fia) && s.data.operators.contains_key(target),
        "missing Fiammetta observation"
    );
    w.morale.insert(target.to_owned(), 24.);
    w.morale.insert(fia.to_owned(), old);
    w.last_fiammetta_time = Some(w.time);
    s.observation_revision += 1;
    host.invalidate();
    w.events.push(
        json!({"time":w.time,"type":"fiammetta","operators":[fia,target],
        "moraleBefore":[24,old],"moraleAfter":[old,24]}),
    );
    s.data.operators[fia].time_stamp_micros = None;
    s.data.operators[target].time_stamp_micros = None;
    Ok(())
}

#[expect(
    clippy::too_many_arguments,
    reason = "An arrangement borrows scheduler, world, host, task and reusable row storage independently"
)]
fn arrange(
    s: &mut Scheduler,
    w: &mut World,
    host: &mut Host,
    room: &str,
    get_time: bool,
    task: &mut Task,
    restoration: &mut Plan,
    attempt: usize,
    rows: &mut Rows,
) -> Result<()> {
    if s.data.alpha {
        prepare_group_execution_targets(&s.data, task);
    }
    let mut current = read_current(&s.data, room, &mut rows.current)
        .context("missing room in the active roster")?;
    let row = task.plan.get(room).context("missing room arrangement")?;
    if current
        .iter()
        .zip(row)
        .any(|(actual, wanted)| actual.is_empty() && wanted == "Current")
    {
        observe_room(s, w, host, room, Some(task), &[])?;
        current = read_current(&s.data, room, &mut rows.current)
            .context("missing room after observation")?;
    }
    let resolved = &mut rows.resolved;
    resolve_row(
        task.plan
            .get(room)
            .context("missing requested arrangement")?,
        current,
        resolved,
    );
    write_row(task, room, resolved);
    if s.data.run_order_rooms.contains(room)
        && task.kind != Kind::RunOrder
        && resolved.as_slice() != current
    {
        refresh_run_order_time(&mut s.queue, s.data.now_micros, room);
    }

    // Capture both restoration rooms before checking for an exact match.
    // Ideal run-order operators never occupy a physical trade position.
    let fia = w.config["fiammetta"]["operatorId"]
        .as_str()
        .filter(|name| resolved.iter().any(|n| n == name))
        .map(str::to_owned);
    if fia.is_some() && resolved.len() == 2 && attempt == 0 {
        let target = s
            .data
            .operators
            .get(&resolved[0])
            .context("missing Fiammetta target")?;
        let row = s
            .data
            .current_room(&target.room, true, None)
            .context("missing Fiammetta target room")?;
        restoration.insert(room.to_owned(), current.to_vec());
        restoration.insert(target.room.clone(), row);
    }
    let fia_arrangement = task.kind == Kind::Fiammetta && fia.is_some();
    let dorm = room.starts_with("dorm");
    if dorm {
        prepare(&mut s.data, resolved, room, false, task)?;
        if !relocate_and_check_group_targets(task, room, resolved) {
            enforce_group_targets(&s.data, task, room, resolved);
        }
        write_row(task, room, resolved);
    }
    let refresh = s.data.alpha && dorm && !fia_arrangement;
    let resuming = dorm && task.details.dorm_recovery_restore.iter().any(|r| r == room);
    let can_order = dorm && task.kind != Kind::Fiammetta;
    let mut ordered = false;
    if can_order {
        let admission = recovery::ensure(s, w, host, task, room, resolved, Some(current))?;
        ordered = admission.ordered;
        if let Some(actual) = admission.observed {
            rows.current = actual;
            current = &rows.current;
        }
    }
    if resolved.as_slice() == current {
        if refresh && get_time {
            let indexes = refresh_indexes(s, room, resolved, task);
            observe_room(s, w, host, room, Some(task), &indexes)?;
        }
        return Ok(());
    }

    rows.measured.clear();
    if s.data.alpha && !matches!(task.kind, Kind::RunOrder | Kind::Fiammetta) && room != "train" {
        observe(
            s,
            w,
            host,
            room,
            Some(task),
            Read {
                departing: Some(resolved),
                measured: Some(&mut rows.measured),
                ..Default::default()
            },
        )?;
    }
    let mut times = if refresh {
        vec![]
    } else if ordered {
        free_indexes(&s.data, room)
    } else {
        arrangement_read_indexes(&s.data, room, resolved, get_time, task)
    };
    if dorm && resolved.iter().any(|n| n == "Free") {
        resolve_workshop(w, &s.data, room, resolved, task);
    }
    if dorm || s.data.policy.experimental_dorm_logic || task.simple_dorm_fill {
        prepare(&mut s.data, resolved, room, ordered, task)?;
    }
    let repaired = s.data.alpha
        && (ordered || !relocate_and_check_group_targets(task, room, resolved))
        && enforce_group_targets(&s.data, task, room, resolved);
    write_row(task, room, resolved);
    let picking = resolved.iter().any(|n| n == "Free");
    if picking {
        s.room_buffers
            .picker
            .pick_cards(w, host, &mut s.data, room, resolved, task, true)?;
        write_row(task, room, resolved);
    }

    // Ideal selection already knows the identities of all Free cards. A
    // temporary observation can now prove a card has reached its personal
    // cap. In that case replace it and confirm the revised order as well.
    if !s.data.adjust_for_run_orders && !resuming && can_order {
        let checked = s.data.alpha && ordered && !picking && !repaired;
        let mut admission = recovery::ensure(s, w, host, task, room, resolved, None)?;
        while admission.ordered && (!checked || admission.observed.is_some()) {
            let prepared = &mut rows.prepared;
            prepared.clone_from(resolved);
            prepare(&mut s.data, prepared, room, true, task)?;
            enforce_group_targets(&s.data, task, room, prepared);
            if prepared == resolved {
                break;
            }
            let selected = &mut rows.selected;
            selected.clone_from(prepared);
            s.room_buffers.picker.select_recovery_names(
                w,
                host,
                &mut s.data,
                room,
                selected,
                task,
            )?;
            let mut peers = PeerSnapshot::default();
            for (requested, name) in prepared.iter().zip(selected.iter()) {
                if requested == "Free" {
                    peers.record(w, host, &mut s.data, task, room, name);
                }
            }
            std::mem::swap(resolved, selected);
            write_row(task, room, resolved);
            admission = recovery::ensure(s, w, host, task, room, resolved, None)?;
        }
        if admission.ordered && !s.data.alpha {
            times = free_indexes(&s.data, room);
        }
    }
    if fia_arrangement
        && resolved.len() == 2
        && let Some(fia) = fia
    {
        charge(s, w, host, &fia, &resolved[0])?;
    }
    confirm_physical_room(s, w, host, room, resolved);
    if refresh {
        times = refresh_indexes(s, room, resolved, task);
    }
    observe(
        s,
        w,
        host,
        room,
        Some(task),
        Read {
            times: &times,
            work_departures: &rows.measured,
            ..Default::default()
        },
    )?;
    Ok(())
}

fn urgent_kind(kind: Kind) -> bool {
    matches!(
        kind,
        Kind::RunOrder | Kind::Fiammetta | Kind::SwapSupport | Kind::SkillUpgrade
    )
}

/// Run one selection or reconciliation attempt. A false result suspends
/// execution at the same device boundary as a completed room, preserving
/// the row and task for the next attempt. The outer driver owns the clock.
#[expect(
    clippy::too_many_arguments,
    reason = "A retry resumes the same task, restoration and room in the caller"
)]
pub fn arrange_room_steps(
    s: &mut Scheduler,
    w: &mut World,
    host: &mut Host,
    room: &str,
    get_time: bool,
    task: &mut Task,
    restoration: &mut Plan,
    retry: &mut Option<usize>,
) -> Result<bool> {
    s.room_buffers.picker.set_managed(s.room_buffers.managed);
    let deferred = s.data.alpha && task.details.arrangement_retry_room.as_deref() == Some(room);
    let attempt = retry.unwrap_or(usize::from(deferred));
    let mut rows = std::mem::take(&mut s.room_buffers.arrangement);
    let result = (|| -> Result<()> {
        if attempt > 0 {
            observe_room(s, w, host, room, Some(task), &[])?;
            let actual = read_current(&s.data, room, &mut rows.current)
                .context("missing room after retry")?;
            if task.plan.get(room).is_some_and(|row| {
                row.len() == actual.len()
                    && row
                        .iter()
                        .zip(actual)
                        .all(|(wanted, name)| wanted == "Free" || wanted == name)
            }) {
                return Ok(());
            }
        }
        arrange(
            s,
            w,
            host,
            room,
            get_time,
            task,
            restoration,
            attempt,
            &mut rows,
        )
    })();
    s.room_buffers.arrangement = rows;
    if let Err(error) = result {
        if matches!(
            error.downcast_ref::<RuntimeError>(),
            Some(RuntimeError::Fatal(_) | RuntimeError::Preview(_))
        ) {
            return Err(error);
        }
        let queued =
            s.data.alpha && !urgent_kind(task.kind) && s.queue.iter().any(|t| t.id == task.id);
        let urgent = queued
            && task.details.dorm_recovery_restore.is_empty()
            && s.queue.iter().any(|t| {
                t.id != task.id
                    && t.execution_failure.is_none()
                    && urgent_kind(t.kind)
                    && (t.kind != Kind::RunOrder
                        || w.config["mowerTaskScheduling"]["adjustForRunOrders"] != false)
                    && t.time_micros <= s.data.now_micros + micros(1. / 60.)
            });
        if queued && (attempt >= 3 || urgent) {
            return Err(RuntimeError::RoomDeferred(room.to_owned(), error.to_string()).into());
        }
        if attempt >= 3 {
            return Err(error);
        }
        *retry = Some(attempt + 1);
        return Ok(false);
    }
    *retry = None;
    room.clone_into(&mut s.last_arranged_room);
    Ok(true)
}
