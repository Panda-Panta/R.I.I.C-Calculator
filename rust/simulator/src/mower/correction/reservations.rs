//! Dynamic exhaustion deadlines depend on roles and products. A concrete or
//! retained execution belongs to the queue even after a backup plan changes.
use crate::mower::{
    data::Data,
    queue::{Kind, Task},
};
use crate::{Map, Set, Value};
use rustc_hash::FxHashMap;

#[derive(Clone, Debug, PartialEq)]
struct Role {
    room: String,
    index: i32,
    group: String,
    replacement: Vec<String>,
    high: bool,
    exhaust: bool,
    workaholic: bool,
    rest_in_full: bool,
    lower: f64,
    upper: f64,
    facility: Value,
}

type Signature = Vec<(String, Option<Role>)>;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ExhaustSignatures(FxHashMap<u64, Signature>);

impl ExhaustSignatures {
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
}

fn dynamic(task: &Task) -> bool {
    task.kind == Kind::ExhaustOff
        && task.details.backup_group_request.is_none()
        && task.plan.is_empty()
        && !task.retains_execution()
}

fn signature(data: &Data, task: &Task, rooms: &Map<Value>) -> Signature {
    let mut names: Set = task.metadata.split(',').map(str::to_owned).collect();
    // Only expand originally named groups, never groups of their followers.
    for i in 0..names.len() {
        if let Some(op) = data
            .operators
            .get(&names[i])
            .filter(|op| !op.group.is_empty())
        {
            names.extend(data.group(&op.group));
        }
    }
    names.sort_unstable();
    names
        .into_iter()
        .map(|name| {
            let role = data.operators.get(&name).map(|op| Role {
                room: op.room.clone(),
                index: op.index,
                group: op.group.clone(),
                replacement: op.replacement.clone(),
                high: op.is_high(),
                exhaust: op.exhaust_require,
                workaholic: op.workaholic,
                rest_in_full: op.rest_in_full,
                lower: op.lower_limit,
                upper: op.upper_limit,
                facility: rooms.get(&op.room).cloned().unwrap_or_default(),
            });
            (name, role)
        })
        .collect()
}

pub fn exhaust_task_signatures(
    data: &Data,
    tasks: &[Task],
    rooms: &Map<Value>,
) -> ExhaustSignatures {
    ExhaustSignatures(
        tasks
            .iter()
            .filter(|t| dynamic(t))
            .map(|task| (task.id, signature(data, task, rooms)))
            .collect(),
    )
}

pub fn invalidate_exhaust_tasks(
    data: &Data,
    tasks: &mut Vec<Task>,
    previous: &ExhaustSignatures,
    rooms: &Map<Value>,
) {
    if previous.is_empty() {
        return;
    }
    tasks.retain(|task| {
        !dynamic(task)
            || previous
                .0
                .get(&task.id)
                .is_none_or(|before| *before == signature(data, task, rooms))
    });
}
