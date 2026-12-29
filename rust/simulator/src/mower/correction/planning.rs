//! Ordered correction: physical rows, operator validity, group duty, recovery,
//! explicit backup slots and retained-task admission.
use super::{
    at_post, not_valid, off_duty_full_recovery_members, placeholder,
    posts::{Posts, correct_groups, recovering_until},
    prefer_resting_replacements, remove_current_rows,
    replacements::{active_group_recovery, covered, refresh_expiry},
    set_slot, slot, working,
};
use crate::mower::{
    alpha::{alpha_correct_group_dorms, alpha_position},
    data::{
        Data, Op, arrangement_group_transitions, dorm_candidate_mood_for_op,
        normalize_shared_arrangement,
    },
    preview::complete_departed_recovery,
    queue::{Kind, Query, Queue, SchedulingOptions, Task, admit_derived_tasks},
    rooms::settled_idle_bed,
};
use crate::{Map, Plan, Set};
use std::borrow::Cow;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CorrectionMeta {
    pub dorm_suppressed: bool,
    pub empty: bool,
    pub used_pending: bool,
    /// i64::MIN forbids reuse. i64::MAX represents no known expiration.
    pub valid_until_micros: Option<i64>,
    pub skipped: bool,
}

fn pending_except<'a>(pending: &'a [Task], current: Option<&Task>) -> Cow<'a, [Task]> {
    let Some(task) = current else {
        return Cow::Borrowed(pending);
    };
    let Some(index) = pending.iter().position(|other| other.id == task.id) else {
        return Cow::Borrowed(pending);
    };
    let tail = &pending[index + 1..];
    if tail.is_empty() {
        return Cow::Borrowed(&pending[..index]);
    }
    if index == 0 && !tail.iter().any(|other| other.id == task.id) {
        return Cow::Borrowed(tail);
    }
    Cow::Owned(
        pending[..index]
            .iter()
            .chain(tail.iter().filter(|other| other.id != task.id))
            .cloned()
            .collect(),
    )
}

fn bed_expiry(data: &Data, mut until: i64) -> i64 {
    for bed in &data.dorms {
        if bed.name.is_empty() {
            continue;
        }
        if let Some(end) = bed.time_micros {
            if end <= data.now_micros {
                if settled_idle_bed(data, bed) {
                    continue;
                }
                return i64::MIN;
            }
            until = until.min(end);
        }
    }
    for bed in &data.group_dorms {
        if !bed.name.is_empty()
            && let Some(end) = bed.time_micros
        {
            if end <= data.now_micros {
                return i64::MIN;
            }
            until = until.min(end);
        }
    }
    until
}

fn admit(
    data: &Data,
    plan: Plan,
    pending: &[Task],
    current: Option<&Task>,
    meta: &mut CorrectionMeta,
) -> Plan {
    meta.empty = plan.is_empty();
    if meta.empty {
        meta.valid_until_micros = Some(match meta.valid_until_micros {
            Some(until) if !meta.dorm_suppressed && !meta.used_pending => bed_expiry(data, until),
            _ => i64::MIN,
        });
        return plan;
    }
    meta.valid_until_micros = Some(i64::MIN);
    if !pending
        .iter()
        .any(|t| current.is_none_or(|other| t.id != other.id) && t.retains_execution())
    {
        return plan;
    }
    let task = Task {
        kind: Kind::SelfCorrection,
        plan,
        ..Task::default()
    };
    let others = pending_except(pending, current);
    let accepted = admit_derived_tasks(data, &others, vec![task], None)
        .into_iter()
        .next()
        .map(|task| task.plan)
        .unwrap_or_default();
    meta.used_pending = true;
    meta.empty = accepted.is_empty();
    accepted
}

fn correct_missing(data: &Data, plan: &mut Plan, op: &Op) {
    if !op.group.is_empty() {
        let members = || {
            data.operators
                .values()
                .filter(|peer| peer.group == op.group)
        };
        let resting = if data.alpha {
            data.group_is_resting(&op.group)
        } else {
            members().any(|peer| {
                !peer.room.starts_with("dorm") && !not_valid(data, peer) && peer.is_resting()
            })
        };
        if resting
            && (op.workaholic
                || data.alpha && op.rest_mood_limit && data.rest_mood_complete(&op.name)
                || op.time_stamp_micros.is_some()
                    && (op.current_mood(data.now_micros) >= op.upper_limit
                        || op.mood >= op.upper_limit))
        {
            return;
        }
        if !data.alpha || !at_post(op) && data.is_group_shift_anchor(op) {
            for peer in members() {
                if !data.waiting_recovery_names.contains(&peer.name)
                    && !covered(data, peer)
                    && !peer.room.starts_with("dorm")
                    && !at_post(peer)
                {
                    set_slot(plan, &data.plan, &peer.room, peer.index, &peer.name);
                }
            }
        }
    }
    set_slot(plan, &data.plan, &op.room, op.index, &op.name);
    if (op.current_index != -1 && op.current_index != op.index
        || !op.current_room.is_empty() && op.current_room != op.room)
        && let Some(assigned) = slot(&data.plan, &op.current_room, op.current_index)
    {
        set_slot(
            plan,
            &data.plan,
            &op.current_room,
            op.current_index,
            assigned,
        );
    }
}

fn correct_workers(data: &Data, plan: &mut Plan, meta: &mut CorrectionMeta) -> bool {
    let mut train_busy = false;
    for op in data.operators.values() {
        if data.busy_resting_names.contains(&op.name) {
            if op.room == "train" {
                train_busy = true
            }
            continue;
        }
        if !op.is_high()
            || data.waiting_recovery_names.contains(&op.name)
            || data.alpha && op.multi_group()
            || op.room.starts_with("dorm") && !op.group.is_empty()
            || op.resting_priority == "standby"
                && op.current_room.is_empty()
                && data.is_standby(&op.name)
        {
            continue;
        }
        if not_valid(data, op) {
            correct_missing(data, plan, op);
        } else if let Some(until) = meta.valid_until_micros.as_mut() {
            if op.is_resting()
                && dorm_candidate_mood_for_op(data, op).is_some_and(|m| m < op.upper_limit)
            {
                *until = recovering_until(op, data.now_micros, *until);
            } else if !op.is_resting()
                && !op.workaholic
                && at_post(op)
                && let Some(expiry) = refresh_expiry(op)
            {
                *until = (*until).min(expiry);
            }
        }
    }
    train_busy
}

/// Explicit backup positions retain their physical occupants, including empty
/// seats. Remove other destinations of those occupants before restoring them.
fn preserve_explicit(data: &Data, plan: &mut Plan, slots: &Set) {
    if slots.is_empty() {
        return;
    }
    let mut locked = Vec::new();
    let mut destinations = Map::default();
    for (room, row) in &data.plan {
        for index in 0..row.len() {
            let pos = alpha_position(room, index);
            if !slots.contains(&pos) {
                continue;
            }
            let name = data
                .current_operator(room, index)
                .map_or("Free", |op| op.name.as_str());
            locked.push((room, index as i32, name));
            if !placeholder(name) {
                destinations.insert(name.to_owned(), pos);
            }
        }
    }
    for (room, row) in plan.iter_mut() {
        for (index, name) in row.iter_mut().enumerate() {
            if destinations
                .get(name.as_str())
                .is_some_and(|pos| *pos != alpha_position(room, index))
            {
                "Current".clone_into(name);
            }
        }
    }
    for (room, index, name) in locked {
        set_slot(plan, &data.plan, room, index, name);
    }
}

fn correct_alpha_dorms(data: &Data, plan: &mut Plan, has_group_dorm: bool, explicit: &Set) -> bool {
    if has_group_dorm {
        alpha_correct_group_dorms(data, plan, None)
    } else {
        remove_current_rows(plan)
    }
    for (room, names) in plan.iter_mut() {
        if !room.starts_with("dorm") {
            continue;
        }
        for (index, name) in names.iter_mut().enumerate() {
            if data
                .operators
                .get(name.as_str())
                .is_some_and(|op| op.rest_mood_limit)
                && data.rest_mood_complete(name)
                && data
                    .current_operator(room, index)
                    .is_none_or(|op| op.name != *name)
            {
                "Current".clone_into(name);
            }
        }
    }
    plan.retain(|room, row| !room.starts_with("dorm") || row.iter().any(|name| name != "Current"));
    preserve_explicit(data, plan, explicit);
    if plan.is_empty() {
        return true;
    }
    // A return to a primary post never starts a group rest. Without shared
    // operators this leaves no transition to validate and no follower to move.
    let placing_cover = plan.iter().any(|(room, row)| {
        row.iter().enumerate().any(|(index, name)| {
            !placeholder(name) && slot(&data.plan, room, index as i32) != Some(name.as_str())
        })
    });
    if placing_cover || data.has_multi_group() {
        // A same-position reread is still a physical task, but does not flip
        // group duty when computing shared-worker constraints.
        let mut moving = plan.clone();
        for (room, row) in &mut moving {
            for (index, name) in row.iter_mut().enumerate() {
                if !placeholder(name)
                    && data
                        .current_operator(room, index)
                        .is_some_and(|op| op.name == *name)
                {
                    "Current".clone_into(name);
                }
            }
        }
        let changes = arrangement_group_transitions(data, &moving);
        if !normalize_shared_arrangement(data, plan, &changes, explicit) {
            return false;
        }
    }
    remove_current_rows(plan);
    true
}

fn restore_departed(
    data: &Data,
    plan: &mut Plan,
    required: &Set,
    explicit: &Set,
    pending: &[Task],
    current: Option<&Task>,
    meta: &mut CorrectionMeta,
) {
    let mut off_duty = Set::default();
    let mut covered_names = Vec::new();
    let mut displaced = Vec::new();
    for op in data.operators.values() {
        // Working operators cannot need an off-duty bed. If no room changes,
        // occupants of existing beds cannot be displaced either.
        if !op.current_room.is_empty() && (plan.is_empty() || !op.is_resting())
            || !op.is_high()
            || op.workaholic
            || op.room.starts_with("dorm")
            || data.busy_resting_names.contains(&op.name)
        {
            continue;
        }
        let needs_full = op.rest_in_full || required.contains(&op.name);
        if needs_full && !(op.rest_mood_limit && data.rest_mood_complete(&op.name)) {
            if dorm_candidate_mood_for_op(data, op).is_some_and(|mood| mood < op.upper_limit) {
                off_duty.insert(op.name.clone());
            } else if meta.valid_until_micros.is_some() && op.depletion_rate != 0. {
                meta.valid_until_micros = Some(i64::MIN);
            }
        } else if needs_full
            && op.current_room.is_empty()
            && meta.valid_until_micros.is_some()
            && op.depletion_rate != 0.
        {
            meta.valid_until_micros = Some(i64::MIN);
        }
        if covered(data, op) {
            covered_names.push(op.name.clone());
        }
        if op.is_resting()
            && slot(plan, &op.current_room, op.current_index)
                .is_some_and(|name| name != "Current" && name != op.name)
            && data.get_dorm_by_name(&op.name).is_none()
            && dorm_candidate_mood_for_op(data, op).is_some_and(|mood| mood < op.upper_limit)
        {
            displaced.push(op);
        }
    }
    if off_duty.is_empty() && covered_names.is_empty() && displaced.is_empty() {
        return;
    }
    off_duty.extend(covered_names);
    off_duty.extend(displaced.iter().map(|op| op.name.clone()));
    meta.used_pending = true;
    for (room, row) in plan.iter_mut() {
        if !room.starts_with("dorm") {
            for name in row {
                if off_duty.contains(name.as_str()) {
                    "Current".clone_into(name);
                }
            }
        }
    }
    let mut completed = plan.clone();
    let others = pending_except(pending, current);
    if complete_departed_recovery(data, &mut completed, &off_duty, &others, explicit) {
        *plan = completed;
    } else {
        for op in displaced {
            set_slot(
                plan,
                &data.plan,
                &op.current_room,
                op.current_index,
                "Current",
            );
        }
    }
}

fn correct_legacy_dorms(data: &Data, plan: &mut Plan) {
    for group in data.group_keys() {
        let members = data.group(&group);
        let recalling = members.iter().any(|name| {
            let op = &data.operators[name];
            !op.room.starts_with("dorm")
                && !op.workaholic
                && slot(plan, &op.room, op.index) == Some(name.as_str())
        });
        let resting = data.group_is_resting(&group) && !recalling;
        let mut changes: Vec<(&Op, String)> = vec![];
        for name in &members {
            let op = &data.operators[name];
            if !op.room.starts_with("dorm") {
                continue;
            }
            let actual = data.current_operator(&op.room, op.index);
            let mut desired = op.name.clone();
            if resting {
                let mut candidates = data.replacement_candidates(op);
                if let Some(index) =
                    actual.and_then(|op| candidates.iter().position(|name| *name == op.name))
                {
                    candidates[..=index].rotate_right(1);
                }
                if let Some(next) = candidates.into_iter().find(|name| {
                    let Some(cover) = data.operators.get(name) else {
                        return false;
                    };
                    let reserved = plan.iter().any(|(room, row)| {
                        row.iter().enumerate().any(|(index, n)| {
                            (room != &op.room || index as i32 != op.index) && name == n
                        })
                    }) || changes.iter().any(|(_, n)| n == name);
                    !data.excluded_candidates.contains(name)
                        && !reserved
                        && !data.busy_resting_names.contains(name)
                        && !cover.is_high()
                        && (actual.is_some_and(|a| a.name == *name)
                            || !super::is_dorm_replacement(data, name) && !working(cover))
                }) {
                    desired = next;
                }
            }
            changes.push((op, desired));
        }
        for (op, desired) in changes {
            let same = data
                .current_operator(&op.room, op.index)
                .is_some_and(|a| a.name == desired);
            if same && !plan.contains_key(&op.room) {
                continue;
            }
            set_slot(
                plan,
                &data.plan,
                &op.room,
                op.index,
                if same { "Current" } else { &desired },
            );
        }
    }
}

pub fn correction_plan(
    data: &mut Data,
    skip_dorm: bool,
    explicit_slots: &Set,
    pending: &[Task],
    current_task: Option<&Task>,
    meta: Option<&mut CorrectionMeta>,
) -> Plan {
    let track = meta.is_some();
    let mut local = CorrectionMeta::default();
    let meta = meta.unwrap_or(&mut local);
    *meta = CorrectionMeta::default();
    let ordinary = data.alpha
        && explicit_slots.is_empty()
        && data.backup_explicit_tasks.is_empty()
        && data.waiting_recovery_names.is_empty()
        && data.busy_resting_names.is_empty()
        && data.group_recovery_full_members.is_empty();
    let posts = Posts::read(data);
    if ordinary && let Some(until) = posts.settled_posts(track) {
        if track {
            meta.empty = true;
            meta.valid_until_micros = Some(bed_expiry(data, until));
        }
        return Plan::default();
    }
    if track && ordinary {
        meta.valid_until_micros = Some(i64::MAX);
    }
    let mut plan = posts.correct_rows();
    let train_busy = correct_workers(data, &mut plan, meta);
    let has_group_dorm = correct_groups(data, &mut plan);
    if skip_dorm {
        plan.retain(|room, names| {
            if room.starts_with("dorm") && names.iter().all(|n| n == "Free" || n == "Current") {
                meta.dorm_suppressed = true;
                return false;
            }
            true
        });
    }
    if train_busy {
        plan.shift_remove("train");
    }
    let required = active_group_recovery(data);
    prefer_resting_replacements(data, &mut plan, &required);
    if data.alpha {
        if !correct_alpha_dorms(data, &mut plan, has_group_dorm, explicit_slots) {
            meta.empty = true;
            meta.valid_until_micros = Some(i64::MIN);
            return Plan::default();
        }
        restore_departed(
            data,
            &mut plan,
            &required,
            explicit_slots,
            pending,
            current_task,
            meta,
        );
    } else {
        if has_group_dorm {
            correct_legacy_dorms(data, &mut plan)
        }
        remove_current_rows(&mut plan);
    }
    admit(data, plan, pending, current_task, meta)
}

/// Reserve 45 seconds per room before the next non-ignored task. An immediate
/// forced correction may run for the active shift-off, never a different one.
pub fn plan_correction(
    data: &mut Data,
    queue: &mut Queue,
    force: bool,
    current_task: Option<&Task>,
    skip_dorm: bool,
    options: &SchedulingOptions,
    mut meta: Option<&mut CorrectionMeta>,
) -> Option<Task> {
    if queue.iter().any(|t| t.backup_shift_active) {
        return None;
    }
    let plan = correction_plan(
        data,
        skip_dorm,
        &Set::default(),
        &queue.tasks,
        current_task,
        meta.as_deref_mut(),
    );
    if plan.is_empty() {
        return None;
    }
    let next = queue.find(Query {
        ignore_run_orders: !options.adjust_for_run_orders,
        ..Query::default()
    });
    let off = queue.find(Query {
        kind: Some(Kind::ShiftOff),
        ..Query::default()
    });
    if !force
        && next.is_some_and(|t| plan.len() as i64 * 45_000_000 > t.time_micros - data.now_micros)
        || off.is_some_and(|t| !force || current_task.is_none_or(|current| current.id != t.id))
    {
        if let Some(meta) = meta {
            meta.skipped = true;
        }
        return None;
    }
    if let Some(task) = queue.iter().find(|task| {
        task.kind == Kind::SelfCorrection
            && current_task.is_none_or(|current| current.id != task.id)
            && task.plan == plan
    }) {
        return Some(task.clone());
    }
    let task = Task {
        plan,
        derived_correction: true,
        correction_skip_dorm: skip_dorm,
        ..Task::new(Kind::SelfCorrection, data.now_micros)
    };
    queue.push(task.clone());
    Some(task)
}

fn ordinary_correction(task: &Task) -> bool {
    task.kind == Kind::SelfCorrection
        && task.derived_correction
        && task.metadata.is_empty()
        && !task.arrangement_started
        && !task.backup_shift_active
        && task.details.backup_explicit_slots.is_empty()
        && !task.product_shift_locked
        && !task.exhaust_support
        && !task.ordinary_coordination
        && !task.preferred_replacement_restore
        && task.details.dorm_recovery_restore.is_empty()
}

/// A saved recall has to restore unfinished recovery first. Changing its
/// destination invalidates both the saved backup intent and the derived beds.
pub fn prepare_correction_recovery(data: &mut Data, task: &mut Task, pending: &[Task]) -> bool {
    if !data.alpha || !ordinary_correction(task) {
        return false;
    }
    let required = active_group_recovery(data);
    let mut names = off_duty_full_recovery_members(data, &required);
    names.retain(|name| {
        let op = &data.operators[name];
        !data.busy_resting_names.contains(name)
            && slot(&task.plan, &op.room, op.index).is_some_and(|target| target != "Current")
    });
    if names.is_empty() {
        return false;
    }
    let previous = task.plan.clone();
    prefer_resting_replacements(data, &mut task.plan, &required);
    let others = pending_except(pending, Some(task));
    complete_departed_recovery(data, &mut task.plan, &names, &others, &Set::default());
    if task.plan.iter().eq(previous.iter()) {
        return false;
    }
    if task.details.backup_shift_intent.is_some()
        || task.details.backup_shift_conditions.is_some()
        || !task.details.group_shift_transitions.is_empty()
        || !task.details.dorm_fill_plan.is_empty()
    {
        task.details.backup_shift_intent = None;
        task.details.backup_shift_conditions = None;
        task.details.group_shift_transitions.clear();
        task.details.dorm_fill_plan.clear();
    }
    true
}

/// A fresh observation replaces only a derived, unstarted correction.
pub fn refresh_derived_correction(data: &mut Data, task: &mut Task, pending: &[Task]) -> bool {
    if !ordinary_correction(task)
        || task.details.backup_shift_intent.is_some()
        || task.details.backup_shift_conditions.is_some()
        || task.details.backup_refresh_rules.is_some()
        || !task.details.product_lock_names.is_empty()
        || !task.details.product_lock_slots.is_empty()
        || !task.coordination_request_names.is_empty()
        || task.strict_mood_limit
        || task.advance_support_swap
        || task.details.arrangement_retry_due_micros.is_some()
        || task.details.arrangement_retry_room.is_some()
        || task.details.arrangement_retry_count.is_some()
    {
        return false;
    }
    task.plan = correction_plan(
        data,
        task.correction_skip_dorm,
        &Set::default(),
        pending,
        Some(task),
        None,
    );
    if !task.details.group_shift_transitions.is_empty()
        || !task.details.dorm_fill_plan.is_empty()
        || task.details.preview_return_veto.is_some()
    {
        task.details.group_shift_transitions.clear();
        task.details.dorm_fill_plan.clear();
        task.details.preview_return_veto = None;
    }
    true
}
