//! Registration order belongs to one effective scheduler plan. Only the
//! simulation worker controls all registrations, so arbitrary public Data
//! and free-standing clones continue to resolve from their current fields.
use super::{Data, Op};
use crate::{Map, Set};
use std::{ops::Range, sync::Arc};

pub(super) struct RosterIndex {
    registered: usize,
    primary: Vec<usize>,
    fixed: Option<Fixed>,
}

/// Multi-group owners can switch active replacement columns without moving.
/// No cached group or candidate list is consulted for such a roster.
#[derive(Default)]
pub(super) struct Fixed {
    pub groups: Map<Vec<usize>>,
    pub referenced: Set,
    candidates: Vec<Option<Range<usize>>>,
    ids: Vec<usize>,
    offsets: Vec<usize>,
}

impl Fixed {
    fn new(data: &Data) -> Self {
        let mut fixed = Self::default();
        fixed.candidates.reserve(data.operators.len());
        for (id, op) in data.operators.values().enumerate() {
            if let Some(members) = fixed.groups.get_mut(&op.group) {
                members.push(id);
            } else {
                fixed.groups.insert(op.group.clone(), vec![id]);
            }
            // The membership query also considers a sole explicit binding
            // whose list may differ from the ordinary replacement column.
            if op.native_name != "菲亚梅塔" {
                for name in op
                    .replacement
                    .iter()
                    .chain(op.group_bindings.iter().flat_map(|b| &b.replacement))
                {
                    if !fixed.referenced.contains(name) {
                        fixed.referenced.insert(name.clone());
                    }
                }
            }
            // A row of ordinals is usable only if every candidate resolves.
            // Preserve duplicates and never turn a placeholder into an ID.
            let start = fixed.ids.len();
            let complete = op.replacement.iter().all(|name| {
                if matches!(name.as_str(), "" | "Free" | "Current") {
                    return false;
                }
                let Some(id) = data.operators.get_index_of(name) else {
                    return false;
                };
                fixed.ids.push(id);
                true
            });
            if !complete {
                fixed.ids.truncate(start);
            }
            fixed
                .candidates
                .push(complete.then_some(start..fixed.ids.len()));
        }
        let mut offset = 0;
        for row in data.plan.values() {
            fixed.offsets.push(offset);
            offset += row.len();
        }
        fixed
    }
}

impl Data {
    pub(crate) fn index_roster(&mut self) {
        let primary = self
            .operators
            .values()
            .enumerate()
            .filter_map(|(id, op)| (!op.room.is_empty()).then_some(id))
            .collect();
        let fixed = (!self.operators.values().any(Op::multi_group)).then(|| Fixed::new(self));
        self.live_rooms.roster = Some(Arc::new(RosterIndex {
            registered: self.operators.len(),
            primary,
            fixed,
        }));
    }

    #[inline]
    pub(super) fn roster_index(&self) -> Option<&RosterIndex> {
        self.live_rooms
            .roster
            .as_deref()
            .filter(|index| index.registered == self.operators.len())
    }

    #[inline]
    pub(super) fn fixed_roster(&self) -> Option<&Fixed> {
        self.roster_index()?.fixed.as_ref()
    }

    pub(crate) fn has_fixed_roster(&self) -> bool {
        self.fixed_roster().is_some()
    }

    /// Every registration with a home address, including low-priority roles.
    pub(crate) fn primary_ids(&self) -> Option<&[usize]> {
        Some(&self.roster_index()?.primary)
    }

    pub(crate) fn fixed_group_ids(&self, group: &str) -> Option<&[usize]> {
        Some(
            self.fixed_roster()?
                .groups
                .get(group)
                .map_or(&[], Vec::as_slice),
        )
    }

    pub(crate) fn candidate_ids(&self, operator: usize) -> Option<&[usize]> {
        let fixed = self.fixed_roster()?;
        let range = fixed.candidates.get(operator)?.as_ref()?;
        Some(&fixed.ids[range.clone()])
    }

    /// Slot numbering follows plan insertion order, including sparse rows.
    pub(crate) fn fixed_position(&self, room: &str, index: i32) -> Option<usize> {
        let index = usize::try_from(index).ok()?;
        let fixed = self.fixed_roster()?;
        let (id, _, row) = self.plan.get_full(room)?;
        (index < row.len()).then(|| fixed.offsets[id] + index)
    }
}
