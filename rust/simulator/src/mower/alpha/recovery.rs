//! Recovery allocation in configured bed order. Retain the current occupant
//! where a quota allows it, then handle changes of single-target ownership.
use super::{
    BedBuffer, Data, Dorm, Op, Plan, Set, actual, actual_at, at, compare_keys, effective, occupant,
    order::{BedGroups, order_into, single_bed_cost},
    policy::tier_with_position,
    write_bed,
};
use crate::mower::{
    data::{
        dorm_candidate_mood_for_op, dorm_candidate_mood_in_dorm, has_resting_mood, resting_mood,
    },
    rooms::project_arrangements,
};
use std::ops::Range;

fn touches_rest(data: &Data, plan: &Plan) -> bool {
    plan.iter().any(|(room, row)| {
        room.starts_with("dorm")
            || row
                .iter()
                .any(|n| data.operators.get(n).is_some_and(Op::is_resting))
    })
}

#[derive(Clone, Copy, Default)]
struct Residents<'a> {
    current: Option<&'a Op>,
    next: Option<&'a Op>,
}

impl Residents<'_> {
    fn changed(&self) -> bool {
        match (self.current, self.next) {
            (Some(a), Some(b)) => !std::ptr::eq(a, b),
            (None, None) => false,
            _ => true,
        }
    }
}

/// Regular Free beds keep their eligibility when a plan changes. Replay
/// assignments in their original order so the last destination of a card
/// wins, including a work post outside the dorms.
fn fixed_projection<'a>(data: &'a Data, plans: &[&Plan]) -> Option<BedBuffer<Residents<'a>>> {
    if !data.alpha
        || plans.is_empty()
        || data.has_multi_group()
        || data.dorms.iter().any(|b| {
            b.auto_free
                || !b.position.0.starts_with("dorm")
                || at(&data.plan, &b.position.0, b.position.1) != Some("Free")
        })
        || data.has_collision()
    {
        return None;
    }
    let mut slots = BedBuffer::new(data.dorms.len(), Residents::default());
    for (slot, bed) in slots.iter_mut().zip(&data.dorms) {
        let op = data
            .operators
            .get(&bed.name)
            .filter(|op| actual_at(op, bed))
            .or_else(|| data.current_operator(&bed.position.0, bed.position.1));
        *slot = Residents {
            current: op,
            next: op,
        };
    }
    for plan in plans {
        for (room, row) in *plan {
            let dorm = room.starts_with("dorm");
            for (index, name) in row.iter().enumerate() {
                if name == "Current" {
                    continue;
                }
                let incoming = if occupant(name) {
                    data.operators.get(name)
                } else {
                    None
                };
                if !dorm && incoming.is_none() {
                    continue;
                }
                // Each Op has a unique, stable address for this immutable pass.
                for (slot, bed) in slots.iter_mut().zip(&data.dorms) {
                    if dorm && index == bed.position.1 && *room == bed.position.0 {
                        slot.next = incoming;
                    } else if slot
                        .next
                        .zip(incoming)
                        .is_some_and(|(a, b)| std::ptr::eq(a, b))
                    {
                        slot.next = None;
                    }
                }
            }
        }
    }
    Some(slots)
}

const FILLER: u8 = 8;
const CLAIMED: u8 = u8::MAX;

#[derive(Clone, Copy)]
struct Rank<'a> {
    name: &'a str,
    raw: u8,
    gap: f64,
    level: u8,
    single: bool,
}

fn candidate_mood(data: &Data, op: &Op, projected_to_dorm: bool) -> Option<f64> {
    if projected_to_dorm {
        dorm_candidate_mood_in_dorm(data, op)
    } else {
        dorm_candidate_mood_for_op(data, op)
    }
}

impl<'a> Rank<'a> {
    const EMPTY: Self = Self {
        name: "",
        raw: FILLER,
        gap: 0.,
        level: FILLER,
        single: false,
    };
    const TAKEN: Self = Self {
        level: CLAIMED,
        ..Self::EMPTY
    };
    fn new(data: &Data, op: &'a Op, projected_to_dorm: bool) -> Self {
        let mood = candidate_mood(data, op, projected_to_dorm);
        let raw = tier_with_position(data, &op.name, Some(op), mood, projected_to_dorm, || {
            data.has_referenced_replacement(&op.name)
        });
        let full = has_resting_mood(Some(op), data.now_micros)
            && resting_mood(Some(op), data.now_micros) >= op.upper_limit;
        Self {
            name: &op.name,
            raw,
            gap: mood.unwrap_or(24.) - op.upper_limit,
            level: if full { FILLER } else { raw },
            single: op.single_recovery_manager,
        }
    }
    fn compare(&self, other: &Self) -> std::cmp::Ordering {
        compare_keys((self.raw, self.gap), (other.raw, other.gap))
    }
}

struct Quotas<'a, 's> {
    desired: &'s mut [u8],
    unplaced: &'s mut [Rank<'a>],
    allocated: &'s mut [Option<Rank<'a>>],
}

impl Quotas<'_, '_> {
    fn retain(
        &mut self,
        group: Range<usize>,
        names: &[&str],
        actual: &[&str],
        completed_only: bool,
    ) {
        for i in group.clone() {
            let name = names[i];
            if name.is_empty() || actual[i] != name || self.allocated[i].is_some() {
                continue;
            }
            let Some(n) = self.unplaced.iter().position(|rank| rank.name == name) else {
                continue;
            };
            let level = self.unplaced[n].level;
            if completed_only && level != FILLER {
                continue;
            }
            if let Some(slot) = group.clone().find(|&slot| self.desired[slot] == level) {
                self.desired[slot] = CLAIMED;
                self.allocated[i] = Some(std::mem::replace(&mut self.unplaced[n], Rank::TAKEN));
            }
        }
    }

    fn fill(&mut self, group: Range<usize>, include_fillers: bool) {
        let mut open = group.clone();
        for i in group {
            let level = self.desired[i];
            if level == CLAIMED || !include_fillers && level == FILLER {
                continue;
            }
            let slot = open
                .find(|&s| self.allocated[s].is_none())
                .expect("each quota has an open bed");
            let rank = self
                .unplaced
                .iter()
                .position(|r| r.level == level)
                .map(|n| std::mem::replace(&mut self.unplaced[n], Rank::TAKEN))
                .unwrap_or(Rank::EMPTY);
            self.allocated[slot] = Some(rank);
            self.desired[i] = CLAIMED;
        }
    }
}

/// A change to any single-target bed releases equal-tier retention. A stable
/// re-sort of the remaining ties promotes current residents of each group
/// and keeps their relative order when they later compete for another group.
fn rerank<'a>(
    groups: &BedGroups,
    actual: &[&str],
    allocated: &mut [Option<Rank<'a>>],
    remaining: &mut [Rank<'a>],
) {
    for rank in &mut *allocated {
        if rank.is_some_and(|r| r.level != FILLER) {
            *rank = None
        }
    }
    let mut cursor = 0;
    let has_ties = remaining
        .windows(2)
        .any(|pair| pair[0].compare(&pair[1]).is_eq())
        || remaining.iter().any(|rank| !rank.gap.is_finite());
    for group in groups.groups() {
        let slots = group.clone().filter(|&i| allocated[i].is_none()).count();
        if slots == 0 {
            continue;
        }
        if has_ties {
            let resident = |name: &str| {
                group
                    .clone()
                    .any(|i| allocated[i].is_none() && actual[i] == name)
            };
            remaining[cursor..].sort_by(|a, b| {
                a.compare(b)
                    .then_with(|| resident(b.name).cmp(&resident(a.name)))
            });
        }
        let selected = &mut remaining[cursor..cursor + slots];
        cursor += slots;
        if group.len() == 1 {
            allocated[group.start] = Some(selected[0]);
            continue;
        }
        // Mark retained entries in this group only. The suffix still has the
        // stable tie order needed for competition in later groups.
        for slot in group.clone() {
            if allocated[slot].is_none()
                && !actual[slot].is_empty()
                && let Some(rank) = selected.iter_mut().find(|rank| rank.name == actual[slot])
            {
                allocated[slot] = Some(std::mem::replace(rank, Rank::EMPTY));
            }
        }
        let mut selected = selected
            .iter()
            .copied()
            .filter(|rank| !rank.name.is_empty());
        for slot in group.clone() {
            if allocated[slot].is_none() {
                allocated[slot] = selected.next()
            }
        }
    }
}

fn allocate<'a>(
    groups: &BedGroups,
    names: &[&str],
    actual: &[&str],
    output: &mut [Rank<'a>],
    occupied: usize,
) {
    let ranks = &mut output[..occupied];
    let ordered = ranks.iter().all(|r| r.gap.is_finite());
    if ordered {
        ranks.sort_by(Rank::compare);
    }
    // Keep insertion order for non-finite gaps. Otherwise a single stable sort
    // supplies both the quota sequence and any tie-breaking pass.
    let mut scratch = BedBuffer::new(ranks.len(), Rank::EMPTY);
    let mut count = 0;
    for &rank in ranks.iter() {
        if rank.level != FILLER {
            scratch[count] = rank;
            count += 1;
        }
    }
    if !ordered {
        ranks.sort_by(Rank::compare);
    }
    let mut desired = BedBuffer::new(names.len(), FILLER);
    for (slot, rank) in desired
        .iter_mut()
        .zip(ranks.iter().filter(|r| r.level != FILLER))
    {
        *slot = rank.level;
    }
    let mut allocated = BedBuffer::new(names.len(), None);
    let mut quotas = Quotas {
        desired: &mut desired,
        unplaced: ranks,
        allocated: &mut allocated,
    };
    // First preserve completed residents where a compatible padding slot exists.
    for group in groups.groups() {
        quotas.retain(group, names, actual, true)
    }
    for first in [true, false] {
        let matched = || groups.groups().filter(|g| groups.first[g.start] == first);
        for group in matched() {
            quotas.retain(group, names, actual, false)
        }
        for group in matched() {
            quotas.fill(group, false)
        }
    }
    for group in groups.groups() {
        quotas.fill(group, true)
    }
    if groups
        .first
        .iter()
        .enumerate()
        .any(|(i, &first)| first && allocated[i].is_none_or(|rank| rank.name != actual[i]))
    {
        rerank(groups, actual, &mut allocated, &mut scratch[..count]);
    }
    for (slot, rank) in output.iter_mut().zip(allocated.iter()) {
        *slot = rank.unwrap_or(Rank::EMPTY);
    }
}

fn place_providers(beds: &[&Dorm], effective_beds: &[&Dorm], allocated: &mut [Rank<'_>]) {
    let mut providers = BedBuffer::new(allocated.len(), Rank::EMPTY);
    let mut count = 0;
    for &rank in allocated.iter() {
        if rank.single && rank.level != FILLER {
            providers[count] = rank;
            count += 1;
        }
    }
    let providers = &mut providers[..count];
    providers.sort_by(Rank::compare);
    for (index, provider) in providers.iter().enumerate() {
        let src = allocated
            .iter()
            .position(|rank| rank.name == provider.name)
            .unwrap();
        if single_bed_cost(beds[src], effective_beds) != 0
            && let Some(dest) = allocated.iter().enumerate().position(|(i, r)| {
                (r.name.is_empty() || r.level == provider.level)
                    && !providers[..index].iter().any(|p| p.name == r.name)
                    && single_bed_cost(beds[i], effective_beds) == 0
            })
        {
            allocated.swap(src, dest);
        }
    }
}

pub fn alpha_prioritize_recovery(
    data: &Data,
    plan: Plan,
    preceding: &Plan,
    reserved_slots: &Set,
    reserved_names: &Set,
    configuration_changed: bool,
) -> Plan {
    if !configuration_changed
        && (plan.is_empty() && preceding.is_empty()
            || data.pending_group_transitions.is_empty()
                && !touches_rest(data, &plan)
                && !touches_rest(data, preceding)
                && !data.has_multi_group()
                && data.dorms.iter().all(|b| !b.auto_free)
                && data.dorms.iter().all(|b| {
                    if !effective(data, b) {
                        return true;
                    }
                    let name = actual(data, b);
                    name.is_empty() || data.recovery_dorm(b, name)
                }))
    {
        return plan;
    }
    let all = [preceding, &plan];
    let plans = &all[usize::from(preceding.is_empty())..2 - usize::from(plan.is_empty())];
    let fixed = fixed_projection(data, plans);
    if !configuration_changed
        && fixed
            .as_ref()
            .is_some_and(|f| !f.iter().any(Residents::changed))
    {
        return plan;
    }
    let projection = (fixed.is_none()
        && (!plans.is_empty() || !data.pending_group_transitions.is_empty()))
    .then(|| project_arrangements(data, plans));
    let mut result = plan;
    reorder(
        data,
        projection.as_ref().unwrap_or(data),
        fixed.as_deref(),
        &mut result,
        preceding,
        reserved_slots,
        reserved_names,
        configuration_changed,
    );
    if let Some(projection) = projection {
        projection.release_projection();
    }
    result
}

#[expect(
    clippy::too_many_arguments,
    reason = "Separate the live and projected rosters and their borrowed reservation sets"
)]
fn reorder(
    data: &Data,
    projected: &Data,
    fixed: Option<&[Residents<'_>]>,
    plan: &mut Plan,
    preceding: &Plan,
    reserved_slots: &Set,
    reserved_names: &Set,
    configuration_changed: bool,
) {
    let count = projected.dorms.len();
    if count == 0 {
        return;
    }
    let projected_op = |i: usize| {
        if let Some(slots) = fixed {
            slots[i].next
        } else {
            projected.operators.get(&projected.dorms[i].name)
        }
    };
    let projected_name = |i: usize| {
        if let Some(slots) = fixed {
            slots[i].next.map_or("", |op| op.name.as_str())
        } else {
            projected.dorms[i].name.as_str()
        }
    };

    let mut locked = BedBuffer::new(count, false);
    let mut lock_room = |room: &str| {
        for (slot, bed) in locked.iter_mut().zip(&projected.dorms) {
            if bed.position.0 == room {
                *slot = true;
            }
        }
    };
    for position in reserved_slots
        .iter()
        .chain(data.reserved_product_beds.keys())
    {
        if let Some((room, _)) = position.split_once('\0') {
            lock_room(room);
        }
    }
    for bed in &data.dorms {
        if !bed.name.is_empty()
            && data
                .operators
                .get(&bed.name)
                .is_some_and(|op| !actual_at(op, bed))
            && ![preceding, &*plan]
                .iter()
                .any(|p| p.values().flatten().any(|n| n == &bed.name))
        {
            lock_room(&bed.position.0);
        }
    }
    let mut ordered = BedBuffer::new(count, 0);
    order_into(projected, None, &mut ordered, fixed.is_some());
    let mut usable = 0;
    // Any reservation, exclusion, completed personal rest limit or
    // blacklisted resident locks the whole room.
    for slot in 0..count {
        let i = ordered[slot];
        if fixed.is_none() && !effective(projected, &projected.dorms[i]) {
            continue;
        }
        ordered[usable] = i;
        usable += 1;
        let name = projected_name(i);
        if name.is_empty() {
            continue;
        }
        if reserved_names.contains(name)
            || projected_op(i).is_none_or(|op| {
                op.workaholic
                    || projected.is_free_blacklisted(&op.name)
                    || projected.alpha && projected.is_free_room_excluded_name(&op.name)
                    || op.rest_mood_limit
                        && candidate_mood(projected, op, fixed.is_some()).is_some_and(|m| {
                            m >= op.upper_limit
                                || fixed.is_none()
                                    && projected.alpha
                                    && op.current_room.is_empty()
                                    && op.rest_mood_release_limit == Some(op.upper_limit)
                        })
            })
        {
            lock_room(&projected.dorms[i].position.0);
        }
    }

    let ordered = &ordered[..usable];
    let mut beds = BedBuffer::new(usable, &projected.dorms[0]);
    let mut actual_names = BedBuffer::new(usable, "");
    let mut names = BedBuffer::new(usable, "");
    let mut unlocked = 0;
    for &i in ordered {
        if locked[i] {
            continue;
        }
        let bed = &projected.dorms[i];
        beds[unlocked] = bed;
        names[unlocked] = projected_name(i);
        actual_names[unlocked] = fixed.map_or_else(
            || actual(data, bed),
            |f| f[i].current.map_or("", |op| op.name.as_str()),
        );
        unlocked += 1;
    }
    let beds = &beds[..unlocked];
    let actual_names = &actual_names[..unlocked];
    let names = &names[..unlocked];
    if unlocked == 0 || !configuration_changed && names == actual_names {
        return;
    }
    let groups = BedGroups::new(beds);
    let mut ranks = BedBuffer::new(unlocked, Rank::EMPTY);
    let mut occupied = 0;
    for &i in ordered {
        if !locked[i]
            && !projected_name(i).is_empty()
            && let Some(op) = projected_op(i)
        {
            ranks[occupied] = Rank::new(projected, op, fixed.is_some());
            occupied += 1;
        }
    }
    allocate(&groups, names, actual_names, &mut ranks, occupied);
    if ranks.iter().any(|rank| rank.single && rank.level != FILLER) {
        if usable == unlocked {
            place_providers(beds, beds, &mut ranks);
        } else {
            let mut effective_beds = BedBuffer::new(usable, &projected.dorms[0]);
            for (bed, &i) in effective_beds.iter_mut().zip(ordered) {
                *bed = &projected.dorms[i];
            }
            place_providers(beds, &effective_beds, &mut ranks);
        }
    }
    for ((bed, &name), rank) in beds.iter().zip(names).zip(ranks.iter()) {
        if rank.name != name {
            write_bed(projected, plan, bed, rank.name)
        }
    }
}
