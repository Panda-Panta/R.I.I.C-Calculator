//! The live observation adapter and a private preview have different lifetimes.
//! In particular a temporary dorm resident moved between beds keeps that flag
//! until the step's admissions have been classified.
use super::*;
use data::commit_group_shifts;
use std::ops::{Deref, DerefMut};

/// Return the temporary roster on every exit, including vetoes and nested
/// admission checks. A retained failure takes ownership of its proof instead.
pub(super) struct Projection {
    data: Option<Data>,
    fixed: bool,
}

impl Projection {
    pub fn new(data: &Data, plans: &[&Plan]) -> Self {
        Self::from(rooms::project_arrangements(data, plans))
    }

    pub fn for_cycle(data: &Data, private: bool) -> Self {
        if private && data.has_fixed_roster() {
            Self {
                data: Some(data.clone_for_fixed_projection()),
                fixed: true,
            }
        } else {
            Self::new(data, &[])
        }
    }

    // Only the consuming conversion leaves the guard empty.
    pub fn into_data(mut self) -> Data {
        self.data.take().unwrap()
    }
}

impl From<Data> for Projection {
    fn from(data: Data) -> Self {
        Self {
            data: Some(data),
            fixed: false,
        }
    }
}

impl Deref for Projection {
    type Target = Data;
    fn deref(&self) -> &Data {
        self.data.as_ref().unwrap()
    }
}

impl DerefMut for Projection {
    fn deref_mut(&mut self) -> &mut Data {
        self.data.as_mut().unwrap()
    }
}

impl Drop for Projection {
    fn drop(&mut self) {
        if let Some(data) = self.data.take() {
            if self.fixed {
                data.release_fixed_projection();
            } else {
                data.release_projection();
            }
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
    was_resting: bool,
    room: &str,
    index: usize,
) {
    let Some(op) = data.operators.get(name) else {
        return;
    };
    // Every target here is a dorm. If the previous room was not a dorm,
    // the previous coordinate was necessarily different.
    debug_assert!(room.starts_with("dorm"));
    let incoming = !op.temporary_dorm_fill && !op.is_high() && !was_resting;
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
    _old_index: i32,
) {
    for (room, row) in &task.plan {
        if !room.starts_with("dorm") {
            continue;
        }
        for (index, n) in row.iter().enumerate() {
            if n == name {
                record_admission(data, task, name, old_room.starts_with("dorm"), room, index);
            }
        }
    }
}

// The built-in operator catalog fits the live roster's eight membership
// words. Larger or changing layouts keep the unrestricted projection path.
const WORDS: usize = 8;
#[derive(Default)]
pub(super) struct Affected([u64; WORDS]);

impl Affected {
    pub fn new(data: &Data, simple: bool) -> Option<Self> {
        (simple && data.has_fixed_roster() && data.operators.len() <= 64 * WORDS)
            .then(Self::default)
    }

    fn include(&mut self, id: usize) -> bool {
        let word = &mut self.0[id / 64];
        let mask = 1 << (id % 64);
        let new = *word & mask == 0;
        *word |= mask;
        new
    }

    /// Membership is read from the unchanged original roster. Every mover
    /// remains in this set for the rest of the transaction, including moves
    /// to an unmentioned source room and moves back to the original slot.
    pub fn observe(&mut self, before: &Data, plan: &Plan) {
        for (room, row) in plan {
            for id in before.resident_ids(room) {
                self.include(id);
            }
            for name in row {
                let Some((id, _, op)) = before.operators.get_full(name) else {
                    continue;
                };
                if self.include(id) && !op.current_room.is_empty() {
                    // Moving the first occupant can expose a second registration
                    // in the same slot even if its room is absent from this plan.
                    for other in before.resident_ids(&op.current_room) {
                        self.include(other);
                    }
                }
            }
        }
    }

    fn ids(&self) -> impl Iterator<Item = usize> + '_ {
        self.0.iter().enumerate().flat_map(|(word, &bits)| {
            let mut bits = bits;
            std::iter::from_fn(move || {
                if bits == 0 {
                    return None;
                }
                let id = word * 64 + bits.trailing_zeros() as usize;
                bits &= bits - 1;
                Some(id)
            })
        })
    }

    pub fn visit<'a>(affected: Option<&Self>, data: &'a Data, mut f: impl FnMut(&'a Op)) {
        if let Some(selected) = affected {
            for id in selected.ids() {
                f(&data.operators[id]);
            }
        } else {
            data.operators.values().for_each(f);
        }
    }

    fn update(affected: Option<&Self>, data: &mut Data, mut f: impl FnMut(&mut Op)) {
        if let Some(selected) = affected {
            for id in selected.ids() {
                f(&mut data.operators[id]);
            }
        } else {
            data.operators.values_mut().for_each(f);
        }
    }
}

pub(super) fn apply_step(
    projected: &mut Data,
    step: &Task,
    transitions: &Map<bool>,
    fixed_groups: bool,
    fresh: Option<&Affected>,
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
                admissions.push((room, i, name, op.is_resting()));
            }
        }
    }
    projected.pending_group_transitions.clear();
    let alpha = projected.alpha;
    // A freshly cloned private roster already reset the other operators'
    // mood/temporary flags. Later passes must also clear solver observations.
    Affected::update(fresh, projected, |op| {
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
    });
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
        Affected::update(fresh, projected, |op| {
            if op.temporary_dorm_fill && !op.is_resting() {
                op.temporary_dorm_fill = false;
            }
        });
    }
    rooms::restore_timers(projected);
    projected.recovery_order_version += 1;
    for (room, i, name, was_resting) in admissions {
        record_admission(projected, step, name, was_resting, room, i);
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
pub(super) fn delta(
    before: &Data,
    after: &Data,
    unresolved: &Set,
    affected: Option<&Affected>,
) -> Plan {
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
    let mut offsets = Vec::new();
    let count = if affected.is_some() {
        after.plan.values().map(Vec::len).sum()
    } else {
        offsets.reserve(after.plan.len());
        let mut count = 0;
        for row in after.plan.values() {
            offsets.push(count);
            count += row.len();
        }
        count
    };
    let locate = |room: &str, i: usize| {
        if affected.is_some() {
            return before.fixed_position(room, i.try_into().ok()?);
        }
        let (r, _, row) = after.plan.get_full(room)?;
        (i < row.len()).then(|| offsets[r] + i)
    };
    // Keep the usual station layout on the stack, with the same dense
    // indexing and comparison order for a larger user-defined layout.
    let mut local;
    let mut overflow;
    let slots = if count <= 96 {
        local = [Slot::default(); 96];
        &mut local[..count]
    } else {
        overflow = vec![Slot::default(); count];
        &mut overflow[..]
    };
    for (side, data) in [before, after].into_iter().enumerate() {
        Affected::visit(affected, data, |op| {
            if op.current_index >= 0
                && !op.current_room.is_empty()
                && let Some(slot) = locate(&op.current_room, op.current_index as usize)
            {
                // The first registered occupant wins on a transient collision.
                slots[slot].occupants[side].get_or_insert(&op.name);
            }
        });
    }
    for key in unresolved {
        if let Some((room, i)) = split_slot(key)
            && let Some(slot) = locate(room, i)
        {
            slots[slot].vacant = true;
        }
    }
    let mut plan = Plan::default();
    let mut start = 0;
    for (room, row) in &after.plan {
        let changes = &slots[start..start + row.len()];
        start += row.len();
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
