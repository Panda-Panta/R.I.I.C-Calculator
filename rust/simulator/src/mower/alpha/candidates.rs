//! Selection from the idle roster. Keep observations and estimates distinct
//! until the last ordering step. No estimate becomes a measured observation.
use super::{
    Data, Set, compare_keys, compare_numbers,
    policy::{full_dynamic, tier_with_references},
};
use crate::mower::data::{dorm_candidate_mood, dorm_candidate_mood_for_op, has_resting_mood};
use std::{cell::OnceCell, cmp::Ordering};

#[derive(Clone, Debug, Default)]
pub struct DormCandidates {
    pub recovering: Vec<String>,
    pub full: Vec<String>,
    pub unknown: Vec<String>,
    pub estimated_recovering: Vec<String>,
    pub filling: Vec<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Source {
    Recovering,
    Full,
    Unknown,
}

#[derive(Clone, Copy)]
pub(super) struct Card<'a> {
    pub name: &'a str,
    pub tier: u8,
    mood: Option<f64>,
    limit: f64,
    full: bool,
    source: Source,
}

impl Card<'_> {
    pub(super) fn estimated(self) -> bool {
        self.source == Source::Unknown
    }
    fn gap(self) -> f64 {
        self.mood.unwrap_or(24.) - self.limit
    }
    fn estimate_order(&self, other: &Self) -> Ordering {
        self.full
            .cmp(&other.full)
            .then_with(|| compare_numbers(self.mood.unwrap_or(24.), other.mood.unwrap_or(24.)))
            .then(self.tier.cmp(&other.tier))
    }
    fn recovery_order(&self, other: &Self) -> Ordering {
        compare_keys((self.tier, self.gap()), (other.tier, other.gap()))
    }
}

/// Rebuild membership once per pass. A plan switch can change a cover list
/// without changing the number of registered operators.
struct Scan<'a> {
    data: &'a Data,
    excluded: &'a Set,
    referenced: OnceCell<rustc_hash::FxHashSet<&'a str>>,
}

impl<'a> Scan<'a> {
    fn new(data: &'a Data, excluded: &'a Set) -> Self {
        Self {
            data,
            excluded,
            referenced: OnceCell::new(),
        }
    }
    fn referenced(&self, name: &str) -> bool {
        self.referenced
            .get_or_init(|| {
                let mut names = rustc_hash::FxHashSet::default();
                for op in self
                    .data
                    .operators
                    .values()
                    .filter(|op| op.native_name != "菲亚梅塔")
                {
                    names.extend(op.replacement.iter().map(String::as_str));
                    for binding in &op.group_bindings {
                        names.extend(binding.replacement.iter().map(String::as_str));
                    }
                }
                names
            })
            .contains(name)
    }
    fn skipped(&self, name: &str) -> bool {
        self.excluded.contains(name)
            || self.data.busy_resting_names.contains(name)
            || self.data.is_free_blacklisted(name)
    }
    // Stream eligible cards directly into the consumer. An active training
    // supporter already fails the empty-room / dorm-resident requirement.
    fn registered<'s>(
        &'s self,
        residents: Option<&'s Set>,
        recovering_only: bool,
        priority_only: bool,
    ) -> impl Iterator<Item = (usize, Card<'a>)> + 's {
        let data = self.data;
        data.operators
            .values()
            .enumerate()
            .filter_map(move |(index, op)| {
                let name = op.name.as_str();
                if !op.current_room.is_empty()
                    && !(residents.is_some_and(|r| r.contains(name)) && op.is_resting())
                    || op.workaholic
                    || priority_only
                        && !data.is_resting_priority(name)
                        && !data.is_priority_replacement(name)
                    || self.skipped(name)
                    || op.is_high() && (op.resting_priority != "standby" || !data.is_standby(name))
                {
                    return None;
                }
                let mood = dorm_candidate_mood_for_op(data, op);
                let below_cap = mood.is_some_and(|m| m < op.upper_limit);
                if recovering_only && !below_cap
                    || op.rest_mood_limit
                        && mood.is_some_and(|m| {
                            m >= op.upper_limit
                                || data.alpha
                                    && op.current_room.is_empty()
                                    && op.rest_mood_release_limit == Some(op.upper_limit)
                        })
                {
                    return None;
                }
                let ordinary = !recovering_only && !op.is_high() && !op.rest_mood_limit;
                let source = if !has_resting_mood(Some(op), data.now_micros) {
                    if !ordinary
                        && !(below_cap && (!recovering_only || mood.is_some_and(|m| m < 24.)))
                    {
                        return None;
                    }
                    Source::Unknown
                } else if below_cap
                    && (op.idle_rest_check.is_none() || !data.idle_rest_checked(name))
                {
                    Source::Recovering
                } else if ordinary {
                    Source::Full
                } else {
                    return None;
                };
                let tier =
                    tier_with_references(data, name, Some(op), mood, || self.referenced(name));
                Some((
                    index,
                    Card {
                        name,
                        tier,
                        mood,
                        limit: op.upper_limit,
                        full: tier == 6 && full_dynamic(data, op, mood),
                        source,
                    },
                ))
            })
    }
    fn unregistered_moods(&self) -> impl Iterator<Item = (&'a str, Option<f64>)> + '_ {
        let data = self.data;
        data.unregistered_idle_names.iter().filter_map(move |name| {
            if data.operators.contains_key(name) || self.skipped(name) {
                return None;
            }
            let mood = if data.dorm_mood_estimates.is_empty() {
                None
            } else {
                dorm_candidate_mood(data, name)
            };
            Some((name.as_str(), mood))
        })
    }
    fn unregistered(&self) -> impl Iterator<Item = Card<'a>> + '_ {
        self.unregistered_moods().map(move |(name, mood)| {
            let tier = tier_with_references(self.data, name, None, mood, || self.referenced(name));
            Card {
                name,
                tier,
                mood,
                limit: 24.,
                full: false,
                source: Source::Unknown,
            }
        })
    }
}

pub fn alpha_dorm_candidates(
    data: &Data,
    excluded: &Set,
    current_residents: &Set,
) -> DormCandidates {
    let scan = Scan::new(data, excluded);
    let mut cards: Vec<_> = scan
        .registered(Some(current_residents), false, false)
        .map(|(_, card)| card)
        .collect();
    cards.extend(scan.unregistered());
    cards.sort_by(|a, b| {
        a.source.cmp(&b.source).then_with(|| match a.source {
            Source::Recovering => a.recovery_order(b),
            _ => a.estimate_order(b),
        })
    });
    let mut out = DormCandidates::default();
    for card in &cards {
        match card.source {
            Source::Recovering => out.recovering.push(card.name.to_owned()),
            Source::Full => out.full.push(card.name.to_owned()),
            Source::Unknown if card.mood.unwrap_or(0.) < 24. => {
                out.unknown.push(card.name.to_owned());
                if card.mood.is_some_and(|m| m < card.limit) {
                    out.estimated_recovering.push(card.name.to_owned());
                }
            }
            _ => (),
        }
    }
    cards.sort_by(Card::estimate_order);
    out.filling = cards.into_iter().map(|card| card.name.to_owned()).collect();
    out
}

/// A peer observation only records registered operators. The relative order
/// is independent of unregistered cards of equal priority.
pub fn registered_dorm_peer_indices(data: &Data, ids: &mut Vec<usize>) {
    ids.clear();
    let excluded = Set::default();
    let mut cards: Vec<_> = Scan::new(data, &excluded)
        .registered(None, false, false)
        .collect();
    cards.sort_by(|(_, a), (_, b)| {
        a.estimate_order(b)
            .then(a.source.cmp(&b.source))
            .then_with(|| {
                if a.source == Source::Recovering {
                    compare_numbers(a.gap(), b.gap())
                } else {
                    Ordering::Equal
                }
            })
    });
    ids.extend(cards.into_iter().map(|(index, _)| index));
}

#[cfg(test)]
pub fn registered_dorm_peers(data: &Data) -> Vec<String> {
    let mut ids = Vec::new();
    registered_dorm_peer_indices(data, &mut ids);
    ids.into_iter()
        .map(|i| data.operators[i].name.clone())
        .collect()
}

#[derive(Default)]
pub(super) struct FillChoices<'a> {
    pub recovering: Vec<Card<'a>>,
    pub full: Vec<Card<'a>>,
    pub unknown: bool,
}

pub(super) fn fill_choices<'a>(
    data: &'a Data,
    excluded: &'a Set,
    occupied: bool,
    priority_only: bool,
) -> FillChoices<'a> {
    let scan = Scan::new(data, excluded);
    // A single unknown card selects Free for all unfilled vacancies. Check
    // for it before ranking full registered cards or building cover lists.
    let unknown = !occupied
        && scan
            .unregistered_moods()
            .any(|(_, mood)| mood.unwrap_or(0.) < 24.);
    let mut out = FillChoices {
        unknown,
        ..Default::default()
    };
    for (_, card) in scan.registered(None, occupied || out.unknown, priority_only) {
        if card.estimated() && card.mood.unwrap_or(0.) < 24. {
            out.unknown = true;
        }
        if card.source == Source::Recovering
            || card.estimated() && card.mood.is_some_and(|m| m < card.limit && m < 24.)
        {
            if !priority_only || card.tier <= 3 {
                out.recovering.push(card)
            }
        } else if !occupied && !out.unknown {
            out.full.push(card)
        }
    }
    if !occupied && !out.unknown {
        out.full.extend(scan.unregistered());
    }
    out.recovering.sort_by(|a, b| {
        a.recovery_order(b)
            .then(a.estimated().cmp(&b.estimated()))
            .then_with(|| {
                if a.estimated() {
                    compare_numbers(a.mood.unwrap_or(24.), b.mood.unwrap_or(24.))
                } else {
                    Ordering::Equal
                }
            })
    });
    if out.unknown {
        out.full.clear()
    } else {
        out.full
            .sort_by(|a, b| a.estimate_order(b).then(a.source.cmp(&b.source)));
    }
    out
}
