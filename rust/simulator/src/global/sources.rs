//! Fixed lookups for one operator inventory and schedule configuration.
//! The selected stage is constant within a host projection. Placement and
//! activity remain dynamic, including during partially completed transfers.

use super::{DUSK, Frame, LING, Placement, Roster, WorkLinks, catalog};

#[derive(Clone, Copy, Default)]
struct Provider {
    index: usize,
    facility: u8,
}

impl Provider {
    fn new(id: &str, placement: Placement) -> Self {
        Self {
            index: catalog::all().get_index_of(id).unwrap_or(usize::MAX),
            facility: placement.bit(),
        }
    }

    fn unlocked(f: &Frame, id: &str, placement: Placement, skill: &str) -> Self {
        if f.has(id, skill) {
            Self::new(id, placement)
        } else {
            Self::default()
        }
    }

    #[inline]
    fn working(self, roster: &Roster) -> bool {
        roster
            .positions
            .get(self.index)
            .and_then(|&pos| roster.slots.get(pos))
            .is_some_and(|slot| slot.active && slot.facilities & self.facility != 0)
    }
}

#[derive(Default)]
struct Fireworks {
    ling: Provider,
    dusk: Provider,
    chyue: Provider,
    mulberry: Provider,
    mr_nothing: Provider,
    configured: f64,
    extra_recruit_slots: i32,
}

impl Fireworks {
    fn compile(f: &Frame) -> Self {
        use Placement::*;
        Self {
            ling: Provider::unlocked(f, LING, Control, "control_costToBD[000]"),
            dusk: Provider::new(DUSK, Control),
            chyue: Provider::new("char_2024_chyue", Control),
            mulberry: Provider::unlocked(f, "char_473_mberry", Office, "hire_spd_bd_n1_n1[200]"),
            mr_nothing: Provider::unlocked(
                f,
                "char_455_nothin",
                Trading,
                "trade_ord_spd_bd_n2[000]",
            ),
            configured: f.resource("worldlyFireworks"),
            extra_recruit_slots: (f.level("office") - 1).max(0),
        }
    }

    fn read(&self, f: &Frame, roster: &Roster, links: &mut WorkLinks) {
        let ling = self.ling.working(roster).then(|| f.mood(LING));
        let dusk = self.dusk.working(roster).then(|| f.mood(DUSK));
        links.ling = ling.is_some_and(|m| m <= 12.);
        links.dusk = dusk.is_some_and(|m| m > 12.);
        links.extra_recruit_slots = self.extra_recruit_slots;
        if self.configured > 0. {
            links.base_fireworks = self.configured;
            return;
        }
        let mut base = 0.;
        if ling.is_some_and(|m| m > 12.) {
            base += 15.;
        }
        if dusk.is_some_and(|m| m <= 12.) {
            base += 15.;
        }
        if self.chyue.working(roster) {
            // Working slots include duplicates, unlike the per-room Sui count.
            let count = roster
                .slots
                .iter()
                .filter(|s| s.active)
                .map(|s| s.sui_work_slots)
                .sum::<usize>();
            base += count.min(5) as f64 * 5.;
        }
        if self.mulberry.working(roster) {
            base += self.extra_recruit_slots as f64 * 10.;
        }
        links.base_fireworks = base;
        links.fireworks_per_resident = self.mr_nothing.working(roster);
    }
}

pub(super) fn morale_fireworks(f: &Frame, roster: &Roster) -> f64 {
    let mut links = WorkLinks::default();
    Fireworks::compile(f).read(f, roster, &mut links);
    links.fireworks(f.dormitory_occupant_count)
}

#[derive(Default)]
pub(super) struct Sources {
    fireworks: Fireworks,
    rosmontis: Provider,
    ebenholz: Provider,
    whisperain: Provider,
    bassline: Provider,
    pozemka: Provider,
    kirara: Provider,
    kirara_divisor: f64,
    eunectes: Provider,
    pub(super) greyy: bool,
    pub(super) iris: bool,
    pub(super) iris_perception: bool,
    pub(super) czerny: bool,
    pub(super) senshi: bool,
    pub(super) extra_gold: f64,
    pub(super) drone_capacity: f64,
    pub(super) engineering_robots: f64,
    pub(super) trade_stations: f64,
    pub(super) manufacture_stations: f64,
    defaults: WorkLinks,
}

impl Sources {
    pub(super) fn compile(f: &Frame) -> Self {
        use Placement::*;
        let mut manufacture = 0.;
        let mut trade = 0.;
        let mut levels = f.levels.get("central").copied().unwrap_or(5);
        for room in &f.rooms {
            levels += room.level;
            match room.kind.as_str() {
                "manufacture" => manufacture += 1.,
                "trading" => trade += 1.,
                _ => {}
            }
        }
        for kind in ["reception", "office", "training", "workshop", "recycle"] {
            levels += f.level(kind);
        }
        levels += f.dorms.iter().map(|dorm| dorm.level).sum::<i32>();
        Self {
            fireworks: Fireworks::compile(f),
            rosmontis: Provider::new("char_391_rosmon", Manufacture),
            ebenholz: Provider::new("char_4046_ebnhlz", Trading),
            whisperain: Provider::unlocked(f, "char_436_whispr", Office, "hire_spd_bd_n1[000]"),
            bassline: Provider::unlocked(f, "char_4109_baslin", Office, "hire_spd_bd_n1_n1[300]"),
            pozemka: Provider::unlocked(
                f,
                "char_4055_bgsnow",
                Trading,
                "trade_ord_line_durin[010]",
            ),
            kirara: Provider::new("char_478_kirara", Trading),
            kirara_divisor: if f.has("char_478_kirara", "trade_ord_line_gold[010]") {
                2.
            } else {
                4.
            },
            eunectes: Provider::unlocked(f, "char_416_zumama", Control, "control_pow_bot[000]"),
            greyy: f.has("char_1027_greyy2", "power_count[000]"),
            iris: f.has("char_338_iris", "dorm_rec_bd_n1_n2[000]"),
            iris_perception: f.has("char_338_iris", "dorm_rec_bd_n1[000]"),
            czerny: f.has("char_4047_pianst", "dorm_rec_bd_n1[100]"),
            senshi: f.has("char_4143_sensi", "dorm_rec_bd_dungeon[000]"),
            extra_gold: f.resource("additionalGoldProductionLines"),
            drone_capacity: f.resource("droneCapacity"),
            engineering_robots: levels.min(64) as f64,
            trade_stations: trade,
            manufacture_stations: manufacture,
            defaults: WorkLinks {
                sui: f.resource("suiFacilities"),
                monster_cuisine: f.resource("monsterCuisine"),
                thought_chain: f.resource("manufacturePerceptionInformation"),
                resonance: f.resource("tradingPerceptionInformation"),
                ..Default::default()
            },
        }
    }

    pub(super) fn links(&self, f: &Frame, roster: &Roster) -> WorkLinks {
        let mut links = WorkLinks {
            rosmontis: self.rosmontis.working(roster),
            ebenholz: self.ebenholz.working(roster),
            whisperain: self.whisperain.working(roster),
            bassline: self.bassline.working(roster),
            pozemka: self.pozemka.working(roster),
            kirara_divisor: if self.kirara.working(roster) {
                self.kirara_divisor
            } else {
                0.
            },
            eunectes: self.eunectes.working(roster),
            ..self.defaults
        };
        self.fireworks.read(f, roster, &mut links);
        links
    }
}
