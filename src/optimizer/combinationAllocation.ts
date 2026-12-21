import type { OperatorInventory } from '../domain/operatorInventory'
import type { MowerRoomId, RosterWorkspace } from '../domain/roster'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { isOrdinaryReplacementCandidate, isPassiveAuxiliarySlot } from '../scheduler/scheduleAdapter'
import { projectRosterConfig } from './rosterProjection'
import { projectControlOutput } from './controlImpact'
import { productionTeamTheory, productionWorkspaceHourlyScore } from './productionSingletons'
import { applyCombinationVariant, cloneWorkspace, facilityCapacity, physicalBackupOperatorIds, shiftSnapshot, type CombinationPlacement, type CombinationPool, type CombinationVariant, type RosterRole } from './combinationModel'
import { ATOMIC_UNITS, type AtomicUnitConfPolicy } from './riicAtomicUnits'
import { recoveryGroupCapacityIssues } from './recoveryGroupCapacity'
import { compareWorkspacePreference } from './automaticCombinationPreferences'
import { preservesFormedCombinations } from './combinationIntegrity'
import { isWarmupOperatorInFacility } from './generatedWarmupPolicy'
import { cachedInventoryOperatorRecords } from './staffingQuality'

export interface AllocationLocks {
  lockedPositions?: ReadonlySet<string>; lockedOperators?: ReadonlySet<string>
  /** Full automatic generation must reject groups that cannot physically recover. */
  enforceRecoveryCapacity?: boolean
  /** Existing cores remain in their main/relief seats; only gap fillers can move. */
  protectedCombinationOperators?: ReadonlySet<string>
  /** Low-priority backups cannot use the scheduler's main-worker exhaustion policy. */
  requireWarmupExhaustion?: boolean
  /** Actual unlocked skills for allocation, which otherwise has no inventory parameter. */
  warmupInventory?: OperatorInventory
  /** Automatic backup proposals must not turn passive auxiliary primaries into a recovery unit. */
  preservePassiveAuxiliaryPrimary?: boolean
}
export interface CombinationAllocation { workspace: RosterWorkspace; variants: CombinationVariant[] }
const key = (p: Pick<CombinationPlacement, 'roomId' | 'slotIndex'>) => `${p.roomId}:${p.slotIndex}`
const skillTypes: Record<string, string> = { manufacture: 'MANUFACTURE', trading: 'TRADING', power: 'POWER', central: 'CONTROL', contact: 'HIRE', meeting: 'MEETING', factory: 'WORKSHOP', train: 'TRAINING' }
const FIAMMETTA_ID = id('菲亚梅塔')

const ATOMIC_PRESENCE_BOOST_IDS = new Map<string, ReadonlySet<string>>()
const ATOMIC_WHITELIST_IDS = new Map<string, ReadonlySet<string>>()
for (const unit of ATOMIC_UNITS) {
  if (unit.stationaryAuxiliaryPresence && unit.presenceBoosts?.length) {
    const ids = new Set<string>()
    for (const boost of unit.presenceBoosts) {
      for (const name of boost.pool) ids.add(id(name))
    }
    ATOMIC_PRESENCE_BOOST_IDS.set(unit.id, ids)
  }
  if (unit.thirdMemberWhitelist) {
    ATOMIC_WHITELIST_IDS.set(unit.id, new Set(unit.thirdMemberWhitelist.map(id)))
  }
}

function preservesLocks(before: RosterWorkspace, after: RosterWorkspace, locks: AllocationLocks): boolean {
  const locked = locks.lockedPositions
  if (!locked || locked.size === 0) return true
  for (const position of locked) {
    const sep = position.indexOf(':')
    const room = position.slice(0, sep) as MowerRoomId
    const index = Number(position.slice(sep + 1))
    const beforeSlot = before.mainPlan.facilities[room]?.slots[index]
    const afterSlot = after.mainPlan.facilities[room]?.slots[index]
    if (JSON.stringify(beforeSlot) !== JSON.stringify(afterSlot)) return false
  }
  return true
}

export function applyCombinationPolicy(ws: RosterWorkspace, policy: AtomicUnitConfPolicy): void {
  for (const [source, target] of [['exhaustRequire', 'exhaust_require'], ['restInFull', 'rest_in_full'], ['restingPriorityLow', 'resting_priority'], ['restingPriorityHigh', 'ope_resting_priority'], ['workaholic', 'workaholic']] as const) {
    const added = policy[source]
    if (!added?.length) {
      ws.mainPlan.conf[target] = [...new Set(ws.mainPlan.conf[target].map(id))]
    } else {
      ws.mainPlan.conf[target] = [...new Set([...ws.mainPlan.conf[target], ...added].map(id))]
    }
  }
}

function isStationaryPresence(ws: RosterWorkspace, variant: CombinationVariant, placement: CombinationPlacement): boolean {
  const boostIds = ATOMIC_PRESENCE_BOOST_IDS.get(variant.definitionId)
  if (!boostIds) return false
  const type = ws.mainPlan.facilities[placement.roomId].type
  return (type === 'factory' || type === 'train') && boostIds.has(placement.operatorId)
}

function groupVariant(ws: RosterWorkspace, variant: CombinationVariant, locks: AllocationLocks): boolean {
  // A relief combination may fill gaps in one shift unit, never join existing units.
  const permanent = new Set<string>()
  for (let i = 0; i < ws.mainPlan.conf.workaholic.length; i++) permanent.add(id(ws.mainPlan.conf.workaholic[i]!))
  if (variant.policy.workaholic) {
    for (let i = 0; i < variant.policy.workaholic.length; i++) permanent.add(id(variant.policy.workaholic[i]!))
  }
  // Permanent support keeps its station without acquiring an ordinary rest group.
  // Existing user groups stay on their slots and retain their configured semantics.
  const positions: CombinationPlacement[] = []
  for (let i = 0; i < variant.placements.length; i++) {
    const p = variant.placements[i]!
    if (ws.mainPlan.facilities[p.roomId].type !== 'dormitory' && !permanent.has(p.operatorId) && !isStationaryPresence(ws, variant, p)) {
      positions.push(p)
    }
  }
  if (locks.preservePassiveAuxiliaryPrimary && variant.definitionId !== 'singleton') {
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i]!
      if (p.role === 'backup' && isPassiveAuxiliarySlot(p.roomId, ws.mainPlan.facilities[p.roomId].slots[p.slotIndex]!.groupId)) return false
    }
  }
  const hasLocks = Boolean(locks.lockedPositions?.size || locks.lockedOperators?.size)
  const frozen = (roomId: CombinationPlacement['roomId'], slotIndex: number): boolean => {
    if (!hasLocks) return false
    if (locks.lockedPositions?.has(`${roomId}:${slotIndex}`)) return true
    if (!locks.lockedOperators?.size) return false
    const room = ws.mainPlan.facilities[roomId]
    const slot = room.slots[slotIndex]!
    if (slot.occupant.kind === 'operator' && locks.lockedOperators.has(id(slot.occupant.operatorId))) return true
    if (room.type !== 'dormitory' && slot.replacements.length > 0) {
      for (let r = 0; r < slot.replacements.length; r++) {
        const ref = slot.replacements[r]!
        if (isOrdinaryReplacementCandidate(ref, room.type) && locks.lockedOperators.has(id(ref))) return true
      }
    }
    return false
  }
  const protectedGroups = new Set<string>()
  if (hasLocks) {
    for (const room of Object.values(ws.mainPlan.facilities)) {
      for (let index = 0; index < room.slots.length; index++) {
        const g = room.slots[index]!.groupId
        if (g && frozen(room.roomId, index)) protectedGroups.add(g)
      }
    }
  }
  const oldGroups = new Set<string>()
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i]!
    const g = ws.mainPlan.facilities[p.roomId].slots[p.slotIndex]!.groupId
    if (g) oldGroups.add(g)
  }
  if (oldGroups.size > 1) return false
  let anchorGroup: string | undefined
  if (hasLocks) {
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i]!
      const g = ws.mainPlan.facilities[p.roomId].slots[p.slotIndex]!.groupId
      if (g && frozen(p.roomId, p.slotIndex)) { anchorGroup = g; break }
    }
  }
  const group = anchorGroup ?? (oldGroups.size > 0 ? oldGroups.values().next().value! : `组合_${variant.definitionId}_${positions.map(p => key(p)).join('_')}`)
  if (variant.definitionId !== 'singleton') {
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i]!
      const slot = ws.mainPlan.facilities[p.roomId].slots[p.slotIndex]!
      if (!frozen(p.roomId, p.slotIndex) && (!slot.groupId || !protectedGroups.has(slot.groupId))) slot.groupId = group
    }
  }
  // Presence support remains stationed in both shifts; it is not a working shift group.
  for (let i = 0; i < variant.placements.length; i++) {
    const p = variant.placements[i]!
    if (ws.mainPlan.facilities[p.roomId].type === 'dormitory') {
      const slot = ws.mainPlan.facilities[p.roomId].slots[p.slotIndex]!
      if (!frozen(p.roomId, p.slotIndex)) slot.dormitoryResident = true
    }
  }
  applyCombinationPolicy(ws, variant.policy)
  return !locks.enforceRecoveryCapacity || recoveryGroupCapacityIssues(ws, true).length === 0
}

interface AllocationState {
  occupied: Map<string, CombinationPlacement>
  workaholicSet: Set<string>
}

function buildAllocationState(ws: RosterWorkspace): AllocationState {
  const occupied = new Map<string, CombinationPlacement>()
  const facilities = ws.mainPlan.facilities
  for (const roomKey in facilities) {
    const room = facilities[roomKey as MowerRoomId]
    const slots = room.slots
    const isDorm = room.type === 'dormitory'
    for (let slotIndex = 0; slotIndex < slots.length; slotIndex++) {
      const slot = slots[slotIndex]!
      if (slot.occupant.kind === 'operator') {
        const opId = id(slot.occupant.operatorId)
        occupied.set(opId, { roomId: room.roomId, slotIndex, role: 'main', operatorId: opId })
      }
      if (!isDorm && slot.replacements.length > 0) {
        for (let r = 0; r < slot.replacements.length; r++) {
          const ref = slot.replacements[r]!
          if (!isOrdinaryReplacementCandidate(ref, room.type)) continue
          const repId = id(ref)
          occupied.set(repId, { roomId: room.roomId, slotIndex, role: 'backup', operatorId: repId })
        }
      }
    }
  }
  const workaholicSet = new Set<string>()
  const workaholics = ws.mainPlan.conf.workaholic
  for (let i = 0; i < workaholics.length; i++) workaholicSet.add(id(workaholics[i]!))
  return { occupied, workaholicSet }
}

/** Reuse each legal room footprint, but reserve currently free seats in both shifts. */
function remapFree(
  ws: RosterWorkspace,
  original: CombinationVariant,
  role: RosterRole,
  locks: AllocationLocks,
  state: AllocationState,
  variantWorkaholicIds?: ReadonlySet<string>,
): CombinationVariant | null {
  const { occupied, workaholicSet } = state
  const placements: CombinationPlacement[] = []
  let allOccupied = true
  for (let pi = 0; pi < original.placements.length; pi++) {
    const p = original.placements[pi]!
    const room = ws.mainPlan.facilities[p.roomId]
    const actualRole: RosterRole = room.type === 'dormitory' || isStationaryPresence(ws, original, p) ? 'main' : role
    const existing = occupied.get(p.operatorId)
    if (locks.lockedOperators?.has(p.operatorId) && (!existing || existing.roomId !== p.roomId || existing.role !== actualRole)) return null
    if (existing && (existing.roomId !== p.roomId || existing.role !== actualRole)) return null
    if (actualRole === 'backup' && (!isOrdinaryReplacementCandidate(p.operatorId, room.type) ||
      (locks.requireWarmupExhaustion && isWarmupOperatorInFacility(p.operatorId, room.type, locks.warmupInventory!)) ||
      (variantWorkaholicIds !== undefined && variantWorkaholicIds.has(p.operatorId)))) return null
    let index = existing?.slotIndex ?? -1
    if (index < 0) {
      const slots = room.slots
      for (let idx = 0; idx < slots.length; idx++) {
        if (locks.lockedPositions?.has(`${room.roomId}:${idx}`)) continue
        let alreadyTaken = false
        for (let a = 0; a < placements.length; a++) {
          const prev = placements[a]!
          if (prev.roomId === room.roomId && prev.slotIndex === idx && prev.role === actualRole) {
            alreadyTaken = true
            break
          }
        }
        if (alreadyTaken) continue
        const slot = slots[idx]!
        if (actualRole === 'main') {
          if ((slot.occupant.kind === 'empty' || slot.occupant.kind === 'free') && !slot.replacements.length) {
            index = idx
            break
          }
        } else {
          if (!slot.replacements.length && slot.occupant.kind !== 'current' &&
            !(locks.preservePassiveAuxiliaryPrimary && original.definitionId !== 'singleton' && isPassiveAuxiliarySlot(room.roomId, slot.groupId)) &&
            !(slot.occupant.kind === 'operator' && workaholicSet.has(id(slot.occupant.operatorId)))) {
            index = idx
            break
          }
        }
      }
    }
    if (index < 0 || (locks.lockedPositions?.has(`${room.roomId}:${index}`) && !existing)) return null
    if (!existing) allOccupied = false
    placements.push({ ...p, slotIndex: index, role: actualRole })
  }
  if (allOccupied) return null
  return { ...original, id: `${original.id}:${role}`, placements }
}

/** Suppression teams cannot complete vacant seats with ordinary zero-efficiency fillers.
 * Partial cores remain in the evaluated pool; allocation uses their fully enumerated
 * legal crew for the chosen facility capacity.
 */
export function hasCompleteRestrictedProduction(base: RosterWorkspace, variant: CombinationVariant): boolean {
  const whitelist = ATOMIC_WHITELIST_IDS.get(variant.definitionId)
  if (!whitelist) return true
  const coreSet = new Set(variant.coreOperatorIds)
  const roomIds = new Set<CombinationPlacement['roomId']>()
  for (let i = 0; i < variant.placements.length; i++) {
    const p = variant.placements[i]!
    if (base.mainPlan.facilities[p.roomId].type === 'manufacture') roomIds.add(p.roomId)
  }
  for (const roomId of roomIds) {
    const room = base.mainPlan.facilities[roomId]
    const crew = new Set<string>()
    for (let i = 0; i < room.slots.length; i++) {
      const occ = room.slots[i]!.occupant
      if (occ.kind === 'operator') crew.add(id(occ.operatorId))
    }
    for (let i = 0; i < variant.placements.length; i++) {
      const p = variant.placements[i]!
      if (p.roomId === roomId) crew.add(p.operatorId)
    }
    if (crew.size !== facilityCapacity(room.type, room.level)) return false
    for (const operator of crew) {
      if (!coreSet.has(operator) && !whitelist.has(operator)) return false
    }
  }
  return true
}

/** First branch follows measured ranking; later branches explore complete alternative cores. */
export function allocateCombinationSkeleton(base: RosterWorkspace, pool: CombinationPool, branch: number, locks: AllocationLocks = {}, preferredVariant?: CombinationVariant): CombinationAllocation {
  if (locks.requireWarmupExhaustion && !locks.warmupInventory) throw new Error('暖机耗尽策略需要实际干员库存 warmupInventory')
  let workspace = cloneWorkspace(base)
  const variants: CombinationVariant[] = []
  const usable = pool.values.filter(v => v.status === 'evaluated' && hasCompleteRestrictedProduction(base, v.variant))
  const families = [...new Map(usable.map(v => [v.variant.definitionId, v.variant.definitionId])).keys()]
  const forced = preferredVariant ? usable.find(v => v.variant.id === preferredVariant.id) :
    branch > 0 ? usable.find(v => v.variant.definitionId === families[(branch - 1) % Math.max(1, families.length)]) : undefined
  const ranked = forced ? [forced, ...usable.filter(v => v !== forced)] : usable
  const workaholicByVariant = new Map<CombinationVariant, Set<string>>()
  for (let i = 0; i < ranked.length; i++) {
    const v = ranked[i]!.variant
    if (v.policy.workaholic?.length) {
      workaholicByVariant.set(v, new Set(v.policy.workaholic.map(id)))
    }
  }
  let state = buildAllocationState(workspace)
  for (const role of ['main', 'backup'] as const) for (let i = 0; i < ranked.length; i++) {
    const value = ranked[i]!
    const variant = remapFree(workspace, value.variant, role, locks, state, workaholicByVariant.get(value.variant))
    if (!variant) continue
    const placed = applyCombinationVariant(workspace, variant)
    if (!placed) continue
    if (!groupVariant(placed, variant, locks)) continue
    if (!preservesLocks(workspace, placed, locks)) continue
    workspace = placed
    variants.push(variant)
    state = buildAllocationState(workspace)
  }
  return { workspace, variants }
}

/** The two static snapshots are search features, not an estimate of work/rest occupancy. */
export function completeShiftScores(ws: RosterWorkspace, inventory: OperatorInventory): { main: number; backup: number; mean: number } | undefined {
  const records = cachedInventoryOperatorRecords(inventory)
  const scores: number[] = []
  for (const role of ['main', 'backup'] as const) {
    const config = projectRosterConfig(role === 'main' ? ws : shiftSnapshot(ws, role))
    config.operatorRecords = records
    const value = projectControlOutput(config)
    if (!value.complete || !Number.isFinite(value.daily.score)) return undefined
    scores.push(value.daily.score)
  }
  return { main: scores[0]!, backup: scores[1]!, mean: (scores[0]! + scores[1]!) / 2 }
}

/** Score both complete shift snapshots, including the opportunity cost of support stations. */
export function completeShiftScore(ws: RosterWorkspace, inventory: OperatorInventory): number | undefined {
  return completeShiftScores(ws, inventory)?.mean
}

function actor(ws: RosterWorkspace, p: CombinationPlacement): string | undefined {
  const room = ws.mainPlan.facilities[p.roomId], slot = room.slots[p.slotIndex]!
  return p.role === 'main' ? slot.occupant.kind === 'operator' ? id(slot.occupant.operatorId) : undefined :
    physicalBackupOperatorIds(room, slot)[0]
}
function put(ws: RosterWorkspace, p: CombinationPlacement, operator: string | undefined): void {
  const room = ws.mainPlan.facilities[p.roomId], slot = room.slots[p.slotIndex]!
  if (p.role === 'main') slot.occupant = operator ? { kind: 'operator', operatorId: id(operator) } : { kind: room.type === 'dormitory' ? 'free' : 'empty' }
  else slot.replacements = [...slot.replacements.filter(ref => !isOrdinaryReplacementCandidate(ref, room.type)), ...(operator ? [id(operator)] : [])]
}
function canMove(ws: RosterWorkspace, inventory: OperatorInventory, operator: string, p: CombinationPlacement, fromType?: string, locks: AllocationLocks = {}): boolean {
  const room = ws.mainPlan.facilities[p.roomId]
  return (p.role !== 'backup' || isOrdinaryReplacementCandidate(operator, room.type)) &&
    (!locks.requireWarmupExhaustion || p.role !== 'backup' || room.type === 'dormitory' || !isWarmupOperatorInFacility(operator, room.type, inventory)) &&
    (room.type === fromType || room.type === 'dormitory' || Boolean(cachedInventoryOperatorRecords(inventory)[id(operator)]?.skills.some(s => s.roomType === skillTypes[room.type])))
}

/** Recombine already allocated actors transactionally; outgoing actors take their vacated seats. */
export function regroupCombination(ws: RosterWorkspace, inventory: OperatorInventory, original: CombinationVariant, role: RosterRole, locks: AllocationLocks = {}): RosterWorkspace | null {
  const desired = original.placements.map(p => ({ ...p, role: ws.mainPlan.facilities[p.roomId].type === 'dormitory' || isStationaryPresence(ws, original, p) ? 'main' as const : role }))
  if (locks.requireWarmupExhaustion && desired.some(p => p.role === 'backup' && isWarmupOperatorInFacility(p.operatorId, ws.mainPlan.facilities[p.roomId].type, inventory))) return null
  if (desired.some(p => actor(ws, p) !== p.operatorId && (locks.lockedPositions?.has(key(p)) || locks.lockedOperators?.has(p.operatorId)))) return null
  if (desired.every(p => actor(ws, p) === p.operatorId)) return null
  const draft = cloneWorkspace(ws)
  const permanent = new Set(draft.mainPlan.conf.workaholic.map(id))
  for (const target of desired) {
    const outgoing = actor(draft, target)
    if (outgoing === target.operatorId) continue
    if (outgoing && (locks.lockedOperators?.has(id(outgoing)) || permanent.has(id(outgoing)) || locks.protectedCombinationOperators?.has(id(outgoing)))) return null
    let source: CombinationPlacement | undefined
    for (const room of Object.values(draft.mainPlan.facilities)) room.slots.forEach((slot, slotIndex) => {
      if (slot.occupant.kind === 'operator' && id(slot.occupant.operatorId) === target.operatorId) source = { roomId: room.roomId, slotIndex, role: 'main', operatorId: target.operatorId }
      if (physicalBackupOperatorIds(room, slot).includes(target.operatorId)) source = { roomId: room.roomId, slotIndex, role: 'backup', operatorId: target.operatorId }
    })
    if (source && (locks.lockedPositions?.has(key(source)) || permanent.has(target.operatorId) ||
      locks.protectedCombinationOperators?.has(target.operatorId) || outgoing && !canMove(draft, inventory, outgoing, source, draft.mainPlan.facilities[target.roomId].type, locks))) return null
    // A reserved special order operator cannot become an ordinary production member.
    if (target.role === 'backup' && !isOrdinaryReplacementCandidate(target.operatorId, draft.mainPlan.facilities[target.roomId].type)) return null
    if (source) put(draft, source, outgoing)
    put(draft, target, target.operatorId)
  }
  const physicalSeen = new Set<string>()
  for (const room of Object.values(draft.mainPlan.facilities)) {
    for (let i = 0; i < room.slots.length; i++) {
      const slot = room.slots[i]!
      if (slot.occupant.kind === 'operator') {
        const opId = id(slot.occupant.operatorId)
        if (physicalSeen.has(opId)) return null
        physicalSeen.add(opId)
      }
      if (room.type !== 'dormitory' && slot.replacements.length > 0) {
        for (let r = 0; r < slot.replacements.length; r++) {
          const ref = slot.replacements[r]!
          if (!isOrdinaryReplacementCandidate(ref, room.type)) continue
          const repId = id(ref)
          if (physicalSeen.has(repId)) return null
          physicalSeen.add(repId)
        }
      }
    }
  }
  const production = Object.values(draft.mainPlan.facilities).filter(room => room.level > 0 && (room.type === 'manufacture' || room.type === 'trading'))
  const activeSet = new Set<string>()
  for (let i = 0; i < production.length; i++) {
    const slots = production[i]!.slots
    for (let s = 0; s < slots.length; s++) {
      const occ = slots[s]!.occupant
      if (occ.kind === 'operator') activeSet.add(id(occ.operatorId))
    }
  }
  let rankedActive: string[] | undefined
  for (const dorm of Object.values(draft.mainPlan.facilities)) {
    if (dorm.type !== 'dormitory') continue
    for (let index = 0; index < dorm.slots.length; index++) {
      const slot = dorm.slots[index]!
      if (slot.occupant.kind !== 'operator' || id(slot.occupant.operatorId) !== FIAMMETTA_ID || slot.replacements.every(ref => activeSet.has(id(ref)))) continue
      if (locks.lockedPositions?.has(`${dorm.roomId}:${index}`) || locks.lockedOperators?.has(FIAMMETTA_ID)) return null
      rankedActive ??= production.map(room => ({ room,
        perCapita: (productionTeamTheory(draft, inventory, room.roomId) ?? -Infinity) / Math.max(1, room.slots.filter(s => s.occupant.kind === 'operator').length) }))
        .sort((a, b) => b.perCapita - a.perCapita)
        .flatMap(({ room }) => room.slots.flatMap(s => s.occupant.kind === 'operator' ? [id(s.occupant.operatorId)] : []))
      const size = Math.min(3, slot.replacements.length)
      const valid = slot.replacements.filter(ref => activeSet.has(id(ref)))
      slot.replacements = [...valid, ...rankedActive.filter(ref => !valid.some(v => id(v) === ref))].slice(0, size)
    }
  }
  if (!groupVariant(draft, { ...original, placements: desired }, locks)) return null
  if (!preservesLocks(ws, draft, locks)) return null
  return draft
}

/** Swap the complete physical shift footprint, including linked support and refresh references. */
function swapProductionShift(ws: RosterWorkspace, inventory: OperatorInventory, roomId: CombinationPlacement['roomId'], locks: AllocationLocks): { workspace?: RosterWorkspace; reason?: string } {
  const room = ws.mainPlan.facilities[roomId], groups = new Set(room.slots.map(s => s.groupId).filter(Boolean))
  const positions: CombinationPlacement[] = []
  for (const other of Object.values(ws.mainPlan.facilities)) if (other.type !== 'dormitory') other.slots.forEach((slot, slotIndex) => {
    if (other.roomId === room.roomId || slot.groupId && groups.has(slot.groupId)) positions.push({ roomId: other.roomId, slotIndex, role: 'main', operatorId: '' })
  })
  if (positions.some(p => locks.lockedPositions?.has(key(p)) || [actor(ws, p), actor(ws, { ...p, role: 'backup' })].some(op => op && locks.lockedOperators?.has(id(op))))) return { reason: '用户锁定阻止整组互换' }
  const draft = cloneWorkspace(ws), swapped = new Map<string, string>()
  const workaholicSet = new Set(draft.mainPlan.conf.workaholic.map(id))
  for (const p of positions) {
    const a = actor(draft, p), b = actor(draft, { ...p, role: 'backup' })
    if (a && workaholicSet.has(id(a))) continue
    if (!a || !b || !canMove(draft, inventory, a, { ...p, role: 'backup' }, draft.mainPlan.facilities[p.roomId].type, locks)) return { reason: locks.requireWarmupExhaustion ? '主替人数、常驻或暖机耗尽策略约束阻止整组互换' : '主替人数或常驻人员约束阻止整组互换' }
    put(draft, p, b); put(draft, { ...p, role: 'backup' }, a); swapped.set(id(a), id(b))
  }
  for (const dorm of Object.values(draft.mainPlan.facilities)) {
    if (dorm.type !== 'dormitory') continue
    for (const slot of dorm.slots) {
      if (slot.occupant.kind === 'operator' && id(slot.occupant.operatorId) === FIAMMETTA_ID) slot.replacements = slot.replacements.map(ref => swapped.get(id(ref)) ?? ref)
    }
  }
  if (!preservesLocks(ws, draft, locks)) return { reason: '用户锁定的特殊换班目标阻止互换' }
  if (!preservesFormedCombinations(ws, draft, inventory)) return { reason: '互换会拆开已成型的核心组合' }
  return { workspace: draft }
}

/** A linked trade/manufacture unit is one choice: compare its whole hourly output, not isolated components. */
function normalizeProductionOutputShifts(ws: RosterWorkspace, inventory: OperatorInventory, locks: AllocationLocks): string[] {
  const rooms = Object.values(ws.mainPlan.facilities).filter(r => ['manufacture', 'trading'].includes(r.type) && r.level > 0)
  const reasons = new Map<string, string>()
  for (let pass = 0; pass < Math.max(1, rooms.length * 2); pass++) {
    const current = productionWorkspaceHourlyScore(ws, inventory)
    if (current === undefined) return ['完整联动组的每小时产出未能量化，保留已验证排班']
    let best: RosterWorkspace | undefined, bestScore = current
    for (const room of rooms) {
      const swap = swapProductionShift(ws, inventory, room.roomId, locks)
      if (!swap.workspace) { reasons.set(room.roomId, swap.reason!); continue }
      const score = productionWorkspaceHourlyScore(swap.workspace, inventory)
      if (score !== undefined && score > bestScore + 1e-7) { best = swap.workspace; bestScore = score }
    }
    if (!best) break
    Object.assign(ws, best)
  }
  const current = productionWorkspaceHourlyScore(ws, inventory)
  if (current === undefined) return ['完整联动组的每小时产出未能量化，保留已验证排班']
  return rooms.flatMap(room => {
    const alternate = productionWorkspaceHourlyScore(shiftSnapshot(ws, 'backup', room.roomId), inventory)
    return alternate !== undefined && alternate > current + 1e-7
      ? [`${room.roomId} 所在完整联动组替班每小时加权产出较高，${reasons.get(room.roomId) ?? '排序搜索达到有限预算，保留已验证排班'}`] : []
  })
}

/** Every swap preserves the cross-room group; higher complete production teams enter main. */
export function normalizeProductionShifts(ws: RosterWorkspace, inventory: OperatorInventory, locks: AllocationLocks = {}, comparison: 'per-capita' | 'hourly-output' = 'per-capita'): string[] {
  if (comparison === 'hourly-output') return normalizeProductionOutputShifts(ws, inventory, locks)
  const rooms = Object.values(ws.mainPlan.facilities).filter(r => ['manufacture', 'trading'].includes(r.type) && r.level > 0)
  const values = (draft: RosterWorkspace) => rooms.map(room => {
    const mainRoom = draft.mainPlan.facilities[room.roomId], backup = shiftSnapshot(draft, 'backup', room.roomId)
    const count = mainRoom.slots.filter(s => s.occupant.kind === 'operator').length
    const backupCount = backup.mainPlan.facilities[room.roomId].slots.filter(s => s.occupant.kind === 'operator').length
    const main = productionTeamTheory(draft, inventory, room.roomId), relief = productionTeamTheory(backup, inventory, room.roomId)
    return { roomId: room.roomId, count, backupCount,
      gap: main === undefined || relief === undefined || !count || !backupCount ? undefined : relief / backupCount - main / count }
  })
  const reasons = new Map<string, string>()
  // Support changes may affect rooms visited earlier. Re-evaluate the complete base
  // after every accepted swap, rather than marking an entire group as processed.
  for (let pass = 0; pass < Math.max(1, rooms.length * 2); pass++) {
    const before = values(ws), deficit = before.reduce((sum, v) => sum + Math.max(0, v.gap ?? 0), 0)
    let changed = false
    for (const value of before.filter(v => v.gap !== undefined && v.gap > 1e-9).sort((a, b) => b.gap! - a.gap!)) {
      const room = ws.mainPlan.facilities[value.roomId], groups = new Set(room.slots.map(s => s.groupId).filter(Boolean))
      const positions: CombinationPlacement[] = []
      for (const other of Object.values(ws.mainPlan.facilities)) if (other.type !== 'dormitory') other.slots.forEach((slot, slotIndex) => {
        if (other.roomId === room.roomId || slot.groupId && groups.has(slot.groupId)) positions.push({ roomId: other.roomId, slotIndex, role: 'main', operatorId: '' })
      })
      if (positions.some(p => locks.lockedPositions?.has(key(p)) || [actor(ws, p), actor(ws, { ...p, role: 'backup' })].some(op => op && locks.lockedOperators?.has(id(op))))) {
        reasons.set(room.roomId, '用户锁定阻止主替互换'); continue
      }
      const draft = cloneWorkspace(ws), swapped = new Map<string, string>()
      const workaholicSet = new Set(draft.mainPlan.conf.workaholic.map(id))
      let valid = value.count === value.backupCount
      for (const p of positions) {
        const a = actor(draft, p), b = actor(draft, { ...p, role: 'backup' })
        if (a && workaholicSet.has(id(a))) continue
        if (!a || !b || !canMove(draft, inventory, a, { ...p, role: 'backup' }, draft.mainPlan.facilities[p.roomId].type, locks)) { valid = false; break }
        put(draft, p, b); put(draft, { ...p, role: 'backup' }, a); swapped.set(id(a), id(b))
      }
      if (!valid) { reasons.set(room.roomId, locks.requireWarmupExhaustion ? '主替人数、常驻或暖机耗尽策略约束阻止整组互换' : '主替人数或常驻人员约束阻止整组互换'); continue }
      // Fiammetta's special targets refer to active primary workers, not their
      // newly departed relief counterparts. Update before simulation or rollback.
      for (const dorm of Object.values(draft.mainPlan.facilities)) {
        if (dorm.type !== 'dormitory') continue
        for (const slot of dorm.slots) {
          if (slot.occupant.kind === 'operator' && id(slot.occupant.operatorId) === FIAMMETTA_ID) slot.replacements = slot.replacements.map(ref => swapped.get(id(ref)) ?? ref)
        }
      }
      if (!preservesLocks(ws, draft, locks)) { reasons.set(room.roomId, '用户锁定的特殊换班目标阻止互换'); continue }
      const after = values(draft), target = after.find(v => v.roomId === room.roomId)!
      const nextDeficit = after.reduce((sum, v) => sum + Math.max(0, v.gap ?? 0), 0)
      if (target.gap === undefined || target.gap > 1e-9 || nextDeficit >= deficit - 1e-9 || after.some(v => {
        const old = before.find(o => o.roomId === v.roomId)!
        return old.gap !== undefined && old.gap <= 1e-9 && (v.gap === undefined || v.gap > 1e-9)
      })) { reasons.set(room.roomId, '跨站联动的主替排序冲突，保留完整组合'); continue }
      Object.assign(ws, draft); changed = true; break
    }
    if (!changed) break
  }
  return values(ws).filter(v => v.gap !== undefined && v.gap > 1e-9)
    .map(v => `${v.roomId} 替班人均较高，${reasons.get(v.roomId) ?? '排序搜索达到有限预算，保留已验证排班'}`)
}

/** Bounded joint refinement, after all logical variants have been enumerated and evaluated. */
export function refineCombinationAllocation(ws: RosterWorkspace, inventory: OperatorInventory, pool: CombinationPool, locks: AllocationLocks = {}, budget = 160): { workspace: RosterWorkspace; diagnostics: string[]; evaluated: number } {
  let workspace = cloneWorkspace(ws), score = completeShiftScore(workspace, inventory)
  let evaluated = 0, changed = true
  const tried = new Set<string>()
  while (changed && score !== undefined && evaluated < budget) {
    changed = false
    const protectedCombinationOperators = activeCombinationCoreIds(workspace, pool)
    for (const value of pool.values) {
      if (value.status !== 'evaluated') continue
      for (const role of ['main', 'backup'] as const) {
        const trialKey = `${value.variant.id}:${role}:${score}`
        if (tried.has(trialKey)) continue
        tried.add(trialKey)
        const draft = regroupCombination(workspace, inventory, value.variant, role, { ...locks, protectedCombinationOperators })
        if (!draft) continue
        evaluated++
        const next = completeShiftScore(draft, inventory)
        const preference = compareWorkspacePreference(draft, workspace)
        if (next !== undefined && (preference > 0 || preference === 0 && next > score + 1e-7)) { workspace = draft; score = next; changed = true; break }
        if (evaluated >= budget) break
      }
      if (changed || evaluated >= budget) break
    }
  }
  const diagnostics = normalizeProductionShifts(workspace, inventory, locks)
  if (evaluated >= budget) diagnostics.push(`再组合验证达到 ${budget} 次完整主替评估预算；改动遵守组合优先级，同优先级时提高整体静态效率，尚未穷尽全局分配`)
  return { workspace, diagnostics, evaluated }
}

/** Core presence alone protects a formed combination; optional members are gap fillers. */
export function activeCombinationCoreIds(ws: RosterWorkspace, pool: CombinationPool): Set<string> {
  const mainByRoom = new Map<MowerRoomId, Set<string>>()
  const backupByRoom = new Map<MowerRoomId, Set<string>>()
  for (const room of Object.values(ws.mainPlan.facilities)) {
    const mainSet = new Set<string>()
    const backupSet = new Set<string>()
    for (let i = 0; i < room.slots.length; i++) {
      const slot = room.slots[i]!
      if (slot.occupant.kind === 'operator') mainSet.add(id(slot.occupant.operatorId))
      const firstBackup = physicalBackupOperatorIds(room, slot)[0]
      if (firstBackup) backupSet.add(firstBackup)
    }
    mainByRoom.set(room.roomId, mainSet)
    backupByRoom.set(room.roomId, backupSet)
  }
  const cores = new Set<string>()
  for (let i = 0; i < pool.values.length; i++) {
    const value = pool.values[i]!
    if (value.status !== 'evaluated') continue
    const coreSet = new Set(value.variant.coreOperatorIds)
    const core = value.variant.placements.filter(p => coreSet.has(p.operatorId))
    if (!core.length) continue
    for (const role of ['main', 'backup'] as const) {
      let ok = true
      for (let c = 0; c < core.length; c++) {
        const p = core[c]!
        const set = role === 'main' || ws.mainPlan.facilities[p.roomId].type === 'dormitory'
          ? mainByRoom.get(p.roomId) : backupByRoom.get(p.roomId)
        if (!set?.has(p.operatorId)) { ok = false; break }
      }
      if (ok) {
        for (let c = 0; c < core.length; c++) cores.add(core[c]!.operatorId)
      }
    }
  }
  return cores
}

/** Labels are derived from final placements, never retained after the combination is broken. */
export function appliedMainCombinations(ws: RosterWorkspace, pool: CombinationPool): string[] {
  const mainByRoom = new Map<MowerRoomId, Set<string>>()
  for (const room of Object.values(ws.mainPlan.facilities)) {
    const set = new Set<string>()
    for (let i = 0; i < room.slots.length; i++) {
      const occ = room.slots[i]!.occupant
      if (occ.kind === 'operator') set.add(id(occ.operatorId))
    }
    mainByRoom.set(room.roomId, set)
  }
  const result = new Set<string>()
  for (let i = 0; i < pool.values.length; i++) {
    const value = pool.values[i]!
    const coreSet = new Set(value.variant.coreOperatorIds)
    let ok = true
    for (let pIdx = 0; pIdx < value.variant.placements.length; pIdx++) {
      const p = value.variant.placements[pIdx]!
      if (!coreSet.has(p.operatorId)) continue
      if (!mainByRoom.get(p.roomId)?.has(p.operatorId)) { ok = false; break }
    }
    if (ok) result.add(value.variant.definitionId)
  }
  return ATOMIC_UNITS.filter(unit => result.has(unit.id)).map(unit => unit.id)
}
