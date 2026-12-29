//! infra_main services run after planning. A prior visit can move the clock
//! across another gate or activate a new roster. Re-check each gate in order.
use super::{
    HOUR, ReturnMain, SECOND, Step, clue::Clue, drone::Drone, notification::Notification,
    todo_list_visible,
};
use crate::{
    Host, Value, World, micros,
    mower::runtime::{RuntimeError, Scheduler},
};
use anyhow::ensure;
use serde_json::json;

pub fn no_pending_mower_task(s: &Scheduler, w: &World, minutes: i64) -> bool {
    let before = micros(w.time) + minutes * 60 * SECOND;
    s.queue
        .iter()
        .all(|task| task.execution_failure.is_some() || task.time_micros >= before)
}

fn clue_due(s: &Scheduler, w: &World) -> bool {
    w.config["mowerServices"]["enableParty"] != false
        && s.last_clue_micros.is_none_or(|t| micros(w.time) - t > HOUR)
        && no_pending_mower_task(s, w, 3)
}

fn due(last: Option<i64>, now: i64, interval: &Value) -> bool {
    last.is_none_or(|t| t < now - micros(interval.as_f64().unwrap_or(3.0)))
}

fn drone_due(s: &Scheduler, w: &World) -> bool {
    w.config["mowerDroneRoom"].is_string()
        && due(
            s.drone_time_micros,
            micros(w.time),
            &w.config["mowerServices"]["droneIntervalHours"],
        )
        && no_pending_mower_task(s, w, 2)
}

fn reload_due(s: &Scheduler, w: &World) -> bool {
    let settings = &w.config["mowerServices"];
    !settings["reloadRooms"].is_null()
        && no_pending_mower_task(s, w, 2)
        && due(
            s.reload_time_micros,
            micros(w.time),
            &settings["maaGapHours"],
        )
}

pub fn todo_task_needs_io(s: &Scheduler, w: &World) -> bool {
    clue_due(s, w) || drone_due(s, w) || reload_due(s, w)
}

#[derive(Debug, Clone)]
enum Phase {
    Return(ReturnMain),
    Todo,
    Clue(Clue),
    DroneGate,
    Drone(Drone),
    Reload,
    BeforeNotification(ReturnMain),
    Notification(Notification),
    Abort,
}

#[derive(Debug, Clone)]
pub(super) struct Services {
    phase: Phase,
    retries: u8,
}

impl Default for Services {
    fn default() -> Self {
        Self {
            phase: Phase::Return(ReturnMain::default()),
            retries: 3,
        }
    }
}

impl Services {
    pub(super) fn step(&mut self, s: &mut Scheduler, w: &mut World, host: &mut Host) -> Step {
        match self.advance(s, w, host) {
            Err(error)
                if matches!(
                    error.downcast_ref::<RuntimeError>(),
                    Some(RuntimeError::Recognize(_))
                ) =>
            {
                let notification = matches!(
                    self.phase,
                    Phase::BeforeNotification(_) | Phase::Notification(_)
                );
                let code = if notification {
                    "mower-notification-recognize-retry"
                } else {
                    "mower-todo-recognize-retry"
                };
                w.diagnostics
                    .push(json!({"code":code,"message":error.to_string()}));
                self.retries -= 1;
                self.phase = if self.retries == 0 {
                    Phase::Abort
                } else if notification {
                    Phase::BeforeNotification(ReturnMain::default())
                } else {
                    Phase::Todo
                };
                Ok(Some(3 * SECOND))
            }
            other => other,
        }
    }

    fn advance(&mut self, s: &mut Scheduler, w: &mut World, host: &mut Host) -> Step {
        loop {
            match &mut self.phase {
                Phase::Return(back) => {
                    if let Some(delay) = back.step(w)? {
                        return Ok(Some(delay));
                    }
                    self.phase = Phase::Todo;
                }
                Phase::Todo => {
                    if host.production.is_none() {
                        if !s.run_flags.todo_task {
                            w.diagnostic("mower-todo-io-unavailable","Native clue/drone/reload lifecycle input is unavailable in this decision-only run");
                            s.run_flags.todo_task = true;
                        }
                        return Ok(None);
                    }
                    if s.run_flags.todo_task {
                        self.retries = 3;
                        self.phase = Phase::BeforeNotification(ReturnMain::default());
                    } else if clue_due(s, w) {
                        self.phase = Phase::Clue(Clue::new(None));
                    } else {
                        self.phase = Phase::DroneGate;
                    }
                }
                Phase::Clue(job) => {
                    if let Some(delay) = job.step(s, w, host)? {
                        return Ok(Some(delay));
                    }
                    self.phase = Phase::DroneGate;
                }
                Phase::DroneGate => {
                    self.phase = if drone_due(s, w) {
                        let room = w.config["mowerDroneRoom"]
                            .as_str()
                            .expect("checked drone room");
                        Phase::Drone(Drone::new(s, w, room))
                    } else {
                        Phase::Reload
                    };
                }
                Phase::Drone(job) => {
                    if let Some(delay) = job.step(w, host)? {
                        return Ok(Some(delay));
                    }
                    // Even a failed-to-spend visit records the time.
                    s.drone_time_micros = Some(micros(w.time));
                    self.phase = Phase::Reload;
                }
                Phase::Reload => {
                    if reload_due(s, w) {
                        // scheduleSimulation supplies no non-empty reload device.
                        // The empty list updates reload_time without a UI action.
                        ensure!(
                            w.config["mowerServices"]["reloadRooms"]
                                .as_array()
                                .is_some_and(Vec::is_empty),
                            "Native nonempty reload lifecycle observations are unavailable"
                        );
                        s.reload_time_micros = Some(micros(w.time));
                    }
                    s.run_flags.todo_task = true;
                    self.phase = Phase::Todo;
                }
                Phase::BeforeNotification(back) => {
                    if s.run_flags.collect_notification && !todo_list_visible(w) {
                        return Ok(None);
                    }
                    if let Some(delay) = back.step(w)? {
                        return Ok(Some(delay));
                    }
                    self.phase = Phase::Notification(Notification::default());
                }
                Phase::Notification(job) => return job.step(s, w, host, &mut self.retries),
                Phase::Abort => {
                    s.base_run_aborted = true;
                    return Ok(None);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drone_and_reload_require_strictly_elapsed_intervals() {
        assert!(due(None, 0, &Value::Null));
        assert!(!due(Some(0), 3 * HOUR, &Value::Null));
        assert!(due(Some(0), 3 * HOUR + 1, &Value::Null));
        assert!(!due(Some(1), HOUR / 2 + 1, &json!(0.5)));
        assert!(due(Some(1), HOUR / 2 + 2, &json!(0.5)));
    }
}
