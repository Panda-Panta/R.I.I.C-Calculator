use super::*;
use alpha::alpha_position;
use data::{arrangement_group_transitions, normalize_shared_arrangement};

pub fn strip_current(mut plan: Plan) -> Plan {
    plan.retain(|_, row| row.iter().any(|n| n != "Current"));
    plan
}

pub fn merge_plan_overlay(target: &mut Plan, overlay: &Plan, data: &Data) {
    for (room, names) in overlay {
        let Some(slots) = data.plan.get(room) else {
            continue;
        };
        let row = target
            .entry(room.clone())
            .or_insert_with(|| vec!["Current".into(); slots.len()]);
        for (i, name) in names.iter().take(slots.len()).enumerate() {
            if name == "Current" {
                continue;
            }
            if i >= row.len() {
                row.resize(i + 1, "Current".into());
            }
            row[i].clone_from(name);
        }
    }
}

/// The overlay owns an operator's destination. A previous assignment to the
/// same person at another index is no longer a move.
pub fn merge_shift_transition(target: &mut Plan, overlay: &Plan, data: &Data) {
    if !target.is_empty() {
        let mut destinations = rustc_hash::FxHashMap::default();
        for (room, names) in overlay {
            for (index, name) in names.iter().enumerate() {
                if !matches!(name.as_str(), "Current" | "Free" | "") {
                    destinations.insert(name.as_str(), (room.as_str(), index));
                }
            }
        }
        for (room, row) in target.iter_mut() {
            for (index, name) in row.iter_mut().enumerate() {
                if destinations
                    .get(name.as_str())
                    .is_some_and(|&pos| pos != (room.as_str(), index))
                {
                    *name = "Current".into();
                }
            }
        }
    }
    merge_plan_overlay(target, overlay, data)
}

pub(super) fn masked(plan: &Plan, mut include: impl FnMut(&str, usize, &str) -> bool) -> Plan {
    plan.iter()
        .map(|(room, names)| {
            let row = names
                .iter()
                .enumerate()
                .map(|(i, name)| {
                    if include(room, i, name) {
                        name.clone()
                    } else {
                        "Current".into()
                    }
                })
                .collect();
            (room.clone(), row)
        })
        .collect()
}

pub(super) fn explicit_plan(plan: &Plan, slots: &Set) -> Plan {
    masked(plan, |room, i, _| {
        !slots.is_empty() && slots.contains(&alpha_position(room, i))
    })
}

fn explicit_member(data: &Data, member: &str, slots: &Set, intent: &Plan) -> bool {
    data.operators
        .get(member)
        .is_some_and(|op| slots.contains(&alpha_position(&op.current_room, op.current_index)))
        || intent.iter().any(|(room, row)| {
            row.iter()
                .enumerate()
                .any(|(i, n)| n == member && slots.contains(&alpha_position(room, i)))
        })
}

/// An ordinary departure can become exhaust-only under the effective table.
/// Remove that departure, its cover and any bed release caused solely by the
/// cover, while leaving the other members of this batch intact.
pub(super) fn filter_exhausted_intent(
    data: &Data,
    rules: &Data,
    task: &Task,
    intent: &mut Plan,
    transitions: &mut Map<bool>,
    explicit: &Set,
) -> bool {
    if !task.ordinary_coordination
        || task.backup_shift_active
        || task.product_shift_locked
        || task.coordination_request_names.is_empty()
    {
        return false;
    }
    let exhaust = ordinary::exhaust_groups(rules);
    let mut blocked = Set::default();
    let mut groups = Set::default();
    for name in &task.coordination_request_names {
        let Some(op) = rules.operators.get(name) else {
            continue;
        };
        if !op.has_normal_shift() && !op.independent_rest()
            || !op.exhaust_require && !exhaust.contains(&op.group)
        {
            continue;
        }
        let members = if op.group.is_empty() {
            vec![name.clone()]
        } else {
            data.shift_group_members(&op.group)
        };
        if !explicit.is_empty()
            && members
                .iter()
                .any(|n| explicit_member(data, n, explicit, intent))
        {
            continue;
        }
        if !op.group.is_empty() {
            groups.insert(op.group.clone());
        }
        blocked.extend(members);
    }
    let mut changed = false;
    let mut removed = Set::default();
    for name in &blocked {
        let Some(op) = data.operators.get(name) else {
            continue;
        };
        if op.current_room.is_empty() || op.is_resting() && !op.room.starts_with("dorm") {
            continue;
        }
        if op.multi_group()
            && op.group_bindings.iter().any(|b| {
                !b.group.is_empty()
                    && !groups.contains(&b.group)
                    && rules.group_is_resting(&b.group)
            })
        {
            continue;
        }
        for (room, row) in intent.iter_mut() {
            if room.starts_with("dorm") {
                for dest in row {
                    if dest == name {
                        *dest = "Current".into();
                        changed = true;
                    }
                }
            }
        }
        if let Some(dest) = intent
            .get_mut(&op.current_room)
            .and_then(|r| r.get_mut(op.current_index as usize))
            && dest != "Current"
            && dest != name
        {
            removed.insert(std::mem::replace(dest, "Current".into()));
            changed = true;
        }
        if !op.group.is_empty() {
            transitions.shift_remove(&op.group);
        }
    }
    if !removed.is_empty() {
        for name in intent.values().flatten() {
            removed.shift_remove(name);
        }
        for (room, row) in intent.iter_mut() {
            if !room.starts_with("dorm") {
                continue;
            }
            for (i, name) in row.iter_mut().enumerate() {
                if name == "Free"
                    && !explicit.contains(&alpha_position(room, i))
                    && data
                        .current_operator(room, i)
                        .is_some_and(|op| removed.contains(&op.name))
                {
                    *name = "Current".into();
                }
            }
        }
    }
    changed
}

fn may_coalesce(t: &Task, backup: bool) -> bool {
    !t.retains_execution()
        && !t.arrangement_started
        && t.details.backup_group_request.is_none()
        && !t.exhaust_support
        && t.details.urgent_recovery_request_names.is_empty()
        && !t.strict_mood_limit
        && t.details.dorm_recovery_restore.is_empty()
        && !t.plan.is_empty()
        && match t.kind {
            Kind::ShiftOn
            | Kind::ShiftOff
            | Kind::SelfCorrection
            | Kind::ReOrder
            | Kind::FillDorm => true,
            Kind::NotSpecific => backup,
            Kind::ExhaustOff => !backup,
            _ => false,
        }
}

#[derive(Default)]
struct Footprint {
    names: Set,
    slots: Set,
}
impl Footprint {
    fn add(&mut self, plan: &Plan) {
        for (room, row) in plan {
            for (i, name) in row.iter().enumerate() {
                if matches!(name.as_str(), "Current" | "") {
                    continue;
                }
                self.slots.insert(alpha_position(room, i));
                if name != "Free" {
                    self.names.insert(name.clone());
                }
            }
        }
    }
    fn overlaps(&self, plan: &Plan) -> bool {
        plan.iter().any(|(room, row)| {
            row.iter().enumerate().any(|(i, n)| {
                !matches!(n.as_str(), "Current" | "")
                    && (self.names.contains(n) || self.slots.contains(&alpha_position(room, i)))
            })
        })
    }
}

/// Include transitive overlap, even if the connecting task was encountered
/// later in the queue. Retained, urgent and in-flight tasks keep their identity.
pub fn coalesce_backup_transition(
    data: &Data,
    transition: &Plan,
    tasks: &[Task],
) -> (Plan, Vec<Task>) {
    if transition.is_empty() {
        return (transition.clone(), vec![]);
    }
    let deadline = data.now_micros + 60_000_000;
    let mut remaining: Vec<&Task> = tasks
        .iter()
        .filter(|t| {
            may_coalesce(t, true)
                && t.details
                    .arrangement_retry_due_micros
                    .unwrap_or(i64::MAX)
                    .min(t.time_micros)
                    <= deadline
        })
        .collect();
    if remaining.is_empty() {
        return (transition.clone(), vec![]);
    }
    let mut used = Footprint::default();
    used.add(transition);
    let mut consumed = Vec::new();
    while !remaining.is_empty() {
        let before = remaining.len();
        remaining.retain(|&t| {
            if !used.overlaps(&t.plan) {
                return true;
            }
            used.add(&t.plan);
            consumed.push(t.clone());
            false
        });
        if remaining.len() == before {
            break;
        }
    }
    if consumed.is_empty() {
        return (transition.clone(), consumed);
    }
    consumed.sort_by_key(|t| t.time_micros);
    let mut plan = Plan::default();
    for t in &consumed {
        let mut intent = t.plan.clone();
        filter_exhausted_intent(
            data,
            data,
            t,
            &mut intent,
            &mut t.details.group_shift_transitions.clone(),
            &t.details.backup_explicit_slots,
        );
        merge_shift_transition(&mut plan, &intent, data);
    }
    merge_shift_transition(&mut plan, transition, data);
    (strip_current(plan), consumed)
}

pub(super) struct Batch<'a> {
    pub intent: Plan,
    pub explicit: Set,
    pub coalesced: Vec<Task>,
    pub pending: Cow<'a, [Task]>,
}
pub(super) fn coalesce_due<'a>(data: &Data, task: &Task, queue: &'a Queue) -> Batch<'a> {
    let mut candidates: Vec<_> = queue
        .iter()
        .filter(|t| t.id != task.id && t.time_micros <= data.now_micros && may_coalesce(t, false))
        .collect();
    candidates.sort_by_key(|t| t.time_micros);
    let mut intent = task
        .details
        .backup_shift_intent
        .as_ref()
        .unwrap_or(&task.plan)
        .clone();
    let mut explicit = task.details.backup_explicit_slots.clone();
    let mut coalesced = Vec::with_capacity(candidates.len());
    for queued in candidates {
        if queued.kind != Kind::FillDorm {
            let mut combined = intent.clone();
            let mut preserve = explicit_plan(&intent, &explicit);
            let mut slots = explicit.clone();
            slots.extend(queued.details.backup_explicit_slots.iter().cloned());
            merge_shift_transition(
                &mut combined,
                queued
                    .details
                    .backup_shift_intent
                    .as_ref()
                    .unwrap_or(&queued.plan),
                data,
            );
            merge_shift_transition(
                &mut preserve,
                &explicit_plan(&queued.plan, &queued.details.backup_explicit_slots),
                data,
            );
            merge_shift_transition(&mut combined, &preserve, data);
            let transitions = arrangement_group_transitions(data, &combined);
            if !normalize_shared_arrangement(data, &mut combined, &transitions, &slots) {
                continue;
            }
            intent = combined;
            explicit = slots;
        }
        coalesced.push(queued.clone());
    }
    let pending = matching_tasks(&queue.tasks, |t| {
        t.id != task.id && !coalesced.iter().any(|c| c.id == t.id)
    });
    Batch {
        intent,
        explicit,
        coalesced,
        pending,
    }
}
