//! Mower shift preview, coalescing and recovery admission.
//! Based on this project's TypeScript adaptation of ArkMowers/arknights-mower
//! alpha b2d9ac85fe070e805aadf0d5f44fc095c1e95253 and ae9fc322 (MIT, Nano).
//! Nothing is moved in the physical roster until the whole preview succeeds.
use super::{
    alpha, backup, correction,
    data::{self, Data, Op},
    meta, ordinary,
    queue::{self, Kind, Queue, Task},
    rooms,
    runtime::{self, RuntimeError, Scheduler},
};
use crate::{Host, Map, Plan, Set, World};
use anyhow::Result;
use std::borrow::Cow;

mod cycle;
mod departure;
mod dependency;
mod dispatch;
mod journal;
mod overlay;
mod projection;
mod transition;
mod wait;

pub use departure::{RecoveryBlocked, complete_departed_recovery, covered_recovery_pending};
pub use dependency::verified_recovery_dependency_return;
pub use dispatch::{
    DispatchResult, PreviewResult, coordination_members, dispatch_exhaust_off_task,
    initialize_rooms, preview_shift_task,
};
pub use overlay::{
    coalesce_backup_transition, merge_plan_overlay, merge_shift_transition, strip_current,
};
pub use projection::record_dorm_admission_single;
pub use wait::{
    RecoveryWait, next_preview_recovery_observation, observe_and_resume_preview_recovery,
    park_backup_departure_recovery, resume_preview_recovery,
};

const SHARED_CONFLICT: &str = "绑组共享替班冲突，保留原任务并等待岗位释放";
const FORCED_WORK: &str = "副表要求整组强制上班，等待副表退出";
const NO_BED: &str = "副表下班干员尚无可用恢复床位，保留原任务";
const MAX_PASSES: usize = 64;
fn veto(msg: &str) -> anyhow::Error {
    RuntimeError::Preview(msg.into()).into()
}

fn at<'a>(plan: &'a Plan, room: &str, index: impl TryInto<usize>) -> Option<&'a str> {
    let index = index.try_into().ok()?;
    plan.get(room)?.get(index).map(String::as_str)
}

fn split_slot(slot: &str) -> Option<(&str, usize)> {
    let (room, index) = slot.split_once('\0')?;
    Some((room, index.parse().ok()?))
}

fn set_slot(plan: &mut Plan, layout: &Plan, room: &str, index: usize, name: &str) {
    let Some(width) = layout.get(room).map(Vec::len) else {
        return;
    };
    let row = plan
        .entry(room.to_owned())
        .or_insert_with(|| vec!["Current".into(); width]);
    if index >= row.len() {
        row.resize(index + 1, "Current".into())
    }
    row[index] = name.to_owned();
}

/// The active shift and other due work normally form a prefix. Borrow the
/// remaining interval unless some claimed tasks are interleaved in the queue.
fn matching_tasks(tasks: &[Task], keep: impl Fn(&Task) -> bool) -> Cow<'_, [Task]> {
    let Some(first) = tasks.iter().position(&keep) else {
        return Cow::Borrowed(&[]);
    };
    let end = tasks.iter().rposition(&keep).unwrap() + 1;
    let slice = &tasks[first..end];
    if slice.iter().all(&keep) {
        Cow::Borrowed(slice)
    } else {
        Cow::Owned(slice.iter().filter(|t| keep(t)).cloned().collect())
    }
}

fn frozen(t: &Task) -> bool {
    t.arrangement_started || t.backup_shift_active || t.product_shift_locked
}

#[cfg(test)]
mod tests;
