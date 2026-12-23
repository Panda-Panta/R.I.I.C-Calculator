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
const EMPTY_OPS: readonly OperatorRecord[] = []
const CENTRAL_MANU_DETAILS_2: readonly string[] = ['控制中枢：全局制造 +2%（同类取最高）']
const CENTRAL_MANU_DETAILS_3: readonly string[] = ['控制中枢：全局制造 +3%（同类取最高）']
const ZERO_RESOURCE: GlobalResourceValue = {
  derived: 0,
  override: null,
  effective: 0,
  details: EMPTY_STRINGS,
}
const DEFAULT_GOLD_DETAILS: readonly (readonly string[])[] = Array.from({ length: 10 }, (_, n) => [
  `实体赤金线 ${n}`,
  '鸿雪虚拟线 0',
  '绮良虚拟线 0',
  '额外赤金线合计 0',
])
const DEFAULT_GOLD_RESOURCES: readonly GlobalResourceValue[] = Array.from({ length: 10 }, (_, n) => ({
  derived: n,
  override: null,
  effective: n,
  details: DEFAULT_GOLD_DETAILS[n]!,
}))
const DEFAULT_POWER_STATIONS: readonly EffectivePowerStations[] = Array.from({ length: 10 }, (_, n) => ({
  count: n,
  physical: n,
  greyBonus: 0,
  eunectesBonus: 0,
}))

const SUI_ELITE_BY_NAME = new Map<string, number>()
for (const op of OPERATOR_MAP.values()) {
  const flags = (matchesRiicIdentity(op, 'groupId', 'sui') ? 1 : 0)
    | (matchesRiicIdentity(op, 'groupId', 'elite') ? 2 : 0)
  SUI_ELITE_BY_NAME.set(op.name, flags)
}

function getSuiEliteFlags(op: OperatorRecord): number {
  const known = SUI_ELITE_BY_NAME.get(op.name)
  if (known !== undefined) return known
  return (matchesRiicIdentity(op, 'groupId', 'sui') ? 1 : 0)
    | (matchesRiicIdentity(op, 'groupId', 'elite') ? 2 : 0)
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

// Per-operator compiled central manufacture effect code:
// 0 = none, >0 = unconditional static %, -1 = lgd (+3), -2 = mh (+2), -3 = robots (+2), -4 = wang (+2), -99 = multi/fallback
const operatorCentralManuCache = new WeakMap<OperatorRecord, number>()

function getOperatorCentralManuCode(op: OperatorRecord): number {
  let code = operatorCentralManuCache.get(op)
  if (code !== undefined) return code
  const isWang = op.charId === 'char_2027_wang'
  const skills = op.skills
  let staticMax = 0
  let condCode = 0
  let condCount = 0
  for (let si = 0; si < skills.length; si++) {
    const skill = skills[si]!
    if (skill.roomType !== 'CONTROL') continue
    const buffId = skill.buffId
    if (buffId === 'control_prod_spd[000]' || buffId === 'control_prod_spd[1000]') {
      if (2 > staticMax) staticMax = 2
    } else if (buffId === 'control_token_prod_spd3[000]') {
      condCode = -1; condCount++
    } else if (buffId === 'control_token_prod_spd2[000]') {
      condCode = -2; condCount++
    } else if (buffId === 'control_token_prod_spd[000]') {
      condCode = -3; condCount++
    } else if (isWang) {
      condCode = -4; condCount++
    } else {
      const parsed = getParsedCentralManuSkill(skill)
      if (parsed.kind === 'static' && parsed.value > staticMax) staticMax = parsed.value
    }
  }
  if (condCount === 0) {
    code = staticMax
  } else if (condCount === 1 && staticMax === 0) {
    code = condCode
  } else {
    code = -99
  }
  operatorCentralManuCache.set(op, code)
  return code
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

function centralManufactureDetailsFor(staticMax: number): readonly string[] {
  return staticMax === 0
    ? EMPTY_STRINGS
    : staticMax === 2
      ? CENTRAL_MANU_DETAILS_2
      : staticMax === 3
        ? CENTRAL_MANU_DETAILS_3
        : [`控制中枢：全局制造 +${staticMax}%（同类取最高）`]
}

function countActivePowerRobots(
  config: AppConfig,
  activeOperatorIds: ReadonlySet<string> | undefined,
  zeroIds: readonly string[],
  zeroMoraleSet: ReadonlySet<string> | null,
  hasOverlap: boolean,
): number {
  let activeRobotCount = 0
  const rooms = config.rooms
  const zeroLen = zeroIds.length
  for (let ri = 0; ri < rooms.length && activeRobotCount < 2; ri++) {
    const r = rooms[ri]!
    if (r.type !== 'power') continue
    const opIds = r.operatorIds
    for (let j = 0; j < opIds.length && activeRobotCount < 2; j++) {
      const id = opIds[j]!
      const active = hasOverlap
        ? isActiveStandalone(id, config, activeOperatorIds)
        : activeOperatorIds !== undefined
          ? activeOperatorIds.has(id)
          : zeroLen === 0 || (zeroMoraleSet !== null ? !zeroMoraleSet.has(id) : !zeroIds.includes(id))
      if (!active) continue
      const op = OPERATOR_MAP.get(id)
      if ((op !== undefined && hasRiicTag(op, 'workPlatform')) || WORK_PLATFORM_IDS.has(id)) {
        activeRobotCount++
      }
    }
  }
  return activeRobotCount
}

function evaluateCentralManufactureBonusValue(
  config: AppConfig,
  controlOperators: readonly OperatorRecord[],
  activeOperatorIds: ReadonlySet<string> | undefined,
  zeroIds: readonly string[],
  zeroMoraleSet: ReadonlySet<string> | null,
  hasOverlap: boolean,
  manufactureRoomCount: number,
  externalRoomCount: number,
): number {
  let staticMax = 0
  const controlLen = controlOperators.length

  for (let oi = 0; oi < controlLen; oi++) {
    const operator = controlOperators[oi]!
    const code = getOperatorCentralManuCode(operator)
    if (code === 0) continue
    if (code > 0) {
      if (code > staticMax) staticMax = code
      continue
    }
    if (code === -1) {
      if (staticMax < 3) {
        for (let k = 0; k < controlLen; k++) {
          const other = controlOperators[k]!
          if (other.charId !== 'char_1044_hsgma2' && matchesRiicIdentity(other, 'groupId', 'lgd')) {
            staticMax = 3
            break
          }
        }
      }
      continue
    }
    if (code === -2) {
      if (staticMax < 2) {
        for (let k = 0; k < controlLen; k++) {
          const other = controlOperators[k]!
          if (other.charId !== operator.charId && hasRiicTag(other, 'monsterHunter')) {
            staticMax = 2
            break
          }
        }
      }
      continue
    }
    if (code === -3) {
      if (staticMax < 2 && countActivePowerRobots(config, activeOperatorIds, zeroIds, zeroMoraleSet, hasOverlap) >= 2) {
        staticMax = 2
      }
      continue
    }
    if (code === -4) {
      if (manufactureRoomCount > externalRoomCount && 2 > staticMax) staticMax = 2
      continue
    }
    // Fallback for multi-skill operators (code === -99)
    const isWang = operator.charId === 'char_2027_wang'
    const skills = operator.skills
    for (let si = 0; si < skills.length; si++) {
      const skill = skills[si]!
      if (skill.roomType !== 'CONTROL') continue
      const buffId = skill.buffId
      if (buffId === 'control_prod_spd[000]' || buffId === 'control_prod_spd[1000]') {
        if (2 > staticMax) staticMax = 2
      } else if (buffId === 'control_token_prod_spd3[000]') {
        for (let k = 0; k < controlLen; k++) {
          const other = controlOperators[k]!
          if (other.charId !== 'char_1044_hsgma2' && matchesRiicIdentity(other, 'groupId', 'lgd')) {
            if (3 > staticMax) staticMax = 3
            break
          }
        }
      } else if (buffId === 'control_token_prod_spd2[000]') {
        for (let k = 0; k < controlLen; k++) {
          const other = controlOperators[k]!
          if (other.charId !== operator.charId && hasRiicTag(other, 'monsterHunter')) {
            if (2 > staticMax) staticMax = 2
            break
          }
        }
      } else if (buffId === 'control_token_prod_spd[000]') {
        if (countActivePowerRobots(config, activeOperatorIds, zeroIds, zeroMoraleSet, hasOverlap) >= 2 && 2 > staticMax) {
          staticMax = 2
        }
      } else if (isWang) {
        if (manufactureRoomCount > externalRoomCount && 2 > staticMax) staticMax = 2
      } else {
        const parsed = getParsedCentralManuSkill(skill)
        if (parsed.kind === 'static' && parsed.value > staticMax) staticMax = parsed.value
      }
    }
  }

  return staticMax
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
  const value = evaluateCentralManufactureBonusValue(
    config,
    controlOperators,
    activeOperatorIds,
    config.zeroMoraleOperatorIds,
    null,
    true,
    manufactureRoomCount,
    externalRoomCount,
  )
  return { value, details: centralManufactureDetailsFor(value), unquantifiedSkills: EMPTY_STRINGS }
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
  const operatorMorale = config.operatorMorale

  const zeroIds = config.zeroMoraleOperatorIds
  const zeroLen = zeroIds.length
  const zeroMoraleSet = zeroLen > 4 ? new Set<string>(zeroIds) : null
  const hasActiveSet = activeOperatorIds !== undefined

  const presentIdSet = new Set<string>()
  const presentOperators: OperatorRecord[] = []
  // Lazily forked from presentOperators on the first inactive present operator.
  let assignedOperators: OperatorRecord[] | null = null
  let hasOverlap = false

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
  let rosmontisActive = false
  let hasEbenholz = false
  let ebenholzActive = false
  let pozemkaOp: OperatorRecord | undefined
  let pozemkaActive = false
  let hasKirara = false
  let kiraraOp: OperatorRecord | undefined
  let kiraraActive = false
  let wuYouOp: OperatorRecord | undefined
  let wuYouActive = false
  let greyRoom: OutputRoom | undefined
  let greyy2Op: OperatorRecord | undefined
  let greyy2Active = false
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
    const opLen = opIds.length
    if (opLen === 0) continue
    let hasSui = false
    let hasElite = false
    for (let j = 0; j < opLen; j++) {
      const id = opIds[j]!
      const prevSize = presentIdSet.size
      presentIdSet.add(id)
      const isNew = presentIdSet.size > prevSize
      if (!isNew) hasOverlap = true
      const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
      const isActive = hasActiveSet
        ? activeOperatorIds.has(id)
        : (zeroLen === 0 || (zeroMoraleSet !== null ? !zeroMoraleSet.has(id) : !zeroIds.includes(id)))
      if (op !== undefined) {
        if (isNew) {
          if (isActive) {
            presentOperators.push(op)
            if (assignedOperators !== null) assignedOperators.push(op)
          } else {
            if (assignedOperators === null) assignedOperators = presentOperators.slice()
            presentOperators.push(op)
          }
        }
        if ((needSui && !hasSui) || !hasElite) {
          const flags = getSuiEliteFlags(op)
          if (needSui && (flags & 1)) hasSui = true
          if (flags & 2) hasElite = true
        }
      }
      if (type === 'manufacture') {
        if (id === 'char_391_rosmon') { hasRosmontis = true; rosmontisActive = isActive }
      } else if (type === 'trading') {
        if (id === 'char_4046_ebnhlz') { hasEbenholz = true; ebenholzActive = isActive }
        else if (id === 'char_4055_bgsnow') {
          pozemkaOp = op
          pozemkaActive = isActive && op !== undefined && hasBuff(op, 'trade_ord_line_durin[010]')
        } else if (id === 'char_478_kirara') { hasKirara = true; kiraraOp = op; kiraraActive = isActive }
        else if (id === 'char_455_nothin') {
          wuYouOp = op
          wuYouActive = isActive && op !== undefined && hasBuff(op, 'trade_ord_spd_bd_n2[000]')
        }
      } else if (type === 'power') {
        if (greyRoom === undefined && id === 'char_1027_greyy2') { greyRoom = room; greyy2Op = op; greyy2Active = isActive }
        if (id === 'char_285_medic2' && op !== undefined) medic2InPower = true
      }
    }
    if (hasSui) derivedSuiFacilityCount++
    if (hasElite) eliteFacilities++
  }

  // Pass 1b: control center (resolves activeControlOps + special flags in the same pass)
  let controlOps: OperatorRecord[] = EMPTY_OPS as OperatorRecord[]
  let activeControlOps: OperatorRecord[] | null = null
  let duskInControl = false
  let lingInControl = false
  let lingOp: OperatorRecord | undefined
  let chyueInControl = false
  let zumamaInControl = false
  let zumamaOp: OperatorRecord | undefined
  let hasKirin = false
  let hasRathalos = false
  let hasTachankaSkill = false

  if (controlIds.length > 0) {
    controlOps = []
    let hasSui = false
    let hasElite = false
    for (let i = 0; i < controlIds.length; i++) {
      const id = controlIds[i]!
      const prevSize = presentIdSet.size
      presentIdSet.add(id)
      const isNew = presentIdSet.size > prevSize
      if (!isNew) hasOverlap = true
      const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
      const isActive = hasActiveSet
        ? activeOperatorIds.has(id)
        : (zeroLen === 0 || (zeroMoraleSet !== null ? !zeroMoraleSet.has(id) : !zeroIds.includes(id)))
      if (op !== undefined) {
        if (isNew) {
          if (isActive) {
            presentOperators.push(op)
            if (assignedOperators !== null) assignedOperators.push(op)
          } else {
            if (assignedOperators === null) assignedOperators = presentOperators.slice()
            presentOperators.push(op)
          }
        }
        if (isActive) {
          controlOps.push(op)
          if (activeControlOps !== null) activeControlOps.push(op)
          const name = op.name
          if (name === '麒麟R夜刀') hasKirin = true
          else if (name === '火龙S黑角') hasRathalos = true
          else if (name === '战车' && hasBuff(op, 'control_mp_bd[010]')) hasTachankaSkill = true
        } else {
          if (activeControlOps === null) activeControlOps = controlOps.slice()
          controlOps.push(op)
        }
        if ((needSui && !hasSui) || !hasElite) {
          const flags = getSuiEliteFlags(op)
          if (needSui && (flags & 1)) hasSui = true
          if (flags & 2) hasElite = true
        }
      }
      if (isActive) {
        if (id === 'char_2015_dusk') duskInControl = true
        else if (id === 'char_2023_ling') { lingInControl = true; lingOp = op }
        else if (id === 'char_2024_chyue') chyueInControl = true
        else if (id === 'char_416_zumama') { zumamaInControl = true; zumamaOp = op }
      }
    }
    if (hasSui) derivedSuiFacilityCount++
    if (hasElite) eliteFacilities++
  }

  // Pass 1c: dormitories (exhaustion never disables resting dorm occupants)
  let hasDormSpecial = false
  for (let i = 0; i < dorms.length; i++) {
    const dorm = dorms[i]!
    const dLen = dorm.length
    if (dLen === 0) continue
    let hasSui = false
    let hasElite = false
    for (let j = 0; j < dLen; j++) {
      const id = dorm[j]!
      const prevSize = presentIdSet.size
      presentIdSet.add(id)
      const isNew = presentIdSet.size > prevSize
      if (!isNew) hasOverlap = true
      const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
      if (op !== undefined) {
        if (isNew) {
          presentOperators.push(op)
          if (assignedOperators !== null) assignedOperators.push(op)
        }
        if ((needSui && !hasSui) || !hasElite) {
          const flags = getSuiEliteFlags(op)
          if (needSui && (flags & 1)) hasSui = true
          if (flags & 2) hasElite = true
        }
      }
      if (!hasDormSpecial && (id === 'char_338_iris' || id === 'char_4047_pianst' || id === 'char_245_cello' || id === 'char_4143_sensi')) {
        hasDormSpecial = true
      }
    }
    if (hasSui) derivedSuiFacilityCount++
    if (hasElite) eliteFacilities++
  }

  // Pass 1d: reception, workshop, office, training, recycle, extraWorkplace
  if (receptionIds.length > 0) {
    let hasSui = false
    let hasElite = false
    for (let i = 0; i < receptionIds.length; i++) {
      const id = receptionIds[i]!
      const prevSize = presentIdSet.size
      presentIdSet.add(id)
      const isNew = presentIdSet.size > prevSize
      if (!isNew) hasOverlap = true
      const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
      if (op !== undefined) {
        if (isNew) {
          const isActive = zeroLen === 0 || (zeroMoraleSet !== null ? !zeroMoraleSet.has(id) : !zeroIds.includes(id))
          if (isActive) {
            presentOperators.push(op)
            if (assignedOperators !== null) assignedOperators.push(op)
          } else {
            if (assignedOperators === null) assignedOperators = presentOperators.slice()
            presentOperators.push(op)
          }
        }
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

  if (workshopIds.length > 0) {
    let hasSui = false
    let hasElite = false
    for (let i = 0; i < workshopIds.length; i++) {
      const id = workshopIds[i]!
      const prevSize = presentIdSet.size
      presentIdSet.add(id)
      const isNew = presentIdSet.size > prevSize
      if (!isNew) hasOverlap = true
      const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
      if (op !== undefined) {
        if (isNew) {
          const isActive = zeroLen === 0 || (zeroMoraleSet !== null ? !zeroMoraleSet.has(id) : !zeroIds.includes(id))
          if (isActive) {
            presentOperators.push(op)
            if (assignedOperators !== null) assignedOperators.push(op)
          } else {
            if (assignedOperators === null) assignedOperators = presentOperators.slice()
            presentOperators.push(op)
          }
        }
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

  let whisperainOp: OperatorRecord | undefined
  let whisperainActive = false
  let basslineOp: OperatorRecord | undefined
  let basslineActive = false
  let mulberryOp: OperatorRecord | undefined
  let mulberryActive = false
  if (officeIds.length > 0) {
    let hasSui = false
    let hasElite = false
    for (let i = 0; i < officeIds.length; i++) {
      const id = officeIds[i]!
      const prevSize = presentIdSet.size
      presentIdSet.add(id)
      const isNew = presentIdSet.size > prevSize
      if (!isNew) hasOverlap = true
      const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
      const isActive = zeroLen === 0 || (zeroMoraleSet !== null ? !zeroMoraleSet.has(id) : !zeroIds.includes(id))
      if (op !== undefined) {
        if (isNew) {
          if (isActive) {
            presentOperators.push(op)
            if (assignedOperators !== null) assignedOperators.push(op)
          } else {
            if (assignedOperators === null) assignedOperators = presentOperators.slice()
            presentOperators.push(op)
          }
        }
        if ((needSui && !hasSui) || !hasElite) {
          const flags = getSuiEliteFlags(op)
          if (needSui && (flags & 1)) hasSui = true
          if (flags & 2) hasElite = true
        }
      }
      if (id === 'char_436_whispr') {
        whisperainOp = op
        whisperainActive = isActive && op !== undefined && hasBuff(op, 'hire_spd_bd_n1[000]')
      } else if (id === 'char_4109_baslin') {
        basslineOp = op
        basslineActive = isActive && op !== undefined && hasBuff(op, 'hire_spd_bd_n1_n1[300]')
      } else if (id === 'char_473_mberry') {
        mulberryOp = op
        mulberryActive = isActive && op !== undefined && hasBuff(op, 'hire_spd_bd_n1_n1[200]')
      }
    }
    if (hasSui) derivedSuiFacilityCount++
    if (hasElite) eliteFacilities++
  }

  if (trainingIds.length > 0) {
    let hasSui = false
    let hasElite = false
    for (let i = 0; i < trainingIds.length; i++) {
      const id = trainingIds[i]!
      const prevSize = presentIdSet.size
      presentIdSet.add(id)
      const isNew = presentIdSet.size > prevSize
      if (!isNew) hasOverlap = true
      const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
      if (op !== undefined) {
        if (isNew) {
          const isActive = zeroLen === 0 || (zeroMoraleSet !== null ? !zeroMoraleSet.has(id) : !zeroIds.includes(id))
          if (isActive) {
            presentOperators.push(op)
            if (assignedOperators !== null) assignedOperators.push(op)
          } else {
            if (assignedOperators === null) assignedOperators = presentOperators.slice()
            presentOperators.push(op)
          }
        }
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

  if (recycleIds.length > 0) {
    let hasSui = false
    let hasElite = false
    for (let i = 0; i < recycleIds.length; i++) {
      const id = recycleIds[i]!
      const prevSize = presentIdSet.size
      presentIdSet.add(id)
      const isNew = presentIdSet.size > prevSize
      if (!isNew) hasOverlap = true
      const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
      if (op !== undefined) {
        if (isNew) {
          const isActive =
            (!hasActiveSet || activeOperatorIds.has(id)) &&
            (zeroLen === 0 || (zeroMoraleSet !== null ? !zeroMoraleSet.has(id) : !zeroIds.includes(id))) &&
            (moraleValues?.get(id) ?? operatorMorale[id] ?? 24) > 0
          if (isActive) {
            presentOperators.push(op)
            if (assignedOperators !== null) assignedOperators.push(op)
          } else {
            if (assignedOperators === null) assignedOperators = presentOperators.slice()
            presentOperators.push(op)
          }
        }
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

  for (let i = 0; i < extraWorkplaceIds.length; i++) {
    const id = extraWorkplaceIds[i]!
    const prevSize = presentIdSet.size
    presentIdSet.add(id)
    const isNew = presentIdSet.size > prevSize
    if (!isNew) hasOverlap = true
    if (isNew) {
      const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
      if (op !== undefined) {
        const isActive = zeroLen === 0 || (zeroMoraleSet !== null ? !zeroMoraleSet.has(id) : !zeroIds.includes(id))
        if (isActive) {
          presentOperators.push(op)
          if (assignedOperators !== null) assignedOperators.push(op)
        } else {
          if (assignedOperators === null) assignedOperators = presentOperators.slice()
          presentOperators.push(op)
        }
      }
    }
  }

  let resolvedActiveControlOps: readonly OperatorRecord[] = activeControlOps ?? controlOps
  let resolvedAssignedOperators: readonly OperatorRecord[] = assignedOperators ?? presentOperators

  // Rare fallback when an operator ID appears in more than one facility simultaneously:
  // re-apply exact isActiveStandalone precedence (dorm > recycle > dynamic > static).
  if (hasOverlap) {
    const recomputedAssigned: OperatorRecord[] = []
    for (let i = 0; i < presentOperators.length; i++) {
      const op = presentOperators[i]!
      if (isActiveStandalone(op.charId, config, activeOperatorIds, moraleValues)) {
        recomputedAssigned.push(op)
      }
    }
    resolvedAssignedOperators = recomputedAssigned

    const recomputedControl: OperatorRecord[] = []
    duskInControl = false
    lingInControl = false
    lingOp = undefined
    chyueInControl = false
    zumamaInControl = false
    zumamaOp = undefined
    hasKirin = false
    hasRathalos = false
    hasTachankaSkill = false
    for (let i = 0; i < controlIds.length; i++) {
      const id = controlIds[i]!
      if (!isActiveStandalone(id, config, activeOperatorIds)) continue
      const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
      if (id === 'char_2015_dusk') duskInControl = true
      else if (id === 'char_2023_ling') { lingInControl = true; lingOp = op }
      else if (id === 'char_2024_chyue') chyueInControl = true
      else if (id === 'char_416_zumama') { zumamaInControl = true; zumamaOp = op }
      if (op !== undefined) {
        recomputedControl.push(op)
        const name = op.name
        if (name === '麒麟R夜刀') hasKirin = true
        else if (name === '火龙S黑角') hasRathalos = true
        else if (name === '战车' && hasBuff(op, 'control_mp_bd[010]')) hasTachankaSkill = true
      }
    }
    resolvedActiveControlOps = recomputedControl

    rosmontisActive = hasRosmontis && isActiveStandalone('char_391_rosmon', config, activeOperatorIds)
    ebenholzActive = hasEbenholz && isActiveStandalone('char_4046_ebnhlz', config, activeOperatorIds)
    pozemkaActive = pozemkaOp !== undefined && isActiveStandalone('char_4055_bgsnow', config, activeOperatorIds) && hasBuff(pozemkaOp, 'trade_ord_line_durin[010]')
    kiraraActive = hasKirara && isActiveStandalone('char_478_kirara', config, activeOperatorIds)
    wuYouActive = wuYouOp !== undefined && isActiveStandalone('char_455_nothin', config, activeOperatorIds) && hasBuff(wuYouOp, 'trade_ord_spd_bd_n2[000]')
    whisperainActive = whisperainOp !== undefined && isActiveStandalone('char_436_whispr', config, activeOperatorIds) && hasBuff(whisperainOp, 'hire_spd_bd_n1[000]')
    basslineActive = basslineOp !== undefined && isActiveStandalone('char_4109_baslin', config, activeOperatorIds) && hasBuff(basslineOp, 'hire_spd_bd_n1_n1[300]')
    mulberryActive = mulberryOp !== undefined && isActiveStandalone('char_473_mberry', config, activeOperatorIds) && hasBuff(mulberryOp, 'hire_spd_bd_n1_n1[200]')
    if (greyRoom !== undefined) {
      greyy2Active = isActiveStandalone('char_1027_greyy2', config, activeOperatorIds)
    }
  }

  // Perception information, dream layers, direct silent resonance, and monster cuisine.
  let perceptionValue = 0
  let dreamLayers = 0
  let perceptionDetails: string[] | null = null
  if (rosmontisActive) {
    perceptionValue += config.dormitoryOccupantCount
    perceptionDetails = [`迷迭香 +${config.dormitoryOccupantCount}`]
  }
  if (ebenholzActive) {
    perceptionValue += config.dormitoryOccupantCount
    const text = `黑键 +${config.dormitoryOccupantCount}`
    if (perceptionDetails === null) perceptionDetails = [text]
    else perceptionDetails.push(text)
  }
  if (whisperainActive) {
    const whisperain = Math.max(0, config.facilities.office - 1) * 10
    perceptionValue += whisperain
    const text = `絮雨 +${whisperain}`
    if (perceptionDetails === null) perceptionDetails = [text]
    else perceptionDetails.push(text)
  }

  let directResonanceValue = 0
  let directResonanceDetails: string[] | null = null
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
      if (hasIris) {
        const irisOp = records !== undefined ? (records['char_338_iris'] ?? OPERATOR_MAP.get('char_338_iris')) : OPERATOR_MAP.get('char_338_iris')
        if (hasBuff(irisOp, 'dorm_rec_bd_n1_n2[000]')) {
          dreamLayers += level
          if (hasBuff(irisOp, 'dorm_rec_bd_n1[000]')) {
            perceptionValue += level
            const text = `爱丽丝 +${level}`
            if (perceptionDetails === null) perceptionDetails = [text]
            else perceptionDetails.push(text)
          }
        }
      }
      if (hasCzerny) {
        const czernyOp = records !== undefined ? (records['char_4047_pianst'] ?? OPERATOR_MAP.get('char_4047_pianst')) : OPERATOR_MAP.get('char_4047_pianst')
        if (hasBuff(czernyOp, 'dorm_rec_bd_n1[100]')) {
          perceptionValue += level
          const text = `车尔尼 +${level}`
          if (perceptionDetails === null) perceptionDetails = [text]
          else perceptionDetails.push(text)
        }
      }
      if (hasVirtuosa) {
        let amount = 0
        if (operatorIds.length <= 1) {
          if (operatorIds.length === 1) {
            const id0 = operatorIds[0]!
            if ((records !== undefined ? (records[id0] ?? OPERATOR_MAP.get(id0)) : OPERATOR_MAP.get(id0)) !== undefined) amount = 1
          }
        } else {
          const seen = new Set<string>()
          for (let j = 0; j < operatorIds.length; j++) {
            const id = operatorIds[j]!
            if (!seen.has(id) && (records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)) !== undefined) {
              seen.add(id)
              amount++
            }
          }
        }
        directResonanceValue += amount
        const text = `塑心 +${amount}`
        if (directResonanceDetails === null) directResonanceDetails = [text]
        else directResonanceDetails.push(text)
      }
      if (hasSenshi) {
        const senshiOp = records !== undefined ? (records['char_4143_sensi'] ?? OPERATOR_MAP.get('char_4143_sensi')) : OPERATOR_MAP.get('char_4143_sensi')
        if (hasBuff(senshiOp, 'dorm_rec_bd_dungeon[000]')) {
          derivedMonsterCuisine += level
        }
      }
    }
  }
  if (basslineActive) {
    const amount = Math.max(0, config.facilities.office - 1) * 15
    directResonanceValue += amount
    const text = `深律 +${amount}`
    if (directResonanceDetails === null) directResonanceDetails = [text]
    else directResonanceDetails.push(text)
  }

  if (duskInControl && (moraleValues?.get('char_2015_dusk') ?? operatorMorale['char_2015_dusk'] ?? 24) > 12) {
    perceptionValue += 10
    if (perceptionDetails === null) perceptionDetails = ['夕 +10']
    else perceptionDetails.push('夕 +10')
  }
  const lingHasSkill = lingInControl && hasBuff(lingOp, 'control_costToBD[000]')
  if (lingHasSkill && (moraleValues?.get('char_2023_ling') ?? operatorMorale['char_2023_ling'] ?? 24) <= 12) {
    perceptionValue += 10
    if (perceptionDetails === null) perceptionDetails = ['令 +10']
    else perceptionDetails.push('令 +10')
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

  const perceptionInformation: GlobalResourceValue =
    perceptionValue === 0 && perceptionDetailsFinal === EMPTY_STRINGS
      ? ZERO_RESOURCE
      : resource(perceptionValue, 0, perceptionDetailsFinal)
  const thoughtChainDerived = rosmontisActive ? perceptionValue : 0
  const thoughtChain: GlobalResourceValue =
    thoughtChainDerived === 0 && effRes.manufacturePerceptionInformation <= 0 && perceptionDetailsFinal === EMPTY_STRINGS
      ? ZERO_RESOURCE
      : resource(thoughtChainDerived, effRes.manufacturePerceptionInformation, perceptionDetailsFinal)
  const silentResonanceDerived = (ebenholzActive ? perceptionValue : 0) + directResonanceValue
  const silentResonance: GlobalResourceValue =
    silentResonanceDerived === 0 && effRes.tradingPerceptionInformation <= 0 && silentResonanceDetails === EMPTY_STRINGS
      ? ZERO_RESOURCE
      : resource(silentResonanceDerived, effRes.tradingPerceptionInformation, silentResonanceDetails)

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
  const goldProductionLines: GlobalResourceValue =
    configuredAdditionalGoldLines <= 0 &&
    derivedAdditionalGoldLines === 0 &&
    derivedKiraraGoldLines === 0 &&
    physicalGoldLines < DEFAULT_GOLD_RESOURCES.length
      ? DEFAULT_GOLD_RESOURCES[physicalGoldLines]!
      : resource(
          physicalGoldLines + derivedAdditionalGoldLines + derivedKiraraGoldLines,
          configuredAdditionalGoldLines > 0 ? physicalGoldLines + configuredAdditionalGoldLines : 0,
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
              ],
        )

  // Worldly fireworks (only compute derived if not overridden).
  let worldlyFireworks = effRes.worldlyFireworks
  if (worldlyFireworks <= 0) {
    let wf = 0
    if (lingHasSkill && (moraleValues?.get('char_2023_ling') ?? operatorMorale['char_2023_ling'] ?? 24) > 12) wf += 15
    if (duskInControl && (moraleValues?.get('char_2015_dusk') ?? operatorMorale['char_2015_dusk'] ?? 24) <= 12) wf += 15
    if (chyueInControl) {
      let suiCount = 0
      const countSuiList = (ids: readonly string[], mode: 0 | 1 | 2) => {
        for (let i = 0; i < ids.length && suiCount < 5; i++) {
          const id = ids[i]!
          let active: boolean
          if (hasOverlap) {
            active = isActiveStandalone(id, config, activeOperatorIds, moraleValues)
          } else if (mode === 0) {
            active = hasActiveSet
              ? activeOperatorIds.has(id)
              : (zeroLen === 0 || (zeroMoraleSet !== null ? !zeroMoraleSet.has(id) : !zeroIds.includes(id)))
          } else if (mode === 1) {
            active = zeroLen === 0 || (zeroMoraleSet !== null ? !zeroMoraleSet.has(id) : !zeroIds.includes(id))
          } else {
            active =
              (!hasActiveSet || activeOperatorIds.has(id)) &&
              (zeroLen === 0 || (zeroMoraleSet !== null ? !zeroMoraleSet.has(id) : !zeroIds.includes(id))) &&
              (moraleValues?.get(id) ?? operatorMorale[id] ?? 24) > 0
          }
          if (!active) continue
          const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
          if (op !== undefined && (getSuiEliteFlags(op) & 1)) suiCount++
        }
      }
      countSuiList(controlIds, 0)
      for (let i = 0; i < rooms.length && suiCount < 5; i++) countSuiList(rooms[i]!.operatorIds, 0)
      if (suiCount < 5) countSuiList(receptionIds, 1)
      if (suiCount < 5) countSuiList(workshopIds, 1)
      if (suiCount < 5) countSuiList(officeIds, 1)
      if (suiCount < 5) countSuiList(trainingIds, 1)
      if (suiCount < 5 && recycleIds.length > 0) countSuiList(recycleIds, 2)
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
  const centralManufactureBonus = resolvedActiveControlOps.length > 0
    ? evaluateCentralManufactureBonusValue(
        config,
        resolvedActiveControlOps,
        activeOperatorIds,
        zeroIds,
        zeroMoraleSet,
        hasOverlap,
        manufactureRoomCount,
        tradeStationCount + powerRoomCount,
      )
    : 0

  // Effective power stations.
  let greyBonus = 0
  if (
    greyRoom !== undefined &&
    greyy2Active &&
    hasBuff(greyy2Op, 'power_count[000]')
  ) {
    let activePlatformInOtherRoom = false
    for (let i = 0; i < rooms.length && !activePlatformInOtherRoom; i++) {
      const room = rooms[i]!
      if (room.type !== 'power' || room.id === greyRoom.id) continue
      const opIds = room.operatorIds
      for (let j = 0; j < opIds.length; j++) {
        const id = opIds[j]!
        if (!WORK_PLATFORM_IDS.has(id)) continue
        const isActive = hasOverlap
          ? isActiveStandalone(id, config, activeOperatorIds)
          : hasActiveSet
            ? activeOperatorIds.has(id)
            : (zeroLen === 0 || (zeroMoraleSet !== null ? !zeroMoraleSet.has(id) : !zeroIds.includes(id)))
        if (isActive) {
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
  const effectivePowerStations: EffectivePowerStations =
    greyBonus === 0 && eunectesBonus === 0 && powerRoomCount < DEFAULT_POWER_STATIONS.length
      ? DEFAULT_POWER_STATIONS[powerRoomCount]!
      : {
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
    : trainingIds

  return {
    presentOperators,
    assignedOperators: resolvedAssignedOperators,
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
    centralManufactureBonus,
    centralManufactureDetails: centralManufactureDetailsFor(centralManufactureBonus),
    unquantifiedControlSkills: EMPTY_STRINGS,
  }
}
