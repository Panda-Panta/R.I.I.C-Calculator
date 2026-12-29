//! Input admission is kept separate from the physical clock: an invalid
//! schedule or missing inventory never starts production.
use crate::{
    Report, Value, World,
    catalog::{self, Catalog},
    compile, dorm,
    mower::{backup, data},
};
use anyhow::{Result, bail, ensure};
use serde_json::json;
use std::sync::Arc;

#[derive(Clone, Copy)]
pub(crate) struct Limits {
    pub warmup: f64,
    pub end: f64,
    pub max_step: f64,
    pub max_events: usize,
    pub record_segments: bool,
}
fn safe_count(v: &Value) -> Option<u64> {
    v.as_f64()
        .filter(|v| (0.0..=9_007_199_254_740_991.).contains(v) && v.fract() == 0.)
        .map(|n| n as u64)
}
fn set_inventory(workspace: &Value, options: &mut Value) -> Result<()> {
    let (observes_stock, observes_product) = backup::observation_flags(workspace);
    if options["production"]["inventoryMode"] != "finite" && !observes_stock {
        if observes_product && options["production"].is_null() {
            options["production"] = json!({});
        }
        return Ok(());
    }
    let prod = &mut options["production"];
    prod["outputMode"] = json!("settled");
    prod["inventoryMode"] = json!("finite");
    let stock = &mut prod["initialResources"];
    for (key, name) in [
        ("gold", "赤金"),
        ("fragment", "源石碎片"),
        ("orirock", "固源岩"),
        ("device", "装置"),
        ("lmd", "龙门币"),
        ("exp", "全部经验（计算）"),
    ] {
        if let Some(n) = stock.get(key) {
            ensure!(
                safe_count(n).is_some(),
                "{name}初始库存必须为不小于 0 的安全整数"
            );
        } else {
            stock[key] = json!(0);
        }
    }
    Ok(())
}

fn prepare_options(schedule: &mut Value, options: &mut Value) -> Result<Limits> {
    let ws = &schedule["sourceWorkspace"];
    set_inventory(ws, options)?;
    ensure!(
        matches!(
            options["schedulingModel"].as_str(),
            Some("mower-alpha" | "mower-default")
        ),
        "Invalid scheduling model"
    );
    for mode in [
        options["production"].get("runOrderMode"),
        schedule["assumptions"].get("runOrderSimulationMode"),
    ]
    .into_iter()
    .flatten()
    {
        if mode == "natural" {
            bail!("自然跑单已全面禁用，当前仅支持理想跑单");
        }
        ensure!(mode == "ideal", "当前仅支持理想跑单");
    }
    let capacity = if let Some(c) = options["efficiencyResources"].get("droneCapacity") {
        safe_count(c).ok_or_else(|| anyhow::anyhow!("无人机上限须为0或以上的安全整数"))?
    } else {
        safe_count(&ws["droneCapacity"]).or_else(||safe_count(&ws["compatibility"]["unrecognizedFields"]["efficiencyResources"]["droneCapacity"])).unwrap_or(250)
    };
    schedule["sourceWorkspace"]["droneCapacity"] = json!(capacity);
    options["efficiencyResources"]["droneCapacity"] = json!(capacity);
    schedule["assumptions"]["runOrderSimulationMode"] = json!("ideal");
    schedule["assumptions"]["idealRunOrderWakeOnly"] =
        json!(options["fastScreening"] != true && options["experimentalDisableIdealWake"] != true);
    let prod = &options["production"];
    if prod.is_object()
        && (["droneTarget", "droneRoomId", "droneTradingRoomId"]
            .iter()
            .any(|k| prod.get(k).is_some())
            || schedule["assumptions"].get("droneRoom").is_none())
    {
        let target = prod["droneTarget"].as_str().unwrap_or("gold");
        let room = if target == "none" {
            None
        } else {
            prod["droneRoomId"]
                .as_str()
                .or_else(|| {
                    if target == "trading" {
                        prod["droneTradingRoomId"].as_str()
                    } else {
                        None
                    }
                })
                .or_else(|| {
                    schedule["rooms"].as_array()?.iter().find(|r| {
                        if target == "trading" {
                            r["type"] == "trading"
                        } else {
                            r["type"] == "manufacture" && r["product"] == target
                        }
                    })?["roomId"]
                        .as_str()
                })
        };
        schedule["assumptions"]["droneRoom"] = json!(room);
    }
    let number = |key: &str, default: f64| -> Result<f64> {
        let n = if options[key].is_null() {
            default
        } else {
            options[key].as_f64().unwrap_or(f64::NAN)
        };
        ensure!(
            n.is_finite()
                && if key == "warmupHours" {
                    n >= 0.
                } else {
                    n > 0.
                },
            "Invalid {key}"
        );
        Ok(n)
    };
    let sample = number("sampleHours", 336.)?;
    let warmup = number("warmupHours", 0.)?;
    let max_step = number("maxStepHours", 0.25)?;
    let max_events = number("maxEvents", 200000.)?;
    ensure!(
        max_events.fract() == 0.
            && max_events <= 9_007_199_254_740_991.
            && (sample + warmup).is_finite(),
        "Invalid simulation horizon/event limit"
    );
    for (key, kind) in [
        ("consumptionOverrides", "consumption"),
        ("recoveryOverrides", "recovery"),
        ("initialWorkHours", "initialWorkHours"),
        ("atmosphereByRoom", "atmosphere"),
    ] {
        for v in options[key]
            .as_object()
            .into_iter()
            .flat_map(|o| o.values())
        {
            ensure!(
                v.as_f64()
                    .is_some_and(|n| n.is_finite() && (kind == "consumption" || n >= 0.)),
                "Invalid {kind} override"
            );
        }
    }
    ensure!(
        options["warmupModel"].is_null()
            || matches!(
                options["warmupModel"].as_str(),
                Some("continuous" | "hourly")
            ),
        "Invalid warmup model"
    );
    Ok(Limits {
        warmup,
        end: warmup + sample,
        max_step,
        max_events: max_events as usize,
        record_segments: options["recordSegments"] == true,
    })
}

fn world(schedule: Value, options: Value, catalog: Arc<Catalog>) -> Result<World> {
    let mut cfg = compile::runtime_config(&schedule)?;
    cfg["mowerTaskScheduling"]["adjustForRunOrders"] = json!(false);
    cfg["mowerAlpha"] = json!(options["schedulingModel"] == "mower-alpha");
    let singles: Vec<_> = catalog::all()
        .keys()
        .filter(|id| catalog.get(id).is_some_and(dorm::has_single))
        .collect();
    cfg["mowerSingleRecoverySkillNames"] = json!(singles);
    data::normalize_recovery_beds(&mut cfg);
    cfg["availableIdleOperators"] =
        if !catalog.has_inventory() && schedule["assumptions"]["idleOperators"].is_array() {
            schedule["assumptions"]["idleOperators"].clone()
        } else {
            json!(catalog.idle_ids())
        };
    if cfg["fiammetta"]["operatorId"]
        .as_str()
        .is_some_and(|id| !catalog.has(id, "dorm_exchangeAp[000]"))
    {
        cfg.as_object_mut().unwrap().shift_remove("fiammetta");
    }
    if options["fastScreening"] == true {
        cfg["mowerDeviceTiming"] = json!({"roomReturnMicros":0});
        cfg.as_object_mut()
            .unwrap()
            .shift_remove("mowerRunLoopClock");
        cfg["mowerFastZeroDelayUI"] = json!(true);
    }
    World::new(schedule, cfg, options, catalog)
}

pub(crate) fn prepare(input: &Value) -> Result<(Report, Limits, Option<World>)> {
    let (workspace, mut opts, assumptions) = compile::normalize(input)?;
    let mut schedule = compile::compile(&workspace, &assumptions)?;
    let limits = prepare_options(&mut schedule, &mut opts)?;
    let alpha = opts["schedulingModel"] == "mower-alpha";
    let warmup_model = opts["warmupModel"].as_str().unwrap_or("continuous");
    let mut r = Report {
        fields: json!({
           "schemaVersion":1,"engine":"mower-morale-v1","success":false,"elapsedHours":0,"observedHours":0,
           "inputs":{"schedule":schedule,"options":opts},"operators":[],"rooms":[],"events":[],"diagnostics":[],
           "assumptions":{"schedulingModel":opts["schedulingModel"],"sampleHours":opts["sampleHours"].as_f64().unwrap_or(336.),"warmupHours":limits.warmup,"maxStepHours":limits.max_step,
           "warmupModel":warmup_model,"restingThreshold":schedule["assumptions"]["restingThreshold"].as_f64().unwrap_or(0.65),"operationDurationHours":0,
           "dormAtmosphere":"各宿舍默认等级上限；可逐室覆盖",
           "singleRecoveryTarget":"显式目标映射优先，资格不符时不转投他人；自动与已确认目标先检查单回资格，禁止自身和菲亚梅塔，单回技能持有者仅在唯一待恢复候选时合格；有效普通目标保持至失效，重选按最低心情和槽位顺序"}
        }),
        production: None,
        segments: Vec::new(),
    };
    if opts["production"]["inventoryMode"] == "finite" {
        r.diagnostic("FINITE_INVENTORY_MODEL","使用预设初始库存；从预热开始连续扣料、收取和交付，采样时不重置。无外源收入或自动补货；缺料停止相应生产或交付。回收站随机材料未计入物品库存。");
    }
    let issues = schedule["diagnostics"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    r.merge(issues);
    r.diagnostic(
        "MOWER_SCHEDULING_MODEL",
        if alpha {
            "使用 Mower alpha 排班模型：副表分组与嵌套条件、共享绑组和恢复任务"
        } else {
            "使用 Mower 默认兼容换班策略；按六阶段评估副表，保留完整任务保护"
        },
    );
    if issues
        .iter()
        .any(|d| d["severity"] == "error" || d["code"] == "UNKNOWN_OPERATOR")
    {
        return Ok((r, limits, None));
    }
    let catalog = Arc::new(Catalog::new(&opts));
    let admission = catalog.validate(&schedule, &opts);
    if !admission.is_empty() {
        r.merge(&admission);
        return Ok((r, limits, None));
    }
    if schedule["assumptions"]["elitePhase"].as_f64() != Some(2.) {
        r.diagnostic(
            "SKILL_STAGE_UNSUPPORTED",
            "当前动态模拟使用已校对的最高基建技能；较低精英阶段尚未编译",
        );
        return Ok((r, limits, None));
    }
    if schedule["assumptions"]["operationDurationHours"].as_f64() != Some(0.) {
        r.diagnostic(
            "OPERATION_DURATION_UNSUPPORTED",
            "当前模拟仅支持忽略换人操作耗时",
        );
        return Ok((r, limits, None));
    }
    r.fields["receptionClues"] = json!({"completed":0,"progress":0,"exchangeMode":"always-on"});
    r.diagnostic("RECEPTION_CLUE_PRODUCTION_MODEL","线索产量按20小时基准、宿舍等级上限氛围和实际在岗练度计算；产量固定开启交流，仅已解锁且正常工作的交流技能获得额外30%。暖机完成数剔除，未完成进度延续；不计信用或加权收益。");
    if schedule["runOrderPolicies"]
        .as_array()
        .is_some_and(|a| !a.is_empty())
        && opts["production"].is_null()
    {
        r.diagnostic(
            "ORDER_LIFECYCLE_NOT_SIMULATED",
            "保留跑单配置；本报告统计日常班组效率，尚未模拟每单插入干员、收单与资源结算",
        )
    }
    let label = if warmup_model == "hourly" {
        "整小时"
    } else {
        "连续"
    };
    r.diagnostic("TIME_INTEGRATION_MODEL",&format!("使用{label}暖机，最大步长 {} h；复制取整等非线性效率采用区间中点数值积分，可缩小步长检查敏感性",crate::js_number(limits.max_step)));
    r.diagnostic("SINGLE_RECOVERY_TARGET_ASSUMPTION","单回始终排除自身和菲亚梅塔；单回技能持有者仅在唯一待恢复候选时合格，不主动锁单回；后续入住可使其资格失效，确认或显式指定不能绕过资格。普通有效目标保持至回满、离宿或宿管变化，重选按最低心情，同心情按槽位顺序");
    let w = match world(schedule, opts, catalog) {
        Ok(w) => w,
        Err(e) => {
            r.diagnostic("INVALID_RUNTIME", &format!("Error: {e}"));
            return Ok((r, limits, None));
        }
    };
    if w.options["fastScreening"] == true {
        r.diagnostic("FAST_SCREENING_SIMULATION_MODEL","快速粗排模拟模式：保留 Mower 换班、心情、宿舍恢复与技能公式，跳过 0.5 秒返房/1 秒通知/1 微秒外层时钟、纯唤醒跑单及非阈值干员心情分段，用于高速多候选筛选。");
    } else if w.config["mowerDeviceTiming"].is_object() {
        r.diagnostic("MOWER_IO_CLOCK_MODEL","Mower 每房返回 0.5 秒及无临近任务时的通知检查 1 秒已纳入时间线；识别与其他点击耗时按 0 处理。已完成 run 后仍有同刻任务时，外层单调时钟推进 1 微秒；该适配步长不改任务时刻。");
    }
    if alpha {
        r.diagnostic("MOWER_CONTINUOUS_MOOD_MODEL","本地心情及读取值使用连续数值，未复现游戏心情条像素与识别误差。关闭菲亚梅塔防呆时，接近满心情的微小缺额可能产生密集充能；模拟保留该策略，不添加额外冷却。")
    }
    Ok((r, limits, Some(w)))
}
