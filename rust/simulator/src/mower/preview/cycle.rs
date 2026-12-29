//! Replay an entire shift on an isolated roster. Each pass includes current
//! backup selection, bed admission, shared-group normalization, then the next
//! ordinary shift, correction or fill. Only a stable result reaches the caller.
use super::*;
use alpha::{Reservations, alpha_position};
use data::{arrangement_group_transitions, commit_group_shifts, normalize_shared_arrangement};
use journal::Journal;
use ordinary::RestingOptions;
use rustc_hash::FxHashSet;
use std::collections::HashMap;
use transition::{Model, prepare_backup};

pub(super) type Proofs = HashMap<u64, Plan>;

fn blocks_cycle(data: &Data, task: &Task, queue: &Queue, options: &RestingOptions) -> bool {
    if task.product_shift_locked {
        return true;
    }
    let opts = &options.priority_scheduling;
    let end = data.now_micros
        + crate::micros((2.0 * opts.configured_delay_minutes.unwrap_or(3.)).max(10.) / 60.);
    queue.iter().any(|t| {
        (opts.adjust_for_run_orders && t.kind == Kind::RunOrder
            || opts.enable_mastery && t.kind == Kind::SwapSupport)
            && t.time_micros <= end
            || t.id != task.id
                && (t.kind == Kind::Fiammetta && t.time_micros <= data.now_micros
                    || t.backup_shift_active
                    || t.product_shift_locked)
    })
}

fn coordination_requests(data: &Data, task: &Task, coalesced: &[Task]) -> Set {
    let all = std::iter::once(task).chain(coalesced);
    if !all
        .clone()
        .any(|t| t.ordinary_coordination && !t.coordination_request_names.is_empty())
    {
        return Set::default();
    }
    let key = |name: &str| match data.operators.get(name).filter(|op| !op.group.is_empty()) {
        Some(op) => format!("group:{}", op.group),
        None => format!("operator:{name}"),
    };
    let mut required = Set::default();
    for source in all
        .clone()
        .filter(|t| !t.ordinary_coordination && matches!(t.kind, Kind::ShiftOff | Kind::ExhaustOff))
    {
        for (room, row) in &source.plan {
            if !room.starts_with("dorm") {
                continue;
            }
            for name in row {
                if data.operators.get(name).is_some_and(|op| !op.is_resting()) {
                    required.insert(key(name));
                }
            }
        }
    }
    all.filter(|t| t.ordinary_coordination)
        .flat_map(|t| &t.coordination_request_names)
        .filter(|n| !required.contains(&key(n)))
        .cloned()
        .collect()
}

fn step_for(kind: Kind, plan: Plan, explicit: &Set, fill: Plan, requests: &Set) -> Task {
    let mut task = Task {
        plan,
        ordinary_coordination: !requests.is_empty(),
        coordination_request_names: requests.iter().cloned().collect(),
        ..Task::new(kind, 0)
    };
    if !explicit.is_empty() {
        task.details.backup_explicit_slots.clone_from(explicit);
    }
    if !fill.is_empty() {
        task.details.dorm_fill_plan = fill;
    }
    task
}

fn reserve(sim: &Data, pending: &[Task], options: &RestingOptions) -> Reservations {
    // Ordinary unstarted returns will be re-derived in this very pass.
    let keep = |t: &Task| {
        t.kind != Kind::ShiftOn
            || t.retains_execution()
            || t.backup_shift_active
            || t.product_shift_locked
            || !t.details.dorm_recovery_restore.is_empty()
            || !t.details.group_shift_expected.is_empty()
    };
    let pending = matching_tasks(pending, keep);
    if pending.is_empty() && options.reserved_names.is_empty() && options.reserved_slots.is_empty()
    {
        return Reservations::default();
    }
    let mut reservations = alpha::dorm_task_reservations(sim, &pending);
    reservations
        .names
        .extend(options.reserved_names.iter().cloned());
    reservations
        .slots
        .extend(options.reserved_slots.iter().cloned());
    reservations
}

fn add_returning_groups(data: &Data, transitions: &Map<bool>, groups: &mut Set) {
    for (group, &resting) in transitions {
        if !resting && data.group_is_resting(group) {
            groups.insert(group.clone());
        }
    }
}

fn note_returns(
    data: &Data,
    plan: &Plan,
    initial: bool,
    explicit: &Set,
    coalesced: &[Task],
    opts: &mut RestingOptions,
    direct: Option<Map<bool>>,
) -> Map<bool> {
    let mut limited;
    let returns = if initial {
        limited = overlay::explicit_plan(plan, explicit);
        for other in coalesced.iter().filter(|t| !t.initial_staffing) {
            merge_shift_transition(&mut limited, &other.plan, data);
        }
        &limited
    } else {
        plan
    };
    for (room, row) in returns {
        if room.starts_with("dorm") {
            continue;
        }
        for name in row {
            if data
                .operators
                .get(name)
                .is_some_and(|op| op.current_room.is_empty() || op.is_resting())
            {
                opts.returning.insert(name.clone());
            }
        }
    }
    let transitions = direct.unwrap_or_else(|| arrangement_group_transitions(data, plan));
    if initial {
        let returning = arrangement_group_transitions(data, returns);
        add_returning_groups(data, &returning, &mut opts.returning_groups);
    } else {
        add_returning_groups(data, &transitions, &mut opts.returning_groups);
    }
    transitions
}

#[derive(Default)]
struct Vacancies {
    unresolved: Set,
    ordinary: Set,
}
impl Vacancies {
    fn observe(&mut self, step: &Task) {
        for (room, row) in &step.plan {
            for (i, n) in row.iter().enumerate() {
                if n == "Current" {
                    continue;
                }
                if n == "Free" {
                    let slot = alpha_position(room, i);
                    self.unresolved.insert(slot.clone());
                    if at(&step.details.dorm_fill_plan, room, i) == Some("Free") {
                        self.ordinary.insert(slot);
                    } else {
                        self.ordinary.shift_remove(&slot);
                    }
                } else if !self.unresolved.is_empty() {
                    let slot = alpha_position(room, i);
                    self.unresolved.shift_remove(&slot);
                    self.ordinary.shift_remove(&slot);
                }
            }
        }
    }

    fn prune(&self, plan: &mut Plan) {
        if self.unresolved.is_empty() {
            return;
        }
        plan.retain(|room, row| {
            for (i, n) in row.iter_mut().enumerate() {
                if n == "Free" && self.unresolved.contains(&alpha_position(room, i)) {
                    *n = "Current".into();
                }
            }
            row.iter().any(|n| n != "Current")
        });
    }
}

#[derive(PartialEq, Eq, Hash)]
struct StateKey<'a> {
    conditions: Vec<bool>,
    explicit: Vec<String>,
    unresolved: Vec<String>,
    positions: Vec<(Cow<'a, str>, Cow<'a, str>, i32)>,
}
fn state_key<'a>(
    sim: &Data,
    base: Option<&'a Data>,
    conditions: &[bool],
    explicit: &Set,
    vacancies: &Vacancies,
    affected: Option<&projection::Affected>,
) -> StateKey<'a> {
    fn sorted(set: &Set) -> Vec<String> {
        let mut v: Vec<_> = set.iter().cloned().collect();
        v.sort_unstable();
        v
    }
    // A private replay cannot change the layout. Borrow its identifiers from
    // the live roster while the projected positions keep changing each pass.
    let mut positions = Vec::new();
    projection::Affected::visit(affected, sim, |op| {
        let original = base.and_then(|d| d.operators.get_key_value(&op.name));
        if original.is_some_and(|(_, old)| {
            old.current_room == op.current_room && old.current_index == op.current_index
        }) {
            return;
        }
        let name = match original {
            Some((key, _)) => Cow::Borrowed(key.as_str()),
            None => Cow::Owned(op.name.clone()),
        };
        let room = if op.current_room.is_empty() {
            Cow::Borrowed("")
        } else if let Some((key, _)) = base.and_then(|d| d.plan.get_key_value(&op.current_room)) {
            Cow::Borrowed(key.as_str())
        } else {
            Cow::Owned(op.current_room.clone())
        };
        positions.push((name, room, op.current_index));
    });
    StateKey {
        conditions: conditions.to_vec(),
        explicit: sorted(explicit),
        unresolved: sorted(&vacancies.unresolved),
        positions,
    }
}

fn suppress(data: &Data, plan: &mut Plan, pending: &[Task], proofs: &Proofs, simple: bool) {
    if plan.is_empty() {
        return;
    }
    if !simple && !pending.is_empty() {
        meta::suppress_retained_arrangements(data, plan, pending, proofs)
    } else {
        plan.retain(|_, row| row.iter().any(|n| n != "Current"));
    }
}

fn continuation(
    sim: &mut Data,
    pending: &[Task],
    explicit: &Set,
    options: &mut RestingOptions,
    proofs: &Proofs,
    simple: bool,
    vacancies: &Vacancies,
) -> Result<Option<Task>> {
    let mut local = Queue {
        tasks: pending.to_vec(),
    };
    options.dorm_replacements = Some(ordinary::dorm_replacements(sim));
    options.mastery_busy.clone_from(&sim.busy_resting_names);
    let mut rest = ordinary::resting(sim, &mut local, options)?;
    // Metadata can remove earlier tasks. The original length, not the set
    // difference, is the boundary for new coordination requests.
    let requests = local
        .iter()
        .skip(pending.len())
        .filter(|t| t.kind == Kind::ShiftOff && t.ordinary_coordination)
        .flat_map(|t| t.coordination_request_names.iter().cloned())
        .collect();
    if let Some(reorder) = ordinary::try_reorder(sim, &rest) {
        merge_plan_overlay(&mut rest, &reorder, sim);
    }
    let mut next = strip_current(rest);
    let mut fill = Plan::default();
    if next.is_empty() {
        next = correction::correction_plan(sim, false, explicit, pending, None, None);
        for (room, row) in &mut next {
            for (i, n) in row.iter_mut().enumerate() {
                if sim
                    .current_operator(room, i)
                    .is_some_and(|op| op.name == *n)
                {
                    *n = "Current".into();
                }
            }
        }
        next = strip_current(next);
    }
    if next.is_empty() {
        fill = alpha::alpha_fill_plan(sim, pending);
        next.clone_from(&fill);
    }
    vacancies.prune(&mut next);
    if !pending.is_empty() {
        suppress(sim, &mut next, pending, proofs, simple);
    }
    Ok((!next.is_empty()).then(|| step_for(Kind::ShiftOff, next, explicit, fill, &requests)))
}

fn fill_changes(plan: &Plan, sim: &Data, vacancies: &Vacancies) -> Plan {
    plan.iter()
        .filter(|(room, _)| room.starts_with("dorm"))
        .map(|(room, row)| {
            let changes = row
                .iter()
                .enumerate()
                .map(|(i, name)| {
                    if sim
                        .operators
                        .get(name)
                        .is_some_and(|op| op.temporary_dorm_fill)
                        || !vacancies.ordinary.is_empty()
                            && vacancies.ordinary.contains(&alpha_position(room, i))
                    {
                        name.clone()
                    } else {
                        "Current".into()
                    }
                })
                .collect();
            (room.clone(), changes)
        })
        .collect()
}

fn publish_fallbacks(data: &mut Data, sim: &Data, plan: &Plan, mut journal: Option<&mut Journal>) {
    for (room, row) in plan {
        if !room.starts_with("dorm") {
            continue;
        }
        for name in row {
            let (Some(op), Some(next)) = (data.operators.get_mut(name), sim.operators.get(name))
            else {
                continue;
            };
            if let Some(j) = journal.as_deref_mut() {
                j.set_fallback(op, &next.dorm_mood_fallback)
            } else {
                op.dorm_mood_fallback.clone_from(&next.dorm_mood_fallback);
            }
        }
    }
}

pub(super) fn prepare_cycle(
    data: &mut Data,
    task: &mut Task,
    queue: &mut Queue,
    model: &mut Model<'_>,
    options: &mut RestingOptions,
    proofs: &Proofs,
    mut journal: Option<&mut Journal>,
) -> Result<()> {
    if task.details.preview_return_veto.is_some() {
        task.details.preview_return_veto = None;
    }
    if task.backup_shift_active || task.arrangement_started {
        return Ok(());
    }
    if task.exhaust_support || blocks_cycle(data, task, queue, options) {
        let pending = matching_tasks(&queue.tasks, |t| t.id != task.id);
        prepare_backup(data, task, model, &pending)?;
        if !task.exhaust_support && !data.dorm_isolation.is_empty() {
            let pending = matching_tasks(&pending, |t| t.kind != Kind::ShiftOn);
            let mut reserved = alpha::dorm_task_reservations(data, &pending);
            reserved
                .slots
                .extend(task.details.backup_explicit_slots.iter().cloned());
            task.plan =
                alpha::plan_dorm_isolation(data, &task.plan, &reserved.slots, &reserved.names);
        }
        return Ok(());
    }
    let overlay::Batch {
        intent,
        mut explicit,
        coalesced,
        mut pending,
    } = overlay::coalesce_due(data, task, queue);
    let private = journal.as_ref().is_some_and(|j| j.simple);
    let simple = private
        && proofs.is_empty()
        && !pending.iter().any(|t| {
            t.retains_execution()
                || !t.details.urgent_recovery_reserved_names.is_empty()
                || !t.details.urgent_recovery_reserved_slots.is_empty()
        });
    let exhaust = if !model.backup.noop
        && pending.iter().any(|t| {
            t.kind == Kind::ExhaustOff
                && t.details.backup_group_request.is_none()
                && !t.retains_execution()
                && t.plan.is_empty()
        }) {
        let rooms = model.backup.exhaust_room_context(model.w, data)?;
        correction::exhaust_task_signatures(data, &pending, &rooms)
    } else {
        Default::default()
    };
    let mut sim = projection::Projection::for_cycle(data, private);
    let mut affected = projection::Affected::new(data, simple);
    let mut requests = coordination_requests(data, task, &coalesced);
    let mut step = step_for(
        task.kind,
        intent,
        &explicit,
        task.details.dorm_fill_plan.clone(),
        &requests,
    );
    let original_intent = private && coalesced.is_empty();
    let first_transitions = if original_intent {
        task.details.group_shift_transitions.clone()
    } else {
        arrangement_group_transitions(data, &step.plan)
    };
    if !first_transitions.is_empty() {
        step.details.group_shift_transitions = first_transitions;
    }
    // Without a backup switch or a merge the source task keeps the first
    // intent until the final plan is accepted. A veto leaves it untouched.
    let mut saved_intent = None;
    let mut vacancies = Vacancies::default();
    let mut seen = FxHashSet::default();
    let mut initial = task.initial_staffing;
    options.returning.clear();
    options.returning_groups.clear();
    for pass in 0..MAX_PASSES {
        prepare_backup(&sim, &mut step, model, &pending)?;
        if pass == 0 && !original_intent {
            saved_intent = step
                .details
                .backup_shift_intent
                .take()
                .or_else(|| Some(step.plan.clone()));
            if step.details.preview_return_veto.is_some() {
                task.details.preview_return_veto = step.details.preview_return_veto.take();
            }
        }
        let conditions = if let Some(conditions) = &step.details.backup_shift_conditions {
            conditions.clone()
        } else {
            sim.plan_conditions.clone()
        };
        let group = step.details.backup_group.as_deref();
        let changed = !model.unchanged(&sim, &conditions, group);
        let compare_layout = changed
            || !step.details.group_shift_transitions.is_empty()
                && (sim.dorms.iter().any(|b| b.auto_free) || sim.has_multi_group());
        let previous_layout = compare_layout.then(|| projection::dorm_layout(&sim));
        if changed {
            sim = model
                .backup
                .swap(model.w, sim.into_data(), &conditions, group)?
                .into();
        }
        if !exhaust.is_empty() && (changed || model.backup.count > 0) {
            let rooms = model.backup.exhaust_room_context(model.w, &sim)?;
            correction::invalidate_exhaust_tasks(&sim, pending.to_mut(), &exhaust, &rooms);
        }
        if !initial {
            add_returning_groups(
                &sim,
                &step.details.group_shift_transitions,
                &mut options.returning_groups,
            );
        }
        if private {
            // The live roster has already initialized every group. This
            // projection has fixed bindings and cannot switch backup owners.
            data::commit_fixed_group_shifts(&mut sim, &step.details.group_shift_transitions);
        } else {
            commit_group_shifts(&mut sim, &step.details.group_shift_transitions);
        }
        explicit.extend(step.details.backup_explicit_slots.iter().cloned());
        let mut reserved = reserve(&sim, &pending, options);
        if explicit
            .iter()
            .any(|slot| !slot.is_empty() && !slot.starts_with("dorm") && !slot.starts_with('\0'))
        {
            step.plan =
                departure::complete_backup_departure(&sim, &step.plan, &explicit, &reserved.slots)?;
        }
        reserved.slots.extend(explicit.iter().cloned());
        let layout_changed =
            previous_layout.is_some_and(|previous| previous != projection::dorm_layout(&sim));
        step.plan = alpha::alpha_prioritize_recovery(
            &sim,
            step.plan,
            &Plan::default(),
            &reserved.slots,
            &reserved.names,
            layout_changed,
        );
        if !sim.dorm_isolation.is_empty() {
            step.plan =
                alpha::plan_dorm_isolation(&sim, &step.plan, &reserved.slots, &reserved.names);
        }
        let transitions = arrangement_group_transitions(&sim, &step.plan);
        if !normalize_shared_arrangement(&sim, &mut step.plan, &transitions, &explicit) {
            return Err(veto(SHARED_CONFLICT));
        }
        suppress(&sim, &mut step.plan, &pending, proofs, simple);
        // A simple pass only strips all-Current rows after normalization,
        // so those rows cannot change the already computed transitions.
        let transitions = note_returns(
            &sim,
            &step.plan,
            initial,
            &explicit,
            &coalesced,
            options,
            simple.then_some(transitions),
        );
        initial = false;
        if let Some(selected) = &mut affected {
            selected.observe(data, &step.plan);
        }
        let fresh = if pass == 0 { affected.as_ref() } else { None };
        projection::apply_step(&mut sim, &step, &transitions, private, fresh);
        vacancies.observe(&step);
        let base = simple.then_some(&*data);
        if pass > 0
            && !seen.insert(state_key(
                &sim,
                base,
                &conditions,
                &explicit,
                &vacancies,
                affected.as_ref(),
            ))
        {
            return Err(veto("完整换班预演出现循环，保留原任务，暂不执行换人"));
        }
        if let Some(next) = continuation(
            &mut sim, &pending, &explicit, options, proofs, simple, &vacancies,
        )? {
            if pass == 0 {
                seen.insert(state_key(
                    &sim,
                    base,
                    &conditions,
                    &explicit,
                    &vacancies,
                    affected.as_ref(),
                ));
            }
            requests.extend(next.coordination_request_names.iter().cloned());
            step = next;
            continue;
        }
        let plan = projection::delta(data, &sim, &vacancies.unresolved, affected.as_ref());
        let intent = saved_intent.as_ref().unwrap_or(&task.plan);
        if projection::cancelled_shift(data, &sim, task, intent, &conditions, &coalesced, &plan) {
            return Err(veto(
                "原下班意图被完全取消，仅剩普通填床换位，保留原任务，暂不执行换人",
            ));
        }
        task.details.group_shift_transitions = sim
            .group_shift_state
            .iter()
            .filter(|(g, r)| data.group_is_resting(g) != **r)
            .map(|(g, &r)| (g.clone(), r))
            .collect();
        task.coordination_request_names = requests
            .into_iter()
            .filter(|name| {
                !data.operators.get(name).is_some_and(Op::is_resting)
                    && sim.operators.get(name).is_some_and(Op::is_resting)
            })
            .collect();
        task.ordinary_coordination = !task.coordination_request_names.is_empty();
        task.details.backup_explicit_slots = explicit;
        task.details.backup_shift_intent =
            Some(saved_intent.unwrap_or_else(|| std::mem::take(&mut task.plan)));
        task.details.backup_shift_conditions = Some(conditions);
        task.details.backup_group = Some(sim.backup_group.clone());
        task.plan = plan;
        backup::inherit_refresh_rules(task, &coalesced);
        task.details.dorm_fill_plan = fill_changes(&task.plan, &sim, &vacancies);
        if let Some(j) = journal.as_deref_mut() {
            j.consume(queue, &coalesced);
        } else if !coalesced.is_empty() {
            queue.retain(|t| !coalesced.iter().any(|c| c.id == t.id));
        }
        publish_fallbacks(data, &sim, &task.plan, journal);
        return Ok(());
    }
    Err(veto("完整换班预演未收敛，保留原任务，暂不执行换人"))
}
