use super::{
    FIA, concrete,
    observations::{
        Address, measured_dorm_departure, refresh_dorm_time, should_read_mood, timer_requested,
        update_detail,
    },
    physical::{physical_rate, read_physical, write_name},
};
use crate::{
    Host, Map, Plan, Set, Value, World, catalog, micros,
    mower::{
        backup::merge_refresh_rule,
        data::{Data, Op},
        ordinary::invalidate_replacement_checks,
        preview::record_dorm_admission_single,
        queue::{
            BackupRefreshRule, Kind, Query, Queue, Task, cancel_released_group_targets,
            refresh_run_order_time, refresh_trading_spec,
        },
        runtime::Scheduler,
    },
};
use anyhow::Result;

pub(super) fn read_current<'a>(
    data: &Data,
    room: &str,
    buffer: &'a mut Vec<String>,
) -> Option<&'a [String]> {
    let len = data.current_room_into(room, buffer)?;
    Some(&buffer[..len])
}

fn in_plan(plan: &Plan, name: &str) -> bool {
    plan.values().flatten().any(|n| n == name)
}

fn invalidate_exhaust(alpha: bool, op: &mut Op) {
    if alpha
        && op.current_room.is_empty()
        && op.depletion_rate == 0.
        && op.has_observed_full_mood()
        && !op.mood_is_prediction
    {
        return;
    }
    op.time_stamp_micros = None;
}

struct RoomChange<'a> {
    w: &'a World,
    queue: &'a mut Queue,
    first_init: bool,
    active: Option<u64>,
    task: Option<&'a Task>,
}

impl RoomChange<'_> {
    fn apply(&mut self, data: &mut Data, name: &str, started_working: bool) {
        if self.first_init {
            return;
        }
        let queue = &mut self.queue;
        if data.alpha && started_working {
            queue.tasks.retain_mut(|task| {
                if Some(task.id) == self.active || task.kind != Kind::ShiftOn {
                    return true;
                }
                if !in_plan(&task.plan, name)
                    && !task
                        .details
                        .backup_shift_intent
                        .as_ref()
                        .is_some_and(|p| in_plan(p, name))
                {
                    return true;
                }
                if !task.backup_shift_active
                    && task.details.backup_shift_intent.is_some()
                    && let Some(intent) = task.details.backup_shift_intent.take()
                {
                    task.plan = intent;
                    task.details.backup_shift_conditions = None;
                    task.details.backup_group = None;
                }
                task.plan.retain(|_, row| {
                    for n in row.iter_mut() {
                        if n == name {
                            "Current".clone_into(n);
                        }
                    }
                    row.iter().any(|n| n != "Current")
                });
                task.plan.values().flatten().any(|n| concrete(n))
            });
        }
        let config = &self.w.config;
        let previous = self
            .active
            .and_then(|id| {
                self.task
                    .filter(|t| t.id == id)
                    .or_else(|| queue.iter().find(|t| t.id == id))
            })
            .and_then(|t| t.details.backup_refresh_rules.as_ref()?.get(name));
        let drained = listed(&config["mowerSourceRules"]["refreshDrained"], name);
        let trading = &data.operators[name].refresh_order_rooms;
        let merged = previous.map(|prev| {
            merge_refresh_rule(
                prev,
                Some(&BackupRefreshRule {
                    drained,
                    trading: trading.clone(),
                }),
            )
        });
        let trading = merged.as_ref().map_or(trading, |r| &r.trading);
        if config["mowerRunOrderEnabled"] != false && trading.0 {
            if trading.1.is_empty() {
                for room in &data.run_order_rooms {
                    refresh_run_order_time(queue, data.now_micros, room);
                }
            } else {
                for room in &trading.1 {
                    refresh_run_order_time(queue, data.now_micros, room);
                }
            }
        }
        if !merged.as_ref().map_or(drained, |r| r.drained) {
            return;
        }
        invalidate_replacement_checks(data, queue);
        let mut solved = Set::default();
        let exhaust: Vec<_> = data
            .operators
            .values()
            .filter(|op| op.exhaust_require)
            .map(|op| op.name.clone())
            .collect();
        for target in exhaust {
            if solved.contains(&target) {
                continue;
            }
            if let Some(task) = queue.find(Query {
                time_micros: Some(micros(self.w.time + 1. / 60.)),
                kind: Some(Kind::ExhaustOff),
                comparison: '>',
                metadata: &target,
                ..Default::default()
            }) {
                let (id, metadata) = (task.id, task.metadata.clone());
                queue.consume(id);
                for id in metadata.split(',') {
                    solved.insert(id.to_owned());
                    if let Some(op) = data.operators.get_mut(id) {
                        invalidate_exhaust(data.alpha, op);
                    }
                }
            } else {
                invalidate_exhaust(data.alpha, &mut data.operators[&target]);
            }
        }
        if !solved.is_empty() {
            queue.push(Task::new(Kind::NotSpecific, micros(self.w.time)));
        }
    }
}

fn listed(entries: &Value, name: &str) -> bool {
    entries
        .as_array()
        .is_some_and(|names| names.iter().any(|entry| entry == name))
}

pub(super) fn ensure_morale(w: &mut World, host: &mut Host, name: &str) {
    if !w.morale.contains_key(name) {
        let mood = if catalog::get_operator_name(name) == FIA {
            16.
        } else {
            w.config["initialMorale"][name].as_f64().unwrap_or(24.)
        };
        w.morale.insert(name.to_owned(), mood);
        host.invalidate();
    }
}

fn register_idle(data: &mut Data, w: &mut World, host: &mut Host, name: &str) {
    if name.is_empty()
        || !catalog::all().contains_key(name)
        || !listed(&w.config["availableIdleOperators"], name)
    {
        return;
    }
    ensure_morale(w, host, name);
    let rules = &w.config["mowerSourceRules"];
    let native = catalog::get_operator_name(name);
    let limit = w.config["mowerPolicy"]["restMoodLimits"][name].as_f64();
    let trading: Vec<_> = rules["refreshTrading"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|n| catalog::restore_operator_mower_name(n).to_owned())
        .collect();
    data.sync_operator_registration(Op {
        name: name.to_owned(),
        native_name: native.to_owned(),
        alpha: data.alpha,
        upper_limit: limit.unwrap_or(24.),
        rest_mood_limit: limit.is_some(),
        workaholic: listed(&rules["workaholic"], name),
        exhaust_require: listed(&rules["exhaustRequire"], name),
        rest_in_full: listed(&rules["restInFull"], name),
        refresh_order_rooms: refresh_trading_spec(native, &trading),
        workshop: matches!(native, "年" | "司霆惊蛰" | "九色鹿"),
        ..Default::default()
    });
}

/// A temporary recovery row can differ from the final task's plan. Keep
/// its intended departures separate from the follow-up verification read.
#[derive(Default)]
pub(super) struct Read<'a> {
    pub times: &'a [usize],
    pub departing: Option<&'a [String]>,
    pub confirmed: Option<&'a [String]>,
    // Registration indices are stable within one synchronous arrangement.
    // New idle cards append to the roster, even on a temporary recovery read.
    pub measured: Option<&'a mut Vec<usize>>,
    pub work_departures: &'a [usize],
}

pub fn observe_room(
    s: &mut Scheduler,
    w: &mut World,
    host: &mut Host,
    room: &str,
    task: Option<&mut Task>,
    read_times: &[usize],
) -> Result<()> {
    observe(
        s,
        w,
        host,
        room,
        task,
        Read {
            times: read_times,
            ..Default::default()
        },
    )
}

pub(super) fn observe(
    s: &mut Scheduler,
    w: &mut World,
    host: &mut Host,
    room: &str,
    mut task: Option<&mut Task>,
    mut read: Read<'_>,
) -> Result<()> {
    s.observation_revision += 1;
    let length = s.data.plan.get(room).map_or(5, Vec::len);
    // Managed rows reference immutable actor names and ordinal addresses.
    // Keep the ordinary map lookup for public, unindexed and custom layouts.
    let mut scratch = std::mem::take(&mut s.room_buffers.names);
    let view = if s.room_buffers.managed {
        s.room_buffers.physical.view(w, room, length)
    } else {
        None
    };
    if view.is_none() {
        read_physical(&mut s.room_buffers.slots, &mut scratch, w, room, length);
    }
    let dorm = room.starts_with("dorm");
    let alpha = s.data.alpha;
    let now = s.data.now_micros;
    let has_dorm = alpha
        && task
            .as_ref()
            .is_some_and(|t| t.plan.keys().any(|r| r.starts_with("dorm")));
    let fia = task.as_ref().is_some_and(|t| t.kind == Kind::Fiammetta);
    let first = s
        .queue
        .find(Query {
            ignore_run_orders: !s.data.adjust_for_run_orders,
            ..Default::default()
        })
        .map(|t| t.kind);

    for index in 0..length {
        let (name, operator, morale, regular) = if let Some(view) = &view {
            let Some(occupant) = view.occupant(index) else {
                continue;
            };
            (
                occupant.name,
                occupant.operator,
                occupant.morale,
                occupant.regular,
            )
        } else {
            let name = &scratch[index];
            if name.is_empty() {
                continue;
            }
            (name, None, None, None)
        };
        let registered = operator.or_else(|| s.data.operators.get_index_of(name));
        let Some(id) = registered.or_else(|| {
            register_idle(&mut s.data, w, host, name);
            s.data.operators.get_index_of(name)
        }) else {
            continue;
        };
        let op = &s.data.operators[id];
        let departing = read.departing.is_some_and(|plan| {
            index < plan.len()
                && plan[index] != *name
                && plan[index] != "Current"
                && !plan.contains(name)
        });
        let requested = if regular.is_some() {
            !fia || read.times.contains(&index)
        } else {
            timer_requested(&s.data, room, index, task.as_deref(), read.times)
        };
        let measure = departing && !fia
            || requested && (!dorm || !fia)
            || should_read_mood(now, op, room, requested, task.as_deref(), first);
        let old_index = op.current_index;
        let admission = has_dorm && (op.temporary_dorm_fill || !op.is_high());
        if admission {
            s.room_buffers.prior_room.clone_from(&op.current_room);
        }
        let physical = if measure || requested {
            morale.map_or_else(
                || w.morale.get(name).copied().unwrap_or(op.mood),
                |id| w.morale[id],
            )
        } else {
            op.mood
        };
        let shown = if measure {
            physical
        } else if requested {
            op.current_mood(now)
        } else {
            op.mood
        };
        let mood = if measure { shown } else { op.mood };
        let dirty = registered.is_none()
            || op.current_room != room
            || old_index != index as i32
            || mood >= 24. && !op.dorm_recovery_room.is_empty();
        // The position setters and full-mood update both discard the marker.
        // Keep only its string storage for the next timer.
        if (op.current_room != room || old_index != index as i32 || mood >= 24.)
            && let Some((label, ..)) = s.data.operators[id].dorm_recovery_observation.take()
        {
            s.room_buffers.timer_labels.push(label);
        }
        let address = if let Some(bed) = regular {
            Address::at_regular(id, name, room, index, bed)
        } else {
            Address::new(&s.data, id, name, room, index)
        };
        let missing = update_detail(
            &mut s.data,
            address,
            mood,
            measure,
            s.room_buffers.picker.peer_labels(),
            |data, started| {
                RoomChange {
                    w,
                    queue: &mut s.queue,
                    first_init: s.first_init,
                    active: s.active_task,
                    task: task.as_deref(),
                }
                .apply(data, name, started);
            },
        );
        let op = &mut s.data.operators[id];
        if measure {
            op.mood_is_prediction = false;
            if departing
                && !dorm
                && let Some(measured) = read.measured.as_mut()
            {
                measured.push(id);
            }
        }
        if let Some(task) = task.as_deref_mut() {
            if admission && (op.temporary_dorm_fill || !op.is_high()) {
                record_dorm_admission_single(
                    &mut s.data,
                    task,
                    name,
                    &s.room_buffers.prior_room,
                    old_index,
                );
            }
            if alpha
                && measure
                && task
                    .details
                    .idle_dorm_search_names
                    .get(room)
                    .is_some_and(|row| row.contains(name))
                && let Some(row) = task.details.idle_dorm_search_names.get_mut(room)
            {
                row.retain(|n| n != name);
                if physical >= s.data.operators[id].upper_limit {
                    s.data.stop_idle_dorm_search();
                }
            }
        }
        if dirty {
            // Position observations change future target validation. They don't
            // change physical rates until occupancy or recovery order changes.
            w.recovery_order.sync_op(&s.data, name);
        }
        if requested || missing {
            let due = if shown == 24. || matches!(room, "meeting" | "factory") && !measure {
                now
            } else {
                let rate = physical_rate(w, host, name, room);
                let remaining = if dorm { 24. - physical } else { physical };
                if rate != 0. {
                    now + micros((remaining / rate.abs()).max(0.))
                } else {
                    now
                }
            };
            refresh_dorm_time(&mut s.data, address, due, &mut s.room_buffers.timer_labels);
        }
    }
    // Departures update positions and task reservations, preserving registration
    // order. Reuse one name while mutating the operator through its data owner.
    let mut name = std::mem::take(&mut s.room_buffers.departure);
    let mut residents = std::mem::take(&mut s.room_buffers.residents);
    s.data.current_residents_into(room, &mut residents);
    if let Some(view) = view {
        // Every visible card now has its actual index. An outgoing resident
        // can still claim that index, including negative or stale positions.
        residents.retain(|&i| {
            let op = &s.data.operators[i];
            view.occupant(op.current_index as usize)
                .is_none_or(|actual| {
                    actual
                        .operator
                        .map_or_else(|| actual.name != &op.name, |id| id != i)
                })
        });
        // Only a measured departure can require an exact row comparison.
        // Its task may change between two departures, so keep the real names.
        if !residents.is_empty() && alpha && dorm && task.is_some() {
            view.copy_names(&mut scratch);
        }
    } else {
        residents.retain(|&i| !scratch[..length].contains(&s.data.operators[i].name));
    }
    for &i in &residents {
        let op = &s.data.operators[i];
        name.clone_from(&op.name);
        let kept = alpha
            && if dorm {
                task.is_some()
                    && measured_dorm_departure(
                        &s.data,
                        op,
                        room,
                        &scratch[..length],
                        task.as_deref(),
                        read.confirmed,
                    )
            } else {
                read.work_departures.contains(&i)
                    && op.time_stamp_micros == Some(now)
                    && !op.mood_is_prediction
            };
        clear_departure(s, w, &name, dorm, kept, task.as_deref_mut());
        w.recovery_order.sync_op(&s.data, &name);
    }
    s.room_buffers.residents = residents;
    if alpha
        && let Some(task) = task
        && task
            .details
            .idle_dorm_shift_groups
            .as_ref()
            .is_some_and(|groups| !groups.is_empty())
        && let Some(groups) = task.details.idle_dorm_shift_groups.as_mut()
    {
        groups.retain(|_, members| {
            if members
                .iter()
                .all(|n| s.data.operators.get(n).is_some_and(Op::is_resting))
            {
                s.data.refresh_idle_dorm_search(
                    "成组下班已完成",
                    Some(&members.iter().cloned().collect()),
                );
                false
            } else {
                true
            }
        });
    }
    s.room_buffers.departure = name;
    s.room_buffers.names = scratch;
    Ok(())
}

fn clear_departure(
    s: &mut Scheduler,
    w: &World,
    name: &str,
    dorm: bool,
    measured: bool,
    mut task: Option<&mut Task>,
) {
    if dorm
        && let Some((_, bed)) = s.data.get_dorm_by_name_mut(name)
        && bed.name == name
    {
        bed.reset();
    }
    let op = &mut s.data.operators[name];
    if measured {
        op.depletion_rate = 0.;
    }
    if let Some((label, ..)) = op.dorm_recovery_observation.take() {
        s.room_buffers.timer_labels.push(label);
    }
    op.set_current_room("");
    RoomChange {
        w,
        queue: &mut s.queue,
        first_init: s.first_init,
        active: s.active_task,
        task: task.as_deref(),
    }
    .apply(&mut s.data, name, false);
    let op = &mut s.data.operators[name];
    op.set_current_index(-1);
    if s.data.alpha {
        if !measured {
            op.time_stamp_micros = None;
        }
        if dorm
            && task
                .as_ref()
                .is_some_and(|t| t.strict_mood_limit && t.metadata == name)
        {
            op.rest_mood_release_limit = Some(op.upper_limit);
        }
        if dorm && measured && s.data.rest_mood_complete(name) {
            // A task in the executor is a copy of the same queue entry.
            // Update both, including reservations parked outside the queue.
            if let Some(current) = task.as_deref_mut()
                && s.queue.iter().any(|t| t.id == current.id)
            {
                cancel_released_group_targets(&s.data, std::slice::from_mut(current), name);
            }
            cancel_released_group_targets(&s.data, &mut s.queue.tasks, name);
            for wait in &mut s.waiting_group_shifts {
                cancel_released_group_targets(&s.data, std::slice::from_mut(&mut wait.task), name);
            }
            for wait in &mut s.waiting_recovery {
                cancel_released_group_targets(&s.data, std::slice::from_mut(&mut wait.task), name);
            }
        }
    }
    if s.data.free_room
        && let Some(task) = task
        && task.kind != Kind::ShiftOff
        && let Some(id) = s
            .queue
            .find(Query {
                kind: Some(Kind::ReleaseDorm),
                metadata: name,
                ..Default::default()
            })
            .map(|t| t.id)
        && id != task.id
    {
        if s.data.alpha
            && let Some(release) = s.queue.iter_mut().find(|t| t.id == id)
        {
            release.remove_release_dorm_operator(name);
            if !release.plan.is_empty() {
                return;
            }
        }
        s.queue.consume(id);
    }
}

pub fn read_missing_return_recovery(
    s: &mut Scheduler,
    w: &mut World,
    host: &mut Host,
    task: &mut Task,
) -> Result<()> {
    if task.arrangement_started
        || task.backup_shift_active
        || task.product_shift_locked
        || !matches!(
            task.kind,
            Kind::ShiftOn | Kind::SelfCorrection | Kind::ReOrder
        )
    {
        return Ok(());
    }
    let requested = &mut s.room_buffers.residents;
    requested.clear();
    for (room, row) in &task.plan {
        if room.starts_with("dorm") {
            continue;
        }
        for (i, name) in row.iter().enumerate() {
            if let Some((id, _, op)) = s.data.operators.get_full(name)
                && op.room == *room
                && op.index == i as i32
            {
                requested.push(id);
            }
        }
    }
    if requested.is_empty() {
        return Ok(());
    }

    // A return includes the other resting members of each requested group.
    // Static rosters can expand just those groups. Dynamic bindings still
    // use live group membership. Both paths read in registration order.
    let direct = requested.len();
    for i in 0..direct {
        let group = &s.data.operators[requested[i]].group;
        if group.is_empty()
            || requested[..i]
                .iter()
                .any(|&id| s.data.operators[id].group == *group)
        {
            continue;
        }
        if let Some(members) = s.data.fixed_group_ids(group) {
            requested.extend_from_slice(members);
        } else {
            requested.extend(
                s.data
                    .operators
                    .values()
                    .enumerate()
                    .filter_map(|(id, op)| (op.is_resting() && op.group == *group).then_some(id)),
            );
        }
    }
    requested.sort_unstable();
    requested.dedup();
    let mut rooms = Map::<Vec<usize>>::default();
    for &id in requested.iter() {
        let op = &s.data.operators[id];
        if !op.is_resting() {
            continue;
        }
        if op.time_stamp_micros.is_some()
            && !op.mood_is_prediction
            && s.data
                .get_dorm_by_name(&op.name)
                .is_none_or(|(_, bed)| bed.time_micros.is_some())
        {
            continue;
        }
        rooms
            .entry(op.current_room.clone())
            .or_default()
            .push(op.current_index as usize);
    }
    for (room, indexes) in rooms {
        observe_room(s, w, host, &room, Some(task), &indexes)?;
    }
    Ok(())
}

fn freshness(op: &Op, cover: bool) -> i64 {
    if matches!(op.native_name.as_str(), "歌蕾蒂娅" | "见行者") {
        micros(0.5)
    } else if cover {
        micros(2.5)
    } else {
        micros(2.)
    }
}

pub fn read_agent_mood(s: &mut Scheduler, w: &mut World, host: &mut Host) -> Result<bool> {
    let mut rooms = std::mem::take(&mut s.room_buffers.stale);
    let mut count = 0;
    let mut add = |room: &str| {
        if !rooms[..count].iter().any(|r| r == room) {
            write_name(&mut rooms, count, room);
            count += 1;
        }
    };
    let now = s.data.now_micros;
    let train_due = s
        .last_train_mood_read_micros
        .is_none_or(|time| time + micros(2.5) <= now);
    let mut check_primary = |op: &Op| {
        if op
            .time_stamp_micros
            .is_none_or(|time| time + freshness(op, false) < now)
        {
            add(&op.room);
        }
    };
    if let Some(ids) = s.data.primary_ids() {
        for &id in ids {
            check_primary(&s.data.operators[id]);
        }
    } else {
        for op in s.data.operators.values().filter(|op| !op.room.is_empty()) {
            check_primary(op);
        }
    }
    if s.data.plan.contains_key("train") && train_due {
        add("train");
    }
    let mut observed = false;
    for room in &rooms[..count] {
        if room == "train" && !train_due {
            continue;
        }
        // Refreshes may move operators. Re-read current positions for each
        // room. A cover expires at equality, a primary strictly afterwards.
        let fresh = {
            let mut residents = s.data.resident_ids(room).peekable();
            residents.peek().is_some()
                && residents.all(|id| {
                    let op = &s.data.operators[id];
                    op.time_stamp_micros
                        .is_some_and(|time| time + freshness(op, true) > now)
                })
        };
        if fresh {
            continue;
        }
        if room == "train" {
            s.last_train_mood_read_micros = Some(now);
        }
        let timers: Vec<_> = if room == "central" {
            (0..s.data.plan.get(room).map_or(0, Vec::len)).collect()
        } else {
            vec![]
        };
        observe_room(s, w, host, room, None, &timers)?;
        observed = true;
    }
    s.room_buffers.stale = rooms;
    Ok(observed)
}
