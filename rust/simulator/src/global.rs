//! Facility-wide resources for one immutable simulator frame.

use crate::{
    Frame, Set,
    catalog::{self, Operator},
};
use serde::Serialize;
use std::{
    fmt::Write,
    sync::{Arc, LazyLock},
};

mod sources;
use sources::Sources;

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resource {
    pub derived: f64,
    pub r#override: Option<f64>,
    pub effective: f64,
    pub details: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectivePowerStations {
    pub count: f64,
    pub physical: f64,
    pub grey_bonus: f64,
    pub eunectes_bonus: f64,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Global {
    /// Unique catalog IDs in placement order, including inactive operators.
    pub present_operators: Vec<String>,
    /// Providers still working, plus resting occupants even at zero morale.
    pub assigned_operators: Vec<String>,
    pub dream_layers: f64,
    pub perception_information: Resource,
    pub thought_chain: Resource,
    pub silent_resonance: Resource,
    pub gold_production_lines: Resource,
    pub physical_gold_production_lines: f64,
    pub durin_gold_production_lines: f64,
    pub engineering_robots: f64,
    pub effective_power_stations: EffectivePowerStations,
    pub trade_station_count: f64,
    pub monster_cuisine: f64,
    pub worldly_fireworks: f64,
    pub sui_facilities: f64,
    pub elite_facilities: f64,
    pub wood_catnip: f64,
    pub ursu_special_drink: f64,
    pub drone_capacity: f64,
    pub training_operator_ids: Vec<String>,
    pub central_manufacture_bonus: f64,
    pub central_manufacture_details: Vec<String>,
    pub unquantified_control_skills: Vec<String>,
    #[doc(hidden)]
    #[serde(skip)]
    pub cache: RebuildCache,
}

impl Resource {
    fn set(&mut self, derived: f64, configured: f64) {
        self.derived = derived;
        self.r#override = (configured > 0.).then_some(configured);
        self.effective = self.r#override.unwrap_or(derived);
    }
}

pub fn build(frame: &Frame) -> Global {
    rebuild(frame, Global::default())
}

/// Reuse the previous frame's ID buffers across staff changes. No previous
/// activity, contribution or resource value is carried across frames.
pub fn rebuild(frame: &Frame, previous: Global) -> Global {
    resolve(frame, Some(&frame.active), previous, false)
}

/// The host reprojects a fresh frame when its schedule configuration changes.
pub(crate) fn rebuild_host(frame: &Frame, previous: Global) -> Global {
    resolve(frame, Some(&frame.active), previous, true)
}

/// Several recovery projections omit the active set and use the frame's zero list alone.
pub fn build_without_active(frame: &Frame) -> Global {
    resolve(frame, None, Global::default(), false)
}

pub fn is_support_operator_working(frame: &Frame, id: &str, active: Option<&Set>) -> bool {
    active.is_none_or(|ids| ids.contains(id)) && !frame.zero.contains(id) && frame.mood(id) > 0.
}

pub fn recycling_occupants(frame: &Frame) -> &[String] {
    if frame.level("recycle") > 0 {
        frame.facility("recycle")
    } else {
        &[]
    }
}

pub fn support_skill_condition_matches(
    buff_id: &str,
    provider: &str,
    active_peers: &[String],
) -> bool {
    buff_id != "meet_spd&cost_char[000]" || active_peers.iter().any(|id| id != provider)
}

fn includes(ids: &[String], id: &str) -> bool {
    ids.iter().any(|occupant| occupant == id)
}

// A transient duplicate takes the activity of its highest-priority placement.
#[derive(Clone, Copy, PartialEq, PartialOrd)]
enum Placement {
    Support,
    Office,
    Dynamic,
    Manufacture,
    Trading,
    Control,
    Recycle,
    Dorm,
}

impl Placement {
    fn bit(self) -> u8 {
        1 << (self as u8)
    }
}

const IRIS: u8 = 1;
const CZERNY: u8 = 2;
const SENSHI: u8 = 4;
const VIRTUOSA: u8 = 8;

// Only four dorm providers change global resources. Virtuosa also needs
// the distinct catalog residents of her own room.
#[derive(Default, Clone, Copy, PartialEq)]
struct DormSources {
    providers: u8,
    level: i32,
    residents: i32,
}

// These memberships are independent of promotions and apply even at zero morale.
// The dense indices come from the same immutable game catalog as Roster::positions.
struct Tags {
    durin: bool,
    wandering: bool,
    platform: bool,
    dorm: u8,
}

static TAGS: LazyLock<Vec<Tags>> = LazyLock::new(|| {
    catalog::all()
        .values()
        .map(|op| Tags {
            durin: op.tag("durin"),
            wandering: crate::dorm::wandering_medic(&op.char_id),
            platform: op.tag("workPlatform"),
            dorm: match op.char_id.as_str() {
                "char_338_iris" => IRIS,
                "char_4047_pianst" => CZERNY,
                "char_4143_sensi" => SENSHI,
                "char_245_cello" => VIRTUOSA,
                _ => 0,
            },
        })
        .collect()
});

#[derive(Clone, Copy)]
struct Occupant {
    /// Identity comes from the immutable catalog. Skill checks still use the
    /// frame's stage-specific operator records.
    op: &'static Operator,
    index: usize,
    placement: Placement,
    // All locations survive a duplicate, including a working provider
    // whose activity was ultimately determined by the dorm.
    facilities: u8,
    active: bool,
    sui_work_slots: usize,
}

#[derive(Default, Clone, Copy)]
struct Counts {
    sui: usize,
    elite: usize,
    present_sui: usize,
    wandering: usize,
    durin: usize,
}

impl Counts {
    fn include(&mut self, other: Self) {
        self.sui += other.sui;
        self.elite += other.elite;
        self.present_sui += other.present_sui;
        self.wandering += other.wandering;
        self.durin += other.durin;
    }
}

#[derive(Default)]
struct Roster {
    slots: Vec<Occupant>,
    filled: usize,
    /// Catalog index -> slot index. Missing cards do not get physical presence.
    positions: Vec<usize>,
    counts: Counts,
    overlap: bool,
    control_start: usize,
    prefix: usize,
    assigned_prefix: usize,
    prefix_counts: Counts,
    support: Vec<Occupant>,
    support_counts: Counts,
    dorms: Vec<DormSources>,
    dorm_sources_changed: bool,
    physical_gold: f64,
}

impl Roster {
    fn refresh(&mut self, frame: &Frame, active: Option<&Set>) {
        self.filled = 0;
        self.positions.resize(catalog::all().len(), usize::MAX);
        self.positions.fill(usize::MAX);
        self.overlap = false;
        self.counts = Counts::default();
        self.physical_gold = 0.;
        for room in &frame.rooms {
            let placement = match room.kind.as_str() {
                "manufacture" => {
                    if room.product == "gold" {
                        self.physical_gold += 1.;
                    }
                    Placement::Manufacture
                }
                "trading" => Placement::Trading,
                _ => Placement::Dynamic,
            };
            self.facility(frame, active, &room.operator_ids, placement);
        }
        self.control_start = self.filled;
        self.facility(frame, active, &frame.control, Placement::Control);
        self.prefix = self.filled;
        self.assigned_prefix = self.slots[..self.prefix]
            .iter()
            .filter(|slot| slot.active)
            .count();
        self.prefix_counts = self.counts;
        self.visit_dorms(frame, active);

        let before_support = std::mem::take(&mut self.counts);
        let support_start = self.filled;
        for kind in ["reception", "workshop", "office", "training"] {
            let placement = if kind == "office" {
                Placement::Office
            } else {
                Placement::Support
            };
            self.facility(frame, active, frame.facility(kind), placement);
        }
        self.facility(
            frame,
            active,
            recycling_occupants(frame),
            Placement::Recycle,
        );

        // Extras contribute presence but no facilities or working Sui.
        for id in frame.resources["extraWorkplaceOperatorIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str())
        {
            if let Some((index, _, op)) = catalog::all().get_full(id) {
                self.visit(index, op, Placement::Support, !frame.zero.contains(id));
            }
        }
        self.slots.truncate(self.filled);
        self.support_counts = self.counts;
        self.counts.include(before_support);
        if !self.overlap && frame.morale_layout_revision != 0 {
            self.support.clear();
            self.support.extend_from_slice(&self.slots[support_start..]);
        }
    }

    fn refresh_dorms(&mut self, frame: &Frame) {
        // Dorms precede support in the published order. Move the entire fixed
        // suffix when the bed count changes, checking both ends for overlaps.
        for slot in &self.slots[self.prefix..] {
            self.positions[slot.index] = usize::MAX;
        }
        self.filled = self.prefix;
        self.counts = self.prefix_counts;
        self.visit_dorms(frame, Some(&frame.active));
        self.slots.truncate(self.filled);
        for (offset, slot) in self.support.iter().enumerate() {
            let pos = &mut self.positions[slot.index];
            if *pos != usize::MAX {
                self.overlap = true;
                return;
            }
            *pos = self.filled + offset;
        }
        self.slots.extend_from_slice(&self.support);
        self.filled = self.slots.len();
        self.counts.include(self.support_counts);
    }

    fn visit_dorms(&mut self, frame: &Frame, active: Option<&Set>) {
        self.dorm_sources_changed = self.dorms.len() != frame.dorms.len();
        self.dorms.resize(frame.dorms.len(), DormSources::default());
        for (i, dorm) in frame.dorms.iter().enumerate() {
            let first = self.filled;
            let ids = &dorm.operator_ids;
            let providers = self.facility(frame, active, ids, Placement::Dorm);
            let residents = if providers & VIRTUOSA == 0 {
                0
            } else if !self.overlap {
                (self.filled - first) as i32
            } else {
                // A duplicate may refer to another room or to a prior bed here.
                ids.iter()
                    .enumerate()
                    .filter(|(j, id)| !ids[..*j].contains(id) && frame.op(id).is_some())
                    .count() as i32
            };
            let current = DormSources {
                providers,
                level: dorm.level,
                residents,
            };
            self.dorm_sources_changed |= self.dorms[i] != current;
            self.dorms[i] = current;
        }
    }

    #[inline]
    fn visit(
        &mut self,
        index: usize,
        op: &'static Operator,
        placement: Placement,
        active: bool,
    ) -> &mut Occupant {
        let position = &mut self.positions[index];
        if *position == usize::MAX {
            *position = self.filled;
            let tags = &TAGS[index];
            self.counts.durin += usize::from(tags.durin);
            self.counts.present_sui += usize::from(op.sui);
            self.counts.wandering += usize::from(tags.wandering);
            let next = Occupant {
                op,
                index,
                placement,
                facilities: placement.bit(),
                active,
                sui_work_slots: 0,
            };
            if let Some(slot) = self.slots.get_mut(self.filled) {
                *slot = next;
            } else {
                self.slots.push(next);
            }
            self.filled += 1;
        } else {
            self.overlap = true;
            let slot = &mut self.slots[*position];
            slot.facilities |= placement.bit();
            if placement >= slot.placement {
                slot.placement = placement;
                slot.active = active;
            }
        }
        &mut self.slots[*position]
    }

    #[inline]
    fn facility(
        &mut self,
        frame: &Frame,
        active: Option<&Set>,
        ids: &[String],
        placement: Placement,
    ) -> u8 {
        let mut dorm = 0;
        let mut sui = false;
        let mut elite = false;
        let catalog = catalog::all();
        for id in ids {
            // Slots commonly retain their card through a swap in another room.
            // Reuse identity on an exact match only. Activity is always reread.
            let (index, op) = if let Some(old) = self
                .slots
                .get(self.filled)
                .filter(|slot| slot.op.char_id == *id)
            {
                (old.index, old.op)
            } else if let Some((index, _, op)) = catalog.get_full(id) {
                (index, op)
            } else {
                continue;
            };
            let working = match placement {
                Placement::Dorm => {
                    dorm |= TAGS[index].dorm;
                    true
                }
                Placement::Recycle => is_support_operator_working(frame, id, active),
                Placement::Dynamic
                | Placement::Manufacture
                | Placement::Trading
                | Placement::Control
                    if let Some(awake) = active =>
                {
                    awake.contains(id)
                }
                _ => !frame.zero.contains(id),
            };
            let occupant = self.visit(index, op, placement, working);
            if op.sui && placement != Placement::Dorm {
                occupant.sui_work_slots += 1;
            }
            sui |= op.sui;
            elite |= op.elite;
        }
        self.counts.sui += usize::from(sui);
        self.counts.elite += usize::from(elite);
        dorm
    }

    fn get(&self, id: &str) -> Option<&Occupant> {
        self.slots
            .get(self.positions[catalog::all().get_index_of(id)?])
    }

    fn active(&self, id: &str) -> bool {
        self.get(id).is_some_and(|slot| slot.active)
    }

    fn publish(&self, global: &mut Global, start_at_dorms: bool, spare_ids: &mut Vec<String>) {
        let first = if start_at_dorms { self.prefix } else { 0 };
        let mut assigned = if start_at_dorms {
            self.assigned_prefix
        } else {
            0
        };
        // Store the ID buffers of operators leaving dorms for later arrivals.
        let mut put = |ids: &mut Vec<String>, i: usize, id: &str| {
            if ids.len() == i {
                ids.push(spare_ids.pop().unwrap_or_default());
            }
            write_id(ids, i, id);
        };
        for (i, slot) in self.slots.iter().enumerate().skip(first) {
            let id = &slot.op.char_id;
            put(&mut global.present_operators, i, id);
            if slot.active {
                put(&mut global.assigned_operators, assigned, id);
                assigned += 1;
            }
        }
        if global.present_operators.len() > self.slots.len() {
            spare_ids.extend(global.present_operators.drain(self.slots.len()..));
        }
        if global.assigned_operators.len() > assigned {
            spare_ids.extend(global.assigned_operators.drain(assigned..));
        }
        global.elite_facilities = self.counts.elite as f64;
    }
}

#[inline]
fn write_id(ids: &mut Vec<String>, i: usize, id: &str) {
    if let Some(previous) = ids.get_mut(i) {
        if previous != id {
            id.clone_into(previous);
        }
    } else {
        ids.push(id.to_owned());
    }
}

const LING: &str = "char_2023_ling";
const DUSK: &str = "char_2015_dusk";

/// Morale evaluation may supply a different active set than production does.
pub fn derive_worldly_fireworks(frame: &Frame, active: &Set) -> f64 {
    let configured = frame.resource("worldlyFireworks");
    if configured > 0. {
        return configured;
    }
    let mut roster = Roster::default();
    roster.refresh(frame, Some(active));
    sources::morale_fireworks(frame, &roster)
}

pub fn work_platform(id: &str) -> bool {
    matches!(
        id,
        "char_285_medic2"
            | "char_286_cast3"
            | "char_376_therex"
            | "char_4000_jnight"
            | "char_4093_frston"
            | "char_4136_phonor"
            | "char_4188_confes"
            | "char_4227_gallus"
    )
}

/// Count power rooms, bonus rooms and active robot slots separately.
/// Lancet-2's presence matters for Eunectes even when Lancet-2 is exhausted.
fn power_stations(
    frame: &Frame,
    roster: &Roster,
    greyy: bool,
    eunectes: bool,
) -> (EffectivePowerStations, usize) {
    let power_rooms = frame.rooms.iter().filter(|room| room.kind == "power");
    let grey_room = power_rooms
        .clone()
        .find(|room| includes(&room.operator_ids, "char_1027_greyy2"));
    let mut stations = EffectivePowerStations::default();
    let mut robots = 0;
    let mut other_platform = false;
    let mut lancet = false;
    for room in power_rooms {
        stations.physical += 1.;
        for id in &room.operator_ids {
            if id == "char_285_medic2" && frame.op(id).is_some() {
                lancet = true;
            }
            let Some(slot) = roster.get(id).filter(|slot| slot.active) else {
                continue;
            };
            if work_platform(id) {
                if grey_room.is_some_and(|grey| grey.id != room.id) {
                    other_platform = true;
                }
                robots += 1;
            } else if TAGS[slot.index].platform {
                robots += 1;
            }
        }
    }
    if grey_room.is_some() && !other_platform && roster.active("char_1027_greyy2") && greyy {
        stations.grey_bonus = 1.;
    }
    if lancet && eunectes {
        stations.eunectes_bonus = 2.;
    }
    stations.count = stations.physical + stations.grey_bonus + stations.eunectes_bonus;
    (stations, robots)
}

fn static_manufacture_bonus(description: &str) -> f64 {
    description
        .strip_prefix("进驻控制中枢时，所有制造站生产力+")
        .and_then(|rest| rest.split_once('%'))
        .filter(|(value, _)| value.bytes().all(|b| b.is_ascii_digit() || b == b'.'))
        .and_then(|(value, _)| value.parse().ok())
        .unwrap_or_default()
}

// A control lineup depends on the exact active cards and two external
// thresholds. Keep just the last result for the current catalog and layout.
#[derive(Default)]
struct ControlSnapshot {
    staff: Vec<(usize, bool)>,
    two_robots: bool,
    manufacture_majority: bool,
    bonus: f64,
    catnip: f64,
    drink: f64,
}

impl ControlSnapshot {
    fn update(
        &mut self,
        frame: &Frame,
        roster: &Roster,
        same_layout: bool,
        two_robots: bool,
        manufacture_majority: bool,
    ) {
        let staff = roster.slots[roster.control_start..roster.prefix]
            .iter()
            .map(|s| (s.index, s.active));
        if same_layout
            && !roster.overlap
            && self.two_robots == two_robots
            && self.manufacture_majority == manufacture_majority
            && staff.clone().eq(self.staff.iter().copied())
        {
            return;
        }
        self.staff.clear();
        if !roster.overlap && frame.morale_layout_revision != 0 {
            self.staff.extend(staff);
        }
        self.two_robots = two_robots;
        self.manufacture_majority = manufacture_majority;
        self.catnip = 0.;
        self.drink = 0.;
        let control = frame.control.iter().filter_map(|id| roster.get(id));
        let active = control
            .clone()
            .filter(|slot| slot.active)
            .filter_map(|slot| frame.op(&slot.op.char_id));
        let present = control.map(|slot| slot.op);
        let mut bonus: f64 = 0.;
        let mut has_rathalos = false;
        for op in active.clone() {
            // Providers must be active. Team counts include exhausted central occupants.
            match op.name.as_str() {
                "麒麟R夜刀" => self.catnip = 8.,
                "火龙S黑角" => has_rathalos = true,
                "战车" if op.has("control_mp_bd[010]") => {
                    self.drink = present
                        .clone()
                        .filter(|op| op.identity("teamId", "student"))
                        .count() as f64;
                }
                _ => {}
            }
            for skill in op
                .skills
                .iter()
                .filter(|skill| skill.room_type == "CONTROL")
            {
                let value = match skill.buff_id.as_str() {
                    "control_prod_spd[000]" | "control_prod_spd[1000]" => 2.,
                    "control_token_prod_spd3[000]" => {
                        if active.clone().any(|other| {
                            other.char_id != "char_1044_hsgma2" && other.identity("groupId", "lgd")
                        }) {
                            3.
                        } else {
                            0.
                        }
                    }
                    "control_token_prod_spd2[000]" => {
                        if active
                            .clone()
                            .any(|other| other.char_id != op.char_id && other.tag("monsterHunter"))
                        {
                            2.
                        } else {
                            0.
                        }
                    }
                    "control_token_prod_spd[000]" => {
                        if two_robots {
                            2.
                        } else {
                            0.
                        }
                    }
                    _ if op.char_id == "char_2027_wang" => {
                        if manufacture_majority {
                            2.
                        } else {
                            0.
                        }
                    }
                    _ => static_manufacture_bonus(&skill.description),
                };
                bonus = bonus.max(value);
            }
        }
        if has_rathalos {
            self.catnip += 2. * present.filter(|op| op.tag("monsterHunter")).count() as f64;
        }
        self.bonus = bonus;
    }

    fn publish(&self, global: &mut Global) {
        global.wood_catnip = self.catnip;
        global.ursu_special_drink = self.drink;
        global.central_manufacture_bonus = self.bonus;
        let details = &mut global.central_manufacture_details;
        if self.bonus > 0. {
            let text = match self.bonus {
                2. => "控制中枢：全局制造 +2%（同类取最高）",
                3. => "控制中枢：全局制造 +3%（同类取最高）",
                other => &format!("控制中枢：全局制造 +{other}%（同类取最高）"),
            };
            write_id(details, 0, text);
            details.truncate(1);
        } else {
            details.clear();
        }
    }
}

#[derive(Clone, Copy, Default, PartialEq)]
struct WorkLinks {
    kirara_divisor: f64,
    eunectes: bool,
    rosmontis: bool,
    ebenholz: bool,
    whisperain: bool,
    bassline: bool,
    dusk: bool,
    ling: bool,
    pozemka: bool,
    extra_recruit_slots: i32,
    base_fireworks: f64,
    fireworks_per_resident: bool,
    sui: f64,
    monster_cuisine: f64,
    thought_chain: f64,
    resonance: f64,
}

impl WorkLinks {
    fn fireworks(&self, residents: i32) -> f64 {
        if self.fireworks_per_resident {
            self.base_fireworks + residents as f64
        } else {
            self.base_fireworks
        }
    }
}

// Write details in place. Their public order and presence, including "+0"
// entries and thought-chain sources without Rosmontis, match globalContext.ts.
struct Contributions<'a> {
    output: &'a mut Resource,
    count: usize,
    total: f64,
}

impl<'a> Contributions<'a> {
    fn new(output: &'a mut Resource, initial: Option<&Resource>) -> Self {
        let mut count = 0;
        let mut total = 0.;
        if let Some(resource) = initial {
            total = resource.derived;
            for text in &resource.details {
                write_id(&mut output.details, count, text);
                count += 1;
            }
        }
        Self {
            output,
            count,
            total,
        }
    }
    fn add(&mut self, provider: &str, value: i32) {
        self.total += value as f64;
        number_detail(&mut self.output.details, self.count, provider, value);
        self.count += 1;
    }
    fn finish(self, configured: f64) {
        self.output.details.truncate(self.count);
        self.output.set(self.total, configured);
    }
}

fn number_detail(details: &mut Vec<String>, idx: usize, prefix: &str, value: i32) {
    if details.len() == idx {
        details.push(String::with_capacity(prefix.len() + 4));
    }
    let text = &mut details[idx];
    text.clear();
    text.push_str(prefix);
    write!(text, "{value}").unwrap();
}

fn dorm_resources(
    residents: i32,
    dorms: &[DormSources],
    sources: &Sources,
    links: &WorkLinks,
    global: &mut Global,
) {
    let mut perception = Contributions::new(&mut global.perception_information, None);
    let mut cuisine = 0.;
    let mut dream_layers = 0.;
    if links.rosmontis {
        perception.add("迷迭香 +", residents);
    }
    if links.ebenholz {
        perception.add("黑键 +", residents);
    }
    if links.whisperain {
        perception.add("絮雨 +", links.extra_recruit_slots * 10);
    }

    for dorm in dorms {
        let level = dorm.level;
        if dorm.providers & IRIS != 0 && sources.iris {
            dream_layers += level as f64;
            if sources.iris_perception {
                perception.add("爱丽丝 +", level);
            }
        }
        if dorm.providers & CZERNY != 0 && sources.czerny {
            perception.add("车尔尼 +", level);
        }
        if dorm.providers & SENSHI != 0 && sources.senshi {
            cuisine += level as f64;
        }
    }
    if links.dusk {
        perception.add("夕 +", 10);
    }
    if links.ling {
        perception.add("令 +", 10);
    }
    perception.finish(0.);
    global.dream_layers = dream_layers;
    global.monster_cuisine = if links.monster_cuisine > 0. {
        links.monster_cuisine
    } else {
        cuisine
    };

    let info = &global.perception_information;
    global.thought_chain.details.clone_from(&info.details);
    global.thought_chain.set(
        if links.rosmontis { info.derived } else { 0. },
        links.thought_chain,
    );

    let mut resonance =
        Contributions::new(&mut global.silent_resonance, links.ebenholz.then_some(info));
    for dorm in dorms {
        if dorm.providers & VIRTUOSA != 0 {
            resonance.add("塑心 +", dorm.residents);
        }
    }
    if links.bassline {
        resonance.add("深律 +", links.extra_recruit_slots * 15);
    }
    resonance.finish(links.resonance);
}

fn gold_lines(
    physical: f64,
    durin: f64,
    kirara_divisor: f64,
    configured: f64,
    global: &mut Global,
) {
    let kirara = if kirara_divisor > 0. {
        (physical / kirara_divisor).floor() * 2.
    } else {
        0.
    };
    global.physical_gold_production_lines = physical;
    global.durin_gold_production_lines = durin;
    let gold = &mut global.gold_production_lines;
    gold.set(
        physical + durin + kirara,
        if configured > 0. {
            physical + configured
        } else {
            0.
        },
    );
    number_detail(&mut gold.details, 0, "实体赤金线 ", physical as i32);
    number_detail(&mut gold.details, 1, "鸿雪虚拟线 ", durin as i32);
    number_detail(&mut gold.details, 2, "绮良虚拟线 ", kirara as i32);
    if configured > 0. {
        write_id(
            &mut gold.details,
            3,
            &format!("额外赤金线合计 {}", crate::js_number(configured)),
        );
    } else {
        number_detail(
            &mut gold.details,
            3,
            "额外赤金线合计 ",
            (durin + kirara) as i32,
        );
    }
    gold.details.truncate(4);
}

#[derive(Default)]
struct Projection {
    layout: u64,
    catalog: Option<Arc<catalog::Catalog>>,
    host: bool,
    sources: Sources,
    residents: i32,
    control: ControlSnapshot,
    roster: Roster,
    links: WorkLinks,
    spare_ids: Vec<String>,
}

impl Projection {
    fn same_layout(&self, frame: &Frame) -> bool {
        frame.morale_layout_revision != 0
            && self.layout == frame.morale_layout_revision
            && self
                .catalog
                .as_ref()
                .is_some_and(|catalog| Arc::ptr_eq(catalog, &frame.catalog))
    }

    fn finish(
        &mut self,
        frame: &Frame,
        global: &mut Global,
        links: WorkLinks,
        dorm_only: bool,
        reuse: bool,
    ) {
        self.roster.publish(global, dorm_only, &mut self.spare_ids);
        global.sui_facilities = if links.sui > 0. {
            links.sui
        } else {
            self.roster.counts.sui as f64
        };
        let residents = frame.dormitory_occupant_count;
        global.worldly_fireworks = links.fireworks(residents);

        // Ordinary bed swaps cannot affect dorm resources except through
        // Rosmontis and Ebenholz. Virtuosa's own room count is in DormSources.
        if !reuse
            || self.roster.dorm_sources_changed
            || self.links != links
            || (self.residents != residents && (links.rosmontis || links.ebenholz))
        {
            dorm_resources(residents, &self.roster.dorms, &self.sources, &links, global);
        }
        let physical = self.roster.physical_gold;
        let durin = if links.pozemka {
            self.roster.counts.durin.min(4) as f64
        } else {
            0.
        };
        if !reuse
            || physical != global.physical_gold_production_lines
            || durin != global.durin_gold_production_lines
            || self.links.kirara_divisor != links.kirara_divisor
        {
            gold_lines(
                physical,
                durin,
                links.kirara_divisor,
                self.sources.extra_gold,
                global,
            );
        }
        self.links = links;
        self.residents = residents;
    }
}

/// Private scratch storage for one simulator-owned projection. A copied
/// global has the same public values and starts with independent scratch.
#[derive(Default)]
pub struct RebuildCache(Option<Box<Projection>>);
impl Clone for RebuildCache {
    fn clone(&self) -> Self {
        Self::default()
    }
}
impl std::fmt::Debug for RebuildCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("RebuildCache")
    }
}

// Standalone projections can supply or edit the public presence list directly.
// Only the host gives physical placements a nonzero layout and evaluation epoch.
fn host_counts(frame: &Frame) -> Option<&Counts> {
    let cache = frame.global.cache.0.as_deref()?;
    (frame.revision != 0
        && cache.same_layout(frame)
        && cache.roster.slots.len() == frame.global.present_operators.len())
    .then_some(&cache.roster.counts)
}

pub(crate) fn present_wandering(frame: &Frame, host: bool) -> usize {
    if host && let Some(counts) = host_counts(frame) {
        counts.wandering.min(4)
    } else {
        frame
            .global
            .present_operators
            .iter()
            .filter(|id| crate::dorm::wandering_medic(id))
            .take(4)
            .count()
    }
}

pub(crate) fn present_sui(frame: &Frame, host: bool) -> usize {
    if host && let Some(counts) = host_counts(frame) {
        counts.present_sui.min(4)
    } else {
        frame
            .global
            .present_operators
            .iter()
            .filter(|id| frame.op(id).is_some_and(|op| op.sui))
            .take(4)
            .count()
    }
}

/// Only the dorm occupants and their total may change. The host verifies
/// work placements, activity, products, levels, overrides and morale bands.
/// A duplicate can turn a zero-morale worker into a provider, so any overlap
/// requires the full resolution order, including on the following frame.
pub fn rebuild_dorms(frame: &Frame, mut previous: Global) -> Global {
    if let Some(mut cache) = previous.cache.0.take() {
        if !cache.roster.overlap && cache.same_layout(frame) {
            cache.roster.refresh_dorms(frame);
            if !cache.roster.overlap {
                cache.finish(frame, &mut previous, cache.links, true, cache.host);
                previous.cache.0 = Some(cache);
                return previous;
            }
        }
        previous.cache.0 = Some(cache);
    }
    let host = previous.cache.0.as_ref().is_some_and(|cache| cache.host);
    resolve(frame, Some(&frame.active), previous, host)
}

fn resolve(frame: &Frame, active: Option<&Set>, mut global: Global, host: bool) -> Global {
    let mut cache = global.cache.0.take().unwrap_or_default();
    let same_layout = cache.same_layout(frame);
    let reuse = host && cache.host && same_layout;
    if !reuse {
        cache.sources = Sources::compile(frame);
    }
    cache.host = host;
    if !same_layout {
        cache.layout = frame.morale_layout_revision;
        cache.catalog = (cache.layout != 0).then(|| frame.catalog.clone());
    }
    let roster = &mut cache.roster;
    let reuse_control = same_layout && !roster.overlap;
    roster.refresh(frame, active);
    let sources = &cache.sources;
    let links = sources.links(frame, roster);
    let (stations, robots) = power_stations(frame, roster, sources.greyy, links.eunectes);
    global.effective_power_stations = stations;
    global.drone_capacity = sources.drone_capacity;
    global.trade_station_count = sources.trade_stations;
    global.engineering_robots = sources.engineering_robots;
    global.unquantified_control_skills.clear();
    let training = frame.facility("training").iter().map(String::as_str).chain(
        frame.resources["trainingOperatorIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str()),
    );
    let mut count = 0;
    for id in training {
        write_id(&mut global.training_operator_ids, count, id);
        count += 1;
    }
    global.training_operator_ids.truncate(count);
    cache.control.update(
        frame,
        roster,
        reuse_control,
        robots >= 2,
        sources.manufacture_stations
            > global.trade_station_count + global.effective_power_stations.physical,
    );
    cache.control.publish(&mut global);
    // A tentative dorm refresh may already have observed a duplicate before
    // falling back here. Recompute contributions if that scan changed its inputs.
    cache.finish(frame, &mut global, links, false, reuse && reuse_control);
    if active.is_some() {
        global.cache.0 = Some(cache);
    }
    global
}

#[cfg(test)]
mod tests;
