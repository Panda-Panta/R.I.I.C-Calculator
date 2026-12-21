import { inventoryOperatorRecords } from '../domain/operatorContext'
import type { OperatorInventory, OwnedOperator } from '../domain/operatorInventory'
import type { OperatorRecord, OperatorSkill } from '../domain/operators'
import { isRiicAlter, matchesRiicFaction } from '../domain/riicIdentity'
import type { AppConfig, OutputRoom } from '../domain/types'
import { currentMoraleRates } from '../engine/morale'
import { evaluateRecycleEfficiency } from '../engine/supportFacilitySkills'
import { isOrdinaryReplacementCandidate } from '../scheduler/scheduleAdapter'
import { resolveOperatorCharId as resolveId } from '../domain/operatorIdentifiers'
import { MOWER_OUTPUT_ROOM_IDS, type MowerFacilityType, type MowerRoomId, type MowerSlot, type RosterWorkspace } from '../domain/roster'
import {
  canReuseControlBaselineForCandidate,
  prepareControlProjectionBaseline,
  projectControlOutput,
  projectControlScoreIncremental,
  type ControlIncrementalTargetType,
  type ControlProjectionBaseline,
} from './controlImpact'
import { projectRosterConfig } from './rosterProjection'
import { isProductionSingletonCandidate, productionColleagueBonus, productionRoomId, singletonTheory } from './productionSingletons'

export interface StaffingPosition { roomId: MowerRoomId; slotIndex: number }
type Quality = { output: number; power: number; consumption: number; recycle?: number }
type StaffingContext = { config: AppConfig; insertionIndex: number; targetRoom?: OutputRoom }
const facilitySkills: Record<string, string> = {
  manufacture: 'MANUFACTURE', trading: 'TRADING', power: 'POWER', central: 'CONTROL',
  contact: 'HIRE', meeting: 'MEETING', factory: 'WORKSHOP', train: 'TRAINING', recycle: 'RECYCLE',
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
  const opsCopy: OwnedOperator[] = new Array(ops.length)
  const skillsCopy: (readonly OperatorSkill[])[] = new Array(ops.length)
  const skillLens: number[] = new Array(ops.length)
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!
    opsCopy[i] = op
    skillsCopy[i] = op.skills
    skillLens[i] = op.skills.length
    ownedSet.add(op.charId)
  }
  const snapshot: CachedInventorySnapshot = { ops: opsCopy, skills: skillsCopy, skillLens, records, ownedSet }
  inventorySnapshotCache.set(inventory, snapshot)
  return snapshot
}

export function cachedInventoryOperatorRecords(inventory: OperatorInventory): Record<string, OperatorRecord> {
  return getInventorySnapshot(inventory).records
}

const key = (roomId: string, index: number, slot: MowerSlot) => slot.groupId?.trim() || `${roomId}:${index}`
const ordinaryBackup = (slot: MowerSlot, roomType: string): string | undefined => {
  const reps = slot.replacements
  for (let i = 0; i < reps.length; i++) {
    const id = resolveId(reps[i]!)
    if (isOrdinaryReplacementCandidate(id, roomType)) return id
  }
  return undefined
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
function assignmentContexts(workspace: RosterWorkspace, position: StaffingPosition, role: 'main' | 'backup', theoretical = false): StaffingContext[] {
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
    for (let i = 0; i < workaholics.length; i++) workaholicSet.add(resolveId(workaholics[i]!))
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
      const origResolvedId = origKind === 'operator' ? resolveId(origRawId) : ''
      const canRest = !isDorm && origKind === 'operator' && !workaholicSet.has(origResolvedId)
      const restingBackup = canRest ? (ordinaryBackup(slot, fac.type) ?? null) : null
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
      baseConfig = projectRosterConfig(workspace)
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

const MORALE_BIT_POWER = 1 << 0
const MORALE_BIT_HIRE = 1 << 1
const MORALE_BIT_MEETING = 1 << 2
const MORALE_BIT_RECYCLE = 1 << 3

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

const SPECIAL_CENTRAL_MORALE_IDS = new Set([
  'char_2023_ling',
  'char_4186_tmoris',
  'char_4183_mortis',
  'char_4185_amoris',
  'char_4184_dolris',
  'char_010_chen',
  'char_1021_kroos2',
  'char_1011_lava2',
  'char_1024_hbisc2',
  'char_456_ash',
  'char_457_blitz',
  'char_458_rfrost',
  'char_459_tachak',
  'char_206_gnosis',
  'char_197_poca',
  'char_226_hmau',
  'char_4166_varkis',
  'char_4134_cetsyr',
  'char_2024_chyue',
  'char_4182_oblvns',
  'char_474_glady',
  'char_4064_mlynar',
  'char_1035_wisdel',
])

interface MoraleFastPathFlags {
  isAbyssal: boolean
  isSui: boolean
  moraleRoomMask: number
  isSpecialCentralMorale: boolean
}

const moraleFastPathFlagsCache = new WeakMap<OperatorRecord, MoraleFastPathFlags>()

function getMoraleFastPathFlags(op: OperatorRecord): MoraleFastPathFlags {
  let cached = moraleFastPathFlagsCache.get(op)
  if (cached !== undefined) return cached

  const isAbyssal = matchesRiicFaction(op, 'abyssal')
  const isSui = matchesRiicFaction(op, 'sui')
  let moraleRoomMask = 0
  let isSpecialCentralMorale =
    isAbyssal ||
    isSui ||
    SPECIAL_CENTRAL_MORALE_IDS.has(op.charId) ||
    op.name === '阿米娅' ||
    isRiicAlter(op) ||
    matchesRiicFaction(op, 'lgd') ||
    matchesRiicFaction(op, 'rainbow') ||
    matchesRiicFaction(op, 'kjerag', 'karlan') ||
    matchesRiicFaction(op, 'student') ||
    matchesRiicFaction(op, 'lee') ||
    matchesRiicFaction(op, 'sargon')

  const skills = op.skills
  for (let i = 0; i < skills.length; i++) {
    const s = skills[i]!
    const rt = s.roomType
    if (rt === 'CONTROL') {
      if (
        !isSpecialCentralMorale &&
        (s.description.includes('心情') || CUSTOM_MOOD_SKILLS.has(s.name) || MLYNAR_EXTENDED_SKILLS.has(s.name))
      ) {
        isSpecialCentralMorale = true
      }
    } else if (rt === 'POWER' || rt === 'HIRE' || rt === 'MEETING' || rt === 'RECYCLE') {
      if (
        s.description.includes('心情') ||
        CUSTOM_MOOD_SKILLS.has(s.name) ||
        s.buffId === 'meet_spd&cost_char[000]'
      ) {
        if (rt === 'POWER') moraleRoomMask |= MORALE_BIT_POWER
        else if (rt === 'HIRE') moraleRoomMask |= MORALE_BIT_HIRE
        else if (rt === 'MEETING') moraleRoomMask |= MORALE_BIT_MEETING
        else moraleRoomMask |= MORALE_BIT_RECYCLE
      }
    }
  }

  cached = { isAbyssal, isSui, moraleRoomMask, isSpecialCentralMorale }
  moraleFastPathFlagsCache.set(op, cached)
  return cached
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
  const projection = projectControlOutput(config, { timeContext: { workHoursByOperator } })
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

interface PreparedContextBaseline {
  control: ControlProjectionBaseline
  output: number
  power: number
  consumption: number
  recycle: number
  zeroMoraleEmpty: boolean
  hasGladiiaInControl: boolean
  hasChongyueInControl: boolean
  receptionHasMeetSpdCostChar: boolean
  centralHasTogetherSkill: boolean
  moraleAssignedIds: Set<string>
  neutralConsumption: number | undefined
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
  records: Readonly<Record<string, OperatorRecord>>,
  needRecycle: boolean,
): PreparedContextBaseline {
  const workHoursByOperator = buildWorkHoursMap(config)
  const control = prepareControlProjectionBaseline(config, workHoursByOperator)
  const consumption = sumMoraleRates(config)
  const recycle = needRecycle ? evaluateRecycleEfficiency(config).efficiencyPercent : 0

  let hasGladiiaInControl = false
  let hasChongyueInControl = false
  let centralHasTogetherSkill = false
  const moraleAssignedIds = new Set<string>()

  const controlIds = config.controlOperatorIds
  for (let i = 0; i < controlIds.length; i++) {
    const id = controlIds[i]!
    moraleAssignedIds.add(id)
    if (id === 'char_474_glady') hasGladiiaInControl = true
    else if (id === 'char_2024_chyue') hasChongyueInControl = true
    if (type === 'central' && !centralHasTogetherSkill) {
      const op = records[id]
      if (op) {
        const skills = op.skills
        for (let j = 0; j < skills.length; j++) {
          const s = skills[j]!
          if (s.roomType === 'CONTROL' && s.description.includes('进驻控制中枢一起工作时')) {
            centralHasTogetherSkill = true
            break
          }
        }
      }
    }
  }
  const rooms = config.rooms
  for (let i = 0; i < rooms.length; i++) {
    const ids = rooms[i]!.operatorIds
    for (let j = 0; j < ids.length; j++) moraleAssignedIds.add(ids[j]!)
  }
  const fo = config.facilityOperatorIds
  for (let i = 0; i < fo.office.length; i++) moraleAssignedIds.add(fo.office[i]!)
  let receptionHasMeetSpdCostChar = false
  for (let i = 0; i < fo.reception.length; i++) {
    const id = fo.reception[i]!
    moraleAssignedIds.add(id)
    if (type === 'meeting' && !receptionHasMeetSpdCostChar) {
      const op = records[id]
      if (op) {
        const skills = op.skills
        for (let j = 0; j < skills.length; j++) {
          if (skills[j]!.buffId === 'meet_spd&cost_char[000]') {
            receptionHasMeetSpdCostChar = true
            break
          }
        }
      }
    }
  }
  const recycleIds = fo.recycle
  if (recycleIds) {
    for (let i = 0; i < recycleIds.length; i++) moraleAssignedIds.add(recycleIds[i]!)
  }

  return {
    control,
    output: control.output,
    power: control.power,
    consumption,
    recycle,
    zeroMoraleEmpty: config.zeroMoraleOperatorIds.length === 0,
    hasGladiiaInControl,
    hasChongyueInControl,
    receptionHasMeetSpdCostChar,
    centralHasTogetherSkill,
    moraleAssignedIds,
    neutralConsumption: undefined,
  }
}

export function clearQualityCache() {
  qualityCache.clear()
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
  const skillType = facilitySkills[type]
  const seenCandidates = new Set<string>()
  const pool: string[] = []
  for (let i = 0; i < candidates.length; i++) {
    const id = resolveId(candidates[i]!)
    if (seenCandidates.has(id)) continue
    seenCandidates.add(id)
    if (!owned.has(id)) continue
    if (options.allowNeutral || records[id]?.skills.some(s => s.roomType === skillType)) {
      pool.push(id)
    }
  }
  if (!production && pool.length < 2) return pool
  const contexts = assignmentContexts(workspace, position, role, production || role === 'main')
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
    const scored: { id: string; efficiency: number }[] = []
    for (let i = 0; i < pool.length; i++) {
      const id = pool[i]!
      const skills = records[id]?.skills ?? []
      const isNeutral = Boolean(options.allowNeutral && !skills.some(s => s.roomType === skillType))
      if (!isProductionSingletonCandidate(workspace, position.roomId, skills) && !isNeutral) continue
      insertOperator(cfg, type, targetRoom, position, context.insertionIndex, id)
      let efficiency = singletonTheory(cfg, position.roomId, id)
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
    const cfg = contexts[i]!.config
    cfg.operatorRecords = records
    baselines[i] = prepareContextBaseline(cfg, type, records, needRecycle)
  }

  const isUnassignedMoraleFacility = type === 'factory' || type === 'train'
  const roomMoraleBit =
    type === 'power'
      ? MORALE_BIT_POWER
      : type === 'contact'
        ? MORALE_BIT_HIRE
        : type === 'meeting'
          ? MORALE_BIT_MEETING
          : type === 'recycle'
            ? MORALE_BIT_RECYCLE
            : 0

  for (let p = 0; p < pool.length; p++) {
    const id = pool[p]!
    const op = records[id]
    const mFlags = op ? getMoraleFastPathFlags(op) : undefined
    let worst = Infinity
    let sumOutput = 0
    let sumPower = 0
    let sumConsumption = 0
    let sumRecycle = 0

    for (let index = 0; index < ctxCount; index++) {
      const ctx = contexts[index]!
      const contextCfg = ctx.config
      const base = baselines[index]!

      // Determine exact morale evaluation mode for this (candidate, context).
      let moraleMode: 0 | 1 | 2 = 2 // 0 = baseline unchanged, 1 = neutral cached, 2 = full
      if (mFlags !== undefined) {
        if (isUnassignedMoraleFacility) {
          if (!(base.hasGladiiaInControl && mFlags.isAbyssal) && !(base.hasChongyueInControl && mFlags.isSui)) {
            moraleMode = 0
          }
        } else if (
          base.zeroMoraleEmpty &&
          (contextCfg.operatorMorale[id] ?? 24) > 0 &&
          !base.moraleAssignedIds.has(id)
        ) {
          if (type === 'central') {
            if (!base.centralHasTogetherSkill && !mFlags.isSpecialCentralMorale) {
              moraleMode = 1
            }
          } else if (
            !(base.hasGladiiaInControl && mFlags.isAbyssal) &&
            !(base.hasChongyueInControl && mFlags.isSui) &&
            !(type === 'contact' && id === 'char_473_mberry') &&
            !(type === 'meeting' && base.receptionHasMeetSpdCostChar) &&
            (mFlags.moraleRoomMask & roomMoraleBit) === 0
          ) {
            moraleMode = 1
          }
        }
      }

      const controlReusable = canReuseControlBaselineForCandidate(base.control, contextCfg, type, id)

      // Pure read-only fast path: zero config mutation, zero projection/morale work.
      if (
        controlReusable &&
        !needRecycle &&
        (moraleMode === 0 || (moraleMode === 1 && base.neutralConsumption !== undefined))
      ) {
        if (0 < worst) worst = 0
        if (moraleMode === 1) sumConsumption += base.neutralConsumption! - base.consumption
        continue
      }

      const prevPower = ctx.targetRoom?.powerStaffed ?? false
      insertOperator(contextCfg, type, ctx.targetRoom, position, ctx.insertionIndex, id)
      let outVal: number
      let powVal: number
      let consVal: number
      let recVal = 0

      if (!controlReusable && type !== 'power' && moraleMode === 2) {
        const value = quality(contextCfg, needRecycle)
        outVal = value.output
        powVal = value.power
        consVal = value.consumption
        if (needRecycle) recVal = value.recycle!
      } else {
        if (controlReusable) {
          outVal = base.output
          powVal = base.power
        } else {
          const score = projectControlScoreIncremental(base.control, contextCfg, type, ctx.targetRoom, id)
          outVal = score.output
          powVal = score.power
        }
        if (moraleMode === 0) {
          consVal = base.consumption
        } else if (moraleMode === 1) {
          if (base.neutralConsumption === undefined) {
            base.neutralConsumption = sumMoraleRates(contextCfg)
          }
          consVal = base.neutralConsumption
        } else {
          consVal = sumMoraleRates(contextCfg)
        }
        if (needRecycle) recVal = evaluateRecycleEfficiency(contextCfg).efficiencyPercent
      }

      removeOperator(contextCfg, type, ctx.targetRoom, position, ctx.insertionIndex, prevPower)

      const dOutput = outVal - base.output
      if (dOutput < worst) worst = dOutput
      sumOutput += dOutput
      sumPower += powVal - base.power
      sumConsumption += consVal - base.consumption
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
