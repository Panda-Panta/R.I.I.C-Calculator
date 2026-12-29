//! Shared covers, preference restoration and post-admission endurance.
use super::super::{
    alpha::alpha_position,
    backup::forced_group_covers,
    data::{
        Data, Op, dorm_candidate_mood, has_observed_full_mood, match_replacements,
        rescue_mood_threshold, resting_binding_groups, same_group_primary_replacement,
        shared_replacements,
    },
    meta::{
        preview_group_recovery_deadline, recovery_ready, retained_task_reservations,
        urgent_recall_blocked,
    },
    queue::Task,
    rooms::project_arrangements,
};
use super::{RestingOptions, slot, write_slot};
use crate::{Host, Map, Plan, Set, World, hours, micros};
use std::{borrow::Cow, collections::HashMap};

fn requested_groups(data: &Data, required: &Set) -> Map<bool> {
    required
        .iter()
        .filter_map(|n| data.operators.get(n))
        .filter(|op| !op.group.is_empty() && data.is_group_shift_anchor(op))
        .map(|op| (op.group.clone(), true))
        .collect()
}

pub(super) fn replacements<'a>(data: &Data, op: &'a Op, required: &Set) -> Cow<'a, [String]> {
    if !op.multi_group() {
        return Cow::Borrowed(&op.replacement);
    }
    let groups = resting_binding_groups(data, op, &requested_groups(data, required));
    Cow::Owned(shared_replacements(op, &groups))
}

pub fn coordination_primary_replacement(
    data: &Data,
    owner: &Op,
    name: &str,
    required: &Set,
) -> bool {
    if !owner.multi_group() {
        return same_group_primary_replacement(data, owner, name, &owner.group);
    }
    resting_binding_groups(data, owner, &requested_groups(data, required))
        .iter()
        .any(|group| same_group_primary_replacement(data, owner, name, group))
}

fn eligible(data: &Data, name: &str, owner: &Op, options: &RestingOptions, required: &Set) -> bool {
    let Some(cover) = data.operators.get(name) else {
        return false;
    };
    (!cover.is_high() || coordination_primary_replacement(data, owner, name, required))
        && !data.busy_resting_names.contains(name)
        && !options.reserved_names.contains(name)
        && !data.reserved_product_replacements.contains(name)
        && !data.excluded_candidates.contains(name)
        && !options.mastery_busy.contains(name)
        && !data.dorm_replacement_for_slot(name, &cover.current_room, cover.current_index)
        && (options.reserved_slots.is_empty()
            || !options
                .reserved_slots
                .contains(&alpha_position(&cover.current_room, cover.current_index)))
        && (owner.room.starts_with("dorm") || !data.replacement_exhausted(name, Some(owner)))
}

fn covered_owner<'a>(data: &'a Data, cover: &Op) -> Option<&'a Op> {
    if cover.current_room.is_empty() || cover.is_resting() || cover.current_room == "train" {
        return None;
    }
    let name = slot(&data.plan, &cover.current_room, cover.current_index)?;
    let owner = data.operators.get(name)?;
    (name != cover.name
        && (owner.current_room.is_empty() || owner.is_resting())
        && !data.busy_resting_names.contains(name))
    .then_some(owner)
}

struct Handoff<'a, 'b> {
    data: &'a Data,
    required: &'a Set,
    sources: &'a Set,
    options: &'a RestingOptions<'b>,
    choices: Map<Option<Vec<String>>>,
}

impl Handoff<'_, '_> {
    /// Enrol every resting owner reached through a working cover. Mark before
    /// descending to keep cyclic replacement lists finite and preserve order.
    fn visit(&mut self, name: &str) {
        if self.choices.contains_key(name) {
            return;
        }
        let data = self.data;
        let Some(owner) = data.operators.get(name) else {
            return;
        };
        if !data.plan.contains_key(&owner.room)
            || self.options.reserved_names.contains(name)
            || self
                .options
                .reserved_slots
                .contains(&alpha_position(&owner.room, owner.index))
        {
            return;
        }
        self.choices.insert(name.into(), None);
        let raw = replacements(data, owner, self.sources);
        if owner.room.starts_with("dorm") && raw.iter().any(|n| n == "Free") {
            return;
        }
        let mut ranked = owner.clone();
        ranked.replacement = raw.into_owned();
        let mut available = Vec::new();
        for cover in data.replacement_candidates(&ranked) {
            let same = coordination_primary_replacement(data, owner, &cover, self.sources);
            let required = self.required.contains(&cover);
            if required && !same || !eligible(data, &cover, owner, self.options, self.sources) {
                continue;
            }
            let worker = &data.operators[&cover];
            if worker.current_room.is_empty()
                || worker.is_resting()
                || same
                    && required
                    && worker.current_room == worker.room
                    && worker.current_index == worker.index
            {
                available.push(cover);
                continue;
            }
            let Some(occupant) = covered_owner(data, worker) else {
                continue;
            };
            if self
                .options
                .reserved_slots
                .contains(&alpha_position(&occupant.room, occupant.index))
                || !replacements(data, occupant, self.sources).contains(&cover)
            {
                continue;
            }
            self.visit(&occupant.name);
            available.push(cover);
        }
        self.choices[name] = Some(available);
    }
}

pub fn plan_replacement_handoff(
    data: &Data,
    candidates: &[String],
    options: &RestingOptions,
) -> Option<Plan> {
    let required: Set = candidates.iter().cloned().collect();
    let sources: Option<Set> = options
        .request_names
        .as_ref()
        .map(|v| v.iter().cloned().collect());
    let mut search = Handoff {
        data,
        required: &required,
        sources: sources.as_ref().unwrap_or(&required),
        options,
        choices: Map::default(),
    };
    for candidate in candidates {
        search.visit(candidate);
    }
    if candidates.iter().any(|n| !search.choices.contains_key(n)) {
        return None;
    }
    // Existing owners retain preference until a constrained requester needs it.
    let mut ordered: Vec<_> = search
        .choices
        .into_iter()
        .filter_map(|(name, choices)| choices.map(|v| (name, v)))
        .collect();
    ordered.sort_by_key(|(n, _)| required.contains(n));
    let matched = match_replacements(&ordered.into_iter().collect(), false, &Set::default())?;
    let mut plan = Plan::default();
    for (name, cover) in matched {
        if required.contains(&name) {
            continue;
        }
        let owner = &data.operators[&name];
        if data
            .current_operator(&owner.room, owner.index)
            .is_none_or(|op| op.name != cover)
        {
            write_slot(
                &mut plan,
                &owner.room,
                data.plan[&owner.room].len(),
                usize::try_from(owner.index).ok()?,
                &cover,
            );
        }
    }
    Some(plan)
}

/// Move only idle preferred replacements. Each successful move can release
/// another suitable replacement later in this pass or in the next one.
pub fn plan_preferred_replacement_restore(
    data: &Data,
    protected_names: &Set,
    protected_slots: &Set,
) -> Plan {
    let mut plan = Plan::default();
    let empty = Set::default();
    let opts = RestingOptions::default();
    let slot_opts = RestingOptions {
        reserved_slots: protected_slots.clone(),
        ..Default::default()
    };
    let mut initial: Option<Data> = None;
    loop {
        let start = initial.as_ref().unwrap_or(data);
        let mut updated: Option<Data> = None;
        for owner in start.operators.values() {
            if !owner.is_high()
                || !owner.current_room.is_empty() && !owner.is_resting()
                || owner.room.starts_with("dorm")
                || start.busy_resting_names.contains(&owner.name)
                || protected_names.contains(&owner.name)
                || !protected_slots.is_empty()
                    && protected_slots.contains(&alpha_position(&owner.room, owner.index))
            {
                continue;
            }
            let state = updated.as_ref().unwrap_or(start);
            let Some(current) = state.current_operator(&owner.room, owner.index) else {
                continue;
            };
            let ordered = replacements(state, owner, &empty);
            let Some(index) = ordered.iter().position(|n| n == &current.name) else {
                continue;
            };
            if index == 0
                || protected_names.contains(&current.name)
                || !eligible(state, &current.name, owner, &opts, &empty)
            {
                continue;
            }
            let preferred = ordered[..index].iter().find(|name| {
                !protected_names.contains(*name)
                    && start
                        .operators
                        .get(*name)
                        .is_some_and(|op| op.current_room.is_empty() || op.is_resting())
                    && eligible(state, name, owner, &slot_opts, &empty)
            });
            if let Some(name) = preferred
                && let Some(row) = state.plan.get(&owner.room)
            {
                write_slot(
                    &mut plan,
                    &owner.room,
                    row.len(),
                    owner.index as usize,
                    name,
                );
                updated = Some(project_arrangements(data, &[&plan]));
            }
        }
        if updated.is_none() {
            break;
        }
        initial = updated;
    }
    plan
}

/// Ordered closure of group and cover conflicts. A later registration newly
/// connected during a scan is visited immediately. Earlier registrations are
/// reached on the following pass. This ordering affects room reads.
pub fn replacement_dependency_names(
    data: &Data,
    seeds: impl IntoIterator<Item = impl AsRef<str>>,
) -> Set {
    let mut names: Set = seeds.into_iter().map(|n| n.as_ref().to_owned()).collect();
    if names.is_empty() {
        return names;
    }
    let mut groups: HashMap<&str, Vec<&str>, rustc_hash::FxBuildHasher> = HashMap::default();
    let empty = Set::default();
    let mut rows = Vec::with_capacity(data.operators.len());
    for op in data.operators.values() {
        if op.multi_group() {
            for b in &op.group_bindings {
                if !b.group.is_empty() {
                    groups.entry(&b.group).or_default().push(&op.name)
                }
            }
        } else if !op.group.is_empty() {
            groups.entry(&op.group).or_default().push(&op.name)
        }
        rows.push((op, replacements(data, op, &empty), false));
    }
    loop {
        let count = names.len();
        for (op, covers, done) in &mut rows {
            if *done {
                continue;
            }
            let peers = groups.get(op.group.as_str()).map_or(&[][..], Vec::as_slice);
            if names.contains(&op.name)
                || covers.iter().any(|n| names.contains(n))
                || peers.iter().any(|n| names.contains(*n))
            {
                *done = true;
                for name in std::iter::once(op.name.as_str())
                    .chain(covers.iter().map(String::as_str).filter(|n| *n != "Free"))
                    .chain(peers.iter().copied())
                {
                    if !name.is_empty() && !names.contains(name) {
                        names.insert(name.into());
                    }
                }
            }
        }
        if names.len() == count {
            return names;
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct Reservations {
    pub reserved_names: Set,
    pub reserved_slots: Set,
}

pub fn replacement_reservations(
    data: &Data,
    tasks: &[Task],
    own_recovery: &[String],
) -> Reservations {
    reservations(data, tasks, own_recovery, false, None)
}

pub(super) fn reservations(
    data: &Data,
    tasks: &[Task],
    own_recovery: &[String],
    ignore_forced: bool,
    own_forced_slot: Option<&str>,
) -> Reservations {
    let retained =
        retained_task_reservations(data, tasks, None, &Set::default(), Some(own_recovery));
    let mut names = retained.names;
    let mut slots = retained.slots;
    names.extend(data.busy_resting_names.iter().cloned());
    names.extend(data.reserved_product_replacements.iter().cloned());
    slots.extend(data.reserved_product_beds.keys().cloned());
    if !ignore_forced && !data.backup_group_tasks.is_empty() {
        let (forced_names, forced_slots) = forced_group_covers(data, own_forced_slot);
        names.extend(forced_names);
        slots.extend(forced_slots);
    }
    for task in tasks {
        for (pos, name) in &task.details.group_shift_expected {
            slots.insert(pos.clone());
            names.insert(name.clone());
        }
        let same = !own_recovery.is_empty()
            && task.details.urgent_recovery_request_names.len() == own_recovery.len()
            && task
                .details
                .urgent_recovery_request_names
                .iter()
                .all(|n| own_recovery.contains(n));
        if !same {
            names.extend(task.details.urgent_recovery_reserved_names.iter().cloned());
            slots.extend(task.details.urgent_recovery_reserved_slots.iter().cloned());
        }
        if task.product_shift_locked {
            names.extend(task.details.product_lock_names.iter().cloned());
            slots.extend(task.details.product_lock_slots.iter().cloned());
        }
        if task.backup_shift_active || !task.details.dorm_recovery_restore.is_empty() {
            names.extend(task.details.dorm_recovery_restore.iter().cloned());
            for (room, row) in &task.plan {
                for (i, name) in row.iter().enumerate().filter(|(_, n)| *n != "Current") {
                    slots.insert(alpha_position(room, i));
                    if data.operators.contains_key(name) {
                        names.insert(name.clone());
                    }
                }
            }
        }
        if task.backup_shift_active {
            for position in &task.details.backup_explicit_slots {
                slots.insert(position.clone());
                if let Some((room, index)) = position.split_once('\0')
                    && let Ok(index) = index.parse::<usize>()
                    && let Some(name) = slot(&task.plan, room, index)
                    && data.operators.contains_key(name)
                {
                    names.insert(name.into());
                }
            }
        }
    }
    Reservations {
        reserved_names: names,
        reserved_slots: slots,
    }
}

pub fn coordination_request_fulfilled(data: &Data, names: &[String]) -> bool {
    let mut seen = Set::default();
    let mut any = false;
    for name in names {
        let Some(op) = data.operators.get(name) else {
            continue;
        };
        let members = if op.group.is_empty() {
            vec![name.clone()]
        } else {
            data.shift_group_members(&op.group)
        };
        for member in members {
            let Some(worker) = data.operators.get(&member) else {
                continue;
            };
            if !op.group.is_empty() && worker.multi_group() && worker.shift_group != op.group {
                continue;
            }
            if !seen.insert(member)
                || !worker.is_high()
                || worker.room.starts_with("dorm")
                || worker.workaholic
                || op.group.is_empty() && !(worker.has_normal_shift() || worker.independent_rest())
            {
                continue;
            }
            any = true;
            if !(worker.is_resting()
                || data.is_standby(&worker.name)
                || worker.current_room.is_empty() && has_observed_full_mood(Some(worker)))
            {
                return false;
            }
        }
    }
    any
}

pub fn recall_mood_admissible(
    data: &Data,
    recalled: &Set,
    candidates: &[String],
    initiators: Option<&[String]>,
) -> bool {
    let requested = initiators.unwrap_or(candidates);
    let anchor = |op: &Op| {
        data.is_group_shift_anchor(op)
            || op.independent_rest()
                && (initiators.is_some() || candidates.len() == 1)
                && requested.contains(&op.name)
                && op.is_high()
                && !op.workaholic
                && !data.can_standby(op)
    };
    let mut members: Set = requested.iter().cloned().collect();
    let mut groups = Set::default();
    for name in requested {
        if let Some(op) = data.operators.get(name)
            && !op.group.is_empty()
            && data.is_group_shift_anchor(op)
            && groups.insert(op.group.clone())
        {
            members.extend(data.shift_group_members(&op.group));
        }
    }
    let reached = members
        .iter()
        .filter_map(|n| data.operators.get(n))
        .any(|op| {
            anchor(op)
                && (op.group.is_empty() || groups.contains(&op.group))
                && !op.current_room.is_empty()
                && !op.is_resting()
                && dorm_candidate_mood(data, &op.name)
                    .is_some_and(|m| m <= rescue_mood_threshold(op, &data.policy))
        });
    reached
        && recalled.iter().all(|name| {
            data.operators
                .get(name)
                .is_some_and(|op| !anchor(op) || dorm_candidate_mood(data, name).is_some())
        })
}

pub fn recall_can_sustain(
    original: &Data,
    admitted: &Data,
    recalled: &Set,
    candidates: &[String],
    options: &RestingOptions,
) -> bool {
    if !recalled.is_empty()
        && (urgent_recall_blocked(
            original,
            candidates,
            &options.urgent_recovery_pending_supporters,
        ) || recalled
            .iter()
            .any(|n| original.urgent_recovery_supporters.contains_key(n)))
    {
        return false;
    }
    let mut checked = Set::default();
    for name in recalled {
        let Some(op) = original.operators.get(name).filter(|o| o.is_resting()) else {
            continue;
        };
        if op.rest_in_full && !recovery_ready(original, Some(op), &options.priority_scheduling) {
            return false;
        }
        if !op.group.is_empty() && checked.insert(op.group.clone()) {
            let deadline = if original.pending_group_transitions.is_empty() {
                preview_group_recovery_deadline(original, &op.group)
            } else {
                preview_group_recovery_deadline(&project_arrangements(original, &[]), &op.group)
            };
            for member in &deadline.required_names {
                let Some(worker) = original.operators.get(member) else {
                    return false;
                };
                if (!options.urgent_exhaust || worker.rest_in_full)
                    && !recovery_ready(original, Some(worker), &options.priority_scheduling)
                {
                    return false;
                }
            }
        }
    }
    if options.urgent_exhaust {
        return true;
    }
    if !recall_mood_admissible(
        original,
        recalled,
        candidates,
        options.request_names.as_deref(),
    ) {
        return false;
    }
    let (Some(w), Some(host)) = (options.world, options.host) else {
        return false;
    };
    let mut forecast = ProjectedRates::new(w, host, admitted);
    sustainable(original, admitted, recalled, candidates, |state| {
        forecast.rates(state)
    })
}

/// Fixed post-arrangement staffing, with all actors and physical beds included.
/// Only time and mood change between forecast steps.
struct ProjectedRates<'a> {
    world: World,
    host: &'a Host,
}

impl<'a> ProjectedRates<'a> {
    fn new(w: &World, host: &'a Host, data: &Data) -> Self {
        let mut world = w.clone_for_projection();
        world.occupants.clear();
        world.beds.clear();
        world.morale.clear();
        let beds: Set = data
            .all_dorms()
            .map(|bed| format!("{}_{}", bed.position.0, bed.position.1))
            .collect();
        for op in data.operators.values() {
            if op.current_room.is_empty() {
                continue;
            }
            let key = format!("{}_{}", op.current_room, op.current_index);
            let target = if beds.contains(&key) {
                &mut world.beds
            } else {
                &mut world.occupants
            };
            target.insert(key, op.name.clone());
        }
        Self { world, host }
    }
    fn rates(&mut self, data: &Data) -> crate::Rates {
        self.world.time = hours(data.now_micros);
        for op in data.operators.values() {
            if let Some(m) = self.world.morale.get_mut(&op.name) {
                *m = op.mood;
            } else {
                self.world.morale.insert(op.name.clone(), op.mood);
            }
        }
        self.host.forecast_rates(&self.world)
    }
}

/// Count every connected high-priority resident, including residents sharing
/// beds. Recompute rates at each mood boundary even for actors outside the
/// dependency graph, since their skills can affect everyone.
fn sustainable(
    original: &Data,
    admitted: &Data,
    recalled: &Set,
    candidates: &[String],
    mut forecast: impl FnMut(&Data) -> crate::Rates,
) -> bool {
    let mut connected = replacement_dependency_names(original, candidates.iter().chain(recalled));
    for bed in admitted.all_dorms() {
        if !bed.name.is_empty() && admitted.operators.get(&bed.name).is_some_and(Op::is_high) {
            connected.insert(bed.name.clone());
        }
    }
    let connected = replacement_dependency_names(original, connected);
    let mut shadow = project_arrangements(admitted, &[]);
    let mut actors = Vec::new();
    let mut waiting = Vec::new();
    for (i, op) in shadow.operators.values_mut().enumerate() {
        let mood = original
            .operators
            .get(&op.name)
            .and_then(|_| dorm_candidate_mood(original, &op.name));
        if !op.current_room.is_empty() {
            if mood.is_none() {
                return false;
            }
            actors.push(i);
        }
        if connected.contains(&op.name)
            && op.is_high()
            && op.is_resting()
            && !op.workaholic
            && !op.room.starts_with("dorm")
        {
            waiting.push(i);
        }
        op.mood = mood.unwrap_or(op.mood);
        op.time_stamp_micros = Some(shadow.now_micros);
        op.depletion_rate = 0.;
    }
    if waiting.is_empty() {
        return false;
    }
    let mut velocities = Vec::with_capacity(actors.len());
    for _ in 0..=actors.len() * 16 {
        if waiting.iter().all(|&i| {
            let op = &shadow.operators[i];
            op.mood >= op.upper_limit - 1e-8
        }) {
            return true;
        }
        let rates = forecast(&shadow);
        velocities.clear();
        let mut delta = f64::INFINITY;
        for &i in &actors {
            let op = &shadow.operators[i];
            let resting = op.is_resting();
            let table = if resting {
                &rates.recovery
            } else {
                &rates.work
            };
            let Some(&rate) = table.get(&op.name) else {
                return false;
            };
            if !rate.is_finite() || resting && rate < 0. {
                return false;
            }
            if connected.contains(&op.name)
                && !resting
                && !op.workaholic
                && op.mood <= op.lower_limit + 1e-8
            {
                return false;
            }
            let v = if resting { rate } else { -rate };
            velocities.push(v);
            if v == 0. {
                continue;
            }
            for boundary in [
                0.,
                4.,
                8.,
                12.,
                16.,
                18.,
                20.,
                24.,
                op.lower_limit,
                op.upper_limit,
            ] {
                if (v > 0. && boundary > op.mood + 1e-8) || (v < 0. && boundary < op.mood - 1e-8) {
                    delta = delta.min((boundary - op.mood) / v);
                }
            }
        }
        if !delta.is_finite() || delta <= 0. {
            return false;
        }
        shadow.now_micros = shadow.now_micros.saturating_add(micros(delta));
        for (&i, &velocity) in actors.iter().zip(&velocities) {
            let op = &mut shadow.operators[i];
            op.mood = (op.mood + velocity * delta).clamp(0., 24.);
            op.time_stamp_micros = Some(shadow.now_micros);
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::super::tests::worker;
    use super::*;
    use crate::{Rates, mower::data::Dorm};

    fn arrangement(mood: f64) -> (Data, Data, Set, Vec<String>) {
        let mut data = Data {
            alpha: true,
            ..Default::default()
        };
        data.policy.alpha = true;
        data.policy.rescue_threshold = 0.5;
        data.plan
            .insert("work".into(), vec!["A".into(), "B".into()]);
        data.plan.insert("dorm1".into(), vec!["Free".into(); 2]);
        data.dorms = vec![Dorm::new("dorm1", 0), Dorm::new("dorm1", 1)];
        data.dorms[0].name = "A".into();
        data.dorms[0].time_micros = Some(micros(24. - mood));
        let mut a = worker("A", "work", 0, "", &["X"], mood);
        a.set_position("dorm1", 0);
        let b = worker("B", "work", 1, "", &["X"], 0.);
        let mut x = worker("X", "", -1, "", &[], 24.);
        x.set_position("work", 0);
        for op in [a, b, x] {
            data.sync_operator_registration(op);
        }
        let plan: Plan = [
            ("work".into(), vec!["A".into(), "X".into()]),
            ("dorm1".into(), vec!["Free".into(), "B".into()]),
        ]
        .into_iter()
        .collect();
        let admitted = project_arrangements(&data, &[&plan]);
        (
            data,
            admitted,
            ["A".to_owned()].into_iter().collect(),
            vec!["B".into()],
        )
    }

    fn fixed(data: &Data) -> Rates {
        Rates {
            work: data.operators.keys().map(|n| (n.clone(), 1.)).collect(),
            recovery: data.operators.keys().map(|n| (n.clone(), 4.)).collect(),
        }
    }

    #[test]
    fn forecast_rejects_missing_readings_and_checks_the_entire_recovery_cycle() {
        for (mood, expected) in [(4., false), (20., true)] {
            let (data, admitted, recalled, candidates) = arrangement(mood);
            assert!(recall_mood_admissible(&data, &recalled, &candidates, None));
            assert_eq!(
                sustainable(&data, &admitted, &recalled, &candidates, fixed),
                expected
            );
            assert!(!sustainable(
                &data,
                &admitted,
                &recalled,
                &candidates,
                |d| {
                    let mut rates = fixed(d);
                    rates.work.shift_remove("A");
                    rates
                }
            ));
            assert!(sustainable(&data, &admitted, &recalled, &candidates, |d| {
                let mut rates = fixed(d);
                rates.work["A"] = 0.;
                rates
            }));
            assert_eq!(data.operators["A"].mood, mood);
            assert_eq!(admitted.operators["B"].mood, 0.);
        }
    }

    #[test]
    fn unrelated_global_skill_ending_at_zero_changes_the_forecast() {
        let (mut data, mut admitted, recalled, candidates) = arrangement(10.);
        let mut provider = worker("K", "central", 0, "", &[], 1.);
        provider.workaholic = true;
        for state in [&mut data, &mut admitted] {
            state.plan.insert("central".into(), vec!["K".into()]);
            state.sync_operator_registration(provider.clone());
        }
        assert!(sustainable(&data, &admitted, &recalled, &candidates, fixed));
        let mut seen_zero = false;
        assert!(!sustainable(
            &data,
            &admitted,
            &recalled,
            &candidates,
            |d| {
                let mut rates = fixed(d);
                if d.operators["K"].mood == 0. {
                    rates.work["A"] = 2.;
                    seen_zero = true;
                }
                rates
            }
        ));
        assert!(seen_zero);
    }

    #[test]
    fn rescue_requires_observed_moods_and_protects_explicit_full_recovery() {
        let (mut data, admitted, recalled, candidates) = arrangement(20.);
        let threshold = rescue_mood_threshold(&data.operators["B"], &data.policy);
        data.operators["B"].mood = threshold + 0.0001;
        assert!(!recall_mood_admissible(&data, &recalled, &candidates, None));
        data.operators["B"].mood = threshold;
        assert!(recall_mood_admissible(&data, &recalled, &candidates, None));
        data.operators["A"].mood_is_prediction = true;
        assert!(!recall_mood_admissible(&data, &recalled, &candidates, None));
        data.operators["A"].mood_is_prediction = false;
        let urgent = RestingOptions {
            urgent_exhaust: true,
            ..Default::default()
        };
        assert!(recall_can_sustain(
            &data,
            &admitted,
            &recalled,
            &candidates,
            &urgent
        ));
        data.operators["A"].rest_in_full = true;
        assert!(!recall_can_sustain(
            &data,
            &admitted,
            &recalled,
            &candidates,
            &urgent
        ));
    }

    #[test]
    fn shared_cover_handoff_drains_the_entire_chain_without_moving_workers_in_place() {
        let (mut data, _, _, request) = arrangement(20.);
        assert!(plan_replacement_handoff(&data, &request, &Default::default()).is_none());
        data.operators["A"].replacement.push("Y".into());
        data.sync_operator_registration(worker("Y", "", -1, "", &[], 24.));
        let plan = plan_replacement_handoff(&data, &request, &Default::default()).unwrap();
        assert_eq!(plan["work"], ["Y", "Current"]);
        assert_eq!(data.current_operator("work", 0).unwrap().name, "X");
        let shifted = project_arrangements(&data, &[&plan]);
        let restored =
            plan_preferred_replacement_restore(&shifted, &Set::default(), &Set::default());
        assert_eq!(restored["work"], ["X", "Current"]);
        let protected = ["X".to_owned()].into_iter().collect();
        assert!(
            plan_preferred_replacement_restore(&shifted, &protected, &Set::default()).is_empty()
        );
    }
}
