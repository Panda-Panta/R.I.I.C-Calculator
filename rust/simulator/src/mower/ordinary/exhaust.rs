//! Exhaustion policy from Mower e6c06a5b1 (MIT, Copyright 2021 Nano).
use super::super::{
    backup::forced_work_groups,
    data::{Data, Op, dorm_candidate_mood_for_op},
    queue::{Kind, Task},
};
use crate::Set;

/// Exhaustion is a property of the anchored group, not a borrowed column.
pub fn exhaust_groups(data: &Data) -> Set {
    data.operators
        .values()
        .filter(|op| {
            op.exhaust_require
                && !op.group.is_empty()
                && op.has_normal_shift()
                && !op.room.starts_with("dorm")
        })
        .map(|op| op.group.clone())
        .collect()
}

/// A backup or an observed charge can invalidate a queued ordinary request.
/// Every requested group needs an eligible anchor. A shared member following a
/// requested group does not create an additional request.
pub fn ordinary_coordination_needed(data: &Data, names: &[String]) -> bool {
    if names.is_empty() {
        return false;
    }
    let working = forced_work_groups(data);
    let exhausted = exhaust_groups(data);
    let eligible = |op: &Op| {
        op.is_high()
            && (op.has_normal_shift() || op.independent_rest())
            && (op.group.is_empty()
                || (data.is_group_shift_anchor(op)
                    && !working.contains(&op.group)
                    && !exhausted.contains(&op.group)))
            && !op.is_resting()
            && !(op.resting_priority == "standby" && data.is_standby(&op.name))
            && !matches!(op.room.as_str(), "factory" | "train")
            && !matches!(op.current_room.as_str(), "factory" | "train")
            && !data.busy_resting_names.contains(&op.name)
            && !data.reserved_product_replacements.contains(&op.name)
            && !op.exhaust_require
            && !op.workaholic
            && !data.is_free_blacklisted(&op.name)
            && dorm_candidate_mood_for_op(data, op)
                .is_some_and(|m| super::ranking::at_rest_threshold(op, m, &data.policy))
    };
    let mut any = false;
    let mut groups = Set::default();
    for name in names {
        let Some(op) = data.operators.get(name) else {
            continue;
        };
        if !op.is_high() || op.room.starts_with("dorm") || op.workaholic {
            continue;
        }
        if op.multi_group() {
            if !op.independent_rest() && op.shift_group.is_empty() {
                continue;
            }
            if names.iter().any(|other| {
                other != name
                    && data.operators.get(other).is_some_and(|peer| {
                        !peer.group.is_empty()
                            && op.group_bindings.iter().any(|b| b.group == peer.group)
                    })
            }) {
                continue;
            }
        }
        any = true;
        if op.group.is_empty() {
            if !eligible(op) {
                return false;
            }
        } else if groups.insert(op.group.clone())
            && !data.shift_group_members(&op.group).iter().any(|n| {
                data.operators
                    .get(n)
                    .is_some_and(|member| member.group == op.group && eligible(member))
            })
        {
            return false;
        }
    }
    any
}

/// A retained failure still owns the request, even when dispatch ignores it.
pub fn pending_exhaust_index(tasks: &[Task], name: &str) -> Option<usize> {
    tasks
        .iter()
        .position(|t| t.kind == Kind::ExhaustOff && t.metadata.split(',').any(|part| part == name))
}

pub fn pending_exhaust<'a>(tasks: &'a [Task], name: &str) -> Option<&'a Task> {
    pending_exhaust_index(tasks, name).map(|i| &tasks[i])
}
