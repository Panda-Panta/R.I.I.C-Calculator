//! Mower's update_detail, refresh_dorm_time and correct_dorm. Ordinary measured
//! departures follow b9ec78a822099285a2e509630fce98f27afa6580 (MIT, Copyright 2021 Nano).
use super::FIA;
use crate::mower::{
    data::{Data, Dorm, Op, has_resting_mood},
    queue::{Kind, Task},
};
use crate::{EPS, hours, micros};

pub(super) fn measured_dorm_departure(
    data: &Data,
    op: &Op,
    room: &str,
    observed: &[String],
    task: Option<&Task>,
    confirmed: Option<&[String]>,
) -> bool {
    let Some(task) = task else {
        return false;
    };
    let Some(row) = task.plan.get(room) else {
        return false;
    };
    room.starts_with("dorm")
        && confirmed.unwrap_or(row) == observed
        && !observed.contains(&op.name)
        && has_resting_mood(Some(op), data.now_micros)
        && !op.mood_is_prediction
        && (op.mood >= op.upper_limit
            || task.strict_mood_limit
                && op.rest_mood_limit
                && task.metadata == op.name
                && task.mood_limit.is_none_or(|limit| limit == op.upper_limit))
}

pub(super) fn timer_requested(
    data: &Data,
    room: &str,
    index: usize,
    task: Option<&Task>,
    requested: &[usize],
) -> bool {
    requested.contains(&index)
        || room.starts_with("dorm")
            && !task.is_some_and(|t| t.kind == Kind::Fiammetta)
            && data
                .plan
                .get(room)
                .and_then(|row| row.get(index))
                .is_some_and(|name| {
                    name == "Free"
                        || data
                            .operators
                            .get(name)
                            .is_some_and(|op| op.native_name == FIA)
                })
}

pub(super) fn should_read_mood(
    now: i64,
    op: &Op,
    room: &str,
    requested: bool,
    task: Option<&Task>,
    first_kind: Option<Kind>,
) -> bool {
    if room.starts_with("dorm")
        && let Some(task) = task.filter(|t| t.kind == Kind::Fiammetta)
    {
        return requested && (op.native_name == FIA || task.metadata == op.name);
    }
    requested || first_kind == Some(Kind::ShiftOn) || op.need_to_refresh(now, 2., room)
}

/// A regular Free bed accepts every operator. Its first matching entry
/// takes precedence over overlapping group beds throughout this single read.
/// Automatic and conditional beds must still be resolved after every move.
#[derive(Clone, Copy)]
pub(super) struct Address<'a> {
    id: usize,
    name: &'a str,
    room: &'a str,
    index: usize,
    regular: Option<usize>,
}
impl<'a> Address<'a> {
    pub(super) fn new(data: &Data, id: usize, name: &'a str, room: &'a str, index: usize) -> Self {
        let regular = if room.starts_with("dorm")
            && data
                .plan
                .get(room)
                .and_then(|p| p.get(index))
                .is_some_and(|n| n == "Free")
        {
            data.dorms
                .iter()
                .position(|bed| bed.position.1 == index && bed.position.0 == room)
        } else {
            None
        };
        Self {
            id,
            name,
            room,
            index,
            regular,
        }
    }

    pub(super) fn at_regular(
        id: usize,
        name: &'a str,
        room: &'a str,
        index: usize,
        bed: usize,
    ) -> Self {
        Self {
            id,
            name,
            room,
            index,
            regular: Some(bed),
        }
    }

    fn destination(self, data: &mut Data) -> Option<&mut Dorm> {
        if let Some(i) = self.regular {
            Some(&mut data.dorms[i])
        } else {
            data.get_dorm_by_name_mut(self.name).map(|(_, b)| b)
        }
    }
}

/// The callback runs after the current room setter, before the index and
/// displayed mood change. It can invalidate other observations in the row.
pub(super) fn update_detail(
    data: &mut Data,
    address: Address<'_>,
    mood: f64,
    read: bool,
    peer_labels: &mut Vec<String>,
    room_changed: impl FnOnce(&mut Data, bool),
) -> bool {
    let now = data.now_micros;
    let alpha = data.alpha;
    let Address {
        id,
        name,
        room,
        index,
        ..
    } = address;
    let op = &data.operators[id];
    let was_resting = op.is_resting();
    let working = !op.current_room.is_empty() && !was_resting;
    let moved = op.current_room != room;
    let index_changed = op.current_index != index as i32;
    let returned = alpha && (moved || index_changed) && op.room == room && op.index == index as i32;
    let dorm = room.starts_with("dorm");
    if alpha && (read || moved || index_changed) && !data.dorm_mood_estimates.is_empty() {
        data.dorm_mood_estimates.shift_remove(name);
    }
    let mut retained = None;
    if was_resting {
        let is_free = address.regular.is_some()
            || data
                .plan
                .get(room)
                .and_then(|row| row.get(index))
                .is_some_and(|n| n == "Free");
        let previous = if !moved && !index_changed {
            address.destination(data)
        } else {
            data.get_dorm_by_name_mut(name).map(|(_, b)| b)
        };
        if let Some(previous) = previous
            && previous.name == name
        {
            if alpha && previous.position.0 == room && previous.position.1 == index {
                retained = previous.time_micros;
            }
            if !alpha || moved || index_changed || previous.auto_free && !is_free {
                previous.reset();
            }
        }
    }
    let op = &mut data.operators[id];
    if read {
        if let Some(stamp) = op.time_stamp_micros
            && op.mood - mood > EPS
            && now - stamp > micros(29. / 60.)
        {
            op.depletion_rate = (op.mood - mood) / hours(now - stamp);
        }
        op.time_stamp_micros = Some(now);
        if alpha {
            op.mood_is_prediction = false;
            op.idle_rest_check = None;
        }
    }
    if was_resting && !dorm {
        op.depletion_rate = 0.;
    }
    if room != "central" {
        op.exhaust_time_micros = None;
    }
    if moved {
        op.set_current_room(room);
        room_changed(data, !working && !room.is_empty() && !dorm);
    }
    let op = &mut data.operators[id];
    op.set_current_index(index as i32);
    op.mood = mood;
    if alpha {
        if returned && !dorm {
            for members in data.group_recovery_full_members.values_mut() {
                members.retain(|member| member != name);
            }
        }
        if read {
            let check_peers = room == op.dorm_mood_fallback && (0.0..=24.0).contains(&mood);
            if mood >= 0. && mood < op.upper_limit {
                op.dorm_mood_fallback.clear();
            }
            if !op.dorm_mood_peers.is_empty() {
                let mut peers = std::mem::take(&mut op.dorm_mood_peers);
                for (key, stamp) in peers.drain(..) {
                    if check_peers
                        && let Some(peer) = data.operators.get_mut(&key)
                        && peer.current_room.is_empty()
                        && peer.time_stamp_micros == stamp
                        && mood >= peer.upper_limit
                    {
                        peer.idle_rest_check =
                            Some((peer.upper_limit, peer.mood, peer.time_stamp_micros));
                    }
                    // A future selection overwrites the name before use.
                    if peer_labels.len() < data.operators.len() {
                        peer_labels.push(key);
                    }
                }
                data.operators[id].dorm_mood_peers = peers;
            }
        }
    }
    let op = &mut data.operators[id];
    if room == "train" && index == 0 {
        op.resting_from_train = true;
    } else if !room.is_empty() && !dorm || mood >= 24. {
        op.resting_from_train = false;
    }
    if mood >= 24. {
        op.clear_dorm_recovery();
    }
    let stale_fia = op.native_name == FIA && op.time_stamp_micros.is_none_or(|t| t < now);
    // Resolve the destination only after moving. Resetting an auto-free bed
    // can change its eligibility even if an operator has stayed at that slot.
    if dorm && let Some(bed) = address.destination(data) {
        if bed.name != name {
            bed.name.clear();
            bed.name.push_str(name);
        }
        if alpha {
            bed.time_micros = retained;
        }
        if bed.time_micros.is_none() {
            return read;
        }
    }
    read && stale_fia
}

pub fn invalidate_dorm_time(data: &mut Data, room: &str) {
    invalidate_room_timers(data, room, &mut vec![], &mut vec![]);
}

pub(super) fn invalidate_room_timers(
    data: &mut Data,
    room: &str,
    residents: &mut Vec<usize>,
    labels: &mut Vec<String>,
) {
    for bed in data.all_dorms_mut() {
        if bed.position.0 == room {
            bed.time_micros = None;
        }
    }
    data.current_residents_into(room, residents);
    for &i in residents.iter() {
        if let Some((label, ..)) = data.operators[i].dorm_recovery_observation.take() {
            labels.push(label);
        }
    }
}

pub(super) fn refresh_dorm_time(
    data: &mut Data,
    address: Address<'_>,
    time: i64,
    labels: &mut Vec<String>,
) {
    let Address {
        id,
        name,
        room,
        index,
        ..
    } = address;
    let alpha = data.alpha;
    let now = data.now_micros;
    let op = &mut data.operators[id];
    let exact =
        room.starts_with("dorm") && op.current_room == room && op.current_index == index as i32;
    let (mood, upper, lower, stamp) = (
        op.mood,
        op.upper_limit,
        op.lower_limit,
        op.time_stamp_micros,
    );
    if alpha
        && exact
        && !op.mood_is_prediction
        && (0.0..=24.0).contains(&mood)
        && let Some(ts) = stamp
    {
        if let Some((place, slot, observed, due)) = &mut op.dorm_recovery_observation {
            if place != room {
                room.clone_into(place);
            }
            *slot = index;
            *observed = ts;
            *due = time;
        } else {
            let mut label = labels.pop().unwrap_or_default();
            if label != room {
                room.clone_into(&mut label);
            }
            op.dorm_recovery_observation = Some((label, index, ts, time));
        }
    }
    let bed = if exact {
        address.destination(data)
    } else {
        let idx = data.all_dorms().position(|bed| {
            bed.position.0 == room && bed.position.1 == index && data.recovery_dorm(bed, name)
        });
        idx.and_then(|i| data.all_dorms_mut().nth(i))
    };
    if let Some(bed) = bed {
        if alpha && bed.name == name && bed.time_micros.is_some() {
            return;
        }
        if bed.name != name {
            bed.name.clear();
            bed.name.push_str(name);
        }
        bed.time_micros = Some(
            if mood != 24.
                && let Some(ts) = stamp
            {
                ts + ((upper - mood) * (time - ts) as f64 / (24. - mood)).round_ties_even() as i64
            } else {
                time
            },
        );
    }
    if room == "central" {
        let due = if mood > 0. && lower > 0. {
            now + ((time - now) as f64 * (mood - lower) / mood).round_ties_even() as i64
        } else {
            time
        };
        data.operators[id].exhaust_time_micros = Some(now.max(due));
    }
}

/// Only a fully observed idle filler past its deadline may be ignored.
pub fn settled_idle_bed(data: &Data, bed: &Dorm) -> bool {
    if !data.alpha
        || !data.dorm_mood_estimates.is_empty()
        || !data.group_dorms.is_empty()
        || bed.time_micros.is_none_or(|t| t >= data.now_micros)
    {
        return false;
    }
    data.operators.get(&bed.name).is_some_and(|op| {
        op.operator_type == "low"
            && op.room.is_empty()
            && op.group.is_empty()
            && !op.multi_group()
            && op.current_room == bed.position.0
            && op.current_index == bed.position.1 as i32
            && data
                .plan
                .get(&op.current_room)
                .and_then(|row| row.get(bed.position.1))
                .is_some_and(|n| n == "Free")
            && op.time_stamp_micros.is_some()
            && op.mood >= op.upper_limit
            && op.depletion_rate.to_bits() == 0
    })
}

pub fn correct_dorm(data: &mut Data) {
    let regular = data.dorms.len();
    for i in 0..regular + data.group_dorms.len() {
        let bed = if i < regular {
            &data.dorms[i]
        } else {
            &data.group_dorms[i - regular]
        };
        if bed.name.is_empty() {
            continue;
        }
        let Some(op) = data.operators.get(&bed.name) else {
            continue;
        };
        let allowed = if i < regular {
            data.recovery_regular_or_group_dorm(bed, &bed.name)
        } else {
            data.recovery_group_dorm_bed(bed, &bed.name)
        };
        if !allowed
            || op.current_room != bed.position.0
            || op.current_index != bed.position.1 as i32
        {
            if i < regular {
                data.dorms[i].reset();
            } else {
                data.group_dorms[i - regular].reset();
            }
        } else if bed.time_micros.is_some_and(|t| t < data.now_micros) {
            let op = &mut data.operators[&bed.name];
            op.depletion_rate = 0.;
            if data.alpha && op.time_stamp_micros.is_some() && op.mood >= op.upper_limit {
                continue;
            }
            op.mood = op.upper_limit;
            op.time_stamp_micros = bed.time_micros;
            if data.alpha {
                op.mood_is_prediction = true;
            }
        }
    }
}
