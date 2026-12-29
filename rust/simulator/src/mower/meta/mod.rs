//! Dorm return, release and recovery decisions for the Mower scheduler.
//! Adapted from the TypeScript ports of Mower alpha c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88,
//! b2d9ac8, ab0a4e5 and ae9fc322 (MIT, Copyright 2021 Nano).
use super::data::{Data, Op};
use super::queue::{Queue, Task};
use anyhow::Result;

mod alpha;
mod cache;
mod dorm_tasks;
mod fixed;
mod recovery;
mod release;
mod retained;
mod standard;
mod urgent;

pub use cache::AlphaMetaCache;
pub use recovery::*;
pub use release::*;
pub use retained::*;
pub use urgent::*;

const SECOND: i64 = 1_000_000;
const EIGHT_MINUTES: i64 = 480 * SECOND;
type Dependency<'a> = Option<&'a super::queue::TryDependencyReturn<'a>>;

pub fn rest_unit_key(op: &Op) -> String {
    if op.group.is_empty() {
        format!("operator:{}", op.name)
    } else {
        format!("group:{}", op.group)
    }
}

pub fn plan_metadata(
    data: &mut Data,
    queue: &mut Queue,
    dependency_return: Dependency<'_>,
) -> Result<()> {
    if data.alpha {
        let limited = plan_mood_limit_releases(data);
        return alpha::plan_alpha_metadata(data, queue, limited, dependency_return);
    }
    if queue.tasks.iter().any(|t| t.backup_shift_active) {
        return Ok(());
    }
    anyhow::ensure!(
        !data.policy.experimental_dorm_logic,
        "Experimental product locks and dorm projection require their source port"
    );
    standard::plan_standard_metadata(data, queue, dependency_return)
}

#[cfg(test)]
mod oracle;
#[cfg(test)]
mod tests;
