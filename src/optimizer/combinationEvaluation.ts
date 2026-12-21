import type { OperatorInventory } from '../domain/operatorInventory'
import { inventoryOperatorRecords } from '../domain/operatorContext'
import { resolveOperatorCharId as resolveId } from '../domain/operatorIdentifiers'
import type { AppConfig, OutputRoom } from '../domain/types'
import { evaluateOperators } from '../engine/operatorRules'
import { MOWER_OUTPUT_ROOM_IDS, type MowerRoomId, type RosterWorkspace } from '../domain/roster'
import { isOrdinaryReplacementCandidate } from '../scheduler/scheduleAdapter'
import { projectRosterConfig } from './rosterProjection'
import { projectControlOutput } from './controlImpact'
import { productionRoomId } from './productionSingletons'
import { applyCombinationVariant, facilityCapacity, shiftSnapshot, type CombinationPlacement, type CombinationPool, type CombinationValue, type CombinationVariant } from './combinationModel'
import { enumerateCombinationVariants } from './combinationEnumeration'
import { compareVariantPreference } from './automaticCombinationPreferences'

const DORMITORY_ROOM_INDEX: Partial<Record<MowerRoomId, number>> = {
  dormitory_1: 0, dormitory_2: 1, dormitory_3: 2, dormitory_4: 3,
}

interface BaseEvalContext {
  base: RosterWorkspace
  config: AppConfig
  outputRoomByMowerId: Map<MowerRoomId, OutputRoom>
  mainPositionsByOp: Map<string, string[]>
  backupOperators: Set<string>
}

function buildBaseEvalContext(base: RosterWorkspace, config: AppConfig): BaseEvalContext {
  const outputRoomById = new Map<string, OutputRoom>()
  for (let i = 0; i < config.rooms.length; i++) {
    const r = config.rooms[i]!
    outputRoomById.set(r.id, r)
  }
  const outputRoomByMowerId = new Map<MowerRoomId, OutputRoom>()
  for (let i = 0; i < MOWER_OUTPUT_ROOM_IDS.length; i++) {
    const mowerId = MOWER_OUTPUT_ROOM_IDS[i]!
    const room = outputRoomById.get(productionRoomId(mowerId))
    if (room) outputRoomByMowerId.set(mowerId, room)
  }
  const mainPositionsByOp = new Map<string, string[]>()
  const backupOperators = new Set<string>()
  const facilities = base.mainPlan.facilities
  for (const roomKey in facilities) {
    const room = facilities[roomKey as MowerRoomId]
    const slots = room.slots
    const isDorm = room.type === 'dormitory'
    for (let index = 0; index < slots.length; index++) {
      const slot = slots[index]!
      if (slot.occupant.kind === 'operator') {
        const opId = resolveId(slot.occupant.operatorId)
        let list = mainPositionsByOp.get(opId)
        if (!list) { list = []; mainPositionsByOp.set(opId, list) }
        list.push(`${room.roomId}:${index}`)
      }
      if (!isDorm && slot.replacements.length > 0) {
        for (let r = 0; r < slot.replacements.length; r++) {
          const ref = slot.replacements[r]!
          if (isOrdinaryReplacementCandidate(ref, room.type)) backupOperators.add(resolveId(ref))
        }
      }
    }
  }
  return { base, config, outputRoomByMowerId, mainPositionsByOp, backupOperators }
}

type UndoEntry =
  | { kind: 'output'; room: OutputRoom; prevIds: string[]; prevCount: number; prevPowerStaffed: boolean }
  | { kind: 'central'; prevIds: string[] }
  | { kind: 'dorm'; dormIndex: number; prevIds: string[] }
  | { kind: 'aux'; field: 'reception' | 'workshop' | 'office' | 'training' | 'recycle'; prevIds: string[] | undefined }

function evaluateMainFast(
  ctx: BaseEvalContext,
  variant: CombinationVariant,
  baselineDailyScore: number | undefined,
  records: ReturnType<typeof inventoryOperatorRecords>,
): CombinationValue {
  const result: CombinationValue = { variant, status: 'infeasible', perCapita: null, totalGain: null, productionCount: 0, supportCount: 0, diagnostics: [] }
  const placements = variant.placements
  const baseFacilities = ctx.base.mainPlan.facilities
  const members = new Set<string>()
  const usedPos = new Set<string>()
  const changedByRoom = new Map<MowerRoomId, Map<number, string>>()

  for (let i = 0; i < placements.length; i++) {
    const p = placements[i]!
    if (members.has(p.operatorId)) { result.diagnostics.push('组合有占位或人员冲突'); return result }
    members.add(p.operatorId)
    const room = baseFacilities[p.roomId]
    if (!room || p.slotIndex >= facilityCapacity(room.type, room.level)) { result.diagnostics.push('组合有占位或人员冲突'); return result }
    const posKey = `${p.roomId}:${p.slotIndex}`
    if (usedPos.has(posKey)) { result.diagnostics.push('组合有占位或人员冲突'); return result }
    usedPos.add(posKey)
    const slot = room.slots[p.slotIndex]
    let alreadySeated = false
    if (slot) {
      if (slot.occupant.kind === 'current') { result.diagnostics.push('组合有占位或人员冲突'); return result }
      if (slot.occupant.kind === 'operator') {
        if (resolveId(slot.occupant.operatorId) !== p.operatorId) { result.diagnostics.push('组合有占位或人员冲突'); return result }
        alreadySeated = true
      }
    }
    if (ctx.backupOperators.has(p.operatorId)) { result.diagnostics.push('组合有占位或人员冲突'); return result }
    const existingMain = ctx.mainPositionsByOp.get(p.operatorId)
    if (existingMain) {
      for (let m = 0; m < existingMain.length; m++) {
        if (existingMain[m] !== posKey) { result.diagnostics.push('组合有占位或人员冲突'); return result }
      }
    }
    if (!alreadySeated) {
      let roomMap = changedByRoom.get(p.roomId)
      if (!roomMap) { roomMap = new Map<number, string>(); changedByRoom.set(p.roomId, roomMap) }
      roomMap.set(p.slotIndex, p.operatorId)
    }
  }

  const config = ctx.config
  config.operatorRecords = records
  const undo: UndoEntry[] = []
  let dormMutated = false
  const prevDormCount = config.dormitoryOccupantCount

  for (const [roomId, addedSlots] of changedByRoom) {
    const fac = baseFacilities[roomId]
    if (!fac || fac.level === 0) continue
    let maxSlot = fac.slots.length - 1
    for (const slotIdx of addedSlots.keys()) {
      if (slotIdx > maxSlot) maxSlot = slotIdx
    }
    const newIds: string[] = []
    for (let idx = 0; idx <= maxSlot; idx++) {
      const added = addedSlots.get(idx)
      if (added !== undefined) {
        const trimmed = resolveId(added).trim()
        if (trimmed.length > 0) newIds.push(trimmed)
      } else if (idx < fac.slots.length) {
        const occ = fac.slots[idx]!.occupant
        if (occ.kind === 'operator') {
          const trimmed = resolveId(occ.operatorId).trim()
          if (trimmed.length > 0) newIds.push(trimmed)
        }
      }
    }

    const outputRoom = ctx.outputRoomByMowerId.get(roomId)
    if (outputRoom) {
      undo.push({ kind: 'output', room: outputRoom, prevIds: outputRoom.operatorIds, prevCount: outputRoom.operatorCount, prevPowerStaffed: outputRoom.powerStaffed })
      outputRoom.operatorIds = newIds
      outputRoom.operatorCount = newIds.length
      outputRoom.powerStaffed = outputRoom.type === 'power' && newIds.length > 0
    } else if (roomId === 'central') {
      undo.push({ kind: 'central', prevIds: config.controlOperatorIds })
      config.controlOperatorIds = newIds
    } else {
      const dormIndex = DORMITORY_ROOM_INDEX[roomId]
      if (dormIndex !== undefined) {
        undo.push({ kind: 'dorm', dormIndex, prevIds: config.facilityOperatorIds.dormitories[dormIndex]! })
        config.facilityOperatorIds.dormitories[dormIndex] = newIds
        dormMutated = true
      } else if (roomId === 'meeting') {
        undo.push({ kind: 'aux', field: 'reception', prevIds: config.facilityOperatorIds.reception })
        config.facilityOperatorIds.reception = newIds
      } else if (roomId === 'factory') {
        undo.push({ kind: 'aux', field: 'workshop', prevIds: config.facilityOperatorIds.workshop })
        config.facilityOperatorIds.workshop = newIds
      } else if (roomId === 'contact') {
        undo.push({ kind: 'aux', field: 'office', prevIds: config.facilityOperatorIds.office })
        config.facilityOperatorIds.office = newIds
      } else if (roomId === 'train') {
        undo.push({ kind: 'aux', field: 'training', prevIds: config.facilityOperatorIds.training })
        config.facilityOperatorIds.training = newIds
      } else if (roomId === 'recycle' && config.facilities.recycle) {
        undo.push({ kind: 'aux', field: 'recycle', prevIds: config.facilityOperatorIds.recycle })
        config.facilityOperatorIds.recycle = newIds
      }
    }
  }
  if (dormMutated) {
    const dorms = config.facilityOperatorIds.dormitories
    config.dormitoryOccupantCount = dorms[0]!.length + dorms[1]!.length + dorms[2]!.length + dorms[3]!.length
  }

  let projected: ReturnType<typeof projectControlOutput> | undefined
  let bonus = 0
  let earlyReturn = false
  try {
    const targetIds = new Set<string>()
    let supportCount = 0
    for (let i = 0; i < placements.length; i++) {
      const p = placements[i]!
      const roomType = baseFacilities[p.roomId].type
      if (roomType === 'manufacture' || roomType === 'trading') {
        targetIds.add(productionRoomId(p.roomId))
      } else {
        supportCount++
      }
    }
    const targets: OutputRoom[] = []
    let productionCount = 0
    for (let i = 0; i < config.rooms.length; i++) {
      const r = config.rooms[i]!
      if (targetIds.has(r.id)) {
        targets.push(r)
        productionCount += r.operatorIds.length
      }
    }
    result.productionCount = productionCount
    result.supportCount = supportCount
    if (!productionCount) {
      result.diagnostics.push('组合未入驻生产设施')
      earlyReturn = true
    } else {
      for (let i = 0; i < targets.length; i++) {
        const value = evaluateOperators(targets[i]!, config)
        if (value.unquantifiedSkills.length > 0) result.diagnostics.push(...value.unquantifiedSkills)
        bonus += value.efficiencyPercent - 100 - value.staffBonus
      }
      projected = projectControlOutput(config)
      if (result.diagnostics.length || !projected.complete || !Number.isFinite(bonus)) {
        result.status = 'unquantified'
        result.diagnostics.push(...projected.diagnostics)
        earlyReturn = true
      }
    }
  } finally {
    for (let i = undo.length - 1; i >= 0; i--) {
      const entry = undo[i]!
      if (entry.kind === 'output') {
        entry.room.operatorIds = entry.prevIds
        entry.room.operatorCount = entry.prevCount
        entry.room.powerStaffed = entry.prevPowerStaffed
      } else if (entry.kind === 'central') {
        config.controlOperatorIds = entry.prevIds
      } else if (entry.kind === 'dorm') {
        config.facilityOperatorIds.dormitories[entry.dormIndex] = entry.prevIds
      } else if (entry.field === 'recycle') {
        config.facilityOperatorIds.recycle = entry.prevIds
      } else {
        config.facilityOperatorIds[entry.field] = entry.prevIds!
      }
    }
    if (dormMutated) config.dormitoryOccupantCount = prevDormCount
  }

  if (earlyReturn) return result
  result.status = 'evaluated'
  result.perCapita = bonus / result.productionCount
  if (baselineDailyScore === undefined) {
    const reference = projectControlOutput(config)
    if (reference.complete) baselineDailyScore = reference.daily.score
  }
  result.totalGain = baselineDailyScore === undefined ? null : projected!.daily.score - baselineDailyScore
  return result
}

/** Facility base 100% and staffing 1% are excluded from the skill-efficiency comparison. */
export function evaluateCombinationVariant(base: RosterWorkspace, inventory: OperatorInventory, variant: CombinationVariant, baselineDailyScore?: number): CombinationValue {
  return evaluateWithRecords(base, inventory, variant, baselineDailyScore)
}

function evaluateWithRecords(base: RosterWorkspace, inventory: OperatorInventory, variant: CombinationVariant, baselineDailyScore?: number,
  records?: ReturnType<typeof inventoryOperatorRecords>, baseCtx?: BaseEvalContext): CombinationValue {
  const hasBackup = variant.placements.some((p: CombinationPlacement) => p.role === 'backup')
  if (!hasBackup && baseCtx) {
    records ??= inventoryOperatorRecords(inventory)
    return evaluateMainFast(baseCtx, variant, baselineDailyScore, records)
  }
  const result: CombinationValue = { variant, status: 'infeasible', perCapita: null, totalGain: null, productionCount: 0, supportCount: 0, diagnostics: [] }
  const placed = applyCombinationVariant(base, variant)
  if (!placed) { result.diagnostics.push('组合有占位或人员冲突'); return result }
  // Placement already isolates main duty; only relief needs an additional shift snapshot.
  const snapshot = hasBackup ? shiftSnapshot(placed, 'backup') : placed
  const config = projectRosterConfig(snapshot)
  records ??= inventoryOperatorRecords(inventory)
  config.operatorRecords = records
  const targetIds = new Set(variant.placements.filter(p => ['manufacture', 'trading'].includes(snapshot.mainPlan.facilities[p.roomId].type)).map(p => productionRoomId(p.roomId)))
  const targets = config.rooms.filter(r => targetIds.has(r.id))
  result.productionCount = targets.reduce((n, r) => n + r.operatorIds.length, 0)
  result.supportCount = variant.placements.filter(p => !['manufacture', 'trading'].includes(snapshot.mainPlan.facilities[p.roomId].type)).length
  if (!result.productionCount) { result.diagnostics.push('组合未入驻生产设施'); return result }
  let bonus = 0
  for (const room of targets) {
    const value = evaluateOperators(room, config)
    result.diagnostics.push(...value.unquantifiedSkills)
    bonus += value.efficiencyPercent - 100 - value.staffBonus
  }
  const projected = projectControlOutput(config)
  if (result.diagnostics.length || !projected.complete || !Number.isFinite(bonus)) {
    result.status = 'unquantified'
    result.diagnostics.push(...projected.diagnostics)
    return result
  }
  result.status = 'evaluated'
  result.perCapita = bonus / result.productionCount
  if (baselineDailyScore === undefined) {
    const original = projectRosterConfig(base)
    original.operatorRecords = records
    const reference = projectControlOutput(original)
    if (reference.complete) baselineDailyScore = reference.daily.score
  }
  result.totalGain = baselineDailyScore === undefined ? null : projected.daily.score - baselineDailyScore
  return result
}

export function buildCombinationPool(base: RosterWorkspace, inventory: OperatorInventory, lockedPositions?: ReadonlySet<string>): CombinationPool {
  // This synchronous pool owns the snapshot; never retain it across inventory changes.
  const records = inventoryOperatorRecords(inventory)
  const variants = enumerateCombinationVariants(base, inventory, lockedPositions, undefined, records)
  const config = projectRosterConfig(base)
  config.operatorRecords = records
  const projection = projectControlOutput(config)
  const baselineScore = projection.complete ? projection.daily.score : undefined
  const baseCtx = variants.length > 0 ? buildBaseEvalContext(base, config) : undefined
  const values = variants.map(v => evaluateWithRecords(base, inventory, v, baselineScore, records, baseCtx))
  values.sort((a, b) => (a.status === 'evaluated' ? 0 : 1) - (b.status === 'evaluated' ? 0 : 1) ||
    compareVariantPreference(b.variant, a.variant) ||
    (b.perCapita ?? -Infinity) - (a.perCapita ?? -Infinity) || (b.totalGain ?? -Infinity) - (a.totalGain ?? -Infinity) ||
    a.supportCount - b.supportCount || a.variant.id.localeCompare(b.variant.id))
  return { values, enumeratedCount: variants.length, diagnostics: [...new Set(values.filter(v => v.status !== 'evaluated').flatMap(v => v.diagnostics))] }
}
