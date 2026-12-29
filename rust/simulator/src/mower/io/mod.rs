//! Headless Mower service continuations. Each positive delay returns control
//! to the scheduler. On resume we sample the live production clock and roster.
//! Adapted from Mower alpha c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88
//! (MIT, Copyright 2021 Nano) and the calculator's stable UI observations.
use crate::{
    Host, World,
    mower::{queue::Task, runtime::Scheduler},
};
use anyhow::{Result, bail};

mod clue;
mod drone;
mod notification;
mod orders;
mod services;

pub use clue::clear_expired_party_time;
pub use orders::{TailResult, can_reuse_startup_mood, try_run_order_tail_sync};
pub use services::{no_pending_mower_task, todo_task_needs_io};

const SECOND: i64 = 1_000_000;
const HOUR: i64 = 3_600 * SECOND;
const MAIN: &str = "INFRA_MAIN";
const DETAILS: &str = "INFRA_DETAILS";
const TODO: &str = "INFRA_TODOLIST";
type Step = Result<Option<i64>>;

pub fn todo_list_visible(w: &World) -> bool {
    w.ui_scene == TODO
}

fn ui_delay(w: &World) -> i64 {
    if w.config["mowerFastZeroDelayUI"] == true {
        0
    } else {
        SECOND
    }
}

fn enter_room(w: &mut World, room: &str) {
    DETAILS.clone_into(&mut w.ui_scene);
    room.clone_into(&mut w.ui_last_room);
}

#[derive(Debug, Clone, Default)]
struct ReturnMain {
    waiting: bool,
}

impl ReturnMain {
    fn step(&mut self, w: &mut World) -> Step {
        if !self.waiting {
            match w.ui_scene.as_str() {
                MAIN | TODO | "" => return Ok(None),
                DETAILS => {}
                scene => bail!("Native scene graph input is unavailable for {scene}"),
            }
            let delay = ui_delay(w);
            if delay > 0 {
                self.waiting = true;
                return Ok(Some(delay));
            }
        }
        MAIN.clone_into(&mut w.ui_scene);
        w.ui_last_room.clear();
        self.waiting = false;
        Ok(None)
    }
}

#[derive(Debug, Clone)]
pub struct Job(Work);

#[derive(Debug, Clone)]
enum Work {
    Orders(orders::Orders),
    Clue(clue::Clue),
    Services(services::Services),
    Return(ReturnMain),
    Done,
}

impl Job {
    pub fn startup() -> Self {
        Self(Work::Orders(orders::Orders::startup()))
    }
    pub fn order_tail(last_arranged_room: &str) -> Self {
        Self(Work::Orders(orders::Orders::tail(last_arranged_room)))
    }
    pub fn refresh_task(task: &Task) -> Self {
        Self(Work::Orders(orders::Orders::refresh(task)))
    }
    pub fn clue_task(task: &Task) -> Self {
        Self(Work::Clue(clue::Clue::new(Some(task.id))))
    }
    pub fn services() -> Self {
        Self(Work::Services(services::Services::default()))
    }
    pub fn return_main() -> Self {
        Self(Work::Return(ReturnMain::default()))
    }

    /// Stop at the first positive sleep. Zero-delay taps run synchronously.
    pub fn step(&mut self, s: &mut Scheduler, w: &mut World, host: &mut Host) -> Step {
        let result = match &mut self.0 {
            Work::Orders(job) => job.step(s, w, host),
            Work::Clue(job) => job.step(s, w, host),
            Work::Services(job) => job.step(s, w, host),
            Work::Return(job) => job.step(w),
            Work::Done => return Ok(None),
        }?;
        if result.is_none() {
            self.0 = Work::Done;
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests;
