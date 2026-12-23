import { createDefaultConfig } from '../domain/defaults'
import { resolveDroneCapacity } from '../domain/droneCapacity'
import { inventoryOperatorRecords } from '../domain/operatorContext'
import type { OperatorInventory, OwnedOperator } from '../domain/operatorInventory'
import { OPERATOR_MAP, type OperatorRecord, type OperatorSkill } from '../domain/operators'
import { isRiicAlter, matchesRiicFaction } from '../domain/riicIdentity'
import type { AppConfig, EfficiencyResources, ManufactureProduct, OutputRoom, TradeStrategy } from '../domain/types'
import { buildRiicGlobalContext } from '../engine/globalContext'
import { currentMoraleRates } from '../engine/morale'
import { evaluateRecycleEfficiency } from '../engine/supportFacilitySkills'
import { isOrdinaryReplacementCandidate } from '../scheduler/scheduleAdapter'
import { resolveOperatorCharId as resolveId } from '../domain/operatorIdentifiers'
import {
  MOWER_OUTPUT_ROOM_IDS,
  mowerRoomToOutputRoomId,
  type MowerFacilityType,
  type MowerRoomId,
  type MowerSlot,
  type RosterWorkspace,
} from '../domain/roster'
import {
  canReuseControlBaselineForCandidate,
  prepareControlProjectionBaseline,
  projectControlOutputFast,
  projectControlScoreIncremental,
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
const OUTPUT_ROOM_ID_SET = new Set<string>(MOWER_OUTPUT_ROOM_IDS)

interface CachedInventorySnapshot {
  ops: readonly OwnedOperator[]
  skills: readonly (readonly OperatorSkill[])[]
  skillLens: readonly number[]
  records: Record<string, OperatorRecord>
  ownedSet: Set<string>
  skillRoomMaskById: Map<string, number>
}

const inventorySnapshotCache = new WeakMap<OperatorInventory, CachedInventorySnapshot>()

function getInventorySnapshot(inventory: OperatorInventory): CachedInventorySnapshot {
  const ops = inventory.operators
  const cached = inventorySnapshotCache.get(inventory)
  if (cached && cached.ops.length === ops.length) {
    let valid = true
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i]!
      if (op !== cached.ops[i] || op.skills !== cached.skills[i] || op.skills.length !== cached.skillLens[i]) {
        valid = false
        break
      }
    }
    if (valid) return cached
  }
  const records = inventoryOperatorRecords(inventory)
  const ownedSet = new Set<string>()
  const skillRoomMaskById = new Map<string, number>()
  const opsCopy: OwnedOperator[] = new Array(ops.length)
  const skillsCopy: (readonly OperatorSkill[])[] = new Array(ops.length)
  const skillLens: number[] = new Array(ops.length)
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!
    opsCopy[i] = op
    skillsCopy[i] = op.skills
    skillLens[i] = op.skills.length
    ownedSet.add(op.charId)
    let mask = 0
    const recSkills = records[op.charId]?.skills ?? op.skills
    for (let j = 0; j < recSkills.length; j++) {
      const bit = SKILL_ROOM_BITS[recSkills[j]!.roomType]
      if (bit !== undefined) mask |= bit
    }
    skillRoomMaskById.set(op.charId, mask)
  }
  const snapshot: CachedInventorySnapshot = { ops: opsCopy, skills: skillsCopy, skillLens, records, ownedSet, skillRoomMaskById }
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

const DORMITORY_ROOM_IDS = ['dormitory_1', 'dormitory_2', 'dormitory_3', 'dormitory_4'] as const
const DEFAULT_CONFIG_TEMPLATE = createDefaultConfig()

function buildBaseProjectedConfig(workspace: RosterWorkspace): AppConfig {
  const base = DEFAULT_CONFIG_TEMPLATE
  const mainPlan = workspace.mainPlan
  const facilities = mainPlan.facilities

  const rooms: OutputRoom[] = []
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

  const dormLevels = DORMITORY_ROOM_IDS.map((roomId) => {
    const lvl = facilities[roomId]?.level
    return (lvl !== undefined && lvl >= 0 && lvl <= 5 ? lvl : 0) as 0 | 1 | 2 | 3 | 4 | 5
  })
  const clamp03 = (lvl: number | undefined) => (lvl !== undefined && lvl >= 0 && lvl <= 3 ? lvl : 0) as 0 | 1 | 2 | 3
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
  return config
}

function cloneProjectedConfig(base: AppConfig): AppConfig {
  const rooms: OutputRoom[] = new Array(base.rooms.length)
  for (let i = 0; i < base.rooms.length; i++) {
    const r = base.rooms[i]!
    rooms[i] = { ...r, operatorIds: [...r.operatorIds] }
  }
  const f = base.facilityOperatorIds
  const dorms = f.dormitories
  const facilityOperatorIds: AppConfig['facilityOperatorIds'] = {
    dormitories: [
      [...dorms[0]!],
      [...dorms[1]!],
      [...dorms[2]!],
      [...dorms[3]!],
    ],
    reception: [...f.reception],
    workshop: [...f.workshop],
    office: [...f.office],
    training: [...f.training],
    ...(f.recycle !== undefined ? { recycle: [...f.recycle] } : {}),
  }
  const er = base.efficiencyResources
  return {
    ...base,
    rooms,
    facilities: { ...base.facilities, dormitories: [...base.facilities.dormitories] },
    facilityOperatorIds,
    efficiencyResources: {
      ...er,
      extraWorkplaceOperatorIds: [...er.extraWorkplaceOperatorIds],
      trainingOperatorIds: [...er.trainingOperatorIds],
    },
    controlOperatorIds: [...base.controlOperatorIds],
    zeroMoraleOperatorIds: [...base.zeroMoraleOperatorIds],
    workaholicOperatorIds: [...base.workaholicOperatorIds],
    operatorMorale: { ...base.operatorMorale },
    operatorBackups: {},
    operatorGroups: [],
  }
}

/** Planning snapshots only. They rank proposals; completed simulations decide income gains. */
function assignmentContexts(workspace: RosterWorkspace, position: StaffingPosition, role: 'main' | 'backup', theoretical = false, owned?: ReadonlySet<string>): StaffingContext[] {
  const room = workspace.mainPlan.facilities[position.roomId]
  const target = key(position.roomId, position.slotIndex, room.slots[position.slotIndex]!)
  const peerSet = new Set<string>()
  for (let index = 0; index < room.slots.length; index++) {
    const g = key(room.roomId, index, room.slots[index]!)
    if (g !== target) peerSet.add(g)
  }
  const peers = [...peerSet]
  const facilityList = Object.values(workspace.mainPlan.facilities)
  const scenarios: Set<string>[] = []
  // Enumerate local mixed shifts, plus all other groups resting for cross-room dependencies.
  const masks: number[] = []
  if (theoretical) {
    masks.push(0)
  } else if (peers.length <= 2) {
    for (let mask = 0; mask < (1 << peers.length); mask++) masks.push(mask)
  } else {
    // For large rooms (like 5-slot central), test: all on-duty, each individual peer resting, and all peers resting
    masks.push(0)
    for (let i = 0; i < peers.length; i++) masks.push(1 << i)
    masks.push((1 << peers.length) - 1)
  }
  for (let m = 0; m < masks.length; m++) {
    const mask = masks[m]!
    const s = new Set<string>()
    for (let i = 0; i < peers.length; i++) {
      if (mask & (1 << i)) s.add(peers[i]!)
    }
    if (role === 'backup') s.add(target)
    scenarios.push(s)
  }
  if (!theoretical) {
    const allResting = new Set<string>()
    for (let f = 0; f < facilityList.length; f++) {
      const r = facilityList[f]!
      if (r.type === 'dormitory') continue
      for (let index = 0; index < r.slots.length; index++) {
        const g = key(r.roomId, index, r.slots[index]!)
        if (role === 'backup' || g !== target) allResting.add(g)
      }
    }
    scenarios.push(allResting)
  }

  const workaholicSet = new Set<string>()
  const workaholics = workspace.mainPlan.conf.workaholic
  if (workaholics) {
    for (let i = 0; i < workaholics.length; i++) {
      const raw = workaholics[i]!
      workaholicSet.add(owned !== undefined && owned.has(raw) ? raw : resolveId(raw))
    }
  }

  // Precompute per-facility slot descriptors once across all scenarios.
  interface PreparedSlot {
    groupKey: string
    isTargetPos: boolean
    origKind: MowerSlot['occupant']['kind']
    origRawId: string
    origResolvedId: string
    canRest: boolean
    restingBackup: string | null
  }
  interface PreparedFacility {
    roomId: MowerRoomId
    type: MowerFacilityType
    level: number
    isDorm: boolean
    isTargetRoom: boolean
    isOutput: boolean
    outputId: string
    dormIndex: number
    slots: PreparedSlot[]
  }
  const prepared: PreparedFacility[] = new Array(facilityList.length)
  for (let f = 0; f < facilityList.length; f++) {
    const fac = facilityList[f]!
    const isDorm = fac.type === 'dormitory'
    const isTargetRoom = fac.roomId === position.roomId
    const slots = fac.slots
    const preparedSlots: PreparedSlot[] = new Array(slots.length)
    for (let index = 0; index < slots.length; index++) {
      const slot = slots[index]!
      const origKind = slot.occupant.kind
      const origRawId = origKind === 'operator' ? slot.occupant.operatorId : ''
      const origResolvedId = origKind === 'operator' ? (owned !== undefined && owned.has(origRawId) ? origRawId : resolveId(origRawId)) : ''
      const canRest = !isDorm && origKind === 'operator' && !workaholicSet.has(origResolvedId)
      const restingBackup = canRest ? (ordinaryBackup(slot, fac.type, owned) ?? null) : null
      preparedSlots[index] = {
        groupKey: key(fac.roomId, index, slot),
        isTargetPos: isTargetRoom && index === position.slotIndex,
        origKind,
        origRawId,
        origResolvedId,
        canRest,
        restingBackup,
      }
    }
    prepared[f] = {
      roomId: fac.roomId,
      type: fac.type,
      level: fac.level,
      isDorm,
      isTargetRoom,
      isOutput: OUTPUT_ROOM_ID_SET.has(fac.roomId),
      outputId: OUTPUT_ROOM_ID_SET.has(fac.roomId) ? productionRoomId(fac.roomId) : '',
      dormIndex: DORMITORY_ROOM_INDEX[fac.roomId] ?? -1,
      slots: preparedSlots,
    }
  }

  let baseConfig: AppConfig | undefined
  let outputRoomIndexById: Map<string, number> | undefined
  const targetOutputId = OUTPUT_ROOM_ID_SET.has(position.roomId) ? productionRoomId(position.roomId) : ''
  const seen = new Set<string>()
  const contexts: StaffingContext[] = []

  for (let sIdx = 0; sIdx < scenarios.length; sIdx++) {
    const resting = scenarios[sIdx]!
    const occSeen = new Set<string>()
    let duplicate = false
    let fingerprint = ''
    let insertionIndex = 0
    const facilityIds: string[][] = new Array(prepared.length)

    for (let f = 0; f < prepared.length; f++) {
      const fac = prepared[f]!
      if (f > 0) fingerprint += '\x1e'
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
        } else if (slot.canRest && resting.has(slot.groupKey)) {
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
          if (occSeen.has(effResolved)) { duplicate = true; break }
          occSeen.add(effResolved)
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

    if (duplicate || seen.has(fingerprint)) continue
    seen.add(fingerprint)

    if (!baseConfig) {
      baseConfig = buildBaseProjectedConfig(workspace)
      outputRoomIndexById = new Map<string, number>()
      for (let i = 0; i < baseConfig.rooms.length; i++) {
        outputRoomIndexById.set(baseConfig.rooms[i]!.id, i)
      }
    }

    const config = cloneProjectedConfig(baseConfig)
    for (let f = 0; f < prepared.length; f++) {
      const fac = prepared[f]!
      const ids = facilityIds[f]!
      if (fac.isOutput) {
        const roomIdx = outputRoomIndexById!.get(fac.outputId)
        if (roomIdx !== undefined) {
          const targetRoom = config.rooms[roomIdx]!
          targetRoom.operatorIds = ids
          targetRoom.operatorCount = ids.length
          targetRoom.powerStaffed = targetRoom.type === 'power' && ids.length > 0
        }
      } else if (fac.roomId === 'central') {
        config.controlOperatorIds = fac.level > 0 ? ids : []
      } else if (fac.dormIndex >= 0) {
        config.facilityOperatorIds.dormitories[fac.dormIndex] = fac.level > 0 ? ids : []
      } else if (fac.roomId === 'meeting') {
        config.facilityOperatorIds.reception = fac.level > 0 ? ids : []
      } else if (fac.roomId === 'factory') {
        config.facilityOperatorIds.workshop = fac.level > 0 ? ids : []
      } else if (fac.roomId === 'contact') {
        config.facilityOperatorIds.office = fac.level > 0 ? ids : []
      } else if (fac.roomId === 'train') {
        config.facilityOperatorIds.training = fac.level > 0 ? ids : []
      } else if (fac.roomId === 'recycle' && fac.level > 0) {
        config.facilityOperatorIds.recycle = ids
      }
    }
    const dorms = config.facilityOperatorIds.dormitories
    config.dormitoryOccupantCount = dorms[0]!.length + dorms[1]!.length + dorms[2]!.length + dorms[3]!.length
    const targetRoom = targetOutputId ? config.rooms[outputRoomIndexById!.get(targetOutputId)!] : undefined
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

const qualityCache = new Map<string, Quality>()
const controlBaselineCache = new Map<string, { control: ControlProjectionBaseline; consumption?: number }>()
const MAX_CONTROL_BASELINE_CACHE = 2048
const opIdIntern = new Map<string, string>()
let nextOpIdCode = 1
const skillSigIntern = new Map<string, string>()
let nextSkillSigCode = 1
const skillListCodeCache = new WeakMap<readonly OperatorSkill[], string>()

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

function qualityKey(c: AppConfig): string {
  const records = c.operatorRecords
  // The same IDs can have different unlocked skills, room levels or products.
  // Include all planning configuration fields that affect output, morale, or recycle, plus active operator skills.
  const f = c.facilities
  const w = c.productionWeights
  const er = c.efficiencyResources
  let out = `${c.jayeElite0 ? 1 : 0}|${c.dormitoryOccupantCount}|${f.central ?? ''},${f.reception},${f.workshop},${f.office},${f.training},${f.recycle ?? ''},${f.dormitories.join(',')}|${w ? `${w.exp ?? ''},${w.gold ?? ''},${w.orders ?? ''},${w.fragments ?? ''},${w.orundum ?? ''}` : ''}|${er.manufacturePerceptionInformation},${er.tradingPerceptionInformation},${er.additionalGoldProductionLines},${er.monsterCuisine},${er.worldlyFireworks},${er.suiFacilities},${er.droneCapacity};${appendOperatorList(er.extraWorkplaceOperatorIds, records)};${appendOperatorList(er.trainingOperatorIds, records)}|${appendOperatorList(c.controlOperatorIds, records)}|`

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
  out += `;${appendOperatorList(fo.reception, records)};${appendOperatorList(fo.workshop, records)};${appendOperatorList(fo.office, records)};${appendOperatorList(fo.training, records)};${fo.recycle === undefined ? 'u' : appendOperatorList(fo.recycle, records)}`

  if (c.zeroMoraleOperatorIds.length > 0) out += `|z:${c.zeroMoraleOperatorIds.join(',')}`
  if (c.workaholicOperatorIds.length > 0) out += `|w:${c.workaholicOperatorIds.join(',')}`

  let hasMorale = false
  for (const k in c.operatorMorale) {
    if (!hasMorale) { out += '|m:'; hasMorale = true } else out += ','
    out += `${k}=${c.operatorMorale[k]}`
  }

  return out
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
}

const moraleFastPathFlagsCache = new WeakMap<OperatorRecord, MoraleFastPathFlags>()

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
  if (desc.includes('宿舍')) return { special: false, togetherPartner: null, scope: '', delta: 0 }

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

  let factionMask = 0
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

  const id = op.charId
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
  }
  moraleFastPathFlagsCache.set(op, cached)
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
  cacheEntry: { control: ControlProjectionBaseline; consumption?: number }
  recycle: number
  zeroMoraleEmpty: boolean
  activeControlCount: number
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
): PreparedContextBaseline {
  const bKey = qualityKey(config)
  let cacheEntry = controlBaselineCache.get(bKey)
  if (cacheEntry === undefined) {
    const workHoursByOperator = buildWorkHoursMap(config)
    const control = prepareControlProjectionBaseline(config, workHoursByOperator)
    cacheEntry = { control }
    if (controlBaselineCache.size >= MAX_CONTROL_BASELINE_CACHE) controlBaselineCache.clear()
    controlBaselineCache.set(bKey, cacheEntry)
  }
  const control = cacheEntry.control
  const consumption = cacheEntry.consumption
  const recycle = needRecycle ? evaluateRecycleEfficiency(config).efficiencyPercent : 0
  const zeroMoraleEmpty = config.zeroMoraleOperatorIds.length === 0
  const opMorale = config.operatorMorale
  const moraleAssignedIds = new Set<string>()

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
    moraleAssignedIds.add(id)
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
  const dormLevels = config.facilities.dormitories
  for (let i = 0; i < dormLevels.length; i++) {
    if (dormLevels[i]! > 0) builtDormCount++
  }
  const dolrisDormEnthusiasm = Math.max(0, Math.min(builtDormCount * 5, config.dormitoryOccupantCount))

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

  let receptionHasMeetSpdCostChar = false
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

  const baseFireworks = fireworksOverride > 0
    ? fireworksOverride
    : fireworksNoChyue + (hasChongyueInControl ? Math.min(5, activeSuiInWorkplaces) * 5 : 0)

  const baseMlynarExp = hasMlynarActive ? mlynarExtCount * 0.05 : 0
  const baseWisdelRec = hasWisdelExpand ? (hasTheresaInControl ? 0.2 : 0.1) : 0
  const baseChongyueRec = hasChongyueExpand ? (0.05 + Math.floor(baseFireworks / 20) * 0.05) : 0
  const baseOtherRec = baseWisdelRec >= baseChongyueRec ? baseWisdelRec : baseChongyueRec
  const baseOtherFacRecMT = hasMlynarActive && baseMlynarExp > baseOtherRec ? baseMlynarExp : baseOtherRec
  const baseOtherFacRecPOR = hasMlynarActive && (baseMlynarExp + 0.1) > baseOtherRec ? (baseMlynarExp + 0.1) : baseOtherRec

  // 4. Abyssal presence counts for Gladiia (only when central or Gladiia is in control)
  let abyssalPresentIds: Set<string> | null = null
  let abyssalOutside = 0
  let abyssalResting = 0
  let abyssalFull = 0
  if (type === 'central' || hasGladiiaInControl) {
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

  return {
    control,
    output: control.output,
    power: control.power,
    consumption,
    cacheEntry,
    recycle,
    zeroMoraleEmpty,
    activeControlCount,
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

  if (roomMood === null || base.moraleAssignedIds.has(id)) return undefined
  const candMorale = contextCfg.operatorMorale[id] ?? 24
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
    if (base.abyssalPresentIds === null || base.abyssalPresentIds.has(id)) return undefined
    delta += 0.5 * ((base.abyssalOutside + 1) - base.abyssalResting - base.abyssalFull)
  } else if (base.hasGladiiaInControl && (fm & MF_ABYSSAL) !== 0) {
    if (base.abyssalPresentIds === null || base.abyssalPresentIds.has(id)) return undefined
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
    const occupiedCount = workspace.mainPlan.facilities[position.roomId].slots.filter(s => s.occupant.kind === 'operator').length
    const colleagueFactor = Math.max(0, occupiedCount - 1)
    const baseGlobalContext = buildRiicGlobalContext(cfg)
    const scored: { id: string; efficiency: number }[] = []
    for (let i = 0; i < pool.length; i++) {
      const id = pool[i]!
      const op = records[id]
      const skills = op?.skills ?? []
      const isNeutral = Boolean(options.allowNeutral && !skills.some(s => s.roomType === skillType))
      if (!isProductionSingletonCandidate(workspace, position.roomId, skills) && !isNeutral) continue
      const preparedCtx = op !== undefined && !singletonChangesGlobalContext(op) ? baseGlobalContext : undefined
      insertOperator(cfg, type, targetRoom, position, context.insertionIndex, id)
      let efficiency = singletonTheory(cfg, position.roomId, id, preparedCtx, targetRoom)
      // Initial matching constructs a complete relief team. Do not eliminate
      // count-based 吉星 just because her future colleagues are not assigned yet.
      // improveBackups re-evaluates the resulting team with actual occupants.
      const colleagueBonus = productionColleagueBonus(skills)
      if (role === 'backup' && options.completingReliefTeam && colleagueBonus > 0) {
        const room = targetRoom ?? cfg.rooms.find(r => r.id === productionRoomId(position.roomId))!
        const cleared = room.operatorIds.some(other => other !== id && records[other]?.skills.some(s => s.buffId === 'trade_ord_vodfox[000]'))
        if (!cleared) efficiency = colleagueFactor * colleagueBonus
      }
      removeOperator(cfg, type, targetRoom, position, context.insertionIndex)
      if (efficiency !== undefined && (efficiency > 0 || (options.allowNeutral && efficiency === 0))) {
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
    baselines[i] = prepareContextBaseline(cfg, type, ctx.targetRoom, records, needRecycle)
  }

  for (let p = 0; p < pool.length; p++) {
    const id = pool[p]!
    const op = records[id]
    const mFlags = op ? getMoraleFastPathFlags(op) : undefined
    const roomMood = mFlags !== undefined ? getRoomMood(mFlags, type) : null
    let worst = Infinity
    let sumOutput = 0
    let sumPower = 0
    let sumConsumption = 0
    let sumRecycle = 0

    for (let index = 0; index < ctxCount; index++) {
      const ctx = contexts[index]!
      const contextCfg = ctx.config
      const base = baselines[index]!

      const analyticalDelta = computeAnalyticalMoraleDelta(base, contextCfg, type, id, op, mFlags, roomMood)
      const controlReusable = canReuseControlBaselineForCandidate(base.control, contextCfg, type, id, op)

      // Pure read-only fast path: zero config mutation, zero projection/morale work.
      if (controlReusable && !needRecycle && analyticalDelta !== undefined) {
        if (0 < worst) worst = 0
        sumConsumption += analyticalDelta
        continue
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
      } else {
        const score = projectControlScoreIncremental(base.control, contextCfg, type, ctx.targetRoom, id, true, op)
        outVal = score.output
        powVal = score.power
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
