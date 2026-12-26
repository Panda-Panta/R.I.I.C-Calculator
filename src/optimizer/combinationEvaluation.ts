import type { OperatorInventory } from '../domain/operatorInventory'
import { inventoryOperatorRecords } from '../domain/operatorContext'
import { OPERATOR_MAP, type OperatorRecord } from '../domain/operators'
import { resolveOperatorCharId as resolveId } from '../domain/operatorIdentifiers'
import { matchesRiicIdentity } from '../domain/riicIdentity'
import { hasRiicTag } from '../domain/riicTags'
import type { ProductionWeights } from '../domain/productionWeights'
import type { AppConfig, OutputRoom } from '../domain/types'
import { buildRiicGlobalContext, type RiicGlobalContext } from '../engine/globalContext'
import { evaluateOperators } from '../engine/operatorRules'
import { MOWER_OUTPUT_ROOM_IDS, type MowerFacility, type MowerFacilityType, type MowerRoomId, type RosterWorkspace } from '../domain/roster'
import { isOrdinaryReplacementCandidate } from '../scheduler/scheduleAdapter'
import { projectRosterConfig } from './rosterProjection'
import {
  priceEvaluatedRoom,
  projectControlOutput,
  projectControlOutputFast,
  projectControlOutputInternal,
  scoreControlDailyFast,
  type ControlDailyValue,
  type InternalProjectionResult,
} from './controlImpact'
import { productionRoomId, singletonChangesGlobalContext } from './productionSingletons'
import { cachedInventoryOperatorRecords } from './staffingQuality'
import { applyCombinationVariant, facilityCapacity, shiftSnapshot, type CombinationPool, type CombinationValue, type CombinationVariant } from './combinationModel'
import { enumerateCombinationVariants } from './combinationEnumeration'
import { ATOMIC_UNITS } from './riicAtomicUnits'

const PREFERRED_UNIT_PREFS = new Map<string, { priority: number; preferredOptionalIds: Set<string> }>()
for (let i = 0; i < ATOMIC_UNITS.length; i++) {
  const unit = ATOMIC_UNITS[i]!
  if ((unit.allocationPriority ?? 0) > 0) {
    const prefIds = new Set<string>()
    const members = unit.preferredNonCoreMembers
    if (members !== undefined) {
      for (let j = 0; j < members.length; j++) prefIds.add(resolveId(members[j]!))
    }
    PREFERRED_UNIT_PREFS.set(unit.id, { priority: unit.allocationPriority!, preferredOptionalIds: prefIds })
  }
}

function variantPreferenceScore(variant: CombinationVariant): number {
  const pref = PREFERRED_UNIT_PREFS.get(variant.definitionId)
  if (pref === undefined) return 0
  let optionalCount = 0
  const opts = variant.optionalOperatorIds
  const prefIds = pref.preferredOptionalIds
  if (prefIds.size > 0 && opts.length > 0) {
    for (const id of prefIds) {
      if (opts.includes(id)) optionalCount++
    }
  }
  return pref.priority * 1024 + optionalCount
}

const DORMITORY_ROOM_INDEX: Partial<Record<MowerRoomId, number>> = {
  dormitory_1: 0, dormitory_2: 1, dormitory_3: 2, dormitory_4: 3,
}

const NO_DETAILS = { includeDetails: false } as const
const EMPTY_STRING_ARR: readonly string[] = []
const ID_COLLATOR = new Intl.Collator()

// Build an exact ASCII primary collation rank table from ID_COLLATOR at module load.
// Every character in variant.id (lowercase a-z, 0-9, and ASCII punctuation) has a unique primary weight.
const ASCII_PRIMARY_RANK = new Int8Array(128)
const COLLATOR_ASCII_TABLE_SAFE = (() => {
  const sample = '0123456789abcdefghijklmnopqrstuvwxyz._:=|/-'
  const sorted = [...sample].sort((a, b) => ID_COLLATOR.compare(a, b))
  for (let i = 1; i < sorted.length; i++) {
    if (!(ID_COLLATOR.compare(sorted[i - 1]!, sorted[i]!) < 0)) return false
  }
  if (
    !(ID_COLLATOR.compare('ch', 'd') < 0) ||
    !(ID_COLLATOR.compare('ll', 'm') < 0) ||
    !(ID_COLLATOR.compare('ij', 'j') < 0)
  ) {
    return false
  }
  for (let i = 0; i < sorted.length; i++) {
    ASCII_PRIMARY_RANK[sorted[i]!.charCodeAt(0)] = i + 1
  }
  return true
})()

function compareVariantIds(a: string, b: string): number {
  if (a === b) return 0
  const aLen = a.length
  const bLen = b.length
  const minLen = aLen < bLen ? aLen : bLen
  let i = 0
  while (i < minLen && a.charCodeAt(i) === b.charCodeAt(i)) i++
  if (i === minLen) return aLen - bLen
  if (COLLATOR_ASCII_TABLE_SAFE) {
    const ca = a.charCodeAt(i)
    const cb = b.charCodeAt(i)
    if (ca < 128 && cb < 128) {
      const ra = ASCII_PRIMARY_RANK[ca]!
      const rb = ASCII_PRIMARY_RANK[cb]!
      if (ra > 0 && rb > 0) return ra - rb
    }
  }
  return ID_COLLATOR.compare(a, b)
}

const GK_RHINE = 1 << 0
const GK_BLACKSTEEL = 1 << 1
const GK_SEES = 1 << 2
const GK_DURIN = 1 << 3
const GK_BUBBLE_HUNTER = 1 << 4
const GK_LATERANO = 1 << 5
const GK_SUI = 1 << 6
const GK_ELITE = 1 << 7
const GK_ABYSSAL = 1 << 8
const GK_WORK_PLATFORM = 1 << 9
const GK_ULPIANUS = 1 << 10
const GK_VIGIL = 1 << 11
const GK_INES = 1 << 12
const GK_W = 1 << 13
const GK_GUMMY = 1 << 14
const GK_MAKOTO = 1 << 15
const GK_LOGOS = 1 << 16
const GK_SPECIAL_FAC = 1 << 17

const WORK_PLATFORM_IDS = new Set([
  'char_285_medic2',
  'char_286_cast3',
  'char_376_therex',
  'char_4000_jnight',
  'char_4093_frston',
  'char_4136_phonor',
  'char_4188_confes',
  'char_4227_gallus',
])

const SPECIAL_GLOBAL_IDS = new Set([
  'char_391_rosmon',
  'char_4046_ebnhlz',
  'char_4055_bgsnow',
  'char_478_kirara',
  'char_455_nothin',
  'char_1027_greyy2',
  'char_285_medic2',
  'char_4000_jnight',
  'char_436_whispr',
  'char_4109_baslin',
  'char_473_mberry',
  'char_338_iris',
  'char_4047_pianst',
  'char_245_cello',
  'char_4143_sensi',
])

const globalKeyFlagsCache = new WeakMap<OperatorRecord, number>()

function getGlobalKeyFlags(op: OperatorRecord): number {
  let cached = globalKeyFlagsCache.get(op)
  if (cached !== undefined) return cached
  let f = 0
  const id = op.charId
  const name = op.name
  if (matchesRiicIdentity(op, 'groupId', 'rhine')) f |= GK_RHINE
  if (matchesRiicIdentity(op, 'groupId', 'blacksteel')) f |= GK_BLACKSTEEL
  if (hasRiicTag(op, 'sees')) f |= GK_SEES
  if (hasRiicTag(op, 'durin')) f |= GK_DURIN
  if (hasRiicTag(op, 'bubbleHunter')) f |= GK_BUBBLE_HUNTER
  if (matchesRiicIdentity(op, 'nationId', 'laterano')) f |= GK_LATERANO
  if (matchesRiicIdentity(op, 'groupId', 'sui')) f |= GK_SUI
  if (matchesRiicIdentity(op, 'groupId', 'elite')) f |= GK_ELITE
  if (matchesRiicIdentity(op, 'groupId', 'abyssal')) f |= GK_ABYSSAL
  if (WORK_PLATFORM_IDS.has(id) || hasRiicTag(op, 'workPlatform')) f |= GK_WORK_PLATFORM
  if (name === '乌尔比安') f |= GK_ULPIANUS
  else if (name === '伺夜') f |= GK_VIGIL
  else if (name === '伊内丝') f |= GK_INES
  else if (name === 'W') f |= GK_W
  else if (name === '古米') f |= GK_GUMMY
  else if (name === '结城理') f |= GK_MAKOTO
  else if (id === 'char_4121_logos' || name === '逻各斯') f |= GK_LOGOS
  if (SPECIAL_GLOBAL_IDS.has(id)) f |= GK_SPECIAL_FAC
  globalKeyFlagsCache.set(op, f)
  return f
}

interface CachedRoomEval {
  daily: ControlDailyValue
  bonus: number
}

interface CachedGlobalContext {
  id: number
  context: RiicGlobalContext
  emptyDailies: (ControlDailyValue | undefined)[]
  roomCaches: (Map<string, CachedRoomEval> | undefined)[]
}

interface BaseEvalContext {
  base: RosterWorkspace
  config: AppConfig
  preparedWeights: ProductionWeights
  roomIdxByMowerId: Map<MowerRoomId, number>
  facList: MowerFacility[]
  facCap: number[]
  facType: MowerFacilityType[]
  facLevel: number[]
  facOutputIdx: number[]
  facDormIndex: number[]
  facIsProd: boolean[]
  facSlotResolvedIds: string[][]
  facSlotIsCurrent: boolean[][]
  facSlotIsOperator: boolean[][]
  outputRoomByMowerIdx: (OutputRoom | undefined)[]
  roomShapePrefix: string[]
  mainPositionsByOp: Map<string, number[]>
  backupOperators: Set<string>
  baseRoomsDaily: ControlDailyValue[]
  baseRoomsDiagnostics: (readonly string[])[]
  baseContext: RiicGlobalContext
  baseContextEntry: CachedGlobalContext
  basePresent: Set<string>
  baseActive: Set<string>
  baseMorale: Map<string, number>
  baseZeroMoraleSet: Set<string> | null
  baseControlIds: readonly string[]
  baseControlHasSakiko: boolean
  baseNoMoraleOverrides: boolean
  baseIsEmpty: boolean
  baseUnknownPresentDiags: string[]
  globalContextCache: Map<string, CachedGlobalContext>
  nextContextId: number
  scratchOutputIds: string[][]
}

function createCachedGlobalContext(id: number, context: RiicGlobalContext, roomCount: number): CachedGlobalContext {
  return {
    id,
    context,
    emptyDailies: new Array<ControlDailyValue | undefined>(roomCount),
    roomCaches: new Array<Map<string, CachedRoomEval> | undefined>(roomCount),
  }
}

function buildBaseEvalContext(base: RosterWorkspace, config: AppConfig, baseProj: InternalProjectionResult): BaseEvalContext {
  const outputRoomIdxById = new Map<string, number>()
  const roomCount = config.rooms.length
  const roomShapePrefix: string[] = new Array(roomCount)
  const scratchOutputIds: string[][] = new Array(roomCount)
  for (let i = 0; i < roomCount; i++) {
    const r = config.rooms[i]!
    outputRoomIdxById.set(r.id, i)
    roomShapePrefix[i] = `${r.type[0]}${r.level}${r.product[0]}${r.strategy[0]}${r.quality[0]}${r.specialOrder}${r.skillBonus}`
    scratchOutputIds[i] = []
  }

  const outputIdxByMowerId = new Map<MowerRoomId, number>()
  for (let i = 0; i < MOWER_OUTPUT_ROOM_IDS.length; i++) {
    const mowerId = MOWER_OUTPUT_ROOM_IDS[i]!
    const idx = outputRoomIdxById.get(productionRoomId(mowerId))
    if (idx !== undefined) outputIdxByMowerId.set(mowerId, idx)
  }

  const facilities = base.mainPlan.facilities
  const roomIdxByMowerId = new Map<MowerRoomId, number>()
  const facList: MowerFacility[] = []
  const facCap: number[] = []
  const facType: MowerFacilityType[] = []
  const facLevel: number[] = []
  const facOutputIdx: number[] = []
  const facDormIndex: number[] = []
  const facIsProd: boolean[] = []
  const facSlotResolvedIds: string[][] = []
  const facSlotIsCurrent: boolean[][] = []
  const facSlotIsOperator: boolean[][] = []
  const outputRoomByMowerIdx: (OutputRoom | undefined)[] = []
  const mainPositionsByOp = new Map<string, number[]>()
  const backupOperators = new Set<string>()

  let rIdx = 0
  for (const roomKey in facilities) {
    const roomId = roomKey as MowerRoomId
    const room = facilities[roomId]
    roomIdxByMowerId.set(roomId, rIdx)
    facList.push(room)
    facCap.push(facilityCapacity(room.type, room.level))
    facType.push(room.type)
    facLevel.push(room.level)
    const outIdx = outputIdxByMowerId.get(roomId) ?? -1
    facOutputIdx.push(outIdx)
    outputRoomByMowerIdx.push(outIdx >= 0 ? config.rooms[outIdx] : undefined)
    facDormIndex.push(DORMITORY_ROOM_INDEX[roomId] ?? -1)
    facIsProd.push(room.type === 'manufacture' || room.type === 'trading')

    const slots = room.slots
    const isDorm = room.type === 'dormitory'
    const slotIds: string[] = new Array(slots.length)
    const slotCurrent: boolean[] = new Array(slots.length)
    const slotOp: boolean[] = new Array(slots.length)
    for (let index = 0; index < slots.length; index++) {
      const slot = slots[index]!
      const kind = slot.occupant.kind
      slotCurrent[index] = kind === 'current'
      if (kind === 'operator') {
        const opId = resolveId(slot.occupant.operatorId)
        slotOp[index] = true
        slotIds[index] = opId.trim()
        let list = mainPositionsByOp.get(opId)
        if (!list) { list = []; mainPositionsByOp.set(opId, list) }
        list.push((rIdx << 4) | index)
      } else {
        slotOp[index] = false
        slotIds[index] = ''
      }
      if (!isDorm && slot.replacements.length > 0) {
        for (let r = 0; r < slot.replacements.length; r++) {
          const ref = slot.replacements[r]!
          if (isOrdinaryReplacementCandidate(ref, room.type)) backupOperators.add(resolveId(ref))
        }
      }
    }
    facSlotResolvedIds.push(slotIds)
    facSlotIsCurrent.push(slotCurrent)
    facSlotIsOperator.push(slotOp)
    rIdx++
  }

  const projRooms = baseProj.projection.rooms
  const baseRoomsDaily: ControlDailyValue[] = new Array(projRooms.length)
  const baseRoomsDiagnostics: (readonly string[])[] = new Array(projRooms.length)
  for (let i = 0; i < projRooms.length; i++) {
    const pr = projRooms[i]!
    baseRoomsDaily[i] = pr.daily
    baseRoomsDiagnostics[i] = pr.diagnostics
  }
  const baseControlIds = [...config.controlOperatorIds]
  const baseControlHasSakiko = baseControlIds.includes('char_4182_oblvns')
  let baseNoMoraleOverrides = config.zeroMoraleOperatorIds.length === 0
  if (baseNoMoraleOverrides) {
    for (const _ in config.operatorMorale) { baseNoMoraleOverrides = false; break }
  }
  let baseIsEmpty = baseControlIds.length === 0 && config.dormitoryOccupantCount === 0
  if (baseIsEmpty) {
    for (let i = 0; i < roomCount; i++) {
      if (config.rooms[i]!.operatorIds.length > 0) { baseIsEmpty = false; break }
    }
  }
  if (baseIsEmpty) {
    const fo = config.facilityOperatorIds
    if (
      fo.office.length > 0 ||
      fo.reception.length > 0 ||
      fo.workshop.length > 0 ||
      fo.training.length > 0 ||
      (fo.recycle !== undefined && fo.recycle.length > 0)
    ) {
      baseIsEmpty = false
    }
  }
  const baseUnknownPresentDiags: string[] = []
  for (const id of baseProj.present) {
    if (!OPERATOR_MAP.has(id)) baseUnknownPresentDiags.push(`未知在场干员：${id}`)
  }
  const baseContextEntry = createCachedGlobalContext(0, baseProj.context, roomCount)
  const globalContextCache = new Map<string, CachedGlobalContext>()
  const baseEvalCtx: BaseEvalContext = {
    base,
    config,
    preparedWeights: baseProj.preparedWeights,
    roomIdxByMowerId,
    facList,
    facCap,
    facType,
    facLevel,
    facOutputIdx,
    facDormIndex,
    facIsProd,
    facSlotResolvedIds,
    facSlotIsCurrent,
    facSlotIsOperator,
    outputRoomByMowerIdx,
    roomShapePrefix,
    mainPositionsByOp,
    backupOperators,
    baseRoomsDaily,
    baseRoomsDiagnostics,
    baseContext: baseProj.context,
    baseContextEntry,
    basePresent: baseProj.present,
    baseActive: baseProj.active,
    baseMorale: baseProj.morale,
    baseZeroMoraleSet: baseProj.zeroMoraleSet,
    baseControlIds,
    baseControlHasSakiko,
    baseNoMoraleOverrides,
    baseIsEmpty,
    baseUnknownPresentDiags,
    globalContextCache,
    nextContextId: 1,
    scratchOutputIds,
  }
  if (baseNoMoraleOverrides && config.operatorRecords !== undefined) {
    globalContextCache.set(buildMinimalContextKey(config, config.operatorRecords), baseContextEntry)
  }
  return baseEvalCtx
}

// Synchronous scratch buffers for evaluateMainFast (avoid per-variant Set/Map/string allocations).
const sMemberIds: string[] = []
const sPosCodes: number[] = []
const sChangedRoomIdxs: number[] = []
const sChangedSlotIdxs: number[] = []
const sChangedOpIds: string[] = []
const sAddedIds: string[] = []
const sAddedPrevActive: boolean[] = []
const sAddedPrevMorale: (number | undefined)[] = []

// Scratch undo buffers (0=output, 1=central, 2=dorm, 3=reception, 4=workshop, 5=office, 6=training, 7=recycle)
const sUndoKind: number[] = []
const sUndoRoom: (OutputRoom | undefined)[] = []
const sUndoOutIdx: number[] = []
const sUndoDormIdx: number[] = []
const sUndoPrevIds: (string[] | undefined)[] = []
const sUndoPrevCount: number[] = []
const sUndoPrevPower: boolean[] = []

const sDailyScratch: ControlDailyValue = { exp: 0, goldValue: 0, orderFaceValue: 0, score: 0 }

function joinSorted(ids: readonly string[]): string {
  const len = ids.length
  if (len === 0) return ''
  if (len === 1) return ids[0]!
  if (len === 2) return ids[0]! <= ids[1]! ? `${ids[0]!},${ids[1]!}` : `${ids[1]!},${ids[0]!}`
  return [...ids].sort().join(',')
}

function buildCanonicalContextKey(ctx: BaseEvalContext, config: AppConfig): string {
  const rooms = config.rooms
  const prefixes = ctx.roomShapePrefix
  const nonEmptyRooms: string[] = []
  for (let i = 0; i < rooms.length; i++) {
    const ids = rooms[i]!.operatorIds
    if (ids.length > 0) {
      nonEmptyRooms.push(`${prefixes[i]!}:${ids.join(',')}`)
    }
  }
  if (nonEmptyRooms.length > 1) nonEmptyRooms.sort()

  const dorms = config.facilityOperatorIds.dormitories
  const dormAll: string[] = []
  for (let i = 0; i < dorms.length; i++) {
    const d = dorms[i]!
    for (let j = 0; j < d.length; j++) dormAll.push(d[j]!)
  }
  if (dormAll.length > 1) dormAll.sort()

  const fo = config.facilityOperatorIds
  const rec = fo.recycle
  return `${config.controlOperatorIds.join(',')}|${config.dormitoryOccupantCount}:${dormAll.join(',')}|${joinSorted(fo.office)}|${joinSorted(fo.reception)}|${joinSorted(fo.workshop)}|${joinSorted(fo.training)}|${rec ? joinSorted(rec) : ''}|${nonEmptyRooms.join(';')}`
}

function buildMinimalContextKey(
  config: AppConfig,
  records: Readonly<Record<string, OperatorRecord>>,
): string {
  const controlIds = config.controlOperatorIds
  let hasGlady = false
  let suiRooms = 0
  let eliteRooms = 0
  let suiWorkOps = 0
  let rhineCount = 0
  let blacksteelCount = 0
  let seesCount = 0
  let durinCount = 0
  let lateranoPowerCount = 0
  let powerRobotsCount = 0
  let manuAbyssalCount = 0
  let flagsBits = 0
  let extraKey = ''

  if (controlIds.length > 0) {
    let cSui = false
    let cElite = false
    for (let i = 0; i < controlIds.length; i++) {
      const id = controlIds[i]!
      if (id === 'char_474_glady') hasGlady = true
      const op = records[id] ?? OPERATOR_MAP.get(id)
      if (op === undefined) { extraKey += `,u:${id}`; continue }
      const fl = getGlobalKeyFlags(op)
      if (fl & GK_SUI) { cSui = true; suiWorkOps++ }
      if (fl & GK_ELITE) cElite = true
      if (fl & GK_RHINE) rhineCount++
      if (fl & GK_BLACKSTEEL) blacksteelCount++
      if (fl & GK_SEES) seesCount++
      if (fl & GK_DURIN) durinCount++
      if (fl & GK_ULPIANUS) flagsBits |= 1 << 0
      if (fl & GK_VIGIL) flagsBits |= 1 << 1
      if (fl & GK_INES) flagsBits |= 1 << 2
      if (fl & GK_W) flagsBits |= 1 << 3
    }
    if (cSui) suiRooms++
    if (cElite) eliteRooms++
  }

  let greyy2RoomIdx = -1
  let powerRobotRoomMask = 0

  const rooms = config.rooms
  for (let i = 0; i < rooms.length; i++) {
    const room = rooms[i]!
    const ids = room.operatorIds
    const len = ids.length
    if (len === 0) continue
    let rSui = false
    let rElite = false
    const rt = room.type
    for (let j = 0; j < len; j++) {
      const id = ids[j]!
      const op = records[id] ?? OPERATOR_MAP.get(id)
      if (op === undefined) { extraKey += `,r${i}:${id}`; continue }
      const fl = getGlobalKeyFlags(op)
      if (fl & GK_SUI) { rSui = true; suiWorkOps++ }
      if (fl & GK_ELITE) rElite = true
      if (fl & GK_RHINE) {
        rhineCount++
        if (rt === 'power') extraKey += `,pr:${id}`
      }
      if (fl & GK_BLACKSTEEL) blacksteelCount++
      if (fl & GK_SEES) seesCount++
      if (fl & GK_DURIN) durinCount++
      if (fl & GK_ULPIANUS) flagsBits |= 1 << 0
      if (fl & GK_VIGIL) flagsBits |= 1 << 1
      if (fl & GK_INES) flagsBits |= 1 << 2
      if (fl & GK_W) flagsBits |= 1 << 3

      if (rt === 'manufacture') {
        if (hasGlady && (fl & GK_ABYSSAL)) manuAbyssalCount++
        if (fl & GK_MAKOTO) flagsBits |= 1 << 5
        if (id === 'char_391_rosmon') flagsBits |= 1 << 7
      } else if (rt === 'trading') {
        if (fl & GK_GUMMY) flagsBits |= 1 << 4
        if (fl & GK_BUBBLE_HUNTER) extraKey += `,tb:${id}`
        if (id === 'char_4046_ebnhlz') flagsBits |= 1 << 8
        else if (id === 'char_4055_bgsnow') flagsBits |= 1 << 9
        else if (id === 'char_478_kirara') flagsBits |= 1 << 10
        else if (id === 'char_455_nothin') flagsBits |= 1 << 11
      } else {
        if (fl & GK_LATERANO) lateranoPowerCount++
        if (fl & GK_WORK_PLATFORM) {
          powerRobotsCount++
          powerRobotRoomMask |= 1 << i
        }
        if (id === 'char_1027_greyy2') { flagsBits |= 1 << 12; greyy2RoomIdx = i }
        else if (id === 'char_285_medic2') flagsBits |= 1 << 14
        else if (id === 'char_4000_jnight') flagsBits |= 1 << 15
      }
    }
    if (rSui) suiRooms++
    if (rElite) eliteRooms++
  }
  if (greyy2RoomIdx >= 0 && (powerRobotRoomMask & ~(1 << greyy2RoomIdx)) !== 0) {
    flagsBits |= 1 << 13
  }

  const fo = config.facilityOperatorIds
  const dorms = fo.dormitories
  for (let d = 0; d < dorms.length; d++) {
    const ids = dorms[d]!
    const len = ids.length
    if (len === 0) continue
    let dSui = false
    let dElite = false
    for (let j = 0; j < len; j++) {
      const id = ids[j]!
      const op = records[id] ?? OPERATOR_MAP.get(id)
      if (op === undefined) { extraKey += `,d${d}:${id}`; continue }
      const fl = getGlobalKeyFlags(op)
      if (fl & GK_SUI) dSui = true
      if (fl & GK_ELITE) dElite = true
      if (fl & GK_RHINE) rhineCount++
      if (fl & GK_BLACKSTEEL) blacksteelCount++
      if (fl & GK_SEES) seesCount++
      if (fl & GK_DURIN) durinCount++
      if (fl & GK_ULPIANUS) flagsBits |= 1 << 0
      if (fl & GK_VIGIL) flagsBits |= 1 << 1
      if (fl & GK_SPECIAL_FAC) {
        if (id === 'char_245_cello') extraKey += `,d${d}:c:${len}`
        else if (id === 'char_338_iris' || id === 'char_4047_pianst' || id === 'char_4143_sensi') {
          extraKey += `,d${d}:${id}`
        }
      }
    }
    if (dSui) suiRooms++
    if (dElite) eliteRooms++
  }

  const visitAux = (kind: 0 | 1 | 2 | 3 | 4, ids: readonly string[] | undefined) => {
    if (ids === undefined || ids.length === 0) return
    let aSui = false
    let aElite = false
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!
      const op = records[id] ?? OPERATOR_MAP.get(id)
      if (op === undefined) { extraKey += `,a${kind}:${id}`; continue }
      const fl = getGlobalKeyFlags(op)
      if (fl & GK_SUI) { aSui = true; suiWorkOps++ }
      if (fl & GK_ELITE) aElite = true
      if (fl & GK_RHINE) rhineCount++
      if (fl & GK_BLACKSTEEL) blacksteelCount++
      if (fl & GK_SEES) seesCount++
      if (fl & GK_DURIN) durinCount++
      if (fl & GK_ULPIANUS) flagsBits |= 1 << 0
      if (fl & GK_VIGIL) flagsBits |= 1 << 1
      if (fl & GK_INES) flagsBits |= 1 << 2
      if (fl & GK_W) flagsBits |= 1 << 3
      if (kind === 0) {
        if (id === 'char_436_whispr') flagsBits |= 1 << 16
        else if (id === 'char_4109_baslin') flagsBits |= 1 << 17
        else if (id === 'char_473_mberry') flagsBits |= 1 << 18
      } else if (kind === 3 && (fl & GK_LOGOS)) {
        flagsBits |= 1 << 6
      }
    }
    if (aSui) suiRooms++
    if (aElite) eliteRooms++
  }
  visitAux(0, fo.office)
  visitAux(1, fo.reception)
  visitAux(2, fo.workshop)
  visitAux(3, fo.training)
  if (config.facilities.recycle) visitAux(4, fo.recycle)

  // Pack bounded small counts into two integers for minimal string work.
  const cRhine = rhineCount > 6 ? 6 : rhineCount
  const cBs = blacksteelCount > 3 ? 3 : blacksteelCount
  const cSees = seesCount > 4 ? 4 : seesCount
  const cDurin = durinCount > 4 ? 4 : durinCount
  const cSuiOps = suiWorkOps > 5 ? 5 : suiWorkOps
  const cLat = lateranoPowerCount > 2 ? 2 : lateranoPowerCount
  const packed1 =
    cRhine |
    (cBs << 3) |
    (cSees << 5) |
    (cDurin << 8) |
    (cSuiOps << 11) |
    (cLat << 14) |
    (powerRobotsCount << 16) |
    (manuAbyssalCount << 20)
  const packed2 = suiRooms | (eliteRooms << 4) | (config.dormitoryOccupantCount << 8)
  const ctrlStr = controlIds.length === 0 ? '' : controlIds.join(',')

  return `${ctrlStr}|${flagsBits}|${packed1}|${packed2}${extraKey}`
}

function buildMinimalContextKeyEmptyBase(
  config: AppConfig,
  records: Readonly<Record<string, OperatorRecord>>,
  undoLen: number,
): string {
  const controlIds = config.controlOperatorIds
  let hasGlady = false
  let suiRooms = 0
  let eliteRooms = 0
  let suiWorkOps = 0
  let rhineCount = 0
  let blacksteelCount = 0
  let seesCount = 0
  let durinCount = 0
  let lateranoPowerCount = 0
  let powerRobotsCount = 0
  let manuAbyssalCount = 0
  let flagsBits = 0

  if (controlIds.length > 0) {
    let cSui = false
    let cElite = false
    for (let i = 0; i < controlIds.length; i++) {
      const id = controlIds[i]!
      if (id === 'char_474_glady') hasGlady = true
      const op = records[id] ?? OPERATOR_MAP.get(id)
      if (op === undefined) return buildMinimalContextKey(config, records)
      const fl = getGlobalKeyFlags(op)
      if (fl & GK_SUI) { cSui = true; suiWorkOps++ }
      if (fl & GK_ELITE) cElite = true
      if (fl & GK_RHINE) rhineCount++
      if (fl & GK_BLACKSTEEL) blacksteelCount++
      if (fl & GK_SEES) seesCount++
      if (fl & GK_DURIN) durinCount++
      if (fl & GK_ULPIANUS) flagsBits |= 1 << 0
      if (fl & GK_VIGIL) flagsBits |= 1 << 1
      if (fl & GK_INES) flagsBits |= 1 << 2
      if (fl & GK_W) flagsBits |= 1 << 3
    }
    if (cSui) suiRooms++
    if (cElite) eliteRooms++
  }

  let greyy2RoomIdx = -1
  let powerRobotRoomMask = 0
  const fo = config.facilityOperatorIds

  for (let u = 0; u < undoLen; u++) {
    const kind = sUndoKind[u]!
    if (kind === 1) continue
    if (kind === 0) {
      const room = sUndoRoom[u]!
      const outIdx = sUndoOutIdx[u]!
      const ids = room.operatorIds
      const len = ids.length
      if (len === 0) continue
      let rSui = false
      let rElite = false
      const rt = room.type
      for (let j = 0; j < len; j++) {
        const id = ids[j]!
        const op = records[id] ?? OPERATOR_MAP.get(id)
        if (op === undefined) return buildMinimalContextKey(config, records)
        const fl = getGlobalKeyFlags(op)
        if (fl & GK_SUI) { rSui = true; suiWorkOps++ }
        if (fl & GK_ELITE) rElite = true
        if (fl & GK_RHINE) {
          if (rt === 'power') return buildMinimalContextKey(config, records)
          rhineCount++
        }
        if (fl & GK_BLACKSTEEL) blacksteelCount++
        if (fl & GK_SEES) seesCount++
        if (fl & GK_DURIN) durinCount++
        if (fl & GK_ULPIANUS) flagsBits |= 1 << 0
        if (fl & GK_VIGIL) flagsBits |= 1 << 1
        if (fl & GK_INES) flagsBits |= 1 << 2
        if (fl & GK_W) flagsBits |= 1 << 3
        if (rt === 'manufacture') {
          if (hasGlady && (fl & GK_ABYSSAL)) manuAbyssalCount++
          if (fl & GK_MAKOTO) flagsBits |= 1 << 5
          if (id === 'char_391_rosmon') flagsBits |= 1 << 7
        } else if (rt === 'trading') {
          if (fl & GK_GUMMY) flagsBits |= 1 << 4
          if (fl & GK_BUBBLE_HUNTER) return buildMinimalContextKey(config, records)
          if (id === 'char_4046_ebnhlz') flagsBits |= 1 << 8
          else if (id === 'char_4055_bgsnow') flagsBits |= 1 << 9
          else if (id === 'char_478_kirara') flagsBits |= 1 << 10
          else if (id === 'char_455_nothin') flagsBits |= 1 << 11
        } else {
          if (fl & GK_LATERANO) lateranoPowerCount++
          if (fl & GK_WORK_PLATFORM) {
            powerRobotsCount++
            powerRobotRoomMask |= 1 << outIdx
          }
          if (id === 'char_1027_greyy2') { flagsBits |= 1 << 12; greyy2RoomIdx = outIdx }
          else if (id === 'char_285_medic2') flagsBits |= 1 << 14
          else if (id === 'char_4000_jnight') flagsBits |= 1 << 15
        }
      }
      if (rSui) suiRooms++
      if (rElite) eliteRooms++
    } else if (kind === 2) {
      const ids = fo.dormitories[sUndoDormIdx[u]!]!
      const len = ids.length
      if (len === 0) continue
      let dSui = false
      let dElite = false
      for (let j = 0; j < len; j++) {
        const id = ids[j]!
        const op = records[id] ?? OPERATOR_MAP.get(id)
        if (op === undefined) return buildMinimalContextKey(config, records)
        const fl = getGlobalKeyFlags(op)
        if (fl & GK_SPECIAL_FAC) {
          if (id === 'char_245_cello' || id === 'char_338_iris' || id === 'char_4047_pianst' || id === 'char_4143_sensi') {
            return buildMinimalContextKey(config, records)
          }
        }
        if (fl & GK_SUI) dSui = true
        if (fl & GK_ELITE) dElite = true
        if (fl & GK_RHINE) rhineCount++
        if (fl & GK_BLACKSTEEL) blacksteelCount++
        if (fl & GK_SEES) seesCount++
        if (fl & GK_DURIN) durinCount++
        if (fl & GK_ULPIANUS) flagsBits |= 1 << 0
        if (fl & GK_VIGIL) flagsBits |= 1 << 1
      }
      if (dSui) suiRooms++
      if (dElite) eliteRooms++
    } else {
      const ids = kind === 3 ? fo.reception : kind === 4 ? fo.workshop : kind === 5 ? fo.office : kind === 6 ? fo.training : fo.recycle
      if (ids === undefined || ids.length === 0) continue
      let aSui = false
      let aElite = false
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i]!
        const op = records[id] ?? OPERATOR_MAP.get(id)
        if (op === undefined) return buildMinimalContextKey(config, records)
        const fl = getGlobalKeyFlags(op)
        if (fl & GK_SUI) { aSui = true; suiWorkOps++ }
        if (fl & GK_ELITE) aElite = true
        if (fl & GK_RHINE) rhineCount++
        if (fl & GK_BLACKSTEEL) blacksteelCount++
        if (fl & GK_SEES) seesCount++
        if (fl & GK_DURIN) durinCount++
        if (fl & GK_ULPIANUS) flagsBits |= 1 << 0
        if (fl & GK_VIGIL) flagsBits |= 1 << 1
        if (fl & GK_INES) flagsBits |= 1 << 2
        if (fl & GK_W) flagsBits |= 1 << 3
        if (kind === 5) {
          if (id === 'char_436_whispr') flagsBits |= 1 << 16
          else if (id === 'char_4109_baslin') flagsBits |= 1 << 17
          else if (id === 'char_473_mberry') flagsBits |= 1 << 18
        } else if (kind === 6 && (fl & GK_LOGOS)) {
          flagsBits |= 1 << 6
        }
      }
      if (aSui) suiRooms++
      if (aElite) eliteRooms++
    }
  }

  if (greyy2RoomIdx >= 0 && (powerRobotRoomMask & ~(1 << greyy2RoomIdx)) !== 0) {
    flagsBits |= 1 << 13
  }

  const cRhine = rhineCount > 6 ? 6 : rhineCount
  const cBs = blacksteelCount > 3 ? 3 : blacksteelCount
  const cSees = seesCount > 4 ? 4 : seesCount
  const cDurin = durinCount > 4 ? 4 : durinCount
  const cSuiOps = suiWorkOps > 5 ? 5 : suiWorkOps
  const cLat = lateranoPowerCount > 2 ? 2 : lateranoPowerCount
  const packed1 =
    cRhine |
    (cBs << 3) |
    (cSees << 5) |
    (cDurin << 8) |
    (cSuiOps << 11) |
    (cLat << 14) |
    (powerRobotsCount << 16) |
    (manuAbyssalCount << 20)
  const packed2 = suiRooms | (eliteRooms << 4) | (config.dormitoryOccupantCount << 8)
  const ctrlStr = controlIds.length === 0 ? '' : controlIds.join(',')

  return `${ctrlStr}|${flagsBits}|${packed1}|${packed2}`
}

function evaluateMainFast(
  ctx: BaseEvalContext,
  variant: CombinationVariant,
  baselineDailyScore: number | undefined,
  records: ReturnType<typeof inventoryOperatorRecords>,
): CombinationValue {
  const result: CombinationValue = { variant, status: 'infeasible', perCapita: null, totalGain: null, productionCount: 0, supportCount: 0, diagnostics: [] }
  const placements = variant.placements
  const pLen = placements.length
  const roomIdxByMowerId = ctx.roomIdxByMowerId
  const facCap = ctx.facCap
  const facSlotIsCurrent = ctx.facSlotIsCurrent
  const facSlotIsOperator = ctx.facSlotIsOperator
  const facSlotResolvedIds = ctx.facSlotResolvedIds
  const backupOperators = ctx.backupOperators
  const mainPositionsByOp = ctx.mainPositionsByOp

  let changedEntries = 0
  let targetRoomMask = 0
  let supportCount = 0

  for (let i = 0; i < pLen; i++) {
    const p = placements[i]!
    const opId = p.operatorId
    for (let j = 0; j < i; j++) {
      if (sMemberIds[j] === opId) { result.diagnostics.push('组合有占位或人员冲突'); return result }
    }
    sMemberIds[i] = opId

    const rIdx = roomIdxByMowerId.get(p.roomId)
    if (rIdx === undefined || p.slotIndex >= facCap[rIdx]!) { result.diagnostics.push('组合有占位或人员冲突'); return result }
    const posCode = (rIdx << 4) | p.slotIndex
    for (let j = 0; j < i; j++) {
      if (sPosCodes[j] === posCode) { result.diagnostics.push('组合有占位或人员冲突'); return result }
    }
    sPosCodes[i] = posCode

    const slotCurrent = facSlotIsCurrent[rIdx]!
    let alreadySeated = false
    if (p.slotIndex < slotCurrent.length) {
      if (slotCurrent[p.slotIndex]) { result.diagnostics.push('组合有占位或人员冲突'); return result }
      if (facSlotIsOperator[rIdx]![p.slotIndex]) {
        if (facSlotResolvedIds[rIdx]![p.slotIndex] !== opId) { result.diagnostics.push('组合有占位或人员冲突'); return result }
        alreadySeated = true
      }
    }
    if (backupOperators.has(opId)) { result.diagnostics.push('组合有占位或人员冲突'); return result }
    const existingMain = mainPositionsByOp.get(opId)
    if (existingMain !== undefined) {
      for (let m = 0; m < existingMain.length; m++) {
        if (existingMain[m] !== posCode) { result.diagnostics.push('组合有占位或人员冲突'); return result }
      }
    }
    if (!alreadySeated) {
      sChangedRoomIdxs[changedEntries] = rIdx
      sChangedSlotIdxs[changedEntries] = p.slotIndex
      sChangedOpIds[changedEntries] = opId
      changedEntries++
    }
    if (ctx.facIsProd[rIdx]) {
      const outIdx = ctx.facOutputIdx[rIdx]!
      if (outIdx >= 0) targetRoomMask |= 1 << outIdx
    } else {
      supportCount++
    }
  }

  const config = ctx.config
  config.operatorRecords = records
  let undoLen = 0
  let dormMutated = false
  let centralChanged = false
  let auxChanged = false
  let powerChanged = false
  let anyAddedChangesContext = false
  let anyAddedUnknown = false
  let changedOutputMask = 0
  let addedCount = 0
  const prevDormCount = config.dormitoryOccupantCount

  // Group changed entries by rIdx without allocating Maps (changedEntries <= 7).
  let processedMask = 0
  for (let i = 0; i < changedEntries; i++) {
    if ((processedMask & (1 << i)) !== 0) continue
    const rIdx = sChangedRoomIdxs[i]!
    const level = ctx.facLevel[rIdx]!
    if (level === 0) continue

    const baseSlots = facSlotResolvedIds[rIdx]!
    let maxSlot = baseSlots.length - 1
    for (let j = i; j < changedEntries; j++) {
      if (sChangedRoomIdxs[j] !== rIdx) continue
      processedMask |= 1 << j
      const sIdx = sChangedSlotIdxs[j]!
      if (sIdx > maxSlot) maxSlot = sIdx
      const addedId = sChangedOpIds[j]!
      const op = records[addedId]
      const trimmed = op !== undefined ? addedId : resolveId(addedId).trim()
      if (trimmed.length > 0) {
        sAddedIds[addedCount++] = trimmed
        if (!OPERATOR_MAP.has(trimmed)) anyAddedUnknown = true
      }
      if (!anyAddedChangesContext) {
        if (op === undefined || !OPERATOR_MAP.has(addedId) || singletonChangesGlobalContext(op)) {
          anyAddedChangesContext = true
        }
      }
    }

    const outIdx = ctx.facOutputIdx[rIdx]!
    const newIds: string[] = outIdx >= 0 ? ctx.scratchOutputIds[outIdx]! : []
    if (outIdx >= 0) newIds.length = 0
    for (let idx = 0; idx <= maxSlot; idx++) {
      let found: string | undefined
      for (let j = i; j < changedEntries; j++) {
        if (sChangedRoomIdxs[j] === rIdx && sChangedSlotIdxs[j] === idx) {
          found = sChangedOpIds[j]!
          break
        }
      }
      if (found !== undefined) {
        const trimmed = records[found] !== undefined ? found : resolveId(found).trim()
        if (trimmed.length > 0) newIds.push(trimmed)
      } else if (idx < baseSlots.length) {
        const baseId = baseSlots[idx]!
        if (baseId.length > 0) newIds.push(baseId)
      }
    }

    if (outIdx >= 0) {
      const outputRoom = ctx.outputRoomByMowerIdx[rIdx]!
      sUndoKind[undoLen] = 0
      sUndoRoom[undoLen] = outputRoom
      sUndoOutIdx[undoLen] = outIdx
      sUndoPrevIds[undoLen] = outputRoom.operatorIds
      sUndoPrevCount[undoLen] = outputRoom.operatorCount
      sUndoPrevPower[undoLen] = outputRoom.powerStaffed
      undoLen++
      outputRoom.operatorIds = newIds
      outputRoom.operatorCount = newIds.length
      outputRoom.powerStaffed = outputRoom.type === 'power' && newIds.length > 0
      if (outputRoom.type === 'power') powerChanged = true
      changedOutputMask |= 1 << outIdx
    } else {
      const roomId = ctx.facList[rIdx]!.roomId
      if (roomId === 'central') {
        sUndoKind[undoLen] = 1
        sUndoPrevIds[undoLen] = config.controlOperatorIds
        undoLen++
        config.controlOperatorIds = newIds
        centralChanged = true
      } else {
        const dormIndex = ctx.facDormIndex[rIdx]!
        if (dormIndex >= 0) {
          sUndoKind[undoLen] = 2
          sUndoDormIdx[undoLen] = dormIndex
          sUndoPrevIds[undoLen] = config.facilityOperatorIds.dormitories[dormIndex]!
          undoLen++
          config.facilityOperatorIds.dormitories[dormIndex] = newIds
          dormMutated = true
        } else if (roomId === 'meeting') {
          sUndoKind[undoLen] = 3
          sUndoPrevIds[undoLen] = config.facilityOperatorIds.reception
          undoLen++
          config.facilityOperatorIds.reception = newIds
          auxChanged = true
        } else if (roomId === 'factory') {
          sUndoKind[undoLen] = 4
          sUndoPrevIds[undoLen] = config.facilityOperatorIds.workshop
          undoLen++
          config.facilityOperatorIds.workshop = newIds
          auxChanged = true
        } else if (roomId === 'contact') {
          sUndoKind[undoLen] = 5
          sUndoPrevIds[undoLen] = config.facilityOperatorIds.office
          undoLen++
          config.facilityOperatorIds.office = newIds
          auxChanged = true
        } else if (roomId === 'train') {
          sUndoKind[undoLen] = 6
          sUndoPrevIds[undoLen] = config.facilityOperatorIds.training
          undoLen++
          config.facilityOperatorIds.training = newIds
          auxChanged = true
        } else if (roomId === 'recycle' && config.facilities.recycle) {
          sUndoKind[undoLen] = 7
          sUndoPrevIds[undoLen] = config.facilityOperatorIds.recycle
          undoLen++
          config.facilityOperatorIds.recycle = newIds
          auxChanged = true
        }
      }
    }
  }
  if (dormMutated) {
    const dorms = config.facilityOperatorIds.dormitories
    config.dormitoryOccupantCount = dorms[0]!.length + dorms[1]!.length + dorms[2]!.length + dorms[3]!.length
  }

  let projectedScore = 0
  let bonus = 0
  let earlyReturn = false
  let mutatedActiveMorale = false

  const ensureActiveMoraleMutated = () => {
    if (mutatedActiveMorale) return
    const active = ctx.baseActive
    const morale = ctx.baseMorale
    const zeroMoraleSet = ctx.baseZeroMoraleSet
    const opMorale = config.operatorMorale
    for (let i = 0; i < addedCount; i++) {
      const id = sAddedIds[i]!
      sAddedPrevActive[i] = active.has(id)
      sAddedPrevMorale[i] = morale.get(id)
      const m = (zeroMoraleSet !== null && zeroMoraleSet.has(id)) ? 0 : (opMorale[id] ?? 24)
      morale.set(id, m)
      if (m > 0) active.add(id)
    }
    mutatedActiveMorale = true
  }

  try {
    const configRooms = config.rooms
    const configRoomsLen = configRooms.length
    let productionCount = 0
    for (let i = 0; i < configRoomsLen; i++) {
      if ((targetRoomMask & (1 << i)) !== 0) {
        productionCount += configRooms[i]!.operatorIds.length
      }
    }
    result.productionCount = productionCount
    result.supportCount = supportCount
    if (!productionCount) {
      result.diagnostics.push('组合未入驻生产设施')
      earlyReturn = true
    } else {
      const controlIds = config.controlOperatorIds
      const canReuseBaseContext =
        !centralChanged &&
        !dormMutated &&
        !auxChanged &&
        !powerChanged &&
        !anyAddedChangesContext &&
        ctx.baseNoMoraleOverrides &&
        ctx.baseUnknownPresentDiags.length === 0

      let contextEntry: CachedGlobalContext
      let projDiagnostics: string[] | null = null

      if (canReuseBaseContext) {
        contextEntry = ctx.baseContextEntry
      } else {
        if (centralChanged) {
          if (controlIds.length > 5) throw new Error('中枢名单超过五人或含重复干员')
          for (let i = 0; i < controlIds.length; i++) {
            const id = controlIds[i]!
            for (let j = i + 1; j < controlIds.length; j++) {
              if (controlIds[j] === id) throw new Error('中枢名单超过五人或含重复干员')
            }
            if (!OPERATOR_MAP.has(id)) throw new Error(`未知中枢干员：${id}`)
          }
        }
        if (ctx.baseUnknownPresentDiags.length > 0) {
          projDiagnostics = [...ctx.baseUnknownPresentDiags]
        }
        if (anyAddedUnknown) {
          for (let i = 0; i < addedCount; i++) {
            const id = sAddedIds[i]!
            if (!ctx.basePresent.has(id) && !OPERATOR_MAP.has(id)) {
              (projDiagnostics ??= []).push(`未知在场干员：${id}`)
            }
          }
        }

        const ctxKey = ctx.baseNoMoraleOverrides
          ? (ctx.baseIsEmpty ? buildMinimalContextKeyEmptyBase(config, records, undoLen) : buildMinimalContextKey(config, records))
          : buildCanonicalContextKey(ctx, config)
        const cachedCtx = ctx.globalContextCache.get(ctxKey)
        if (cachedCtx !== undefined) {
          contextEntry = cachedCtx
        } else {
          ensureActiveMoraleMutated()
          const built = buildRiicGlobalContext(config, ctx.baseActive, ctx.baseMorale)
          contextEntry = createCachedGlobalContext(ctx.nextContextId++, built, configRoomsLen)
          ctx.globalContextCache.set(ctxKey, contextEntry)
        }
      }

      const context = contextEntry.context
      const centralManuSame =
        canReuseBaseContext ||
        (context.centralManufactureBonus === ctx.baseContext.centralManufactureBonus &&
          context.unquantifiedControlSkills.length === 0 &&
          ctx.baseContext.unquantifiedControlSkills.length === 0)
      const emptyTradeSame =
        canReuseBaseContext ||
        (controlIds.length === 0 && ctx.baseControlIds.length === 0) ||
        (!centralChanged && !dormMutated)
      const curHasSakiko = controlIds.length > 0 && controlIds.includes('char_4182_oblvns')
      const emptyGoldManuSame =
        centralManuSame &&
        ((!curHasSakiko && !ctx.baseControlHasSakiko) || (!centralChanged && !dormMutated))

      let exp = 0
      let goldValue = 0
      let orderFaceValue = 0
      let virtualGoldValue = 0
      let fragments = 0
      let orundum = 0
      const emptyDailies = contextEntry.emptyDailies
      const roomCaches = contextEntry.roomCaches

      for (let i = 0; i < configRoomsLen; i++) {
        const room = configRooms[i]!
        const bit = 1 << i
        const isTarget = (targetRoomMask & bit) !== 0
        const isChanged = (changedOutputMask & bit) !== 0
        const rOpIds = room.operatorIds
        const rOpLen = rOpIds.length
        let reusable = false
        if (!isTarget && !isChanged && rOpLen === 0) {
          if (room.type === 'power') reusable = true
          else if (room.type === 'trading') reusable = emptyTradeSame
          else if (room.type === 'manufacture') reusable = room.product === 'gold' ? emptyGoldManuSame : centralManuSame
        }

        let rd: ControlDailyValue
        let roomIssues: readonly string[]
        if (reusable) {
          rd = ctx.baseRoomsDaily[i]!
          roomIssues = ctx.baseRoomsDiagnostics[i]!
        } else if (rOpLen === 0 && !isTarget) {
          const cachedEmpty = emptyDailies[i]
          if (cachedEmpty !== undefined) {
            rd = cachedEmpty
            roomIssues = EMPTY_STRING_ARR
          } else {
            const evalRes = canReuseBaseContext
              ? evaluateOperators(room, config, undefined, undefined, context, undefined, NO_DETAILS)
              : (ensureActiveMoraleMutated(), evaluateOperators(room, config, ctx.baseActive, ctx.baseMorale, context, undefined, NO_DETAILS))
            const priced = priceEvaluatedRoom(room, evalRes, config, true)
            rd = priced.daily
            roomIssues = priced.diagnostics
            if (evalRes.unquantifiedSkills.length === 0 && roomIssues.length === 0) {
              emptyDailies[i] = rd
            }
          }
        } else {
          const opKey = rOpLen === 0 ? '' : rOpLen === 1 ? rOpIds[0]! : rOpLen === 2 ? `${rOpIds[0]!},${rOpIds[1]!}` : rOpLen === 3 ? `${rOpIds[0]!},${rOpIds[1]!},${rOpIds[2]!}` : rOpIds.join(',')
          let rCache = roomCaches[i]
          const cachedRoom = rCache !== undefined ? rCache.get(opKey) : undefined
          if (cachedRoom !== undefined) {
            rd = cachedRoom.daily
            roomIssues = EMPTY_STRING_ARR
            if (isTarget) bonus += cachedRoom.bonus
          } else {
            const evalRes = canReuseBaseContext
              ? evaluateOperators(room, config, undefined, undefined, context, undefined, NO_DETAILS)
              : (ensureActiveMoraleMutated(), evaluateOperators(room, config, ctx.baseActive, ctx.baseMorale, context, undefined, NO_DETAILS))
            const roomBonus = evalRes.efficiencyPercent - 100 - evalRes.staffBonus
            if (isTarget) {
              if (evalRes.unquantifiedSkills.length > 0) result.diagnostics.push(...evalRes.unquantifiedSkills)
              bonus += roomBonus
            }
            const priced = priceEvaluatedRoom(room, evalRes, config, true)
            rd = priced.daily
            roomIssues = priced.diagnostics
            if (evalRes.unquantifiedSkills.length === 0 && roomIssues.length === 0) {
              if (rCache === undefined) { rCache = new Map(); roomCaches[i] = rCache }
              rCache.set(opKey, { daily: rd, bonus: roomBonus })
            }
          }
        }

        exp += rd.exp
        goldValue += rd.goldValue
        orderFaceValue += rd.orderFaceValue
        if (rd.virtualGoldValue) virtualGoldValue += rd.virtualGoldValue
        if (rd.fragments) fragments += rd.fragments
        if (rd.orundum) orundum += rd.orundum
        if (roomIssues.length > 0) {
          const diags = (projDiagnostics ??= [])
          for (let j = 0; j < roomIssues.length; j++) diags.push(roomIssues[j]!)
        }
      }

      sDailyScratch.exp = exp
      sDailyScratch.goldValue = goldValue
      sDailyScratch.orderFaceValue = orderFaceValue
      sDailyScratch.virtualGoldValue = virtualGoldValue > 0 ? virtualGoldValue : undefined
      sDailyScratch.fragments = fragments > 0 ? fragments : undefined
      sDailyScratch.orundum = orundum > 0 ? orundum : undefined
      projectedScore = scoreControlDailyFast(sDailyScratch, ctx.preparedWeights)
      const projectedComplete = projDiagnostics === null || projDiagnostics.length === 0
      if (result.diagnostics.length || !projectedComplete || !Number.isFinite(bonus)) {
        result.status = 'unquantified'
        if (projDiagnostics !== null && projDiagnostics.length > 0) {
          const dedupDiag = projDiagnostics.length > 1 ? [...new Set(projDiagnostics)] : projDiagnostics
          result.diagnostics.push(...dedupDiag)
        }
        earlyReturn = true
      }
    }
  } finally {
    if (mutatedActiveMorale) {
      const active = ctx.baseActive
      const morale = ctx.baseMorale
      for (let i = addedCount - 1; i >= 0; i--) {
        const id = sAddedIds[i]!
        if (!sAddedPrevActive[i]) active.delete(id)
        const prevM = sAddedPrevMorale[i]
        if (prevM === undefined) morale.delete(id)
        else morale.set(id, prevM)
      }
    }
    for (let i = undoLen - 1; i >= 0; i--) {
      const kind = sUndoKind[i]!
      const prevIds = sUndoPrevIds[i]
      sUndoPrevIds[i] = undefined
      if (kind === 0) {
        const room = sUndoRoom[i]!
        sUndoRoom[i] = undefined
        room.operatorIds = prevIds!
        room.operatorCount = sUndoPrevCount[i]!
        room.powerStaffed = sUndoPrevPower[i]!
      } else if (kind === 1) {
        config.controlOperatorIds = prevIds!
      } else if (kind === 2) {
        config.facilityOperatorIds.dormitories[sUndoDormIdx[i]!] = prevIds!
      } else if (kind === 3) {
        config.facilityOperatorIds.reception = prevIds!
      } else if (kind === 4) {
        config.facilityOperatorIds.workshop = prevIds!
      } else if (kind === 5) {
        config.facilityOperatorIds.office = prevIds!
      } else if (kind === 6) {
        config.facilityOperatorIds.training = prevIds!
      } else {
        config.facilityOperatorIds.recycle = prevIds
      }
    }
    if (dormMutated) config.dormitoryOccupantCount = prevDormCount
  }

  if (earlyReturn) return result
  result.status = 'evaluated'
  result.perCapita = bonus / result.productionCount
  if (baselineDailyScore === undefined) {
    const reference = projectControlOutputFast(config)
    if (reference.complete) baselineDailyScore = reference.daily.score
  }
  result.totalGain = baselineDailyScore === undefined ? null : projectedScore - baselineDailyScore
  return result
}

/** Facility base 100% and staffing 1% are excluded from the skill-efficiency comparison. */
export function evaluateCombinationVariant(base: RosterWorkspace, inventory: OperatorInventory, variant: CombinationVariant, baselineDailyScore?: number): CombinationValue {
  return evaluateWithRecords(base, inventory, variant, baselineDailyScore)
}

function evaluateWithRecords(base: RosterWorkspace, inventory: OperatorInventory, variant: CombinationVariant, baselineDailyScore?: number,
  records?: ReturnType<typeof inventoryOperatorRecords>, baseCtx?: BaseEvalContext): CombinationValue {
  const placements = variant.placements
  let hasBackup = false
  for (let i = 0; i < placements.length; i++) {
    if (placements[i]!.role === 'backup') { hasBackup = true; break }
  }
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
    const value = evaluateOperators(room, config, undefined, undefined, undefined, undefined, NO_DETAILS)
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
  const records = cachedInventoryOperatorRecords(inventory)
  const variants = enumerateCombinationVariants(base, inventory, lockedPositions, undefined, records)
  const config = projectRosterConfig(base)
  config.operatorRecords = records
  const baseProj = projectControlOutputInternal(config, {}, false, true)
  const projection = baseProj.projection
  const baselineScore = projection.complete ? projection.daily.score : undefined
  const baseCtx = variants.length > 0 ? buildBaseEvalContext(base, config, baseProj) : undefined
  const vLen = variants.length
  const values: CombinationValue[] = new Array(vLen)
  for (let i = 0; i < vLen; i++) {
    values[i] = evaluateMainFast(baseCtx!, variants[i]!, baselineScore, records)
  }

  // Precompute sort keys once per variant (O(N)) to avoid repeated lookups during sort.
  if (vLen > 1) {
    const items: {
      val: CombinationValue
      statusRank: number
      prefScore: number
      perCapita: number
      totalGain: number
      supportCount: number
      id: string
    }[] = new Array(vLen)
    for (let i = 0; i < vLen; i++) {
      const val = values[i]!
      items[i] = {
        val,
        statusRank: val.status === 'evaluated' ? 0 : 1,
        prefScore: variantPreferenceScore(val.variant),
        perCapita: val.perCapita ?? -Infinity,
        totalGain: val.totalGain ?? -Infinity,
        supportCount: val.supportCount,
        id: val.variant.id,
      }
    }
    items.sort((a, b) =>
      (a.statusRank - b.statusRank) ||
      (b.prefScore - a.prefScore) ||
      (b.perCapita - a.perCapita) ||
      (b.totalGain - a.totalGain) ||
      (a.supportCount - b.supportCount) ||
      compareVariantIds(a.id, b.id),
    )
    for (let i = 0; i < vLen; i++) values[i] = items[i]!.val
  }

  let diagSet: Set<string> | null = null
  for (let i = 0; i < vLen; i++) {
    const v = values[i]!
    if (v.status !== 'evaluated' && v.diagnostics.length > 0) {
      if (diagSet === null) diagSet = new Set<string>()
      for (let j = 0; j < v.diagnostics.length; j++) diagSet.add(v.diagnostics[j]!)
    }
  }
  return { values, enumeratedCount: vLen, diagnostics: diagSet !== null ? [...diagSet] : [] }
}
