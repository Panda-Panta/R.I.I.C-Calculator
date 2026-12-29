//! Check the physical occupants once per correction. The usual base fits in
//! fixed storage. Larger imported layouts and positions outside the active
//! plan use the same collision and last-occupant rules via overflow entries.
use super::{
    replacements::{covered, refresh_expiry},
    set_slot, working,
};
use crate::Plan;
use crate::mower::data::{Data, Op, dorm_candidate_mood_for_op};
use rustc_hash::FxHashMap;

pub(super) fn recovering_until(op: &Op, now: i64, until: i64) -> i64 {
    let Some(stamp) = op.time_stamp_micros else {
        return until;
    };
    if op.depletion_rate < 0. {
        let crossing = stamp.saturating_add(
            ((op.mood - op.upper_limit) / op.depletion_rate * 3_600_000_000.).floor() as i64,
        );
        if crossing <= now {
            return i64::MIN;
        }
        return until.min(crossing - 1);
    }
    if op.depletion_rate > 0. {
        return i64::MIN;
    }
    until
}

const ROOM_COUNT: usize = 24;
const SLOTS: usize = 5;

pub(super) struct Posts<'a> {
    data: &'a Data,
    rooms: [[Option<&'a Op>; SLOTS]; ROOM_COUNT],
    overflow: FxHashMap<(&'a str, i32), &'a Op>,
    simple: bool,
    primaries: usize,
}

impl<'a> Posts<'a> {
    pub(super) fn read(data: &'a Data) -> Self {
        let mut posts = Self {
            data,
            rooms: [[None; SLOTS]; ROOM_COUNT],
            overflow: FxHashMap::default(),
            simple: true,
            primaries: 0,
        };
        for op in data.operators.values() {
            if op.is_high() {
                posts.primaries += 1;
            } else if !op.group.is_empty() {
                posts.simple = false;
            }
            if op.multi_group() {
                posts.simple = false;
            }
            if op.current_room.is_empty() || op.current_index < 0 {
                continue;
            }
            let previous = match data.plan.get_index_of(&op.current_room) {
                Some(r) if r < ROOM_COUNT && (op.current_index as usize) < SLOTS => {
                    posts.rooms[r][op.current_index as usize].replace(op)
                }
                _ => posts
                    .overflow
                    .insert((&op.current_room, op.current_index), op),
            };
            if previous.is_some() {
                posts.simple = false;
            }
        }
        posts
    }

    fn get(&self, row: usize, room: &str, index: usize) -> Option<&'a Op> {
        if row < ROOM_COUNT && index < SLOTS {
            self.rooms[row][index]
        } else {
            self.overflow.get(&(room, index as i32)).copied()
        }
    }

    /// Every required position must have a unique registered primary. Most
    /// workers are at home, so their observed slot already identifies the
    /// primary. Only a covered post needs a second lookup by operator name.
    pub(super) fn settled_posts(&self, track: bool) -> Option<i64> {
        if !self.simple {
            return None;
        }
        let data = self.data;
        let mut until = i64::MAX;
        let mut duties = Duties::default();
        let mut required = 0;
        for (r, (room, row)) in data.plan.iter().enumerate() {
            let dorm = room.starts_with("dorm");
            for (index, name) in row.iter().enumerate() {
                if dorm && name == "Free" {
                    continue;
                }
                let actual = self.get(r, room, index)?;
                let present = actual.name == *name;
                let op = if present {
                    actual
                } else {
                    data.operators.get(name)?
                };
                if !op.is_high()
                    || op.name.is_empty()
                    || op.room != *room
                    || op.index != index as i32
                {
                    return None;
                }
                required += 1;
                if dorm {
                    if !present || !op.group.is_empty() {
                        return None;
                    }
                    if dorm_candidate_mood_for_op(data, op)
                        .is_some_and(|mood| mood < op.upper_limit)
                    {
                        if track {
                            until = recovering_until(op, data.now_micros, until)
                        }
                    } else if !op.workaholic
                        && refresh_expiry(op).is_none_or(|ts| ts < data.now_micros)
                    {
                        return None;
                    }
                    continue;
                }
                if op.workaholic || op.resting_priority == "standby" {
                    return None;
                }
                if !op.group.is_empty() {
                    let duty = duties.entry(&op.group);
                    duty.record(present);
                    if duty.on && duty.off {
                        return None;
                    }
                }
                if present {
                    let expiry = refresh_expiry(op)?;
                    if expiry < data.now_micros {
                        return None;
                    }
                    until = until.min(expiry);
                } else {
                    if !op.is_resting()
                        || op.name != *name
                        || !op.replacement.contains(&actual.name)
                        || data.excluded_candidates.contains(&actual.name)
                        || dorm_candidate_mood_for_op(data, op)? >= op.upper_limit
                    {
                        return None;
                    }
                    if track {
                        until = recovering_until(op, data.now_micros, until)
                    }
                }
            }
        }
        // An orphan primary must still get a chance to request recovery.
        (required == self.primaries).then_some(until)
    }

    pub(super) fn correct_rows(&self) -> Plan {
        let data = self.data;
        let mut plan = Plan::default();
        for (r, (room, row)) in data.plan.iter().enumerate() {
            for (index, name) in row.iter().enumerate() {
                if data.waiting_recovery_names.contains(name)
                    || data.alpha && room.starts_with("dorm") && name == "Free"
                {
                    continue;
                }
                if let Some(op) = self.get(r, room, index)
                    && (op.name == *name
                        || name == "Free"
                        || !data.excluded_candidates.contains(&op.name)
                            && data
                                .operators
                                .get(name)
                                .is_some_and(|owner| owner.replacement.contains(&op.name)))
                {
                    continue;
                }
                set_slot(&mut plan, &data.plan, room, index as i32, name);
            }
        }
        plan
    }
}

#[derive(Clone, Copy, Default)]
struct Duty {
    count: usize,
    on: bool,
    off: bool,
    pending: bool,
}

impl Duty {
    fn record(&mut self, working: bool) {
        self.on |= working;
        self.off |= !working;
    }
}

// Group members need not be adjacent. Retain the first-seen order needed by
// the correction pass without building a separate hash table per wake.
#[derive(Default)]
struct Duties<'a> {
    inline: [(&'a str, Duty); 16],
    len: usize,
    extra: indexmap::IndexMap<&'a str, Duty, rustc_hash::FxBuildHasher>,
}
impl<'a> Duties<'a> {
    fn entry(&mut self, group: &'a str) -> &mut Duty {
        if let Some(i) = self.inline[..self.len]
            .iter()
            .rposition(|(name, _)| *name == group)
        {
            return &mut self.inline[i].1;
        }
        if self.len == self.inline.len() {
            return self.extra.entry(group).or_default();
        }
        let record = &mut self.inline[self.len];
        self.len += 1;
        record.0 = group;
        &mut record.1
    }
    fn iter(&self) -> impl Iterator<Item = (&str, &Duty)> {
        self.inline[..self.len]
            .iter()
            .map(|(name, duty)| (*name, duty))
            .chain(self.extra.iter().map(|(name, duty)| (*name, duty)))
    }
}

pub(super) fn correct_groups(data: &Data, plan: &mut Plan) -> bool {
    let skip = |op: &Op| {
        data.waiting_recovery_names.contains(&op.name)
            || op.room.starts_with("dorm")
            || data.alpha && (op.multi_group() || op.workaholic || data.can_standby(op))
    };
    let mut groups = Duties::default();
    let mut has_group_dorm = false;
    for op in data.operators.values().filter(|op| !op.group.is_empty()) {
        let status = groups.entry(&op.group);
        status.count += 1;
        if op.room.starts_with("dorm") && !(data.alpha && op.multi_group()) {
            has_group_dorm = true;
        }
        if !working(op) && covered(data, op) {
            status.pending = true;
        }
        if !skip(op) {
            status.record(working(op));
        }
    }
    for (group, status) in groups.iter() {
        if status.pending && status.count > 1 {
            has_group_dorm = true;
            continue;
        }
        if !status.on || !status.off {
            continue;
        }
        for op in data.operators.values() {
            if op.group == group && !skip(op) && !working(op) {
                set_slot(plan, &data.plan, &op.room, op.index, &op.name);
            }
        }
    }
    has_group_dorm
}
