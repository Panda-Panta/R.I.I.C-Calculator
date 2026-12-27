import { hasOperatorSkill, operatorFor } from '../domain/operatorContext'
import { temporalSkillBonus, type TimeContext } from './timeDependentSkills'
import { evaluateHighestPhaseJaye } from './jayeRules'
import { matchesRiicIdentity } from '../domain/riicIdentity'
import { evaluateTradeConditionalSkill, evaluateAigisPowerSkill, snowsantCopiedTradeBonus, type TradeConditionalContext } from './tradeConditionalRules'
import { hasRiicTag } from '../domain/riicTags'
import type { AppConfig, OutputRoom, QualityRule, SpecialOrder } from '../domain/types'
import { OPERATOR_MAP, type OperatorRecord, type OperatorSkill } from '../domain/operators'
import { buildRiicGlobalContext, deriveCentralManufactureBonus, type RiicGlobalContext } from './globalContext'
import { recyclingOccupants } from './supportFacilities/conditions'

export interface OperatorBonusItem {
  name: string
  value: number
  detail?: string
}

export interface OperatorContribution {
  operatorId: string
  operatorName: string
  staffBonus: number
  skillBonus: number
  totalBonus: number
  items: OperatorBonusItem[]
}

export interface RoomBonusItem {
  source: string
  value: number
  detail?: string
}

export interface OperatorEfficiencyResult {
  efficiencyPercent: number
  staffBonus: number
  skillBonus: number
  operatorNames: string[]
  details: string[]
  unquantifiedSkills: string[]
  quality: QualityRule
  specialOrder: SpecialOrder
  operatorContributions: OperatorContribution[]
  roomContributions: RoomBonusItem[]
}

const GAME_ROOM_TYPES = {
  manufacture: 'MANUFACTURE',
  trading: 'TRADING',
  power: 'POWER',
} as const

type SkillClassCounts = Record<string, number>

const MANUFACTURE_WAREHOUSE_CAPACITY: Record<string, number> = {
  'manu_prod_limit&cost[0000]': 8,
  'manu_prod_limit&cost[002]': 8,
}

const STABLE_MANUFACTURE_BONUS: Record<string, number> = {
  'manu_prod_spd_addition[031]': 25,
  'manu_prod_spd_addition[041]': 25,
  'manu_prod_spd_addition[100]': 20,
  'manu_prod_cost_min[001]': 10,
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

const TRADE_CAPACITY_OR_MORALE_ONLY_BUFFS = new Set([
  'trade_ord_limit&cost_P[020]',
  'trade_ord_limit&cost_P[001]',
  'trade_ord_limit&cost_P[000]',
  'trade_ord_limit&cost_P[010]',
  'trade_ord_limit&trade&lv[000]',
  'trade_ord_limit&trade&lv[001]',
  'trade_ord_limit&cost[000]',
  'trade_cost[000]',
])

const SKILL_CLASS_RE = /^(.+?)·[αβγ]$/
const WAREHOUSE_CAP_RE = /仓库容量上限([+-])(\d+)/
const WAREHOUSE_TEXT_RE = /仓库(?:容量)?上限/
const STABLE_BONUS_RE = /最终达到\+([\d.]+)%/
const ORDER_LIMIT_RE = /订单上限([+-])(\d+)/
const DIRECT_MANU_CAT_RE = /^进驻制造站时，(?:当前制造站)?(贵金属|作战记录|源石)类配方的生产力([+-])([\d.]+)%/
const DIRECT_MANU_COMMON_RE = /(?:^|，)(?:当前制造站)?生产力([+-])([\d.]+)%/
const DIRECT_TRADE_RE = /^进驻贸易站时，订单获取效率\+([\d.]+)%/
const DIRECT_POWER_RE = /^进驻发电站时，无人机充能速度\+([\d.]+)%/
const FACILITY_POWER_RE = /每个发电站为当前制造站\+([\d.]+)%的生产力/
const FACILITY_TRADE_RE = /每个贸易站为当前制造站(?:贵金属类配方的生产力)?\+([\d.]+)%/
const SAME_ROOM_MANU_RE = /当与(.+?)在同一个制造站时，.*?(?:生产力|订单获取效率)(?:额外)?\+([\d.]+)%/
const SAME_ROOM_TRADE_RE = /当与(.+?)在同一个贸易站时，.*?(?:生产力|订单获取效率)(?:额外)?\+([\d.]+)%/
const CLASS_LINK_RE = /每个(.+?)类技能为自身\+([\d.]+)%的生产力/
const QUALITY_BETA_RE = /裁缝·β|手工艺品·β|鉴定师的手段/
const QUALITY_ALPHA_RE = /裁缝·α|手工艺品·α|鉴定师的眼光|懂行|千金的眼光/
const SPECIAL_TRADE_RE = /高品质|特别订单|独占订单|违约订单|赤金交付数/
const CONTROL_GLOBAL_TRADE_RE = /所有贸易站订单效率\+([\d.]+)%/

interface ParsedSkillRule {
  skillClass: string | null
  isAutomation: boolean
  convertsToStandard: boolean
  warehouseCapacityStatic: number
  hasWarehouseLimitText: boolean
  stablePowerBonus: number | null
  stableManufactureBonus: number | null
  orderLimitStatic: number
  directManufactureCategory: 'gold' | 'exp' | 'fragment' | null
  directManufactureCategoryVal: number
  directManufactureCommonVal: number | null
  directTradingVal: number | null
  directPowerVal: number | null
  powerStationMultiplier: number | null
  tradeStationMultiplier: number | null
  tradeStationGoldOnly: boolean
  sameRoomTargetManuName: string | null
  sameRoomTargetManuVal: number
  sameRoomTargetTradeName: string | null
  sameRoomTargetTradeVal: number
  hasGoldRecipeText: boolean
  hasExpRecipeText: boolean
  hasFragmentRecipeText: boolean
  classLinkName: string | null
  classLinkMultiplier: number
  qualityTier: 'beta' | 'alpha' | null
  hasSpecialTradeKeyword: boolean
  controlGlobalTradeVal: number | null
  isSnowsantCopy: boolean
}

const parsedSkillCache = new WeakMap<OperatorSkill, ParsedSkillRule>()

function getParsedSkill(skill: OperatorSkill): ParsedSkillRule {
  let cached = parsedSkillCache.get(skill)
  if (cached !== undefined) return cached

  const desc = skill.description
  const name = skill.name
  const buffId = skill.buffId

  const classMatch = SKILL_CLASS_RE.exec(name)
  const warehouseMatch = WAREHOUSE_CAP_RE.exec(desc)
  const warehouseCapacityStatic = warehouseMatch
    ? Number(warehouseMatch[2]) * (warehouseMatch[1] === '-' ? -1 : 1)
    : (MANUFACTURE_WAREHOUSE_CAPACITY[buffId] ?? 0)

  const stableMatch = STABLE_BONUS_RE.exec(desc)
  const stablePowerBonus = stableMatch ? Number(stableMatch[1]) : null
  const stableManufactureBonus = stablePowerBonus !== null ? stablePowerBonus : (STABLE_MANUFACTURE_BONUS[buffId] ?? null)

  const orderLimitMatch = ORDER_LIMIT_RE.exec(desc)
  const orderLimitStatic = orderLimitMatch
    ? Number(orderLimitMatch[2]) * (orderLimitMatch[1] === '-' ? -1 : 1)
    : 0

  let directManufactureCategory: 'gold' | 'exp' | 'fragment' | null = null
  let directManufactureCategoryVal = 0
  let directManufactureCommonVal: number | null = null
  const catMatch = DIRECT_MANU_CAT_RE.exec(desc)
  if (catMatch) {
    directManufactureCategory =
      catMatch[1] === '贵金属' ? 'gold' : catMatch[1] === '作战记录' ? 'exp' : 'fragment'
    directManufactureCategoryVal = Number(catMatch[3]) * (catMatch[2] === '-' ? -1 : 1)
  } else {
    const commonMatch = DIRECT_MANU_COMMON_RE.exec(desc)
    if (commonMatch) {
      directManufactureCommonVal = Number(commonMatch[2]) * (commonMatch[1] === '-' ? -1 : 1)
    }
  }

  const directTradeMatch = DIRECT_TRADE_RE.exec(desc)
  const directPowerMatch = DIRECT_POWER_RE.exec(desc)
  const facilityPowerMatch = FACILITY_POWER_RE.exec(desc)
  const facilityTradeMatch = FACILITY_TRADE_RE.exec(desc)
  const sameManuMatch = SAME_ROOM_MANU_RE.exec(desc)
  const sameTradeMatch = SAME_ROOM_TRADE_RE.exec(desc)
  const classLinkMatch = CLASS_LINK_RE.exec(desc)
  const controlTradeMatch = CONTROL_GLOBAL_TRADE_RE.exec(desc)

  const qualityTier: 'beta' | 'alpha' | null = QUALITY_BETA_RE.test(name)
    ? 'beta'
    : QUALITY_ALPHA_RE.test(name)
      ? 'alpha'
      : null

  const hasGoldRecipeText = desc.includes('贵金属类配方')

  cached = {
    skillClass: classMatch ? classMatch[1]! : null,
    isAutomation: skill.roomType === 'MANUFACTURE' && desc.includes('其他干员提供的生产力全部归零'),
    convertsToStandard:
      desc.includes('莱茵科技类') &&
      desc.includes('红松骑士团类') &&
      desc.includes('视作标准化类'),
    warehouseCapacityStatic,
    hasWarehouseLimitText: WAREHOUSE_TEXT_RE.test(desc),
    stablePowerBonus,
    stableManufactureBonus,
    orderLimitStatic,
    directManufactureCategory,
    directManufactureCategoryVal,
    directManufactureCommonVal,
    directTradingVal: directTradeMatch ? Number(directTradeMatch[1]) : null,
    directPowerVal: directPowerMatch ? Number(directPowerMatch[1]) : null,
    powerStationMultiplier: facilityPowerMatch ? Number(facilityPowerMatch[1]) : null,
    tradeStationMultiplier: facilityTradeMatch ? Number(facilityTradeMatch[1]) : null,
    tradeStationGoldOnly: hasGoldRecipeText,
    sameRoomTargetManuName: sameManuMatch ? sameManuMatch[1]! : null,
    sameRoomTargetManuVal: sameManuMatch ? Number(sameManuMatch[2]) : 0,
    sameRoomTargetTradeName: sameTradeMatch ? sameTradeMatch[1]! : null,
    sameRoomTargetTradeVal: sameTradeMatch ? Number(sameTradeMatch[2]) : 0,
    hasGoldRecipeText,
    hasExpRecipeText: desc.includes('作战记录类配方'),
    hasFragmentRecipeText: desc.includes('源石类配方'),
    classLinkName: classLinkMatch ? classLinkMatch[1]! : null,
    classLinkMultiplier: classLinkMatch ? Number(classLinkMatch[2]) : 0,
    qualityTier,
    hasSpecialTradeKeyword: SPECIAL_TRADE_RE.test(desc),
    controlGlobalTradeVal: controlTradeMatch ? Number(controlTradeMatch[1]) : null,
    isSnowsantCopy: buffId === 'trade_ord_spd_variable2[000]' || buffId === 'trade_ord_spd_variable2[001]',
  }
  parsedSkillCache.set(skill, cached)
  return cached
}

function hasBuff(op: OperatorRecord, buffId: string): boolean {
  const skills = op.skills
  for (let i = 0; i < skills.length; i++) {
    if (skills[i]!.buffId === buffId) return true
  }
  return false
}

function hasAutomationSkill(op: OperatorRecord): boolean {
  const skills = op.skills
  for (let i = 0; i < skills.length; i++) {
    if (getParsedSkill(skills[i]!).isAutomation) return true
  }
  return false
}

function activeInContext(id: string, config: AppConfig, activeOperatorIds?: Set<string>): boolean {
  return activeOperatorIds ? activeOperatorIds.has(id) : !config.zeroMoraleOperatorIds.includes(id)
}

/** The factory checks for Wild Mane. The provider also needs the unlocked power plant skill. */
export function justiceKnightSupportsWildMane(config: AppConfig, activeOperatorIds?: Set<string>): boolean {
  const id = 'char_4000_jnight'
  if (!activeInContext(id, config, activeOperatorIds) || !hasOperatorSkill(config, id, 'power_prod_spd_P[000]')) return false
  for (const room of config.rooms) {
    if (room.type === 'power' && room.operatorIds.includes(id)) return true
  }
  return false
}

function roomClassCounts(operators: readonly OperatorRecord[]): SkillClassCounts {
  const counts: SkillClassCounts = {}
  let convertsToStandard = false
  for (let i = 0; i < operators.length; i++) {
    const skills = operators[i]!.skills
    for (let j = 0; j < skills.length; j++) {
      const skill = skills[j]!
      if (skill.roomType !== 'MANUFACTURE') continue
      const parsed = getParsedSkill(skill)
      const type = parsed.skillClass
      if (type !== null) counts[type] = (counts[type] ?? 0) + 1
      if (parsed.convertsToStandard) convertsToStandard = true
    }
  }
  if (convertsToStandard) {
    counts.标准化 = (counts.标准化 ?? 0) + (counts.莱茵科技 ?? 0) + (counts.红松骑士团 ?? 0)
  }
  return counts
}

function manufactureWarehouseCapacity(
  skill: OperatorSkill,
  parsed: ParsedSkillRule,
  room: OutputRoom,
  operator?: OperatorRecord,
  morale?: number,
  context?: RiicGlobalContext,
  getClassCounts?: () => SkillClassCounts | null,
): number {
  if (skill.roomType !== 'MANUFACTURE') return 0
  const buffId = skill.buffId
  if (buffId === 'manu_prod_bd[000]') return (context?.ursuSpecialDrink ?? 0) * 2
  if (buffId === 'manu_skill_limit[000]') return (getClassCounts?.()?.莱茵科技 ?? 0) * 5
  if (buffId === 'manu_prod_spd&manu[000]' || buffId === 'manu_prod_spd&manu[100]') return room.operatorIds.length * 5
  if (buffId === 'manu_formula_limit[0000]') {
    return room.product === 'exp' ? 12 : 0
  }
  if (buffId === 'manu_formula_limit[010]') {
    return room.product === 'exp' ? 15 : 0
  }
  if (buffId === 'manu_formula_limit[020]') {
    return room.product === 'exp' ? 4 : 0
  }
  if (
    buffId === 'manu_prod_spd_addition&cost[000]' ||
    (operator?.charId === 'char_4062_totter' && skill.name === '窗外雪啸')
  ) {
    const gap = Math.max(0, 24 - (morale ?? 24))
    return gap > 12 ? 6 : 0
  }
  return parsed.warehouseCapacityStatic
}

function orderLimitDelta(
  skill: OperatorSkill,
  parsed: ParsedSkillRule,
  room?: OutputRoom,
  operatorNames?: ReadonlySet<string>,
): number {
  const buffId = skill.buffId
  if (buffId === 'trade_ord_limit&trade&lv[000]' || buffId === 'trade_ord_limit&trade&lv[001]') {
    return room ? room.level : 0
  }
  if (buffId === 'trade_ord_limit&cost_P[020]') {
    return operatorNames?.has('伺夜') ? 2 : 0
  }
  if (buffId === 'trade_ord_limit&cost_P[001]' || buffId === 'trade_ord_limit&cost_P[000]') {
    const bonus = buffId === 'trade_ord_limit&cost_P[001]' ? 4 : 2
    return operatorNames?.has('德克萨斯') ? bonus : 0
  }
  return parsed.orderLimitStatic
}

function directManufactureBonusParsed(parsed: ParsedSkillRule, room: OutputRoom): number | null {
  if (parsed.directManufactureCategory !== null) {
    return room.product === parsed.directManufactureCategory ? parsed.directManufactureCategoryVal : 0
  }
  return parsed.directManufactureCommonVal
}

function facilityCountManufactureBonusValue(
  parsed: ParsedSkillRule,
  room: OutputRoom,
  context: RiicGlobalContext,
): number | null {
  if (parsed.powerStationMultiplier !== null) {
    return context.effectivePowerStations.count * parsed.powerStationMultiplier
  }
  if (parsed.tradeStationMultiplier !== null) {
    if (parsed.tradeStationGoldOnly && room.product !== 'gold') return 0
    return context.tradeStationCount * parsed.tradeStationMultiplier
  }
  return null
}

function facilityCountManufactureBonusParsed(
  parsed: ParsedSkillRule,
  room: OutputRoom,
  context: RiicGlobalContext,
): { value: number; detail: string } | null {
  if (parsed.powerStationMultiplier !== null) {
    const stations = context.effectivePowerStations
    return {
      value: stations.count * parsed.powerStationMultiplier,
      detail: `有效发电站 ${stations.count}（实体 ${stations.physical}、承曦格雷伊 +${stations.greyBonus}、森蚺/Lancet-2 +${stations.eunectesBonus}）`,
    }
  }
  if (parsed.tradeStationMultiplier !== null) {
    if (parsed.tradeStationGoldOnly && room.product !== 'gold') {
      return { value: 0, detail: '仅对贵金属配方生效' }
    }
    const count = context.tradeStationCount
    return { value: count * parsed.tradeStationMultiplier, detail: `按 ${count} 个贸易站计算` }
  }
  return null
}

function sameRoomTargetBonusParsed(
  parsed: ParsedSkillRule,
  operatorNames: ReadonlySet<string>,
  roomType: 'trading' | 'manufacture',
): number | null {
  if (roomType === 'trading') {
    if (parsed.sameRoomTargetTradeName === null) return null
    return operatorNames.has(parsed.sameRoomTargetTradeName) ? parsed.sameRoomTargetTradeVal : 0
  }
  if (parsed.sameRoomTargetManuName === null) return null
  return operatorNames.has(parsed.sameRoomTargetManuName) ? parsed.sameRoomTargetManuVal : 0
}

function inferQuality(operators: readonly OperatorRecord[], fallback: QualityRule): QualityRule {
  let hasAlpha = false
  for (let i = 0; i < operators.length; i++) {
    const skills = operators[i]!.skills
    for (let j = 0; j < skills.length; j++) {
      const tier = getParsedSkill(skills[j]!).qualityTier
      if (tier === 'beta') return 'beta'
      if (tier === 'alpha') hasAlpha = true
    }
  }
  return hasAlpha ? 'alpha' : fallback
}

function inferSpecialOrder(operators: readonly OperatorRecord[], fallback: SpecialOrder): SpecialOrder {
  let hasClosure = false
  let hasUofficial = false
  let hasProviso = false
  let hasProvisoBeta = false
  let hasTequila = false
  let hasTequilaBeta = false

  for (let i = 0; i < operators.length; i++) {
    const op = operators[i]!
    if (op.name === '但书') hasProviso = true
    else if (op.name === '龙舌兰') hasTequila = true
    const skills = op.skills
    for (let j = 0; j < skills.length; j++) {
      const buffId = skills[j]!.buffId
      if (buffId === 'trade_ord_pepe[000]') return 'pepe'
      if (buffId === 'trade_ord_closure[000]') hasClosure = true
      else if (buffId === 'trade_ord_spd&wt[000]') hasUofficial = true
      else if (buffId === 'trade_ord_against[010]') hasProvisoBeta = true
      else if (buffId === 'trade_ord_long[010]') hasTequilaBeta = true
    }
  }
  if (hasClosure) return 'closure'
  if (hasUofficial) return 'uofficial'
  if (fallback === 'shiftRun') return fallback
  if (hasProviso) return hasProvisoBeta ? 'provisoBeta' : 'provisoAlpha'
  if (hasTequila) return hasTequilaBeta ? 'tequilaBeta' : 'tequilaAlpha'
  return fallback
}

interface ControlGlobalBonusResult {
  bonus: number
  details: string[]
  unquantifiedSkills: string[]
  operatorBonuses: Map<string, OperatorBonusItem[]> | null
  operatorBonusSums: Map<string, number> | null
  roomBonuses: RoomBonusItem[]
}

const EMPTY_CONTROL_RESULT: ControlGlobalBonusResult = {
  bonus: 0,
  details: [],
  unquantifiedSkills: [],
  operatorBonuses: null,
  operatorBonusSums: null,
  roomBonuses: [],
}

function controlGlobalBonus(
  room: OutputRoom,
  config: AppConfig,
  allRoomOperators: readonly OperatorRecord[],
  roomOperators: readonly OperatorRecord[],
  controlOperators: readonly OperatorRecord[],
  hasRoomAutomation: boolean,
  includeDetails: boolean,
  activeOperatorIds?: Set<string>,
  context?: RiicGlobalContext,
): ControlGlobalBonusResult {
  let bonus = 0
  const details: string[] = []
  const unquantifiedSkills: string[] = []
  let operatorBonuses: Map<string, OperatorBonusItem[]> | null = null
  let operatorBonusSums: Map<string, number> | null = null
  const roomBonuses: RoomBonusItem[] = []

  let cachedEnthusiasm: number | null = null
  const getEnthusiasm = (): number => {
    if (cachedEnthusiasm !== null) return cachedEnthusiasm
    let val = 0
    for (let i = 0; i < controlOperators.length; i++) {
      const id = controlOperators[i]!.charId
      if (id === 'char_4186_tmoris') val += 10
      else if (id === 'char_4183_mortis') val += 20
      else if (id === 'char_4185_amoris') val += 10
      else if (id === 'char_4184_dolris') val += config.dormitoryOccupantCount
    }
    cachedEnthusiasm = val
    return val
  }

  const pushOpBonus = (charId: string, item: OperatorBonusItem) => {
    if (operatorBonuses === null) operatorBonuses = new Map<string, OperatorBonusItem[]>()
    let list = operatorBonuses.get(charId)
    if (list === undefined) {
      list = [item]
      operatorBonuses.set(charId, list)
    } else {
      list.push(item)
    }
  }

  const addOpBonusSum = (charId: string, value: number) => {
    if (operatorBonusSums === null) operatorBonusSums = new Map<string, number>()
    operatorBonusSums.set(charId, (operatorBonusSums.get(charId) ?? 0) + value)
  }

  if (room.type === 'manufacture') {
    const staticManufacture =
      context !== undefined
        ? {
            value: context.centralManufactureBonus,
            details: context.centralManufactureDetails,
            unquantifiedSkills: context.unquantifiedControlSkills,
          }
        : deriveCentralManufactureBonus(config, activeOperatorIds)

    if (staticManufacture.value > 0) {
      bonus += staticManufacture.value
      if (includeDetails) {
        details.push(...staticManufacture.details)
        roomBonuses.push({
          source: `控制中枢：全局制造 +${staticManufacture.value}%（同类取最高）`,
          value: staticManufacture.value,
          detail: '同类取最高',
        })
      }
    }
    if (staticManufacture.unquantifiedSkills.length) {
      unquantifiedSkills.push(...staticManufacture.unquantifiedSkills)
    }

    let hasJesca2 = false
    let hasSakiko = false
    let sakikoOp: OperatorRecord | undefined
    let hasViviana = false
    let gladiiaSkill: OperatorSkill | undefined
    let hasFlametail = false
    for (let i = 0; i < controlOperators.length; i++) {
      const op = controlOperators[i]!
      const id = op.charId
      if (id === 'char_1034_jesca2' && hasBuff(op, 'control_bd_spd[000]')) hasJesca2 = true
      else if (id === 'char_4182_oblvns') { hasSakiko = true; sakikoOp = op }
      else if (id === 'char_4098_vvana' && hasBuff(op, 'control_prod_fraction[000]')) hasViviana = true
      if (gladiiaSkill === undefined && op.name === '歌蕾蒂娅') {
        for (let j = 0; j < op.skills.length; j++) {
          const s = op.skills[j]!
          if (s.buffId === 'control_mp_aegir2[010]' || s.buffId === 'control_mp_aegir2[000]') {
            gladiiaSkill = s
            break
          }
        }
      }
      if (!hasFlametail && op.name === '焰尾' && hasBuff(op, 'control_mp_psk[000]')) hasFlametail = true
    }

    if (hasJesca2 && roomOperators.length > 0) {
      if (includeDetails) {
        const blacksteelOps: OperatorRecord[] = []
        for (let i = 0; i < roomOperators.length; i++) {
          const op = roomOperators[i]!
          if (matchesRiicIdentity(op, 'groupId', 'blacksteel')) blacksteelOps.push(op)
        }
        if (blacksteelOps.length) {
          const value = blacksteelOps.length * 5
          bonus += value
          details.push(`涤火杰西卡·老友相聚：黑钢干员 ${blacksteelOps.length} 人，+${value}%`)
          for (let i = 0; i < blacksteelOps.length; i++) {
            pushOpBonus(blacksteelOps[i]!.charId, { name: '涤火杰西卡·老友相聚', value: 5, detail: '黑钢干员制造联动' })
          }
        }
      } else {
        let count = 0
        for (let i = 0; i < roomOperators.length; i++) {
          if (matchesRiicIdentity(roomOperators[i]!, 'groupId', 'blacksteel')) count++
        }
        if (count > 0) bonus += count * 5
      }
    }

    if (hasSakiko && room.product === 'gold') {
      const enthusiasm = getEnthusiasm()
      const sakikoBonus = (hasBuff(sakikoOp!, 'control_prod_bd_spd[010]') ? 1 : 0.5) * (1 + Math.floor(enthusiasm / 20))
      bonus += sakikoBonus
      if (includeDetails) {
        details.push(`丰川祥子·丰富工作经验：贵金属生产力 +${sakikoBonus}%（热情值 ${enthusiasm}）`)
        roomBonuses.push({
          source: '丰川祥子·丰富工作经验',
          value: sakikoBonus,
          detail: `贵金属生产力 +${sakikoBonus}%（热情值 ${enthusiasm}）`,
        })
      }
    }

    let wildMane: OperatorRecord | undefined
    for (let i = 0; i < roomOperators.length; i++) {
      if (roomOperators[i]!.name === '野鬃') {
        wildMane = roomOperators[i]!
        break
      }
    }
    if (wildMane && justiceKnightSupportsWildMane(config, activeOperatorIds)) {
      bonus += 5
      if (includeDetails) {
        details.push('正义骑士号·“滴滴，启动！”：野鬃 +5%')
        pushOpBonus(wildMane.charId, { name: '正义骑士号·“滴滴，启动！”', value: 5, detail: '野鬃 +5%' })
      }
    }

    if (hasViviana && roomOperators.length > 0) {
      if (includeDetails) {
        const knightOps: OperatorRecord[] = []
        for (let i = 0; i < roomOperators.length; i++) {
          const op = roomOperators[i]!
          if (hasRiicTag(op, 'knight')) knightOps.push(op)
        }
        if (knightOps.length) {
          const value = knightOps.length * 7
          bonus += value
          details.push(`薇薇安娜·烛骑士微光：骑士干员 +${value}%`)
          for (let i = 0; i < knightOps.length; i++) {
            pushOpBonus(knightOps[i]!.charId, { name: '薇薇安娜·烛骑士微光', value: 7, detail: '骑士干员制造联动' })
          }
        }
      } else {
        let count = 0
        for (let i = 0; i < roomOperators.length; i++) {
          if (hasRiicTag(roomOperators[i]!, 'knight')) count++
        }
        if (count > 0) bonus += count * 7
      }
    }

    if (gladiiaSkill !== undefined && !hasRoomAutomation && allRoomOperators.length > 0) {
      // cc.c.abyssal2_2 and 2_3: physical manufacturing residents receive this
      // external grant even at zero morale; their staffing and own skills remain
      // inactive. Automation wins; the stage cap is 45%/90%, and Waai Fu cannot copy it.
      const abyssalInRoom: OperatorRecord[] | null = includeDetails ? [] : null
      let abyssalInRoomCount = 0
      for (let i = 0; i < allRoomOperators.length; i++) {
        const op = allRoomOperators[i]!
        if (matchesRiicIdentity(op, 'groupId', 'abyssal')) {
          abyssalInRoomCount++
          if (abyssalInRoom !== null) abyssalInRoom.push(op)
        }
      }
      if (abyssalInRoomCount > 0) {
        const multiplier = gladiiaSkill.buffId === 'control_mp_aegir2[010]' ? 10 : 5
        const stationCap = multiplier === 10 ? 90 : 45
        const manufacturingAbyssalIds = new Set<string>()
        const rooms = config.rooms
        for (let i = 0; i < rooms.length; i++) {
          const r = rooms[i]!
          if (r.type !== 'manufacture') continue
          const opIds = r.operatorIds
          for (let j = 0; j < opIds.length; j++) {
            const id = opIds[j]!
            const operator = OPERATOR_MAP.get(id)
            if (operator !== undefined && matchesRiicIdentity(operator, 'groupId', 'abyssal')) {
              manufacturingAbyssalIds.add(id)
            }
          }
        }
        const manufacturingAbyssalCount = manufacturingAbyssalIds.size
        const value = Math.min(stationCap, manufacturingAbyssalCount * abyssalInRoomCount * multiplier)
        if (value > 0) {
          bonus += value
          if (includeDetails && abyssalInRoom !== null) {
            const perBeneficiaryValue = value / abyssalInRoomCount
            details.push(
              abyssalInRoomCount > 1
                ? `歌蕾蒂娅·集群狩猎：深海猎人制造联动 ${abyssalInRoomCount} 人，+${value}%（每人 +${perBeneficiaryValue}%）`
                : `歌蕾蒂娅·集群狩猎：深海猎人制造联动 +${value}%`,
            )
            for (let i = 0; i < abyssalInRoomCount; i++) {
              pushOpBonus(abyssalInRoom[i]!.charId, {
                name: '歌蕾蒂娅·集群狩猎',
                value: perBeneficiaryValue,
                detail: `制造站内共 ${manufacturingAbyssalCount} 名深海猎人，单站最高${stationCap}%`,
              })
            }
          }
        }
      }
    }

    if (hasFlametail && roomOperators.length > 0) {
      const val = room.product === 'exp' ? 10 : room.product === 'gold' ? -10 : 0
      if (val !== 0) {
        if (includeDetails) {
          const pinusOps: OperatorRecord[] = []
          for (let i = 0; i < roomOperators.length; i++) {
            const op = roomOperators[i]!
            if (matchesRiicIdentity(op, 'groupId', 'pinus')) pinusOps.push(op)
          }
          if (pinusOps.length) {
            const value = pinusOps.length * val
            bonus += value
            details.push(`焰尾·红松的骑士：${value > 0 ? '+' : ''}${value}%`)
            for (let i = 0; i < pinusOps.length; i++) {
              pushOpBonus(pinusOps[i]!.charId, { name: '焰尾·红松的骑士', value: val, detail: '红松骑士制造联动' })
            }
          }
        } else {
          let count = 0
          for (let i = 0; i < roomOperators.length; i++) {
            if (matchesRiicIdentity(roomOperators[i]!, 'groupId', 'pinus')) count++
          }
          if (count > 0) bonus += count * val
        }
      }
    }
  } else if (room.type === 'trading' && controlOperators.length > 0) {
    let staticMax = 0
    let hasDelphine = false
    let hasSilverAshAlter = false
    let hasUmiri = false
    let hasGnosis = false

    for (let i = 0; i < controlOperators.length; i++) {
      const operator = controlOperators[i]!
      if (operator.name === '戴菲恩' && hasBuff(operator, 'control_tra_limit&spd[010]')) hasDelphine = true
      if (operator.name === '凛御银灰') hasSilverAshAlter = true
      if (operator.charId === 'char_4186_tmoris' && hasBuff(operator, 'control_tra_limit&spd2[000]')) hasUmiri = true
      if (operator.charId === 'char_206_gnosis' && hasBuff(operator, 'control_tra_limit&spd[000]')) hasGnosis = true

      const skills = operator.skills
      for (let j = 0; j < skills.length; j++) {
        const skill = skills[j]!
        if (skill.roomType !== 'CONTROL') continue
        if (operator.name === '望') {
          let external = 0
          let actual = 0
          const rooms = config.rooms
          for (let ri = 0; ri < rooms.length; ri++) {
            const t = rooms[ri]!.type
            if (t === 'trading' || t === 'power') external++
            else if (t === 'manufacture') actual++
          }
          if (external >= actual && 7 > staticMax) staticMax = 7
          continue
        }
        if (skill.buffId === 'control_token_tra_spd[000]') {
          for (let k = 0; k < controlOperators.length; k++) {
            const other = controlOperators[k]!
            if (other.charId !== operator.charId && hasRiicTag(other, 'monsterHunter')) {
              if (7 > staticMax) staticMax = 7
              break
            }
          }
          continue
        }
        if (skill.buffId === 'control_mp_bd&trade[000]') {
          const val = Math.floor(getEnthusiasm() / 8)
          if (val > staticMax) staticMax = val
          continue
        }
        const globalTradeVal = getParsedSkill(skill).controlGlobalTradeVal
        if (globalTradeVal !== null && globalTradeVal > staticMax) staticMax = globalTradeVal
      }
    }
    if (staticMax) {
      bonus += staticMax
      if (includeDetails) {
        details.push(`控制中枢：全局贸易 +${staticMax}%（同类取最高）`)
        roomBonuses.push({
          source: '控制中枢：全局贸易',
          value: staticMax,
          detail: '同类取最高',
        })
      }
    }
    if (hasDelphine && roomOperators.length > 0) {
      for (let i = 0; i < roomOperators.length; i++) {
        const op = roomOperators[i]!
        if (matchesRiicIdentity(op, 'groupId', 'glasgow')) {
          bonus += 10
          if (includeDetails) {
            pushOpBonus(op.charId, { name: '戴菲恩·运筹好手', value: 10 })
            details.push('戴菲恩·运筹好手：' + op.name + ' +10%')
          } else {
            addOpBonusSum(op.charId, 10)
          }
        }
      }
    }
    if (hasSilverAshAlter && roomOperators.length >= 3) {
      let kjeragCount = 0
      for (let i = 0; i < roomOperators.length; i++) {
        if (matchesRiicIdentity(roomOperators[i]!, 'nationId', 'kjerag')) kjeragCount++
      }
      if (kjeragCount >= 3) {
        bonus += 10
        if (includeDetails) {
          roomBonuses.push({ source: '凛御银灰·商业版图', value: 10 })
          details.push('凛御银灰·商业版图：本贸易站3名谢拉格干员 +10%')
        }
      }
    }
    if (hasUmiri && roomOperators.length > 0) {
      if (includeDetails) {
        const siracusaOps: OperatorRecord[] = []
        for (let i = 0; i < roomOperators.length; i++) {
          const op = roomOperators[i]!
          if (matchesRiicIdentity(op, 'nationId', 'siracusa')) siracusaOps.push(op)
        }
        if (siracusaOps.length) {
          const value = siracusaOps.length * 5
          bonus += value
          details.push(`八幡海铃·商路开拓：叙拉古干员 ${siracusaOps.length} 人，+${value}%`)
          for (let i = 0; i < siracusaOps.length; i++) {
            pushOpBonus(siracusaOps[i]!.charId, { name: '八幡海铃·商路开拓', value: 5, detail: '叙拉古干员贸易联动' })
          }
        }
      } else {
        for (let i = 0; i < roomOperators.length; i++) {
          const op = roomOperators[i]!
          if (matchesRiicIdentity(op, 'nationId', 'siracusa')) {
            bonus += 5
            addOpBonusSum(op.charId, 5)
          }
        }
      }
    }
    if (hasGnosis && roomOperators.length > 0) {
      for (let i = 0; i < roomOperators.length; i++) {
        const op = roomOperators[i]!
        if (matchesRiicIdentity(op, 'nationId', 'kjerag')) {
          bonus -= 15
          if (includeDetails) {
            details.push(`灵知·精密计算：${op.name} -15%（订单上限 +6）`)
            pushOpBonus(op.charId, { name: '灵知·精密计算', value: -15, detail: '谢拉格干员订单获取效率 -15%' })
          } else {
            addOpBonusSum(op.charId, -15)
          }
        }
      }
    }
  }

  return { bonus, details, unquantifiedSkills, operatorBonuses, operatorBonusSums, roomBonuses }
}

/** Exposes the existing warehouse-capacity rule for event timelines without changing efficiency evaluation. */
export function evaluateManufacturingCapacity(
  room: OutputRoom,
  config: AppConfig,
  activeOperatorIds?: Set<string>,
  moraleValues?: Map<string, number>,
  preparedContext?: RiicGlobalContext,
): number {
  if (room.type !== 'manufacture') return 0
  const activeOperators: OperatorRecord[] = []
  for (let i = 0; i < room.operatorIds.length; i++) {
    const id = room.operatorIds[i]!
    const op = operatorFor(config, id)
    if (op !== undefined && activeInContext(op.charId, config, activeOperatorIds)) {
      activeOperators.push(op)
    }
  }
  let globalContext = preparedContext
  let cachedClassCounts: SkillClassCounts | null = null
  const getClassCounts = () => {
    if (cachedClassCounts === null) cachedClassCounts = roomClassCounts(activeOperators)
    return cachedClassCounts
  }
  let total = 0
  for (let i = 0; i < activeOperators.length; i++) {
    const operator = activeOperators[i]!
    const morale = moraleValues?.get(operator.charId) ?? config.operatorMorale[operator.charId] ?? 24
    const skills = operator.skills
    for (let j = 0; j < skills.length; j++) {
      const skill = skills[j]!
      if (skill.roomType !== 'MANUFACTURE') continue
      if (skill.buffId === 'manu_prod_bd[000]' && globalContext === undefined) {
        globalContext = buildRiicGlobalContext(config, activeOperatorIds, moraleValues)
      }
      total += manufactureWarehouseCapacity(skill, getParsedSkill(skill), room, operator, morale, globalContext, getClassCounts)
    }
  }
  return total
}

export function evaluateOperators(
  room: OutputRoom,
  config: AppConfig,
  activeOperatorIds?: Set<string>,
  moraleValues?: Map<string, number>,
  preparedContext?: RiicGlobalContext,
  timeContext?: TimeContext,
  options?: { includeDetails?: boolean },
): OperatorEfficiencyResult {
  const includeDetails = options?.includeDetails ?? true
  const roomOpIds = room.operatorIds
  const records = config.operatorRecords
  const controlIds = config.controlOperatorIds

  // Fast-path for empty rooms: skip all operator loops & global context construction.
  if (roomOpIds.length === 0) {
    let skillBonus = room.skillBonus
    const details: string[] = []
    const unquantifiedSkills: string[] = []
    const roomContributions: RoomBonusItem[] = []
    if (includeDetails && room.skillBonus) {
      details.push(`手动修正：${room.skillBonus > 0 ? '+' : ''}${room.skillBonus}%`)
    }
    if (room.type === 'manufacture') {
      if (controlIds.length > 0) {
        if (preparedContext !== undefined) {
          if (preparedContext.centralManufactureBonus > 0) {
            skillBonus += preparedContext.centralManufactureBonus
            if (includeDetails) {
              details.push(...preparedContext.centralManufactureDetails)
              roomContributions.push({
                source: `控制中枢：全局制造 +${preparedContext.centralManufactureBonus}%（同类取最高）`,
                value: preparedContext.centralManufactureBonus,
                detail: '同类取最高',
              })
            }
          }
          if (preparedContext.unquantifiedControlSkills.length > 0) {
            unquantifiedSkills.push(...preparedContext.unquantifiedControlSkills)
          }
        } else {
          const staticManufacture = deriveCentralManufactureBonus(config, activeOperatorIds)
          if (staticManufacture.value > 0) {
            skillBonus += staticManufacture.value
            if (includeDetails) {
              details.push(...staticManufacture.details)
              roomContributions.push({
                source: `控制中枢：全局制造 +${staticManufacture.value}%（同类取最高）`,
                value: staticManufacture.value,
                detail: '同类取最高',
              })
            }
          }
          if (staticManufacture.unquantifiedSkills.length > 0) {
            unquantifiedSkills.push(...staticManufacture.unquantifiedSkills)
          }
        }
        if (room.product === 'gold') {
          let sakikoOp: OperatorRecord | undefined
          let enthusiasm = 0
          for (let i = 0; i < controlIds.length; i++) {
            const id = controlIds[i]!
            if (!activeInContext(id, config, activeOperatorIds)) continue
            if (id === 'char_4182_oblvns') {
              sakikoOp = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
            } else if (id === 'char_4186_tmoris') enthusiasm += 10
            else if (id === 'char_4183_mortis') enthusiasm += 20
            else if (id === 'char_4185_amoris') enthusiasm += 10
            else if (id === 'char_4184_dolris') enthusiasm += config.dormitoryOccupantCount
          }
          if (sakikoOp !== undefined) {
            const sakikoBonus = (hasBuff(sakikoOp, 'control_prod_bd_spd[010]') ? 1 : 0.5) * (1 + Math.floor(enthusiasm / 20))
            skillBonus += sakikoBonus
            if (includeDetails) {
              details.push(`丰川祥子·丰富工作经验：贵金属生产力 +${sakikoBonus}%（热情值 ${enthusiasm}）`)
              roomContributions.push({
                source: '丰川祥子·丰富工作经验',
                value: sakikoBonus,
                detail: `贵金属生产力 +${sakikoBonus}%（热情值 ${enthusiasm}）`,
              })
            }
          }
        }
      }
    } else if (room.type === 'trading') {
      if (controlIds.length > 0) {
        const controlOps: OperatorRecord[] = []
        for (let i = 0; i < controlIds.length; i++) {
          const id = controlIds[i]!
          if (!activeInContext(id, config, activeOperatorIds)) continue
          const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
          if (op !== undefined) controlOps.push(op)
        }
        if (controlOps.length > 0) {
          const global = controlGlobalBonus(room, config, [], [], controlOps, false, includeDetails, activeOperatorIds, preparedContext)
          skillBonus += global.bonus
          if (includeDetails) {
            if (global.details.length) details.push(...global.details)
            if (global.roomBonuses.length) roomContributions.push(...global.roomBonuses)
          }
          if (global.unquantifiedSkills.length) unquantifiedSkills.push(...global.unquantifiedSkills)
        }
      }
      if (includeDetails && room.specialOrder === 'shiftRun') {
        details.push(
          room.level >= 3
            ? '跑单：订单生成前换入但书·β与龙舌兰·β，生成后恢复原班组'
            : '跑单：订单生成前换入但书·β，生成后恢复原班组',
        )
      }
    }
    if (includeDetails && room.skillBonus) {
      roomContributions.push({ source: '手动修正', value: room.skillBonus })
    }
    return {
      efficiencyPercent: 100 + skillBonus,
      staffBonus: 0,
      skillBonus,
      operatorNames: [],
      details,
      unquantifiedSkills,
      quality: room.quality,
      specialOrder: room.specialOrder,
      operatorContributions: [],
      roomContributions,
    }
  }

  const operators: OperatorRecord[] = []
  const activeOperators: OperatorRecord[] = []
  const exhaustedOperators: OperatorRecord[] = []
  const isPower = room.type === 'power'
  const isManufacture = room.type === 'manufacture'
  const isTrading = room.type === 'trading'
  const operatorNames = isPower ? null : new Set<string>()
  let automationOperators: Set<string> | null = null

  for (let i = 0; i < roomOpIds.length; i++) {
    const id = roomOpIds[i]!
    const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
    if (op === undefined) continue
    operators.push(op)
    if (activeInContext(op.charId, config, activeOperatorIds)) {
      activeOperators.push(op)
      if (operatorNames !== null) operatorNames.add(op.name)
      if (isManufacture && hasAutomationSkill(op)) {
        if (automationOperators === null) automationOperators = new Set<string>()
        automationOperators.add(op.charId)
      }
    } else {
      exhaustedOperators.push(op)
    }
  }

  let presentOperatorNames: ReadonlySet<string> | undefined = operatorNames ?? undefined
  if (isTrading && exhaustedOperators.length > 0) {
    const allNames = new Set<string>(operatorNames!)
    for (let i = 0; i < exhaustedOperators.length; i++) allNames.add(exhaustedOperators[i]!.name)
    presentOperatorNames = allNames
  }

  const details: string[] = []
  const unquantifiedSkills: string[] = []
  const staffCount = activeOperators.length
  const staffBonus = staffCount * (isPower ? 5 : 1)
  let skillBonus = room.skillBonus
  const globalContext = preparedContext ?? buildRiicGlobalContext(config, activeOperatorIds, moraleValues)

  // Compute active control operators ONCE (not needed for power rooms).
  let controlOps: OperatorRecord[] = []
  if (!isPower && controlIds.length > 0) {
    for (let i = 0; i < controlIds.length; i++) {
      const id = controlIds[i]!
      if (!activeInContext(id, config, activeOperatorIds)) continue
      const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
      if (op !== undefined) controlOps.push(op)
    }
  }

  const hasAutomation = automationOperators !== null && automationOperators.size > 0
  const global = isPower
    ? EMPTY_CONTROL_RESULT
    : controlGlobalBonus(
        room,
        config,
        operators,
        activeOperators,
        controlOps,
        hasAutomation,
        includeDetails,
        activeOperatorIds,
        globalContext,
      )

  let cachedClassCounts: SkillClassCounts | null = null
  const getClassCounts = (): SkillClassCounts | null => {
    if (!isManufacture) return null
    if (cachedClassCounts === null) cachedClassCounts = roomClassCounts(activeOperators)
    return cachedClassCounts
  }

  let cachedWarehouseCapacity: number | null = null
  const getWarehouseCapacity = (): number => {
    if (cachedWarehouseCapacity !== null) return cachedWarehouseCapacity
    if (!isManufacture) return 0
    let total = 0
    for (let i = 0; i < activeOperators.length; i++) {
      const operator = activeOperators[i]!
      const opMorale = moraleValues?.get(operator.charId) ?? config.operatorMorale[operator.charId] ?? 24
      const skills = operator.skills
      for (let j = 0; j < skills.length; j++) {
        const skill = skills[j]!
        total += manufactureWarehouseCapacity(skill, getParsedSkill(skill), room, operator, opMorale, globalContext, getClassCounts)
      }
    }
    cachedWarehouseCapacity = total
    return total
  }

  const manufacturePerceptionInformation = globalContext.thoughtChain.effective
  const tradingPerceptionInformation = globalContext.silentResonance.effective
  const goldProductionLines = globalContext.goldProductionLines.effective
  const kiraraGoldLines = Math.max(
    0,
    goldProductionLines - globalContext.physicalGoldProductionLines - globalContext.durinGoldProductionLines,
  )

  let cachedTradingControlMeta: { gnosisInControl: boolean; wisdelOrderLimitBonus: number } | null = null
  const getTradingControlMeta = () => {
    if (cachedTradingControlMeta !== null) return cachedTradingControlMeta
    let gnosisInControl = false
    let wisdelOrderLimitBonus = 0
    for (let i = 0; i < controlOps.length; i++) {
      const op = controlOps[i]!
      if (op.charId === 'char_206_gnosis' && hasBuff(op, 'control_tra_limit&spd[000]')) {
        gnosisInControl = true
      } else if (op.charId === 'char_1035_wisdel') {
        if (hasBuff(op, 'control_meeting&ord[001]')) wisdelOrderLimitBonus = 2
        else if (hasBuff(op, 'control_meeting&ord[000]')) wisdelOrderLimitBonus = 1
      }
    }
    cachedTradingControlMeta = { gnosisInControl, wisdelOrderLimitBonus }
    return cachedTradingControlMeta
  }

  let cachedRoomOrderLimitIncrease: number | null = null
  const getRoomOrderLimitIncrease = (): number => {
    if (cachedRoomOrderLimitIncrease !== null) return cachedRoomOrderLimitIncrease
    if (!isTrading) return 0
    const { gnosisInControl, wisdelOrderLimitBonus } = getTradingControlMeta()
    let sum = 0
    for (let i = 0; i < activeOperators.length; i++) {
      const op = activeOperators[i]!
      let opLimit = 0
      const skills = op.skills
      for (let j = 0; j < skills.length; j++) {
        const skill = skills[j]!
        if (skill.roomType === 'TRADING') {
          opLimit += orderLimitDelta(skill, getParsedSkill(skill), room, presentOperatorNames)
        }
      }
      if (gnosisInControl && matchesRiicIdentity(op, 'nationId', 'kjerag')) {
        opLimit += 6
      }
      if (op.name === '赫德雷') {
        opLimit += wisdelOrderLimitBonus
      }
      if (opLimit > 0) sum += opLimit
    }
    cachedRoomOrderLimitIncrease = sum
    return sum
  }

  const monsterCuisine = globalContext.monsterCuisine
  const worldlyFireworks = globalContext.worldlyFireworks

  let shamareActive = false
  if (isTrading) {
    for (let i = 0; i < activeOperators.length; i++) {
      if (hasBuff(activeOperators[i]!, 'trade_ord_vodfox[000]')) {
        shamareActive = true
        break
      }
    }
  }

  let cachedDormLevelSum: number | null = null
  const getDormLevelSum = (): number => {
    if (cachedDormLevelSum !== null) return cachedDormLevelSum
    let sum = 0
    const dorms = config.facilities.dormitories
    for (let i = 0; i < dorms.length; i++) sum += dorms[i]!
    cachedDormLevelSum = sum
    return sum
  }

  // Copy the same resolved, non-facility values that are actually applied below.
  // The copy skill itself is deferred until every colleague has been evaluated.
  let waaiFuCopyableBonus = 0

  if (includeDetails) {
    if (operators.length) {
      details.push(`进驻基础：${operators.length} 人，+${staffBonus}%`)
      if (exhaustedOperators.length) {
        details.push(`0 心情：进驻基础及自身技能失效：${exhaustedOperators.map((operator) => operator.name).join('、')}`)
      }
      if (hasAutomation) {
        details.push('自动化：仅清零其他干员的技能生产力，不影响每人 1% 进驻基础')
      }
    }
    if (room.skillBonus) details.push(`手动修正：${room.skillBonus > 0 ? '+' : ''}${room.skillBonus}%`)
  }

  const operatorContributions: OperatorContribution[] = []
  const roomContributions: RoomBonusItem[] = includeDetails ? [...global.roomBonuses] : []
  if (includeDetails && room.skillBonus) {
    roomContributions.push({ source: '手动修正', value: room.skillBonus })
  }

  const targetRoomType = GAME_ROOM_TYPES[room.type]
  const tradeConditionalContext: TradeConditionalContext | null = isTrading
    ? {
        config,
        roomOperators: activeOperators,
        presentOperators: globalContext.presentOperators,
        eliteFacilities: globalContext.eliteFacilities,
        woodCatnip: globalContext.woodCatnip,
        dreamLayers: globalContext.dreamLayers,
      }
    : null

  let cachedPowerRoomOperators: OperatorRecord[] | null = null
  const getPowerRoomOperators = (): OperatorRecord[] => {
    if (cachedPowerRoomOperators !== null) return cachedPowerRoomOperators
    const result: OperatorRecord[] = []
    const rooms = config.rooms
    for (let i = 0; i < rooms.length; i++) {
      const item = rooms[i]!
      if (item.type !== 'power') continue
      const opIds = item.operatorIds
      for (let j = 0; j < opIds.length; j++) {
        const id = opIds[j]!
        if (!activeInContext(id, config, activeOperatorIds)) continue
        const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
        if (op !== undefined) result.push(op)
      }
    }
    cachedPowerRoomOperators = result
    return result
  }

  // Lightweight per-active-operator totals for trading (used by Jaye & Snowsant when !includeDetails).
  const activeOpSkillTotals: number[] | null = isTrading && !includeDetails
    ? new Array<number>(activeOperators.length)
    : null
  let activeOpOrderLimitDerived: number[] | null = null

  for (let oi = 0; oi < activeOperators.length; oi++) {
    const operator = activeOperators[oi]!
    const skills = operator.skills
    const opStaff = isPower ? 5 : 1
    const opItems: OperatorBonusItem[] | null = includeDetails ? [{ name: '进驻基础', value: opStaff }] : null
    let opSkillTotal = 0

    for (let si = 0; si < skills.length; si++) {
      const skill = skills[si]!
      if (skill.roomType !== targetRoomType) continue
      const parsed = getParsedSkill(skill)
      const buffId = skill.buffId
      let applied: number | null = null
      let facilityBased = false
      let facilityDetail = ''

      if (isManufacture) {
        const morale = moraleValues?.get(operator.charId) ?? config.operatorMorale[operator.charId] ?? 24
        const moraleGap = Math.max(0, 24 - morale)
        if (buffId === 'manu_prod_spd&bd[000]') {
          let count = 0
          const present = globalContext.presentOperators
          for (let k = 0; k < present.length; k++) {
            if (hasRiicTag(present[k]!, 'sees')) count++
          }
          applied = 20 + Math.min(4, count) * 5
          if (includeDetails) facilityDetail = `S.E.E.S. 入驻人数 ${count}`
        } else if (buffId === 'manu_prod_spd&manu[100]') {
          applied = operators.length * 10
          if (includeDetails) facilityDetail = '当前站内人数 ' + operators.length
        } else if (buffId === 'manu_prod_spd&limit&bd[000]') {
          applied = 5 + globalContext.woodCatnip
          if (includeDetails) facilityDetail = '木天蓼 ' + globalContext.woodCatnip
        } else if (buffId === 'manu_formula_spd&bd[001]' || buffId === 'manu_formula_spd&bd[000]') {
          let studentPartner = false
          if (buffId === 'manu_formula_spd&bd[001]') {
            for (let k = 0; k < activeOperators.length; k++) {
              const item = activeOperators[k]!
              if (item.charId !== operator.charId && matchesRiicIdentity(item, 'teamId', 'student')) {
                studentPartner = true
                break
              }
            }
          }
          applied = room.product === 'exp' ? 30 + (studentPartner ? 10 : 0) : 0
        } else if (buffId === 'manu_prod_spd_bd[400]') {
          applied = monsterCuisine
          if (includeDetails) facilityDetail = `monster cuisine ${monsterCuisine}`
        } else if (buffId === 'manu_formula_spd&dorm&lv[000]') {
          applied = room.product === 'gold' ? getDormLevelSum() : 0
          facilityBased = true
        } else if (buffId === 'manu_formula_spd&cost_bd[100]') {
          let count = 0
          const present = globalContext.presentOperators
          for (let k = 0; k < present.length && count < 5; k++) {
            if (matchesRiicIdentity(present[k]!, 'groupId', 'rhine')) count++
          }
          applied = room.product === 'gold' ? count * 3 : 0
          if (includeDetails) facilityDetail = `Rhine operators ${count}`
        } else if (buffId === 'manu_prod_spd_bd[300]') {
          applied = Math.floor(worldlyFireworks / 3)
          if (includeDetails) facilityDetail = `worldly fireworks ${worldlyFireworks}`
        } else if (buffId === 'manu_prod_spd_train&lv[000]') {
          applied = Math.min(30, config.facilities.training * 10)
          facilityBased = true
        } else if (buffId === 'manu_token_prod_spd[010]' || buffId === 'manu_token_prod_spd[000]') {
          let count = 0
          const rooms = config.rooms
          for (let ri = 0; ri < rooms.length; ri++) {
            const item = rooms[ri]!
            if (item.type !== 'power') continue
            const opIds = item.operatorIds
            for (let j = 0; j < opIds.length; j++) {
              const id = opIds[j]!
              if (WORK_PLATFORM_IDS.has(id) && activeInContext(id, config, activeOperatorIds)) count++
            }
          }
          const rate = buffId === 'manu_token_prod_spd[010]' ? 10 : 5
          applied = room.product === 'gold' ? count * rate : 0
          facilityBased = true
          if (includeDetails) facilityDetail = `work platforms ${count}`
        } else if (buffId === 'manu_prod_spd&fraction[000]') {
          let count = 0
          for (let k = 0; k < activeOperators.length; k++) {
            if (matchesRiicIdentity(activeOperators[k]!, 'teamId', 'reserve1')) count++
          }
          applied = count * 10
        } else if (buffId === 'manu_formula_spd_P[000]') {
          let gummyInTrading = false
          if (room.product === 'exp') {
            const rooms = config.rooms
            for (let ri = 0; ri < rooms.length && !gummyInTrading; ri++) {
              const item = rooms[ri]!
              if (item.type !== 'trading') continue
              const opIds = item.operatorIds
              for (let j = 0; j < opIds.length; j++) {
                const gid = opIds[j]!
                const op = records !== undefined ? (records[gid] ?? OPERATOR_MAP.get(gid)) : OPERATOR_MAP.get(gid)
                if (op !== undefined && op.name === '古米') {
                  gummyInTrading = true
                  break
                }
              }
            }
          }
          applied = room.product === 'exp' && gummyInTrading ? 35 : 0
        } else if (buffId === 'manu_bd_to_bd[000]') {
          applied = 0
          if (includeDetails) facilityDetail = `巫术结晶 ${Math.floor(worldlyFireworks / 5)}`
        } else if (buffId === 'manu_prod_spd_bd[200]') {
          applied = Math.floor(worldlyFireworks / 5) * 1
          if (includeDetails) facilityDetail = `worldly fireworks ${worldlyFireworks}`
        } else if (buffId === 'manu_prod_spd_bd[201]') {
          applied = Math.floor(worldlyFireworks / 5) * 2
          if (includeDetails) facilityDetail = `worldly fireworks ${worldlyFireworks}`
        } else if (buffId === 'manu_formula_spd&cost_bd[000]') {
          let count = 0
          const present = globalContext.presentOperators
          for (let k = 0; k < present.length && count < 3; k++) {
            if (matchesRiicIdentity(present[k]!, 'groupId', 'blacksteel')) count++
          }
          applied = room.product === 'gold' ? count * 2 : 0
          if (includeDetails) facilityDetail = `Blacksteel operators ${count}`
        } else if (buffId === 'manu_constrLv[000]') {
          // This supplies the robots already derived by the global context. It
          // is not an additional productivity term and must not mark Minimalist unknown.
          applied = 0
          if (includeDetails) facilityDetail = `engineering robots ${globalContext.engineeringRobots}`
        } else if (buffId === 'manu_prod_spd_bd[110]' || buffId === 'manu_prod_spd_bd[100]') {
          const robots = globalContext.engineeringRobots
          const divisor = buffId === 'manu_prod_spd_bd[110]' ? 8 : 16
          applied = Math.floor(robots / divisor) * 5
          if (includeDetails) facilityDetail = `engineering robots ${robots}`
        } else if (buffId === 'manu_prod_spd_variable3[000]') {
          let sum = 0
          for (let k = 0; k < activeOperators.length; k++) {
            const item = activeOperators[k]!
            const itemMorale = moraleValues?.get(item.charId) ?? config.operatorMorale[item.charId] ?? 24
            let capacity = 0
            const itemSkills = item.skills
            for (let m = 0; m < itemSkills.length; m++) {
              const itemSkill = itemSkills[m]!
              capacity += manufactureWarehouseCapacity(itemSkill, getParsedSkill(itemSkill), room, item, itemMorale, globalContext, getClassCounts)
            }
            const increasedCapacity = Math.max(0, capacity)
            sum += increasedCapacity * (increasedCapacity > 16 ? 3 : 1)
          }
          applied = sum
          if (includeDetails) facilityDetail = `warehouse capacity ${getWarehouseCapacity()}`
        } else if (buffId === 'manu_prod_spd_bd_n1[000]') {
          applied = 0
        } else if (buffId === 'manu_prod_spd_bd[010]' || buffId === 'manu_prod_spd_bd[000]') {
          const divisor = buffId === 'manu_prod_spd_bd[010]' ? 1 : 2
          applied = Math.floor(manufacturePerceptionInformation / divisor)
          if (includeDetails) facilityDetail = `perception information ${manufacturePerceptionInformation}`
        } else if (buffId === 'manu_prod_spd_variable2[000]') {
          applied = 0 // Deferred until all colleague skills are resolved.
          if (includeDetails) facilityDetail = 'copied from other operators'
        } else if (buffId === 'manu_cost_all[000]') {
          applied = 0
        } else if (buffId === 'manu_cost[000]') {
          if (worldlyFireworks === 0 && activeOperators.length <= 1) {
            applied = null
          } else {
            applied = 0
            if (includeDetails) facilityDetail = '心情减免已由心情计算层结算'
          }
        } else if (buffId === 'manu_prod_spd_variable[000]') {
          let hasVariable3 = false
          for (let k = 0; k < activeOperators.length; k++) {
            if (hasBuff(activeOperators[k]!, 'manu_prod_spd_variable3[000]')) {
              hasVariable3 = true
              break
            }
          }
          const wc = getWarehouseCapacity()
          applied = hasVariable3 ? 0 : wc * 2
          if (includeDetails) facilityDetail = `warehouse capacity +${wc}`
        } else if (parsed.stableManufactureBonus !== null) {
          applied = temporalSkillBonus(buffId, operator.charId, timeContext) ?? parsed.stableManufactureBonus
        } else if (
          (manufactureWarehouseCapacity(skill, parsed, room, operator, morale, globalContext, getClassCounts) !== 0 ||
            buffId === 'manu_skill_limit[000]' ||
            parsed.hasWarehouseLimitText) &&
          directManufactureBonusParsed(parsed, room) === null
        ) {
          applied = 0
        } else if (operator.charId === 'char_4062_totter' && skill.name === '模糊视线') {
          applied = 30 - Math.floor(moraleGap / 4) * 5
          if (includeDetails) facilityDetail = `当前心情 ${morale.toFixed(1)}，落差 ${moraleGap.toFixed(1)}`
        } else if (operator.charId === 'char_4062_totter' && skill.name === '窗外雪啸') {
          applied = moraleGap > 12 ? 10 : 0
          if (includeDetails) facilityDetail = `当前心情 ${morale.toFixed(1)}，落差 ${moraleGap.toFixed(1)}`
        }
        if (applied === null) {
          if (includeDetails) {
            const facility = facilityCountManufactureBonusParsed(parsed, room, globalContext)
            if (facility) {
              applied = facility.value
              facilityBased = true
              facilityDetail = facility.detail
            } else {
              applied = directManufactureBonusParsed(parsed, room)
            }
          } else {
            const facVal = facilityCountManufactureBonusValue(parsed, room, globalContext)
            if (facVal !== null) {
              applied = facVal
              facilityBased = true
            } else {
              applied = directManufactureBonusParsed(parsed, room)
            }
          }
        }
        if (parsed.classLinkName !== null) {
          const counts = getClassCounts()
          if (counts !== null) {
            applied = (applied ?? 0) + (counts[parsed.classLinkName] ?? 0) * parsed.classLinkMultiplier
          }
        }
        const partnerProductMatches =
          (!parsed.hasGoldRecipeText || room.product === 'gold') &&
          (!parsed.hasExpRecipeText || room.product === 'exp') &&
          (!parsed.hasFragmentRecipeText || room.product === 'fragment')
        const target = partnerProductMatches ? sameRoomTargetBonusParsed(parsed, operatorNames!, 'manufacture') : 0
        if (target !== null) applied = (applied ?? 0) + target
        if (parsed.convertsToStandard) {
          applied = applied ?? 0
          if (includeDetails) details.push(`${operator.name}·${skill.name}：莱茵/红松技能计入标准化`)
        }
      } else if (isTrading) {
        const conditional = evaluateTradeConditionalSkill(skill, tradeConditionalContext!)
        if (conditional) {
          applied = conditional.value
          if (includeDetails) facilityDetail = conditional.detail ?? ''
        } else if (buffId === 'trade_ord_spd&dorm&lv[010]' || buffId === 'trade_ord_spd&dorm&lv[000]') {
          const multiplier = buffId === 'trade_ord_spd&dorm&lv[010]' ? 2 : 1
          applied = getDormLevelSum() * multiplier
        } else if (buffId === 'trade_ord_spd&meet[010]') {
          applied = Math.min(30, 15 + config.facilities.reception * 5)
        } else if (buffId === 'trade_ord_par&per[001]') {
          let hasInes = false
          let hasW = false
          const checkNames = (ids: readonly string[]) => {
            for (let k = 0; k < ids.length && (!hasInes || !hasW); k++) {
              const cid = ids[k]!
              const op = records !== undefined ? (records[cid] ?? OPERATOR_MAP.get(cid)) : OPERATOR_MAP.get(cid)
              if (op === undefined) continue
              if (op.name === '伊内丝') hasInes = true
              else if (op.name === 'W') hasW = true
            }
          }
          checkNames(controlIds)
          for (let ri = 0; ri < config.rooms.length && (!hasInes || !hasW); ri++) checkNames(config.rooms[ri]!.operatorIds)
          if (!hasInes || !hasW) checkNames(config.facilityOperatorIds.reception)
          if (!hasInes || !hasW) checkNames(config.facilityOperatorIds.workshop)
          if (!hasInes || !hasW) checkNames(config.facilityOperatorIds.office)
          if (!hasInes || !hasW) checkNames(config.facilityOperatorIds.training)
          if (!hasInes || !hasW) checkNames(recyclingOccupants(config))
          if (!hasInes || !hasW) checkNames(config.efficiencyResources.extraWorkplaceOperatorIds)
          applied = 30 + (hasInes ? 5 : 0) + (hasW ? 5 : 0)
        } else if (buffId === 'trade_ord_spd_ext[001]' || buffId === 'trade_ord_spd_ext[000]') {
          let ulpianus = false
          const present = globalContext.presentOperators
          for (let k = 0; k < present.length; k++) {
            if (present[k]!.name === '乌尔比安') {
              ulpianus = true
              break
            }
          }
          const is001 = buffId === 'trade_ord_spd_ext[001]'
          applied = (is001 ? 30 : 25) + (ulpianus ? (is001 ? 10 : 5) : 0)
        } else if (buffId === 'trade_ord_spd&meet[000]') {
          applied = Math.min(40, 25 + config.facilities.reception * 5)
          if (includeDetails) facilityDetail = `reception level ${config.facilities.reception}`
        } else if (buffId === 'trade_ord_spd_variable3[000]') {
          const inc = getRoomOrderLimitIncrease()
          applied = Math.min(100, Math.floor(inc / 5) * 25)
          if (includeDetails) facilityDetail = `order limit +${inc}`
        } else if (buffId === 'trade_ord_spd_variable[000]') {
          const inc = getRoomOrderLimitIncrease()
          applied = inc * 4
          if (includeDetails) facilityDetail = `order limit +${inc}`
        } else if (buffId === 'trade_ord_spd_par[001]') {
          let count = 0
          for (let k = 0; k < activeOperators.length; k++) {
            if (matchesRiicIdentity(activeOperators[k]!, 'nationId', 'laterano')) count++
          }
          applied = count * 15
        } else if (buffId === 'trade_ord_spd&limit_tag[000]') {
          const tradeIds = new Set<string>()
          const rooms = config.rooms
          for (let ri = 0; ri < rooms.length; ri++) {
            const r = rooms[ri]!
            if (r.type !== 'trading') continue
            for (let j = 0; j < r.operatorIds.length; j++) tradeIds.add(r.operatorIds[j]!)
          }
          let count = 0
          const present = globalContext.presentOperators
          for (let k = 0; k < present.length; k++) {
            const op = present[k]!
            if (tradeIds.has(op.charId) && hasRiicTag(op, 'bubbleHunter')) count++
          }
          applied = count * 20
        } else if (buffId === 'trade_ord_spd&tag[020]') {
          const count = Math.min(5, globalContext.suiFacilities)
          applied = count * 4
          if (includeDetails) facilityDetail = `Sui facilities ${count}`
        } else if (buffId === 'trade_ord_spd&share[000]' || buffId === 'trade_ord_spd&share[100]') {
          applied = Math.max(0, staffCount - 1) * 15
        } else if (buffId === 'trade_ord_spd&share[002]' || buffId === 'trade_ord_spd&share[001]' || buffId === 'trade_ord_spd&share[110]') {
          const rate = buffId === 'trade_ord_spd&share[001]' ? 10 : 20
          applied = Math.max(0, staffCount - 1) * rate
        } else if (buffId === 'trade_ord_spd_bd[100]') {
          applied = monsterCuisine
          if (includeDetails) facilityDetail = `monster cuisine ${monsterCuisine}`
        } else if (buffId === 'trade_ord_spd_bd_n2[000]') {
          applied = worldlyFireworks
          if (includeDetails) facilityDetail = `worldly fireworks ${worldlyFireworks}`
        } else if (buffId === 'trade_ord_vodfox[000]') {
          applied = Math.max(0, staffCount - 1) * 45
        } else if (parsed.isSnowsantCopy) {
          applied = 0 // Resolved after all other conditional contributions below.
        } else if (
          buffId === 'trade_ord_limit_diff[000]' ||
          buffId === 'trade_ord_limit_count[000]'
        ) {
          applied = 0
          if (includeDetails) facilityDetail = '最高阶段双技能在队友效率与容量求值后统一结算'
        } else if (buffId === 'trade_ord_spd_bd_n1[000]') {
          applied = 0
        } else if (buffId === 'trade_ord_spd_bd[010]' || buffId === 'trade_ord_spd_bd[000]') {
          const divisor = buffId === 'trade_ord_spd_bd[010]' ? 2 : 4
          applied = Math.floor(tradingPerceptionInformation / divisor)
          if (includeDetails) facilityDetail = `perception information ${tradingPerceptionInformation}`
        } else if (buffId === 'trade_ord_spd&gold[100]') {
          applied = goldProductionLines * 5
          if (includeDetails) facilityDetail = `gold production lines ${goldProductionLines}`
        } else if (buffId === 'trade_ord_line_durin[010]') {
          applied = 0
        } else if (buffId === 'trade_ord_line_gold[010]') {
          applied = 5
          if (includeDetails) facilityDetail = `实体 ${globalContext.physicalGoldProductionLines}，绮良虚拟 +${kiraraGoldLines}`
        } else if (buffId === 'trade_ord_spd&gold[010]' || buffId === 'trade_ord_spd&gold[000]') {
          const divisor = buffId === 'trade_ord_spd&gold[010]' ? 2 : 4
          applied = 5 + Math.floor(goldProductionLines / divisor) * 15
          if (includeDetails) facilityDetail = `gold production lines ${goldProductionLines}`
        } else {
          applied = parsed.directTradingVal
        }
        let target: number | null
        if (conditional?.includesNamedTarget) {
          target = null
        } else if (buffId === 'trade_ord_spd&multiPar[100]') {
          let hasExusiai = false
          for (let k = 0; k < activeOperators.length; k++) {
            if (hasRiicTag(activeOperators[k]!, 'exusiai')) {
              hasExusiai = true
              break
            }
          }
          target = hasExusiai ? 25 : 0
        } else {
          target = sameRoomTargetBonusParsed(parsed, operatorNames!, 'trading')
        }
        if (target !== null) applied = (applied ?? 0) + target
        if (TRADE_CAPACITY_OR_MORALE_ONLY_BUFFS.has(buffId)) {
          applied = 0 // Capacity/morale are evaluated in their own layers.
        }
        if (buffId === 'trade_cost&bd2[000]' || buffId === 'trade_cost&bd2[001]') {
          if (activeOperators.length <= 1) {
            applied = null
          } else {
            applied = 0
            if (includeDetails) facilityDetail = '心情减免已由心情计算层结算'
          }
        }
        if (parsed.hasSpecialTradeKeyword) {
          applied = applied ?? 0
        }
      } else {
        if (buffId === 'power_rec_spd_P2[999]') {
          const manuOps: OperatorRecord[] = []
          const rooms = config.rooms
          for (let ri = 0; ri < rooms.length; ri++) {
            const r = rooms[ri]!
            if (r.type !== 'manufacture') continue
            for (let j = 0; j < r.operatorIds.length; j++) {
              const mid = r.operatorIds[j]!
              const op = records !== undefined ? (records[mid] ?? OPERATOR_MAP.get(mid)) : OPERATOR_MAP.get(mid)
              if (op !== undefined) manuOps.push(op)
            }
          }
          applied = evaluateAigisPowerSkill(skill, manuOps)
        } else if (buffId === 'power_rec_spd&dorm&lv[000]') {
          applied = getDormLevelSum() * 0.5
        } else if (buffId === 'power_rec_rhine[000]') {
          let count = 0
          const present = globalContext.presentOperators
          for (let k = 0; k < present.length && count < 5; k++) {
            const op = present[k]!
            if (op.charId !== operator.charId && matchesRiicIdentity(op, 'groupId', 'rhine')) count++
          }
          applied = 10 + count * 3
        } else if (parsed.stablePowerBonus !== null) {
          applied = temporalSkillBonus(buffId, operator.charId, timeContext) ?? parsed.stablePowerBonus
        } else if (buffId === 'power_count[000]') {
          applied = 0 // Virtual station count is resolved by deriveEffectivePowerStations.
        } else if (buffId === 'power_rec_drone[000]') {
          applied = Math.min(25, Math.floor(globalContext.droneCapacity / 10))
        } else if (buffId === 'power_prod_spd_P[000]') {
          applied = 0
          if (includeDetails) facilityDetail = 'applied to the Wild Mane factory'
        } else if (buffId === 'power_rec_spd_ext&faction[000]') {
          const powerOps = getPowerRoomOperators()
          let found = false
          for (let k = 0; k < powerOps.length; k++) {
            const item = powerOps[k]!
            if (item.charId !== operator.charId && matchesRiicIdentity(item, 'nationId', 'laterano')) {
              found = true
              break
            }
          }
          applied = found ? 5 : 0
        } else if (buffId === 'power_rec_spd_P[000]') {
          let hasKaltsit = false
          for (let k = 0; k < controlIds.length; k++) {
            const cid = controlIds[k]!
            const op = records !== undefined ? (records[cid] ?? OPERATOR_MAP.get(cid)) : OPERATOR_MAP.get(cid)
            if (op !== undefined && op.name === '凯尔希') {
              hasKaltsit = true
              break
            }
          }
          applied = hasKaltsit ? 5 : 0
        } else if (buffId === 'power_rec_spd_ext&tag[000]') {
          const powerOps = getPowerRoomOperators()
          let found = false
          for (let k = 0; k < powerOps.length; k++) {
            const item = powerOps[k]!
            if (item.charId !== operator.charId && WORK_PLATFORM_IDS.has(item.charId)) {
              found = true
              break
            }
          }
          applied = found ? 5 : 0
        } else if (buffId === 'power_rec_spd&cost[010]' || buffId === 'power_rec_spd&cost[000]') {
          applied = 0 // Mood drain reduction evaluated in morale layer.
        } else if (buffId === 'power_rec_spd_P[001]') {
          let logosPresent = false
          const trainingIds = globalContext.trainingOperatorIds
          for (let k = 0; k < trainingIds.length; k++) {
            const id = trainingIds[k]!
            if (id === 'char_4121_logos' || id === '逻各斯' || OPERATOR_MAP.get(id)?.name === '逻各斯') {
              logosPresent = true
              break
            }
          }
          applied = logosPresent ? 5 : 0
          if (includeDetails && logosPresent) {
            facilityDetail = '逻各斯进驻训练室协助位 +5%'
          }
        } else {
          applied = parsed.directPowerVal
        }
      }

      if (
        isManufacture &&
        hasAutomation &&
        !automationOperators!.has(operator.charId) &&
        !facilityBased &&
        applied !== null
      ) {
        if (includeDetails && applied !== 0) details.push(`${operator.name}·${skill.name}：被自动化清零`)
        applied = 0
      }
      if (
        isTrading &&
        shamareActive &&
        operator.charId !== 'char_254_vodfox' &&
        applied !== null
      ) {
        if (includeDetails && applied !== 0) details.push(`${operator.name}·${skill.name}：被巫恋清零`)
        applied = 0
      }

      if (isManufacture && operator.charId !== 'char_243_waaifu' && !facilityBased && applied !== null) {
        waaiFuCopyableBonus += applied
      }
      if (applied !== null) {
        skillBonus += applied
        opSkillTotal += applied
        if (applied !== 0) {
          if (isTrading && (buffId === 'trade_ord_spd_variable[000]' || buffId === 'trade_ord_spd_variable3[000]')) {
            if (activeOpOrderLimitDerived === null) activeOpOrderLimitDerived = new Array<number>(activeOperators.length).fill(0)
            activeOpOrderLimitDerived[oi]! += applied
          }
          if (includeDetails) {
            details.push(
              `${operator.name}·${skill.name}：${applied > 0 ? '+' : ''}${applied}%${facilityDetail ? `（${facilityDetail}）` : ''}`,
            )
            opItems!.push({
              name: `${operator.name}·${skill.name}`,
              value: applied,
              detail: facilityDetail || undefined,
            })
          }
        }
      } else {
        unquantifiedSkills.push(`${operator.name}·${skill.name}`)
      }
    }

    if (includeDetails) {
      const synergies = global.operatorBonuses?.get(operator.charId)
      if (synergies !== undefined) {
        for (let k = 0; k < synergies.length; k++) {
          const syn = synergies[k]!
          opItems!.push(syn)
          opSkillTotal += syn.value
        }
      }
      operatorContributions.push({
        operatorId: operator.charId,
        operatorName: operator.name,
        staffBonus: opStaff,
        skillBonus: opSkillTotal,
        totalBonus: opStaff + opSkillTotal,
        items: opItems!,
      })
    } else if (activeOpSkillTotals !== null) {
      if (global.operatorBonusSums !== null) {
        opSkillTotal += global.operatorBonusSums.get(operator.charId) ?? 0
      }
      activeOpSkillTotals[oi] = opSkillTotal
    }
  }

  if (isManufacture && !hasAutomation) {
    let copyOperator: OperatorRecord | undefined
    for (let i = 0; i < activeOperators.length; i++) {
      if (hasBuff(activeOperators[i]!, 'manu_prod_spd_variable2[000]')) {
        copyOperator = activeOperators[i]!
        break
      }
    }
    if (copyOperator !== undefined) {
      // Preserve the separately granted knight support already included by this rule.
      let vivianaActive = false
      for (let i = 0; i < controlOps.length; i++) {
        const op = controlOps[i]!
        if (op.charId === 'char_4098_vvana' && hasBuff(op, 'control_prod_fraction[000]')) {
          vivianaActive = true
          break
        }
      }
      let knightSupport = 0
      if (vivianaActive) {
        for (let i = 0; i < activeOperators.length; i++) {
          const op = activeOperators[i]!
          if (op.charId !== copyOperator.charId && hasRiicTag(op, 'knight')) knightSupport += 7
        }
      }
      const copied = Math.min(40, Math.floor((waaiFuCopyableBonus + knightSupport) / 5) * 5)
      if (copied !== 0) {
        skillBonus += copied
        if (includeDetails) {
          const contribution = operatorContributions.find(item => item.operatorId === copyOperator!.charId)!
          const name = copyOperator.name + '·配合意识'
          contribution.items.push({ name, value: copied, detail: '复制其他干员已结算的非设施数量生产力' })
          contribution.skillBonus += copied
          contribution.totalBonus += copied
          details.push(name + '：+' + copied + '%')
        }
      }
    }
  }

  let jaye: OperatorRecord | undefined
  if (isTrading) {
    for (let i = 0; i < activeOperators.length; i++) {
      if (hasBuff(activeOperators[i]!, 'trade_ord_limit_diff[000]')) {
        jaye = activeOperators[i]!
        break
      }
    }
  }
  if (jaye !== undefined) {
    const hasCountSkill = hasBuff(jaye, 'trade_ord_limit_count[000]')
    const isElite0 = Boolean(config.jayeElite0 || !hasCountSkill)
    let snowsant: OperatorRecord | undefined
    let copySkill: OperatorSkill | undefined
    for (let i = 0; i < activeOperators.length; i++) {
      const op = activeOperators[i]!
      const skills = op.skills
      for (let j = 0; j < skills.length; j++) {
        const s = skills[j]!
        if (getParsedSkill(s).isSnowsantCopy) {
          snowsant = op
          copySkill = s
          break
        }
      }
      if (snowsant !== undefined) break
    }
    const { gnosisInControl, wisdelOrderLimitBonus } = getTradingControlMeta()
    const jayePartners = []
    for (let pi = 0; pi < activeOperators.length; pi++) {
      const op = activeOperators[pi]!
      if (op.charId === jaye.charId || op.charId === snowsant?.charId) continue
      const opSkillBonus = includeDetails
        ? operatorContributions[pi]!.skillBonus
        : activeOpSkillTotals![pi]!
      let capacity = 0
      let dependsOnOrderLimit = false
      const skills = op.skills
      for (let j = 0; j < skills.length; j++) {
        const skill = skills[j]!
        if (skill.roomType !== 'TRADING') continue
        capacity += orderLimitDelta(skill, getParsedSkill(skill), room, presentOperatorNames)
        if (skill.buffId === 'trade_ord_spd_variable[000]' || skill.buffId === 'trade_ord_spd_variable3[000]') {
          dependsOnOrderLimit = true
        }
      }
      if (gnosisInControl && matchesRiicIdentity(op, 'nationId', 'kjerag')) capacity += 6
      if (op.name === '赫德雷') capacity += wisdelOrderLimitBonus
      jayePartners.push({
        operatorId: op.charId,
        efficiency: opSkillBonus,
        snowsantCopyableEfficiency: opSkillBonus,
        orderLimitDelta: capacity,
        dependsOnOrderLimit,
        orderLimitDerivedEfficiency: activeOpOrderLimitDerived !== null ? activeOpOrderLimitDerived[pi]! : 0,
      })
    }
    const resolved = evaluateHighestPhaseJaye({
      roomLevel: room.level,
      hasBothJayeSkills: hasCountSkill && !config.jayeElite0,
      isElite0,
      clearedByShamare: shamareActive,
      snowsant: snowsant && copySkill ? { operatorId: snowsant.charId, cap: copySkill.buffId === 'trade_ord_spd_variable2[001]' ? 35 : 25 } : undefined,
      partners: jayePartners,
    })
    if (resolved.supported) {
      for (const [op, value, label] of [
        [jaye, resolved.jayeEfficiency, isElite0 ? '摊贩经济' : '摊贩经济 / 市井之道'],
        [snowsant, resolved.snowsantEfficiency, copySkill?.name ?? '天道酬勤'],
      ] as const) {
        if (!op || value === 0) continue
        skillBonus += value
        if (includeDetails) {
          const contribution = operatorContributions.find(item => item.operatorId === op.charId)!
          const name = op.name + '·' + label
          const detail = op === jaye
            ? (isElite0 ? `订单上限 ${resolved.effectiveOrderLimit}，精0跑单全额差额加成` : `订单上限 ${resolved.effectiveOrderLimit}，双技能队列项抵消`)
            : (isElite0 ? '复制其他干员订单效率' : '先复制第三人，再计入孑的容量折减')
          contribution.items.push({ name, value, detail })
          contribution.skillBonus += value
          contribution.totalBonus += value
          details.push(`${name}：+${value}%（${detail}）`)
        }
      }
    } else {
      if (isElite0) {
        unquantifiedSkills.push('孑·摊贩经济')
      } else {
        unquantifiedSkills.push('孑·摊贩经济', '孑·市井之道')
      }
      if (snowsant) unquantifiedSkills.push(snowsant.name + '·' + copySkill!.name)
      if (includeDetails) details.push(`${resolved.reason}：${resolved.detail}`)
    }
  }

  if (isTrading && !shamareActive && jaye === undefined) {
    let copyOperators: Array<{ op: OperatorRecord; skill: OperatorSkill }> | null = null
    for (let i = 0; i < activeOperators.length; i++) {
      const op = activeOperators[i]!
      const skills = op.skills
      for (let j = 0; j < skills.length; j++) {
        const s = skills[j]!
        if (getParsedSkill(s).isSnowsantCopy) {
          if (copyOperators === null) copyOperators = []
          copyOperators.push({ op, skill: s })
          break
        }
      }
    }
    if (copyOperators !== null) {
      const copyIds = new Set<string>()
      for (let i = 0; i < copyOperators.length; i++) copyIds.add(copyOperators[i]!.op.charId)
      for (let i = 0; i < copyOperators.length; i++) {
        const { op: operator, skill: copySkill } = copyOperators[i]!
        const cap: 25 | 35 = copySkill.buffId === 'trade_ord_spd_variable2[001]' ? 35 : 25
        let copied: number
        if (includeDetails) {
          copied = snowsantCopiedTradeBonus(operatorContributions, copyIds, cap)
        } else {
          let supplied = 0
          for (let k = 0; k < activeOperators.length; k++) {
            if (!copyIds.has(activeOperators[k]!.charId)) {
              supplied += activeOpSkillTotals![k]!
            }
          }
          copied = Math.min(cap, Math.max(0, Math.floor(supplied / 5) * 5))
        }
        if (copied !== 0) {
          skillBonus += copied
          if (includeDetails) {
            const contribution = operatorContributions.find(item => item.operatorId === operator.charId)!
            const name = operator.name + '·' + copySkill.name
            contribution.items.push({ name, value: copied, detail: '复制其他干员已结算订单效率' })
            contribution.skillBonus += copied
            contribution.totalBonus += copied
            details.push(name + '：+' + copied + '%')
          }
        }
      }
    }
  }

  if (includeDetails) {
    for (let i = 0; i < exhaustedOperators.length; i++) {
      const op = exhaustedOperators[i]!
      const synergies = global.operatorBonuses?.get(op.charId)
      let grantedBonus = 0
      if (synergies !== undefined) {
        for (let k = 0; k < synergies.length; k++) grantedBonus += synergies[k]!.value
      }
      operatorContributions.push({
        operatorId: op.charId,
        operatorName: op.name,
        staffBonus: 0,
        skillBonus: grantedBonus,
        totalBonus: grantedBonus,
        items: synergies !== undefined
          ? [{ name: '0 心情：进驻基础及自身技能失效', value: 0 }, ...synergies]
          : [{ name: '0 心情：进驻基础及自身技能失效', value: 0 }],
      })
    }
  }

  skillBonus += global.bonus
  if (includeDetails && global.details.length) details.push(...global.details)
  if (global.unquantifiedSkills.length) {
    unquantifiedSkills.push(...global.unquantifiedSkills)
  }
  const quality = isTrading ? inferQuality(activeOperators, room.quality) : room.quality
  const specialOrder =
    isTrading ? inferSpecialOrder(activeOperators, room.specialOrder) : room.specialOrder
  if (includeDetails && isTrading) {
    if (quality !== room.quality) {
      details.push(`订单品质：由干员技能自动切换为 ${quality === 'beta' ? 'β' : 'α'} 分布`)
    }
    if (specialOrder !== room.specialOrder) {
      details.push('特殊订单：已按进驻干员与订单优先级自动应用')
    }
    if (specialOrder === 'shiftRun') {
      details.push(
        room.level >= 3
          ? '跑单：订单生成前换入但书·β与龙舌兰·β，生成后恢复原班组'
          : '跑单：订单生成前换入但书·β，生成后恢复原班组',
      )
    }
  }

  let operatorNameList: string[]
  if (includeDetails) {
    operatorNameList = new Array(operators.length)
    for (let i = 0; i < operators.length; i++) operatorNameList[i] = operators[i]!.name
  } else {
    operatorNameList = []
  }

  return {
    efficiencyPercent: 100 + staffBonus + skillBonus,
    staffBonus,
    skillBonus,
    operatorNames: operatorNameList,
    details,
    unquantifiedSkills,
    quality,
    specialOrder,
    operatorContributions,
    roomContributions,
  }
}

export function formatStructuredContributions(result: OperatorEfficiencyResult): string {
  const parts: string[] = []
  for (const op of result.operatorContributions) {
    const itemStrs = op.items
      .filter((it) => it.value !== 0)
      .map((it) => `${it.name}${it.value >= 0 ? `+${it.value}%` : `${it.value}%`}`)
    parts.push(
      `[${op.operatorName}] ${op.totalBonus >= 0 ? `+${op.totalBonus}%` : `${op.totalBonus}%`}${itemStrs.length ? ` (${itemStrs.join(', ')})` : ''}`,
    )
  }
  for (const roomItem of result.roomContributions) {
    if (roomItem.value !== 0) {
      parts.push(`[房间/全局] ${roomItem.value >= 0 ? `+${roomItem.value}%` : `${roomItem.value}%`} (${roomItem.source})`)
    }
  }
  return parts.join('; ')
}
