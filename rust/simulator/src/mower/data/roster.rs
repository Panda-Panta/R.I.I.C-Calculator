use super::{
    CorrectionRoster, Data, Op, OrdinaryRoster, dorm_candidate_mood, has_resting_mood,
    rescue_mood_threshold, resting_binding_groups, resting_mood, shared_replacements,
};
use crate::{Map, compile::runner};
use std::borrow::Cow;

fn contains(names: &[String], name: &str) -> bool {
    names.iter().any(|n| n == name)
}

impl Data {
    pub fn has_collision(&self) -> bool {
        // Native plans contain at most 22 rooms and five slots per room.
        // Preserve unknown rooms and sparse indices without imposing a limit.
        let mut slots = [0u64; 32];
        let mut overflow = rustc_hash::FxHashSet::default();
        for op in self.operators.values() {
            if op.current_index < 0 || op.current_room.is_empty() {
                continue;
            }
            if op.current_index < 64
                && let Some(slot) = self
                    .plan
                    .get_index_of(&op.current_room)
                    .and_then(|i| slots.get_mut(i))
            {
                let bit = 1u64 << op.current_index;
                if *slot & bit != 0 {
                    return true;
                }
                *slot |= bit;
            } else if !overflow.insert((op.current_room.as_str(), op.current_index)) {
                return true;
            }
        }
        false
    }
    pub fn operator_list(&self) -> Vec<&Op> {
        self.operators.values().collect()
    }

    pub fn role_list(&self, role: &str) -> Vec<&Op> {
        self.operators
            .values()
            .filter(|op| match role {
                "primary" => op.is_high(),
                "workers" => op.is_high() && !op.room.starts_with("dorm"),
                "exhaust" => op.exhaust_require,
                "multi" => op.multi_group(),
                _ => false,
            })
            .collect()
    }

    // The solver reads the roster in registration order. Indices are local
    // to the projection, so a simulated move never aliases the real operator.
    pub fn ordinary_roster(&self) -> OrdinaryRoster {
        let mut roster = OrdinaryRoster::default();
        let mut correction = CorrectionRoster::default();
        let mut grouped: Map<Vec<usize>> = Map::default();
        let mut simple = true;
        for (index, op) in self.operators.values().enumerate() {
            let high = op.is_high();
            let standby = op.resting_priority == "standby";
            if !op.workaholic && (!high || standby) {
                roster.idle.push(index);
            }
            simple &= !op.multi_group();
            if !high {
                simple &= op.group.is_empty();
                continue;
            }
            if op.room.is_empty()
                || self
                    .plan
                    .get(&op.room)
                    .and_then(|row| row.get(op.index as usize))
                    != Some(&op.name)
            {
                simple = false;
            }
            if op.room.starts_with("dorm") {
                simple &= op.group.is_empty();
                correction.residents.push(index);
                continue;
            }
            if op.multi_group() || op.replacement.len() > 1 {
                roster.preferred.push(index);
            }
            if !op.workaholic
                && !op.exhaust_require
                && op.room != "factory"
                && (op.group.is_empty() || !self.can_standby(op))
                && (op.has_normal_shift() || op.independent_rest())
            {
                roster.rest.push(index);
            }
            simple &= !op.workaholic && !standby;
            if op.group.is_empty() {
                correction.workers.push(index);
            } else {
                grouped.entry(op.group.clone()).or_default().push(index);
            }
        }
        if simple
            && self.plan.iter().all(|(room, row)| {
                row.iter().enumerate().all(|(i, name)| {
                    (name == "Free" && room.starts_with("dorm"))
                        || (!name.is_empty()
                            && self.operators.get(name).is_some_and(|op| {
                                op.is_high()
                                    && &op.name == name
                                    && &op.room == room
                                    && op.index == i as i32
                            }))
                })
            })
        {
            correction.workers.extend(grouped.into_values().flatten());
            roster.correction = Some(correction);
        }
        roster
    }

    pub fn clone_for_projection(&self) -> Self {
        let mut copy = self.copy_for_projection();
        for op in copy.operators.values_mut() {
            op.prepare_projection(self.alpha);
        }
        copy.reset_projection();
        copy
    }

    pub(super) fn reset_projection(&mut self) {
        for bed in &mut self.group_dorms {
            bed.auto_free = false;
        }
        self.recovery_order_version = 0;
        self.pos_mutation_epoch = 0;
        self.idle_dorm_refresh_epoch = 0;
        self.pending_group_transitions.clear();
    }

    pub fn is_free_blacklisted(&self, name: &str) -> bool {
        contains(&self.free_blacklist, name)
    }
    pub fn is_resting_priority(&self, name: &str) -> bool {
        contains(&self.resting_priority_names, name)
    }
    pub fn is_standby_listed(&self, name: &str) -> bool {
        contains(&self.standby_names, name)
    }
    pub fn is_priority_replacement(&self, name: &str) -> bool {
        contains(&self.priority_replacement, name)
    }
    pub fn is_free_room_excluded_name(&self, name: &str) -> bool {
        contains(&self.free_room_exclusions, name)
    }

    pub fn has_referenced_replacement(&self, name: &str) -> bool {
        if let Some(fixed) = self.fixed_roster() {
            return fixed.referenced.contains(name);
        }
        self.operators.values().any(|op| {
            op.native_name != "菲亚梅塔"
                && (contains(&op.replacement, name)
                    || op
                        .group_bindings
                        .iter()
                        .any(|b| contains(&b.replacement, name)))
        })
    }

    /// Per-operator changes are monotonic between roster rebuilds, including
    /// the intermediate room/index states seen by an observation callback.
    pub fn position_epoch(&self) -> usize {
        self.pos_mutation_epoch
            + self
                .operators
                .values()
                .map(|op| op.position_generation)
                .sum::<usize>()
    }

    /// A room may still contain outgoing occupants with negative indices.
    /// Return their ordinals as well, preserving registration order.
    pub(crate) fn current_residents_into(&self, room: &str, ids: &mut Vec<usize>) {
        ids.clear();
        ids.extend(self.resident_ids(room));
    }

    /// First registered operator wins this query, including a temporary collision.
    pub fn current_operator(&self, room: &str, index: impl TryInto<i32>) -> Option<&Op> {
        let index = index.try_into().ok()?;
        self.resident_ids(room)
            .map(|id| &self.operators[id])
            .find(|op| op.current_index == index)
    }
    /// In contrast, a room read writes each occupied slot in registration order.
    pub fn current_room(
        &self,
        room: &str,
        bypass: bool,
        indexes: Option<&[usize]>,
    ) -> Option<Vec<String>> {
        let mut names = Vec::new();
        self.current_room_into(room, &mut names)?;
        if !bypass
            && names
                .iter()
                .enumerate()
                .any(|(i, name)| name.is_empty() && indexes.is_none_or(|v| v.contains(&i)))
        {
            return None;
        }
        Some(names)
    }

    /// As in current_room with bypass enabled, an empty slot stays empty and
    /// the last registration wins a collision. Keep unused strings available
    /// for later rooms. Only the returned prefix belongs to this observation.
    pub(crate) fn current_room_into(&self, room: &str, names: &mut Vec<String>) -> Option<usize> {
        let len = if room == "train" {
            2
        } else {
            self.plan.get(room)?.len()
        };
        if names.len() < len {
            names.resize_with(len, String::new);
        }
        for name in &mut names[..len] {
            name.clear();
        }
        for id in self.resident_ids(room) {
            let op = &self.operators[id];
            let i = op.current_index as usize;
            if i < len {
                names[i].clone_from(&op.name);
            }
        }
        Some(len)
    }

    pub fn can_standby(&self, op: &Op) -> bool {
        op.resting_priority == "standby"
            && op.is_high()
            && (self.alpha || !op.group.is_empty() || self.policy.experimental_dorm_logic)
            && !op.room.starts_with("dorm")
            && !op.workaholic
            && !op.exhaust_require
            && !op.rest_in_full
            && (self.alpha || self.policy.experimental_dorm_logic || !op.workshop)
    }

    pub fn is_standby(&self, name: &str) -> bool {
        let Some(op) = self.operators.get(name) else {
            return false;
        };
        if !self.can_standby(op) || !op.current_room.is_empty() {
            return false;
        }
        let Some(cover) = self.current_operator(&op.room, op.index) else {
            return false;
        };
        if !op.replacement.contains(&cover.name) || self.excluded_candidates.contains(&cover.name) {
            return false;
        }
        self.operators.values().any(|other| {
            (op.group.is_empty() || other.group == op.group)
                && other.is_high()
                && (if self.alpha {
                    !self.can_standby(other)
                } else {
                    other.resting_priority == "high"
                })
                && !other.room.starts_with("dorm")
                && !other.workaholic
                && (self.alpha || self.policy.experimental_dorm_logic || !other.workshop)
                && other.is_resting()
                && self.get_dorm_by_name(&other.name).is_some()
        })
    }

    pub fn is_run_order_replacement(&self, name: &str) -> bool {
        self.runner_for(name, self.operators.get(name))
    }

    fn runner_for(&self, name: &str, op: Option<&Op>) -> bool {
        let native = op.map_or(name, |op| op.native_name.as_str());
        runner(native, true)
            && (op.is_none() || self.excluded_candidates.contains(name) || runner(native, false))
    }

    fn only_ordinary_cover<'a>(&'a self, owner: &'a Op) -> Option<Cow<'a, str>> {
        fn sole<'s>(data: &Data, candidates: &'s [String]) -> Option<&'s str> {
            let mut candidates = candidates
                .iter()
                .filter(|n| n.as_str() != "Free" && !data.is_run_order_replacement(n));
            let first = candidates.next()?;
            candidates.all(|n| n == first).then_some(first)
        }
        if owner.multi_group() {
            let groups = resting_binding_groups(self, owner, &Map::default());
            let shared = shared_replacements(owner, &groups);
            sole(self, &shared).map(|n| Cow::Owned(n.to_owned()))
        } else if self.has_fixed_roster()
            && owner.replacement.len() > 1
            && let Some((id, _, original)) = self.operators.get_full(&owner.name)
            // Temporary owners may carry a different replacement list.
            && std::ptr::eq(original, owner)
            && let Some(ids) = self.candidate_ids(id)
        {
            let mut ordinary = ids
                .iter()
                .map(|&id| &self.operators[id])
                .filter(|op| !self.runner_for(&op.name, Some(op)));
            let first = ordinary.next()?;
            ordinary
                .all(|op| op.name == first.name)
                .then_some(Cow::Borrowed(&first.name))
        } else {
            sole(self, &owner.replacement).map(Cow::Borrowed)
        }
    }

    fn is_exhausted(&self, name: &str) -> bool {
        self.operators.get(name).is_some_and(|op| {
            !op.workaholic && dorm_candidate_mood(self, name).is_some_and(|m| m <= op.lower_limit)
        })
    }

    pub fn replacement_exhausted(&self, name: &str, owner: Option<&Op>) -> bool {
        self.is_exhausted(name)
            && !owner.is_some_and(|owner| {
                owner.room.starts_with("dorm")
                    || self.only_ordinary_cover(owner).as_deref() == Some(name)
            })
    }

    pub fn replacement_candidates(&self, op: &Op) -> Vec<String> {
        let dorm = op.room.starts_with("dorm");
        let completed = |name: &str| {
            if self.alpha {
                return self.rest_mood_complete(name);
            }
            self.operators.get(name).is_some_and(|cover| {
                cover.rest_mood_limit
                    && has_resting_mood(Some(cover), self.now_micros)
                    && resting_mood(Some(cover), self.now_micros) >= cover.upper_limit
            })
        };
        let mut candidates: Vec<_> = op
            .replacement
            .iter()
            .filter(|n| n.as_str() != "Free" && (!dorm || !completed(n)))
            .cloned()
            .collect();
        if candidates.len() < 2 || op.native_name == "菲亚梅塔" || (dorm && op.group.is_empty())
        {
            return candidates;
        }
        if !dorm && self.alpha {
            let sole = self.only_ordinary_cover(op);
            candidates.sort_by_key(|n| sole.as_deref() != Some(n.as_str()) && self.is_exhausted(n));
            return candidates;
        }
        let rank = |name: &str| -> (bool, f64) {
            let cover = self.operators.get(name).filter(|op| op.known_mood());
            if dorm {
                let mood = if self.alpha {
                    dorm_candidate_mood(self, name)
                } else {
                    cover.map(|op| op.current_mood(self.now_micros))
                };
                return mood.map_or((true, 0.), |m| (false, m));
            }
            let Some(cover) = cover else {
                return (false, 0.);
            };
            let mood = cover.current_mood(self.now_micros);
            let below = mood < rescue_mood_threshold(cover, &self.policy);
            (
                below,
                if below && self.policy.experimental_dorm_logic {
                    -mood
                } else {
                    0.
                },
            )
        };
        candidates.sort_by(|a, b| {
            rank(a)
                .partial_cmp(&rank(b))
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        candidates
    }
}
