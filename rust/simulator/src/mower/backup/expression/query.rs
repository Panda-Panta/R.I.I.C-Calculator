//! Queries read observations from the supplied projection, while inventory and
//! products always come from the real, already-settled ledger.
use super::{
    Context,
    lexer::{product, room},
    values::Val,
};
use crate::{
    catalog::{all, resolve_operator_char_id},
    micros,
};
use anyhow::{Result, bail, ensure};
use num_bigint::BigInt;
use num_traits::FromPrimitive;

impl Context<'_> {
    pub fn party(&self) -> Val {
        let Some(value) = self.data.map(|data| &data.party_time) else {
            return Val::Null;
        };
        if let Some(b) = value.as_bool() {
            return Val::Bool(b);
        }
        if let Some(t) = value["timeMicros"].as_f64() {
            return Val::Date(t as i64);
        }
        Val::Null
    }
    pub fn maintenance(&self, args: Vec<Val>, count: usize) -> Result<Val> {
        ensure!(count <= 2, "停止时长条件最多接受两个参数");
        let op = args.first().unwrap_or(&Val::Null);
        let hours = args.get(1).unwrap_or(&Val::Null);
        let config = &self.world.config;
        if *op != Val::Null || *hours != Val::Null {
            let valid = matches!(op,Val::Str(s) if matches!(s.as_str(),"<"|"<="|"=="|"!="|">="|">"))
                && matches!(hours, Val::Int(_) | Val::Float(_))
                && hours.float().is_ok_and(|x| x.is_finite() && x >= 0.);
            ensure!(valid, "停止时长条件需要比较符和非负有限小时数");
            let Val::Str(op) = op else { unreachable!() };
            let d = config["majorMaintenanceDurationHours"]
                .as_f64()
                .unwrap_or(0.);
            if !d.is_finite() || d <= 0. || !Val::Float(d).test(op, hours)? {
                return Ok(Val::Float(f64::INFINITY));
            }
        }
        let remaining = config["majorMaintenanceStartHours"]
            .as_f64()
            .unwrap_or(f64::INFINITY)
            - self.time;
        Ok(Val::Float(if remaining > 0. {
            remaining
        } else {
            f64::INFINITY
        }))
    }
    pub fn worker(
        &self,
        selected: Val,
        static_id: Option<&str>,
        attr: &str,
        invalid: bool,
    ) -> Result<Val> {
        let Val::Str(name) = selected else {
            bail!("干员下标必须是字符串")
        };
        let id = if let Some(id) = static_id {
            id
        } else {
            let id = resolve_operator_char_id(&name);
            ensure!(all().contains_key(id), "未知干员 {name}");
            id
        };
        ensure!(!invalid, "干员观测方法参数不正确");
        let w = self.world;
        let (actual, index) = if let Some(data) = self.data {
            let Some(op) = data.operators.get(id) else {
                bail!("缺少 {name} 的干员观测")
            };
            if attr == "current_mood" {
                return Ok(Val::Float(op.current_mood(micros(self.time))));
            }
            (&*op.current_room, op.current_index)
        } else {
            let Some(&mood) = w.morale.get(id) else {
                bail!("缺少 {name} 的干员观测")
            };
            if attr == "current_mood" {
                return Ok(Val::Float(mood));
            }
            let actual = w
                .positions
                .iter()
                .find(|p| w.occupants.get(&p.id).is_some_and(|n| n == id))
                .map(|p| (&p.id, &p.room_id))
                .or_else(|| {
                    w.bed_slots
                        .iter()
                        .find(|b| w.beds.get(&b.id).is_some_and(|n| n == id))
                        .map(|b| (&b.id, &b.room_id))
                });
            actual.map_or(("", -1), |(slot, room)| {
                (
                    room.as_str(),
                    slot.rsplit('_')
                        .next()
                        .and_then(|s| s.parse().ok())
                        .unwrap_or(-1),
                )
            })
        };
        Ok(match attr {
            "current_index" => Val::Int(index.into()),
            "is_resting" => Val::Bool(actual.starts_with("dormitory_")),
            "is_working" => Val::Bool(room(actual) && !actual.starts_with("dormitory_")),
            _ => Val::Str(actual.to_owned()),
        })
    }

    pub fn query(&self, member: &str, args: Vec<Val>) -> Result<Val> {
        let w = self.world;
        if member == "facility_product_type_count" {
            ensure!(args.is_empty(), "facility_product_type_count 不接受参数");
            let unique: std::collections::BTreeSet<_> =
                w.products.values().filter(|s| product(s)).collect();
            return Ok(Val::Int(unique.len().into()));
        }
        let [Val::Str(name)] = args.as_slice() else {
            bail!("{member} 需要一个字符串参数")
        };
        let name = name.as_str();
        match member {
            "inventory_count" => {
                ensure!(
                    matches!(
                        name,
                        "赤金" | "源石碎片" | "固源岩" | "装置" | "龙门币" | "全部经验（计算）"
                    ),
                    "不支持的副表仓库资源：{name}"
                );
                ensure!(!w.inventory.is_empty(), "缺少库存状态；请预设初始物品数量");
                let count = w.inventory.get(name).copied().unwrap_or_default();
                ensure!(
                    count.is_finite() && count >= 0.,
                    "库存数量必须为非负有限数：{name}"
                );
                Ok(if count.fract() == 0. {
                    Val::Int(BigInt::from_f64(count).unwrap())
                } else {
                    Val::Float(count)
                })
            }
            "facility_product_count" => {
                ensure!(product(name), "不支持的产物或订单类型：{name}");
                Ok(Val::Int(
                    w.products
                        .values()
                        .filter(|s| s.as_str() == name)
                        .count()
                        .into(),
                ))
            }
            "facility_product" | "facility_type" | "facility_operator_count" => {
                ensure!(room(name), "不支持的设施位置：{name}");
                if member != "facility_operator_count" {
                    let values = if member == "facility_type" {
                        &w.facility_types
                    } else {
                        &w.products
                    };
                    return Ok(values
                        .get(name)
                        .filter(|v| !v.is_empty())
                        .map_or(Val::Null, |v| Val::Str(v.clone())));
                }
                let count = if let Some(data) = self.data {
                    data.operators
                        .values()
                        .filter(|op| op.current_room == name)
                        .count()
                } else {
                    let ids = w
                        .positions
                        .iter()
                        .filter(|p| p.room_id == name)
                        .map(|p| &p.id)
                        .chain(
                            w.bed_slots
                                .iter()
                                .filter(|b| b.room_id == name)
                                .map(|b| &b.id),
                        );
                    ids.flat_map(|id| [w.occupants.get(id), w.beds.get(id)])
                        .flatten()
                        .filter(|s| !s.is_empty())
                        .collect::<std::collections::BTreeSet<_>>()
                        .len()
                };
                Ok(Val::Int(count.into()))
            }
            "facility_has_crafting_plan" => {
                ensure!(name == "factory", "不支持的加工站位置：{name}");
                Ok(Val::Bool(false))
            }
            "facility_has_mastery_plan" | "facility_is_training" | "facility_is_protected" => {
                ensure!(name == "train", "不支持的训练室位置：{name}");
                Ok(Val::Bool(false))
            }
            _ => {
                let Some(data) = self.data else {
                    bail!("缺少绑组心情观测状态")
                };
                let members = data.group(name);
                ensure!(
                    !name.is_empty() && !members.is_empty(),
                    "不存在的绑组：{name}"
                );
                let now = micros(self.time);
                let mut moods = members
                    .iter()
                    .filter_map(|id| data.operators.get(id))
                    .filter(|op| data.is_group_shift_anchor(op))
                    .map(|op| op.current_mood(now));
                let Some(first) = moods.next() else {
                    bail!("绑组内没有可统计心情的干员：{name}")
                };
                Ok(Val::Float(if member == "group_max_mood" {
                    moods.fold(first, f64::max)
                } else {
                    moods.fold(first, f64::min)
                }))
            }
        }
    }
}
