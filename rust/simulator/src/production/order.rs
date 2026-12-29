//! Acquisition fixes the workload and random draw. Only a regular gold order
//! may be converted by a completion-time skill. Collection is a later payment.
use super::ledger::{Details, Ledger};
use crate::{EPS, Frame, Room, Value, World};
use anyhow::{Result, bail, ensure};
use serde::Serialize;
use std::{collections::VecDeque, sync::Arc};

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Base {
    probability: f64,
    gold_cost: i32,
    lmd_reward: i32,
    base_minutes: i32,
    fragment_cost: i32,
    orundum_reward: i32,
    efficiency_affected: bool,
    mode: &'static str,
}

impl Base {
    fn gold(probability: f64, gold_cost: i32, lmd_reward: i32, base_minutes: i32) -> Self {
        Self {
            probability,
            gold_cost,
            lmd_reward,
            base_minutes,
            fragment_cost: 0,
            orundum_reward: 0,
            efficiency_affected: true,
            mode: "gold",
        }
    }

    fn draw(level: i32, quality: &str, mode: &str, rng: &mut u32) -> Result<Self> {
        ensure!((1..=3).contains(&level), "Invalid trading level");
        ensure!(
            mode != "orundum" || level == 3,
            "Orundum orders require level 3"
        );
        // Draw even for a one-entry distribution. Switching order types may
        // expose the next random value when ordinary gold production resumes.
        *rng = rng.wrapping_mul(1664525).wrapping_add(1013904223);
        let choice = *rng as f64 / 4294967296.0;
        match mode {
            "orundum" => {
                return Ok(Self {
                    mode: "orundum",
                    fragment_cost: 2,
                    orundum_reward: 20,
                    ..Self::gold(1.0, 0, 0, 120)
                });
            }
            "closure" => {
                return Ok(Self {
                    mode: "closure",
                    ..Self::gold(1.0, 2, 1200, 144)
                });
            }
            "pepe" => {
                return Ok(Self {
                    mode: "pepe",
                    efficiency_affected: false,
                    ..Self::gold(1.0, 0, 1000, 270)
                });
            }
            _ => {}
        }
        // The calculator uses fixed alpha/beta distributions even at levels 1 and 2.
        let probabilities = match (quality, level) {
            ("alpha", _) => [0.15, 0.30, 0.55],
            ("beta", _) => [0.05, 0.10, 0.85],
            ("normal" | "", 1) => [1.0, 0.0, 0.0],
            ("normal" | "", 2) => [0.6, 0.4, 0.0],
            _ => [0.3, 0.5, 0.2],
        };
        let mut cumulative = 0.0;
        for (i, p) in probabilities.into_iter().enumerate() {
            cumulative += p;
            if choice < cumulative - 1e-12 {
                let gold = 2 + i as i32;
                return Ok(Self::gold(p, gold, gold * 500, 144 + i as i32 * 66));
            }
        }
        bail!("Order distribution does not cover choice")
    }

    fn capture(&mut self, capture: Capture) -> &'static str {
        if self.mode != "gold" {
            return self.mode;
        }
        if capture.u_official {
            self.gold_cost = 2;
            self.lmd_reward = 1000;
            "uOfficial"
        } else if capture.proviso > 0 && self.gold_cost < 4 {
            self.gold_cost += capture.proviso;
            self.lmd_reward += capture.proviso * 500;
            "proviso"
        } else if capture.tequila > 0 && self.gold_cost > 3 {
            self.lmd_reward += if capture.tequila == 2 { 500 } else { 250 };
            "tequila"
        } else {
            "gold"
        }
    }
}

#[derive(Clone, Copy, Default)]
struct Capture {
    proviso: i32,
    tequila: i32,
    u_official: bool,
    pepe: bool,
    closure: bool,
}

impl Capture {
    fn from_room(f: &Frame, room: &Room) -> Self {
        let mut result = Self::default();
        for id in room
            .operator_ids
            .iter()
            .filter(|id| f.active.contains(id.as_str()))
        {
            result.delivery(f, id, room.level == 3);
            result.acquisition(f, id);
        }
        result
    }

    fn delivery(&mut self, f: &Frame, id: &str, level3: bool) {
        self.proviso = self
            .proviso
            .max(f.catalog.run_order_skill_rank(id, "proviso"));
        if level3 {
            self.tequila = self
                .tequila
                .max(f.catalog.run_order_skill_rank(id, "tequila"));
        }
        self.u_official |= f.has(id, "trade_ord_spd&wt[000]");
    }

    fn acquisition(&mut self, f: &Frame, id: &str) {
        self.pepe |= f.has(id, "trade_ord_pepe[000]");
        self.closure |= f.has(id, "trade_ord_closure[000]");
    }
}

fn runners<'a>(w: &'a World, room: &str) -> impl Iterator<Item = &'a str> {
    let policies = w.config["runOrderPolicies"]
        .as_array()
        .or_else(|| w.schedule["runOrderPolicies"].as_array());
    policies
        .into_iter()
        .flatten()
        .find(|p| p["roomId"] == room)
        .and_then(|p| p["orderedOperatorIds"].as_array())
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

#[derive(Clone)]
pub(super) struct Active {
    id: String,
    started_at: f64,
    base: Base,
    pub remaining: f64,
}

impl Active {
    pub fn affected(&self) -> bool {
        self.base.efficiency_affected
    }
    pub fn pepe(&self) -> bool {
        self.base.mode == "pepe"
    }
    pub fn extra_work(&mut self, work: f64) {
        let remaining = self.remaining.max(0.0);
        self.remaining = remaining - remaining.min(work);
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Snapshot {
    #[serde(skip)]
    pub(super) room_id: String,
    #[serde(flatten)]
    base: Base,
    completed_at: f64,
    kind: &'static str,
    pub(super) id: String,
    started_at: f64,
}

#[derive(Clone)]
pub(super) struct Station {
    pub id: String,
    pub product: &'static str,
    pub pct: f64,
    pub active: Option<Active>,
    pub limit: Option<f64>,
    pub disabled: bool,
    pending: VecDeque<Arc<Snapshot>>,
    rng: u32,
    completed: i32,
    collected: i32,
    blocked_hours: f64,
}

impl Station {
    pub fn new(room: &Room, seed: u32) -> Self {
        // JS for-of iterates code points, charCodeAt(0) takes the first UTF-16 unit.
        let rng = room.id.chars().fold(seed, |hash, ch| {
            let unit = ch.encode_utf16(&mut [0; 2])[0];
            (hash ^ unit as u32).wrapping_mul(16777619)
        });
        Self {
            id: room.id.clone(),
            product: if room.strategy == "orundum" {
                "orundum"
            } else {
                "lmd"
            },
            pct: 0.0,
            active: None,
            limit: Some(0.0),
            disabled: false,
            pending: VecDeque::new(),
            rng,
            completed: 0,
            collected: 0,
            blocked_hours: 0.0,
        }
    }

    pub fn pending(&self) -> i32 {
        self.pending.len() as i32
    }

    pub fn ready_to_open(&self) -> bool {
        self.active.is_none()
            && !self.disabled
            && self.limit.is_some_and(|n| (self.pending.len() as f64) < n)
    }

    pub fn open(
        &mut self,
        w: &mut World,
        f: &Frame,
        room: &Room,
        ledger: &mut Ledger,
        trade_drones: bool,
    ) -> Result<()> {
        let mut capture = Capture::from_room(f, room);
        if self.product != "orundum" {
            for id in runners(w, &self.id) {
                capture.acquisition(f, id);
            }
        }
        let mode = if self.product == "orundum" {
            "orundum"
        } else if capture.pepe {
            "pepe"
        } else if capture.closure {
            "closure"
        } else {
            "gold"
        };
        if trade_drones && mode == "pepe" {
            w.diagnostic(
                "PEPE_DRONE_UNVERIFIED",
                &format!(
                    "{}：佩佩订单无人机加速未核实；保留无人机库存，不计加速",
                    self.id
                ),
            );
        }
        let quality = &f.evaluations[&self.id].quality;
        let base = Base::draw(room.level, quality, mode, &mut self.rng)?;
        ensure!(w.time.is_finite() && w.time >= 0.0, "Invalid order start");
        let id = format!("{}:{}", self.id, self.completed + 1);
        ledger.start_order(w.time, &self.id, &id);
        self.active = Some(Active {
            id,
            started_at: w.time,
            remaining: base.base_minutes as f64,
            base,
        });
        Ok(())
    }

    pub fn finish(
        &mut self,
        w: &World,
        f: &Frame,
        room: &Room,
        ledger: &mut Ledger,
    ) -> Result<f64> {
        let Some(mut active) = self.active.take() else {
            return Ok(0.0);
        };
        ensure!(
            w.time >= active.started_at,
            "Invalid completion time: before acquisition start"
        );
        let mut capture = Capture::from_room(f, room);
        if active.base.mode == "gold" {
            let mut chosen = Vec::new();
            for id in runners(w, &self.id) {
                let name = f.op(id).map(|o| o.name.as_str()).unwrap_or_default();
                if name == "但书" || (room.level == 3 && name == "龙舌兰") || name == "U-Official"
                {
                    if !chosen.contains(&id) {
                        chosen.push(id);
                    }
                    capture.delivery(f, id, room.level == 3);
                }
            }
            if !chosen.is_empty() {
                ledger.record(
                    w.time,
                    "run-order-ideal",
                    &self.id,
                    Details::Runners {
                        order_id: active.id.clone(),
                        operator_ids: chosen.into_iter().map(str::to_owned).collect(),
                    },
                );
            }
        }
        // Pepe and Closure are acquisition modes. Personnel changes during
        // an order cannot re-roll either its workload or its base payment.
        let kind = active.base.capture(capture);
        // Completion, pending inventory and eventual payment must refer to
        // one immutable trade, even if the staffing changes before payment.
        let order = Arc::new(Snapshot {
            room_id: self.id.clone(),
            base: active.base,
            completed_at: w.time,
            kind,
            id: active.id,
            started_at: active.started_at,
        });
        ledger.record_order(w.time, "order-completed", &order);
        self.pending.push_back(order);
        self.completed += 1;
        Ok(active.base.lmd_reward as f64)
    }

    pub fn due(&self) -> bool {
        self.active.as_ref().is_some_and(|a| a.remaining <= EPS)
    }

    pub fn collect(&mut self, w: &mut World, ledger: &mut Ledger, finite: bool, limit: usize) {
        for _ in 0..limit {
            let Some(order) = self.pending.front() else {
                break;
            };
            let b = order.base;
            let delta = [
                ("gold", if finite { -(b.gold_cost as f64) } else { 0.0 }),
                (
                    "fragment",
                    if finite {
                        -(b.fragment_cost as f64)
                    } else {
                        0.0
                    },
                ),
                ("lmd", b.lmd_reward as f64),
                ("orundum", b.orundum_reward as f64),
            ];
            if !ledger.post(w, format!("collect-order:{}", order.id), &delta) {
                break;
            }
            ledger.consume("gold", b.gold_cost as f64);
            ledger.consume("fragment", b.fragment_cost as f64);
            ledger.record_order(w.time, "order-collected", order);
            self.pending.pop_front();
            self.collected += 1;
        }
    }

    pub fn advance(&mut self, hours: f64, pct: f64) -> Result<()> {
        if let Some(active) = &mut self.active {
            let factor = pct / 100.0;
            ensure!(
                factor.is_finite() && factor >= 0.0,
                "Invalid order progress"
            );
            let work = hours * 60.0 * if active.affected() { factor } else { 1.0 };
            active.remaining = (active.remaining - work).max(0.0);
        } else if !self.disabled {
            self.blocked_hours += hours;
        }
        Ok(())
    }

    pub fn report(self) -> Report {
        Report {
            room_id: self.id,
            completed_orders: self.completed,
            collected_orders: self.collected,
            pending_orders: self.pending,
            remaining_base_minutes: self.active.map(|a| a.remaining),
            blocked_hours: self.blocked_hours,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Report {
    room_id: String,
    completed_orders: i32,
    collected_orders: i32,
    pending_orders: VecDeque<Arc<Snapshot>>,
    remaining_base_minutes: Option<f64>,
    blocked_hours: f64,
}
