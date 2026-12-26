import type { OperatorInventory } from '../domain/operatorInventory'
import { MOWER_OUTPUT_ROOM_IDS, MOWER_ROOM_IDS, type MowerFacilityType, type MowerRoomId, type RosterWorkspace } from '../domain/roster'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { isOrdinaryReplacementCandidate, isPassiveAuxiliarySlot } from '../scheduler/scheduleAdapter'
import { projectBackupShiftConfig, projectRosterConfig } from './rosterProjection'
import { projectControlOutputFast } from './controlImpact'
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

const ROOM_COUNT = MOWER_ROOM_IDS.length
const ROOM_INDEX = new Map<string, number>()
for (let i = 0; i < ROOM_COUNT; i++) ROOM_INDEX.set(MOWER_ROOM_IDS[i]!, i)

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

const POLICY_CONF_PAIRS = [
  ['exhaustRequire', 'exhaust_require'],
  ['restInFull', 'rest_in_full'],
  ['restingPriorityLow', 'resting_priority'],
  ['restingPriorityHigh', 'ope_resting_priority'],
  ['workaholic', 'workaholic'],
] as const

export function applyCombinationPolicy(ws: RosterWorkspace, policy: AtomicUnitConfPolicy): void {
  const conf = ws.mainPlan.conf
  for (let p = 0; p < POLICY_CONF_PAIRS.length; p++) {
    const [source, target] = POLICY_CONF_PAIRS[p]!
    const added = policy[source]
    const existing = conf[target]
    if (!added?.length) {
      if (existing.length === 0) continue
      const seen = new Set<string>()
      const out: string[] = []
      for (let i = 0; i < existing.length; i++) {
        const resolved = id(existing[i]!)
        if (!seen.has(resolved)) { seen.add(resolved); out.push(resolved) }
      }
      conf[target] = out
    } else if (existing.length === 0 && added.length === 1) {
      conf[target] = [id(added[0]!)]
    } else {
      const seen = new Set<string>()
      const out: string[] = []
      for (let i = 0; i < existing.length; i++) {
        const resolved = id(existing[i]!)
        if (!seen.has(resolved)) { seen.add(resolved); out.push(resolved) }
      }
      for (let i = 0; i < added.length; i++) {
        const resolved = id(added[i]!)
        if (!seen.has(resolved)) { seen.add(resolved); out.push(resolved) }
      }
      conf[target] = out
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
  const facilities = ws.mainPlan.facilities
  const wsWorkaholic = ws.mainPlan.conf.workaholic
  const varWorkaholic = variant.policy.workaholic
  let permanent: Set<string> | undefined
  if (wsWorkaholic.length > 0 || (varWorkaholic && varWorkaholic.length > 0)) {
    permanent = new Set<string>()
    for (let i = 0; i < wsWorkaholic.length; i++) permanent.add(id(wsWorkaholic[i]!))
    if (varWorkaholic) {
      for (let i = 0; i < varWorkaholic.length; i++) permanent.add(id(varWorkaholic[i]!))
    }
  }
  // Permanent support keeps its station without acquiring an ordinary rest group.
  // Existing user groups stay on their slots and retain their configured semantics.
  const positions: CombinationPlacement[] = []
  const vPlacements = variant.placements
  for (let i = 0; i < vPlacements.length; i++) {
    const p = vPlacements[i]!
    if (facilities[p.roomId].type !== 'dormitory' && (!permanent || !permanent.has(p.operatorId)) && !isStationaryPresence(ws, variant, p)) {
      positions.push(p)
    }
  }
  if (locks.preservePassiveAuxiliaryPrimary && variant.definitionId !== 'singleton') {
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i]!
      if (p.role === 'backup' && isPassiveAuxiliarySlot(p.roomId, facilities[p.roomId].slots[p.slotIndex]!.groupId)) return false
    }
  }
  const hasLocks = Boolean(locks.lockedPositions?.size || locks.lockedOperators?.size)
  const frozen = (roomId: CombinationPlacement['roomId'], slotIndex: number): boolean => {
    if (!hasLocks) return false
    if (locks.lockedPositions?.has(`${roomId}:${slotIndex}`)) return true
    if (!locks.lockedOperators?.size) return false
    const room = facilities[roomId]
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
  let protectedGroups: Set<string> | undefined
  if (hasLocks) {
    protectedGroups = new Set<string>()
    for (const roomKey in facilities) {
      const room = facilities[roomKey as MowerRoomId]
      const slots = room.slots
      for (let index = 0; index < slots.length; index++) {
        const g = slots[index]!.groupId
        if (g && frozen(room.roomId, index)) protectedGroups.add(g)
      }
    }
  }
  let singleOldGroup: string | undefined
  let anchorGroup: string | undefined
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i]!
    const g = facilities[p.roomId].slots[p.slotIndex]!.groupId
    if (!g) continue
    if (singleOldGroup === undefined) {
      singleOldGroup = g
    } else if (singleOldGroup !== g) {
      return false
    }
    if (hasLocks && anchorGroup === undefined && frozen(p.roomId, p.slotIndex)) {
      anchorGroup = g
    }
  }
  const group = anchorGroup ?? singleOldGroup ?? `组合_${variant.definitionId}_${positions.map(p => key(p)).join('_')}`
  if (variant.definitionId !== 'singleton') {
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i]!
      const slot = facilities[p.roomId].slots[p.slotIndex]!
      if (!frozen(p.roomId, p.slotIndex) && (!slot.groupId || !protectedGroups?.has(slot.groupId))) slot.groupId = group
    }
  }
  // Presence support remains stationed in both shifts; it is not a working shift group.
  for (let i = 0; i < vPlacements.length; i++) {
    const p = vPlacements[i]!
    if (facilities[p.roomId].type === 'dormitory') {
      const slot = facilities[p.roomId].slots[p.slotIndex]!
      if (!frozen(p.roomId, p.slotIndex)) slot.dormitoryResident = true
    }
  }
  applyCombinationPolicy(ws, variant.policy)
  return !locks.enforceRecoveryCapacity || recoveryGroupCapacityIssues(ws, true).length === 0
}

interface AllocationState {
  occRoomIdx: Int8Array
  occRoleBit: Int8Array
  occSlotIdx: Int8Array
  opIsWorkaholic: Uint8Array
  opIsLocked: Uint8Array
  workaholicSet: Set<string>
  freeMainSlots: number[][]
  freeBackupSlotsAll: number[][]
  freeBackupSlotsNonPassive: number[][]
  slotGroups: (string | null)[][]
  slotIsPassiveAux: Uint8Array[]
  hasFreeMainMask: number
  hasFreeBackupAllMask: number
  hasFreeBackupNonPassiveMask: number
}

const META_FLAG_WHITELIST = 1
const META_FLAG_SINGLETON = 2
const META_FLAG_BACKUP_ALLOWED = 4
const META_FLAG_HAS_DUP_OP = 8

interface UsableCacheEntry {
  usableIndices: Int32Array
  families: string[]
  posByVariantId: Map<string, number>
  firstPosByFamily: Map<string, number>
  backupIndicesNoWarmup: Int32Array
  backupIndicesByInv: WeakMap<OperatorInventory, Int32Array>
}

interface PoolPrepCache {
  layoutSig: string
  valuesLen: number
  opCount: number
  opIndexById: Map<string, number>
  variants: CombinationVariant[]
  vFlags: Uint8Array
  vRoomMask: Int32Array
  vForceMainRoomMask: Int32Array
  vRoleRoomMask: Int32Array
  vStart: Int32Array
  vLen: Uint8Array
  allRoomIdx: Int8Array
  allRoomBit: Int32Array
  allOpIdx: Int16Array
  allForceMain: Uint8Array
  allVarWorkaholic: Uint8Array
  allRoomType: MowerFacilityType[]
  warmupDisallowedByInv: WeakMap<OperatorInventory, Uint8Array>
  usableByManuSig: Map<string, UsableCacheEntry>
}

const poolPrepCache = new WeakMap<CombinationPool, PoolPrepCache>()

function getLayoutSignature(base: RosterWorkspace): string {
  const f = base.mainPlan.facilities
  let sig = ''
  for (let i = 0; i < MOWER_OUTPUT_ROOM_IDS.length; i++) {
    const r = f[MOWER_OUTPUT_ROOM_IDS[i]!]
    sig += r ? `${r.type[0]}${r.level}` : '0'
  }
  return sig
}

function getManufactureOccupancySignature(base: RosterWorkspace): string {
  const f = base.mainPlan.facilities
  let sig = ''
  for (let i = 0; i < MOWER_OUTPUT_ROOM_IDS.length; i++) {
    const r = f[MOWER_OUTPUT_ROOM_IDS[i]!]
    if (!r || r.type !== 'manufacture') continue
    sig += `${i}:${r.level}`
    const slots = r.slots
    for (let s = 0; s < slots.length; s++) {
      const occ = slots[s]!.occupant
      if (occ.kind === 'operator') sig += `,${id(occ.operatorId)}`
    }
    sig += ';'
  }
  return sig
}

function getPreparedPool(base: RosterWorkspace, pool: CombinationPool): PoolPrepCache {
  const layoutSig = getLayoutSignature(base)
  const cached = poolPrepCache.get(pool)
  if (cached && cached.layoutSig === layoutSig && cached.valuesLen === pool.values.length) {
    return cached
  }
  const facilities = base.mainPlan.facilities
  const values = pool.values
  const vTotal = values.length
  let evalCount = 0
  let totalPlacements = 0
  for (let i = 0; i < vTotal; i++) {
    const val = values[i]!
    if (val.status === 'evaluated') {
      evalCount++
      totalPlacements += val.variant.placements.length
    }
  }

  const variants: CombinationVariant[] = new Array(evalCount)
  const vFlags = new Uint8Array(evalCount)
  const vRoomMask = new Int32Array(evalCount)
  const vForceMainRoomMask = new Int32Array(evalCount)
  const vRoleRoomMask = new Int32Array(evalCount)
  const vStart = new Int32Array(evalCount)
  const vLen = new Uint8Array(evalCount)
  const allRoomIdx = new Int8Array(totalPlacements)
  const allRoomBit = new Int32Array(totalPlacements)
  const allOpIdx = new Int16Array(totalPlacements)
  const allForceMain = new Uint8Array(totalPlacements)
  const allVarWorkaholic = new Uint8Array(totalPlacements)
  const allRoomType: MowerFacilityType[] = new Array(totalPlacements)

  const opIndexById = new Map<string, number>()
  let opCount = 0
  let eIdx = 0
  let pCursor = 0

  for (let i = 0; i < vTotal; i++) {
    const val = values[i]!
    if (val.status !== 'evaluated') continue
    const v = val.variant
    const placements = v.placements
    const len = placements.length
    const workaholicList = v.policy.workaholic
    const workaholicIds = workaholicList && workaholicList.length > 0 ? new Set(workaholicList.map(id)) : undefined
    const boostIds = ATOMIC_PRESENCE_BOOST_IDS.get(v.definitionId)
    let backupBaseAllowed = true
    let hasDupOp = false
    let roomMask = 0
    let forceMainRoomMask = 0
    let roleRoomMask = 0

    variants[eIdx] = v
    vStart[eIdx] = pCursor
    vLen[eIdx] = len

    for (let pi = 0; pi < len; pi++) {
      const p = placements[pi]!
      const room = facilities[p.roomId]
      const rType = room.type
      const rIdx = ROOM_INDEX.get(p.roomId) ?? -1
      allRoomIdx[pCursor] = rIdx
      allRoomBit[pCursor] = rIdx >= 0 ? (1 << rIdx) : 0
      allRoomType[pCursor] = rType
      let opIdx = opIndexById.get(p.operatorId)
      if (opIdx === undefined) {
        opIdx = opCount++
        opIndexById.set(p.operatorId, opIdx)
      }
      if (!hasDupOp) {
        for (let prev = 0; prev < pi; prev++) {
          if (allOpIdx[pCursor - pi + prev] === opIdx) { hasDupOp = true; break }
        }
      }
      allOpIdx[pCursor] = opIdx
      const isVarWorkaholic = workaholicIds !== undefined && workaholicIds.has(p.operatorId)
      allVarWorkaholic[pCursor] = isVarWorkaholic ? 1 : 0
      const forceMain = rType === 'dormitory' || (boostIds !== undefined && (rType === 'factory' || rType === 'train') && boostIds.has(p.operatorId))
      allForceMain[pCursor] = forceMain ? 1 : 0
      if (rIdx >= 0) {
        const bit = 1 << rIdx
        roomMask |= bit
        if (forceMain) forceMainRoomMask |= bit
        else roleRoomMask |= bit
      }
      if (!forceMain && backupBaseAllowed) {
        if (!isOrdinaryReplacementCandidate(p.operatorId, rType) || isVarWorkaholic) {
          backupBaseAllowed = false
        }
      }
      pCursor++
    }

    let flags = 0
    if (ATOMIC_WHITELIST_IDS.has(v.definitionId)) flags |= META_FLAG_WHITELIST
    if (v.definitionId === 'singleton') flags |= META_FLAG_SINGLETON
    if (backupBaseAllowed) flags |= META_FLAG_BACKUP_ALLOWED
    if (hasDupOp) flags |= META_FLAG_HAS_DUP_OP
    vFlags[eIdx] = flags
    vRoomMask[eIdx] = roomMask
    vForceMainRoomMask[eIdx] = forceMainRoomMask
    vRoleRoomMask[eIdx] = roleRoomMask
    eIdx++
  }

  const entry: PoolPrepCache = {
    layoutSig,
    valuesLen: vTotal,
    opCount,
    opIndexById,
    variants,
    vFlags,
    vRoomMask,
    vForceMainRoomMask,
    vRoleRoomMask,
    vStart,
    vLen,
    allRoomIdx,
    allRoomBit,
    allOpIdx,
    allForceMain,
    allVarWorkaholic,
    allRoomType,
    warmupDisallowedByInv: new WeakMap(),
    usableByManuSig: new Map(),
  }
  poolPrepCache.set(pool, entry)
  return entry
}

function getWarmupDisallowedFlags(prep: PoolPrepCache, inventory: OperatorInventory): Uint8Array {
  let flags = prep.warmupDisallowedByInv.get(inventory)
  if (flags !== undefined) return flags
  const count = prep.variants.length
  const vFlags = prep.vFlags
  const vStart = prep.vStart
  const vLen = prep.vLen
  const allForceMain = prep.allForceMain
  const allRoomType = prep.allRoomType
  flags = new Uint8Array(count)
  for (let i = 0; i < count; i++) {
    if ((vFlags[i]! & META_FLAG_BACKUP_ALLOWED) === 0) { flags[i] = 1; continue }
    const placements = prep.variants[i]!.placements
    const start = vStart[i]!
    const len = vLen[i]!
    for (let pi = 0; pi < len; pi++) {
      const k = start + pi
      if (allForceMain[k]) continue
      if (isWarmupOperatorInFacility(placements[pi]!.operatorId, allRoomType[k]!, inventory)) {
        flags[i] = 1
        break
      }
    }
  }
  prep.warmupDisallowedByInv.set(inventory, flags)
  return flags
}

let pooledAllocationState: AllocationState | null = null
let pooledStateHadLockedOps = false

function acquireAllocationState(prep: PoolPrepCache, locks: AllocationLocks): AllocationState {
  const opCount = prep.opCount
  let state = pooledAllocationState
  if (state === null) {
    const freeMainSlots: number[][] = new Array(ROOM_COUNT)
    const freeBackupSlotsAll: number[][] = new Array(ROOM_COUNT)
    const freeBackupSlotsNonPassive: number[][] = new Array(ROOM_COUNT)
    const slotGroups: (string | null)[][] = new Array(ROOM_COUNT)
    const slotIsPassiveAux: Uint8Array[] = new Array(ROOM_COUNT)
    for (let i = 0; i < ROOM_COUNT; i++) {
      freeMainSlots[i] = []
      freeBackupSlotsAll[i] = []
      freeBackupSlotsNonPassive[i] = []
      slotGroups[i] = []
      slotIsPassiveAux[i] = new Uint8Array(0)
    }
    const cap = Math.max(opCount, 64)
    state = {
      occRoomIdx: new Int8Array(cap),
      occRoleBit: new Int8Array(cap),
      occSlotIdx: new Int8Array(cap),
      opIsWorkaholic: new Uint8Array(cap),
      opIsLocked: new Uint8Array(cap),
      workaholicSet: new Set<string>(),
      freeMainSlots,
      freeBackupSlotsAll,
      freeBackupSlotsNonPassive,
      slotGroups,
      slotIsPassiveAux,
      hasFreeMainMask: 0,
      hasFreeBackupAllMask: 0,
      hasFreeBackupNonPassiveMask: 0,
    }
    pooledAllocationState = state
    pooledStateHadLockedOps = false
  } else if (state.occRoomIdx.length < opCount) {
    const cap = Math.max(opCount, state.occRoomIdx.length * 2)
    state.occRoomIdx = new Int8Array(cap)
    state.occRoleBit = new Int8Array(cap)
    state.occSlotIdx = new Int8Array(cap)
    state.opIsWorkaholic = new Uint8Array(cap)
    state.opIsLocked = new Uint8Array(cap)
    pooledStateHadLockedOps = false
  } else if (pooledStateHadLockedOps) {
    state.opIsLocked.fill(0, 0, state.opIsLocked.length)
    pooledStateHadLockedOps = false
  }
  if (locks.lockedOperators && locks.lockedOperators.size > 0) {
    pooledStateHadLockedOps = true
    for (const opId of locks.lockedOperators) {
      const idx = prep.opIndexById.get(opId)
      if (idx !== undefined) state.opIsLocked[idx] = 1
    }
  }
  return state
}

function updateRoomAllocationState(
  state: AllocationState,
  ws: RosterWorkspace,
  rIdx: number,
  lockedPos: ReadonlySet<string> | undefined,
  hasLockedPos: boolean,
  opIndexById: Map<string, number>,
): void {
  const roomId = MOWER_ROOM_IDS[rIdx]!
  const room = ws.mainPlan.facilities[roomId]
  const mainFree = state.freeMainSlots[rIdx]!
  const backupAll = state.freeBackupSlotsAll[rIdx]!
  const backupNonPassive = state.freeBackupSlotsNonPassive[rIdx]!
  mainFree.length = 0
  backupAll.length = 0
  backupNonPassive.length = 0
  const bit = 1 << rIdx
  if (!room) {
    state.slotGroups[rIdx]!.length = 0
    state.hasFreeMainMask &= ~bit
    state.hasFreeBackupAllMask &= ~bit
    state.hasFreeBackupNonPassiveMask &= ~bit
    return
  }
  const slots = room.slots
  const sLen = slots.length
  const isDorm = room.type === 'dormitory'
  const canBePassive = roomId === 'factory' || roomId === 'train'
  const groups = state.slotGroups[rIdx]!
  groups.length = sLen
  let passiveArr = state.slotIsPassiveAux[rIdx]!
  if (passiveArr.length < sLen) {
    passiveArr = new Uint8Array(sLen)
    state.slotIsPassiveAux[rIdx] = passiveArr
  }
  const { occRoomIdx, occRoleBit, occSlotIdx, workaholicSet } = state
  const hasWorkaholics = workaholicSet.size > 0

  for (let slotIndex = 0; slotIndex < sLen; slotIndex++) {
    const slot = slots[slotIndex]!
    groups[slotIndex] = slot.groupId
    const isPassive = canBePassive && !slot.groupId
    passiveArr[slotIndex] = isPassive ? 1 : 0
    const occ = slot.occupant
    let occResolved: string | undefined
    if (occ.kind === 'operator') {
      occResolved = id(occ.operatorId)
      const opIdx = opIndexById.get(occResolved)
      if (opIdx !== undefined) {
        occRoomIdx[opIdx] = rIdx
        occRoleBit[opIdx] = 0
        occSlotIdx[opIdx] = slotIndex
      }
    }
    if (!isDorm && slot.replacements.length > 0) {
      for (let r = 0; r < slot.replacements.length; r++) {
        const ref = slot.replacements[r]!
        if (!isOrdinaryReplacementCandidate(ref, room.type)) continue
        const repId = id(ref)
        const opIdx = opIndexById.get(repId)
        if (opIdx !== undefined) {
          occRoomIdx[opIdx] = rIdx
          occRoleBit[opIdx] = 1
          occSlotIdx[opIdx] = slotIndex
        }
      }
    }
    if (hasLockedPos && lockedPos!.has(`${roomId}:${slotIndex}`)) continue
    if (slot.replacements.length === 0) {
      if (occ.kind === 'empty' || occ.kind === 'free') {
        mainFree.push(slotIndex)
      }
      if (occ.kind !== 'current' && !(occResolved !== undefined && hasWorkaholics && workaholicSet.has(occResolved))) {
        backupAll.push(slotIndex)
        if (!isPassive) {
          backupNonPassive.push(slotIndex)
        }
      }
    }
  }
  if (mainFree.length > 0) state.hasFreeMainMask |= bit
  else state.hasFreeMainMask &= ~bit
  if (backupAll.length > 0) state.hasFreeBackupAllMask |= bit
  else state.hasFreeBackupAllMask &= ~bit
  if (backupNonPassive.length > 0) state.hasFreeBackupNonPassiveMask |= bit
  else state.hasFreeBackupNonPassiveMask &= ~bit
}

function refreshAllocationState(state: AllocationState, ws: RosterWorkspace, locks: AllocationLocks, prep: PoolPrepCache): void {
  const opCount = prep.opCount
  state.occRoomIdx.fill(-1, 0, opCount)
  state.opIsWorkaholic.fill(0, 0, opCount)
  state.workaholicSet.clear()
  const workaholics = ws.mainPlan.conf.workaholic
  const opIndexById = prep.opIndexById
  for (let i = 0; i < workaholics.length; i++) {
    const wId = id(workaholics[i]!)
    state.workaholicSet.add(wId)
    const opIdx = opIndexById.get(wId)
    if (opIdx !== undefined) state.opIsWorkaholic[opIdx] = 1
  }
  state.hasFreeMainMask = 0
  state.hasFreeBackupAllMask = 0
  state.hasFreeBackupNonPassiveMask = 0
  const lockedPos = locks.lockedPositions
  const hasLockedPos = Boolean(lockedPos && lockedPos.size > 0)
  for (let rIdx = 0; rIdx < ROOM_COUNT; rIdx++) {
    updateRoomAllocationState(state, ws, rIdx, lockedPos, hasLockedPos, opIndexById)
  }
}

function updateAllocationStateForAccepted(
  state: AllocationState,
  ws: RosterWorkspace,
  locks: AllocationLocks,
  prep: PoolPrepCache,
  idx: number,
  variant: CombinationVariant,
): void {
  const opIndexById = prep.opIndexById
  const addedWorkaholics = variant.policy.workaholic
  let dirtyRoomsMask = 0
  if (addedWorkaholics && addedWorkaholics.length > 0) {
    for (let i = 0; i < addedWorkaholics.length; i++) {
      const wId = id(addedWorkaholics[i]!)
      if (!state.workaholicSet.has(wId)) {
        state.workaholicSet.add(wId)
        const opIdx = opIndexById.get(wId)
        if (opIdx !== undefined) {
          state.opIsWorkaholic[opIdx] = 1
          const prevRoom = state.occRoomIdx[opIdx]!
          if (prevRoom >= 0) dirtyRoomsMask |= 1 << prevRoom
        }
      }
    }
  }
  const start = prep.vStart[idx]!
  const len = prep.vLen[idx]!
  const allRoomIdx = prep.allRoomIdx
  for (let pi = 0; pi < len; pi++) {
    const rIdx = allRoomIdx[start + pi]!
    if (rIdx >= 0) dirtyRoomsMask |= 1 << rIdx
  }
  const lockedPos = locks.lockedPositions
  const hasLockedPos = Boolean(lockedPos && lockedPos.size > 0)
  for (let rIdx = 0; dirtyRoomsMask !== 0; rIdx++) {
    if ((dirtyRoomsMask & (1 << rIdx)) === 0) continue
    dirtyRoomsMask &= ~(1 << rIdx)
    updateRoomAllocationState(state, ws, rIdx, lockedPos, hasLockedPos, opIndexById)
  }
}

const usedMainScratch = new Int8Array(ROOM_COUNT)
const usedBackupScratch = new Int8Array(ROOM_COUNT)
const matchedSlotsScratch = new Int8Array(32)
const matchedRolesScratch = new Uint8Array(32)

/** Phase 2: allocate free seats and validate multi-slot capacity & group invariants after inline Phase 1 passed. */
function remapFreePhase2(
  prep: PoolPrepCache,
  idx: number,
  roleBit: 0 | 1,
  state: AllocationState,
  preservePassive: boolean,
): CombinationVariant | null {
  const start = prep.vStart[idx]!
  const len = prep.vLen[idx]!
  const allRoomIdx = prep.allRoomIdx
  const allOpIdx = prep.allOpIdx
  const allForceMain = prep.allForceMain
  const allVarWorkaholic = prep.allVarWorkaholic
  const { occRoomIdx, occSlotIdx, opIsWorkaholic, freeMainSlots, freeBackupSlotsAll, freeBackupSlotsNonPassive, slotGroups, slotIsPassiveAux } = state

  const useNonPassive = preservePassive && (prep.vFlags[idx]! & META_FLAG_SINGLETON) === 0
  let seenGroup: string | null = null
  let touchedCount = 0
  let didIncrement = false

  for (let pi = 0; pi < len; pi++) {
    const k = start + pi
    const opIdx = allOpIdx[k]!
    const rIdx = allRoomIdx[k]!
    const forceMain = allForceMain[k]!
    const actualRoleBit = forceMain ? 0 : roleBit
    const eRoom = occRoomIdx[opIdx]!

    let slotIdx: number
    if (eRoom >= 0) {
      slotIdx = occSlotIdx[opIdx]!
    } else {
      const freeList = actualRoleBit === 0
        ? freeMainSlots[rIdx]!
        : (useNonPassive ? freeBackupSlotsNonPassive[rIdx]! : freeBackupSlotsAll[rIdx]!)
      const used = actualRoleBit === 0 ? usedMainScratch[rIdx]! : usedBackupScratch[rIdx]!
      if (used >= freeList.length) {
        if (didIncrement) for (let t = 0; t < touchedCount; t++) { const ri = allRoomIdx[start + t]!; usedMainScratch[ri] = 0; usedBackupScratch[ri] = 0 }
        return null
      }
      slotIdx = freeList[used]!
      if (actualRoleBit === 0) usedMainScratch[rIdx] = used + 1
      else usedBackupScratch[rIdx] = used + 1
      didIncrement = true
    }
    touchedCount = pi + 1

    // Pre-check groupVariant invariants before committing to workspace mutation / clone.
    if (!forceMain && opIsWorkaholic[opIdx] === 0 && allVarWorkaholic[k] === 0) {
      if (useNonPassive && actualRoleBit === 1 && eRoom >= 0 && slotIsPassiveAux[rIdx]![slotIdx] === 1) {
        if (didIncrement) for (let t = 0; t < touchedCount; t++) { const ri = allRoomIdx[start + t]!; usedMainScratch[ri] = 0; usedBackupScratch[ri] = 0 }
        return null
      }
      const g = slotGroups[rIdx]![slotIdx] ?? null
      if (g) {
        if (seenGroup === null) {
          seenGroup = g
        } else if (seenGroup !== g) {
          if (didIncrement) for (let t = 0; t < touchedCount; t++) { const ri = allRoomIdx[start + t]!; usedMainScratch[ri] = 0; usedBackupScratch[ri] = 0 }
          return null
        }
      }
    }

    matchedSlotsScratch[pi] = slotIdx
    matchedRolesScratch[pi] = actualRoleBit
  }

  if (didIncrement) for (let t = 0; t < touchedCount; t++) { const ri = allRoomIdx[start + t]!; usedMainScratch[ri] = 0; usedBackupScratch[ri] = 0 }

  const original = prep.variants[idx]!
  const placements = original.placements
  const outPlacements: CombinationPlacement[] = new Array(len)
  for (let pi = 0; pi < len; pi++) {
    const p = placements[pi]!
    outPlacements[pi] = {
      roomId: p.roomId,
      slotIndex: matchedSlotsScratch[pi]!,
      operatorId: p.operatorId,
      role: matchedRolesScratch[pi] === 0 ? 'main' : 'backup',
    }
  }
  return { ...original, id: `${original.id}:${roleBit === 0 ? 'main' : 'backup'}`, placements: outPlacements }
}

/** Suppression teams cannot complete vacant seats with ordinary zero-efficiency fillers.
 * Partial cores remain in the evaluated pool; allocation uses their fully enumerated
 * legal crew for the chosen facility capacity.
 */
export function hasCompleteRestrictedProduction(base: RosterWorkspace, variant: CombinationVariant): boolean {
  const whitelist = ATOMIC_WHITELIST_IDS.get(variant.definitionId)
  if (!whitelist) return true
  const coreIds = variant.coreOperatorIds
  const facilities = base.mainPlan.facilities
  const placements = variant.placements
  const roomIds: CombinationPlacement['roomId'][] = []
  for (let i = 0; i < placements.length; i++) {
    const rid = placements[i]!.roomId
    if (facilities[rid].type === 'manufacture' && !roomIds.includes(rid)) roomIds.push(rid)
  }
  for (let ri = 0; ri < roomIds.length; ri++) {
    const roomId = roomIds[ri]!
    const room = facilities[roomId]
    const crew = new Set<string>()
    for (let i = 0; i < room.slots.length; i++) {
      const occ = room.slots[i]!.occupant
      if (occ.kind === 'operator') crew.add(id(occ.operatorId))
    }
    for (let i = 0; i < placements.length; i++) {
      const p = placements[i]!
      if (p.roomId === roomId) crew.add(p.operatorId)
    }
    if (crew.size !== facilityCapacity(room.type, room.level)) return false
    for (const operator of crew) {
      if (!coreIds.includes(operator) && !whitelist.has(operator)) return false
    }
  }
  return true
}

function tryCommitAllocatedVariant(
  workspace: RosterWorkspace,
  variant: CombinationVariant,
  flags: number,
  useFastInPlace: boolean,
  locks: AllocationLocks,
): RosterWorkspace | null {
  if (useFastInPlace && (flags & META_FLAG_HAS_DUP_OP) === 0) {
    const placements = variant.placements
    const pLen = placements.length
    const facilities = workspace.mainPlan.facilities
    // Validate slot bounds & compatibility (Phase 1 already proved operator uniqueness across workspace).
    for (let pi = 0; pi < pLen; pi++) {
      const p = placements[pi]!
      const room = facilities[p.roomId]
      if (!room || p.slotIndex >= facilityCapacity(room.type, room.level)) return null
      for (let prev = 0; prev < pi; prev++) {
        const q = placements[prev]!
        if (q.roomId === p.roomId && q.slotIndex === p.slotIndex && q.role === p.role) return null
      }
      const slot = room.slots[p.slotIndex]
      if (p.role === 'main') {
        if (slot && (slot.occupant.kind === 'current' || (slot.occupant.kind === 'operator' && id(slot.occupant.operatorId) !== p.operatorId))) {
          return null
        }
      } else if (slot) {
        if (slot.occupant.kind === 'current') return null
        for (let r = 0; r < slot.replacements.length; r++) {
          if (id(slot.replacements[r]!) !== p.operatorId) return null
        }
      }
    }

    // Save touched slots and conf arrays for lightweight transactional rollback if groupVariant rejects.
    const savedSlots: { room: typeof facilities[MowerRoomId]; prevLen: number; slotIndex: number; prevSlot: typeof facilities[MowerRoomId]['slots'][number] | undefined }[] = new Array(pLen)
    for (let pi = 0; pi < pLen; pi++) {
      const p = placements[pi]!
      const room = facilities[p.roomId]
      const prevLen = room.slots.length
      const existing = room.slots[p.slotIndex]
      savedSlots[pi] = {
        room,
        prevLen,
        slotIndex: p.slotIndex,
        prevSlot: existing ? {
          ...existing,
          occupant: existing.occupant.kind === 'operator' ? { kind: 'operator', operatorId: existing.occupant.operatorId } : { kind: existing.occupant.kind },
          replacements: existing.replacements.length > 0 ? [...existing.replacements] : [],
        } : undefined,
      }
    }
    const conf = workspace.mainPlan.conf
    const prevExhaust = conf.exhaust_require
    const prevRestInFull = conf.rest_in_full
    const prevRestLow = conf.resting_priority
    const prevRestHigh = conf.ope_resting_priority
    const prevWorkaholic = conf.workaholic

    for (let pi = 0; pi < pLen; pi++) {
      const p = placements[pi]!
      const room = facilities[p.roomId]
      while (room.slots.length <= p.slotIndex) room.slots.push({ occupant: { kind: 'empty' }, groupId: null, replacements: [] })
      const slot = room.slots[p.slotIndex]!
      if (p.role === 'main') {
        if (slot.occupant.kind !== 'operator') slot.occupant = { kind: 'operator', operatorId: p.operatorId }
      } else {
        if (!slot.replacements.length) slot.replacements = [p.operatorId]
      }
    }

    if (!groupVariant(workspace, variant, locks)) {
      // Roll back in reverse order.
      for (let pi = pLen - 1; pi >= 0; pi--) {
        const snap = savedSlots[pi]!
        if (snap.prevSlot !== undefined) snap.room.slots[snap.slotIndex] = snap.prevSlot
        snap.room.slots.length = snap.prevLen
      }
      conf.exhaust_require = prevExhaust
      conf.rest_in_full = prevRestInFull
      conf.resting_priority = prevRestLow
      conf.ope_resting_priority = prevRestHigh
      conf.workaholic = prevWorkaholic
      return null
    }
    return workspace
  }
  const placed = applyCombinationVariant(workspace, variant)
  if (!placed) return null
  if (!groupVariant(placed, variant, locks)) return null
  if (!preservesLocks(workspace, placed, locks)) return null
  return placed
}

/** First branch follows measured ranking; later branches explore complete alternative cores. */
export function allocateCombinationSkeleton(base: RosterWorkspace, pool: CombinationPool, branch: number, locks: AllocationLocks = {}, preferredVariant?: CombinationVariant): CombinationAllocation {
  if (locks.requireWarmupExhaustion && !locks.warmupInventory) throw new Error('暖机耗尽策略需要实际干员库存 warmupInventory')
  let workspace = cloneWorkspace(base)
  const variants: CombinationVariant[] = []
  const prep = getPreparedPool(base, pool)
  const warmupFlags = locks.requireWarmupExhaustion ? getWarmupDisallowedFlags(prep, locks.warmupInventory!) : undefined

  const evaluatedVariants = prep.variants
  const vFlags = prep.vFlags
  const vRoomMask = prep.vRoomMask
  const vForceMainRoomMask = prep.vForceMainRoomMask
  const vRoleRoomMask = prep.vRoleRoomMask
  const vStart = prep.vStart
  const vLen = prep.vLen
  const allOpIdx = prep.allOpIdx
  const allRoomIdx = prep.allRoomIdx
  const allRoomBit = prep.allRoomBit
  const allForceMain = prep.allForceMain

  const manuSig = getManufactureOccupancySignature(base)
  let usableCache = prep.usableByManuSig.get(manuSig)
  if (usableCache === undefined) {
    const usableList: number[] = []
    const backupList: number[] = []
    const families: string[] = []
    const posByVariantId = new Map<string, number>()
    const firstPosByFamily = new Map<string, number>()
    for (let i = 0; i < evaluatedVariants.length; i++) {
      const v = evaluatedVariants[i]!
      const flags = vFlags[i]!
      if ((flags & META_FLAG_WHITELIST) !== 0 && !hasCompleteRestrictedProduction(base, v)) continue
      const uPos = usableList.length
      usableList.push(i)
      if (!posByVariantId.has(v.id)) posByVariantId.set(v.id, uPos)
      const defId = v.definitionId
      if (!firstPosByFamily.has(defId)) {
        firstPosByFamily.set(defId, uPos)
        families.push(defId)
      }
      if ((flags & META_FLAG_BACKUP_ALLOWED) !== 0) backupList.push(i)
    }
    usableCache = {
      usableIndices: Int32Array.from(usableList),
      families,
      posByVariantId,
      firstPosByFamily,
      backupIndicesNoWarmup: Int32Array.from(backupList),
      backupIndicesByInv: new WeakMap(),
    }
    prep.usableByManuSig.set(manuSig, usableCache)
  }
  const { usableIndices, families } = usableCache
  const uLen = usableIndices.length

  let forcedPos = -1
  if (preferredVariant) {
    forcedPos = usableCache.posByVariantId.get(preferredVariant.id) ?? -1
  } else if (branch > 0 && families.length > 0) {
    const targetFamily = families[(branch - 1) % families.length]!
    forcedPos = usableCache.firstPosByFamily.get(targetFamily) ?? -1
  }

  const hasLockedPos = Boolean(locks.lockedPositions && locks.lockedPositions.size > 0)
  const hasLockedOps = Boolean(locks.lockedOperators && locks.lockedOperators.size > 0)
  const useFastInPlace = !hasLockedPos && !hasLockedOps
  const preservePassive = Boolean(locks.preservePassiveAuxiliaryPrimary)
  const state = acquireAllocationState(prep, locks)
  refreshAllocationState(state, workspace, locks, prep)

  const { occRoomIdx, occRoleBit, opIsLocked } = state

  // Pass 0: main shift (roleBit = 0; every placement has actualRoleBit = 0).
  let freeMainMask = state.hasFreeMainMask
  if (freeMainMask !== 0) {
    let fullMainMask = ~freeMainMask
    for (let step = 0; step < uLen; step++) {
      const ui = forcedPos > 0 ? (step === 0 ? forcedPos : (step <= forcedPos ? step - 1 : step)) : step
      const idx = usableIndices[ui]!
      if ((vRoomMask[idx]! & freeMainMask) === 0) continue
      const start = vStart[idx]!
      const end = start + vLen[idx]!
      let allOccupied = true
      let ok = true
      for (let k = start; k < end; k++) {
        const opIdx = allOpIdx[k]!
        const rIdx = allRoomIdx[k]!
        const eRoom = occRoomIdx[opIdx]!
        if (eRoom >= 0) {
          if (eRoom !== rIdx || occRoleBit[opIdx] !== 0) { ok = false; break }
        } else {
          if (hasLockedOps && opIsLocked[opIdx] === 1) { ok = false; break }
          if ((fullMainMask & allRoomBit[k]!) !== 0) { ok = false; break }
          allOccupied = false
        }
      }
      if (!ok || allOccupied) continue
      const variant = remapFreePhase2(prep, idx, 0, state, preservePassive)
      if (!variant) continue
      const nextWs = tryCommitAllocatedVariant(workspace, variant, vFlags[idx]!, useFastInPlace, locks)
      if (!nextWs) continue
      workspace = nextWs
      variants.push(variant)
      updateAllocationStateForAccepted(state, workspace, locks, prep, idx, variant)
      freeMainMask = state.hasFreeMainMask
      if (freeMainMask === 0) break
      fullMainMask = ~freeMainMask
    }
  }

  // Pass 1: backup shift (roleBit = 1; pre-filtered to backup-allowed & warmup-compatible variants).
  let freeBackupAllMask = state.hasFreeBackupAllMask
  let freeBackupNonPassiveMask = state.hasFreeBackupNonPassiveMask
  freeMainMask = state.hasFreeMainMask
  if (freeBackupAllMask !== 0 || freeMainMask !== 0) {
    let backupIndices: Int32Array
    if (warmupFlags !== undefined) {
      const inv = locks.warmupInventory!
      let cachedBackup = usableCache.backupIndicesByInv.get(inv)
      if (cachedBackup === undefined) {
        const baseBackup = usableCache.backupIndicesNoWarmup
        const filtered: number[] = []
        for (let i = 0; i < baseBackup.length; i++) {
          const idx = baseBackup[i]!
          if (warmupFlags[idx] === 0) filtered.push(idx)
        }
        cachedBackup = Int32Array.from(filtered)
        usableCache.backupIndicesByInv.set(inv, cachedBackup)
      }
      backupIndices = cachedBackup
    } else {
      backupIndices = usableCache.backupIndicesNoWarmup
    }

    const bLen = backupIndices.length
    let forcedBackupPos = -1
    if (forcedPos > 0) {
      const forcedIdx = usableIndices[forcedPos]!
      for (let i = 0; i < bLen; i++) {
        if (backupIndices[i] === forcedIdx) { forcedBackupPos = i; break }
      }
    }

    let fullMainMask = ~freeMainMask
    let fullBackupAllMask = ~freeBackupAllMask
    let fullBackupNonPassiveMask = ~freeBackupNonPassiveMask

    for (let step = 0; step < bLen; step++) {
      const ui = forcedBackupPos > 0 ? (step === 0 ? forcedBackupPos : (step <= forcedBackupPos ? step - 1 : step)) : step
      const idx = backupIndices[ui]!
      const flags = vFlags[idx]!
      const useNonPassive = preservePassive && (flags & META_FLAG_SINGLETON) === 0
      const freeBackupMask = useNonPassive ? freeBackupNonPassiveMask : freeBackupAllMask
      const forceMask = vForceMainRoomMask[idx]!
      if ((vRoleRoomMask[idx]! & freeBackupMask) === 0 && (forceMask & freeMainMask) === 0) continue
      const fullBackupMask = useNonPassive ? fullBackupNonPassiveMask : fullBackupAllMask
      const start = vStart[idx]!
      const end = start + vLen[idx]!
      let allOccupied = true
      let ok = true
      if (forceMask === 0) {
        for (let k = start; k < end; k++) {
          const opIdx = allOpIdx[k]!
          const rIdx = allRoomIdx[k]!
          const eRoom = occRoomIdx[opIdx]!
          if (eRoom >= 0) {
            if (eRoom !== rIdx || occRoleBit[opIdx] !== 1) { ok = false; break }
          } else {
            if (hasLockedOps && opIsLocked[opIdx] === 1) { ok = false; break }
            if ((fullBackupMask & allRoomBit[k]!) !== 0) { ok = false; break }
            allOccupied = false
          }
        }
      } else {
        for (let k = start; k < end; k++) {
          const opIdx = allOpIdx[k]!
          const rIdx = allRoomIdx[k]!
          const actualRoleBit = allForceMain[k]! ? 0 : 1
          const eRoom = occRoomIdx[opIdx]!
          if (eRoom >= 0) {
            if (eRoom !== rIdx || occRoleBit[opIdx] !== actualRoleBit) { ok = false; break }
          } else {
            if (hasLockedOps && opIsLocked[opIdx] === 1) { ok = false; break }
            if (((actualRoleBit === 0 ? fullMainMask : fullBackupMask) & allRoomBit[k]!) !== 0) { ok = false; break }
            allOccupied = false
          }
        }
      }
      if (!ok || allOccupied) continue
      const variant = remapFreePhase2(prep, idx, 1, state, preservePassive)
      if (!variant) continue
      const nextWs = tryCommitAllocatedVariant(workspace, variant, flags, useFastInPlace, locks)
      if (!nextWs) continue
      workspace = nextWs
      variants.push(variant)
      updateAllocationStateForAccepted(state, workspace, locks, prep, idx, variant)
      freeMainMask = state.hasFreeMainMask
      freeBackupAllMask = state.hasFreeBackupAllMask
      freeBackupNonPassiveMask = state.hasFreeBackupNonPassiveMask
      if (freeBackupAllMask === 0 && freeMainMask === 0) break
      fullMainMask = ~freeMainMask
      fullBackupAllMask = ~freeBackupAllMask
      fullBackupNonPassiveMask = ~freeBackupNonPassiveMask
    }
  }
  return { workspace, variants }
}

/** The two static snapshots are search features, not an estimate of work/rest occupancy. */
export function completeShiftScores(ws: RosterWorkspace, inventory: OperatorInventory): { main: number; backup: number; mean: number } | undefined {
  const records = cachedInventoryOperatorRecords(inventory)
  const mainConfig = projectRosterConfig(ws)
  mainConfig.operatorRecords = records
  const mainVal = projectControlOutputFast(mainConfig)
  if (!mainVal.complete || !Number.isFinite(mainVal.daily.score)) return undefined
  const backupConfig = projectBackupShiftConfig(ws)
  backupConfig.operatorRecords = records
  const backupVal = projectControlOutputFast(backupConfig)
  if (!backupVal.complete || !Number.isFinite(backupVal.daily.score)) return undefined
  return { main: mainVal.daily.score, backup: backupVal.daily.score, mean: (mainVal.daily.score + backupVal.daily.score) / 2 }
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
  const mainByRoomIdx: (Set<string> | undefined)[] = new Array(ROOM_COUNT)
  const backupByRoomIdx: (Set<string> | undefined)[] = new Array(ROOM_COUNT)
  const facilities = ws.mainPlan.facilities
  for (let rIdx = 0; rIdx < ROOM_COUNT; rIdx++) {
    const room = facilities[MOWER_ROOM_IDS[rIdx]!]
    if (!room) continue
    let mainSet: Set<string> | undefined
    let backupSet: Set<string> | undefined
    const slots = room.slots
    const isDorm = room.type === 'dormitory'
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i]!
      if (slot.occupant.kind === 'operator') {
        (mainSet ??= new Set()).add(id(slot.occupant.operatorId))
      }
      if (!isDorm && slot.replacements.length > 0) {
        for (let r = 0; r < slot.replacements.length; r++) {
          const ref = slot.replacements[r]!
          if (isOrdinaryReplacementCandidate(ref, room.type)) {
            (backupSet ??= new Set()).add(id(ref))
            break
          }
        }
      }
    }
    mainByRoomIdx[rIdx] = mainSet
    backupByRoomIdx[rIdx] = backupSet
  }
  const values = pool.values
  const cores = new Set<string>()
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!
    if (value.status !== 'evaluated') continue
    const v = value.variant
    const coreIds = v.coreOperatorIds
    if (coreIds.length === 0) continue
    const placements = v.placements
    let mainOk = true
    let backupOk = true
    let hasCore = false
    for (let pi = 0; pi < placements.length; pi++) {
      const p = placements[pi]!
      if (!coreIds.includes(p.operatorId)) continue
      hasCore = true
      const rIdx = ROOM_INDEX.get(p.roomId) ?? -1
      if (rIdx < 0) { mainOk = false; backupOk = false; break }
      if (mainOk) {
        const mSet = mainByRoomIdx[rIdx]
        if (mSet === undefined || !mSet.has(p.operatorId)) mainOk = false
      }
      if (backupOk) {
        const bSet = facilities[p.roomId].type === 'dormitory' ? mainByRoomIdx[rIdx] : backupByRoomIdx[rIdx]
        if (bSet === undefined || !bSet.has(p.operatorId)) backupOk = false
      }
      if (!mainOk && !backupOk) break
    }
    if (hasCore && (mainOk || backupOk)) {
      for (let c = 0; c < coreIds.length; c++) cores.add(coreIds[c]!)
    }
  }
  return cores
}

/** Labels are derived from final placements, never retained after the combination is broken. */
export function appliedMainCombinations(ws: RosterWorkspace, pool: CombinationPool): string[] {
  const mainByRoom: Partial<Record<MowerRoomId, Set<string>>> = {}
  const facilities = ws.mainPlan.facilities
  for (let rIdx = 0; rIdx < ROOM_COUNT; rIdx++) {
    const roomId = MOWER_ROOM_IDS[rIdx]!
    const room = facilities[roomId]
    if (!room) continue
    let set: Set<string> | undefined
    const slots = room.slots
    for (let i = 0; i < slots.length; i++) {
      const occ = slots[i]!.occupant
      if (occ.kind === 'operator') (set ??= new Set()).add(id(occ.operatorId))
    }
    if (set !== undefined) mainByRoom[roomId] = set
  }
  const values = pool.values
  const result = new Set<string>()
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!.variant
    const defId = v.definitionId
    if (result.has(defId)) continue
    const coreIds = v.coreOperatorIds
    const placements = v.placements
    let ok = true
    for (let pi = 0; pi < placements.length; pi++) {
      const p = placements[pi]!
      const set = mainByRoom[p.roomId]
      if (set !== undefined && set.has(p.operatorId)) continue
      if (coreIds.includes(p.operatorId)) { ok = false; break }
    }
    if (ok) result.add(defId)
  }
  const out: string[] = []
  for (let i = 0; i < ATOMIC_UNITS.length; i++) {
    const unitId = ATOMIC_UNITS[i]!.id
    if (result.has(unitId)) out.push(unitId)
  }
  return out
}
