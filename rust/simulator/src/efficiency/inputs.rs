//! Inputs that can change without moving the crew. Keep the selectors beside
//! the compiled roster, so a swap in one dorm need not inspect every skill.
//! Scalars are compared bit-for-bit. Only the rules use their numeric values.

use super::{dorm_levels, is_warmup_skill, justice_knight_supports_wild_mane};
use crate::{Frame, Room, Set, catalog};
use std::sync::LazyLock;

#[derive(Clone, Copy, PartialEq)]
enum Source {
    ManufactureBonus,
    PowerStations,
    TradeStations,
    Robots,
    Catnip,
    Drink,
    Cuisine,
    Fireworks,
    Dream,
    GoldLines,
    Sui,
    Elite,
    Drones,
    Thought,
    Resonance,
    DormLevels,
    Training,
    Reception,
    Jaye,
    Totter,
    JusticeKnight,
    Rhine,
    Temporal,
}

impl Source {
    fn value(self, frame: &Frame, room: &Room) -> u64 {
        let g = &frame.global;
        match self {
            Self::ManufactureBonus => g.central_manufacture_bonus,
            Self::PowerStations => g.effective_power_stations.count,
            Self::TradeStations => g.trade_station_count,
            Self::Robots => g.engineering_robots,
            Self::Catnip => g.wood_catnip,
            Self::Drink => g.ursu_special_drink,
            Self::Cuisine => g.monster_cuisine,
            Self::Fireworks => g.worldly_fireworks,
            Self::Dream => g.dream_layers,
            Self::GoldLines => g.gold_production_lines.effective,
            Self::Sui => g.sui_facilities,
            Self::Elite => g.elite_facilities,
            Self::Drones => g.drone_capacity,
            Self::Thought => g.thought_chain.effective,
            Self::Resonance => g.silent_resonance.effective,
            Self::DormLevels => dorm_levels(frame),
            Self::Training => f64::from(frame.level("training")),
            Self::Reception => f64::from(frame.level("reception")),
            Self::Jaye => return u64::from(frame.jaye_elite0),
            Self::Totter => frame.mood("char_4062_totter"),
            Self::Temporal => return u64::from(frame.temporal.contains(&room.id)),
            Self::JusticeKnight => return u64::from(justice_knight_supports_wild_mane(frame)),
            Self::Rhine => {
                // Identity is independent of skill stage. Presence includes
                // inactive operators and is already deduplicated by Global.
                static RHINE: LazyLock<Set> = LazyLock::new(|| {
                    catalog::all()
                        .values()
                        .filter(|op| op.identity("groupId", "rhine"))
                        .map(|op| op.char_id.clone())
                        .collect()
                });
                let members = &*RHINE;
                return g
                    .present_operators
                    .iter()
                    .filter(|id| members.contains(*id))
                    .take(5)
                    .count() as u64;
            }
        }
        .to_bits()
    }

    /// Dorm duplicates can change the precedence of physical placements in
    /// global resources. Refresh those too, including the central bonus.
    fn fixed_during_dorm_swap(self) -> bool {
        matches!(
            self,
            Self::TradeStations
                | Self::Robots
                | Self::Drones
                | Self::DormLevels
                | Self::Training
                | Self::Reception
                | Self::Jaye
                | Self::JusticeKnight
        )
    }
}

#[derive(Default)]
pub(super) struct Inputs {
    sources: Vec<Source>,
    pub(super) warmup: bool,
    pub(super) external: bool,
    pub(super) control: bool,
}

impl Inputs {
    fn add(&mut self, source: Source) {
        if !self.sources.contains(&source) {
            self.sources.push(source);
        }
    }

    pub(super) fn compile(f: &Frame, room: &Room) -> Self {
        use Source::*;
        let mut inputs = Self::default();
        let target = match room.kind.as_str() {
            "manufacture" => {
                inputs.add(ManufactureBonus);
                inputs.control = true;
                "MANUFACTURE"
            }
            "trading" => {
                inputs.control = true;
                "TRADING"
            }
            "power" => "POWER",
            _ => {
                inputs.external = true;
                return inputs;
            }
        };
        for id in &room.operator_ids {
            let Some(op) = f.op(id) else { continue };
            if target == "MANUFACTURE" {
                // Gladiia can grant a bonus to an exhausted hunter.
                inputs.external |= op.identity("groupId", "abyssal");
            }
            if !f.active.contains(id) {
                continue;
            }
            if target == "MANUFACTURE" {
                if op.name == "野鬃" {
                    inputs.add(JusticeKnight);
                }
                if id == "char_4062_totter" {
                    inputs.add(Totter);
                }
            }
            for skill in op.skills.iter().filter(|s| s.room_type == target) {
                let buff = skill.buff_id.as_str();
                if is_warmup_skill(buff) {
                    inputs.warmup = true;
                    inputs.add(Temporal);
                }
                if skill.rule.per_power_station.is_some() {
                    inputs.add(PowerStations);
                }
                if skill.rule.per_trade_station.is_some() {
                    inputs.add(TradeStations);
                }
                match buff {
                    "manu_prod_spd_bd[010]" | "manu_prod_spd_bd[000]" => inputs.add(Thought),
                    "trade_ord_spd_bd[010]" | "trade_ord_spd_bd[000]" => inputs.add(Resonance),
                    "manu_prod_bd[000]" => inputs.add(Drink),
                    "manu_prod_spd&limit&bd[000]" | "trade_ord_spd&limit&bd[000]" => {
                        inputs.add(Catnip)
                    }
                    "manu_prod_spd_bd[400]" | "trade_ord_spd_bd[100]" => inputs.add(Cuisine),
                    "manu_prod_spd_bd[300]"
                    | "manu_prod_spd_bd[200]"
                    | "manu_prod_spd_bd[201]"
                    | "manu_cost[000]"
                    | "trade_ord_spd_bd_n2[000]" => inputs.add(Fireworks),
                    "manu_prod_spd_bd[110]" | "manu_prod_spd_bd[100]" => inputs.add(Robots),
                    "manu_formula_spd&dorm&lv[000]"
                    | "trade_ord_spd&dorm&lv[010]"
                    | "trade_ord_spd&dorm&lv[000]"
                    | "power_rec_spd&dorm&lv[000]" => inputs.add(DormLevels),
                    "manu_prod_spd_train&lv[000]" => inputs.add(Training),
                    "trade_ord_spd&meet[010]" | "trade_ord_spd&meet[000]" => inputs.add(Reception),
                    "trade_ord_spd&tag[010]" => inputs.add(Elite),
                    "trade_ord_spd&tag[020]" => inputs.add(Sui),
                    "trade_ord_spd&limit&bd[002]" => inputs.add(Dream),
                    "trade_ord_spd&gold[100]"
                    | "trade_ord_spd&gold[010]"
                    | "trade_ord_spd&gold[000]" => inputs.add(GoldLines),
                    "trade_ord_limit_diff[000]" => inputs.add(Jaye),
                    "power_rec_drone[000]" => inputs.add(Drones),
                    "power_rec_spd_P[000]" => inputs.control = true,
                    "manu_formula_spd&cost_bd[100]" if room.product == "gold" => inputs.add(Rhine),
                    // The remaining cross-room rules inspect specific IDs or
                    // recipes. Do not infer them from aggregate resources.
                    "manu_prod_spd&bd[000]"
                    | "manu_formula_spd&cost_bd[000]"
                    | "manu_formula_spd_P[000]"
                    | "manu_token_prod_spd[010]"
                    | "manu_token_prod_spd[000]"
                    | "trade_ord_spd&formula[000]"
                    | "trade_ord_par&per[001]"
                    | "trade_ord_spd_ext[000]"
                    | "trade_ord_spd_ext[001]"
                    | "trade_ord_spd_ext[020]"
                    | "trade_ord_spd_ext[021]"
                    | "trade_ord_spd&limit_tag[000]"
                    | "power_rec_spd_P2[999]"
                    | "power_rec_rhine[000]"
                    | "power_rec_spd_ext&faction[000]"
                    | "power_rec_spd_ext&tag[000]"
                    | "power_rec_spd_P[001]" => inputs.external = true,
                    _ => (),
                }
            }
        }
        inputs
    }

    /// The first three fields of each key identify its crew, control-room
    /// staff and audience. The rest are the exact ordered skill inputs.
    pub(super) fn refresh(
        &self,
        f: &Frame,
        room: &Room,
        key: &mut Vec<u64>,
        dorm_only: bool,
    ) -> bool {
        key.resize(self.sources.len() + 3, 0);
        let mut changed = false;
        for (source, old) in self.sources.iter().zip(&mut key[3..]) {
            if dorm_only && source.fixed_during_dorm_swap() {
                continue;
            }
            let next = source.value(f, room);
            changed |= *old != next;
            *old = next;
        }
        changed
    }
}
