//! Reuse the current queue between observations. A snapshot belongs to one
//! scheduling state. Task IDs distinguish retained work from regenerated work,
//! and cloning data for a projection starts with an empty snapshot.
use super::{Data, EIGHT_MINUTES, Op, Queue, SECOND, Task};
use crate::mower::{
    data::{Dorm, has_observed_full_mood},
    queue::Kind,
};
use crate::{Map, Set, micros};

#[derive(Debug, Default)]
pub struct AlphaMetaCache {
    warmed: bool,
    snapshot: Option<Box<Snapshot>>,
    pub(super) workspace: Option<Box<super::alpha::Workspace>>,
}

impl Clone for AlphaMetaCache {
    fn clone(&self) -> Self {
        Self::default()
    }
}

#[derive(Debug, Default)]
struct Snapshot {
    from: i64,
    until: i64,
    position_epoch: usize,
    idle_epoch: usize,
    idle_exhausted: bool,
    idle_stopped: Option<i64>,
    operator_count: usize,
    excluded: Set,
    free_room: bool,
    merge_interval: f64,
    adjust: bool,
    wait_gap: bool,
    gap_threshold: f64,
    gap_extra: f64,
    conditions: Vec<bool>,
    group_shifts: Map<bool>,
    beds: Vec<BedState>,
    group_beds: Vec<BedState>,
    watched: Vec<Observation>,
    derived: Vec<(u64, i64)>,
    retained: Vec<u64>,
    first_release: i64,
    after_release: Vec<(u64, i64)>,
}

#[derive(Debug, Default)]
struct BedState {
    name: String,
    due: Option<i64>,
    auto_free: bool,
}

impl BedState {
    fn matches(&self, bed: &Dorm) -> bool {
        self.name == bed.name && self.due == bed.time_micros && self.auto_free == bed.auto_free
    }
    fn update(&mut self, bed: &Dorm) {
        self.name.clone_from(&bed.name);
        self.due = bed.time_micros;
        self.auto_free = bed.auto_free;
    }
}

#[derive(Debug, Default)]
struct Observation {
    ordinal: usize,
    mood: f64,
    stamp: Option<i64>,
    rate: f64,
    prediction: bool,
    upper: f64,
    limit: bool,
    release: Option<f64>,
    fallback: String,
    recovery: Option<(String, usize, i64, i64)>,
}

impl Observation {
    fn matches(&self, op: &Op) -> bool {
        self.mood == op.mood
            && self.stamp == op.time_stamp_micros
            && self.rate == op.depletion_rate
            && self.prediction == op.mood_is_prediction
            && self.upper == op.upper_limit
            && self.limit == op.rest_mood_limit
            && self.release == op.rest_mood_release_limit
            && self.fallback == op.dorm_mood_fallback
            && self.recovery == op.dorm_recovery_observation
    }
    fn update(&mut self, ordinal: usize, op: &Op) {
        self.ordinal = ordinal;
        self.mood = op.mood;
        self.stamp = op.time_stamp_micros;
        self.rate = op.depletion_rate;
        self.prediction = op.mood_is_prediction;
        self.upper = op.upper_limit;
        self.limit = op.rest_mood_limit;
        self.release = op.rest_mood_release_limit;
        self.fallback.clone_from(&op.dorm_mood_fallback);
        self.recovery.clone_from(&op.dorm_recovery_observation);
    }
}

fn inert_retained(task: &Task) -> bool {
    !task.backup_shift_active
        && !task.product_shift_locked
        && task.details.backup_group_request.is_none()
        && !matches!(task.kind, Kind::ReleaseDorm | Kind::FillDorm)
        && task.details.group_shift_expected.is_empty()
        && task.plan.is_empty()
}

fn timed_match(tasks: &[(u64, i64)], index: usize, task: &Task) -> bool {
    let key = (task.id, task.time_micros);
    tasks.get(index) == Some(&key) || tasks.contains(&key)
}

impl Snapshot {
    fn matches(&self, data: &Data) -> bool {
        self.from <= data.now_micros
            && data.now_micros < self.until
            && self.position_epoch == data.position_epoch()
            && self.idle_epoch == data.idle_dorm_refresh_epoch
            && self.idle_exhausted == data.idle_dorm_search_exhausted
            && self.idle_stopped == data.idle_dorm_search_stopped_at_micros
            && data.group_mood_gap_exclusions.is_empty()
            && data.waiting_recovery_names.is_empty()
            && data.busy_resting_names.is_empty()
            && data.backup_group_tasks.is_empty()
            && data.dorm_mood_estimates.is_empty()
            && data.reserved_product_replacements.is_empty()
            && data.excluded_candidates == self.excluded
            && data.free_room == self.free_room
            && data.merge_interval_minutes == self.merge_interval
            && data.adjust_for_run_orders == self.adjust
            && data.group_rest_in_full_on_mood_gap == self.wait_gap
            && data.group_mood_gap_threshold_minutes == self.gap_threshold
            && data.group_mood_gap_max_extra_wait_hours == self.gap_extra
            && data.plan_conditions == self.conditions
            && data.group_shift_state == self.group_shifts
            && data.operators.len() == self.operator_count
            && data.dorms.len() == self.beds.len()
            && data.group_dorms.len() == self.group_beds.len()
            && self
                .beds
                .iter()
                .zip(&data.dorms)
                .all(|(saved, bed)| saved.matches(bed))
            && self
                .group_beds
                .iter()
                .zip(&data.group_dorms)
                .all(|(saved, bed)| saved.matches(bed))
            && self
                .watched
                .iter()
                .all(|saved| saved.matches(&data.operators[saved.ordinal]))
    }

    fn reuse_queue(&self, queue: &mut Queue) -> bool {
        let (mut d, mut p, mut r) = (0, 0, 0);
        let (mut previous, mut sort, mut split) = (i64::MIN, false, false);
        for task in &queue.tasks {
            if task.backup_shift_active
                || task.product_shift_locked
                || task.details.backup_group_request.is_some()
                || !task.details.group_shift_expected.is_empty()
            {
                return false;
            }
            if task.retains_execution() {
                if !inert_retained(task)
                    || !(self.retained.get(r) == Some(&task.id) || self.retained.contains(&task.id))
                {
                    return false;
                }
                r += 1;
                continue;
            }
            split |= r > 0;
            sort |= task.time_micros < previous;
            previous = task.time_micros;
            if matches!(task.kind, Kind::ShiftOn | Kind::ReleaseDorm) {
                if !timed_match(&self.derived, d, task) {
                    return false;
                }
                d += 1;
                continue;
            }
            if matches!(task.kind, Kind::SelfCorrection | Kind::ReOrder) && !task.plan.is_empty()
                || task.kind == Kind::FillDorm && task.details.dorm_recovery_restore.is_empty()
            {
                return false;
            }
            if task.time_micros >= self.first_release && (self.adjust || !task.is_run_order()) {
                if !timed_match(&self.after_release, p, task) {
                    return false;
                }
                p += 1;
            }
        }
        if d != self.derived.len() || p != self.after_release.len() || r != self.retained.len() {
            return false;
        }
        if split || sort {
            // Stable sort retains caller ordering on equal-time manual edits
            // and preserves retained-task order regardless of their timestamps.
            queue.tasks.sort_by_key(|task| {
                if task.retains_execution() {
                    (true, 0)
                } else {
                    (false, task.time_micros)
                }
            });
        }
        true
    }

    fn expires(&mut self, time: i64) {
        self.until = self.until.min(time.max(self.from + 1));
    }
    fn observe_beds(&mut self, data: &Data) {
        let empty = Set::default();
        self.beds.resize_with(data.dorms.len(), BedState::default);
        self.group_beds
            .resize_with(data.group_dorms.len(), BedState::default);
        for (idx, bed) in data.dorms.iter().enumerate() {
            self.beds[idx].update(bed);
            if bed.name.is_empty() || !data.effective_free_slot(bed, &empty, &empty) {
                continue;
            }
            let Some(op) = data.operators.get(&bed.name) else {
                continue;
            };
            let eligible =
                data.free_room && !op.rest_mood_limit && !data.skip_idle_dorm_release(&op.name);
            if !op.is_high() && !eligible {
                continue;
            }
            if let Some(due) = bed.time_micros {
                self.expires(due);
                if op.is_high() && (!op.rest_in_full || !op.group.is_empty()) {
                    self.expires(due - EIGHT_MINUTES + SECOND);
                }
            }
            if eligible && has_observed_full_mood(Some(op)) {
                self.expires(self.from + 1);
            }
        }
        for (idx, bed) in data.group_dorms.iter().enumerate() {
            self.group_beds[idx].update(bed);
            if bed.name.is_empty() {
                continue;
            }
            if let Some(due) = bed.time_micros {
                self.expires(due);
                if data
                    .operators
                    .get(&bed.name)
                    .is_some_and(|op| op.is_high() && (!op.rest_in_full || !op.group.is_empty()))
                {
                    self.expires(due - EIGHT_MINUTES + SECOND);
                }
            }
        }
    }

    fn observe_operator(&mut self, op: &Op) {
        let Some(stamp) = op.time_stamp_micros else {
            return;
        };
        let rate = op.depletion_rate;
        if rate == 0. {
            return;
        }
        let hour = 3_600_000_000.;
        let predicted = op.mood - rate * (self.from - stamp) as f64 / hour;
        let crossing =
            |mood: f64| stamp.saturating_add(((op.mood - mood) / rate * hour).floor() as i64);
        // Outside [0,24] current_mood uses the measured mood again. Expire
        // both at the personal upper limit and at the edge of that interval.
        if rate < 0. {
            if predicted < 0. {
                self.expires(self.from + 1);
            } else if predicted <= 24. {
                if predicted < op.upper_limit {
                    self.expires(crossing(op.upper_limit));
                }
                self.expires(crossing(24.));
            }
        } else if predicted > 24. {
            self.expires(self.from + 1);
        } else if predicted >= 0. {
            if predicted >= op.upper_limit {
                self.expires(crossing(op.upper_limit));
            }
            if predicted >= 24. {
                self.expires(self.from + 1);
            }
            self.expires(crossing(0.));
        }
    }

    fn capture(&mut self, data: &mut Data, queue: &Queue) {
        self.from = data.now_micros;
        self.until = i64::MAX;
        if data.idle_dorm_search_exhausted
            && let Some(stopped) = data.idle_dorm_search_stopped_at_micros
        {
            self.expires(stopped + micros(1.));
        }
        let pending = std::mem::take(&mut data.pending_group_transitions);
        self.observe_beds(data);
        data.pending_group_transitions = pending;
        if data.group_mood_gap_max_extra_wait_hours > 0. {
            let extra = micros(data.group_mood_gap_max_extra_wait_hours);
            for &time in data.group_recovery_return_micros.values() {
                if time + extra > self.from {
                    self.expires(time + extra);
                }
            }
        }
        self.first_release = i64::MAX;
        self.derived.clear();
        self.after_release.clear();
        self.retained.clear();
        for task in &queue.tasks {
            if task.retains_execution() {
                self.retained.push(task.id);
                continue;
            }
            if matches!(task.kind, Kind::ShiftOn | Kind::ReleaseDorm) {
                self.derived.push((task.id, task.time_micros));
                self.expires(task.time_micros);
                if task.kind == Kind::ReleaseDorm {
                    self.first_release = self.first_release.min(
                        task.details
                            .release_start_micros
                            .unwrap_or(task.time_micros),
                    );
                }
            }
        }
        if self.first_release != i64::MAX {
            self.after_release.extend(
                queue
                    .tasks
                    .iter()
                    .filter(|t| {
                        !t.retains_execution()
                            && !matches!(t.kind, Kind::ShiftOn | Kind::ReleaseDorm)
                            && t.time_micros >= self.first_release
                            && (data.adjust_for_run_orders || !t.is_run_order())
                    })
                    .map(|t| (t.id, t.time_micros)),
            );
        }
        let mut count = 0;
        for (ordinal, op) in data.operators.values().enumerate() {
            if !(op.is_resting() || op.current_room.is_empty() && op.is_high()) {
                continue;
            }
            self.observe_operator(op);
            if self.watched.len() == count {
                self.watched.push(Observation::default());
            }
            self.watched[count].update(ordinal, op);
            count += 1;
        }
        self.watched.truncate(count);
        self.position_epoch = data.position_epoch();
        self.idle_epoch = data.idle_dorm_refresh_epoch;
        self.idle_exhausted = data.idle_dorm_search_exhausted;
        self.idle_stopped = data.idle_dorm_search_stopped_at_micros;
        self.operator_count = data.operators.len();
        if self.excluded != data.excluded_candidates {
            self.excluded.clone_from(&data.excluded_candidates);
        }
        self.free_room = data.free_room;
        self.merge_interval = data.merge_interval_minutes;
        self.adjust = data.adjust_for_run_orders;
        self.wait_gap = data.group_rest_in_full_on_mood_gap;
        self.gap_threshold = data.group_mood_gap_threshold_minutes;
        self.gap_extra = data.group_mood_gap_max_extra_wait_hours;
        self.conditions.clone_from(&data.plan_conditions);
        if self.group_shifts != data.group_shift_state {
            self.group_shifts.clone_from(&data.group_shift_state);
        }
    }
}

impl AlphaMetaCache {
    pub(super) fn reuse(&self, data: &Data, queue: &mut Queue) -> bool {
        self.snapshot
            .as_ref()
            .is_some_and(|snapshot| snapshot.matches(data) && snapshot.reuse_queue(queue))
    }
    pub(super) fn invalidate(&mut self) {
        if let Some(cache) = &mut self.snapshot {
            cache.until = i64::MIN;
        }
    }
    pub(super) fn capture(&mut self, data: &mut Data, queue: &Queue) {
        if queue
            .tasks
            .iter()
            .any(|t| t.retains_execution() && !inert_retained(t))
        {
            self.invalidate();
            return;
        }
        if !self.warmed {
            self.warmed = true;
            return;
        }
        if queue.tasks.iter().any(|t| {
            t.backup_shift_active
                || t.product_shift_locked
                || t.details.backup_group_request.is_some()
        }) {
            self.invalidate();
            return;
        }
        self.snapshot
            .get_or_insert_with(Default::default)
            .capture(data, queue);
    }
}
