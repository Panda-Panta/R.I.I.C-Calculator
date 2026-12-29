//! Compute one backup transition in a private projection. The old physical
//! locations remain authoritative until the scheduler runs the accepted task.
use super::{
    super::{
        alpha::{
            alpha_correct_group_dorms, alpha_position, alpha_rebalance_dorms,
            dorm_task_reservations,
        },
        data::{Data, Dorm, Op},
        preview::{
            RecoveryBlocked, complete_departed_recovery, merge_plan_overlay,
            merge_shift_transition, strip_current,
        },
        queue::Task,
        rooms::project_arrangements,
        runtime::RuntimeError,
    },
    Backup,
    replacements::{assign, explicit, joins_resting, preserve, preserve_joins},
};
use crate::{Plan, Set, World, compile};
use anyhow::Result;

fn same_role(old: Option<&Op>, new: Option<&Op>) -> bool {
    match (old, new) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            a.group == b.group
                && a.replacement == b.replacement
                && a.group_bindings
                    .iter()
                    .map(|g| (&g.group, &g.replacement))
                    .eq(b.group_bindings.iter().map(|g| (&g.group, &g.replacement)))
        }
        _ => false,
    }
}

fn bed_plan<'a>(data: &'a Data, bed: &Dorm) -> (Option<&'a String>, Option<&'a String>) {
    let name = data
        .plan
        .get(&bed.position.0)
        .and_then(|row| row.get(bed.position.1));
    let group = name.and_then(|n| data.operators.get(n)).map(|op| &op.group);
    (name, group)
}

fn same_beds(a: &Data, b: &Data) -> bool {
    let empty = Set::default();
    a.dorm_order == b.dorm_order
        && a.dorms.len() == b.dorms.len()
        && a.dorms.iter().zip(&b.dorms).all(|(x, y)| {
            x.position == y.position
                && x.name == y.name
                && bed_plan(a, x) == bed_plan(b, y)
                && a.effective_free_slot(x, &empty, &empty)
                    == b.effective_free_slot(y, &empty, &empty)
        })
}

fn explicit_slots(task: &Plan) -> impl Iterator<Item = String> + '_ {
    task.iter().flat_map(|(room, row)| {
        row.iter()
            .enumerate()
            .filter(|(_, n)| n.as_str() != "Current")
            .map(move |(index, _)| alpha_position(room, index))
    })
}

impl Backup {
    pub fn explicit_slots(&self, original: &[bool], conditions: &[bool]) -> Set {
        self.tables
            .plans
            .iter()
            .enumerate()
            .filter(|(i, _)| !original[*i] && conditions[*i])
            .flat_map(|(_, p)| explicit_slots(&p.task))
            .collect()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn transition(
        &self,
        w: &World,
        previous: &Data,
        next: &mut Data,
        original: &[bool],
        conditions: &[bool],
        recovery: &Data,
        pending: &[Task],
    ) -> Result<Plan> {
        if self.noop {
            return Ok(Plan::default());
        }
        let mut transition = Plan::default();
        let mut group_positions = Set::default();
        let mut replacement_positions = vec![];
        let mut joining = Set::default();
        let protected: Set = previous
            .busy_resting_names
            .iter()
            .chain(&next.busy_resting_names)
            .cloned()
            .collect();
        let plans = &self.tables.plans;
        let restored: Set = plans
            .iter()
            .enumerate()
            .filter(|(i, _)| original[*i] && !conditions[*i])
            .flat_map(|(_, p)| explicit_slots(&p.task))
            .collect();

        for (room, names) in &next.plan {
            let dorm = room.starts_with("dorm");
            for (index, name) in names.iter().enumerate() {
                if dorm && name == "Free" {
                    continue;
                }
                let old_name = previous.plan.get(room).and_then(|row| row.get(index));
                let old = old_name.and_then(|n| previous.operators.get(n));
                let op = next.operators.get(name);
                let same = old_name == Some(name);
                if same
                    && same_role(old, op)
                    && !(restored.contains(&alpha_position(room, index))
                        && op.is_some_and(|o| o.current_room.is_empty() || o.is_resting()))
                {
                    continue;
                }
                if let Some(owner) = op {
                    if joins_resting(previous, next, owner, &protected) {
                        replacement_positions.push((room.clone(), index));
                        joining.insert(name.clone());
                        continue;
                    }
                    if let Some(prior) = previous.operators.get(name)
                        && prior.is_high()
                        && (same || owner.current_room.is_empty() || owner.is_resting())
                        && (same || !dorm)
                        && (next.current_operator(room, index).is_some()
                            || !owner.current_room.is_empty()
                            || owner.time_stamp_micros.is_some())
                        && prior.group == owner.group
                        && prior.room == owner.room
                        && prior
                            .group_bindings
                            .iter()
                            .map(|b| &b.group)
                            .eq(owner.group_bindings.iter().map(|b| &b.group))
                    {
                        replacement_positions.push((room.clone(), index));
                        continue;
                    }
                    if dorm && !owner.group.is_empty() {
                        group_positions.insert(alpha_position(room, index));
                        continue;
                    }
                }
                if let Some(actual) = next.current_operator(room, index)
                    && (actual.name == *name
                        || op.is_some_and(|o| o.replacement.contains(&actual.name))
                            && !next.excluded_candidates.contains(&actual.name))
                {
                    continue;
                }
                assign(&mut transition, next, room, index, name);
            }
        }
        for (_, p) in plans
            .iter()
            .enumerate()
            .filter(|(i, _)| original[*i] && !conditions[*i])
        {
            for (room, names) in &p.task {
                let Some(planned) = next.plan.get(room) else {
                    continue;
                };
                for (index, name) in names.iter().enumerate() {
                    if name != "Current"
                        && index < planned.len()
                        && !replacement_positions
                            .iter()
                            .any(|(r, j)| r == room && *j == index)
                    {
                        assign(&mut transition, next, room, index, &planned[index]);
                    }
                }
            }
        }
        let entering = || {
            plans
                .iter()
                .enumerate()
                .filter(|(i, _)| !original[*i] && conditions[*i])
                .map(|(_, p)| p)
        };
        for plan in entering() {
            let snapshot = self.snapshot(w, conditions, &next.backup_group)?;
            compile::assert_backup_task_rooms(&snapshot.schedule["sourceWorkspace"], &plan.task)?;
            merge_plan_overlay(&mut transition, &plan.task, next);
            for key in explicit_slots(&plan.task) {
                group_positions.shift_remove(&key);
            }
        }
        let mut departing = Set::default();
        for plan in entering() {
            for (room, row) in &plan.task {
                if room.starts_with("dorm") {
                    continue;
                }
                for (index, name) in row.iter().enumerate() {
                    if let Some(owner) = next
                        .plan
                        .get(room)
                        .and_then(|r| r.get(index))
                        .and_then(|n| next.operators.get(n))
                        && !protected.contains(&owner.name)
                        && !next.is_run_order_replacement(name)
                        && next.replacement_candidates(owner).contains(name)
                        && transition.get(room).and_then(|r| r.get(index)) == Some(name)
                    {
                        departing.insert(owner.name.clone());
                    }
                }
            }
        }
        // Admission precedes cover preservation. The pending caller's intent
        // cannot be counted as a bed which is already free.
        if !complete_departed_recovery(next, &mut transition, &departing, pending, &Set::default())
        {
            let projection = project_arrangements(next, &[&transition]);
            let reserved = dorm_task_reservations(&projection, pending);
            return Err(RecoveryBlocked {
                names: departing.into_iter().collect(),
                projection,
                explicit_slots: self.explicit_slots(original, conditions),
                reserved_slots: reserved.slots,
                message: "绑组依赖未解除，挂起换班，等待离岗成员的恢复床位".into(),
                reserved_names: reserved.names,
            }
            .into());
        }
        if !group_positions.is_empty() {
            alpha_correct_group_dorms(next, &mut transition, Some(&group_positions));
        }
        let preserved = if joining.is_empty() {
            preserve(
                next,
                &mut transition,
                &replacement_positions,
                &recovery.dorms,
            )
        } else {
            preserve_joins(
                next,
                &mut transition,
                &replacement_positions,
                &recovery.dorms,
                &joining,
                pending,
                &protected,
            )
        };
        if !preserved {
            return Err(RuntimeError::Preview("副表替班或恢复床位不可用，暂缓切表".into()).into());
        }
        if !same_beds(recovery, next) {
            let mut migration = project_arrangements(next, &[&transition]);
            let reserved = transition
                .values()
                .flatten()
                .filter(|n| explicit(n))
                .cloned()
                .collect();
            let slots = explicit_slots(&transition).collect();
            let plan = alpha_rebalance_dorms(&mut migration, &recovery.dorms, &reserved, &slots)?;
            next.dorms = migration.dorms;
            merge_shift_transition(&mut transition, &plan, next);
        }
        for (room, row) in &mut transition {
            if room.starts_with("dorm") {
                for (index, name) in row.iter_mut().enumerate() {
                    if explicit(name)
                        && next.rest_mood_complete(name)
                        && next
                            .current_operator(room, index)
                            .is_none_or(|op| op.name != *name)
                    {
                        *name = "Current".into();
                    }
                }
            }
        }
        Ok(strip_current(transition))
    }
}
