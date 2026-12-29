import type { SimulationAssumptions } from '../scheduler/types'
import type { ScheduleSimulationOptions, ScheduleSimulationReport, ScheduleSimulationProgress } from '../simulator/scheduleSimulation'
import type { SegmentTimelineIndex } from '../simulator/segmentTimelineIndex'
import type { RosterWorkspace } from '../domain/roster'
import { validateRosterWorkspace } from './validate'
import { runRustSimulation } from './rustSimulation'
import { WorkerSegmentRecorder } from './workerSegmentRecorder'

export function runScheduleSimulationBridge(
  workspace: RosterWorkspace,
  options: ScheduleSimulationOptions = {},
  assumptions: Partial<SimulationAssumptions> = {},
  onProgress?: (progress: ScheduleSimulationProgress) => void,
  timeline?: SegmentTimelineIndex,
): { report: ScheduleSimulationReport | null; error?: string } {
  const validation = validateRosterWorkspace(workspace)
  if (!validation.isValid) {
    return { report: null, error: '排班存在阻断错误：' + validation.criticalErrors.map(d => d.message).join('；') }
  }
  try {
    const recorder = timeline?.recorder instanceof WorkerSegmentRecorder ? timeline.recorder : undefined
    return { report: runRustSimulation({ workspace, options, assumptions }, onProgress, recorder, timeline) }
  } catch (error) {
    return { report: null, error: error instanceof Error ? error.message : String(error) }
  }
}
