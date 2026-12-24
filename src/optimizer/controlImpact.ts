import type {AppConfig,OutputRoom,QualityRule,RoomType,SpecialOrder} from '../domain/types'
import {OPERATOR_MAP,type OperatorRecord} from '../domain/operators'
import {operatorFor} from '../domain/operatorContext'
import {matchesRiicIdentity} from '../domain/riicIdentity'
import {hasRiicTag} from '../domain/riicTags'
import {buildRiicGlobalContext,type RiicGlobalContext} from '../engine/globalContext'
import {evaluateOperators,type OperatorEfficiencyResult} from '../engine/operatorRules'
import type {TimeContext} from '../engine/timeDependentSkills'
import {captureOrder,getOrderDistribution,type OrderMode,type SpecialCapture} from '../rules/orderRules'
import {MANUFACTURING_FORMULAS} from '../simulator/manufacturingTimeline'
import {virtualGoldEquivalent} from '../rules/orderValue'
import {DEFAULT_PRODUCTION_WEIGHTS,type ProductionWeights} from '../domain/productionWeights'

export interface ControlDailyValue {exp:number;goldValue:number;orderFaceValue:number;score:number;virtualGoldValue?:number;fragments?:number;orundum?:number}
export interface ControlRoomProjection {
 roomId:string;type:RoomType;efficiencyPercent:number;daily:ControlDailyValue;details:string[];diagnostics:string[]
}
export interface ControlProjection {
 rooms:ControlRoomProjection[];daily:ControlDailyValue;activeControlCount:number
 baseMoraleReductionPerHour:number;powerBonusPercent:number;complete:boolean;diagnostics:string[]
}
export interface ControlImpactDelta {
 daily:ControlDailyValue;rooms:{roomId:string;efficiencyPoints:number}[]
 baseMoraleReductionPerHour:number;powerBonusPercent:number
}
export interface ControlImpactOptions {
 timeContext?:TimeContext
 /** Price only these outputs; global presence and support still use the entire config.
  * Returned daily totals, charging totals and completeness cover only the selected outputs.
  */
 selectedRoomIds?:readonly string[]
}
export interface ControlImpactAnalysis {
 baseline:ControlProjection
 members:{operatorId:string;operatorName:string;without:ControlProjection;delta:ControlImpactDelta}[]
 withoutAll:{projection:ControlProjection;delta:ControlImpactDelta}
 assumptions:string[]
}
export interface ControlConfigurationComparison {
 baseline:ControlProjection;candidate:ControlProjection;delta:ControlImpactDelta;assumptions:string[]
}
export type ControlIncrementalTargetType = 'meeting' | 'contact' | 'factory' | 'train' | 'recycle' | 'power' | 'central'
export interface ControlProjectionBaseline {
 output:number
 power:number
 controlCount:number
 present:Set<string>
 active:Set<string>
 morale:Map<string,number>
 context:RiicGlobalContext
 zeroMoraleSet:Set<string> | null
 workHoursByOperator:Map<string,number>
 timeContext:TimeContext
 sensitivityMask:number
 centralTargetMask:number
 centralManuBonus:number
 centralTradeMax:number
 centralEnthusiasm:number
 centralManuRoomCount:number
 centralExternalRoomCount:number
 hasRosmontisActive:boolean
 hasEbenholzActive:boolean
 powerCrossRoomMask:number
 greyy2PowerRoomId:string | null
 trainingExtraHasLogos:boolean
 powerBonusByRoomId:Map<string,number>
 roomDailies:ControlDailyValue[]
 roomTargetMasks:number[]
 preparedWeights:ProductionWeights
 cachedPureGlobalOutputs:Map<number,number> | undefined
 cachedGreyy2LostOutput:number | undefined
}

const BIT_SEES = 1 << 0
const BIT_RHINE = 1 << 1
const BIT_BLACKSTEEL = 1 << 2
const BIT_DURIN = 1 << 3
const BIT_SUI = 1 << 4
const BIT_ELITE = 1 << 5
const BIT_ULPIANUS = 1 << 6
const BIT_VIGIL = 1 << 7
const BIT_INES_OR_W = 1 << 8
const BIT_LOGOS_TRAIN = 1 << 9
const BIT_LATERANO_POWER = 1 << 10

// Fine-grained central/office/room target & consumer presence bits.
const CT_MANU_BLACKSTEEL = 1 << 0
const CT_MANU_KNIGHT = 1 << 1
const CT_MANU_ABYSSAL = 1 << 2
const CT_MANU_PINUS = 1 << 3
const CT_MANU_GOLD = 1 << 4
const CT_TRADE_GLASGOW = 1 << 5
const CT_TRADE_KJERAG = 1 << 6
const CT_TRADE_SIRACUSA = 1 << 7
const CT_TRADE_HOEDERER = 1 << 8
const CT_POWER_KALTSIT = 1 << 9
const CT_POWER_LANCET = 1 << 10
const CT_CTRL_AVE_OUTPUT = 1 << 11
const CT_CTRL_MH_PROD = 1 << 12
const CT_CTRL_MH_TRA = 1 << 13
const CT_CTRL_MH_RATHALOS = 1 << 14
const CT_CTRL_MH_ANY = 1 << 15
const CT_CTRL_HSGMA2 = 1 << 16
const CT_CTRL_LGD = 1 << 17
const CT_CTRL_TACHANKA = 1 << 18
const CT_CONSUMER_PERCEPTION = 1 << 19
const CT_CONSUMER_SILENT_RESONANCE = 1 << 20
const CT_CONSUMER_FIREWORKS = 1 << 21
const CT_CONSUMER_CATNIP = 1 << 22
const CT_CONSUMER_DRINK = 1 << 23
const CT_POWER_ROBOTS_GE2 = 1 << 24
const CT_MANU_HAS_POWER_MULT = 1 << 25
const CT_CTRL_SAKIKO = 1 << 26
const CT_CTRL_TRADE_ENTHUSIASM = 1 << 27
const CT_MANU_PERCEPTION_READER = 1 << 28
const CT_TRADE_PERCEPTION_READER = 1 << 29

// Power cross-room sensitivity bits for work-platform robots.
const PCR_MANU_TOKEN_ROBOTS = 1 << 0
const PCR_CTRL_TOKEN_ROBOTS = 1 << 1
const PCR_MANU_WILD_MANE = 1 << 2
const PCR_CTRL_ZUMAMA = 1 << 3
const PCR_POWER_TAG_EXT = 1 << 4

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
const CONTROL_GLOBAL_TRADE_RE = /所有贸易站订单效率\+([\d.]+)%/
const FACILITY_POWER_RE = /每个发电站为当前制造站\+([\d.]+)%的生产力/
const CENTRAL_OUTPUT_DESC_RE = /制造站|贸易站|发电站|无人机|生产力|订单|赤金|作战记录/
const NO_DETAILS = { includeDetails: false } as const

const KNOWN_HANDLED_CENTRAL_BUFFS = new Set([
 'control_prod_spd[000]',
 'control_prod_spd[1000]',
 'control_token_prod_spd3[000]',
 'control_token_prod_spd2[000]',
 'control_token_prod_spd[000]',
 'control_token_tra_spd[000]',
 'control_prod_tra_spd[000]',
 'control_bd_spd[000]',
 'control_prod_bd_spd[000]',
 'control_prod_bd_spd[010]',
 'control_prod_fraction[000]',
 'control_mp_aegir2[000]',
 'control_mp_aegir2[010]',
 'control_mp_psk[000]',
 'control_tra_limit&spd[010]',
 'control_tra_limit&spd3[000]',
 'control_tra_limit&spd2[000]',
 'control_tra_limit&spd[000]',
 'control_meeting&ord[000]',
 'control_meeting&ord[001]',
 'control_pow_bot[000]',
 'control_costToBD[000]',
 'control_mp_bd[000]',
 'control_mp_bd[010]',
 'control_mp_bd2[000]',
 'control_mp_bd&trade[000]',
 'control_mp_bd_cost_expand[000]',
 'control_mp_aegir1[000]',
 'control_mp_cost&bd2[000]',
 'control_mp_cost&bd2[010]',
 'control_mp_cost&bd3[000]',
])

interface OperatorFastPathFlags {
 presenceMask:number
 isWhispr:boolean
 isBaslin:boolean
 isMberry:boolean
 isTrainLogosOp:boolean
 isGreyy2:boolean
 isWorkPlatform:boolean
 isLaterano:boolean
 isKaltsit:boolean
 isWang:boolean
 isLgdNonHsgma2:boolean
 isMonsterHunter:boolean
 isStudent:boolean
 isZumama:boolean
 hasTokenProdLgd:boolean
 hasTokenProdMh:boolean
 hasTokenTraMh:boolean
 hasTokenProdRobots:boolean
 hasEnthusiasmTrade:boolean
 aveEnthusiasmDelta:number
 isDolris:boolean
 centralStaticManuBonus:number
 centralStaticTradeBonus:number
 centralManuTargetMask:number
 centralTradeTargetMask:number
 centralGlobalResourceMask:number
 hasUnknownCentralOutputSkill:boolean
 // Precomputed baseline-mask bits for computeBaselineMasks (avoid per-context regex/identity/skill loops)
 manuRoomMask:number
 manuSensMask:number
 manuConsumerMask:number
 manuPcrMask:number
 tradeRoomMask:number
 tradeSensMask:number
 tradeConsumerMask:number
 powerSensMask:number
 powerTargetMask:number
 powerPcrMask:number
 ctrlBaselineTargetMask:number
 ctrlBaselinePcrMask:number
}

const operatorFastPathFlagsCache = new WeakMap<OperatorRecord, OperatorFastPathFlags>()

function getOperatorFastPathFlags(op: OperatorRecord): OperatorFastPathFlags {
 let cached = operatorFastPathFlagsCache.get(op)
 if (cached !== undefined) return cached

 let presenceMask = 0
 if (hasRiicTag(op, 'sees')) presenceMask |= BIT_SEES
 if (matchesRiicIdentity(op, 'groupId', 'rhine')) presenceMask |= BIT_RHINE
 if (matchesRiicIdentity(op, 'groupId', 'blacksteel')) presenceMask |= BIT_BLACKSTEEL
 if (hasRiicTag(op, 'durin')) presenceMask |= BIT_DURIN
 if (matchesRiicIdentity(op, 'groupId', 'sui')) presenceMask |= BIT_SUI
 if (matchesRiicIdentity(op, 'groupId', 'elite')) presenceMask |= BIT_ELITE
 if (op.name === '乌尔比安') presenceMask |= BIT_ULPIANUS
 if (op.name === '伺夜') presenceMask |= BIT_VIGIL
 if (op.name === '伊内丝' || op.name === 'W') presenceMask |= BIT_INES_OR_W

 const id = op.charId
 const name = op.name
 const isWhispr = id === 'char_436_whispr'
 const isBaslin = id === 'char_4109_baslin'
 const isMberry = id === 'char_473_mberry'
 const isTrainLogosOp = id === 'char_4121_logos' || name === '逻各斯'
 const isGreyy2 = id === 'char_1027_greyy2'
 const isWorkPlatform = WORK_PLATFORM_IDS.has(id) || hasRiicTag(op, 'workPlatform')
 const isLaterano = matchesRiicIdentity(op, 'nationId', 'laterano')
 const isKaltsit = name === '凯尔希'
 const isWang = name === '望'
 const isLgdNonHsgma2 = id !== 'char_1044_hsgma2' && matchesRiicIdentity(op, 'groupId', 'lgd')
 const isMonsterHunter = hasRiicTag(op, 'monsterHunter')
 const isStudent = matchesRiicIdentity(op, 'teamId', 'student')
 const aveEnthusiasmDelta =
  id === 'char_4186_tmoris' || id === 'char_4185_amoris'
   ? 10
   : id === 'char_4183_mortis'
     ? 20
     : 0
 const isDolris = id === 'char_4184_dolris'

 let isZumama = false
 let hasTokenProdLgd = false
 let hasTokenProdMh = false
 let hasTokenTraMh = false
 let hasTokenProdRobots = false
 let hasEnthusiasmTrade = false
 let centralStaticManuBonus = 0
 let centralStaticTradeBonus = 0
 let centralManuTargetMask = 0
 let centralTradeTargetMask = 0
 let centralGlobalResourceMask = 0
 let hasUnknownCentralOutputSkill = false

 if (id === 'char_4182_oblvns') centralManuTargetMask |= CT_MANU_GOLD
 if (name === '凛御银灰') centralTradeTargetMask |= CT_TRADE_KJERAG
 if (id === 'char_2015_dusk') centralGlobalResourceMask |= CT_CONSUMER_PERCEPTION | CT_CONSUMER_FIREWORKS
 if (id === 'char_2024_chyue') centralGlobalResourceMask |= CT_CONSUMER_FIREWORKS
 if (name === '麒麟R夜刀' || name === '火龙S黑角') centralGlobalResourceMask |= CT_CONSUMER_CATNIP

 const skills = op.skills
 let manuRoomMask = 0
 let manuSensMask = 0
 let manuConsumerMask = 0
 let manuPcrMask = 0
 let tradeRoomMask = 0
 let tradeSensMask = 0
 let tradeConsumerMask = 0
 let powerSensMask = 0
 let powerTargetMask = 0
 let powerPcrMask = 0
 let ctrlBaselineTargetMask = 0
 let ctrlBaselinePcrMask = 0

 if (name === '野鬃') manuPcrMask |= PCR_MANU_WILD_MANE
 if (presenceMask & BIT_BLACKSTEEL) manuRoomMask |= CT_MANU_BLACKSTEEL
 if (hasRiicTag(op, 'knight')) manuRoomMask |= CT_MANU_KNIGHT
 if (matchesRiicIdentity(op, 'groupId', 'abyssal')) manuRoomMask |= CT_MANU_ABYSSAL
 if (matchesRiicIdentity(op, 'groupId', 'pinus')) manuRoomMask |= CT_MANU_PINUS

 if (name === '赫德雷') tradeRoomMask |= CT_TRADE_HOEDERER
 if (matchesRiicIdentity(op, 'groupId', 'glasgow')) tradeRoomMask |= CT_TRADE_GLASGOW
 if (matchesRiicIdentity(op, 'nationId', 'kjerag')) tradeRoomMask |= CT_TRADE_KJERAG
 if (matchesRiicIdentity(op, 'nationId', 'siracusa')) tradeRoomMask |= CT_TRADE_SIRACUSA

 if (id === 'char_285_medic2') powerTargetMask |= CT_POWER_LANCET
 if (id === 'char_4182_oblvns') ctrlBaselineTargetMask |= CT_CTRL_AVE_OUTPUT | CT_CTRL_SAKIKO
 if (name === '火龙S黑角') ctrlBaselineTargetMask |= CT_CTRL_MH_RATHALOS
 if (isMonsterHunter) ctrlBaselineTargetMask |= CT_CTRL_MH_ANY
 if (isLgdNonHsgma2) ctrlBaselineTargetMask |= CT_CTRL_LGD

 for (let i = 0; i < skills.length; i++) {
  const s = skills[i]!
  const rt = s.roomType
  const b = s.buffId
  if (rt === 'MANUFACTURE') {
   if (b === 'manu_prod_spd&bd[000]') manuSensMask |= BIT_SEES
   else if (b === 'manu_formula_spd&cost_bd[100]') manuSensMask |= BIT_RHINE
   else if (b === 'manu_formula_spd&cost_bd[000]') manuSensMask |= BIT_BLACKSTEEL
   else if (b === 'manu_prod_spd_bd[300]' || b === 'manu_prod_spd_bd[200]' || b === 'manu_prod_spd_bd[201]' || b === 'manu_cost[000]' || b === 'manu_bd_to_bd[000]') manuConsumerMask |= CT_CONSUMER_FIREWORKS
   else if (b === 'manu_prod_spd&limit&bd[000]') manuConsumerMask |= CT_CONSUMER_CATNIP
   else if (b === 'manu_prod_bd[000]') manuConsumerMask |= CT_CONSUMER_DRINK
   else if (b === 'manu_prod_spd_bd[010]' || b === 'manu_prod_spd_bd[000]') manuRoomMask |= CT_MANU_PERCEPTION_READER
   else if (b === 'manu_token_prod_spd[010]' || b === 'manu_token_prod_spd[000]') manuPcrMask |= PCR_MANU_TOKEN_ROBOTS
   if ((manuRoomMask & CT_MANU_HAS_POWER_MULT) === 0 && FACILITY_POWER_RE.test(s.description)) manuRoomMask |= CT_MANU_HAS_POWER_MULT
   continue
  }
  if (rt === 'TRADING') {
   if (b === 'trade_ord_spd&tag[020]') tradeSensMask |= BIT_SUI
   else if (b === 'trade_ord_spd&tag[010]') tradeSensMask |= BIT_ELITE
   else if (b === 'trade_ord_spd_ext[001]' || b === 'trade_ord_spd_ext[000]') tradeSensMask |= BIT_ULPIANUS
   else if (b === 'trade_ord_spd_ext[020]' || b === 'trade_ord_spd_ext[021]') tradeSensMask |= BIT_VIGIL
   else if (b === 'trade_ord_par&per[001]') tradeSensMask |= BIT_INES_OR_W
   else if (b === 'trade_ord_spd_bd[010]' || b === 'trade_ord_spd_bd[000]') {
    tradeConsumerMask |= CT_CONSUMER_SILENT_RESONANCE
    tradeRoomMask |= CT_TRADE_PERCEPTION_READER
   }
   else if (b === 'trade_ord_spd_bd_n2[000]') tradeConsumerMask |= CT_CONSUMER_FIREWORKS
   else if (b === 'trade_ord_spd&limit&bd[000]') tradeConsumerMask |= CT_CONSUMER_CATNIP
   continue
  }
  if (rt === 'POWER') {
   if (b === 'power_rec_rhine[000]') powerSensMask |= BIT_RHINE
   else if (b === 'power_rec_spd_P[001]') powerSensMask |= BIT_LOGOS_TRAIN
   else if (b === 'power_rec_spd_ext&faction[000]') powerSensMask |= BIT_LATERANO_POWER
   else if (b === 'power_rec_spd_P[000]') powerTargetMask |= CT_POWER_KALTSIT
   else if (b === 'power_rec_spd_ext&tag[000]') powerPcrMask |= PCR_POWER_TAG_EXT
   continue
  }
  if (rt !== 'CONTROL') continue
  if (b === 'control_mp_bd&trade[000]') ctrlBaselineTargetMask |= CT_CTRL_AVE_OUTPUT | CT_CTRL_TRADE_ENTHUSIASM
  else if (b === 'control_token_prod_spd2[000]') ctrlBaselineTargetMask |= CT_CTRL_MH_PROD
  else if (b === 'control_token_tra_spd[000]') ctrlBaselineTargetMask |= CT_CTRL_MH_TRA
  else if (b === 'control_token_prod_spd3[000]') ctrlBaselineTargetMask |= CT_CTRL_HSGMA2
  else if (b === 'control_token_prod_spd[000]') ctrlBaselinePcrMask |= PCR_CTRL_TOKEN_ROBOTS
  else if (b === 'control_mp_bd[010]' && name === '战车') ctrlBaselineTargetMask |= CT_CTRL_TACHANKA
  let handled = false
  if (b === 'control_prod_spd[000]' || b === 'control_prod_spd[1000]') {
   if (2 > centralStaticManuBonus) centralStaticManuBonus = 2
   handled = true
  } else if (b === 'control_token_prod_spd3[000]') {
   hasTokenProdLgd = true
   handled = true
  } else if (b === 'control_token_prod_spd2[000]') {
   hasTokenProdMh = true
   handled = true
  } else if (b === 'control_token_prod_spd[000]') {
   hasTokenProdRobots = true
   handled = true
  } else if (b === 'control_token_tra_spd[000]') {
   hasTokenTraMh = true
   handled = true
  } else if (b === 'control_mp_bd&trade[000]') {
   hasEnthusiasmTrade = true
   handled = true
  } else if (b === 'control_bd_spd[000]' && id === 'char_1034_jesca2') {
   centralManuTargetMask |= CT_MANU_BLACKSTEEL
   handled = true
  } else if (b === 'control_prod_fraction[000]' && id === 'char_4098_vvana') {
   centralManuTargetMask |= CT_MANU_KNIGHT
   handled = true
  } else if ((b === 'control_mp_aegir2[000]' || b === 'control_mp_aegir2[010]') && name === '歌蕾蒂娅') {
   centralManuTargetMask |= CT_MANU_ABYSSAL
   handled = true
  } else if (b === 'control_mp_psk[000]' && name === '焰尾') {
   centralManuTargetMask |= CT_MANU_PINUS
   handled = true
  } else if (b === 'control_tra_limit&spd[010]' && name === '戴菲恩') {
   centralTradeTargetMask |= CT_TRADE_GLASGOW
   handled = true
  } else if (b === 'control_tra_limit&spd2[000]' && id === 'char_4186_tmoris') {
   centralTradeTargetMask |= CT_TRADE_SIRACUSA
   handled = true
  } else if (b === 'control_tra_limit&spd[000]' && id === 'char_206_gnosis') {
   centralTradeTargetMask |= CT_TRADE_KJERAG
   handled = true
  } else if ((b === 'control_meeting&ord[000]' || b === 'control_meeting&ord[001]') && id === 'char_1035_wisdel') {
   centralTradeTargetMask |= CT_TRADE_HOEDERER
   handled = true
  } else if (b === 'control_pow_bot[000]' && id === 'char_416_zumama') {
   isZumama = true
   handled = true
  } else if (b === 'control_costToBD[000]' && id === 'char_2023_ling') {
   centralGlobalResourceMask |= CT_CONSUMER_PERCEPTION | CT_CONSUMER_FIREWORKS
   handled = true
  } else if (b === 'control_mp_bd[010]' && name === '战车') {
   centralGlobalResourceMask |= CT_CONSUMER_DRINK
   handled = true
  } else if (KNOWN_HANDLED_CENTRAL_BUFFS.has(b)) {
   handled = true
  }

  if (!isWang && b !== 'control_token_tra_spd[000]' && b !== 'control_mp_bd&trade[000]') {
   const tradeMatch = CONTROL_GLOBAL_TRADE_RE.exec(s.description)
   if (tradeMatch) {
    const val = Number(tradeMatch[1])
    if (val > centralStaticTradeBonus) centralStaticTradeBonus = val
    handled = true
   }
  }
  if (!isWang && !handled) {
   const manuMatch = CENTRAL_MANU_RE.exec(s.description)
   if (manuMatch) {
    const val = Number(manuMatch[1])
    if (val > centralStaticManuBonus) centralStaticManuBonus = val
    handled = true
   }
  }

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
  isWhispr,
  isBaslin,
  isMberry,
  isTrainLogosOp,
  isGreyy2,
  isWorkPlatform,
  isLaterano,
  isKaltsit,
  isWang,
  isLgdNonHsgma2,
  isMonsterHunter,
  isStudent,
  isZumama,
  hasTokenProdLgd,
  hasTokenProdMh,
  hasTokenTraMh,
  hasTokenProdRobots,
  hasEnthusiasmTrade,
  aveEnthusiasmDelta,
  isDolris,
  centralStaticManuBonus,
  centralStaticTradeBonus,
  centralManuTargetMask,
  centralTradeTargetMask,
  centralGlobalResourceMask,
  hasUnknownCentralOutputSkill,
  manuRoomMask,
  manuSensMask,
  manuConsumerMask,
  manuPcrMask,
  tradeRoomMask,
  tradeSensMask,
  tradeConsumerMask,
  powerSensMask,
  powerTargetMask,
  powerPcrMask,
  ctrlBaselineTargetMask,
  ctrlBaselinePcrMask,
 }
 operatorFastPathFlagsCache.set(op, cached)
 return cached
}

export function normalizeWeightsFast(input?:Partial<ProductionWeights>):ProductionWeights {
 if(input===undefined)return DEFAULT_PRODUCTION_WEIGHTS as ProductionWeights
 const exp=input.exp===undefined?DEFAULT_PRODUCTION_WEIGHTS.exp:input.exp
 const gold=input.gold===undefined?DEFAULT_PRODUCTION_WEIGHTS.gold:input.gold
 const orders=input.orders===undefined?DEFAULT_PRODUCTION_WEIGHTS.orders:input.orders
 const fragments=input.fragments===undefined?DEFAULT_PRODUCTION_WEIGHTS.fragments:input.fragments
 const orundum=input.orundum===undefined?DEFAULT_PRODUCTION_WEIGHTS.orundum:input.orundum
 if(
  typeof exp!=='number'||!Number.isFinite(exp)||exp<0||
  typeof gold!=='number'||!Number.isFinite(gold)||gold<0||
  typeof orders!=='number'||!Number.isFinite(orders)||orders<0||
  typeof fragments!=='number'||!Number.isFinite(fragments)||fragments<0||
  typeof orundum!=='number'||!Number.isFinite(orundum)||orundum<0
 ){
  throw new Error('产出加权系数必须是有限的非负数')
 }
 return {exp,gold,orders,fragments,orundum}
}

export function scoreControlDailyFast(value:ControlDailyValue,w:ProductionWeights):number {
 const rawExp=value.exp
 const rawGold=value.goldValue/500
 const rawOrders=value.orderFaceValue
 const rawVirtualGold=(value.virtualGoldValue??0)/500
 const rawFragments=value.fragments??0
 const rawOrundum=value.orundum??0
 if(
  !Number.isFinite(rawExp)||rawExp<0||
  !Number.isFinite(rawGold)||rawGold<0||
  !Number.isFinite(rawOrders)||rawOrders<0||
  !Number.isFinite(rawVirtualGold)||rawVirtualGold<0||
  !Number.isFinite(rawFragments)||rawFragments<0||
  !Number.isFinite(rawOrundum)||rawOrundum<0
 ){
  throw new Error('无效的完成产出或采样时长')
 }
 const exp=rawExp*24/24
 const goldValue=rawGold*500*24/24
 const orderValue=rawOrders*24/24
 const total=
  w.exp*exp+
  w.gold*(goldValue+rawVirtualGold*500)+
  w.orders*orderValue+
  w.fragments*rawFragments+
  w.orundum*rawOrundum
 if(!Number.isFinite(total))throw new Error('加权产出超出有效数值范围')
 return total
}

const zero=():ControlDailyValue=>({exp:0,goldValue:0,orderFaceValue:0,score:0})
export const scoreControlDaily=(value:ControlDailyValue,weights?:Partial<ProductionWeights>)=>{
 value.score=scoreControlDailyFast(value,normalizeWeightsFast(weights))
 return value
}
const assumptions=[
 '当前配置的恒定效率折算为每日连续期望产出；不是实际离散完成数，也不是经过工休模拟的长期产出。',
 '评分使用当前共享加权系数，包含特殊订单虚拟赤金、源石碎片和合成玉；不抵扣材料消耗。',
 '假定材料足够、无容量停机并及时收取；不强制消耗无人机，充能百分点单列，不折入产出评分。',
 '心情采用当前快照；缺少工作时长时暖机采用静态解释器默认值。暖机和中枢减耗对工休、休息与在岗率的影响须另跑时间模拟。',
 '移除中枢干员同时移除其基建在场条件和每名有效中枢干员 0.05/h 的基础减耗；这是配置移除边际，不是孤立的技能数值。',
 '同类取最高和组队联动使逐人移除边际不可相加；应比较完整中枢备选配置，带中枢支持的组合不预设优于其他组合。',
]
export function collectOtherOccupants(config:AppConfig):Set<string>{
 const occupied=new Set<string>()
 const rooms=config.rooms
 for(let i=0;i<rooms.length;i++){
  const ids=rooms[i]!.operatorIds
  for(let j=0;j<ids.length;j++)occupied.add(ids[j]!)
 }
 const f=config.facilityOperatorIds
 const dorms=f.dormitories
 for(let i=0;i<dorms.length;i++){
  const dorm=dorms[i]!
  for(let j=0;j<dorm.length;j++)occupied.add(dorm[j]!)
 }
 for(let i=0;i<f.reception.length;i++)occupied.add(f.reception[i]!)
 for(let i=0;i<f.workshop.length;i++)occupied.add(f.workshop[i]!)
 for(let i=0;i<f.office.length;i++)occupied.add(f.office[i]!)
 for(let i=0;i<f.training.length;i++)occupied.add(f.training[i]!)
 const extra=config.efficiencyResources.extraWorkplaceOperatorIds
 for(let i=0;i<extra.length;i++)occupied.add(extra[i]!)
 const trainingExtra=config.efficiencyResources.trainingOperatorIds
 for(let i=0;i<trainingExtra.length;i++)occupied.add(trainingExtra[i]!)
 return occupied
}
export function validateControlAgainstOccupied(ids:readonly string[],occupied:ReadonlySet<string>):void {
 const len=ids.length
 if(len>5)throw new Error('中枢名单超过五人或含重复干员')
 for(let i=0;i<len;i++){
  const id=ids[i]!
  for(let j=i+1;j<len;j++){
   if(ids[j]===id)throw new Error('中枢名单超过五人或含重复干员')
  }
 }
 for(let i=0;i<len;i++){
  const id=ids[i]!
  const op=OPERATOR_MAP.get(id)
  if(!op)throw new Error(`未知中枢干员：${id}`)
  if(occupied.has(id))throw new Error(`中枢干员已占据其他设施：${op.name}`)
 }
}
function specialCapture(special:SpecialOrder,level:number):SpecialCapture {
 switch(special){
  case 'provisoAlpha':return {proviso:1}
  case 'provisoBeta':return {proviso:2}
  case 'tequilaAlpha':return {tequila:level===3?1:0}
  case 'tequilaBeta':return {tequila:level===3?2:0}
  case 'uofficial':return {uOfficial:true}
  case 'closure':return {closure:true}
  case 'pepe':return {pepe:true}
  default:return {}
 }
}
interface PreCapturedOrderEntry {
 pBaseMinutes:number
 efficiencyAffected:boolean
}
interface PreCapturedOrderSpec {
 entries:readonly PreCapturedOrderEntry[]
 reward:number
 premium:number
}
const capturedOrderSpecCache=new Map<string,PreCapturedOrderSpec>()
function getPreCapturedOrderSpec(level:1|2|3,quality:QualityRule,specialOrder:SpecialOrder):PreCapturedOrderSpec {
 const key=`${level}|${quality}|${specialOrder}`
 let cached=capturedOrderSpecCache.get(key)
 if(cached!==undefined)return cached
 const mode:OrderMode=specialOrder==='pepe'?'pepe':specialOrder==='closure'?'closure':'gold'
 const distribution=getOrderDistribution(level,quality,mode)
 const capture=specialCapture(specialOrder,level)
 const entries:PreCapturedOrderEntry[]=new Array(distribution.length)
 let reward=0
 let premium=0
 for(let i=0;i<distribution.length;i++){
  const o=captureOrder(distribution[i]!,capture,0)
  const p=o.probability
  entries[i]={pBaseMinutes:p*o.baseMinutes,efficiencyAffected:o.efficiencyAffected}
  reward+=p*o.lmdReward
  premium+=p*virtualGoldEquivalent(o)*500
 }
 cached={entries,reward,premium}
 capturedOrderSpecCache.set(key,cached)
 return cached
}
export function priceEvaluatedRoom(
 room:OutputRoom,
 result:OperatorEfficiencyResult,
 config:AppConfig,
 skipScore=false,
 preparedWeights?:ProductionWeights,
):ControlRoomProjection {
 const daily=zero()
 const unquantified=result.unquantifiedSkills
 const issues:string[]=new Array(unquantified.length)
 for(let i=0;i<unquantified.length;i++)issues[i]=`${room.id}：未量化 ${unquantified[i]!}`
 const efficiency=result.efficiencyPercent/100
 if(!Number.isFinite(efficiency)||efficiency<0)issues.push(`${room.id}：效率无效`)
 else if(room.type==='manufacture'){
  const formula=MANUFACTURING_FORMULAS[room.product==='exp'?'exp-medium':room.product==='fragment'?'fragment-orirock':'gold']
  if(room.level<formula.requiredRoomLevel)issues.push(`${room.id}：设施等级不足以生产所选配方`)
  else {const n=1440*efficiency/formula.baseMinutes*formula.batchSize;if(room.product==='exp')daily.exp=n*1000;else if(room.product==='fragment')daily.fragments=n;else daily.goldValue=n*500}
 }else if(room.type==='trading'){
  if(room.strategy==='orundum'){
   if(room.level!==3)issues.push(`${room.id}：合成玉需要三级贸易站`)
   else daily.orundum=1440*efficiency/120*20
  }
  else if(result.specialOrder==='shiftRun')issues.push(`${room.id}：跑单需要换人时刻与等待过程，静态投影未计算该站订单价值`)
  else try{
   const spec=getPreCapturedOrderSpec(room.level,result.quality,result.specialOrder)
   const entries=spec.entries
   let minutes=0
   for(let i=0;i<entries.length;i++){
    const e=entries[i]!
    minutes+=e.pBaseMinutes/(e.efficiencyAffected?efficiency:1)
   }
   daily.orderFaceValue=minutes===Infinity?0:1440*spec.reward/minutes
   if(spec.premium>0)daily.virtualGoldValue=minutes===Infinity?0:1440*spec.premium/minutes
  }catch(error){issues.push(`${room.id}：订单规则无法量化：${String(error)}`)}
 }
 if(!skipScore){
  daily.score=scoreControlDailyFast(daily,preparedWeights??normalizeWeightsFast(config.productionWeights))
 }
 return {roomId:room.id,type:room.type,efficiencyPercent:result.efficiencyPercent,daily,details:result.details,diagnostics:issues}
}
function projectSingleRoom(
 room:OutputRoom,
 config:AppConfig,
 active:Set<string>,
 morale:Map<string,number>,
 context:RiicGlobalContext,
 timeContext?:TimeContext,
 includeDetails=true,
 skipScore=false,
 preparedWeights?:ProductionWeights,
):ControlRoomProjection {
 const result=evaluateOperators(room,config,active,morale,context,timeContext,includeDetails?undefined:NO_DETAILS)
 return priceEvaluatedRoom(room,result,config,skipScore,preparedWeights)
}

export interface InternalProjectionResult {
 projection:ControlProjection
 present:Set<string>
 active:Set<string>
 morale:Map<string,number>
 context:RiicGlobalContext
 zeroMoraleSet:Set<string> | null
 preparedWeights:ProductionWeights
}

export function projectControlOutputInternal(config:AppConfig,options:ControlImpactOptions={},includeDetails=true,skipRoomScores=false):InternalProjectionResult {
 const occupied=collectOtherOccupants(config)
 const controlIds=config.controlOperatorIds
 validateControlAgainstOccupied(controlIds,occupied)
 const selected=options.selectedRoomIds?new Set(options.selectedRoomIds):undefined
 if(selected){
  for(const id of selected){
   let found=false
   for(let i=0;i<config.rooms.length;i++){if(config.rooms[i]!.id===id){found=true;break}}
   if(!found)throw new Error(`未知投影设施：${id}`)
  }
 }
 // Reuse `occupied` as `present` after adding control operators.
 for(let i=0;i<controlIds.length;i++)occupied.add(controlIds[i]!)
 const present=occupied
 const zeroMoraleSet=config.zeroMoraleOperatorIds.length>0?new Set(config.zeroMoraleOperatorIds):null
 const active=new Set<string>()
 const morale=new Map<string,number>()
 const diagnostics:string[]=[]
 const opMorale=config.operatorMorale
 for(const id of present){
  const m=(zeroMoraleSet!==null&&zeroMoraleSet.has(id))?0:(opMorale[id]??24)
  morale.set(id,m)
  if(m>0)active.add(id)
  if(!OPERATOR_MAP.has(id))diagnostics.push(`未知在场干员：${id}`)
 }
 const context=buildRiicGlobalContext(config,active,morale)
 const preparedWeights=normalizeWeightsFast(config.productionWeights)
 const rooms:ControlRoomProjection[]=[]
 const daily=zero()
 let powerBonusPercent=0
 const configRooms=config.rooms
 for(let i=0;i<configRooms.length;i++){
  const room=configRooms[i]!
  if(selected&&!selected.has(room.id))continue
  const projected=projectSingleRoom(room,config,active,morale,context,options.timeContext,includeDetails,skipRoomScores,preparedWeights)
  rooms.push(projected)
  const rd=projected.daily
  daily.exp+=rd.exp
  daily.goldValue+=rd.goldValue
  daily.orderFaceValue+=rd.orderFaceValue
  if(rd.virtualGoldValue)daily.virtualGoldValue=(daily.virtualGoldValue??0)+rd.virtualGoldValue
  if(rd.fragments)daily.fragments=(daily.fragments??0)+rd.fragments
  if(rd.orundum)daily.orundum=(daily.orundum??0)+rd.orundum
  if(projected.type==='power')powerBonusPercent+=projected.efficiencyPercent-100
  const roomIssues=projected.diagnostics
  for(let j=0;j<roomIssues.length;j++)diagnostics.push(roomIssues[j]!)
 }
 let activeControlCount=0
 for(let i=0;i<controlIds.length;i++)if(active.has(controlIds[i]!))activeControlCount++
 const dedupDiagnostics=diagnostics.length>1?[...new Set(diagnostics)]:diagnostics
 daily.score=scoreControlDailyFast(daily,preparedWeights)
 const projection:ControlProjection={
  rooms,
  daily,
  activeControlCount,
  baseMoraleReductionPerHour:activeControlCount*.05,
  powerBonusPercent,
  complete:diagnostics.length===0,
  diagnostics:dedupDiagnostics,
 }
 return {projection,present,active,morale,context,zeroMoraleSet,preparedWeights}
}

export function projectControlOutput(config:AppConfig,options:ControlImpactOptions={}):ControlProjection {
 return projectControlOutputInternal(config,options,true).projection
}

export function projectControlOutputFast(config:AppConfig,options:ControlImpactOptions={}):ControlProjection {
 return projectControlOutputInternal(config,options,false).projection
}

function computeBaselineMasks(
 config:AppConfig,
 active:ReadonlySet<string>,
 context:RiicGlobalContext,
):{
 sensitivityMask:number
 centralTargetMask:number
 centralTradeMax:number
 centralEnthusiasm:number
 centralManuRoomCount:number
 centralExternalRoomCount:number
 hasRosmontisActive:boolean
 hasEbenholzActive:boolean
 powerCrossRoomMask:number
 greyy2PowerRoomId:string | null
 roomTargetMasks:number[]
} {
 let sensitivityMask=0
 let centralTargetMask=0
 let centralManuRoomCount=0
 let centralExternalRoomCount=0
 let activePowerRobots=0
 let hasRosmontisActive=false
 let hasEbenholzActive=false
 let powerCrossRoomMask=0
 let greyy2PowerRoomId:string | null=null

 const rooms=config.rooms
 const roomTargetMasks:number[]=new Array(rooms.length)
 for(let i=0;i<rooms.length;i++){
  const room=rooms[i]!
  const opIds=room.operatorIds
  let rMask=0
  if(room.type==='manufacture'){
   centralManuRoomCount++
   if(room.product==='gold')rMask|=CT_MANU_GOLD
   for(let j=0;j<opIds.length;j++){
    const id=opIds[j]!
    if(id==='char_391_rosmon'){
     centralTargetMask|=CT_CONSUMER_PERCEPTION
     if(active.has(id))hasRosmontisActive=true
    }
    const op=operatorFor(config,id)
    if(!op)continue
    const fl=getOperatorFastPathFlags(op)
    rMask|=fl.manuRoomMask
    sensitivityMask|=fl.manuSensMask
    centralTargetMask|=fl.manuConsumerMask
    powerCrossRoomMask|=fl.manuPcrMask
   }
  }else if(room.type==='trading'){
   centralExternalRoomCount++
   for(let j=0;j<opIds.length;j++){
    const id=opIds[j]!
    if(id==='char_4046_ebnhlz'){
     centralTargetMask|=CT_CONSUMER_PERCEPTION|CT_CONSUMER_SILENT_RESONANCE
     if(active.has(id))hasEbenholzActive=true
    }
    const op=operatorFor(config,id)
    if(!op)continue
    if(op.charId==='char_4055_bgsnow'&&context.durinGoldProductionLines<4&&config.efficiencyResources.additionalGoldProductionLines<=0){
     sensitivityMask|=BIT_DURIN
    }
    const fl=getOperatorFastPathFlags(op)
    rMask|=fl.tradeRoomMask
    sensitivityMask|=fl.tradeSensMask
    centralTargetMask|=fl.tradeConsumerMask
   }
  }else if(room.type==='power'){
   centralExternalRoomCount++
   for(let j=0;j<opIds.length;j++){
    const id=opIds[j]!
    if(id==='char_1027_greyy2'&&greyy2PowerRoomId===null)greyy2PowerRoomId=room.id
    const op=operatorFor(config,id)
    if(!op){
     if(id==='char_285_medic2')centralTargetMask|=CT_POWER_LANCET
     if(active.has(id)&&WORK_PLATFORM_IDS.has(id))activePowerRobots++
     continue
    }
    const fl=getOperatorFastPathFlags(op)
    if(active.has(id)&&fl.isWorkPlatform)activePowerRobots++
    sensitivityMask|=fl.powerSensMask
    centralTargetMask|=fl.powerTargetMask
    powerCrossRoomMask|=fl.powerPcrMask
   }
  }
  roomTargetMasks[i]=rMask
  centralTargetMask|=rMask
 }
 if(activePowerRobots>=2)centralTargetMask|=CT_POWER_ROBOTS_GE2

 const controlIds=config.controlOperatorIds
 const activeControlOps:OperatorRecord[]=[]
 const activeControlFlags:OperatorFastPathFlags[]=[]
 let enthusiasm=0
 for(let i=0;i<controlIds.length;i++){
  const id=controlIds[i]!
  if(id==='char_2024_chyue')sensitivityMask|=BIT_SUI
  if(id==='char_416_zumama')powerCrossRoomMask|=PCR_CTRL_ZUMAMA
  if(!active.has(id))continue
  const op=operatorFor(config,id)
  if(!op)continue
  const fl=getOperatorFastPathFlags(op)
  activeControlOps.push(op)
  activeControlFlags.push(fl)
  enthusiasm+=fl.aveEnthusiasmDelta+(fl.isDolris?config.dormitoryOccupantCount:0)
  centralTargetMask|=fl.ctrlBaselineTargetMask
  powerCrossRoomMask|=fl.ctrlBaselinePcrMask
 }

 let centralTradeMax=0
 for(let i=0;i<activeControlOps.length;i++){
  const fl=activeControlFlags[i]!
  if(fl.centralStaticTradeBonus>centralTradeMax)centralTradeMax=fl.centralStaticTradeBonus
  if(fl.isWang&&centralExternalRoomCount>=centralManuRoomCount&&7>centralTradeMax)centralTradeMax=7
  if(fl.hasTokenTraMh){
   for(let k=0;k<activeControlOps.length;k++){
    if(k!==i&&activeControlFlags[k]!.isMonsterHunter){
     if(7>centralTradeMax)centralTradeMax=7
     break
    }
   }
  }
  if(fl.hasEnthusiasmTrade){
   const val=Math.floor(enthusiasm/8)
   if(val>centralTradeMax)centralTradeMax=val
  }
 }

 return {
  sensitivityMask,
  centralTargetMask,
  centralTradeMax,
  centralEnthusiasm:enthusiasm,
  centralManuRoomCount,
  centralExternalRoomCount,
  hasRosmontisActive,
  hasEbenholzActive,
  powerCrossRoomMask,
  greyy2PowerRoomId,
  roomTargetMasks,
 }
}

/** Precomputes baseline projection and cross-room sensitivity for fast incremental candidate scoring. */
export function prepareControlProjectionBaseline(
 config:AppConfig,
 workHoursByOperator:Map<string,number>,
):ControlProjectionBaseline {
 const timeContext:TimeContext={workHoursByOperator}
 const {projection,present,active,morale,context,zeroMoraleSet,preparedWeights}=projectControlOutputInternal(config,{timeContext},false,true)
 const powerBonusByRoomId=new Map<string,number>()
 const roomDailies:ControlDailyValue[]=new Array(projection.rooms.length)
 for(let i=0;i<projection.rooms.length;i++){
  const r=projection.rooms[i]!
  roomDailies[i]=r.daily
  if(r.type==='power')powerBonusByRoomId.set(r.roomId,r.efficiencyPercent-100)
 }
 let trainingExtraHasLogos=false
 const extraTrain=config.efficiencyResources.trainingOperatorIds
 for(let i=0;i<extraTrain.length;i++){
  const id=extraTrain[i]!
  if(id==='char_4121_logos'||id==='逻各斯'||OPERATOR_MAP.get(id)?.name==='逻各斯'){
   trainingExtraHasLogos=true
   break
  }
 }
 const masks=computeBaselineMasks(config,active,context)
 return {
  output:projection.daily.score,
  power:projection.powerBonusPercent,
  controlCount:config.controlOperatorIds.length,
  present,
  active,
  morale,
  context,
  zeroMoraleSet,
  workHoursByOperator,
  timeContext,
  sensitivityMask:masks.sensitivityMask,
  centralTargetMask:masks.centralTargetMask,
  centralManuBonus:context.centralManufactureBonus,
  centralTradeMax:masks.centralTradeMax,
  centralEnthusiasm:masks.centralEnthusiasm,
  centralManuRoomCount:masks.centralManuRoomCount,
  centralExternalRoomCount:masks.centralExternalRoomCount,
  hasRosmontisActive:masks.hasRosmontisActive,
  hasEbenholzActive:masks.hasEbenholzActive,
  powerCrossRoomMask:masks.powerCrossRoomMask,
  greyy2PowerRoomId:masks.greyy2PowerRoomId,
  trainingExtraHasLogos,
  powerBonusByRoomId,
  roomDailies,
  roomTargetMasks:masks.roomTargetMasks,
  preparedWeights,
  cachedPureGlobalOutputs:undefined,
  cachedGreyy2LostOutput:undefined,
 }
}

interface CentralImpactClassification {
 needsFullFallback:boolean
 newManuBonus:number
 newTradeMax:number
 addEunectesPower:boolean
 addPerception10:boolean
 manuGlobalChanged:boolean
 tradeGlobalChanged:boolean
 roomMatchMask:number
 isPureGlobalTier:boolean
}

// Synchronous reusable scratch object to eliminate ~50k+ allocations per build.
const _centralImpactScratch:CentralImpactClassification={
 needsFullFallback:false,
 newManuBonus:0,
 newTradeMax:0,
 addEunectesPower:false,
 addPerception10:false,
 manuGlobalChanged:false,
 tradeGlobalChanged:false,
 roomMatchMask:0,
 isPureGlobalTier:false,
}

function classifyCentralCandidateImpact(
 baseline:ControlProjectionBaseline,
 config:AppConfig,
 flags:OperatorFastPathFlags,
 candidateId:string,
 candidateMorale:number,
):CentralImpactClassification {
 const out=_centralImpactScratch
 const tm=baseline.centralTargetMask
 let addPerception10=false
 let globalResourceHit=(flags.centralGlobalResourceMask&tm)!==0
 if(globalResourceHit&&(candidateId==='char_2023_ling'||candidateId==='char_2015_dusk')){
  const addsPerception=candidateId==='char_2023_ling'?candidateMorale<=12:candidateMorale>12
  const activeMask=addsPerception?CT_CONSUMER_PERCEPTION:CT_CONSUMER_FIREWORKS
  globalResourceHit=(activeMask&tm)!==0
  if(globalResourceHit&&addsPerception){
   // Pure +10 perceptionInformation: only affects thoughtChain/silentResonance readers.
   addPerception10=true
   globalResourceHit=false
  }
 }
 if(
  flags.hasUnknownCentralOutputSkill||
  (flags.isKaltsit&&(tm&CT_POWER_KALTSIT)!==0)||
  globalResourceHit||
  (flags.isStudent&&(tm&CT_CTRL_TACHANKA)!==0&&(tm&CT_CONSUMER_DRINK)!==0)||
  (flags.isMonsterHunter&&(tm&CT_CTRL_MH_RATHALOS)!==0&&(tm&CT_CONSUMER_CATNIP)!==0)
 ){
  out.needsFullFallback=true
  out.newManuBonus=baseline.centralManuBonus
  out.newTradeMax=baseline.centralTradeMax
  out.addEunectesPower=false
  out.addPerception10=false
  out.manuGlobalChanged=true
  out.tradeGlobalChanged=true
  out.roomMatchMask=0
  out.isPureGlobalTier=false
  return out
 }

 const addEunectesPower=
  flags.isZumama&&
  (tm&CT_POWER_LANCET)!==0&&
  (tm&CT_MANU_HAS_POWER_MULT)!==0&&
  baseline.context.effectivePowerStations.eunectesBonus===0

 let newManuBonus=baseline.centralManuBonus
 if(flags.centralStaticManuBonus>newManuBonus)newManuBonus=flags.centralStaticManuBonus
 if(flags.isWang&&baseline.centralManuRoomCount>baseline.centralExternalRoomCount&&2>newManuBonus)newManuBonus=2
 if(flags.hasTokenProdLgd&&(tm&CT_CTRL_LGD)!==0&&3>newManuBonus)newManuBonus=3
 if(flags.isLgdNonHsgma2&&(tm&CT_CTRL_HSGMA2)!==0&&3>newManuBonus)newManuBonus=3
 if(flags.hasTokenProdMh&&(tm&CT_CTRL_MH_ANY)!==0&&2>newManuBonus)newManuBonus=2
 if(flags.isMonsterHunter&&(tm&CT_CTRL_MH_PROD)!==0&&2>newManuBonus)newManuBonus=2
 if(flags.hasTokenProdRobots&&(tm&CT_POWER_ROBOTS_GE2)!==0&&2>newManuBonus)newManuBonus=2

 const manuGlobalChanged=newManuBonus!==baseline.centralManuBonus

 let newTradeMax=baseline.centralTradeMax
 if(flags.centralStaticTradeBonus>newTradeMax)newTradeMax=flags.centralStaticTradeBonus
 if(flags.isWang&&baseline.centralExternalRoomCount>=baseline.centralManuRoomCount&&7>newTradeMax)newTradeMax=7
 if(flags.hasTokenTraMh&&(tm&CT_CTRL_MH_ANY)!==0&&7>newTradeMax)newTradeMax=7
 if(flags.isMonsterHunter&&(tm&CT_CTRL_MH_TRA)!==0&&7>newTradeMax)newTradeMax=7
 const candEnthusiasm=flags.aveEnthusiasmDelta+(flags.isDolris?config.dormitoryOccupantCount:0)
 if(flags.hasEnthusiasmTrade||(candEnthusiasm>0&&(tm&CT_CTRL_TRADE_ENTHUSIASM)!==0)){
  const enthVal=Math.floor((baseline.centralEnthusiasm+candEnthusiasm)/8)
  if(enthVal>newTradeMax)newTradeMax=enthVal
 }
 const tradeGlobalChanged=newTradeMax!==baseline.centralTradeMax

 let roomMatchMask=(flags.centralManuTargetMask|flags.centralTradeTargetMask)&tm
 if(addEunectesPower)roomMatchMask|=CT_MANU_HAS_POWER_MULT
 if(candEnthusiasm>0&&(tm&CT_CTRL_SAKIKO)!==0&&(tm&CT_MANU_GOLD)!==0)roomMatchMask|=CT_MANU_GOLD
 if(addPerception10){
  if(baseline.hasRosmontisActive&&config.efficiencyResources.manufacturePerceptionInformation<=0)roomMatchMask|=CT_MANU_PERCEPTION_READER
  if(baseline.hasEbenholzActive&&config.efficiencyResources.tradingPerceptionInformation<=0)roomMatchMask|=CT_TRADE_PERCEPTION_READER
 }

 out.needsFullFallback=false
 out.newManuBonus=newManuBonus
 out.newTradeMax=newTradeMax
 out.addEunectesPower=addEunectesPower
 out.addPerception10=addPerception10
 out.manuGlobalChanged=manuGlobalChanged
 out.tradeGlobalChanged=tradeGlobalChanged
 out.roomMatchMask=roomMatchMask
 out.isPureGlobalTier=(manuGlobalChanged||tradeGlobalChanged)&&roomMatchMask===0&&!addEunectesPower&&!addPerception10
 return out
}

/**
 * Pure check (valid before or after candidate insertion): true iff inserting `candidateId`
 * into `targetType` is mathematically guaranteed to leave `output` and `power` identical
 * to `baseline` without throwing validation errors.
 */
export function canReuseControlBaselineForCandidate(
 baseline:ControlProjectionBaseline,
 config:AppConfig,
 targetType:ControlIncrementalTargetType,
 candidateId:string,
 opOverride?:OperatorRecord,
):boolean {
 if(targetType==='power')return false
 const op=opOverride??operatorFor(config,candidateId)
 const m=config.operatorMorale[candidateId]??24
 if(
  op===undefined||
  baseline.present.has(candidateId)||
  (targetType==='central'&&baseline.controlCount>=5)||
  (baseline.zeroMoraleSet!==null&&baseline.zeroMoraleSet.has(candidateId))||
  m<=0
 )return false
 const flags=getOperatorFastPathFlags(op)
 if((flags.presenceMask&baseline.sensitivityMask)!==0)return false
 if(targetType==='meeting'||targetType==='factory'||targetType==='recycle')return true
 if(targetType==='contact'){
  const tm=baseline.centralTargetMask
  if(flags.isWhispr&&(tm&CT_CONSUMER_PERCEPTION)!==0)return false
  if(flags.isBaslin&&(tm&CT_CONSUMER_SILENT_RESONANCE)!==0)return false
  if(flags.isMberry&&(tm&CT_CONSUMER_FIREWORKS)!==0)return false
  return true
 }
 if(targetType==='train'){
  if((baseline.sensitivityMask&BIT_LOGOS_TRAIN)!==0&&(flags.isTrainLogosOp||baseline.trainingExtraHasLogos))return false
  return true
 }
 const impact=classifyCentralCandidateImpact(baseline,config,flags,candidateId,m)
 return !impact.needsFullFallback&&!impact.manuGlobalChanged&&!impact.tradeGlobalChanged&&impact.roomMatchMask===0
}

function fallbackProjectScore(
 baseline:ControlProjectionBaseline,
 config:AppConfig,
 targetType:ControlIncrementalTargetType,
 candidateId:string,
):{output:number;power:number} {
 const addWorkHour=(targetType==='central'||targetType==='power')&&!baseline.workHoursByOperator.has(candidateId)
 if(addWorkHour)baseline.workHoursByOperator.set(candidateId,0)
 try{
  const p=projectControlOutputInternal(config,{timeContext:baseline.timeContext},false,true).projection
  return {output:p.daily.score,power:p.powerBonusPercent}
 }finally{
  if(addWorkHour)baseline.workHoursByOperator.delete(candidateId)
 }
}

/**
 * Computes exact `{ output, power }` after `candidateId` has been inserted into `config`.
 * Uses baseline reuse, cached global-max tiers, targeted per-room re-evaluation (central),
 * or single-room power evaluation whenever provably exact, falling back to full
 * `projectControlOutputFast` otherwise.
 */
export function projectControlScoreIncremental(
 baseline:ControlProjectionBaseline,
 config:AppConfig,
 targetType:ControlIncrementalTargetType,
 targetRoom:OutputRoom | undefined,
 candidateId:string,
 skipReuseCheck=false,
 opOverride?:OperatorRecord,
):{output:number;power:number} {
 if(targetType!=='power'){
  if(!skipReuseCheck&&canReuseControlBaselineForCandidate(baseline,config,targetType,candidateId,opOverride)){
   return {output:baseline.output,power:baseline.power}
  }
  if(targetType==='central'){
   const op=opOverride??operatorFor(config,candidateId)
   const m=config.operatorMorale[candidateId]??24
   if(
    op!==undefined&&
    !baseline.present.has(candidateId)&&
    baseline.controlCount<5&&
    (baseline.zeroMoraleSet===null||!baseline.zeroMoraleSet.has(candidateId))&&
    m>0
   ){
    const flags=getOperatorFastPathFlags(op)
    if((flags.presenceMask&baseline.sensitivityMask)===0){
     const impact=classifyCentralCandidateImpact(baseline,config,flags,candidateId,m)
     if(!impact.needsFullFallback){
      if(!impact.manuGlobalChanged&&!impact.tradeGlobalChanged&&impact.roomMatchMask===0){
       return {output:baseline.output,power:baseline.power}
      }
      const pureTierKey=impact.isPureGlobalTier?((impact.newManuBonus<<8)|impact.newTradeMax):-1
      if(pureTierKey>=0&&baseline.cachedPureGlobalOutputs!==undefined){
       const cachedOut=baseline.cachedPureGlobalOutputs.get(pureTierKey)
       if(cachedOut!==undefined)return {output:cachedOut,power:baseline.power}
      }
      baseline.active.add(candidateId)
      baseline.morale.set(candidateId,m)
      const addWorkHour=!baseline.workHoursByOperator.has(candidateId)
      if(addWorkHour)baseline.workHoursByOperator.set(candidateId,0)
      let ctxToUse=baseline.context
      if(impact.manuGlobalChanged||impact.addEunectesPower||impact.addPerception10){
       const nextCtx:RiicGlobalContext={...baseline.context}
       if(impact.manuGlobalChanged)nextCtx.centralManufactureBonus=impact.newManuBonus
       if(impact.addEunectesPower){
        nextCtx.effectivePowerStations={
         ...baseline.context.effectivePowerStations,
         count:baseline.context.effectivePowerStations.count+2,
         eunectesBonus:2,
        }
       }
       if(impact.addPerception10){
        const nextPercVal=baseline.context.perceptionInformation.derived+10
        nextCtx.perceptionInformation={...baseline.context.perceptionInformation,derived:nextPercVal,effective:nextPercVal}
        if(baseline.hasRosmontisActive&&baseline.context.thoughtChain.override===null){
         nextCtx.thoughtChain={...baseline.context.thoughtChain,derived:nextPercVal,effective:nextPercVal}
        }
        if(baseline.hasEbenholzActive&&baseline.context.silentResonance.override===null){
         const nextRes=baseline.context.silentResonance.derived+10
         nextCtx.silentResonance={...baseline.context.silentResonance,derived:nextRes,effective:nextRes}
        }
       }
       ctxToUse=nextCtx
      }
      try{
       const daily=zero()
       const configRooms=config.rooms
       const roomMasks=baseline.roomTargetMasks
       const matchMask=impact.roomMatchMask
       const manuChanged=impact.manuGlobalChanged
       const tradeChanged=impact.tradeGlobalChanged
       for(let i=0;i<configRooms.length;i++){
        const room=configRooms[i]!
        const recompute=
         (room.type==='manufacture'&&manuChanged)||
         (room.type==='trading'&&tradeChanged)||
         (matchMask!==0&&(roomMasks[i]!&matchMask)!==0)
        const rd=recompute
         ? projectSingleRoom(room,config,baseline.active,baseline.morale,ctxToUse,baseline.timeContext,false,true).daily
         : baseline.roomDailies[i]!
        daily.exp+=rd.exp
        daily.goldValue+=rd.goldValue
        daily.orderFaceValue+=rd.orderFaceValue
        if(rd.virtualGoldValue)daily.virtualGoldValue=(daily.virtualGoldValue??0)+rd.virtualGoldValue
        if(rd.fragments)daily.fragments=(daily.fragments??0)+rd.fragments
        if(rd.orundum)daily.orundum=(daily.orundum??0)+rd.orundum
       }
       const outScore=scoreControlDailyFast(daily,baseline.preparedWeights)
       if(pureTierKey>=0){
        if(baseline.cachedPureGlobalOutputs===undefined)baseline.cachedPureGlobalOutputs=new Map()
        baseline.cachedPureGlobalOutputs.set(pureTierKey,outScore)
       }
       return {output:outScore,power:baseline.power}
      }finally{
       baseline.active.delete(candidateId)
       baseline.morale.delete(candidateId)
       if(addWorkHour)baseline.workHoursByOperator.delete(candidateId)
      }
     }
    }
   }
  }
  return fallbackProjectScore(baseline,config,targetType,candidateId)
 }
 const op=opOverride??operatorFor(config,candidateId)
 if(
  op===undefined||
  targetRoom===undefined||
  baseline.present.has(candidateId)||
  (baseline.zeroMoraleSet!==null&&baseline.zeroMoraleSet.has(candidateId))
 ){
  return fallbackProjectScore(baseline,config,targetType,candidateId)
 }
 const m=config.operatorMorale[candidateId]??24
 if(m<=0)return fallbackProjectScore(baseline,config,targetType,candidateId)
 const flags=getOperatorFastPathFlags(op)
 const pcr=baseline.powerCrossRoomMask
 const greyy2Lost=
  flags.isWorkPlatform&&
  baseline.greyy2PowerRoomId!==null&&
  baseline.greyy2PowerRoomId!==targetRoom.id&&
  baseline.context.effectivePowerStations.greyBonus>0
 const otherWorkPlatformCrossImpact=
  flags.isWorkPlatform&&(
   (pcr&(PCR_MANU_TOKEN_ROBOTS|PCR_CTRL_TOKEN_ROBOTS|PCR_POWER_TAG_EXT))!==0||
   (candidateId==='char_4000_jnight'&&(pcr&PCR_MANU_WILD_MANE)!==0)||
   (candidateId==='char_285_medic2'&&(pcr&PCR_CTRL_ZUMAMA)!==0)
  )
 if(
  (flags.presenceMask&baseline.sensitivityMask)!==0||
  flags.isGreyy2||
  otherWorkPlatformCrossImpact||
  (flags.isLaterano&&(baseline.sensitivityMask&BIT_LATERANO_POWER)!==0)
 ){
  return fallbackProjectScore(baseline,config,targetType,candidateId)
 }
 const basePowerBonus=baseline.powerBonusByRoomId.get(targetRoom.id)
 if(basePowerBonus===undefined)return fallbackProjectScore(baseline,config,targetType,candidateId)

 baseline.active.add(candidateId)
 baseline.morale.set(candidateId,m)
 const addWorkHour=!baseline.workHoursByOperator.has(candidateId)
 if(addWorkHour)baseline.workHoursByOperator.set(candidateId,0)
 let roomEfficiency:number
 let outputVal=baseline.output
 try{
  let ctxToUse=baseline.context
  if(greyy2Lost&&(baseline.centralTargetMask&CT_MANU_HAS_POWER_MULT)!==0){
   if(baseline.cachedGreyy2LostOutput!==undefined){
    outputVal=baseline.cachedGreyy2LostOutput
   }else{
    const eps=baseline.context.effectivePowerStations
    ctxToUse={
     ...baseline.context,
     effectivePowerStations:{
      ...eps,
      count:eps.count-eps.greyBonus,
      greyBonus:0,
     },
    }
    const daily=zero()
    const configRooms=config.rooms
    const roomMasks=baseline.roomTargetMasks
    for(let i=0;i<configRooms.length;i++){
     const room=configRooms[i]!
     const rd=(roomMasks[i]!&CT_MANU_HAS_POWER_MULT)!==0
      ? projectSingleRoom(room,config,baseline.active,baseline.morale,ctxToUse,baseline.timeContext,false,true).daily
      : baseline.roomDailies[i]!
     daily.exp+=rd.exp
     daily.goldValue+=rd.goldValue
     daily.orderFaceValue+=rd.orderFaceValue
     if(rd.virtualGoldValue)daily.virtualGoldValue=(daily.virtualGoldValue??0)+rd.virtualGoldValue
     if(rd.fragments)daily.fragments=(daily.fragments??0)+rd.fragments
     if(rd.orundum)daily.orundum=(daily.orundum??0)+rd.orundum
    }
    outputVal=scoreControlDailyFast(daily,baseline.preparedWeights)
    baseline.cachedGreyy2LostOutput=outputVal
   }
  }
  roomEfficiency=evaluateOperators(targetRoom,config,baseline.active,baseline.morale,ctxToUse,baseline.timeContext,NO_DETAILS).efficiencyPercent
 }finally{
  baseline.active.delete(candidateId)
  baseline.morale.delete(candidateId)
  if(addWorkHour)baseline.workHoursByOperator.delete(candidateId)
 }
 return {
  output:outputVal,
  power:baseline.power-basePowerBonus+(roomEfficiency-100),
 }
}
const project=projectControlOutput
function subtract(a:ControlProjection,b:ControlProjection):ControlImpactDelta {
 return {daily:{exp:a.daily.exp-b.daily.exp,goldValue:a.daily.goldValue-b.daily.goldValue,orderFaceValue:a.daily.orderFaceValue-b.daily.orderFaceValue,score:a.daily.score-b.daily.score},
  rooms:a.rooms.map(room=>({roomId:room.roomId,efficiencyPoints:room.efficiencyPercent-b.rooms.find(r=>r.roomId===room.roomId)!.efficiencyPercent})),
  baseMoraleReductionPerHour:a.baseMoraleReductionPerHour-b.baseMoraleReductionPerHour,powerBonusPercent:a.powerBonusPercent-b.powerBonusPercent}
}
/** Leave-one-out changes are baseline minus removal, and are deliberately not additive. */
export function analyzeControlImpact(config:AppConfig,options:ControlImpactOptions={}):ControlImpactAnalysis {
 const base=structuredClone(config),baseline=project(base,options)
 const members=base.controlOperatorIds.map(operatorId=>{
  const altered=structuredClone(base);altered.controlOperatorIds=altered.controlOperatorIds.filter(id=>id!==operatorId)
  const without=project(altered,options)
  return {operatorId,operatorName:OPERATOR_MAP.get(operatorId)!.name,without,delta:subtract(baseline,without)}
 })
 const empty=structuredClone(base);empty.controlOperatorIds=[]
 const projection=project(empty,options)
 return {baseline,members,withoutAll:{projection,delta:subtract(baseline,projection)},assumptions:[...assumptions]}
}
/** Candidate minus original: compare an actual occupied-slot opportunity, not only an empty control room. */
export function compareControlConfigurations(config:AppConfig,ids:readonly string[],options:ControlImpactOptions={}):ControlConfigurationComparison {
 const base=structuredClone(config),altered=structuredClone(config);altered.controlOperatorIds=[...ids]
 const baseline=project(base,options),candidate=project(altered,options)
 return {baseline,candidate,delta:subtract(candidate,baseline),assumptions:[...assumptions]}
}
