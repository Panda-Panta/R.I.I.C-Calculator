//! Simultaneous switches share a single stock. Decide feasibility for the
//! complete request before spending on the first factory.
use super::{
    Production,
    factory::{Formula, PendingSwitch},
    ledger::Details,
    room,
};
use crate::{EPS, Frame, World};
use anyhow::Result;

impl Production {
    pub(super) fn synchronize_products(&mut self, w: &mut World, f: &Frame) -> Result<bool> {
        let settings = self.policy.switching;
        if !settings.enabled {
            return Ok(false);
        }
        let mut changed = false;
        let mut plans = Vec::new();
        let mut required = 0.0;
        for (index, m) in self.factories.values_mut().enumerate() {
            let target = f
                .desired_products
                .get(&m.id)
                .map_or(m.formula.id(), String::as_str);
            if m.formula.id() == target {
                m.pending_switch = None;
                continue;
            }
            let level = room(f, &m.id)?.level;
            let Some(target) = Formula::parse(target).filter(|formula| formula.level() <= level)
            else {
                self.valid = false;
                w.diagnostic(
                    "PRODUCT_SWITCH_UNSUPPORTED",
                    &format!("{}：切换目标配方未知或设施等级不足", m.id),
                );
                m.pending_switch = None;
                continue;
            };
            let mut pending =
                m.pending_switch
                    .filter(|s| s.target == target)
                    .unwrap_or(PendingSwitch {
                        target,
                        accelerated: false,
                        ready_at: None,
                    });
            if !m.paid {
                let wait = if pending.accelerated && settings.grandet {
                    settings.wait
                } else {
                    0.0
                };
                let ready = *pending.ready_at.get_or_insert(w.time + wait);
                if w.time >= ready - EPS {
                    m.switch(
                        &mut self.factory_clocks[index],
                        w,
                        &mut self.ledger,
                        target,
                        false,
                    );
                    changed = true;
                    continue;
                }
            } else if !pending.accelerated {
                let (n, natural) = settings.plan(
                    self.factory_clocks[index].remaining * 60.0,
                    m.formula.id(),
                    target.id(),
                );
                required += n;
                plans.push((index, n, natural));
            }
            m.pending_switch = Some(pending);
        }
        let insufficient = required > (self.drones.stock + EPS).floor();
        for (index, n, natural) in plans {
            let m = &mut self.factories[index];
            let clock = &mut self.factory_clocks[index];
            let mut pending = m
                .pending_switch
                .expect("a planned factory has a switch target");
            if insufficient && !natural {
                if settings.direct {
                    m.switch(clock, w, &mut self.ledger, pending.target, true);
                    changed = true;
                }
                continue;
            }
            pending.accelerated = true;
            if n > 0.0 {
                let work = self
                    .drones
                    .spend(w, &mut self.ledger, n, "product-switch-drone")?;
                let (_, lost) = m.extra_work(clock, work);
                self.ledger.record(
                    w.time,
                    "product-switch-drone",
                    &m.id,
                    Details::Amount { amount: n },
                );
                if lost > EPS {
                    self.ledger.record(
                        w.time,
                        "product-switch-drone-loss",
                        &m.id,
                        Details::Amount { amount: lost },
                    );
                }
            }
            if !m.paid {
                let ready = w.time + if settings.grandet { settings.wait } else { 0.0 };
                if w.time >= ready - EPS {
                    m.switch(clock, w, &mut self.ledger, pending.target, false);
                    changed = true;
                    continue;
                }
                pending.ready_at = Some(ready);
            }
            m.pending_switch = Some(pending);
        }
        for t in self.stations.values_mut() {
            let target = f
                .desired_products
                .get(&t.id)
                .map_or(t.product, String::as_str);
            if target == t.product {
                continue;
            }
            if !matches!(target, "lmd" | "orundum") || room(f, &t.id)?.level < 3 {
                self.valid = false;
                w.diagnostic(
                    "PRODUCT_SWITCH_UNSUPPORTED",
                    &format!("{}：贸易订单类型切换需要三级设施及有效订单类型", t.id),
                );
                continue;
            }
            let previous = t.product;
            t.product = if target == "orundum" {
                "orundum"
            } else {
                "lmd"
            };
            changed = true;
            self.ledger.record(
                w.time,
                "product-switched",
                &t.id,
                Details::Switch {
                    amount: None,
                    from_product: previous,
                    to_product: t.product,
                },
            );
        }
        if changed {
            self.publish_products(w);
        }
        Ok(changed)
    }
}
