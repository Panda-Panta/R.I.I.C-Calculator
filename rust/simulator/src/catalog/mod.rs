//! Immutable game data and the skill selections for one simulation.

mod identity;
mod inventory;
#[cfg(test)]
mod tests;

pub use inventory::Catalog;

use crate::Map;
use serde::{Deserialize, Deserializer};
use std::sync::LazyLock;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Skill {
    pub buff_id: String,
    pub name: String,
    pub room_type: String,
    pub skill_icon: String,
    pub description: String,
    pub unlock_phase: i32,
    pub unlock_level: i32,
    #[serde(skip)]
    pub rule: crate::efficiency::Rule,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Operator {
    pub char_id: String,
    pub name: String,
    pub appellation: String,
    pub rarity: i32,
    pub profession: String,
    pub is_alter: bool,
    #[serde(deserialize_with = "nullable_id")]
    pub nation_id: String,
    #[serde(deserialize_with = "nullable_id")]
    pub group_id: String,
    #[serde(deserialize_with = "nullable_id")]
    pub team_id: String,
    pub skill_slots: Vec<Vec<Skill>>,
    pub skills: Vec<Skill>,
    #[serde(skip)]
    pub elite_phase: i32,
    #[serde(skip)]
    pub level: i32,
    /// Frequently queried tooltip groups in facility-wide resource counts.
    #[serde(skip)]
    pub sui: bool,
    #[serde(skip)]
    pub elite: bool,
    #[serde(skip)]
    pub morale: crate::morale::Skills,
    #[serde(skip)]
    pub dorm: crate::dorm::Skills,
}

fn nullable_id<'de, D: Deserializer<'de>>(input: D) -> Result<String, D::Error> {
    Ok(Option::<String>::deserialize(input)?.unwrap_or_default())
}

impl Operator {
    pub fn has(&self, buff: &str) -> bool {
        self.skills.iter().any(|s| s.buff_id == buff)
    }

    /// Caps by displayed rarity, indexed by elite phase.
    fn level_caps(&self) -> &'static [i32] {
        match self.rarity {
            1 | 2 => &[30],
            3 => &[40, 55],
            4 => &[45, 60, 70],
            5 => &[50, 70, 80],
            6 => &[50, 80, 90],
            _ => &[],
        }
    }

    fn compile_skills(&mut self) {
        self.morale = crate::morale::compile(self);
        self.dorm = crate::dorm::compile(self);
    }

    /// Select the last highest unlocked version of each independent slot.
    /// Promotion retains all skills unlocked in earlier elite phases.
    pub fn at_stage(&self, elite_phase: i32, level: i32) -> Option<Self> {
        let cap = self.level_caps().get(elite_phase as usize)?;
        if !(1..=*cap).contains(&level) {
            return None;
        }
        let mut op = self.clone();
        op.elite_phase = elite_phase;
        op.level = level;
        op.skills.clear();
        for slot in &self.skill_slots {
            let unlock = |s: &&Skill| (s.unlock_phase, s.unlock_level);
            if let Some(skill) = slot
                .iter()
                .filter(|s| unlock(s) <= (elite_phase, level))
                .max_by_key(unlock)
            {
                op.skills.push(skill.clone());
            }
        }
        op.compile_skills();
        Some(op)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Payload {
    source_version: String,
    operators: Vec<Operator>,
}

struct GameData {
    version: String,
    operators: Map<Operator>,
    by_name: Map<usize>,
    by_appellation: Map<usize>,
}

// The maximum snapshot repeats entries in the complete slot data. Compile
// each distinct tooltip once, retaining a parsed rule on every skill version.
fn compile_rules(operators: &mut [Operator]) {
    use crate::efficiency::Rule;
    let mut parsed = rustc_hash::FxHashMap::<(&str, &str, &str), &Rule>::default();
    for op in operators {
        for skill in op
            .skills
            .iter_mut()
            .chain(op.skill_slots.iter_mut().flatten())
        {
            let source = (
                skill.buff_id.as_str(),
                skill.name.as_str(),
                skill.description.as_str(),
            );
            if let Some(&rule) = parsed.get(&source) {
                skill.rule = rule.clone();
            } else {
                skill.rule = Rule::parse(source.0, source.1, source.2);
                parsed.insert(source, &skill.rule);
            }
        }
    }
}

static GAME: LazyLock<GameData> = LazyLock::new(|| {
    let mut payload: Payload = serde_json::from_str(include_str!(
        "../../../../src/data/operators.generated.json"
    ))
    .expect("Invalid embedded operator catalog");
    compile_rules(&mut payload.operators);
    let mut operators = Map::default();
    let mut by_name = Map::default();
    let mut by_appellation = Map::default();
    for mut op in payload.operators {
        op.compile_identity();
        let caps = op.level_caps();
        op.level = *caps.last().expect("Missing operator rarity");
        op.elite_phase = (caps.len() - 1) as i32;

        op.compile_skills();
        let index = operators.len();
        by_name.insert(op.name.clone(), index);
        by_appellation.insert(op.appellation.to_lowercase(), index);
        operators.insert(op.char_id.clone(), op);
    }
    GameData {
        version: payload.source_version,
        operators,
        by_name,
        by_appellation,
    }
});

pub fn all() -> &'static Map<Operator> {
    &GAME.operators
}

pub fn game_data_version() -> &'static str {
    &GAME.version
}

// Mower identifier conventions adapted via src/domain/operatorIdentifiers.ts.
// PlanEditor.vue / SlickOperatorSelect.vue, Copyright (c) 2021 Nano, MIT.
// See THIRD_PARTY_MOWER_LICENSE and Mower alpha ab0a4e5bec23f6f8d7c37b0648f05dda28f31866.
pub fn find_operator_by_name(name: &str) -> Option<&'static Operator> {
    GAME.by_name.get(name).map(|&i| &GAME.operators[i])
}

fn resolve_operator(id: &str) -> Option<&'static Operator> {
    all()
        .get(id)
        .or_else(|| find_operator_by_name(id))
        .or_else(|| {
            GAME.by_appellation
                .get(&id.to_lowercase())
                .map(|&i| &GAME.operators[i])
        })
}

pub fn resolve_operator_char_id(id: &str) -> &str {
    resolve_operator(id).map_or(id, |op| &op.char_id)
}

pub fn get_operator_name(id: &str) -> &str {
    match id {
        "Free" | "free" => "Free",
        "Current" | "current" => "Current",
        _ => resolve_operator(id).map_or(id, |op| &op.name),
    }
}

pub fn restore_operator_mower_name(id: &str) -> &str {
    all().get(id).map_or(id, |op| &op.name)
}
