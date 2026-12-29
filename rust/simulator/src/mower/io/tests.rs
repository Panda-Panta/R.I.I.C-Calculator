//! Exercise the resumable UI against the actual production ledger. The clock
//! below advances only between actions; no passive production is credited.
use super::*;
use crate::{
    hours, micros,
    mower::{backup::Backup, queue::Kind},
};
use serde_json::json;

const TRADE: &str = "room_1_1";
const FACTORY: &str = "room_1_2";

fn fixture(room: &str, stock: i32, gold: i32) -> Result<(Scheduler, World, Host)> {
    let mut w = World {
        config: json!({
            "mowerSourcePlan":{"room_1_1":[],"room_1_2":[]},
            "mowerServices":{"enableParty":false,"reloadRooms":[]},
            "mowerDroneRoom":room,
            "mowerDroneCountLimit":20,
            "mowerDeviceTiming":{"roomReturnMicros":500000}
        }),
        schedule: json!({
            "sourceWorkspace":{"droneCapacity":250},
            "rooms":[
                {"roomId":TRADE,"type":"trading","product":"money","level":1,"slots":[]},
                {"roomId":FACTORY,"type":"manufacture","product":"gold","level":3,"slots":[]}
            ]
        }),
        options: json!({"production":{
            "droneTarget":"none","initialResources":{"drone":stock,"gold":gold},
            "inventoryMode":"finite"
        }}),
        ui_scene: MAIN.into(),
        ..Default::default()
    };
    let backup = Backup::new(&mut w)?;
    let mut host = Host::new(&mut w, backup)?;
    host.settle_facilities(&mut w)?;
    Ok((Scheduler::default(), w, host))
}

fn drive(mut job: Job, s: &mut Scheduler, w: &mut World, host: &mut Host) -> Result<Vec<i64>> {
    let mut delays = Vec::new();
    while let Some(delay) = job.step(s, w, host)? {
        assert!(delay > 0 && delays.len() < 100);
        delays.push(delay);
        s.data.now_micros += delay;
        w.time = hours(s.data.now_micros);
    }
    Ok(delays)
}

#[test]
fn manufacture_max_minus_reserve_then_bulk_collect() -> Result<()> {
    let (mut s, mut w, mut host) = fixture(FACTORY, 68, 0)?;
    w.config["mowerDeviceObservations"] = json!({"initialManufactureDroneSelection":1});
    let delays = drive(Job::services(), &mut s, &mut w, &mut host)?;
    assert_eq!(&delays[..3], &[3 * SECOND, SECOND, SECOND]);
    assert_eq!(&delays[3..23], &[SECOND / 10; 20]);
    assert_eq!(&delays[23..], &[SECOND; 4]); // confirm, open, collect, close
    assert_eq!(s.drone_time_micros, Some(8 * SECOND));
    assert_eq!(s.reload_time_micros, Some(8 * SECOND));
    assert_eq!(s.last_todo_micros, Some(10 * SECOND));
    assert_eq!(w.ui_scene, MAIN);
    let p = host.production.as_ref().unwrap();
    assert_eq!(p.native_drone_count(), 20);
    assert_eq!(p.native_pending_manufacturing_items(), 0);
    assert_eq!(w.inventory["赤金"], 2.);
    Ok(())
}

#[test]
fn insufficient_payment_stops_repeat_trade_acceleration() -> Result<()> {
    let (mut s, mut w, mut host) = fixture(TRADE, 150, 0)?;
    s.data.run_order_rooms.insert(TRADE.into());
    s.run_flags.collect_notification = true;
    let delays = drive(Job::services(), &mut s, &mut w, &mut host)?;
    assert_eq!(delays, [3 * SECOND, SECOND, SECOND, SECOND, SECOND / 2]);
    let p = host.production.as_ref().unwrap();
    assert_eq!(p.native_drone_count(), 102);
    assert_eq!(p.native_pending_trade_orders(Some(TRADE)), 1);
    assert_eq!(w.ui_scene, MAIN);
    Ok(())
}

#[test]
fn observations_precede_the_return_but_wakes_are_inserted_after_it() -> Result<()> {
    let (mut s, mut w, mut host) = fixture(TRADE, 0, 0)?;
    let mut task = Task::new(Kind::RefreshTime, 0);
    task.metadata = TRADE.into();
    s.queue.push(task.clone());
    let mut job = Job::refresh_task(&task);
    assert_eq!(job.step(&mut s, &mut w, &mut host)?, Some(SECOND / 2));
    assert_eq!(w.ui_scene, DETAILS);
    assert_eq!(s.queue[0].id, task.id);
    w.time = hours(SECOND / 2);
    s.data.now_micros = micros(w.time);
    assert_eq!(job.step(&mut s, &mut w, &mut host)?, None);
    assert_eq!(s.queue.len(), 1);
    assert_eq!(s.queue[0].kind, Kind::RunOrder);
    let due = s.queue[0].observed_order_due_micros.unwrap();
    assert_eq!(s.queue[0].time_micros, due - 180 * SECOND);
    assert!(s.run_flags.todo_task && s.run_flags.collect_notification);
    assert_eq!(w.ui_scene, MAIN);
    Ok(())
}

#[test]
fn partial_trade_acceleration_waits_for_receipt_without_spending_twice() -> Result<()> {
    let (mut s, mut w, mut host) = fixture(TRADE, 50, 5)?;
    s.data.run_order_rooms.insert(TRADE.into());
    s.run_flags.collect_notification = true;
    let delays = drive(Job::services(), &mut s, &mut w, &mut host)?;
    // First order takes 48 drones and is paid. Two drones cannot complete
    // the second order, so its receipt poll exhausts seven half-second waits.
    assert_eq!(
        &delays[..5],
        &[3 * SECOND, SECOND, SECOND, SECOND, SECOND / 2]
    );
    assert_eq!(&delays[5..8], &[SECOND; 3]);
    assert_eq!(&delays[8..], &[SECOND / 2; 7]);
    assert_eq!(s.drone_time_micros, Some(13 * SECOND));
    let p = host.production.as_ref().unwrap();
    assert_eq!(p.native_drone_count(), 0);
    assert_eq!(p.native_pending_trade_orders(Some(TRADE)), 0);
    assert_eq!(w.inventory["赤金"], 3.);
    assert_eq!(w.inventory["龙门币"], 1_000.);
    Ok(())
}

#[test]
fn tail_prefers_last_room_and_preserves_only_failed_refresh() -> Result<()> {
    let (mut s, mut w, mut host) = fixture(TRADE, 0, 0)?;
    s.data
        .run_order_rooms
        .extend([TRADE.into(), FACTORY.into()]);
    // Deliberately request a trade observation in a factory. The independent
    // second room still gets its own deadline from the advanced clock.
    let mut job = Job::order_tail(FACTORY);
    assert_eq!(job.step(&mut s, &mut w, &mut host)?, Some(SECOND / 2));
    assert_eq!(w.ui_last_room, FACTORY);
    let failed = s
        .queue
        .iter()
        .find(|t| t.execution_failure.is_some())
        .unwrap()
        .id;
    s.data.now_micros = SECOND / 2;
    w.time = hours(SECOND / 2);
    assert_eq!(drive(job, &mut s, &mut w, &mut host)?, [SECOND / 2]);
    assert!(
        s.queue
            .iter()
            .any(|t| t.id == failed && t.execution_failure.is_some())
    );
    assert!(
        s.queue
            .iter()
            .any(|t| t.kind == Kind::RunOrder && t.metadata == TRADE)
    );
    assert_eq!(
        w.diagnostics.last().unwrap()["code"],
        "mower-order-read-failed"
    );
    Ok(())
}

#[test]
fn notification_detects_items_created_during_sleep() -> Result<()> {
    let (mut s, mut w, mut host) = fixture(FACTORY, 24, 0)?;
    s.run_flags.todo_task = true;
    let mut job = Job::services();
    assert_eq!(job.step(&mut s, &mut w, &mut host)?, Some(SECOND));
    assert_eq!(w.ui_scene, MAIN);
    s.data.now_micros = SECOND;
    w.time = hours(SECOND);
    host.production
        .as_mut()
        .unwrap()
        .native_spend_manufacturing_drones(&mut w, FACTORY, 24)?;
    assert_eq!(drive(job, &mut s, &mut w, &mut host)?, [SECOND; 3]);
    assert_eq!(w.inventory["赤金"], 1.);
    assert_eq!(s.last_todo_micros, Some(3 * SECOND));
    Ok(())
}
