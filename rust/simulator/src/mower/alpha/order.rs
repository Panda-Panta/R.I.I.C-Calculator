//! Resolve a room's first usable bed and its remaining beds independently.
use super::{Data, Dorm, Map, Set, at, effective};
use crate::mower::data::{resting_binding_groups, shared_replacements};

fn room_code(room: &str) -> Option<usize> {
    match room {
        "dormitory_1" => Some(0),
        "dormitory_2" => Some(1),
        "dormitory_3" => Some(2),
        "dormitory_4" => Some(3),
        _ => None,
    }
}

fn ranks(values: &[String]) -> [i8; 8] {
    if values.is_empty() {
        return [0, 1, 2, 3, 4, 5, 6, 7];
    }
    let mut ranks = [-1; 8];
    let mut next = 0;
    for entry in values {
        // Older saves named a numbered slot instead of its room.
        let index = if let Some(room) = entry.strip_suffix("_low") {
            room_code(room).map(|n| n + 4)
        } else if let Some((room, id)) = entry.rsplit_once('_')
            && !id.is_empty()
            && id.bytes().all(|b| b.is_ascii_digit())
            && let Some(n) = room_code(room)
        {
            Some(n)
        } else {
            room_code(entry)
        };
        if let Some(i) = index
            && ranks[i] < 0
        {
            ranks[i] = next;
            next += 1;
        }
    }
    for rank in &mut ranks[..4] {
        if *rank < 0 {
            *rank = next;
            next += 1
        }
    }
    let mut rooms = [0, 1, 2, 3];
    rooms.sort_unstable_by_key(|&i| ranks[i]);
    for i in rooms {
        if ranks[i + 4] < 0 {
            ranks[i + 4] = next;
            next += 1
        }
    }
    ranks
}

pub fn order_alpha_dorm_indices(data: &Data, active_groups: Option<&Set>) -> Vec<usize> {
    let mut indices = vec![0; data.dorms.len()];
    order_into(data, active_groups, &mut indices, false);
    indices
}

pub(super) fn order_into(
    data: &Data,
    active_groups: Option<&Set>,
    indices: &mut [usize],
    permanent_free: bool,
) {
    if indices.is_empty() {
        return;
    }
    let order = ranks(&data.dorm_order);
    let mut first = [usize::MAX; 4];
    let mut active = None;
    let mut scratch = super::BedBuffer::new(data.dorms.len(), (false, None));
    let keys = scratch.as_mut_slice();
    for (i, bed) in data.dorms.iter().enumerate() {
        let (room, slot) = &bed.position;
        let code = room_code(room);
        let usable = if permanent_free {
            true
        } else if !bed.auto_free {
            at(&data.plan, room, *slot) == Some("Free")
        } else if effective(data, bed) {
            true
        } else if let Some(owner) = at(&data.plan, room, *slot).and_then(|n| data.operators.get(n))
        {
            if owner.multi_group() {
                let transitions = active.get_or_insert_with(|| {
                    active_groups
                        .into_iter()
                        .flatten()
                        .map(|g| (g.clone(), true))
                        .collect::<Map<bool>>()
                });
                let groups = resting_binding_groups(data, owner, transitions);
                !groups.is_empty()
                    && shared_replacements(owner, &groups)
                        .iter()
                        .any(|n| n == "Free")
            } else {
                active_groups.is_some_and(|groups| groups.contains(&owner.group))
            }
        } else {
            false
        };
        if usable && let Some(n) = code {
            first[n] = first[n].min(*slot)
        }
        keys[i] = (!usable, code);
        indices[i] = i;
    }
    // The source ranks non-standard rooms at -1, before named dormitories.
    indices.sort_unstable_by_key(|&i| {
        let (unavailable, code) = keys[i];
        let slot = data.dorms[i].position.1;
        let rank = code.map_or(-1, |r| order[if first[r] == slot { r } else { r + 4 }]);
        (unavailable, rank, slot, i)
    });
}

/// In allocation order each first bed is its own group. Adjacent ordinary beds
/// in the same room are interchangeable for recovery purposes.
pub(super) struct BedGroups {
    pub first: super::BedBuffer<bool>,
    ends: super::BedBuffer<usize>,
    count: usize,
}

impl BedGroups {
    pub fn new(beds: &[&Dorm]) -> Self {
        let mut first = super::BedBuffer::new(beds.len(), false);
        let mut ends = super::BedBuffer::new(beds.len(), 0);
        let mut count = 0;
        let mut minimum = [usize::MAX; 4];
        for bed in beds {
            if let Some(r) = room_code(&bed.position.0) {
                minimum[r] = minimum[r].min(bed.position.1)
            }
        }
        for (i, bed) in beds.iter().enumerate() {
            first[i] = match room_code(&bed.position.0) {
                Some(room) => minimum[room] == bed.position.1,
                None => !beds.iter().any(|other| {
                    other.position.0 == bed.position.0 && other.position.1 < bed.position.1
                }),
            };
            if i == 0 || first[i] || first[i - 1] || beds[i - 1].position.0 != bed.position.0 {
                count += 1;
            }
            ends[count - 1] = i + 1;
        }
        Self { first, ends, count }
    }

    pub fn groups(&self) -> impl Iterator<Item = std::ops::Range<usize>> + '_ {
        let mut start = 0;
        self.ends[..self.count].iter().map(move |&end| {
            let range = start..end;
            start = end;
            range
        })
    }
}

pub(super) fn single_bed_cost(bed: &Dorm, beds: &[&Dorm]) -> u8 {
    let mut count = 0;
    for other in beds {
        if other.position.0 == bed.position.0 {
            count += 1;
            if other.position.1 < bed.position.1 {
                return 0;
            }
        }
    }
    u8::from(count > 1)
}
