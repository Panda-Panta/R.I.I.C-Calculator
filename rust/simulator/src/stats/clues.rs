//! Reception counts are independent of Mower clue inventory, exchange timers
//! and rewards. Production assumes exchange is always active.
use crate::{Frame, Map, Value, World, global::is_support_operator_working};
use anyhow::{Result, bail, ensure};
use serde_json::json;

const INES: &str = "char_4087_ines";
const BASE_HOURS: f64 = 20.;
const CLUE_EPS: f64 = 1e-9;

#[derive(Default)]
pub(super) struct Reception {
    progress: f64,
    warmup_completed: f64,
    cache: SpeedCache,
}

impl Reception {
    pub(super) fn new(positions: usize) -> Self {
        Self {
            cache: SpeedCache {
                rows: Vec::with_capacity(positions + 8),
                ..Default::default()
            },
            ..Default::default()
        }
    }
    fn completed(&self) -> f64 {
        (self.progress + CLUE_EPS).floor()
    }

    pub(super) fn report(&self) -> Value {
        let completed = self.completed();
        json!({"completed":(completed-self.warmup_completed) as u64,
               "progress":(self.progress-completed).max(0.), "exchangeMode":"always-on"})
    }

    pub(super) fn observe_interval<const NATIVE: bool>(
        &mut self,
        w: &World,
        f: &Frame,
        end: f64,
        dt: f64,
        warmup: f64,
        slopes: Option<&Map<f64>>,
    ) -> Result<()> {
        let Some(rates) = slopes.filter(|_| f.time == w.time) else {
            return self.observe(w, f, end, warmup);
        };
        // Host revisions are positive. Zero marks a one-off midpoint frame
        // or a caller-managed frame with no invalidation guarantee.
        if f.revision != 0 && self.cache.revision != f.revision {
            self.cache.bind::<NATIVE>(w, f, rates)?;
        }
        if f.revision != 0 && self.cache.valid::<NATIVE>(w, rates, dt / 2.) {
            let speed = self.cache.speed;
            if w.time < warmup {
                let first = end.min(warmup) - w.time;
                if first > 0. {
                    self.progress += speed * first / BASE_HOURS;
                }
                self.warmup_completed = self.completed();
            }
            let rest = end - w.time.max(warmup);
            if rest > 0. {
                self.progress += speed * rest / BASE_HOURS;
            }
            return Ok(());
        }
        let mid = Midpoint {
            w,
            rates,
            offset: dt / 2.,
        };
        if let Some(projected) = mid.fireworks_frame(f) {
            return self.observe(w, &projected, end, warmup);
        }
        self.observe_view(w, View { f, mid: Some(mid) }, end, warmup)
    }

    pub(super) fn observe(&mut self, w: &World, f: &Frame, end: f64, warmup: f64) -> Result<()> {
        self.observe_view(w, View { f, mid: None }, end, warmup)
    }

    fn observe_view(&mut self, w: &World, view: View<'_>, end: f64, warmup: f64) -> Result<()> {
        let f = view.f;
        let ids = f.facility("reception");
        if f.level("reception") == 0 || ids.is_empty() {
            if w.time < warmup {
                self.warmup_completed = self.completed();
            }
            return Ok(());
        }
        // The work-session clock also handles same-room moves, exchanges
        // and leave/return pairs that occurred between observations.
        let active_ines = includes(ids, INES) && view.awake(INES);
        let mut tenure = if active_ines {
            w.work_sessions
                .get(INES)
                .map_or(0., |start| (w.time - start).max(0.))
        } else {
            0.
        };
        if w.time < warmup {
            let duration = end.min(warmup) - w.time;
            self.advance(view, duration, active_ines, tenure)?;
            self.warmup_completed = self.completed();
            tenure += duration;
        }
        self.advance(view, end - w.time.max(warmup), active_ines, tenure)
    }

    fn advance(&mut self, view: View<'_>, duration: f64, ines: bool, tenure: f64) -> Result<()> {
        if duration <= 0. {
            return Ok(());
        }
        let until_cap = 5. - tenure;
        if ines && until_cap > CLUE_EPS && until_cap < duration - CLUE_EPS {
            // Preserve separate additions on either side of the linear ramp.
            self.advance(view, until_cap, true, tenure)?;
            self.advance(view, duration - until_cap, true, tenure + until_cap)?;
        } else {
            self.progress += speed(view, tenure + duration / 2.)? * duration / BASE_HOURS;
        }
        Ok(())
    }
}

fn includes(ids: &[String], id: &str) -> bool {
    ids.iter().any(|peer| peer == id)
}

fn awake(f: &Frame, id: &str) -> bool {
    is_support_operator_working(f, id, None)
}

fn identity(f: &Frame, id: &str, dimension: &str, key: &str) -> bool {
    f.op(id).is_some_and(|op| op.identity(dimension, key))
}

fn office_bonus(f: &Frame) -> f64 {
    (f.level("office") - 1).max(0) as f64 * 5.
}

fn monster_cuisine(f: &Frame) -> f64 {
    let configured = f.resource("monsterCuisine");
    if configured > 0. {
        return configured;
    }
    f.dorms
        .iter()
        .filter(|d| {
            d.operator_ids
                .iter()
                .any(|id| f.has(id, "dorm_rec_bd_dungeon[000]"))
        })
        .map(|d| d.level as f64)
        .sum()
}

// A control card's own slots stack first. Only its highest total competes
// with other providers. Presence-based synergies and office effects stack.
fn external_bonus(view: View<'_>, ids: &[String]) -> f64 {
    let f = view.f;
    let mut highest = 0_f64;
    let mut additive = 0.;
    if f.level("central") != 0 {
        for id in &f.control {
            if !view.awake(id) {
                continue;
            }
            let Some(op) = f.op(id) else {
                continue;
            };
            let mut provider = 0.;
            for skill in &op.skills {
                if skill.room_type != "CONTROL" {
                    continue;
                }
                match skill.buff_id.as_str() {
                    "control_upMeetingSpeed[000]" => provider += 25.,
                    "control_upMeetingSpeed[100]" => provider += 15.,
                    "control_meeting_spd&bd[000]" => provider += 5.,
                    "control_mp&meet_spd[000]" if includes(&f.control, "char_4182_oblvns") => {
                        provider += 5.
                    }
                    "control_meeting&mp_cost[000]" | "control_meeting&mp_cost[100]" => {
                        let per_card = if skill.buff_id == "control_meeting&mp_cost[000]" {
                            4.
                        } else {
                            5.
                        };
                        let minos = f
                            .global
                            .present_operators
                            .iter()
                            .filter(|id| identity(f, id, "nationId", "minos"))
                            .take(5)
                            .count();
                        provider += per_card * minos as f64;
                    }
                    "control_meeting&ord[000]" | "control_meeting&ord[001]"
                        if includes(ids, INES) =>
                    {
                        additive += 5.
                    }
                    "control_meeting_bd[000]" => {
                        additive += 10.
                            * ids
                                .iter()
                                .filter(|id| identity(f, id, "teamId", "student"))
                                .count() as f64
                    }
                    _ => (),
                }
            }
            highest = highest.max(provider);
        }
    }
    if f.level("office") != 0 {
        for id in f.facility("office") {
            if !view.awake(id) {
                continue;
            }
            let Some(op) = f.op(id) else {
                continue;
            };
            for skill in &op.skills {
                if skill.room_type == "HIRE"
                    && matches!(
                        skill.buff_id.as_str(),
                        "hire_spd&clue[100]"
                            | "hire_spd&clue[101]"
                            | "hire_spd&clue[110]"
                            | "hire_spd&clue[120]"
                            | "hire_spd&clue[121]"
                    )
                {
                    additive += office_bonus(f);
                }
            }
        }
    }
    highest + additive
}

// Generic text clauses cover fixed boosts and clue-type probabilities.
// All conditional speed clauses below are matched by their explicit IDs.
fn percent_prefix(text: &str) -> Option<(f64, &str)> {
    let (raw, rest) = text.split_once('%')?;
    if raw.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        Some((raw.parse().ok()?, rest))
    } else {
        None
    }
}

fn known_remainder(text: &str) -> bool {
    text.is_empty()
        || text
            .strip_prefix("，心情每小时消耗+")
            .is_some_and(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit() || b == b'.'))
        || (text.starts_with("，且更容易获得") && text.ends_with("线索（工作时长影响概率）"))
        || text == "，且更容易获得线索板上尚未拥有的线索"
        || text == "，当与虎狼丸进驻会客室一起工作时，更容易获得线索板上尚未拥有的线索"
}

fn count_neutral(text: &str) -> bool {
    !text.contains("搜集速度")
        && (text.contains("更容易获得")
            || text.contains("线索倾向")
            || text
                .split_once("线索")
                .is_some_and(|(_, tail)| tail.contains("概率")))
}

pub(super) fn efficiency(f: &Frame, mid_ines_hours: f64) -> Result<f64> {
    speed(View { f, mid: None }, mid_ines_hours)
}

fn speed(view: View<'_>, mid_ines_hours: f64) -> Result<f64> {
    let f = view.f;
    let ids = f.facility("reception");
    if f.level("reception") == 0 || ids.is_empty() {
        return Ok(0.);
    }
    let ambience: i32 = f.dorms.iter().map(|d| d.level * 1000).sum();
    let mut bonus = 5.
        + 2. * f.level("reception") as f64
        + match ambience {
            4000.. => 15.,
            3000.. => 10.,
            2000.. => 5.,
            _ => 0.,
        };
    bonus += external_bonus(view, ids);
    let control_working = |id: &str| includes(&f.control, id) && view.awake(id);
    let coworker = |id: &str| includes(ids, id) && view.awake(id);

    for id in ids {
        let Some(op) = f.op(id) else {
            bail!("缺少会客室干员练度：{id}")
        };
        ensure!(
            (0..=2).contains(&op.elite_phase),
            "缺少会客室干员练度：{id}"
        );
        // Rarity and phase remain in force even when this occupant is exhausted.
        bonus += match op.rarity {
            4 => 2.,
            5 => 4.,
            6 => 5.,
            _ => 0.,
        } + 8. * op.elite_phase as f64;
        if !view.awake(id) {
            continue;
        }
        bonus += 5.;
        let has_peer = |dimension: &str, key: &str| {
            ids.iter()
                .any(|peer| peer != id && view.awake(peer) && identity(f, peer, dimension, key))
        };
        for skill in &op.skills {
            if skill.room_type != "MEETING" {
                continue;
            }
            let text = skill.description.as_str();
            let fixed = text
                .strip_prefix("进驻会客室时，线索搜集速度提升")
                .and_then(percent_prefix);
            if let Some((value, _)) = fixed {
                bonus += value;
            }
            if text.contains("只有自身处于工作状态") {
                if ids.iter().filter(|peer| view.awake(peer)).count() == 1
                    && let Some((value, _)) = text
                        .split_once("搜集速度提升")
                        .and_then(|(_, tail)| percent_prefix(tail))
                {
                    bonus += value;
                }
                continue;
            }
            match skill.buff_id.as_str() {
                "meet_spd&exchange[000]" | "meet_spd&exchange[001]" | "meet_spd&exchange[999]" => {
                    bonus += 30.
                }
                "meet_spd&cost_char[000]" => {
                    if ids.iter().any(|peer| peer != id && view.awake(peer)) {
                        bonus += 15.;
                    }
                }
                "meet_spd&bd[100]" => {
                    if coworker("char_358_lisa") {
                        bonus += 30.;
                    }
                }
                "meet_spd&sami[000]" => {
                    if has_peer("nationId", "sami") {
                        bonus += 5.;
                    }
                }
                "meet_spd&sami[100]" => {
                    if has_peer("groupId", "blacksteel") {
                        bonus += 15.;
                    }
                }
                "meet_spd&sami[110]" => {
                    if has_peer("groupId", "blacksteel") {
                        bonus += 20.;
                    }
                }
                "meet_spd&sami[210]" => {
                    if has_peer("teamId", "student") {
                        bonus += 20.;
                    }
                }
                "meet_spd&bd[000]" | "meet_spd&bd[010]" => {
                    if coworker("char_2012_typhon") {
                        bonus += 15.;
                    }
                }
                "meet_spd_ext&P[000]" => {
                    if f.dorms
                        .iter()
                        .any(|d| includes(&d.operator_ids, "char_300_phenxi"))
                    {
                        bonus += 10.;
                    }
                }
                "meet_spd_bd[000]" => {
                    if control_working("char_456_ash")
                        && f.has("char_456_ash", "control_mp_bd[000]")
                    {
                        bonus += 5.
                            * f.control
                                .iter()
                                .filter(|peer| identity(f, peer, "teamId", "rainbow"))
                                .count() as f64;
                    }
                }
                "meet_spd_bd[001]" => bonus += monster_cuisine(f) * 2.,
                "meet_spd_bd[002]" => bonus += (f.global.worldly_fireworks / 10.).floor(),
                "meet_spd&clue[000]" => bonus += office_bonus(f),
                "meet_spd_hast[000]" => bonus += (mid_ines_hours * 2.).min(10.),
                "meet_spd_notOwned_P[000]" => {
                    if control_working("char_1048_orchd2") {
                        bonus += 10.;
                    }
                }
                _ => ensure!(
                    fixed.map_or_else(|| count_neutral(text), |(_, tail)| known_remainder(tail)),
                    "尚未支持的会客室技能：{}（{}）",
                    skill.name,
                    skill.buff_id
                ),
            }
        }
    }
    Ok(1. + bonus / 100.)
}

#[derive(Clone, Copy)]
struct View<'a> {
    f: &'a Frame,
    mid: Option<Midpoint<'a>>,
}
impl View<'_> {
    fn awake(self, id: &str) -> bool {
        self.mid
            .map_or_else(|| awake(self.f, id), |mid| mid.at(id) > 0.)
    }
}

#[derive(Clone, Copy)]
struct Midpoint<'a> {
    w: &'a World,
    rates: &'a Map<f64>,
    offset: f64,
}

impl Midpoint<'_> {
    fn at(self, id: &str) -> f64 {
        (self.w.morale.get(id).copied().unwrap_or(0.)
            + self.rates.get(id).copied().unwrap_or(0.) * self.offset)
            .clamp(0., 24.)
    }

    // Only this skill depends on the full set of active global providers.
    // All other skills can read the scalar midpoint without cloning a frame.
    fn fireworks_frame(self, f: &Frame) -> Option<Frame> {
        let w = self.w;
        let reception = f.facility("reception");
        if !reception.iter().any(|id| f.has(id, "meet_spd_bd[002]")) {
            return None;
        }
        let at = |id: &str| self.at(id);
        let changed = |id: &String| awake(f, id) != (at(id) > 0.);
        let local = reception
            .iter()
            .chain(&f.control)
            .chain(f.facility("office"))
            .any(changed);
        if !local
            && !(["char_2023_ling", "char_2015_dusk"]
                .iter()
                .any(|&id| w.morale.contains_key(id) && (f.mood(id) > 12.) != (at(id) > 12.))
                || w.positions
                    .iter()
                    .filter(|p| !p.dormitory)
                    .filter_map(|p| w.occupants.get(&p.id))
                    .any(changed))
        {
            return None;
        }
        let mut mid = f.clone();
        for id in reception
            .iter()
            .chain(&f.control)
            .chain(f.facility("office"))
            .chain(
                w.positions
                    .iter()
                    .filter(|p| !p.dormitory)
                    .filter_map(|p| w.occupants.get(&p.id)),
            )
        {
            let mood = at(id);
            mid.morale.insert(id.clone(), mood);
            if mood > 0. {
                mid.zero.shift_remove(id);
            } else {
                mid.zero.insert(id.clone());
            }
        }
        mid.global = crate::global::build_without_active(&mid);
        Some(mid)
    }
}

// Until a frame revision, all non-temporal clue inputs are immutable
// except crossing zero morale or Ling/Dusk's 12-point resource boundary.
// Keep indices into the ordered mood and slope arrays for those checks.
#[derive(Default)]
struct SpeedCache {
    revision: u64,
    speed: f64,
    ramp: bool,
    rows: Vec<Signal>,
    local: Option<(u64, usize, usize, usize)>,
}
struct Signal {
    mood: usize,
    slope: usize,
    awake: bool,
    above_twelve: Option<bool>,
}
impl SpeedCache {
    fn bind<const NATIVE: bool>(&mut self, w: &World, f: &Frame, rates: &Map<f64>) -> Result<()> {
        let ids = f.facility("reception");
        let office = f.facility("office");
        let layout = (w.config_revision, ids.len(), f.control.len(), office.len());
        // Most clues depend only on these three rosters. Levels and catalog
        // are fixed for a native configuration. Avoid parsing the same skills
        // after an unrelated production, temporal or dormitory change.
        if NATIVE
            && self.local == Some(layout)
            && ids
                .iter()
                .chain(&f.control)
                .chain(office)
                .zip(&self.rows)
                .all(|(id, row)| {
                    let (old, &mood) = w.morale.get_index(row.mood).unwrap();
                    old == id && (mood > 0.) == row.awake
                })
        {
            self.revision = f.revision;
            return Ok(());
        }
        self.local = None;
        self.rows.clear();
        self.revision = 0;
        self.ramp = includes(ids, INES) && awake(f, INES);
        self.speed = efficiency(f, 5.)?;
        if !ids.is_empty() && f.level("reception") != 0 {
            let fireworks = ids.iter().any(|id| f.has(id, "meet_spd_bd[002]"));
            let mut watch = |id: &str| {
                let Some(mood) = w.morale.get_index_of(id) else {
                    return false;
                };
                let slope = if NATIVE {
                    mood
                } else {
                    rates.get_index_of(id).unwrap_or(usize::MAX)
                };
                let above_twelve = (fireworks && matches!(id, "char_2023_ling" | "char_2015_dusk"))
                    .then(|| f.mood(id) > 12.);
                self.rows.push(Signal {
                    mood,
                    slope,
                    awake: awake(f, id),
                    above_twelve,
                });
                true
            };
            for id in ids.iter().chain(&f.control).chain(office) {
                if !watch(id) {
                    return Ok(());
                }
            }
            if fireworks {
                for p in &w.positions {
                    if !p.dormitory
                        && let Some(id) = w.occupants.get(&p.id)
                        && !watch(id)
                    {
                        return Ok(());
                    }
                }
            } else if NATIVE
                && !ids
                    .iter()
                    .any(|id| f.has(id, "meet_spd_ext&P[000]") || f.has(id, "meet_spd_bd[001]"))
                && !f.control.iter().any(|id| {
                    f.has(id, "control_meeting&mp_cost[000]")
                        || f.has(id, "control_meeting&mp_cost[100]")
                })
            {
                // Exclude dorm presence, cuisine and global Minos headcount.
                self.local = Some(layout);
            }
        }
        self.revision = f.revision;
        Ok(())
    }

    fn valid<const NATIVE: bool>(&self, w: &World, rates: &Map<f64>, half: f64) -> bool {
        if self.revision == 0
            || (self.ramp && w.work_sessions.get(INES).is_none_or(|t| w.time - t < 5.))
        {
            return false;
        }
        for row in &self.rows {
            let Some((id, &mood)) = w.morale.get_index(row.mood) else {
                return false;
            };
            let rate = if NATIVE {
                rates[row.mood]
            } else {
                match rates.get_index(row.slope) {
                    Some((key, rate)) if key == id => *rate,
                    _ => rates.get(id).copied().unwrap_or(0.),
                }
            };
            let mid = mood + rate * half;
            if (mid > 0.) != row.awake || row.above_twelve.is_some_and(|was| (mid > 12.) != was) {
                return false;
            }
        }
        true
    }
}
