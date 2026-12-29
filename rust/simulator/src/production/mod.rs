//! Independent production timers. Settlement always visits factories and
//! stations in schedule order. A roster or product change affects rates and
//! capacity, never the paid work, order draw or existing inventory.
mod clock;
mod drones;
mod factory;
mod io;
mod ledger;
mod order;
mod policy;
mod recycle;
mod switching;
#[cfg(test)]
mod tests;

use crate::{EPS, Frame, Map, Room, Value, World, efficiency};
use anyhow::{Context, Result, ensure};
use clock::{FactoryClock, TradeClock};
use drones::Drones;
use factory::{Factory, Formula};
use ledger::Ledger;
use order::Station;
use policy::Policy;
pub use policy::assert_run_order_mode;
use recycle::Recycle;
use serde::Serialize;

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Completed {
    exp: f64,
    gold: f64,
    order_lmd: f64,
}

/// Final balances, completed work and a chronological, immutable event log.
/// The ledger and posted events share the exact same physical movements.
#[derive(Serialize)]
pub struct ProductionReport {
    success: bool,
    assumptions: policy::Assumptions,
    drones: Drones,
    #[serde(flatten)]
    resources: ledger::LedgerReport,
    #[serde(skip_serializing_if = "Option::is_none")]
    recycle: Option<recycle::Report>,
    manufacturing: Vec<factory::Report>,
    trading: Vec<order::Report>,
}

impl ProductionReport {
    pub fn event_count(&self) -> usize {
        self.resources.event_count()
    }

    pub fn mark_incomplete(&mut self) {
        self.success = false;
    }
}

#[derive(Clone)]
pub struct Production {
    policy: Policy,
    ledger: Ledger,
    cached: clock::CachedFrame,
    drones: Drones,
    // Each map is append-only. Its position is the index into the matching
    // clock table, shared by settlement, native actions and reporting.
    factories: Map<Factory>,
    stations: Map<Station>,
    factory_clocks: Vec<FactoryClock>,
    trade_clocks: Vec<TradeClock>,
    products: Map<String>,
    recycle: Option<Recycle>,
    valid: bool,
    mutation: u64,
    next_collection: f64,
    next_clear: f64,
    awaiting_frame: bool,
    opening: Option<Completed>,
    order_lmd: f64,
}

fn room<'a>(frame: &'a Frame, id: &str) -> Result<&'a Room> {
    frame
        .rooms
        .iter()
        .find(|r| r.id == id)
        .with_context(|| format!("Production room unavailable: {id}"))
}

// Stable projections preserve the order of each kind of facility. A changed
// layout can still resolve an existing site by name without moving its clock.
fn site_index<T>(map: &Map<T>, position: usize, id: &str) -> Option<usize> {
    if map.get_index(position).is_some_and(|(key, _)| key == id) {
        Some(position)
    } else {
        map.get_index_of(id)
    }
}

fn initial_formula(w: &World, room: &Room) -> Result<Formula> {
    match room.product.as_str() {
        "exp" => Ok(Formula::Exp),
        "fragment" => {
            let metadata =
                &w.schedule["sourceWorkspace"]["compatibility"]["facilityMetadata"][&room.id];
            let custom = w.options["production"]["fragmentFormulaByRoom"][&room.id].as_str();
            ensure!(
                matches!(custom, None | Some("fragment-device" | "fragment-orirock")),
                "Invalid fragment formula"
            );
            Ok(
                if custom.map_or(metadata["rawProduct"] == "orirock_device", |v| {
                    v == "fragment-device"
                }) {
                    Formula::Device
                } else {
                    Formula::Rock
                },
            )
        }
        _ => Ok(Formula::Gold),
    }
}

impl Production {
    pub fn new(w: &mut World) -> Result<Self> {
        let policy = Policy::read(w)?;
        let initial =
            ledger::initial_resources(&w.schedule, &w.options["production"], policy.potential)?;
        let drones = Drones::new(initial["drone"], policy.capacity)?;
        let ledger = Ledger::new(w, initial, policy.warmup, policy.fast);
        let next_collection = if policy.interval > 0.0 {
            policy.interval
        } else {
            f64::INFINITY
        };
        let opening = (policy.warmup == 0.0).then(Completed::default);
        // A speculative backup never writes its desired products here. Only
        // the actual factories and orders update this observation.
        w.products = policy::base_products(&w.schedule["sourceWorkspace"]);
        policy.diagnostics(w);
        Ok(Self {
            policy,
            ledger,
            cached: clock::CachedFrame::default(),
            drones,
            opening,
            next_collection,
            order_lmd: 0.0,
            factories: Map::default(),
            stations: Map::default(),
            factory_clocks: Vec::new(),
            trade_clocks: Vec::new(),
            products: Map::default(),
            recycle: None,
            valid: true,
            mutation: 0,
            next_clear: 24.0,
            awaiting_frame: false,
        })
    }

    pub fn actual_products(&self) -> &Map<String> {
        &self.products
    }

    pub fn native_mutation_version(&self) -> u64 {
        self.mutation
    }

    fn publish_products(&mut self, w: &mut World) {
        self.products.clear();
        for m in self.factories.values() {
            self.products.insert(m.id.clone(), m.formula.id().into());
        }
        for t in self.stations.values() {
            self.products.insert(t.id.clone(), t.product.into());
        }
        for (id, value) in &self.products {
            w.products.insert(id.clone(), value.clone());
        }
    }

    fn synchronize(&mut self, w: &mut World, f: &Frame) -> Result<()> {
        let level = f.level("recycle");
        if level != 0 && self.recycle.is_none() {
            self.recycle = Some(Recycle::new(level)?);
        }
        let mut added = false;
        if w.facility_types.len() != f.rooms.len() {
            w.facility_types.clear();
        }
        let (mut factory_index, mut trade_index) = (0, 0);
        for (index, r) in f.rooms.iter().enumerate() {
            let kind = if r.kind == "trading" {
                "trade"
            } else {
                r.kind.as_str()
            };
            if !w
                .facility_types
                .get_index(index)
                .is_some_and(|(id, v)| *id == r.id && v == kind)
            {
                w.facility_types.insert(r.id.clone(), kind.to_owned());
            }
            // Projections normally enumerate both maps in the same order.
            // Ad-hoc frames and replacement plans may reorder either table.
            let evaluation = || match f.evaluations.get_index(index) {
                Some((id, value)) if id == &r.id => value,
                _ => &f.evaluations[&r.id],
            };
            match r.kind.as_str() {
                "manufacture" => {
                    let slot = if let Some(slot) = site_index(&self.factories, factory_index, &r.id)
                    {
                        slot
                    } else {
                        let formula = initial_formula(w, r)?;
                        if r.level < formula.level() {
                            self.valid = false;
                            w.diagnostic(
                                "MANUFACTURE_FORMULA_LEVEL",
                                &format!("{}：所选配方不满足设施等级，未计产出", r.id),
                            );
                            continue;
                        }
                        let slot = self.factories.len();
                        self.factories
                            .insert(r.id.clone(), Factory::new(&r.id, formula));
                        self.factory_clocks.push(FactoryClock {
                            remaining: formula.duration(),
                            pct: 0.0,
                        });
                        added = true;
                        slot
                    };
                    factory_index += 1;
                    let base = match r.level {
                        1 => 24.0,
                        2 => 36.0,
                        3 => 54.0,
                        _ => anyhow::bail!("Invalid manufacturing level"),
                    };
                    let evaluation = evaluation();
                    let bonus = evaluation
                        .manufacturing_capacity
                        .unwrap_or_else(|| efficiency::manufacturing_capacity(f, r));
                    self.factory_clocks[slot].pct = evaluation.efficiency_percent;
                    self.factories[slot].set_capacity((base + bonus).max(0.0));
                }
                "trading" => {
                    let slot = if let Some(slot) = site_index(&self.stations, trade_index, &r.id) {
                        slot
                    } else {
                        let slot = self.stations.len();
                        self.stations
                            .insert(r.id.clone(), Station::new(r, self.policy.seed));
                        self.trade_clocks.push(TradeClock::default());
                        added = true;
                        slot
                    };
                    trade_index += 1;
                    let station = &mut self.stations[slot];
                    let evaluation = evaluation();
                    self.trade_clocks[slot].factor = evaluation.efficiency_percent / 100.0;
                    station.limit = match evaluation
                        .trade_order_capacity
                        .unwrap_or_else(|| efficiency::trade_order_capacity(f, r))
                    {
                        Ok(n) => Some(n),
                        Err(reason) => {
                            self.valid = false;
                            w.diagnostic(
                                "UNQUANTIFIED_ORDER_CAPACITY",
                                &format!("{}：{}，停止新单获取", r.id, reason),
                            );
                            None
                        }
                    };
                }
                _ => (),
            }
        }
        if added {
            self.publish_products(w);
        }
        Ok(())
    }

    fn finish(&mut self, w: &World, f: &Frame) -> Result<()> {
        for (t, clock) in self.stations.values_mut().zip(&self.trade_clocks) {
            if t.due(clock) {
                self.order_lmd += t.finish(w, f, room(f, &t.id)?, &mut self.ledger)?;
            }
        }
        Ok(())
    }

    fn open_work(&mut self, w: &mut World, f: &Frame) -> Result<()> {
        for m in self.factories.values_mut() {
            m.fund(w, &mut self.ledger, self.policy.pays_materials());
        }
        for (t, clock) in self.stations.values_mut().zip(&mut self.trade_clocks) {
            if !t.ready_to_open() {
                continue;
            }
            let r = room(f, &t.id)?;
            match t.open(w, f, r, &mut self.ledger, self.policy.target == "trading") {
                Ok(minutes) => clock.remaining = minutes,
                Err(e) => {
                    t.disabled = true;
                    self.valid = false;
                    w.diagnostic(
                        "ORDER_DISTRIBUTION_UNSUPPORTED",
                        &format!("{}：Error: {e}", t.id),
                    );
                }
            }
        }
        Ok(())
    }

    fn collect_manufacturing(&mut self, w: &mut World) {
        for m in self.factories.values_mut() {
            m.collect(w, &mut self.ledger);
        }
    }

    fn collect_trading(&mut self, w: &mut World) {
        for t in self.stations.values_mut() {
            t.collect(
                w,
                &mut self.ledger,
                self.policy.pays_materials(),
                usize::MAX,
            );
        }
    }

    fn totals(&self) -> Completed {
        let mut totals = Completed {
            order_lmd: self.order_lmd,
            ..Completed::default()
        };
        for m in self.factories.values() {
            totals.exp += m.counts.get("exp").copied().unwrap_or_default() as f64 * 1000.0;
            totals.gold += m.counts.get("gold").copied().unwrap_or_default() as f64;
        }
        totals
    }

    fn mark_observation(&mut self, time: f64) {
        if self.opening.is_some() || time < self.policy.warmup - EPS {
            return;
        }
        self.ledger.mark_opening();
        self.opening = Some(self.totals());
        for m in self.factories.values_mut() {
            m.opening.clone_from(&m.counts);
        }
        if let Some(r) = &mut self.recycle {
            r.mark_opening();
        }
    }

    /// True requests a refreshed frame for a changed product before funding
    /// and starting new work. Call again at the same time with that frame.
    pub fn settle(&mut self, w: &mut World, f: &Frame) -> Result<bool> {
        // A positive frame revision is immutable. Native receipts and drone
        // actions can still change funding or finish an order between steps.
        if self.cached.matches(f) {
            if self.cached.needs_settlement || self.cached.mutation != self.mutation {
                for m in self.factories.values_mut() {
                    m.refresh_storage();
                }
                self.finish(w, f)?;
                self.open_work(w, f)?;
                self.refresh_running_clocks();
            }
            self.mark_observation(w.time);
            return Ok(false);
        }
        self.synchronize(w, f)?;
        let changed = self.synchronize_products(w, f)?;
        if !self.awaiting_frame {
            // Ties: all completions precede any payments for the next batch.
            self.finish(w, f)?;
            let before = self.ledger.serial();
            let interval = self.policy.interval;
            if !self.policy.native && (interval == 0.0 || w.time >= self.next_collection - EPS) {
                self.collect_manufacturing(w);
                self.collect_trading(w);
                if let Some(r) = &mut self.recycle {
                    r.collect(w, &mut self.ledger);
                }
                if interval > 0.0 {
                    self.next_collection = (((w.time + EPS) / interval).floor() + 1.0) * interval;
                }
            }
            if changed {
                self.awaiting_frame = true;
                return Ok(true);
            }
            if self.policy.switching.enabled || before != self.ledger.serial() {
                self.synchronize(w, f)?;
                self.synchronize_products(w, f)?;
            }
        }
        self.awaiting_frame = false;
        self.open_work(w, f)?;
        if !self.policy.native {
            loop {
                let before = self.ledger.serial();
                self.spend_surplus(w)?;
                if before == self.ledger.serial() {
                    break;
                }
                self.finish(w, f)?;
                self.collect_manufacturing(w);
                self.collect_trading(w);
                self.open_work(w, f)?;
            }
        }
        if w.time >= self.next_clear - EPS {
            self.next_clear = (((w.time + EPS) / 24.0).floor() + 1.0) * 24.0;
        }
        self.cache_frame(f)?;
        self.mark_observation(w.time);
        Ok(false)
    }

    /// Close the final compact drone credit, compute all sample differences,
    /// and freeze the typed journal. No simulation work happens in Serialize.
    pub fn finish_report(self) -> ProductionReport {
        let end = self.totals();
        let start = self.opening.unwrap_or_default();
        let completed = Completed {
            exp: end.exp - start.exp,
            gold: end.gold - start.gold,
            order_lmd: end.order_lmd - start.order_lmd,
        };
        ProductionReport {
            success: self.valid,
            assumptions: self.policy.assumptions(),
            drones: self.drones,
            resources: self.ledger.finish(completed),
            recycle: self.recycle.map(Recycle::report),
            manufacturing: self
                .factories
                .into_values()
                .zip(self.factory_clocks)
                .map(|(m, c)| m.report(c))
                .collect(),
            trading: self
                .stations
                .into_values()
                .zip(self.trade_clocks)
                .map(|(t, c)| t.report(c))
                .collect(),
        }
    }

    pub fn report(self) -> Value {
        serde_json::to_value(self.finish_report())
            .expect("production report contains only JSON fields")
    }
}
