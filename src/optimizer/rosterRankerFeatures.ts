import type { OperatorInventory } from '../domain/operatorInventory'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import type { RosterWorkspace } from '../domain/roster'
import { currentMoraleRates } from '../engine/morale'
import { projectControlOutputFast } from './controlImpact'
import { productionRoomId } from './productionSingletons'
import { projectRosterConfig, projectBackupShiftConfig } from './rosterProjection'
import { cachedInventoryOperatorRecords } from './staffingQuality'

/** Only pre-simulation observations. Keep the same projection for training and inference. */
function observe(workspace: RosterWorkspace, inventory: OperatorInventory) {
  const main = projectRosterConfig(workspace)
  const relief = projectBackupShiftConfig(workspace)
  main.operatorRecords = relief.operatorRecords = cachedInventoryOperatorRecords(inventory)
  const primary = projectControlOutputFast(main), backup = projectControlOutputFast(relief)
  if (!primary.complete || !backup.complete) throw new Error('缺少完整的主替产出投影')
  const { rates } = currentMoraleRates(main, { includeDetails: false })
  const targets = new Map<string, number>()
  let free = 0, dormLevel = 0, rest = 0, keepers = 0
  const rooms = Object.values(workspace.mainPlan.facilities).filter(room => room.level > 0)
  for (const room of rooms) {
    if (room.type !== 'dormitory') continue
    dormLevel += room.level
    for (const slot of room.slots) {
      if (slot.occupant.kind === 'free') free++
      if (slot.occupant.kind !== 'operator') continue
      const actor = id(slot.occupant.operatorId)
      rest += Math.abs(rates[actor] ?? 0)
      keepers++
      if (actor === id('菲亚梅塔')) slot.replacements.forEach((name, i) => targets.set(id(name), 1 / (i + 1)))
    }
  }

  let load = 0, peak = 0, spread = 0, targetRate = 0, targetGap = 0, priorityGap = 0
  let targetPower = 0, targetOutput = 0, targetTrade = 0, grouped = 0, risk = 0
  for (const room of rooms) {
    if (room.type === 'dormitory') continue
    const key = productionRoomId(room.roomId)
    const gap = (primary.rooms.find(r => r.roomId === key)?.daily.score ?? 0)
      - (backup.rooms.find(r => r.roomId === key)?.daily.score ?? 0)
    let fastest = 0
    for (const slot of room.slots) {
      if (slot.occupant.kind !== 'operator') continue
      const actor = id(slot.occupant.operatorId)
      const rate = Math.max(0, rates[actor] ?? 0)
      fastest = Math.max(fastest, rate)
      load += rate
      if (slot.groupId) grouped++
      const priority = targets.get(actor)
      if (!priority) continue
      targetRate += rate * priority
      targetGap += gap / room.slots.length
      priorityGap += priority * gap / room.slots.length
      if (room.type === 'power') targetPower += priority
      if (room.type === 'manufacture') targetOutput += priority
      if (room.type === 'trading') targetTrade += priority
    }
    peak = Math.max(peak, fastest)
    spread += Math.abs(gap)
    risk += fastest * gap
  }
  return { main: primary.daily.score, backup: backup.daily.score, power: primary.powerBonusPercent, spread, risk,
    load, peak, grouped, free, dormLevel, rest: rest / Math.max(keepers, 1), targetCount: targets.size,
    targetRate, targetGap, priorityGap, targetPower, targetOutput, targetTrade }
}

export const RANKER_FEATURE_VERSION = 1

/** Deltas are relative to the same fast result for the entire search, including its descendants. */
export function createRosterFeatures(anchor: RosterWorkspace, inventory: OperatorInventory) {
  const a = observe(anchor, inventory)
  return (workspace: RosterWorkspace): number[] => {
    const b = workspace === anchor ? a : observe(workspace, inventory)
    const vector = [
      (b.main - a.main) / 2000, (b.backup - a.backup) / 2000, (b.power - a.power) / 20,
      (b.spread - a.spread) / 2000, (b.risk - a.risk) / 2000, b.load - a.load, b.peak - a.peak,
      (b.grouped - a.grouped) / 3, b.free - a.free, b.rest - a.rest,
      (b.targetCount - a.targetCount) / 3, b.targetRate - a.targetRate,
      (b.targetGap - a.targetGap) / 2000, (b.priorityGap - a.priorityGap) / 2000,
      b.targetPower - a.targetPower, b.targetOutput - a.targetOutput, b.targetTrade - a.targetTrade,
      (a.main - a.backup) / 20000, a.dormLevel / 20, a.load / Math.max(1, a.free) / 4,
    ]
    if (!vector.every(Number.isFinite)) throw new Error('候选特征含有非有限值')
    return vector.map(value => Math.min(4, Math.max(-4, value)))
  }
}
