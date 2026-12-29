//! Offline, single-process R.I.I.C. simulation from raw roster to production report.
pub mod activity;
pub mod catalog;
mod clock;
pub mod compile;
pub mod dorm;
pub mod efficiency;
pub mod global;
mod host;
mod layout;
pub mod model;
mod moods;
pub mod morale;
pub mod mower;
mod placement;
mod plan;
pub mod production;
mod projection;
mod report;
mod request;
mod simulation;
pub mod stats;
pub mod valuation;
#[cfg(target_arch = "wasm32")]
mod wasm;
pub use host::Host;
pub use model::*;
pub use report::Report;
pub use simulation::{Progress, simulate, simulate_with_progress};
