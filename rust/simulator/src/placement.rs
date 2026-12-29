//! Resolve registered physical slots to the append-only morale indices.
//! The same bed can also exist in positions. Preserve bed precedence for
//! motion and the last occupied work slot for session tracking.
use crate::{Map, World};

#[derive(Default)]
struct Address {
    bed: Option<usize>,
    position: Option<usize>,
    dirty: bool,
    occupied: [bool; 2],
}

/// A transient name can occupy a slot before it has a morale row.
pub(crate) const UNREGISTERED: usize = usize::MAX;

#[derive(Clone, Copy)]
pub(crate) struct Entry {
    pub slot: usize,
    pub operator: usize,
}

/// IndexMap moves a replacement to the end, even when a series of
/// same-time edits ultimately restores the previous name. Retain the final
/// ranks for touched slots and fill the gaps with unchanged slots in order.
#[derive(Default)]
pub(crate) struct Ordered {
    pub entries: Vec<Entry>,
    pub revision: u64,
    next: Vec<Entry>,
    changed: bool,
}

impl Ordered {
    fn begin(&mut self, len: usize) {
        if !self.changed {
            self.changed = true;
            self.next.clear();
            self.next.resize(
                len,
                Entry {
                    slot: usize::MAX,
                    operator: UNREGISTERED,
                },
            );
        }
    }

    fn finish(&mut self, slots: &Map<Address>, full: bool) {
        if !std::mem::take(&mut self.changed) {
            return;
        }
        if !full {
            let mut unchanged = self.entries.iter().filter(|e| !slots[e.slot].dirty);
            for entry in &mut self.next {
                if entry.slot == usize::MAX {
                    *entry = *unchanged.next().expect("unchanged physical slot");
                }
            }
        }
        std::mem::swap(&mut self.entries, &mut self.next);
        self.revision += 1;
    }
}

#[derive(Default)]
pub(crate) struct Placement {
    config: Option<u64>,
    slots: Map<Address>,
    dirty: Vec<usize>,
    beds: Vec<Option<usize>>,
    positions: Vec<Option<usize>>,
    seen: Vec<bool>,
    full: bool,
    record: bool,
    /// Raw work slots in configuration order, without the bed fallback.
    pub occupants: Vec<Option<usize>>,
    pub duty_revision: u64,
    pub work_order: Ordered,
    pub bed_order: Ordered,
    pub moving: Vec<(usize, bool)>,
    pub working: Vec<(usize, usize)>,
}

impl Placement {
    pub fn keys(&self) -> impl Iterator<Item = &String> {
        self.slots.keys()
    }

    pub fn invalidate(&mut self) {
        self.full = true;
    }

    pub fn touch(&mut self, key: &str) {
        if self.full {
            return;
        }
        let index = self
            .slots
            .get_index_of(key)
            .unwrap_or_else(|| self.slots.insert_full(key.to_owned(), Address::default()).0);
        if !std::mem::replace(&mut self.slots[index].dirty, true) {
            self.dirty.push(index);
        }
    }

    pub fn refresh(&mut self, w: &World) {
        if self.config != Some(w.config_revision) {
            self.record = w.options["recordSegments"] == true;
            self.slots.clear();
            self.beds.resize(w.bed_slots.len(), None);
            self.positions.resize(w.positions.len(), None);
            self.occupants.resize(w.positions.len(), None);
            for (i, b) in w.bed_slots.iter().enumerate() {
                self.slots.entry(b.id.clone()).or_default().bed = Some(i);
            }
            for (i, p) in w.positions.iter().enumerate() {
                self.slots.entry(p.id.clone()).or_default().position = Some(i);
            }
            self.config = Some(w.config_revision);
            self.full = true;
        }
        let full = self.full || self.seen.len() != w.morale.len();
        if full {
            self.full = false;
            // Include dynamic beds and slots not represented in positions.
            for key in w.beds.keys().chain(w.occupants.keys()) {
                if !self.slots.contains_key(key) {
                    self.slots.insert(key.clone(), Address::default());
                }
            }
            self.bed_order.begin(w.beds.len());
            if self.record {
                self.work_order.begin(w.occupants.len());
            }
            self.dirty.clear();
            self.dirty.extend(0..self.slots.len());
            self.seen.resize(w.morale.len(), false);
        } else if self.dirty.is_empty() {
            return;
        }
        let mut changed = full;
        for &index in &self.dirty {
            let (key, slot) = self.slots.get_index_mut(index).unwrap();
            let mut resolve =
                |map: &Map<String>, order: &mut Ordered, side: usize, record: bool| {
                    let cell = map.get_full(key);
                    let was = std::mem::replace(&mut slot.occupied[side], cell.is_some());
                    if record && (was || cell.is_some()) {
                        order.begin(map.len());
                    }
                    let (rank, _, id) = cell?;
                    let operator = w.morale.get_index_of(id);
                    if record {
                        order.next[rank] = Entry {
                            slot: index,
                            operator: operator.unwrap_or(UNREGISTERED),
                        };
                    }
                    Some((id.is_empty(), operator))
                };
            let work = resolve(&w.occupants, &mut self.work_order, 0, self.record);
            let bed = resolve(&w.beds, &mut self.bed_order, 1, true);
            if let Some(i) = slot.bed {
                self.beds[i] = bed.or(work).and_then(|(_, op)| op);
            }
            if let Some(i) = slot.position {
                let occupant = work
                    .filter(|(empty, _)| !empty)
                    .map(|(_, op)| op.unwrap_or(UNREGISTERED));
                changed |= self.occupants[i] != occupant || occupant == Some(UNREGISTERED);
                self.occupants[i] = occupant;
                self.positions[i] = work
                    .or(if w.positions[i].dormitory { bed } else { None })
                    .and_then(|(_, op)| op);
            }
        }
        if changed {
            self.duty_revision += 1;
        }
        self.work_order.finish(&self.slots, full);
        self.bed_order.finish(&self.slots, full);
        for i in self.dirty.drain(..) {
            self.slots[i].dirty = false;
        }
        self.moving.clear();
        self.working.clear();
        self.seen.fill(false);
        for &i in self.beds.iter().flatten() {
            if !std::mem::replace(&mut self.seen[i], true) {
                self.moving.push((i, true));
            }
        }
        for (pos, &operator) in self.positions.iter().enumerate() {
            let Some(i) = operator else { continue };
            let dorm = w.positions[pos].dormitory;
            if !dorm {
                self.working.push((pos, i));
            }
            if !std::mem::replace(&mut self.seen[i], true) {
                self.moving.push((i, dorm));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Bed, Position};

    #[test]
    fn bed_precedes_work_but_sessions_track_the_last_work_position() {
        let mut w = World::default();
        for name in ["a", "b", "c"] {
            w.morale.insert(name.into(), 24.);
        }
        w.bed_slots.push(Bed {
            id: "sleep".into(),
            ..Default::default()
        });
        for name in ["site1", "sleep", "site2"] {
            w.positions.push(Position {
                id: name.into(),
                dormitory: name == "sleep",
                ..Default::default()
            });
        }
        w.beds.insert("sleep".into(), "a".into());
        w.occupants.insert("site1".into(), "a".into());
        w.occupants.insert("site2".into(), "a".into());
        w.occupants.insert("sleep".into(), "b".into());
        let mut p = Placement::default();
        p.refresh(&w);
        assert_eq!(p.moving, [(0, true), (1, true)]);
        assert_eq!(p.working, [(0, 0), (2, 0)]);
        w.beds.clear();
        w.occupants["site1"] = "c".into();
        for key in ["site1", "site1", "sleep"] {
            p.touch(key);
        }
        p.refresh(&w);
        assert_eq!(p.moving, [(1, true), (2, false), (0, false)]);
        assert_eq!(p.working, [(0, 2), (2, 0)]);
        w.config_revision += 1;
        w.positions.remove(0);
        p.refresh(&w);
        assert_eq!(p.moving, [(1, true), (0, false)]);
        assert_eq!(p.working, [(1, 0)]);
    }

    #[test]
    fn same_tick_slot_replacement_and_bed_only_edits_preserve_both_map_orders() {
        let mut w = World {
            options: serde_json::json!({"recordSegments":true}),
            ..World::default()
        };
        let mut p = Placement::default();
        for id in ["a", "b", "c", "d"] {
            w.morale.insert(id.into(), 24.);
            w.positions.push(Position {
                id: id.into(),
                ..Default::default()
            });
            w.occupants.insert(id.into(), id.into());
        }
        p.refresh(&w);
        for step in 0..40 {
            let duty = p.duty_revision;
            for key in ["a", "extra", "c", "a"] {
                let map = if step % 2 == 0 {
                    &mut w.beds
                } else {
                    &mut w.occupants
                };
                map.shift_remove(key);
                p.touch(key);
                if step % 3 != 0 || key != "c" {
                    let id = ["a", "d", "b"][step % 3];
                    map.insert(key.into(), id.into());
                    p.touch(key);
                }
            }
            if step == 17 {
                p.invalidate();
            }
            if step == 21 {
                w.positions.reverse();
                w.config_revision += 1;
            }
            p.refresh(&w);
            if step % 2 == 0 {
                assert_eq!(p.duty_revision, duty);
            }
            for (map, order) in [(&w.occupants, &p.work_order), (&w.beds, &p.bed_order)] {
                assert_eq!(map.len(), order.entries.len());
                for ((key, id), entry) in map.iter().zip(&order.entries) {
                    assert_eq!(key, p.slots.get_index(entry.slot).unwrap().0);
                    assert_eq!(entry.operator, w.morale.get_index_of(id).unwrap());
                }
            }
        }
    }

    #[test]
    fn new_registrations_and_full_invalidation_pick_up_existing_slots() {
        let mut w = World::default();
        w.positions.push(Position {
            id: "site".into(),
            ..Default::default()
        });
        w.occupants.insert("site".into(), "a".into());
        let mut p = Placement::default();
        p.refresh(&w);
        assert!(p.moving.is_empty());
        w.morale.insert("a".into(), 20.);
        p.refresh(&w);
        assert_eq!(p.working, [(0, 0)]);
        w.occupants.clear();
        p.invalidate();
        p.refresh(&w);
        assert!(p.moving.is_empty());
    }
}
