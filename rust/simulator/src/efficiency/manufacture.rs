//! Manufacturing line productivity, warehouse effects and control grants.

use super::{
    active, dorm_levels, enthusiasm, in_rooms, justice_knight_supports_wild_mane, present,
    temporal, unquantified, work_platform,
};
use crate::{
    Evaluation, Frame, Room,
    catalog::{self, Operator, Skill},
};

struct Factory<'a> {
    frame: &'a Frame,
    room: &'a Room,
    providers: &'a [&'a Operator],
}

fn automation(op: &Operator) -> bool {
    op.skills
        .iter()
        .any(|s| s.room_type == "MANUFACTURE" && s.rule.automation)
}

/// Signed warehouse bonus. Production adds the physical room's base capacity.
pub fn manufacturing_capacity(frame: &Frame, room: &Room) -> f64 {
    if room.kind != "manufacture" {
        return 0.;
    }
    let providers = active(frame, &room.operator_ids);
    Factory {
        frame,
        room,
        providers: &providers,
    }
    .capacity()
}

impl Factory<'_> {
    fn class_count(&self, class: &str) -> f64 {
        let skills = self
            .providers
            .iter()
            .flat_map(|op| &op.skills)
            .filter(|s| s.room_type == "MANUFACTURE");
        let convert = class == "标准化" && skills.clone().any(|s| s.rule.converts_to_standard);
        skills
            .filter(|s| {
                let name = s.rule.class.as_deref();
                name == Some(class) || (convert && matches!(name, Some("莱茵科技" | "红松骑士团")))
            })
            .count() as f64
    }

    fn warehouse(&self, op: &Operator, skill: &Skill) -> f64 {
        let exp = self.room.product == "exp";
        match skill.buff_id.as_str() {
            "manu_prod_bd[000]" => self.frame.global.ursu_special_drink * 2.,
            "manu_skill_limit[000]" => self.class_count("莱茵科技") * 5.,
            "manu_prod_spd&manu[000]" | "manu_prod_spd&manu[100]" => {
                self.room.operator_ids.len() as f64 * 5.
            }
            "manu_formula_limit[0000]" => {
                if exp {
                    12.
                } else {
                    0.
                }
            }
            "manu_formula_limit[010]" => {
                if exp {
                    15.
                } else {
                    0.
                }
            }
            "manu_formula_limit[020]" => {
                if exp {
                    4.
                } else {
                    0.
                }
            }
            id if id == "manu_prod_spd_addition&cost[000]"
                || (op.char_id == "char_4062_totter" && skill.name == "窗外雪啸") =>
            {
                if 24. - self.frame.mood(&op.char_id) > 12. {
                    6.
                } else {
                    0.
                }
            }
            _ => skill.rule.warehouse,
        }
    }

    fn personal_capacity(&self, op: &Operator) -> f64 {
        op.skills
            .iter()
            .filter(|s| s.room_type == "MANUFACTURE")
            .map(|s| self.warehouse(op, s))
            .sum()
    }

    fn capacity(&self) -> f64 {
        self.providers
            .iter()
            .map(|op| self.personal_capacity(op))
            .sum()
    }

    /// Returns the resolved skill value and whether facility counts protect it
    /// from automation and exclude it from Waai Fu's copy.
    fn bonus(
        &self,
        op: &Operator,
        skill: &Skill,
        time: &mut temporal::Builder<'_>,
    ) -> Option<(f64, bool)> {
        let frame = self.frame;
        let global = &frame.global;
        let product = self.room.product.as_str();
        let gold = product == "gold";
        let exp = product == "exp";
        let buff = skill.buff_id.as_str();
        let rule = &skill.rule;
        let mut facility = false;
        let mut value = match buff {
            "manu_prod_spd&bd[000]" => {
                let count = present(frame).filter(|o| o.tag("sees")).take(4).count();
                20. + count as f64 * 5.
            }
            "manu_prod_spd&manu[100]" => {
                self.room
                    .operator_ids
                    .iter()
                    .filter(|id| frame.op(id).is_some())
                    .count() as f64
                    * 10.
            }
            "manu_prod_spd&limit&bd[000]" => 5. + global.wood_catnip,
            "manu_formula_spd&bd[001]" | "manu_formula_spd&bd[000]" => {
                if !exp {
                    0.
                } else if buff == "manu_formula_spd&bd[001]"
                    && self
                        .providers
                        .iter()
                        .any(|p| p.char_id != op.char_id && p.identity("teamId", "student"))
                {
                    40.
                } else {
                    30.
                }
            }
            "manu_prod_spd_bd[400]" => global.monster_cuisine,
            "manu_formula_spd&dorm&lv[000]" => {
                facility = true;
                if gold { dorm_levels(frame) } else { 0. }
            }
            "manu_formula_spd&cost_bd[100]" => {
                if gold {
                    present(frame)
                        .filter(|p| p.identity("groupId", "rhine"))
                        .take(5)
                        .count() as f64
                        * 3.
                } else {
                    0.
                }
            }
            "manu_prod_spd_bd[300]" => (global.worldly_fireworks / 3.).floor(),
            "manu_prod_spd_train&lv[000]" => {
                facility = true;
                (f64::from(frame.level("training")) * 10.).min(30.)
            }
            "manu_token_prod_spd[010]" | "manu_token_prod_spd[000]" => {
                facility = true;
                if gold {
                    let count = in_rooms(frame, "power")
                        .filter(|id| work_platform(id) && frame.active.contains(*id))
                        .count();
                    let rate = if buff == "manu_token_prod_spd[010]" {
                        10.
                    } else {
                        5.
                    };
                    count as f64 * rate
                } else {
                    0.
                }
            }
            "manu_prod_spd&fraction[000]" => {
                self.providers
                    .iter()
                    .filter(|o| o.identity("teamId", "reserve1"))
                    .count() as f64
                    * 10.
            }
            "manu_formula_spd_P[000]" => {
                if exp
                    && in_rooms(frame, "trading")
                        .any(|id| frame.op(id).is_some_and(|o| o.name == "古米"))
                {
                    35.
                } else {
                    0.
                }
            }
            "manu_prod_spd_bd[200]" => (global.worldly_fireworks / 5.).floor(),
            "manu_prod_spd_bd[201]" => (global.worldly_fireworks / 5.).floor() * 2.,
            "manu_formula_spd&cost_bd[000]" => {
                if gold {
                    present(frame)
                        .filter(|p| p.identity("groupId", "blacksteel"))
                        .take(3)
                        .count() as f64
                        * 2.
                } else {
                    0.
                }
            }
            "manu_prod_spd_bd[110]" => (global.engineering_robots / 8.).floor() * 5.,
            "manu_prod_spd_bd[100]" => (global.engineering_robots / 16.).floor() * 5.,
            // Bubble converts each person's positive increase separately and
            // overrides Vermeil, who otherwise converts the signed room total.
            "manu_prod_spd_variable3[000]" => self
                .providers
                .iter()
                .map(|p| {
                    let increase = self.personal_capacity(p).max(0.);
                    if increase > 16. {
                        increase * 3.
                    } else {
                        increase
                    }
                })
                .sum(),
            "manu_prod_spd_variable[000]" => {
                if self
                    .providers
                    .iter()
                    .any(|o| o.has("manu_prod_spd_variable3[000]"))
                {
                    0.
                } else {
                    self.capacity() * 2.
                }
            }
            "manu_prod_spd_bd[010]" => global.thought_chain.effective.floor(),
            "manu_prod_spd_bd[000]" => (global.thought_chain.effective / 2.).floor(),
            // Resources, delayed copy, and morale are accounted for separately.
            "manu_bd_to_bd[000]"
            | "manu_constrLv[000]"
            | "manu_prod_spd_bd_n1[000]"
            | "manu_prod_spd_variable2[000]"
            | "manu_cost_all[000]" => 0.,
            "manu_cost[000]" if global.worldly_fireworks != 0. || self.providers.len() > 1 => 0.,
            _ if let Some(stable) = rule.stable_manufacture => {
                time.value(&op.char_id, buff, stable)
            }
            _ if rule.manufacture.is_none()
                && (rule.warehouse_text
                    || buff == "manu_skill_limit[000]"
                    || self.warehouse(op, skill) != 0.) =>
            {
                0.
            }
            _ if op.char_id == "char_4062_totter" && skill.name == "模糊视线" => {
                let gap = (24. - frame.mood(&op.char_id)).max(0.);
                30. - (gap / 4.).floor() * 5.
            }
            _ if op.char_id == "char_4062_totter" && skill.name == "窗外雪啸" => {
                if 24. - frame.mood(&op.char_id) > 12. {
                    10.
                } else {
                    0.
                }
            }
            _ if let Some(rate) = rule.per_power_station => {
                facility = true;
                global.effective_power_stations.count * rate
            }
            _ if let Some(rate) = rule.per_trade_station => {
                facility = true;
                if !rule.gold || gold {
                    global.trade_station_count * rate
                } else {
                    0.
                }
            }
            _ if let Some((target, direct)) = rule.manufacture => {
                if target.is_empty() || product == target {
                    direct
                } else {
                    0.
                }
            }
            _ if rule.per_class.is_some()
                || rule.named_manufacture.is_some()
                || rule.converts_to_standard
                || (rule.gold && !gold)
                || (rule.exp && !exp)
                || (rule.fragment && product != "fragment") =>
            {
                0.
            }
            _ => return None,
        };
        if let Some((class, rate)) = &rule.per_class {
            value += self.class_count(class) * rate;
        }
        if let Some((target, amount)) = &rule.named_manufacture
            && (!rule.gold || gold)
            && (!rule.exp || exp)
            && (!rule.fragment || product == "fragment")
            && self.providers.iter().any(|p| p.name == target.as_ref())
        {
            value += amount;
        }
        Some((value, facility))
    }
}

impl Factory<'_> {
    /// Gladiia checks physical hunters, including exhausted beneficiaries.
    /// Each hunter counts once across all factories, capped per room.
    fn abyssal_grant(&self, rate: f64) -> f64 {
        let beneficiaries = self
            .room
            .operator_ids
            .iter()
            .filter_map(|id| self.frame.op(id))
            .filter(|o| o.identity("groupId", "abyssal"))
            .count();
        if beneficiaries == 0 {
            return 0.;
        }
        let mut hunters = Vec::new();
        for id in in_rooms(self.frame, "manufacture") {
            if catalog::all()
                .get(id)
                .is_some_and(|o| o.identity("groupId", "abyssal"))
                && !hunters.contains(&id)
            {
                hunters.push(id);
            }
        }
        (beneficiaries * hunters.len()).min(9) as f64 * rate
    }

    fn central_bonus(&self, controls: &[&Operator], viviana: bool, automated: bool) -> f64 {
        let frame = self.frame;
        let mut bonus = frame.global.central_manufacture_bonus.max(0.);
        if controls
            .iter()
            .any(|c| c.char_id == "char_1034_jesca2" && c.has("control_bd_spd[000]"))
        {
            bonus += self
                .providers
                .iter()
                .filter(|p| p.identity("groupId", "blacksteel"))
                .count() as f64
                * 5.;
        }
        if self.room.product == "gold"
            && let Some(sakiko) = controls.iter().find(|c| c.char_id == "char_4182_oblvns")
        {
            let rate = if sakiko.has("control_prod_bd_spd[010]") {
                1.
            } else {
                0.5
            };
            bonus += (1. + (enthusiasm(frame, controls) / 20.).floor()) * rate;
        }
        if self.providers.iter().any(|p| p.name == "野鬃")
            && justice_knight_supports_wild_mane(frame)
        {
            bonus += 5.;
        }
        if viviana {
            bonus += self.providers.iter().filter(|p| p.tag("knight")).count() as f64 * 7.;
        }
        if !automated
            && let Some(rate) = controls
                .iter()
                .filter(|c| c.name == "歌蕾蒂娅")
                .flat_map(|c| &c.skills)
                .find_map(|s| match s.buff_id.as_str() {
                    "control_mp_aegir2[010]" => Some(10.),
                    "control_mp_aegir2[000]" => Some(5.),
                    _ => None,
                })
        {
            bonus += self.abyssal_grant(rate);
        }
        if controls
            .iter()
            .any(|c| c.name == "焰尾" && c.has("control_mp_psk[000]"))
        {
            let rate = match self.room.product.as_str() {
                "exp" => 10.,
                "gold" => -10.,
                _ => 0.,
            };
            bonus += self
                .providers
                .iter()
                .filter(|p| p.identity("groupId", "pinus"))
                .count() as f64
                * rate;
        }
        bonus
    }
}

pub(super) fn apply(frame: &Frame, room: &Room, providers: &[&Operator], result: &mut Evaluation) {
    let factory = Factory {
        frame,
        room,
        providers,
    };
    result.manufacturing_capacity = Some(factory.capacity());
    if room.operator_ids.is_empty() && frame.control.is_empty() {
        return;
    }
    let controls = active(frame, &frame.control);
    let viviana = controls
        .iter()
        .any(|c| c.char_id == "char_4098_vvana" && c.has("control_prod_fraction[000]"));
    let automated = providers.iter().any(|p| automation(p));
    let mut time = temporal::Builder::new(frame, room, !automated);
    let mut copyable = 0.;
    for op in providers {
        let cleared = automated && !automation(op);
        for skill in op.skills.iter().filter(|s| s.room_type == "MANUFACTURE") {
            let Some((value, facility)) = factory.bonus(op, skill, &mut time) else {
                unquantified(result, op, skill);
                continue;
            };
            if cleared && !facility {
                continue;
            }
            if op.char_id != "char_243_waaifu" && !facility {
                copyable += value;
            }
            result.skill_bonus += value;
        }
    }
    let source = if !automated
        && let Some(copier) = providers
            .iter()
            .find(|p| p.has("manu_prod_spd_variable2[000]"))
    {
        // Only Viviana's per-knight grant enters this copy. Facility totals and
        // other control bonuses are added once, after copy resolution.
        if viviana {
            copyable += providers
                .iter()
                .filter(|p| p.char_id != copier.char_id && p.tag("knight"))
                .count() as f64
                * 7.;
        }
        Some(copyable)
    } else {
        None
    };
    time.finish(
        result,
        source,
        factory.central_bonus(&controls, viviana, automated),
    );
    result
        .unquantified_skills
        .extend_from_slice(&frame.global.unquantified_control_skills);
}
