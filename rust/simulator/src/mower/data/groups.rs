//! Shared group followers and fixed-primary swaps from Mower alpha ab0a4e5 (MIT).
use super::{Data, Op};
use crate::{Map, Plan, Set};

fn reserve(name: &str, options: &Plan, owners: &mut Map<String>, seen: &mut Set) -> bool {
    let covers = &options[name];
    for cover in covers {
        if !owners.contains_key(cover) {
            owners.insert(cover.clone(), name.to_owned());
            return true;
        }
    }
    for cover in covers {
        if !seen.insert(cover.clone()) {
            continue;
        }
        let owner = owners[cover].clone();
        if reserve(&owner, options, owners, seen) {
            owners.insert(cover.clone(), name.to_owned());
            return true;
        }
    }
    false
}

/// Reserve preferred covers first, then augment. The order of the cover map
/// determines the order of the owner's rows in the output plan.
pub fn match_replacements(
    options: &Plan,
    allow_partial: bool,
    preferred: &Set,
) -> Option<Map<String>> {
    let mut owners = Map::default();
    let mut owned = Set::default();
    if !preferred.is_empty() {
        let filtered = options
            .iter()
            .map(|(name, covers)| {
                let kept = covers
                    .iter()
                    .filter(|n| preferred.contains(n.as_str()))
                    .cloned()
                    .collect();
                (name.clone(), kept)
            })
            .collect();
        for (name, cover) in match_replacements(&filtered, true, &Set::default())? {
            owned.insert(name.clone());
            owners.insert(cover, name);
        }
    }
    let mut seen = Set::default();
    for name in options.keys() {
        if owned.contains(name) {
            continue;
        }
        seen.clear();
        if !reserve(name, options, &mut owners, &mut seen) && !allow_partial {
            return None;
        }
    }
    Some(
        owners
            .into_iter()
            .map(|(cover, name)| (name, cover))
            .collect(),
    )
}

fn at<'p>(plan: &'p Plan, room: &str, index: i32) -> Option<&'p str> {
    plan.get(room)?.get(index as usize).map(String::as_str)
}

pub fn arrangement_group_transitions(data: &Data, plan: &Plan) -> Map<bool> {
    let mut transitions = Map::default();
    for (room, row) in plan {
        let Some(original) = data.plan.get(room) else {
            continue;
        };
        for (name, primary) in row.iter().zip(original) {
            if matches!(name.as_str(), "" | "Current" | "Free") || primary.is_empty() {
                continue;
            }
            let Some(op) = data.operators.get(primary) else {
                continue;
            };
            if op.group.is_empty() || !data.is_group_shift_anchor(op) {
                continue;
            }
            if !op.shift_group.is_empty() {
                if name == &op.name && !data.group_is_resting(&op.group) {
                    continue;
                }
                let departing = std::iter::once(op.name.clone()).collect();
                if working_replacement_blocked(data, &departing, plan) {
                    continue;
                }
            }
            if name == &op.name {
                transitions.insert(op.group.clone(), false);
            } else if op.replacement.contains(name) {
                transitions.entry(op.group.clone()).or_insert(true);
            }
        }
    }
    transitions
}

pub fn resting_binding_groups(data: &Data, op: &Op, transitions: &Map<bool>) -> Vec<String> {
    op.group_bindings
        .iter()
        .filter(|b| {
            !b.group.is_empty()
                && transitions
                    .get(&b.group)
                    .copied()
                    .unwrap_or_else(|| data.group_is_resting(&b.group))
        })
        .map(|b| b.group.clone())
        .collect()
}

pub fn shared_replacements(op: &Op, groups: &[String]) -> Vec<String> {
    let Some((first, rest)) = groups.split_first() else {
        return op.replacement.clone();
    };
    op.replacements_for_group(first)
        .iter()
        .filter(|candidate| {
            rest.iter()
                .all(|group| op.replacements_for_group(group).contains(candidate))
        })
        .cloned()
        .collect()
}

pub fn same_group_primary_replacement(data: &Data, op: &Op, name: &str, group: &str) -> bool {
    !group.is_empty()
        && op.name != name
        && op.is_high()
        && data
            .operators
            .get(name)
            .is_some_and(|cover| cover.is_high() && cover.bound_to(group))
        && op
            .replacements_for_group(group)
            .iter()
            .any(|candidate| candidate == name)
}

pub fn covers_working_post(data: &Data, owner: &Op, name: &str) -> bool {
    if owner.multi_group() {
        owner
            .group_bindings
            .iter()
            .any(|b| same_group_primary_replacement(data, owner, name, &b.group))
    } else {
        same_group_primary_replacement(data, owner, name, &owner.group)
    }
}

impl Op {
    pub fn bound_to(&self, group: &str) -> bool {
        if self.multi_group() {
            self.group_bindings.iter().any(|b| b.group == group)
        } else {
            self.group == group
        }
    }

    fn select_group(&mut self, group: String) {
        self.replacement = self.replacements_for_group(&group).to_vec();
        self.group = group;
    }
}

impl Data {
    /// Multi-group primaries can be both a cover and a normal worker. The
    /// only non-borrowed binding, when unique, sets their normal shift.
    pub(super) fn initialize_shift_groups(&mut self) {
        if !self.alpha {
            return;
        }
        for i in 0..self.operators.len() {
            let (_, op) = self.operators.get_index(i).unwrap();
            if !op.multi_group() || op.room.starts_with("dorm") {
                continue;
            }
            let mut normal = op.group_bindings.iter().filter(|b| {
                b.group.is_empty()
                    || !self.operators.values().any(|owner| {
                        !owner.room.starts_with("dorm")
                            && (owner.multi_group() || owner.group == b.group)
                            && same_group_primary_replacement(self, owner, &op.name, &b.group)
                    })
            });
            let group = match (normal.next(), normal.next()) {
                (Some(b), None) => b.group.clone(),
                _ => String::new(),
            };
            let (_, op) = self.operators.get_index_mut(i).unwrap();
            op.shift_group.clone_from(&group);
            if !group.is_empty() {
                op.select_group(group);
            }
        }
    }

    /// Discover newly bound groups in roster order. Most confirmations
    /// already have every binding and allocate no temporary group names.
    fn missing_binding_groups(&self) -> Set {
        let mut missing = Set::default();
        let mut add = |name: &str| {
            if !name.is_empty()
                && !self.group_shift_state.contains_key(name)
                && !missing.contains(name)
            {
                missing.insert(name.to_owned());
            }
        };
        if let Some(fixed) = self.fixed_roster() {
            for name in fixed.groups.keys() {
                add(name);
            }
            return missing;
        }
        for op in self.operators.values() {
            if op.multi_group() {
                for binding in &op.group_bindings {
                    add(&binding.group);
                }
            } else {
                add(&op.group);
            }
        }
        missing
    }

    pub fn group(&self, group: &str) -> Vec<String> {
        if let Some(ids) = self.fixed_group_ids(group) {
            return ids
                .iter()
                .map(|&id| self.operators[id].name.clone())
                .collect();
        }
        self.operators
            .values()
            .filter(|op| op.group == group)
            .map(|op| op.name.clone())
            .collect()
    }
    pub fn group_keys(&self) -> Vec<String> {
        if let Some(fixed) = self.fixed_roster() {
            return fixed
                .groups
                .keys()
                .filter(|name| !name.is_empty())
                .cloned()
                .collect();
        }
        self.operators
            .values()
            .filter(|op| !op.group.is_empty())
            .map(|op| op.group.clone())
            .collect::<Set>()
            .into_iter()
            .collect()
    }
    pub fn has_multi_group(&self) -> bool {
        if self.roster_index().is_some() {
            !self.has_fixed_roster()
        } else {
            self.operators.values().any(Op::multi_group)
        }
    }

    pub fn is_group_shift_anchor(&self, op: &Op) -> bool {
        op.is_high()
            && op.has_normal_shift()
            && !op.workaholic
            && !op.room.starts_with("dorm")
            && !self.can_standby(op)
    }

    pub fn shift_group_members(&self, group: &str) -> Vec<String> {
        if self.has_fixed_roster() {
            return self.group(group);
        }
        self.operators
            .values()
            .filter(|op| op.bound_to(group))
            .map(|op| op.name.clone())
            .collect()
    }

    pub fn group_is_resting(&self, group: &str) -> bool {
        self.group_shift_state
            .get(group)
            .copied()
            .unwrap_or_else(|| {
                if let Some(ids) = self.fixed_group_ids(group) {
                    return ids.iter().any(|&id| {
                        let op = &self.operators[id];
                        self.is_group_shift_anchor(op) && op.is_resting()
                    });
                }
                self.operators.values().any(|op| {
                    op.group == group && self.is_group_shift_anchor(op) && op.is_resting()
                })
            })
    }
}

/// A fixed roster with seeded bindings and no shared operators needs only
/// this step. Changed shifts invalidate both records of pending recovery.
pub(crate) fn commit_fixed_group_shifts(data: &mut Data, transitions: &Map<bool>) {
    for (group, &resting) in transitions {
        let previous = if let Some(value) = data.group_shift_state.get_mut(group) {
            Some(std::mem::replace(value, resting))
        } else {
            data.group_shift_state.insert(group.clone(), resting)
        };
        if previous != Some(resting) {
            data.group_recovery_full_members.shift_remove(group);
            data.group_recovery_return_micros.shift_remove(group);
        }
    }
}

pub fn commit_group_shifts(data: &mut Data, transitions: &Map<bool>) {
    for group in data.missing_binding_groups() {
        let resting = data.group_is_resting(&group);
        data.group_shift_state.insert(group, resting);
    }
    commit_fixed_group_shifts(data, transitions);
    if data.has_fixed_roster() {
        return;
    }
    let states = &data.group_shift_state;
    for op in data.operators.values_mut().filter(|op| op.multi_group()) {
        if op.independent_rest() {
            op.reset_independent_rest();
            continue;
        }
        if !op.shift_group.is_empty() {
            continue;
        }
        let mut resting = op
            .group_bindings
            .iter()
            .filter(|b| !b.group.is_empty() && states.get(&b.group) == Some(&true));
        if let Some(first) = resting.next() {
            let group = if first.group == op.group || resting.any(|b| b.group == op.group) {
                &op.group
            } else {
                &first.group
            };
            if *group != op.group || op.replacement != op.replacements_for_group(group) {
                op.select_group(group.clone());
            }
        }
    }
}

pub fn working_replacement_blocked(data: &Data, names: &Set, plan: &Plan) -> bool {
    if names.is_empty() {
        return false;
    }
    let occupied = |room: &str, index: i32, name: &str| {
        at(&data.plan, room, index)
            .and_then(|owner| data.operators.get(owner))
            .is_some_and(|owner| {
                !names.contains(&owner.name) && covers_working_post(data, owner, name)
            })
    };
    for (room, row) in plan {
        if room.starts_with("dorm") {
            continue;
        }
        for (index, name) in row.iter().enumerate() {
            if names.contains(name)
                && data
                    .operators
                    .get(name)
                    .is_some_and(|op| !op.shift_group.is_empty())
                && occupied(room, index as i32, name)
            {
                return true;
            }
        }
    }
    for name in names {
        let Some(op) = data.operators.get(name) else {
            continue;
        };
        if op.current_room.is_empty()
            || op.is_resting()
            || op.current_room == op.room && op.current_index == op.index
        {
            continue;
        }
        if at(plan, &op.current_room, op.current_index)
            .is_some_and(|target| !target.is_empty() && target != "Current" && target != name)
        {
            continue;
        }
        if occupied(&op.current_room, op.current_index, name) {
            return true;
        }
    }
    false
}

fn desired_free_dorm<'a>(
    plan: &Plan,
    owner: &Op,
    target: Option<&'a str>,
    actual: Option<&'a str>,
) -> &'a str {
    if let Some(name) =
        target.filter(|name| !name.is_empty() && *name != owner.name && *name != "Current")
    {
        return name;
    }
    let Some(name) = actual.filter(|name| *name != owner.name) else {
        return "Free";
    };
    let moved = plan.iter().any(|(room, row)| {
        row.iter()
            .enumerate()
            .any(|(index, n)| n == name && (room != &owner.room || index as i32 != owner.index))
    });
    if moved { "Free" } else { name }
}

/// Resolve all shared covers before changing a single plan slot.
pub fn normalize_shared_arrangement(
    data: &Data,
    plan: &mut Plan,
    transitions: &Map<bool>,
    explicit_slots: &Set,
) -> bool {
    // shift_group is assigned only to multi-group primaries. A fixed roster
    // cannot contain either a borrowing owner or a follower to normalize.
    if data.has_fixed_roster() {
        return true;
    }
    let shifting: Set = transitions
        .iter()
        .filter(|(_, rest)| **rest)
        .flat_map(|(group, _)| data.shift_group_members(group))
        .collect();
    if working_replacement_blocked(data, &shifting, plan) {
        return false;
    }
    let followers: Vec<_> = data
        .operators
        .values()
        .filter(|op| {
            op.multi_group()
                && (explicit_slots.is_empty()
                    || !explicit_slots.contains(&format!("{}\0{}", op.room, op.index)))
                && (op.index < plan.get(&op.room).map_or(0, Vec::len) as i32
                    || op
                        .group_bindings
                        .iter()
                        .any(|b| transitions.contains_key(&b.group)))
        })
        .collect();
    if followers.is_empty() {
        return true;
    }
    let mut reserved = data.reserved_product_replacements.clone();
    reserved.extend(data.excluded_candidates.iter().cloned());
    for (room, row) in plan.iter() {
        for (index, name) in row.iter().enumerate() {
            if !matches!(name.as_str(), "" | "Current" | "Free")
                && !followers
                    .iter()
                    .any(|op| &op.room == room && op.index == index as i32)
            {
                reserved.insert(name.clone());
            }
        }
    }
    let departing: Set = followers
        .iter()
        .filter(|op| {
            op.current_room == op.room
                && op.current_index == op.index
                && !resting_binding_groups(data, op, transitions).is_empty()
        })
        .map(|op| op.name.clone())
        .collect();
    let mut changes: Map<String> = Map::default();
    let mut options = Plan::default();
    for op in followers {
        let groups = resting_binding_groups(data, op, transitions);
        let target = at(plan, &op.room, op.index);
        let actual = data
            .current_operator(&op.room, op.index)
            .map(|op| op.name.as_str());
        let binding_transition = op
            .group_bindings
            .iter()
            .any(|b| !b.group.is_empty() && transitions.contains_key(&b.group));
        let personal_rest = op.independent_rest()
            && (op.is_resting() || data.get_dorm_by_name(&op.name).is_some())
            && (binding_transition || target != Some(&op.name));
        if groups.is_empty() && !personal_rest {
            if binding_transition {
                changes.insert(op.name.clone(), op.name.clone());
            }
            continue;
        }
        let candidates = shared_replacements(op, &groups);
        if candidates.is_empty() {
            return false;
        }
        if op.room.starts_with("dorm") && candidates.iter().any(|c| c == "Free") {
            let desired = desired_free_dorm(plan, op, target, actual);
            if matches!(desired, "" | "Current" | "Free") {
                changes.insert(op.name.clone(), desired.to_owned());
            } else {
                options.insert(
                    op.name.clone(),
                    if reserved.contains(desired) {
                        Vec::new()
                    } else {
                        vec![desired.to_owned()]
                    },
                );
            }
            continue;
        }
        let mut ordered = Set::default();
        for name in [actual, target].into_iter().flatten() {
            if !name.is_empty() && candidates.iter().any(|c| c == name) {
                ordered.insert(name.to_owned());
            }
        }
        ordered.extend(candidates);
        let covers = ordered
            .into_iter()
            .filter(|name| {
                let Some(cover) = data.operators.get(name) else {
                    return false;
                };
                if reserved.contains(name) {
                    return false;
                }
                actual == Some(name)
                    || cover.current_room.is_empty()
                    || cover.is_resting()
                        && !data.dorm_replacement_for_slot(
                            name,
                            &cover.current_room,
                            cover.current_index,
                        )
                    || at(plan, &cover.current_room, cover.current_index)
                        .is_some_and(|t| !t.is_empty() && t != "Current" && t != name)
                    || (departing.contains(name) || plan.values().any(|row| row.contains(name)))
                        && groups
                            .iter()
                            .any(|group| same_group_primary_replacement(data, op, name, group))
            })
            .collect();
        options.insert(op.name.clone(), covers);
    }
    let Some(matched) = match_replacements(&options, false, &Set::default()) else {
        return false;
    };
    changes.extend(matched);
    for (name, target) in changes {
        let op = &data.operators[&name];
        let desired = if data
            .current_operator(&op.room, op.index)
            .is_some_and(|a| a.name == target)
        {
            "Current".into()
        } else {
            target
        };
        if op.index >= 0 && (desired != "Current" || plan.contains_key(&op.room)) {
            let row = plan
                .entry(op.room.clone())
                .or_insert_with(|| vec!["Current".into(); data.plan[&op.room].len()]);
            let index = op.index as usize;
            if index >= row.len() {
                row.resize(index + 1, String::new());
            }
            row[index] = desired;
        }
    }
    plan.retain(|_, row| row.iter().any(|n| n != "Current"));
    true
}
