//! Trading resolves signed capacity per provider, direct and conditional
//! efficiency, copy skills, then the live order limit. Already-captured orders
//! belong to the production timeline and are never changed by this module.

use super::{active, dorm_levels, enthusiasm, in_rooms, present, unquantified};
use crate::{
    Evaluation, Frame, Room,
    catalog::{Operator, Skill},
    global::recycling_occupants,
};

type Limit = Result<f64, &'static str>;

pub fn trade_order_capacity(frame: &Frame, room: &Room) -> Limit {
    if room.kind != "trading" || !(1..=3).contains(&room.level) {
        return Err("Trading capacity requires a valid trading room");
    }
    frame
        .evaluations
        .get(&room.id)
        .and_then(|e| e.trade_order_capacity)
        .or_else(|| super::evaluate(frame, room).trade_order_capacity)
        .expect("trading evaluations resolve a live capacity or a diagnostic")
}

#[derive(Default)]
struct Control {
    global: f64,
    delphine: bool,
    umiri: bool,
    gnosis: bool,
    wisadel: f64,
}

impl Control {
    /// Only the highest generic grant applies. Personal grants and the
    /// three-member Kjerag room grant can still stack with it.
    fn new(frame: &Frame, providers: &[&Operator]) -> Self {
        let controls = active(frame, &frame.control);
        let mut control = Self::default();
        let mut silver_ash = false;
        for op in &controls {
            match op.char_id.as_str() {
                "char_4186_tmoris" => control.umiri = op.has("control_tra_limit&spd2[000]"),
                "char_206_gnosis" => control.gnosis = op.has("control_tra_limit&spd[000]"),
                "char_1035_wisdel" => {
                    if op.has("control_meeting&ord[001]") {
                        control.wisadel = 2.;
                    } else if op.has("control_meeting&ord[000]") {
                        control.wisadel = 1.;
                    }
                }
                _ => (),
            }
            control.delphine |= op.name == "戴菲恩" && op.has("control_tra_limit&spd[010]");
            silver_ash |= op.name == "凛御银灰";
            for s in op.skills.iter().filter(|s| s.room_type == "CONTROL") {
                let grant = match s.buff_id.as_str() {
                    _ if op.name == "望" => {
                        let mut balance = 0i32;
                        for room in &frame.rooms {
                            match room.kind.as_str() {
                                "trading" | "power" => balance += 1,
                                "manufacture" => balance -= 1,
                                _ => (),
                            }
                        }
                        if balance >= 0 { 7. } else { 0. }
                    }
                    "control_token_tra_spd[000]" => {
                        if controls
                            .iter()
                            .any(|other| other.char_id != op.char_id && other.tag("monsterHunter"))
                        {
                            7.
                        } else {
                            0.
                        }
                    }
                    "control_mp_bd&trade[000]" => (enthusiasm(frame, &controls) / 8.).floor(),
                    _ => s.rule.central_trade.unwrap_or_default(),
                };
                control.global = control.global.max(grant);
            }
        }
        if silver_ash
            && providers.len() >= 3
            && providers
                .iter()
                .filter(|o| o.identity("nationId", "kjerag"))
                .count()
                >= 3
        {
            control.global += 10.;
        }
        control
    }

    fn personal_bonus(&self, op: &Operator) -> f64 {
        let mut bonus = 0.;
        if self.delphine && op.identity("groupId", "glasgow") {
            bonus += 10.;
        }
        if self.umiri && op.identity("nationId", "siracusa") {
            bonus += 5.;
        }
        if self.gnosis && op.identity("nationId", "kjerag") {
            bonus -= 15.;
        }
        bonus
    }

    fn limit_delta(&self, frame: &Frame, room: &Room, op: &Operator) -> f64 {
        // Named capacity partners need only be stationed here, even at zero
        // morale. Named speed partners normally need to be active.
        let resident = |name: &str| {
            room.operator_ids
                .iter()
                .any(|id| frame.op(id).is_some_and(|p| p.name == name))
        };
        let mut delta = 0.;
        for skill in op.skills.iter().filter(|s| s.room_type == "TRADING") {
            delta += match skill.buff_id.as_str() {
                "trade_ord_limit&trade&lv[000]" | "trade_ord_limit&trade&lv[001]" => {
                    f64::from(room.level)
                }
                "trade_ord_limit&cost_P[020]" => {
                    if resident("伺夜") {
                        2.
                    } else {
                        0.
                    }
                }
                "trade_ord_limit&cost_P[001]" => {
                    if resident("德克萨斯") {
                        4.
                    } else {
                        0.
                    }
                }
                "trade_ord_limit&cost_P[000]" => {
                    if resident("德克萨斯") {
                        2.
                    } else {
                        0.
                    }
                }
                _ => skill.rule.order_limit,
            };
        }
        if self.gnosis && op.identity("nationId", "kjerag") {
            delta += 6.;
        }
        if op.name == "赫德雷" {
            delta += self.wisadel;
        }
        delta
    }
}

fn workplace_bonus(frame: &Frame) -> f64 {
    let mut ines = false;
    let mut w = false;
    let ids = frame
        .control
        .iter()
        .chain(frame.rooms.iter().flat_map(|r| &r.operator_ids))
        .chain(
            ["reception", "workshop", "office", "training"]
                .into_iter()
                .flat_map(|k| frame.facility(k)),
        )
        .chain(recycling_occupants(frame))
        .map(String::as_str)
        .chain(
            frame.resources["extraWorkplaceOperatorIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|id| id.as_str()),
        );
    for op in ids.filter_map(|id| frame.op(id)) {
        ines |= op.name == "伊内丝";
        w |= op.name == "W";
        if ines && w {
            return 40.;
        }
    }
    if ines || w { 35. } else { 30. }
}

fn recipe_count(frame: &Frame) -> f64 {
    let mut products = Vec::new();
    for room in frame.rooms.iter().filter(|r| r.kind == "manufacture") {
        if !products.contains(&room.product.as_str()) {
            products.push(room.product.as_str());
        }
    }
    products.len() as f64
}

fn bonus(frame: &Frame, providers: &[&Operator], skill: &Skill, increase: f64) -> Option<f64> {
    let global = &frame.global;
    let buff = skill.buff_id.as_str();
    let rule = &skill.rule;
    let partners = providers.len().saturating_sub(1) as f64;
    let has_name = |name: &str| providers.iter().any(|o| o.name == name);
    let present_name = |name: &str| present(frame).any(|o| o.name == name);
    let mut value = match buff {
        "trade_ord_spd&formula[000]" => 30. + recipe_count(frame) * 2.,
        "trade_ord_spd&par[001]" => {
            if providers.iter().any(|o| o.identity("groupId", "glasgow")) {
                40.
            } else {
                30.
            }
        }
        "trade_ord_spd_par[000]" => {
            let glasgow = providers
                .iter()
                .filter(|o| o.identity("groupId", "glasgow"))
                .count() as f64;
            // The named component is already included.
            return Some(glasgow * 20. + if has_name("推进之王") { 35. } else { 0. });
        }
        "trade_ord_spd&tag[010]" => 25. + global.elite_facilities.min(10.) * 2.,
        "trade_ord_spd&limit&bd[000]" => 5. + global.wood_catnip * 3.,
        "trade_ord_spd&limit&bd[002]" => 25. + global.dream_layers * 3.,
        "trade_ord_spd_ext[020]" => {
            if present_name("伺夜") {
                30.
            } else {
                25.
            }
        }
        "trade_ord_spd_ext[021]" => {
            if present_name("伺夜") {
                40.
            } else {
                30.
            }
        }
        "trade_ord_spd&dorm&lv[010]" => dorm_levels(frame) * 2.,
        "trade_ord_spd&dorm&lv[000]" => dorm_levels(frame),
        "trade_ord_spd&meet[010]" => (15. + f64::from(frame.level("reception")) * 5.).min(30.),
        "trade_ord_par&per[001]" => workplace_bonus(frame),
        "trade_ord_spd_ext[001]" => {
            if present_name("乌尔比安") {
                40.
            } else {
                30.
            }
        }
        "trade_ord_spd_ext[000]" => {
            if present_name("乌尔比安") {
                30.
            } else {
                25.
            }
        }
        "trade_ord_spd&meet[000]" => (25. + f64::from(frame.level("reception")) * 5.).min(40.),
        "trade_ord_spd_variable3[000]" => ((increase / 5.).floor() * 25.).min(100.),
        "trade_ord_spd_variable[000]" => increase * 4.,
        "trade_ord_spd_par[001]" => {
            providers
                .iter()
                .filter(|o| o.identity("nationId", "laterano"))
                .count() as f64
                * 15.
        }
        "trade_ord_spd&limit_tag[000]" => {
            present(frame)
                .filter(|o| {
                    o.tag("bubbleHunter") && in_rooms(frame, "trading").any(|id| *id == o.char_id)
                })
                .count() as f64
                * 20.
        }
        "trade_ord_spd&tag[020]" => global.sui_facilities.min(5.) * 4.,
        "trade_ord_spd&share[000]" | "trade_ord_spd&share[100]" => partners * 15.,
        "trade_ord_spd&share[002]" | "trade_ord_spd&share[110]" => partners * 20.,
        "trade_ord_spd&share[001]" => partners * 10.,
        "trade_ord_spd_bd[100]" => global.monster_cuisine,
        "trade_ord_spd_bd_n2[000]" => global.worldly_fireworks,
        "trade_ord_vodfox[000]" => partners * 45.,
        "trade_ord_spd_bd[010]" => (global.silent_resonance.effective / 2.).floor(),
        "trade_ord_spd_bd[000]" => (global.silent_resonance.effective / 4.).floor(),
        "trade_ord_spd&gold[100]" => global.gold_production_lines.effective * 5.,
        "trade_ord_line_gold[010]" => 5.,
        "trade_ord_spd&gold[010]" => {
            5. + (global.gold_production_lines.effective / 2.).floor() * 15.
        }
        "trade_ord_spd&gold[000]" => {
            5. + (global.gold_production_lines.effective / 4.).floor() * 15.
        }
        "trade_ord_limit_diff[000]"
        | "trade_ord_limit_count[000]"
        | "trade_ord_spd_bd_n1[000]"
        | "trade_ord_line_durin[010]" => 0.,
        _ if rule.snow_cap.is_some() => 0.,
        // Capacity and morale-only skills have no direct productivity.
        "trade_ord_limit&cost_P[020]"
        | "trade_ord_limit&cost_P[001]"
        | "trade_ord_limit&cost_P[000]"
        | "trade_ord_limit&cost_P[010]"
        | "trade_ord_limit&trade&lv[000]"
        | "trade_ord_limit&trade&lv[001]"
        | "trade_ord_limit&cost[000]"
        | "trade_cost[000]" => return Some(0.),
        "trade_cost&bd2[000]" | "trade_cost&bd2[001]" => {
            return (partners > 0. || rule.special_keyword).then_some(0.);
        }
        _ => rule.trade.or_else(|| {
            (rule.special_keyword
                || rule.named_trade.is_some()
                || buff == "trade_ord_spd&multiPar[100]")
                .then_some(0.)
        })?,
    };
    if buff == "trade_ord_spd&multiPar[100]" {
        if providers.iter().any(|o| o.tag("exusiai")) {
            value += 25.;
        }
    } else if let Some((name, extra)) = &rule.named_trade
        && has_name(name)
    {
        value += extra;
    }
    Some(value)
}

fn quality<'a>(providers: &[&Operator], fallback: &'a str) -> &'a str {
    let mut quality = fallback;
    for skill in providers.iter().flat_map(|op| &op.skills) {
        match skill.rule.quality {
            Some("beta") => return "beta",
            Some("alpha") => quality = "alpha",
            _ => (),
        }
    }
    quality
}

fn special_order<'a>(providers: &[&Operator], fallback: &'a str) -> &'a str {
    let mut closure = false;
    let mut uofficial = false;
    let mut proviso = false;
    let mut tequila = false;
    let mut proviso_beta = false;
    let mut tequila_beta = false;
    for op in providers {
        proviso |= op.name == "但书";
        tequila |= op.name == "龙舌兰";
        for skill in &op.skills {
            match skill.buff_id.as_str() {
                "trade_ord_pepe[000]" => return "pepe",
                "trade_ord_closure[000]" => closure = true,
                "trade_ord_spd&wt[000]" => uofficial = true,
                "trade_ord_against[010]" => proviso_beta = true,
                "trade_ord_long[010]" => tequila_beta = true,
                _ => (),
            }
        }
    }
    if closure {
        "closure"
    } else if uofficial {
        "uofficial"
    } else if fallback == "shiftRun" {
        fallback
    } else if proviso && proviso_beta {
        "provisoBeta"
    } else if proviso {
        "provisoAlpha"
    } else if tequila && tequila_beta {
        "tequilaBeta"
    } else if tequila {
        "tequilaAlpha"
    } else {
        fallback
    }
}

struct Trader<'a> {
    op: &'a Operator,
    personal: f64,
    derived: f64,
    delta: f64,
    copy: Option<(&'a Skill, f64)>,
}

fn copied(source: f64, cap: f64) -> f64 {
    ((source / 5.).floor() * 5.).clamp(0., cap)
}

/// Exclude Jaye and Snowsant from the copy source, and all conversions
/// from order limit from both the copy and the capacity deduction. The
/// scheduler uses the zero-queued, ideal shift-run model for elite zero.
/// With both skills unlocked the legal queue terms cancel.
fn resolve(
    base: f64,
    crew: &[Trader<'_>],
    shamare: bool,
    force_elite_zero: bool,
    result: &mut Evaluation,
) -> Limit {
    let Some(jaye) = crew.iter().find(|t| t.op.has("trade_ord_limit_diff[000]")) else {
        if !shamare && crew.iter().any(|t| t.copy.is_some()) {
            let source: f64 = crew
                .iter()
                .filter(|t| t.copy.is_none())
                .map(|t| t.personal)
                .sum();
            for (_, cap) in crew.iter().filter_map(|t| t.copy) {
                result.skill_bonus += copied(source, cap);
            }
        }
        return Ok((base + crew.iter().map(|t| t.delta).sum::<f64>()).max(1.));
    };
    let snow = crew.iter().find(|t| t.copy.is_some());
    let elite_zero = force_elite_zero || !jaye.op.has("trade_ord_limit_count[000]");
    let mut source = 0.;
    let mut delta = 0.;
    for (i, partner) in crew.iter().enumerate() {
        if partner.op.char_id == jaye.op.char_id
            || snow.is_some_and(|s| s.op.char_id == partner.op.char_id)
        {
            continue;
        }
        if !partner.personal.is_finite()
            || partner.delta.fract() != 0.
            || crew[..i]
                .iter()
                .any(|other| other.op.char_id == partner.op.char_id)
        {
            result.unquantified_skills.push("孑·摊贩经济".into());
            if !elite_zero {
                result.unquantified_skills.push("孑·市井之道".into());
            }
            if let Some(snow) = snow
                && let Some((skill, _)) = snow.copy
            {
                unquantified(result, snow.op, skill);
            }
            return Err("JAYE_INVALID_INPUT");
        }
        source += (partner.personal - partner.derived).max(0.);
        delta += partner.delta;
    }
    let copy = snow
        .and_then(|t| t.copy)
        .map_or(0., |(_, cap)| copied(source, cap));
    let deduction = if elite_zero {
        0.
    } else {
        ((source + copy) / 10.).floor()
    };
    let limit = (base + delta - deduction).max(1.);
    if !shamare {
        result.skill_bonus += limit * 4.;
        result.skill_bonus += copy;
    }
    // Capacity is unverified with Shamare present even at her lower stage.
    // Clearing efficiency, on the other hand, requires her unlocked buff.
    if crew.iter().any(|t| t.op.name == "巫恋") {
        Err("JAYE_SHAMARE_CAPACITY_UNVERIFIED")
    } else {
        Ok(limit)
    }
}

pub(super) fn apply(frame: &Frame, room: &Room, providers: &[&Operator], result: &mut Evaluation) {
    let control = Control::new(frame, providers);
    let shamare = providers.iter().any(|op| op.has("trade_ord_vodfox[000]"));
    let mut crew = Vec::with_capacity(providers.len());
    let mut increase = 0.;
    for op in providers {
        let delta = control.limit_delta(frame, room, op);
        increase += delta.max(0.);
        let copy = op
            .skills
            .iter()
            .find_map(|s| s.rule.snow_cap.map(|cap| (s, cap)));
        crew.push(Trader {
            op,
            personal: 0.,
            derived: 0.,
            delta,
            copy,
        });
    }
    let mut central = control.global;
    for trader in &mut crew {
        let op = trader.op;
        let cleared = shamare && op.char_id != "char_254_vodfox";
        for skill in op.skills.iter().filter(|s| s.room_type == "TRADING") {
            let Some(value) = bonus(frame, providers, skill, increase) else {
                unquantified(result, op, skill);
                continue;
            };
            if cleared {
                continue;
            }
            result.skill_bonus += value;
            trader.personal += value;
            if matches!(
                skill.buff_id.as_str(),
                "trade_ord_spd_variable[000]" | "trade_ord_spd_variable3[000]"
            ) {
                trader.derived += value;
            }
        }
        let support = control.personal_bonus(op);
        central += support;
        trader.personal += support;
    }
    let capacity = match room.level {
        1..=3 => resolve(
            4. + 2. * f64::from(room.level),
            &crew,
            shamare,
            frame.jaye_elite0,
            result,
        ),
        _ => Err("Trading capacity requires a valid trading room"),
    };
    result.trade_order_capacity = Some(capacity);
    result.skill_bonus += central;
    result.quality = quality(providers, &room.quality).to_owned();
    result.special_order = special_order(providers, &room.special_order).to_owned();
}
