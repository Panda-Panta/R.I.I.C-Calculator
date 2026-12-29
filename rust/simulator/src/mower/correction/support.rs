//! Legacy exhaust_replacement.plan_exhaust_support. Each trial uses projected
//! positions. A plan is returned only if all requesters can rest together.
use super::{is_dorm_replacement, plan_alpha_exhaust_support, set_slot, slot, working};
use crate::mower::{
    data::{Data, Dorm, Op},
    ordinary::{RestingOptions, get_resting_plan},
    rooms::project_arrangements,
};
use crate::{Plan, Set};
use std::{borrow::Cow, cmp::Ordering, ops::Deref};

/// An unchanged proposal reads the source directly. An arrangement owns its
/// projection until it is rejected or replaced, even on an early return.
pub(super) struct SupportState<'a> {
    pub original: &'a Data,
    pub projected: Option<Data>,
}

impl<'a> SupportState<'a> {
    pub fn project(original: &'a Data, plans: &[&Plan]) -> Self {
        Self {
            original,
            projected: Some(project_arrangements(original, plans)),
        }
    }
}

impl Deref for SupportState<'_> {
    type Target = Data;
    fn deref(&self) -> &Data {
        self.projected.as_ref().unwrap_or(self.original)
    }
}

impl Drop for SupportState<'_> {
    fn drop(&mut self) {
        if let Some(state) = self.projected.take() {
            state.release_projection();
        }
    }
}

pub(super) fn ordered_candidates<'a>(
    data: &Data,
    names: &'a [String],
    options: &RestingOptions,
) -> Cow<'a, [String]> {
    if names.len() < 2 {
        return Cow::Borrowed(names);
    }
    let special = |op: &Op| matches!(op.current_room.as_str(), "factory" | "train");
    let remaining = |op: &Op| op.current_mood(data.now_micros) - op.lower_limit;
    let compare = |a: &String, b: &String| {
        let x = &data.operators[a];
        let y = &data.operators[b];
        x.room
            .starts_with("dorm")
            .cmp(&y.room.starts_with("dorm"))
            .then_with(|| {
                options
                    .fia_targets
                    .contains(b)
                    .cmp(&options.fia_targets.contains(a))
            })
            .then_with(|| special(x).cmp(&special(y)))
            .then_with(|| {
                remaining(x)
                    .partial_cmp(&remaining(y))
                    .unwrap_or(Ordering::Equal)
            })
    };
    if names
        .windows(2)
        .all(|pair| compare(&pair[0], &pair[1]) != Ordering::Greater)
    {
        return Cow::Borrowed(names);
    }
    let mut ordered = names.to_vec();
    ordered.sort_by(compare);
    Cow::Owned(ordered)
}

pub(super) fn beds_by_mood(data: &Data) -> Vec<&Dorm> {
    let mut beds: Vec<_> = data.dorms.iter().collect();
    let mood = |bed: &Dorm| data.operators.get(&bed.name).map_or(25., |op| op.mood);
    beds.sort_by(|a, b| mood(b).partial_cmp(&mood(a)).unwrap_or(Ordering::Equal));
    beds
}

pub(super) fn recallable_bed(data: &Data, op: &Op, bed: &Dorm) -> bool {
    op.is_high()
        && op.is_resting()
        && bed.time_micros.is_none_or(|due| due >= data.now_micros)
        && data.effective_free_slot(bed, &Set::default(), &Set::default())
}

pub(super) fn displaced_primary(before: &Data, after: &Data, recalled: &Set) -> bool {
    before.operators.values().any(|op| {
        op.is_high()
            && op.is_resting()
            && after.operators[&op.name].current_room.is_empty()
            && !recalled.contains(&op.name)
    })
}

struct Legacy<'a, 'w> {
    original: &'a Data,
    options: &'a RestingOptions<'w>,
    required: Set,
    selected: Set,
}

impl<'a> Legacy<'a, '_> {
    fn eligible(&self, data: &Data, name: &str) -> bool {
        data.operators.get(name).is_some_and(|op| !op.is_high())
            && !self.original.busy_resting_names.contains(name)
            && !self.selected.contains(name)
            && !self.required.contains(name)
            && !data.excluded_candidates.contains(name)
            && !is_dorm_replacement(data, name)
            && !self.options.mastery_busy.contains(name)
    }

    fn available(&self, data: &Data, name: &str) -> bool {
        self.eligible(data, name) && !working(&data.operators[name])
    }

    fn protected_rest(&self, data: &Data, op: &Op) -> bool {
        if !op.is_resting() {
            return false;
        }
        if op.rest_in_full && op.exhaust_require {
            return true;
        }
        if op.group.is_empty() {
            return false;
        }
        let members = || {
            data.operators
                .values()
                .filter(|worker| worker.group == op.group)
        };
        members().any(|worker| worker.rest_in_full)
            && members().any(|worker| worker.exhaust_require)
    }

    fn recall(&self, data: &Data, previous: &Plan, op: &Op) -> Option<(Plan, SupportState<'a>)> {
        let members: Set = if op.group.is_empty() {
            std::iter::once(op.name.clone()).collect()
        } else {
            data.group(&op.group).into_iter().collect()
        };
        let mut trial = previous.clone();
        for name in &members {
            let worker = &data.operators[name];
            if self.required.contains(name)
                || self.original.busy_resting_names.contains(name)
                || self.options.mastery_busy.contains(name)
                || self.protected_rest(data, worker)
                || working(worker) && worker.current_room != worker.room
            {
                return None;
            }
            if !super::at_post(worker) {
                set_slot(&mut trial, &data.plan, &worker.room, worker.index, name);
            }
        }
        let projected = SupportState::project(self.original, &[&trial]);
        if displaced_primary(data, &projected, &members) {
            return None;
        }
        Some((trial, projected))
    }

    fn can_rest(&self, data: &Data, candidates: &[String]) -> bool {
        let mut trial = project_arrangements(data, &[]);
        let mut plan = Plan::default();
        get_resting_plan(
            &mut trial,
            candidates,
            &mut Vec::new(),
            &mut plan,
            &mut self.options.clone(),
        );
        trial.release_projection();
        !plan.is_empty()
    }

    fn resolve(
        &mut self,
        data: &Data,
        plan: &Plan,
        worker: &Op,
        cover_names: &Set,
    ) -> Option<(Plan, SupportState<'a>)> {
        let mut occupied = Vec::new();
        for name in data.replacement_candidates(worker) {
            if !self.eligible(data, &name) {
                continue;
            }
            let cover = &data.operators[&name];
            if !working(cover) || cover.current_room == "train" {
                continue;
            }
            let Some(owner) = slot(&data.plan, &cover.current_room, cover.current_index)
                .and_then(|name| data.operators.get(name))
            else {
                continue;
            };
            if !self.required.contains(&owner.name)
                && !self.original.busy_resting_names.contains(&owner.name)
                && !working(owner)
                && owner.replacement.contains(&name)
            {
                occupied.push((name, owner));
            }
        }
        for (cover, owner) in &occupied {
            let Some(alternate) = data
                .replacement_candidates(owner)
                .into_iter()
                .find(|name| !cover_names.contains(name) && self.available(data, name))
            else {
                continue;
            };
            let mut trial = plan.clone();
            set_slot(&mut trial, &data.plan, &owner.room, owner.index, &alternate);
            let projected = SupportState::project(self.original, &[&trial]);
            self.selected.insert(cover.clone());
            return Some((trial, projected));
        }
        for (cover, owner) in occupied {
            if let Some((trial, projected)) = self.recall(data, plan, owner)
                && self.available(&projected, &cover)
            {
                self.selected.insert(cover);
                return Some((trial, projected));
            }
        }
        None
    }
}

pub fn plan_exhaust_support(
    original: &Data,
    candidates: &[String],
    options: &RestingOptions,
) -> Option<Plan> {
    if original.alpha {
        return plan_alpha_exhaust_support(original, candidates, options);
    }
    if candidates
        .iter()
        .any(|name| !original.operators.contains_key(name))
    {
        return None;
    }
    let mut search = Legacy {
        original,
        options,
        required: candidates.iter().cloned().collect(),
        selected: Set::default(),
    };
    let cover_names: Set = candidates
        .iter()
        .flat_map(|name| &original.operators[name].replacement)
        .filter(|name| name.as_str() != "Free")
        .cloned()
        .collect();
    let mut plan = Plan::default();
    let mut data = SupportState::project(original, &[]);
    let ordered = ordered_candidates(&data, candidates, options);
    for name in ordered.iter() {
        let worker = &data.operators[name];
        if let Some(free) = data
            .replacement_candidates(worker)
            .into_iter()
            .find(|name| search.available(&data, name))
        {
            search.selected.insert(free);
        } else {
            (plan, data) = search.resolve(&data, &plan, worker, &cover_names)?;
        }
    }
    search.selected.clear();
    for name in ordered.iter() {
        let cover = data
            .replacement_candidates(&data.operators[name])
            .into_iter()
            .find(|name| search.available(&data, name))?;
        search.selected.insert(cover);
    }
    if search.can_rest(&data, candidates) {
        return Some(plan);
    }
    // Retain the original bed order while accepted recalls change occupancy.
    let mut latest: Option<(Plan, SupportState<'_>)> = None;
    for bed in beds_by_mood(&data) {
        let (previous, state) = match &latest {
            Some((p, s)) => (p, s),
            None => (&plan, &data),
        };
        let Some(op) = state.operators.get(&bed.name) else {
            continue;
        };
        if !recallable_bed(state, op, bed) {
            continue;
        }
        let Some((trial, projected)) = search.recall(state, previous, op) else {
            continue;
        };
        if trial.iter().eq(previous.iter()) {
            continue;
        }
        if search.can_rest(&projected, candidates) {
            return Some(trial);
        }
        latest = Some((trial, projected));
    }
    None
}
