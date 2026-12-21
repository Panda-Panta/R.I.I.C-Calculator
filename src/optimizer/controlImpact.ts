import type {AppConfig,OutputRoom,RoomType,SpecialOrder} from '../domain/types'
import {OPERATOR_MAP,type OperatorRecord} from '../domain/operators'
import {operatorFor} from '../domain/operatorContext'
import {matchesRiicIdentity} from '../domain/riicIdentity'
import {hasRiicTag} from '../domain/riicTags'
import {buildRiicGlobalContext,type RiicGlobalContext} from '../engine/globalContext'
import {evaluateOperators} from '../engine/operatorRules'
import type {TimeContext} from '../engine/timeDependentSkills'
import {captureOrder,getOrderDistribution,type OrderMode,type SpecialCapture} from '../rules/orderRules'
import {MANUFACTURING_FORMULAS} from '../simulator/manufacturingTimeline'
import { scoreProduction } from '../domain/productionScore'
import {virtualGoldEquivalent} from '../rules/orderValue'
import type {ProductionWeights} from '../domain/productionWeights'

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
 trainingExtraHasLogos:boolean
 powerBonusByRoomId:Map<string,number>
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

const CENTRAL_OUTPUT_OPERATOR_IDS = new Set([
 'char_1034_jesca2',
 'char_4182_oblvns',
 'char_4186_tmoris',
 'char_4183_mortis',
 'char_4185_amoris',
 'char_4184_dolris',
 'char_4098_vvana',
 'char_206_gnosis',
 'char_1035_wisdel',
 'char_416_zumama',
 'char_2015_dusk',
 'char_2023_ling',
 'char_2024_chyue',
 'char_2027_wang',
])

const CENTRAL_OUTPUT_OPERATOR_NAMES = new Set([
 '歌蕾蒂娅',
 '焰尾',
 '戴菲恩',
 '凛御银灰',
 '望',
 '凯尔希',
 '麒麟R夜刀',
 '火龙S黑角',
 '战车',
])

const CENTRAL_OUTPUT_DESC_RE = /制造站|贸易站|发电站|无人机|生产力|订单|赤金|作战记录/

interface OperatorFastPathFlags {
 presenceMask:number
 isOfficeOutputOp:boolean
 isTrainLogosOp:boolean
 isPowerCrossRoomOp:boolean
 isLaterano:boolean
 affectsCentralOutput:boolean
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
 const isOfficeOutputOp = id === 'char_436_whispr' || id === 'char_4109_baslin' || id === 'char_473_mberry'
 const isTrainLogosOp = id === 'char_4121_logos' || op.name === '逻各斯'
 const isPowerCrossRoomOp = id === 'char_1027_greyy2' || WORK_PLATFORM_IDS.has(id) || hasRiicTag(op, 'workPlatform')
 const isLaterano = matchesRiicIdentity(op, 'nationId', 'laterano')

 let affectsCentralOutput =
  CENTRAL_OUTPUT_OPERATOR_IDS.has(id) ||
  CENTRAL_OUTPUT_OPERATOR_NAMES.has(op.name) ||
  matchesRiicIdentity(op, 'groupId', 'lgd') ||
  hasRiicTag(op, 'monsterHunter') ||
  matchesRiicIdentity(op, 'teamId', 'student')

 if (!affectsCentralOutput) {
  const skills = op.skills
  for (let i = 0; i < skills.length; i++) {
   const s = skills[i]!
   if (s.roomType !== 'CONTROL') continue
   const b = s.buffId
   if (
    b.startsWith('control_prod') ||
    b.startsWith('control_tra') ||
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
    affectsCentralOutput = true
    break
   }
  }
 }

 cached = {
  presenceMask,
  isOfficeOutputOp,
  isTrainLogosOp,
  isPowerCrossRoomOp,
  isLaterano,
  affectsCentralOutput,
 }
 operatorFastPathFlagsCache.set(op, cached)
 return cached
}

const zero=():ControlDailyValue=>({exp:0,goldValue:0,orderFaceValue:0,score:0})
const score=(value:ControlDailyValue,weights?:Partial<ProductionWeights>)=>{
 value.score=scoreProduction({exp:value.exp,gold:value.goldValue/500,orderLmd:value.orderFaceValue,virtualGold:(value.virtualGoldValue??0)/500,fragments:value.fragments??0,orundum:value.orundum??0},24,weights).total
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
function collectOtherOccupants(config:AppConfig):Set<string>{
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
function validateControlAgainstOccupied(ids:readonly string[],occupied:ReadonlySet<string>):void {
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
function projectSingleRoom(
 room:OutputRoom,
 config:AppConfig,
 active:Set<string>,
 morale:Map<string,number>,
 context:RiicGlobalContext,
 timeContext?:TimeContext,
):ControlRoomProjection {
 const result=evaluateOperators(room,config,active,morale,context,timeContext)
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
   const mode:OrderMode=result.specialOrder==='pepe'?'pepe':result.specialOrder==='closure'?'closure':'gold'
   const distribution=getOrderDistribution(room.level,result.quality,mode)
   const capture=specialCapture(result.specialOrder,room.level)
   let minutes=0
   let reward=0
   let premium=0
   for(let i=0;i<distribution.length;i++){
    const o=captureOrder(distribution[i]!,capture,0)
    const p=o.probability
    minutes+=p*o.baseMinutes/(o.efficiencyAffected?efficiency:1)
    reward+=p*o.lmdReward
    premium+=p*virtualGoldEquivalent(o)*500
   }
   daily.orderFaceValue=minutes===Infinity?0:1440*reward/minutes
   if(premium>0)daily.virtualGoldValue=minutes===Infinity?0:1440*premium/minutes
  }catch(error){issues.push(`${room.id}：订单规则无法量化：${String(error)}`)}
 }
 score(daily,config.productionWeights)
 return {roomId:room.id,type:room.type,efficiencyPercent:result.efficiencyPercent,daily,details:result.details,diagnostics:issues}
}

interface InternalProjectionResult {
 projection:ControlProjection
 present:Set<string>
 active:Set<string>
 morale:Map<string,number>
 context:RiicGlobalContext
 zeroMoraleSet:Set<string> | null
}

function projectControlOutputInternal(config:AppConfig,options:ControlImpactOptions={}):InternalProjectionResult {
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
 const rooms:ControlRoomProjection[]=[]
 const daily=zero()
 let powerBonusPercent=0
 const configRooms=config.rooms
 for(let i=0;i<configRooms.length;i++){
  const room=configRooms[i]!
  if(selected&&!selected.has(room.id))continue
  const projected=projectSingleRoom(room,config,active,morale,context,options.timeContext)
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
 const projection:ControlProjection={
  rooms,
  daily:score(daily,config.productionWeights),
  activeControlCount,
  baseMoraleReductionPerHour:activeControlCount*.05,
  powerBonusPercent,
  complete:diagnostics.length===0,
  diagnostics:dedupDiagnostics,
 }
 return {projection,present,active,morale,context,zeroMoraleSet}
}

export function projectControlOutput(config:AppConfig,options:ControlImpactOptions={}):ControlProjection {
 return projectControlOutputInternal(config,options).projection
}

function computeBaselineSensitivityMask(config:AppConfig):number {
 let mask=0
 const controlIds=config.controlOperatorIds
 for(let i=0;i<controlIds.length;i++){
  if(controlIds[i]==='char_2024_chyue'){mask|=BIT_SUI;break}
 }
 const rooms=config.rooms
 for(let i=0;i<rooms.length;i++){
  const room=rooms[i]!
  const opIds=room.operatorIds
  if(room.type==='manufacture'){
   for(let j=0;j<opIds.length;j++){
    const op=operatorFor(config,opIds[j]!)
    if(!op)continue
    const skills=op.skills
    for(let k=0;k<skills.length;k++){
     const s=skills[k]!
     if(s.roomType!=='MANUFACTURE')continue
     const b=s.buffId
     if(b==='manu_prod_spd&bd[000]')mask|=BIT_SEES
     else if(b==='manu_formula_spd&cost_bd[100]')mask|=BIT_RHINE
     else if(b==='manu_formula_spd&cost_bd[000]')mask|=BIT_BLACKSTEEL
    }
   }
  }else if(room.type==='trading'){
   for(let j=0;j<opIds.length;j++){
    const op=operatorFor(config,opIds[j]!)
    if(!op)continue
    if(op.charId==='char_4055_bgsnow')mask|=BIT_DURIN
    const skills=op.skills
    for(let k=0;k<skills.length;k++){
     const s=skills[k]!
     if(s.roomType!=='TRADING')continue
     const b=s.buffId
     if(b==='trade_ord_spd&tag[020]')mask|=BIT_SUI
     else if(b==='trade_ord_spd&tag[010]')mask|=BIT_ELITE
     else if(b==='trade_ord_spd_ext[001]'||b==='trade_ord_spd_ext[000]')mask|=BIT_ULPIANUS
     else if(b==='trade_ord_spd_ext[020]'||b==='trade_ord_spd_ext[021]')mask|=BIT_VIGIL
     else if(b==='trade_ord_par&per[001]')mask|=BIT_INES_OR_W
    }
   }
  }else if(room.type==='power'){
   for(let j=0;j<opIds.length;j++){
    const op=operatorFor(config,opIds[j]!)
    if(!op)continue
    const skills=op.skills
    for(let k=0;k<skills.length;k++){
     const s=skills[k]!
     if(s.roomType!=='POWER')continue
     const b=s.buffId
     if(b==='power_rec_rhine[000]')mask|=BIT_RHINE
     else if(b==='power_rec_spd_P[001]')mask|=BIT_LOGOS_TRAIN
     else if(b==='power_rec_spd_ext&faction[000]')mask|=BIT_LATERANO_POWER
    }
   }
  }
 }
 return mask
}

/** Precomputes baseline projection and cross-room sensitivity for fast incremental candidate scoring. */
export function prepareControlProjectionBaseline(
 config:AppConfig,
 workHoursByOperator:Map<string,number>,
):ControlProjectionBaseline {
 const timeContext:TimeContext={workHoursByOperator}
 const {projection,present,active,morale,context,zeroMoraleSet}=projectControlOutputInternal(config,{timeContext})
 const powerBonusByRoomId=new Map<string,number>()
 for(let i=0;i<projection.rooms.length;i++){
  const r=projection.rooms[i]!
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
  sensitivityMask:computeBaselineSensitivityMask(config),
  trainingExtraHasLogos,
  powerBonusByRoomId,
 }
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
):boolean {
 if(targetType==='power')return false
 const op=operatorFor(config,candidateId)
 if(
  op===undefined||
  baseline.present.has(candidateId)||
  (targetType==='central'&&baseline.controlCount>=5)||
  (baseline.zeroMoraleSet!==null&&baseline.zeroMoraleSet.has(candidateId))||
  (config.operatorMorale[candidateId]??24)<=0
 )return false
 const flags=getOperatorFastPathFlags(op)
 if((flags.presenceMask&baseline.sensitivityMask)!==0)return false
 if(targetType==='meeting'||targetType==='factory'||targetType==='recycle')return true
 if(targetType==='contact')return !flags.isOfficeOutputOp
 if(targetType==='train'){
  if((baseline.sensitivityMask&BIT_LOGOS_TRAIN)!==0&&(flags.isTrainLogosOp||baseline.trainingExtraHasLogos))return false
  return true
 }
 return !flags.affectsCentralOutput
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
  const p=projectControlOutput(config,{timeContext:baseline.timeContext})
  return {output:p.daily.score,power:p.powerBonusPercent}
 }finally{
  if(addWorkHour)baseline.workHoursByOperator.delete(candidateId)
 }
}

/**
 * Computes exact `{ output, power }` after `candidateId` has been inserted into `config`.
 * Uses baseline reuse or single-room power evaluation whenever provably exact, and falls
 * back to full `projectControlOutput` otherwise.
 */
export function projectControlScoreIncremental(
 baseline:ControlProjectionBaseline,
 config:AppConfig,
 targetType:ControlIncrementalTargetType,
 targetRoom:OutputRoom | undefined,
 candidateId:string,
):{output:number;power:number} {
 if(targetType!=='power'){
  if(canReuseControlBaselineForCandidate(baseline,config,targetType,candidateId)){
   return {output:baseline.output,power:baseline.power}
  }
  return fallbackProjectScore(baseline,config,targetType,candidateId)
 }
 const op=operatorFor(config,candidateId)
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
 if(
  (flags.presenceMask&baseline.sensitivityMask)!==0||
  flags.isPowerCrossRoomOp||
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
 try{
  roomEfficiency=evaluateOperators(targetRoom,config,baseline.active,baseline.morale,baseline.context,baseline.timeContext).efficiencyPercent
 }finally{
  baseline.active.delete(candidateId)
  baseline.morale.delete(candidateId)
  if(addWorkHour)baseline.workHoursByOperator.delete(candidateId)
 }
 return {
  output:baseline.output,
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
