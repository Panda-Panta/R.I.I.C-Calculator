//! Mower alpha schedule reconstruction. Correction tasks are projected before
//! recovery is timed. Admission and retained-task ownership always consult the
//! physical state, even when the projected occupants differ.
use super::{
    Data, Deadline, Dependency, EIGHT_MINUTES, Queue, Task,
    dorm_tasks::{
        Batches, Pending, after_pending, arrangement_resources, closes_auto_free, existing_targets,
        member_plan,
    },
    group_recovery_deadline, observed_recovery_deadline, recovery_mood_complete,
};
use crate::mower::{
    alpha::{alpha_position, alpha_rebalance_closing_dorms},
    backup::held_rest_groups,
    data::{
        arrangement_group_transitions, has_observed_full_mood, has_resting_mood,
        normalize_shared_arrangement, resting_binding_groups, shared_replacements,
    },
    ordinary::{
        plan_preferred_replacement_restore, replacement_dependency_names, replacement_reservations,
    },
    queue::{Kind, SchedulingOptions, merge_alpha_releases, try_admit_derived_tasks},
    rooms::project_arrangements,
};
use crate::{Map, Set};

#[derive(Default, Debug)]
pub(super) struct Workspace {
    history: History,
    fixed: super::fixed::FixedReturns,
    groups: Vec<RecoveryGroup>,
}

#[derive(Default)]
struct Locks {
    names: Set,
    slots: Set,
    groups: Set,
}

impl Locks {
    fn read(data: &Data, queue: &Queue) -> Self {
        let mut locks = Self::default();
        for task in queue.tasks.iter().filter(|t| t.product_shift_locked) {
            for name in &task.details.product_lock_names {
                locks.names.insert(name.clone());
                if let Some(op) = data.operators.get(name)
                    && !op.group.is_empty()
                {
                    locks.groups.insert(op.group.clone());
                }
            }
            locks
                .slots
                .extend(task.details.product_lock_slots.iter().cloned());
        }
        locks
    }
    fn empty(&self) -> bool {
        self.names.is_empty() && self.slots.is_empty() && self.groups.is_empty()
    }
}

fn prune_dorm_fills(data: &Data, queue: &mut Queue) -> bool {
    // A fill normally names just one bed. Consult only its targeted positions,
    // avoiding a fresh set of strings for every reserved and vacant position.
    let empty = Set::default();
    let vacant = |tasks: &[Task], room: &str, index: usize| {
        data.dorms.iter().any(|bed| {
            bed.position.1 == index
                && bed.position.0 == room
                && bed.name.is_empty()
                && data.effective_free_slot(bed, &empty, &empty)
        }) && data.current_operator(room, index).is_none()
            && !(room.starts_with("dorm")
                && tasks.iter().any(|task| {
                    task.kind != Kind::FillDorm
                        && task
                            .plan
                            .get(room)
                            .and_then(|row| row.get(index))
                            .is_some_and(|name| name != "Current")
                }))
    };
    let valid = |tasks: &[Task], task: &Task| {
        let plan = if task.details.dorm_fill_plan.is_empty() {
            &task.plan
        } else {
            &task.details.dorm_fill_plan
        };
        let mut targeted = false;
        for (room, row) in plan {
            for (index, name) in row.iter().enumerate() {
                if name != "Current" {
                    targeted = true;
                    if !vacant(tasks, room, index) {
                        return false;
                    }
                }
            }
        }
        targeted
    };
    let mut checked = false;
    // Only non-fill tasks reserve a bed here. Removing a stale fill cannot
    // change the result of any remaining check.
    for index in (0..queue.tasks.len()).rev() {
        let task = &queue.tasks[index];
        if task.kind == Kind::FillDorm
            && !task.product_shift_locked
            && task.details.dorm_recovery_restore.is_empty()
        {
            checked = true;
            if !valid(&queue.tasks, task) {
                queue.tasks.remove(index);
            }
        }
    }
    checked
}

/// Reading a previous deadline is only valid for the exact same dorm position
/// version. A stale later entry deliberately supersedes an earlier valid one.
#[derive(Default, Debug)]
struct History {
    observed: Vec<(usize, usize, i64)>,
    reusable: Vec<super::fixed::Rows>,
}

impl History {
    // Projection preserves operator registration order. An ordinal is valid
    // only within this planning call, so discard it before the next read.
    fn read(&mut self, data: &Data, queue: &mut Queue, fixed: bool) {
        self.observed.clear();
        self.reusable.clear();
        for task in queue
            .tasks
            .iter_mut()
            .filter(|t| t.kind == Kind::ShiftOn && !t.product_shift_locked)
        {
            if fixed {
                // These derived tasks are about to be discarded. Transfer
                // their maps intact, and look up a previous due time only
                // when a missing observation actually needs one.
                self.reusable.push(super::fixed::Rows {
                    plan: std::mem::take(&mut task.plan),
                    versions: std::mem::replace(
                        &mut task.recovery_position_versions,
                        Task::empty_versions(),
                    ),
                    time_micros: task.time_micros,
                });
                continue;
            }
            for (_, row) in task
                .plan
                .iter()
                .filter(|(room, _)| !room.starts_with("dorm"))
            {
                for name in row {
                    let Some((idx, _, op)) = data.operators.get_full(name) else {
                        continue;
                    };
                    if !op.current_room.is_empty() && !op.is_resting() {
                        continue;
                    }
                    let version = task
                        .recovery_position_versions
                        .get(name)
                        .copied()
                        .unwrap_or(op.dorm_position_version);
                    self.observed.push((idx, version, task.time_micros));
                }
            }
        }
    }
    fn due(&self, data: &Data, idx: usize) -> Option<i64> {
        if !self.reusable.is_empty() {
            return super::fixed::Rows::previous_due(&self.reusable, &data.operators[idx]);
        }
        let &(_, version, due) = self
            .observed
            .iter()
            .rev()
            .find(|&&(ordinal, _, _)| ordinal == idx)?;
        (version == data.operators[idx].dorm_position_version).then_some(due)
    }
}

/// Off-duty workers consult just the strictness and time of their group's
/// previous decision. Its ordered names are only needed by the resident pass.
#[derive(Clone, Copy, Default)]
struct ReturnStatus {
    strict: bool,
    time_micros: Option<i64>,
}

impl From<&Deadline> for ReturnStatus {
    fn from(deadline: &Deadline) -> Self {
        Self {
            strict: !deadline.required_names.is_empty() || deadline.time_micros.is_some(),
            time_micros: deadline.time_micros,
        }
    }
}

/// Until the planned arrangement is confirmed, only a group resting in both
/// states may carry newly observed recovery requirements back to live data.
struct View<'a> {
    actual: &'a mut Data,
    projected: Option<Box<Data>>,
    pending: Map<bool>,
    saved: Map<(Option<Vec<String>>, Option<i64>)>,
    deadlines: Map<ReturnStatus>,
    off_duty: bool,
}

impl<'a> View<'a> {
    fn new(actual: &'a mut Data, pending: &[Pending], known_off_duty: Option<bool>) -> Self {
        let (projected, pending) = if pending.is_empty() {
            (None, std::mem::take(&mut actual.pending_group_transitions))
        } else {
            let plans: Vec<_> = pending.iter().map(|task| &task.plan).collect();
            (
                Some(Box::new(project_arrangements(actual, &plans))),
                Map::default(),
            )
        };
        let off_duty = known_off_duty.unwrap_or_else(|| {
            projected
                .as_deref()
                .unwrap_or(actual)
                .operators
                .values()
                .any(|op| {
                    op.current_room.is_empty() && op.is_high() && !op.room.starts_with("dorm")
                })
        });
        Self {
            off_duty,
            actual,
            projected,
            pending,
            saved: Map::default(),
            deadlines: Map::default(),
        }
    }
    fn data(&self) -> &Data {
        self.projected.as_deref().unwrap_or(self.actual)
    }
    fn waiting_for_group(&self, name: &str) -> bool {
        self.actual.operators.get(name).is_some_and(|op| {
            op.independent_rest()
                && !resting_binding_groups(self.actual, op, &Map::default()).is_empty()
        })
    }
    fn deadline(&mut self, group: &str) -> Deadline {
        if self.projected.is_none() && !self.actual.group_is_resting(group) {
            self.saved.insert(
                group.to_owned(),
                (
                    self.actual.group_recovery_full_members.get(group).cloned(),
                    self.actual.group_recovery_return_micros.get(group).copied(),
                ),
            );
        }
        let deadline =
            group_recovery_deadline(self.projected.as_deref_mut().unwrap_or(self.actual), group);
        // Each resident group appears exactly once. Cache only if another
        // call from a worker who already left the dorm is possible.
        if self.off_duty {
            self.deadlines.insert(group.to_owned(), (&deadline).into());
        }
        deadline
    }
    fn off_duty_status(&mut self, group: &str) -> ReturnStatus {
        if group.is_empty() {
            return ReturnStatus::default();
        }
        self.deadlines
            .get(group)
            .copied()
            .unwrap_or_else(|| (&self.deadline(group)).into())
    }
    fn sync_group(&mut self, group: &str) {
        let Some(projected) = self.projected.as_ref() else {
            return;
        };
        if let Some(names) = projected.group_recovery_full_members.get(group)
            && projected.group_is_resting(group)
            && self.actual.group_is_resting(group)
        {
            self.actual
                .group_recovery_full_members
                .insert(group.to_owned(), names.clone());
            if let Some(&due) = projected.group_recovery_return_micros.get(group) {
                self.actual
                    .group_recovery_return_micros
                    .insert(group.to_owned(), due);
            }
        }
    }
    fn admit(
        &mut self,
        queue: &Queue,
        candidates: Vec<Task>,
        dependency: Dependency<'_>,
    ) -> anyhow::Result<Vec<Task>> {
        if self.pending.is_empty() {
            return try_admit_derived_tasks(self.actual, &queue.tasks, candidates, dependency);
        }
        std::mem::swap(
            &mut self.pending,
            &mut self.actual.pending_group_transitions,
        );
        let tasks = try_admit_derived_tasks(self.actual, &queue.tasks, candidates, dependency);
        std::mem::swap(
            &mut self.pending,
            &mut self.actual.pending_group_transitions,
        );
        tasks
    }
    fn finish(self) -> Option<Box<Data>> {
        if self.projected.is_none() {
            self.actual.pending_group_transitions = self.pending;
        }
        for (group, (members, due)) in self.saved {
            if let Some(names) = members {
                self.actual
                    .group_recovery_full_members
                    .insert(group.clone(), names);
            } else {
                self.actual.group_recovery_full_members.shift_remove(&group);
            }
            if let Some(t) = due {
                self.actual.group_recovery_return_micros.insert(group, t);
            } else {
                self.actual
                    .group_recovery_return_micros
                    .shift_remove(&group);
            }
        }
        self.projected
    }
}

#[derive(Default, Debug)]
struct RecoveryGroup {
    name: String,
    rank: u8,
    residents: Vec<(usize, Option<i64>)>,
}
impl RecoveryGroup {
    fn reset(&mut self, group: &String) {
        self.name.clone_from(group);
        self.rank = 0;
        self.residents.clear();
    }
    fn visit(&mut self, data: &Data, idx: usize, time: Option<i64>) {
        let op = &data.operators[idx];
        if !op.is_high() {
            return;
        }
        let rank = if op.resting_priority == "high" {
            3
        } else if op.resting_priority != "standby" {
            2
        } else if !op.group.is_empty() && data.can_standby(op) {
            0
        } else {
            1
        };
        if rank > self.rank {
            self.rank = rank;
            self.residents.clear();
        }
        if rank == self.rank {
            self.residents.push((idx, time));
        }
    }
    fn normal_time(&self, data: &Data, history: &History) -> Option<i64> {
        self.residents
            .iter()
            .filter_map(|(_, t)| *t)
            .min()
            .or_else(|| {
                self.residents
                    .iter()
                    .filter_map(|&(idx, _)| history.due(data, idx))
                    .min()
                    .map(|due| due + EIGHT_MINUTES)
            })
    }
}

/// Dorm capacity is small. Store operator ordinals in reusable encounter-order
/// groups, and materialize names only for plans requiring projection.
fn build_batches(
    view: &mut View<'_>,
    held: &Set,
    locks: &Locks,
    work: &mut Workspace,
    fixed: bool,
) -> Batches {
    let groups = &mut work.groups;
    let history = &work.history;
    let mut count = 0;
    let mut batches = Batches::default();
    let empty = Set::default();
    let data = view.data();
    let regular = data.dorms.iter().map(|bed| (bed, false));
    let group_dorms = data.group_dorms.iter().map(|bed| (bed, true));
    for (bed, group_dorm) in regular.chain(group_dorms) {
        if bed.name.is_empty() {
            continue;
        }
        let Some((idx, _, op)) = data.operators.get_full(&bed.name) else {
            continue;
        };
        if !group_dorm && !data.effective_free_slot(bed, &empty, &empty)
            || locks.names.contains(&op.name)
            || locks.groups.contains(&op.group)
            || (!locks.slots.is_empty()
                && locks
                    .slots
                    .contains(&alpha_position(&bed.position.0, bed.position.1)))
        {
            continue;
        }
        let eligible = op.group.is_empty()
            || data.is_group_shift_anchor(op)
            || op.is_high()
                && !op.workaholic
                && !op.room.starts_with("dorm")
                && data
                    .group_recovery_full_members
                    .get(&op.group)
                    .is_some_and(|names| names.contains(&op.name));
        if eligible
            && (op.has_normal_shift() || op.independent_rest())
            && (fixed || !view.waiting_for_group(&op.name))
        {
            // A low-priority resident also reserves its group's encounter order.
            let index = groups[..count]
                .iter()
                .position(|entry| entry.name == op.group)
                .unwrap_or_else(|| {
                    if count == groups.len() {
                        groups.push(RecoveryGroup::default());
                    }
                    groups[count].reset(&op.group);
                    count += 1;
                    count - 1
                });
            groups[index].visit(data, idx, bed.time_micros);
        }
        if data.free_room
            && !group_dorm
            && !op.rest_mood_limit
            && !data.skip_idle_dorm_release(&op.name)
        {
            let due = if has_observed_full_mood(Some(op)) {
                Some(data.now_micros)
            } else {
                bed.time_micros
            };
            if let Some(due) = due {
                batches.release(due, &op.name);
            }
        }
    }
    for entry in &groups[..count] {
        let group = &entry.name;
        if held.contains(group) {
            continue;
        }
        if group.is_empty() {
            let data = view.data();
            for &(idx, time) in &entry.residents {
                let op = &data.operators[idx];
                let full = op.rest_in_full;
                let due = time.or_else(|| {
                    history
                        .due(data, idx)
                        .map(|t| if full { t } else { t + EIGHT_MINUTES })
                });
                if let Some(t) = due {
                    if fixed {
                        work.fixed.add(idx, t, full);
                    } else {
                        batches.shift(t, [op.name.clone()], full);
                    }
                }
            }
            continue;
        }
        let recovery = view.deadline(group);
        let mut due = recovery.time_micros;
        let data = view.data();
        for name in &recovery.required_names {
            let Some((idx, _, op)) = data.operators.get_full(name) else {
                continue;
            };
            let Some(old) = history.due(data, idx) else {
                continue;
            };
            if old > due.unwrap_or(i64::MIN)
                && !recovery_mood_complete(data, Some(op))
                && observed_recovery_deadline(data, op).is_none()
            {
                due = Some(old);
            }
        }
        view.sync_group(group);
        let full = due.is_some();
        if !full && entry.rank > 0 {
            due = entry.normal_time(view.data(), history);
        }
        if let Some(t) = due {
            if fixed {
                if let Some(&(idx, _)) = entry.residents.first() {
                    work.fixed.add(idx, t, full);
                }
            } else {
                batches.shift(
                    t,
                    entry
                        .residents
                        .iter()
                        .map(|&(idx, _)| view.data().operators[idx].name.clone()),
                    full,
                );
            }
        }
    }
    batches
}

fn off_duty_returns(
    view: &mut View<'_>,
    queue: &mut Queue,
    pending: &[Pending],
    held: &Set,
    locks: &Locks,
    dependency: Dependency<'_>,
    first_generated: usize,
) -> anyhow::Result<()> {
    if !view.off_duty {
        return Ok(());
    }
    let generated = first_generated..queue.tasks.len();
    let mut returning = Set::default();
    let now = view.data().now_micros;
    let multi = view.data().has_multi_group();
    for ordinal in 0..view.data().operators.len() {
        let data = view.data();
        let op = &data.operators[ordinal];
        if !op.current_room.is_empty()
            || !op.is_high()
            || op.room.starts_with("dorm")
            || (!op.group.is_empty() && data.can_standby(op))
            || (!op.has_normal_shift()
                && (!op.independent_rest()
                    || !resting_binding_groups(data, op, &Map::default()).is_empty()))
            || view.waiting_for_group(&op.name)
        {
            continue;
        }
        let group = op.group.clone();
        let recovery = view.off_duty_status(&group);
        let strict = recovery.strict;
        let data = view.data();
        let op = &data.operators[ordinal];
        let observed = has_observed_full_mood(Some(op));
        let recovered_group = !group.is_empty()
            && data.group_rest_in_full_on_mood_gap
            && data.group_is_resting(&group)
            && observed
            && !op.mood_is_prediction;
        let independent = op.independent_rest()
            && has_resting_mood(Some(op), now)
            && op.current_mood(now) >= op.upper_limit;
        if !recovered_group
            && !data.rest_mood_complete(&op.name)
            && !independent
            && !(strict && observed)
        {
            continue;
        }
        if !group.is_empty() {
            view.sync_group(&group);
        }
        if strict && recovery.time_micros.is_none() {
            continue;
        }
        if held.contains(&group) || locks.groups.contains(&group) {
            continue;
        }
        let data = view.data();
        let members = if group.is_empty() {
            vec![data.operators[ordinal].name.clone()]
        } else {
            let mut names = data.shift_group_members(&group);
            if multi {
                names.retain(|name| !data.operators[name].independent_rest());
            }
            names
        };
        if members.iter().any(|n| {
            returning.contains(n)
                || locks.names.contains(n)
                || data.busy_resting_names.contains(n)
                || queue.tasks[generated.clone()]
                    .iter()
                    .any(|task| task.plan.values().any(|row| row.contains(n)))
        }) {
            continue;
        }
        if !strict
            && !members.iter().all(|name| {
                let worker = &data.operators[name];
                !worker.has_normal_shift()
                    || (!worker.shift_group.is_empty() && worker.shift_group != group)
                    || worker.room.starts_with("dorm")
                    || worker.workaholic
                    || (!worker.group.is_empty() && data.can_standby(worker))
                    || worker.current_room.is_empty()
                        && (data.can_standby(worker)
                            || has_resting_mood(Some(worker), now)
                                && worker.current_mood(now) >= worker.upper_limit)
            })
        {
            continue;
        }
        let mut plan = member_plan(data, &members);
        let transitions = arrangement_group_transitions(data, &plan);
        if !normalize_shared_arrangement(data, &mut plan, &transitions, &Set::default()) {
            continue;
        }
        let participants: Set = members
            .into_iter()
            .filter(|name| plan.values().any(|row| row.contains(name)))
            .collect();
        let recalled = if closes_auto_free(data, &plan) {
            alpha_rebalance_closing_dorms(
                &mut project_arrangements(data, &[]),
                &mut plan,
                &participants,
            )
        } else {
            participants.clone()
        };
        if recalled
            .iter()
            .any(|name| locks.names.contains(name) || data.busy_resting_names.contains(name))
            || !locks.slots.is_empty()
                && !arrangement_resources(&plan).slots.is_disjoint(&locks.slots)
        {
            continue;
        }
        let due = recovery
            .time_micros
            .unwrap_or(now)
            .max(after_pending(&plan, pending));
        let task = Task {
            plan,
            ..Task::new(Kind::ShiftOn, due)
        };
        let admitted = view.admit(queue, vec![task], dependency)?;
        queue.tasks.extend(admitted);
        returning.extend(participants);
        returning.extend(recalled);
    }
    Ok(())
}

fn has_preferred_restore_candidate<'a>(
    data: &Data,
    owners: impl Iterator<Item = &'a super::Op>,
) -> bool {
    let busy = &data.busy_resting_names;
    let protected = |name: &str| {
        busy.contains(name)
            || data.excluded_candidates.contains(name)
            || data.reserved_product_replacements.contains(name)
    };
    for owner in owners {
        if !owner.is_high()
            || (!owner.multi_group() && owner.replacement.len() <= 1)
            || (!owner.current_room.is_empty() && !owner.is_resting())
            || owner.room.starts_with("dorm")
            || busy.contains(&owner.name)
        {
            continue;
        }
        let Some(current) = data.current_operator(&owner.room, owner.index) else {
            continue;
        };
        if protected(&current.name) {
            continue;
        }
        let shared;
        let ordered = if owner.multi_group() {
            shared =
                shared_replacements(owner, &resting_binding_groups(data, owner, &Map::default()));
            &shared
        } else {
            &owner.replacement
        };
        let Some(idx) = ordered.iter().position(|name| name == &current.name) else {
            continue;
        };
        if ordered[..idx].iter().any(|name| {
            !protected(name)
                && data
                    .operators
                    .get(name)
                    .is_some_and(|op| op.current_room.is_empty() || op.is_resting())
        }) {
            return true;
        }
    }
    false
}

/// A due coordination intent keeps its cover until the physical handoff.
fn restore_preferred(actual: &Data, data: &Data, queue: &mut Queue, locks: &Locks) {
    let mut reserved = replacement_reservations(actual, &queue.tasks, &[]);
    let names = &mut reserved.reserved_names;
    let slots = &mut reserved.reserved_slots;
    names.extend(locks.names.iter().cloned());
    slots.extend(locks.slots.iter().cloned());
    for task in &queue.tasks {
        if task.time_micros > data.now_micros
            || matches!(task.kind, Kind::ShiftOn | Kind::ReleaseDorm)
        {
            continue;
        }
        let resources = arrangement_resources(&task.plan);
        names.extend(resources.names);
        slots.extend(resources.slots);
        if task.kind == Kind::ExhaustOff {
            names.extend(replacement_dependency_names(data, task.metadata.split(',')));
        }
    }
    let plan = plan_preferred_replacement_restore(actual, names, slots);
    if !plan.is_empty() {
        queue.tasks.push(Task {
            plan,
            exhaust_support: true,
            preferred_replacement_restore: true,
            ..Task::new(Kind::SelfCorrection, data.now_micros)
        });
    }
}

fn merge_returns(actual: &Data, data: &Data, queue: &mut Queue) {
    if queue
        .tasks
        .iter()
        .any(|t| t.kind == Kind::ReleaseDorm && !t.retains_execution())
    {
        let options = SchedulingOptions {
            adjust_for_run_orders: actual.adjust_for_run_orders,
            ..SchedulingOptions::default()
        };
        let mut retained = vec![];
        if queue.tasks.iter().any(Task::retains_execution) {
            let tasks = std::mem::take(&mut queue.tasks);
            queue.tasks.reserve(tasks.len());
            for t in tasks {
                if t.retains_execution() {
                    retained.push(t);
                } else {
                    queue.tasks.push(t);
                }
            }
        }
        merge_alpha_releases(&mut queue.tasks, data.merge_interval_minutes, &options);
        queue.tasks.extend(retained);
    } else {
        // A single stable ordering puts inert/retained tasks last in their
        // original sequence, including ties in ideal run-order mode.
        let ideal = !actual.adjust_for_run_orders;
        let key = |task: &Task| {
            if task.retains_execution() {
                (true, 0, false)
            } else {
                (false, task.time_micros, ideal && task.is_run_order())
            }
        };
        if !queue.tasks.is_sorted_by_key(key) {
            queue.tasks.sort_by_key(key);
        }
    }
    for task in &mut queue.tasks {
        if task.kind != Kind::ShiftOn || task.retains_execution() || task.product_shift_locked {
            continue;
        }
        let expected = || {
            task.plan
                .values()
                .flatten()
                .filter_map(|name| data.operators.get(name))
        };
        if task
            .recovery_position_versions
            .iter()
            .map(|(id, v)| (id, *v))
            .eq(expected().map(|op| (&op.name, op.dorm_position_version)))
        {
            continue;
        }
        // A recycled plan may have stale values or changed key order.
        // Refresh only the affected map and keep its storage where possible.
        let versions = std::sync::Arc::make_mut(&mut task.recovery_position_versions);
        if versions.keys().eq(expected().map(|op| &op.name)) {
            for (slot, op) in versions.values_mut().zip(expected()) {
                *slot = op.dorm_position_version;
            }
        } else {
            versions.clear();
            for name in task.plan.values().flatten() {
                if let Some(op) = data.operators.get(name) {
                    versions.insert(name.clone(), op.dorm_position_version);
                }
            }
        }
    }
}

pub(super) fn plan_alpha_metadata(
    actual: &mut Data,
    queue: &mut Queue,
    limited: Vec<Task>,
    dependency: Dependency<'_>,
) -> anyhow::Result<()> {
    let has_limits = !limited.is_empty();
    if !has_limits && actual.alpha_meta_cache.reuse(actual, queue) {
        return Ok(());
    }
    // A failed admission must not leave a previous decision reusable.
    actual.alpha_meta_cache.invalidate();
    // An arrangement in progress keeps its unexecuted ordinary queue intact.
    if queue.tasks.iter().any(|task| {
        task.execution_failure.is_none()
            && (task.backup_shift_active || !task.details.group_shift_expected.is_empty())
    }) {
        queue.tasks.retain(|t| !t.strict_mood_limit);
        queue.tasks.extend(limited);
        return Ok(());
    }
    for group in &actual.group_mood_gap_exclusions {
        actual.group_recovery_full_members.shift_remove(group);
        actual.group_recovery_return_micros.shift_remove(group);
    }
    actual.refresh_idle_dorm_search("", None);
    let locks = Locks::read(actual, queue);
    let existing = existing_targets(actual, &queue.tasks);
    let mut work = actual.alpha_meta_cache.workspace.take().unwrap_or_default();
    let fixed = work.fixed.prepare(actual, queue);
    work.history.read(actual, queue, fixed);
    queue.remove_derived(true);
    let checkable = prune_dorm_fills(actual, queue);
    let mut pending: Vec<_> = queue
        .tasks
        .iter()
        .filter(|t| {
            matches!(t.kind, Kind::SelfCorrection | Kind::ReOrder)
                && t.execution_failure.is_none()
                && !t.product_shift_locked
                && !t.plan.is_empty()
        })
        .map(|t| Pending {
            plan: t.plan.clone(),
            time: t.time_micros,
        })
        .collect();
    pending.sort_by_key(|t| t.time);
    let mut view = View::new(actual, &pending, fixed.then_some(work.fixed.off_duty));
    let held = if view.data().backup_group_tasks.is_empty() {
        Set::default()
    } else {
        held_rest_groups(view.data(), false)
    };
    let batches = build_batches(&mut view, &held, &locks, &mut work, fixed);
    let first_generated = queue.tasks.len();
    let admission = (|| {
        if fixed {
            work.fixed
                .emit(view.data(), queue, &mut work.history.reusable);
        } else {
            let generated = batches.generate(view.data(), &existing, &pending);
            let generated = view.admit(queue, generated, dependency)?;
            queue.tasks.extend(generated);
        }
        off_duty_returns(
            &mut view,
            queue,
            &pending,
            &held,
            &locks,
            dependency,
            first_generated,
        )
    })();
    // Restore the group's pending transitions and temporary estimates even
    // when a dependency proof fails partway through admission.
    let projected = view.finish();
    if let Err(error) = admission {
        actual.alpha_meta_cache.workspace = Some(work);
        return Err(error);
    }
    let restore = if fixed {
        has_preferred_restore_candidate(
            actual,
            work.fixed
                .preferred
                .iter()
                .map(|&idx| &actual.operators[idx]),
        )
    } else {
        has_preferred_restore_candidate(actual, actual.operators.values())
    };
    actual.alpha_meta_cache.workspace = Some(work);
    let data = projected.as_deref().unwrap_or(actual);
    if restore {
        restore_preferred(actual, data, queue, &locks);
    }
    if has_limits {
        let admitted = try_admit_derived_tasks(actual, &queue.tasks, limited, dependency)?;
        queue.tasks.extend(admitted);
    }
    merge_returns(actual, data, queue);
    if !has_limits
        && projected.is_none()
        && !restore
        && !checkable
        && locks.empty()
        && actual.group_mood_gap_exclusions.is_empty()
        && actual.waiting_recovery_names.is_empty()
        && actual.busy_resting_names.is_empty()
        && actual.backup_group_tasks.is_empty()
        && actual.dorm_mood_estimates.is_empty()
        && actual.reserved_product_replacements.is_empty()
    {
        let mut cache = std::mem::take(&mut actual.alpha_meta_cache);
        cache.capture(actual, queue);
        actual.alpha_meta_cache = cache;
    }
    Ok(())
}
