//! Pair every departing worker with a cover, then reserve all required beds.
//! Failed matches must leave the current dorm ledger and group state untouched.
use super::super::{
    alpha::{
        alpha_full_dorm_filler, alpha_position, alpha_resting_tier, assign_dorm_group,
        try_priority_dorm_admissions,
    },
    backup::forced_work_groups,
    data::{
        Data, Dorm, Op, arrangement_group_transitions, commit_group_shifts, covers_working_post,
        match_replacements, normalize_shared_arrangement, resting_binding_groups,
        same_group_primary_replacement, shared_replacements, working_replacement_blocked,
    },
    queue::{Kind, Task},
    rooms::project_arrangements,
};
use super::{RestingOptions, overlay, slot, write_slot};
use crate::{Map, Plan, Set};
use std::{borrow::Cow, cmp::Ordering};

pub fn get_resting_plan(
    data: &mut Data,
    names: &[String],
    existing: &mut Vec<String>,
    plan: &mut Plan,
    options: &mut RestingOptions,
) -> bool {
    if !data.alpha {
        return legacy_plan(data, names, existing, plan, options);
    }
    let mut admissions = std::mem::take(&mut options.dorm_admissions);
    let accepted = alpha_plan(
        data,
        names,
        existing,
        plan,
        None,
        &mut AdmissionContext {
            options,
            tasks: &options.tasks,
            admissions: &mut admissions,
            fixed: None,
        },
    );
    options.dorm_admissions = admissions;
    accepted
}

fn ordered_agents<'a>(
    data: &Data,
    names: &'a [String],
    options: &RestingOptions,
) -> Option<Cow<'a, [String]>> {
    if !names.iter().all(|n| data.operators.contains_key(n)) {
        return None;
    }
    if names.len() < 2 {
        return Some(Cow::Borrowed(names));
    }
    let special = |op: &Op| matches!(op.current_room.as_str(), "factory" | "train");
    let gap = |op: &Op| op.current_mood(data.now_micros) - op.lower_limit;
    let compare = |a: &String, b: &String| {
        let x = &data.operators[a];
        let y = &data.operators[b];
        let dx = x.room.starts_with("dorm");
        let dy = y.room.starts_with("dorm");
        if dx && dy && !data.alpha {
            return Ordering::Equal;
        }
        dx.cmp(&dy)
            .then_with(|| {
                options
                    .fia_targets
                    .contains(b)
                    .cmp(&options.fia_targets.contains(a))
            })
            .then_with(|| special(x).cmp(&special(y)))
            .then_with(|| gap(x).partial_cmp(&gap(y)).unwrap_or(Ordering::Equal))
    };
    if names.is_sorted_by(|a, b| compare(a, b) != Ordering::Greater) {
        return Some(Cow::Borrowed(names));
    }
    let mut agents = names.to_vec();
    agents.sort_by(compare);
    Some(Cow::Owned(agents))
}

fn legacy_plan(
    data: &mut Data,
    names: &[String],
    existing: &mut Vec<String>,
    plan: &mut Plan,
    options: &RestingOptions,
) -> bool {
    let Some(agents) = ordered_agents(data, names, options) else {
        return false;
    };
    let mut replacements = Vec::new();
    let mut next = Plan::default();
    let mut resting = Vec::new();
    for name in agents.iter() {
        let op = &data.operators[name];
        let Some(row) = data.plan.get(&op.room) else {
            return false;
        };
        if op.index < 0 || data.get_dorm_by_name(name).is_some() {
            return false;
        }
        let Some(candidate) = data
            .replacement_candidates(op)
            .into_iter()
            .find(|candidate| {
                let Some(target) = data.operators.get(candidate) else {
                    return false;
                };
                (target.current_room.is_empty() || target.is_resting())
                    && !data.excluded_candidates.contains(candidate)
                    && !options.mastery_busy.contains(candidate)
                    && !existing.contains(candidate)
                    && !replacements.contains(candidate)
                    && !options
                        .dorm_replacements
                        .as_ref()
                        .is_some_and(|set| set.contains(candidate))
                    && (op.room.starts_with("dorm") || target.current_room != op.room)
            })
        else {
            return false;
        };
        if !data.adjust_for_run_orders
            && plan.contains_key(&op.room)
            && !slot(plan, &op.room, op.index).is_some_and(|n| n == "Current" || n == candidate)
        {
            return false;
        }
        write_slot(
            &mut next,
            &op.room,
            row.len(),
            op.index as usize,
            &candidate,
        );
        replacements.push(candidate);
        if !op.workaholic && !op.room.starts_with("dorm") {
            resting.push(name.clone());
        }
    }
    // A selected replacement leaving its bed makes that bed available during
    // this arrangement, provided an earlier destination does not override it.
    let departing = (!data.adjust_for_run_orders).then(|| {
        let mut leaving = Set::default();
        for (room, row) in plan.iter().chain(next.iter()) {
            for index in 0..row.len() {
                let Some(name) = slot(plan, room, index)
                    .filter(|n| !n.is_empty() && *n != "Current")
                    .or_else(|| slot(&next, room, index))
                else {
                    continue;
                };
                if existing.iter().chain(&replacements).any(|n| n == name)
                    && data.operators.get(name).is_some_and(|op| {
                        op.current_room != *room || op.current_index != index as i32
                    })
                {
                    leaving.insert(name.into());
                }
            }
        }
        leaving
    });
    if assign_dorm_group(
        data,
        &resting,
        None,
        departing.as_ref(),
        &Plan::default(),
        &Set::default(),
    )
    .is_none()
    {
        return false;
    }
    existing.extend(replacements);
    merge_plan(data, plan, next, false);
    true
}

fn merge_plan(data: &Data, plan: &mut Plan, next: Plan, shared: bool) {
    if plan.is_empty() {
        *plan = next;
        return;
    }
    for (room, row) in next {
        if let Some(target) = plan.get_mut(&room) {
            for (index, (dest, name)) in target.iter_mut().zip(row).enumerate() {
                if name != "Current"
                    && (dest == "Current"
                        || shared
                            && slot(&data.plan, &room, index)
                                .and_then(|n| data.operators.get(n))
                                .is_some_and(Op::multi_group))
                {
                    *dest = name;
                }
            }
        } else {
            plan.insert(room, row);
        }
    }
}

pub(super) struct AdmissionContext<'a, 'b> {
    pub options: &'a RestingOptions<'b>,
    pub tasks: &'a [Task],
    pub admissions: &'a mut Map<String>,
    pub fixed: Option<&'a FixedPosts>,
}

struct Admission {
    next: Plan,
    matched: Vec<String>,
    beds: Vec<Dorm>,
    superseded: Set,
}

/// The indexed and augmenting matchers differ only in how they locate
/// a cover. Both read the same current position, mood and reservations.
fn cover_available(
    data: &Data,
    owner: &Op,
    target: &Op,
    name: &str,
    member: bool,
    options: &RestingOptions,
) -> bool {
    if data.excluded_candidates.contains(name)
        || options.reserved_names.contains(name)
        || data.reserved_product_replacements.contains(name)
        || options.mastery_busy.contains(name)
    {
        return false;
    }
    let in_slot = target.current_room == owner.room && target.current_index == owner.index;
    let departing =
        member && target.current_room == target.room && target.current_index == target.index;
    let dorm = owner.room.starts_with("dorm");
    (target.current_room.is_empty() || target.is_resting() || in_slot || departing)
        && (dorm || in_slot || !data.replacement_exhausted(name, Some(owner)))
        && (in_slot
            || departing
            || !options
                .dorm_replacements
                .as_ref()
                .is_some_and(|s| s.contains(name)))
        && (dorm || target.current_room != owner.room || member || in_slot)
}

/// One distinct low-priority cover per primary work post. The mask is
/// indexed by registration order, so it also identifies exactly which
/// residents would leave a bed. Large or ambiguous rosters retain the
/// general matching path. Only the fixed, revision-keyed roster builds this.
#[derive(Debug)]
pub(super) struct FixedPosts {
    posts: Vec<(usize, usize)>,
    covers: u128,
}

impl FixedPosts {
    pub(super) fn compile(data: &Data, names: &[String]) -> Option<Self> {
        if names.is_empty()
            || data.operators.contains_key("Current")
            || data.dorms.iter().any(|b| !b.position.0.starts_with("dorm"))
        {
            return None;
        }
        let mut posts = Vec::with_capacity(names.len());
        let mut covers = 0u128;
        for name in names {
            let (owner, _, op) = data.operators.get_full(name)?;
            let [target] = op.replacement.as_slice() else {
                return None;
            };
            let (cover, _, replacement) = data.operators.get_full(target)?;
            if !data.is_group_shift_anchor(op)
                || op.multi_group()
                || op.room.is_empty()
                || !op.shift_group.is_empty()
                || replacement.is_high()
                || op.name != *name
                || replacement.name != *target
                || matches!(target.as_str(), "" | "Current" | "Free")
                || slot(&data.plan, &op.room, op.index) != Some(name.as_str())
                || cover >= u128::BITS as usize
                || covers & (1 << cover) != 0
            {
                return None;
            }
            covers |= 1 << cover;
            posts.push((owner, cover));
        }
        Some(Self { posts, covers })
    }

    /// With no preceding moves or queued dorm claims, this group has one
    /// possible assignment and all its workers require the same checks.
    /// Defer sorting and creating owned room rows until capacity is feasible.
    fn choose(
        &self,
        data: &Data,
        names: &[String],
        transitions: &Map<bool>,
        options: &RestingOptions,
    ) -> Option<Admission> {
        let mut leaving = false;
        for &(owner, cover) in &self.posts {
            let op = &data.operators[owner];
            let target = &data.operators[cover];
            if !cover_available(data, op, target, &target.name, false, options) {
                return None;
            }
            leaving |= target.is_resting();
        }
        if !can_fit(data, names, &options.reserved_slots, |bed| {
            leaving
                && data
                    .operators
                    .get_index_of(&bed.name)
                    .is_some_and(|i| i < u128::BITS as usize && self.covers & (1 << i) != 0)
        }) {
            return None;
        }
        let agents = ordered_agents(data, names, options)?;
        let mut next = Plan::default();
        for name in agents.iter() {
            let op = &data.operators[name];
            write_slot(
                &mut next,
                &op.room,
                data.plan[&op.room].len(),
                op.index as usize,
                &op.replacement[0],
            );
        }
        let beds = select_beds(
            data,
            &agents,
            &next,
            &options.reserved_slots,
            transitions,
            true,
        )?;
        let matched = agents
            .iter()
            .map(|name| data.operators[name].replacement[0].clone())
            .collect();
        Some(Admission {
            next,
            matched,
            beds,
            superseded: Set::default(),
        })
    }
}

pub(super) fn alpha_plan(
    data: &mut Data,
    names: &[String],
    existing: &mut Vec<String>,
    plan: &mut Plan,
    request_group: Option<&str>,
    context: &mut AdmissionContext,
) -> bool {
    let options = context.options;
    if names.iter().any(|name| {
        data.reserved_product_replacements.contains(name) || options.reserved_names.contains(name)
    }) {
        return false;
    }
    // A fresh ordinary request includes the complete departing group.
    // Nobody at their own post, resting or idle covers an unrelated post.
    // Explicit shift-group followers also require a destination check.
    let own_posts = request_group.is_some()
        && plan.is_empty()
        && names.iter().all(|n| {
            data.operators.get(n).is_some_and(|op| {
                op.shift_group.is_empty()
                    && (op.current_room.is_empty()
                        || op.is_resting()
                        || op.current_room == op.room && op.current_index == op.index)
            })
        });
    if !own_posts && working_replacement_blocked(data, &names.iter().cloned().collect(), plan) {
        return false;
    }
    let mut transitions = if plan.is_empty() {
        Map::default()
    } else {
        arrangement_group_transitions(data, plan)
    };
    let forced = forced_work_groups(data);
    for name in names {
        let Some(op) = data.operators.get(name) else {
            return false;
        };
        if !data.reserved_product_beds.is_empty() || !options.reserved_slots.is_empty() {
            let pos = alpha_position(&op.room, op.index);
            if data.reserved_product_beds.contains_key(&pos)
                || options.reserved_slots.contains(&pos)
            {
                return false;
            }
        }
        if op.group.is_empty() || !data.is_group_shift_anchor(op) {
            continue;
        }
        if let Some(group) = request_group {
            if group != op.group {
                continue;
            }
        } else if let Some(requests) = &options.request_names {
            if !requests.iter().any(|n| {
                data.operators
                    .get(n)
                    .is_some_and(|o| o.group == op.group && data.is_group_shift_anchor(o))
            }) {
                continue;
            }
        } else if !op.shift_group.is_empty()
            && names.iter().any(|n| {
                data.operators.get(n).is_some_and(|owner| {
                    owner.group != op.shift_group && covers_working_post(data, owner, &op.name)
                })
            })
        {
            continue;
        }
        if forced.contains(&op.group) {
            return false;
        }
        if let Some(value) = transitions.get_mut(&op.group) {
            *value = true;
        } else {
            transitions.insert(op.group.clone(), true);
        }
    }
    let shared = data.has_multi_group();
    // Binding changes can clear full-rest requests. Apply them to a temporary
    // copy and commit only the beds and explicit work destinations below.
    let mut temporary;
    let projected = if shared
        && data.operators.values().any(|o| {
            o.multi_group()
                && o.group_bindings
                    .iter()
                    .any(|b| transitions.contains_key(&b.group))
        }) {
        temporary = data.clone();
        commit_group_shifts(&mut temporary, &transitions);
        &temporary
    } else {
        &*data
    };
    let Some(admission) = choose_admission(
        projected,
        names,
        existing,
        plan,
        &transitions,
        shared,
        own_posts,
        context,
    ) else {
        return false;
    };
    for bed in admission.beds {
        if let Some(real) = data.dorms.iter_mut().find(|b| b.position == bed.position) {
            context.admissions.insert(
                alpha_position(&bed.position.0, bed.position.1),
                bed.name.clone(),
            );
            real.name = bed.name;
            real.time_micros = bed.time_micros;
        }
    }
    if !admission.superseded.is_empty() {
        let mut seen = Set::default();
        existing.retain(|n| !admission.superseded.contains(n) && seen.insert(n.clone()));
    }
    // Both the augmented matching and the fixed mask guarantee unique covers.
    if existing.is_empty() {
        *existing = admission.matched;
    } else {
        for cover in admission.matched {
            if !existing.contains(&cover) {
                existing.push(cover)
            }
        }
    }
    merge_plan(data, plan, admission.next, shared);
    true
}

#[expect(
    clippy::too_many_arguments,
    reason = "The current plan, proposed workers and existing residents have independent lifetimes"
)]
fn choose_admission(
    data: &Data,
    names: &[String],
    existing: &[String],
    plan: &Plan,
    transitions: &Map<bool>,
    shared: bool,
    own_posts: bool,
    context: &AdmissionContext,
) -> Option<Admission> {
    let options = context.options;
    if let Some(fixed) = context.fixed
        && own_posts
        && !shared
        && existing.is_empty()
        && context.admissions.is_empty()
        && fixed
            .posts
            .iter()
            .all(|&(i, _)| !data.operators[i].is_resting())
        && !context.tasks.iter().any(|t| {
            (t.kind == Kind::ShiftOff || t.retains_execution())
                && t.plan.keys().any(|room| room.starts_with("dorm"))
        })
    {
        return fixed.choose(data, names, transitions, options);
    }
    let agents = ordered_agents(data, names, options)?;
    let already_resting: Set = agents
        .iter()
        .filter(|n| {
            let op = &data.operators[*n];
            !op.multi_group() && op.is_resting() && data.get_dorm_by_name(n).is_some()
        })
        .cloned()
        .collect();
    let mut superseded = Set::default();
    if shared {
        for op in data.operators.values().filter(|op| op.multi_group()) {
            if let Some(previous) = slot(plan, &op.room, op.index).filter(|p| !p.is_empty())
                && op
                    .group_bindings
                    .iter()
                    .any(|b| transitions.contains_key(&b.group))
                && !shared_replacements(op, &resting_binding_groups(data, op, transitions))
                    .iter()
                    .any(|n| n == previous)
            {
                superseded.insert(previous.into());
            }
        }
    }
    // A fixed group with exactly one configured cover per work post
    // has at most one complete assignment. Apply the same eligibility
    // predicate without constructing one candidate list per worker.
    let single = !shared
        && agents.iter().all(|name| {
            let op = &data.operators[name];
            !op.room.starts_with("dorm") && op.replacement.len() == 1
        });
    let mut first = Map::default();
    let mut choices = Plan::default();
    let mut next = Plan::default();
    let mut working = Vec::with_capacity(agents.len());
    for name in agents.iter() {
        let op = &data.operators[name];
        let row = data.plan.get(&op.room)?;
        let index = usize::try_from(op.index).ok()?;
        let dorm = op.room.starts_with("dorm");
        if !op.workaholic && !dorm && !working.contains(&name) {
            working.push(name);
        }
        if already_resting.contains(name) {
            continue;
        }
        let binding_groups = if op.multi_group() {
            resting_binding_groups(data, op, transitions)
        } else {
            vec![]
        };
        let mut adjusted;
        let candidates = if op.multi_group() {
            adjusted = op.clone();
            adjusted.replacement = shared_replacements(op, &binding_groups);
            &adjusted
        } else {
            op
        };
        if dorm && !op.group.is_empty() && candidates.replacement.iter().any(|n| n == "Free") {
            let resident = if op.multi_group() {
                data.dorms
                    .iter()
                    .find(|bed| bed.position.0 == op.room && bed.position.1 == index)
                    .map(|bed| bed.name.as_str())
                    .filter(|n| !n.is_empty() && *n != op.name)
            } else {
                None
            };
            write_slot(
                &mut next,
                &op.room,
                row.len(),
                index,
                resident.unwrap_or("Free"),
            );
            continue;
        }
        let prior = slot(plan, &op.room, index);
        let eligible = |n: &String| {
            let Some(target) = data.operators.get(n) else {
                return false;
            };
            if already_resting.contains(n)
                || existing.contains(n) && !superseded.contains(n) && prior != Some(n.as_str())
            {
                return false;
            }
            let member = target.is_high()
                && agents.contains(n)
                && if op.multi_group() {
                    binding_groups
                        .iter()
                        .any(|g| same_group_primary_replacement(data, op, n, g))
                } else {
                    same_group_primary_replacement(data, op, n, &op.group)
                };
            cover_available(data, candidates, target, n, member, options)
        };
        if single {
            let cover = &op.replacement[0];
            if cover == "Free"
                || !eligible(cover)
                || first.iter().any(|(owner, n)| owner != name && n == cover)
            {
                return None;
            }
            first.insert(name.clone(), cover.clone());
            continue;
        }
        let mut covers = data.replacement_candidates(candidates);
        covers.retain(eligible);
        if covers.is_empty() {
            return None;
        }
        choices.insert(name.clone(), covers);
    }
    // A distinct first choice for every worker is already the complete
    // matching in registration order. Conflicts still need augmentation.
    for (name, covers) in &choices {
        if first.values().any(|cover| cover == &covers[0]) {
            first = match_replacements(&choices, false, &Set::default())?;
            break;
        }
        first.insert(name.clone(), covers[0].clone());
    }
    let mut queued = queued_admissions(data, context.tasks);
    let mut reserved_slots = options.reserved_slots.clone();
    reserved_slots.extend(queued.keys().cloned());
    for (key, value) in context.admissions.iter() {
        queued.insert(key.clone(), value.clone());
    }
    let normalize = shared || !own_posts && transitions.values().any(|&v| v);
    for retry in [false, true] {
        if retry {
            if !choices.values().flatten().any(|n| working.contains(&n)) {
                break;
            }
            let preferred = working.iter().copied().cloned().collect();
            let alternate = match_replacements(&choices, false, &preferred)?;
            if alternate == first {
                break;
            }
            first = alternate;
        }
        let mut attempt = next.clone();
        for (name, cover) in &first {
            let op = &data.operators[name];
            write_slot(
                &mut attempt,
                &op.room,
                data.plan[&op.room].len(),
                op.index as usize,
                cover,
            );
        }
        let mut combined = if plan.is_empty() && !normalize {
            Cow::Borrowed(&attempt)
        } else {
            let mut combined = plan.clone();
            overlay(&mut combined, &attempt);
            if normalize
                && !normalize_shared_arrangement(data, &mut combined, transitions, &Set::default())
            {
                return None;
            }
            if shared {
                attempt.extend(combined.clone());
            }
            Cow::Owned(combined)
        };
        let needs_bed = |n: &String| {
            !queued.values().any(|v| v == n)
                && data.get_dorm_by_name(n).is_none()
                && !attempt.values().any(|r| r.contains(n))
        };
        let resting: Cow<'_, [String]> =
            if working.len() == agents.len() && agents.iter().all(needs_bed) {
                Cow::Borrowed(&agents)
            } else {
                Cow::Owned(
                    working
                        .iter()
                        .copied()
                        .filter(|n| needs_bed(n))
                        .cloned()
                        .collect(),
                )
            };
        let beds = if resting.is_empty() {
            Some(Vec::new())
        } else {
            for (pos, name) in &queued {
                let (room, idx) = pos.split_once('\0')?;
                let index = idx.parse::<usize>().ok()?;
                if matches!(
                    slot(&combined, room, index),
                    None | Some("Current" | "Free")
                ) {
                    write_slot(
                        combined.to_mut(),
                        room,
                        data.plan.get(room)?.len(),
                        index,
                        name,
                    );
                }
            }
            if !shared
                && !can_fit(data, &resting, &reserved_slots, |bed| {
                    slot(&combined, &bed.position.0, bed.position.1)
                        .is_some_and(|n| !n.is_empty() && n != "Current" && n != bed.name)
                        || combined.values().any(|r| r.contains(&bed.name))
                })
            {
                continue;
            }
            select_beds(
                data,
                &resting,
                &combined,
                &reserved_slots,
                transitions,
                !shared && queued.is_empty(),
            )
        };
        if let Some(beds) = beds {
            return Some(Admission {
                next: attempt,
                matched: first.into_values().collect(),
                beds,
                superseded,
            });
        }
    }
    None
}

fn select_beds(
    data: &Data,
    resting: &[String],
    plan: &Plan,
    reserved_slots: &Set,
    transitions: &Map<bool>,
    priority: bool,
) -> Option<Vec<Dorm>> {
    if priority
        && let Some(beds) = try_priority_dorm_admissions(data, resting, plan, reserved_slots)
    {
        return Some(beds);
    }
    let active: Set = transitions
        .iter()
        .filter(|(_, v)| **v)
        .map(|(group, _)| group.clone())
        .collect();
    let mut projected = project_arrangements(data, &[plan]);
    let assigned = assign_dorm_group(
        &mut projected,
        resting,
        (!active.is_empty()).then_some(&active),
        None,
        plan,
        reserved_slots,
    );
    projected.release_projection();
    assigned
}

/// Earlier shifts win when several queued operations claim the same bed.
fn queued_admissions(data: &Data, tasks: &[Task]) -> Map<String> {
    let mut relevant: Vec<_> = tasks
        .iter()
        .filter(|t| t.kind == Kind::ShiftOff || t.retains_execution())
        .collect();
    relevant.sort_by_key(|t| t.time_micros);
    let mut result = Map::default();
    for task in relevant {
        for (room, row) in &task.plan {
            if !room.starts_with("dorm") {
                continue;
            }
            let Some(full) = data.plan.get(room) else {
                continue;
            };
            for (i, name) in row.iter().take(full.len()).enumerate() {
                if data.operators.contains_key(name) {
                    result
                        .entry(alpha_position(room, i))
                        .or_insert_with(|| name.clone());
                }
            }
        }
    }
    result
}

/// Reject an impossible admission before creating a complete projection.
/// This is an upper bound. Actual ownership is resolved by assign_dorm_group.
fn can_fit(
    data: &Data,
    resting: &[String],
    reserved: &Set,
    vacated: impl Fn(&Dorm) -> bool,
) -> bool {
    let mut required = 0;
    let mut tier = 7;
    for name in resting {
        if data.rest_mood_complete(name) || data.can_standby(&data.operators[name]) {
            continue;
        }
        let t = alpha_resting_tier(data, name);
        if t == 7 {
            return false;
        }
        required += 1;
        tier = tier.min(t);
    }
    if required == 0 {
        return true;
    }
    let possible = |bed: &&Dorm| {
        let (room, index) = &bed.position;
        if !bed.auto_free && slot(&data.plan, room, *index) != Some("Free") {
            return false;
        }
        if !reserved.is_empty() && reserved.contains(&alpha_position(room, *index)) {
            return false;
        }
        if bed.auto_free || bed.name.is_empty() {
            return true;
        }
        let name = &bed.name;
        if data
            .current_operator(room, *index)
            .is_none_or(|op| op.name != *name)
        {
            return true;
        }
        if vacated(bed) {
            return true;
        }
        if data.free_room_excluded(name) {
            return false;
        }
        let resident = alpha_resting_tier(data, name);
        resident > 3 && resident != 7 && (tier < resident || alpha_full_dorm_filler(data, name))
    };
    data.dorms.iter().filter(possible).take(required).count() == required
}
