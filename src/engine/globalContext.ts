import { operatorFor, hasOperatorSkill } from '../domain/operatorContext'
import { matchesRiicIdentity } from '../domain/riicIdentity'
import type { AppConfig, OutputRoom } from '../domain/types'
import { OPERATOR_MAP, type OperatorRecord, type OperatorSkill } from '../domain/operators'
import { hasRiicTag } from '../domain/riicTags'
import { isSupportOperatorWorking, recyclingOccupants } from './supportFacilities/conditions'

export interface GlobalResourceValue {
  derived: number
  override: number | null
  effective: number
  details: readonly string[]
}

export interface EffectivePowerStations {
  count: number
  physical: number
  greyBonus: number
  eunectesBonus: number
}

export interface RiicGlobalContext {
  /** Physical presence, including exhausted occupants; use assignedOperators for active providers. */
  presentOperators: readonly OperatorRecord[]
  assignedOperators: readonly OperatorRecord[]
  dreamLayers: number
  perceptionInformation: GlobalResourceValue
  thoughtChain: GlobalResourceValue
  silentResonance: GlobalResourceValue
  goldProductionLines: GlobalResourceValue
  physicalGoldProductionLines: number
  durinGoldProductionLines: number
  engineeringRobots: number
  effectivePowerStations: EffectivePowerStations
  tradeStationCount: number
  monsterCuisine: number
  worldlyFireworks: number
  suiFacilities: number
  eliteFacilities: number
  woodCatnip: number
  ursuSpecialDrink: number
  droneCapacity: number
  trainingOperatorIds: readonly string[]
  centralManufactureBonus: number
  centralManufactureDetails: readonly string[]
  unquantifiedControlSkills: readonly string[]
}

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

const CENTRAL_MANU_RE = /^进驻控制中枢时，所有制造站生产力\+([\d.]+)%/
const EMPTY_STRINGS: readonly string[] = []
const CENTRAL_MANU_DETAILS_2: readonly string[] = ['控制中枢：全局制造 +2%（同类取最高）']
const CENTRAL_MANU_DETAILS_3: readonly string[] = ['控制中枢：全局制造 +3%（同类取最高）']
const DEFAULT_GOLD_DETAILS: readonly (readonly string[])[] = Array.from({ length: 10 }, (_, n) => [
  `实体赤金线 ${n}`,
  '鸿雪虚拟线 0',
  '绮良虚拟线 0',
  '额外赤金线合计 0',
])

const suiEliteCache = new WeakMap<OperatorRecord, number>()

function getSuiEliteFlags(op: OperatorRecord): number {
  let flags = suiEliteCache.get(op)
  if (flags === undefined) {
    flags = (matchesRiicIdentity(op, 'groupId', 'sui') ? 1 : 0)
      | (matchesRiicIdentity(op, 'groupId', 'elite') ? 2 : 0)
    suiEliteCache.set(op, flags)
  }
  return flags
}

type ParsedCentralManuSkill =
  | { kind: 'none' }
  | { kind: 'static'; value: number }
  | { kind: 'lgd' }
  | { kind: 'mh' }
  | { kind: 'robots' }

const parsedCentralManuCache = new WeakMap<OperatorSkill, ParsedCentralManuSkill>()

function getParsedCentralManuSkill(skill: OperatorSkill): ParsedCentralManuSkill {
  let cached = parsedCentralManuCache.get(skill)
  if (cached !== undefined) return cached
  const buffId = skill.buffId
  if (buffId === 'control_prod_spd[000]' || buffId === 'control_prod_spd[1000]') {
    cached = { kind: 'static', value: 2 }
  } else if (buffId === 'control_token_prod_spd3[000]') {
    cached = { kind: 'lgd' }
  } else if (buffId === 'control_token_prod_spd2[000]') {
    cached = { kind: 'mh' }
  } else if (buffId === 'control_token_prod_spd[000]') {
    cached = { kind: 'robots' }
  } else {
    const match = CENTRAL_MANU_RE.exec(skill.description)
    cached = match ? { kind: 'static', value: Number(match[1]) } : { kind: 'none' }
  }
  parsedCentralManuCache.set(skill, cached)
  return cached
}

function hasBuff(op: OperatorRecord | undefined, buffId: string): boolean {
  if (op === undefined) return false
  const skills = op.skills
  for (let i = 0; i < skills.length; i++) {
    if (skills[i]!.buffId === buffId) return true
  }
  return false
}

function isActiveStandalone(
  id: string,
  config: AppConfig,
  activeOperatorIds?: ReadonlySet<string>,
  moraleValues?: ReadonlyMap<string, number>,
): boolean {
  // Exhaustion disables workplace skills, not the recovery/resource skills of resting occupants.
  const dorms = config.facilityOperatorIds.dormitories
  for (let i = 0; i < dorms.length; i++) {
    if (dorms[i]!.includes(id)) return true
  }
  if (config.facilities.recycle && (config.facilityOperatorIds.recycle?.includes(id) ?? false)) {
    return isSupportOperatorWorking(config, id, activeOperatorIds, moraleValues)
  }
  let isDynamicAssignment = config.controlOperatorIds.includes(id)
  if (!isDynamicAssignment) {
    const rooms = config.rooms
    for (let i = 0; i < rooms.length; i++) {
      if (rooms[i]!.operatorIds.includes(id)) {
        isDynamicAssignment = true
        break
      }
    }
  }
  if (activeOperatorIds && isDynamicAssignment) return activeOperatorIds.has(id)
  return config.zeroMoraleOperatorIds.length === 0 || !config.zeroMoraleOperatorIds.includes(id)
}

function resource(derived: number, override: number, details: readonly string[]): GlobalResourceValue {
  const selectedOverride = override > 0 ? override : null
  return {
    derived,
    override: selectedOverride,
    effective: selectedOverride ?? derived,
    details,
  }
}

export function deriveWorldlyFireworks(
  config: AppConfig,
  activeOperatorIds?: ReadonlySet<string>,
  moraleValues?: ReadonlyMap<string, number>,
): number {
  if (config.efficiencyResources.worldlyFireworks > 0) {
    return config.efficiencyResources.worldlyFireworks
  }
  let value = 0
  const controlIds = config.controlOperatorIds
  let hasLing = false
  let hasDusk = false
  let hasChyue = false
  for (let i = 0; i < controlIds.length; i++) {
    const id = controlIds[i]!
    if (id === 'char_2023_ling') hasLing = true
    else if (id === 'char_2015_dusk') hasDusk = true
    else if (id === 'char_2024_chyue') hasChyue = true
  }
  if (hasLing && isActiveStandalone('char_2023_ling', config, activeOperatorIds) &&
    hasOperatorSkill(config, 'char_2023_ling', 'control_costToBD[000]') &&
    (moraleValues?.get('char_2023_ling') ?? config.operatorMorale['char_2023_ling'] ?? 24) > 12) {
    value += 15
  }
  if (hasDusk && isActiveStandalone('char_2015_dusk', config, activeOperatorIds) &&
    (moraleValues?.get('char_2015_dusk') ?? config.operatorMorale['char_2015_dusk'] ?? 24) <= 12) {
    value += 15
  }
  if (hasChyue && isActiveStandalone('char_2024_chyue', config, activeOperatorIds)) {
    let suiCount = 0
    const countSuiInList = (ids: readonly string[]) => {
      for (let i = 0; i < ids.length && suiCount < 5; i++) {
        const id = ids[i]!
        if (!isActiveStandalone(id, config, activeOperatorIds, moraleValues)) continue
        const op = operatorFor(config, id)
        if (op !== undefined && (getSuiEliteFlags(op) & 1)) suiCount++
      }
    }
    countSuiInList(controlIds)
    const rooms = config.rooms
    for (let i = 0; i < rooms.length && suiCount < 5; i++) {
      countSuiInList(rooms[i]!.operatorIds)
    }
    if (suiCount < 5) countSuiInList(config.facilityOperatorIds.reception)
    if (suiCount < 5) countSuiInList(config.facilityOperatorIds.workshop)
    if (suiCount < 5) countSuiInList(config.facilityOperatorIds.office)
    if (suiCount < 5) countSuiInList(config.facilityOperatorIds.training)
    if (suiCount < 5 && config.facilities.recycle) countSuiInList(recyclingOccupants(config))
    value += suiCount * 5
  }
  if (
    config.facilityOperatorIds.office.includes('char_473_mberry') &&
    isActiveStandalone('char_473_mberry', config, activeOperatorIds) &&
    hasOperatorSkill(config, 'char_473_mberry', 'hire_spd_bd_n1_n1[200]')
  ) {
    value += Math.max(0, config.facilities.office - 1) * 10
  }
  const rooms = config.rooms
  for (let i = 0; i < rooms.length; i++) {
    const room = rooms[i]!
    if (
      room.type === 'trading' &&
      room.operatorIds.includes('char_455_nothin') &&
      isActiveStandalone('char_455_nothin', config, activeOperatorIds) &&
      hasOperatorSkill(config, 'char_455_nothin', 'trade_ord_spd_bd_n2[000]')
    ) {
      value += config.dormitoryOccupantCount
      break
    }
  }
  return value
}

function evaluateCentralManufactureBonus(
  config: AppConfig,
  controlOperators: readonly OperatorRecord[],
  isActiveCheck: (id: string) => boolean,
  manufactureRoomCount: number,
  externalRoomCount: number,
): { value: number; details: readonly string[]; unquantifiedSkills: readonly string[] } {
  let staticMax = 0
  const controlLen = controlOperators.length

  for (let oi = 0; oi < controlLen; oi++) {
    const operator = controlOperators[oi]!
    const isWang = operator.charId === 'char_2027_wang'
    const skills = operator.skills
    for (let si = 0; si < skills.length; si++) {
      const skill = skills[si]!
      if (skill.roomType !== 'CONTROL') continue
      const buffId = skill.buffId
      if (buffId === 'control_prod_spd[000]' || buffId === 'control_prod_spd[1000]') {
        if (2 > staticMax) staticMax = 2
        continue
      }
      if (buffId === 'control_token_prod_spd3[000]') {
        for (let k = 0; k < controlLen; k++) {
          const other = controlOperators[k]!
          if (other.charId !== 'char_1044_hsgma2' && matchesRiicIdentity(other, 'groupId', 'lgd')) {
            if (3 > staticMax) staticMax = 3
            break
          }
        }
        continue
      }
      if (buffId === 'control_token_prod_spd2[000]') {
        for (let k = 0; k < controlLen; k++) {
          const other = controlOperators[k]!
          if (other.charId !== operator.charId && hasRiicTag(other, 'monsterHunter')) {
            if (2 > staticMax) staticMax = 2
            break
          }
        }
        continue
      }
      if (buffId === 'control_token_prod_spd[000]') {
        let activeRobotCount = 0
        const rooms = config.rooms
        for (let ri = 0; ri < rooms.length && activeRobotCount < 2; ri++) {
          const r = rooms[ri]!
          if (r.type !== 'power') continue
          const opIds = r.operatorIds
          for (let j = 0; j < opIds.length && activeRobotCount < 2; j++) {
            const id = opIds[j]!
            if (!isActiveCheck(id)) continue
            const op = OPERATOR_MAP.get(id)
            if ((op !== undefined && hasRiicTag(op, 'workPlatform')) || WORK_PLATFORM_IDS.has(id)) {
              activeRobotCount++
            }
          }
        }
        if (activeRobotCount >= 2 && 2 > staticMax) {
          staticMax = 2
        }
        continue
      }
      if (isWang) {
        if (manufactureRoomCount > externalRoomCount && 2 > staticMax) staticMax = 2
        continue
      }
      const parsed = getParsedCentralManuSkill(skill)
      if (parsed.kind === 'static' && parsed.value > staticMax) {
        staticMax = parsed.value
      }
    }
  }

  const details = staticMax === 0
    ? EMPTY_STRINGS
    : staticMax === 2
      ? CENTRAL_MANU_DETAILS_2
      : staticMax === 3
        ? CENTRAL_MANU_DETAILS_3
        : [`控制中枢：全局制造 +${staticMax}%（同类取最高）`]

  return { value: staticMax, details, unquantifiedSkills: EMPTY_STRINGS }
}

export function deriveCentralManufactureBonus(
  config: AppConfig,
  activeOperatorIds?: ReadonlySet<string>,
): { value: number; details: readonly string[]; unquantifiedSkills: readonly string[] } {
  const controlOperators: OperatorRecord[] = []
  const controlIds = config.controlOperatorIds
  for (let i = 0; i < controlIds.length; i++) {
    const id = controlIds[i]!
    if (!isActiveStandalone(id, config, activeOperatorIds)) continue
    const op = operatorFor(config, id)
    if (op !== undefined) controlOperators.push(op)
  }
  let manufactureRoomCount = 0
  let externalRoomCount = 0
  const rooms = config.rooms
  for (let i = 0; i < rooms.length; i++) {
    const type = rooms[i]!.type
    if (type === 'manufacture') manufactureRoomCount++
    else if (type === 'trading' || type === 'power') externalRoomCount++
  }
  return evaluateCentralManufactureBonus(
    config,
    controlOperators,
    (id) => isActiveStandalone(id, config, activeOperatorIds),
    manufactureRoomCount,
    externalRoomCount,
  )
}

export function buildRiicGlobalContext(
  config: AppConfig,
  activeOperatorIds?: ReadonlySet<string>,
  moraleValues?: ReadonlyMap<string, number>,
): RiicGlobalContext {
  const rooms = config.rooms
  const controlIds = config.controlOperatorIds
  const facOps = config.facilityOperatorIds
  const dorms = facOps.dormitories
  const receptionIds = facOps.reception
  const workshopIds = facOps.workshop
  const officeIds = facOps.office
  const trainingIds = facOps.training
  const recycleIds = config.facilities.recycle ? (facOps.recycle ?? EMPTY_STRINGS) : EMPTY_STRINGS
  const effRes = config.efficiencyResources
  const extraWorkplaceIds = effRes.extraWorkplaceOperatorIds
  const records = config.operatorRecords

  const zeroIds = config.zeroMoraleOperatorIds
  const zeroLen = zeroIds.length
  const zeroMoraleSet = zeroLen > 4 ? new Set<string>(zeroIds) : null
  const allAlwaysActive = activeOperatorIds === undefined && zeroLen === 0 && recycleIds.length === 0

  let dormIdSet: Set<string> | null = null
  const recycleIdSet = recycleIds.length > 0 ? new Set<string>() : null
  const dynamicIdSet = activeOperatorIds !== undefined ? new Set<string>() : null

  const presentIdSet = new Set<string>()
  const presentOperators: OperatorRecord[] = []

  const resolveOp = (id: string): OperatorRecord | undefined =>
    records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)

  const addPresent = (id: string): OperatorRecord | undefined => {
    const prevSize = presentIdSet.size
    presentIdSet.add(id)
    const op = resolveOp(id)
    if (presentIdSet.size > prevSize && op !== undefined) {
      presentOperators.push(op)
    }
    return op
  }

  const needSui = effRes.suiFacilities <= 0
  let derivedSuiFacilityCount = 0
  let eliteFacilities = 0

  let physicalGoldLines = 0
  let tradeStationCount = 0
  let manufactureRoomCount = 0
  let powerRoomCount = 0
  let roomsLevelSum = 0

  // Special operators detected during Pass 1 (avoids re-scanning rooms, dorms, office, powerRooms)
  let hasRosmontis = false
  let hasEbenholz = false
  let pozemkaOp: OperatorRecord | undefined
  let hasKirara = false
  let kiraraOp: OperatorRecord | undefined
  let wuYouOp: OperatorRecord | undefined
  let greyRoom: OutputRoom | undefined
  let greyy2Op: OperatorRecord | undefined
  let medic2InPower = false

  // Pass 1a: rooms (exact presentOperators insertion order + room stats + sui/elite + special ops)
  for (let i = 0; i < rooms.length; i++) {
    const room = rooms[i]!
    roomsLevelSum += room.level
    const type = room.type
    if (type === 'manufacture') {
      manufactureRoomCount++
      if (room.product === 'gold') physicalGoldLines++
    } else if (type === 'trading') {
      tradeStationCount++
    } else if (type === 'power') {
      powerRoomCount++
    }
    const opIds = room.operatorIds
    let hasSui = false
    let hasElite = false
    for (let j = 0; j < opIds.length; j++) {
      const id = opIds[j]!
      if (dynamicIdSet !== null) dynamicIdSet.add(id)
      const op = addPresent(id)
      if (op !== undefined) {
        if ((needSui && !hasSui) || !hasElite) {
          const flags = getSuiEliteFlags(op)
          if (needSui && (flags & 1)) hasSui = true
          if (flags & 2) hasElite = true
        }
      }
      if (type === 'manufacture') {
        if (id === 'char_391_rosmon') hasRosmontis = true
      } else if (type === 'trading') {
        if (id === 'char_4046_ebnhlz') hasEbenholz = true
        else if (id === 'char_4055_bgsnow') pozemkaOp = op
        else if (id === 'char_478_kirara') { hasKirara = true; kiraraOp = op }
        else if (id === 'char_455_nothin') wuYouOp = op
      } else if (type === 'power') {
        if (greyRoom === undefined && id === 'char_1027_greyy2') { greyRoom = room; greyy2Op = op }
        if (id === 'char_285_medic2' && op !== undefined) medic2InPower = true
      }
    }
    if (hasSui) derivedSuiFacilityCount++
    if (hasElite) eliteFacilities++
  }

  // Pass 1b: control center
  const controlOps: OperatorRecord[] = []
  if (controlIds.length > 0) {
    let hasSui = false
    let hasElite = false
    for (let i = 0; i < controlIds.length; i++) {
      const id = controlIds[i]!
      if (dynamicIdSet !== null) dynamicIdSet.add(id)
      const op = addPresent(id)
      if (op !== undefined) {
        controlOps.push(op)
        if ((needSui && !hasSui) || !hasElite) {
          const flags = getSuiEliteFlags(op)
          if (needSui && (flags & 1)) hasSui = true
          if (flags & 2) hasElite = true
        }
      }
    }
    if (hasSui) derivedSuiFacilityCount++
    if (hasElite) eliteFacilities++
  }

  // Pass 1c: dormitories
  let hasDormSpecial = false
  for (let i = 0; i < dorms.length; i++) {
    const dorm = dorms[i]!
    const dLen = dorm.length
    if (dLen === 0) continue
    if (!allAlwaysActive && dormIdSet === null) dormIdSet = new Set<string>()
    let hasSui = false
    let hasElite = false
    for (let j = 0; j < dLen; j++) {
      const id = dorm[j]!
      if (dormIdSet !== null) dormIdSet.add(id)
      const op = addPresent(id)
      if (op !== undefined && ((needSui && !hasSui) || !hasElite)) {
        const flags = getSuiEliteFlags(op)
        if (needSui && (flags & 1)) hasSui = true
        if (flags & 2) hasElite = true
      }
      if (!hasDormSpecial && (id === 'char_338_iris' || id === 'char_4047_pianst' || id === 'char_245_cello' || id === 'char_4143_sensi')) {
        hasDormSpecial = true
      }
    }
    if (hasSui) derivedSuiFacilityCount++
    if (hasElite) eliteFacilities++
  }

  // Pass 1d: reception, workshop, office, training, recycle, extraWorkplace
  const scanOtherFacility = (ids: readonly string[]) => {
    const len = ids.length
    if (len === 0) return
    let hasSui = false
    let hasElite = false
    for (let i = 0; i < len; i++) {
      const op = addPresent(ids[i]!)
      if (op !== undefined && ((needSui && !hasSui) || !hasElite)) {
        const flags = getSuiEliteFlags(op)
        if (needSui && (flags & 1)) hasSui = true
        if (flags & 2) hasElite = true
      }
    }
    if (hasSui) derivedSuiFacilityCount++
    if (hasElite) eliteFacilities++
  }

  scanOtherFacility(receptionIds)
  scanOtherFacility(workshopIds)

  let whisperainOp: OperatorRecord | undefined
  let basslineOp: OperatorRecord | undefined
  let mulberryOp: OperatorRecord | undefined
  if (officeIds.length > 0) {
    let hasSui = false
    let hasElite = false
    for (let i = 0; i < officeIds.length; i++) {
      const id = officeIds[i]!
      const op = addPresent(id)
      if (op !== undefined && ((needSui && !hasSui) || !hasElite)) {
        const flags = getSuiEliteFlags(op)
        if (needSui && (flags & 1)) hasSui = true
        if (flags & 2) hasElite = true
      }
      if (id === 'char_436_whispr') whisperainOp = op
      else if (id === 'char_4109_baslin') basslineOp = op
      else if (id === 'char_473_mberry') mulberryOp = op
    }
    if (hasSui) derivedSuiFacilityCount++
    if (hasElite) eliteFacilities++
  }

  scanOtherFacility(trainingIds)

  if (recycleIdSet !== null) {
    let hasSui = false
    let hasElite = false
    for (let i = 0; i < recycleIds.length; i++) {
      const id = recycleIds[i]!
      recycleIdSet.add(id)
      const op = addPresent(id)
      if (op !== undefined && ((needSui && !hasSui) || !hasElite)) {
        const flags = getSuiEliteFlags(op)
        if (needSui && (flags & 1)) hasSui = true
        if (flags & 2) hasElite = true
      }
    }
    if (hasSui) derivedSuiFacilityCount++
    if (hasElite) eliteFacilities++
  }

  for (let i = 0; i < extraWorkplaceIds.length; i++) addPresent(extraWorkplaceIds[i]!)

  const isZeroMorale = (id: string): boolean =>
    zeroLen > 0 && (zeroMoraleSet !== null ? zeroMoraleSet.has(id) : zeroIds.includes(id))

  const isActiveFast = (id: string, useMorale: boolean): boolean => {
    if (allAlwaysActive) return true
    if (dormIdSet !== null && dormIdSet.has(id)) return true
    if (recycleIdSet !== null && recycleIdSet.has(id)) {
      const mv = useMorale ? moraleValues : undefined
      return (activeOperatorIds === undefined || activeOperatorIds.has(id))
        && !isZeroMorale(id)
        && (mv?.get(id) ?? config.operatorMorale[id] ?? 24) > 0
    }
    if (dynamicIdSet !== null && dynamicIdSet.has(id)) {
      return activeOperatorIds!.has(id)
    }
    return !isZeroMorale(id)
  }

  let assignedOperators: OperatorRecord[]
  if (allAlwaysActive) {
    assignedOperators = presentOperators.slice()
  } else {
    assignedOperators = []
    for (let i = 0; i < presentOperators.length; i++) {
      const op = presentOperators[i]!
      if (isActiveFast(op.charId, true)) assignedOperators.push(op)
    }
  }

  // Control center active resolution + special control flags in a single pass.
  let activeControlOps: OperatorRecord[]
  let duskInControl = false
  let lingInControl = false
  let lingOp: OperatorRecord | undefined
  let chyueInControl = false
  let zumamaInControl = false
  let zumamaOp: OperatorRecord | undefined
  let hasKirin = false
  let hasRathalos = false
  let hasTachankaSkill = false

  if (controlIds.length === 0) {
    activeControlOps = []
  } else if (allAlwaysActive) {
    activeControlOps = controlOps
    for (let i = 0; i < controlOps.length; i++) {
      const op = controlOps[i]!
      const id = op.charId
      if (id === 'char_2015_dusk') duskInControl = true
      else if (id === 'char_2023_ling') { lingInControl = true; lingOp = op }
      else if (id === 'char_2024_chyue') chyueInControl = true
      else if (id === 'char_416_zumama') { zumamaInControl = true; zumamaOp = op }
      const name = op.name
      if (name === '麒麟R夜刀') hasKirin = true
      else if (name === '火龙S黑角') hasRathalos = true
      else if (name === '战车' && hasBuff(op, 'control_mp_bd[010]')) hasTachankaSkill = true
    }
  } else {
    activeControlOps = []
    for (let i = 0; i < controlIds.length; i++) {
      const id = controlIds[i]!
      if (!isActiveFast(id, false)) continue
      const op = resolveOp(id)
      if (id === 'char_2015_dusk') duskInControl = true
      else if (id === 'char_2023_ling') { lingInControl = true; lingOp = op }
      else if (id === 'char_2024_chyue') chyueInControl = true
      else if (id === 'char_416_zumama') { zumamaInControl = true; zumamaOp = op }
      if (op !== undefined) {
        activeControlOps.push(op)
        const name = op.name
        if (name === '麒麟R夜刀') hasKirin = true
        else if (name === '火龙S黑角') hasRathalos = true
        else if (name === '战车' && hasBuff(op, 'control_mp_bd[010]')) hasTachankaSkill = true
      }
    }
  }

  // Room/office active checks (only for special ops actually present).
  const rosmontisActive = hasRosmontis && isActiveFast('char_391_rosmon', false)
  const ebenholzActive = hasEbenholz && isActiveFast('char_4046_ebnhlz', false)
  const pozemkaActive = pozemkaOp !== undefined && isActiveFast('char_4055_bgsnow', false) && hasBuff(pozemkaOp, 'trade_ord_line_durin[010]')
  const kiraraActive = hasKirara && isActiveFast('char_478_kirara', false)
  const wuYouActive = wuYouOp !== undefined && isActiveFast('char_455_nothin', false) && hasBuff(wuYouOp, 'trade_ord_spd_bd_n2[000]')
  const whisperainActive = whisperainOp !== undefined && isActiveFast('char_436_whispr', false) && hasBuff(whisperainOp, 'hire_spd_bd_n1[000]')
  const basslineActive = basslineOp !== undefined && isActiveFast('char_4109_baslin', false) && hasBuff(basslineOp, 'hire_spd_bd_n1_n1[300]')
  const mulberryActive = mulberryOp !== undefined && isActiveFast('char_473_mberry', false) && hasBuff(mulberryOp, 'hire_spd_bd_n1_n1[200]')

  // Perception information, dream layers, direct silent resonance, and monster cuisine.
  let perceptionValue = 0
  let dreamLayers = 0
  let perceptionDetails: string[] | null = null
  const pushPerceptionDetail = (text: string) => {
    if (perceptionDetails === null) perceptionDetails = [text]
    else perceptionDetails.push(text)
  }
  if (rosmontisActive) {
    perceptionValue += config.dormitoryOccupantCount
    pushPerceptionDetail(`迷迭香 +${config.dormitoryOccupantCount}`)
  }
  if (ebenholzActive) {
    perceptionValue += config.dormitoryOccupantCount
    pushPerceptionDetail(`黑键 +${config.dormitoryOccupantCount}`)
  }
  if (whisperainActive) {
    const whisperain = Math.max(0, config.facilities.office - 1) * 10
    perceptionValue += whisperain
    pushPerceptionDetail(`絮雨 +${whisperain}`)
  }

  let directResonanceValue = 0
  let directResonanceDetails: string[] | null = null
  const pushResonanceDetail = (text: string) => {
    if (directResonanceDetails === null) directResonanceDetails = [text]
    else directResonanceDetails.push(text)
  }
  let derivedMonsterCuisine = 0
  const dormLevels = config.facilities.dormitories
  if (hasDormSpecial) {
    for (let index = 0; index < dorms.length; index++) {
      const operatorIds = dorms[index]!
      const level = dormLevels[index] ?? 0
      let hasIris = false
      let hasCzerny = false
      let hasVirtuosa = false
      let hasSenshi = false
      for (let j = 0; j < operatorIds.length; j++) {
        const id = operatorIds[j]!
        if (id === 'char_338_iris') hasIris = true
        else if (id === 'char_4047_pianst') hasCzerny = true
        else if (id === 'char_245_cello') hasVirtuosa = true
        else if (id === 'char_4143_sensi') hasSenshi = true
      }
      if (hasIris && isActiveFast('char_338_iris', false)) {
        const irisOp = resolveOp('char_338_iris')
        if (hasBuff(irisOp, 'dorm_rec_bd_n1_n2[000]')) {
          dreamLayers += level
          if (hasBuff(irisOp, 'dorm_rec_bd_n1[000]')) {
            perceptionValue += level
            pushPerceptionDetail(`爱丽丝 +${level}`)
          }
        }
      }
      if (hasCzerny && isActiveFast('char_4047_pianst', false) && hasBuff(resolveOp('char_4047_pianst'), 'dorm_rec_bd_n1[100]')) {
        perceptionValue += level
        pushPerceptionDetail(`车尔尼 +${level}`)
      }
      if (hasVirtuosa && isActiveFast('char_245_cello', false)) {
        let amount = 0
        if (operatorIds.length <= 1) {
          if (operatorIds.length === 1 && resolveOp(operatorIds[0]!) !== undefined) amount = 1
        } else {
          const seen = new Set<string>()
          for (let j = 0; j < operatorIds.length; j++) {
            const id = operatorIds[j]!
            if (!seen.has(id) && resolveOp(id) !== undefined) {
              seen.add(id)
              amount++
            }
          }
        }
        directResonanceValue += amount
        pushResonanceDetail(`塑心 +${amount}`)
      }
      if (hasSenshi && hasBuff(resolveOp('char_4143_sensi'), 'dorm_rec_bd_dungeon[000]') && isActiveFast('char_4143_sensi', false)) {
        derivedMonsterCuisine += level
      }
    }
  }
  if (basslineActive) {
    const amount = Math.max(0, config.facilities.office - 1) * 15
    directResonanceValue += amount
    pushResonanceDetail(`深律 +${amount}`)
  }

  const moraleOf = (id: string) => moraleValues?.get(id) ?? config.operatorMorale[id] ?? 24
  if (duskInControl && moraleOf('char_2015_dusk') > 12) {
    perceptionValue += 10
    pushPerceptionDetail('夕 +10')
  }
  const lingHasSkill = lingInControl && hasBuff(lingOp, 'control_costToBD[000]')
  if (lingHasSkill && moraleOf('char_2023_ling') <= 12) {
    perceptionValue += 10
    pushPerceptionDetail('令 +10')
  }

  const perceptionDetailsFinal: readonly string[] = perceptionDetails ?? EMPTY_STRINGS
  const directResonanceDetailsFinal: readonly string[] = directResonanceDetails ?? EMPTY_STRINGS
  const silentResonanceDetails: readonly string[] = ebenholzActive
    ? (directResonanceDetails === null
        ? perceptionDetailsFinal
        : perceptionDetails === null
          ? directResonanceDetailsFinal
          : [...perceptionDetails, ...directResonanceDetails])
    : directResonanceDetailsFinal

  const perceptionInformation = resource(perceptionValue, 0, perceptionDetailsFinal)
  const thoughtChain = resource(
    rosmontisActive ? perceptionValue : 0,
    effRes.manufacturePerceptionInformation,
    perceptionDetailsFinal,
  )
  const silentResonance = resource(
    (ebenholzActive ? perceptionValue : 0) + directResonanceValue,
    effRes.tradingPerceptionInformation,
    silentResonanceDetails,
  )

  // Gold production lines.
  let derivedAdditionalGoldLines = 0
  if (pozemkaActive) {
    for (let i = 0; i < presentOperators.length && derivedAdditionalGoldLines < 4; i++) {
      if (hasRiicTag(presentOperators[i]!, 'durin')) derivedAdditionalGoldLines++
    }
  }
  const derivedKiraraGoldLines = kiraraActive
    ? Math.floor(physicalGoldLines / (hasBuff(kiraraOp, 'trade_ord_line_gold[010]') ? 2 : 4)) * 2
    : 0
  const configuredAdditionalGoldLines = effRes.additionalGoldProductionLines
  const additionalGoldLines = configuredAdditionalGoldLines > 0
    ? configuredAdditionalGoldLines
    : derivedAdditionalGoldLines + derivedKiraraGoldLines
  const goldDetails: readonly string[] =
    derivedAdditionalGoldLines === 0 &&
    derivedKiraraGoldLines === 0 &&
    additionalGoldLines === 0 &&
    physicalGoldLines < DEFAULT_GOLD_DETAILS.length
      ? DEFAULT_GOLD_DETAILS[physicalGoldLines]!
      : [
          `实体赤金线 ${physicalGoldLines}`,
          `鸿雪虚拟线 ${derivedAdditionalGoldLines}`,
          `绮良虚拟线 ${derivedKiraraGoldLines}`,
          `额外赤金线合计 ${additionalGoldLines}`,
        ]
  const goldProductionLines = resource(
    physicalGoldLines + derivedAdditionalGoldLines + derivedKiraraGoldLines,
    configuredAdditionalGoldLines > 0 ? physicalGoldLines + configuredAdditionalGoldLines : 0,
    goldDetails,
  )

  // Worldly fireworks (only compute derived if not overridden).
  let worldlyFireworks = effRes.worldlyFireworks
  if (worldlyFireworks <= 0) {
    let wf = 0
    if (lingHasSkill && moraleOf('char_2023_ling') > 12) wf += 15
    if (duskInControl && moraleOf('char_2015_dusk') <= 12) wf += 15
    if (chyueInControl) {
      let suiCount = 0
      const countSui = (ids: readonly string[]) => {
        for (let i = 0; i < ids.length && suiCount < 5; i++) {
          const id = ids[i]!
          if (!isActiveFast(id, true)) continue
          const op = resolveOp(id)
          if (op !== undefined && (getSuiEliteFlags(op) & 1)) suiCount++
        }
      }
      countSui(controlIds)
      for (let i = 0; i < rooms.length && suiCount < 5; i++) countSui(rooms[i]!.operatorIds)
      if (suiCount < 5) countSui(receptionIds)
      if (suiCount < 5) countSui(workshopIds)
      if (suiCount < 5) countSui(officeIds)
      if (suiCount < 5) countSui(trainingIds)
      if (suiCount < 5 && recycleIds.length > 0) countSui(recycleIds)
      wf += suiCount * 5
    }
    if (mulberryActive) wf += Math.max(0, config.facilities.office - 1) * 10
    if (wuYouActive) wf += config.dormitoryOccupantCount
    worldlyFireworks = wf
  }

  // Control resources (woodCatnip, ursuSpecialDrink).
  let woodCatnip = hasKirin ? 8 : 0
  if (hasRathalos) {
    let mhCount = 0
    for (let i = 0; i < controlOps.length; i++) {
      if (hasRiicTag(controlOps[i]!, 'monsterHunter')) mhCount++
    }
    woodCatnip += mhCount * 2
  }
  let ursuSpecialDrink = 0
  if (hasTachankaSkill) {
    for (let i = 0; i < controlOps.length; i++) {
      if (matchesRiicIdentity(controlOps[i]!, 'teamId', 'student')) ursuSpecialDrink++
    }
  }

  // Central manufacture bonus.
  const centralManufacture = activeControlOps.length > 0
    ? evaluateCentralManufactureBonus(
        config,
        activeControlOps,
        (id) => isActiveFast(id, false),
        manufactureRoomCount,
        tradeStationCount + powerRoomCount,
      )
    : { value: 0, details: EMPTY_STRINGS, unquantifiedSkills: EMPTY_STRINGS }

  // Effective power stations.
  let greyBonus = 0
  if (
    greyRoom !== undefined &&
    isActiveFast('char_1027_greyy2', false) &&
    hasBuff(greyy2Op, 'power_count[000]')
  ) {
    let activePlatformInOtherRoom = false
    for (let i = 0; i < rooms.length && !activePlatformInOtherRoom; i++) {
      const room = rooms[i]!
      if (room.type !== 'power' || room.id === greyRoom.id) continue
      const opIds = room.operatorIds
      for (let j = 0; j < opIds.length; j++) {
        const id = opIds[j]!
        if (WORK_PLATFORM_IDS.has(id) && isActiveFast(id, false)) {
          activePlatformInOtherRoom = true
          break
        }
      }
    }
    if (!activePlatformInOtherRoom) greyBonus = 1
  }
  const eunectesBonus =
    zumamaInControl &&
    hasBuff(zumamaOp, 'control_pow_bot[000]') &&
    medic2InPower
      ? 2
      : 0
  const effectivePowerStations: EffectivePowerStations = {
    count: powerRoomCount + greyBonus + eunectesBonus,
    physical: powerRoomCount,
    greyBonus,
    eunectesBonus,
  }

  // Facility level total.
  let dormLevelSum = 0
  for (let i = 0; i < dormLevels.length; i++) dormLevelSum += dormLevels[i]!
  const facilities = config.facilities
  const facilityLevels =
    (facilities.central ?? 5) +
    roomsLevelSum +
    facilities.reception +
    facilities.office +
    facilities.training +
    facilities.workshop +
    (facilities.recycle ?? 0) +
    dormLevelSum

  const trainingExtra = effRes.trainingOperatorIds
  const trainingOperatorIds: readonly string[] = trainingExtra.length > 0
    ? [...trainingIds, ...trainingExtra]
    : trainingIds.length > 0
      ? [...trainingIds]
      : EMPTY_STRINGS

  return {
    presentOperators,
    assignedOperators,
    woodCatnip,
    ursuSpecialDrink,
    eliteFacilities,
    dreamLayers,
    perceptionInformation,
    thoughtChain,
    silentResonance,
    goldProductionLines,
    physicalGoldProductionLines: physicalGoldLines,
    durinGoldProductionLines: derivedAdditionalGoldLines,
    engineeringRobots: Math.min(64, facilityLevels),
    effectivePowerStations,
    tradeStationCount,
    monsterCuisine: effRes.monsterCuisine > 0
      ? effRes.monsterCuisine
      : derivedMonsterCuisine,
    worldlyFireworks,
    suiFacilities: needSui ? derivedSuiFacilityCount : effRes.suiFacilities,
    droneCapacity: effRes.droneCapacity,
    trainingOperatorIds,
    centralManufactureBonus: centralManufacture.value,
    centralManufactureDetails: centralManufacture.details,
    unquantifiedControlSkills: centralManufacture.unquantifiedSkills,
  }
}
