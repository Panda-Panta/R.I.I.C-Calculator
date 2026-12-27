import { inventoryOperatorRecords } from '../domain/operatorContext'
import { compileOperatorInventory, type OwnedOperatorInput } from '../domain/operatorInventory'
import type { OperatorRecord } from '../domain/operators'
import type { AppConfig, CalculationReport, SummaryOutput } from '../domain/types'
import { createDefaultConfig } from '../domain/defaults'
import { calculate } from '../engine/calculate'
import type { SimulationAssumptions } from '../scheduler/types'
import { compileMainPlanToAppConfig } from './adapter'
import type { RosterWorkspace } from '../domain/roster'
import { validateRosterWorkspace, type ValidationResult } from './validate'
import { runScheduleSimulationBridge } from './scheduleSimulationBridge'
import { scoreProduction, type CompletedProduction } from '../domain/productionScore'
import { virtualGoldEquivalent } from '../rules/orderValue'
import { normalizeProductionWeights } from '../domain/productionWeights'
import { receptionClueMetrics } from './mowerReportMetrics'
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
const INVENTORY_RECORDS_LRU_MAX = 8
const LEGACY_REPORT_LRU_MAX = 32

const inventoryRecordsLru = new Map<string, Record<string, OperatorRecord>>()
const legacyReportLru = new Map<string, CalculationReport>()

function inventoryEntriesKey(entries: readonly OwnedOperatorInput[]): string | null {
  if (!Array.isArray(entries)) return null
  const len = entries.length
  let key = `${len}`
  for (let i = 0; i < len; i++) {
    const e = entries[i]
    if (!e || typeof e.operator !== 'string' || typeof e.elitePhase !== 'number' || typeof e.level !== 'number') {
      return null
    }
    key += `|${e.operator.length}:${e.operator}:${e.elitePhase}:${e.level}`
  }
  return key
}

function cachedCalculationInventoryRecords(
  entries: readonly OwnedOperatorInput[],
): { records: Record<string, OperatorRecord>; key: string | null } {
  const key = inventoryEntriesKey(entries)
  if (key === null) {
    return { records: inventoryOperatorRecords(compileOperatorInventory(entries)), key: null }
  }
  const hit = inventoryRecordsLru.get(key)
  if (hit !== undefined) {
    inventoryRecordsLru.delete(key)
    inventoryRecordsLru.set(key, hit)
    return { records: hit, key }
  }
  const records = inventoryOperatorRecords(compileOperatorInventory(entries))
  if (inventoryRecordsLru.size >= INVENTORY_RECORDS_LRU_MAX) {
    const oldest = inventoryRecordsLru.keys().next().value
    if (oldest !== undefined) inventoryRecordsLru.delete(oldest)
  }
  inventoryRecordsLru.set(key, records)
  return { records, key }
}

function cloneLegacyReportForBridge(
  legacyReport: CalculationReport,
  summary: SummaryOutput,
  drones: number,
  validationMessages: string[],
): CalculationReport {
  const srcManu = legacyReport.manufacture
  const manufacture = new Array(srcManu.length)
  for (let i = 0; i < srcManu.length; i++) {
    const m = srcManu[i]!
    manufacture[i] = {
      ...m,
      operatorNames: [...m.operatorNames],
      buffDetails: [...m.buffDetails],
      unquantifiedSkills: [...m.unquantifiedSkills],
    }
  }
  const srcTrade = legacyReport.trading
  const trading = new Array(srcTrade.length)
  for (let i = 0; i < srcTrade.length; i++) {
    const t = srcTrade[i]!
    trading[i] = {
      ...t,
      operatorNames: [...t.operatorNames],
      buffDetails: [...t.buffDetails],
      unquantifiedSkills: [...t.unquantifiedSkills],
    }
  }
  const srcMorale = legacyReport.morale
  const morale = new Array(srcMorale.length)
  for (let i = 0; i < srcMorale.length; i++) {
    const m = srcMorale[i]!
    morale[i] = { ...m, details: [...m.details] }
  }
  const roomShiftDetails: Record<string, string[]> = {}
  const srcDetails = legacyReport.roomShiftDetails
  for (const roomKey in srcDetails) {
    roomShiftDetails[roomKey] = [...srcDetails[roomKey]!]
  }
  return {
    ...legacyReport,
    power: { ...legacyReport.power },
    ...(legacyReport.efficiencyNotes !== undefined ? { efficiencyNotes: [...legacyReport.efficiencyNotes] } : {}),
    manufacture,
    trading,
    morale,
    roomShiftDetails,
    summary,
    drones,
    validationMessages,
  }
}

export function simulationReportToCalculationReport(
  workspace: RosterWorkspace,
  simReport: ScheduleSimulationReport,
  baseConfig: AppConfig = DEFAULT_BRIDGE_BASE_CONFIG,
): CalculationReport {
  const production = simReport.production
  if (!production?.success || !simReport.success || simReport.observedHours <= 0) {
    throw new Error('模拟未完成，无法评分')
  }

  const days = simReport.observedHours / 24
  const potential = production.assumptions.outputMode === 'potential'
  const outflows = production.sample.outflows
  const inflows = production.sample.inflows

  // Single pass over production events for virtualGold, orundumReward, and ordersGoldCost.
  const orderEventType = potential ? 'order-completed' : 'order-collected'
  const warmupHours = simReport.assumptions.warmupHours
  const elapsedHours = simReport.elapsedHours
  const events = production.events ?? []
  let virtualGoldSum = 0
  let orundumSum = 0
  let ordersGoldCostSum = 0
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if (e.type === orderEventType && e.time > warmupHours && e.time <= elapsedHours && e.order) {
      const order = e.order
      virtualGoldSum += virtualGoldEquivalent(order)
      orundumSum += order.orundumReward ?? 0
      ordersGoldCostSum += order.goldCost
    }
  }

  let output: CompletedProduction
  if (!potential) {
    output = {
      exp: inflows.exp ?? 0,
      gold: inflows.gold ?? 0,
      orderLmd: inflows.lmd ?? 0,
      fragments: inflows.fragment ?? 0,
      orundum: inflows.orundum ?? 0,
      virtualGold: virtualGoldSum,
    }
  } else {
    let fragmentsSum = 0
    const manu = production.manufacturing
    for (let i = 0; i < manu.length; i++) {
      const r = manu[i]!
      fragmentsSum += r.sampleCompletedByProduct?.fragment ?? (r.sampleCompletedByProduct ? 0 : r.product === 'fragment' ? r.sampleCompletedItems : 0)
    }
    output = {
      ...production.sample.completed,
      virtualGold: virtualGoldSum,
      fragments: fragmentsSum,
      orundum: orundumSum,
    }
  }

  const exp = output.exp / days
  const goldCount = output.gold / days
  const goldValue = goldCount * 500
  const orderLmd = output.orderLmd / days

  const ordersGoldCost = ordersGoldCostSum / days
  const goldConsumed = potential && !(outflows?.gold ?? 0) ? ordersGoldCost : (outflows?.gold ?? 0) / days
  const netGoldCount = goldCount - goldConsumed

  // A report equivalent, not a physical gold inflow. Closure and Pepe also have premiums.
  const virtualGoldCount = (output.virtualGold ?? 0) / days
  const virtualGoldValue = virtualGoldCount * 500

  const scoreBreakdown = scoreProduction(output, simReport.observedHours, simReport.inputs.options.productionWeights)
  const totalScore82 = scoreBreakdown.total
  const totalEquivalentLmd = orderLmd + exp + (netGoldCount + virtualGoldCount) * 500

  const fragments = (output.fragments ?? 0) / days
  const orundum = (output.orundum ?? 0) / days
  const drones = (inflows?.drone ?? 0) / days
  const clues = receptionClueMetrics(simReport)

  const compiledConfig = compileMainPlanToAppConfig(workspace.mainPlan, workspace, baseConfig)
  compiledConfig.productionWeights = normalizeProductionWeights(simReport.inputs.options.productionWeights)
  if (simReport.inputs.options.jayeElite0 || baseConfig.jayeElite0) compiledConfig.jayeElite0 = true

  let recordsKey: string | null = null
  let resolvedRecords: Record<string, OperatorRecord> | undefined = compiledConfig.operatorRecords
  if (simReport.inputs.options.operatorInventory) {
    const resolved = cachedCalculationInventoryRecords(simReport.inputs.options.operatorInventory)
    resolvedRecords = resolved.records
    recordsKey = resolved.key
  } else if (compiledConfig.operatorRecords === undefined) {
    recordsKey = '__none__'
  }

  let legacyReport: CalculationReport
  if (recordsKey !== null) {
    compiledConfig.operatorRecords = undefined
    const cacheKey = `${recordsKey}\x1e${JSON.stringify(compiledConfig)}`
    const hit = legacyReportLru.get(cacheKey)
    if (hit !== undefined) {
      legacyReportLru.delete(cacheKey)
      legacyReportLru.set(cacheKey, hit)
      legacyReport = hit
    } else {
      compiledConfig.operatorRecords = resolvedRecords
      legacyReport = calculate(compiledConfig)
      if (legacyReportLru.size >= LEGACY_REPORT_LRU_MAX) {
        const oldest = legacyReportLru.keys().next().value
        if (oldest !== undefined) legacyReportLru.delete(oldest)
      }
      legacyReportLru.set(cacheKey, legacyReport)
    }
  } else {
    compiledConfig.operatorRecords = resolvedRecords
    legacyReport = calculate(compiledConfig)
  }

  const summary: SummaryOutput = {
    exp,
    goldCount,
    goldValue,
    virtualGoldCount,
    virtualGoldValue,
    orderLmd,
    fragments,
    orundum,
    goldConsumed,
    fragmentsConsumed: potential ? 0 : (outflows?.fragment ?? 0) / days,
    netGoldCount,
    netGoldValue: netGoldCount * 500,
    totalScore82,
    scoreBreakdown,
    totalEquivalentLmd,
    ...(clues ? { clueCount: clues.clueCount, clueTotal: clues.clueTotal } : {}),
  }

  return cloneLegacyReportForBridge(
    legacyReport,
    summary,
    drones,
    simReport.diagnostics.map(d => d.message),
  )
}

/**
 * Pure calculation bridge helper:
 * Supports 'legacy' (default) and 'simulation' engines.
 */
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

  // Deep clone to strip any Vue reactive proxies before simulation / structuredClone
  const cleanWorkspace: RosterWorkspace = JSON.parse(JSON.stringify(workspace))
  cleanWorkspace.productionWeights ??= options.baseConfig?.productionWeights

  if (engine === 'simulation') {
    const simBridge = runScheduleSimulationBridge(
      cleanWorkspace,
      options.simulationOptions ? {
        ...options.simulationOptions,
        jayeElite0: options.jayeElite0 ?? options.simulationOptions.jayeElite0 ?? options.baseConfig?.jayeElite0,
        production: options.simulationOptions.production ?? { outputMode: 'potential', runOrderMode: 'ideal', droneTarget: 'gold' },
        recordSegments: options.simulationOptions.recordSegments ?? true,
      } : {
        warmupHours: 72,
        sampleHours: 168,
        warmupModel: 'hourly',
        recordSegments: true,
        jayeElite0: options.jayeElite0 ?? options.baseConfig?.jayeElite0,
        production: {
          outputMode: 'potential',
          runOrderMode: 'ideal',
          droneTarget: 'gold',
        },
      },
      options.simulationAssumptions ?? {},
      onProgress,
      timeline,
    )

    if (simBridge.report?.success && simBridge.report.production?.success) {
      const report = simulationReportToCalculationReport(
        cleanWorkspace,
        simBridge.report,
        options.baseConfig ?? DEFAULT_BRIDGE_BASE_CONFIG,
      )
      return {
        success: true,
        report,
        simulationReport: simBridge.report,
        validation,
        engine: 'simulation',
      }
    }

    return {
      success: false,
      report: null,
      validation,
      engine: 'simulation',
      simulationReport: simBridge.report,
      error: simBridge.error ?? ('动态模拟未完成：' + (simBridge.report?.diagnostics.map(d => d.message).join('；') || '未取得完整生产报告')),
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
