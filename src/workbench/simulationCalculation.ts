import type { RosterWorkspace } from '../domain/roster'
import type { ScheduleSimulationProgress, ScheduleSimulationReport } from '../simulator/scheduleSimulation'
import type { SegmentTimelineIndex } from '../simulator/segmentTimelineIndex'
import type { CalculationBridgeOptions, CalculationBridgeResult } from './calculationBridge'
import { requestDesktopSimulation } from './desktopSimulationClient'
import { decodeDesktopSimulationReport } from './desktopSimulationReport'
import { runRustSimulation } from './rustSimulation'
import { simulationReportToCalculationReport } from './simulationCalculationReport'
import { validateRosterWorkspace, type ValidationResult } from './validate'
import { WorkerSegmentRecorder } from './workerSegmentRecorder'

type Progress = (progress: ScheduleSimulationProgress) => void

function failure(validation: ValidationResult, error: string, simulationReport?: ScheduleSimulationReport): CalculationBridgeResult {
  return { success: false, engine: 'simulation', report: null, simulationReport, validation, error }
}

function complete(
  workspace: RosterWorkspace, options: CalculationBridgeOptions, validation: ValidationResult,
  simulationReport: ScheduleSimulationReport,
): CalculationBridgeResult {
  if (!simulationReport.success || !simulationReport.production?.success) {
    const detail = simulationReport.diagnostics.map(d => d.message).join('；') || '未取得完整生产报告'
    return failure(validation, '动态模拟未完成：' + detail, simulationReport)
  }
  return {
    success: true, engine: 'simulation', validation, simulationReport,
    report: simulationReportToCalculationReport(workspace, simulationReport, options.baseConfig, validation),
  }
}

function request(workspace: RosterWorkspace, options: CalculationBridgeOptions) {
  return { workspace, options: { ...options, engine: 'simulation' } }
}

/** Rust parses the same worker document for native and WebAssembly jobs,
 * including defaults for production, weights, warmup and sampling. */
export function runSimulationCalculation(
  workspace: RosterWorkspace, options: CalculationBridgeOptions,
  onProgress?: Progress, timeline?: SegmentTimelineIndex,
): CalculationBridgeResult {
  const validation = validateRosterWorkspace(workspace)
  if (!validation.isValid) return failure(validation, '排班存在阻断错误，无法进行收益计算')
  const recorder = timeline?.recorder instanceof WorkerSegmentRecorder ? timeline.recorder : undefined
  try {
    const report = runRustSimulation(request(workspace, options), onProgress, recorder, timeline)
    return complete(workspace, options, validation, report)
  } catch (error) {
    return failure(validation, error instanceof Error ? error.message : String(error))
  }
}

export async function runDesktopCalculation(
  job: string, workspace: RosterWorkspace, options: CalculationBridgeOptions,
  onProgress: Progress, recorder: WorkerSegmentRecorder,
): Promise<CalculationBridgeResult> {
  const validation = validateRosterWorkspace(workspace)
  if (!validation.isValid) return failure(validation, '排班存在阻断错误，无法进行收益计算')
  const bytes = await requestDesktopSimulation(job, JSON.stringify(request(workspace, options)), onProgress)
  return complete(workspace, options, validation, decodeDesktopSimulationReport(bytes, recorder))
}
