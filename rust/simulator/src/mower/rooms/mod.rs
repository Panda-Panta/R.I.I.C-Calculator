//! Physical rooms, observation, selection and confirmation in the Mower simulator.
//! Based on the TypeScript port of Mower alpha c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88
//! (MIT, Copyright 2021 Nano). The physical roster and observed positions deliberately
//! differ until a room is read. Projection works on a separate decision state.

mod arrange;
mod indexed;
mod observations;
mod physical;
mod projection;
mod read;
mod recovery;
mod selection;

pub use arrange::arrange_room_steps;
pub use observations::{correct_dorm, invalidate_dorm_time, settled_idle_bed};
pub use physical::{physical_rate, physical_room, project_public_schedule, project_public_state};
pub use projection::project_arrangements;
pub(crate) use projection::restore_timers;
pub use read::{observe_room, read_agent_mood, read_missing_return_recovery};

/// Each simulation owns its scratch and physical index. Public callers
/// can mutate the world between calls and therefore always use the live maps.
#[derive(Default)]
pub(crate) struct Buffers {
    pub(crate) managed: bool,
    physical: indexed::Index,
    residents: Vec<usize>,
    slots: crate::Plan,
    arrangement: arrange::Rows,
    picker: selection::Picker,
    targets: Vec<bool>,
    present: Vec<bool>,
    departure: String,
    prior_room: String,
    timer_labels: Vec<String>,
    recovery_row: Vec<String>,
    names: Vec<String>,
    stale: Vec<String>,
    deadline: String,
}

const FIA: &str = "菲亚梅塔";

fn concrete(name: &str) -> bool {
    !matches!(name, "" | "Current" | "Free")
}

#[cfg(test)]
mod tests;
