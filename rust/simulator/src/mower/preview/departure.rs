//! A denied admission retains the prospective roster. Looking only at the
//! live roster cannot distinguish a reserved bed from an impossible transfer.
use super::*;
use data::{
    dorm_candidate_mood, has_resting_mood, resting_binding_groups, resting_mood,
    shared_replacements,
};
use projection::Projection;

#[derive(Debug)]
pub struct RecoveryBlocked {
    pub names: Vec<String>,
    pub projection: Data,
    pub explicit_slots: Set,
    pub reserved_slots: Set,
    pub message: String,
    pub reserved_names: Set,
}
impl std::fmt::Display for RecoveryBlocked {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for RecoveryBlocked {}

pub(super) fn missing_departed_recovery<'a>(
    data: &'a Data,
    names: impl IntoIterator<Item = &'a String> + 'a,
) -> impl Iterator<Item = &'a String> + 'a {
    names.into_iter().filter(|name| {
        let Some(op) = data.operators.get(*name) else {
            return false;
        };
        !op.workaholic
            && !op.room.starts_with("dorm")
            && op.current_room.is_empty()
            && !data.rest_mood_complete(name)
            && dorm_candidate_mood(data, name).is_none_or(|mood| mood < op.upper_limit)
    })
}

/// A correction and a backup transition both need a feasible admission for
/// every actual departure. Stage all assignments before editing the plan.
pub fn complete_departed_recovery(
    data: &Data,
    plan: &mut Plan,
    names: &Set,
    pending: &[Task],
    reserved_slots: &Set,
) -> bool {
    // An untouched occupant cannot need a bed. Projection first removes
    // changed slots, then assigns each named worker to a nonempty room.
    if names.is_empty()
        || !plan.contains_key("")
            && names.iter().all(|name| {
                data.operators.get(name).is_none_or(|op| {
                    op.workaholic
                        || op.room.starts_with("dorm")
                        || !op.current_room.is_empty()
                            && at(plan, &op.current_room, op.current_index)
                                .is_none_or(|n| n == "Current")
                        || !matches!(name.as_str(), "" | "Current" | "Free")
                            && plan.values().any(|row| row.contains(name))
                })
            })
    {
        return true;
    }
    let mut projected = Projection::new(data, &[plan]);
    let missing: Vec<_> = missing_departed_recovery(&projected, names)
        .cloned()
        .collect();
    if missing.is_empty() {
        return true;
    }
    let mut reserved = alpha::dorm_task_reservations(&projected, pending);
    if missing.iter().any(|n| reserved.names.contains(n)) {
        return false;
    }
    reserved.slots.extend(reserved_slots.iter().cloned());
    for (room, row) in &*plan {
        if !room.starts_with("dorm") {
            continue;
        }
        for (i, n) in row.iter().enumerate() {
            if n != "Current" {
                reserved.slots.insert(alpha::alpha_position(room, i));
            }
        }
    }
    let groups = missing
        .iter()
        .map(|n| projected.operators[n].group.clone())
        .collect();
    let Some(beds) = alpha::assign_dorm_group(
        &mut projected,
        &missing,
        Some(&groups),
        None,
        plan,
        &reserved.slots,
    ) else {
        return false;
    };
    for bed in beds {
        set_slot(
            plan,
            &projected.plan,
            &bed.position.0,
            bed.position.1,
            &bed.name,
        );
    }
    true
}

fn can_cover(data: &Data, op: &Op, other: &str) -> bool {
    if op.multi_group() {
        let groups = resting_binding_groups(data, op, &Map::default());
        shared_replacements(op, &groups)
            .iter()
            .any(|name| name == other)
    } else {
        op.replacement.iter().any(|name| name == other)
    }
}

/// An idle worker alone does not prove interrupted recovery. Require both
/// group rest and an explicit cover at the worker's original post.
pub fn covered_recovery_pending(data: &Data, op: &Op) -> bool {
    if !data.alpha
        || !op.is_high()
        || op.workaholic
        || op.room.starts_with("dorm")
        || !op.current_room.is_empty() && !op.is_resting()
        || op.group.is_empty()
        || !data.group_is_resting(&op.group)
        || has_resting_mood(Some(op), data.now_micros)
            && resting_mood(Some(op), data.now_micros) >= op.upper_limit
        || data.rest_mood_complete(&op.name)
    {
        return false;
    }
    let Some(cover) = data.current_operator(&op.room, op.index) else {
        return false;
    };
    !data.is_run_order_replacement(&cover.name)
        && can_cover(data, op, &cover.name)
        && !data.excluded_candidates.contains(&cover.name)
        && data.backup_explicit_tasks.iter().any(|p| {
            at(p, &op.room, op.index) == Some(cover.name.as_str())
                && !p
                    .iter()
                    .any(|(room, row)| !room.starts_with("dorm") && row.contains(&op.name))
        })
}

/// Complete explicit primary-to-cover departures. A primary transferred to
/// another work slot or an untouched group peer has no new bed claim here.
pub(super) fn complete_backup_departure(
    data: &Data,
    plan: &Plan,
    explicit_slots: &Set,
    reserved_slots: &Set,
) -> Result<Plan> {
    if !data.alpha || explicit_slots.is_empty() {
        return Ok(plan.clone());
    }
    let mut projected = Projection::new(data, &[plan]);
    let mut required = Set::default();
    for slot in explicit_slots {
        let Some((room, i)) = split_slot(slot) else {
            continue;
        };
        if room.is_empty() || room.starts_with("dorm") {
            continue;
        }
        let Some(primary) = at(&data.plan, room, i).and_then(|name| data.operators.get(name))
        else {
            continue;
        };
        let Some(target) = at(plan, room, i) else {
            continue;
        };
        let Some(next) = projected.operators.get(&primary.name) else {
            continue;
        };
        if !primary.is_high()
            || primary.workaholic
            || primary.room != room
            || primary.index != i as i32
            || target.is_empty()
            || data.is_run_order_replacement(target)
            || !can_cover(&projected, next, target)
            || !next.current_room.is_empty()
            || projected.rest_mood_complete(&primary.name)
        {
            continue;
        }
        if primary.current_room == room && primary.current_index == i as i32
            || covered_recovery_pending(data, primary)
        {
            required.insert(primary.name.clone());
        }
    }
    if required.is_empty() {
        return Ok(plan.clone());
    }
    let names: Vec<_> = required.into_iter().collect();
    let groups = names
        .iter()
        .map(|n| projected.operators[n].group.clone())
        .filter(|g| !g.is_empty())
        .collect();
    let protected = reserved_slots
        .iter()
        .chain(explicit_slots)
        .cloned()
        .collect();
    let Some(beds) = alpha::assign_dorm_group(
        &mut projected,
        &names,
        Some(&groups),
        None,
        &Plan::default(),
        &protected,
    ) else {
        return Err(RecoveryBlocked {
            names,
            projection: projected.into_data(),
            explicit_slots: explicit_slots.clone(),
            reserved_slots: reserved_slots.clone(),
            message: NO_BED.into(),
            reserved_names: Set::default(),
        }
        .into());
    };
    let mut combined = plan.clone();
    for bed in beds {
        set_slot(
            &mut combined,
            &projected.plan,
            &bed.position.0,
            bed.position.1,
            &bed.name,
        );
    }
    let final_data = Projection::new(data, &[&combined]);
    let optional = alpha::standby_candidates(&projected, &names);
    if names.iter().any(|n| {
        !optional.contains(n)
            && !final_data.operators[n].is_resting()
            && !final_data.rest_mood_complete(n)
    }) || explicit_slots
        .iter()
        .filter_map(|s| split_slot(s))
        .any(|(room, index)| at(plan, room, index) != at(&combined, room, index))
    {
        return Err(veto(NO_BED));
    }
    Ok(combined)
}
