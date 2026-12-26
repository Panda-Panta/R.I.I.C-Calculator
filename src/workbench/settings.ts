import { normalizeProductionWeights, type ProductionWeights } from '../domain/productionWeights'
import type { SimulationInventory } from '../domain/simulationInventory'

export interface SimulationSettings {
  initialInventory?: SimulationInventory
  sampleDays: number
  warmupDays: number
  step: number
  seed: number
  droneTarget: 'gold' | 'exp' | 'trading' | 'none'
  droneTradingRoomId?: string
  droneRoomId?: string
  useOperatorInventory?: boolean
  jayeElite0?: boolean
  fiammettaFool?: boolean
  fiammettaThreshold?: number
  restingThreshold?: number
  rescueThreshold?: number
  freeRoom?: boolean
  productionWeights?: ProductionWeights
}

export interface CalculationConfig {
  initialInventory?: SimulationInventory
  productionWeights?: ProductionWeights
  droneTarget: 'gold' | 'exp' | 'trading' | 'none'
  droneTradingRoomId: string
  droneRoomId?: string
  useOperatorInventory?: boolean
  jayeElite0?: boolean
}

export interface SmartRosterConfig {
  productionWeights?: ProductionWeights
  trials: number
  maxStaticEvals: number
  simulationTopK: number
  simulationSampleHours: number
  simulationWarmupHours: number
  enableDeepSearch: boolean
  /** Explicit opt-in for accelerated screening simulation; absent legacy preferences keep exact clock simulation. */
  fastScreening?: boolean
  /** Missing legacy preferences leave conditional backup generation disabled. */
  enableBackupGeneration?: boolean
  /** Explicit opt-ins; absent legacy preferences keep the fast generation path. */
  enableMainOptimization?: boolean
  allowFreeCombinations?: boolean
  optimizationMaxSimulations?: number
  optimizationTimeBudgetMs?: number
  /** High-quality comparison has independent budgets and always uses exact clocks. */
  enableHighQualitySearch?: boolean
  enableNeuralRanking?: boolean
  highQualityMaxSimulations?: number
  highQualityTimeBudgetMs?: number
  droneTarget: 'gold' | 'exp' | 'trading' | 'none'
  droneRoomId?: string
  seed: number
}

type SmartRosterOptimizationConfig = Pick<SmartRosterConfig,
  'enableMainOptimization' | 'allowFreeCombinations' | 'optimizationMaxSimulations' | 'optimizationTimeBudgetMs' |
  'enableHighQualitySearch' | 'enableNeuralRanking' | 'highQualityMaxSimulations' | 'highQualityTimeBudgetMs'>
type SmartRosterComparisonConfig = SmartRosterOptimizationConfig & Pick<SmartRosterConfig,
  'enableDeepSearch' | 'fastScreening' | 'enableBackupGeneration'>

export const SMART_ROSTER_OPTIMIZATION_DEFAULTS: Required<SmartRosterOptimizationConfig> = {
  enableMainOptimization: false,
  allowFreeCombinations: false,
  optimizationMaxSimulations: 3,
  optimizationTimeBudgetMs: 30000,
  enableHighQualitySearch: false,
  enableNeuralRanking: false,
  highQualityMaxSimulations: 24,
  highQualityTimeBudgetMs: 180000,
}

export function getSmartRosterComparisonSimulationLimit(config: Pick<SmartRosterConfig, 'enableBackupGeneration'> = {}): number {
  return config.enableBackupGeneration === true ? 4 : 8
}

/** Share persisted-preference and request bounds without rewriting existing storage. */
export function normalizeSmartRosterOptimizationOptions(config: SmartRosterOptimizationConfig = {}): Required<SmartRosterOptimizationConfig> {
  function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
    if (value === undefined || value === null || value === '') return fallback
    const parsed = Number(value)
    return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.floor(parsed))) : fallback
  }
  return {
    enableMainOptimization: config.enableMainOptimization === true,
    allowFreeCombinations: config.allowFreeCombinations === true,
    optimizationMaxSimulations: boundedInteger(config.optimizationMaxSimulations, SMART_ROSTER_OPTIMIZATION_DEFAULTS.optimizationMaxSimulations, 1, getSmartRosterComparisonSimulationLimit()),
    optimizationTimeBudgetMs: boundedInteger(config.optimizationTimeBudgetMs, SMART_ROSTER_OPTIMIZATION_DEFAULTS.optimizationTimeBudgetMs, 1000, 300000),
    enableHighQualitySearch: config.enableHighQualitySearch === true,
    enableNeuralRanking: config.enableNeuralRanking === true,
    highQualityMaxSimulations: boundedInteger(config.highQualityMaxSimulations, SMART_ROSTER_OPTIMIZATION_DEFAULTS.highQualityMaxSimulations, 1, 96),
    highQualityTimeBudgetMs: boundedInteger(config.highQualityTimeBudgetMs, SMART_ROSTER_OPTIMIZATION_DEFAULTS.highQualityTimeBudgetMs, 1000, 1800000),
  }
}

/** Apply the selected comparison mode only when assembling a confirmed request. */
export function normalizeSmartRosterComparisonOptions(config: Partial<SmartRosterComparisonConfig> = {}): SmartRosterComparisonConfig {
  const options = normalizeSmartRosterOptimizationOptions(config)
  const shared = {
    enableBackupGeneration: config.enableBackupGeneration === true,
    allowFreeCombinations: options.allowFreeCombinations,
  }
  if (options.enableHighQualitySearch) {
    return {
      ...shared,
      enableDeepSearch: false,
      enableMainOptimization: false,
      enableHighQualitySearch: true,
      enableNeuralRanking: options.enableNeuralRanking,
      highQualityMaxSimulations: options.highQualityMaxSimulations,
      highQualityTimeBudgetMs: options.highQualityTimeBudgetMs,
    }
  }
  return {
    ...shared,
    enableDeepSearch: config.enableDeepSearch ?? false,
    ...(config.fastScreening === true ? { fastScreening: true } : {}),
    enableMainOptimization: options.enableMainOptimization,
    optimizationMaxSimulations: Math.min(getSmartRosterComparisonSimulationLimit(config), options.optimizationMaxSimulations),
    optimizationTimeBudgetMs: options.optimizationTimeBudgetMs,
  }
}

export function createDefaultSimulationSettings(): SimulationSettings {
  return {
    productionWeights: normalizeProductionWeights(),
    sampleDays: 7,
    warmupDays: 3,
    step: 0.25,
    seed: -1,
    droneTarget: 'gold',
    droneTradingRoomId: '',
    jayeElite0: false,
    fiammettaFool: true,
    fiammettaThreshold: .9,
    restingThreshold: .65,
    rescueThreshold: .75,
    freeRoom: false,
  }
}
