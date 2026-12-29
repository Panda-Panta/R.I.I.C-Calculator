//! Interpret one operator's *active* skills once when the catalog is built.
//! These predicates apply equally to fixed staff and occupants of a Free bed.
use super::{Frame, Operator, Room};
use regex::Regex;
use std::sync::LazyLock;

static SINGLE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"某个干员(?:的心情)?每小时恢复\+([0-9.]+)").unwrap());
static OWN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"自身心情每小时恢复([+-][0-9.]+)").unwrap());
static ALL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:该宿舍内|宿舍内)(?:所有|除自身以外所有)干员的心情每小时恢复\+([0-9.]+)")
        .unwrap()
});
static CONTROL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"所有宿舍|宿舍内所有干员|宿舍内.*精英干员").unwrap());
static FIXED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^dorm_rec_(?:all|single|oneself)(?:&oneself)?\[").unwrap());
static CONDITIONAL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"心情.*恢复|每小时恢复").unwrap());

#[derive(Clone, Copy, Debug)]
pub(super) enum Extra {
    None,
    Named(&'static str),
    Hunters,
    Sami,
    Laterano,
}

impl Extra {
    pub(super) fn applies(self, target: &Operator) -> bool {
        match self {
            Self::None => false,
            Self::Named(name) => target.name == name,
            Self::Hunters => target.tag("monsterHunter") || target.tag("bubbleHunter"),
            Self::Sami => target.identity("nationId", "sami"),
            Self::Laterano => target.identity("nationId", "laterano"),
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(super) enum Effect {
    SharedPool,
    Laios,
    WanderingMedics,
    Power(f64),
    Recruitment { base: f64, step: f64 },
    Unfinished(f64),
    Level,
    Resonance,
    Sui,
    PerRoommate,
    Fatigue18,
    Fatigue20,
    Own(f64),
    All { amount: f64, others_only: bool },
    Single(f64, Extra),
}

#[derive(Debug, Default, Clone)]
pub struct Skills {
    pub(super) effects: Vec<Effect>,
    pub(super) warnings: Vec<String>,
    pub(super) control_warnings: Vec<String>,
    pub(super) central_all: f64,
    pub(super) central_elite: f64,
    pub(super) exclusive: bool,
    pub(super) boosts_siege: bool,
    single: bool,
    tired: u8,
}

pub fn has_single(op: &Operator) -> bool {
    op.dorm.single
}

/// Same two event bits as scheduleSimulation. The work-rate evaluator uses
/// these to advance the evaluation copy just past the 18 / 20 thresholds.
pub fn tired_mask(f: &Frame, room: &Room) -> u8 {
    room.operator_ids
        .iter()
        .filter_map(|id| f.op(id))
        .fold(0, |mask, op| mask | op.dorm.tired)
}

fn fixed_buff(id: &str) -> bool {
    FIXED.is_match(id)
        || matches!(
            id,
            "dorm_rec_bd_n1_n2[000]"
                | "dorm_rec_bd_n1_n3[000]"
                | "dorm_rec_all&unfull[000]"
                | "dorm_rec_all&lv[000]"
                | "dorm_rec_single_power[100]"
                | "dorm_rec_single_power[000]"
                | "dorm_rec_single_power[001]"
                | "dorm_rec_single_P[000]"
                | "dorm_rec_single_P[001]"
                | "dorm_rec_single_P[002]"
                | "dorm_rec_single&tag[000]"
        )
}

fn amount(pattern: &Regex, text: &str) -> Option<f64> {
    pattern.captures(text)?[1].parse().ok()
}

pub fn compile(op: &Operator) -> Skills {
    let mut result = Skills {
        exclusive: op.has("dorm_recExcludeOther[000]"),
        boosts_siege: op.has("dorm_rec_toone[000]"),
        ..Skills::default()
    };
    for skill in &op.skills {
        let id = skill.buff_id.as_str();
        let text = skill.description.as_str();
        let warning = |reason: &str| format!("{}·{} ({id})：{reason}", op.name, skill.name);
        if skill.room_type == "CONTROL" && CONTROL.is_match(text) {
            if id.starts_with("control_dorm_rec[") || id.starts_with("control_dorm_rec2[") {
                result.central_all = 0.05;
            } else if id == "control_dorm_rec_tag[001]" {
                result.central_elite = 0.1;
            } else {
                result.control_warnings.push(warning("中枢宿舍恢复未解析"));
            }
        }
        if skill.room_type != "DORMITORY" {
            continue;
        }
        // Eligibility follows the wording, independently of whether the
        // current evaluator can quantify a new kind of conditional skill.
        let single = amount(&SINGLE, text);
        result.single |= single.is_some();
        let effect = match id {
            "dorm_recExcludeOther[000]" | "dorm_exchangeAp[000]" | "dorm_rec_toone[000]" => {
                continue;
            }
            "dorm_rec_all&single[000]" => Effect::SharedPool,
            "dorm_rec_all&tag[000]" => Effect::Laios,
            "dorm_rec_all&profession[000]" => Effect::WanderingMedics,
            _ if id.starts_with("dorm_powToRecAll[") => {
                Effect::Power(if id == "dorm_powToRecAll[010]" {
                    0.15
                } else {
                    0.1
                })
            }
            _ if id.starts_with("dorm_hireToRecAll[") => Effect::Recruitment {
                base: if id == "dorm_hireToRecAll[000]" {
                    0.15
                } else {
                    0.1
                },
                step: if id == "dorm_hireToRecAll[021]" {
                    0.1
                } else {
                    0.05
                },
            },
            "dorm_rec_all&unfull[001]" => Effect::Unfinished(0.2),
            "dorm_rec_all&unfull[100]" => Effect::Unfinished(0.1),
            "dorm_rec_all&lv[100]" => Effect::Level,
            "dorm_rec_all&bd[000]" => Effect::Resonance,
            "dorm_rec_all&group[000]" => Effect::Sui,
            _ if id.starts_with("dorm_rec_oneself2[") => Effect::PerRoommate,
            "dorm_rec_all&tired[000]" => {
                result.tired |= 2;
                Effect::Fatigue18
            }
            "dorm_rec_all&tired[100]" => {
                result.tired |= 4;
                Effect::Fatigue20
            }
            _ if fixed_buff(id) => {
                let initial = result.effects.len();
                if let Some(own) = amount(&OWN, text) {
                    result.effects.push(Effect::Own(own));
                }
                if let Some(amount) = amount(&ALL, text) {
                    result.effects.push(Effect::All {
                        amount,
                        others_only: text.contains("除自身以外所有"),
                    });
                }
                if let Some(amount) = single {
                    let extra = match id {
                        "dorm_rec_single&tag[000]" => Extra::Hunters,
                        "dorm_rec_single_P[000]" => Extra::Named("锡兰"),
                        "dorm_rec_single_P[001]" => Extra::Named("嘉维尔"),
                        "dorm_rec_single_P[002]" => Extra::Named("蓝毒"),
                        "dorm_rec_single_power[000]" => Extra::Sami,
                        "dorm_rec_single_power[001]" => Extra::Laterano,
                        _ => Extra::None,
                    };
                    result.effects.push(Effect::Single(amount, extra));
                }
                if result.effects.len() == initial && text.contains("恢复") {
                    result.warnings.push(warning("恢复文案未解析"));
                }
                continue;
            }
            _ => {
                if CONDITIONAL.is_match(text) {
                    result.warnings.push(warning("条件恢复尚未量化"));
                }
                continue;
            }
        };
        result.effects.push(effect);
    }
    result
}

/// Exact subProfessionId=wandermedic from the reference support data.
/// Includes the alter, and excludes medics of other subclasses.
pub(crate) fn wandering_medic(id: &str) -> bool {
    matches!(
        id,
        "char_4041_chnut"
            | "char_473_mberry"
            | "char_449_glider"
            | "char_4114_harold"
            | "char_1016_agoat2"
    )
}
