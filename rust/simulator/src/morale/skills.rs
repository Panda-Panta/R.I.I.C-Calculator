//! Parse selected, unlocked skills once when constructing the catalog.
//! The subset used here must stay independent of other facilities' effects.
use super::{Kind, Worker};
use crate::Frame;
use crate::catalog::{Operator, Skill};
use regex::Regex;
use std::sync::LazyLock;

#[derive(Debug, Clone, Default)]
pub struct Skills {
    rules: Vec<Rule>,
    pub(super) mlynar_extensions: usize,
}

#[derive(Debug, Clone)]
struct Rule {
    kind: Kind,
    amount: f64,
    scope: Scope,
    exp_only: bool,
    partner: Partner,
}

#[derive(Debug, Clone, Copy)]
enum Scope {
    Personal,
    Others,
    Everyone,
}

#[derive(Debug, Clone)]
enum Partner {
    None,
    WorkingCoworker,
    WorkingNamed(String),
    TexasPresent,
}

fn special(name: &str) -> bool {
    matches!(
        name,
        "德才兼备"
            | "异格者"
            | "彩虹小队"
            | "幕后指挥"
            | "学生会会长"
            | "坚毅随和"
            | "潮汐守望"
            | "公事公办"
            | "巴别塔之帜"
            | "孤光共照"
            | "知我为我"
            | "演技的怪物"
            | "互为半身"
            | "生活的重压"
            | "万里传书"
            | "跋山涉水"
            | "春雷响，万物长"
            | "团队精神"
            | "杯莫停"
            | "“未完的故事”"
            | "羁绊相生"
            | "成效优先"
            | "英雄的骄傲·β"
    )
}

fn mlynar_extension(skill: &Skill) -> bool {
    skill.room_type == "CONTROL"
        && matches!(
            skill.name.as_str(),
            "左膀右臂"
                | "S.W.E.E.P."
                | "零食网络"
                | "清理协议"
                | "替身"
                | "必要责任"
                | "护卫"
                | "小小的领袖"
                | "独善其身"
                | "笑靥如春"
                | "金盏花诗会"
                | "捍卫之道"
                | "博识生手"
                | "点滴关照"
                | "总工程师"
        )
}

fn parse(skill: &Skill) -> Option<Rule> {
    static COST: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"心情每小时消耗([+-][0-9.]+)").unwrap());
    static RECOVERY: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"心情每小时恢复\+([0-9.]+)").unwrap());
    static TOGETHER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new("当与(.+?)(?:在同一个(?:制造站|贸易站)时|进驻控制中枢一起工作时)").unwrap()
    });
    let kind = match skill.room_type.as_str() {
        "CONTROL" => Kind::Control,
        "MANUFACTURE" => Kind::Manufacture,
        "TRADING" => Kind::Trading,
        "POWER" => Kind::Power,
        "HIRE" => Kind::Office,
        "MEETING" => Kind::Reception,
        "RECYCLE" => Kind::Recycle,
        _ => return None,
    };
    let text = &skill.description;
    if special(&skill.name) || text.contains("宿舍") {
        return None;
    }
    let amount = match COST.captures(text) {
        Some(cost) => cost[1].parse::<f64>().ok()?,
        None => -RECOVERY.captures(text)?[1].parse::<f64>().ok()?,
    };
    let scope = if text.contains("除自身以外") || text.contains("其余干员") {
        Scope::Others
    } else if [
        "当前制造站内所有干员",
        "贸易站内干员",
        "贸易站内全体干员",
        "全体心情",
        "控制中枢内所有干员",
    ]
    .iter()
    .any(|part| text.contains(part))
    {
        Scope::Everyone
    } else {
        Scope::Personal
    };
    let partner = match skill.buff_id.as_str() {
        "trade_ord_limit&cost_P[000]" | "trade_ord_limit&cost_P[001]" => Partner::TexasPresent,
        "meet_spd&cost_char[000]" => Partner::WorkingCoworker,
        _ => TOGETHER.captures(text).map_or(Partner::None, |pair| {
            Partner::WorkingNamed(pair[1].to_owned())
        }),
    };
    Some(Rule {
        kind,
        amount,
        scope,
        exp_only: text.contains("生产作战记录类配方时"),
        partner,
    })
}

pub fn compile(op: &Operator) -> Skills {
    Skills {
        rules: op.skills.iter().filter_map(parse).collect(),
        mlynar_extensions: op
            .skills
            .iter()
            .filter(|skill| mlynar_extension(skill))
            .count(),
    }
}

pub(super) fn apply(
    f: &Frame,
    group: &mut [Worker<'_>],
    kind: Kind,
    ids: &[String],
    product: &str,
) {
    let waai_fu = kind == Kind::Manufacture && group.iter().any(|w| w.id() == "char_243_waaifu");
    for i in 0..group.len() {
        let op = group[i].op;
        for rule in &op.morale.rules {
            if rule.kind != kind || (rule.exp_only && product != "exp") {
                continue;
            }
            let eligible = match &rule.partner {
                Partner::None => true,
                Partner::WorkingCoworker => group
                    .iter()
                    .any(|p| p.id() != op.char_id && !f.zero.contains(p.id())),
                Partner::WorkingNamed(name) => group.iter().any(|p| p.op.name == *name),
                // Lappland only requires Texas to occupy the room. She may be exhausted.
                Partner::TexasPresent => ids
                    .iter()
                    .any(|id| f.op(id).is_some_and(|peer| peer.name == "德克萨斯")),
            };
            if !eligible {
                continue;
            }
            match rule.scope {
                Scope::Personal if waai_fu && rule.amount > 0. => (),
                Scope::Personal => group[i].add(rule.amount),
                Scope::Others | Scope::Everyone => {
                    for p in group.iter_mut() {
                        if matches!(rule.scope, Scope::Others) && p.id() == op.char_id {
                            continue;
                        }
                        p.add(rule.amount);
                    }
                }
            }
        }
    }
}
