//! A retained failure reserves its slots. Permit a normal return through the
//! reservation only after both the return and the previously blocked operation
//! have succeeded together on the same projected roster.
use super::*;
use cycle::{Proofs, prepare_cycle};
use data::{
    arrangement_group_transitions, commit_group_shifts, normalize_shared_arrangement,
    resting_binding_groups, shared_replacements,
};
use projection::Projection;
use transition::Model;

fn prove(
    data: &Data,
    retained: &Task,
    candidate: &Task,
    pending: &[Task],
    model: &mut Model<'_>,
) -> Result<Option<Plan>> {
    if retained.execution_failure.is_none()
        || frozen(retained)
        || !retained.details.dorm_recovery_restore.is_empty()
        || candidate.kind != Kind::ShiftOn
        || candidate.time_micros > data.now_micros
    {
        return Ok(None);
    }
    let returning: Set = arrangement_group_transitions(data, &candidate.plan)
        .into_iter()
        .filter(|(group, resting)| !*resting && data.group_is_resting(group))
        .map(|(group, _)| group)
        .collect();
    if returning.is_empty() {
        return Ok(None);
    }
    let mut blocked_slots = Vec::new();
    for (room, row) in &retained.plan {
        if room.starts_with("dorm") {
            continue;
        }
        for (i, n) in row.iter().enumerate() {
            if matches!(n.as_str(), "Current" | "") {
                continue;
            }
            if at(&data.plan, room, i)
                .and_then(|name| data.operators.get(name))
                .is_some_and(|op| !op.group.is_empty() && returning.contains(&op.group))
            {
                blocked_slots.push((room, i));
            }
        }
    }
    let mut original = Projection::new(data, &[]);
    let mut failed = retained.clone();
    let transitions = arrangement_group_transitions(&original, &failed.plan);
    let shared: Vec<_> = original
        .operators
        .values()
        .filter(|op| {
            if !op.multi_group()
                || failed
                    .details
                    .backup_explicit_slots
                    .contains(&alpha::alpha_position(&op.room, op.index))
            {
                return false;
            }
            if op.index >= failed.plan.get(&op.room).map_or(0, Vec::len) as i32
                && !op
                    .group_bindings
                    .iter()
                    .any(|b| transitions.contains_key(&b.group))
            {
                return false;
            }
            let groups = resting_binding_groups(&original, op, &transitions);
            groups.iter().any(|g| returning.contains(g))
                && shared_replacements(op, &groups).is_empty()
        })
        .map(|op| op.name.clone())
        .collect();
    if blocked_slots.is_empty() && shared.is_empty()
        || normalize_shared_arrangement(
            &original,
            &mut failed.plan.clone(),
            &transitions,
            &failed.details.backup_explicit_slots,
        )
    {
        return Ok(None);
    }
    let mut queue = Queue {
        tasks: pending
            .iter()
            .filter(|t| t.id != retained.id && t.id != candidate.id)
            .cloned()
            .collect(),
    };
    let mut next = candidate.clone();
    queue.push(next.clone());
    let intended = arrangement_group_transitions(&original, &next.plan);
    if !normalize_shared_arrangement(
        &original,
        &mut next.plan,
        &intended,
        &next.details.backup_explicit_slots,
    ) {
        return Ok(None);
    }
    next.details.group_shift_transitions = arrangement_group_transitions(&original, &next.plan);
    // Proofs do not inherit a dependency callback. Otherwise proving a return
    // through a retained task could recursively attempt to prove itself.
    prepare_cycle(
        &mut original,
        &mut next,
        &mut queue,
        model,
        &mut Default::default(),
        &Proofs::default(),
        None,
    )?;
    let conditions = next
        .details
        .backup_shift_conditions
        .as_ref()
        .unwrap_or(&original.plan_conditions);
    let effective = model.effective(&original, conditions, next.details.backup_group.as_deref())?;
    let mut projected = Projection::new(&effective, &[&next.plan]);
    drop(effective);
    commit_group_shifts(&mut projected, &next.details.group_shift_transitions);
    failed.details.group_shift_transitions =
        arrangement_group_transitions(&projected, &failed.plan);
    let owners_changed = *conditions != original.plan_conditions
        && !blocked_slots.is_empty()
        && blocked_slots
            .iter()
            .all(|&(room, i)| at(&projected.plan, room, i) != at(&data.plan, room, i));
    let released = shared.iter().any(|name| {
        let before = &original.operators[name];
        let Some(after) = projected.operators.get(name) else {
            return false;
        };
        if at(&projected.plan, &before.room, before.index) != Some(name.as_str()) {
            return false;
        }
        let previous = resting_binding_groups(&original, before, &transitions);
        let remaining =
            resting_binding_groups(&projected, after, &failed.details.group_shift_transitions);
        previous.iter().any(|g| {
            returning.contains(g) && !remaining.contains(g) && !projected.group_is_resting(g)
        }) && !shared_replacements(after, &remaining).is_empty()
    });
    if !owners_changed && !released
        || !normalize_shared_arrangement(
            &projected,
            &mut failed.plan,
            &failed.details.group_shift_transitions,
            &failed.details.backup_explicit_slots,
        )
    {
        return Ok(None);
    }
    drop(original);
    queue.consume(next.id);
    queue.push(failed.clone());
    prepare_cycle(
        &mut projected,
        &mut failed,
        &mut queue,
        model,
        &mut Default::default(),
        &Proofs::default(),
        None,
    )?;
    let final_rules = model.effective(
        &projected,
        failed
            .details
            .backup_shift_conditions
            .as_ref()
            .unwrap_or(&projected.plan_conditions),
        failed.details.backup_group.as_deref(),
    )?;
    Ok(normalize_shared_arrangement(
        &final_rules,
        &mut failed.plan,
        &failed.details.group_shift_transitions,
        &failed.details.backup_explicit_slots,
    )
    .then_some(next.plan))
}

fn proof(
    data: &Data,
    retained: &Task,
    candidate: &Task,
    pending: &[Task],
    model: &mut Model<'_>,
) -> Result<Option<Plan>> {
    match prove(data, retained, candidate, pending, model) {
        Err(e)
            if e.is::<RecoveryBlocked>()
                || matches!(
                    e.downcast_ref::<RuntimeError>(),
                    Some(RuntimeError::Preview(_))
                ) =>
        {
            Ok(None)
        }
        result => result,
    }
}

/// Only a rejected arranging preview means the reservation stays binding.
/// Any unrelated solver or configuration error must reach the caller.
pub fn verified_recovery_dependency_return(
    data: &Data,
    retained: &Task,
    candidate: &Task,
    pending: &[Task],
    w: &World,
    host: &Host,
) -> Result<bool> {
    Ok(proof(data, retained, candidate, pending, &mut Model::new(w, host))?.is_some())
}

pub(super) fn dependency_proofs(
    data: &Data,
    candidate: &Task,
    pending: &[Task],
    model: &mut Model<'_>,
) -> Result<Proofs> {
    let mut proofs = Proofs::default();
    if candidate.kind == Kind::ShiftOn {
        for retained in pending {
            if retained.id == candidate.id || retained.execution_failure.is_none() {
                continue;
            }
            if let Some(plan) = proof(data, retained, candidate, pending, model)? {
                proofs.insert(retained.id, plan);
            }
        }
    }
    Ok(proofs)
}
