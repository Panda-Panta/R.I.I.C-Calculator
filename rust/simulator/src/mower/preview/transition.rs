//! Effective backup table and explicit assignments for a single preview step.
use super::*;
use alpha::alpha_position;
use data::{arrangement_group_transitions, commit_group_shifts};
use projection::Projection;

pub(super) struct Model<'a> {
    pub w: &'a World,
    pub backup: &'a backup::Backup,
    pub diagnostics: Vec<String>,
}
impl<'a> Model<'a> {
    pub fn new(w: &'a World, host: &'a Host) -> Self {
        Self {
            w,
            backup: &host.backup,
            diagnostics: Vec::new(),
        }
    }
    pub fn select(&mut self, data: &Data) -> backup::Selection {
        self.backup
            .select_with_diagnostics(self.w, data, &mut self.diagnostics)
    }
    pub fn effective(
        &self,
        data: &Data,
        conditions: &[bool],
        group: Option<&[String]>,
    ) -> Result<Projection> {
        self.backup
            .swap(
                self.w,
                rooms::project_arrangements(data, &[]),
                conditions,
                group,
            )
            .map(Projection::from)
    }
    pub fn unchanged(&self, data: &Data, conditions: &[bool], group: Option<&[String]>) -> bool {
        self.backup.noop && conditions.is_empty() && group.is_none_or(|g| g == data.backup_group)
    }
}

fn cancel_incidental_returns(data: &Data, intent: &mut Plan, explicit: &Set) {
    let departing = arrangement_group_transitions(data, &overlay::explicit_plan(intent, explicit));
    if !departing.values().any(|v| *v) {
        return;
    }
    for (room, row) in intent.iter_mut() {
        for (i, name) in row.iter_mut().enumerate() {
            if let Some(op) = data.operators.get(name)
                && departing.get(&op.group) == Some(&true)
                && op.room == *room
                && op.index == i as i32
                && !explicit.contains(&alpha_position(room, i))
            {
                *name = "Current".into();
            }
        }
    }
}

/// A change of primary owner invalidates the old group's intent for that slot.
fn retained_transitions(data: &Data, effective: &Data, plan: &Plan) -> Map<bool> {
    let retained = overlay::masked(plan, |room, i, _| {
        at(&data.plan, room, i) == at(&effective.plan, room, i)
    });
    arrangement_group_transitions(data, &retained)
}

fn seed_for(data: &Data, intent: &Plan, transitions: &Map<bool>) -> Projection {
    let mut seed = Projection::new(data, &[intent]);
    commit_group_shifts(&mut seed, transitions);
    seed
}

fn record_veto(
    task: &mut Task,
    model: &Model<'_>,
    original: &[bool],
    conditions: &[bool],
    simulation: &Data,
    returning: &Set,
    entry: &Plan,
) {
    if returning.is_empty() {
        return;
    }
    for (index, &enabled) in conditions.iter().enumerate() {
        if !enabled || original.get(index) == Some(&true) {
            continue;
        }
        let Some(names) = model
            .backup
            .condition_observation_names
            .get(index)
            .filter(|names| !names.is_empty())
        else {
            continue;
        };
        let Some(specified) = simulation.backup_explicit_tasks.get(index) else {
            continue;
        };
        let explicit = overlay::masked(specified, |r, i, n| at(entry, r, i) == Some(n));
        let transitions = arrangement_group_transitions(simulation, &explicit);
        if !transitions
            .iter()
            .any(|(group, &resting)| resting && returning.contains(group))
        {
            continue;
        }
        let veto = task
            .details
            .preview_return_veto
            .get_or_insert_with(Default::default);
        if !veto.conditions.contains(&index) {
            veto.conditions.push(index);
        }
        for name in names {
            if !veto.names.contains(name) {
                veto.names.push(name.clone());
            }
        }
    }
}

/// Re-evaluate activation after each migration. Only explicitly triggered
/// assignments persist into the next pass; ordinary moves are reprojected.
pub(super) fn prepare_backup(
    data: &Data,
    task: &mut Task,
    model: &mut Model<'_>,
    pending: &[Task],
) -> Result<()> {
    if task.details.preview_return_veto.is_some() {
        task.details.preview_return_veto = None;
    }
    if model.backup.count == 0
        || task.backup_shift_active
        || task.arrangement_started
        || !matches!(
            task.kind,
            Kind::ShiftOn
                | Kind::ShiftOff
                | Kind::ExhaustOff
                | Kind::SelfCorrection
                | Kind::ReOrder
        )
    {
        return Ok(());
    }
    let mut intent = task
        .details
        .backup_shift_intent
        .as_ref()
        .unwrap_or(&task.plan)
        .clone();
    let original = &data.plan_conditions;
    let mut entry_slots = task.details.backup_explicit_slots.clone();
    let requested = arrangement_group_transitions(data, &intent);
    let working = backup::forced_work_groups(data);
    if requested
        .iter()
        .any(|(group, &resting)| resting && working.contains(group))
    {
        return Err(veto(FORCED_WORK));
    }
    let mut transitions = if task.product_shift_locked {
        task.details.group_shift_transitions.clone()
    } else {
        requested
    };
    let returning = transitions
        .iter()
        .filter(|(g, r)| !**r && data.group_is_resting(g))
        .map(|(g, _)| g.clone())
        .collect();
    let mut seed = seed_for(data, &intent, &transitions);
    let mut selection = model.select(&seed);
    let mut seen = rustc_hash::FxHashSet::default();
    for _ in 0..MAX_PASSES {
        let group = &selection.group_id;
        let conditions = &selection.conditions;
        let state = (
            group.clone(),
            conditions.clone(),
            intent
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect::<Vec<_>>(),
        );
        if !seen.insert(state) {
            return Err(veto("上下班副表推演出现循环，保留原任务，暂不执行换人"));
        }
        let mut simulation = model.effective(&seed, conditions, Some(group))?;
        if overlay::filter_exhausted_intent(
            data,
            &simulation,
            task,
            &mut intent,
            &mut transitions,
            &entry_slots,
        ) {
            seed = seed_for(data, &intent, &transitions);
            selection = model.select(&seed);
            continue;
        }
        let transition = model.backup.transition(
            model.w,
            data,
            &mut simulation,
            original,
            conditions,
            &seed,
            pending,
        )?;
        let mut entry = Plan::default();
        let activated: Set = model.backup.explicit_slots(original, conditions);
        for slot in activated {
            let Some((room, i)) = split_slot(&slot) else {
                continue;
            };
            let Some(name) = at(&transition, room, i).filter(|n| *n != "Current") else {
                continue;
            };
            set_slot(&mut entry, &simulation.plan, room, i, name);
            entry_slots.insert(slot);
        }
        if !entry.is_empty() {
            record_veto(
                task,
                model,
                original,
                conditions,
                &simulation,
                &returning,
                &entry,
            );
            merge_shift_transition(&mut intent, &entry, &simulation);
            cancel_incidental_returns(&simulation, &mut intent, &entry_slots);
            transitions = if task.product_shift_locked {
                task.details.group_shift_transitions.clone()
            } else {
                retained_transitions(data, &simulation, &intent)
            };
            transitions.extend(arrangement_group_transitions(&simulation, &intent));
            seed = seed_for(data, &intent, &transitions);
        }
        let mut merged = intent.clone();
        merge_shift_transition(&mut merged, &transition, &simulation);
        let effective = model.effective(data, conditions, Some(group))?;
        let reserved = alpha::dorm_task_reservations(&effective, pending);
        let completed = departure::complete_backup_departure(
            &effective,
            &merged,
            &entry_slots,
            &reserved.slots,
        )?;
        for (room, row) in &completed {
            if !room.starts_with("dorm") {
                continue;
            }
            for (i, name) in row.iter().enumerate() {
                let Some(op) = effective.operators.get(name) else {
                    continue;
                };
                let cover = at(&merged, &op.room, op.index).unwrap_or_default();
                if !entry_slots.contains(&alpha_position(&op.room, op.index))
                    || !op.replacement.iter().any(|n| n == cover)
                    || at(&merged, room, i) == Some(name.as_str())
                {
                    continue;
                }
                set_slot(&mut intent, &effective.plan, room, i, name);
                entry_slots.insert(alpha_position(room, i));
            }
        }
        let projected = Projection::new(&effective, &[&completed]);
        let next = model.select(&projected);
        if next.conditions == *conditions && next.group_id == *group {
            task.details.backup_group = Some(group.clone());
            task.details.group_shift_transitions = if task.product_shift_locked {
                transitions
            } else {
                retained_transitions(data, &simulation, &intent)
            };
            task.details
                .group_shift_transitions
                .extend(arrangement_group_transitions(&simulation, &completed));
            task.details.backup_explicit_slots = entry_slots;
            // TS compares serialized plans here, including property order.
            if conditions == original
                && *group == data.backup_group
                && completed.iter().eq(intent.iter())
            {
                task.plan = intent;
                task.details.backup_shift_intent = None;
                task.details.backup_shift_conditions = None;
            } else {
                task.details.backup_shift_intent = Some(intent);
                task.details.backup_shift_conditions = Some(conditions.clone());
                task.plan = strip_current(completed);
            }
            return Ok(());
        }
        selection = next;
    }
    Err(veto("上下班副表推演未收敛，保留原任务，暂不执行换人"))
}
