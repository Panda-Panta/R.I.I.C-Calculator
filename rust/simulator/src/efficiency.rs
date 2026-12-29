//! Output-room productivity and capacities for a single simulation frame.
//! Residents include exhausted operators. Only active providers supply skills
//! and staffing, except for explicit presence and external-grant rules.

mod cache;
mod inputs;
mod manufacture;
mod parse;
mod power;
mod temporal;
#[cfg(test)]
mod tests;
mod trade;

pub use cache::{EvaluationCache, evaluate_all, evaluate_dorms};
pub use manufacture::manufacturing_capacity;
pub use parse::Rule;
pub use temporal::{
    TemporalPlan, at_time, is_warmup_skill, temporal_boundaries, temporal_skill_bonus,
};
pub use trade::trade_order_capacity;

use crate::{
    Evaluation, Frame, Room,
    catalog::{Operator, Skill},
    global::work_platform,
};

fn active<'a>(frame: &'a Frame, ids: &[String]) -> Vec<&'a Operator> {
    let mut providers = Vec::with_capacity(ids.len());
    for id in ids {
        if frame.active.contains(id)
            && let Some(op) = frame.op(id)
        {
            providers.push(op);
        }
    }
    providers
}

fn present(frame: &Frame) -> impl Iterator<Item = &Operator> {
    frame
        .global
        .present_operators
        .iter()
        .filter_map(|id| frame.op(id))
}

fn in_rooms<'a>(frame: &'a Frame, kind: &'static str) -> impl Iterator<Item = &'a String> {
    frame
        .rooms
        .iter()
        .filter(move |room| room.kind == kind)
        .flat_map(|room| &room.operator_ids)
}

fn dorm_levels(frame: &Frame) -> f64 {
    frame.dorms.iter().map(|d| f64::from(d.level)).sum()
}

fn enthusiasm(frame: &Frame, controls: &[&Operator]) -> f64 {
    controls
        .iter()
        .map(|op| match op.char_id.as_str() {
            "char_4186_tmoris" | "char_4185_amoris" => 10.,
            "char_4183_mortis" => 20.,
            "char_4184_dolris" => f64::from(frame.dormitory_occupant_count),
            _ => 0.,
        })
        .sum()
}

fn unquantified(result: &mut Evaluation, op: &Operator, skill: &Skill) {
    result
        .unquantified_skills
        .push(format!("{}·{}", op.name, skill.name));
}

pub fn justice_knight_supports_wild_mane(frame: &Frame) -> bool {
    let id = "char_4000_jnight";
    frame.active.contains(id)
        && frame.has(id, "power_prod_spd_P[000]")
        && in_rooms(frame, "power").any(|operator| operator == id)
}

/// Calculate the simulation fields at the sampling point already selected by
/// the event loop. Work hours reflect the current uninterrupted session.
pub fn evaluate(frame: &Frame, room: &Room) -> Evaluation {
    let providers = active(frame, &room.operator_ids);
    let mut result = Evaluation {
        staff_bonus: providers.len() as f64 * if room.kind == "power" { 5. } else { 1. },
        skill_bonus: room.skill_bonus,
        ..Default::default()
    };
    if room.kind != "trading" {
        result.quality = room.quality.clone();
        result.special_order = room.special_order.clone();
    }
    match room.kind.as_str() {
        "manufacture" => manufacture::apply(frame, room, &providers, &mut result),
        "trading" => trade::apply(frame, room, &providers, &mut result),
        "power" => power::apply(frame, room, &providers, &mut result),
        _ => (),
    }
    result.efficiency_percent = 100. + result.staff_bonus + result.skill_bonus;
    result
}
