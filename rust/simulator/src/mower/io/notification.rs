//! Notification checks use a one-minute dispatch guard. An already open
//! to-do page bypasses that guard. Each resource has its own timed bulk tap.
//! Recycle follows the Mower alpha 9091f2b extension.
use super::{
    MAIN, SECOND, Step, TODO, services::no_pending_mower_task, todo_list_visible, ui_delay,
};
use crate::{Host, World, micros, mower::runtime::Scheduler, production::Production};
use anyhow::{Context, Result};

#[derive(Debug, Clone, Copy)]
enum Resource {
    Bill,
    Factory,
    Recycle,
}

impl Resource {
    fn pending(self, p: &Production) -> bool {
        match self {
            Self::Bill => p.native_pending_trade_orders(None) > 0,
            Self::Factory => p.native_pending_manufacturing_items() > 0,
            Self::Recycle => p.native_pending_recycle_items() > 0,
        }
    }

    fn collect(self, w: &mut World, host: &mut Host) -> Result<()> {
        match self {
            Self::Bill | Self::Factory => {
                let (prod, frame) = host.production_and_frame(w);
                let prod = prod.context("Missing native production")?;
                if matches!(self, Self::Bill) {
                    prod.native_collect_trade_orders(w, frame)?;
                } else {
                    prod.native_collect_manufacturing_items(w, frame)?;
                }
            }
            Self::Recycle => host
                .production
                .as_mut()
                .context("Missing native production")?
                .native_collect_recycle_items(w)?,
        }
        Ok(())
    }
}

// The native headless interface never has a collectible trust badge.
const RESOURCES: [Resource; 3] = [Resource::Bill, Resource::Factory, Resource::Recycle];

fn due(last: Option<i64>, now: i64, recycle: bool) -> bool {
    let cutoff = now - 900 * SECOND;
    last.is_none_or(|t| if recycle { t <= cutoff } else { t < cutoff })
}

#[derive(Default, Debug, Clone, Copy)]
enum Phase {
    #[default]
    Start,
    Detect(bool),
    Open,
    Todo,
    Find(usize),
    Collect(usize),
    Close,
}

#[derive(Default, Debug, Clone)]
pub(super) struct Notification {
    phase: Phase,
    recycle: bool,
}

impl Notification {
    pub(super) fn step(
        &mut self,
        s: &mut Scheduler,
        w: &mut World,
        host: &mut Host,
        retries: &mut u8,
    ) -> Step {
        loop {
            let p = host
                .production
                .as_ref()
                .context("Missing native production")?;
            let delay = ui_delay(w);
            match self.phase {
                Phase::Start => {
                    self.phase =
                        if !s.run_flags.collect_notification && no_pending_mower_task(s, w, 1) {
                            Phase::Detect(false)
                        } else {
                            s.run_flags.collect_notification = true;
                            Phase::Todo
                        };
                }
                Phase::Detect(slept) => {
                    if RESOURCES.iter().any(|resource| resource.pending(p)) {
                        self.phase = Phase::Open;
                    } else if !slept {
                        self.phase = Phase::Detect(true);
                    } else {
                        s.run_flags.collect_notification = true;
                        self.phase = Phase::Todo;
                        continue;
                    }
                    if delay > 0 {
                        return Ok(Some(delay));
                    }
                }
                Phase::Open => {
                    TODO.clone_into(&mut w.ui_scene);
                    s.run_flags.collect_notification = true;
                    self.phase = Phase::Todo;
                }
                Phase::Todo => {
                    *retries = 3;
                    if !todo_list_visible(w) {
                        return Ok(None);
                    }
                    self.recycle = w.config["mowerRecycleBuilt"] == true
                        || w.config["mowerSourcePlan"].get("recycle").is_some();
                    if due(s.last_todo_micros, micros(w.time), self.recycle) {
                        self.phase = Phase::Find(0);
                    } else {
                        self.phase = Phase::Close;
                        if delay > 0 {
                            return Ok(Some(delay));
                        }
                    }
                }
                Phase::Find(start) => {
                    let end = if self.recycle { 3 } else { 2 };
                    if let Some(index) = (start..end).find(|&i| RESOURCES[i].pending(p)) {
                        self.phase = Phase::Collect(index);
                    } else {
                        s.last_todo_micros = Some(micros(w.time));
                        // A successful tap leaves the page open. The next
                        // dispatch immediately hits the cooldown and closes it.
                        self.phase = Phase::Close;
                    }
                    if delay > 0 {
                        return Ok(Some(delay));
                    }
                }
                Phase::Collect(index) => {
                    RESOURCES[index].collect(w, host)?;
                    self.phase = Phase::Find(index + 1);
                }
                Phase::Close => {
                    MAIN.clone_into(&mut w.ui_scene);
                    s.run_flags.todo_task = true;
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
    fn recycle_includes_the_exact_quarter_hour() {
        let at = 15 * 60 * SECOND;
        assert!(due(None, 0, false));
        assert!(!due(Some(0), at, false));
        assert!(due(Some(0), at, true));
        assert!(!due(Some(0), at - 1, true));
        assert!(due(Some(0), at + 1, false));
    }
}
