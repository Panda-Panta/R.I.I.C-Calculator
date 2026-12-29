//! Dormitory priorities and the rules for replacing a resident.
use super::{Data, Op};
use crate::mower::data::{dorm_candidate_mood, dorm_candidate_mood_for_op};

pub(super) fn full_dynamic(data: &Data, op: &Op, mood: Option<f64>) -> bool {
    mood.is_some_and(|m| m >= op.upper_limit)
        && !(op.is_high() && op.room.starts_with("dorm"))
        && !data.is_free_room_excluded_name(&op.name)
}

pub fn alpha_full_dynamic_candidate(data: &Data, name: &str) -> bool {
    data.operators
        .get(name)
        .is_some_and(|op| full_dynamic(data, op, dorm_candidate_mood_for_op(data, op)))
}

pub fn alpha_full_dorm_filler(data: &Data, name: &str) -> bool {
    let Some(op) = data.operators.get(name) else {
        return false;
    };
    op.is_resting()
        && !op.workaholic
        && !op.mood_is_prediction
        && op.time_stamp_micros.is_some_and(|ts| ts <= data.now_micros)
        && op.mood >= op.upper_limit
        && (0.0..=24.0).contains(&op.mood)
        && !(op.is_high() && op.room.starts_with("dorm"))
        && !data.is_free_blacklisted(name)
        && !data.is_free_room_excluded_name(name)
        && (data.dorm_mood_estimates.is_empty()
            || dorm_candidate_mood_for_op(data, op).is_some_and(|m| m >= op.upper_limit))
}

pub fn alpha_dorm_excluded(data: &Data, name: &str) -> bool {
    data.is_free_blacklisted(name) || data.operators.get(name).is_some_and(|op| op.workaholic)
}

/// Precedence matters. A dynamic occupant at their own cap loses priority,
/// even when explicitly listed. A fixed dorm manager keeps the configured rank.
pub fn alpha_resting_tier(data: &Data, name: &str) -> u8 {
    let op = data.operators.get(name);
    tier_for(
        data,
        name,
        op,
        op.and_then(|op| dorm_candidate_mood_for_op(data, op)),
    )
}

pub(super) fn tier_for(data: &Data, name: &str, op: Option<&Op>, mood: Option<f64>) -> u8 {
    tier_with_references(data, name, op, mood, || {
        data.has_referenced_replacement(name)
    })
}

pub(super) fn tier_with_references(
    data: &Data,
    name: &str,
    op: Option<&Op>,
    mood: Option<f64>,
    referenced: impl FnOnce() -> bool,
) -> u8 {
    tier_with_position(data, name, op, mood, false, referenced)
}

pub(super) fn tier_with_position(
    data: &Data,
    name: &str,
    op: Option<&Op>,
    mood: Option<f64>,
    projected_to_dorm: bool,
    referenced: impl FnOnce() -> bool,
) -> u8 {
    if data.is_free_blacklisted(name) || op.is_some_and(|op| op.workaholic) {
        return 7;
    }
    if op.is_some_and(|op| full_dynamic(data, op, mood)) {
        return 6;
    }
    if data.is_resting_priority(name) {
        return 0;
    }
    if data.is_standby_listed(name) {
        return 4;
    }
    let replacement = || {
        if data.is_priority_replacement(name) {
            3
        } else {
            5
        }
    };
    if let Some(op) = op {
        if op.room == "train" && op.index == 0
            || !projected_to_dorm && op.current_room == "train" && op.current_index == 0
        {
            return replacement();
        }
        if op.is_high() {
            return match op.resting_priority.as_str() {
                "high" => 1,
                "low" => 2,
                _ => 4,
            };
        }
        if op.resting_from_train {
            return replacement();
        }
    }
    if referenced() { replacement() } else { 6 }
}

pub fn alpha_resting_key(data: &Data, name: &str) -> (u8, f64) {
    let op = data.operators.get(name);
    let mood = dorm_candidate_mood(data, name);
    (
        tier_for(data, name, op, mood),
        mood.unwrap_or(24.) - op.map_or(24., |op| op.upper_limit),
    )
}

pub fn alpha_bed_takeover_allowed(data: &Data, requester: &str, resident: &str) -> bool {
    let incoming = data.operators.get(requester);
    let mood = incoming.and_then(|op| dorm_candidate_mood_for_op(data, op));
    let request = tier_for(data, requester, incoming, mood);
    if request == 7 || request == 6 && incoming.is_some_and(|op| full_dynamic(data, op, mood)) {
        return false;
    }
    let tier = alpha_resting_tier(data, resident);
    if tier <= 3 {
        return false;
    }
    if alpha_full_dorm_filler(data, resident) {
        return incoming.zip(mood).is_some_and(|(op, m)| m < op.upper_limit);
    }
    if request >= tier || tier == 7 {
        return false;
    }
    request <= 3
        || incoming
            .zip(mood)
            .is_some_and(|(op, m)| m <= op.upper_limit * 0.8)
}
