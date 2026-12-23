import type { OperatorInventory } from '../domain/operatorInventory'
import { inventoryOperatorRecords } from '../domain/operatorContext'
import { PENDANT_AUXILIARY_FACILITIES, facilityCapacity } from '../domain/facilities'
import type { AppConfig } from '../domain/types'
import type { MowerFacility, RosterWorkspace } from '../domain/roster'
import { evaluateDormitoryRecovery } from '../engine/dormitoryRecovery'
import { isAoeDormKeeper, isSingleDormKeeper } from '../scheduler/smartDormitoryPolicy'
import type { CombinationPlacement, CombinationVariant } from './combinationModel'
import { projectRosterConfig } from './rosterProjection'
import { ATOMIC_UNITS } from './riicAtomicUnits'
import { resolveOperatorCharId as resolveId } from '../domain/operatorIdentifiers'

export const MAX_PRESENCE_PLACEMENT_PLANS = 3
export interface PresencePlacementStats { recoveryEvaluations: number; recoveryCacheHits: number }
const EPS = 1e-9
const EMPTY_PLANS: CombinationPlacement[][] = [[]]

interface RoomEntry {
  room: MowerFacility
  roomIdx: number
  dormEntryIdx: number
  dormConfigIdx: number
  baseFreeSlots: number[]
  posKeys: string[]
  baseMask: number
}

/** A real recovery-capable presence footprint; not a marginal-gain or F proof. */
export function hasDormitoryRecoveryPresence(base: RosterWorkspace, inventory: OperatorInventory, variant: CombinationVariant): boolean {
  const atom = ATOMIC_UNITS.find(unit => unit.id === variant.definitionId)
  const members = new Set([...variant.coreOperatorIds, ...variant.optionalOperatorIds].map(resolveId))
  const presence = new Set((atom?.presenceBoosts ?? []).filter(boost => !boost.whenMember || members.has(resolveId(boost.whenMember)))
    .flatMap(boost => boost.pool.map(resolveId)))
  const placed = variant.placements.filter(placement => placement.role === 'main' &&
    base.mainPlan.facilities[placement.roomId].type === 'dormitory' && base.mainPlan.facilities[placement.roomId].level > 0 &&
    presence.has(resolveId(placement.operatorId)) && !variant.coreOperatorIds.some(id => resolveId(id) === resolveId(placement.operatorId)))
  if (!placed.length || !inventory.valid) return false
  const records = inventoryOperatorRecords(inventory)
  return placed.some(placement => {
    const operator = records[resolveId(placement.operatorId)]
    return operator && (isAoeDormKeeper(operator) || isSingleDormKeeper(operator))
  })
}

/**
 * Keep the auxiliary baseline and at most two recovery alternatives. Marginal
 * recovery is a placement heuristic in the fixed incoming context, not G/F.
 * Callers must retain alternative footprints before finite full-F selection.
 */
export function createPresencePlacementPlanner(base: RosterWorkspace, inventory: OperatorInventory, lockedPositions?: ReadonlySet<string>,
  stats?: PresencePlacementStats,
  records: ReturnType<typeof inventoryOperatorRecords> = inventoryOperatorRecords(inventory)) {
  const trackStats = stats !== undefined
  const activeStats: PresencePlacementStats = stats ?? { recoveryEvaluations: 0, recoveryCacheHits: 0 }
  const kinds: readonly string[] = [...PENDANT_AUXILIARY_FACILITIES, 'dormitory']
  const rooms = Object.values(base.mainPlan.facilities).filter(room => room.level > 0 && kinds.includes(room.type))
    .sort((a, b) => kinds.indexOf(a.type) - kinds.indexOf(b.type) || a.roomId.localeCompare(b.roomId))

  const roomEntries: RoomEntry[] = []
  const dormEntries: RoomEntry[] = []
  for (let i = 0; i < rooms.length; i++) {
    const room = rooms[i]!
    const cap = facilityCapacity(room.type, room.level)
    const baseFreeSlots: number[] = []
    const posKeys: string[] = []
    let baseMask = 0
    for (let index = 0; index < room.slots.length && index < cap; index++) {
      const slot = room.slots[index]!
      const posKey = `${room.roomId}:${index}`
      if (!lockedPositions?.has(posKey) && (slot.occupant.kind === 'empty' || slot.occupant.kind === 'free') && !slot.replacements.length) {
        baseFreeSlots.push(index)
        posKeys.push(posKey)
        baseMask |= (1 << index)
      }
    }
    const isDorm = room.type === 'dormitory'
    const entry: RoomEntry = {
      room,
      roomIdx: i,
      dormEntryIdx: isDorm ? dormEntries.length : -1,
      dormConfigIdx: isDorm ? Number(room.roomId.slice(room.roomId.lastIndexOf('_') + 1)) - 1 : -1,
      baseFreeSlots,
      posKeys,
      baseMask,
    }
    roomEntries.push(entry)
    if (isDorm) dormEntries.push(entry)
  }

  // Precompute non-dormitory operators once in inventory order for O(1) recipient lookup.
  const nonDormOperators: string[] = []
  const ops = inventory.operators
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!
    let hasDormSkill = false
    const skills = op.skills
    for (let s = 0; s < skills.length; s++) {
      if (skills[s]!.roomType === 'DORMITORY') { hasDormSkill = true; break }
    }
    if (!hasDormSkill) nonDormOperators.push(op.charId)
  }

  let baseConfig: AppConfig | undefined
  const recipientSnapshots = new Map<string, AppConfig>()
  const gains = new Map<string, number | undefined>()
  const keeperCache = new Map<string, boolean>()
  const keeper = (operatorId: string): boolean => {
    let cached = keeperCache.get(operatorId)
    if (cached !== undefined) return cached
    const rec = records[operatorId]
    cached = Boolean(rec && (isAoeDormKeeper(rec) || isSingleDormKeeper(rec)))
    keeperCache.set(operatorId, cached)
    return cached
  }

  const getRecipientSnapshot = (recipient: string): AppConfig => {
    let snap = recipientSnapshots.get(recipient)
    if (snap !== undefined) return snap
    if (baseConfig === undefined) {
      baseConfig = projectRosterConfig(base)
      baseConfig.operatorRecords = records
    }
    snap = {
      ...baseConfig,
      controlOperatorIds: baseConfig.controlOperatorIds.filter(id => id !== recipient),
      rooms: baseConfig.rooms.map(r => ({ ...r, operatorIds: r.operatorIds.filter(id => id !== recipient) })),
      facilityOperatorIds: {
        ...baseConfig.facilityOperatorIds,
        dormitories: baseConfig.facilityOperatorIds.dormitories.map(ids => ids.filter(id => id !== recipient)),
        reception: baseConfig.facilityOperatorIds.reception.filter(id => id !== recipient),
        workshop: baseConfig.facilityOperatorIds.workshop.filter(id => id !== recipient),
        office: baseConfig.facilityOperatorIds.office.filter(id => id !== recipient),
        training: baseConfig.facilityOperatorIds.training.filter(id => id !== recipient),
      },
    }
    recipientSnapshots.set(recipient, snap)
    return snap
  }

  // A real owned non-provider is the conditional resting recipient. It is used
  // only in this isolated rate probe, never added to a generated placement.
  const recoveryGain = (
    entry: RoomEntry,
    operatorId: string,
    existingPlacements: readonly CombinationPlacement[],
    placed: readonly CombinationPlacement[] | undefined,
    presence: readonly string[],
  ): number | undefined => {
    let recipient: string | undefined
    for (let i = 0; i < nonDormOperators.length; i++) {
      const cand = nonDormOperators[i]!
      if (!presence.includes(cand)) { recipient = cand; break }
    }
    if (!recipient) return undefined

    const roomId = entry.room.roomId
    let extra: string[] | undefined
    for (let i = 0; i < existingPlacements.length; i++) {
      const p = existingPlacements[i]!
      if (p.roomId === roomId) (extra ??= []).push(p.operatorId)
    }
    if (placed !== undefined) {
      for (let i = 0; i < placed.length; i++) {
        const p = placed[i]!
        if (p.roomId === roomId) (extra ??= []).push(p.operatorId)
      }
    }
    let key: string
    if (extra === undefined) {
      key = `${roomId}|${operatorId}|${recipient}`
    } else {
      if (extra.length > 1) extra.sort()
      key = `${roomId}|${operatorId}|${recipient}|${extra.join(',')}`
    }
    if (gains.has(key)) { activeStats.recoveryCacheHits++; return gains.get(key) }

    const index = entry.dormConfigIdx
    const snapshot = getRecipientSnapshot(recipient)
    const origDorm = snapshot.facilityOperatorIds.dormitories[index]!
    const residents = extra === undefined
      ? (origDorm.length > 1 ? [...new Set(origDorm)] : origDorm)
      : [...new Set([...origDorm, ...extra])]
    const morale = new Map<string, number>()
    for (let i = 0; i < residents.length; i++) morale.set(residents[i]!, 24)
    morale.set(operatorId, 24)
    morale.set(recipient, 12)
    // Atmosphere cancels in this same-room marginal comparison. Explicit zero
    // avoids assuming an unprovided atmosphere or using a max-stage shortcut.
    activeStats.recoveryEvaluations += 2
    snapshot.facilityOperatorIds.dormitories[index] = [...residents, recipient]
    const before = evaluateDormitoryRecovery(snapshot, index, morale, 0)
    snapshot.facilityOperatorIds.dormitories[index] = [...residents, operatorId, recipient]
    const after = evaluateDormitoryRecovery(snapshot, index, morale, 0)
    snapshot.facilityOperatorIds.dormitories[index] = origDorm
    const gain = before.unquantified.length || after.unquantified.length ? undefined :
      (after.rates.get(recipient) ?? NaN) - (before.rates.get(recipient) ?? NaN)
    const quantified = gain !== undefined && Number.isFinite(gain) ? gain : undefined
    gains.set(key, quantified)
    return quantified
  }

  const countAndFirstTwo = (entry: RoomEntry, mask: number): { count: number; first: number; second: number } => {
    let count = 0
    let first = -1
    let second = -1
    const slots = entry.baseFreeSlots
    for (let i = 0; i < slots.length; i++) {
      const idx = slots[i]!
      if ((mask & (1 << idx)) !== 0) {
        if (count === 0) first = idx
        else if (count === 1) second = idx
        count++
      }
    }
    return { count, first, second }
  }

  const firstFreeSlot = (entry: RoomEntry, mask: number): number => {
    if (mask === 0) return -1
    const slots = entry.baseFreeSlots
    for (let i = 0; i < slots.length; i++) {
      const idx = slots[i]!
      if ((mask & (1 << idx)) !== 0) return idx
    }
    return -1
  }

  // Reverse lookup from "roomId:slotIndex" -> packed (roomIdx << 5) | slotIndex for O(|occupied|) masking.
  const posKeyToPacked = new Map<string, number>()
  const dormRoomIdSet = new Set<string>()
  let totalBaseFreeCount = 0
  for (let r = 0; r < roomEntries.length; r++) {
    const entry = roomEntries[r]!
    if (entry.dormEntryIdx >= 0) dormRoomIdSet.add(entry.room.roomId)
    const slots = entry.baseFreeSlots
    const keys = entry.posKeys
    totalBaseFreeCount += slots.length
    for (let k = 0; k < slots.length; k++) {
      posKeyToPacked.set(keys[k]!, (r << 5) | slots[k]!)
    }
  }

  const initMasks = new Int32Array(roomEntries.length)
  const workMasks = new Int32Array(roomEntries.length)
  const planCache = trackStats ? undefined : new Map<string, CombinationPlacement[][]>()

  return (presence: readonly string[], occupiedPositions: ReadonlySet<string>, existingPlacements: readonly CombinationPlacement[] = []): CombinationPlacement[][] => {
    if (presence.length === 0) return EMPTY_PLANS

    for (let r = 0; r < roomEntries.length; r++) initMasks[r] = roomEntries[r]!.baseMask
    const occSize = occupiedPositions.size
    if (occSize > 0) {
      if (occSize <= totalBaseFreeCount) {
        for (const posKey of occupiedPositions) {
          const packed = posKeyToPacked.get(posKey)
          if (packed !== undefined) {
            const r = packed >> 5
            initMasks[r] = initMasks[r]! & ~(1 << (packed & 31))
          }
        }
      } else {
        for (let r = 0; r < roomEntries.length; r++) {
          const entry = roomEntries[r]!
          let mask = initMasks[r]!
          if (mask === 0) continue
          const slots = entry.baseFreeSlots
          const keys = entry.posKeys
          for (let k = 0; k < slots.length; k++) {
            if (occupiedPositions.has(keys[k]!)) mask &= ~(1 << slots[k]!)
          }
          initMasks[r] = mask
        }
      }
    }

    let planCacheKey: string | undefined
    if (planCache !== undefined) {
      let mLo = 0
      let mHi = 0
      for (let r = 0; r < roomEntries.length; r++) {
        if (r < 6) mLo |= (initMasks[r]! << (r * 5))
        else mHi |= (initMasks[r]! << ((r - 6) * 5))
      }
      let dormExtra: string[] | undefined
      if (dormRoomIdSet.size > 0 && existingPlacements.length > 0) {
        for (let i = 0; i < existingPlacements.length; i++) {
          const p = existingPlacements[i]!
          if (dormRoomIdSet.has(p.roomId)) (dormExtra ??= []).push(`${p.roomId}:${p.operatorId}`)
        }
      }
      const pKey = presence.length === 1 ? presence[0]! : presence.join(',')
      if (dormExtra === undefined) {
        planCacheKey = `${pKey}|${mLo}:${mHi}`
      } else {
        if (dormExtra.length > 1) dormExtra.sort()
        planCacheKey = `${pKey}|${mLo}:${mHi}|${dormExtra.join(',')}`
      }
      const cachedPlans = planCache.get(planCacheKey)
      if (cachedPlans !== undefined) return cachedPlans
    }

    const plans: CombinationPlacement[][] = []
    const seen = new Set<string>()
    const add = (plan: CombinationPlacement[] | undefined) => {
      if (!plan) return
      let signature: string
      if (plan.length === 1) {
        const p = plan[0]!
        signature = `${p.operatorId}\0${p.roomId}\0${p.slotIndex}`
      } else {
        const parts = new Array<string>(plan.length)
        for (let i = 0; i < plan.length; i++) {
          const p = plan[i]!
          parts[i] = `${p.operatorId}\0${p.roomId}\0${p.slotIndex}`
        }
        parts.sort()
        signature = parts.join('\x01')
      }
      if (!seen.has(signature)) { seen.add(signature); plans.push(plan) }
    }

    const place = (recoveryLimit: number): CombinationPlacement[] | undefined => {
      for (let r = 0; r < roomEntries.length; r++) workMasks[r] = initMasks[r]!
      const placed: CombinationPlacement[] = []
      let recoveryBedsMask = 0

      let order: readonly string[] = presence
      let scores: Map<string, number> | undefined
      if (recoveryLimit > 0) {
        scores = new Map<string, number>()
        for (let i = 0; i < presence.length; i++) {
          const opId = presence[i]!
          let bestScore = 0
          if (keeper(opId)) {
            for (let d = 0; d < dormEntries.length; d++) {
              const entry = dormEntries[d]!
              const mask = workMasks[entry.roomIdx]!
              if (mask !== 0 && (mask & (mask - 1)) !== 0) {
                const g = recoveryGain(entry, opId, existingPlacements, undefined, presence) ?? 0
                if (g > bestScore) bestScore = g
              }
            }
          }
          scores.set(opId, bestScore)
        }
        order = [...presence].sort((a, b) => (scores!.get(b) ?? 0) - (scores!.get(a) ?? 0) || presence.indexOf(a) - presence.indexOf(b))
      }

      let recoveryPlaced = 0
      for (let oi = 0; oi < order.length; oi++) {
        const operatorId = order[oi]!
        let targetEntry: RoomEntry | undefined
        let targetIndex = -1
        let targetRecoveryBedIndex = -1

        if (recoveryPlaced < recoveryLimit && (scores!.get(operatorId) ?? 0) > EPS) {
          let bestGain = -Infinity
          let bestBeds = -1
          for (let d = 0; d < dormEntries.length; d++) {
            const entry = dormEntries[d]!
            const mask = workMasks[entry.roomIdx]!
            if (mask === 0 || (mask & (mask - 1)) === 0) continue
            const avail = countAndFirstTwo(entry, mask)
            if (avail.count < 2) continue // This resident still needs a real recovery bed beside it.
            const gain = recoveryGain(entry, operatorId, existingPlacements, placed, presence)
            if (gain === undefined || gain <= EPS) continue
            const beds = avail.count - 1
            if (
              targetEntry === undefined ||
              gain > bestGain ||
              (gain === bestGain && (beds > bestBeds || (beds === bestBeds && entry.room.roomId.localeCompare(targetEntry.room.roomId) < 0)))
            ) {
              targetEntry = entry
              targetIndex = avail.first
              targetRecoveryBedIndex = avail.second
              bestGain = gain
              bestBeds = beds
            }
          }
          if (targetEntry !== undefined) recoveryPlaced++
        }

        if (targetEntry === undefined) {
          for (let r = 0; r < roomEntries.length; r++) {
            const entry = roomEntries[r]!
            const idx = firstFreeSlot(entry, workMasks[r]!)
            if (idx >= 0) {
              targetEntry = entry
              targetIndex = idx
              break
            }
          }
        }
        if (targetEntry === undefined) return undefined

        placed.push({ roomId: targetEntry.room.roomId, slotIndex: targetIndex, operatorId, role: 'main' })
        workMasks[targetEntry.roomIdx] = workMasks[targetEntry.roomIdx]! & ~(1 << targetIndex)
        if (targetRecoveryBedIndex >= 0) {
          const dormBit = 1 << targetEntry.dormEntryIdx
          if ((recoveryBedsMask & dormBit) === 0) {
            recoveryBedsMask |= dormBit
            workMasks[targetEntry.roomIdx] = workMasks[targetEntry.roomIdx]! & ~(1 << targetRecoveryBedIndex)
          }
        }
      }
      return recoveryLimit && !recoveryPlaced ? undefined : placed
    }

    add(place(0))
    let hasAnyKeeper = false
    if (dormEntries.length > 0) {
      for (let i = 0; i < presence.length; i++) {
        if (keeper(presence[i]!)) { hasAnyKeeper = true; break }
      }
    }
    if (hasAnyKeeper) {
      add(place(presence.length))
      add(place(1))
    }
    if (planCache !== undefined && planCacheKey !== undefined) {
      planCache.set(planCacheKey, plans)
    }
    return plans
  }
}
