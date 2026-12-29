//! Convert measured recovery deadlines into return and release tasks. Returns
//! for the same instant share a batch, with strict recovery taking precedence.
use super::{Data, EIGHT_MINUTES, SECOND, Task};
use crate::mower::{
    alpha::{Reservations, alpha_position, alpha_rebalance_closing_dorms},
    data::{
        Dorm, arrangement_group_transitions, commit_group_shifts, normalize_shared_arrangement,
        resting_binding_groups,
    },
    queue::{Kind, ReleaseTargets, merge_release_dorm},
    rooms::project_arrangements,
};
use crate::{Map, Plan, Set};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Ordinary,
    Full,
    Release,
}

struct Batch {
    time: i64,
    names: Vec<String>,
    mode: Mode,
}

type ByTime = indexmap::IndexMap<i64, Batch, rustc_hash::FxBuildHasher>;
#[derive(Default)]
pub(super) struct Batches {
    shifts: ByTime,
    releases: ByTime,
}

impl Batches {
    pub fn shift(&mut self, time: i64, names: impl IntoIterator<Item = String>, full: bool) {
        let batch = self.shifts.entry(time).or_insert_with(|| Batch {
            time,
            names: vec![],
            mode: Mode::Ordinary,
        });
        if full {
            batch.mode = Mode::Full;
        }
        batch.names.extend(names);
    }
    pub fn release(&mut self, time: i64, name: &str) {
        self.releases
            .entry(time)
            .or_insert_with(|| Batch {
                time,
                names: vec![],
                mode: Mode::Release,
            })
            .names
            .push(name.to_owned());
    }
    pub fn generate(
        self,
        data: &Data,
        existing: &ReleaseTargets,
        pending: &[Pending],
    ) -> Vec<Task> {
        if self.shifts.is_empty() && self.releases.is_empty() {
            return vec![];
        }
        let mut ordered: Vec<_> = self
            .shifts
            .into_values()
            .chain(self.releases.into_values())
            .collect();
        ordered.sort_by_key(|b| b.time);
        if data.alpha {
            generate_alpha(data, &ordered, existing, pending)
        } else {
            generate_standard(data, &ordered, existing)
        }
    }
}

pub(super) fn existing_targets(data: &Data, tasks: &[Task]) -> ReleaseTargets {
    let mut existing = ReleaseTargets::default();
    if data.plan_conditions.iter().any(|&active| active) {
        for task in tasks.iter().filter(|t| t.kind == Kind::ShiftOn) {
            for (room, row) in &task.plan {
                for (i, name) in row.iter().enumerate() {
                    if !matches!(name.as_str(), "" | "Current" | "Free") {
                        existing.insert(name.clone(), (room.clone(), i));
                    }
                }
            }
        }
    }
    existing
}

pub(super) fn member_plan(data: &Data, members: &[String]) -> Plan {
    let mut plan = Plan::default();
    for name in members {
        let Some(member) = data.operators.get(name) else {
            continue;
        };
        if member.room.is_empty() {
            continue;
        }
        let Some(slots) = data.plan.get(&member.room) else {
            continue;
        };
        let row = plan
            .entry(member.room.clone())
            .or_insert_with(|| vec!["Current".into(); slots.len()]);
        if let Some(slot) = row.get_mut(member.index as usize)
            && (slot == "Current" || slot == name)
        {
            slot.clone_from(name);
        }
    }
    plan
}

/// Prefer a still-valid queued position across a backup. If its owner is
/// returning in this batch, use the member's actual primary instead.
fn place_member(
    data: &Data,
    name: &str,
    batch: &Batch,
    existing: &ReleaseTargets,
    plan: &mut Plan,
) -> Option<bool> {
    let member = data.operators.get(name)?;
    let primary = (&member.room, member.index as usize);
    let (room, index) = existing
        .get(name)
        .filter(|(room, index)| {
            let Some(native) = data.plan.get(room).and_then(|p| p.get(*index)) else {
                return false;
            };
            let available = plan
                .get(room)
                .and_then(|p| p.get(*index))
                .is_none_or(|n| n == "Current" || n == name);
            available && (native == name || !batch.names.contains(native))
        })
        .map(|(r, i)| (r, *i))
        .unwrap_or(primary);
    let (room, index) = if plan
        .get(room)
        .and_then(|p| p.get(index))
        .is_some_and(|n| n != "Current" && n != name)
    {
        primary
    } else {
        (room, index)
    };
    let slots = data.plan.get(room)?;
    let native = slots.get(index)?;
    let row = plan
        .entry(room.clone())
        .or_insert_with(|| vec!["Current".into(); slots.len()]);
    row[index] = name.to_owned();
    Some(native == name && member.name == name)
}

fn push_batch(
    result: &mut Vec<Task>,
    batch: &Batch,
    plan: Plan,
    now: i64,
    earliest: i64,
    exhaust: bool,
    alpha: bool,
) {
    if batch.mode == Mode::Full {
        let lead = if !alpha && !exhaust { EIGHT_MINUTES } else { 0 };
        result.push(Task {
            plan,
            ..Task::new(Kind::ShiftOn, (batch.time - lead).max(now).max(earliest))
        });
        return;
    }
    let (kind, lead) = if batch.mode == Mode::Release {
        (Kind::ReleaseDorm, 0)
    } else {
        (Kind::ShiftOn, EIGHT_MINUTES)
    };
    let floor = (now - SECOND).max(earliest);
    let task = Task {
        plan,
        ..Task::new(kind, (batch.time - lead).max(floor))
    };
    insert_ordinary(result, 0, task, batch.time, floor);
}

/// Overdue-clamped returns may need to precede a previously generated
/// return. Keep the input queue prefix out of the tie search.
pub(super) fn insert_ordinary(
    result: &mut Vec<Task>,
    first: usize,
    mut task: Task,
    raw: i64,
    floor: i64,
) {
    for index in (first..result.len()).rev() {
        let other = &result[index];
        if other.time_micros < raw {
            break;
        }
        if other.kind == task.kind {
            task.time_micros = other.time_micros.max(floor);
            result.insert(index, task);
            return;
        }
    }
    result.push(task);
}

fn generate_standard(data: &Data, batches: &[Batch], existing: &ReleaseTargets) -> Vec<Task> {
    let mut result = vec![];
    let mut planned = Set::default();
    for batch in batches {
        let mut plan = Plan::default();
        let mut exhaust = false;
        for name in &batch.names {
            if name.is_empty() || planned.contains(name) {
                continue;
            }
            let Some(op) = data.operators.get(name) else {
                continue;
            };
            exhaust |= op.exhaust_require;
            if !op.is_high() {
                if batch.mode == Mode::Release && data.skip_idle_dorm_release(name) {
                    continue;
                }
                let Some(row) = data.plan.get(&op.current_room) else {
                    continue;
                };
                if op.current_index as usize >= row.len() {
                    continue;
                }
                plan.entry(op.current_room.clone())
                    .or_insert_with(|| vec!["Current".into(); row.len()])
                    [op.current_index as usize] = "Free".into();
            } else {
                let members = if op.group.is_empty() {
                    vec![name.clone()]
                } else {
                    data.group(&op.group)
                };
                for member in members {
                    if place_member(data, &member, batch, existing, &mut plan).is_some() {
                        planned.insert(member);
                    }
                }
            }
        }
        if plan.is_empty() || batch.mode == Mode::Release && !data.free_room {
            continue;
        }
        push_batch(
            &mut result,
            batch,
            plan,
            data.now_micros,
            i64::MIN,
            exhaust,
            false,
        );
    }
    merge_release_dorm(&mut result, data.merge_interval_minutes);
    result
}

pub(super) fn closes_auto_free(data: &Data, plan: &Plan) -> bool {
    data.dorms.iter().any(|bed| {
        if !bed.auto_free {
            return false;
        }
        let (room, index) = &bed.position;
        plan.get(room)
            .and_then(|row| row.get(*index))
            .is_some_and(|name| {
                !matches!(name.as_str(), "" | "Current" | "Free")
                    && data.plan.get(room).and_then(|row| row.get(*index)) == Some(name)
            })
    })
}

pub(super) fn arrangement_resources(plan: &Plan) -> Reservations {
    let mut resources = Reservations::default();
    for (room, row) in plan {
        for (index, name) in row.iter().enumerate() {
            if name == "Current" {
                continue;
            }
            resources.slots.insert(alpha_position(room, index));
            if !matches!(name.as_str(), "Free" | "") {
                resources.names.insert(name.clone());
            }
        }
    }
    resources
}

pub(super) struct Pending {
    pub plan: Plan,
    pub time: i64,
}

pub(super) fn after_pending(plan: &Plan, pending: &[Pending]) -> i64 {
    if pending.is_empty() {
        return i64::MIN;
    }
    let resources = arrangement_resources(plan);
    pending
        .iter()
        .filter(|task| {
            task.plan.iter().any(|(room, row)| {
                row.iter().enumerate().any(|(index, name)| {
                    name != "Current"
                        && (resources.slots.contains(&alpha_position(room, index))
                            || !matches!(name.as_str(), "Free" | "")
                                && resources.names.contains(name))
                })
            })
        })
        .map(|t| t.time + SECOND)
        .max()
        .unwrap_or(i64::MIN)
}

/// Project lazily. Most return batches never depend on another group's
/// transitions and do not need a second copy of the full operator roster.
struct Shadow<'a> {
    original: &'a Data,
    copy: Option<Box<Data>>,
    reset: Vec<usize>,
    reset_auto_free: bool,
    deferred: Map<bool>,
}

fn reset_bed(bed: &mut Dorm) {
    bed.name.clear();
    bed.time_micros = None;
}

impl<'a> Shadow<'a> {
    fn new(data: &'a Data) -> Self {
        let mut shadow = Self {
            original: data,
            copy: None,
            reset: vec![],
            reset_auto_free: false,
            deferred: Map::default(),
        };
        if !data.pending_group_transitions.is_empty() {
            shadow.materialize();
        }
        shadow
    }
    fn read(&self) -> &Data {
        self.copy.as_deref().unwrap_or(self.original)
    }
    fn materialize(&mut self) -> &mut Data {
        self.copy
            .get_or_insert_with(|| {
                let mut projected = Box::new(project_arrangements(self.original, &[]));
                for index in self.reset.drain(..) {
                    reset_bed(&mut projected.dorms[index]);
                }
                if !self.deferred.is_empty() {
                    commit_group_shifts(&mut projected, &self.deferred);
                }
                projected
            })
            .as_mut()
    }
    fn free_position(&mut self, name: &str, personal_release: bool) -> Option<(String, usize)> {
        let projected = self
            .read()
            .dorms
            .iter()
            .enumerate()
            .find(|(idx, bed)| bed.name == name && !self.reset.contains(idx))
            .map(|(idx, bed)| (idx, bed.position.clone(), bed.auto_free));
        if let Some((idx, position, auto_free)) = projected {
            if let Some(copy) = &mut self.copy {
                reset_bed(&mut copy.dorms[idx]);
            } else {
                self.reset.push(idx);
                self.reset_auto_free |= auto_free;
            }
            return Some(position);
        }
        // A projected return can close this temporary bed before its physical
        // return. Its owner's independent release still targets the real bed.
        if personal_release {
            self.original
                .dorms
                .iter()
                .rev()
                .find(|b| b.name == name)
                .map(|b| b.position.clone())
        } else {
            None
        }
    }
}

fn generate_alpha(
    data: &Data,
    batches: &[Batch],
    existing: &ReleaseTargets,
    pending: &[Pending],
) -> Vec<Task> {
    let mut shadow = Shadow::new(data);
    let mut result = vec![];
    let mut planned = Set::default();
    let has_auto_free = data.dorms.iter().any(|b| b.auto_free);
    let shared = data
        .operators
        .values()
        .any(|op| op.multi_group() || op.independent_rest());
    let last_shift = batches.iter().rposition(|b| b.mode != Mode::Release);
    let now = data.now_micros;
    for (idx, batch) in batches.iter().enumerate() {
        let mut plan = Plan::default();
        let release = batch.mode == Mode::Release;
        let mut native = shadow.copy.is_none() && !has_auto_free;
        for name in &batch.names {
            if name.is_empty() || !release && planned.contains(name) {
                continue;
            }
            let state = shadow.read();
            let Some(op) = state.operators.get(name) else {
                continue;
            };
            let high = op.is_high();
            if !high || release {
                native = false;
                if release && state.skip_idle_dorm_release(name) {
                    continue;
                }
                if state
                    .plan
                    .get(&op.current_room)
                    .and_then(|r| r.get(op.current_index as usize))
                    .is_none()
                {
                    continue;
                }
                let Some((room, index)) = shadow.free_position(name, release) else {
                    continue;
                };
                let state = shadow.read();
                let Some(slots) = state.plan.get(&room) else {
                    continue;
                };
                if index >= slots.len() {
                    continue;
                }
                if release {
                    if state.free_room {
                        let mut row = vec!["Current".into(); slots.len()];
                        row[index] = "Free".into();
                        let single = [(room, row)].into_iter().collect();
                        let time = batch
                            .time
                            .max(now - SECOND)
                            .max(after_pending(&single, pending));
                        result.push(Task {
                            plan: single,
                            metadata: name.clone(),
                            ..Task::new(Kind::ReleaseDorm, time)
                        });
                        if !high {
                            planned.insert(name.clone());
                        }
                    }
                } else {
                    plan.entry(room)
                        .or_insert_with(|| vec!["Current".into(); slots.len()])[index] =
                        "Free".into();
                }
            } else {
                let members = if op.group.is_empty() {
                    vec![name.clone()]
                } else {
                    state.shift_group_members(&op.group)
                };
                for member in members {
                    let Some(worker) = state.operators.get(&member) else {
                        continue;
                    };
                    if worker.independent_rest()
                        && (&member != name
                            || !resting_binding_groups(state, worker, &Map::default()).is_empty())
                    {
                        continue;
                    }
                    if let Some(primary) = place_member(state, &member, batch, existing, &mut plan)
                    {
                        native &= primary;
                        planned.insert(member);
                    }
                }
            }
        }
        if plan.is_empty() {
            continue;
        }
        if !release && (!native || shared) {
            let transitions = arrangement_group_transitions(shadow.read(), &plan);
            if shadow.copy.is_none() && shadow.reset_auto_free && shared {
                shadow.materialize();
            }
            if !normalize_shared_arrangement(
                shadow.read(),
                &mut plan,
                &transitions,
                &Set::default(),
            ) {
                continue;
            }
            if shared {
                for op in shadow.read().operators.values() {
                    if op.multi_group()
                        && !resting_binding_groups(shadow.read(), op, &transitions).is_empty()
                    {
                        planned.shift_remove(&op.name);
                    }
                }
            }
            if closes_auto_free(shadow.read(), &plan) {
                let projection = shadow.materialize();
                commit_group_shifts(projection, &transitions);
                let recalled = alpha_rebalance_closing_dorms(projection, &mut plan, &planned);
                planned.extend(recalled);
            } else if last_shift.is_some_and(|last| idx < last) {
                if shared || shadow.copy.is_some() && !transitions.is_empty() {
                    commit_group_shifts(shadow.materialize(), &transitions);
                } else {
                    shadow.deferred.extend(transitions);
                }
            }
        }
        if release && !shadow.read().free_room {
            continue;
        }
        let earliest = after_pending(&plan, pending);
        push_batch(&mut result, batch, plan, now, earliest, false, true);
    }
    result.sort_by_key(|task| task.time_micros);
    result
}
