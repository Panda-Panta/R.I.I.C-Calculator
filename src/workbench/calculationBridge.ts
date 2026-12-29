import type { AppConfig, CalculationReport } from '../domain/types'
import { createDefaultConfig } from '../domain/defaults'
import { calculate } from '../engine/calculate'
import type { SimulationAssumptions } from '../scheduler/types'
import { compileMainPlanToAppConfig } from './adapter'
import type { RosterWorkspace } from '../domain/roster'
import { validateRosterWorkspace, type ValidationResult } from './validate'
import { runSimulationCalculation } from './simulationCalculation'
export { simulationReportToCalculationReport } from './simulationCalculationReport'
import type { ScheduleSimulationOptions, ScheduleSimulationReport, ScheduleSimulationProgress } from '../simulator/scheduleSimulation'
import type { SegmentTimelineIndex } from '../simulator/segmentTimelineIndex'

export type CalculationEngineKind = 'legacy' | 'simulation'

export interface CalculationDiagnostic {
  code: string
  severity: 'error' | 'warning' | 'info'
  message: string
}

export interface CalculationBridgeOptions {
  engine?: CalculationEngineKind
  baseConfig?: AppConfig
  jayeElite0?: boolean
  simulationOptions?: ScheduleSimulationOptions
  simulationAssumptions?: Partial<SimulationAssumptions>
}

export interface CalculationBridgeResult {
  success: boolean
  report: CalculationReport | null
  simulationReport?: ScheduleSimulationReport | null
  validation: ValidationResult
  engine?: CalculationEngineKind
  diagnostics?: CalculationDiagnostic[]
  error?: string
}

const DEFAULT_BRIDGE_BASE_CONFIG: AppConfig = createDefaultConfig()

/** The legacy API remains available to offline regression fixtures. The
 * application worker imports only the Rust calculation entry point. */
export function runCalculationBridge(
  workspace: RosterWorkspace,
  optionsOrBaseConfig?: CalculationBridgeOptions | AppConfig,
  onProgress?: (progress: ScheduleSimulationProgress) => void,
  timeline?: SegmentTimelineIndex,
): CalculationBridgeResult {
  const options: CalculationBridgeOptions = (optionsOrBaseConfig && 'schemaVersion' in optionsOrBaseConfig)
    ? { baseConfig: optionsOrBaseConfig, engine: 'legacy' }
    : (optionsOrBaseConfig ?? {})

  const engine = options.engine ?? 'legacy'
  if (engine === 'simulation') return runSimulationCalculation(workspace, options, onProgress, timeline)
  const validation = validateRosterWorkspace(workspace)
  if (!validation.isValid) {
    return {
      success: false,
      report: null,
      validation,
      engine,
      error: '排班存在阻断错误，无法进行收益计算',
    }
  }

  const compiledConfig = compileMainPlanToAppConfig(
    workspace.mainPlan,
    workspace,
    options.baseConfig ?? DEFAULT_BRIDGE_BASE_CONFIG,
  )
  if (options.jayeElite0 || options.baseConfig?.jayeElite0) {
    compiledConfig.jayeElite0 = true
  }

  const report = calculate(compiledConfig)
  return {
    success: true,
    report,
    validation,
    engine: 'legacy',
  }
}
