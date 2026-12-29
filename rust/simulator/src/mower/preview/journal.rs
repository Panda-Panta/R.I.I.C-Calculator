//! Roll back only preview writes. Observations, independent rooms split off
//! before the checkpoint and started arrangements are deliberately retained.
use super::*;

/// While preview is in progress only peer tasks may leave the queue. Its
/// active entry is the checkpoint, including any edits made by a preceding
/// split. A direct call without a queued task needs its own snapshot.
enum Checkpoint {
    Queued(usize),
    Detached(Box<Task>),
}

pub(super) struct Journal {
    checkpoint: Checkpoint,
    pub simple: bool,
    removed: Vec<(usize, Task)>,
    fallbacks: Map<String>,
}

impl Journal {
    pub fn new(data: &Data, task: &mut Task, queue: &mut Queue, noop: bool) -> Self {
        let checkpoint = if let Some((i, queued)) =
            queue.iter_mut().enumerate().find(|(_, q)| q.id == task.id)
        {
            // Plan equality alone ignores insertion order. A split or a
            // correction can change either the slots or their replay order.
            if queued.plan.iter().eq(task.plan.iter()) {
                let plan = std::mem::take(&mut task.plan);
                let cached = std::mem::take(&mut queued.plan);
                queued.clone_from(task);
                queued.plan = cached;
                task.plan = plan;
            } else {
                queued.clone_from(task);
            }
            Checkpoint::Queued(i)
        } else {
            Checkpoint::Detached(Box::new(task.clone()))
        };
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
            checkpoint,
            simple,
            removed: Vec::new(),
            fallbacks: Map::default(),
        }
    }

    pub fn original<'a>(&'a self, queue: &'a Queue) -> &'a Task {
        match &self.checkpoint {
            Checkpoint::Queued(i) => &queue[*i],
            Checkpoint::Detached(task) => task,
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
                if let Checkpoint::Queued(active) = &mut self.checkpoint {
                    if i == *active {
                        continue;
                    }
                    if i < *active {
                        *active -= 1;
                    }
                }
                self.removed.push((i, queue.remove(i)));
            }
        }
    }

    pub fn restore_pending(&mut self, queue: &mut Queue) {
        while let Some((i, t)) = self.removed.pop() {
            if let Checkpoint::Queued(active) = &mut self.checkpoint
                && i <= *active
            {
                *active += 1;
            }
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
        let original = self.original(queue);
        if frozen(original) {
            return;
        }
        task.clone_from(original);
        self.restore_pending(queue);
        for (name, old) in self.fallbacks {
            if let Some(op) = data.operators.get_mut(&name) {
                op.dorm_mood_fallback = old;
            }
        }
    }
}
