//! Mower alpha b2d9ac8. Discover blockers during admission and try the
//! smallest combinations of recalled units first. Keep every trial isolated.
use super::support::{
    SupportState, beds_by_mood, displaced_primary, ordered_candidates, recallable_bed,
};
use super::{at_post, placeholder, set_slot, slot, working};
use crate::mower::{
    alpha::{alpha_position, alpha_rebalance_closing_dorms},
    backup::forced_work_groups,
    data::{
        Data, Op, arrangement_group_transitions, match_replacements, normalize_shared_arrangement,
        resting_binding_groups, shared_replacements,
    },
    meta::{preview_group_recovery_deadline, recovery_ready, urgent_recall_blocked},
    ordinary::{
        RestingOptions, coordination_primary_replacement, get_resting_plan,
        plan_replacement_handoff, recall_can_sustain, recall_mood_admissible, try_reorder,
    },
    rooms::project_arrangements,
};
use crate::{Map, Plan, Set};
use rustc_hash::FxHashSet;
use std::{borrow::Cow, collections::VecDeque};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Incomplete,
    Unsafe,
    Ready,
}

struct Proposal<'a> {
    plan: Plan,
    state: SupportState<'a>,
    checked: Option<Outcome>,
}

impl Proposal<'_> {
    fn outcome(&mut self, candidates: &[String], options: &RestingOptions) -> Outcome {
        if let Some(checked) = self.checked {
            return checked;
        }
        let original = self.state.original;
        let result = match &mut self.state.projected {
            Some(state) if state.alpha => {
                // In alpha the trial updates only the regular dorm ledger.
                let beds = state.dorms.clone();
                let plan = trial_rest(original, state, candidates, options, false);
                state.dorms = beds;
                plan
            }
            _ => {
                // With no handoff and no shared binding, preserve the live
                // card observations which a projected move would clear.
                let unchanged =
                    self.state.projected.is_none() && original.alpha && !original.has_multi_group();
                let mut trial = if unchanged {
                    original.copy_for_projection()
                } else {
                    project_arrangements(&self.state, &[])
                };
                let plan = trial_rest(original, &mut trial, candidates, options, unchanged);
                trial.release_projection();
                plan
            }
        };
        let outcome = match result {
            None => Outcome::Incomplete,
            Some(rest)
                if safe_admission(
                    original,
                    &self.state,
                    &self.plan,
                    &rest,
                    candidates,
                    options,
                ) =>
            {
                Outcome::Ready
            }
            Some(_) => Outcome::Unsafe,
        };
        self.checked = Some(outcome);
        outcome
    }
}

fn trial_rest(
    original: &Data,
    trial: &mut Data,
    candidates: &[String],
    options: &RestingOptions,
    unchanged: bool,
) -> Option<Plan> {
    let mut solver = options.clone();
    solver.diagnostics = Default::default();
    // A move supersedes the caller's knowledge of the original dorm cover.
    if let Some(saved) = &mut solver.dorm_replacements {
        if !unchanged {
            for op in trial.operators.values() {
                let moved = original.operators.get(&op.name).is_some_and(|before| {
                    before.current_room != op.current_room
                        || before.current_index != op.current_index
                });
                if !moved {
                    continue;
                }
                if trial.dorm_replacement_for_slot(&op.name, &op.current_room, op.current_index) {
                    saved.insert(op.name.clone());
                } else {
                    saved.swap_remove(&op.name);
                }
            }
        }
    } else {
        solver.dorm_replacements = Some(crate::mower::ordinary::dorm_replacements(trial));
    }
    let mut result = Plan::default();
    get_resting_plan(trial, candidates, &mut Vec::new(), &mut result, &mut solver);
    if result.is_empty() {
        return None;
    }
    if let Some(reorder) = try_reorder(trial, &result) {
        result.extend(reorder);
    }
    Some(result)
}

fn reserved_position(options: &RestingOptions, room: &str, index: i32) -> bool {
    !options.reserved_slots.is_empty()
        && options
            .reserved_slots
            .contains(&alpha_position(room, index))
}

fn safe_admission(
    original: &Data,
    state: &Data,
    plan: &Plan,
    rest: &Plan,
    candidates: &[String],
    options: &RestingOptions,
) -> bool {
    if !original.busy_resting_names.is_empty()
        || !original.reserved_product_replacements.is_empty()
        || !options.reserved_names.is_empty()
        || !options.reserved_slots.is_empty()
    {
        for (room, row) in plan.iter().chain(rest) {
            for (index, name) in row.iter().enumerate() {
                if name != "Current"
                    && (reserved_position(options, room, index as i32)
                        || original.busy_resting_names.contains(name)
                        || original.reserved_product_replacements.contains(name)
                        || options.reserved_names.contains(name))
                {
                    return false;
                }
            }
        }
    }
    let workers = || {
        original
            .operators
            .values()
            .filter(|op| op.is_high() && op.is_resting() && !op.room.starts_with("dorm"))
    };
    if !workers().any(|op| {
        state.operators[&op.name].current_room == op.room
            || rest.get(&op.room).is_some_and(|row| row.contains(&op.name))
    }) {
        return true;
    }
    let admitted = SupportState::project(state, &[rest]);
    let recalled: Set = workers()
        .filter(|op| admitted.operators[&op.name].current_room == op.room)
        .map(|op| op.name.clone())
        .collect();
    recalled.is_empty() || recall_can_sustain(original, &admitted, &recalled, candidates, options)
}

/// Recheck after a backup transition, before issuing any physical arrangement.
pub fn validate_coordination_support(
    original: &Data,
    plan: &Plan,
    candidates: &[String],
    options: &RestingOptions,
) -> bool {
    if candidates
        .iter()
        .any(|name| !original.operators.contains_key(name))
    {
        return false;
    }
    let mut proposal = Proposal {
        plan: plan.clone(),
        state: SupportState::project(original, &[plan]),
        checked: None,
    };
    proposal.outcome(candidates, options) == Outcome::Ready
}

struct Search<'a, 'w> {
    original: &'a Data,
    candidates: &'a [String],
    options: &'a RestingOptions<'w>,
    required: Set,
    protected: Set,
    sources: Set,
    transitions: Map<bool>,
}

impl<'a, 'w> Search<'a, 'w> {
    fn new(original: &'a Data, candidates: &'a [String], options: &'a RestingOptions<'w>) -> Self {
        let sources: Set = options
            .request_names
            .as_deref()
            .unwrap_or(candidates)
            .iter()
            .cloned()
            .collect();
        let transitions = sources
            .iter()
            .filter_map(|name| original.operators.get(name))
            .filter(|op| !op.group.is_empty() && original.is_group_shift_anchor(op))
            .map(|op| (op.group.clone(), true))
            .collect();
        let protected = original
            .busy_resting_names
            .iter()
            .chain(&original.reserved_product_replacements)
            .chain(&options.reserved_names)
            .cloned()
            .collect();
        Self {
            original,
            candidates,
            options,
            required: candidates.iter().cloned().collect(),
            protected,
            sources,
            transitions,
        }
    }

    fn replacements<'o>(&self, data: &Data, op: &'o Op) -> Cow<'o, [String]> {
        if !op.multi_group() {
            return Cow::Borrowed(&op.replacement);
        }
        let empty = Map::default();
        let transitions = if self.required.contains(&op.name) {
            &self.transitions
        } else {
            &empty
        };
        let groups = resting_binding_groups(data, op, transitions);
        Cow::Owned(shared_replacements(op, &groups))
    }

    fn covers(&self, data: &Data, op: &Op) -> Vec<String> {
        if !op.multi_group() {
            return data.replacement_candidates(op);
        }
        let mut adjusted = op.clone();
        adjusted.replacement = self.replacements(data, op).into_owned();
        data.replacement_candidates(&adjusted)
    }

    fn depend_on(&self, data: &Data, op: &Op, group: &str, dependencies: &mut Set) {
        if !group.is_empty() {
            if self.transitions.contains_key(group) || !data.group_is_resting(group) {
                return;
            }
            for name in data.shift_group_members(group) {
                let worker = &data.operators[&name];
                if data.is_group_shift_anchor(worker) && worker.is_resting() {
                    dependencies.insert(name);
                    break;
                }
            }
        } else if op.is_high() && op.is_resting() && !self.required.contains(&op.name) {
            dependencies.insert(op.name.clone());
        }
    }

    fn normalize(&self, data: &Data, trial: &mut Plan, dependencies: &mut Set) -> bool {
        let changes = arrangement_group_transitions(data, trial);
        if normalize_shared_arrangement(data, trial, &changes, &Set::default()) {
            return true;
        }
        for op in data.operators.values().filter(|op| op.multi_group()) {
            if op.index >= trial.get(&op.room).map_or(0, Vec::len) as i32
                && !op
                    .group_bindings
                    .iter()
                    .any(|b| changes.contains_key(&b.group))
            {
                continue;
            }
            let groups = resting_binding_groups(data, op, &changes);
            if shared_replacements(op, &groups).is_empty() {
                for group in groups {
                    self.depend_on(data, op, &group, dependencies);
                }
            }
        }
        false
    }

    fn replacement_dependencies(&self, data: &Data, op: &Op, dependencies: &mut Set) {
        let check = |name: &str, dependencies: &mut Set| {
            let Some(cover) = data
                .operators
                .get(name)
                .filter(|op| !op.current_room.is_empty())
            else {
                return;
            };
            if let Some(owner) = slot(&data.plan, &cover.current_room, cover.current_index)
                .and_then(|name| data.operators.get(name))
                .filter(|owner| owner.name != name && !working(owner))
            {
                self.depend_on(data, owner, &owner.group, dependencies);
            }
        };
        if op.multi_group() {
            let groups = resting_binding_groups(data, op, &self.transitions);
            for group in &groups {
                self.depend_on(data, op, group, dependencies);
            }
            let mut seen = FxHashSet::default();
            for group in &groups {
                for name in op.replacements_for_group(group) {
                    if seen.insert(name) {
                        check(name, dependencies);
                    }
                }
            }
        } else {
            for name in &op.replacement {
                check(name, dependencies);
            }
        }
    }

    fn auto_free(&self, data: &Data, op: &Op) -> bool {
        op.room.starts_with("dorm")
            && !op.group.is_empty()
            && op.native_name != "菲亚梅塔"
            && self
                .replacements(data, op)
                .iter()
                .any(|name| name == "Free")
    }

    fn eligible(&self, data: &Data, name: &str, target: &Op, selected: &Set) -> bool {
        let Some(op) = data.operators.get(name) else {
            return false;
        };
        let same_group = coordination_primary_replacement(data, target, name, &self.sources);
        (!op.is_high() || same_group)
            && !self.protected.contains(name)
            && !reserved_position(self.options, &op.current_room, op.current_index)
            && !selected.contains(name)
            && (!self.required.contains(name) || same_group)
            && !data.excluded_candidates.contains(name)
            && (op.current_room == target.room && op.current_index == target.index
                || !data.dorm_replacement_for_slot(name, &op.current_room, op.current_index))
            && (target.room.starts_with("dorm") || !data.replacement_exhausted(name, Some(target)))
            && !self.options.mastery_busy.contains(name)
    }

    fn available(&self, data: &Data, name: &str, target: &Op, selected: &Set) -> bool {
        if !self.eligible(data, name, target, selected) {
            return false;
        }
        let op = &data.operators[name];
        !working(op)
            || self.required.contains(name)
                && at_post(op)
                && coordination_primary_replacement(data, target, name, &self.sources)
    }

    fn protected_rest(&self, data: &Data, op: &Op, groups: &mut Map<bool>) -> bool {
        if !op.is_resting() {
            return false;
        }
        let ready = |op: &Op| recovery_ready(data, Some(op), &self.options.priority_scheduling);
        if data.urgent_recovery_supporters.contains_key(&op.name) || op.rest_in_full && !ready(op) {
            return true;
        }
        if op.group.is_empty() {
            return false;
        }
        if let Some(&blocked) = groups.get(&op.group) {
            return blocked;
        }
        let deadline = if data.pending_group_transitions.is_empty() {
            preview_group_recovery_deadline(data, &op.group)
        } else {
            let state = SupportState::project(data, &[]);
            preview_group_recovery_deadline(&state, &op.group)
        };
        let blocked = deadline.required_names.iter().any(|name| {
            let member = &data.operators[name];
            (!self.options.urgent_exhaust || member.rest_in_full) && !ready(member)
        });
        groups.insert(op.group.clone(), blocked);
        blocked
    }

    fn blocked(&self, data: &Data, op: &Op, groups: &mut Map<bool>) -> bool {
        let following = op.multi_group()
            && (!op.independent_rest() || op.current_room.is_empty() && data.can_standby(op))
            && !self
                .options
                .request_names
                .as_ref()
                .is_some_and(|names| names.contains(&op.name))
            && (op.shift_group.is_empty() || !self.transitions.contains_key(&op.shift_group))
            && op
                .group_bindings
                .iter()
                .any(|b| self.transitions.contains_key(&b.group));
        self.required.contains(&op.name) && !following
            || self.protected.contains(&op.name)
            || reserved_position(self.options, &op.room, op.index)
            || self.options.mastery_busy.contains(&op.name)
            || self.protected_rest(data, op, groups)
            || working(op) && op.current_room != op.room
    }

    fn urgent_blocked(&self) -> bool {
        urgent_recall_blocked(
            self.original,
            self.candidates,
            &self.options.urgent_recovery_pending_supporters,
        )
    }

    fn recall(
        &self,
        previous: &Proposal,
        names: &[String],
        dependencies: &mut Set,
    ) -> Option<Proposal<'a>> {
        if self.urgent_blocked() {
            return None;
        }
        let state = &*previous.state;
        let mut members = Set::default();
        let bound = |op: &Op| !resting_binding_groups(state, op, &Map::default()).is_empty();
        for name in names {
            let op = state.operators.get(name)?;
            if op.independent_rest() && bound(op) {
                return None;
            }
            if op.group.is_empty() {
                members.insert(name.clone());
            } else {
                members.extend(state.shift_group_members(&op.group));
            }
        }
        let mut trial = previous.plan.clone();
        for member in members {
            let worker = &state.operators[&member];
            if worker.independent_rest() && (!names.contains(&member) || bound(worker)) {
                continue;
            }
            if !at_post(worker) {
                set_slot(&mut trial, &state.plan, &worker.room, worker.index, &member);
            }
        }
        if !self.normalize(state, &mut trial, dependencies) {
            return None;
        }
        let actual_returns = |plan: &Plan| -> Set {
            state
                .operators
                .values()
                .filter(|op| {
                    op.is_high()
                        && !at_post(op)
                        && slot(plan, &op.room, op.index) == Some(op.name.as_str())
                })
                .map(|op| op.name.clone())
                .collect()
        };
        let mut recalled = actual_returns(&trial);
        let mut group_cache = Map::default();
        let mut blocked =
            |name: &String| self.blocked(state, &state.operators[name], &mut group_cache);
        if recalled.iter().any(&mut blocked) {
            return None;
        }
        let closing = state.dorms.iter().filter(|bed| bed.auto_free).any(|bed| {
            let (room, index) = &bed.position;
            let target = slot(&trial, room, *index as i32);
            target.is_some_and(|name| !placeholder(name))
                && target == slot(&state.plan, room, *index as i32)
        });
        if closing {
            let mut shadow = project_arrangements(state, &[]);
            alpha_rebalance_closing_dorms(&mut shadow, &mut trial, &recalled);
            shadow.release_projection();
            if !self.normalize(state, &mut trial, dependencies) {
                return None;
            }
            recalled = actual_returns(&trial);
            if recalled.iter().any(blocked) {
                return None;
            }
        }
        if !self.options.urgent_exhaust
            && !recall_mood_admissible(
                self.original,
                &recalled,
                self.candidates,
                self.options.request_names.as_deref(),
            )
        {
            return None;
        }
        let projected = SupportState::project(self.original, &[&trial]);
        if displaced_primary(state, &projected, &recalled) {
            return None;
        }
        let mut result = Proposal {
            plan: trial,
            state: projected,
            checked: None,
        };
        if !self.options.urgent_exhaust
            && result.outcome(self.candidates, self.options) == Outcome::Unsafe
        {
            return None;
        }
        Some(result)
    }

    /// Reserve jointly matched idle workers before trying to free any occupied
    /// cover. Partial matches are useful during dependency discovery only.
    fn free_matching(
        &self,
        data: &Data,
        ordered: &[String],
        selected: &mut Set,
    ) -> Option<Map<String>> {
        selected.clear();
        let mut choices = Plan::default();
        for name in ordered {
            let op = &data.operators[name];
            if self.auto_free(data, op) {
                continue;
            }
            let covers = self
                .covers(data, op)
                .into_iter()
                .filter(|cover| self.available(data, cover, op, selected))
                .collect();
            choices.insert(name.clone(), covers);
        }
        let matched = match_replacements(&choices, true, &Set::default())?;
        selected.extend(matched.values().cloned());
        Some(matched)
    }

    fn resolve(
        &self,
        previous: &Proposal,
        worker: &Op,
        cover_names: &Set,
        selected: &Set,
        dependencies: &mut Set,
    ) -> Option<Proposal<'a>> {
        let data = &*previous.state;
        let mut occupied = Vec::new();
        for name in self.covers(data, worker) {
            if !self.eligible(data, &name, worker, selected) {
                continue;
            }
            let op = &data.operators[&name];
            if !working(op) || op.current_room == "train" {
                continue;
            }
            let Some(owner) = slot(&data.plan, &op.current_room, op.current_index)
                .and_then(|name| data.operators.get(name))
            else {
                continue;
            };
            if !self.required.contains(&owner.name)
                && !self.protected.contains(&owner.name)
                && !working(owner)
                && self.replacements(data, owner).contains(&name)
            {
                occupied.push((name, owner));
            }
        }
        for (_, owner) in &occupied {
            let Some(alternate) = self.covers(data, owner).into_iter().find(|name| {
                !cover_names.contains(name) && self.available(data, name, owner, selected)
            }) else {
                continue;
            };
            let mut plan = previous.plan.clone();
            set_slot(&mut plan, &data.plan, &owner.room, owner.index, &alternate);
            let state = SupportState::project(self.original, &[&plan]);
            return Some(Proposal {
                plan,
                state,
                checked: None,
            });
        }
        for (cover, owner) in occupied {
            if let Some(result) =
                self.recall(previous, std::slice::from_ref(&owner.name), dependencies)
                && self.available(&result.state, &cover, worker, selected)
            {
                return Some(result);
            }
        }
        None
    }

    fn attempt(&self, seeds: &[String], dependencies: &mut Set) -> Option<Plan> {
        let mut cover_names = None;
        let plan = plan_replacement_handoff(self.original, self.candidates, self.options)
            .unwrap_or_default();
        let state = if plan.is_empty() && self.original.pending_group_transitions.is_empty() {
            SupportState {
                original: self.original,
                projected: None,
            }
        } else {
            SupportState::project(self.original, &[&plan])
        };
        let mut proposal = Proposal {
            plan,
            state,
            checked: None,
        };
        if !seeds.is_empty() {
            proposal = self.recall(&proposal, seeds, dependencies)?;
        }
        let ordered = ordered_candidates(&proposal.state, self.candidates, self.options);
        let mut selected = Set::default();
        let mut matching = self.free_matching(&proposal.state, &ordered, &mut selected)?;
        for name in ordered.iter() {
            let worker = &proposal.state.operators[name];
            if self.auto_free(&proposal.state, worker) || matching.contains_key(name) {
                continue;
            }
            // Only an occupied cover needs the union of all replacement lists.
            let reserved = cover_names.get_or_insert_with(|| {
                let mut names = Set::default();
                for name in self.candidates {
                    let replacements =
                        self.replacements(self.original, &self.original.operators[name]);
                    names.extend(
                        replacements
                            .iter()
                            .filter(|name| name.as_str() != "Free")
                            .cloned(),
                    );
                }
                names
            });
            let Some(resolved) = self.resolve(&proposal, worker, reserved, &selected, dependencies)
            else {
                self.replacement_dependencies(&proposal.state, worker, dependencies);
                return None;
            };
            matching = self.free_matching(&resolved.state, &ordered, &mut selected)?;
            if !matching.contains_key(name) {
                self.replacement_dependencies(&resolved.state, worker, dependencies);
                return None;
            }
            proposal = resolved;
        }
        // Resolving a later requester may displace an earlier match. A
        // complete partial match already proves that all covers can coexist.
        if ordered.iter().any(|name| {
            !matching.contains_key(name)
                && !self.auto_free(&proposal.state, &proposal.state.operators[name])
        }) {
            for name in ordered.iter() {
                self.replacement_dependencies(
                    &proposal.state,
                    &proposal.state.operators[name],
                    dependencies,
                );
            }
            return None;
        }
        if proposal.outcome(self.candidates, self.options) == Outcome::Ready {
            return Some(proposal.plan);
        }
        // Later recalls inspect the updated state in the initial bed order.
        let mut latest = None;
        for bed in beds_by_mood(&proposal.state) {
            let current = latest.as_ref().unwrap_or(&proposal);
            let Some(op) = current.state.operators.get(&bed.name) else {
                continue;
            };
            self.depend_on(&current.state, op, &op.group, dependencies);
            if !recallable_bed(&current.state, op, bed) {
                continue;
            }
            let Some(mut next) = self.recall(current, std::slice::from_ref(&op.name), dependencies)
            else {
                continue;
            };
            if next.plan == current.plan {
                continue;
            }
            if next.outcome(self.candidates, self.options) == Outcome::Ready {
                return Some(next.plan);
            }
            latest = Some(next);
        }
        None
    }
}

pub fn plan_alpha_exhaust_support(
    original: &Data,
    candidates: &[String],
    options: &RestingOptions,
) -> Option<Plan> {
    if candidates
        .iter()
        .any(|name| !original.operators.contains_key(name))
    {
        return None;
    }
    let forced = forced_work_groups(original);
    if !forced.is_empty()
        && options
            .request_names
            .as_deref()
            .unwrap_or(candidates)
            .iter()
            .any(|name| {
                original.operators.get(name).is_some_and(|op| {
                    forced.contains(&op.group) && original.is_group_shift_anchor(op)
                })
            })
    {
        return None;
    }
    let search = Search::new(original, candidates, options);
    let mut pending = VecDeque::from([Vec::new()]);
    let mut visited = FxHashSet::default();
    while let Some(seeds) = pending.pop_front() {
        let mut dependencies = Set::default();
        if let Some(plan) = search.attempt(&seeds, &mut dependencies) {
            return Some(plan);
        }
        if !options.urgent_exhaust || search.urgent_blocked() {
            return None;
        }
        for name in dependencies {
            if seeds.contains(&name) {
                continue;
            }
            let mut next = seeds.clone();
            next.push(name);
            next.sort_unstable();
            if visited.insert(next.clone()) {
                pending.push_back(next);
            }
        }
    }
    None
}
