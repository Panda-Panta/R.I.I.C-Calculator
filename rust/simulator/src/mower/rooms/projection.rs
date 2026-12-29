use super::concrete;
use crate::Plan;
use crate::mower::data::{Data, arrangement_group_transitions, commit_group_shifts};
use rustc_hash::FxHashMap;

/// Apply each plan in order. Remove outgoing occupants before inserting arrivals:
/// the same operator may be moved to a different room in the same operation.
pub fn project_arrangements(data: &Data, plans: &[&Plan]) -> Data {
    let mut projected = data.clone_for_projection();
    if plans.is_empty() {
        return projected;
    }

    for &plan in plans {
        let transitions = arrangement_group_transitions(&projected, plan);
        for op in projected.operators.values_mut() {
            if op.current_index >= 0
                && plan
                    .get(&op.current_room)
                    .and_then(|row| row.get(op.current_index as usize))
                    .is_some_and(|name| name != "Current")
            {
                if projected.alpha {
                    op.set_projected_position("", -1);
                    op.temporary_dorm_fill = false;
                } else {
                    op.set_position("", -1);
                }
            }
        }
        for (room, row) in plan {
            for (index, name) in row.iter().enumerate() {
                if !concrete(name) {
                    continue;
                }
                if let Some(op) = projected.operators.get_mut(name) {
                    if projected.alpha {
                        op.set_projected_position(room, index as i32);
                        op.rest_mood_release_limit = None;
                        if !room.starts_with("dorm") {
                            op.temporary_dorm_fill = false;
                        }
                    } else {
                        op.set_position(room, index as i32);
                    }
                }
            }
        }
        if projected.alpha {
            commit_group_shifts(&mut projected, &transitions);
        }
        restore_timers(&mut projected);
    }
    projected
}

/// Reattach the live timer of each previously observed resident. This step
/// is shared by the preview journal and the pure arrangement projection.
pub(crate) fn restore_timers(data: &mut Data) {
    if data.dorms.is_empty() && data.group_dorms.is_empty() {
        return;
    }
    let mut timers = FxHashMap::default();
    for (index, bed) in data.all_dorms().enumerate() {
        if !bed.name.is_empty()
            && let Some(id) = data.operators.get_index_of(&bed.name)
        {
            // The last reservation for a given name wins.
            timers.insert(id, (index, bed.time_micros));
        }
    }
    // First registration wins on a position collision, as in current_operator.
    let mut present = FxHashMap::default();
    for (id, op) in data.operators.values().enumerate() {
        if op.is_resting() && op.current_index >= 0 {
            present
                .entry((op.current_room.as_str(), op.current_index as usize))
                .or_insert(id);
        }
    }
    let regular = data.dorms.len();
    let bed_at = |i: usize| {
        if i < regular {
            &data.dorms[i]
        } else {
            &data.group_dorms[i - regular]
        }
    };
    // The old positions are invariant, including when regular and group beds
    // share coordinates. Compute the timer before clearing the old rows.
    let mut assigned = Vec::with_capacity(regular + data.group_dorms.len());
    for (i, bed) in data.all_dorms().enumerate() {
        let next = present
            .get(&(bed.position.0.as_str(), bed.position.1))
            .and_then(|&id| {
                let op = data.operators.get_index(id)?.1;
                let eligible = if i < regular {
                    data.recovery_regular_dorm(bed, &op.name)
                } else {
                    data.recovery_group_dorm_bed(bed, &op.name)
                };
                if !eligible {
                    return None;
                }
                let due = timers.get(&id).and_then(|&(previous, due)| {
                    if !data.alpha || bed_at(previous).position == bed.position {
                        due
                    } else {
                        None
                    }
                });
                Some((id, due))
            });
        assigned.push(next);
    }
    for (bed, next) in data
        .dorms
        .iter_mut()
        .chain(&mut data.group_dorms)
        .zip(assigned)
    {
        if let Some((id, time)) = next {
            let name = &data
                .operators
                .get_index(id)
                .expect("present operator")
                .1
                .name;
            if &bed.name != name {
                bed.name.clone_from(name);
            }
            bed.time_micros = time;
        } else {
            bed.reset();
        }
    }
}
