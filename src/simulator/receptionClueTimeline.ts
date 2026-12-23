import type { AppConfig } from '../domain/types'
import { inventoryOperatorRecords } from '../domain/operatorContext'
import { compileOperatorInventory, fullCatalogIdleInventory, type OperatorInventory } from '../domain/operatorInventory'
import type { RiicGlobalContext } from '../engine/globalContext'
import { isSupportOperatorWorking } from '../engine/supportFacilities/conditions'
import { receptionClueEfficiency, RECEPTION_CLUE_BASE_HOURS } from '../engine/supportFacilities/receptionClues'

export interface ReceptionClueCacheHint {
  staticKey: number
  globalContext?: RiicGlobalContext
}

export interface ReceptionClueReport {
  completed: number
  progress: number
  exchangeMode: 'always-on'
}

const maximumInventory = compileOperatorInventory(fullCatalogIdleInventory())

/** Counts production independently of native clue inventory, Party Time and credit rewards. */
export function createReceptionClueTimeline(
  warmupHours: number,
  inventory: OperatorInventory = maximumInventory,
  initialWorkHours: Readonly<Record<string, number>> = {},
) {
  if (!Number.isFinite(warmupHours) || warmupHours < 0) throw new Error('Invalid reception clue warmup')
  if (!inventory.valid) throw new Error(inventory.diagnostics.map(item => item.message).join('；'))
  for (const hours of Object.values(initialWorkHours))
    if (!Number.isFinite(hours) || hours < 0) throw new Error('Invalid initial reception work hours')
  // The simulator accepts idle-only libraries: absent staffed cards retain its catalog fallback.
  const phases = new Map([...maximumInventory.operators, ...inventory.operators]
    .map(operator => [operator.charId, operator.elitePhase]))
  const operatorRecords = inventoryOperatorRecords(inventory)
  const tenure = new Map<string, number>()
  let positions = new Map<string, number>()
  let lastReceptionIds: string[] = []
  let lastHasInes = false
  const midTenure = new Map<string, number>()
  let progress = 0
  let warmupCompleted = 0
  let initialized = false
  let cachedStaticKey = -1
  let cachedAwakeKey = ''
  let cachedEfficiency = 0
  const completed = () => Math.floor(progress + 1e-9)

  function advance(config: AppConfig, duration: number, cacheHint?: ReceptionClueCacheHint): void {
    if (duration <= 0) return
    const receptionIds = config.facilities.reception ? config.facilityOperatorIds.reception : []
    const awake: string[] = []
    let hasInes = false
    for (let i = 0; i < receptionIds.length; i++) {
      const id = receptionIds[i]!
      if (isSupportOperatorWorking(config, id)) {
        awake.push(id)
        if (id === 'char_4087_ines') hasInes = true
      }
    }
    if (tenure.size > 0) {
      for (const id of tenure.keys()) if (!awake.includes(id)) tenure.delete(id)
    }
    // Split the linear Ines ramp at its five-hour cap before midpoint integration.
    if (hasInes) {
      const untilCap = 5 - (tenure.get('char_4087_ines') ?? 0)
      if (untilCap > 1e-9 && untilCap < duration - 1e-9) {
        advance(config, untilCap, cacheHint)
        advance(config, duration - untilCap, cacheHint)
        return
      }
    }
    const canCache = cacheHint !== undefined && (!hasInes || (tenure.get('char_4087_ines') ?? 0) >= 5)
    let efficiency: number
    if (canCache) {
      const awakeKey = awake.length === 0 ? '' : awake.length === 1 ? awake[0]! : awake.join(',')
      if (cacheHint.staticKey === cachedStaticKey && awakeKey === cachedAwakeKey) {
        efficiency = cachedEfficiency
      } else {
        midTenure.clear()
        const half = duration / 2
        for (let i = 0; i < awake.length; i++) {
          const id = awake[i]!
          midTenure.set(id, (tenure.get(id) ?? 0) + half)
        }
        const current = config.operatorRecords === operatorRecords ? config : { ...config, operatorRecords }
        efficiency = receptionClueEfficiency(current, phases, midTenure, cacheHint.globalContext)
        cachedStaticKey = cacheHint.staticKey
        cachedAwakeKey = awakeKey
        cachedEfficiency = efficiency
      }
    } else {
      midTenure.clear()
      const half = duration / 2
      for (let i = 0; i < awake.length; i++) {
        const id = awake[i]!
        midTenure.set(id, (tenure.get(id) ?? 0) + half)
      }
      const current = config.operatorRecords === operatorRecords ? config : { ...config, operatorRecords }
      efficiency = receptionClueEfficiency(current, phases, midTenure, cacheHint?.globalContext)
    }
    progress += efficiency * duration / RECEPTION_CLUE_BASE_HOURS
    for (let i = 0; i < awake.length; i++) {
      const id = awake[i]!
      tenure.set(id, (tenure.get(id) ?? 0) + duration)
    }
  }

  return {
    observe(
      config: AppConfig,
      start: number,
      end: number,
      workHours?: ReadonlyMap<string, number>,
      cacheHint?: ReceptionClueCacheHint,
    ): void {
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start)
        throw new Error('Invalid reception clue observation interval')
      const receptionIds = config.facilityOperatorIds.reception
      if (!config.facilities.reception || receptionIds.length === 0) {
        if (tenure.size > 0) tenure.clear()
        if (positions.size > 0) { positions.clear(); lastReceptionIds = []; lastHasInes = false }
        if (!initialized && end > start) initialized = true
        if (start < warmupHours) warmupCompleted = completed()
        return
      }
      let samePositions = receptionIds.length === lastReceptionIds.length
      if (samePositions) {
        for (let i = 0; i < receptionIds.length; i++) {
          if (receptionIds[i] !== lastReceptionIds[i]) { samePositions = false; break }
        }
      }
      if (
        samePositions &&
        initialized &&
        !lastHasInes &&
        cacheHint !== undefined &&
        cachedStaticKey !== -1 &&
        cacheHint.staticKey === cachedStaticKey
      ) {
        if (start < warmupHours) {
          const warmDur = Math.min(end, warmupHours) - start
          if (warmDur > 0) progress += cachedEfficiency * warmDur / RECEPTION_CLUE_BASE_HOURS
          warmupCompleted = completed()
        }
        const sampleDur = end - Math.max(start, warmupHours)
        if (sampleDur > 0) progress += cachedEfficiency * sampleDur / RECEPTION_CLUE_BASE_HOURS
        return
      }
      if (!samePositions) {
        const currentPositions = new Map<string, number>()
        let hasInes = false
        for (let i = 0; i < receptionIds.length; i++) {
          const id = receptionIds[i]!
          currentPositions.set(id, i)
          if (id === 'char_4087_ines') hasInes = true
        }
        for (const id of tenure.keys())
          if (!currentPositions.has(id) || positions.get(id) !== currentPositions.get(id)) tenure.delete(id)
        positions = currentPositions
        lastReceptionIds = receptionIds.slice()
        lastHasInes = hasInes
      }
      if (!initialized && end > start) {
        initialized = true
        if (start === 0)
          for (let i = 0; i < receptionIds.length; i++) {
            const id = receptionIds[i]!
            if (isSupportOperatorWorking(config, id)) tenure.set(id, initialWorkHours[id] ?? 0)
          }
      }
      // Confirmed work sessions also catch leave-and-return moves between observations.
      if (workHours) for (const id of positions.keys()) tenure.set(id, workHours.get(id) ?? 0)
      if (start < warmupHours) {
        advance(config, Math.min(end, warmupHours) - start, cacheHint)
        warmupCompleted = completed()
      }
      advance(config, end - Math.max(start, warmupHours), cacheHint)
    },
    report(): ReceptionClueReport {
      return { completed: completed() - warmupCompleted, progress: Math.max(0, progress - completed()), exchangeMode: 'always-on' }
    },
  }
}
