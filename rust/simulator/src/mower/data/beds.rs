//! Bed reservations and the separate checks for eligibility for resting.
use super::{
    Data, Dorm, Op, resting_binding_groups, same_group_primary_replacement, shared_replacements,
};
use crate::{Set, Value};
use serde_json::json;

pub(super) fn has_free(slot: &Value) -> bool {
    fn free(row: &Value) -> bool {
        row["replacement"]
            .as_array()
            .is_some_and(|rep| rep.iter().any(|r| r == "Free"))
    }
    free(slot)
        || slot["groupBindings"]
            .as_array()
            .is_some_and(|bindings| bindings.iter().any(free))
}

/// Alpha group beds must appear both in the physical integrator and scheduler.
pub fn normalize_recovery_beds(config: &mut Value) {
    if config["mowerAlpha"] != true {
        return;
    }
    let mut ids: Set = config["beds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|bed| bed["id"].as_str().map(str::to_owned))
        .collect();
    let mut extra = Vec::new();
    for (room, slots) in config["mowerSourcePlan"].as_object().into_iter().flatten() {
        if !room.starts_with("dormitory_") {
            continue;
        }
        for (index, slot) in slots.as_array().into_iter().flatten().enumerate() {
            if slot["group"].as_str().is_none_or(str::is_empty) || !has_free(slot) {
                continue;
            }
            let id = format!("{room}_{index}");
            if ids.insert(id.clone()) {
                extra.push(json!({"id":id,"roomId":room,"vip":false,"managedRecovery":true}));
            }
        }
    }
    if !extra.is_empty() {
        if let Some(beds) = config["beds"].as_array_mut() {
            beds.extend(extra);
        } else {
            config["beds"] = Value::Array(extra);
        }
    }
}

impl Dorm {
    pub fn new(room: impl Into<String>, index: usize) -> Self {
        Self {
            position: (room.into(), index),
            ..Self::default()
        }
    }
    pub fn reset(&mut self) {
        self.name.clear();
        self.time_micros = None;
    }
}

impl Data {
    pub(super) fn initialize_group_dorms(&mut self) {
        self.group_dorms = self
            .operators
            .values()
            .filter(|op| {
                if op.group.is_empty() || !op.room.starts_with("dorm") || op.index < 0 {
                    return false;
                }
                let matched = |group: &str, replacement: &[String]| {
                    !replacement.iter().any(|n| n == "Free")
                        && replacement.iter().any(|name| {
                            same_group_primary_replacement(self, op, name, group)
                                && !self.operators[name].room.starts_with("dorm")
                        })
                };
                if op.multi_group() {
                    op.group_bindings
                        .iter()
                        .any(|b| matched(&b.group, &b.replacement))
                } else {
                    matched(&op.group, &op.replacement)
                }
            })
            .map(|op| Dorm::new(&op.room, op.index as usize))
            .collect();
    }

    fn resident(&self, room: &str, index: usize) -> Option<&Op> {
        let name = self.plan.get(room)?.get(index)?;
        self.operators.get(name)
    }

    pub fn auto_free_dorm_slot(&self, room: &str, index: impl TryInto<usize>) -> bool {
        if !room.starts_with("dorm") {
            return false;
        }
        let Some(owner) = index
            .try_into()
            .ok()
            .and_then(|index| self.resident(room, index))
        else {
            return false;
        };
        if owner.group.is_empty()
            || !owner.room.starts_with("dorm")
            || owner.native_name == "菲亚梅塔"
        {
            return false;
        }
        if owner.multi_group() {
            let groups = resting_binding_groups(self, owner, &self.pending_group_transitions);
            return shared_replacements(owner, &groups)
                .iter()
                .any(|name| name == "Free");
        }
        owner.replacement.iter().any(|name| name == "Free")
    }

    pub fn dynamic_dorm_position(
        &self,
        room: &str,
        index: impl TryInto<usize>,
        name: &str,
    ) -> bool {
        let Ok(index) = index.try_into() else {
            return false;
        };
        let resident = self
            .plan
            .get(room)
            .and_then(|row| row.get(index))
            .map(String::as_str);
        if resident == Some("Free") {
            return true;
        }
        if self.alpha {
            return self.auto_free_dorm_slot(room, index)
                && (name.is_empty() || resident != Some(name) && name != "Current");
        }
        self.policy.experimental_dorm_logic
            && self
                .dorms
                .iter()
                .any(|b| b.position.0 == room && b.position.1 == index && b.auto_free)
    }

    pub fn dorm_replacement_for_slot(
        &self,
        name: &str,
        room: &str,
        index: impl TryInto<usize>,
    ) -> bool {
        if !room.starts_with("dorm") {
            return false;
        }
        let Ok(index) = index.try_into() else {
            return false;
        };
        let Some(owner) = self.resident(room, index) else {
            return false;
        };
        !owner.group.is_empty()
            && owner.native_name != "菲亚梅塔"
            && !(self.alpha && self.auto_free_dorm_slot(room, index))
            && (owner.replacement.iter().any(|n| n == name)
                || self.alpha
                    && owner
                        .group_bindings
                        .iter()
                        .any(|b| b.replacement.iter().any(|n| n == name)))
    }

    pub fn effective_free_slot(&self, bed: &Dorm, inactive: &Set, active: &Set) -> bool {
        let Some(name) = self
            .plan
            .get(&bed.position.0)
            .and_then(|row| row.get(bed.position.1))
        else {
            return false;
        };
        if name == "Free" {
            return true;
        }
        if !bed.auto_free {
            return false;
        }
        let Some(resident) = self.operators.get(name) else {
            return false;
        };
        let occupied_by_another = !bed.name.is_empty() && bed.name != resident.name;
        let resting = |g: &str| {
            active.contains(g)
                || self
                    .pending_group_transitions
                    .get(g)
                    .copied()
                    .unwrap_or_else(|| self.group_is_resting(g))
        };
        if !resident.multi_group() {
            let group = &resident.group;
            return !group.is_empty()
                && !inactive.contains(group)
                && (resting(group) || occupied_by_another)
                && resident.replacement.iter().any(|n| n == "Free");
        }
        let mut has_resting = false;
        let mut has_inactive = false;
        for b in &resident.group_bindings {
            if b.group.is_empty() {
                continue;
            }
            if inactive.contains(&b.group) {
                has_inactive = true;
                continue;
            }
            if resting(&b.group) {
                has_resting = true;
                if !b.replacement.iter().any(|name| name == "Free") {
                    return false;
                }
            }
        }
        has_resting
            || (!resident.group.is_empty()
                && resident.replacement.iter().any(|n| n == "Free")
                && !has_inactive
                && occupied_by_another)
    }

    pub fn recovery_regular_dorm(&self, bed: &Dorm, name: &str) -> bool {
        let native = self
            .plan
            .get(&bed.position.0)
            .and_then(|row| row.get(bed.position.1))
            .map(String::as_str);
        native == Some("Free")
            || bed.auto_free
                && native != Some(name)
                && (!native
                    .and_then(|name| self.operators.get(name))
                    .is_some_and(Op::multi_group)
                    || self.effective_free_slot(bed, &Set::default(), &Set::default()))
    }

    pub fn recovery_group_dorm_bed(&self, bed: &Dorm, name: &str) -> bool {
        let Some(owner) = self.resident(&bed.position.0, bed.position.1) else {
            return false;
        };
        if self
            .operators
            .get(name)
            .is_none_or(|cover| cover.room.starts_with("dorm"))
        {
            return false;
        }
        let mut groups = if owner.multi_group() {
            resting_binding_groups(self, owner, &self.pending_group_transitions)
        } else {
            Vec::new()
        };
        if groups.is_empty() {
            groups.push(owner.group.clone());
        }
        !shared_replacements(owner, &groups)
            .iter()
            .any(|n| n == "Free")
            && groups
                .iter()
                .any(|group| same_group_primary_replacement(self, owner, name, group))
    }

    pub fn recovery_regular_or_group_dorm(&self, bed: &Dorm, name: &str) -> bool {
        if self.group_dorms.iter().any(|b| std::ptr::eq(b, bed)) {
            self.recovery_group_dorm_bed(bed, name)
        } else {
            self.recovery_regular_dorm(bed, name)
        }
    }
    pub fn recovery_dorm(&self, bed: &Dorm, name: &str) -> bool {
        if self.group_dorms.iter().any(|b| std::ptr::eq(b, bed)) {
            return self.recovery_group_dorm_bed(bed, name);
        }
        self.dorms.iter().any(|b| std::ptr::eq(b, bed)) && self.recovery_regular_dorm(bed, name)
    }

    pub fn all_dorms(&self) -> impl Iterator<Item = &Dorm> {
        self.dorms.iter().chain(&self.group_dorms)
    }
    pub fn all_dorms_mut(&mut self) -> impl Iterator<Item = &mut Dorm> {
        self.dorms.iter_mut().chain(&mut self.group_dorms)
    }

    /// The operator's observed position matters even when a different name
    /// currently holds the reservation. Regular beds have lookup precedence.
    pub fn get_dorm_by_name(&self, name: &str) -> Option<(usize, &Dorm)> {
        let op = self.operators.get(name)?;
        if !op.is_resting() || op.current_index < 0 {
            return None;
        }
        self.all_dorms().enumerate().find(|(i, bed)| {
            bed.position.1 == op.current_index as usize
                && bed.position.0 == op.current_room
                && if *i < self.dorms.len() {
                    self.recovery_regular_dorm(bed, name)
                } else {
                    self.recovery_group_dorm_bed(bed, name)
                }
        })
    }

    pub fn get_dorm_by_name_mut(&mut self, name: &str) -> Option<(usize, &mut Dorm)> {
        let (index, _) = self.get_dorm_by_name(name)?;
        let offset = self.dorms.len();
        let bed = if index < offset {
            &mut self.dorms[index]
        } else {
            &mut self.group_dorms[index - offset]
        };
        Some((index, bed))
    }
}
