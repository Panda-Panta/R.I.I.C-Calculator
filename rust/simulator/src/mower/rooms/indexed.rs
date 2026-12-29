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
    bed: bool,
    actor: Option<usize>,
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
    actors: Map<Option<usize>>,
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
            for i in 0..row.len() {
                let key = format!("{room}_{i}");
                let work = w.positions.iter().any(|p| p.id == key && !p.dormitory);
                let fixed_bed = w.bed_slots.iter().any(|b| b.id == key);
                let resident = w.beds.get(&key);
                if !check_beds && (fixed_bed || resident.is_some()) {
                    return None;
                }
                let actor = if let Some(name) = resident.or_else(|| w.occupants.get(&key)) {
                    if !concrete(name) || index.actors.contains_key(name) {
                        return None;
                    }
                    let id = index.actors.len();
                    index.actors.insert(name.clone(), Some(index.slots.len()));
                    Some(id)
                } else {
                    None
                };
                index.slots.push(Slot {
                    key,
                    work,
                    fixed_bed,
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

    pub(super) fn read(
        &self,
        w: &World,
        room: &str,
        length: usize,
        names: &mut Vec<String>,
    ) -> bool {
        if self.stamp != Some(Stamp::new(w)) {
            return false;
        }
        let Some(range) = self.rooms.get(room).filter(|r| r.len() == length) else {
            return false;
        };
        for (i, slot) in self.slots[range.clone()].iter().enumerate() {
            let name = slot
                .actor
                .map_or("", |id| self.actors.get_index(id).unwrap().0.as_str());
            write_name(names, i, name);
        }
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
            let actor = self.actors.get_index_of(name).unwrap_or_else(|| {
                let id = self.actors.len();
                self.actors.insert(name.clone(), None);
                id
            });
            if self.arrivals.iter().any(|other| other.actor == actor) {
                return None;
            }
            let bed = self.slots[range.start + i].fixed_bed
                || dynamic && data.dynamic_dorm_position(room, i, "");
            self.arrivals.push(Incoming { actor, bed });
            if let Some(from) = self.actors[actor]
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
            self.actors[actor] = None;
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
            self.actors[n.actor] = Some(id);
            changed = true;
        }
        self.stamp = Some(Stamp::new(w));
        Some(changed)
    }
}
