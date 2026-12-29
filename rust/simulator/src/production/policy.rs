use crate::{Map, Value, World};
use anyhow::{Result, bail, ensure};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Assumptions {
    output_mode: &'static str,
    inventory_mode: &'static str,
    seed: u32,
    run_order_mode: &'static str,
    drone_target: String,
    drone_reserve: f64,
    collection_interval_hours: f64,
    order_snapshot_policy: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    drone_room_id: Option<String>,
}

#[derive(Clone, Copy)]
pub(super) struct Switch {
    pub enabled: bool,
    pub max_drones: f64,
    pub grandet: bool,
    pub speed_up_rock: bool,
    pub direct: bool,
    pub loss: f64,
    pub wait: f64,
}

impl Switch {
    fn read(v: &Value) -> Result<Self> {
        let boolean = |k: &str, default| v[k].as_bool().unwrap_or(default);
        let integer = |k: &str, default, max| -> Result<f64> {
            let Some(raw) = v.get(k) else {
                return Ok(default);
            };
            let n = raw.as_f64().unwrap_or(f64::NAN);
            ensure!(
                n.fract() == 0.0 && n >= 0.0 && n <= max,
                "Invalid product_switching.{k}"
            );
            Ok(n)
        };
        Ok(Self {
            enabled: boolean("enable", false),
            max_drones: integer("max_drones_per_switch", 0.0, 200.0)?,
            grandet: boolean("grandet_mode", true),
            speed_up_rock: boolean("use_drones_when_leaving_orirock", true),
            direct: boolean("direct_when_drones_insufficient", false),
            loss: integer("drone_loss_seconds", 30.0, 180.0)?,
            wait: integer("waiting_seconds", 2.0, 60.0)? / 3600.0,
        })
    }

    pub fn plan(self, seconds: f64, current: &str, target: &str) -> (f64, bool) {
        let natural = self.grandet
            && !self.speed_up_rock
            && current.starts_with("orirock")
            && !target.starts_with("orirock");
        if natural || seconds <= 0.0 {
            return (0.0, natural);
        }
        let remainder = seconds % 180.0;
        let threshold = if self.grandet { self.loss } else { 180.0 };
        let mut n = (seconds / 180.0).floor();
        if remainder > 1e-6 && 180.0 - remainder <= threshold + 1e-6 {
            n += 1.0;
        }
        if self.max_drones > 0.0 {
            n = n.min(self.max_drones);
        }
        (n, false)
    }
}

#[derive(Clone)]
pub(super) struct Policy {
    pub potential: bool,
    pub finite: bool,
    pub native: bool,
    pub fast: bool,
    pub warmup: f64,
    pub seed: u32,
    pub target: String,
    pub drone_room: Option<String>,
    pub trade_room: Option<String>,
    pub reserve: f64,
    pub capacity: f64,
    pub interval: f64,
    pub switching: Switch,
}

pub fn assert_run_order_mode(mode: &Value) -> Result<()> {
    if mode == "natural" {
        bail!("自然跑单已全面禁用，当前仅支持理想跑单")
    }
    ensure!(mode == "ideal", "当前仅支持理想跑单");
    Ok(())
}

pub(super) fn parse_product(raw: &str) -> Option<&'static str> {
    match raw {
        "exp" | "exp3" => Some("exp"),
        "orirock" | "orirock_device" | "fragment" => Some("fragment"),
        "money" | "lmd" => Some("money"),
        "gold" => Some("gold"),
        "orundum" => Some("orundum"),
        _ => None,
    }
}

pub(super) fn base_products(workspace: &Value) -> Map<String> {
    let mut products = Map::default();
    if let Some(facilities) = workspace["mainPlan"]["facilities"].as_object() {
        for facility in facilities.values() {
            let Some(id) = facility["roomId"].as_str() else {
                continue;
            };
            let product = facility["product"].as_str();
            let raw = workspace["compatibility"]["facilityMetadata"][id]["rawProduct"].as_str();
            let value = raw.filter(|raw| parse_product(raw) == product).or_else(|| {
                match (facility["type"].as_str()?, product?) {
                    ("manufacture", "exp") => Some("exp3"),
                    ("manufacture", "fragment") => Some("orirock"),
                    ("manufacture", "gold") => Some("gold"),
                    ("trading", "money") => Some("lmd"),
                    ("trading", "orundum") => Some("orundum"),
                    _ => None,
                }
            });
            if let Some(value) = value {
                products.insert(id.to_owned(), value.to_owned());
            }
        }
    }
    products
}

fn number(v: &Value, default: f64) -> f64 {
    if v.is_null() {
        default
    } else {
        v.as_f64().unwrap_or(f64::NAN)
    }
}

fn text<'a>(v: &'a Value, default: &'a str) -> &'a str {
    if v.is_null() {
        default
    } else {
        v.as_str().unwrap_or("")
    }
}

impl Policy {
    pub fn read(w: &World) -> Result<Self> {
        let options = &w.options["production"];
        let assumptions = &w.schedule["assumptions"];
        if let Some(mode) = options.get("runOrderMode") {
            assert_run_order_mode(mode)?;
        }
        if let Some(mode) = assumptions.get("runOrderSimulationMode") {
            assert_run_order_mode(mode)?;
        }
        let workspace = &w.schedule["sourceWorkspace"];
        let extra = &workspace["compatibility"]["unrecognizedFields"];
        let switching = Switch::read(&extra["advanced_settings"]["product_switching"])?;
        let inventory = text(&options["inventoryMode"], "unlimited");
        let output = text(&options["outputMode"], "settled");
        ensure!(
            matches!(inventory, "unlimited" | "finite"),
            "Invalid inventory mode"
        );
        ensure!(
            matches!(output, "settled" | "potential"),
            "Invalid output mode"
        );
        let potential = output == "potential";
        let seed = number(&options["seed"], 1.0);
        let target = text(&options["droneTarget"], "gold");
        ensure!(
            seed.fract() == 0.0
                && (0.0..=u32::MAX as f64).contains(&seed)
                && matches!(target, "gold" | "exp" | "none" | "trading"),
            "Invalid production strategy/seed"
        );
        let reserve = number(&options["droneReserve"], 0.0);
        let interval = if potential {
            0.0
        } else {
            number(
                &options["collectionIntervalHours"],
                number(&assumptions["collectionIntervalHours"], 0.0),
            )
        };
        let capacity = [
            &workspace["droneCapacity"],
            &extra["efficiencyResources"]["droneCapacity"],
        ]
        .into_iter()
        .filter_map(Value::as_f64)
        .find(|n| n.fract() == 0.0 && (0.0..=9007199254740991.0).contains(n))
        .unwrap_or(250.0);
        ensure!(
            reserve.fract() == 0.0
                && reserve >= 0.0
                && interval.is_finite()
                && interval >= 0.0
                && (reserve < capacity || (capacity == 0.0 && reserve == 0.0)),
            "Invalid production timing/reserve"
        );
        Ok(Self {
            potential,
            finite: inventory == "finite",
            native: w.config["mowerSourcePlan"].is_object(),
            fast: w.options["fastScreening"].as_bool().unwrap_or(false),
            warmup: number(&w.options["warmupHours"], 0.0),
            seed: seed as u32,
            target: target.to_owned(),
            drone_room: options["droneRoomId"].as_str().map(str::to_owned),
            trade_room: options["droneTradingRoomId"].as_str().map(str::to_owned),
            reserve,
            capacity,
            interval,
            switching,
        })
    }

    pub fn pays_materials(&self) -> bool {
        self.finite && !self.potential
    }

    pub fn assumptions(self) -> Assumptions {
        Assumptions {
            output_mode: if self.potential {
                "potential"
            } else {
                "settled"
            },
            inventory_mode: if self.finite { "finite" } else { "unlimited" },
            seed: self.seed,
            run_order_mode: "ideal",
            drone_target: self.target,
            drone_reserve: self.reserve,
            collection_interval_hours: self.interval,
            order_snapshot_policy: "acquisition-start-v1: base draw and Pepe/Closure workload at start; U-Official/Proviso/Tequila conversion at completion; payment at collection; simultaneous facilities use schedule order",
            drone_room_id: self.drone_room,
        }
    }

    pub fn diagnostics(&self, w: &mut World) {
        if self.switching.enabled {
            w.diagnostic("PRODUCT_SWITCH_SIMULATION_MODEL","切产物按当前份基础工作量、共享无人机库存及配置的损耗和等待规则推进；旧产物先收取，已有贸易订单保留。确认缓冲按暂停开工建模，未模拟设备识别、页面操作及换班前批量切换的驻场等待。");
            if self.switching.direct {
                w.diagnostic("PRODUCT_SWITCH_CANCEL_COST_MODEL","直接取消当前制造份时不计完成产物，保留已发生的开工扣料；游戏取消时的材料返还规则未实测。");
            }
        }
        if self.potential {
            w.diagnostic("POTENTIAL_OUTPUT_MODEL","直观产出模式：忽略材料库存不足，设施容量与收取按 Mower 排班执行，完成即计产出；账本为测算辅助，不代表实际到账。无人机仍按所选策略及实际生成量使用。");
        }
        w.diagnostic("IDEAL_RUN_ORDER_ASSUMPTIONS","理想跑单按已解锁的佩佩/可露希尔候选决定新单模式，在普通订单完成时应用 U-Official/但书/龙舌兰效果；保留 Mower 任务读取、排序与唤醒，不临时换人、不等待、不消耗跑单干员心情或无人机。常规排班和无人机目标策略仍执行。");
        let message = if self.native {
            let a = &w.schedule["assumptions"];
            let interval = a["droneIntervalHours"].as_f64().unwrap_or(3.0);
            let limit = a["droneCountLimit"].as_f64().unwrap_or(100.0);
            format!(
                "无人机由 Mower 的任务阶段使用：每 {interval} 小时待办检查、{limit} 架判断门槛；按所选设施加速，不额外消耗跑单无人机。"
            )
        } else {
            let target = if let Some(id) = self
                .drone_room
                .as_deref()
                .filter(|id| !id.is_empty() && self.target != "none")
            {
                format!("设施({id})")
            } else {
                match self.target.as_str() {
                    "gold" => "赤金".into(),
                    "exp" => "作战记录".into(),
                    "trading" => {
                        format!("贸易站({})", self.trade_room.as_deref().unwrap_or("默认"))
                    }
                    _ => "关闭".into(),
                }
            };
            format!(
                "无人机采用满仓及每日彻底清空加速{target}、保留 {} 架策略，以保证计算稳定。",
                self.reserve
            )
        };
        w.diagnostic("DRONE_ALLOCATION_POLICY", &message);
    }
}
