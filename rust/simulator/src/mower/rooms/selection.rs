//! Selection before and after the exact-match check. Based on Mower alpha
//! ab0a4e5bec23f6f8d7c37b0648f05dda28f31866 (MIT, Copyright 2021 Nano).
use super::{FIA, concrete, physical::write_name, read::ensure_morale};
use crate::{
    Host, Map, Plan, Set, Value, World, catalog,
    mower::{
        alpha::{
            alpha_dorm_excluded, alpha_resting_tier, dorm_capacity_allows,
            may_have_conditional_beds, registered_dorm_peer_indices,
        },
        data::{
            Data, Op, arrangement_group_transitions, resting_binding_groups, shared_replacements,
        },
        queue::{Kind, Task},
    },
};
use anyhow::{Result, bail};
use rustc_hash::FxHashSet;
use std::{borrow::Cow, cmp::Ordering};

fn dynamic(data: &Data, room: &str, i: usize, name: &str, transitions: &Map<bool>) -> bool {
    let Some(resident) = data.plan.get(room).and_then(|row| row.get(i)) else {
        return false;
    };
    if resident == "Free" {
        return true;
    }
    if !data.alpha || name == resident || name == "Current" {
        return false;
    }
    let Some(owner) = data.operators.get(resident) else {
        return false;
    };
    if owner.group.is_empty() || !owner.room.starts_with("dorm") || owner.native_name == FIA {
        return false;
    }
    if owner.multi_group() {
        shared_replacements(owner, &resting_binding_groups(data, owner, transitions))
            .iter()
            .any(|n| n == "Free")
    } else {
        owner.replacement.iter().any(|n| n == "Free")
    }
}

/// Most rows have just been written into the task. Only a corrected or
/// tentative selection needs a private overlay for capacity calculations.
fn with_row<'a>(task: &'a Task, room: &str, names: &[String]) -> Cow<'a, Plan> {
    if task.plan.get(room).is_some_and(|row| row == names) {
        return Cow::Borrowed(&task.plan);
    }
    let mut plan = task.plan.clone();
    if let Some(row) = plan.get_mut(room) {
        names.clone_into(row);
    } else {
        plan.insert(room.into(), names.to_vec());
    }
    Cow::Owned(plan)
}

pub(super) fn prepare(
    data: &mut Data,
    names: &mut [String],
    room: &str,
    preserve: bool,
    task: &Task,
) -> Result<()> {
    if data.alpha && task.kind == Kind::Fiammetta {
        return Ok(());
    }
    if data.policy.experimental_dorm_logic {
        bail!("Experimental selection and recovery ordering require their source port");
    }
    let simple = data.alpha && task.simple_dorm_fill;
    if !room.starts_with("dorm") {
        for i in 0..names.len() {
            if !concrete(&names[i])
                || simple
                    && data
                        .current_operator(room, i)
                        .is_some_and(|op| op.name == names[i])
            {
                continue;
            }
            if names[..i].contains(&names[i]) {
                "Free".clone_into(&mut names[i]);
            }
        }
        return Ok(());
    }

    let capacity = data.alpha && may_have_conditional_beds(data);
    let mut transitions = Map::default();
    if capacity {
        transitions.clone_from(&data.pending_group_transitions);
        transitions.extend(
            task.details
                .group_shift_transitions
                .iter()
                .map(|(g, &resting)| (g.clone(), resting)),
        );
        transitions.extend(arrangement_group_transitions(
            data,
            &with_row(task, room, names),
        ));
    }
    let mut quota = Vec::new();
    let mut orig = None;
    for i in 0..names.len() {
        if simple
            && data
                .current_operator(room, i)
                .is_some_and(|op| op.name == names[i])
        {
            continue;
        }
        let original = orig.as_deref().unwrap_or(names);
        if concrete(&names[i]) && original[..i].contains(&names[i]) {
            if orig.is_none() {
                orig = Some(names.to_vec());
            }
            "Free".clone_into(&mut names[i]);
        }
        let name = &names[i];
        let Some(op) = data.operators.get(name) else {
            if capacity && concrete(name) {
                quota.push(i);
            }
            continue;
        };
        let dynamic = dynamic(data, room, i, &op.name, &transitions);
        let limited = dynamic && data.rest_mood_complete_for_op(op);
        let excluded = data.alpha && !preserve && dynamic && alpha_dorm_excluded(data, &op.name);
        let full = !data.alpha
            && !preserve
            && op.mood == op.upper_limit
            && !op.room.starts_with("dorm")
            && !data.dorm_replacement_for_slot(&op.name, room, i);
        if limited || full || excluded {
            if !data.alpha {
                data.operators[name].depletion_rate = 0.;
            }
            if orig.is_none() {
                orig = Some(names.to_vec());
            }
            "Free".clone_into(&mut names[i]);
        } else if capacity && (op.name != *name || dynamic) {
            quota.push(i);
        }
    }
    // Admission uses the complete row after cancellations. Each rejection
    // changes the remaining capacity, in slot order.
    if !quota.is_empty() {
        let mut plan = with_row(task, room, names);
        for i in quota {
            let name = &names[i];
            if !concrete(name)
                || !dynamic(data, room, i, name, &transitions)
                || data
                    .current_operator(room, i)
                    .is_some_and(|op| op.name == *name)
                || alpha_resting_tier(data, name) > 3
            {
                continue;
            }
            if !dorm_capacity_allows(data, name, (room, i), &plan, &Set::default(), &transitions) {
                "Free".clone_into(&mut names[i]);
                "Free".clone_into(&mut plan.to_mut()[room][i]);
            }
        }
    }
    Ok(())
}

pub(super) fn arrangement_read_indexes(
    data: &Data,
    room: &str,
    names: &[String],
    get_time: bool,
    task: &Task,
) -> Vec<usize> {
    let fia = |name: &str| {
        data.operators
            .get(name)
            .is_some_and(|op| op.native_name == FIA)
    };
    if task.kind == Kind::Fiammetta && names.iter().any(|name| fia(name)) {
        return names
            .iter()
            .enumerate()
            .filter_map(|(i, n)| (fia(n) || *n == task.metadata).then_some(i))
            .collect();
    }
    if !get_time {
        return vec![];
    }
    if room.starts_with("dorm") && data.free_room {
        return data
            .plan
            .get(room)
            .into_iter()
            .flatten()
            .enumerate()
            .filter_map(|(i, n)| {
                (n == "Free" || data.alpha && data.dynamic_dorm_position(room, i, "")).then_some(i)
            })
            .collect();
    }
    if !data.dorms.iter().any(|b| b.position.0 == room) {
        return vec![];
    }
    names
        .iter()
        .enumerate()
        .filter_map(|(i, n)| {
            data.operators
                .get(n)
                .is_some_and(|op| !op.room.starts_with("dorm") && (data.free_room || op.is_high()))
                .then_some(i)
        })
        .collect()
}

fn forbidden<'a>(
    w: &'a World,
    data: &'a Data,
    row: &'a [String],
    task: &'a Task,
) -> FxHashSet<&'a str> {
    let mut excluded: FxHashSet<_> = row
        .iter()
        .chain(task.plan.values().flatten())
        .map(String::as_str)
        .collect();
    excluded.extend(
        w.config["freeBlacklist"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str),
    );
    if let Some(op) = data.current_operator("train", 0) {
        excluded.insert(&op.name);
    }
    excluded
}

fn registered_candidates(
    data: &Data,
    mut excluded: impl FnMut(usize, &str) -> bool,
    candidates: &mut Vec<usize>,
) {
    data.current_residents_into("", candidates);
    let mut low_ordinary = false;
    candidates.retain(|&id| {
        let op = &data.operators[id];
        if op.workaholic
            || excluded(id, op.name.as_str())
            || data.is_free_blacklisted(&op.name)
            || op.is_high() && !data.is_standby(&op.name)
            || data.rest_mood_complete_for_op(op)
        {
            return false;
        }
        low_ordinary |= !op.workshop && op.current_mood(data.now_micros) <= 22.;
        true
    });
    if low_ordinary {
        candidates.retain(|&id| !data.operators[id].workshop);
    }
}

fn mood(w: &World, name: &str) -> f64 {
    w.morale.get(name).copied().unwrap_or(24.)
}
fn cmp(a: f64, b: f64) -> Ordering {
    a.partial_cmp(&b).unwrap_or(Ordering::Equal)
}

fn idle_names(w: &World) -> &[Value] {
    w.config["availableIdleOperators"]
        .as_array()
        .map_or(&[], Vec::as_slice)
}

/// The available roster stays constant within a selection and registration
/// appends operators. Keep the two index domains separate for late arrivals.
#[derive(Clone, Copy)]
enum Card {
    Registered(usize),
    Idle(usize),
}
impl Card {
    fn name<'a>(self, w: &'a World, data: &'a Data) -> &'a str {
        match self {
            Card::Registered(id) => &data.operators[id].name,
            Card::Idle(id) => idle_names(w)[id].as_str().expect("validated idle card"),
        }
    }
}

/// The account list and configuration blacklist are constant while the
/// worker keeps the same effective plan. Late registrations append to one
/// or both ordinal tables and invalidate the mapping, never the mood values.
#[derive(Default)]
struct Sources {
    stamp: Option<(u64, usize, usize)>,
    morale: Vec<Option<usize>>,
    blocked: Vec<bool>,
    idle: Vec<(usize, Option<usize>)>,
    idle_morale: Vec<usize>,
}
impl Sources {
    fn refresh(&mut self, w: &World, data: &Data, managed: bool) {
        let stamp = (w.config_revision, data.operators.len(), w.morale.len());
        if managed && self.stamp == Some(stamp) {
            return;
        }
        self.stamp = managed.then_some(stamp);
        let blacklist = w.config["freeBlacklist"]
            .as_array()
            .map_or(&[][..], Vec::as_slice);
        self.morale.clear();
        self.blocked.clear();
        for name in data.operators.keys() {
            self.morale.push(w.morale.get_index_of(name));
            self.blocked.push(blacklist.iter().any(|n| n == name));
        }
        self.idle.clear();
        self.idle_morale.clear();
        for (id, value) in idle_names(w).iter().enumerate() {
            let Some(name) = value.as_str() else { continue };
            if data.operators.contains_key(name) {
                continue;
            }
            let morale = w.morale.get_index_of(name);
            if let Some(index) = morale {
                self.idle_morale.push(index);
            }
            if !blacklist.iter().any(|n| n == name) && catalog::all().contains_key(name) {
                self.idle.push((id, morale));
            }
        }
    }
}

/// Account order breaks physical mood ties, with registered cards first.
/// Reuse the vectors but always re-read eligibility and physical morale.
#[derive(Default)]
struct Pool {
    sources: Sources,
    managed: bool,
    blocked: Vec<bool>,
    registered: Vec<usize>,
    ready: Vec<(Card, f64)>,
    above: Vec<Card>,
    excluded_idle: Vec<String>,
    excluded_count: usize,
    idle: usize,
}

impl Pool {
    fn prepare(&mut self, w: &World, data: &Data, task: &Task, names: &[String]) {
        self.sources.refresh(w, data, self.managed);
        self.blocked.clone_from(&self.sources.blocked);
        self.excluded_count = 0;
        // Mark the active plans in ordinal space. An unregistered account
        // card can enter the roster during a pick, so retain those exclusions.
        for n in names
            .iter()
            .chain(task.plan.values().flatten())
            .chain(data.current_operator("train", 0).map(|op| &op.name))
        {
            if let Some(id) = data.operators.get_index_of(n) {
                self.blocked[id] = true;
            } else if !self.sources.idle.is_empty() && concrete(n) {
                write_name(&mut self.excluded_idle, self.excluded_count, n);
                self.excluded_count += 1;
            }
        }
        registered_candidates(data, |id, _| self.blocked[id], &mut self.registered);
        self.ready.clear();
        self.above.clear();
        self.idle = 0;
        self.ready.extend(self.registered.iter().map(|&id| {
            let mood = self.sources.morale[id].map_or(24., |index| w.morale[index]);
            (Card::Registered(id), mood)
        }));
        if self
            .sources
            .idle_morale
            .iter()
            .any(|&index| w.morale[index] != 24.)
        {
            for &(id, morale) in &self.sources.idle {
                let card = Card::Idle(id);
                let name = card.name(w, data);
                if !self.excluded_idle[..self.excluded_count]
                    .iter()
                    .any(|n| n == name)
                {
                    self.ready
                        .push((card, morale.map_or(24., |index| w.morale[index])));
                }
            }
            self.idle = self.sources.idle.len();
        }
        self.ready.sort_by(|a, b| cmp(a.1, b.1));
        let split = self.ready.partition_point(|item| item.1 <= 24.);
        self.above
            .extend(self.ready.drain(split..).map(|(card, _)| card));
    }
    fn take<'a>(
        &mut self,
        w: &'a World,
        data: &'a Data,
        room: &str,
        index: usize,
        row: &[String],
        task: &Task,
    ) -> Result<&'a str> {
        let check = data.alpha && room.starts_with("dorm") && may_have_conditional_beds(data);
        let plan = check.then(|| with_row(task, room, row));
        let eligible = |name: &str| {
            plan.as_ref().is_none_or(|plan| {
                dorm_capacity_allows(
                    data,
                    name,
                    (room, index),
                    plan,
                    &Set::default(),
                    &task.details.group_shift_transitions,
                )
            })
        };
        if let Some(i) = self
            .ready
            .iter()
            .position(|(card, _)| eligible(card.name(w, data)))
        {
            return Ok(self.ready.remove(i).0.name(w, data));
        }
        while self.idle < self.sources.idle.len() {
            let id = self.sources.idle[self.idle].0;
            self.idle += 1;
            let name = Card::Idle(id).name(w, data);
            if data.operators.contains_key(name)
                || self.excluded_idle[..self.excluded_count]
                    .iter()
                    .any(|n| n == name)
            {
                continue;
            }
            if eligible(name) {
                return Ok(name);
            }
            self.ready.push((Card::Idle(id), 24.));
        }
        if let Some(i) = self
            .above
            .iter()
            .position(|card| eligible(card.name(w, data)))
        {
            return Ok(self.above.remove(i).name(w, data));
        }
        bail!("Mower Free selection needs an owned idle operator: {room}_{index}")
    }
}

/// Never evict an unfinished workshop operator for a fully rested idle card.
/// Prefer an ordinary low-mood worker, ordered by the scheduler's estimate.
pub(super) fn resolve_workshop(
    w: &World,
    data: &Data,
    room: &str,
    names: &mut [String],
    task: &Task,
) {
    let mut ordinary = None;
    let now = data.now_micros;
    for i in 0..names.len() {
        if names[i] != "Free" {
            continue;
        }
        let Some(cur) = data.current_operator(room, i) else {
            continue;
        };
        if !cur.workshop || cur.current_mood(now) >= cur.upper_limit || names.contains(&cur.name) {
            continue;
        }
        let workers = ordinary.get_or_insert_with(|| {
            let mut registered = Vec::new();
            let excluded = forbidden(w, data, names, task);
            registered_candidates(data, |_, name| excluded.contains(name), &mut registered);
            let mut pool: Vec<_> = registered
                .iter()
                .map(|&id| data.operators[id].name.clone())
                .collect();
            pool.retain(|n| {
                !data.operators[n].workshop && data.operators[n].current_mood(now) <= 22.
            });
            pool.sort_by(|a, b| cmp(mood(w, a), mood(w, b)));
            pool.sort_by(|a, b| {
                cmp(
                    data.operators[a].current_mood(now),
                    data.operators[b].current_mood(now),
                )
            });
            pool
        });
        let plan = data.alpha.then(|| with_row(task, room, names));
        let eligible = workers.iter().position(|n| {
            plan.as_ref().is_none_or(|p| {
                dorm_capacity_allows(
                    data,
                    n,
                    (room, i),
                    p,
                    &Set::default(),
                    &task.details.group_shift_transitions,
                )
            })
        });
        names[i] = eligible.map_or_else(|| cur.name.clone(), |j| workers.remove(j));
    }
}

#[derive(Default)]
pub(super) struct PeerSnapshot {
    ids: Vec<usize>,
    labels: Vec<String>,
    ready: bool,
}

impl PeerSnapshot {
    pub(super) fn record(
        &mut self,
        w: &mut World,
        host: &mut Host,
        data: &mut Data,
        task: &mut Task,
        room: &str,
        name: &str,
    ) {
        if !data.alpha || !room.starts_with("dorm") {
            return;
        }
        if !self.ready {
            registered_dorm_peer_indices(data, &mut self.ids);
            self.ready = true;
        }
        let known = data.operators.get_index_of(name);
        ensure_morale(w, host, name);
        if known.is_none() {
            data.sync_operator_registration(Op {
                alpha: true,
                name: name.to_owned(),
                native_name: catalog::restore_operator_mower_name(name).to_owned(),
                ..Default::default()
            });
            w.recovery_order.sync_op(data, name);
        }
        let registration = known.unwrap_or_else(|| {
            data.operators
                .get_index_of(name)
                .expect("registered idle card")
        });
        let mut times = std::mem::take(&mut data.operators[registration].dorm_mood_peers);
        times.clear();
        times.reserve(self.ids.len());
        for &id in &self.ids {
            let peer = &data.operators[id];
            if peer.name != name {
                // Only the allocation is reused. Both the name and timestamp
                // must come from this exact selection, including late arrivals.
                let mut label = self.labels.pop().unwrap_or_default();
                label.clone_from(&peer.name);
                times.insert(label, peer.time_stamp_micros);
            }
        }
        let op = &mut data.operators[registration];
        room.clone_into(&mut op.dorm_mood_fallback);
        op.dorm_mood_peers = times;
        task.details
            .idle_dorm_search_names
            .entry(room.to_owned())
            .or_default()
            .push(name.to_owned());
        if known.is_none() {
            self.ready = false;
        }
    }
}

#[derive(Default)]
pub(super) struct Picker {
    pool: Pool,
    peers: PeerSnapshot,
}

impl Picker {
    pub(super) fn set_managed(&mut self, managed: bool) {
        self.pool.managed = managed;
    }
    pub(super) fn peer_labels(&mut self) -> &mut Vec<String> {
        &mut self.peers.labels
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "Selection mutates the live roster, requested row and peer observations separately"
    )]
    pub(super) fn pick_cards(
        &mut self,
        w: &mut World,
        host: &mut Host,
        data: &mut Data,
        room: &str,
        row: &mut [String],
        task: &mut Task,
        record: bool,
    ) -> Result<()> {
        if !row.iter().any(|n| n == "Free") {
            return Ok(());
        }
        self.pool.prepare(w, data, task, row);
        self.peers.ready = false;
        for i in 0..row.len() {
            if row[i] != "Free" {
                continue;
            }
            let card = self.pool.take(w, data, room, i, row, task)?;
            card.clone_into(&mut row[i]);
            if record {
                self.peers.record(w, host, data, task, room, &row[i]);
            }
        }
        Ok(())
    }

    pub(super) fn select_recovery_names(
        &mut self,
        w: &mut World,
        host: &mut Host,
        data: &mut Data,
        room: &str,
        names: &mut [String],
        task: &mut Task,
    ) -> Result<()> {
        prepare(data, names, room, true, task)?;
        self.pick_cards(w, host, data, room, names, task, false)
    }
}
