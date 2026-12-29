//! The simulator supplies an empty clue inventory and no page badges
//! (mowerNativeClueIO). Preserve each UI delay, the giveaway tap debounce,
//! the party timer and the actual END backup evaluation on this path.
use super::{DETAILS, SECOND, Step, enter_room};
use crate::{
    Host, Value, World, micros,
    mower::{
        queue::{Kind, Query, Task},
        runtime::Scheduler,
    },
};
use anyhow::{Result, ensure};
use serde_json::json;

pub fn clear_expired_party_time(s: &mut Scheduler, w: &World) {
    s.party_time_micros = None;
    let cached = &s.data.party_time;
    if cached.is_null()
        || cached["timeMicros"]
            .as_f64()
            .is_some_and(|v| v <= micros(w.time) as f64)
    {
        s.data.party_time = Value::Null;
    }
}

fn detect_party(s: &mut Scheduler, w: &World) -> Result<()> {
    let now = micros(w.time);
    let countdown = &w.config["mowerClueObservations"]["partyEndMicros"];
    let end = if let Some(end) = countdown.as_f64() {
        let seconds = (end - now as f64) / SECOND as f64;
        let at = now as f64 + (seconds * SECOND as f64).round_ties_even();
        ensure!(
            at.abs() <= 9_007_199_254_740_991.0,
            "Invalid Mower party time"
        );
        (at > now as f64).then_some(at as i64)
    } else {
        None
    };
    // A direct UI observation can clear even an unexpired prediction.
    s.party_time_micros = end;
    s.data.party_time = end.map_or(Value::Null, |at| json!({"timeMicros":at}));
    if let Some(end) = end
        && s.queue
            .find(Query {
                kind: Some(Kind::ClueParty),
                ..Default::default()
            })
            .is_none()
    {
        s.queue.push(Task::new(Kind::ClueParty, end - 1_000));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy)]
enum Page {
    Start,
    Board(u8),
    Confidential,
    Giveaway,
    Exit,
    Back,
}

#[derive(Debug, Clone)]
pub(super) struct Clue {
    page: Page,
    task: Option<u64>,
}

impl Clue {
    pub(super) fn new(task: Option<u64>) -> Self {
        Self {
            page: Page::Start,
            task,
        }
    }

    pub(super) fn step(&mut self, s: &mut Scheduler, w: &mut World, host: &mut Host) -> Step {
        match self.page {
            Page::Start => {
                ensure!(
                    host.production.is_some(),
                    "Native clue lifecycle requires explicit observations"
                );
                if self.task.is_some() {
                    clear_expired_party_time(s, w);
                }
                enter_room(w, "meeting");
                // First tap the bottom-left corner, then probe the board three times.
                self.page = Page::Board(3);
            }
            Page::Board(0) => self.page = Page::Confidential,
            Page::Board(remaining) => {
                self.page = Page::Board(remaining - 1);
                return Ok(Some(SECOND / 2));
            }
            Page::Confidential => {
                "INFRA_CONFIDENTIAL".clone_into(&mut w.ui_scene);
                // No daily, receive or fast-place badges. CTap is still timed.
                self.page = Page::Giveaway;
            }
            Page::Giveaway => {
                let at = micros(w.time) - SECOND;
                if s.clue_tap_at_micros
                    .is_none_or(|last| at - last > 10 * SECOND)
                {
                    s.clue_tap_at_micros = Some(at);
                    "CLUE_GIVE_AWAY".clone_into(&mut w.ui_scene);
                    self.page = Page::Exit;
                }
            }
            Page::Exit => {
                "INFRA_CONFIDENTIAL".clone_into(&mut w.ui_scene);
                self.page = Page::Back;
            }
            Page::Back => {
                DETAILS.clone_into(&mut w.ui_scene);
                let result = detect_party(s, w)
                    .and_then(|()| s.run_backup_phase(w, host, "END", Default::default()));
                if let Err(error) = result {
                    w.diagnostics.push(
                        json!({"code":"mower-clue-observation-error","message":error.to_string()}),
                    );
                }
                s.last_clue_micros = Some(micros(w.time));
                if let Some(id) = self.task {
                    s.run_flags.collect_notification = true;
                    s.queue.consume(id);
                }
                return Ok(None);
            }
        }
        Ok(Some(SECOND))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_clear_preserves_future_predictions_until_a_confirmed_read() {
        let mut s = Scheduler::default();
        let mut w = World::default();
        s.data.party_time = json!({"timeMicros":2*SECOND});
        clear_expired_party_time(&mut s, &w);
        assert_eq!(s.data.party_time["timeMicros"], 2 * SECOND);
        detect_party(&mut s, &w).unwrap();
        assert!(s.data.party_time.is_null());
        w.config = json!({"mowerClueObservations":{"partyEndMicros":3*SECOND}});
        detect_party(&mut s, &w).unwrap();
        detect_party(&mut s, &w).unwrap();
        assert_eq!(s.party_time_micros, Some(3 * SECOND));
        assert_eq!(s.queue.len(), 1);
        assert_eq!(s.queue[0].time_micros, 3 * SECOND - 1_000);
    }
}
