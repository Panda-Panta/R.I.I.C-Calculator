use super::{Operator, all, find_operator_by_name};
use crate::{Map, Set, Value};
use serde_json::json;

/// Imported cards are the idle pool. Staff omitted from that pool still use
/// their catalog skills when placed by a schedule.
#[derive(Clone, Debug, Default)]
pub struct Catalog {
    idle: Option<Set>,
    overrides: Map<Operator>,
    issues: Vec<Value>,
}

fn inventory_operator(name: &str) -> Option<&'static Operator> {
    // Inventory imports accept a char ID or the exact displayed name only.
    let lookup = |id: &str| all().get(id).or_else(|| find_operator_by_name(id));
    lookup(name).or_else(|| {
        // ECMAScript trim also removes a leading BOM.
        lookup(name.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')))
    })
}

fn integer(value: &Value) -> Option<i32> {
    let number = value.as_f64()?;
    let n = number as i32;
    (n as f64 == number).then_some(n)
}

impl Catalog {
    pub fn new(options: &Value) -> Self {
        let mut catalog = Self::default();
        let Some(entries) = options.get("operatorInventory") else {
            return catalog;
        };
        let mut idle = Set::default();
        let mut seen = rustc_hash::FxHashSet::default();
        let mut invalid = |message: String| {
            catalog
                .issues
                .push(json!({"code": "INVENTORY_INVALID", "message": message}));
        };
        if let Some(entries) = entries.as_array() {
            for (index, row) in entries.iter().enumerate() {
                let line = index + 1;
                let Some(op) = row["operator"].as_str().and_then(inventory_operator) else {
                    invalid(format!("第 {line} 行：未知干员"));
                    continue;
                };
                if !seen.insert(op.char_id.as_str()) {
                    invalid(format!("第 {line} 行：{} 重复录入", op.name));
                    continue;
                }
                let stage = integer(&row["elitePhase"]).zip(integer(&row["level"]));
                if stage != Some((op.elite_phase, op.level)) {
                    let Some(owned) = stage.and_then(|(phase, level)| op.at_stage(phase, level))
                    else {
                        invalid(format!("第 {line} 行：{}：无效精英阶段或等级", op.name));
                        continue;
                    };
                    catalog.overrides.insert(op.char_id.clone(), owned);
                }
                idle.insert(op.char_id.clone());
            }
        } else {
            invalid("干员库必须为数组".into());
        }
        catalog.idle = Some(idle);
        catalog
    }

    pub fn has_inventory(&self) -> bool {
        self.idle.is_some()
    }

    pub fn idle_ids(&self) -> Vec<String> {
        match &self.idle {
            Some(ids) => ids.iter().cloned().collect(),
            None => all().keys().cloned().collect(),
        }
    }

    pub fn get(&self, id: &str) -> Option<&Operator> {
        self.overrides.get(id).or_else(|| all().get(id))
    }

    /// Imported phase only. For effective phase including omitted staff,
    /// read the elite_phase field of the operator returned by get().
    pub fn phase(&self, id: &str) -> Option<i32> {
        self.idle.as_ref()?.get(id)?;
        self.get(id).map(|op| op.elite_phase)
    }

    pub fn has(&self, id: &str, buff: &str) -> bool {
        self.get(id).is_some_and(|op| op.has(buff))
    }

    pub fn run_order_skill_rank(&self, id: &str, kind: &str) -> i32 {
        let Some(op) = self.get(id) else { return 0 };
        let (first, second) = match kind {
            "proviso" => ("trade_ord_against[000]", "trade_ord_against[010]"),
            "tequila" => ("trade_ord_long[000]", "trade_ord_long[010]"),
            _ => return 0,
        };
        if op.has(second) {
            2
        } else {
            i32::from(op.has(first))
        }
    }

    /// Dynamic simulations use the "efficiency-resources" admission scope.
    /// Invalid inventory rows take precedence over missing participants.
    pub fn validate(&self, _schedule: &Value, options: &Value) -> Vec<Value> {
        let Some(owned) = &self.idle else {
            return Vec::new();
        };
        if !self.issues.is_empty() {
            return self.issues.clone();
        }
        let resources = &options["efficiencyResources"];
        let mut references = Set::default();
        for field in ["extraWorkplaceOperatorIds", "trainingOperatorIds"] {
            for id in resources[field]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                if !owned.contains(id) {
                    references.insert(id.to_owned());
                }
            }
        }
        references
            .iter()
            .map(|id| {
                let name = all().get(id).map_or(id, |op| &op.name);
                json!({
                    "code": "INVENTORY_OPERATOR_NOT_OWNED",
                    "message": format!("{name}：参与排班或联动，但未录入干员库")
                })
            })
            .collect()
    }
}
