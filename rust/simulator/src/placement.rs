//! Resolve registered physical slots to the append-only morale indices.
//! The same bed can also exist in positions. Preserve bed precedence for
//! motion and the last occupied work slot for session tracking.
use crate::{Map, World};

#[derive(Default)]
struct Address {
    bed: Option<usize>,
    position: Option<usize>,
    dirty: bool,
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
    pub moving: Vec<(usize, bool)>,
    pub working: Vec<(usize, usize)>,
}

impl Placement {
    pub fn invalidate(&mut self) {
        self.full = true;
    }

    pub fn touch(&mut self, key: &str) {
        if self.full {
            return;
        }
        if let Some((index, _, slot)) = self.slots.get_full_mut(key)
            && !std::mem::replace(&mut slot.dirty, true)
        {
            self.dirty.push(index);
        }
    }

    pub fn refresh(&mut self, w: &World) {
        if self.config != Some(w.config_revision) {
            self.slots.clear();
            self.beds.resize(w.bed_slots.len(), None);
            self.positions.resize(w.positions.len(), None);
            for (i, b) in w.bed_slots.iter().enumerate() {
                self.slots.entry(b.id.clone()).or_default().bed = Some(i);
            }
            for (i, p) in w.positions.iter().enumerate() {
                self.slots.entry(p.id.clone()).or_default().position = Some(i);
            }
            self.config = Some(w.config_revision);
            self.full = true;
        }
        if self.full || self.seen.len() != w.morale.len() {
            self.full = false;
            self.dirty.clear();
            self.dirty.extend(0..self.slots.len());
            self.seen.resize(w.morale.len(), false);
        } else if self.dirty.is_empty() {
            return;
        }
        for index in self.dirty.drain(..) {
            let (key, slot) = self.slots.get_index_mut(index).unwrap();
            slot.dirty = false;
            let resolve = |id: &String| w.morale.get_index_of(id);
            if let Some(i) = slot.bed {
                self.beds[i] = w
                    .beds
                    .get(key)
                    .or_else(|| w.occupants.get(key))
                    .and_then(resolve);
            }
            if let Some(i) = slot.position {
                self.positions[i] = w
                    .occupants
                    .get(key)
                    .or_else(|| {
                        if w.positions[i].dormitory {
                            w.beds.get(key)
                        } else {
                            None
                        }
                    })
                    .and_then(resolve);
            }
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
