//! The internal simulation changes its physical maps only through room
//! confirmations. Track occupied slots separately from observed operators,
//! which can still be reported at a previous address until the next read.
//! Public entry points and layouts without a unique slot for each name
//! continue to use the general map scan in physical.rs.
use super::{concrete, physical::write_name};
use crate::{Host, Map, World, mower::data::Data};
use std::ops::Range;

struct Slot {
    key: String,
    work: bool,
    fixed_bed: bool,
    regular: Option<usize>,
    bed: bool,
    actor: Option<usize>,
}

// The live scheduler appends registrations and morale entries between
// configuration changes. Missing ordinals remain eligible for late registration.
struct Actor {
    slot: Option<usize>,
    operator: Option<usize>,
    morale: Option<usize>,
}
impl Actor {
    fn new(data: &Data, w: &World, name: &str, slot: Option<usize>) -> Self {
        Self {
            slot,
            operator: data.operators.get_index_of(name),
            morale: w.morale.get_index_of(name),
        }
    }
}

/// A short-lived view of the physical occupants. It borrows only the index,
/// so updating the independent observed roster never copies the room row.
pub(super) struct View<'a> {
    slots: &'a [Slot],
    actors: &'a Map<Actor>,
}
pub(super) struct Occupant<'a> {
    pub name: &'a String,
    pub operator: Option<usize>,
    pub morale: Option<usize>,
    pub regular: Option<usize>,
}

impl<'a> View<'a> {
    pub(super) fn occupant(&self, index: usize) -> Option<Occupant<'a>> {
        let slot = self.slots.get(index)?;
        let (name, actor) = self.actors.get_index(slot.actor?)?;
        Some(Occupant {
            name,
            operator: actor.operator,
            morale: actor.morale,
            regular: slot.regular,
        })
    }

    pub(super) fn copy_names(&self, names: &mut Vec<String>) {
        for i in 0..self.slots.len() {
            let name = self.occupant(i).map_or("", |v| v.name.as_str());
            write_name(names, i, name);
        }
    }
}

#[derive(Clone, Copy)]
struct Incoming {
    actor: usize,
    bed: bool,
}

struct Departure {
    bed: bool,
    order: usize,
    slot: usize,
    reuse: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Stamp {
    config: u64,
    positions: usize,
    bed_slots: usize,
    workers: usize,
    residents: usize,
}
impl Stamp {
    fn new(w: &World) -> Self {
        Self {
            config: w.config_revision,
            positions: w.positions.len(),
            bed_slots: w.bed_slots.len(),
            workers: w.occupants.len(),
            residents: w.beds.len(),
        }
    }
}

#[derive(Default)]
pub(super) struct Index {
    stamp: Option<Stamp>,
    unsupported: Option<Stamp>,
    rooms: Map<Range<usize>>,
    slots: Vec<Slot>,
    actors: Map<Actor>,
    arrivals: Vec<Incoming>,
    departures: Vec<Departure>,
    vacancies: Vec<(String, String)>,
}

impl Index {
    pub(super) fn invalidate(&mut self) {
        self.stamp = None;
    }

    /// Compile static addresses only. Conditional group beds are reevaluated
    /// from the live scheduler for every confirmation.
    fn build(data: &Data, w: &World) -> Option<Self> {
        let mut index = Self::default();
        let total = w.occupants.len() + w.beds.len();
        index.rooms.reserve(data.plan.len());
        index.slots.reserve(total);
        index.actors.reserve(total);
        for (room, row) in &data.plan {
            // The generic prefix rule can remove slots in more than one
            // room on a custom layout. Do not approximate that case.
            if room
                .match_indices('_')
                .any(|(n, _)| data.plan.contains_key(&room[..n]))
            {
                return None;
            }
            let check_beds =
                room.starts_with("dorm") || w.bed_slots.iter().any(|b| b.room_id == *room);
            let start = index.slots.len();
            for (i, native) in row.iter().enumerate() {
                let key = format!("{room}_{i}");
                let work = w.positions.iter().any(|p| p.id == key && !p.dormitory);
                let fixed_bed = w.bed_slots.iter().any(|b| b.id == key);
                let regular = if check_beds && room.starts_with("dorm") && native == "Free" {
                    data.dorms
                        .iter()
                        .position(|b| b.position.1 == i && b.position.0 == *room)
                } else {
                    None
                };
                let resident = w.beds.get(&key);
                if !check_beds && (fixed_bed || resident.is_some()) {
                    return None;
                }
                let actor = if let Some(name) = resident.or_else(|| w.occupants.get(&key)) {
                    if !concrete(name) || index.actors.contains_key(name) {
                        return None;
                    }
                    let id = index.actors.len();
                    index.actors.insert(
                        name.clone(),
                        Actor::new(data, w, name, Some(index.slots.len())),
                    );
                    Some(id)
                } else {
                    None
                };
                index.slots.push(Slot {
                    key,
                    work,
                    fixed_bed,
                    regular,
                    bed: resident.is_some(),
                    actor,
                });
            }
            index.rooms.insert(room.clone(), start..index.slots.len());
        }
        // This also rejects two map entries claiming the same address.
        if index.actors.len() != total {
            return None;
        }
        index.stamp = Some(Stamp::new(w));
        Some(index)
    }

    pub(super) fn view(&self, w: &World, room: &str, length: usize) -> Option<View<'_>> {
        if self.stamp != Some(Stamp::new(w)) {
            return None;
        }
        let range = self.rooms.get(room).filter(|r| r.len() == length)?;
        Some(View {
            slots: &self.slots[range.clone()],
            actors: &self.actors,
        })
    }

    #[cfg(test)]
    pub(super) fn read(
        &self,
        w: &World,
        room: &str,
        length: usize,
        names: &mut Vec<String>,
    ) -> bool {
        let Some(view) = self.view(w, room, length) else {
            return false;
        };
        view.copy_names(names);
        true
    }

    /// Validate and collect departures before touching either world map. The
    /// caller may still fall back if any address is missing or not canonical.
    fn leaving(&mut self, w: &World, slot: usize, reuse: bool) -> Option<()> {
        let old = &self.slots[slot];
        let table = if old.bed { &w.beds } else { &w.occupants };
        let (order, _, name) = table.get_full(&old.key)?;
        if self.actors.get_index(old.actor?)?.0 != name {
            return None;
        }
        self.departures.push(Departure {
            bed: old.bed,
            order,
            slot,
            reuse,
        });
        Some(())
    }

    pub(super) fn confirm(
        &mut self,
        data: &Data,
        w: &mut World,
        host: &mut Host,
        room: &str,
        names: &[String],
    ) -> Option<bool> {
        let stamp = Stamp::new(w);
        if self.stamp != Some(stamp) {
            // Rebuilding an unsupported custom layout on every confirmation
            // would cost more than the general scan. If a later repair keeps
            // exactly the same shape, the live maps remain authoritative.
            if self.unsupported == Some(stamp) {
                return None;
            }
            let Some(index) = Self::build(data, w) else {
                self.unsupported = Some(stamp);
                return None;
            };
            *self = index;
        }
        let range = self.rooms.get(room)?.clone();
        if names.len() > range.len() {
            return None;
        }
        self.arrivals.clear();
        self.departures.clear();
        let dynamic = room.starts_with("dorm") && w.config["mowerAlpha"] == true;
        for (i, name) in names.iter().enumerate() {
            if !concrete(name) {
                return None;
            }
            let slot = &self.slots[range.start + i];
            // Most confirmed rows keep several cards in the same slots.
            // Resolve only moved cards through the name table.
            let actor = slot
                .actor
                .filter(|&id| {
                    self.actors
                        .get_index(id)
                        .is_some_and(|(old, _)| old == name)
                })
                .or_else(|| self.actors.get_index_of(name))
                .unwrap_or_else(|| {
                    let id = self.actors.len();
                    self.actors
                        .insert(name.clone(), Actor::new(data, w, name, None));
                    id
                });
            if self.arrivals.iter().any(|other| other.actor == actor) {
                return None;
            }
            let bed = slot.fixed_bed
                || dynamic && (slot.regular.is_some() || data.dynamic_dorm_position(room, i, ""));
            self.arrivals.push(Incoming { actor, bed });
            if let Some(from) = self.actors[actor].slot
                && !range.contains(&from)
            {
                self.leaving(w, from, false)?;
            }
        }
        for (i, slot) in range.clone().enumerate() {
            let previous = &self.slots[slot];
            let Some(actor) = previous.actor else {
                continue;
            };
            let up_next = self.arrivals.get(i);
            if up_next.is_some_and(|n| n.actor == actor && n.bed == previous.bed) {
                continue;
            }
            self.leaving(w, slot, up_next.is_some_and(|n| n.bed == previous.bed))?;
        }
        // Work counters and host notifications use the old map order. Erase
        // from the end afterwards, so all precomputed indices stay valid.
        self.departures.sort_unstable_by_key(|d| (d.bed, d.order));
        for d in &self.departures {
            let slot = &mut self.slots[d.slot];
            host.slot_changed(&slot.key);
            let actor = slot.actor.take().unwrap();
            self.actors[actor].slot = None;
            if !d.bed && slot.work {
                let name = self.actors.get_index(actor).unwrap().0;
                if let Some(changes) = w.work_position_changes.get_mut(name) {
                    *changes += 1.;
                } else {
                    w.work_position_changes.insert(name.clone(), 1.);
                }
            }
        }
        for d in self.departures.iter().rev().filter(|d| !d.reuse) {
            let table = if d.bed { &mut w.beds } else { &mut w.occupants };
            // A temporary recovery arrangement often vacates and then
            // refills the same slots. Keep both allocations, never the values.
            self.vacancies
                .push(table.shift_remove_index(d.order).unwrap());
        }
        let mut changed = !self.departures.is_empty();
        for (i, n) in self.arrivals.iter().enumerate() {
            let id = range.start + i;
            let slot = &mut self.slots[id];
            if slot.actor.is_some() {
                continue;
            }
            let table = if n.bed { &mut w.beds } else { &mut w.occupants };
            if let Some((order, _, old)) = table.get_full_mut(&slot.key) {
                old.clone_from(&names[i]);
                table.move_index(order, table.len() - 1);
            } else {
                host.slot_changed(&slot.key);
                let (mut key, mut name) = self.vacancies.pop().unwrap_or_default();
                key.clone_from(&slot.key);
                name.clone_from(&names[i]);
                table.insert(key, name);
            }
            slot.actor = Some(n.actor);
            slot.bed = n.bed;
            self.actors[n.actor].slot = Some(id);
            changed = true;
        }
        self.stamp = Some(Stamp::new(w));
        Some(changed)
    }
}
