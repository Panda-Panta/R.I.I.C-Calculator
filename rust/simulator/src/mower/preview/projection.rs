//! The live observation adapter and a private preview have different lifetimes.
//! In particular a temporary dorm resident moved between beds keeps that flag
//! until the step's admissions have been classified.
use super::*;
use data::commit_group_shifts;
use std::ops::{Deref, DerefMut};

/// Return the temporary roster on every exit, including vetoes and nested
/// admission checks. A retained failure takes ownership of its proof instead.
pub(super) struct Projection(Option<Data>);

impl Projection {
    pub fn new(data: &Data, plans: &[&Plan]) -> Self {
        Self::from(rooms::project_arrangements(data, plans))
    }

    // Only the consuming conversion leaves the guard empty.
    pub fn into_data(mut self) -> Data {
        self.0.take().unwrap()
    }
}

impl From<Data> for Projection {
    fn from(data: Data) -> Self {
        Self(Some(data))
    }
}

impl Deref for Projection {
    type Target = Data;
    fn deref(&self) -> &Data {
        self.0.as_ref().unwrap()
    }
}

impl DerefMut for Projection {
    fn deref_mut(&mut self) -> &mut Data {
        self.0.as_mut().unwrap()
    }
}

impl Drop for Projection {
    fn drop(&mut self) {
        if let Some(data) = self.0.take() {
            data.release_projection();
        }
    }
}

fn fill_assignment(task: &Task, room: &str, i: usize, name: &str) -> bool {
    matches!(task.kind, Kind::FillDorm | Kind::ReleaseDorm)
        || task.simple_dorm_fill
        || at(&task.details.dorm_fill_plan, room, i).is_some_and(|n| n == name || n == "Free")
        || task
            .details
            .dorm_fill_plan
            .values()
            .flatten()
            .any(|n| n == name)
}

fn record_admission(
    data: &mut Data,
    task: &Task,
    name: &str,
    old_room: &str,
    old_index: i32,
    room: &str,
    index: usize,
) {
    let Some(op) = data.operators.get(name) else {
        return;
    };
    let incoming = !op.temporary_dorm_fill
        && !op.is_high()
        && !old_room.starts_with("dorm")
        && (old_room != room || old_index != index as i32);
    let departure =
        op.temporary_dorm_fill && matches!(task.kind, Kind::ShiftOff | Kind::ExhaustOff);
    if !incoming && !departure {
        return;
    }
    if fill_assignment(task, room, index, name) {
        if incoming && data.dynamic_dorm_position(room, index, "") {
            data.operators[name].temporary_dorm_fill = true;
        }
    } else if departure {
        data.operators[name].temporary_dorm_fill = false;
    }
}

pub fn record_dorm_admission_single(
    data: &mut Data,
    task: &Task,
    name: &str,
    old_room: &str,
    old_index: i32,
) {
    for (room, row) in &task.plan {
        if !room.starts_with("dorm") {
            continue;
        }
        for (index, n) in row.iter().enumerate() {
            if n == name {
                record_admission(data, task, name, old_room, old_index, room, index);
            }
        }
    }
}

pub(super) fn apply_step(
    projected: &mut Data,
    step: &Task,
    transitions: &Map<bool>,
    fixed_groups: bool,
) {
    let mut admissions = Vec::new();
    for (room, row) in &step.plan {
        if !room.starts_with("dorm") {
            continue;
        }
        for (i, name) in row.iter().enumerate() {
            let Some(op) = projected.operators.get(name) else {
                continue;
            };
            if op.temporary_dorm_fill || !op.is_high() && !op.is_resting() {
                admissions.push((room, i, name, op.current_room.clone(), op.current_index));
            }
        }
    }
    projected.pending_group_transitions.clear();
    let alpha = projected.alpha;
    for op in projected.operators.values_mut() {
        if alpha {
            if op.current_room != op.dorm_mood_fallback {
                op.dorm_mood_fallback.clear();
                op.dorm_mood_peers.clear();
            }
            if !op.current_room.is_empty() {
                op.rest_mood_release_limit = None;
            }
            if !op.is_resting() {
                op.temporary_dorm_fill = false;
            }
        }
        if at(&step.plan, &op.current_room, op.current_index).is_some_and(|name| name != "Current")
        {
            if alpha {
                op.set_projected_position("", -1)
            } else {
                op.set_position("", -1)
            }
        }
    }
    for (room, row) in &step.plan {
        for (i, name) in row.iter().enumerate() {
            let Some(op) = projected.operators.get_mut(name) else {
                continue;
            };
            if alpha {
                op.set_projected_position(room, i as i32);
                op.rest_mood_release_limit = None;
            } else {
                op.set_position(room, i as i32);
            }
        }
    }
    if alpha {
        if fixed_groups {
            data::commit_fixed_group_shifts(projected, transitions);
        } else {
            commit_group_shifts(projected, transitions);
        }
        for op in projected.operators.values_mut() {
            if op.temporary_dorm_fill && !op.is_resting() {
                op.temporary_dorm_fill = false;
            }
        }
    }
    rooms::restore_timers(projected);
    projected.recovery_order_version += 1;
    for (room, i, name, old_room, old_index) in admissions {
        record_admission(projected, step, name, &old_room, old_index, room, i);
    }
}

#[derive(PartialEq, Eq)]
pub(super) struct DormLayout {
    order: Vec<String>,
    beds: Vec<BedLayout>,
}
#[derive(PartialEq, Eq)]
struct BedLayout {
    slot: (String, usize),
    primary: String,
    group: String,
    free: bool,
    name: String,
    tier: Option<u8>,
}
/// Use layout and recovery tier for reordering, independent of elapsed time.
pub(super) fn dorm_layout(data: &Data) -> DormLayout {
    let empty = Set::default();
    let beds = data
        .dorms
        .iter()
        .map(|b| {
            let primary = at(&data.plan, &b.position.0, b.position.1).unwrap_or_default();
            BedLayout {
                slot: b.position.clone(),
                primary: primary.into(),
                group: data
                    .operators
                    .get(primary)
                    .map(|op| op.group.clone())
                    .unwrap_or_default(),
                free: data.effective_free_slot(b, &empty, &empty),
                name: b.name.clone(),
                tier: (!b.name.is_empty()).then(|| alpha::alpha_resting_tier(data, &b.name)),
            }
        })
        .collect();
    DormLayout {
        order: data.dorm_order.clone(),
        beds,
    }
}

fn pos(op: Option<&Op>) -> (&str, i32) {
    op.map_or(("", -1), |o| (&o.current_room, o.current_index))
}

/// Build the smallest physical change set, including an unfilled slot that
/// stayed physically empty. Room order follows the new effective plan.
pub(super) fn delta(before: &Data, after: &Data, unresolved: &Set) -> Plan {
    // Index both rosters by the effective layout's dense slot numbers. This
    // preserves room order even across a backup swap and avoids hashing every
    // (room, index) pair or formatting keys for slots that were never vacated.
    #[derive(Default, Clone, Copy)]
    struct Slot<'a> {
        occupants: [Option<&'a str>; 2],
        vacant: bool,
    }
    impl Slot<'_> {
        fn changed(&self) -> bool {
            self.vacant || self.occupants[0] != self.occupants[1]
        }
    }
    let mut offsets = Vec::with_capacity(after.plan.len());
    let mut count = 0;
    for row in after.plan.values() {
        offsets.push(count);
        count += row.len();
    }
    let locate = |room: &str, i: usize| {
        let (r, _, row) = after.plan.get_full(room)?;
        (i < row.len()).then(|| offsets[r] + i)
    };
    let mut slots = vec![Slot::default(); count];
    for (side, data) in [before, after].into_iter().enumerate() {
        for op in data.operators.values() {
            if op.current_index >= 0
                && !op.current_room.is_empty()
                && let Some(slot) = locate(&op.current_room, op.current_index as usize)
            {
                // The first registered occupant wins on a transient collision.
                slots[slot].occupants[side].get_or_insert(&op.name);
            }
        }
    }
    for key in unresolved {
        if let Some((room, i)) = split_slot(key)
            && let Some(slot) = locate(room, i)
        {
            slots[slot].vacant = true;
        }
    }
    let mut plan = Plan::default();
    for ((room, row), start) in after.plan.iter().zip(offsets) {
        let changes = &slots[start..start + row.len()];
        if changes.iter().any(Slot::changed) {
            let targets = changes
                .iter()
                .map(|s| {
                    if s.changed() {
                        s.occupants[1].unwrap_or("Free")
                    } else {
                        "Current"
                    }
                    .to_owned()
                })
                .collect();
            plan.insert(room.clone(), targets);
        }
    }
    plan
}

/// Do not mark an intended departure as executed when the only remaining
/// change is a rearrangement of temporary residents.
pub(super) fn cancelled_shift(
    data: &Data,
    simulation: &Data,
    task: &Task,
    intent: &Plan,
    conditions: &[bool],
    coalesced: &[Task],
    plan: &Plan,
) -> bool {
    if !data.alpha
        || !matches!(task.kind, Kind::ShiftOff | Kind::ExhaustOff)
        || data.plan_conditions != conditions
        || coalesced.iter().any(|t| t.kind != Kind::FillDorm)
        || plan.values().flatten().any(|n| n == "Free" || n.is_empty())
    {
        return false;
    }
    let mut changed = false;
    for (name, old) in &data.operators {
        let next = simulation.operators.get(name);
        if pos(Some(old)) != pos(next) {
            changed = true;
            if old.is_high()
                || !old.is_resting()
                || next.is_none_or(|op| op.is_high() || !op.is_resting() || !op.temporary_dorm_fill)
            {
                return false;
            }
        }
    }
    if !changed
        || simulation
            .operators
            .iter()
            .any(|(name, op)| !data.operators.contains_key(name) && pos(Some(op)) != ("", -1))
    {
        return false;
    }
    let projected = Projection::new(data, &[intent]);
    let mut has_target = false;
    for op in data.operators.values() {
        if !op.is_high()
            || op.room.starts_with("dorm")
            || op.current_room.is_empty()
            || op.is_resting()
        {
            continue;
        }
        let Some(next) = projected.operators.get(&op.name) else {
            continue;
        };
        if !next.current_room.is_empty() && !next.is_resting() {
            continue;
        }
        has_target = true;
        if pos(simulation.operators.get(&op.name)) != pos(Some(op)) {
            return false;
        }
    }
    has_target
}
