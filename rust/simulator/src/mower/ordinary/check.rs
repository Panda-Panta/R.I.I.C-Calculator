//! Ordinary replacement monitoring, from Mower alpha ae9fc322 and 94a49b4
//! (MIT, Copyright 2021 Nano). Only a real work-room read can authorize a swap.
use super::super::{
    alpha::{self, alpha_position, dorm_task_reservations},
    data::{Data, Op, same_group_primary_replacement},
    meta::recovery_mood_complete,
    queue::{
        ExecutionFailure, Kind, Queue, ReplacementCheckFailure as Failure,
        ReplacementCheckSnapshot as Snapshot, ReplacementCheckState as Check,
        ReplacementCheckTarget as Target, Task, TaskFailureSnapshot,
    },
    rooms::observe_room,
    runtime::Scheduler,
};
use super::{coordination, slot};
use crate::{Host, Map, Plan, Set, Value, World, hours, micros, strings};
use anyhow::Result;
use serde::Serialize;
use serde_json::json;
use std::borrow::Cow;

#[derive(Default)]
struct CheckOptions {
    protected: Set,
    products: Map<String>,
    refresh_drained: Vec<String>,
}

impl CheckOptions {
    fn new(s: &Scheduler, w: &World, current: Option<u64>) -> Self {
        let pending = s.reservation_tasks(current);
        // A forced cover is protected except when checking its own slot.
        let protected =
            coordination::reservations(&s.data, &pending, &[], true, None).reserved_names;
        Self {
            protected,
            products: w.products.clone(),
            refresh_drained: strings(&w.config["mowerSourceRules"]["refreshDrained"]),
        }
    }
}

fn ordinary_replacements(data: &Data, owner: &Op) -> Vec<String> {
    let mut names = coordination::replacements(data, owner, &Set::default()).into_owned();
    names.retain(|name| name != "Free" && !data.is_run_order_replacement(name));
    names
}

fn multiple_with(data: &Data, owner: &Op, cover: &str) -> bool {
    if !owner.multi_group() && owner.replacement.len() < 2 {
        return false;
    }
    let raw = coordination::replacements(data, owner, &Set::default());
    let mut found = false;
    let mut other = false;
    for name in raw.iter() {
        if name == "Free" || data.is_run_order_replacement(name) {
            continue;
        }
        if name == cover {
            found = true
        } else {
            other = true
        }
        if found && other {
            return true;
        }
    }
    false
}

fn applies(data: &Data, target: &Target) -> bool {
    let Some(owner) = data.operators.get(&target.owner) else {
        return false;
    };
    let Some(cover) = data.operators.get(&target.cover) else {
        return false;
    };
    !target.room.starts_with("dorm")
        && target.room != "train"
        && owner.is_high()
        && !cover.is_high()
        && !cover.workaholic
        && slot(&data.plan, &target.room, target.index) == Some(target.owner.as_str())
        && cover.current_room == target.room
        && cover.current_index == target.index as i32
        && multiple_with(data, owner, &target.cover)
}

impl super::ReplacementCache {
    fn discover(&mut self, data: &Data, config: u64) -> Vec<Target> {
        let roster = (config, data.pos_mutation_epoch, data.operators.len());
        if self.roster != Some(roster) {
            self.roster = Some(roster);
            self.shared = data.has_multi_group();
            self.candidates.clear();
            if !self.shared {
                // With fixed bindings, only registered covers of an owner with
                // two distinct ordinary choices can ever require a work check.
                // Keep U-Official in the index: its trade exclusion is dynamic.
                for (room, row) in &data.plan {
                    if room.starts_with("dorm") || room == "train" {
                        continue;
                    }
                    for owner in row.iter().filter_map(|n| data.operators.get(n)) {
                        if !owner.is_high() || owner.replacement.len() < 2 {
                            continue;
                        }
                        let mut choices = owner.replacement.iter().filter(|n| {
                            if *n == "Free" {
                                return false;
                            }
                            let native = data
                                .operators
                                .get(*n)
                                .map_or(n.as_str(), |op| op.native_name.as_str());
                            !crate::compile::runner(native, false)
                        });
                        let Some(first) = choices.next() else {
                            continue;
                        };
                        if !choices.any(|n| n != first) {
                            continue;
                        }
                        for name in &owner.replacement {
                            if let Some(i) = data.operators.get_index_of(name)
                                && !self.candidates.contains(&i)
                            {
                                self.candidates.push(i);
                            }
                        }
                    }
                }
            }
        }
        if self.shared {
            discover(data)
        } else {
            discover_from(data, self.candidates.iter().map(|&i| &data.operators[i]))
        }
    }
}

fn discover(data: &Data) -> Vec<Target> {
    discover_from(data, data.operators.values())
}

/// Read current positions even when the configured choices are unchanged.
/// For a collision the first registered actor wins. Preserve plan order
/// when enqueueing several new targets.
fn discover_from<'a>(data: &Data, candidates: impl Iterator<Item = &'a Op>) -> Vec<Target> {
    let mut targets = Vec::new();
    for op in candidates {
        if op.is_high()
            || op.workaholic
            || op.current_room.is_empty()
            || op.is_resting()
            || op.current_room == "train"
        {
            continue;
        }
        let room = &op.current_room;
        let Ok(index) = usize::try_from(op.current_index) else {
            continue;
        };
        let Some(owner) = slot(&data.plan, room, index).and_then(|n| data.operators.get(n)) else {
            continue;
        };
        if !owner.is_high()
            || !multiple_with(data, owner, &op.name)
            || data
                .current_operator(room, index)
                .is_none_or(|first| first.name != op.name)
        {
            continue;
        }
        targets.push(Target {
            room: room.clone(),
            index,
            owner: owner.name.clone(),
            cover: op.name.clone(),
        });
    }
    targets.sort_by_key(|t| (data.plan.get_index_of(&t.room), t.index));
    targets
}

fn reservations(
    data: &Data,
    pending: &[Task],
    task: &Task,
    options: &CheckOptions,
) -> alpha::Reservations {
    // A bare check has no reservation of its own. Only materialize a filtered
    // task list if a decorated task really contributes one.
    let tasks = if task.plan.is_empty()
        && task.details.group_shift_expected.is_empty()
        && task.details.urgent_recovery_reserved_names.is_empty()
        && task.details.urgent_recovery_reserved_slots.is_empty()
        && !task.product_shift_locked
        && !task.backup_shift_active
        && task.details.dorm_recovery_restore.is_empty()
    {
        Cow::Borrowed(pending)
    } else {
        Cow::Owned(
            pending
                .iter()
                .filter(|t| t.id != task.id)
                .cloned()
                .collect::<Vec<_>>(),
        )
    };
    let target = &task.replacement_check.as_ref().expect("check task").target;
    let mut reserved = dorm_task_reservations(data, &tasks);
    let own = alpha_position(&target.room, target.index);
    let retained = coordination::reservations(data, &tasks, &[], false, Some(&own));
    reserved.names.extend(retained.reserved_names);
    reserved.slots.extend(retained.reserved_slots);
    for pending in tasks.iter().filter(|t| t.retains_execution()) {
        for (room, row) in &pending.plan {
            for (index, name) in row.iter().enumerate() {
                if name != "Current" {
                    reserved.slots.insert(alpha_position(room, index));
                }
            }
        }
    }
    reserved.names.extend(options.protected.iter().cloned());
    reserved
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Environment<'a> {
    slots: Option<&'a Vec<String>>,
    candidates: Vec<String>,
    limits: Vec<(&'a str, f64, f64, bool, bool, bool)>,
    occupants: Vec<(i32, &'a str)>,
    product: Option<&'a String>,
    refresh_drained: Vec<(&'a str, &'a str, i32)>,
}

fn snapshot(data: &Data, pending: &[Task], task: &Task, options: &CheckOptions) -> Snapshot {
    let check = task.replacement_check.as_ref().expect("check task");
    let target = &check.target;
    let candidates = data
        .operators
        .get(&target.owner)
        .map_or_else(Vec::new, |op| ordinary_replacements(data, op));
    let mut names: Vec<_> = candidates
        .iter()
        .chain([&target.owner, &target.cover])
        .cloned()
        .collect();
    names.sort();
    names.dedup();
    let mut rooms = vec![target.room.clone()];
    let mut positions = vec![alpha_position(&target.room, target.index)];
    let mut observations = Map::default();
    let mut limits = Vec::new();
    for name in &names {
        let Some(op) = data.operators.get(name) else {
            continue;
        };
        let room = &op.current_room;
        if !room.is_empty() {
            rooms.push(room.clone());
        }
        positions.push(alpha_position(room, op.current_index));
        let previous = check.source.as_ref().and_then(|s| s.observations.get(name));
        let (mood, time, rate) =
            if op.mood_is_prediction || op.time_stamp_micros.is_none() || !valid_mood(op.mood) {
                previous.map_or((None, None, None), |v| (v.2, v.3, v.4))
            } else {
                (
                    Some(op.mood),
                    op.time_stamp_micros,
                    op.depletion_rate.is_finite().then_some(op.depletion_rate),
                )
            };
        observations.insert(
            name.clone(),
            (room.clone(), op.current_index, mood, time, rate),
        );
        limits.push((
            op.name.as_str(),
            op.lower_limit,
            op.upper_limit,
            op.rest_in_full,
            op.workaholic,
            data.excluded_candidates.contains(name),
        ));
    }
    let mut occupants: Vec<_> = data
        .operators
        .values()
        .filter(|op| op.current_room == target.room)
        .map(|op| (op.current_index, op.name.as_str()))
        .collect();
    occupants.sort();
    let mut refresh_drained: Vec<_> = options
        .refresh_drained
        .iter()
        .filter_map(|n| data.operators.get(n))
        .map(|op| (op.name.as_str(), op.current_room.as_str(), op.current_index))
        .collect();
    refresh_drained.sort();
    let environment = serde_json::to_string(&Environment {
        slots: data.plan.get(&target.room),
        candidates,
        limits,
        occupants,
        product: options.products.get(&target.room),
        refresh_drained,
    })
    .expect("serializable replacement environment");
    let reserved = reservations(data, pending, task, options);
    names.retain(|n| reserved.names.contains(n));
    positions.retain(|p| reserved.slots.contains(p));
    positions.sort();
    positions.dedup();
    rooms.sort();
    rooms.dedup();
    Snapshot {
        target: target.clone(),
        environment,
        observations,
        reservations: (names, positions),
        room_observations: rooms.into_iter().map(|r| (r, Value::Null)).collect(),
        revision: check.revision,
    }
}

fn snapshot_intent(s: &Snapshot) -> String {
    json!({"target":{"room":s.target.room,"index":s.target.index,"owner":s.target.owner,"cover":s.target.cover},
        "environment":s.environment,"observations":s.observations,"reservations":s.reservations,
        "roomObservations":s.room_observations,"revision":s.revision}).to_string()
}

fn valid_mood(mood: f64) -> bool {
    (0.0..=24.).contains(&mood)
}

pub fn invalidate_replacement_checks(data: &Data, q: &mut Queue) {
    for t in &mut q.tasks {
        if let Some(check) = &mut t.replacement_check {
            check.read_after_micros = Some(data.now_micros);
            check.revision += 1;
            if !t.retains_execution() {
                t.time_micros = t.time_micros.min(data.now_micros)
            }
        }
    }
}

/// A due check remains due. The runtime applies the minimum clock step only
/// to its outer wake, preserving the check's measured deadline.
pub fn sync_replacement_checks(
    s: &mut Scheduler,
    w: &mut World,
    _host: &mut Host,
) -> Result<Option<i64>> {
    if !s.data.alpha || s.in_flight() {
        return Ok(None);
    }
    if !s.initial {
        let frozen = s
            .queue
            .tasks
            .iter()
            .any(|t| t.execution_failure.is_none() && t.backup_shift_active);
        let targets = if frozen {
            Vec::new()
        } else {
            s.replacement_cache.discover(&s.data, s.config_revision)
        };
        if targets.is_empty() {
            s.queue.tasks.retain(|t| t.replacement_check.is_none());
            return Ok(None);
        }
        let options = CheckOptions::new(s, w, None);
        sync(&s.data, &mut s.queue, targets, &options);
    }
    Ok(s.queue
        .tasks
        .iter()
        .filter(|t| t.replacement_check.is_some() && t.execution_failure.is_none())
        .map(|t| t.time_micros)
        .min())
}

fn sync(data: &Data, q: &mut Queue, targets: Vec<Target>, options: &CheckOptions) {
    let now = data.now_micros;
    let mut concrete = Set::default();
    for task in &q.tasks {
        if task.replacement_check.is_some() || task.time_micros > now {
            continue;
        }
        for (room, row) in &task.plan {
            for (index, name) in row.iter().enumerate() {
                if name != "Current"
                    && data
                        .current_operator(room, index)
                        .is_none_or(|op| op.name != *name)
                {
                    concrete.insert(alpha_position(room, index));
                }
            }
        }
    }
    let mut existing = vec![false; targets.len()];
    let mut remove = Vec::new();
    for i in 0..q.tasks.len() {
        let task = &q.tasks[i];
        let Some(check) = task.replacement_check.as_ref() else {
            continue;
        };
        let Some(index) = targets.iter().position(|t| t == &check.target) else {
            remove.push(i);
            continue;
        };
        let retained = task.retains_execution();
        if existing[index]
            || !retained
                && concrete.contains(&alpha_position(&check.target.room, check.target.index))
        {
            remove.push(i);
            continue;
        }
        existing[index] = true;
        let next = snapshot(data, &q.tasks, task, options);
        let task = &mut q.tasks[i];
        let check = task.replacement_check.as_mut().expect("check task");
        if let Some(previous) = &check.source {
            let environment_changed = previous.environment != next.environment;
            let revision_changed = previous.revision != next.revision;
            if environment_changed || revision_changed && check.read_after_micros.is_none() {
                check.read_after_micros = Some(now)
            }
            let cover = &data.operators[&check.target.cover];
            let observation = &next.observations[&cover.name];
            let prior = previous.observations.get(&cover.name);
            let rate_changed =
                observation.4.is_some_and(|r| r > 0.) && observation.4 != prior.and_then(|v| v.4);
            let measured = Some(observation) != prior
                && !cover.mood_is_prediction
                && cover.time_stamp_micros.is_some()
                && valid_mood(cover.mood)
                && (cover.mood <= cover.lower_limit || rate_changed);
            if !retained && (environment_changed || revision_changed || measured) {
                task.time_micros = task.time_micros.min(now)
            }
        }
        if check
            .failure
            .as_ref()
            .is_some_and(|failure| failure.snapshot != next)
        {
            check.failure = None;
            task.execution_failure = None;
            task.execution_retained = true;
        }
        check.source = Some(next);
    }
    for i in remove.into_iter().rev() {
        q.tasks.remove(i);
    }
    for (target, already) in targets.into_iter().zip(existing) {
        if already || concrete.contains(&alpha_position(&target.room, target.index)) {
            continue;
        }
        let message = format!(
            "替班心情检查：{}",
            data.operators[&target.cover].native_name
        );
        let task = new_check(data, &q.tasks, options, target, message, 0, None);
        q.tasks.push(task);
    }
}

fn new_check(
    data: &Data,
    pending: &[Task],
    options: &CheckOptions,
    target: Target,
    metadata: String,
    revision: usize,
    deadline: Option<i64>,
) -> Task {
    let mut task = Task {
        metadata,
        replacement_check: Some(Box::new(Check {
            target,
            revision,
            deadline_micros: Some(deadline),
            ..Default::default()
        })),
        ..Task::new(Kind::NotSpecific, deadline.unwrap_or(data.now_micros))
    };
    let source = snapshot(data, pending, &task, options);
    task.replacement_check.as_mut().unwrap().source = Some(source);
    task
}

fn retain(
    data: &Data,
    pending: &[Task],
    task: &mut Task,
    reason: &str,
    options: &CheckOptions,
    dependency: bool,
) -> bool {
    let current = snapshot(data, pending, task, options);
    let check = task.replacement_check.as_mut().expect("check task");
    task.execution_failure = Some(Box::new(ExecutionFailure {
        reason: reason.into(),
        rooms: vec![check.target.room.clone()],
        snapshot: TaskFailureSnapshot {
            intent: snapshot_intent(&current),
            observations: Map::default(),
        },
        ..Default::default()
    }));
    check.source = Some(current.clone());
    check.failure = Some(Failure {
        reason: reason.into(),
        dependency,
        snapshot: current,
    });
    false
}

fn cached_mood(cover: &Op, task: &Task, now: i64) -> Option<f64> {
    let check = task.replacement_check.as_ref()?;
    let sampled = cover.time_stamp_micros?;
    let deadline = check.deadline_micros.unwrap_or(Some(task.time_micros));
    if sampled > now
        || cover.mood_is_prediction
        || !valid_mood(cover.mood)
        || cover.need_to_refresh(now, 2., &cover.current_room)
        || check
            .read_after_micros
            .is_some_and(|after| sampled <= after)
        || deadline.is_some_and(|due| sampled < due && due <= now)
    {
        return None;
    }
    let rate = cover.depletion_rate;
    let mood = cover.mood
        - if rate.is_finite() && rate > 0. {
            rate * hours(now - sampled)
        } else {
            0.
        };
    (mood > cover.lower_limit).then_some(mood)
}

fn ignore_room_time(snapshot: &mut Snapshot, room: &str) {
    for sample in snapshot
        .observations
        .values_mut()
        .filter(|obs| obs.0 == room)
    {
        sample.3 = None
    }
    snapshot.room_observations.shift_remove(room);
}

/// Reading a room again refreshes timestamps for peers. If no measured value
/// changed, keep their existing failures parked instead of retriggering them.
fn preserve_peers(
    data: &Data,
    q: &mut Queue,
    options: &CheckOptions,
    room: &str,
    peers: Vec<(u64, Snapshot)>,
) {
    for (id, mut before) in peers {
        let Some(index) = q.tasks.iter().position(|t| t.id == id) else {
            continue;
        };
        let peer = &q.tasks[index];
        let Some(failure) = peer
            .replacement_check
            .as_ref()
            .and_then(|c| c.failure.as_ref())
        else {
            continue;
        };
        if failure.snapshot != before {
            continue;
        }
        let after = snapshot(data, &q.tasks, peer, options);
        let mut values = after.clone();
        ignore_room_time(&mut before, room);
        ignore_room_time(&mut values, room);
        if before == values {
            let peer = &mut q.tasks[index];
            if let Some(f) = &mut peer.execution_failure {
                f.snapshot.intent = snapshot_intent(&after);
            }
            peer.replacement_check
                .as_mut()
                .unwrap()
                .failure
                .as_mut()
                .unwrap()
                .snapshot = after;
        }
    }
}

pub fn run_replacement_check(
    s: &mut Scheduler,
    w: &mut World,
    host: &mut Host,
    task: &mut Task,
) -> Result<bool> {
    let Some(check) = &task.replacement_check else {
        return Ok(true);
    };
    if !applies(&s.data, &check.target) {
        return Ok(true);
    }
    let target = check.target.clone();
    let options = CheckOptions::new(s, w, Some(task.id));
    let cached = cached_mood(&s.data.operators[&target.cover], task, s.data.now_micros);
    let mood = if let Some(m) = cached {
        m
    } else {
        let peers = s
            .queue
            .tasks
            .iter()
            .filter(|t| {
                t.id != task.id
                    && t.replacement_check
                        .as_ref()
                        .is_some_and(|c| c.failure.is_some())
            })
            .map(|t| (t.id, snapshot(&s.data, &s.queue.tasks, t, &options)))
            .collect();
        let read = observe_room(s, w, host, &target.room, Some(task), &[target.index]);
        // Room changes invalidate the queue copy while dispatch owns a clone.
        if let Some(queued) = s
            .queue
            .tasks
            .iter()
            .find(|t| t.id == task.id)
            .and_then(|t| t.replacement_check.as_ref())
            && let Some(check) = task.replacement_check.as_mut()
            && queued.revision > check.revision
        {
            check.revision = queued.revision;
            check.read_after_micros = queued.read_after_micros;
        }
        preserve_peers(&s.data, &mut s.queue, &options, &target.room, peers);
        if let Err(e) = read {
            return Ok(retain(
                &s.data,
                &s.queue.tasks,
                task,
                &format!("替班心情检查未取得有效读数：{e}"),
                &options,
                false,
            ));
        }
        let actual = s
            .data
            .current_operator(&target.room, target.index)
            .filter(|op| {
                !op.mood_is_prediction
                    && op.time_stamp_micros == Some(s.data.now_micros)
                    && valid_mood(op.mood)
            });
        let Some(actual) = actual else {
            return Ok(retain(
                &s.data,
                &s.queue.tasks,
                task,
                "替班心情检查未取得有效读数",
                &options,
                false,
            ));
        };
        if actual.name != target.cover || !applies(&s.data, &target) {
            return Ok(true);
        }
        actual.mood
    };
    let cover = &s.data.operators[&target.cover];
    let rate = if mood > cover.lower_limit {
        host.rates(w).work.get(&cover.name).copied()
    } else {
        None
    };
    Ok(finish_check(
        &s.data,
        &mut s.queue,
        task,
        &options,
        mood,
        rate,
    ))
}

fn finish_check(
    data: &Data,
    q: &mut Queue,
    task: &mut Task,
    options: &CheckOptions,
    mood: f64,
    rate: Option<f64>,
) -> bool {
    let check = task.replacement_check.as_mut().expect("check task");
    check.read_after_micros = None;
    let target = &check.target;
    let cover = &data.operators[&target.cover];
    if mood > cover.lower_limit {
        let rate = rate.unwrap_or(cover.depletion_rate);
        if !rate.is_finite() || rate <= 0. {
            return retain(
                data,
                &q.tasks,
                task,
                "替班心情仍高于下限，等待有效心情消耗观测",
                options,
                true,
            );
        }
        let deadline = data
            .now_micros
            .saturating_add(micros((mood - cover.lower_limit) / rate));
        if task.execution_retained || task.execution_failure.is_some() {
            let successor = new_check(
                data,
                &q.tasks,
                options,
                target.clone(),
                task.metadata.clone(),
                check.revision,
                Some(deadline),
            );
            q.tasks.push(successor);
            return true;
        }
        task.time_micros = deadline;
        check.deadline_micros = Some(Some(deadline));
        let source = snapshot(data, &q.tasks, task, options);
        task.replacement_check.as_mut().unwrap().source = Some(source);
        return false;
    }
    let target = target.clone();
    let mut reserved = reservations(data, &q.tasks, task, options);
    let room = &target.room;
    if reserved.names.contains(&target.cover)
        || reserved.slots.contains(&alpha_position(room, target.index))
    {
        return retain(
            data,
            &q.tasks,
            task,
            "替班岗位仍由其他任务预约",
            options,
            false,
        );
    }
    let Some(current) = data
        .current_room(room, true, None)
        .filter(|row| target.index < row.len())
    else {
        return retain(
            data,
            &q.tasks,
            task,
            "替班心情检查未确认房间驻员",
            options,
            false,
        );
    };
    for (i, name) in current.into_iter().enumerate() {
        if i != target.index && !matches!(name.as_str(), "" | "Current" | "Free") {
            reserved.names.insert(name);
        }
    }
    let owner = &data.operators[&target.owner];
    let mut ranked = owner.clone();
    ranked.replacement = ordinary_replacements(data, owner);
    let replacement = data
        .replacement_candidates(&ranked)
        .into_iter()
        .find(|name| {
            let Some(candidate) = data.operators.get(name) else {
                return false;
            };
            name != &target.cover
                && !reserved.names.contains(name)
                && !data.is_run_order_replacement(name)
                && !data.excluded_candidates.contains(name)
                && (!candidate.is_high()
                    || same_group_primary_replacement(data, owner, name, &owner.group))
                && (candidate.current_room.is_empty() || candidate.is_resting())
                && candidate.time_stamp_micros.is_some()
                && valid_mood(candidate.mood)
                && (!candidate.rest_in_full
                    || !candidate.is_resting()
                    || recovery_mood_complete(data, Some(candidate)))
                && !data.dorm_replacement_for_slot(
                    name,
                    &candidate.current_room,
                    candidate.current_index,
                )
                && !data.busy_resting_names.contains(name)
                && !data.replacement_exhausted(name, Some(owner))
        });
    let Some(name) = replacement else {
        return retain(
            data,
            &q.tasks,
            task,
            "替班达到个人心情下限，尚无可用候补",
            options,
            false,
        );
    };
    let mut plan = Plan::default();
    super::write_slot(&mut plan, room, data.plan[room].len(), target.index, &name);
    q.tasks.push(Task {
        plan,
        ..Task::new(Kind::SelfCorrection, data.now_micros)
    });
    true
}

#[cfg(test)]
mod tests {
    use super::super::tests::worker;
    use super::*;

    fn fixture() -> (Data, Queue, CheckOptions) {
        let mut data = Data {
            alpha: true,
            ..Default::default()
        };
        data.policy.alpha = true;
        data.plan
            .insert("work".into(), vec!["owner".into(), "peer".into()]);
        data.plan.insert("dorm1".into(), vec!["Free".into(); 3]);
        let mut owner = worker("owner", "work", 0, "", &["cover", "next", "last"], 8.);
        owner.set_position("dorm1", 2);
        let mut cover = worker("cover", "", -1, "", &[], 12.);
        cover.lower_limit = 4.;
        cover.depletion_rate = 2.;
        cover.set_position("work", 0);
        for op in [
            owner,
            cover,
            worker("peer", "work", 1, "", &[], 20.),
            worker("next", "", -1, "", &[], 15.),
            worker("last", "", -1, "", &[], 24.),
        ] {
            data.sync_operator_registration(op);
        }
        let mut q = Queue::default();
        let opts = CheckOptions::default();
        sync(&data, &mut q, discover(&data), &opts);
        assert_eq!(q.tasks.len(), 1);
        (data, q, opts)
    }

    fn run(data: &Data, q: &mut Queue, options: &CheckOptions, mood: f64, rate: f64) -> bool {
        let mut task = q.tasks[0].clone();
        let done = finish_check(data, q, &mut task, options, mood, Some(rate));
        if done {
            q.consume(task.id);
        } else {
            q.tasks[0] = task;
        }
        done
    }

    #[test]
    fn target_index_tracks_reconfiguration_registration_and_moves() {
        let (mut data, _, _) = fixture();
        let mut cache = super::super::ReplacementCache::default();
        assert_eq!(cache.discover(&data, 0), discover(&data));
        data.operators["cover"].set_position("", -1);
        data.operators["last"].set_position("work", 0);
        let next = cache.discover(&data, 0);
        assert_eq!(next, discover(&data));
        assert_eq!(next[0].cover, "last");
        data.operators["owner"].replacement = vec!["last".into()];
        assert!(cache.discover(&data, 1).is_empty());
        data.operators["owner"].replacement.push("extra".into());
        data.sync_operator_registration(worker("extra", "", -1, "", &[], 21.));
        assert_eq!(cache.discover(&data, 1), discover(&data));
        data.operators["extra"].native_name = "U-Official".into();
        data.excluded_candidates.insert("extra".into());
        assert!(cache.discover(&data, 1).is_empty());
        data.excluded_candidates.clear();
        assert_eq!(cache.discover(&data, 1), discover(&data));
    }

    #[test]
    fn a_changed_rate_or_environment_invalidates_a_deadline_but_a_later_sample_alone_does_not() {
        let (mut data, mut q, mut opts) = fixture();
        assert!(!run(&data, &mut q, &opts, 12., 2.));
        let id = q.tasks[0].id;
        assert_eq!(q.tasks[0].time_micros, micros(4.));
        data.now_micros = micros(1.);
        data.operators["cover"].time_stamp_micros = Some(data.now_micros);
        data.operators["cover"].mood = 11.;
        sync(&data, &mut q, discover(&data), &opts);
        assert_eq!(q.tasks[0].id, id);
        assert_eq!(q.tasks[0].time_micros, micros(4.));
        data.operators["cover"].depletion_rate = 3.;
        sync(&data, &mut q, discover(&data), &opts);
        assert_eq!(q.tasks[0].time_micros, data.now_micros);
        assert_eq!(
            cached_mood(&data.operators["cover"], &q.tasks[0], data.now_micros),
            Some(11.)
        );
        opts.products.insert("work".into(), "gold".into());
        sync(&data, &mut q, discover(&data), &opts);
        assert_eq!(
            cached_mood(&data.operators["cover"], &q.tasks[0], data.now_micros),
            None
        );
    }

    #[test]
    fn room_read_boundaries_exclude_predictions_and_samples_at_the_personal_limit() {
        let (mut data, mut q, _) = fixture();
        let task = &q.tasks[0];
        let op = &mut data.operators["cover"];
        assert_eq!(cached_mood(op, task, micros(2.)), Some(8.));
        assert_eq!(cached_mood(op, task, micros(2.) + 1), None);
        op.native_name = "见行者".into();
        assert_eq!(cached_mood(op, task, micros(0.5)), Some(11.));
        assert_eq!(cached_mood(op, task, micros(0.5) + 1), None);
        op.mood_is_prediction = true;
        assert_eq!(cached_mood(op, task, 0), None);
        op.mood_is_prediction = false;
        op.mood = 5.;
        assert_eq!(cached_mood(op, task, micros(0.5)), None);
        invalidate_replacement_checks(&data, &mut q);
        assert_eq!(cached_mood(&data.operators["cover"], &q.tasks[0], 0), None);
    }

    #[test]
    fn a_blocked_cover_reopens_only_when_its_dependency_changes() {
        let (mut data, mut q, opts) = fixture();
        data.operators["cover"].mood = 4.;
        data.reserved_product_replacements
            .extend(["next".into(), "last".into()]);
        assert!(!run(&data, &mut q, &opts, 4., 2.));
        let id = q.tasks[0].id;
        data.now_micros = micros(5.);
        data.sync_operator_registration(worker("unrelated", "", -1, "", &[], 23.));
        sync(&data, &mut q, discover(&data), &opts);
        assert!(q.tasks[0].execution_failure.is_some());
        data.reserved_product_replacements.shift_remove("next");
        sync(&data, &mut q, discover(&data), &opts);
        assert_eq!(q.tasks[0].id, id);
        assert!(q.tasks[0].execution_retained && q.tasks[0].execution_failure.is_none());
        assert_eq!(q.tasks[0].time_micros, 0);
        assert!(run(&data, &mut q, &opts, 4., 2.));
        assert_eq!(q.tasks.len(), 1);
        assert_eq!(q.tasks[0].kind, Kind::SelfCorrection);
        assert_eq!(q.tasks[0].plan["work"], ["next", "Current"]);
        assert_eq!(data.operators["owner"].current_room, "dorm1");
        assert_eq!(data.current_operator("work", 0).unwrap().name, "cover");
    }

    #[test]
    fn resumed_rate_dependency_creates_a_successor_and_keeps_the_predecessor_deadline() {
        let (mut data, mut q, opts) = fixture();
        data.operators["cover"].depletion_rate = 0.;
        assert!(!run(&data, &mut q, &opts, 12., 0.));
        let id = q.tasks[0].id;
        data.now_micros = micros(2.);
        data.operators["cover"].depletion_rate = 2.;
        data.operators["cover"].time_stamp_micros = Some(data.now_micros);
        sync(&data, &mut q, discover(&data), &opts);
        assert_eq!(q.tasks[0].time_micros, 0);
        assert!(run(&data, &mut q, &opts, 12., 2.));
        assert_ne!(q.tasks[0].id, id);
        assert_eq!(q.tasks[0].time_micros, micros(6.));
    }

    #[test]
    fn same_room_timestamp_changes_do_not_resume_an_unrelated_failed_check() {
        let (mut data, mut q, opts) = fixture();
        assert!(!run(&data, &mut q, &opts, 12., 0.));
        let before = snapshot(&data, &q.tasks, &q.tasks[0], &opts);
        data.now_micros = micros(1.);
        data.operators["cover"].time_stamp_micros = Some(data.now_micros);
        let id = q.tasks[0].id;
        preserve_peers(&data, &mut q, &opts, "work", vec![(id, before)]);
        sync(&data, &mut q, discover(&data), &opts);
        assert!(q.tasks[0].execution_failure.is_some());
        data.operators["cover"].mood = 11.;
        sync(&data, &mut q, discover(&data), &opts);
        assert!(q.tasks[0].execution_failure.is_none());
    }

    #[test]
    fn concrete_due_task_supersedes_a_nonretained_check_and_duplicate_covers_do_not_qualify() {
        let (mut data, mut q, opts) = fixture();
        let mut shift = Task::new(Kind::ShiftOn, micros(2.));
        shift
            .plan
            .insert("work".into(), vec!["next".into(), "Current".into()]);
        q.tasks.push(shift);
        sync(&data, &mut q, discover(&data), &opts);
        assert_eq!(q.tasks.len(), 2);
        data.now_micros = micros(2.);
        sync(&data, &mut q, discover(&data), &opts);
        assert_eq!(q.tasks.len(), 1);
        assert!(q.tasks[0].replacement_check.is_none());
        data.operators["owner"].replacement = vec!["cover".into(), "cover".into(), "Free".into()];
        assert!(discover(&data).is_empty());
    }
}
