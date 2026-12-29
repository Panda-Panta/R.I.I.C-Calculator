// Frozen TypeScript oracle. Do not import from the application.
import { compileRosterSchedule } from '../../src/scheduler/compileRosterSchedule'
import type { SimulationAssumptions } from '../../src/scheduler/types'
import { simulateSchedule, type ScheduleSimulationOptions, type ScheduleSimulationReport, type ScheduleSimulationProgress } from '../../src/simulator/scheduleSimulation'
import type { SegmentTimelineIndex } from '../../src/simulator/segmentTimelineIndex'
import type { RosterWorkspace } from '../../src/domain/roster'
import { validateRosterWorkspace } from '../../src/workbench/validate'
import { normalizeProductionWeights } from '../../src/domain/productionWeights'

const hasOwn = Object.prototype.hasOwnProperty

function cloneJsonSafeValue<T>(value: T): T {
  if (value === null || value === undefined) return value
  const t = typeof value
  if (t === 'string' || t === 'boolean') return value
  if (t === 'number') return (Number.isFinite(value) ? value : null) as unknown as T
  if (t !== 'object') return undefined as unknown as T
  const maybeToJson = (value as { toJSON?: unknown }).toJSON
  if (typeof maybeToJson === 'function') {
    return cloneJsonSafeValue((maybeToJson as () => unknown).call(value)) as T
  }
  if (Array.isArray(value)) {
    const len = value.length
    const out = new Array(len)
    for (let i = 0; i < len; i++) {
      const item = value[i]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        out[i] = null
      } else {
        out[i] = cloneJsonSafeValue(item)
      }
    }
    return out as unknown as T
  }
  const out: Record<string, unknown> = {}
  const rec = value as Record<string, unknown>
  for (const key in rec) {
    if (!hasOwn.call(rec, key)) continue
    const v = rec[key]
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue
    out[key] = cloneJsonSafeValue(v)
  }
  return out as T
}

export function runScheduleSimulationBridge(
  workspace: RosterWorkspace,
  options: ScheduleSimulationOptions = {},
  assumptions: Partial<SimulationAssumptions> = {},
  onProgress?: (progress: ScheduleSimulationProgress) => void,
  timeline?: SegmentTimelineIndex,
): { report: ScheduleSimulationReport | null; error?: string } {
  const cleanWorkspace: RosterWorkspace = cloneJsonSafeValue(workspace)
  const cleanOptions: ScheduleSimulationOptions = { schedulingModel: 'mower-alpha', ...cloneJsonSafeValue(options) }
  const cleanAssumptions: Partial<SimulationAssumptions> = cloneJsonSafeValue(assumptions)

  const validation = validateRosterWorkspace(cleanWorkspace)
  if (!validation.isValid) {
    return {
      report: null,
      error: `排班存在阻断错误：${validation.criticalErrors.map(d => d.message).join('；')}`,
    }
  }

  try {
    cleanOptions.productionWeights = normalizeProductionWeights(options.productionWeights ?? workspace.productionWeights)
    const report = simulateSchedule(compileRosterSchedule(cleanWorkspace, cleanAssumptions), cleanOptions, onProgress, undefined, timeline)
    return { report }
  } catch (error) {
    return {
      report: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
