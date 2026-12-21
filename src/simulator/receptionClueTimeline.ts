import type { AppConfig } from '../domain/types'
import { inventoryOperatorRecords } from '../domain/operatorContext'
import { compileOperatorInventory, fullCatalogIdleInventory, type OperatorInventory } from '../domain/operatorInventory'
import { isSupportOperatorWorking } from '../engine/supportFacilities/conditions'
import { receptionClueEfficiency, RECEPTION_CLUE_BASE_HOURS } from '../engine/supportFacilities/receptionClues'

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
  const midTenure = new Map<string, number>()
  let progress = 0
  let warmupCompleted = 0
  let initialized = false
  const completed = () => Math.floor(progress + 1e-9)

  function advance(config: AppConfig, duration: number): void {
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
        advance(config, untilCap)
        advance(config, duration - untilCap)
        return
      }
    }
    midTenure.clear()
    const half = duration / 2
    for (let i = 0; i < awake.length; i++) {
      const id = awake[i]!
      midTenure.set(id, (tenure.get(id) ?? 0) + half)
    }
    progress += receptionClueEfficiency(config, phases, midTenure) * duration / RECEPTION_CLUE_BASE_HOURS
    for (let i = 0; i < awake.length; i++) {
      const id = awake[i]!
      tenure.set(id, (tenure.get(id) ?? 0) + duration)
    }
  }

  return {
    observe(config: AppConfig, start: number, end: number, workHours?: ReadonlyMap<string, number>): void {
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start)
        throw new Error('Invalid reception clue observation interval')
      const receptionIds = config.facilityOperatorIds.reception
      if (!config.facilities.reception || receptionIds.length === 0) {
        if (tenure.size > 0) tenure.clear()
        if (positions.size > 0) { positions.clear(); lastReceptionIds = [] }
        if (!initialized && end > start) initialized = true
        if (start < warmupHours) warmupCompleted = completed()
        return
      }
      // The same inventory supplies promotion and unlocked skills, including external providers.
      const current = config.operatorRecords === operatorRecords ? config : { ...config, operatorRecords }
      let samePositions = receptionIds.length === lastReceptionIds.length
      if (samePositions) {
        for (let i = 0; i < receptionIds.length; i++) {
          if (receptionIds[i] !== lastReceptionIds[i]) { samePositions = false; break }
        }
      }
      if (!samePositions) {
        const currentPositions = new Map<string, number>()
        for (let i = 0; i < receptionIds.length; i++) currentPositions.set(receptionIds[i]!, i)
        for (const id of tenure.keys())
          if (!currentPositions.has(id) || positions.get(id) !== currentPositions.get(id)) tenure.delete(id)
        positions = currentPositions
        lastReceptionIds = receptionIds.slice()
      }
      if (!initialized && end > start) {
        initialized = true
        if (start === 0)
          for (let i = 0; i < receptionIds.length; i++) {
            const id = receptionIds[i]!
            if (isSupportOperatorWorking(current, id)) tenure.set(id, initialWorkHours[id] ?? 0)
          }
      }
      // Confirmed work sessions also catch leave-and-return moves between observations.
      if (workHours) for (const id of positions.keys()) tenure.set(id, workHours.get(id) ?? 0)
      if (start < warmupHours) {
        advance(current, Math.min(end, warmupHours) - start)
        warmupCompleted = completed()
      }
      advance(current, end - Math.max(start, warmupHours))
    },
    report(): ReceptionClueReport {
      return { completed: completed() - warmupCompleted, progress: Math.max(0, progress - completed()), exchangeMode: 'always-on' }
    },
  }
}
