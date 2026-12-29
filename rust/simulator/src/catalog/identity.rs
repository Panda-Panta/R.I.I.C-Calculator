//! RIIC identities follow the skill's explicit tooltip when available.
//! Raw affiliations remain available on each operator for other consumers.

use super::Operator;
use crate::{Map, Set};
use serde::Deserialize;
use std::sync::LazyLock;

#[derive(Deserialize)]
struct Evidence {
    terms: Map<Term>,
}

#[derive(Deserialize)]
struct Term {
    description: String,
}

static MEMBERS: LazyLock<Map<Set>> = LazyLock::new(|| {
    let evidence: Evidence =
        serde_json::from_str(include_str!("../../../../src/data/riic-term-evidence.json"))
            .expect("Invalid embedded RIIC terms");
    evidence
        .terms
        .into_iter()
        .filter_map(|(id, term)| {
            let names = term.description.strip_prefix("包含以下干员\n")?;
            let members = names
                .split(['、', '\n'])
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
                .collect();
            Some((id, members))
        })
        .collect()
});

impl Operator {
    pub(super) fn compile_identity(&mut self) {
        self.sui = MEMBERS["cc.g.sui"].contains(&self.name);
        self.elite = MEMBERS["cc.g.elite"].contains(&self.name);
    }

    pub fn tag(&self, tag: &str) -> bool {
        let term = match tag {
            "sees" => "cc.tag.sees",
            "monsterHunter" => "cc.tag.mh",
            "bubbleHunter" => "cc.tag.mh2",
            "knight" => "cc.tag.knight",
            "workPlatform" => "cc.tag.op",
            "durin" => "cc.tag.durin",
            "exusiai" => "cc.angel",
            "dungeon" => "cc.tag.dungeon",
            _ => return false,
        };
        MEMBERS[term].contains(&self.name)
    }

    pub fn identity(&self, dimension: &str, value: &str) -> bool {
        let term = match (dimension, value) {
            ("groupId", "abyssal") => "cc.g.abyssal",
            ("groupId", "rhine") => "cc.g.rh",
            ("groupId", "blacksteel") => "cc.g.bs",
            ("groupId", "lgd") => "cc.g.lgd",
            ("groupId", "pinus") => "cc.g.psk",
            ("groupId", "glasgow") => "cc.g.glasgow",
            ("groupId", "karlan") | ("nationId", "kjerag") => "cc.g.karlan",
            ("groupId", "sui") => return self.sui,
            ("groupId", "elite") => return self.elite,
            ("nationId", "siracusa") => "cc.g.siracusa",
            ("nationId", "laterano") => "cc.g.laterano",
            ("nationId", "sargon") => "cc.g.sargon",
            ("nationId", "minos") => "cc.g.minos",
            ("teamId", "student") => "cc.g.ussg",
            ("teamId", "reserve1") => "cc.g.A1",
            ("teamId", "rainbow") => "cc.g.R6",
            ("teamId", "lee") => "cc.g.lda",
            _ => {
                if self.is_alter || value.is_empty() {
                    return false;
                }
                return match dimension {
                    "groupId" => self.group_id == value,
                    "nationId" => self.nation_id == value,
                    "teamId" => self.team_id == value,
                    _ => false,
                };
            }
        };
        MEMBERS[term].contains(&self.name)
    }

    /// The original morale rules use a limited set of single-key aliases.
    pub fn faction(&self, key: &str) -> bool {
        let dimension = match key {
            "sui" | "lgd" | "karlan" | "abyssal" => "groupId",
            "rainbow" | "student" | "lee" => "teamId",
            "kjerag" | "sargon" => "nationId",
            _ => return false,
        };
        self.identity(dimension, key)
    }
}
