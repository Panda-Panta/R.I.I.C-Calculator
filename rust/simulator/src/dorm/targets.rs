//! Persist the automatically chosen recipient, but never infer a confirmed
//! ordering from a forecast. Marker validation follows mowerDormRecovery.ts,
//! adapted from Mower alpha c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88
//! (MIT, Copyright 2021 Nano).
use super::{Map, Resident, Room, Value, has_single};
use crate::mower::data::{Data, Op, RecoveryManager};
use std::sync::Arc;

#[derive(Clone, Debug, Default, PartialEq)]
struct Position {
    room: String,
    index: i32,
    version: usize,
}

impl Position {
    fn matches(&self, room: &str, index: i32, version: usize) -> bool {
        self.index == index && self.version == version && self.room == room
    }
}

/// Retain the marker only for a resident observed in the marked slot.
/// Manager versions are checked at lookup, so moving a manager also
/// invalidates marks held by occupants whose own position did not change.
fn managers(op: &Op) -> &[RecoveryManager] {
    if !op.single_recovery_manager
        && !op.dorm_recovery_room.is_empty()
        && op.dorm_recovery_room == op.current_room
        && op.dorm_recovery_index == op.current_index
    {
        &op.dorm_recovery_fixed
    } else {
        &[]
    }
}

#[derive(Clone, Debug, PartialEq)]
struct Observation {
    position: Position,
    managers: Vec<RecoveryManager>,
}

/// Observation snapshots share their identity while read-only. A divergent
/// projection must not be able to reuse another branch's revision numbers.
#[derive(Default, Debug)]
struct Source(Arc<()>);
impl Clone for Source {
    fn clone(&self) -> Self {
        Self::default()
    }
}

#[derive(Clone, Debug, Default)]
struct Observations {
    source: Source,
    revisions: Map<u64>,
    operators: Map<Observation>,
    // Only the few marked residents need to be searched, in registration order.
    marked: Vec<usize>,
}

fn touch(revisions: &mut Map<u64>, room: &str) {
    if !room.starts_with("dorm") {
        return;
    }
    if let Some(revision) = revisions.get_mut(room) {
        *revision += 1;
    } else {
        revisions.insert(room.to_owned(), 1);
    }
}

impl Observations {
    fn append(&mut self, id: &str, op: &Op) {
        touch(&mut self.revisions, &op.current_room);
        let fixed = managers(op);
        if !fixed.is_empty() {
            self.marked.push(self.operators.len());
        }
        self.operators.insert(
            id.to_owned(),
            Observation {
                position: Position {
                    room: op.current_room.clone(),
                    index: op.current_index,
                    version: op.dorm_position_version,
                },
                managers: fixed.to_owned(),
            },
        );
    }

    fn target_order(&self) -> impl Iterator<Item = &str> {
        self.marked
            .iter()
            .map(|&i| self.operators.get_index(i).unwrap().0.as_str())
    }
}

/// Position versions distinguish a round trip to the same bed. Cloned
/// projection worlds share a read-only snapshot until an observation changes.
#[derive(Default, Clone, Debug)]
pub struct Order(Arc<Observations>);

impl Order {
    /// Roster initialization and replacement can change registration order.
    /// Preserve the first valid marker even if the operator set stays the same.
    pub fn sync(&mut self, data: &Data) -> bool {
        if self.0.operators.keys().eq(data.operators.keys()) {
            let mut changed = false;
            for (index, op) in data.operators.values().enumerate() {
                changed |= self.update(index, op);
            }
            return changed;
        }
        let mut next = Observations::default();
        next.operators.reserve(data.operators.len());
        for (id, op) in &data.operators {
            next.append(id, op);
        }
        let changed =
            next.operators != self.0.operators || next.target_order().ne(self.0.target_order());
        self.0 = Arc::new(next);
        changed
    }

    /// An observation or marker write touches one named operator. Avoid
    /// rescanning the entire roster or rebuilding room-to-provider maps.
    pub fn sync_op(&mut self, data: &Data, name: &str) -> bool {
        let Some((index, id, op)) = data.operators.get_full(name) else {
            return self.sync(data);
        };
        if index == self.0.operators.len() && !self.0.operators.contains_key(id) {
            Arc::make_mut(&mut self.0).append(id, op);
            return true;
        }
        if self
            .0
            .operators
            .get_index(index)
            .is_none_or(|(old, _)| old != id)
        {
            return self.sync(data);
        }
        self.update(index, op)
    }

    fn update(&mut self, index: usize, op: &Op) -> bool {
        let prev = &self.0.operators[index];
        let fixed = managers(op);
        if prev
            .position
            .matches(&op.current_room, op.current_index, op.dorm_position_version)
            && prev.managers == fixed
        {
            return false;
        }
        let snapshot = Arc::make_mut(&mut self.0);
        let entry = &mut snapshot.operators[index];
        touch(&mut snapshot.revisions, &entry.position.room);
        if entry.position.room != op.current_room {
            touch(&mut snapshot.revisions, &op.current_room);
        }
        entry.position.room.clone_from(&op.current_room);
        entry.position.index = op.current_index;
        entry.position.version = op.dorm_position_version;
        if entry.managers.is_empty() != fixed.is_empty() {
            match snapshot.marked.binary_search(&index) {
                Ok(i) => {
                    snapshot.marked.remove(i);
                }
                Err(i) => snapshot.marked.insert(i, index),
            }
        }
        if entry.managers != fixed {
            fixed.clone_into(&mut entry.managers);
        }
        true
    }

    pub(super) fn source(&self) -> &Arc<()> {
        &self.0.source.0
    }

    /// A marker can only be active if its complete manager set is present
    /// in the same room. Moving any manager bumps both rooms' revisions.
    pub(super) fn revision(&self, room: &str) -> u64 {
        self.0.revisions.get(room).copied().unwrap_or_default()
    }

    /// The host may evaluate between physical placement and a Mower read.
    /// A resident still observed in a different room cannot be tracked using
    /// this room's revision alone.
    pub(super) fn aligned(&self, room: &Room) -> bool {
        self.0.operators.is_empty()
            || room.operator_ids.iter().all(|id| {
                self.0
                    .operators
                    .get(id)
                    .is_some_and(|o| o.position.room == room.id)
            })
    }

    pub(super) fn confirmed(&self, room: &str, provider: &str) -> Option<&str> {
        let operators = &self.0.operators;
        for &index in &self.0.marked {
            let (target, mark) = operators.get_index(index).unwrap();
            if mark.position.room != room || !mark.managers.iter().any(|m| m.0 == provider) {
                continue;
            }
            if mark.managers.iter().all(|(name, slot, version)| {
                operators
                    .get(name)
                    .is_some_and(|manager| manager.position.matches(room, *slot as i32, *version))
            }) {
                return Some(target);
            }
        }
        None
    }

    fn unchanged(&self, old: &Position, resident: &Resident<'_>, room: &Room) -> bool {
        if let Some(current) = self.0.operators.get(&resident.op.char_id) {
            return *old == current.position;
        }
        old.matches(&room.id, resident.index as i32, 0)
    }

    fn remember(&self, dest: &mut Position, resident: &Resident<'_>, room: &Room) {
        if let Some(current) = self.0.operators.get(&resident.op.char_id) {
            dest.room.clone_from(&current.position.room);
            dest.index = current.position.index;
            dest.version = current.position.version;
        } else {
            dest.room.clone_from(&room.id);
            dest.index = resident.index as i32;
            dest.version = 0;
        }
    }
}

#[derive(Default, Clone, Debug)]
struct Retained {
    active: bool,
    room: String,
    target: String,
    provider_position: Position,
    target_position: Position,
}

#[derive(Default, Clone, Debug)]
pub(super) struct Targets(Map<Retained>);

impl Targets {
    fn release(&mut self, id: &str) {
        if let Some(previous) = self.0.get_mut(id) {
            previous.active = false;
        }
    }

    pub(super) fn prune(&mut self, frame: &crate::Frame) {
        // Prune after all rooms, so a transfer in either direction can be
        // handled without relying on the room traversal order.
        self.0.retain(|provider, _| {
            frame.op(provider).is_some_and(has_single)
                && frame
                    .dorms
                    .iter()
                    .any(|r| r.operator_ids.contains(provider))
        });
    }

    pub(super) fn resolve(
        &mut self,
        room: &Room,
        residents: &[Resident<'_>],
        provider: &Resident<'_>,
        order: &Order,
        requests: &Value,
    ) -> Option<usize> {
        let id = &provider.op.char_id;
        // Count after excluding self and Fiammetta. Only a sole recipient
        // may also have a single-target skill of their own.
        let unfinished = residents
            .iter()
            .filter(|r| &r.op.char_id != id && !r.op.dorm.exclusive && r.unfinished());
        let sole = unfinished.clone().take(2).count() == 1;
        let eligible = unfinished.filter(|r| sole || !has_single(r.op));
        let find = |name: &str| eligible.clone().find(|r| r.op.char_id == name);

        if let Some(request) = requests.get(id) {
            self.release(id);
            // An invalid explicit assumption wastes this provider's bonus.
            return request.as_str().and_then(find).map(|r| r.slot);
        }
        if let Some(target) = order.confirmed(&room.id, id).and_then(find) {
            self.release(id);
            return Some(target.slot);
        }
        if let Some(previous) = self.0.get(id)
            && previous.active
            && previous.room == room.id
            && order.unchanged(&previous.provider_position, provider, room)
            && let Some(target) = find(&previous.target)
            && order.unchanged(&previous.target_position, target, room)
        {
            return Some(target.slot);
        }
        // A strict comparison preserves physical slot order for ties.
        let lowest = eligible.reduce(|best, candidate| {
            if candidate.mood < best.mood {
                candidate
            } else {
                best
            }
        });
        let Some(target) = lowest else {
            self.release(id);
            return None;
        };
        // Keep the small per-provider buffers across routine target changes.
        let previous = if let Some(previous) = self.0.get_mut(id) {
            previous
        } else {
            self.0.entry(id.clone()).or_default()
        };
        previous.active = true;
        previous.room.clone_from(&room.id);
        previous.target.clone_from(&target.op.char_id);
        order.remember(&mut previous.provider_position, provider, room);
        order.remember(&mut previous.target_position, target, room);
        Some(target.slot)
    }
}
