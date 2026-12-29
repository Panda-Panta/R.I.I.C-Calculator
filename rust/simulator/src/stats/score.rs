//! Conventional output over the observed window. Settlement, potential output,
//! raw inventory and clue progress have intentionally separate accounting.
use crate::Value;
use anyhow::{Result, ensure};
use serde_json::json;

pub fn virtual_gold_equivalent(gold_cost: f64, lmd_reward: f64) -> f64 {
    (lmd_reward - gold_cost * 500.).max(0.) / 500.
}

pub fn simulation_output_orders(report: &Value) -> impl Iterator<Item = &Value> {
    let production = &report["production"];
    let event_type = if production["assumptions"]["outputMode"] == "potential" {
        "order-completed"
    } else {
        "order-collected"
    };
    let start = report["assumptions"]["warmupHours"].as_f64().unwrap_or(0.);
    let end = report["elapsedHours"].as_f64().unwrap_or(0.);
    production["events"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(move |event| {
            if event["type"] != event_type {
                return None;
            }
            let time = event["time"].as_f64()?;
            (time > start && time <= end)
                .then(|| event.get("order"))
                .flatten()
                .filter(|v| v.is_object())
        })
}

fn quantity(record: &Value, key: &str) -> f64 {
    record[key].as_f64().unwrap_or(0.)
}

pub fn simulation_output_amounts(report: &Value) -> Result<Value> {
    let p = &report["production"];
    ensure!(
        report["success"] == true && p["success"] == true && quantity(report, "observedHours") > 0.,
        "模拟未完成，无法评分"
    );
    let mut virtual_gold = 0.;
    let mut orundum = 0.;
    for order in simulation_output_orders(report) {
        virtual_gold +=
            virtual_gold_equivalent(quantity(order, "goldCost"), quantity(order, "lmdReward"));
        orundum += quantity(order, "orundumReward");
    }
    if p["assumptions"]["outputMode"] != "potential" {
        let received = &p["sample"]["inflows"];
        return Ok(json!({
            "exp": quantity(received, "exp"), "gold": quantity(received, "gold"),
            "orderLmd": quantity(received, "lmd"), "fragments": quantity(received, "fragment"),
            "orundum": quantity(received, "orundum"), "virtualGold": virtual_gold
        }));
    }

    // A product switch can leave the final recipe different from the one
    // that produced the fragments. Only legacy reports lack recipe totals.
    let mut fragments = 0.;
    for room in p["manufacturing"].as_array().into_iter().flatten() {
        if !room["sampleCompletedByProduct"].is_null() {
            fragments += quantity(&room["sampleCompletedByProduct"], "fragment");
        } else if room["product"] == "fragment" {
            fragments += quantity(room, "sampleCompletedItems");
        }
    }
    let mut amounts = p["sample"]["completed"].clone();
    ensure!(amounts.is_object(), "无效的完成产出或采样时长");
    amounts["virtualGold"] = virtual_gold.into();
    amounts["fragments"] = fragments.into();
    amounts["orundum"] = orundum.into();
    Ok(amounts)
}

pub fn score_production(completed: &Value, hours: f64, weights: &Value) -> Result<Value> {
    ensure!(
        hours.is_finite()
            && hours > 0.
            && completed.as_object().is_some_and(|o| o
                .values()
                .all(|v| v.as_f64().is_some_and(|n| n.is_finite() && n >= 0.)))
            && ["gold", "exp", "orderLmd"]
                .iter()
                .all(|key| completed.get(*key).is_some()),
        "无效的完成产出或采样时长"
    );

    let weight = |key: &str, default: f64| -> Result<f64> {
        let Some(value) = weights.get(key) else {
            return Ok(default);
        };
        value
            .as_f64()
            .filter(|v| v.is_finite() && *v >= 0.)
            .ok_or_else(|| anyhow::anyhow!("产出加权系数必须是有限的非负数"))
    };
    // Preserve TS multiplication and division order; factoring out 24/hours
    // from the first three terms can change rounding for fractional windows.
    let exp = quantity(completed, "exp") * 24. / hours;
    let gold_value = quantity(completed, "gold") * 500. * 24. / hours;
    let order_value = quantity(completed, "orderLmd") * 24. / hours;
    let factor = 24. / hours;
    let weighted_exp = weight("exp", 1.)? * exp;
    let weighted_gold =
        weight("gold", 0.8)? * (gold_value + quantity(completed, "virtualGold") * 500. * factor);
    let weighted_orders = weight("orders", 0.2)? * order_value;
    let weighted_fragments = weight("fragments", 0.)? * quantity(completed, "fragments") * factor;
    let weighted_orundum = weight("orundum", 0.)? * quantity(completed, "orundum") * factor;
    let total =
        weighted_exp + weighted_gold + weighted_orders + weighted_fragments + weighted_orundum;
    ensure!(total.is_finite(), "加权产出超出有效数值范围");
    Ok(json!({
        "exp": exp, "goldValue": gold_value, "orderValue": order_value,
        "weightedExp": weighted_exp, "weightedGold": weighted_gold, "weightedOrders": weighted_orders,
        "weightedFragments": weighted_fragments, "weightedOrundum": weighted_orundum, "total": total
    }))
}

pub fn score_simulation_production(report: &Value) -> Result<Value> {
    score_production(
        &simulation_output_amounts(report)?,
        quantity(report, "observedHours"),
        &report["inputs"]["options"]["productionWeights"],
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Value {
        let order = json!({"goldCost":2,"lmdReward":1250,"orundumReward":20});
        json!({
            "success":true, "assumptions":{"warmupHours":3}, "observedHours":12, "elapsedHours":15,
            "production":{
                "success":true, "assumptions":{"outputMode":"potential"},
                "sample":{
                    "completed":{"exp":1000,"gold":3,"orderLmd":1250},
                    "inflows":{"exp":500,"gold":2,"lmd":1500,"fragment":3,"orundum":10}
                },
                "manufacturing":[
                    {"product":"exp","sampleCompletedByProduct":{"fragment":4,"exp":1},"sampleCompletedItems":5},
                    {"product":"fragment","sampleCompletedByProduct":{"gold":3},"sampleCompletedItems":3},
                    {"product":"fragment","sampleCompletedItems":2}
                ],
                "events":[
                    {"type":"order-completed","time":3,"order":order},
                    {"type":"order-collected","time":5,"order":{"goldCost":2,"lmdReward":1500}},
                    {"type":"order-completed","time":15,"order":order},
                    {"type":"order-completed","time":16,"order":order}
                ]
            }
        })
    }

    #[test]
    fn completed_and_settled_use_different_orders_and_product_totals() {
        let mut report = fixture();
        let completed = simulation_output_amounts(&report).unwrap();
        assert_eq!(
            completed,
            json!({"exp":1000,"gold":3,"orderLmd":1250,"virtualGold":0.5,"fragments":6.0,"orundum":20.0})
        );
        assert_eq!(
            score_simulation_production(&report).unwrap()["total"],
            5300.
        );
        report["production"]["assumptions"]["outputMode"] = "settled".into();
        report["inputs"]["options"]["productionWeights"] = json!({"fragments":1,"orundum":3.5});
        let settled = simulation_output_amounts(&report).unwrap();
        assert_eq!(
            settled,
            json!({"exp":500.0,"gold":2.0,"orderLmd":1500.0,"virtualGold":1.0,"fragments":3.0,"orundum":10.0})
        );
        assert_eq!(
            score_simulation_production(&report).unwrap()["total"],
            4076.
        );
        assert_eq!(virtual_gold_equivalent(4., 500.), 0.);
    }

    #[test]
    fn invalid_reports_and_overflow_do_not_score() {
        let mut report = fixture();
        report["production"]["success"] = false.into();
        assert!(score_simulation_production(&report).is_err());
        let valid = json!({"exp":1,"gold":1,"orderLmd":1});
        for bad in [
            json!({"exp":null}),
            json!({"gold":-1}),
            json!({"orundum":"1"}),
        ] {
            assert!(score_production(&valid, 24., &bad).is_err());
        }
        assert!(score_production(&valid, 0., &Value::Null).is_err());
        assert!(score_production(&valid, f64::MIN_POSITIVE, &Value::Null).is_err());
    }
}
