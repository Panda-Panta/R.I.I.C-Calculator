//! Native drone operation + accept_order with stable simulator observations.
//! The facility interface is visible on entry to a real room, and tapping
//! accelerate always opens the panel. Every timed tap still yields separately.
use super::{MAIN, SECOND, Step, enter_room};
use crate::{
    Host, World,
    mower::runtime::{RuntimeError, Scheduler},
    production::Production,
};
use anyhow::{Context, Result, ensure};

#[derive(Debug, Clone, Copy)]
enum Phase {
    Enter,
    Detail(u8),
    OpenManufacture,
    Max,
    Minus(i32),
    ConfirmManufacture,
    OpenTrade,
    AllIn,
    ConfirmTrade,
    WaitReceipt(u8),
    TakeReceipt,
    Return,
}

#[derive(Debug, Clone)]
pub(super) struct Drone {
    room: String,
    repeat_trade: bool,
    reserve: f64,
    selected: i32,
    phase: Phase,
}

fn trade_visible(p: &Production, room: &str) -> bool {
    p.native_has_trade(room)
        && p.native_drone_count() > 0
        && p.native_trade_required_drones(room) > 0
}

fn validate_selection(w: &World, maximum: i32) -> Result<()> {
    let input = &w.config["mowerDeviceObservations"]["initialManufactureDroneSelection"];
    if !input.is_null() && input != "max" {
        ensure!(
            input.as_f64().is_some_and(
                |value| value.fract() == 0.0 && (0.0..=f64::from(maximum)).contains(&value)
            ),
            "Invalid observed initial manufacture drone selection"
        );
    }
    Ok(())
}

impl Drone {
    pub(super) fn new(s: &Scheduler, w: &World, room: &str) -> Self {
        Self {
            room: room.to_owned(),
            repeat_trade: s.data.run_order_rooms.contains(room),
            reserve: w.config["mowerDroneCountLimit"].as_f64().unwrap_or(100.0),
            selected: 0,
            phase: Phase::Enter,
        }
    }

    fn sleep(&mut self, phase: Phase, delay: i64) -> Step {
        self.phase = phase;
        Ok(Some(delay))
    }

    pub(super) fn step(&mut self, w: &mut World, host: &mut Host) -> Step {
        loop {
            let p = host
                .production
                .as_ref()
                .context("Missing native production")?;
            let room = &self.room;
            match self.phase {
                Phase::Enter => {
                    if p.native_has_trade(room) && !p.native_trade_drone_available(room) {
                        return Ok(None);
                    }
                    enter_room(w, room);
                    return self.sleep(Phase::Detail(0), 3 * SECOND);
                }
                Phase::Detail(attempt) => {
                    if p.native_has_manufacture(room) {
                        // An insufficient stock exits on the detail page.
                        if f64::from(p.native_drone_count()) < self.reserve {
                            return Ok(None);
                        }
                        return self.sleep(Phase::OpenManufacture, SECOND);
                    }
                    if p.native_has_trade(room) {
                        if trade_visible(p, room) {
                            return self.sleep(Phase::OpenTrade, SECOND);
                        }
                        self.phase = Phase::Return;
                        continue;
                    }
                    // _wait_drone_interface alternates an open tap with
                    // a short retry sleep when no control is recognizable.
                    if attempt == 10 {
                        return Err(
                            RuntimeError::Recognize("未成功进入订单或制造详情界面".into()).into(),
                        );
                    }
                    return self.sleep(
                        Phase::Detail(attempt + 1),
                        if attempt % 2 == 0 {
                            3 * SECOND
                        } else {
                            SECOND / 5
                        },
                    );
                }
                Phase::OpenManufacture => {
                    validate_selection(w, p.native_manufacture_drone_maximum(room))?;
                    return self.sleep(Phase::Max, SECOND);
                }
                Phase::Max => {
                    // MAX is sampled now, after the tap. Do not use the initial
                    // selection, or a stock reading from before the panel opened.
                    self.selected = p.native_manufacture_drone_maximum(room);
                    ensure!(
                        self.reserve.fract() == 0.0
                            && self.reserve.abs() <= 9_007_199_254_740_991.0,
                        "Native manufacture minus count must be an integer"
                    );
                    if self.reserve > 0.0 {
                        return self.sleep(Phase::Minus(self.reserve as i32), SECOND / 10);
                    }
                    return self.sleep(Phase::ConfirmManufacture, SECOND);
                }
                Phase::Minus(remaining) => {
                    self.selected = (self.selected - 1).max(0);
                    if remaining > 1 {
                        return self.sleep(Phase::Minus(remaining - 1), SECOND / 10);
                    }
                    return self.sleep(Phase::ConfirmManufacture, SECOND);
                }
                Phase::ConfirmManufacture => {
                    host.production
                        .as_mut()
                        .context("Missing native production")?
                        .native_spend_manufacturing_drones(w, room, self.selected)?;
                    self.phase = Phase::Return;
                }
                Phase::OpenTrade => return self.sleep(Phase::AllIn, SECOND),
                Phase::AllIn => return self.sleep(Phase::ConfirmTrade, SECOND),
                Phase::ConfirmTrade => {
                    let count = p
                        .native_drone_count()
                        .min(p.native_trade_required_drones(room));
                    if count > 0 {
                        let (prod, frame) = host.production_and_frame(w);
                        prod.context("Missing native production")?
                            .native_spend_trade_drones(w, room, count, frame)?;
                    }
                    self.phase = Phase::WaitReceipt(0);
                }
                Phase::WaitReceipt(waited) => {
                    if p.native_pending_trade_orders(Some(room)) > 0 {
                        // The headless observation has a distinct, stable buff.
                        return self.sleep(Phase::TakeReceipt, SECOND / 2);
                    }
                    if waited < 7 {
                        return self.sleep(Phase::WaitReceipt(waited + 1), SECOND / 2);
                    }
                    if self.repeat_trade && trade_visible(p, room) {
                        return self.sleep(Phase::OpenTrade, SECOND);
                    }
                    self.phase = Phase::Return;
                }
                Phase::TakeReceipt => {
                    let (prod, frame) = host.production_and_frame(w);
                    let paid = prod
                        .context("Missing native production")?
                        .native_accept_order(w, room, frame)?;
                    // Once the first tap has been made, only visible receipts
                    // cause another tap. Material failure blocks the page.
                    self.phase = if paid {
                        Phase::WaitReceipt(7)
                    } else {
                        Phase::Return
                    };
                }
                Phase::Return => {
                    MAIN.clone_into(&mut w.ui_scene);
                    return Ok(None);
                }
            }
        }
    }
}
