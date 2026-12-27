import { createDefaultConfig } from '../domain/defaults'
import { resolveDroneCapacity } from '../domain/droneCapacity'
import { inventoryOperatorRecords } from '../domain/operatorContext'
import type { OperatorInventory, OwnedOperator } from '../domain/operatorInventory'
import { OPERATOR_MAP, type OperatorRecord, type OperatorSkill } from '../domain/operators'
import { isRiicAlter, matchesRiicFaction, matchesRiicIdentity } from '../domain/riicIdentity'
import { hasRiicTag } from '../domain/riicTags'
import type { AppConfig, EfficiencyResources, ManufactureProduct, OutputRoom, TradeStrategy } from '../domain/types'
import { buildRiicGlobalContext, type RiicGlobalContext } from '../engine/globalContext'
import { currentMoraleRates } from '../engine/morale'
import { evaluateOperators, justiceKnightSupportsWildMane } from '../engine/operatorRules'
import { evaluateRecycleEfficiency } from '../engine/supportFacilitySkills'
import { isOrdinaryReplacementCandidate } from '../scheduler/scheduleAdapter'
import { resolveOperatorCharId as resolveId } from '../domain/operatorIdentifiers'
import {
  MOWER_OUTPUT_ROOM_IDS,
  MOWER_ROOM_IDS,
  mowerRoomToOutputRoomId,
  type MowerFacilityType,
  type MowerRoomId,
  type MowerSlot,
  type RosterWorkspace,
} from '../domain/roster'
import {
  canReuseControlBaselineForCandidate,
  prepareControlProjectionBaseline,
  priceEvaluatedRoom,
  projectControlOutputFast,
  projectControlScoreIncremental,
  scoreControlDailyFast,
  type ControlDailyValue,
  type ControlIncrementalTargetType,
  type ControlProjectionBaseline,
} from './controlImpact'
import {
  isProductionSingletonCandidate,
  productionColleagueBonus,
  productionRoomId,
  singletonChangesGlobalContext,
  singletonTheory,
} from './productionSingletons'

export interface StaffingPosition { roomId: MowerRoomId; slotIndex: number }
type Quality = { output: number; power: number; consumption: number; recycle?: number }
type StaffingContext = { config: AppConfig; insertionIndex: number; targetRoom?: OutputRoom }
const facilitySkills: Record<string, string> = {
  manufacture: 'MANUFACTURE', trading: 'TRADING', power: 'POWER', central: 'CONTROL',
  contact: 'HIRE', meeting: 'MEETING', factory: 'WORKSHOP', train: 'TRAINING', recycle: 'RECYCLE',
}
const SKILL_ROOM_BITS: Record<string, number> = {
  MANUFACTURE: 1 << 0,
  TRADING: 1 << 1,
  POWER: 1 << 2,
  CONTROL: 1 << 3,
  HIRE: 1 << 4,
  MEETING: 1 << 5,
  WORKSHOP: 1 << 6,
  TRAINING: 1 << 7,
  RECYCLE: 1 << 8,
}
const auxiliaryMap = { contact: 'office', meeting: 'reception', factory: 'workshop', train: 'training', recycle: 'recycle' } as const
const DORMITORY_ROOM_INDEX: Partial<Record<MowerRoomId, number>> = {
  dormitory_1: 0, dormitory_2: 1, dormitory_3: 2, dormitory_4: 3,
}

interface CachedInventorySnapshot {
  opsRef: readonly OwnedOperator[]
  len: number
  firstOp?: OwnedOperator
  firstSkills?: readonly OperatorSkill[]
  firstSkillLen: number
  midOp?: OwnedOperator
  lastOp?: OwnedOperator
  records: Record<string, OperatorRecord>
  ownedSet: Set<string>
  skillRoomMaskById: Map<string, number>
}

const inventorySnapshotCache = new WeakMap<OperatorInventory, CachedInventorySnapshot>()

function getInventorySnapshot(inventory: OperatorInventory): CachedInventorySnapshot {
  const ops = inventory.operators
  const len = ops.length
  const firstOp = len > 0 ? ops[0] : undefined
  const midOp = len > 2 ? ops[len >> 1] : undefined
  const lastOp = len > 0 ? ops[len - 1] : undefined
  const cached = inventorySnapshotCache.get(inventory)
  if (
    cached &&
    cached.opsRef === ops &&
    cached.len === len &&
    cached.firstOp === firstOp &&
    cached.firstSkills === firstOp?.skills &&
    cached.firstSkillLen === (firstOp?.skills.length ?? 0) &&
    cached.midOp === midOp &&
    cached.lastOp === lastOp
  ) {
    return cached
  }
  const records = inventoryOperatorRecords(inventory)
  const ownedSet = new Set<string>()
  const skillRoomMaskById = new Map<string, number>()
  for (let i = 0; i < len; i++) {
    const op = ops[i]!
    ownedSet.add(op.charId)
    let mask = 0
    const recSkills = records[op.charId]?.skills ?? op.skills
    for (let j = 0; j < recSkills.length; j++) {
      const bit = SKILL_ROOM_BITS[recSkills[j]!.roomType]
      if (bit !== undefined) mask |= bit
    }
    skillRoomMaskById.set(op.charId, mask)
  }
  const snapshot: CachedInventorySnapshot = {
    opsRef: ops,
    len,
    firstOp,
    firstSkills: firstOp?.skills,
    firstSkillLen: firstOp?.skills.length ?? 0,
    midOp,
    lastOp,
    records,
    ownedSet,
    skillRoomMaskById,
  }
  inventorySnapshotCache.set(inventory, snapshot)
  return snapshot
}

export function cachedInventoryOperatorRecords(inventory: OperatorInventory): Record<string, OperatorRecord> {
  return getInventorySnapshot(inventory).records
}

const key = (roomId: string, index: number, slot: MowerSlot) => slot.groupId?.trim() || `${roomId}:${index}`
const ordinaryBackup = (slot: MowerSlot, roomType: string, owned?: ReadonlySet<string>): string | undefined => {
  const reps = slot.replacements
  for (let i = 0; i < reps.length; i++) {
    const raw = reps[i]!
    const id = owned !== undefined && owned.has(raw) ? raw : resolveId(raw)
    if (isOrdinaryReplacementCandidate(id, roomType)) return id
  }
  return undefined
}

const DEFAULT_CONFIG_TEMPLATE = createDefaultConfig()
const MOWER_OUTPUT_INDEX_BY_ID: Partial<Record<MowerRoomId, number>> = {}
for (let i = 0; i < MOWER_OUTPUT_ROOM_IDS.length; i++) {
  MOWER_OUTPUT_INDEX_BY_ID[MOWER_OUTPUT_ROOM_IDS[i]!] = i
}

function clamp05(lvl: number | undefined): 0 | 1 | 2 | 3 | 4 | 5 {
  return (lvl !== undefined && lvl >= 0 && lvl <= 5 ? lvl : 0) as 0 | 1 | 2 | 3 | 4 | 5
}
function clamp03(lvl: number | undefined): 0 | 1 | 2 | 3 {
  return (lvl !== undefined && lvl >= 0 && lvl <= 3 ? lvl : 0) as 0 | 1 | 2 | 3
}

function buildBaseProjectedConfig(workspace: RosterWorkspace): { config: AppConfig; outputRoomIndexByMowerId: Int8Array } {
  const base = DEFAULT_CONFIG_TEMPLATE
  const mainPlan = workspace.mainPlan
  const facilities = mainPlan.facilities

  const rooms: OutputRoom[] = []
  const outputRoomIndexByMowerId = new Int8Array(MOWER_OUTPUT_ROOM_IDS.length)
  outputRoomIndexByMowerId.fill(-1)
  for (let i = 0; i < MOWER_OUTPUT_ROOM_IDS.length; i++) {
    const roomId = MOWER_OUTPUT_ROOM_IDS[i]!
    const facility = facilities[roomId]
    if (!facility || facility.level === 0) continue
    const existingRoom = base.rooms[i]
    const fType = facility.type
    const type =
      fType === 'manufacture' || fType === 'trading' || fType === 'power'
        ? fType
        : existingRoom?.type ?? 'manufacture'
    const fLevel = facility.level
    const level = (fLevel >= 1 && fLevel <= 3 ? fLevel : (existingRoom?.level ?? 3)) as 1 | 2 | 3
    let product: ManufactureProduct = existingRoom?.product ?? 'gold'
    let strategy: TradeStrategy = existingRoom?.strategy ?? 'gold'
    if (facility.product === 'gold' || facility.product === 'exp' || facility.product === 'fragment') {
      product = facility.product
    }
    if (facility.product === 'orundum') strategy = 'orundum'
    else if (facility.product === 'money') strategy = 'gold'
    outputRoomIndexByMowerId[i] = rooms.length
    rooms.push({
      id: mowerRoomToOutputRoomId(roomId),
      type,
      level,
      operatorCount: 0,
      operatorIds: [],
      skillBonus: 0,
      product,
      strategy,
      quality: 'normal',
      specialOrder: 'none',
      powerStaffed: false,
    })
  }

  const dormLevels: (0 | 1 | 2 | 3 | 4 | 5)[] = [
    clamp05(facilities.dormitory_1?.level),
    clamp05(facilities.dormitory_2?.level),
    clamp05(facilities.dormitory_3?.level),
    clamp05(facilities.dormitory_4?.level),
  ]
  const centralLevel = (facilities.central?.level ?? 0) as 0 | 1 | 2 | 3 | 4 | 5

  const unrecognized = workspace.compatibility?.unrecognizedFields
  const rawEr = unrecognized?.efficiencyResources
  const defaultEr = base.efficiencyResources
  let efficiencyResources: EfficiencyResources
  if (rawEr && typeof rawEr === 'object') {
    const rec = rawEr as Record<string, unknown>
    efficiencyResources = {
      manufacturePerceptionInformation: typeof rec.manufacturePerceptionInformation === 'number' ? rec.manufacturePerceptionInformation : defaultEr.manufacturePerceptionInformation,
      tradingPerceptionInformation: typeof rec.tradingPerceptionInformation === 'number' ? rec.tradingPerceptionInformation : defaultEr.tradingPerceptionInformation,
      additionalGoldProductionLines: typeof rec.additionalGoldProductionLines === 'number' ? rec.additionalGoldProductionLines : defaultEr.additionalGoldProductionLines,
      monsterCuisine: typeof rec.monsterCuisine === 'number' ? rec.monsterCuisine : defaultEr.monsterCuisine,
      worldlyFireworks: typeof rec.worldlyFireworks === 'number' ? rec.worldlyFireworks : defaultEr.worldlyFireworks,
      suiFacilities: typeof rec.suiFacilities === 'number' ? rec.suiFacilities : defaultEr.suiFacilities,
      droneCapacity: typeof rec.droneCapacity === 'number' ? rec.droneCapacity : defaultEr.droneCapacity,
      extraWorkplaceOperatorIds: Array.isArray(rec.extraWorkplaceOperatorIds) ? rec.extraWorkplaceOperatorIds.filter((id): id is string => typeof id === 'string') : [],
      trainingOperatorIds: Array.isArray(rec.trainingOperatorIds) ? rec.trainingOperatorIds.filter((id): id is string => typeof id === 'string') : [],
    }
  } else {
    efficiencyResources = {
      ...defaultEr,
      extraWorkplaceOperatorIds: [],
      trainingOperatorIds: [],
    }
  }
  efficiencyResources.droneCapacity = resolveDroneCapacity(workspace, efficiencyResources.droneCapacity)

  const config: AppConfig = {
    ...base,
    schemaVersion: 7,
    planName: mainPlan.name ?? base.planName ?? '默认排班',
    hours: typeof unrecognized?.hours === 'number' ? unrecognized.hours : base.hours,
    dormitoryOccupantCount: 0,
    droneTarget: 'none',
    operatorMorale: {},
    zeroMoraleOperatorIds: [],
    workaholicOperatorIds: [],
    operatorBackups: {},
    operatorGroups: [],
    efficiencyResources,
    rooms,
    facilities: {
      reception: clamp03(facilities.meeting?.level),
      workshop: clamp03(facilities.factory?.level),
      office: clamp03(facilities.contact?.level),
      training: clamp03(facilities.train?.level),
      dormitories: dormLevels,
      ...(centralLevel !== 5 ? { central: centralLevel } : {}),
      ...(facilities.recycle?.level ? { recycle: facilities.recycle.level as 1 | 2 | 3 } : {}),
    },
    facilityOperatorIds: {
      dormitories: [[], [], [], []],
      reception: [],
      workshop: [],
      office: [],
      training: [],
      ...(facilities.recycle?.level ? { recycle: [] } : {}),
    },
    controlOperatorIds: [],
  }
  if (workspace.productionWeights) config.productionWeights = { ...workspace.productionWeights }
  return { config, outputRoomIndexByMowerId }
}

/** Planning snapshots only. They rank proposals; completed simulations decide income gains. */
function assignmentContexts(workspace: RosterWorkspace, position: StaffingPosition, role: 'main' | 'backup', theoretical = false, owned?: ReadonlySet<string>): StaffingContext[] {
  const facilities = workspace.mainPlan.facilities
  const room = facilities[position.roomId]
  const target = key(position.roomId, position.slotIndex, room.slots[position.slotIndex]!)

  const workaholics = workspace.mainPlan.conf.workaholic
  let workaholicSet: Set<string> | undefined
  if (workaholics && workaholics.length > 0) {
    workaholicSet = new Set<string>()
    for (let i = 0; i < workaholics.length; i++) {
      const raw = workaholics[i]!
      workaholicSet.add(owned !== undefined && owned.has(raw) ? raw : resolveId(raw))
    }
  }

  // Fast path: theoretical === true has exactly 1 scenario (no peer resting permutations or allResting).
  if (theoretical) {
    const isBackup = role === 'backup'
    const occSeen = new Set<string>()
    const { config, outputRoomIndexByMowerId } = buildBaseProjectedConfig(workspace)
    let insertionIndex = 0
    for (let f = 0; f < MOWER_ROOM_IDS.length; f++) {
      const roomId = MOWER_ROOM_IDS[f]!
      const fac = facilities[roomId]
      if (!fac) continue
      const isDorm = fac.type === 'dormitory'
      const isTargetRoom = roomId === position.roomId
      const slots = fac.slots
      const ids: string[] = []
      for (let index = 0; index < slots.length; index++) {
        const slot = slots[index]!
        if (isTargetRoom && index === position.slotIndex) continue
        const origKind = slot.occupant.kind
        let effResolved = ''
        if (origKind === 'operator') {
          const origRawId = slot.occupant.operatorId
          const resolved = owned !== undefined && owned.has(origRawId) ? origRawId : resolveId(origRawId)
          if (isBackup && !isDorm && !(workaholicSet !== undefined && workaholicSet.has(resolved)) && key(roomId, index, slot) === target) {
            const backup = ordinaryBackup(slot, fac.type, owned)
            if (backup !== undefined) effResolved = backup
          } else {
            effResolved = resolved
          }
        }
        if (effResolved.length > 0) {
          if (occSeen.has(effResolved)) return []
          occSeen.add(effResolved)
          const trimmed = effResolved.trim()
          if (trimmed.length > 0) ids.push(trimmed)
          if (isTargetRoom && index < position.slotIndex) insertionIndex++
        }
      }
      const outMowerIdx = MOWER_OUTPUT_INDEX_BY_ID[roomId]
      if (outMowerIdx !== undefined) {
        const roomIdx = outputRoomIndexByMowerId[outMowerIdx]!
        if (roomIdx >= 0) {
          const r = config.rooms[roomIdx]!
          r.operatorIds = ids
          r.operatorCount = ids.length
          r.powerStaffed = r.type === 'power' && ids.length > 0
        }
      } else if (roomId === 'central') {
        config.controlOperatorIds = fac.level > 0 ? ids : []
      } else {
        const dormIndex = DORMITORY_ROOM_INDEX[roomId]
        if (dormIndex !== undefined) {
          config.facilityOperatorIds.dormitories[dormIndex] = fac.level > 0 ? ids : []
        } else if (roomId === 'meeting') {
          config.facilityOperatorIds.reception = fac.level > 0 ? ids : []
        } else if (roomId === 'factory') {
          config.facilityOperatorIds.workshop = fac.level > 0 ? ids : []
        } else if (roomId === 'contact') {
          config.facilityOperatorIds.office = fac.level > 0 ? ids : []
        } else if (roomId === 'train') {
          config.facilityOperatorIds.training = fac.level > 0 ? ids : []
        } else if (roomId === 'recycle' && fac.level > 0) {
          config.facilityOperatorIds.recycle = ids
        }
      }
    }
    const dorms = config.facilityOperatorIds.dormitories
    config.dormitoryOccupantCount = dorms[0]!.length + dorms[1]!.length + dorms[2]!.length + dorms[3]!.length
    const targetMowerIdx = MOWER_OUTPUT_INDEX_BY_ID[position.roomId]
    const targetRoomIdx = targetMowerIdx !== undefined ? outputRoomIndexByMowerId[targetMowerIdx]! : -1
    const targetRoom = targetRoomIdx >= 0 ? config.rooms[targetRoomIdx] : undefined
    return [{ config, insertionIndex, targetRoom }]
  }

  const peerSet = new Set<string>()
  for (let index = 0; index < room.slots.length; index++) {
    const g = key(room.roomId, index, room.slots[index]!)
    if (g !== target) peerSet.add(g)
  }
  const peers = [...peerSet]
  const localRelevantGroups = new Set<string>(peerSet)
  if (role === 'backup') localRelevantGroups.add(target)

  const masks: number[] = []
  if (peers.length <= 2) {
    for (let mask = 0; mask < (1 << peers.length); mask++) masks.push(mask)
  } else {
    // For large rooms (like 5-slot central), test: all on-duty, each individual peer resting, and all peers resting
    masks.push(0)
    for (let i = 0; i < peers.length; i++) masks.push(1 << i)
    masks.push((1 << peers.length) - 1)
  }
  const localScenarioCount = masks.length
  const totalScenarios = localScenarioCount + 1 // +1 for allResting

  interface PreparedSlot {
    groupKey: string
    isTargetPos: boolean
    origKind: MowerSlot['occupant']['kind']
    origRawId: string
    origResolvedId: string
    canRest: boolean
    restingBackup: string | null
    restInAllResting: boolean
    localPeerBit: number
  }
  interface PreparedFacility {
    roomId: MowerRoomId
    type: MowerFacilityType
    level: number
    isDorm: boolean
    isTargetRoom: boolean
    outMowerIdx: number
    dormIndex: number
    affectedByLocal: boolean
    staticFp: string
    staticIds: string[]
    slots: PreparedSlot[]
  }

  const peerBitMap = new Map<string, number>()
  for (let i = 0; i < peers.length; i++) peerBitMap.set(peers[i]!, i)

  const prepared: PreparedFacility[] = []
  const staticOtherOccSeen = new Set<string>()
  let staticOtherDuplicate = false
  let anyOtherDiffersInAllResting = false

  for (let f = 0; f < MOWER_ROOM_IDS.length; f++) {
    const roomId = MOWER_ROOM_IDS[f]!
    const fac = facilities[roomId]
    if (!fac) continue
    const isDorm = fac.type === 'dormitory'
    const isTargetRoom = roomId === position.roomId
    const slots = fac.slots
    const preparedSlots: PreparedSlot[] = new Array(slots.length)
    let affectedByLocal = isTargetRoom

    for (let index = 0; index < slots.length; index++) {
      const slot = slots[index]!
      const origKind = slot.occupant.kind
      const origRawId = origKind === 'operator' ? slot.occupant.operatorId : ''
      const origResolvedId = origKind === 'operator' ? (owned !== undefined && owned.has(origRawId) ? origRawId : resolveId(origRawId)) : ''
      const canRest = !isDorm && origKind === 'operator' && !(workaholicSet !== undefined && workaholicSet.has(origResolvedId))
      const restingBackup = canRest ? (ordinaryBackup(slot, fac.type, owned) ?? null) : null
      const gKey = key(roomId, index, slot)
      let localPeerBit = -2
      if (canRest && localRelevantGroups.has(gKey)) {
        affectedByLocal = true
        if (role === 'backup' && gKey === target) localPeerBit = -1
        else localPeerBit = peerBitMap.get(gKey) ?? -2
      }
      const restInAllResting = canRest && (role === 'backup' || gKey !== target)
      preparedSlots[index] = {
        groupKey: gKey,
        isTargetPos: isTargetRoom && index === position.slotIndex,
        origKind,
        origRawId,
        origResolvedId,
        canRest,
        restingBackup,
        restInAllResting,
        localPeerBit,
      }
    }

    const staticIds: string[] = []
    if (!affectedByLocal) {
      for (let index = 0; index < preparedSlots.length; index++) {
        const s = preparedSlots[index]!
        if (s.restInAllResting && (s.restingBackup === null || s.restingBackup !== s.origRawId)) {
          anyOtherDiffersInAllResting = true
        }
        if (s.origKind === 'operator') {
          if (staticOtherOccSeen.has(s.origResolvedId)) staticOtherDuplicate = true
          else staticOtherOccSeen.add(s.origResolvedId)
          const trimmed = s.origResolvedId.trim()
          if (trimmed.length > 0) staticIds.push(trimmed)
        }
      }
    }

    prepared.push({
      roomId,
      type: fac.type,
      level: fac.level,
      isDorm,
      isTargetRoom,
      outMowerIdx: MOWER_OUTPUT_INDEX_BY_ID[roomId] ?? -1,
      dormIndex: DORMITORY_ROOM_INDEX[roomId] ?? -1,
      affectedByLocal,
      staticFp: '',
      staticIds,
      slots: preparedSlots,
    })
  }

  let baseCfg: AppConfig | undefined
  let baseOutIdxByMowerId: Int8Array | undefined
  let staticRoomsTemplate: (OutputRoom | undefined)[] | undefined
  const seen = new Set<string>()
  const localOccSeen = new Set<string>()
  const contexts: StaffingContext[] = []
  const targetMowerIdx = MOWER_OUTPUT_INDEX_BY_ID[position.roomId] ?? -1
  const prepLen = prepared.length
  const facilityIds: string[][] = new Array(prepLen)
  const affectedIndices: number[] = []
  for (let f = 0; f < prepLen; f++) {
    if (prepared[f]!.affectedByLocal) affectedIndices.push(f)
  }

  for (let sIdx = 0; sIdx < totalScenarios; sIdx++) {
    const isAllResting = sIdx === localScenarioCount
    if (!isAllResting && staticOtherDuplicate) continue
    const mask = isAllResting ? 0 : masks[sIdx]!
    localOccSeen.clear()
    let duplicate = false
    let fingerprint = ''
    let insertionIndex = 0

    if (!isAllResting) {
      // Fast local path: only visit affectedByLocal facilities (typically 1 facility!)
      for (let f = 0; f < prepLen; f++) {
        if (!prepared[f]!.affectedByLocal) facilityIds[f] = prepared[f]!.staticIds
      }
      for (let ai = 0; ai < affectedIndices.length; ai++) {
        const f = affectedIndices[ai]!
        const fac = prepared[f]!
        if (ai > 0) fingerprint += '\x1e'
        const ids: string[] = []
        const slots = fac.slots
        for (let index = 0; index < slots.length; index++) {
          const slot = slots[index]!
          if (index > 0) fingerprint += '\x1f'
          let effKind: MowerSlot['occupant']['kind']
          let effResolved = ''
          let effRaw = ''
          if (slot.isTargetPos) {
            effKind = 'empty'
          } else if (slot.localPeerBit === -1 || (slot.localPeerBit >= 0 && (mask & (1 << slot.localPeerBit)) !== 0)) {
            if (slot.restingBackup !== null) {
              effKind = 'operator'
              effResolved = slot.restingBackup
              effRaw = slot.restingBackup
            } else {
              effKind = 'empty'
            }
          } else {
            effKind = slot.origKind
            effResolved = slot.origResolvedId
            effRaw = slot.origRawId
          }

          if (effKind === 'operator') {
            if (staticOtherOccSeen.has(effResolved) || localOccSeen.has(effResolved)) { duplicate = true; break }
            localOccSeen.add(effResolved)
            fingerprint += 'o:' + effRaw
            const trimmed = effResolved.trim()
            if (trimmed.length > 0) ids.push(trimmed)
            if (fac.isTargetRoom && index < position.slotIndex) insertionIndex++
          } else {
            fingerprint += effKind
          }
        }
        if (duplicate) break
        facilityIds[f] = ids
      }
    } else {
      for (let f = 0; f < prepLen; f++) {
        const fac = prepared[f]!
        const needFp = !anyOtherDiffersInAllResting && fac.affectedByLocal
        if (needFp && fingerprint.length > 0) fingerprint += '\x1e'
        const ids: string[] = []
        const slots = fac.slots
        for (let index = 0; index < slots.length; index++) {
          const slot = slots[index]!
          if (needFp && index > 0) fingerprint += '\x1f'
          let effKind: MowerSlot['occupant']['kind']
          let effResolved = ''
          let effRaw = ''
          if (slot.isTargetPos) {
            effKind = 'empty'
          } else if (slot.restInAllResting) {
            if (slot.restingBackup !== null) {
              effKind = 'operator'
              effResolved = slot.restingBackup
              effRaw = slot.restingBackup
            } else {
              effKind = 'empty'
            }
          } else {
            effKind = slot.origKind
            effResolved = slot.origResolvedId
            effRaw = slot.origRawId
          }

          if (effKind === 'operator') {
            if (localOccSeen.has(effResolved)) { duplicate = true; break }
            localOccSeen.add(effResolved)
            if (needFp) fingerprint += 'o:' + effRaw
            const trimmed = effResolved.trim()
            if (trimmed.length > 0) ids.push(trimmed)
            if (fac.isTargetRoom && index < position.slotIndex) insertionIndex++
          } else if (needFp) {
            fingerprint += effKind
          }
        }
        if (duplicate) break
        facilityIds[f] = ids
      }
    }

    if (duplicate) continue
    if (!isAllResting || !anyOtherDiffersInAllResting) {
      if (seen.has(fingerprint)) continue
      seen.add(fingerprint)
    }

    if (!baseCfg) {
      const built = buildBaseProjectedConfig(workspace)
      baseCfg = built.config
      baseOutIdxByMowerId = built.outputRoomIndexByMowerId
      staticRoomsTemplate = new Array(baseCfg.rooms.length)
      for (let f = 0; f < prepared.length; f++) {
        const fac = prepared[f]!
        if (!fac.affectedByLocal && fac.outMowerIdx >= 0) {
          const roomIdx = baseOutIdxByMowerId[fac.outMowerIdx]!
          if (roomIdx >= 0) {
            const tmpl = baseCfg.rooms[roomIdx]!
            staticRoomsTemplate[roomIdx] = {
              ...tmpl,
              operatorIds: fac.staticIds,
              operatorCount: fac.staticIds.length,
              powerStaffed: tmpl.type === 'power' && fac.staticIds.length > 0,
            }
          }
        }
      }
    }

    const baseRooms = baseCfg.rooms
    const rooms: OutputRoom[] = new Array(baseRooms.length)
    const dorms: string[][] = [[], [], [], []]
    let controlOperatorIds: string[] = []
    let reception: string[] = []
    let workshop: string[] = []
    let office: string[] = []
    let training: string[] = []
    let recycle: string[] | undefined = baseCfg.facilityOperatorIds.recycle !== undefined ? [] : undefined

    for (let f = 0; f < prepared.length; f++) {
      const fac = prepared[f]!
      const ids = facilityIds[f]!
      if (fac.outMowerIdx >= 0) {
        const roomIdx = baseOutIdxByMowerId![fac.outMowerIdx]!
        if (roomIdx >= 0) {
          if (!isAllResting && !fac.affectedByLocal) {
            rooms[roomIdx] = staticRoomsTemplate![roomIdx]!
          } else {
            const tmpl = baseRooms[roomIdx]!
            rooms[roomIdx] = {
              ...tmpl,
              operatorIds: ids,
              operatorCount: ids.length,
              powerStaffed: tmpl.type === 'power' && ids.length > 0,
            }
          }
        }
      } else if (fac.roomId === 'central') {
        controlOperatorIds = fac.level > 0 ? ids : []
      } else if (fac.dormIndex >= 0) {
        dorms[fac.dormIndex] = fac.level > 0 ? ids : []
      } else if (fac.roomId === 'meeting') {
        reception = fac.level > 0 ? ids : []
      } else if (fac.roomId === 'factory') {
        workshop = fac.level > 0 ? ids : []
      } else if (fac.roomId === 'contact') {
        office = fac.level > 0 ? ids : []
      } else if (fac.roomId === 'train') {
        training = fac.level > 0 ? ids : []
      } else if (fac.roomId === 'recycle' && fac.level > 0) {
        recycle = ids
      }
    }

    // Ensure target facility array is never shared with staticIds (insertOperator/removeOperator mutates it).
    if (position.roomId === 'central') controlOperatorIds = [...controlOperatorIds]
    else if (position.roomId === 'meeting') reception = [...reception]
    else if (position.roomId === 'factory') workshop = [...workshop]
    else if (position.roomId === 'contact') office = [...office]
    else if (position.roomId === 'train') training = [...training]
    else if (position.roomId === 'recycle' && recycle !== undefined) recycle = [...recycle]

    const er = baseCfg.efficiencyResources
    const config: AppConfig = {
      ...baseCfg,
      rooms,
      dormitoryOccupantCount: dorms[0]!.length + dorms[1]!.length + dorms[2]!.length + dorms[3]!.length,
      controlOperatorIds,
      facilityOperatorIds: {
        dormitories: dorms,
        reception,
        workshop,
        office,
        training,
        ...(recycle !== undefined ? { recycle } : {}),
      },
      efficiencyResources: position.roomId === 'train'
        ? { ...er, trainingOperatorIds: [...er.trainingOperatorIds] }
        : er,
    }
    const targetRoomIdx = targetMowerIdx >= 0 ? baseOutIdxByMowerId![targetMowerIdx]! : -1
    const targetRoom = targetRoomIdx >= 0 ? rooms[targetRoomIdx] : undefined
    contexts.push({ config, insertionIndex, targetRoom })
  }

  return contexts
}

function insertOperator(config: AppConfig, type: MowerFacilityType, targetRoom: OutputRoom | undefined, position: StaffingPosition, insertionIndex: number, id: string) {
  // The adapter preserves the fixed output-room order and names its rooms B101..B303.
  // Look up that ID, not the index in the filtered projection or the Mower room ID.
  if (type === 'manufacture' || type === 'trading' || type === 'power') {
    const room = targetRoom ?? config.rooms.find(r => r.id === productionRoomId(position.roomId))
    if (!room) throw new Error(`候选工位无法映射到计算设施：${position.roomId}`)
    room.operatorIds.splice(insertionIndex, 0, id)
    room.operatorCount = room.operatorIds.length
    if (room.type === 'power') room.powerStaffed = true
    return
  }
  if (type === 'central') { config.controlOperatorIds.splice(insertionIndex, 0, id); return }
  if (type in auxiliaryMap) (config.facilityOperatorIds[auxiliaryMap[type as keyof typeof auxiliaryMap]] ??= []).splice(insertionIndex, 0, id)
  if (type === 'train') config.efficiencyResources.trainingOperatorIds = [...config.facilityOperatorIds.training]
}

function removeOperator(config: AppConfig, type: MowerFacilityType, targetRoom: OutputRoom | undefined, position: StaffingPosition, insertionIndex: number, previousPowerStaffed = false) {
  if (type === 'manufacture' || type === 'trading' || type === 'power') {
    const room = targetRoom ?? config.rooms.find(r => r.id === productionRoomId(position.roomId))
    if (!room) return
    room.operatorIds.splice(insertionIndex, 1)
    room.operatorCount = room.operatorIds.length
    if (room.type === 'power') room.powerStaffed = previousPowerStaffed
    return
  }
  if (type === 'central') { config.controlOperatorIds.splice(insertionIndex, 1); return }
  if (type in auxiliaryMap) config.facilityOperatorIds[auxiliaryMap[type as keyof typeof auxiliaryMap]]?.splice(insertionIndex, 1)
  if (type === 'train') config.efficiencyResources.trainingOperatorIds = [...config.facilityOperatorIds.training]
}

interface NonControlMoraleSummary {
  otherActiveCount: number
  otherFacManuTradeCount: number
  otherFacPowerOfficeRecCount: number
  hasChimes: boolean
  chimesPeerCount: number
  chimesRate: number
  nonCtrlFireworks: number
  nonCtrlActiveSui: number
  moraleAssignedIds: Set<string>
  abyssalPresentIds: Set<string>
  abyssalOutside: number
  abyssalResting: number
  abyssalFull: number
  builtDormCount: number
}

interface EmptyControlCacheEntry {
  baseline: ControlProjectionBaseline
  roomEvalCache: (Map<string, { daily: ControlDailyValue; powerBonus: number }> | undefined)[]
  contextCache: Map<string, RiicGlobalContext>
  centralScoreCache: Map<string, { output: number; power: number }>
  powerScoreCache: Map<string, { output: number; power: number }>
}

interface ControlBaselineCacheEntry {
  control: ControlProjectionBaseline
  consumption?: number
  preparedByTarget?: Map<string, PreparedContextBaseline>
  noCtrlEntry?: EmptyControlCacheEntry
  nonNeutralCtrlTokens?: readonly string[]
  nonNeutralCtrlKey?: string
}

const qualityCache = new Map<string, Quality>()
const controlBaselineCache = new Map<string, ControlBaselineCacheEntry>()
const emptyControlBaselineCache = new Map<string, EmptyControlCacheEntry>()
const nonCtrlMoraleSummaryCache = new Map<string, NonControlMoraleSummary>()
const globalCtrlRoomEvalCache = new Map<string, { daily: ControlDailyValue; powerBonus: number }>()
const MAX_CONTROL_BASELINE_CACHE = 4096
const MAX_EMPTY_CONTROL_CACHE = 512
const MAX_GLOBAL_CTRL_ROOM_CACHE = 8192
const singletonTheoryCache = new Map<string, number | undefined>()
const MAX_SINGLETON_THEORY_CACHE = 16384
const pureStaticPowerCache = new Map<string, number>()
const NO_DETAILS = { includeDetails: false } as const
const opIdIntern = new Map<string, string>()
let nextOpIdCode = 1
const skillSigIntern = new Map<string, string>()
let nextSkillSigCode = 1
const skillListCodeCache = new WeakMap<readonly OperatorSkill[], string>()
const prodSingletonMaskCache = new WeakMap<readonly OperatorSkill[], number>()
const colleagueBonusCache = new WeakMap<readonly OperatorSkill[], number>()

function internOpId(id: string): string {
  let code = opIdIntern.get(id)
  if (code === undefined) {
    code = (nextOpIdCode++).toString(36)
    opIdIntern.set(id, code)
  }
  return code
}

function skillSignatureCode(skills: readonly OperatorSkill[]): string {
  let code = skillListCodeCache.get(skills)
  if (code !== undefined) return code
  let raw = ''
  for (let i = 0; i < skills.length; i++) {
    if (i > 0) raw += ','
    raw += skills[i]!.buffId
  }
  code = skillSigIntern.get(raw)
  if (code === undefined) {
    code = (nextSkillSigCode++).toString(36)
    skillSigIntern.set(raw, code)
  }
  skillListCodeCache.set(skills, code)
  return code
}

function appendOperatorList(ids: readonly string[], records: Readonly<Record<string, OperatorRecord>> | undefined): string {
  if (ids.length === 0) return ''
  let out = ''
  for (let i = 0; i < ids.length; i++) {
    if (i > 0) out += ','
    const id = ids[i]!
    const rec = records?.[id]
    out += rec ? `${internOpId(id)}:${skillSignatureCode(rec.skills)}` : `${internOpId(id)}:?`
  }
  return out
}

function qualityKeyFixedPart(c: AppConfig): string {
  const records = c.operatorRecords
  const f = c.facilities
  const w = c.productionWeights
  const er = c.efficiencyResources
  let out = `${c.jayeElite0 ? 1 : 0}|${c.dormitoryOccupantCount}|${f.central ?? ''},${f.reception},${f.workshop},${f.office},${f.training},${f.recycle ?? ''},${f.dormitories.join(',')}|${w ? `${w.exp ?? ''},${w.gold ?? ''},${w.orders ?? ''},${w.fragments ?? ''},${w.orundum ?? ''}` : ''}|${er.manufacturePerceptionInformation},${er.tradingPerceptionInformation},${er.additionalGoldProductionLines},${er.monsterCuisine},${er.worldlyFireworks},${er.suiFacilities},${er.droneCapacity};${appendOperatorList(er.extraWorkplaceOperatorIds, records)};${appendOperatorList(er.trainingOperatorIds, records)}|`

  for (let i = 0; i < c.rooms.length; i++) {
    if (i > 0) out += ';'
    const r = c.rooms[i]!
    out += `${r.id},${r.type[0]},${r.level},${r.operatorCount},${r.skillBonus},${r.product[0]},${r.strategy[0]},${r.quality[0]},${r.specialOrder},${r.powerStaffed ? 1 : 0}/${appendOperatorList(r.operatorIds, records)}`
  }

  const fo = c.facilityOperatorIds
  out += '|'
  for (let i = 0; i < fo.dormitories.length; i++) {
    if (i > 0) out += ';'
    out += appendOperatorList(fo.dormitories[i]!, records)
  }

  if (c.zeroMoraleOperatorIds.length > 0) out += `|z:${c.zeroMoraleOperatorIds.join(',')}`
  if (c.workaholicOperatorIds.length > 0) out += `|w:${c.workaholicOperatorIds.join(',')}`

  let hasMorale = false
  for (const k in c.operatorMorale) {
    if (!hasMorale) { out += '|m:'; hasMorale = true } else out += ','
    out += `${k}=${c.operatorMorale[k]}`
  }

  return out
}

function qualityKeyAuxPart(fo: AppConfig['facilityOperatorIds'], records: Readonly<Record<string, OperatorRecord>> | undefined): string {
  return `${appendOperatorList(fo.reception, records)};${appendOperatorList(fo.workshop, records)};${appendOperatorList(fo.office, records)};${appendOperatorList(fo.training, records)};${fo.recycle === undefined ? 'u' : appendOperatorList(fo.recycle, records)}`
}

function qualityKey(c: AppConfig): string {
  const records = c.operatorRecords
  return `${qualityKeyFixedPart(c)}|${appendOperatorList(c.controlOperatorIds, records)}|${qualityKeyAuxPart(c.facilityOperatorIds, records)}`
}

const MF_ABYSSAL = 1 << 0
const MF_SUI = 1 << 1
const MF_LGD = 1 << 2
const MF_ALTER = 1 << 3
const MF_RAINBOW = 1 << 4
const MF_KJERAG = 1 << 5
const MF_STUDENT = 1 << 6
const MF_LEE = 1 << 7
const MF_SARGON = 1 << 8
const MF_AMIYA = 1 << 9

const CONSUME_RE = /心情每小时消耗([+-])([\d.]+)/
const RECOVER_RE = /心情每小时恢复\+([\d.]+)/
const SCOPE_OTHERS_RE = /除自身以外|其余干员/
const SCOPE_ROOM_RE = /当前制造站内所有干员|贸易站内(?:全体)?干员|全体心情|控制中枢内所有干员/
const CONTROL_TOGETHER_RE = /当与(.+?)进驻控制中枢一起工作时/

const CUSTOM_MOOD_SKILLS = new Set([
  '德才兼备', '异格者', '彩虹小队', '幕后指挥', '学生会会长', '坚毅随和',
  '潮汐守望', '公事公办', '巴别塔之帜', '孤光共照', '知我为我',
  '演技的怪物', '互为半身', '生活的重压', '万里传书', '跋山涉水', '春雷响，万物长', '团队精神', '杯莫停',
  '“未完的故事”', '羁绊相生', '成效优先', '英雄的骄傲·β',
])

const MLYNAR_EXTENDED_SKILLS = new Set([
  '左膀右臂', 'S.W.E.E.P.', '零食网络', '清理协议', '替身', '必要责任', '护卫',
  '小小的领袖', '独善其身', '笑靥如春', '金盏花诗会', '捍卫之道', '博识生手',
  '点滴关照', '总工程师',
])

type CentralSpecialMoraleKind =
  | 'none'
  | 'fallback'
  | 'dusk'
  | 'ling'
  | 'chongyue'
  | 'gladiia'
  | 'mlynar'
  | 'wisdel'
  | 'chen'
  | 'alterCount'
  | 'rainbowCount'
  | 'gnosis'
  | 'poca'
  | 'hmau'
  | 'varkis'
  | 'theresa'
  | 'aveSakiko'
  | 'aveMutsumi'
  | 'aveDolris'
  | 'aveAmoris'
  | 'aveTmoris'

interface NumericMoodDeltas {
  selfDelta: number
  roomDelta: number
  othersDelta: number
}

interface ControlTogetherMoodSkill {
  partnerName: string
  scope: 's' | 'r' | 'o'
  delta: number
}

interface MoraleFastPathFlags {
  factionMask: number
  centralSpecialKind: CentralSpecialMoraleKind
  hasCentralCountBuff: boolean
  mlynarExtSkillCount: number
  hasLingReset: boolean
  hasLingCostToBd: boolean
  hasMlynarLonely: boolean
  hasWisdelExpand: boolean
  hasChongyueExpand: boolean
  hasTheresaDouble: boolean
  hasMutsumiReset: boolean
  hasDolrisRec: boolean
  hasAmorisSpd: boolean
  hasMberryFireworks: boolean
  controlMood: NumericMoodDeltas | null
  controlTogetherSkills: readonly ControlTogetherMoodSkill[]
  powerMood: NumericMoodDeltas | null
  hireMood: NumericMoodDeltas | null
  meetingMood: NumericMoodDeltas | null
  recycleMood: NumericMoodDeltas | null
  isSimpleCentralMorale: boolean
}

const moraleFastPathFlagsCache = new WeakMap<OperatorRecord, MoraleFastPathFlags>()
const moraleFastPathBySigCache = new Map<string, MoraleFastPathFlags>()
const factionMaskByCharId = new Map<string, number>()

const ZERO_MOOD: NumericMoodDeltas = { selfDelta: 0, roomDelta: 0, othersDelta: 0 }
const EMPTY_TOGETHER_SKILLS: readonly ControlTogetherMoodSkill[] = []

function parseNumericMoodDelta(skill: OperatorSkill): {
  special: boolean
  togetherPartner: string | null
  scope: 's' | 'r' | 'o' | ''
  delta: number
} {
  if (CUSTOM_MOOD_SKILLS.has(skill.name)) {
    return { special: true, togetherPartner: null, scope: '', delta: 0 }
  }
  const desc = skill.description
  if (desc.indexOf('心情') === -1 || desc.includes('宿舍')) {
    return { special: false, togetherPartner: null, scope: '', delta: 0 }
  }

  let delta: number | null = null
  const consume = CONSUME_RE.exec(desc)
  if (consume) {
    delta = (consume[1] === '+' ? 1 : -1) * Number(consume[2])
  } else {
    const recover = RECOVER_RE.exec(desc)
    if (recover) delta = -Number(recover[1])
  }
  if (delta === null) return { special: false, togetherPartner: null, scope: '', delta: 0 }
  if (skill.buffId === 'meet_spd&cost_char[000]') {
    return { special: true, togetherPartner: null, scope: '', delta: 0 }
  }
  const scope: 's' | 'r' | 'o' = SCOPE_OTHERS_RE.test(desc) ? 'o' : SCOPE_ROOM_RE.test(desc) ? 'r' : 's'
  const together = CONTROL_TOGETHER_RE.exec(desc)
  if (together) {
    return { special: false, togetherPartner: together[1]!, scope, delta }
  }
  return { special: false, togetherPartner: null, scope, delta }
}

function appendMood(cur: NumericMoodDeltas | null, scope: 's' | 'r' | 'o' | '', delta: number): NumericMoodDeltas | null {
  if (cur === null || scope === '') return cur
  const next: NumericMoodDeltas = cur === ZERO_MOOD ? { selfDelta: 0, roomDelta: 0, othersDelta: 0 } : cur
  if (scope === 's') next.selfDelta += delta
  else if (scope === 'r') next.roomDelta += delta
  else next.othersDelta += delta
  return next
}

function getMoraleFastPathFlags(op: OperatorRecord): MoraleFastPathFlags {
  let cached = moraleFastPathFlagsCache.get(op)
  if (cached !== undefined) return cached

  const id = op.charId
  const sigKey = `${id}|${skillSignatureCode(op.skills)}`
  const bySig = moraleFastPathBySigCache.get(sigKey)
  if (bySig !== undefined) {
    moraleFastPathFlagsCache.set(op, bySig)
    return bySig
  }

  let factionMask = factionMaskByCharId.get(id)
  if (factionMask === undefined) {
    factionMask = 0
    if (matchesRiicFaction(op, 'abyssal')) factionMask |= MF_ABYSSAL
    if (matchesRiicFaction(op, 'sui')) factionMask |= MF_SUI
    if (matchesRiicFaction(op, 'lgd')) factionMask |= MF_LGD
    if (isRiicAlter(op)) factionMask |= MF_ALTER
    if (matchesRiicFaction(op, 'rainbow')) factionMask |= MF_RAINBOW
    if (matchesRiicFaction(op, 'kjerag', 'karlan')) factionMask |= MF_KJERAG
    if (matchesRiicFaction(op, 'student')) factionMask |= MF_STUDENT
    if (matchesRiicFaction(op, 'lee')) factionMask |= MF_LEE
    if (matchesRiicFaction(op, 'sargon')) factionMask |= MF_SARGON
    if (op.name === '阿米娅') factionMask |= MF_AMIYA
    factionMaskByCharId.set(id, factionMask)
  }

  let centralSpecialKind: CentralSpecialMoraleKind = 'none'
  let countBuffId = ''
  if (id === 'char_2015_dusk') centralSpecialKind = 'dusk'
  else if (id === 'char_2023_ling') centralSpecialKind = 'ling'
  else if (id === 'char_2024_chyue') centralSpecialKind = 'chongyue'
  else if (id === 'char_474_glady') centralSpecialKind = 'gladiia'
  else if (id === 'char_4064_mlynar') centralSpecialKind = 'mlynar'
  else if (id === 'char_1035_wisdel') centralSpecialKind = 'wisdel'
  else if (id === 'char_010_chen') { centralSpecialKind = 'chen'; countBuffId = 'control_mp_cost&faction[000]' }
  else if (id === 'char_1021_kroos2' || id === 'char_1011_lava2' || id === 'char_1024_hbisc2') { centralSpecialKind = 'alterCount'; countBuffId = 'control_mp_cost&faction[900]' }
  else if (id === 'char_456_ash' || id === 'char_457_blitz' || id === 'char_458_rfrost' || id === 'char_459_tachak') { centralSpecialKind = 'rainbowCount'; countBuffId = 'control_mp_cost&faction[990]' }
  else if (id === 'char_206_gnosis') { centralSpecialKind = 'gnosis'; countBuffId = 'control_mp_cost&faction[030]' }
  else if (id === 'char_197_poca') { centralSpecialKind = 'poca'; countBuffId = 'control_mp_cost&faction[020]' }
  else if (id === 'char_226_hmau') { centralSpecialKind = 'hmau'; countBuffId = 'control_mp_cost&faction2[000]' }
  else if (id === 'char_4166_varkis') centralSpecialKind = 'varkis'
  else if (id === 'char_4134_cetsyr') centralSpecialKind = 'theresa'
  else if (id === 'char_4182_oblvns') centralSpecialKind = 'aveSakiko'
  else if (id === 'char_4183_mortis') centralSpecialKind = 'aveMutsumi'
  else if (id === 'char_4184_dolris') centralSpecialKind = 'aveDolris'
  else if (id === 'char_4185_amoris') centralSpecialKind = 'aveAmoris'
  else if (id === 'char_4186_tmoris') centralSpecialKind = 'aveTmoris'

  let hasCentralCountBuff = false
  let mlynarExtSkillCount = 0
  let hasLingReset = false
  let hasLingCostToBd = false
  let hasMlynarLonely = false
  let hasWisdelExpand = false
  let hasChongyueExpand = false
  let hasTheresaDouble = false
  let hasMutsumiReset = false
  let hasDolrisRec = false
  let hasAmorisSpd = false
  let hasMberryFireworks = false

  let controlMood: NumericMoodDeltas | null = ZERO_MOOD
  let controlTogetherSkills: ControlTogetherMoodSkill[] | null = null
  let powerMood: NumericMoodDeltas | null = ZERO_MOOD
  let hireMood: NumericMoodDeltas | null = ZERO_MOOD
  let meetingMood: NumericMoodDeltas | null = ZERO_MOOD
  let recycleMood: NumericMoodDeltas | null = ZERO_MOOD

  const skills = op.skills
  for (let i = 0; i < skills.length; i++) {
    const s = skills[i]!
    const rt = s.roomType
    const b = s.buffId
    if (b === 'control_facCostReset[000]') hasLingReset = true
    else if (b === 'control_costToBD[000]') hasLingCostToBd = true
    else if (b === 'control_mp_lonely[000]') hasMlynarLonely = true
    else if (b === 'control_mp_expand_double[000]') hasWisdelExpand = true
    else if (b === 'control_mp_bd_cost_expand[000]') hasChongyueExpand = true
    else if (b === 'control_mp_cost_double[001]') hasTheresaDouble = true
    else if (b === 'control_mp_cost_reset[000]') hasMutsumiReset = true
    else if (b === 'control_dorm_rec2[000]') hasDolrisRec = true
    else if (b === 'control_mp&meet_spd[000]') hasAmorisSpd = true
    else if (b === 'hire_spd_bd_n1_n1[200]') hasMberryFireworks = true

    if (rt === 'CONTROL') {
      if (MLYNAR_EXTENDED_SKILLS.has(s.name)) mlynarExtSkillCount++
      if (countBuffId.length > 0 && b === countBuffId) hasCentralCountBuff = true
      const parsed = parseNumericMoodDelta(s)
      if (parsed.special) {
        if (CUSTOM_MOOD_SKILLS.has(s.name) && centralSpecialKind !== 'none' && centralSpecialKind !== 'fallback') {
          // Handled explicitly by centralSpecialKind (morale.ts skips CUSTOM_MOOD_SKILLS in generic loop).
        } else {
          centralSpecialKind = 'fallback'
          controlMood = null
        }
      } else if (parsed.togetherPartner !== null && parsed.scope !== '') {
        const entry: ControlTogetherMoodSkill = {
          partnerName: parsed.togetherPartner,
          scope: parsed.scope,
          delta: parsed.delta,
        }
        if (controlTogetherSkills === null) controlTogetherSkills = [entry]
        else controlTogetherSkills.push(entry)
      } else {
        controlMood = appendMood(controlMood, parsed.scope, parsed.delta)
      }
    } else if (rt === 'POWER') {
      const parsed = parseNumericMoodDelta(s)
      if (parsed.special || parsed.togetherPartner !== null) powerMood = null
      else powerMood = appendMood(powerMood, parsed.scope, parsed.delta)
    } else if (rt === 'HIRE') {
      const parsed = parseNumericMoodDelta(s)
      if (parsed.special || parsed.togetherPartner !== null) hireMood = null
      else hireMood = appendMood(hireMood, parsed.scope, parsed.delta)
    } else if (rt === 'MEETING') {
      const parsed = parseNumericMoodDelta(s)
      if (parsed.special || parsed.togetherPartner !== null) meetingMood = null
      else meetingMood = appendMood(meetingMood, parsed.scope, parsed.delta)
    } else if (rt === 'RECYCLE') {
      const parsed = parseNumericMoodDelta(s)
      if (parsed.special || parsed.togetherPartner !== null) recycleMood = null
      else recycleMood = appendMood(recycleMood, parsed.scope, parsed.delta)
    }
  }

  cached = {
    factionMask,
    centralSpecialKind,
    hasCentralCountBuff,
    mlynarExtSkillCount,
    hasLingReset,
    hasLingCostToBd,
    hasMlynarLonely,
    hasWisdelExpand,
    hasChongyueExpand,
    hasTheresaDouble,
    hasMutsumiReset,
    hasDolrisRec,
    hasAmorisSpd,
    hasMberryFireworks,
    controlMood,
    controlTogetherSkills: controlTogetherSkills ?? EMPTY_TOGETHER_SKILLS,
    powerMood,
    hireMood,
    meetingMood,
    recycleMood,
    isSimpleCentralMorale:
      centralSpecialKind === 'none' &&
      factionMask === 0 &&
      mlynarExtSkillCount === 0 &&
      controlTogetherSkills === null &&
      controlMood !== null,
  }
  moraleFastPathFlagsCache.set(op, cached)
  moraleFastPathBySigCache.set(sigKey, cached)
  return cached
}

function getRoomMood(flags: MoraleFastPathFlags, type: ControlIncrementalTargetType): NumericMoodDeltas | null {
  if (type === 'central') return flags.controlMood
  if (type === 'power') return flags.powerMood
  if (type === 'contact') return flags.hireMood
  if (type === 'meeting') return flags.meetingMood
  if (type === 'recycle') return flags.recycleMood
  return ZERO_MOOD
}

function aveMujicaMoraleSum(
  hasSakiko: boolean,
  hasMutsumi: boolean,
  hasMutsumiReset: boolean,
  hasDolris: boolean,
  hasDolrisRec: boolean,
  hasAmoris: boolean,
  hasAmorisSpd: boolean,
  hasTmoris: boolean,
  dolrisDormEnth: number,
): number {
  const enthusiasm =
    (hasTmoris ? 10 : 0) +
    (hasMutsumi ? 20 : 0) +
    (hasAmoris ? 10 : 0) +
    (hasDolris ? dolrisDormEnth : 0)
  let sum = 0
  if (hasSakiko) {
    if (enthusiasm >= 40) sum += 0.05
    if (hasDolris && hasDolrisRec) sum -= 0.1
    if (hasAmoris && hasAmorisSpd) sum += 0.05
  }
  if (hasMutsumi && !(hasSakiko && hasMutsumiReset)) {
    sum += Math.floor(enthusiasm / 8) * 0.01
  }
  return sum
}

function sumMoraleRates(config: AppConfig): number {
  const rates = currentMoraleRates(config, { includeDetails: false }).rates
  let consumption = 0
  for (const k in rates) consumption += rates[k]!
  return consumption
}

function buildWorkHoursMap(config: AppConfig): Map<string, number> {
  const workHoursByOperator = new Map<string, number>()
  for (let i = 0; i < config.controlOperatorIds.length; i++) workHoursByOperator.set(config.controlOperatorIds[i]!, 0)
  for (let i = 0; i < config.rooms.length; i++) {
    const ids = config.rooms[i]!.operatorIds
    for (let j = 0; j < ids.length; j++) workHoursByOperator.set(ids[j]!, 0)
  }
  return workHoursByOperator
}

function quality(config: AppConfig, needRecycle: boolean): Quality {
  const cacheKey = qualityKey(config)
  const cached = qualityCache.get(cacheKey)
  if (cached) {
    if (needRecycle && cached.recycle === undefined) {
      cached.recycle = evaluateRecycleEfficiency(config).efficiencyPercent
    }
    return cached
  }
  // A short relief shift cannot be assumed to have completed 5/10/12 hours of warm-up.
  const workHoursByOperator = buildWorkHoursMap(config)
  const projection = projectControlOutputFast(config, { timeContext: { workHoursByOperator } })
  const consumption = sumMoraleRates(config)
  const result: Quality = {
    output: projection.daily.score,
    power: projection.powerBonusPercent,
    consumption,
    ...(needRecycle ? { recycle: evaluateRecycleEfficiency(config).efficiencyPercent } : {}),
  }
  qualityCache.set(cacheKey, result)
  return result
}

interface InactiveTogetherSkill {
  sourceReset: boolean
  partnerName: string
  scope: 's' | 'r' | 'o'
  delta: number
}

interface PreparedContextBaseline {
  control: ControlProjectionBaseline
  output: number
  power: number
  consumption: number | undefined
  cacheEntry: ControlBaselineCacheEntry
  noCtrlEntry: EmptyControlCacheEntry | undefined
  nonNeutralCtrlTokens: readonly string[] | undefined
  nonNeutralCtrlKey: string
  recycle: number
  zeroMoraleEmpty: boolean
  emptyOpMorale: boolean
  activeControlCount: number
  ctrlSimpleBaseDelta: number
  ctrlBeforeNonResetCount: number
  ctrlAssignedIds: readonly string[]
  ctrlAbyssalIds: readonly string[]
  totalActiveMoraleCount: number
  otherFacManuTradeCount: number
  otherFacPowerOfficeRecCount: number
  targetRoomPeerCount: number
  targetRoomIncomingDelta: number
  hasLingReset: boolean
  hasGladiiaInControl: boolean
  hasChongyueInControl: boolean
  hasChongyueExpand: boolean
  hasMlynarActive: boolean
  mlynarExtCount: number
  hasWisdelExpand: boolean
  hasTheresaInControl: boolean
  hasTheresaDoubleInControl: boolean
  hasAmiyaInControl: boolean
  hasVarkisInControl: boolean
  varkisHasOtherSargon: boolean
  hasSakikoInControl: boolean
  hasMutsumiInControl: boolean
  hasMutsumiResetInControl: boolean
  hasDolrisInControl: boolean
  hasDolrisRecInControl: boolean
  hasAmorisInControl: boolean
  hasAmorisSpdInControl: boolean
  hasTmorisInControl: boolean
  dolrisDormEnthusiasm: number
  ctrlSuiCount: number
  ctrlLgdCount: number
  ctrlAlterCount: number
  ctrlRainbowCount: number
  ctrlKjeragCount: number
  ctrlStudentCount: number
  ctrlLeeCount: number
  ctrlNonResetLeeCount: number
  ctrlSargonCount: number
  ctrlChenProviders: number
  ctrlAlterProviders: number
  ctrlRainbowProviders: number
  ctrlGnosisProviders: number
  ctrlPocaProviders: number
  ctrlHmauProviders: number
  ctrlIncomingRoomDelta: number
  ctrlCountRecoveryPerOp: number
  activeControlNames: Set<string> | null
  ctrlInactiveTogetherSkills: readonly InactiveTogetherSkill[]
  hasChimes: boolean
  chimesPeerCount: number
  chimesRate: number
  fireworksOverride: number
  fireworksNoChyue: number
  activeSuiInWorkplaces: number
  baseFireworks: number
  baseOtherFacRecMT: number
  baseOtherFacRecPOR: number
  abyssalPresentIds: Set<string> | null
  abyssalOutside: number
  abyssalResting: number
  abyssalFull: number
  receptionHasMeetSpdCostChar: boolean
  moraleAssignedIds: Set<string>
}

const EMPTY_INACTIVE_TOGETHER: readonly InactiveTogetherSkill[] = []

const ON_NEUTRAL_AUX = 1 << 0
const ON_NEUTRAL_OFFICE = 1 << 1
const ON_NEUTRAL_TRAIN = 1 << 2
const ON_NEUTRAL_CENTRAL = 1 << 3
const ON_PURE_STATIC_POWER = 1 << 4

const CENTRAL_OUTPUT_DESC_RE = /制造站|贸易站|发电站|无人机|生产力|订单|赤金|作战记录/
const PURE_STATIC_POWER_RE = /^power_rec_spd\[\d+\]$/

const NON_NEUTRAL_NAMES = new Set([
  '乌尔比安', '伺夜', '伊内丝', 'W', '凯尔希', '望', '战车', '赫德雷', '野鬃',
  '古米', '结城理', '逻各斯', '凛御银灰', '麒麟R夜刀', '火龙S黑角', '歌蕾蒂娅', '焰尾', '戴菲恩',
])
const NON_NEUTRAL_IDS = new Set([
  'char_4182_oblvns', 'char_4183_mortis', 'char_4184_dolris', 'char_4185_amoris', 'char_4186_tmoris',
  'char_2015_dusk', 'char_2023_ling', 'char_2024_chyue', 'char_416_zumama',
  'char_1034_jesca2', 'char_4098_vvana', 'char_206_gnosis', 'char_1035_wisdel', 'char_1044_hsgma2',
  'char_285_medic2', 'char_286_cast3', 'char_376_therex', 'char_4000_jnight', 'char_4093_frston',
  'char_4136_phonor', 'char_4188_confes', 'char_4227_gallus', 'char_1027_greyy2',
  'char_391_rosmon', 'char_4046_ebnhlz', 'char_4055_bgsnow', 'char_478_kirara', 'char_455_nothin',
  'char_4121_logos', 'char_436_whispr', 'char_4109_baslin', 'char_473_mberry',
  'char_245_cello', 'char_338_iris', 'char_4047_pianst', 'char_4143_sensi',
])

const outputNeutralFlagsCache = new WeakMap<OperatorRecord, number>()
const outputNeutralBySigCache = new Map<string, number>()

function getOutputNeutralFlags(op: OperatorRecord): number {
  let cached = outputNeutralFlagsCache.get(op)
  if (cached !== undefined) return cached
  const id = op.charId
  const sigKey = `${id}|${skillSignatureCode(op.skills)}`
  const bySig = outputNeutralBySigCache.get(sigKey)
  if (bySig !== undefined) {
    outputNeutralFlagsCache.set(op, bySig)
    return bySig
  }

  let flags = 0
  if (
    OPERATOR_MAP.has(id) &&
    !NON_NEUTRAL_IDS.has(id) &&
    !NON_NEUTRAL_NAMES.has(op.name) &&
    !hasRiicTag(op, 'sees') &&
    !hasRiicTag(op, 'durin') &&
    !hasRiicTag(op, 'monsterHunter') &&
    !hasRiicTag(op, 'workPlatform') &&
    !hasRiicTag(op, 'knight') &&
    !hasRiicTag(op, 'bubbleHunter') &&
    !matchesRiicIdentity(op, 'groupId', 'rhine') &&
    !matchesRiicIdentity(op, 'groupId', 'blacksteel') &&
    !matchesRiicIdentity(op, 'groupId', 'sui') &&
    !matchesRiicIdentity(op, 'groupId', 'elite') &&
    !matchesRiicIdentity(op, 'groupId', 'abyssal') &&
    !matchesRiicIdentity(op, 'groupId', 'lgd') &&
    !matchesRiicIdentity(op, 'groupId', 'glasgow') &&
    !matchesRiicIdentity(op, 'groupId', 'pinus') &&
    !matchesRiicIdentity(op, 'nationId', 'laterano') &&
    !matchesRiicIdentity(op, 'nationId', 'kjerag') &&
    !matchesRiicIdentity(op, 'nationId', 'siracusa') &&
    !matchesRiicIdentity(op, 'teamId', 'student')
  ) {
    flags = ON_NEUTRAL_AUX | ON_NEUTRAL_OFFICE | ON_NEUTRAL_TRAIN | ON_NEUTRAL_CENTRAL
    const skills = op.skills
    let powerSkillCount = 0
    let allPowerPureStatic = true
    for (let i = 0; i < skills.length; i++) {
      const s = skills[i]!
      const rt = s.roomType
      if (rt === 'CONTROL') {
        const b = s.buffId
        if (
          b.startsWith('control_prod') ||
          b.startsWith('control_tra_') ||
          b.startsWith('control_pow') ||
          b.startsWith('control_token_') ||
          b.startsWith('control_bd') ||
          b.startsWith('control_mp_bd') ||
          b.startsWith('control_costToBD') ||
          b.startsWith('control_mp_aegir') ||
          b.startsWith('control_mp_psk') ||
          b.startsWith('control_meeting&ord') ||
          CENTRAL_OUTPUT_DESC_RE.test(s.description)
        ) {
          flags &= ~ON_NEUTRAL_CENTRAL
        }
      } else if (rt === 'POWER') {
        powerSkillCount++
        if (!PURE_STATIC_POWER_RE.test(s.buffId)) allPowerPureStatic = false
      }
    }
    if (powerSkillCount > 0 && allPowerPureStatic) flags |= ON_PURE_STATIC_POWER
  }

  outputNeutralFlagsCache.set(op, flags)
  outputNeutralBySigCache.set(sigKey, flags)
  return flags
}

// Mirrors controlImpact.ts bit constants for exact incremental baseline reconstruction from baseNoCtrl.
const CI_BIT_SEES = 1 << 0
const CI_BIT_RHINE = 1 << 1
const CI_BIT_BLACKSTEEL = 1 << 2
const CI_BIT_DURIN = 1 << 3
const CI_BIT_SUI = 1 << 4
const CI_BIT_ELITE = 1 << 5
const CI_BIT_ULPIANUS = 1 << 6
const CI_BIT_VIGIL = 1 << 7
const CI_BIT_INES_OR_W = 1 << 8

const CI_CT_MANU_BLACKSTEEL = 1 << 0
const CI_CT_MANU_KNIGHT = 1 << 1
const CI_CT_MANU_ABYSSAL = 1 << 2
const CI_CT_MANU_PINUS = 1 << 3
const CI_CT_MANU_GOLD = 1 << 4
const CI_CT_TRADE_GLASGOW = 1 << 5
const CI_CT_TRADE_KJERAG = 1 << 6
const CI_CT_TRADE_SIRACUSA = 1 << 7
const CI_CT_TRADE_HOEDERER = 1 << 8
const CI_CT_POWER_KALTSIT = 1 << 9
const CI_CT_CTRL_AVE_OUTPUT = 1 << 11
const CI_CT_CTRL_MH_PROD = 1 << 12
const CI_CT_CTRL_MH_TRA = 1 << 13
const CI_CT_CTRL_MH_RATHALOS = 1 << 14
const CI_CT_CTRL_MH_ANY = 1 << 15
const CI_CT_CTRL_HSGMA2 = 1 << 16
const CI_CT_CTRL_LGD = 1 << 17
const CI_CT_CTRL_TACHANKA = 1 << 18
const CI_CT_CONSUMER_PERCEPTION = 1 << 19
const CI_CT_CONSUMER_SILENT_RESONANCE = 1 << 20
const CI_CT_CONSUMER_FIREWORKS = 1 << 21
const CI_CT_CONSUMER_CATNIP = 1 << 22
const CI_CT_CONSUMER_DRINK = 1 << 23
const CI_CT_MANU_HAS_POWER_MULT = 1 << 25
const CI_CT_CTRL_SAKIKO = 1 << 26
const CI_CT_CTRL_TRADE_ENTHUSIASM = 1 << 27

const CI_PCR_CTRL_TOKEN_ROBOTS = 1 << 1
const CI_PCR_CTRL_ZUMAMA = 1 << 3

const CI_CONTROL_GLOBAL_TRADE_RE = /所有贸易站订单效率\+([\d.]+)%/
const CI_CENTRAL_MANU_RE = /^进驻控制中枢时，所有制造站生产力\+([\d.]+)%/
const CI_KNOWN_HANDLED_CENTRAL_BUFFS = new Set([
  'control_prod_spd[000]', 'control_prod_spd[1000]', 'control_token_prod_spd3[000]',
  'control_token_prod_spd2[000]', 'control_token_prod_spd[000]', 'control_token_tra_spd[000]',
  'control_prod_tra_spd[000]', 'control_bd_spd[000]', 'control_prod_bd_spd[000]',
  'control_prod_bd_spd[010]', 'control_prod_fraction[000]', 'control_mp_aegir2[000]',
  'control_mp_aegir2[010]', 'control_mp_psk[000]', 'control_tra_limit&spd[010]',
  'control_tra_limit&spd3[000]', 'control_tra_limit&spd2[000]', 'control_tra_limit&spd[000]',
  'control_meeting&ord[000]', 'control_meeting&ord[001]', 'control_pow_bot[000]',
  'control_costToBD[000]', 'control_mp_bd[000]', 'control_mp_bd[010]',
  'control_mp_bd2[000]', 'control_mp_bd&trade[000]', 'control_mp_bd_cost_expand[000]',
  'control_mp_aegir1[000]', 'control_mp_cost&bd2[000]', 'control_mp_cost&bd2[010]',
  'control_mp_cost&bd3[000]',
])

interface CtrlOpOutputMeta {
  presenceMask: number
  isKaltsit: boolean
  isWang: boolean
  isMonsterHunter: boolean
  isSakiko: boolean
  isDolris: boolean
  aveEnthusiasmDelta: number
  hasTokenTraMh: boolean
  hasEnthusiasmTrade: boolean
  centralStaticTradeBonus: number
  ctrlBaselineTargetMask: number
  ctrlBaselinePcrMask: number
  ctrlManuTargetMask: number
  ctrlTradeTargetMask: number
  hasUnknownCentralOutputSkill: boolean
}

const ctrlOpOutputMetaCache = new WeakMap<OperatorRecord, CtrlOpOutputMeta>()
const ctrlOpOutputMetaBySigCache = new Map<string, CtrlOpOutputMeta>()

function getCtrlOpOutputMeta(op: OperatorRecord): CtrlOpOutputMeta {
  let cached = ctrlOpOutputMetaCache.get(op)
  if (cached !== undefined) return cached
  const id = op.charId
  const sigKey = `${id}|${skillSignatureCode(op.skills)}`
  const bySig = ctrlOpOutputMetaBySigCache.get(sigKey)
  if (bySig !== undefined) {
    ctrlOpOutputMetaCache.set(op, bySig)
    return bySig
  }

  let presenceMask = 0
  if (hasRiicTag(op, 'sees')) presenceMask |= CI_BIT_SEES
  if (matchesRiicIdentity(op, 'groupId', 'rhine')) presenceMask |= CI_BIT_RHINE
  if (matchesRiicIdentity(op, 'groupId', 'blacksteel')) presenceMask |= CI_BIT_BLACKSTEEL
  if (hasRiicTag(op, 'durin')) presenceMask |= CI_BIT_DURIN
  if (matchesRiicIdentity(op, 'groupId', 'sui')) presenceMask |= CI_BIT_SUI
  if (matchesRiicIdentity(op, 'groupId', 'elite')) presenceMask |= CI_BIT_ELITE
  const name = op.name
  if (name === '乌尔比安') presenceMask |= CI_BIT_ULPIANUS
  if (name === '伺夜') presenceMask |= CI_BIT_VIGIL
  if (name === '伊内丝' || name === 'W') presenceMask |= CI_BIT_INES_OR_W

  const isKaltsit = name === '凯尔希'
  const isWang = name === '望'
  const isMonsterHunter = hasRiicTag(op, 'monsterHunter')
  const isSakiko = id === 'char_4182_oblvns'
  const isDolris = id === 'char_4184_dolris'
  const aveEnthusiasmDelta =
    id === 'char_4186_tmoris' || id === 'char_4185_amoris' ? 10 : id === 'char_4183_mortis' ? 20 : 0

  let ctrlBaselineTargetMask = 0
  let ctrlBaselinePcrMask = 0
  let ctrlManuTargetMask = isSakiko ? CI_CT_MANU_GOLD : 0
  let ctrlTradeTargetMask = name === '凛御银灰' ? CI_CT_TRADE_KJERAG : 0
  let hasTokenTraMh = false
  let hasEnthusiasmTrade = false
  let centralStaticTradeBonus = 0
  let hasUnknownCentralOutputSkill = false

  if (isSakiko) ctrlBaselineTargetMask |= CI_CT_CTRL_AVE_OUTPUT | CI_CT_CTRL_SAKIKO
  if (name === '火龙S黑角') ctrlBaselineTargetMask |= CI_CT_CTRL_MH_RATHALOS
  if (isMonsterHunter) ctrlBaselineTargetMask |= CI_CT_CTRL_MH_ANY
  if (id !== 'char_1044_hsgma2' && matchesRiicIdentity(op, 'groupId', 'lgd')) ctrlBaselineTargetMask |= CI_CT_CTRL_LGD

  const skills = op.skills
  for (let i = 0; i < skills.length; i++) {
    const s = skills[i]!
    if (s.roomType !== 'CONTROL') continue
    const b = s.buffId
    if (b === 'control_mp_bd&trade[000]') ctrlBaselineTargetMask |= CI_CT_CTRL_AVE_OUTPUT | CI_CT_CTRL_TRADE_ENTHUSIASM
    else if (b === 'control_token_prod_spd2[000]') ctrlBaselineTargetMask |= CI_CT_CTRL_MH_PROD
    else if (b === 'control_token_tra_spd[000]') ctrlBaselineTargetMask |= CI_CT_CTRL_MH_TRA
    else if (b === 'control_token_prod_spd3[000]') ctrlBaselineTargetMask |= CI_CT_CTRL_HSGMA2
    else if (b === 'control_token_prod_spd[000]') ctrlBaselinePcrMask |= CI_PCR_CTRL_TOKEN_ROBOTS
    else if (b === 'control_mp_bd[010]' && name === '战车') ctrlBaselineTargetMask |= CI_CT_CTRL_TACHANKA

    let handled = false
    if (b === 'control_token_tra_spd[000]') { hasTokenTraMh = true; handled = true }
    else if (b === 'control_mp_bd&trade[000]') { hasEnthusiasmTrade = true; handled = true }
    else if (b === 'control_bd_spd[000]' && id === 'char_1034_jesca2') { ctrlManuTargetMask |= CI_CT_MANU_BLACKSTEEL; handled = true }
    else if (b === 'control_prod_fraction[000]' && id === 'char_4098_vvana') { ctrlManuTargetMask |= CI_CT_MANU_KNIGHT; handled = true }
    else if ((b === 'control_mp_aegir2[000]' || b === 'control_mp_aegir2[010]') && name === '歌蕾蒂娅') { ctrlManuTargetMask |= CI_CT_MANU_ABYSSAL; handled = true }
    else if (b === 'control_mp_psk[000]' && name === '焰尾') { ctrlManuTargetMask |= CI_CT_MANU_PINUS; handled = true }
    else if (b === 'control_tra_limit&spd[010]' && name === '戴菲恩') { ctrlTradeTargetMask |= CI_CT_TRADE_GLASGOW; handled = true }
    else if (b === 'control_tra_limit&spd2[000]' && id === 'char_4186_tmoris') { ctrlTradeTargetMask |= CI_CT_TRADE_SIRACUSA; handled = true }
    else if (b === 'control_tra_limit&spd[000]' && id === 'char_206_gnosis') { ctrlTradeTargetMask |= CI_CT_TRADE_KJERAG; handled = true }
    else if ((b === 'control_meeting&ord[000]' || b === 'control_meeting&ord[001]') && id === 'char_1035_wisdel') { ctrlTradeTargetMask |= CI_CT_TRADE_HOEDERER; handled = true }
    else if (CI_KNOWN_HANDLED_CENTRAL_BUFFS.has(b)) { handled = true }

    if (!isWang && b !== 'control_token_tra_spd[000]' && b !== 'control_mp_bd&trade[000]') {
      const tm = CI_CONTROL_GLOBAL_TRADE_RE.exec(s.description)
      if (tm) {
        const val = Number(tm[1])
        if (val > centralStaticTradeBonus) centralStaticTradeBonus = val
        handled = true
      }
    }
    if (!isWang && !handled && CI_CENTRAL_MANU_RE.test(s.description)) handled = true
    if (
      !handled &&
      (b.startsWith('control_prod') ||
        b.startsWith('control_tra_') ||
        b.startsWith('control_pow') ||
        b.startsWith('control_token_') ||
        b.startsWith('control_bd') ||
        b.startsWith('control_mp_bd') ||
        b.startsWith('control_costToBD') ||
        b.startsWith('control_mp_aegir') ||
        b.startsWith('control_mp_psk') ||
        b.startsWith('control_meeting&ord') ||
        CENTRAL_OUTPUT_DESC_RE.test(s.description))
    ) {
      hasUnknownCentralOutputSkill = true
    }
  }

  cached = {
    presenceMask,
    isKaltsit,
    isWang,
    isMonsterHunter,
    isSakiko,
    isDolris,
    aveEnthusiasmDelta,
    hasTokenTraMh,
    hasEnthusiasmTrade,
    centralStaticTradeBonus,
    ctrlBaselineTargetMask,
    ctrlBaselinePcrMask,
    ctrlManuTargetMask,
    ctrlTradeTargetMask,
    hasUnknownCentralOutputSkill,
  }
  ctrlOpOutputMetaCache.set(op, cached)
  ctrlOpOutputMetaBySigCache.set(sigKey, cached)
  return cached
}

const EMPTY_STR_ARR: readonly string[] = []

function buildSortedCtrlTokens(ids: readonly string[], records: Readonly<Record<string, OperatorRecord>>): { tokens: readonly string[]; key: string } {
  const len = ids.length
  if (len === 0) return { tokens: EMPTY_STR_ARR, key: '' }
  const token = (id: string) => {
    const rec = records[id]
    return rec ? `${internOpId(id)}:${skillSignatureCode(rec.skills)}` : `${internOpId(id)}:?`
  }
  if (len === 1) {
    const t = token(ids[0]!)
    return { tokens: [t], key: t }
  }
  if (len === 2) {
    const a = token(ids[0]!), b = token(ids[1]!)
    return a <= b ? { tokens: [a, b], key: `${a},${b}` } : { tokens: [b, a], key: `${b},${a}` }
  }
  const arr = new Array<string>(len)
  for (let i = 0; i < len; i++) arr[i] = token(ids[i]!)
  arr.sort()
  return { tokens: arr, key: arr.join(',') }
}

function insertSortedToken(tokens: readonly string[], extra: string): string {
  const len = tokens.length
  if (len === 0) return extra
  if (len === 1) {
    const a = tokens[0]!
    return extra <= a ? `${extra},${a}` : `${a},${extra}`
  }
  let out = ''
  let inserted = false
  for (let i = 0; i < len; i++) {
    const cur = tokens[i]!
    if (!inserted && extra <= cur) {
      if (out.length > 0) out += ','
      out += extra
      inserted = true
    }
    if (out.length > 0) out += ','
    out += cur
  }
  if (!inserted) out += ',' + extra
  return out
}

function getOrBuildControlBaseline(
  config: AppConfig,
  records: Readonly<Record<string, OperatorRecord>>,
  fixedPart: string,
  validatedNoDup: boolean,
): {
  control: ControlProjectionBaseline
  noCtrlEntry?: EmptyControlCacheEntry
  nonNeutralCtrlTokens?: readonly string[]
  nonNeutralCtrlKey?: string
} {
  if (config.zeroMoraleOperatorIds.length > 0 || config.controlOperatorIds.length > 5) {
    return { control: prepareControlProjectionBaseline(config, buildWorkHoursMap(config)) }
  }
  const opMorale = config.operatorMorale
  const origControl = config.controlOperatorIds
  const fo = config.facilityOperatorIds
  const rooms = config.rooms

  if (validatedNoDup) {
    for (let i = 0; i < origControl.length; i++) {
      if (!OPERATOR_MAP.has(origControl[i]!)) {
        return { control: prepareControlProjectionBaseline(config, buildWorkHoursMap(config)) }
      }
    }
  } else {
    const fixedPresent = new Set<string>()
    for (let i = 0; i < rooms.length; i++) {
      const ids = rooms[i]!.operatorIds
      for (let j = 0; j < ids.length; j++) fixedPresent.add(ids[j]!)
    }
    const dorms = fo.dormitories
    for (let i = 0; i < dorms.length; i++) {
      const d = dorms[i]!
      for (let j = 0; j < d.length; j++) fixedPresent.add(d[j]!)
    }
    const extraWp = config.efficiencyResources.extraWorkplaceOperatorIds
    for (let i = 0; i < extraWp.length; i++) fixedPresent.add(extraWp[i]!)
    const extraTr = config.efficiencyResources.trainingOperatorIds
    for (let i = 0; i < extraTr.length; i++) fixedPresent.add(extraTr[i]!)

    const seenDynamic = new Set<string>()
    let hasSpecialOrDup = false
    for (let i = 0; i < origControl.length; i++) {
      const id = origControl[i]!
      if (!OPERATOR_MAP.has(id) || fixedPresent.has(id) || seenDynamic.has(id)) { hasSpecialOrDup = true; break }
      seenDynamic.add(id)
    }
    const checkAux = (ids: readonly string[] | undefined) => {
      if (hasSpecialOrDup || !ids) return
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i]!
        if (fixedPresent.has(id) || seenDynamic.has(id)) { hasSpecialOrDup = true; return }
        seenDynamic.add(id)
      }
    }
    checkAux(fo.reception)
    checkAux(fo.workshop)
    checkAux(fo.office)
    checkAux(fo.training)
    if (config.facilities.recycle) checkAux(fo.recycle)
    if (hasSpecialOrDup) {
      return { control: prepareControlProjectionBaseline(config, buildWorkHoursMap(config)) }
    }
  }

  // Strip strictly output-neutral aux operators so aux staffing shares the same non-control base.
  const strippedAuxIds: string[] = []
  const filterAux = (ids: string[], requiredBit: number): string[] | null => {
    let kept: string[] | null = null
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!
      const op = records[id]
      const m = opMorale[id]
      if (op !== undefined && (m === undefined || m > 0) && (getOutputNeutralFlags(op) & requiredBit) !== 0) {
        if (kept === null) kept = ids.slice(0, i)
        strippedAuxIds.push(id)
      } else if (kept !== null) {
        kept.push(id)
      }
    }
    return kept
  }

  const origReception = fo.reception
  const origWorkshop = fo.workshop
  const origOffice = fo.office
  const origTraining = fo.training
  const origRecycle = fo.recycle

  const nextReception = filterAux(origReception, ON_NEUTRAL_AUX)
  const nextWorkshop = filterAux(origWorkshop, ON_NEUTRAL_AUX)
  const nextOffice = filterAux(origOffice, ON_NEUTRAL_OFFICE)
  const nextTraining = filterAux(origTraining, ON_NEUTRAL_TRAIN)
  const nextRecycle = origRecycle !== undefined && config.facilities.recycle ? filterAux(origRecycle, ON_NEUTRAL_AUX) : null

  const nonNeutralCtrlIds: string[] = []
  for (let i = 0; i < origControl.length; i++) {
    const id = origControl[i]!
    const op = records[id]
    const m = opMorale[id]
    if (!(op !== undefined && (m === undefined || m > 0) && (getOutputNeutralFlags(op) & ON_NEUTRAL_CENTRAL) !== 0)) {
      nonNeutralCtrlIds.push(id)
    }
  }

  // Step 1: obtain (or compute once) the empty-control baseline for this non-control state.
  config.controlOperatorIds = []
  if (nextReception !== null) fo.reception = nextReception
  if (nextWorkshop !== null) fo.workshop = nextWorkshop
  if (nextOffice !== null) fo.office = nextOffice
  if (nextTraining !== null) fo.training = nextTraining
  if (nextRecycle !== null) fo.recycle = nextRecycle

  let noCtrlEntry: EmptyControlCacheEntry
  try {
    const noCtrlKey = `${fixedPart}||${qualityKeyAuxPart(fo, records)}`
    const hit = emptyControlBaselineCache.get(noCtrlKey)
    if (hit !== undefined) {
      noCtrlEntry = hit
    } else {
      const built = prepareControlProjectionBaseline(config, buildWorkHoursMap(config))
      built.cachedPureGlobalOutputs ??= new Map()
      noCtrlEntry = {
        baseline: built,
        roomEvalCache: new Array(rooms.length),
        contextCache: new Map(),
        centralScoreCache: new Map(),
        powerScoreCache: new Map(),
      }
      if (emptyControlBaselineCache.size >= MAX_EMPTY_CONTROL_CACHE) emptyControlBaselineCache.clear()
      emptyControlBaselineCache.set(noCtrlKey, noCtrlEntry)
    }
  } finally {
    config.controlOperatorIds = origControl
    fo.reception = origReception
    fo.workshop = origWorkshop
    fo.office = origOffice
    fo.training = origTraining
    fo.recycle = origRecycle
  }

  const baseNoCtrl = noCtrlEntry.baseline
  const { tokens: nonNeutralCtrlTokens, key: nonNeutralCtrlKey } = buildSortedCtrlTokens(nonNeutralCtrlIds, records)

  // Fast path: zero non-neutral control operators (every output room is identical to baseNoCtrl!).
  if (nonNeutralCtrlIds.length === 0) {
    if (origControl.length === 0 && strippedAuxIds.length === 0) {
      return { control: baseNoCtrl, noCtrlEntry, nonNeutralCtrlTokens, nonNeutralCtrlKey }
    }
    const present = new Set(baseNoCtrl.present)
    const active = new Set(baseNoCtrl.active)
    const morale = new Map(baseNoCtrl.morale)
    const workHoursByOperator = new Map(baseNoCtrl.workHoursByOperator)
    for (let i = 0; i < origControl.length; i++) {
      const id = origControl[i]!
      const m = opMorale[id] ?? 24
      present.add(id)
      morale.set(id, m)
      if (m > 0) active.add(id)
      workHoursByOperator.set(id, 0)
    }
    for (let i = 0; i < strippedAuxIds.length; i++) {
      const id = strippedAuxIds[i]!
      present.add(id)
      active.add(id)
      morale.set(id, opMorale[id] ?? 24)
    }
    return {
      control: {
        ...baseNoCtrl,
        controlCount: origControl.length,
        present,
        active,
        morale,
        workHoursByOperator,
        timeContext: { workHoursByOperator },
      },
      noCtrlEntry,
      nonNeutralCtrlTokens,
      nonNeutralCtrlKey,
    }
  }

  // Step 2: reconstruct exact ControlProjectionBaseline from baseNoCtrl + per-room evaluation cache.
  const present = new Set(baseNoCtrl.present)
  const active = new Set(baseNoCtrl.active)
  const morale = new Map(baseNoCtrl.morale)
  const workHoursByOperator = new Map(baseNoCtrl.workHoursByOperator)
  for (let i = 0; i < origControl.length; i++) {
    const id = origControl[i]!
    const m = opMorale[id] ?? 24
    present.add(id)
    morale.set(id, m)
    if (m > 0) active.add(id)
    workHoursByOperator.set(id, 0)
  }
  for (let i = 0; i < strippedAuxIds.length; i++) {
    const id = strippedAuxIds[i]!
    present.add(id)
    active.add(id)
    morale.set(id, opMorale[id] ?? 24)
  }
  const timeContext = { workHoursByOperator }

  // Obtain cached RiicGlobalContext for (baseNoCtrl, nonNeutralCtrlIds) with neutral ops stripped.
  let context = noCtrlEntry.contextCache.get(nonNeutralCtrlKey)
  if (context === undefined) {
    config.controlOperatorIds = nonNeutralCtrlIds
    if (nextReception !== null) fo.reception = nextReception
    if (nextWorkshop !== null) fo.workshop = nextWorkshop
    if (nextOffice !== null) fo.office = nextOffice
    if (nextTraining !== null) fo.training = nextTraining
    if (nextRecycle !== null) fo.recycle = nextRecycle
    try {
      context = buildRiicGlobalContext(config, active, morale)
    } finally {
      config.controlOperatorIds = origControl
      fo.reception = origReception
      fo.workshop = origWorkshop
      fo.office = origOffice
      fo.training = origTraining
      fo.recycle = origRecycle
    }
    noCtrlEntry.contextCache.set(nonNeutralCtrlKey, context)
  }

  // Compute exact control-side masks, enthusiasm, and centralTradeMax (matching controlImpact.ts computeBaselineMasks).
  let sensitivityMask = baseNoCtrl.sensitivityMask
  let centralTargetMask = baseNoCtrl.centralTargetMask
  let powerCrossRoomMask = baseNoCtrl.powerCrossRoomMask
  let enthusiasm = 0
  let unionPresenceMask = 0
  let ctrlManuTargetMask = 0
  let ctrlTradeTargetMask = 0
  let hasKaltsitCtrl = false
  let hasSakikoCtrl = false
  let anyUnknownCtrlSkill = false
  let activeMhCount = 0

  const activeMetas: CtrlOpOutputMeta[] = []
  for (let i = 0; i < nonNeutralCtrlIds.length; i++) {
    const id = nonNeutralCtrlIds[i]!
    if (id === 'char_2024_chyue') sensitivityMask |= CI_BIT_SUI
    if (id === 'char_416_zumama') powerCrossRoomMask |= CI_PCR_CTRL_ZUMAMA
    if (!active.has(id)) continue
    const op = records[id] ?? OPERATOR_MAP.get(id)
    if (!op) continue
    const meta = getCtrlOpOutputMeta(op)
    activeMetas.push(meta)
    enthusiasm += meta.aveEnthusiasmDelta + (meta.isDolris ? config.dormitoryOccupantCount : 0)
    centralTargetMask |= meta.ctrlBaselineTargetMask
    powerCrossRoomMask |= meta.ctrlBaselinePcrMask
    unionPresenceMask |= meta.presenceMask
    ctrlManuTargetMask |= meta.ctrlManuTargetMask
    ctrlTradeTargetMask |= meta.ctrlTradeTargetMask
    if (meta.isKaltsit) hasKaltsitCtrl = true
    if (meta.isSakiko) hasSakikoCtrl = true
    if (meta.hasUnknownCentralOutputSkill) anyUnknownCtrlSkill = true
    if (meta.isMonsterHunter) activeMhCount++
  }

  let centralTradeMax = 0
  for (let i = 0; i < activeMetas.length; i++) {
    const meta = activeMetas[i]!
    if (meta.centralStaticTradeBonus > centralTradeMax) centralTradeMax = meta.centralStaticTradeBonus
    if (meta.isWang && baseNoCtrl.centralExternalRoomCount >= baseNoCtrl.centralManuRoomCount && 7 > centralTradeMax) {
      centralTradeMax = 7
    }
    if (meta.hasTokenTraMh) {
      const otherMh = meta.isMonsterHunter ? activeMhCount > 1 : activeMhCount > 0
      if (otherMh && 7 > centralTradeMax) centralTradeMax = 7
    }
    if (meta.hasEnthusiasmTrade) {
      const val = Math.floor(enthusiasm / 8)
      if (val > centralTradeMax) centralTradeMax = val
    }
  }

const baseCtx = baseNoCtrl.context
  const baseSens = baseNoCtrl.sensitivityMask
  const baseTm = baseNoCtrl.centralTargetMask
  const epsChanged =
    context.effectivePowerStations.count !== baseCtx.effectivePowerStations.count ||
    context.effectivePowerStations.greyBonus !== baseCtx.effectivePowerStations.greyBonus ||
    context.effectivePowerStations.eunectesBonus !== baseCtx.effectivePowerStations.eunectesBonus
  const anyGlobalResChanged =
    ((baseTm & CI_CT_CONSUMER_PERCEPTION) !== 0 &&
      (context.perceptionInformation.effective !== baseCtx.perceptionInformation.effective ||
        context.thoughtChain.effective !== baseCtx.thoughtChain.effective)) ||
    ((baseTm & CI_CT_CONSUMER_SILENT_RESONANCE) !== 0 &&
      context.silentResonance.effective !== baseCtx.silentResonance.effective) ||
    ((baseSens & CI_BIT_DURIN) !== 0 &&
      (context.goldProductionLines.effective !== baseCtx.goldProductionLines.effective ||
        context.durinGoldProductionLines !== baseCtx.durinGoldProductionLines)) ||
    ((baseTm & CI_CT_CONSUMER_FIREWORKS) !== 0 &&
      context.worldlyFireworks !== baseCtx.worldlyFireworks) ||
    ((baseSens & CI_BIT_SUI) !== 0 &&
      context.suiFacilities !== baseCtx.suiFacilities) ||
    ((baseSens & CI_BIT_ELITE) !== 0 &&
      context.eliteFacilities !== baseCtx.eliteFacilities) ||
    ((baseTm & CI_CT_CONSUMER_CATNIP) !== 0 &&
      context.woodCatnip !== baseCtx.woodCatnip) ||
    ((baseTm & CI_CT_CONSUMER_DRINK) !== 0 &&
      context.ursuSpecialDrink !== baseCtx.ursuSpecialDrink) ||
    context.unquantifiedControlSkills.length !== 0
  const anyPresenceSensHit = (unionPresenceMask & baseSens) !== 0
  const generalDirty = anyGlobalResChanged || anyPresenceSensHit || anyUnknownCtrlSkill
  const canSharePureGlobalCache =
    !generalDirty &&
    !(epsChanged && (baseTm & CI_CT_MANU_HAS_POWER_MULT) !== 0) &&
    !(hasKaltsitCtrl && (baseTm & CI_CT_POWER_KALTSIT) !== 0) &&
    !(hasSakikoCtrl && (baseTm & CI_CT_MANU_GOLD) !== 0) &&
    (baseTm & (ctrlManuTargetMask | ctrlTradeTargetMask)) === 0

  const roomCount = rooms.length
  const roomDailies: ControlDailyValue[] = new Array(roomCount)
  const roomMasks = baseNoCtrl.roomTargetMasks
  let powerBonusByRoomId = baseNoCtrl.powerBonusByRoomId
  let powerMapCloned = false
  let powerBonusPercent = 0
  let exp = 0
  let goldValue = 0
  let orderFaceValue = 0
  let virtualGoldValue = 0
  let fragments = 0
  let orundum = 0

  // Lazy shared global room-cache prefix for rooms that only depend on room state + control buffs (not generalDirty).
  let globalRoomEnvPrefix: string | undefined
  const getGlobalRoomEnvPrefix = () => {
    if (globalRoomEnvPrefix !== undefined) return globalRoomEnvPrefix
    const f = config.facilities
    const w = config.productionWeights
    let layoutSig = ''
    for (let k = 0; k < roomCount; k++) {
      const rk = rooms[k]!
      layoutSig += `${rk.type[0]}${rk.level}${rk.product[0]}${rk.strategy[0]}`
    }
    const eps = context.effectivePowerStations
    globalRoomEnvPrefix = `${config.jayeElite0 ? 1 : 0}|${config.dormitoryOccupantCount}|${f.central ?? ''},${f.reception},${f.workshop},${f.office},${f.training},${f.recycle ?? ''},${f.dormitories.join(',')}|${w ? `${w.exp ?? ''},${w.gold ?? ''},${w.orders ?? ''},${w.fragments ?? ''},${w.orundum ?? ''}` : ''}|${layoutSig}|${context.perceptionInformation.effective},${context.thoughtChain.effective},${context.silentResonance.effective},${context.goldProductionLines.effective},${context.physicalGoldProductionLines},${context.durinGoldProductionLines},${context.engineeringRobots},${eps.count},${eps.greyBonus},${eps.eunectesBonus},${context.monsterCuisine},${context.worldlyFireworks},${context.suiFacilities},${context.eliteFacilities},${context.woodCatnip},${context.ursuSpecialDrink}`
    return globalRoomEnvPrefix
  }

  for (let i = 0; i < roomCount; i++) {
    const room = rooms[i]!
    const rt = room.type
    let rd: ControlDailyValue
    let roomCacheKey: string | null = null
    let useGlobalRoomCache = false

    if (rt === 'power') {
      const powerHit = hasKaltsitCtrl && (roomMasks[i]! & CI_CT_POWER_KALTSIT) !== 0
      if (!generalDirty && !powerHit) {
        rd = baseNoCtrl.roomDailies[i]!
        powerBonusPercent += baseNoCtrl.powerBonusByRoomId.get(room.id) ?? 0
      } else {
        roomCacheKey = `P:${nonNeutralCtrlKey}`
        rd = baseNoCtrl.roomDailies[i]!
      }
    } else if (rt === 'manufacture') {
      const manuHit =
        (roomMasks[i]! & ctrlManuTargetMask) !== 0 ||
        (hasSakikoCtrl && (roomMasks[i]! & CI_CT_MANU_GOLD) !== 0) ||
        (epsChanged && (roomMasks[i]! & CI_CT_MANU_HAS_POWER_MULT) !== 0)
      if (!generalDirty && !manuHit) {
        if (context.centralManufactureBonus === baseNoCtrl.centralManuBonus) {
          rd = baseNoCtrl.roomDailies[i]!
        } else {
          roomCacheKey = `M:${context.centralManufactureBonus}`
          useGlobalRoomCache = baseSens === 0 && (roomMasks[i]! & CI_CT_MANU_HAS_POWER_MULT) === 0
          rd = baseNoCtrl.roomDailies[i]!
        }
      } else if (!generalDirty && baseSens === 0) {
        roomCacheKey = `MG:${nonNeutralCtrlKey}`
        useGlobalRoomCache = true
        rd = baseNoCtrl.roomDailies[i]!
      } else {
        roomCacheKey = `MC:${nonNeutralCtrlKey}`
        rd = baseNoCtrl.roomDailies[i]!
      }
    } else {
      const tradeHit = (roomMasks[i]! & ctrlTradeTargetMask) !== 0
      if (!generalDirty && !tradeHit) {
        if (centralTradeMax === baseNoCtrl.centralTradeMax) {
          rd = baseNoCtrl.roomDailies[i]!
        } else {
          roomCacheKey = `T:${centralTradeMax}`
          useGlobalRoomCache = baseSens === 0
          rd = baseNoCtrl.roomDailies[i]!
        }
      } else if (!generalDirty && baseSens === 0) {
        roomCacheKey = `TG:${nonNeutralCtrlKey}`
        useGlobalRoomCache = true
        rd = baseNoCtrl.roomDailies[i]!
      } else {
        roomCacheKey = `TC:${nonNeutralCtrlKey}`
        rd = baseNoCtrl.roomDailies[i]!
      }
    }

    if (roomCacheKey !== null) {
      let cached: { daily: ControlDailyValue; powerBonus: number } | undefined
      let globalKey = ''
      if (useGlobalRoomCache) {
        globalKey = `${roomCacheKey}|${getGlobalRoomEnvPrefix()}|${room.type[0]},${room.level},${room.product[0]},${room.strategy[0]},${room.quality[0]},${room.specialOrder},${room.skillBonus}/${appendOperatorList(room.operatorIds, records)}`
        // This cache outlives the roster and its inventory. The factory lineup alone
        // cannot describe the unlocked skill of a provider in another room.
        if (rt === 'manufacture' && room.operatorIds.includes('char_496_wildmn') && justiceKnightSupportsWildMane(config)) {
          globalKey += '|jnight'
        }
        cached = globalCtrlRoomEvalCache.get(globalKey)
      } else {
        const rCache = noCtrlEntry.roomEvalCache[i]
        cached = rCache !== undefined ? rCache.get(roomCacheKey) : undefined
      }
      if (cached !== undefined) {
        rd = cached.daily
        if (rt === 'power') {
          powerBonusPercent += cached.powerBonus
          if (cached.powerBonus !== (baseNoCtrl.powerBonusByRoomId.get(room.id) ?? 0)) {
            if (!powerMapCloned) { powerBonusByRoomId = new Map(baseNoCtrl.powerBonusByRoomId); powerMapCloned = true }
            powerBonusByRoomId.set(room.id, cached.powerBonus)
          }
        }
      } else {
        const evalRes = evaluateOperators(room, config, active, morale, context, timeContext, NO_DETAILS)
        const priced = priceEvaluatedRoom(room, evalRes, config, true, baseNoCtrl.preparedWeights)
        rd = priced.daily
        const pb = rt === 'power' ? evalRes.efficiencyPercent - 100 : 0
        const entryVal = { daily: rd, powerBonus: pb }
        if (useGlobalRoomCache) {
          if (globalCtrlRoomEvalCache.size >= MAX_GLOBAL_CTRL_ROOM_CACHE) globalCtrlRoomEvalCache.clear()
          globalCtrlRoomEvalCache.set(globalKey, entryVal)
        } else {
          let rCache = noCtrlEntry.roomEvalCache[i]
          if (rCache === undefined) { rCache = new Map(); noCtrlEntry.roomEvalCache[i] = rCache }
          rCache.set(roomCacheKey, entryVal)
        }
        if (rt === 'power') {
          powerBonusPercent += pb
          if (pb !== (baseNoCtrl.powerBonusByRoomId.get(room.id) ?? 0)) {
            if (!powerMapCloned) { powerBonusByRoomId = new Map(baseNoCtrl.powerBonusByRoomId); powerMapCloned = true }
            powerBonusByRoomId.set(room.id, pb)
          }
        }
      }
    }

    roomDailies[i] = rd
    exp += rd.exp
    goldValue += rd.goldValue
    orderFaceValue += rd.orderFaceValue
    if (rd.virtualGoldValue) virtualGoldValue += rd.virtualGoldValue
    if (rd.fragments) fragments += rd.fragments
    if (rd.orundum) orundum += rd.orundum
  }

  const output = scoreControlDailyFast(
    {
      exp,
      goldValue,
      orderFaceValue,
      score: 0,
      ...(virtualGoldValue > 0 ? { virtualGoldValue } : {}),
      ...(fragments > 0 ? { fragments } : {}),
      ...(orundum > 0 ? { orundum } : {}),
    },
    baseNoCtrl.preparedWeights,
  )

  return {
    control: {
      output,
      power: powerBonusPercent,
      controlCount: origControl.length,
      present,
      active,
      morale,
      context,
      zeroMoraleSet: baseNoCtrl.zeroMoraleSet,
      workHoursByOperator,
      timeContext,
      sensitivityMask,
      centralTargetMask,
      centralManuBonus: context.centralManufactureBonus,
      centralTradeMax,
      centralEnthusiasm: enthusiasm,
      centralManuRoomCount: baseNoCtrl.centralManuRoomCount,
      centralExternalRoomCount: baseNoCtrl.centralExternalRoomCount,
      hasRosmontisActive: baseNoCtrl.hasRosmontisActive,
      hasEbenholzActive: baseNoCtrl.hasEbenholzActive,
      powerCrossRoomMask,
      greyy2PowerRoomId: baseNoCtrl.greyy2PowerRoomId,
      trainingExtraHasLogos: baseNoCtrl.trainingExtraHasLogos,
      powerBonusByRoomId,
      roomDailies,
      roomTargetMasks: roomMasks,
      preparedWeights: baseNoCtrl.preparedWeights,
      cachedPureGlobalOutputs: canSharePureGlobalCache ? baseNoCtrl.cachedPureGlobalOutputs : undefined,
      cachedGreyy2LostOutput: canSharePureGlobalCache ? baseNoCtrl.cachedGreyy2LostOutput : undefined,
    },
    noCtrlEntry,
    nonNeutralCtrlTokens,
    nonNeutralCtrlKey,
  }
}

function getOrBuildNonControlMoraleSummary(
  config: AppConfig,
  records: Readonly<Record<string, OperatorRecord>>,
  nonCtrlMoraleKey: string,
): NonControlMoraleSummary {
  let cached = nonCtrlMoraleSummaryCache.get(nonCtrlMoraleKey)
  if (cached !== undefined) return cached

  const opMorale = config.operatorMorale
  const moraleAssignedIds = new Set<string>()
  let otherActiveCount = 0
  let otherFacManuTradeCount = 0
  let otherFacPowerOfficeRecCount = 0
  let hasChimes = false
  let chimesPeerCount = 0
  let chimesRate = 0
  let nonCtrlFireworks = 0
  let nonCtrlActiveSui = 0

  const rooms = config.rooms
  for (let i = 0; i < rooms.length; i++) {
    const room = rooms[i]!
    const ids = room.operatorIds
    const len = ids.length
    if (len === 0) continue
    let roomActiveCount = 0
    let roomHasChimes = false
    let roomChimesRate = 0
    for (let j = 0; j < len; j++) {
      const id = ids[j]!
      moraleAssignedIds.add(id)
      const op = records[id] ?? OPERATOR_MAP.get(id)
      if (op === undefined) continue
      const m = opMorale[id]
      if (m !== undefined && m <= 0) continue
      roomActiveCount++
      otherActiveCount++
      if (room.type === 'power') otherFacPowerOfficeRecCount++
      else otherFacManuTradeCount++
      const fl = getMoraleFastPathFlags(op)
      if (fl.factionMask & MF_SUI) nonCtrlActiveSui++
      if (room.type === 'trading') {
        if (id === 'char_4083_chimes' && !hasChimes) {
          roomHasChimes = true
          let isE2 = false
          const sk = op.skills
          for (let k = 0; k < sk.length; k++) {
            if (sk[k]!.buffId === 'trade_cost&bd2[001]') { isE2 = true; break }
          }
          roomChimesRate = isE2 ? 0.02 : 0.01
        } else if (id === 'char_455_nothin') {
          const sk = op.skills
          for (let k = 0; k < sk.length; k++) {
            if (sk[k]!.buffId === 'trade_ord_spd_bd_n2[000]') {
              nonCtrlFireworks += config.dormitoryOccupantCount
              break
            }
          }
        }
      }
    }
    if (roomHasChimes) {
      hasChimes = true
      chimesPeerCount = roomActiveCount
      chimesRate = roomChimesRate
    }
  }

  const fo = config.facilityOperatorIds
  const fac = config.facilities
  const officeIds = fo.office
  for (let i = 0; i < officeIds.length; i++) {
    const id = officeIds[i]!
    moraleAssignedIds.add(id)
    const op = records[id] ?? OPERATOR_MAP.get(id)
    if (op === undefined) continue
    const fl = getMoraleFastPathFlags(op)
    if (fl.factionMask & MF_SUI) nonCtrlActiveSui++
    if (id === 'char_473_mberry' && fl.hasMberryFireworks) {
      nonCtrlFireworks += Math.max(0, fac.office - 1) * 10
    }
    if (fac.office) {
      const m = opMorale[id]
      if (m === undefined || m > 0) {
        otherActiveCount++
        otherFacPowerOfficeRecCount++
      }
    }
  }

  const receptionIds = fo.reception
  for (let i = 0; i < receptionIds.length; i++) {
    const id = receptionIds[i]!
    moraleAssignedIds.add(id)
    const op = records[id] ?? OPERATOR_MAP.get(id)
    if (op === undefined) continue
    const fl = getMoraleFastPathFlags(op)
    if (fl.factionMask & MF_SUI) nonCtrlActiveSui++
    if (fac.reception) {
      const m = opMorale[id]
      if (m === undefined || m > 0) {
        otherActiveCount++
        otherFacPowerOfficeRecCount++
      }
    }
  }

  const workshopIds = fo.workshop
  for (let i = 0; i < workshopIds.length; i++) {
    const op = records[workshopIds[i]!] ?? OPERATOR_MAP.get(workshopIds[i]!)
    if (op !== undefined && (getMoraleFastPathFlags(op).factionMask & MF_SUI)) nonCtrlActiveSui++
  }
  const trainingIds = fo.training
  for (let i = 0; i < trainingIds.length; i++) {
    const op = records[trainingIds[i]!] ?? OPERATOR_MAP.get(trainingIds[i]!)
    if (op !== undefined && (getMoraleFastPathFlags(op).factionMask & MF_SUI)) nonCtrlActiveSui++
  }

  const recycleIds = fo.recycle
  if (recycleIds !== undefined && recycleIds.length > 0) {
    for (let i = 0; i < recycleIds.length; i++) {
      const id = recycleIds[i]!
      moraleAssignedIds.add(id)
      if (!fac.recycle) continue
      const op = records[id] ?? OPERATOR_MAP.get(id)
      if (op === undefined) continue
      const m = opMorale[id]
      if (m !== undefined && m <= 0) continue
      otherActiveCount++
      const fl = getMoraleFastPathFlags(op)
      if (fl.factionMask & MF_SUI) nonCtrlActiveSui++
    }
  }

  let builtDormCount = 0
  const dormLevels = fac.dormitories
  for (let i = 0; i < dormLevels.length; i++) {
    if (dormLevels[i]! > 0) builtDormCount++
  }

  const abyssalPresentIds = new Set<string>()
  let abyssalOutside = 0
  let abyssalResting = 0
  let abyssalFull = 0
  const dormSet = new Set<string>()
  const dorms = fo.dormitories
  for (let i = 0; i < dorms.length; i++) {
    const d = dorms[i]!
    for (let j = 0; j < d.length; j++) dormSet.add(d[j]!)
  }
  const visitAbyssal = (ids: readonly string[] | undefined) => {
    if (ids === undefined) return
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!
      if (abyssalPresentIds.has(id)) continue
      const op = records[id] ?? OPERATOR_MAP.get(id)
      if (op === undefined || (getMoraleFastPathFlags(op).factionMask & MF_ABYSSAL) === 0) continue
      abyssalPresentIds.add(id)
      if (dormSet.has(id)) {
        abyssalResting++
        const m = opMorale[id] ?? 24
        if (m >= 24 - 1e-8) abyssalFull++
      } else {
        abyssalOutside++
      }
    }
  }
  for (let i = 0; i < rooms.length; i++) visitAbyssal(rooms[i]!.operatorIds)
  for (let i = 0; i < dorms.length; i++) visitAbyssal(dorms[i]!)
  visitAbyssal(receptionIds)
  visitAbyssal(workshopIds)
  visitAbyssal(officeIds)
  visitAbyssal(trainingIds)
  if (fac.recycle) visitAbyssal(recycleIds)
  visitAbyssal(config.efficiencyResources.extraWorkplaceOperatorIds)

  cached = {
    otherActiveCount,
    otherFacManuTradeCount,
    otherFacPowerOfficeRecCount,
    hasChimes,
    chimesPeerCount,
    chimesRate,
    nonCtrlFireworks,
    nonCtrlActiveSui,
    moraleAssignedIds,
    abyssalPresentIds,
    abyssalOutside,
    abyssalResting,
    abyssalFull,
    builtDormCount,
  }
  if (nonCtrlMoraleSummaryCache.size >= MAX_EMPTY_CONTROL_CACHE) nonCtrlMoraleSummaryCache.clear()
  nonCtrlMoraleSummaryCache.set(nonCtrlMoraleKey, cached)
  return cached
}

function isIncrementalTargetType(type: MowerFacilityType): type is ControlIncrementalTargetType {
  return (
    type === 'power' ||
    type === 'central' ||
    type === 'contact' ||
    type === 'meeting' ||
    type === 'factory' ||
    type === 'train' ||
    type === 'recycle'
  )
}

function prepareContextBaseline(
  config: AppConfig,
  type: ControlIncrementalTargetType,
  targetRoom: OutputRoom | undefined,
  records: Readonly<Record<string, OperatorRecord>>,
  needRecycle: boolean,
  validatedNoDup = false,
): PreparedContextBaseline {
  const fixedPart = qualityKeyFixedPart(config)
  const ctrlPart = appendOperatorList(config.controlOperatorIds, records)
  const auxPart = qualityKeyAuxPart(config.facilityOperatorIds, records)
  const bKey = `${fixedPart}|${ctrlPart}|${auxPart}`
  const targetKey = targetRoom !== undefined ? `${type}:${targetRoom.id}` : type
  let cacheEntry = controlBaselineCache.get(bKey)
  if (cacheEntry !== undefined) {
    const cachedPrepared = cacheEntry.preparedByTarget?.get(targetKey)
    if (cachedPrepared !== undefined) return cachedPrepared
  } else {
    const built = getOrBuildControlBaseline(config, records, fixedPart, validatedNoDup)
    cacheEntry = {
      control: built.control,
      noCtrlEntry: built.noCtrlEntry,
      nonNeutralCtrlTokens: built.nonNeutralCtrlTokens,
      nonNeutralCtrlKey: built.nonNeutralCtrlKey,
    }
    if (controlBaselineCache.size >= MAX_CONTROL_BASELINE_CACHE) controlBaselineCache.clear()
    controlBaselineCache.set(bKey, cacheEntry)
  }
  const control = cacheEntry.control
  const consumption = cacheEntry.consumption
  const recycle = needRecycle ? evaluateRecycleEfficiency(config).efficiencyPercent : 0
  const zeroMoraleEmpty = config.zeroMoraleOperatorIds.length === 0
  const opMorale = config.operatorMorale
  let emptyOpMorale = true
  for (const _ in opMorale) { emptyOpMorale = false; break }
  const isCentral = type === 'central'
  const nonCtrlSummary = isCentral
    ? getOrBuildNonControlMoraleSummary(config, records, `${fixedPart}|${auxPart}`)
    : undefined
  const moraleAssignedIds = nonCtrlSummary !== undefined ? nonCtrlSummary.moraleAssignedIds : new Set<string>()
  const ctrlAssignedIds: string[] = isCentral ? [...config.controlOperatorIds] : (EMPTY_STR_ARR as string[])
  const ctrlAbyssalIds: string[] = []

  let activeControlCount = 0
  let totalActiveMoraleCount = 0
  let otherFacManuTradeCount = 0
  let otherFacPowerOfficeRecCount = 0
  let targetRoomPeerCount = 0
  let targetRoomIncomingDelta = 0

  let hasLingReset = false
  let hasGladiiaInControl = false
  let hasChongyueInControl = false
  let hasChongyueExpand = false
  let hasMlynarActive = false
  let mlynarExtCount = 0
  let hasWisdelExpand = false
  let hasTheresaInControl = false
  let hasTheresaDoubleInControl = false
  let hasAmiyaInControl = false
  let hasVarkisInControl = false
  let hasSakikoInControl = false
  let hasMutsumiInControl = false
  let hasMutsumiResetInControl = false
  let hasDolrisInControl = false
  let hasDolrisRecInControl = false
  let hasAmorisInControl = false
  let hasAmorisSpdInControl = false
  let hasTmorisInControl = false

  let ctrlSuiCount = 0
  let ctrlLgdCount = 0
  let ctrlAlterCount = 0
  let ctrlRainbowCount = 0
  let ctrlKjeragCount = 0
  let ctrlStudentCount = 0
  let ctrlLeeCount = 0
  let ctrlNonResetLeeCount = 0
  let ctrlSargonCount = 0
  let ctrlChenProviders = 0
  let ctrlAlterProviders = 0
  let ctrlRainbowProviders = 0
  let ctrlGnosisProviders = 0
  let ctrlPocaProviders = 0
  let ctrlHmauProviders = 0
  let ctrlIncomingRoomDelta = 0
  let ctrlCountRecoveryPerOp = 0
  let activeControlNames: Set<string> | null = null
  let ctrlInactiveTogetherSkills: InactiveTogetherSkill[] | null = null

  let hasChimes = false
  let chimesPeerCount = 0
  let chimesRate = 0
  const fireworksOverride = config.efficiencyResources.worldlyFireworks
  let fireworksNoChyue = 0
  let activeSuiInWorkplaces = 0

  // 1. Control center occupants
  const controlIds = config.controlOperatorIds
  const activeCtrlOps: OperatorRecord[] = []
  const activeCtrlFlags: MoraleFastPathFlags[] = []
  for (let i = 0; i < controlIds.length; i++) {
    const id = controlIds[i]!
    if (!isCentral) moraleAssignedIds.add(id)
    const op = records[id] ?? OPERATOR_MAP.get(id)
    if (op === undefined) continue
    const m = opMorale[id]
    if (m !== undefined && m <= 0) continue
    const cFlags = getMoraleFastPathFlags(op)
    activeControlCount++
    totalActiveMoraleCount++
    activeCtrlOps.push(op)
    activeCtrlFlags.push(cFlags)
    if (type === 'central') {
      if (activeControlNames === null) activeControlNames = new Set<string>()
      activeControlNames.add(op.name)
    }

    const fm = cFlags.factionMask
    if (fm & MF_SUI) { ctrlSuiCount++; activeSuiInWorkplaces++ }
    if (fm & MF_LGD) ctrlLgdCount++
    if (fm & MF_ALTER) ctrlAlterCount++
    if (fm & MF_RAINBOW) ctrlRainbowCount++
    if (fm & MF_KJERAG) ctrlKjeragCount++
    if (fm & MF_STUDENT) ctrlStudentCount++
    if (fm & MF_LEE) ctrlLeeCount++
    if (fm & MF_SARGON) ctrlSargonCount++
    if (fm & MF_AMIYA) hasAmiyaInControl = true
    mlynarExtCount += cFlags.mlynarExtSkillCount

    if (id === 'char_2023_ling') {
      if (cFlags.hasLingReset) hasLingReset = true
      if (cFlags.hasLingCostToBd && (m === undefined || m > 12)) fireworksNoChyue += 15
    } else if (id === 'char_2015_dusk') {
      if (m !== undefined && m <= 12) fireworksNoChyue += 15
    } else if (id === 'char_474_glady') {
      hasGladiiaInControl = true
    } else if (id === 'char_2024_chyue') {
      hasChongyueInControl = true
      if (cFlags.hasChongyueExpand) hasChongyueExpand = true
    } else if (id === 'char_4064_mlynar') {
      if (cFlags.hasMlynarLonely) hasMlynarActive = true
    } else if (id === 'char_1035_wisdel') {
      if (cFlags.hasWisdelExpand) hasWisdelExpand = true
    } else if (id === 'char_4134_cetsyr') {
      hasTheresaInControl = true
      if (cFlags.hasTheresaDouble) hasTheresaDoubleInControl = true
    } else if (id === 'char_4166_varkis') {
      hasVarkisInControl = true
    } else if (id === 'char_4182_oblvns') {
      hasSakikoInControl = true
    } else if (id === 'char_4183_mortis') {
      hasMutsumiInControl = true
      if (cFlags.hasMutsumiReset) hasMutsumiResetInControl = true
    } else if (id === 'char_4184_dolris') {
      hasDolrisInControl = true
      if (cFlags.hasDolrisRec) hasDolrisRecInControl = true
    } else if (id === 'char_4185_amoris') {
      hasAmorisInControl = true
      if (cFlags.hasAmorisSpd) hasAmorisSpdInControl = true
    } else if (id === 'char_4186_tmoris') {
      hasTmorisInControl = true
    }

    if (cFlags.hasCentralCountBuff) {
      const sk = cFlags.centralSpecialKind
      if (sk === 'chen') ctrlChenProviders++
      else if (sk === 'alterCount') ctrlAlterProviders++
      else if (sk === 'rainbowCount') ctrlRainbowProviders++
      else if (sk === 'gnosis') ctrlGnosisProviders++
      else if (sk === 'poca') ctrlPocaProviders++
      else if (sk === 'hmau') ctrlHmauProviders++
    }
    if (cFlags.controlMood !== null) {
      ctrlIncomingRoomDelta += cFlags.controlMood.roomDelta + cFlags.controlMood.othersDelta
    }
  }

  for (let i = 0; i < activeCtrlFlags.length; i++) {
    const cFlags = activeCtrlFlags[i]!
    if ((cFlags.factionMask & MF_LEE) !== 0 && (!hasLingReset || (cFlags.factionMask & MF_SUI) === 0)) {
      ctrlNonResetLeeCount++
    }
    if (type === 'central' && cFlags.controlTogetherSkills.length > 0) {
      const sourceReset = hasLingReset && (cFlags.factionMask & MF_SUI) !== 0
      const list = cFlags.controlTogetherSkills
      for (let j = 0; j < list.length; j++) {
        const ts = list[j]!
        if (activeControlNames !== null && activeControlNames.has(ts.partnerName)) {
          if (ts.scope === 'r' || ts.scope === 'o') ctrlIncomingRoomDelta += ts.delta
        } else {
          const entry: InactiveTogetherSkill = {
            sourceReset,
            partnerName: ts.partnerName,
            scope: ts.scope,
            delta: ts.delta,
          }
          if (ctrlInactiveTogetherSkills === null) ctrlInactiveTogetherSkills = [entry]
          else ctrlInactiveTogetherSkills.push(entry)
        }
      }
    }
  }

  if (ctrlChenProviders > 0 && ctrlLgdCount > 0) ctrlCountRecoveryPerOp += -ctrlLgdCount * 0.05 * ctrlChenProviders
  if (ctrlAlterProviders > 0 && ctrlAlterCount > 0) ctrlCountRecoveryPerOp += -ctrlAlterCount * 0.05 * ctrlAlterProviders
  if (ctrlRainbowProviders > 0 && ctrlRainbowCount > 0) ctrlCountRecoveryPerOp += -ctrlRainbowCount * 0.05 * ctrlRainbowProviders
  if (ctrlGnosisProviders > 0 && ctrlKjeragCount > 0) ctrlCountRecoveryPerOp += -ctrlKjeragCount * 0.05 * ctrlGnosisProviders
  if (ctrlPocaProviders > 0 && ctrlStudentCount > 0) ctrlCountRecoveryPerOp += -ctrlStudentCount * 0.05 * ctrlPocaProviders
  if (ctrlHmauProviders > 0 && ctrlLeeCount > 0) ctrlCountRecoveryPerOp += -ctrlLeeCount * 0.05 * ctrlHmauProviders

  // Note: varkis himself is Sargon, so another Sargon exists iff ctrlSargonCount > 1.
  const varkisHasOtherSargon = hasVarkisInControl && ctrlSargonCount > 1

  let builtDormCount = 0
  let receptionHasMeetSpdCostChar = false
  let abyssalPresentIds: Set<string> | null = null
  let abyssalOutside = 0
  let abyssalResting = 0
  let abyssalFull = 0

  if (nonCtrlSummary !== undefined) {
    totalActiveMoraleCount += nonCtrlSummary.otherActiveCount
    otherFacManuTradeCount = nonCtrlSummary.otherFacManuTradeCount
    otherFacPowerOfficeRecCount = nonCtrlSummary.otherFacPowerOfficeRecCount
    hasChimes = nonCtrlSummary.hasChimes
    chimesPeerCount = nonCtrlSummary.chimesPeerCount
    chimesRate = nonCtrlSummary.chimesRate
    fireworksNoChyue += nonCtrlSummary.nonCtrlFireworks
    activeSuiInWorkplaces += nonCtrlSummary.nonCtrlActiveSui
    builtDormCount = nonCtrlSummary.builtDormCount
    abyssalPresentIds = nonCtrlSummary.abyssalPresentIds
    abyssalOutside = nonCtrlSummary.abyssalOutside
    abyssalResting = nonCtrlSummary.abyssalResting
    abyssalFull = nonCtrlSummary.abyssalFull
    for (let i = 0; i < controlIds.length; i++) {
      const id = controlIds[i]!
      if (abyssalPresentIds.has(id) || ctrlAbyssalIds.includes(id)) continue
      const op = records[id] ?? OPERATOR_MAP.get(id)
      if (op !== undefined && (getMoraleFastPathFlags(op).factionMask & MF_ABYSSAL) !== 0) {
        ctrlAbyssalIds.push(id)
        abyssalOutside++
      }
    }
  } else {
    const dormLevels = config.facilities.dormitories
    for (let i = 0; i < dormLevels.length; i++) {
      if (dormLevels[i]! > 0) builtDormCount++
    }

    // 2. Output rooms (manufacture, trading, power)
    const rooms = config.rooms
    for (let i = 0; i < rooms.length; i++) {
      const room = rooms[i]!
      const ids = room.operatorIds
      const len = ids.length
      if (len === 0) continue
      const isTargetPower = type === 'power' && room === targetRoom
      let roomActiveCount = 0
      let roomHasChimes = false
      let roomChimesRate = 0
      for (let j = 0; j < len; j++) {
        const id = ids[j]!
        moraleAssignedIds.add(id)
        const op = records[id] ?? OPERATOR_MAP.get(id)
        if (op === undefined) continue
        const m = opMorale[id]
        if (m !== undefined && m <= 0) continue
        roomActiveCount++
        totalActiveMoraleCount++
        if (room.type === 'power') otherFacPowerOfficeRecCount++
        else otherFacManuTradeCount++
        const fl = getMoraleFastPathFlags(op)
        if (fl.factionMask & MF_SUI) activeSuiInWorkplaces++
        if (isTargetPower) {
          targetRoomPeerCount++
          if (fl.powerMood !== null) {
            targetRoomIncomingDelta += fl.powerMood.roomDelta + fl.powerMood.othersDelta
          }
        }
        if (room.type === 'trading') {
          if (id === 'char_4083_chimes' && !hasChimes) {
            roomHasChimes = true
            let isE2 = false
            const sk = op.skills
            for (let k = 0; k < sk.length; k++) {
              if (sk[k]!.buffId === 'trade_cost&bd2[001]') { isE2 = true; break }
            }
            roomChimesRate = isE2 ? 0.02 : 0.01
          } else if (id === 'char_455_nothin') {
            const sk = op.skills
            for (let k = 0; k < sk.length; k++) {
              if (sk[k]!.buffId === 'trade_ord_spd_bd_n2[000]') {
                fireworksNoChyue += config.dormitoryOccupantCount
                break
              }
            }
          }
        }
      }
      if (roomHasChimes) {
        hasChimes = true
        chimesPeerCount = roomActiveCount
        chimesRate = roomChimesRate
      }
    }

    // 3. Auxiliary facilities (office, reception, workshop, training, recycle)
    const fo = config.facilityOperatorIds
    const fac = config.facilities
    const officeIds = fo.office
    for (let i = 0; i < officeIds.length; i++) {
      const id = officeIds[i]!
      moraleAssignedIds.add(id)
      const op = records[id] ?? OPERATOR_MAP.get(id)
      if (op === undefined) continue
      const fl = getMoraleFastPathFlags(op)
      if (fl.factionMask & MF_SUI) activeSuiInWorkplaces++
      if (id === 'char_473_mberry' && fl.hasMberryFireworks) {
        fireworksNoChyue += Math.max(0, fac.office - 1) * 10
      }
      if (fac.office) {
        const m = opMorale[id]
        if (m === undefined || m > 0) {
          totalActiveMoraleCount++
          otherFacPowerOfficeRecCount++
          if (type === 'contact') {
            targetRoomPeerCount++
            if (fl.hireMood !== null) {
              targetRoomIncomingDelta += fl.hireMood.roomDelta + fl.hireMood.othersDelta
            }
          }
        }
      }
    }

    const receptionIds = fo.reception
    for (let i = 0; i < receptionIds.length; i++) {
      const id = receptionIds[i]!
      moraleAssignedIds.add(id)
      const op = records[id] ?? OPERATOR_MAP.get(id)
      if (op === undefined) continue
      const fl = getMoraleFastPathFlags(op)
      if (fl.factionMask & MF_SUI) activeSuiInWorkplaces++
      if (fac.reception) {
        const m = opMorale[id]
        if (m === undefined || m > 0) {
          totalActiveMoraleCount++
          otherFacPowerOfficeRecCount++
          if (type === 'meeting') {
            targetRoomPeerCount++
            if (fl.meetingMood === null) {
              receptionHasMeetSpdCostChar = true
            } else {
              targetRoomIncomingDelta += fl.meetingMood.roomDelta + fl.meetingMood.othersDelta
            }
          }
        }
      }
    }

    const workshopIds = fo.workshop
    for (let i = 0; i < workshopIds.length; i++) {
      const op = records[workshopIds[i]!] ?? OPERATOR_MAP.get(workshopIds[i]!)
      if (op !== undefined && (getMoraleFastPathFlags(op).factionMask & MF_SUI)) activeSuiInWorkplaces++
    }
    const trainingIds = fo.training
    for (let i = 0; i < trainingIds.length; i++) {
      const op = records[trainingIds[i]!] ?? OPERATOR_MAP.get(trainingIds[i]!)
      if (op !== undefined && (getMoraleFastPathFlags(op).factionMask & MF_SUI)) activeSuiInWorkplaces++
    }

    const recycleIds = fo.recycle
    if (recycleIds !== undefined && recycleIds.length > 0) {
      for (let i = 0; i < recycleIds.length; i++) {
        const id = recycleIds[i]!
        moraleAssignedIds.add(id)
        if (!fac.recycle) continue
        const op = records[id] ?? OPERATOR_MAP.get(id)
        if (op === undefined) continue
        const m = opMorale[id]
        if (m !== undefined && m <= 0) continue
        totalActiveMoraleCount++
        const fl = getMoraleFastPathFlags(op)
        if (fl.factionMask & MF_SUI) activeSuiInWorkplaces++
        if (type === 'recycle') {
          targetRoomPeerCount++
          if (fl.recycleMood !== null) {
            targetRoomIncomingDelta += fl.recycleMood.roomDelta + fl.recycleMood.othersDelta
          }
        }
      }
    }

    // 4. Abyssal presence counts for Gladiia (only when Gladiia is in control)
    if (hasGladiiaInControl) {
      abyssalPresentIds = new Set<string>()
      const dormSet = new Set<string>()
      const dorms = fo.dormitories
      for (let i = 0; i < dorms.length; i++) {
        const d = dorms[i]!
        for (let j = 0; j < d.length; j++) dormSet.add(d[j]!)
      }
      const visitAbyssal = (ids: readonly string[] | undefined) => {
        if (ids === undefined) return
        for (let i = 0; i < ids.length; i++) {
          const id = ids[i]!
          if (abyssalPresentIds!.has(id)) continue
          const op = records[id] ?? OPERATOR_MAP.get(id)
          if (op === undefined || (getMoraleFastPathFlags(op).factionMask & MF_ABYSSAL) === 0) continue
          abyssalPresentIds!.add(id)
          if (dormSet.has(id)) {
            abyssalResting++
            const m = opMorale[id] ?? 24
            if (m >= 24 - 1e-8) abyssalFull++
          } else {
            abyssalOutside++
          }
        }
      }
      for (let i = 0; i < rooms.length; i++) visitAbyssal(rooms[i]!.operatorIds)
      visitAbyssal(controlIds)
      for (let i = 0; i < dorms.length; i++) visitAbyssal(dorms[i]!)
      visitAbyssal(receptionIds)
      visitAbyssal(workshopIds)
      visitAbyssal(officeIds)
      visitAbyssal(trainingIds)
      if (fac.recycle) visitAbyssal(recycleIds)
      visitAbyssal(config.efficiencyResources.extraWorkplaceOperatorIds)
    }
  }

  const dolrisDormEnthusiasm = Math.max(0, Math.min(builtDormCount * 5, config.dormitoryOccupantCount))
  const baseFireworks = fireworksOverride > 0
    ? fireworksOverride
    : fireworksNoChyue + (hasChongyueInControl ? Math.min(5, activeSuiInWorkplaces) * 5 : 0)

  const baseMlynarExp = hasMlynarActive ? mlynarExtCount * 0.05 : 0
  const baseWisdelRec = hasWisdelExpand ? (hasTheresaInControl ? 0.2 : 0.1) : 0
  const baseChongyueRec = hasChongyueExpand ? (0.05 + Math.floor(baseFireworks / 20) * 0.05) : 0
  const baseOtherRec = baseWisdelRec >= baseChongyueRec ? baseWisdelRec : baseChongyueRec
  const baseOtherFacRecMT = hasMlynarActive && baseMlynarExp > baseOtherRec ? baseMlynarExp : baseOtherRec
  const baseOtherFacRecPOR = hasMlynarActive && (baseMlynarExp + 0.1) > baseOtherRec ? (baseMlynarExp + 0.1) : baseOtherRec

  const ctrlBeforeNonResetCount = hasLingReset ? activeControlCount - ctrlSuiCount : activeControlCount
  const ctrlSimpleBaseDelta = (1 - (activeControlCount + 1) * 0.05) - 0.05 * totalActiveMoraleCount + ctrlIncomingRoomDelta + ctrlCountRecoveryPerOp

  const prepared: PreparedContextBaseline = {
    control,
    output: control.output,
    power: control.power,
    consumption,
    cacheEntry,
    noCtrlEntry: cacheEntry.noCtrlEntry,
    nonNeutralCtrlTokens: cacheEntry.nonNeutralCtrlTokens,
    nonNeutralCtrlKey: cacheEntry.nonNeutralCtrlKey ?? '',
    recycle,
    zeroMoraleEmpty,
    emptyOpMorale,
    activeControlCount,
    ctrlSimpleBaseDelta,
    ctrlBeforeNonResetCount,
    ctrlAssignedIds,
    ctrlAbyssalIds,
    totalActiveMoraleCount,
    otherFacManuTradeCount,
    otherFacPowerOfficeRecCount,
    targetRoomPeerCount,
    targetRoomIncomingDelta,
    hasLingReset,
    hasGladiiaInControl,
    hasChongyueInControl,
    hasChongyueExpand,
    hasMlynarActive,
    mlynarExtCount,
    hasWisdelExpand,
    hasTheresaInControl,
    hasTheresaDoubleInControl,
    hasAmiyaInControl,
    hasVarkisInControl,
    varkisHasOtherSargon,
    hasSakikoInControl,
    hasMutsumiInControl,
    hasMutsumiResetInControl,
    hasDolrisInControl,
    hasDolrisRecInControl,
    hasAmorisInControl,
    hasAmorisSpdInControl,
    hasTmorisInControl,
    dolrisDormEnthusiasm,
    ctrlSuiCount,
    ctrlLgdCount,
    ctrlAlterCount,
    ctrlRainbowCount,
    ctrlKjeragCount,
    ctrlStudentCount,
    ctrlLeeCount,
    ctrlNonResetLeeCount,
    ctrlSargonCount,
    ctrlChenProviders,
    ctrlAlterProviders,
    ctrlRainbowProviders,
    ctrlGnosisProviders,
    ctrlPocaProviders,
    ctrlHmauProviders,
    ctrlIncomingRoomDelta,
    ctrlCountRecoveryPerOp,
    activeControlNames,
    ctrlInactiveTogetherSkills: ctrlInactiveTogetherSkills ?? EMPTY_INACTIVE_TOGETHER,
    hasChimes,
    chimesPeerCount,
    chimesRate,
    fireworksOverride,
    fireworksNoChyue,
    activeSuiInWorkplaces,
    baseFireworks,
    baseOtherFacRecMT,
    baseOtherFacRecPOR,
    abyssalPresentIds,
    abyssalOutside,
    abyssalResting,
    abyssalFull,
    receptionHasMeetSpdCostChar,
    moraleAssignedIds,
  }
  if (cacheEntry.preparedByTarget === undefined) cacheEntry.preparedByTarget = new Map()
  cacheEntry.preparedByTarget.set(targetKey, prepared)
  return prepared
}

/**
 * Computes the exact change in sum(currentMoraleRates(config).rates) when inserting
 * `id` into `type` in `contextCfg`, or returns `undefined` to fall back to `sumMoraleRates`.
 */
function computeAnalyticalMoraleDelta(
  base: PreparedContextBaseline,
  contextCfg: AppConfig,
  type: ControlIncrementalTargetType,
  id: string,
  op: OperatorRecord | undefined,
  mFlags: MoraleFastPathFlags | undefined,
  roomMood: NumericMoodDeltas | null,
): number | undefined {
  if (op === undefined || mFlags === undefined || !base.zeroMoraleEmpty) return undefined
  const fm = mFlags.factionMask

  if (type === 'factory' || type === 'train') {
    let delta = 0
    if (base.hasGladiiaInControl && (fm & MF_ABYSSAL) !== 0) {
      if (base.abyssalPresentIds === null || base.abyssalPresentIds.has(id)) return undefined
      delta += 0.5
    }
    if ((base.hasChimes || base.hasChongyueExpand) && base.hasChongyueInControl && (fm & MF_SUI) !== 0 && base.fireworksOverride <= 0) {
      const afterFw = base.fireworksNoChyue + Math.min(5, base.activeSuiInWorkplaces + 1) * 5
      if (afterFw !== base.baseFireworks) {
        if (base.hasChimes) {
          delta += -base.chimesPeerCount * (Math.floor(afterFw / 10) - Math.floor(base.baseFireworks / 10)) * base.chimesRate
        }
        if (base.hasChongyueExpand) {
          const afterChongyueRec = 0.05 + Math.floor(afterFw / 20) * 0.05
          const baseWisdelRec = base.hasWisdelExpand ? (base.hasTheresaInControl ? 0.2 : 0.1) : 0
          const afterOtherRec = baseWisdelRec >= afterChongyueRec ? baseWisdelRec : afterChongyueRec
          const mlynarExp = base.hasMlynarActive ? base.mlynarExtCount * 0.05 : 0
          const afterRecMT = base.hasMlynarActive && mlynarExp > afterOtherRec ? mlynarExp : afterOtherRec
          const afterRecPOR = base.hasMlynarActive && (mlynarExp + 0.1) > afterOtherRec ? (mlynarExp + 0.1) : afterOtherRec
          delta -= (afterRecMT - base.baseOtherFacRecMT) * base.otherFacManuTradeCount
          delta -= (afterRecPOR - base.baseOtherFacRecPOR) * base.otherFacPowerOfficeRecCount
        }
      }
    }
    return delta
  }

  if (roomMood === null || base.moraleAssignedIds.has(id) || (base.ctrlAssignedIds.length > 0 && base.ctrlAssignedIds.includes(id))) return undefined
  const candMorale = base.emptyOpMorale ? 24 : (contextCfg.operatorMorale[id] ?? 24)
  if (candMorale <= 0) return undefined

  if (type !== 'central') {
    if (type === 'meeting' && base.receptionHasMeetSpdCostChar) return undefined
    const isBuilt =
      type === 'power' ||
      (type === 'contact' && contextCfg.facilities.office > 0) ||
      (type === 'meeting' && contextCfg.facilities.reception > 0) ||
      (type === 'recycle' && (contextCfg.facilities.recycle ?? 0) > 0)
    if (!isBuilt) return undefined

    let delta =
      (1 - base.activeControlCount * 0.05) +
      base.targetRoomIncomingDelta +
      roomMood.selfDelta +
      roomMood.roomDelta * (base.targetRoomPeerCount + 1) +
      roomMood.othersDelta * base.targetRoomPeerCount

    if (base.hasGladiiaInControl && (fm & MF_ABYSSAL) !== 0) {
      if (base.abyssalPresentIds === null || base.abyssalPresentIds.has(id)) return undefined
      delta += 0.5
    }

    const needFw = base.hasChimes || base.hasChongyueExpand
    let afterRecPOR = base.baseOtherFacRecPOR
    if (needFw && base.fireworksOverride <= 0) {
      let afterFw = base.baseFireworks
      if (base.hasChongyueInControl && (fm & MF_SUI) !== 0) {
        afterFw = base.fireworksNoChyue + Math.min(5, base.activeSuiInWorkplaces + 1) * 5
      }
      if (type === 'contact' && id === 'char_473_mberry' && mFlags.hasMberryFireworks) {
        afterFw += Math.max(0, contextCfg.facilities.office - 1) * 10
      }
      if (afterFw !== base.baseFireworks) {
        if (base.hasChimes) {
          delta += -base.chimesPeerCount * (Math.floor(afterFw / 10) - Math.floor(base.baseFireworks / 10)) * base.chimesRate
        }
        if (base.hasChongyueExpand) {
          const afterChongyueRec = 0.05 + Math.floor(afterFw / 20) * 0.05
          const baseWisdelRec = base.hasWisdelExpand ? (base.hasTheresaInControl ? 0.2 : 0.1) : 0
          const afterOtherRec = baseWisdelRec >= afterChongyueRec ? baseWisdelRec : afterChongyueRec
          const mlynarExp = base.hasMlynarActive ? base.mlynarExtCount * 0.05 : 0
          const afterRecMT = base.hasMlynarActive && mlynarExp > afterOtherRec ? mlynarExp : afterOtherRec
          afterRecPOR = base.hasMlynarActive && (mlynarExp + 0.1) > afterOtherRec ? (mlynarExp + 0.1) : afterOtherRec
          delta -= (afterRecMT - base.baseOtherFacRecMT) * base.otherFacManuTradeCount
          delta -= (afterRecPOR - base.baseOtherFacRecPOR) * base.otherFacPowerOfficeRecCount
        }
      }
    }

    if (type !== 'recycle') {
      delta -= afterRecPOR
    }
    return delta
  }

  // type === 'central'
  const sk = mFlags.centralSpecialKind
  if (sk === 'fallback') return undefined

  const candAddsLingReset = sk === 'ling' && mFlags.hasLingReset
  if (candAddsLingReset && base.ctrlSuiCount > 0) return undefined

  const afterHasLingReset = base.hasLingReset || candAddsLingReset
  const candReset = afterHasLingReset && (fm & MF_SUI) !== 0
  const beforeNonResetCtrlCount = base.hasLingReset ? base.activeControlCount - base.ctrlSuiCount : base.activeControlCount
  const afterNonResetCtrlCount = beforeNonResetCtrlCount + (candReset ? 0 : 1)

  // Pass 1: base rates (activeControlCount increases by 1)
  let delta = (1 - (base.activeControlCount + 1) * 0.05) - 0.05 * base.totalActiveMoraleCount

  // Pass 2: generic CONTROL skills (existing incoming + candidate own + CONTROL_TOGETHER_RE)
  if (!candReset) {
    delta += base.ctrlIncomingRoomDelta + base.ctrlCountRecoveryPerOp + roomMood.selfDelta
  }
  delta += roomMood.roomDelta * afterNonResetCtrlCount + roomMood.othersDelta * beforeNonResetCtrlCount

  const inactiveTogether = base.ctrlInactiveTogetherSkills
  if (inactiveTogether.length > 0) {
    const candName = op.name
    for (let i = 0; i < inactiveTogether.length; i++) {
      const ts = inactiveTogether[i]!
      if (ts.partnerName !== candName) continue
      if (ts.scope === 's') {
        if (!ts.sourceReset) delta += ts.delta
      } else if (ts.scope === 'r') {
        delta += ts.delta * afterNonResetCtrlCount
      } else {
        delta += ts.delta * (afterNonResetCtrlCount - (ts.sourceReset ? 0 : 1))
      }
    }
  }
  const candTogether = mFlags.controlTogetherSkills
  if (candTogether.length > 0 && base.activeControlNames !== null) {
    for (let i = 0; i < candTogether.length; i++) {
      const ts = candTogether[i]!
      if (!base.activeControlNames.has(ts.partnerName)) continue
      if (ts.scope === 's') {
        if (!candReset) delta += ts.delta
      } else if (ts.scope === 'r') {
        delta += ts.delta * afterNonResetCtrlCount
      } else {
        delta += ts.delta * beforeNonResetCtrlCount
      }
    }
  }

  // Pass 3a: existing faction count providers incremented by candidate's faction
  if (base.ctrlChenProviders > 0 && (fm & MF_LGD) !== 0) {
    delta += -0.05 * base.ctrlChenProviders * afterNonResetCtrlCount
  }
  if (base.ctrlAlterProviders > 0 && (fm & MF_ALTER) !== 0) {
    delta += -0.05 * base.ctrlAlterProviders * afterNonResetCtrlCount
  }
  if (base.ctrlRainbowProviders > 0 && (fm & MF_RAINBOW) !== 0) {
    delta += -0.05 * base.ctrlRainbowProviders * afterNonResetCtrlCount
  }
  if (base.ctrlGnosisProviders > 0 && (fm & MF_KJERAG) !== 0) {
    delta += -0.05 * base.ctrlGnosisProviders * afterNonResetCtrlCount
  }
  if (base.ctrlPocaProviders > 0 && (fm & MF_STUDENT) !== 0) {
    delta += -0.05 * base.ctrlPocaProviders * afterNonResetCtrlCount
  }
  if (base.ctrlHmauProviders > 0 && (fm & MF_LEE) !== 0) {
    delta += -0.05 * base.ctrlHmauProviders * afterNonResetCtrlCount
    delta += -0.2 * base.ctrlHmauProviders * base.ctrlNonResetLeeCount
    if (!candReset) delta += -0.2 * base.ctrlHmauProviders * (base.ctrlLeeCount + 1)
  }

  // Pass 3b: candidate's own faction count provider skill
  if (mFlags.hasCentralCountBuff) {
    if (sk === 'chen') {
      const c = base.ctrlLgdCount + ((fm & MF_LGD) !== 0 ? 1 : 0)
      if (c > 0) delta += -c * 0.05 * afterNonResetCtrlCount
    } else if (sk === 'alterCount') {
      const c = base.ctrlAlterCount + ((fm & MF_ALTER) !== 0 ? 1 : 0)
      if (c > 0) delta += -c * 0.05 * afterNonResetCtrlCount
    } else if (sk === 'rainbowCount') {
      const c = base.ctrlRainbowCount + ((fm & MF_RAINBOW) !== 0 ? 1 : 0)
      if (c > 0) delta += -c * 0.05 * afterNonResetCtrlCount
    } else if (sk === 'gnosis') {
      const c = base.ctrlKjeragCount + ((fm & MF_KJERAG) !== 0 ? 1 : 0)
      if (c > 0) delta += -c * 0.05 * afterNonResetCtrlCount
    } else if (sk === 'poca') {
      const c = base.ctrlStudentCount + ((fm & MF_STUDENT) !== 0 ? 1 : 0)
      if (c > 0) delta += -c * 0.05 * afterNonResetCtrlCount
    } else if (sk === 'hmau') {
      const c = base.ctrlLeeCount + ((fm & MF_LEE) !== 0 ? 1 : 0)
      if (c > 0) {
        delta += -c * 0.05 * afterNonResetCtrlCount
        const afterNonResetLee = base.ctrlNonResetLeeCount + ((fm & MF_LEE) !== 0 && !candReset ? 1 : 0)
        delta += -c * 0.2 * afterNonResetLee
      }
    }
  }

  // Pass 3c: Varkis, Theresa+Amiya, Chongyue(+0.5), Ave Mujica, Gladiia
  if (sk === 'varkis') {
    if (base.ctrlSargonCount > 0 && !candReset) delta += 0.02
  } else if (base.hasVarkisInControl && !base.varkisHasOtherSargon && (fm & MF_SARGON) !== 0) {
    delta += 0.02
  }

  if (sk === 'theresa') {
    if (mFlags.hasTheresaDouble && base.hasAmiyaInControl) delta += -0.2
  } else if ((fm & MF_AMIYA) !== 0 && base.hasTheresaDoubleInControl) {
    delta += -0.2
  }

  if (sk === 'chongyue' && !candReset) {
    delta += 0.5
  }

  if (
    sk === 'aveSakiko' || sk === 'aveMutsumi' || sk === 'aveDolris' || sk === 'aveAmoris' || sk === 'aveTmoris'
  ) {
    const beforeAve = aveMujicaMoraleSum(
      base.hasSakikoInControl,
      base.hasMutsumiInControl,
      base.hasMutsumiResetInControl,
      base.hasDolrisInControl,
      base.hasDolrisRecInControl,
      base.hasAmorisInControl,
      base.hasAmorisSpdInControl,
      base.hasTmorisInControl,
      base.dolrisDormEnthusiasm,
    )
    const afterAve = aveMujicaMoraleSum(
      base.hasSakikoInControl || sk === 'aveSakiko',
      base.hasMutsumiInControl || sk === 'aveMutsumi',
      base.hasMutsumiResetInControl || (sk === 'aveMutsumi' && mFlags.hasMutsumiReset),
      base.hasDolrisInControl || sk === 'aveDolris',
      base.hasDolrisRecInControl || (sk === 'aveDolris' && mFlags.hasDolrisRec),
      base.hasAmorisInControl || sk === 'aveAmoris',
      base.hasAmorisSpdInControl || (sk === 'aveAmoris' && mFlags.hasAmorisSpd),
      base.hasTmorisInControl || sk === 'aveTmoris',
      base.dolrisDormEnthusiasm,
    )
    delta += afterAve - beforeAve
  }

  if (sk === 'gladiia') {
    if (base.abyssalPresentIds === null || base.abyssalPresentIds.has(id) || (base.ctrlAbyssalIds.length > 0 && base.ctrlAbyssalIds.includes(id))) return undefined
    delta += 0.5 * ((base.abyssalOutside + 1) - base.abyssalResting - base.abyssalFull)
  } else if (base.hasGladiiaInControl && (fm & MF_ABYSSAL) !== 0) {
    if (base.abyssalPresentIds === null || base.abyssalPresentIds.has(id) || (base.ctrlAbyssalIds.length > 0 && base.ctrlAbyssalIds.includes(id))) return undefined
    delta += 0.5
  }

  // Pass 4 & Pass 5: Fireworks (Chimes / Chongyue) + Mlynar / Wisdel / Chongyue global facility recovery
  const afterChongyueExpand = base.hasChongyueExpand || (sk === 'chongyue' && mFlags.hasChongyueExpand)
  const afterMlynarActive = base.hasMlynarActive || (sk === 'mlynar' && mFlags.hasMlynarLonely)
  const afterWisdelExpand = base.hasWisdelExpand || (sk === 'wisdel' && mFlags.hasWisdelExpand)

  let afterFw = base.baseFireworks
  if ((base.hasChimes || afterChongyueExpand) && base.fireworksOverride <= 0) {
    const afterHasChyue = base.hasChongyueInControl || sk === 'chongyue'
    const afterSuiCount = base.activeSuiInWorkplaces + ((fm & MF_SUI) !== 0 ? 1 : 0)
    let fwNoChyue = base.fireworksNoChyue
    if (sk === 'ling' && mFlags.hasLingCostToBd && candMorale > 12) fwNoChyue += 15
    else if (sk === 'dusk' && candMorale <= 12) fwNoChyue += 15
    afterFw = fwNoChyue + (afterHasChyue ? Math.min(5, afterSuiCount) * 5 : 0)
    if (base.hasChimes && afterFw !== base.baseFireworks) {
      delta += -base.chimesPeerCount * (Math.floor(afterFw / 10) - Math.floor(base.baseFireworks / 10)) * base.chimesRate
    }
  }

  if (afterMlynarActive || afterWisdelExpand || afterChongyueExpand) {
    const afterMlynarExp = afterMlynarActive ? (base.mlynarExtCount + mFlags.mlynarExtSkillCount) * 0.05 : 0
    const afterWisdelRec = afterWisdelExpand ? ((base.hasTheresaInControl || sk === 'theresa') ? 0.2 : 0.1) : 0
    const afterChongyueRec = afterChongyueExpand ? (0.05 + Math.floor(afterFw / 20) * 0.05) : 0
    const afterOtherRec = afterWisdelRec >= afterChongyueRec ? afterWisdelRec : afterChongyueRec
    const afterRecMT = afterMlynarActive && afterMlynarExp > afterOtherRec ? afterMlynarExp : afterOtherRec
    const afterRecPOR = afterMlynarActive && (afterMlynarExp + 0.1) > afterOtherRec ? (afterMlynarExp + 0.1) : afterOtherRec
    delta -= (afterRecMT - base.baseOtherFacRecMT) * base.otherFacManuTradeCount
    delta -= (afterRecPOR - base.baseOtherFacRecPOR) * base.otherFacPowerOfficeRecCount
  }

  return delta
}

export function clearQualityCache() {
  qualityCache.clear()
  controlBaselineCache.clear()
  emptyControlBaselineCache.clear()
  nonCtrlMoraleSummaryCache.clear()
  globalCtrlRoomEvalCache.clear()
  singletonTheoryCache.clear()
  pureStaticPowerCache.clear()
}

const PURE_STATIC_TRADE_RE = /^(trade_ord_spd|trade_ord_spd&limit|trade_ord_spd&cost|trade_ord_limit&cost|trade_cost)\[\d+\]$/
const PURE_STATIC_TRADE_DESC_RE = /宿舍|会客室|制造站|贸易站|发电站|控制中枢|办公室|训练室|加工站|赤金|感知|人间烟火|木天蓼|其他干员|全体干员|所有干员|清零|视作|复制|同一|同设施|搭配|当与|队友|当前站内|站内每有|进驻同一|每有1名|每有一名|其余干员|工作时长|每小时|心情|莱茵|黑钢|深海|格拉斯哥|喀兰|叙拉古|拉特兰|岁|精英|异格/
const pureStaticTradeCache = new WeakMap<OperatorRecord, boolean>()

function isPureStaticTradingSingleton(op: OperatorRecord): boolean {
  let cached = pureStaticTradeCache.get(op)
  if (cached !== undefined) return cached
  cached = false
  if (!PEER_SENSITIVE_PROD_IDS.has(op.charId) && !singletonChangesGlobalContext(op)) {
    const skills = op.skills
    let hasTrade = false
    cached = true
    for (let i = 0; i < skills.length; i++) {
      const s = skills[i]!
      if (s.roomType !== 'TRADING') continue
      hasTrade = true
      if (!PURE_STATIC_TRADE_RE.test(s.buffId) || PURE_STATIC_TRADE_DESC_RE.test(s.description)) {
        cached = false
        break
      }
    }
    if (!hasTrade) cached = false
  }
  pureStaticTradeCache.set(op, cached)
  return cached
}

const PEER_INDEPENDENT_MANU_RE = /^(manu_prod_spd|manu_formula_spd|manu_prod_spd&limit|manu_prod_spd&cost|manu_formula_spd&cost|manu_formula_spd&limit&cost|manu_prod_limit|manu_formula_limit|manu_cost|manu_prod_spd_train&lv|manu_prod_spd&trade|manu_constrLv)\[\d+\]$/
const PEER_INDEPENDENT_TRADE_RE = /^(trade_ord_spd|trade_ord_spd&limit|trade_ord_spd&cost|trade_ord_limit&cost|trade_cost|trade_ord_spd&meet|trade_ord_spd&dorm&lv|trade_ord_limit&trade&lv)\[\d+\]$/
const PEER_INTERACTION_DESC_RE = /其他干员|全体干员|所有干员|清零|视作|复制|同一|同设施|搭配|当与|队友|当前站内|站内每有|进驻同一|每有1名|每有一名|仓库容量|其余干员/
const PEER_MODIFIER_DESC_RE = /其他干员|全体干员|所有干员|清零|视作|复制|使当前|标准化|莱茵科技|红松骑士团|格拉斯哥|队友|其余干员/
const PEER_SENSITIVE_PROD_IDS = new Set([
  'char_102_texas', 'char_140_whitew', 'char_103_angel', 'char_272_strong', 'char_173_slchan',
  'char_254_vodfox', 'char_4088_hodrer', 'char_496_wildmn', 'char_4017_puzzle', 'char_4048_doroth',
  'char_190_clour', 'char_336_folivo', 'char_381_bubble', 'char_163_hpsts', 'char_2013_cerber',
  'char_486_takila', 'char_252_bibeak', 'char_214_kafka', 'char_4065_judge', 'char_4025_aprot2',
])

const peerIndepCache = new WeakMap<OperatorRecord, number>()
const peerModifierCache = new WeakMap<OperatorRecord, number>()

function isPeerIndependentSingleton(op: OperatorRecord, type: 'manufacture' | 'trading'): boolean {
  const bit = type === 'manufacture' ? 0 : 2
  const knownBit = 1 << bit
  const valBit = 1 << (bit + 1)
  const mask = peerIndepCache.get(op) ?? 0
  if ((mask & knownBit) !== 0) return (mask & valBit) !== 0
  let ok = false
  if (!PEER_SENSITIVE_PROD_IDS.has(op.charId) && !singletonChangesGlobalContext(op)) {
    const fac = type === 'manufacture' ? 'MANUFACTURE' : 'TRADING'
    const re = type === 'manufacture' ? PEER_INDEPENDENT_MANU_RE : PEER_INDEPENDENT_TRADE_RE
    const skills = op.skills
    let hasRelevant = false
    ok = true
    for (let i = 0; i < skills.length; i++) {
      const s = skills[i]!
      if (s.roomType !== fac) continue
      hasRelevant = true
      if (!re.test(s.buffId) || PEER_INTERACTION_DESC_RE.test(s.description)) {
        ok = false
        break
      }
    }
    if (!hasRelevant) ok = false
  }
  peerIndepCache.set(op, mask | knownBit | (ok ? valBit : 0))
  return ok
}

function isPeerModifierInRoom(op: OperatorRecord, type: 'manufacture' | 'trading'): boolean {
  const bit = type === 'manufacture' ? 0 : 2
  const knownBit = 1 << bit
  const valBit = 1 << (bit + 1)
  const mask = peerModifierCache.get(op) ?? 0
  if ((mask & knownBit) !== 0) return (mask & valBit) !== 0
  let mod = false
  const fac = type === 'manufacture' ? 'MANUFACTURE' : 'TRADING'
  const skills = op.skills
  if (type === 'trading') {
    // Only Shamare (trade_ord_vodfox[000]) or peer-clearing skills modify a pure self-only trading singleton's bonus.
    for (let i = 0; i < skills.length; i++) {
      const s = skills[i]!
      if (s.roomType !== fac) continue
      if (s.buffId === 'trade_ord_vodfox[000]' || /清零|其余干员|其他干员|全体干员|所有干员/.test(s.description)) {
        if (!s.buffId.startsWith('trade_ord_spd&share')) {
          mod = true
          break
        }
      }
    }
  } else {
    for (let i = 0; i < skills.length; i++) {
      const s = skills[i]!
      if (s.roomType !== fac) continue
      if (
        s.buffId.startsWith('manu_prod_spd_variable') ||
        PEER_MODIFIER_DESC_RE.test(s.description)
      ) {
        mod = true
        break
      }
    }
  }
  peerModifierCache.set(op, mask | knownBit | (mod ? valBit : 0))
  return mod
}

function cachedIsProductionSingletonCandidate(
  workspace: RosterWorkspace,
  roomId: MowerRoomId,
  roomType: 'manufacture' | 'trading',
  powerLe2: boolean,
  skills: readonly OperatorSkill[],
): boolean {
  const shift = roomType === 'trading' ? 4 : (powerLe2 ? 0 : 2)
  const knownBit = 1 << shift
  const valBit = 1 << (shift + 1)
  const mask = prodSingletonMaskCache.get(skills) ?? 0
  if ((mask & knownBit) !== 0) return (mask & valBit) !== 0
  const ok = isProductionSingletonCandidate(workspace, roomId, skills)
  prodSingletonMaskCache.set(skills, mask | knownBit | (ok ? valBit : 0))
  return ok
}

function cachedProductionColleagueBonus(skills: readonly OperatorSkill[]): number {
  let cached = colleagueBonusCache.get(skills)
  if (cached !== undefined) return cached
  cached = productionColleagueBonus(skills)
  colleagueBonusCache.set(skills, cached)
  return cached
}

function buildProductionGlobalSig(
  cfg: AppConfig,
  ctx: RiicGlobalContext,
  targetRoom: OutputRoom,
  insertionIndex: number,
  records: Readonly<Record<string, OperatorRecord>>,
): { baseSig: string; relevantCtrlSig: string; fullSig: string } {
  const f = cfg.facilities
  let layoutSig = ''
  const rooms = cfg.rooms
  let hasInesNonDorm = 0
  let hasWNonDorm = 0
  const scanInesW = (ids: readonly string[]) => {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!
      const op = records[id] ?? OPERATOR_MAP.get(id)
      if (!op) continue
      if (op.name === '伊内丝') hasInesNonDorm = 1
      else if (op.name === 'W') hasWNonDorm = 1
    }
  }
  for (let i = 0; i < rooms.length; i++) {
    const r = rooms[i]!
    layoutSig += `${r.type[0]}${r.level}${r.product[0]}${r.strategy[0]}`
    const ids = r.operatorIds
    if (ids.length > 0) scanInesW(ids)
  }
  const fo = cfg.facilityOperatorIds
  scanInesW(cfg.controlOperatorIds)
  scanInesW(fo.reception)
  scanInesW(fo.workshop)
  scanInesW(fo.office)
  scanInesW(fo.training)

  let seesCount = 0
  let rhineCount = 0
  let blacksteelCount = 0
  let abyssalCount = 0
  let lateranoCount = 0
  let hasUlpianus = 0
  let hasVigil = 0
  const presentOps = ctx.presentOperators
  for (let i = 0; i < presentOps.length; i++) {
    const op = presentOps[i]!
    if (hasRiicTag(op, 'sees')) seesCount++
    if (matchesRiicIdentity(op, 'groupId', 'rhine')) rhineCount++
    if (matchesRiicIdentity(op, 'groupId', 'blacksteel')) blacksteelCount++
    if (matchesRiicIdentity(op, 'groupId', 'abyssal')) abyssalCount++
    if (matchesRiicIdentity(op, 'nationId', 'laterano')) lateranoCount++
    if (op.name === '乌尔比安') hasUlpianus = 1
    else if (op.name === '伺夜') hasVigil = 1
  }

  const eps = ctx.effectivePowerStations
  const presenceBits =
    (hasInesNonDorm) |
    (hasWNonDorm << 1) |
    (targetRoom.type === 'manufacture' && justiceKnightSupportsWildMane(cfg) ? 1 << 2 : 0) |
    (hasUlpianus << 3) |
    (hasVigil << 4)
  // For pure self-only singletons, only control ops with faction/room-specific production buffs affect operatorContributions.
  const ctrlIds = cfg.controlOperatorIds
  let relevantCtrlSig = ''
  for (let i = 0; i < ctrlIds.length; i++) {
    const cid = ctrlIds[i]!
    const cop = records[cid] ?? OPERATOR_MAP.get(cid)
    if (!cop) { relevantCtrlSig += `,${cid}`; continue }
    const meta = getCtrlOpOutputMeta(cop)
    if (
      meta.hasUnknownCentralOutputSkill ||
      (targetRoom.type === 'manufacture' ? meta.ctrlManuTargetMask !== 0 : meta.ctrlTradeTargetMask !== 0)
    ) {
      relevantCtrlSig += `,${internOpId(cid)}:${skillSignatureCode(cop.skills)}`
    }
  }
  const baseSig = `${cfg.jayeElite0 ? 1 : 0}|${cfg.dormitoryOccupantCount}|${f.central ?? ''},${f.reception},${f.workshop},${f.office},${f.training},${f.recycle ?? ''},${f.dormitories.join(',')}|${layoutSig}|${relevantCtrlSig}|${ctx.dreamLayers},${ctx.perceptionInformation.effective},${ctx.thoughtChain.effective},${ctx.silentResonance.effective},${ctx.goldProductionLines.effective},${ctx.physicalGoldProductionLines},${ctx.durinGoldProductionLines},${ctx.engineeringRobots},${eps.count},${eps.physical},${eps.greyBonus},${eps.eunectesBonus},${ctx.tradeStationCount},${ctx.monsterCuisine},${ctx.worldlyFireworks},${ctx.suiFacilities},${ctx.eliteFacilities},${ctx.woodCatnip},${ctx.ursuSpecialDrink},${ctx.droneCapacity},${ctx.unquantifiedControlSkills.length},${ctx.trainingOperatorIds.join(',')}|${seesCount},${rhineCount},${blacksteelCount},${abyssalCount},${lateranoCount},${presenceBits}|${targetRoom.type[0]},${targetRoom.level},${targetRoom.product[0]},${targetRoom.strategy[0]},${targetRoom.quality[0]},${targetRoom.specialOrder},${targetRoom.skillBonus}`
  return {
    baseSig,
    relevantCtrlSig,
    fullSig: `${baseSig}|${appendOperatorList(ctrlIds, records)}|${ctx.centralManufactureBonus}|${insertionIndex}|${appendOperatorList(targetRoom.operatorIds, records)}`,
  }
}

/** Actual conditional skills and global dependencies replace inventory-order backup selection. */
export function rankStaffingCandidates(
  workspace: RosterWorkspace, inventory: OperatorInventory, position: StaffingPosition,
  candidates: readonly string[], role: 'main' | 'backup',
  options: { completingReliefTeam?: boolean; allowNeutral?: boolean } = {},
): string[] {
  const type = workspace.mainPlan.facilities[position.roomId].type
  const production = type === 'manufacture' || type === 'trading'
  const snapshot = getInventorySnapshot(inventory)
  const records = snapshot.records
  const owned = snapshot.ownedSet
  const skillRoomMaskById = snapshot.skillRoomMaskById
  const skillType = facilitySkills[type]
  const skillBit = skillType !== undefined ? (SKILL_ROOM_BITS[skillType] ?? 0) : 0
  const allowNeutral = Boolean(options.allowNeutral)
  const seenCandidates = new Set<string>()
  const pool: string[] = []
  for (let i = 0; i < candidates.length; i++) {
    const raw = candidates[i]!
    const id = owned.has(raw) ? raw : resolveId(raw)
    if (seenCandidates.has(id)) continue
    seenCandidates.add(id)
    if (!owned.has(id)) continue
    if (allowNeutral || ((skillRoomMaskById.get(id) ?? 0) & skillBit) !== 0) {
      pool.push(id)
    }
  }
  if (!production && pool.length < 2) return pool
  const contexts = assignmentContexts(workspace, position, role, production || role === 'main', owned)
  if (production) {
    // The first snapshot is the relevant main/relief team. Ordinary production
    // candidates are ordered by their own theoretical skill, not whole-base gain.
    const context = contexts[0]
    if (!context) return []
    const cfg = context.config
    cfg.operatorRecords = records
    const targetRoom = context.targetRoom ?? cfg.rooms.find(r => r.id === productionRoomId(position.roomId))
    if (!targetRoom) return []
    const wsFacs = workspace.mainPlan.facilities
    let powerCount = 0
    for (let i = 0; i < MOWER_OUTPUT_ROOM_IDS.length; i++) {
      const f = wsFacs[MOWER_OUTPUT_ROOM_IDS[i]!]
      if (f && f.type === 'power' && f.level > 0) powerCount++
    }
    const powerLe2 = powerCount <= 2
    let occupiedCount = 0
    const roomSlots = wsFacs[position.roomId].slots
    for (let i = 0; i < roomSlots.length; i++) {
      if (roomSlots[i]!.occupant.kind === 'operator') occupiedCount++
    }
    const colleagueFactor = Math.max(0, occupiedCount - 1)
    const baseGlobalContext = buildRiicGlobalContext(cfg)
    const { baseSig: prodBaseSig, relevantCtrlSig, fullSig: prodFullSig } = buildProductionGlobalSig(cfg, baseGlobalContext, targetRoom, context.insertionIndex, records)
    const pureStaticTradePrefix = type === 'trading' && relevantCtrlSig.length === 0
      ? `PT|${targetRoom.level}|${targetRoom.strategy[0]}|${targetRoom.quality[0]}|${targetRoom.specialOrder}|${targetRoom.skillBonus}|`
      : ''
    let fullCfgKey: string | undefined
    let peerHasVodfox = false
    let roomHasModifier = false
    const peers = targetRoom.operatorIds
    for (let i = 0; i < peers.length; i++) {
      const peerOp = records[peers[i]!]
      if (!peerOp) { roomHasModifier = true; continue }
      if (!roomHasModifier && isPeerModifierInRoom(peerOp, type)) roomHasModifier = true
      if (role === 'backup' && options.completingReliefTeam && !peerHasVodfox) {
        const peerSkills = peerOp.skills
        for (let s = 0; s < peerSkills.length; s++) {
          if (peerSkills[s]!.buffId === 'trade_ord_vodfox[000]') { peerHasVodfox = true; break }
        }
      }
    }
    const scored: { id: string; efficiency: number }[] = []
    for (let i = 0; i < pool.length; i++) {
      const id = pool[i]!
      const op = records[id]
      const skills = op?.skills ?? []
      const isNeutral = Boolean(allowNeutral && ((skillRoomMaskById.get(id) ?? 0) & skillBit) === 0)
      if (!cachedIsProductionSingletonCandidate(workspace, position.roomId, type, powerLe2, skills) && !isNeutral) continue

      const changesGlobal = op === undefined || singletonChangesGlobalContext(op)
      let cacheKey: string
      if (!changesGlobal) {
        if (!roomHasModifier && pureStaticTradePrefix.length > 0 && op !== undefined && isPureStaticTradingSingleton(op)) {
          cacheKey = `${pureStaticTradePrefix}${internOpId(id)}:${skillSignatureCode(skills)}`
        } else if (!roomHasModifier && op !== undefined && isPeerIndependentSingleton(op, type)) {
          cacheKey = `S|${prodBaseSig}|${internOpId(id)}:${skillSignatureCode(skills)}`
        } else {
          cacheKey = `${prodFullSig}|${internOpId(id)}:${skillSignatureCode(skills)}`
        }
      } else {
        fullCfgKey ??= qualityKey(cfg)
        cacheKey = `F|${fullCfgKey}|${targetRoom.id}|${context.insertionIndex}|${internOpId(id)}:${skillSignatureCode(skills)}`
      }

      let efficiency: number | undefined
      if (singletonTheoryCache.has(cacheKey)) {
        efficiency = singletonTheoryCache.get(cacheKey)
      } else {
        const preparedCtx = !changesGlobal ? baseGlobalContext : undefined
        insertOperator(cfg, type, targetRoom, position, context.insertionIndex, id)
        efficiency = singletonTheory(cfg, position.roomId, id, preparedCtx, targetRoom)
        removeOperator(cfg, type, targetRoom, position, context.insertionIndex)
        if (singletonTheoryCache.size >= MAX_SINGLETON_THEORY_CACHE) singletonTheoryCache.clear()
        singletonTheoryCache.set(cacheKey, efficiency)
      }

      // Initial matching constructs a complete relief team. Do not eliminate
      // count-based 吉星 just because her future colleagues are not assigned yet.
      // improveBackups re-evaluates the resulting team with actual occupants.
      const colleagueBonus = cachedProductionColleagueBonus(skills)
      if (role === 'backup' && options.completingReliefTeam && colleagueBonus > 0 && !peerHasVodfox) {
        efficiency = colleagueFactor * colleagueBonus
      }
      if (efficiency !== undefined && (efficiency > 0 || (allowNeutral && efficiency === 0))) {
        scored.push({ id, efficiency })
      }
    }
    return scored.sort((a, b) => b.efficiency - a.efficiency).map(item => item.id)
  }
  if (!contexts.length) return pool
  const needRecycle = type === 'recycle'
  const ctxCount = contexts.length
  const ranked: { id: string; worst: number; mean: number; power: number; consumption: number; recycle: number }[] = new Array(pool.length)

  if (!isIncrementalTargetType(type)) {
    const baselines: Quality[] = new Array(ctxCount)
    for (let i = 0; i < ctxCount; i++) {
      const cfg = contexts[i]!.config
      cfg.operatorRecords = records
      baselines[i] = quality(cfg, needRecycle)
    }
    for (let p = 0; p < pool.length; p++) {
      const id = pool[p]!
      let worst = Infinity
      let sumOutput = 0
      let sumPower = 0
      let sumConsumption = 0
      let sumRecycle = 0
      for (let index = 0; index < ctxCount; index++) {
        const ctx = contexts[index]!
        const contextCfg = ctx.config
        const prevPower = ctx.targetRoom?.powerStaffed ?? false
        insertOperator(contextCfg, type, ctx.targetRoom, position, ctx.insertionIndex, id)
        const value = quality(contextCfg, needRecycle)
        const baseline = baselines[index]!
        removeOperator(contextCfg, type, ctx.targetRoom, position, ctx.insertionIndex, prevPower)
        const dOutput = value.output - baseline.output
        if (dOutput < worst) worst = dOutput
        sumOutput += dOutput
        sumPower += value.power - baseline.power
        sumConsumption += value.consumption - baseline.consumption
        if (needRecycle) sumRecycle += value.recycle! - baseline.recycle!
      }
      ranked[p] = {
        id,
        worst,
        mean: sumOutput / ctxCount,
        power: sumPower / ctxCount,
        consumption: sumConsumption / ctxCount,
        recycle: needRecycle ? sumRecycle / ctxCount : 0,
      }
    }
    ranked.sort((a, b) => b.worst - a.worst || b.mean - a.mean || b.power - a.power || b.recycle - a.recycle || a.consumption - b.consumption)
    return ranked.map(r => r.id)
  }

  const baselines: PreparedContextBaseline[] = new Array(ctxCount)
  for (let i = 0; i < ctxCount; i++) {
    const ctx = contexts[i]!
    const cfg = ctx.config
    cfg.operatorRecords = records
    baselines[i] = prepareContextBaseline(cfg, type, ctx.targetRoom, records, needRecycle, true)
  }

  const isPowerType = type === 'power'
  const isCentralType = type === 'central'
  const isFactoryOrTrain = type === 'factory' || type === 'train'
  const requiredNeutralBit = isCentralType
    ? ON_NEUTRAL_CENTRAL
    : type === 'contact'
      ? ON_NEUTRAL_OFFICE
      : type === 'train'
        ? ON_NEUTRAL_TRAIN
        : (type === 'meeting' || type === 'factory' || type === 'recycle')
          ? ON_NEUTRAL_AUX
          : 0

  for (let p = 0; p < pool.length; p++) {
    const id = pool[p]!
    const op = records[id]
    const mFlags = op ? getMoraleFastPathFlags(op) : undefined
    const roomMood = mFlags !== undefined ? getRoomMood(mFlags, type) : null
    const opNeutralFlags = op !== undefined ? getOutputNeutralFlags(op) : 0
    const isPureStaticPowerOp = isPowerType && (opNeutralFlags & ON_PURE_STATIC_POWER) !== 0
    const isGuaranteedNeutralForType = requiredNeutralBit !== 0 && (opNeutralFlags & requiredNeutralBit) !== 0
    const isSimpleCentralOp = isCentralType && mFlags !== undefined && mFlags.isSimpleCentralMorale && roomMood !== null
    const opToken = op !== undefined ? `${internOpId(id)}:${skillSignatureCode(op.skills)}` : ''
    let worst = Infinity
    let sumOutput = 0
    let sumPower = 0
    let sumConsumption = 0
    let sumRecycle = 0

    for (let index = 0; index < ctxCount; index++) {
      const ctx = contexts[index]!
      const contextCfg = ctx.config
      const base = baselines[index]!

      let analyticalDelta: number | undefined
      if (isFactoryOrTrain && op !== undefined && mFlags !== undefined && base.zeroMoraleEmpty && !base.hasGladiiaInControl && !base.hasChimes && !base.hasChongyueExpand) {
        analyticalDelta = 0
      } else if (
        isSimpleCentralOp &&
        base.zeroMoraleEmpty &&
        base.emptyOpMorale &&
        base.ctrlInactiveTogetherSkills.length === 0 &&
        !base.moraleAssignedIds.has(id) &&
        !(base.ctrlAssignedIds.length > 0 && base.ctrlAssignedIds.includes(id))
      ) {
        const beforeNonReset = base.ctrlBeforeNonResetCount
        analyticalDelta =
          base.ctrlSimpleBaseDelta +
          roomMood!.selfDelta +
          roomMood!.roomDelta * (beforeNonReset + 1) +
          roomMood!.othersDelta * beforeNonReset
      } else {
        analyticalDelta = computeAnalyticalMoraleDelta(base, contextCfg, type, id, op, mFlags, roomMood)
      }

      const controlReusable =
        isGuaranteedNeutralForType &&
        base.zeroMoraleEmpty &&
        base.emptyOpMorale &&
        !base.control.present.has(id) &&
        (!isCentralType || base.control.controlCount < 5)
          ? true
          : canReuseControlBaselineForCandidate(base.control, contextCfg, type, id, op)

      // Pure read-only fast path: zero config mutation, zero projection/morale work.
      if (controlReusable && !needRecycle && analyticalDelta !== undefined) {
        if (0 < worst) worst = 0
        sumConsumption += analyticalDelta
        continue
      }

      let purePowerKey = ''
      let purePowerBaseBonus = 0
      let centralCacheKey = ''
      let powerCacheKey = ''
      if (
        isPowerType &&
        analyticalDelta !== undefined &&
        op !== undefined &&
        ctx.targetRoom !== undefined &&
        ctx.targetRoom.operatorIds.length === 0 &&
        base.zeroMoraleEmpty &&
        !base.control.present.has(id) &&
        (base.emptyOpMorale || (contextCfg.operatorMorale[id] ?? 24) > 0)
      ) {
        if (isPureStaticPowerOp) {
          const bp = base.control.powerBonusByRoomId.get(ctx.targetRoom.id)
          if (bp !== undefined) {
            purePowerBaseBonus = bp
            purePowerKey = `${ctx.targetRoom.level}|${ctx.targetRoom.skillBonus}|${opToken}`
            const cachedPowerBonus = pureStaticPowerCache.get(purePowerKey)
            if (cachedPowerBonus !== undefined) {
              if (0 < worst) worst = 0
              sumPower += cachedPowerBonus - bp
              sumConsumption += analyticalDelta
              continue
            }
          }
        } else if (base.noCtrlEntry !== undefined) {
          powerCacheKey = `${base.nonNeutralCtrlKey}|${ctx.targetRoom.id}|${opToken}`
          const cached = base.noCtrlEntry.powerScoreCache.get(powerCacheKey)
          if (cached !== undefined) {
            const dOutput = cached.output - base.output
            if (dOutput < worst) worst = dOutput
            sumOutput += dOutput
            sumPower += cached.power - base.power
            sumConsumption += analyticalDelta
            continue
          }
        }
      } else if (
        isCentralType &&
        !controlReusable &&
        base.noCtrlEntry !== undefined &&
        base.nonNeutralCtrlTokens !== undefined &&
        op !== undefined &&
        base.zeroMoraleEmpty &&
        !base.control.present.has(id) &&
        base.control.controlCount < 5 &&
        (base.emptyOpMorale || (contextCfg.operatorMorale[id] ?? 24) > 0)
      ) {
        centralCacheKey = (opNeutralFlags & ON_NEUTRAL_CENTRAL) !== 0
          ? base.nonNeutralCtrlKey
          : insertSortedToken(base.nonNeutralCtrlTokens, opToken)
        const cached = base.noCtrlEntry.centralScoreCache.get(centralCacheKey)
        if (cached !== undefined && analyticalDelta !== undefined) {
          const dOutput = cached.output - base.output
          if (dOutput < worst) worst = dOutput
          sumOutput += dOutput
          sumPower += cached.power - base.power
          sumConsumption += analyticalDelta
          continue
        }
      }

      const prevPower = ctx.targetRoom?.powerStaffed ?? false
      insertOperator(contextCfg, type, ctx.targetRoom, position, ctx.insertionIndex, id)
      let outVal: number
      let powVal: number
      let dCons: number
      let recVal = 0

      if (controlReusable) {
        outVal = base.output
        powVal = base.power
      } else if (centralCacheKey.length > 0 && base.noCtrlEntry!.centralScoreCache.has(centralCacheKey)) {
        const cached = base.noCtrlEntry!.centralScoreCache.get(centralCacheKey)!
        outVal = cached.output
        powVal = cached.power
      } else {
        const score = projectControlScoreIncremental(base.control, contextCfg, type, ctx.targetRoom, id, true, op)
        outVal = score.output
        powVal = score.power
        if (purePowerKey.length > 0 && outVal === base.output) {
          pureStaticPowerCache.set(purePowerKey, powVal - base.power + purePowerBaseBonus)
        } else if (powerCacheKey.length > 0) {
          base.noCtrlEntry!.powerScoreCache.set(powerCacheKey, { output: outVal, power: powVal })
        } else if (centralCacheKey.length > 0) {
          base.noCtrlEntry!.centralScoreCache.set(centralCacheKey, { output: outVal, power: powVal })
        }
      }
      if (analyticalDelta !== undefined) {
        dCons = analyticalDelta
      } else {
        const consVal = sumMoraleRates(contextCfg)
        removeOperator(contextCfg, type, ctx.targetRoom, position, ctx.insertionIndex, prevPower)
        if (base.consumption === undefined) {
          base.consumption = sumMoraleRates(contextCfg)
          base.cacheEntry.consumption = base.consumption
        }
        dCons = consVal - base.consumption
        if (needRecycle) {
          insertOperator(contextCfg, type, ctx.targetRoom, position, ctx.insertionIndex, id)
          recVal = evaluateRecycleEfficiency(contextCfg).efficiencyPercent
          removeOperator(contextCfg, type, ctx.targetRoom, position, ctx.insertionIndex, prevPower)
        }
        const dOutput = outVal - base.output
        if (dOutput < worst) worst = dOutput
        sumOutput += dOutput
        sumPower += powVal - base.power
        sumConsumption += dCons
        if (needRecycle) sumRecycle += recVal - base.recycle
        continue
      }
      if (needRecycle) recVal = evaluateRecycleEfficiency(contextCfg).efficiencyPercent

      removeOperator(contextCfg, type, ctx.targetRoom, position, ctx.insertionIndex, prevPower)

      const dOutput = outVal - base.output
      if (dOutput < worst) worst = dOutput
      sumOutput += dOutput
      sumPower += powVal - base.power
      sumConsumption += dCons
      if (needRecycle) sumRecycle += recVal - base.recycle
    }

    ranked[p] = {
      id,
      worst,
      mean: sumOutput / ctxCount,
      power: sumPower / ctxCount,
      consumption: sumConsumption / ctxCount,
      recycle: needRecycle ? sumRecycle / ctxCount : 0,
    }
  }
  // Avoid gains that rely on another group always being on duty. Morale is a tie-break, not a made-up duty ratio.
  ranked.sort((a, b) => b.worst - a.worst || b.mean - a.mean || b.power - a.power || b.recycle - a.recycle || a.consumption - b.consumption)
  return ranked.map(r => r.id)
}
