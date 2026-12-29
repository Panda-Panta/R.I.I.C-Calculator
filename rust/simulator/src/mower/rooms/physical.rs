use super::{Buffers, concrete};
use crate::mower::{queue::Kind, runtime::Scheduler};
use crate::{Host, Plan, World};
use std::fmt::Write;

fn slot_keys<'a>(slots: &'a mut Plan, room: &str, length: usize) -> &'a [String] {
    if !slots.contains_key(room) {
        slots.insert(room.to_owned(), Vec::with_capacity(length));
    }
    let keys = &mut slots[room];
    for index in keys.len()..length {
        keys.push(format!("{room}_{index}"));
    }
    &keys[..length]
}

/// Replace the used prefix of a row in order, reusing the previous strings.
/// Callers control the row's length so shorter selections never read stale slots.
pub(super) fn write_name(row: &mut Vec<String>, index: usize, name: &str) {
    if let Some(value) = row.get_mut(index) {
        if value != name {
            name.clone_into(value);
        }
    } else {
        row.push(name.into());
    }
}

impl Buffers {
    pub(super) fn read_physical(&mut self, w: &World, room: &str, length: usize) -> Vec<String> {
        let mut names = std::mem::take(&mut self.names);
        if self.managed && self.physical.read(w, room, length, &mut names) {
            return names;
        }
        for (i, key) in slot_keys(&mut self.slots, room, length).iter().enumerate() {
            write_name(&mut names, i, occupant(w, key));
        }
        names
    }
}

fn occupant<'a>(w: &'a World, slot: &str) -> &'a str {
    w.beds
        .get(slot)
        .or_else(|| w.occupants.get(slot))
        .map_or("", String::as_str)
}

/// Read the real roster, even while an observation still points to an old
/// work position. A dynamic bed takes precedence over a static slot.
pub fn physical_room(w: &World, room: &str, length: usize) -> Vec<String> {
    (0..length)
        .map(|index| occupant(w, &format!("{room}_{index}")).to_owned())
        .collect()
}

pub fn physical_rate(w: &World, host: &mut Host, name: &str, room: &str) -> f64 {
    if room.starts_with("dorm") {
        if w.config["fiammetta"]["operatorId"] == name {
            return 2.;
        }
        host.rates(w).recovery.get(name).copied().unwrap_or(0.)
    } else {
        -host.rates(w).work.get(name).copied().unwrap_or(0.)
    }
}

pub fn project_public_state(s: &mut Scheduler, w: &mut World) {
    let data = &s.data;
    // Reuse the registration table's indices even with a large idle roster.
    // Rebuild from actual placements because observations can lag a transfer.
    let present = &mut s.room_buffers.present;
    present.clear();
    present.resize(data.operators.len(), false);
    for name in w.occupants.values().chain(w.beds.values()) {
        if let Some(i) = data.operators.get_index_of(name) {
            present[i] = true;
        }
    }
    let (mut completed, mut standby, mut pending) = (0, 0, 0);
    for (index, op) in data.operators.values().enumerate() {
        if !op.is_high() {
            continue;
        }
        if op.workaholic {
            if op.current_room.is_empty() {
                write_name(&mut w.standby_workaholics, standby, &op.name);
                standby += 1;
            }
        } else if op.current_room.is_empty()
            && op.time_stamp_micros.is_some()
            && op.mood >= op.upper_limit
        {
            write_name(&mut w.completed_rest, completed, &op.name);
            completed += 1;
        } else if !op.room.starts_with("dorm") && !present[index] && !data.is_standby(&op.name) {
            write_name(&mut w.pending_rest, pending, &op.name);
            pending += 1;
        }
    }
    w.completed_rest.truncate(completed);
    w.standby_workaholics.truncate(standby);
    w.pending_rest.truncate(pending);
    project_public_schedule(s, w);
}

/// Queue deadlines can change even on a device wake with no physical change.
/// Keep each key's first occurrence and last deadline, in current queue order.
pub fn project_public_schedule(s: &mut Scheduler, w: &mut World) {
    w.next_planning_time = f64::INFINITY;
    w.next_fiammetta_check_time = f64::INFINITY;
    let deadlines = &mut w.return_deadlines;
    let key = &mut s.room_buffers.deadline;
    let mut written = 0;
    for task in &s.queue.tasks {
        match task.kind {
            Kind::NotSpecific if task.plan.is_empty() => {
                w.next_planning_time = w.next_planning_time.min(task.time());
            }
            Kind::Fiammetta => {
                w.next_fiammetta_check_time = w.next_fiammetta_check_time.min(task.time());
            }
            Kind::ShiftOn => {
                let time = task.time();
                for name in task.plan.values().flatten().filter(|n| concrete(n)) {
                    let Some(op) = s.data.operators.get(name) else {
                        continue;
                    };
                    if op.room.is_empty() || op.room.starts_with("dorm") {
                        continue;
                    }
                    key.clear();
                    if op.group.is_empty() {
                        write!(key, "slot:{}_{}", op.room, op.index).expect("writing to string");
                    } else {
                        key.push_str("group:");
                        key.push_str(&op.group);
                    }
                    let index = if let Some(idx) = deadlines.get_index_of(key.as_str()) {
                        deadlines[idx] = time;
                        idx
                    } else {
                        deadlines.insert(key.clone(), time);
                        deadlines.len() - 1
                    };
                    if index >= written {
                        if index != written {
                            deadlines.swap_indices(index, written);
                        }
                        written += 1;
                    }
                }
            }
            _ => (),
        }
    }
    deadlines.truncate(written);
}

/// Commit the physical selection in insertion order. Retaining exact slots keeps
/// subsequent room scans deterministic. A short selection vacates the trailing
/// beds, which is necessary for the temporary single-recipient arrangement.
pub(super) fn confirm_physical_room(
    s: &mut Scheduler,
    w: &mut World,
    host: &mut Host,
    room: &str,
    names: &[String],
) {
    if s.room_buffers.managed
        && let Some(changed) = s
            .room_buffers
            .physical
            .confirm(&s.data, w, host, room, names)
    {
        if changed {
            s.observation_revision += 1;
            s.physical_revision += 1;
        }
        return;
    }
    // A generic write, including a public one, makes old location hints
    // unusable even when neither map changed length.
    s.room_buffers.physical.invalidate();
    let data = &s.data;
    let is_dorm = room.starts_with("dorm");
    let check_beds = is_dorm || w.bed_slots.iter().any(|b| b.room_id == room);
    let dynamic = is_dorm && w.config["mowerAlpha"] == true;
    let slots = slot_keys(&mut s.room_buffers.slots, room, names.len());
    let targets = &mut s.room_buffers.targets;
    targets.clear();
    targets.extend(slots.iter().enumerate().map(|(i, slot)| {
        w.bed_slots.iter().any(|b| b.id == *slot)
            || dynamic && data.dynamic_dorm_position(room, i, "")
    }));
    enum Slot {
        Keep,
        Replace,
        Remove,
    }
    let action = |slot: &str, name: &str, bed: bool| {
        if (!bed || check_beds)
            && let Some(index) = slot
                .strip_prefix(room)
                .and_then(|s| s.strip_prefix('_'))
                .filter(|s| !s.is_empty())
        {
            let Ok(i) = index.parse::<usize>() else {
                return Slot::Remove;
            };
            if i >= names.len() || targets[i] != bed || names[i] == "Free" {
                return Slot::Remove;
            }
            if names[i] == name {
                return Slot::Keep;
            }
            if slots[i] == slot {
                return Slot::Replace;
            }
            return Slot::Remove;
        }
        if concrete(name) && names.iter().any(|n| n == name) {
            Slot::Remove
        } else {
            Slot::Keep
        }
    };
    let mut changed = false;
    w.occupants.retain(|key, name| {
        let change = action(key, name, false);
        if matches!(change, Slot::Keep) {
            return true;
        }
        host.slot_changed(key);
        // Count departures in the previous map order, including transfers
        // from other rooms. Only the original work slot contributes.
        if w.positions.iter().any(|p| p.id == *key && !p.dormitory) {
            if let Some(changes) = w.work_position_changes.get_mut(name) {
                *changes += 1.;
            } else {
                w.work_position_changes.insert(name.clone(), 1.);
            }
        }
        changed = true;
        matches!(change, Slot::Replace)
    });
    w.beds.retain(|key, name| {
        let change = action(key, name, true);
        if !matches!(change, Slot::Keep) {
            host.slot_changed(key);
            changed = true;
        }
        !matches!(change, Slot::Remove)
    });
    for (i, (slot, name)) in slots.iter().zip(names).enumerate() {
        if name == "Free" {
            continue;
        }
        let occupants = if targets[i] {
            &mut w.beds
        } else {
            &mut w.occupants
        };
        if let Some((index, _, previous)) = occupants.get_full_mut(slot) {
            if previous == name {
                continue;
            }
            // Reuse the entry, moving it to the same position as a delete
            // and reinsert would produce after earlier slots in this row.
            previous.clone_from(name);
            occupants.move_index(index, occupants.len() - 1);
        } else {
            host.slot_changed(slot);
            occupants.insert(slot.clone(), name.clone());
        }
        changed = true;
    }
    if changed {
        s.observation_revision += 1;
        s.physical_revision += 1;
    }
}
