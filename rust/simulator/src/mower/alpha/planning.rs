//! Idle-bed scheduling and task reservations, Mower alpha b2d9ac8 (MIT).
use super::{
    Data, Dorm, Map, Plan, Reservations, Set, actual_at, alpha_full_dorm_filler, alpha_position,
    alpha_prioritize_recovery, alpha_resting_tier, alpha_slot_takable, at,
    candidates::fill_choices, dorm_capacity_allows, dorm_isolation_cost, effective, key, occupant,
    order_alpha_dorm_indices, plan_dorm_isolation, write_bed,
};
use crate::mower::{
    data::dorm_candidate_mood_for_op,
    meta::retained_task_reservations,
    ordinary::{RestingOptions, plan_ordinary_with},
    queue::{Kind, Queue, SchedulingOptions, Task, simplify_alpha_dorm_fill},
};
use anyhow::Result;

fn future_release(data: &Data, task: &Task) -> bool {
    if task.kind != Kind::ReleaseDorm
        || task.time_micros <= data.now_micros
        || task.retains_execution()
        || task.strict_mood_limit
        || task.product_shift_locked
        || task.plan.len() != 1
    {
        return false;
    }
    let row = task.plan.values().next().unwrap();
    let count = task.release_dorm_targets().len();
    count > 0
        && row.iter().all(|n| matches!(n.as_str(), "Free" | "Current"))
        && row.iter().filter(|n| *n == "Free").count() == count
}

pub fn dorm_task_reservations(data: &Data, pending: &[Task]) -> Reservations {
    let mut reserved = if pending.iter().any(|t| {
        t.retains_execution()
            || !t.details.urgent_recovery_reserved_names.is_empty()
            || !t.details.urgent_recovery_reserved_slots.is_empty()
    }) {
        let mut retained = retained_task_reservations(data, pending, None, &Set::default(), None);
        retained.slots.retain(|p| {
            p.starts_with("dorm") && p.rfind('\0').unwrap_or_else(|| p.len().saturating_sub(1)) >= 4
        });
        retained
    } else {
        Reservations::default()
    };
    for task in pending {
        reserved
            .names
            .extend(task.details.urgent_recovery_reserved_names.iter().cloned());
        reserved
            .slots
            .extend(task.details.urgent_recovery_reserved_slots.iter().cloned());
        // A completed room disappears from the plan before group confirmation.
        for (position, name) in &task.details.group_shift_expected {
            if name != "Current" && position.starts_with("dorm") {
                reserved.slots.insert(position.clone());
            }
            if occupant(name) {
                reserved.names.insert(name.clone());
            }
        }
    }
    for task in pending {
        // Ordinary future releases are rebuilt from observed beds after a move.
        if future_release(data, task) {
            continue;
        }
        for (room, row) in &task.plan {
            let dorm = room.starts_with("dorm");
            for (index, name) in row.iter().enumerate() {
                if dorm && name != "Current" {
                    reserved.slots.insert(alpha_position(room, index));
                }
                if occupant(name) && !(task.kind == Kind::ShiftOn && data.is_standby(name)) {
                    reserved.names.insert(name.clone());
                }
            }
        }
    }
    reserved
}

fn vacancy(data: &Data, bed: &Dorm, slots: &Set) -> bool {
    bed.name.is_empty()
        && (slots.is_empty() || !slots.contains(&key(bed)))
        && effective(data, bed)
        && data
            .current_operator(&bed.position.0, bed.position.1)
            .is_none()
}

fn may_fill(data: &Data, empty_only: bool) -> bool {
    if data.dorms.is_empty() {
        return false;
    }
    if data.dorms.iter().any(|bed| bed.name.is_empty()) {
        return true;
    }
    let recovering = |op: &super::Op| {
        op.current_room.is_empty()
            && !op.workaholic
            && (!op.is_high() || op.resting_priority == "standby")
            && dorm_candidate_mood_for_op(data, op).is_some_and(|m| m < op.upper_limit)
    };
    if empty_only {
        // With every bed occupied, only tiers 0..=3 qualify. Regular high
        // operators can't enter the idle pool, leaving these two lists.
        data.resting_priority_names
            .iter()
            .chain(&data.priority_replacement)
            .any(|name| data.operators.get(name).is_some_and(recovering))
    } else {
        data.operators.values().any(recovering)
    }
}

#[derive(Clone, Copy, Default)]
struct FillSlot {
    available: bool,
    tier: u8,
    filler: bool,
}

fn plan_fill(data: &mut Data, reserved: &Reservations, empty_only: bool) -> (Plan, bool) {
    let mut plan = Plan::default();
    let mut scratch = super::BedBuffer::new(data.dorms.len(), FillSlot::default());
    let slots = scratch.as_mut_slice();
    for (slot, bed) in slots.iter_mut().zip(&data.dorms) {
        slot.available = vacancy(data, bed, &reserved.slots);
    }
    let occupied = !slots.iter().any(|s| s.available);
    if occupied
        && empty_only
        && data.resting_priority_names.is_empty()
        && data.priority_replacement.is_empty()
    {
        return (plan, false);
    }
    let mut choices = fill_choices(data, &reserved.names, occupied, empty_only && occupied);
    if choices.recovering.is_empty() && (occupied || !choices.unknown && choices.full.is_empty()) {
        return (plan, !occupied);
    }
    if occupied {
        for (slot, bed) in slots.iter_mut().zip(&data.dorms) {
            if !bed.name.is_empty()
                && data
                    .operators
                    .get(&bed.name)
                    .is_some_and(|op| actual_at(op, bed))
                && (reserved.slots.is_empty() || !reserved.slots.contains(&key(bed)))
                && effective(data, bed)
                && !data.free_room_excluded(&bed.name)
            {
                slot.tier = alpha_resting_tier(data, &bed.name);
                slot.available = matches!(slot.tier, 4..=6);
                slot.filler = slot.available && alpha_full_dorm_filler(data, &bed.name);
            }
        }
        if !slots.iter().any(|s| s.available) {
            return (plan, false);
        }
    }
    let mut beds = order_alpha_dorm_indices(data, None);
    beds.retain(|&i| slots[i].available);
    if occupied {
        beds.sort_by_key(|&i| !slots[i].filler);
    }
    let conditional = data.alpha
        && (!choices.recovering.is_empty() || !data.dorm_isolation.is_empty())
        && super::capacity::has_conditional_dorm(data);
    let allowed = |name: &str, bed: &Dorm, plan: &Plan| {
        !conditional
            || dorm_capacity_allows(
                data,
                name,
                (&bed.position.0, bed.position.1),
                plan,
                &Set::default(),
                &Map::default(),
            )
    };
    let mut full = choices.full.into_iter();
    let mut fallbacks = Vec::new();
    let mut cursor = 0;
    while cursor < beds.len() {
        let i = beds[cursor];
        cursor += 1;
        let bed = &data.dorms[i];
        let open = |b: &Dorm| at(&plan, &b.position.0, b.position.1).is_none_or(|n| n == "Current");
        if !open(bed) {
            continue;
        }
        let next = if occupied {
            let FillSlot { filler, tier, .. } = slots[i];
            // The slot scan established an eligible, present resident of
            // tier 4..=6. A recovering priority card can take a permanent,
            // unrestricted bed without evaluating that resident again.
            let regular = !bed.auto_free && !conditional && data.reserved_product_beds.is_empty();
            choices.recovering.iter().position(|card| {
                (filler || card.tier < tier && !(card.tier > 3 && card.estimated()))
                    && (regular && (filler || card.tier <= 3)
                        || alpha_slot_takable(data, bed, Some(card.name), None, Some(&plan)))
            })
        } else {
            choices
                .recovering
                .iter()
                .position(|card| allowed(card.name, bed, &plan))
        };
        let incoming = if let Some(r) = next {
            choices.recovering.remove(r).name
        } else if occupied {
            continue;
        } else if choices.unknown {
            "Free"
        } else if let Some(card) = full.next() {
            if data.operators.contains_key(card.name) {
                card.name
            } else {
                "Free"
            }
        } else {
            break;
        };

        let mut selected = bed;
        if !occupied && !data.dorm_isolation.is_empty() && incoming != "Free" {
            // Isolation compares the original physical sequence at equal cost.
            if let Some((index, best)) = data
                .dorms
                .iter()
                .enumerate()
                .filter(|(idx, b)| slots[*idx].available && open(b) && allowed(incoming, b, &plan))
                .min_by_key(|(_, b)| {
                    dorm_isolation_cost(data, incoming, &b.position.0, Some(b.position.1), &plan)
                })
            {
                selected = best;
                if index != i {
                    beds.push(i)
                }
            }
        }
        if next.is_none()
            && incoming != "Free"
            && let Some(index) = data.operators.get_index_of(incoming)
        {
            fallbacks.push((index, &selected.position.0));
        }
        write_bed(data, &mut plan, selected, incoming);
    }
    for (index, room) in fallbacks {
        data.operators[index].dorm_mood_fallback.clone_from(room);
    }
    (plan, !occupied)
}

pub fn alpha_fill_plan(data: &mut Data, pending: &[Task]) -> Plan {
    if !may_fill(data, true) {
        return Plan::default();
    }
    let reserved = dorm_task_reservations(data, pending);
    let (plan, _) = plan_fill(data, &reserved, true);
    if plan.is_empty() {
        return plan;
    }
    let prioritized = alpha_prioritize_recovery(
        data,
        plan,
        &Plan::default(),
        &reserved.slots,
        &reserved.names,
        false,
    );
    if data.dorm_isolation.is_empty() {
        prioritized
    } else {
        plan_dorm_isolation(data, &prioritized, &reserved.slots, &reserved.names)
    }
}

pub fn plan_alpha_dorm_fill(
    data: &mut Data,
    queue: &mut Queue,
    empty_only: bool,
    options: &SchedulingOptions,
) -> Option<u64> {
    if !may_fill(data, empty_only) {
        return None;
    }
    let reserved = dorm_task_reservations(data, &queue.tasks);
    let (plan, vacant) = plan_fill(data, &reserved, empty_only);
    if plan.is_empty() {
        return None;
    }
    let mut task = Task::new(
        if vacant {
            Kind::FillDorm
        } else {
            Kind::NotSpecific
        },
        data.now_micros,
    );
    task.details.dorm_fill_plan = plan.clone();
    task.plan = plan;
    if vacant {
        simplify_alpha_dorm_fill(&mut task, &queue.tasks, data.now_micros, options)
    }
    if !task.simple_dorm_fill {
        task.plan = alpha_prioritize_recovery(
            data,
            task.plan,
            &Plan::default(),
            &reserved.slots,
            &reserved.names,
            false,
        );
    }
    if !data.dorm_isolation.is_empty() {
        let isolated = plan_dorm_isolation(data, &task.plan, &reserved.slots, &reserved.names);
        if isolated != task.plan {
            // Isolation can move existing residents too. Only incoming cards
            // and Free markers belong in the simplified fallback task.
            let filling: Set = task
                .details
                .dorm_fill_plan
                .values()
                .flatten()
                .filter(|n| occupant(n))
                .cloned()
                .collect();
            task.details.dorm_fill_plan = isolated
                .iter()
                .filter(|(r, _)| r.starts_with("dorm"))
                .map(|(r, row)| {
                    (
                        r.clone(),
                        row.iter()
                            .map(|n| {
                                if n == "Free" || filling.contains(n) {
                                    n.clone()
                                } else {
                                    "Current".into()
                                }
                            })
                            .collect(),
                    )
                })
                .collect();
        }
        task.plan = isolated;
    }
    let id = task.id;
    queue.tasks.push(task);
    Some(id)
}

fn replaceable_fill(task: &Task, now: i64) -> bool {
    task.kind == Kind::FillDorm
        && task.time_micros <= now
        && task
            .details
            .arrangement_retry_room
            .as_deref()
            .is_none_or(str::is_empty)
        && task.details.dorm_recovery_restore.is_empty()
        && !task.product_shift_locked
        && !task.backup_shift_active
        && !task.strict_mood_limit
        && task.plan.len() == task.details.dorm_fill_plan.len()
        && task
            .plan
            .keys()
            .all(|room| task.details.dorm_fill_plan.contains_key(room))
}

/// Give ordinary shifts the first chance to use vacancies. Temporarily take
/// replaceable fill tasks out of the queue and restore them even on failure.
pub fn fill_alpha_empty_dorms(
    data: &mut Data,
    queue: &mut Queue,
    options: &mut RestingOptions<'_>,
    primary_planned: bool,
) -> Result<bool> {
    let now = data.now_micros;
    let has_fills = queue.tasks.iter().any(|task| replaceable_fill(task, now));
    if !has_fills && !data.dorms.iter().any(|b| vacancy(data, b, &Set::default())) {
        return Ok(false);
    }
    if !primary_planned {
        let dorm_plan = |task: &Task| task.plan.keys().any(|room| room.starts_with("dorm"));
        if queue.tasks.iter().any(|task| match task.kind {
            Kind::ShiftOff | Kind::ExhaustOff => true,
            Kind::FillDorm => !replaceable_fill(task, now),
            Kind::ShiftOn | Kind::Fiammetta | Kind::SelfCorrection | Kind::ReOrder => {
                task.time_micros <= now
            }
            Kind::NotSpecific => dorm_plan(task),
            _ => false,
        }) {
            return Ok(false);
        }
        let fills: Vec<_> = queue
            .tasks
            .extract_if(.., |task| replaceable_fill(task, now))
            .collect();
        if fills.is_empty() {
            let reserved = dorm_task_reservations(data, &queue.tasks);
            if !data.dorms.iter().any(|b| vacancy(data, b, &reserved.slots)) {
                return Ok(false);
            }
        }
        let ordinary = plan_ordinary_with(data, queue, options);
        if ordinary.is_ok()
            && queue.tasks.iter().any(|task| {
                task.time_micros <= data.now_micros
                    && (matches!(task.kind, Kind::ShiftOn | Kind::ShiftOff) || dorm_plan(task))
            })
        {
            return Ok(false);
        }
        for task in fills {
            if !queue.tasks.iter().any(|t| t.id == task.id) {
                queue.tasks.push(task)
            }
        }
        ordinary?;
        if has_fills {
            return Ok(false);
        }
    }
    Ok(plan_alpha_dorm_fill(data, queue, true, &options.priority_scheduling).is_some())
}
