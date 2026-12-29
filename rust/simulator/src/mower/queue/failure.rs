//! Retained task failure snapshots from Mower alpha 3ad69f15 (MIT).
//! A deadline is not retry evidence. Watch the failed intent, its measured
//! operators and only the positions and dependencies needed to execute it.
use super::guard::{RetryInputs, reserves};
use super::{ExecutionFailure, Kind, Queue, Task, TaskFailureSnapshot};
use crate::mower::{
    backup::held_rest_groups,
    correction::{prepare_correction_recovery, refresh_derived_correction},
    data::{
        Data, GroupBinding, Op, arrangement_group_transitions, resting_binding_groups,
        shared_replacements,
    },
    meta::reconcile_retained_recovery,
    ordinary::{replacement_dependency_names, replacement_reservations},
};
use crate::{Map, Plan, Set, World};
use serde::{Serialize, Serializer};
use std::borrow::Cow;

/// Serialize borrowed rows directly. The pending task already owns the
/// canonical order, and none of these temporary projections need a key map.
struct Entries<I>(I);
impl<I, K, V> Serialize for Entries<I>
where
    I: Iterator<Item = (K, V)> + Clone,
    K: Serialize,
    V: Serialize,
{
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_map(self.0.clone())
    }
}

struct Row<I>(I);
impl<I> Serialize for Row<I>
where
    I: Iterator + Clone,
    I::Item: Serialize,
{
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.collect_seq(self.0.clone())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Binding<'a> {
    group: &'a str,
    replacement: &'a [String],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LiveSlot<'a> {
    agent: &'a str,
    group: &'a str,
    replacement: &'a [String],
    #[serde(serialize_with = "serialize_bindings")]
    group_bindings: &'a [GroupBinding],
}

fn serialize_bindings<S: Serializer>(bindings: &[GroupBinding], s: S) -> Result<S::Ok, S::Error> {
    s.collect_seq(bindings.iter().map(|b| Binding {
        group: &b.group,
        replacement: &b.replacement,
    }))
}

impl<'a> LiveSlot<'a> {
    fn new(agent: &'a str, op: Option<&'a Op>) -> Self {
        Self {
            agent,
            group: op.map_or("", |o| o.group.as_str()),
            replacement: op.map_or(&[], |o| &o.replacement),
            group_bindings: op.map_or(&[], |o| &o.group_bindings),
        }
    }
}

type Shared<'a> = (&'a str, &'a str, i32, Vec<String>, Vec<String>);

/// The serialized intent preserves row and candidate order. It excludes the
/// simulation clock, predictions and unrelated backup or product changes.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Intent<'a, Source, Live, Products> {
    plan: &'a Plan,
    metadata: &'a str,
    expected: &'a Map<String>,
    correction_groups: Vec<(&'a str, bool)>,
    effective_plan: Source,
    live_plan: Live,
    products: Products,
    shared: Vec<Shared<'a>>,
    eligibility: Vec<(&'a str, bool, bool, bool)>,
    reserved_slots: Vec<&'a str>,
}

fn correction_groups<'a>(data: &'a Data, task: &Task) -> Vec<(&'a str, bool)> {
    if !task.derived_correction || task.kind != Kind::SelfCorrection {
        return Vec::new();
    }
    let mut groups = Vec::new();
    for (room, row) in &task.plan {
        let primary = data.plan.get(room);
        for (index, name) in row.iter().enumerate() {
            if name == "Current" {
                continue;
            }
            for worker in std::iter::once(name).chain(primary.and_then(|r| r.get(index))) {
                let Some(op) = data.operators.get(worker) else {
                    continue;
                };
                if !op.group.is_empty() {
                    groups.push(op.group.as_str());
                }
                groups.extend(
                    op.group_bindings
                        .iter()
                        .map(|b| b.group.as_str())
                        .filter(|g| !g.is_empty()),
                );
            }
        }
    }
    groups.sort_unstable();
    groups.dedup();
    groups
        .into_iter()
        .map(|g| (g, data.group_is_resting(g)))
        .collect()
}

/// Failed normalization can omit implicit followers from the plan. Track only
/// bindings affected by this candidate and the covers needed while resting.
fn shared_followers<'a>(data: &'a Data, task: &Task, names: &mut Set) -> Vec<Shared<'a>> {
    if !data.alpha || !data.has_multi_group() {
        return Vec::new();
    }
    let mut transitions = arrangement_group_transitions(data, &task.plan);
    transitions.extend(
        task.details
            .group_shift_transitions
            .iter()
            .map(|(g, &v)| (g.clone(), v)),
    );
    let mut shared = Vec::new();
    for op in data.operators.values().filter(|op| op.multi_group()) {
        if op.index >= task.plan.get(&op.room).map_or(0, |r| r.len() as i32)
            && !op
                .group_bindings
                .iter()
                .any(|b| transitions.contains_key(&b.group))
        {
            continue;
        }
        let groups = resting_binding_groups(data, op, &transitions);
        let covers = if groups.is_empty() {
            Vec::new()
        } else {
            shared_replacements(op, &groups)
        };
        names.insert(op.name.clone());
        names.extend(covers.iter().cloned());
        shared.push((op.name.as_str(), op.room.as_str(), op.index, groups, covers));
    }
    shared
}

fn reserving_others(tasks: &[Task], id: u64) -> Cow<'_, [Task]> {
    if tasks.iter().all(|task| task.id != id) {
        return Cow::Borrowed(tasks);
    }
    Cow::Owned(
        tasks
            .iter()
            .filter(|task| task.id != id && reserves(task))
            .cloned()
            .collect(),
    )
}

struct Watch {
    scope: Set,
    names: Set,
}

impl Watch {
    fn operators<'a>(&'a self, data: &'a Data) -> impl Iterator<Item = &'a Op> + 'a {
        data.operators
            .values()
            .filter(|op| self.names.contains(&op.name) || self.scope.contains(&op.current_room))
    }

    /// Positions and timestamps for all original observations are checked
    /// before rebuilding the intent. Only membership can still differ.
    fn same_members(&self, data: &Data, before: &TaskFailureSnapshot) -> bool {
        let mut count = 0;
        for op in self.operators(data) {
            if !before.observations.contains_key(&op.name) {
                return false;
            }
            count += 1;
        }
        count == before.observations.len()
    }
}

fn snapshot(
    w: &World,
    data: &Data,
    pending: &[Task],
    task: &Task,
    rooms: &[String],
) -> (String, Watch) {
    let mut scope: Set = rooms.iter().cloned().collect();
    for key in task.details.group_shift_expected.keys() {
        if let Some((room, _)) = key.rsplit_once('\0') {
            scope.insert(room.to_owned());
        }
    }
    let mut names: Set = task
        .plan
        .values()
        .flatten()
        .chain(task.details.group_shift_expected.values())
        .cloned()
        .collect();
    if task.kind == Kind::ExhaustOff || !task.coordination_request_names.is_empty() {
        let dependencies = if task.coordination_request_names.is_empty() {
            replacement_dependency_names(data, task.metadata.split(','))
        } else {
            replacement_dependency_names(data, &task.coordination_request_names)
        };
        if names.is_empty() {
            names = dependencies;
        } else {
            names.extend(dependencies);
        }
        let mut watch_room = |room: &String| {
            if !scope.contains(room) {
                scope.insert(room.clone());
            }
        };
        for room in data.plan.keys().filter(|room| room.starts_with("dorm")) {
            watch_room(room);
        }
        for op in names.iter().filter_map(|name| data.operators.get(name)) {
            watch_room(&op.room);
            if !op.current_room.is_empty() {
                watch_room(&op.current_room);
            }
        }
    }
    let others = reserving_others(pending, task.id);
    let reservations = replacement_reservations(data, &others, &[]);
    let shared = shared_followers(data, task, &mut names);
    let source = &w.config["mowerSourcePlan"];
    let effective_plan = Entries(
        scope
            .iter()
            .filter_map(|room| source.get(room).map(|row| (room, row))),
    );
    let products = Entries(scope.iter().map(|room| (room, w.products.get(room))));
    let live_plan = Entries(scope.iter().map(|room| {
        let agents = data.plan.get(room).map_or(&[][..], Vec::as_slice);
        (
            room,
            Row(agents
                .iter()
                .map(|name| LiveSlot::new(name, data.operators.get(name)))),
        )
    }));
    let mut eligibility: Vec<_> = names
        .iter()
        .map(|name| {
            (
                name.as_str(),
                data.busy_resting_names.contains(name),
                data.excluded_candidates.contains(name),
                reservations.reserved_names.contains(name),
            )
        })
        .collect();
    eligibility.sort_unstable_by_key(|t| t.0);
    let mut reserved_slots: Vec<_> = reservations
        .reserved_slots
        .iter()
        .filter(|slot| {
            slot.split_once('\0')
                .is_some_and(|(room, _)| scope.contains(room))
        })
        .map(String::as_str)
        .collect();
    reserved_slots.sort_unstable();
    let intent = Intent {
        plan: &task.plan,
        metadata: &task.metadata,
        expected: &task.details.group_shift_expected,
        correction_groups: correction_groups(data, task),
        effective_plan,
        live_plan,
        products,
        shared,
        eligibility,
        reserved_slots,
    };
    let intent = serde_json::to_string(&intent).expect("task intent contains only JSON fields");
    (intent, Watch { scope, names })
}

pub fn retain_failed_task(
    w: &World,
    data: &Data,
    pending: &[Task],
    task: &mut Task,
    reason: &str,
    rooms: Option<&[String]>,
) {
    let rooms = rooms.map_or_else(|| task.plan.keys().cloned().collect(), |r| r.to_vec());
    let (intent, watch) = snapshot(w, data, pending, task, &rooms);
    let observations = watch
        .operators(data)
        .map(|op| {
            let stamp = if op.mood_is_prediction {
                None
            } else {
                op.time_stamp_micros
            };
            (
                op.name.clone(),
                (op.current_room.clone(), op.current_index, stamp),
            )
        })
        .collect();
    task.execution_failure = Some(Box::new(ExecutionFailure {
        reason: reason.into(),
        snapshot: TaskFailureSnapshot {
            intent,
            observations,
        },
        checked: None,
        rooms,
    }));
}

fn suspended(task: &Task) -> bool {
    task.execution_failure.is_some() && task.replacement_check.is_none()
}

pub fn has_failed_tasks(tasks: &[Task]) -> bool {
    tasks.iter().any(suspended)
}

fn should_resume(
    w: &World,
    data: &mut Data,
    others: &[Task],
    task: &mut Task,
    held: &mut Option<Set>,
) -> bool {
    if let Some(waiting) = &task.details.waiting_forced_rest {
        let active = held.get_or_insert_with(|| held_rest_groups(data, true));
        if waiting.iter().any(|g| active.contains(g)) {
            return false;
        }
        task.details.waiting_forced_rest = None;
        task.execution_retained = true;
        return true;
    }
    let failure = task.execution_failure.as_ref().unwrap();
    if (failure.reason.starts_with("组员尚未确认回满心情")
        || failure.reason.starts_with("需要回满的主班心情尚未满足要求"))
        && prepare_correction_recovery(data, task, others)
    {
        task.coordination_dependency_wait = false;
        task.execution_retained = false;
        return true;
    }
    let failure = task.execution_failure.as_ref().unwrap();
    if failure
        .checked
        .as_ref()
        .is_some_and(|inputs| inputs.valid(w, data, task, failure, others))
    {
        return false;
    }
    let failure = task.execution_failure.as_mut().unwrap();
    let mut changed = false;
    for (name, (room, index, stamp)) in &mut failure.snapshot.observations {
        let Some(op) = data.operators.get(name) else {
            changed = true;
            break;
        };
        if op.mood_is_prediction {
            *stamp = None;
        }
        if op.current_room != *room
            || op.current_index != *index
            || !op.mood_is_prediction && op.time_stamp_micros != *stamp
        {
            changed = true;
            break;
        }
    }
    // Reconciliation requires a previously watched dorm occupant to return
    // to work. A complete match of measured positions rules that out.
    reconcile_retained_recovery(data, task);
    if !changed {
        let failure = task.execution_failure.as_ref().unwrap();
        let (intent, watch) = snapshot(w, data, others, task, &failure.rooms);
        if intent == failure.snapshot.intent && watch.same_members(data, &failure.snapshot) {
            // Allocate the optional guard only after a repeated unchanged check.
            let checked = RetryInputs::capture(w, data, task, others, watch.scope);
            task.execution_failure.as_mut().unwrap().checked = checked;
            return false;
        }
    }
    refresh_derived_correction(data, task, others);
    task.coordination_dependency_wait = false;
    task.execution_retained = true;
    true
}

pub fn resume_failed_tasks(w: &World, data: &mut Data, queue: &mut Queue) -> bool {
    let mut held = None;
    let mut changed = false;
    for i in 0..queue.tasks.len() {
        if !suspended(&queue.tasks[i]) {
            continue;
        }
        // A task cannot reserve its own resources. Reinsert in place so that
        // the next failure sees the exact queue left by the preceding check.
        let mut task = queue.tasks.remove(i);
        if should_resume(w, data, &queue.tasks, &mut task, &mut held) {
            task.execution_failure = None;
            changed = true;
        }
        queue.tasks.insert(i, task);
    }
    changed
}
