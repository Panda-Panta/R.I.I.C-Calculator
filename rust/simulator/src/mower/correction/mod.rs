//! Observation-driven staffing correction, exhaustion support and Fiammetta.
//! Based on the TypeScript ports of Mower c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88,
//! alpha b2d9ac8, 721c6c3 and ae9fc322 (MIT, Copyright 2021 Nano).
use super::data::Op;
use crate::Plan;

mod alpha_support;
mod planning;
mod posts;
mod replacements;
mod reservations;
mod scheduling;
mod support;

pub use alpha_support::{plan_alpha_exhaust_support, validate_coordination_support};
pub use planning::{
    CorrectionMeta, correction_plan, plan_correction, prepare_correction_recovery,
    refresh_derived_correction,
};
pub use replacements::{
    is_dorm_replacement, not_valid, off_duty_full_recovery_members, prefer_resting_replacements,
};
pub use reservations::{ExhaustSignatures, exhaust_task_signatures, invalidate_exhaust_tasks};
pub use scheduling::{fia_targets_full, schedule_fia_and_exhaust, select_fia_target};
pub use support::plan_exhaust_support;

fn placeholder(name: &str) -> bool {
    matches!(name, "" | "Current" | "Free")
}

fn at_post(op: &Op) -> bool {
    op.current_room == op.room && op.current_index == op.index
}

fn working(op: &Op) -> bool {
    !op.current_room.is_empty() && !op.is_resting()
}

fn slot<'a>(plan: &'a Plan, room: &str, index: i32) -> Option<&'a str> {
    plan.get(room)?
        .get(usize::try_from(index).ok()?)
        .map(String::as_str)
}

fn set_slot(plan: &mut Plan, template: &Plan, room: &str, index: i32, name: &str) {
    let Some(row) = template.get(room) else {
        return;
    };
    let Ok(index) = usize::try_from(index) else {
        return;
    };
    if index >= row.len() {
        return;
    }
    let target = match plan.get_mut(room) {
        Some(target) => target,
        None => {
            let target = (0..row.len())
                .map(|i| if i == index { name } else { "Current" }.to_owned())
                .collect();
            plan.insert(room.to_owned(), target);
            return;
        }
    };
    if index >= target.len() {
        target.resize(row.len(), "Current".into());
    }
    name.clone_into(&mut target[index]);
}

fn remove_current_rows(plan: &mut Plan) {
    plan.retain(|_, row| row.iter().any(|name| name != "Current"));
}

#[cfg(test)]
mod tests;
