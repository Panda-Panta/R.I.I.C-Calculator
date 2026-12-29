//! Mower Operator observation and extrapolation (c6bdbb2, MIT, Copyright 2021 Nano).
use super::{MoodPolicy, Op};
use crate::{hours, micros};

impl Op {
    pub fn new(name: impl Into<String>) -> Self {
        let name = name.into();
        Self {
            native_name: name.clone(),
            name,
            ..Self::default()
        }
    }

    pub fn is_high(&self) -> bool {
        self.operator_type == "high"
    }
    pub fn is_resting(&self) -> bool {
        self.current_room.starts_with("dorm")
    }
    pub fn multi_group(&self) -> bool {
        self.group_bindings.len() > 1
    }
    pub fn has_normal_shift(&self) -> bool {
        !self.multi_group() || !self.shift_group.is_empty()
    }
    pub fn independent_rest(&self) -> bool {
        self.multi_group()
            && !self.room.starts_with("dorm")
            && self.group_bindings.iter().any(|b| b.group.is_empty())
    }

    pub fn replacements_for_group(&self, group: &str) -> &[String] {
        if !self.multi_group() {
            return &self.replacement;
        }
        self.group_bindings
            .iter()
            .find(|b| b.group == group)
            .map_or(&[], |b| &b.replacement)
    }

    pub(super) fn reset_independent_rest(&mut self) {
        if self.independent_rest() {
            self.group.clear();
            if self.replacement != self.replacements_for_group("") {
                self.replacement = self.replacements_for_group("").to_vec();
            }
        }
    }

    pub fn clear_dorm_recovery(&mut self) {
        self.dorm_recovery_observation = None;
        self.dorm_recovery_room.clear();
        self.dorm_recovery_index = -1;
        self.dorm_recovery_fixed.clear();
    }

    pub fn set_current_room(&mut self, room: &str) {
        if room == self.current_room {
            return;
        }
        self.dorm_position_version += 1;
        self.position_generation += 1;
        self.idle_rest_check = None;
        self.clear_dorm_recovery();
        self.membership.relocate(&self.current_room, room);
        self.current_room.clear();
        self.current_room.push_str(room);
        self.reset_moved_card();
    }

    pub fn set_current_index(&mut self, index: i32) {
        if index == self.current_index {
            return;
        }
        self.dorm_position_version += 1;
        self.position_generation += 1;
        self.clear_dorm_recovery();
        self.current_index = index;
    }

    pub fn set_position(&mut self, room: &str, index: i32) {
        self.set_current_room(room);
        self.set_current_index(index);
    }

    // Projections temporarily place covers in other rooms. Only the index
    // change invalidates their saved recovery, unlike a physical room change.
    pub fn set_projected_position(&mut self, room: &str, index: i32) {
        if room != self.current_room {
            if index == self.current_index {
                self.position_generation += 1;
            }
            self.membership.relocate(&self.current_room, room);
            self.current_room.clear();
            self.current_room.push_str(room);
        }
        self.set_current_index(index);
    }

    fn reset_moved_card(&mut self) {
        if !self.alpha {
            return;
        }
        if self.current_room != self.dorm_mood_fallback {
            self.dorm_mood_fallback.clear();
            self.dorm_mood_peers.clear();
        }
        if !self.is_resting() {
            self.temporary_dorm_fill = false
        }
        if !self.current_room.is_empty() {
            self.rest_mood_release_limit = None
        }
    }

    pub(super) fn prepare_projection(&mut self, alpha: bool) {
        self.reset_moved_card();
        self.position_generation = 0;
        self.alpha = alpha;
        self.refresh_order_rooms = Default::default();
        self.reset_independent_rest();
    }

    pub fn current_mood(&self, now_micros: i64) -> f64 {
        let Some(stamp) = self.time_stamp_micros else {
            return self.mood;
        };
        let prediction = self.mood - self.depletion_rate * hours(now_micros - stamp);
        if (0.0..=24.0).contains(&prediction) {
            prediction
        } else {
            self.mood
        }
    }

    pub fn predict_exhaust(&self, now_micros: i64) -> i64 {
        if self.workaholic
            || self.exhaust_require
            || matches!(self.room.as_str(), "factory" | "train")
        {
            return now_micros + micros(24.);
        }
        let remaining = self.mood - self.lower_limit;
        if let Some(stamp) = self.time_stamp_micros.filter(|_| self.depletion_rate > 0.) {
            let prediction = stamp + micros(remaining / self.depletion_rate - 0.5);
            return self
                .exhaust_time_micros
                .map_or(prediction, |limit| prediction.min(limit));
        }
        if remaining <= 0. {
            now_micros
        } else {
            now_micros + micros(24.)
        }
    }

    pub fn need_to_refresh(&self, now_micros: i64, hours: f64, room: &str) -> bool {
        let interval = if matches!(self.native_name.as_str(), "歌蕾蒂娅" | "见行者") {
            0.5
        } else {
            hours
        };
        self.time_stamp_micros
            .is_none_or(|stamp| stamp + micros(interval) < now_micros)
            || room.starts_with("dorm") && !self.room.starts_with("dorm")
    }

    pub(super) fn known_mood(&self) -> bool {
        self.time_stamp_micros.is_some() && (0.0..=24.0).contains(&self.mood)
    }

    pub fn has_observed_full_mood(&self) -> bool {
        self.known_mood() && self.mood >= self.upper_limit
    }

    fn known_resting_mood(&self, now_micros: i64) -> Option<f64> {
        self.known_mood()
            .then(|| self.current_mood(now_micros))
            .filter(|m| (0.0..=24.0).contains(m))
    }
}

pub fn has_observed_full_mood(op: Option<&Op>) -> bool {
    op.is_some_and(Op::has_observed_full_mood)
}
pub fn has_resting_mood(op: Option<&Op>, now_micros: i64) -> bool {
    op.and_then(|op| op.known_resting_mood(now_micros))
        .is_some()
}
pub fn resting_mood(op: Option<&Op>, now_micros: i64) -> f64 {
    op.and_then(|op| op.known_resting_mood(now_micros))
        .unwrap_or(24.)
}

pub fn resting_threshold_for(op: &Op, policy: &MoodPolicy) -> f64 {
    if !op.group.is_empty()
        && (!op.multi_group() || op.shift_group == op.group)
        && let Some(ratio) = policy.group_resting_thresholds.get(&op.group)
    {
        return *ratio;
    }
    policy.resting_threshold
}

pub fn rescue_mood_threshold(op: &Op, policy: &MoodPolicy) -> f64 {
    op.lower_limit
        + (op.upper_limit - op.lower_limit)
            * resting_threshold_for(op, policy)
            * policy.rescue_threshold
}
