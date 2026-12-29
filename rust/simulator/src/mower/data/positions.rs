//! Room membership for the simulator's append-only roster. A member's bit is
//! its registration ordinal. Actual slot numbers stay on Op so a room read
//! between the two setters observes the same intermediate collision as Mower.
use super::{Data, Op};
use crate::Map;
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering::Relaxed},
};

// An oversized roster still works via the ordinary scan. The built-in roster
// fits in eight words, with only the registered prefix read at each lookup.
const WORDS: usize = 8;
type RoomMasks = Map<[AtomicU64; WORDS]>;

#[derive(Default)]
pub struct LiveRooms {
    masks: Option<Arc<RoomMasks>>,
    registered: usize,
}

#[derive(Default)]
pub struct Membership {
    masks: Option<Arc<RoomMasks>>,
    ordinal: usize,
}

// Projections and temporary Op clones are independent, freely editable
// rosters. They never retain a handle to the live room table.
impl Clone for LiveRooms {
    fn clone(&self) -> Self {
        Self::default()
    }
}
impl Clone for Membership {
    fn clone(&self) -> Self {
        Self::default()
    }
}
impl std::fmt::Debug for Membership {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("Membership")
            .field(&self.masks.as_ref().map(|_| self.ordinal))
            .finish()
    }
}
impl std::fmt::Debug for LiveRooms {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("LiveRooms").field(&self.registered).finish()
    }
}

impl Membership {
    pub(super) fn relocate(&self, old: &str, new: &str) {
        let Some(masks) = &self.masks else { return };
        let word = self.ordinal / 64;
        let bit = 1u64 << (self.ordinal % 64);
        if !old.is_empty()
            && let Some(mask) = masks.get(old)
        {
            mask[word].fetch_and(!bit, Relaxed);
        }
        if !new.is_empty()
            && let Some(mask) = masks.get(new)
        {
            mask[word].fetch_or(bit, Relaxed);
        }
    }

    fn attach(op: &mut Op, ordinal: usize, table: &Arc<RoomMasks>) {
        op.membership = Self {
            masks: Some(Arc::clone(table)),
            ordinal,
        };
        op.membership.relocate("", &op.current_room);
    }
}

impl Data {
    pub(super) fn track_live_rooms(&mut self) {
        let registered = self.operators.len();
        if registered > WORDS * 64 || self.plan.is_empty() {
            return;
        }
        let mut masks = RoomMasks::default();
        for room in self.plan.keys().filter(|room| !room.is_empty()) {
            masks.insert(room.clone(), Default::default());
        }
        let table = Arc::new(masks);
        for (index, op) in self.operators.values_mut().enumerate() {
            Membership::attach(op, index, &table);
        }
        self.live_rooms = LiveRooms {
            masks: Some(table),
            registered,
        };
    }

    pub fn sync_operator_registration(&mut self, mut op: Op) {
        op.alpha = self.alpha;
        let count = self.operators.len();
        let (id, old) = self.operators.insert_full(op.name.clone(), op);
        self.pos_mutation_epoch += 1;
        let Some(table) = &self.live_rooms.masks else {
            return;
        };
        if count != self.live_rooms.registered || id >= WORDS * 64 {
            // An external structural change invalidates the registration ordinals.
            self.live_rooms = LiveRooms::default();
            return;
        }
        if let Some(previous) = old {
            previous.membership.relocate(&previous.current_room, "");
        }
        Membership::attach(&mut self.operators[id], id, table);
        self.live_rooms.registered = self.operators.len();
    }

    #[inline]
    pub(super) fn resident_ids<'a>(&'a self, room: &'a str) -> impl Iterator<Item = usize> + 'a {
        let registered = self.operators.len();
        let mask = self
            .live_rooms
            .masks
            .as_ref()
            .filter(|_| registered == self.live_rooms.registered)
            .and_then(|table| table.get(room));
        let mut offset = 0;
        let mut bits = 0u64;
        std::iter::from_fn(move || {
            if let Some(mask) = mask {
                while bits == 0 {
                    if offset >= registered {
                        return None;
                    }
                    bits = mask[offset / 64].load(Relaxed);
                    offset += 64;
                }
                let id = offset - 64 + bits.trailing_zeros() as usize;
                bits &= bits - 1;
                Some(id)
            } else {
                while offset < registered {
                    let id = offset;
                    offset += 1;
                    if self.operators[id].current_room == room {
                        return Some(id);
                    }
                }
                None
            }
        })
    }
}
