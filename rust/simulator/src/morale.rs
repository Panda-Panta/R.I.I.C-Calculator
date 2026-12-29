//! Hourly consumption of the *currently placed* roster. Forecasts pass their
//! own frame. Neither the physical operator slots nor their morale are mutated.
//! Keep additions in the same order as the schedule simulator's no-detail path.
mod boundaries;
mod control;
mod skills;
#[cfg(test)]
mod tests;

pub(crate) use boundaries::{Kinematics, Motion};
pub use boundaries::{
    derivatives, next_prepared_morale_event_hours, next_roster_morale_event_hours,
    nudge_boundaries, nudge_boundaries_masked, rate_band, rate_masks, thresholds,
};
pub use skills::{Skills, compile};

use crate::catalog::Operator;
use crate::{Frame, Map, Set};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    Control,
    Manufacture,
    Trading,
    Power,
    Office,
    Reception,
    Recycle,
}

struct Worker<'a> {
    op: &'a Operator,
    kind: Kind,
    rate: f64,
    protected: bool,
}

impl Worker<'_> {
    fn id(&self) -> &str {
        &self.op.char_id
    }

    fn add(&mut self, delta: f64) {
        if !self.protected {
            self.rate += delta;
        }
    }
}

fn working(f: &Frame, op: &Operator, kind: Kind) -> bool {
    let id = op.char_id.as_str();
    // In the no-detail rate adapter, support providers and recycling also
    // honor the explicit zero flag when the mood table is incomplete.
    let check_zero = kind == Kind::Recycle
        || matches!(
            id,
            "char_393_toledo"
                | "char_4231_clemnt"
                | "char_4232_hbound"
                | "char_4241_renatu"
                | "char_4240_roland"
        );
    f.mood(id) > 0. && !(check_zero && f.zero.contains(id))
}

fn append<'a>(
    f: &'a Frame,
    people: &mut Vec<Worker<'a>>,
    ids: &[String],
    kind: Kind,
    base: f64,
) -> usize {
    let first = people.len();
    for id in ids {
        if let Some(op) = f.op(id).filter(|op| working(f, op, kind)) {
            people.push(Worker {
                op,
                kind,
                rate: base,
                protected: false,
            });
        }
    }
    first
}

/// Positive values consume morale. An absent rate is resolved by the host
/// after explicit overrides, with separate handling of inactive auxiliaries.
pub fn work_rates(f: &Frame) -> Map<f64> {
    let mut rates = Map::default();
    fill_work_rates(f, &mut rates);
    rates
}

pub(crate) fn fill_work_rates(f: &Frame, rates: &mut Map<f64>) {
    let mut people = Vec::with_capacity(f.control.len() + f.rooms.len() * 3 + 6);
    append(f, &mut people, &f.control, Kind::Control, 0.);
    let control_len = people.len();
    let base = 1. - control_len as f64 * 0.05;
    let ling = people
        .iter()
        .any(|w| w.id() == "char_2023_ling" && w.op.has("control_facCostReset[000]"));
    for w in &mut people {
        w.rate = base;
        w.protected = ling && w.op.faction("sui");
    }
    skills::apply(f, &mut people, Kind::Control, &f.control, "");

    let mut chimes = None;
    let mut shu = None;
    for room in &f.rooms {
        let ids = &room.operator_ids;
        if ids.is_empty() {
            continue;
        }
        let kind = match room.kind.as_str() {
            "manufacture" => Kind::Manufacture,
            "trading" => Kind::Trading,
            _ => Kind::Power,
        };
        // Physical staffing still counts a fatigued teammate. A fatigued
        // control operator, by contrast, was omitted from the base above.
        let discount = match (kind, ids.len()) {
            (Kind::Power, _) | (_, 0..=1) => 0.,
            (_, 2) => 0.05,
            _ => 0.1,
        };
        let first = append(f, &mut people, ids, kind, base - discount);
        let group = &mut people[first..];
        skills::apply(f, group, kind, ids, &room.product);
        if kind == Kind::Trading
            && chimes.is_none()
            && let Some(provider) = group.iter().find(|w| w.id() == "char_4083_chimes")
        {
            chimes = Some((
                first..first + group.len(),
                provider.op.has("trade_cost&bd2[001]"),
            ));
        }
        if kind == Kind::Manufacture
            && shu.is_none()
            && group.iter().any(|w| w.id() == "char_2025_shu")
        {
            shu = Some(first..first + group.len());
        }
    }
    for (key, kind) in [
        ("office", Kind::Office),
        ("reception", Kind::Reception),
        ("recycle", Kind::Recycle),
    ] {
        if f.level(key) <= 0 {
            continue;
        }
        let ids = f.facility(key);
        let first = append(f, &mut people, ids, kind, base);
        skills::apply(f, &mut people[first..], kind, ids, "");
    }

    let needs_fireworks = chimes.is_some()
        || people[..control_len]
            .iter()
            .any(|w| w.id() == "char_2024_chyue" && w.op.has("control_mp_bd_cost_expand[000]"));
    let fireworks = if needs_fireworks {
        let active: Set = people.iter().map(|p| p.op.char_id.clone()).collect();
        crate::global::derive_worldly_fireworks(f, &active)
    } else {
        0.
    };

    control::apply(f, &mut people[..control_len]);
    if let Some((room, elite)) = chimes {
        let delta = -0.1 - (fireworks / 10.).floor() * if elite { 0.02 } else { 0.01 };
        for w in &mut people[room] {
            w.add(delta);
        }
    }
    if let Some(room) = shu {
        for w in &mut people[room] {
            w.add(-0.1);
        }
    }
    let (controls, others) = people.split_at_mut(control_len);
    control::apply_recovery(controls, others, fireworks);

    // Keep the input order (including replacement of duplicate values)
    // without copying every operator name on each room observation.
    let mut filled = 0;
    for w in people {
        let i = if let Some((index, _, value)) = rates.get_full_mut(w.id()) {
            *value = w.rate;
            index
        } else {
            rates.insert(w.op.char_id.clone(), w.rate);
            rates.len() - 1
        };
        if i >= filled {
            if i != filled {
                rates.swap_indices(i, filled);
            }
            filled += 1;
        }
    }
    rates.truncate(filled);
}
