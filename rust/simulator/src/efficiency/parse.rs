//! Parse the selected tooltip once per catalog skill, outside the event loop.
//! Buff IDs take precedence over direct percentages during evaluation.

use regex::Regex;
use std::sync::LazyLock;

#[derive(Clone, Debug, Default)]
pub struct Rule {
    pub(super) class: Option<Box<str>>,
    pub(super) automation: bool,
    pub(super) converts_to_standard: bool,
    pub(super) warehouse: f64,
    pub(super) warehouse_text: bool,
    pub(super) order_limit: f64,
    pub(super) stable_power: Option<f64>,
    pub(super) stable_manufacture: Option<f64>,
    pub(super) manufacture: Option<(&'static str, f64)>,
    pub(super) trade: Option<f64>,
    pub(super) power: Option<f64>,
    pub(super) per_power_station: Option<f64>,
    pub(super) per_trade_station: Option<f64>,
    pub(super) named_manufacture: Option<(Box<str>, f64)>,
    pub(super) named_trade: Option<(Box<str>, f64)>,
    pub(super) gold: bool,
    pub(super) exp: bool,
    pub(super) fragment: bool,
    pub(super) per_class: Option<(Box<str>, f64)>,
    pub(super) quality: Option<&'static str>,
    pub(super) special_keyword: bool,
    pub(super) central_trade: Option<f64>,
    pub(super) snow_cap: Option<f64>,
}

impl Rule {
    pub fn parse(id: &str, name: &str, desc: &str) -> Self {
        // Each literal is compiled once. Restrict numerals to the ASCII digit
        // set used by JavaScript regular expressions.
        macro_rules! pattern {
            ($pattern:literal) => {{
                static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new($pattern).unwrap());
                &*RE
            }};
        }
        let number = |re: &Regex| -> Option<f64> { re.captures(desc)?[1].parse().ok() };
        let named = |re: &Regex| -> Option<(Box<str>, f64)> {
            let m = re.captures(desc)?;
            Some((m[1].into(), m[2].parse().ok()?))
        };
        let class = name.rsplit_once('·').and_then(|(class, suffix)| {
            (!class.is_empty() && matches!(suffix, "α" | "β" | "γ")).then(|| class.into())
        });
        let stable_power = number(pattern!(r"最终达到\+([0-9.]+)%"));
        let stable_manufacture = stable_power.or(match id {
            "manu_prod_spd_addition[031]" | "manu_prod_spd_addition[041]" => Some(25.0),
            "manu_prod_spd_addition[100]" => Some(20.0),
            "manu_prod_cost_min[001]" => Some(10.0),
            _ => None,
        });
        let warehouse = number(pattern!(r"仓库容量上限([+-][0-9]+)")).unwrap_or(match id {
            "manu_prod_limit&cost[0000]" | "manu_prod_limit&cost[002]" => 8.0,
            _ => 0.0,
        });
        let manufacture = if let Some(m) = pattern!(
            r"^进驻制造站时，(?:当前制造站)?(贵金属|作战记录|源石)类配方的生产力([+-][0-9.]+)%"
        )
        .captures(desc)
        {
            let product = match &m[1] {
                "贵金属" => "gold",
                "作战记录" => "exp",
                _ => "fragment",
            };
            m[2].parse().ok().map(|value| (product, value))
        } else {
            number(pattern!(r"(?:^|，)(?:当前制造站)?生产力([+-][0-9.]+)%"))
                .map(|value| ("", value))
        };
        let quality = if ["裁缝·β", "手工艺品·β", "鉴定师的手段"]
            .iter()
            .any(|s| name.contains(s))
        {
            Some("beta")
        } else if ["裁缝·α", "手工艺品·α", "鉴定师的眼光", "懂行", "千金的眼光"]
            .iter()
            .any(|s| name.contains(s))
        {
            Some("alpha")
        } else {
            None
        };
        Self {
            class,
            automation: desc.contains("其他干员提供的生产力全部归零"),
            converts_to_standard: desc.contains("莱茵科技类")
                && desc.contains("红松骑士团类")
                && desc.contains("视作标准化类"),
            warehouse,
            warehouse_text: desc.contains("仓库上限") || desc.contains("仓库容量上限"),
            order_limit: number(pattern!(r"订单上限([+-][0-9]+)")).unwrap_or_default(),
            stable_power,
            stable_manufacture,
            manufacture,
            trade: number(pattern!(r"^进驻贸易站时，订单获取效率\+([0-9.]+)%")),
            power: number(pattern!(r"^进驻发电站时，无人机充能速度\+([0-9.]+)%")),
            per_power_station: number(pattern!(r"每个发电站为当前制造站\+([0-9.]+)%的生产力")),
            per_trade_station: number(pattern!(
                r"每个贸易站为当前制造站(?:贵金属类配方的生产力)?\+([0-9.]+)%"
            )),
            named_manufacture: named(pattern!(
                r"当与(.+?)在同一个制造站时，.*?(?:生产力|订单获取效率)(?:额外)?\+([0-9.]+)%"
            )),
            named_trade: named(pattern!(
                r"当与(.+?)在同一个贸易站时，.*?(?:生产力|订单获取效率)(?:额外)?\+([0-9.]+)%"
            )),
            gold: desc.contains("贵金属类配方"),
            exp: desc.contains("作战记录类配方"),
            fragment: desc.contains("源石类配方"),
            per_class: named(pattern!(r"每个(.+?)类技能为自身\+([0-9.]+)%的生产力")),
            quality,
            special_keyword: ["高品质", "特别订单", "独占订单", "违约订单", "赤金交付数"]
                .iter()
                .any(|s| desc.contains(s)),
            central_trade: number(pattern!(r"所有贸易站订单效率\+([0-9.]+)%")),
            snow_cap: match id {
                "trade_ord_spd_variable2[000]" => Some(25.0),
                "trade_ord_spd_variable2[001]" => Some(35.0),
                _ => None,
            },
        }
    }
}
