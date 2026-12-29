use crate::{
    EPS, Host, Report, Value, World,
    clock::{self, Clock},
    mower::{backup::Backup, runtime::Scheduler},
    projection,
    report::{Deferrals, Timeline},
    request::{self, Limits},
    stats::Stats,
};
use anyhow::Result;
use serde_json::json;

struct Simulation {
    world: World,
    host: Host,
    roster: Scheduler,
    report: Report,
    stats: Stats,
    deferrals: Deferrals,
    timeline: Timeline,
    limits: Limits,
    clock: Clock,
    independent: bool,
    failed: bool,
}

/// A snapshot of the integration clock, in hours including warmup.
/// Consumers may coalesce these values, but never drive the scheduler with them.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub phase: &'static str,
    pub elapsed_hours: f64,
    pub warmup_hours: f64,
    pub total_hours: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<Value>,
}

impl Progress {
    fn at(hours: f64, limits: Limits, activity: Option<Value>) -> Self {
        Self {
            phase: if hours < limits.warmup {
                "warmup"
            } else {
                "sampling"
            },
            elapsed_hours: hours,
            warmup_hours: limits.warmup,
            total_hours: limits.end,
            activity,
        }
    }
}

/// Simulate one request from its original workspace or Mower document. A
/// rejected request is an error; a truncated run has a report with success=false.
pub fn simulate(input: &Value) -> Result<Report> {
    simulate_inner(input, None)
}

/// Run the same simulation with progress for an interactive caller.
pub fn simulate_with_progress(input: &Value, progress: &mut dyn FnMut(Progress)) -> Result<Report> {
    simulate_inner(input, Some(progress))
}

fn simulate_inner(input: &Value, progress: Option<&mut dyn FnMut(Progress)>) -> Result<Report> {
    let (mut report, limits, world) = request::prepare(input)?;
    let Some(mut w) = world else {
        return Ok(report);
    };
    let backup = match Backup::new(&mut w) {
        Ok(b) => b,
        Err(e) => {
            report.diagnostic("INVALID_RUNTIME", &format!("Error: {e}"));
            return Ok(report);
        }
    };
    report.merge(&std::mem::take(&mut w.diagnostics));
    let stats = Stats::new(&w);
    let mut host = Host::new(&mut w, backup)?;
    let independent = host.production.is_some() && !host.backup.observed;
    // Facility clocks and running orders exist before the first scheduler read.
    host.settle_facilities(&mut w)?;
    report.merge(&host.diagnostics);
    report.merge(&std::mem::take(&mut w.diagnostics));
    if host.production.is_some() && w.config["mowerSourcePlan"].is_object() {
        report.diagnostic("MOWER_CLUE_OBSERVATION_MODEL","调度观察中的线索交流固定关闭，Party Time 为空，不执行线索待办及交流任务；独立线索产量按固定开启交流计算。");
        report.diagnostic("MOWER_ORDER_OBSERVATION_MODEL","理想跑单在新单开始时锁定佩佩/可露希尔模式，在普通订单完成时转换但书/龙舌兰收益；保留 Mower 订单读取、任务排序与唤醒，不执行临时换人；常规换班、收取及无人机任务仍按 Mower 时间线执行。");
    }
    let roster = Scheduler::new_internal(&mut w, &mut host)?;
    host.invalidate();
    let mut sim = Simulation {
        world: w,
        host,
        roster,
        report,
        stats,
        deferrals: Deferrals::default(),
        timeline: Timeline::default(),
        limits,
        clock: Clock::default(),
        independent,
        failed: false,
    };
    sim.settle()?;
    if sim.failed {
        return Ok(sim.report);
    }
    sim.run(progress)?;
    Ok(sim.finish())
}

impl Simulation {
    fn settle(&mut self) -> Result<()> {
        self.clock.interrupt();
        let w = &mut self.world;
        // Keep the latest deferral visible to progress snapshots until the
        // next settle. Deferrals owns the final deduplicated diagnostics.
        w.diagnostics.retain(|d| d["code"] != "group-blocked");
        let first = w.events.len();
        let physical = self.roster.physical_revision;
        let config = w.config_revision;
        let version = self
            .host
            .production
            .as_ref()
            .map(|p| p.native_mutation_version());
        if let Err(e) = self.roster.settle_internal(w, &mut self.host) {
            self.report
                .diagnostic("BACKUP_EXECUTION_FAILED", &e.to_string());
            self.failed = true;
            return Ok(());
        }
        self.deferrals.observe(w, first);
        let physical_change =
            self.roster.physical_revision != physical || w.config_revision != config;
        if physical_change || first != w.events.len() {
            self.host.refresh_sessions(w, first);
        }
        if physical_change
            || self.host.needs_frame()
            || self
                .host
                .production
                .as_ref()
                .map(|p| p.native_mutation_version())
                != version
        {
            self.host.settle_facilities(w)?;
        }
        Ok(())
    }
    fn next_action(&mut self) -> Result<f64> {
        self.roster
            .next_action_internal(&mut self.world, &mut self.host)
    }
    fn run(&mut self, mut progress: Option<&mut dyn FnMut(Progress)>) -> Result<()> {
        let limits = self.limits;
        let mut steps: usize = 0;
        let mut monitor = crate::activity::Monitor::default();
        #[cfg(not(target_arch = "wasm32"))]
        let started = progress.as_ref().map(|_| std::time::Instant::now());
        while self.world.time < limits.end && !self.failed {
            if steps >= limits.max_events {
                self.report.diagnostic(
                    "SIMULATION_EVENT_LIMIT",
                    &format!("达到 {} 个积分区间，结果未完成", limits.max_events),
                );
                break;
            }
            if let Some(send) = &mut progress
                && steps.is_multiple_of(8)
            {
                #[cfg(not(target_arch = "wasm32"))]
                let wall = started.unwrap().elapsed().as_secs_f64() * 1000.;
                #[cfg(target_arch = "wasm32")]
                let wall = crate::wasm::wall_ms();
                let activity = monitor.capture(wall, &self.world, &self.host, &self.roster, steps);
                send(Progress::at(self.world.time, limits, activity));
            }
            steps += 1;
            let mut action = match self.clock.delay(self.world.time) {
                Some(dt) => dt,
                None => self.next_action()?,
            };
            if action <= 0. {
                self.settle()?;
                if self.failed {
                    break;
                }
                action = self.next_action()?;
                if action <= 0. {
                    self.report.diagnostic(
                        "SIMULATION_SAME_TIME_ACTION",
                        "同刻调度未能稳定，结果未完成",
                    );
                    break;
                }
            }
            let w = &mut self.world;
            let h = &mut self.host;
            let roster_dt = if let Some(dt) = self.clock.remaining(w.time) {
                h.rates(w);
                dt
            } else {
                let dt = h.cap_morale(w, clock::cap(w, limits, action));
                h.sessions.cap(w.time, dt)
            };
            let dt = h.cap_production(w, roster_dt)?;
            if self.independent && dt < roster_dt {
                self.clock.split(w, &h.motion.moving, roster_dt, action);
            }
            if !dt.is_finite() || dt <= 0. || w.time + dt == w.time {
                self.report
                    .diagnostic("SIMULATION_STALLED", "无法确定下一个正长度区间");
                break;
            }
            let mid = h
                .varying(w)
                .then(|| projection::at_offset(w, &h.zero, &h.motion.slopes, dt / 2.));
            let frame = mid.as_ref().unwrap_or(&h.zero);
            self.stats.advance_placed(
                w,
                frame,
                dt,
                &h.motion.slopes,
                self.roster.physical_revision,
                &h.placement,
            )?;
            if limits.record_segments && w.time >= limits.warmup - EPS {
                self.timeline.record(
                    w,
                    frame,
                    dt,
                    self.roster.physical_revision,
                    &h.placement,
                    &self.stats,
                );
            }
            if let Some(ref mut prod) = h.production {
                prod.advance(w, dt, frame)?;
            }
            h.advanced(w, &mut self.clock, dt);
            h.settle_facilities(w)?;
            if !self.clock.can_skip_wake(w.time) {
                let delay = self.next_action()?;
                if delay == 0. {
                    self.settle()?;
                } else {
                    self.clock.remember(delay);
                }
            }
        }
        if let Some(send) = progress {
            send(Progress::at(self.world.time, limits, None));
        }
        Ok(())
    }
    fn finish(mut self) -> Report {
        let w = &mut self.world;
        let r = &mut self.report;
        r.merge(&self.host.diagnostics);
        for task in &self.roster.queue.tasks {
            if let Some(failure) = &task.execution_failure
                && !task.coordination_dependency_wait
            {
                let rooms = task
                    .plan
                    .keys()
                    .map(String::as_str)
                    .collect::<Vec<_>>()
                    .join("、");
                r.diagnostic("MOWER_PENDING_TASK_FAILURE",&format!("统计结束仍有未恢复的{}任务（{}）：{}；保留原任务和时间，本次收益演算未完整完成",task.kind.display_value(),rooms,failure.reason));
                self.failed = true;
            }
        }
        r.fields["elapsedHours"] = json!(w.time);
        let success = !self.failed && (w.time - self.limits.end).abs() < EPS;
        r.fields["success"] = json!(success);
        self.stats.finish(w, &mut r.fields);
        if let Some(prod) = self.host.production {
            let mut production = prod.finish_report();
            if !success {
                production.mark_incomplete();
            }
            r.production = Some(production);
        }
        w.events
            .retain(|event| event["time"].as_f64().unwrap_or_default() >= self.limits.warmup - EPS);
        r.fields["events"] = Value::Array(std::mem::take(&mut w.events));
        w.diagnostics.retain(|d| d["code"] != "group-blocked");
        r.merge(&w.diagnostics);
        self.deferrals.finish(r);
        self.timeline.finish(r);
        self.report
    }
}
