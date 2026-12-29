use super::*;
use crate::Evaluation;
use serde_json::json;

const M: &str = "room_1_1";
const T: &str = "room_3_1";

struct Rig {
    world: World,
    frame: Frame,
    production: Production,
}

impl Rig {
    fn new(rooms: &[(&str, &str)], options: Value) -> Self {
        let mut config =
            json!({"positions":[],"beds":[],"runOrderPolicies":options["runOrderPolicies"]});
        if options["native"] != false {
            config["mowerSourcePlan"] = json!({});
        }
        let schedule = json!({
            "assumptions":{"initialGold":0,"initialFragments":0,"initialDrones":0,"collectionIntervalHours":0},
            "sourceWorkspace":{"droneCapacity":250,"compatibility":{"unrecognizedFields":{
                "advanced_settings":{"product_switching":options["switching"]}
            }}}
        });
        let mut frame = Frame::default();
        if let Some(n) = options["recycle"].as_i64() {
            frame.levels.insert("recycle".into(), n as i32);
        }
        for &(id, product) in rooms {
            let trade = matches!(product, "lmd" | "orundum");
            let kind = if trade { "trading" } else { "manufacture" };
            frame.rooms.push(Room {
                id: id.into(),
                kind: kind.into(),
                level: options["level"].as_i64().unwrap_or(3) as i32,
                product: product.into(),
                quality: "normal".into(),
                strategy: if product == "orundum" {
                    "orundum"
                } else {
                    "gold"
                }
                .into(),
                ..Default::default()
            });
            frame.evaluations.insert(
                id.into(),
                Evaluation {
                    efficiency_percent: 100.0,
                    quality: "normal".into(),
                    ..Default::default()
                },
            );
        }
        let mut world = World::new(schedule, config, options, frame.catalog.clone()).unwrap();
        let production = Production::new(&mut world).unwrap();
        let mut rig = Self {
            world,
            frame,
            production,
        };
        rig.settle();
        rig
    }

    fn settle(&mut self) {
        if self
            .production
            .settle(&mut self.world, &self.frame)
            .unwrap()
        {
            for r in &mut self.frame.rooms {
                if let Some(raw) = self.production.actual_products().get(&r.id) {
                    r.product = policy::parse_product(raw).unwrap_or(raw).into();
                }
            }
            assert!(
                !self
                    .production
                    .settle(&mut self.world, &self.frame)
                    .unwrap()
            );
        }
    }

    fn step(&mut self, limit: f64) -> f64 {
        let dt = self
            .production
            .next_step(&self.world, limit, &self.frame, false, |_| {
                panic!("unexpected variable frame")
            })
            .unwrap();
        assert!(dt > 0.0 && dt <= limit);
        self.production
            .advance(&mut self.world, dt, &self.frame)
            .unwrap();
        self.world.time += dt;
        self.frame.time = self.world.time;
        self.settle();
        dt
    }

    fn report(&self) -> Value {
        self.production.clone().report()
    }
}

#[test]
fn typed_report_freezes_the_order_log_and_closes_compact_drone_credits() {
    for fast in [false, true] {
        let mut s = Rig::new(
            &[(M, "gold"), (T, "lmd")],
            json!({
                "fastScreening":fast,
                "production":{"seed":2,"inventoryMode":"finite"}
            }),
        );
        assert_eq!(s.step(1.2), 1.2);
        assert_eq!(s.step(1.2), 1.2);
        s.production
            .native_collect_manufacturing_items(&mut s.world, &s.frame)
            .unwrap();
        s.production
            .native_collect_trade_orders(&mut s.world, &s.frame)
            .unwrap();
        let legacy = s.report();
        let mut report = s.production.finish_report();
        let bytes = serde_json::to_vec(&report).unwrap();
        assert_eq!(bytes, serde_json::to_vec(&legacy).unwrap());
        let wire: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(wire, legacy);
        let events = wire["events"].as_array().unwrap();
        let kinds: Vec<_> = events.iter().map(|v| v["type"].as_str().unwrap()).collect();
        assert_eq!(report.event_count(), kinds.len());
        if fast {
            assert_eq!(kinds, ["order-completed", "order-collected"]);
            assert_eq!(wire["ledger"]["entries"][0]["delta"], json!({"drone":24.0}));
        } else {
            assert_eq!(
                kinds,
                [
                    "order-started",
                    "drone-generated",
                    "drone-generated",
                    "order-completed",
                    "order-started",
                    "collect-manufacture:room_1_1",
                    "collect-order:room_3_1:1",
                    "order-collected"
                ]
            );
            assert_eq!(
                events[0],
                json!({"time":0.0,"type":"order-started","roomId":T,"orderId":"room_3_1:1"})
            );
        }
        let completed = events
            .iter()
            .find(|e| e["type"] == "order-completed")
            .unwrap();
        assert_eq!(completed["roomId"], T);
        assert_eq!(completed["orderId"], "room_3_1:1");
        assert_eq!(completed["order"]["completedAt"], 2.4);
        assert_eq!(completed["order"], events.last().unwrap()["order"]);
        assert_eq!(
            wire["sample"]["completed"],
            json!({"exp":0.0,"gold":2.0,"orderLmd":1000.0})
        );
        assert_eq!(wire["sample"]["closing"], wire["ledger"]["balances"]);
        assert_eq!(wire["sample"]["net"]["gold"], 0.0);
        let entries = wire["ledger"]["entries"].as_array().unwrap();
        assert_eq!(entries.len(), if fast { 3 } else { 4 });
        for (i, line) in entries.iter().enumerate() {
            assert_eq!(line["reason"], wire["ledger"]["appliedReasons"][i]);
            if !fast {
                let e = events
                    .iter()
                    .filter(|e| e["delta"].is_object())
                    .nth(i)
                    .unwrap();
                assert_eq!(line["delta"], e["delta"]);
                assert_eq!(
                    line["reason"],
                    format!("{}:{}", i + 1, e["type"].as_str().unwrap())
                );
            }
        }
        report.mark_incomplete();
        let mut expected = legacy;
        expected["success"] = json!(false);
        assert_eq!(serde_json::to_value(report).unwrap(), expected);
    }
}

#[test]
fn packed_clocks_preserve_rounded_work_and_native_observations() {
    let other = "room_1_2";
    let mut s = Rig::new(
        &[(M, "gold"), (T, "lmd"), (other, "exp")],
        json!({"production":{"seed":2,"initialResources":{"drone":250}}}),
    );
    s.frame.hourly = true;
    s.frame.revision = 1;
    s.frame.evaluations[M].efficiency_percent = 217.3;
    s.frame.evaluations[other].efficiency_percent = 254.1;
    s.frame.evaluations[T].efficiency_percent = 243.6;
    // Neither input table has to keep the original station order.
    s.frame.rooms.swap(0, 2);
    s.frame.evaluations.swap_indices(0, 1);
    s.settle();
    let (mut gold, mut exp, mut trade) = (72.0_f64, 180.0_f64, 144.0_f64);
    for i in 0..2400 {
        let dt = if i % 2 == 0 {
            0.5 / 3600.0
        } else {
            1e-6 / 3600.0
        };
        assert_eq!(s.step(dt), dt);
        gold -= dt * 60.0 * 217.3 / 100.0;
        exp -= dt * 60.0 * 254.1 / 100.0;
        trade -= dt * 60.0 * (243.6 / 100.0);
    }
    let remaining = s.production.native_remaining_seconds(T, &s.frame).unwrap();
    assert_eq!(
        remaining.to_bits(),
        (trade / (243.6 / 100.0) * 60.0).to_bits()
    );
    let r = s.report();
    assert_eq!(r["manufacturing"][0]["remainingBaseMinutes"], gold);
    assert_eq!(r["manufacturing"][1]["remainingBaseMinutes"], exp);
    assert_eq!(r["trading"][0]["remainingBaseMinutes"], trade);
    assert_eq!(r["drones"]["generated"], r["drones"]["overflow"]);
    assert_eq!(r["ledger"]["entries"].as_array().unwrap().len(), 0);
    let n = s.production.native_trade_required_drones(T);
    s.production
        .native_spend_trade_drones(&mut s.world, T, n - 1, &s.frame)
        .unwrap();
    trade -= f64::from(n - 1) * 3.0;
    let next = s.step(1.0);
    assert!(next < 0.05);
    assert!(next * 60.0 * (243.6 / 100.0) >= trade);
    assert_eq!(s.production.native_pending_trade_orders(Some(T)), 1);
}

#[test]
fn packed_clocks_recheck_epsilon_finishes_and_invalid_rates() {
    for (left, expected) in [(EPS / 2.0, 1), (EPS * 2.0, 0)] {
        let mut s = Rig::new(&[(M, "gold")], json!({"production":{}}));
        s.frame.revision = 1;
        s.settle();
        let dt = (72.0 - left) / 60.0;
        assert_eq!(s.step(dt), dt);
        assert_eq!(s.production.native_pending_manufacturing_items(), expected);
    }
    for (room, kind, rate, message) in [
        (M, "gold", f64::MAX, "Invalid baseMinutes"),
        (M, "gold", f64::NAN, "Invalid baseMinutes"),
        (T, "lmd", f64::INFINITY, "Invalid order progress"),
        (T, "lmd", -11.0, "Invalid order progress"),
    ] {
        let mut s = Rig::new(&[(room, kind)], json!({"production":{}}));
        s.frame.revision = 1;
        s.frame.evaluations[room].efficiency_percent = rate;
        s.settle();
        let err = s
            .production
            .advance(&mut s.world, 0.5, &s.frame)
            .unwrap_err();
        assert_eq!(err.to_string(), message);
    }
}

#[test]
fn stable_frames_preserve_deadlines_and_receipts_across_revisions() {
    let make = || {
        Rig::new(
            &[(M, "gold"), ("room_1_2", "fragment"), (T, "lmd")],
            json!({
                "warmupHours":6,"recycle":1,
                "production":{"seed":42,"inventoryMode":"finite",
                    "initialResources":{"orirock":150,"lmd":6400,"drone":180}}
            }),
        )
    };
    let mut cached = make();
    let mut reference = make();
    for i in 0..4096 {
        if i % 137 == 0 {
            cached.frame.revision += 1;
            for s in [&mut cached, &mut reference] {
                s.frame.evaluations[M].efficiency_percent = if i % 2 == 0 { 231.25 } else { 173.4 };
                // A revision can also change capacity while an item is in progress.
                s.frame.evaluations[M].manufacturing_capacity =
                    Some(if i % 2 == 0 { -49.0 } else { 0.0 });
                s.settle();
            }
        }
        if i % 83 == 0 {
            for s in [&mut cached, &mut reference] {
                s.production
                    .native_collect_manufacturing_items(&mut s.world, &s.frame)
                    .unwrap();
                s.production
                    .native_collect_trade_orders(&mut s.world, &s.frame)
                    .unwrap();
                s.production
                    .native_collect_recycle_items(&mut s.world)
                    .unwrap();
                let count = s.production.native_manufacture_drone_maximum(M).min(14);
                s.production
                    .native_spend_manufacturing_drones(&mut s.world, M, count)
                    .unwrap();
            }
        }
        let limit = if i % 7 == 0 { 0.875 } else { 0.5 / 3600.0 };
        assert_eq!(cached.step(limit), reference.step(limit), "step {i}");
    }
    assert_eq!(cached.world.inventory, reference.world.inventory);
    assert_eq!(cached.report(), reference.report());
}

#[test]
fn a_level_one_factory_can_make_records_but_not_fragments() {
    let mut s = Rig::new(
        &[(M, "exp"), ("room_1_2", "fragment")],
        json!({"level":1,"production":{}}),
    );
    assert_eq!(s.step(3.), 3.);
    let report = s.report();
    assert_eq!(report["sample"]["completed"]["exp"], 1000.);
    assert_eq!(report["manufacturing"].as_array().unwrap().len(), 1);
    assert!(
        s.world
            .diagnostics
            .iter()
            .any(|e| e["code"] == "MANUFACTURE_FORMULA_LEVEL")
    );
}

#[test]
fn partial_acceleration_rechecks_the_deadline_and_preserves_warmup() {
    let mut s = Rig::new(
        &[(M, "gold")],
        json!({"warmupHours":0.05,"production":{"initialResources":{"drone":100}}}),
    );
    assert_eq!(s.step(0.05), 0.05);
    s.production
        .native_spend_manufacturing_drones(&mut s.world, M, 22)
        .unwrap();
    assert_eq!(s.step(0.055), 0.05);
    s.frame.evaluations[M].efficiency_percent = 300.;
    assert_eq!(s.step(1.0), 0.4);
    let r = s.report();
    assert_eq!(r["sample"]["completed"]["gold"], 2.);
    assert_eq!(r["sample"]["outflows"]["drone"], 22.);
    assert_eq!(r["manufacturing"][0]["pendingItems"], 2);
}

#[test]
fn cross_batch_drone_work_charges_one_debit_and_carries_partial_work() {
    let mut s = Rig::new(
        &[(M, "gold")],
        json!({"production":{"initialResources":{"drone":250}}}),
    );
    s.production
        .native_spend_manufacturing_drones(&mut s.world, M, 150)
        .unwrap();
    s.step(0.03);
    let r = s.report();
    assert_eq!(r["manufacturing"][0]["completedItems"], 6);
    assert_eq!(r["manufacturing"][0]["remainingBaseMinutes"], 52.2);
    assert_eq!(r["ledger"]["outflows"]["drone"], 150.);
    assert_eq!(
        r["events"][1],
        json!({
            "time":0.0,"type":"native-manufacture-drone","roomId":M,"amount":150
        })
    );
    assert_eq!(
        r["ledger"]["entries"][0]["reason"],
        "1:native-manufacture-drone"
    );
}

#[test]
fn simultaneous_orders_precede_new_batches_and_failed_payment_is_atomic() {
    let mut s = Rig::new(
        &[
            (M, "fragment"),
            ("room_1_2", "fragment"),
            (T, "lmd"),
            ("room_3_2", "lmd"),
        ],
        json!({"production":{"inventoryMode":"finite","initialResources":{"orirock":8,"lmd":4800}}}),
    );
    for (t, c) in s
        .production
        .stations
        .values()
        .zip(&s.production.trade_clocks)
    {
        s.frame.evaluations[&t.id].efficiency_percent = c.remaining / 60. * 100.;
    }
    assert_eq!(s.step(1.), 1.);
    s.step(0.25);
    let r = s.report();
    let names: Vec<_> = r["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|e| e["type"].as_str())
        .filter(|&k| k != "drone-generated")
        .collect();
    assert_eq!(
        &names[4..],
        [
            "order-completed",
            "order-completed",
            "manufacture-start:room_1_1",
            "order-started",
            "order-started"
        ]
    );
    assert_eq!(r["manufacturing"][1]["blockedMaterialHours"], 0.25);
    assert_eq!(s.world.inventory["固源岩"], 2.);
    assert_eq!(s.world.inventory["龙门币"], 0.);
}

#[test]
fn pending_orders_do_not_pay_or_redraw_before_collection() {
    let mut s = Rig::new(
        &[(T, "lmd")],
        json!({"production":{
            "seed":2,"inventoryMode":"finite","initialResources":{"drone":80,"gold":2}
        }}),
    );
    let n = s.production.native_trade_required_drones(T);
    assert_eq!(n, 48);
    s.production
        .native_spend_trade_drones(&mut s.world, T, n, &s.frame)
        .unwrap();
    assert_eq!(s.production.native_pending_trade_orders(Some(T)), 1);
    assert_eq!(s.world.inventory["龙门币"], 0.);
    assert!(
        s.production
            .native_accept_order(&mut s.world, T, &s.frame)
            .unwrap()
    );
    assert_eq!(s.world.inventory["龙门币"], 1000.);
    assert_eq!(s.world.inventory["赤金"], 0.);
    s.step(4.);
    assert!(
        !s.production
            .native_accept_order(&mut s.world, T, &s.frame)
            .unwrap()
    );
    assert_eq!(s.production.native_pending_trade_orders(None), 1);
    assert_eq!(s.report()["trading"][0]["pendingOrders"][0]["goldCost"], 3);
}

#[test]
fn acquisition_skills_are_frozen_and_conversion_skills_apply_at_completion() {
    let mut s = Rig::new(
        &[(T, "lmd")],
        json!({
            "runOrderPolicies":[{"roomId":T,"orderedOperatorIds":["char_4058_pepe","char_4228_closur"]}],
            "production":{"seed":1}
        }),
    );
    s.world.config["runOrderPolicies"][0]["orderedOperatorIds"] =
        json!(["char_4032_provs", "char_486_takila", "char_4032_provs"]);
    s.frame.evaluations[T].efficiency_percent = 250.;
    assert!(!s.production.native_trade_drone_available(T));
    assert_eq!(s.step(5.), 4.5);
    assert_eq!(s.step(2.), 144. / 150.);
    s.world.config["runOrderPolicies"][0]["orderedOperatorIds"] = json!(["char_4091_ulika"]);
    s.step(2.);
    let r = s.report();
    let pending = &r["trading"][0]["pendingOrders"];
    assert_eq!(pending[0]["kind"], "pepe");
    assert_eq!(pending[0]["efficiencyAffected"], false);
    assert_eq!(pending[1]["kind"], "proviso");
    assert_eq!(pending[1]["lmdReward"], 2000);
    assert_eq!(pending[2]["kind"], "uOfficial");
    let ideal = r["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["type"] == "run-order-ideal")
        .unwrap();
    assert_eq!(
        ideal["operatorIds"],
        json!(["char_4032_provs", "char_486_takila"])
    );
}

#[test]
fn regular_four_gold_order_uses_tequila_and_cannot_pay_without_stock() {
    let mut s = Rig::new(
        &[(T, "lmd")],
        json!({
            "runOrderPolicies":[{"roomId":T,"orderedOperatorIds":["char_4032_provs","char_486_takila"]}],
            "production":{"seed":1,"inventoryMode":"finite"}
        }),
    );
    s.step(5.);
    assert!(
        !s.production
            .native_accept_order(&mut s.world, T, &s.frame)
            .unwrap()
    );
    let r = s.report();
    let order = &r["trading"][0]["pendingOrders"][0];
    assert_eq!(order["kind"], "tequila");
    assert_eq!(order["lmdReward"], 2500);
    assert_eq!(r["sample"]["completed"]["orderLmd"], 2500.);
    assert_eq!(s.world.inventory["龙门币"], 0.);
}

#[test]
fn switches_wait_and_charge_new_recipe_only_after_confirmation() {
    let mut s = Rig::new(
        &[(M, "gold")],
        json!({
            "switching":{"enable":true,"grandet_mode":true,"waiting_seconds":2},
            "production":{"inventoryMode":"finite","initialResources":{"drone":100,"device":1,"lmd":1000}}
        }),
    );
    s.frame
        .desired_products
        .insert(M.into(), "orirock_device".into());
    s.settle();
    assert_eq!(s.world.products[M], "gold");
    assert_eq!(s.world.inventory["装置"], 1.);
    assert_eq!(s.step(1.), 2. / 3600.);
    assert_eq!(s.world.products[M], "orirock_device");
    assert_eq!(s.world.inventory["装置"], 0.);
    assert_eq!(s.world.inventory["赤金"], 1.);
    s.step(1.);
    s.step(0.5);
    let r = s.report();
    assert_eq!(
        r["manufacturing"][0]["sampleCompletedByProduct"],
        json!({"gold":1,"fragment":1})
    );
    // The unstarted confirmation interval also counts as awaiting payment.
    assert_eq!(
        r["manufacturing"][0]["blockedMaterialHours"],
        2. / 3600. + 0.5
    );
    assert_eq!(r["drones"]["consumed"], 24.);
    let events = r["events"].as_array().unwrap();
    assert!(
        events
            .contains(&json!({"time":0.0,"type":"product-switch-drone","roomId":M,"amount":24.0}))
    );
    assert!(events.contains(&json!({
        "time":2.0/3600.0,"type":"product-switched","roomId":M,"fromProduct":"gold","toProduct":"orirock_device"
    })));
}

#[test]
fn simultaneous_switches_share_drone_budget_and_do_not_partially_commit() {
    let mut s = Rig::new(
        &[(M, "gold"), ("room_1_2", "gold")],
        json!({
            "switching":{"enable":true,"grandet_mode":false},
            "production":{"initialResources":{"drone":30}}
        }),
    );
    for id in [M, "room_1_2"] {
        s.frame.desired_products.insert(id.into(), "exp3".into());
    }
    s.settle();
    assert_eq!(s.production.native_drone_count(), 30);
    assert_eq!(s.step(0.25), 1. / 60.);
    assert_eq!(s.world.products[M], "gold");
    assert_eq!(s.world.products["room_1_2"], "gold");
}

#[test]
fn variable_clocks_check_both_quadratic_and_declining_midpoints() {
    let s = Rig::new(&[(M, "gold")], json!({"production":{}}));
    for slope in [17.3, -29.1] {
        let mut frame = s.frame.clone();
        frame.evaluations[M].efficiency_percent = 178.;
        let deadline = s
            .production
            .next_step(&s.world, 1.9, &frame, true, |offset| {
                let mut evals = frame.evaluations.clone();
                evals[M].efficiency_percent += slope * offset;
                evals
            })
            .unwrap();
        let work = |h: f64| h * 60. * (178. + slope * (h / 2.)) / 100.;
        assert!(work(deadline) >= 72.);
        assert!(work(deadline - 1e-12) < 72.);
    }
}

#[test]
fn fractional_charging_overflow_and_compact_ledger_preserve_totals() {
    for fast in [false, true] {
        let mut s = Rig::new(
            &[(M, "gold")],
            json!({
                "fastScreening":fast,"production":{"initialResources":{"drone":249.9}}
            }),
        );
        s.step(0.13);
        let r = s.report();
        assert_eq!(r["drones"]["stock"], 250.);
        assert_eq!(r["ledger"]["inflows"]["drone"], 250. - 249.9);
        assert_eq!(r["ledger"]["entries"].as_array().unwrap().len(), 1);
        assert_eq!(r["events"].as_array().unwrap().is_empty(), fast);
    }
}

#[test]
fn recycle_stops_at_capacity_and_resumes_on_native_receipt() {
    let mut s = Rig::new(&[], json!({"recycle":1,"warmupHours":48,"production":{}}));
    for _ in 0..5 {
        assert_eq!(s.step(60.), 48.);
    }
    s.step(2.);
    assert_eq!(s.production.native_pending_recycle_items(), 5);
    s.production
        .native_collect_recycle_items(&mut s.world)
        .unwrap();
    s.step(48.);
    let r = s.report();
    assert_eq!(r["recycle"]["blockedHours"], 2.);
    assert_eq!(r["recycle"]["sampleCompletedItems"], 5);
    assert_eq!(r["recycle"]["collectedItems"], 5);
    assert_eq!(r["recycle"]["pendingItems"], 1);
    assert!(r["events"].as_array().unwrap().contains(&json!({
        "time":242.0,"type":"recycle-collected","roomId":"recycle","amount":5
    })));
}
