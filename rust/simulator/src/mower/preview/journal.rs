//! Roll back only preview writes. Observations, independent rooms split off
//! before the checkpoint and started arrangements are deliberately retained.
use super::*;

pub(super) struct Journal {
    pub original: Task,
    pub simple: bool,
    removed: Vec<(usize, Task)>,
    fallbacks: Map<String>,
}

impl Journal {
    pub fn new(data: &Data, task: &Task, noop: bool) -> Self {
        let simple = data.alpha
            && noop
            && !frozen(task)
            && task.replacement_check.is_none()
            && !task.exhaust_support
            && !task.preferred_replacement_restore
            && data.plan_conditions.is_empty()
            && task.details.backup_shift_conditions.is_none()
            && task.details.backup_shift_intent.is_none()
            && !data.has_multi_group();
        Self {
            original: task.clone(),
            simple,
            removed: Vec::new(),
            fallbacks: Map::default(),
        }
    }

    /// A preview never mutates another task in place. Keeping just the removed
    /// entries preserves identity and stable order without cloning the queue.
    pub fn consume(&mut self, queue: &mut Queue, coalesced: &[Task]) {
        if coalesced.is_empty() {
            return;
        }
        for i in (0..queue.len()).rev() {
            if coalesced.iter().any(|t| t.id == queue[i].id) {
                self.removed.push((i, queue.remove(i)));
            }
        }
    }

    pub fn restore_pending(&mut self, queue: &mut Queue) {
        while let Some((i, t)) = self.removed.pop() {
            queue.insert(i, t);
        }
    }

    pub fn set_fallback(&mut self, op: &mut Op, value: &str) {
        if op.dorm_mood_fallback != value {
            self.fallbacks
                .entry(op.name.clone())
                .or_insert_with(|| op.dorm_mood_fallback.clone());
            op.dorm_mood_fallback = value.into();
        }
    }

    pub fn rollback(mut self, data: &mut Data, task: &mut Task, queue: &mut Queue) {
        if frozen(&self.original) {
            return;
        }
        self.restore_pending(queue);
        *task = self.original;
        for (name, old) in self.fallbacks {
            if let Some(op) = data.operators.get_mut(&name) {
                op.dorm_mood_fallback = old;
            }
        }
    }
}
