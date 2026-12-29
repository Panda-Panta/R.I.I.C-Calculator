//! For fixed, single-binding jobs, a return batch is exactly the union of the
//! participating primaries' own posts. No preview, normalization or allocation
//! of placeholder room rows is needed when an old derived plan already matches.
use super::{Data, EIGHT_MINUTES, Queue, SECOND, Task, dorm_tasks::insert_ordinary};
use crate::mower::queue::Kind;
use crate::{Map, Plan};

#[derive(Debug)]
struct Due {
    primary: usize,
    time: i64,
    full: bool,
}

#[derive(Debug)]
pub(super) struct Rows {
    pub plan: Plan,
    pub versions: std::sync::Arc<Map<usize>>,
    pub time_micros: i64,
}

impl Rows {
    /// An old ShiftOn may include a backup post. Only real work rows
    /// contribute deadlines, even when the same name appears in a dorm.
    pub fn previous_due(saved: &[Rows], op: &super::Op) -> Option<i64> {
        if !op.current_room.is_empty() && !op.is_resting() {
            return None;
        }
        let previous = saved.iter().rev().find(|task| {
            task.plan
                .iter()
                .any(|(room, row)| !room.starts_with("dorm") && row.contains(&op.name))
        })?;
        previous
            .versions
            .get(&op.name)
            .is_none_or(|&v| v == op.dorm_position_version)
            .then_some(previous.time_micros)
    }

    fn matches(&self, data: &Data, workers: &[usize]) -> bool {
        let mut seen = 0;
        for &idx in workers {
            let op = &data.operators[idx];
            let Some((position, _, row)) = self.plan.get_full(&op.room) else {
                return false;
            };
            // Check insertion order too. Equal room maps can encode different
            // physical read orders. Never reuse a row with unrelated actions.
            if position > seen
                || row.len() != data.plan[&op.room].len()
                || row[op.index as usize] != op.name
            {
                return false;
            }
            if position == seen {
                seen += 1;
            }
        }
        self.plan.len() == seen
            && self
                .plan
                .values()
                .flatten()
                .filter(|n| *n != "Current")
                .count()
                == workers.len()
    }
}

#[derive(Debug, Default)]
pub(super) struct FixedReturns {
    due: Vec<Due>,
    workers: Vec<usize>,
    singles: Vec<usize>,
    pub preferred: Vec<usize>,
    pub off_duty: bool,
}

impl FixedReturns {
    pub fn prepare(&mut self, data: &Data, queue: &Queue) -> bool {
        self.due.clear();
        self.singles.clear();
        self.preferred.clear();
        self.off_duty = false;
        // These cases have consumers of shared beds, queued targets, retained
        // ownership, or projected positions. Use the general planner for them.
        if data.free_room
            || !data.waiting_recovery_names.is_empty()
            || data.plan_conditions.iter().any(|&active| active)
            || data.dorms.iter().any(|b| b.auto_free)
            || queue.tasks.iter().any(|task| {
                task.retains_execution()
                    || task.product_shift_locked
                    || task.backup_shift_active
                    || task.details.backup_group_request.is_some()
                    || !task.details.group_shift_expected.is_empty()
                    || matches!(task.kind, Kind::SelfCorrection | Kind::ReOrder)
                        && !task.plan.is_empty()
            })
        {
            return false;
        }
        // No arrangement projection is possible on this path, so the same
        // roster pass also identifies the two later operator searches.
        for (index, op) in data.operators.values().enumerate() {
            if op.multi_group() {
                return false;
            }
            let high = op.is_high();
            if !high && op.group.is_empty() {
                continue;
            }
            if matches!(op.name.as_str(), "" | "Current" | "Free")
                || data
                    .plan
                    .get(&op.room)
                    .and_then(|row| row.get(op.index as usize))
                    != Some(&op.name)
            {
                return false;
            }
            if high && !op.room.starts_with("dorm") {
                self.off_duty |= op.current_room.is_empty();
                if op.replacement.len() > 1 {
                    self.preferred.push(index);
                }
            }
        }
        true
    }

    pub fn add(&mut self, primary: usize, time: i64, full: bool) {
        self.due.push(Due {
            primary,
            time,
            full,
        });
    }

    pub fn emit(&mut self, data: &Data, queue: &mut Queue, reusable: &mut Vec<Rows>) {
        self.due.sort_by_key(|entry| entry.time);
        let first = queue.tasks.len();
        for batch in self.due.chunk_by(|a, b| a.time == b.time) {
            self.workers.clear();
            let mut full = false;
            for item in batch {
                full |= item.full;
                let owner = &data.operators[item.primary];
                if owner.group.is_empty() {
                    if !self.singles.contains(&item.primary) {
                        self.singles.push(item.primary);
                        self.workers.push(item.primary);
                    }
                } else {
                    // One entry per named group, in original encounter order.
                    self.workers.extend(
                        data.operators
                            .values()
                            .enumerate()
                            .filter(|(_, op)| op.group == owner.group)
                            .map(|(idx, _)| idx),
                    );
                }
            }
            if self.workers.is_empty() {
                continue;
            }
            let time = batch[0].time;
            let floor = data.now_micros - SECOND;
            let start = if full {
                time.max(data.now_micros)
            } else {
                (time - EIGHT_MINUTES).max(floor)
            };
            // Rebuilding a task deliberately creates a fresh identity, even
            // when every destination still matches a previous derived task.
            let mut task = Task::new(Kind::ShiftOn, start);
            if let Some(idx) = reusable
                .iter()
                .position(|rows| rows.matches(data, &self.workers))
            {
                let saved = reusable.swap_remove(idx);
                task.plan = saved.plan;
                // The final pass refreshes versions in plan order and repairs
                // missing, stale or reordered keys even for protected tasks.
                task.recovery_position_versions = saved.versions;
            } else {
                for &idx in &self.workers {
                    let op = &data.operators[idx];
                    let row = if let Some(row) = task.plan.get_mut(&op.room) {
                        row
                    } else {
                        task.plan
                            .entry(op.room.clone())
                            .or_insert_with(|| vec!["Current".into(); data.plan[&op.room].len()])
                    };
                    row[op.index as usize].clone_from(&op.name);
                }
            }
            if full {
                queue.tasks.push(task);
            } else {
                insert_ordinary(&mut queue.tasks, first, task, time, floor);
            }
        }
        reusable.clear();
        // All generated entries are ordinary primary returns, with neither a
        // pending recovery wait nor retained claims. Admission cannot trim one.
        queue.tasks[first..].sort_by_key(|task| task.time_micros);
    }
}
