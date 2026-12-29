//! Rank ordinary rest requests against observations and effective capacity.
use super::super::{
    alpha::{
        active_high_resting_count, alpha_resting_tier, alpha_slot_takable, assign_dorm,
        available_free, average_mood, standby_candidates,
    },
    backup::forced_work_groups,
    data::{
        Data, MoodPolicy, Op, dorm_candidate_mood_for_op, resting_binding_groups,
        resting_threshold_for,
    },
    queue::{Kind, Queue, Task},
};
use super::{
    RestingOptions,
    admission::{self, AdmissionContext},
    exhaust_groups, pending_exhaust, plan_metadata, slot,
};
use crate::{Map, Plan, Set};
use anyhow::Result;
use std::{cmp::Ordering, collections::HashSet};

pub(super) fn at_rest_threshold(op: &Op, mood: f64, policy: &MoodPolicy) -> bool {
    let threshold =
        (op.upper_limit - op.lower_limit) * resting_threshold_for(op, policy) + op.lower_limit;
    if op.custom_mood_limit {
        mood < op.upper_limit && mood <= threshold
    } else {
        op.upper_limit - mood >= 2.0 && mood <= threshold.floor()
    }
}

fn rest_allowed(op: &Op, mastery: bool) -> bool {
    !op.workaholic
        && !op.is_resting()
        && !op.exhaust_require
        && op.current_room != "factory"
        && op.room != "factory"
        && !(mastery && (op.current_room == "train" || op.room == "train"))
}

fn ranked_worker(data: &Data, op: &Op) -> bool {
    op.is_high()
        && !op.room.starts_with("dorm")
        && (op.group.is_empty() || !data.can_standby(op))
        && (op.has_normal_shift() || op.independent_rest())
}

/// Registration order and group membership survive physical moves. Shared
/// followers can change groups without a configuration change, so only cache
/// the fixed roster. Projected plans use their own uncached view.
#[derive(Default, Debug)]
pub(super) struct PlanningIndex {
    roster: Option<(u64, usize, usize)>,
    fixed: Option<FixedRoster>,
    observed: Vec<(usize, f64)>,
    attempted: Vec<usize>,
    takeover_beds: Vec<usize>,
}

#[derive(Debug)]
struct FixedRoster {
    ranked: Vec<usize>,
    candidates: Vec<Candidate>,
    groups: Map<FixedGroup>,
    exhausted: Set,
    has_standby: bool,
    has_dorm_group: bool,
    permanent_rooms: Option<i32>,
}

#[derive(Debug, Default)]
struct FixedGroup {
    names: Vec<String>,
    has_standby: bool,
    posts: Option<admission::FixedPosts>,
}

#[derive(Debug)]
struct Candidate {
    index: usize,
    generation: usize,
    allowed: bool,
    training: bool,
}

impl Candidate {
    fn new(index: usize, op: &Op) -> Self {
        Self {
            index,
            generation: op.position_generation,
            allowed: rest_allowed(op, false),
            training: op.current_room == "train" || op.room == "train",
        }
    }
}

impl PlanningIndex {
    pub(super) fn prepare(&mut self, data: &Data, config: u64) {
        let key = (config, data.pos_mutation_epoch, data.operators.len());
        if self.roster == Some(key) {
            return;
        }
        self.roster = Some(key);
        self.fixed = (!data.has_multi_group()).then(|| FixedRoster::new(data));
    }
}

impl FixedRoster {
    fn new(data: &Data) -> Self {
        let mut ranked = Vec::new();
        let mut candidates = Vec::new();
        let mut groups = Map::<FixedGroup>::default();
        let exhausted = exhaust_groups(data);
        let mut has_standby = false;
        for (i, op) in data.operators.values().enumerate() {
            let standby = data.can_standby(op);
            if !op.group.is_empty() {
                let group = groups.entry(op.group.clone()).or_default();
                group.names.push(op.name.clone());
                group.has_standby |= standby;
            }
            has_standby |= standby;
            if ranked_worker(data, op) {
                ranked.push(i);
                // An excluded worker can close capacity ahead of another
                // request, but cannot originate a request of their own.
                if !op.workaholic
                    && !op.exhaust_require
                    && op.room != "factory"
                    && !data.is_free_blacklisted(&op.name)
                    && !exhausted.contains(&op.group)
                {
                    candidates.push(Candidate::new(i, op));
                }
            }
        }
        for group in groups.values_mut() {
            group.posts = admission::FixedPosts::compile(data, &group.names);
        }
        let permanent_rooms = data
            .dorms
            .iter()
            .all(|b| !b.auto_free && slot(&data.plan, &b.position.0, b.position.1) == Some("Free"))
            .then(|| {
                data.dorms
                    .iter()
                    .map(|b| &b.position.0)
                    .collect::<HashSet<_>>()
                    .len() as i32
            });
        Self {
            ranked,
            candidates,
            groups,
            exhausted,
            has_standby,
            has_dorm_group: super::has_dorm_group(data),
            permanent_rooms,
        }
    }

    fn last_request_gap(&mut self, data: &Data, mastery: bool) -> Option<f64> {
        let mut last = None;
        for worker in &mut self.candidates {
            let op = &data.operators[worker.index];
            if worker.generation != op.position_generation {
                *worker = Candidate::new(worker.index, op);
            }
            // Card estimates, depletion, limits and the current clock can all
            // change between observations without a corresponding move.
            if worker.allowed
                && !(mastery && worker.training)
                && let Some(mood) = dorm_candidate_mood_for_op(data, op)
                && at_rest_threshold(op, mood, &data.policy)
            {
                last = Some((mood - op.lower_limit).max(last.unwrap_or(f64::NEG_INFINITY)));
            }
        }
        last
    }
}

/// Most planning cycles have no ordinary request. Check the threshold
/// without allocating a list of names or inspecting ineligible workers' moods.
fn last_request_gap(data: &Data, mastery: bool, metadata_prepared: bool) -> Option<f64> {
    let mut last = None;
    for op in data.operators.values() {
        if !op.is_high() || !rest_allowed(op, mastery) || !ranked_worker(data, op) {
            continue;
        }
        if let Some(mood) = dorm_candidate_mood_for_op(data, op)
            && at_rest_threshold(op, mood, &data.policy)
        {
            if !metadata_prepared {
                return Some(f64::INFINITY);
            }
            last = Some((mood - op.lower_limit).max(last.unwrap_or(f64::NEG_INFINITY)));
        }
    }
    last
}

pub(super) fn resting(
    data: &mut Data,
    q: &mut Queue,
    options: &mut RestingOptions,
    metadata_prepared: bool,
    index: Option<&mut PlanningIndex>,
) -> Result<Plan> {
    if data.policy.experimental_dorm_logic {
        anyhow::bail!("Experimental ordinary resting requires its source port")
    }
    if !data.alpha {
        return legacy(data, q, options, metadata_prepared);
    }

    // Preserve all ties and the entire prefix ahead of the last request:
    // an ineligible worker can still close a capacity tier.
    let mastery = options.has_active_mastery;
    let mut local = PlanningIndex::default();
    let index = index.unwrap_or(&mut local);
    let mut fixed = index.fixed.as_mut().filter(|_| metadata_prepared);
    let last = match fixed {
        Some(ref mut roster) => roster.last_request_gap(data, mastery),
        None => last_request_gap(data, mastery, metadata_prepared),
    };
    let fixed = fixed.as_deref();
    let Some(last) = last else {
        if !metadata_prepared {
            plan_metadata(data, q, options)?;
        }
        return Ok(Plan::default());
    };
    // Metadata updates recovery limits, never the operator registration order.
    // Keep the original observed mood but sort by the post-metadata lower limit.
    let observed = &mut index.observed;
    observed.clear();
    let mut observe = |index, op: &Op| {
        if let Some(mood) = dorm_candidate_mood_for_op(data, op)
            && mood - op.lower_limit <= last
        {
            observed.push((index, mood));
        }
    };
    if let Some(roster) = fixed {
        for &i in &roster.ranked {
            observe(i, &data.operators[i]);
        }
    } else {
        for (index, op) in data.operators.values().enumerate() {
            if ranked_worker(data, op) {
                observe(index, op);
            }
        }
    }
    if !metadata_prepared {
        plan_metadata(data, q, options)?;
    }
    observed.sort_by(|&(a, am), &(b, bm)| {
        let left = am - data.operators[a].lower_limit;
        let right = bm - data.operators[b].lower_limit;
        left.partial_cmp(&right).unwrap_or(Ordering::Equal)
    });
    if options.world.is_some() && options.dorm_replacements.is_none() {
        options.dorm_replacements = Some(if fixed.is_some_and(|r| !r.has_dorm_group) {
            Set::default()
        } else {
            super::dorm_replacements(data)
        });
    }
    let mut current = 0;
    let mut effective = 0;
    let permanent_rooms = fixed.and_then(|r| r.permanent_rooms);
    let mut high = 0;
    index.takeover_beds.clear();
    let mut free_groups = Set::default();
    let empty = Set::default();
    for (i, bed) in data.dorms.iter().enumerate() {
        if permanent_rooms.is_none() && !data.effective_free_slot(bed, &empty, &empty) {
            continue;
        }
        effective += 1;
        if bed.name.is_empty() {
            continue;
        }
        let Some(op) = data.operators.get(&bed.name) else {
            continue;
        };
        if op.is_high() || data.is_resting_priority(&bed.name) {
            // A low card can reach tier 0 only by explicit priority.
            let tier = alpha_resting_tier(data, &bed.name);
            current += usize::from(op.is_high() && tier != 6);
            high += i32::from(tier <= 1);
            if tier <= 3 {
                continue;
            }
        }
        if permanent_rooms.is_some() {
            index.takeover_beds.push(i);
        }
    }
    // For permanent beds, everyone in tiers 0..3 is already known to be
    // protected. A successful admission invalidates this short list.
    let mut takeover_beds = permanent_rooms.map(|_| index.takeover_beds.as_slice());
    for bed in data
        .dorms
        .iter()
        .filter(|b| b.auto_free)
        .chain(&data.group_dorms)
    {
        if let Some(op) =
            slot(&data.plan, &bed.position.0, bed.position.1).and_then(|n| data.operators.get(n))
            && !op.group.is_empty()
        {
            free_groups.insert(op.group.clone());
        }
    }
    let mut ideal = None;
    let at_ideal = |d: &Data, count: usize, ideal: &mut Option<usize>| {
        if effective <= 4 || count >= effective {
            return count >= effective;
        }
        if count < 4 {
            return false;
        }
        count >= *ideal.get_or_insert_with(|| ideal_count(d, effective))
    };
    let returning_groups: Set = options
        .returning
        .iter()
        .filter_map(|n| data.operators.get(n))
        .filter(|op| !op.group.is_empty())
        .map(|op| op.group.clone())
        .collect();
    let forced = forced_work_groups(data);
    let live_exhausted;
    let exhausted = if let Some(roster) = fixed {
        &roster.exhausted
    } else {
        live_exhausted = exhaust_groups(data);
        &live_exhausted
    };
    let mut high_done = false;
    let mut available = permanent_rooms.map(|count| (count - high).max(0));
    let mut attempted = Set::default();
    let attempted_indices = &mut index.attempted;
    attempted_indices.clear();
    let mut requests = Vec::new();
    let mut replacements = Vec::new();
    let mut plan = Plan::default();
    let mut admissions = Map::default();
    for &(index, mood) in observed.iter() {
        let op = &data.operators[index];
        let name = &op.name;
        if forced.contains(&op.group)
            || data.reserved_product_replacements.contains(name)
            || options.returning.contains(name)
            || options.returning_groups.contains(&op.group)
            || returning_groups.contains(&op.group)
            || replacements.contains(name)
            || op.workaholic
            || data.is_free_blacklisted(name)
        {
            continue;
        }
        let passes = rest_allowed(op, mastery) && at_rest_threshold(op, mood, &data.policy);
        let workshop = op.workshop;
        if workshop {
            if available_free(data, "low", None) == 0 {
                break;
            }
        } else if !high_done
            && at_ideal(data, current + replacements.len(), &mut ideal)
            && *available.get_or_insert_with(|| available_free(data, "high", None)) == 0
            && !takeover_exception(
                data,
                &data.operators[index],
                &free_groups,
                fixed,
                takeover_beds,
            )
        {
            high_done = true;
            continue;
        }
        let op = &data.operators[index];
        if !passes
            || (fixed.is_none_or(|r| r.has_standby) && data.is_standby(&op.name))
            || (op.independent_rest()
                && !resting_binding_groups(data, op, &Map::default()).is_empty())
        {
            continue;
        }
        let cached_group = fixed.and_then(|r| r.groups.get_full(&op.group));
        if !op.group.is_empty()
            && (exhausted.contains(&op.group)
                || cached_group.map_or_else(
                    || attempted.contains(&op.group),
                    |(i, _, _)| attempted_indices.contains(&i),
                ))
        {
            continue;
        }
        if !workshop
            && high_done
            && !takeover_exception(data, op, &free_groups, fixed, takeover_beds)
        {
            continue;
        }
        let name = op.name.clone();
        let live_members;
        let live_group;
        let (group, members): (&str, &[String]) = if op.group.is_empty() {
            ("", std::slice::from_ref(&name))
        } else if let Some((i, group, members)) = cached_group {
            attempted_indices.push(i);
            (group, &members.names)
        } else {
            live_group = op.group.clone();
            attempted.insert(live_group.clone());
            live_members = data.shift_group_members(&live_group);
            (&live_group, &live_members)
        };
        let mut context = AdmissionContext {
            options,
            tasks: &q.tasks,
            admissions: &mut admissions,
            fixed: cached_group.and_then(|(_, _, group)| group.posts.as_ref()),
        };
        if admission::alpha_plan(
            data,
            members,
            &mut replacements,
            &mut plan,
            Some(group),
            &mut context,
        ) {
            available = None;
            takeover_beds = None;
            requests.push(name);
        } else {
            options.diagnostics.on_blocked(data, members);
            if !members
                .iter()
                .any(|n| pending_exhaust(&q.tasks, n).is_some())
            {
                q.tasks.push(Task {
                    metadata: name.clone(),
                    ordinary_coordination: true,
                    coordination_request_names: vec![name],
                    ..Task::new(Kind::ExhaustOff, data.now_micros)
                });
            }
        }
    }
    enqueue_shift(data, q, &plan, requests);
    Ok(plan)
}

fn takeover_exception(
    data: &Data,
    op: &Op,
    free_groups: &Set,
    fixed: Option<&FixedRoster>,
    takeover_beds: Option<&[usize]>,
) -> bool {
    if free_groups.contains(&op.group) {
        return true;
    }
    if op.group.is_empty() {
        if data.can_standby(op)
            && !standby_candidates(data, std::slice::from_ref(&op.name)).is_empty()
        {
            return true;
        }
    } else if let Some(group) = fixed.and_then(|r| r.groups.get(&op.group)) {
        if group.has_standby && !standby_candidates(data, &group.names).is_empty() {
            return true;
        }
    } else {
        // Projections can share the configuration's ordinals, but not the
        // runtime's name buffers. Materialize names only for an actual standby.
        let has_standby = match data.fixed_group_ids(&op.group) {
            Some(ids) => ids.iter().any(|&i| data.can_standby(&data.operators[i])),
            None => data
                .operators
                .values()
                .any(|other| other.group == op.group && data.can_standby(other)),
        };
        if has_standby && !standby_candidates(data, &data.group(&op.group)).is_empty() {
            return true;
        }
    }
    if takeover_beds.is_some_and(<[usize]>::is_empty) || alpha_resting_tier(data, &op.name) > 2 {
        return false;
    }
    if let Some(beds) = takeover_beds {
        // alpha_slot_takable checks the actual location, reservations and
        // remaining residents' tiers, including low priority replacements.
        return beds
            .iter()
            .any(|&i| alpha_slot_takable(data, &data.dorms[i], Some(&op.name), None, None));
    }
    let empty = Set::default();
    data.dorms.iter().any(|bed| {
        !bed.name.is_empty()
            && data.effective_free_slot(bed, &empty, &empty)
            && alpha_resting_tier(data, &bed.name) > 3
            && alpha_slot_takable(data, bed, Some(&op.name), None, None)
    })
}

fn ideal_count(data: &Data, effective: usize) -> usize {
    if average_mood(data) > data.policy.resting_threshold * data.policy.rescue_threshold {
        effective.min(4)
    } else {
        effective
    }
}

fn enqueue_shift(data: &Data, q: &mut Queue, plan: &Plan, requests: Vec<String>) {
    if !plan.is_empty() {
        q.tasks.push(Task {
            plan: plan.clone(),
            ordinary_coordination: !requests.is_empty(),
            coordination_request_names: requests,
            ..Task::new(Kind::ShiftOff, data.now_micros)
        });
    }
}

fn legacy(
    data: &mut Data,
    q: &mut Queue,
    options: &mut RestingOptions,
    metadata_prepared: bool,
) -> Result<Plan> {
    let mut observed = Vec::new();
    for op in data.operators.values() {
        if op.room.starts_with("dorm") || !op.group.is_empty() && data.can_standby(op) {
            continue;
        }
        if op.is_high() || op.current_room.is_empty() && op.room.is_empty() {
            let mood = op.current_mood(data.now_micros);
            observed.push((op.name.clone(), mood, op.is_high(), mood - op.lower_limit));
        }
    }
    observed.sort_by(|(_, am, ah, ag), (_, bm, bh, bg)| {
        bh.cmp(ah)
            .then_with(|| ag.partial_cmp(bg).unwrap_or(Ordering::Equal))
            .then_with(|| am.partial_cmp(bm).unwrap_or(Ordering::Equal))
    });
    if !metadata_prepared {
        plan_metadata(data, q, options)?;
    }
    let current = active_high_resting_count(data, None);
    let empty = Set::default();
    let effective = data
        .dorms
        .iter()
        .filter(|b| data.effective_free_slot(b, &empty, &empty))
        .count();
    let ideal = ideal_count(data, effective);
    let mut replacements = Vec::new();
    let mut requests = Vec::new();
    let mut plan = Plan::default();
    let mut attempted = Set::default();
    let mut high_done = false;
    let mut used = HashSet::new();
    let exhausted = exhaust_groups(data);
    for (name, mood, _, _) in observed {
        let Some(op) = data.operators.get(&name) else {
            continue;
        };
        if op.is_high() && !op.workshop {
            if high_done || current + replacements.len() >= ideal {
                let members = if op.group.is_empty() {
                    vec![name.clone()]
                } else {
                    data.group(&op.group)
                };
                if standby_candidates(data, &members).is_empty()
                    && (high_done || available_free(data, "high", None) == 0)
                {
                    high_done = true;
                    continue;
                }
            }
        } else if available_free(data, "low", None) == 0 {
            break;
        }
        let op = &data.operators[&name];
        if op.multi_group()
            && (!op.independent_rest()
                || !resting_binding_groups(data, op, &Map::default()).is_empty())
            || !rest_allowed(op, options.has_active_mastery)
            || data.is_standby(&name)
        {
            continue;
        }
        if if op.rest_mood_limit {
            mood >= op.upper_limit
        } else {
            op.upper_limit - mood < 2.0
        } {
            continue;
        }
        let threshold = (op.upper_limit - op.lower_limit) * resting_threshold_for(op, &data.policy)
            + op.lower_limit;
        if mood > threshold.floor() {
            continue;
        }
        if !op.is_high() {
            assign_dorm(data, &name, &mut used);
            continue;
        }
        if !op.group.is_empty()
            && (exhausted.contains(&op.group)
                || !data.adjust_for_run_orders && !attempted.insert(op.group.clone()))
        {
            continue;
        }
        let members = if op.group.is_empty() {
            vec![name.clone()]
        } else {
            data.shift_group_members(&op.group)
        };
        if admission::get_resting_plan(data, &members, &mut replacements, &mut plan, options) {
            requests.push(name)
        } else {
            options.diagnostics.on_blocked(data, &members)
        }
    }
    enqueue_shift(data, q, &plan, requests);
    Ok(plan)
}
