import { eligibleSingleRecoveryTargets, hasSingleRecoverySkill } from '../engine/singleRecoveryEligibility'
import {createSimulationActivityMonitor, type SimulationActivity} from './simulationActivity'
import {isDeferredShiftResolved} from './shiftDeferrals'
import {mowerCoordinationRates} from './mowerCoordinationRates'
import {resolveInventoryProduction} from './inventorySimulation'
import { parseProduct, serializeProduct } from '../domain/mowerProducts'
import {createMowerClueIO} from './mowerNativeClueIO'
import {createReceptionClueTimeline, type ReceptionClueCacheHint, type ReceptionClueReport} from './receptionClueTimeline'
import {createMowerProductionIO} from './mowerNativeProductionIO'
import {mowerConfirmedRecoveryTargets} from '../scheduler/mowerDormRecovery'
import { createBackupPlanController } from '../scheduler/backupPlans'
import { inventoryOperatorRecords, operatorFor, hasOperatorSkill } from '../domain/operatorContext'
import {createProductionTimeline,assertRunOrderMode,type ProductionOptions,type ProductionReport,type ProductionFrame} from './productionTimeline'
import {createDefaultConfig,createRoom} from '../domain/defaults'
import { isDroneCapacity, resolveDroneCapacity } from '../domain/droneCapacity'
import {OPERATORS,OPERATOR_MAP,type OperatorRecord} from '../domain/operators'
import {matchesRiicFaction,matchesRiicIdentity} from '../domain/riicIdentity'
import {isWanderingMedic} from '../engine/supportRecovery'
import {compileOperatorInventory,type OwnedOperatorInput} from '../domain/operatorInventory'
import {validateScheduleInventory} from '../scheduler/inventoryValidation'
import type {AppConfig,EfficiencyResources} from '../domain/types'
import {currentMoraleRates} from '../engine/morale'
import {evaluateRecycleEfficiency} from '../engine/supportFacilitySkills'
import {evaluateDormitoryRecovery} from '../engine/dormitoryRecovery'
import {evaluateOperators,type OperatorEfficiencyResult} from '../engine/operatorRules'
import {buildRiicGlobalContext} from '../engine/globalContext'
import {getTemporalSkillBoundaries,isWarmupSkill} from '../engine/timeDependentSkills'
import type {CompiledSchedule} from '../scheduler/types'
import {compiledScheduleToRuntimeConfig} from '../scheduler/scheduleAdapter'
import {normalizeMowerRecoveryBeds} from '../scheduler/mowerRecoveryBeds'
import {advanceRoster,createRosterRuntime,MORALE_EPSILON,nextRosterEventHours,nextRosterActionHours,settleRoster,type RuntimeState,type RuntimeRates,type RuntimeEvent,type RuntimePosition} from '../scheduler/rosterRuntime'
import {activeMoraleRatesCache,createActiveMoraleDerivatives} from '../scheduler/rosterMorale'
import {getMowerPhysicalMutationEpoch} from '../scheduler/mowerSourceRuntime'

/** Optional prediction-only observation host. Never installed on full production runs. */
export interface ScheduleOrderClock {
 rates:Pick<RuntimeRates,'mowerRunOrderIO'|'mowerNotificationIO'|'mowerTodoListVisible'|'mowerTodoTaskIO'|'mowerClueIO'>
 advance(hours:number,frame:ProductionFrame):void
 settle?(frame:ProductionFrame):void
 nextStep?(maximum:number,getFrame:(offset:number)=>ProductionFrame):number
 diagnostics?:{code:string;message:string}[]
}
export type ScheduleOrderClockFactory=(schedule:CompiledSchedule,state:RuntimeState,frame:()=>ProductionFrame)=>ScheduleOrderClock

export interface ScheduleSimulationProgress {
 phase:'warmup'|'sampling'; elapsedHours:number; totalHours:number; warmupHours:number
 activity?:SimulationActivity
}
export interface ScheduleSimulationOptions {
 /** The complete-preview alpha scheduler requires an explicit opt-in. */
 schedulingModel?:'mower-default'|'mower-alpha'
 productionWeights?:import('../domain/productionWeights').ProductionWeights
 operatorInventory?:OwnedOperatorInput[]
 jayeElite0?:boolean
 production?:ProductionOptions
 /** Validation-only switch for the old ideal path that omitted order wakes. */
 experimentalDisableIdealWake?:boolean
 /** Opt-in high-speed screening mode: preserves Mower shift/morale/skill rules while collapsing sub-second UI sleeps, wake-only run-order no-ops, and non-relevant morale split thresholds. */
 fastScreening?:boolean
 sampleHours?:number; warmupHours?:number; maxStepHours?:number; maxEvents?:number
 warmupModel?:'continuous'|'hourly'; recordSegments?:boolean
 consumptionOverrides?:Record<string,number>; recoveryOverrides?:Record<string,number>
 atmosphereByRoom?:Record<string,number>
 /** Explicit local target assumptions take precedence; ineligible targets waste the single bonus. */
 recoveryTargetByProvider?:Record<string,string>
 initialWorkHours?:Record<string,number>; efficiencyResources?:Partial<EfficiencyResources>
}
export interface SimulatedOperator {
 operatorId:string; operatorName:string; mainWorkHours:number; substituteWorkHours:number
 workHours:number; exhaustedHours:number; restHours:number; idleHours:number
 /** Measured occupancy of the explicit permanent primary slot. */
 permanentPrimaryOccupancyHours?:number
 workFraction:number; workRestRatio:number|null; initialMorale:number; finalMorale:number
}
export interface SimulatedRoom {
 roomId:string; roomType:string; averageEfficiencyPercent:number; efficiencyPercentHours:number
 occupiedHours:number; teams:{operatorIds:string[]; hours:number; fraction:number}[]
}
export interface ScheduleSegment {start:number;end:number;occupants:Record<string,string>;bedOccupants:Record<string,string>;morale:Record<string,number>;efficiencyPercent:Record<string,number>}
export interface ScheduleSimulationReport {
 schemaVersion:1; engine:'mower-morale-v1'; success:boolean; elapsedHours:number; observedHours:number
 inputs:{schedule:CompiledSchedule;options:ScheduleSimulationOptions}
 assumptions:{schedulingModel?:'mower-default'|'mower-alpha';sampleHours:number;warmupHours:number;maxStepHours:number;warmupModel:'continuous'|'hourly';restingThreshold:number;operationDurationHours:0;dormAtmosphere:string;singleRecoveryTarget:string}
 production?:ProductionReport
 receptionClues?:ReceptionClueReport
 operators:SimulatedOperator[];rooms:SimulatedRoom[];events:RuntimeEvent[];segments:ScheduleSegment[]
 diagnostics:{code:string;message:string}[]
 shiftDeferrals?:{key:string;operatorIds:string[];blockedAt:number;resolvedAt?:number}[]
}
const EPS=MORALE_EPSILON
const RATE_THRESHOLDS:number[]=[4,8,12,16,18,20]
const MASK_12=1
const MASK_18=2
const MASK_20=4
const MASK_TOTTER=8
const MASKED_RATE_THRESHOLDS:readonly (readonly number[])[]=Array.from({length:16},(_,mask)=>{
 if(mask===0)return []
 const list:number[]=[]
 if(mask&MASK_TOTTER)list.push(4,8)
 if(mask&(MASK_12|MASK_TOTTER))list.push(12)
 if(mask&MASK_TOTTER)list.push(16)
 if(mask&MASK_18)list.push(18)
 if(mask&(MASK_20|MASK_TOTTER))list.push(20)
 return list
})
const NO_DETAILS={includeDetails:false} as const
const EMPTY_EVENTS:readonly RuntimeEvent[]=[]
const EMPTY_MORALE_MAP:ReadonlyMap<string,number>=new Map()
interface AdditiveTemporalSpec {
 roomType:'MANUFACTURE'|'POWER'
 initial:number
 slope:number
 cap:number
 delayedThreshold:number
 delayedBonus:number
 stableBonus:number
}
const ADDITIVE_TEMPORAL_SKILLS=new Map<string,AdditiveTemporalSpec>([
 ['manu_prod_spd_addition[100]',{roomType:'MANUFACTURE',initial:0,slope:2,cap:20,delayedThreshold:0,delayedBonus:0,stableBonus:20}],
 ['manu_prod_spd_addition[030]',{roomType:'MANUFACTURE',initial:20,slope:1,cap:25,delayedThreshold:0,delayedBonus:0,stableBonus:25}],
 ['manu_prod_spd_addition[031]',{roomType:'MANUFACTURE',initial:20,slope:1,cap:25,delayedThreshold:0,delayedBonus:0,stableBonus:25}],
 ['manu_prod_spd_addition[040]',{roomType:'MANUFACTURE',initial:15,slope:2,cap:25,delayedThreshold:0,delayedBonus:0,stableBonus:25}],
 ['manu_prod_spd_addition[041]',{roomType:'MANUFACTURE',initial:15,slope:2,cap:25,delayedThreshold:0,delayedBonus:0,stableBonus:25}],
 ['manu_prod_cost_min[001]',{roomType:'MANUFACTURE',initial:0,slope:0,cap:10,delayedThreshold:12,delayedBonus:10,stableBonus:10}],
 ['power_rec_spd&addition[000]',{roomType:'POWER',initial:10,slope:1,cap:15,delayedThreshold:0,delayedBonus:0,stableBonus:15}],
 ['power_rec_spd&addition[001]',{roomType:'POWER',initial:15,slope:1,cap:20,delayedThreshold:0,delayedBonus:0,stableBonus:20}],
])
 const FACILITY_BASED_MANU_BUFFS=new Set([
 'manu_formula_spd&dorm&lv[000]',
 'manu_prod_spd_train&lv[000]',
 'manu_token_prod_spd[010]',
 'manu_token_prod_spd[000]',
])
const CLASS_LINK_RE_SIM=/每个.+?类技能为自身\+([\d.]+)%的生产力/
const GLOBAL_POWER=1
const GLOBAL_PROFESSION=2
const GLOBAL_GROUP=4
const GLOBAL_BD=8
const OP_FLAG_WANDERING=1
const OP_FLAG_SUI=2
const OP_FLAG_ABYSSAL=4
const OP_FLAG_CONTROL_DORM=8
const CONTROL_DORM_DESC_RE=/所有宿舍|宿舍内所有干员|宿舍内.*精英干员/
const WORK_PLATFORM_IDS=new Set(['char_285_medic2','char_286_cast3','char_376_therex','char_4000_jnight','char_4093_frston','char_4136_phonor','char_4188_confes','char_4227_gallus'])
const opFlagsCache=new WeakMap<OperatorRecord,number>()
function getOpFlags(op:OperatorRecord):number {
 let flags=opFlagsCache.get(op)
 if(flags!==undefined)return flags
 flags=0
 if(isWanderingMedic(op))flags|=OP_FLAG_WANDERING
 if(matchesRiicFaction(op,'sui'))flags|=OP_FLAG_SUI
 if(matchesRiicIdentity(op,'groupId','abyssal'))flags|=OP_FLAG_ABYSSAL
 const skills=op.skills
 for(let i=0;i<skills.length;i++){
  const s=skills[i]!
  if(s.roomType==='CONTROL'&&CONTROL_DORM_DESC_RE.test(s.description)){flags|=OP_FLAG_CONTROL_DORM;break}
 }
 opFlagsCache.set(op,flags)
 return flags
}
const EVAL_DEP_SCALAR=1
const EVAL_DEP_CROSS=2
const EVAL_DEP_TOTTER=4
const FACILITY_COUNT_RE=/每个(?:发电站|贸易站)为当前制造站/
const SCALAR_DEP_BUFFS=new Set([
 'manu_prod_spd&limit&bd[000]','manu_prod_spd_bd[400]','manu_formula_spd&dorm&lv[000]',
 'manu_prod_spd_bd[300]','manu_prod_spd_train&lv[000]','manu_bd_to_bd[000]',
 'manu_prod_spd_bd[200]','manu_prod_spd_bd[201]','manu_constrLv[000]',
 'manu_prod_spd_bd[110]','manu_prod_spd_bd[100]','manu_prod_spd_bd[010]',
 'manu_prod_spd_bd[000]','manu_prod_bd[000]','manu_cost[000]',
 'trade_ord_spd&tag[010]','trade_ord_spd&limit&bd[000]','trade_ord_spd&limit&bd[002]',
 'trade_ord_spd&dorm&lv[010]','trade_ord_spd&dorm&lv[000]','trade_ord_spd&meet[010]',
 'trade_ord_spd&meet[000]','trade_ord_spd&tag[020]','trade_ord_spd_bd[100]',
 'trade_ord_spd_bd_n2[000]','trade_ord_spd_bd[010]','trade_ord_spd_bd[000]',
 'trade_ord_spd&gold[100]','trade_ord_spd&gold[010]','trade_ord_spd&gold[000]',
 'trade_ord_line_gold[010]','power_rec_spd&dorm&lv[000]','power_rec_drone[000]',
 'power_rec_spd_P[001]',
])
const CROSS_DEP_BUFFS=new Set([
 'manu_prod_spd&bd[000]','manu_formula_spd&cost_bd[100]','manu_token_prod_spd[010]',
 'manu_token_prod_spd[000]','manu_formula_spd_P[000]','manu_formula_spd&cost_bd[000]',
 'trade_ord_spd&formula[000]','trade_ord_spd_ext[020]','trade_ord_spd_ext[021]',
 'trade_ord_par&per[001]','trade_ord_spd_ext[001]','trade_ord_spd_ext[000]',
 'trade_ord_spd&limit_tag[000]','power_rec_spd_P2[999]','power_rec_rhine[000]',
 'power_rec_spd_ext&faction[000]','power_rec_spd_P[000]','power_rec_spd_ext&tag[000]',
])
const operatorEvalDepCache=new WeakMap<OperatorRecord,number>()
function getOperatorEvalDepMask(op:OperatorRecord):number {
 let mask=operatorEvalDepCache.get(op)
 if(mask!==undefined)return mask
 mask=0
 if(op.charId==='char_4062_totter')mask|=EVAL_DEP_TOTTER
 if(op.name==='野鬃')mask|=EVAL_DEP_CROSS
 const skills=op.skills
 for(let i=0;i<skills.length;i++){
  const s=skills[i]!,rt=s.roomType
  if(rt!=='MANUFACTURE'&&rt!=='TRADING'&&rt!=='POWER')continue
  const b=s.buffId
  if(CROSS_DEP_BUFFS.has(b))mask|=EVAL_DEP_CROSS
  else if(SCALAR_DEP_BUFFS.has(b)||(rt==='MANUFACTURE'&&FACILITY_COUNT_RE.test(s.description)))mask|=EVAL_DEP_SCALAR
 }
 operatorEvalDepCache.set(op,mask)
 return mask
}
const numericKeys=['sampleHours','warmupHours','maxStepHours','maxEvents'] as const

/** Pure occupancy projection. Empty Free slots have no operator and create no global resources. */
export function projectScheduleState(schedule:CompiledSchedule,state:RuntimeState,actualProducts:Readonly<Record<string,string>>={}):AppConfig {
 const c=createDefaultConfig()
 const roomOccupants=(room:CompiledSchedule['rooms'][number])=>{
  const out:string[]=[]
  for(let i=0;i<room.slots.length;i++){
   const key=`${room.roomId}_${room.slots[i]!.slotIndex}`
   const id=state.occupants[key]??state.bedOccupants[key]
   if(id)out.push(id)
  }
  return out
 }
 c.planName=schedule.sourceWorkspace.name
 c.efficiencyResources.droneCapacity=resolveDroneCapacity(schedule.sourceWorkspace)
 const outputRooms:AppConfig['rooms']=[]
 const dormLevels:(1|2|3|4|5)[]=[]
 const dormIds:string[][]=[]
 let dormOccupantCount=0
 const controlIds:string[]=[]
 let centralLevel:0|1|2|3|4|5=0,hasCentral=false
 let meetingRoom:CompiledSchedule['rooms'][number]|undefined
 let contactRoom:CompiledSchedule['rooms'][number]|undefined
 let trainRoom:CompiledSchedule['rooms'][number]|undefined
 let factoryRoom:CompiledSchedule['rooms'][number]|undefined
 let recycleRoom:CompiledSchedule['rooms'][number]|undefined
 for(let i=0;i<schedule.rooms.length;i++){
  const r=schedule.rooms[i]!
  if(r.type==='manufacture'||r.type==='trading'||r.type==='power'){
   const room=createRoom(r.roomId,r.type)
   room.level=r.level as 1|2|3;room.operatorIds=roomOccupants(r);room.operatorCount=room.operatorIds.length
   const product=parseProduct(actualProducts[r.roomId])??r.product
   if(product==='gold'||product==='exp'||product==='fragment')room.product=product
   room.strategy=product==='orundum'?'orundum':'gold';room.specialOrder='none';room.powerStaffed=room.operatorCount>0
   outputRooms.push(room)
  }else if(r.type==='dormitory'){
   dormLevels.push(r.level as 1|2|3|4|5)
   const ids=roomOccupants(r)
   dormIds.push(ids);dormOccupantCount+=ids.length
  }else if(r.type==='central'){
   if(!hasCentral){hasCentral=true;centralLevel=r.level as 0|1|2|3|4|5}
   const ids=roomOccupants(r)
   for(let j=0;j<ids.length;j++)controlIds.push(ids[j]!)
  }else if(r.type==='meeting'){if(!meetingRoom)meetingRoom=r}
  else if(r.type==='contact'){if(!contactRoom)contactRoom=r}
  else if(r.type==='train'){if(!trainRoom)trainRoom=r}
  else if(r.type==='factory'){if(!factoryRoom)factoryRoom=r}
  else if(r.type==='recycle'){if(!recycleRoom)recycleRoom=r}
 }
 c.rooms=outputRooms
 c.facilities.dormitories=dormLevels
 c.facilityOperatorIds.dormitories=dormIds
 c.dormitoryOccupantCount=dormOccupantCount
 c.controlOperatorIds=controlIds
 c.facilities.central=centralLevel
 c.facilityOperatorIds.reception=meetingRoom?roomOccupants(meetingRoom):[];c.facilities.reception=(meetingRoom?.level??0) as 0|1|2|3
 c.facilityOperatorIds.office=contactRoom?roomOccupants(contactRoom):[];c.facilities.office=(contactRoom?.level??0) as 0|1|2|3
 c.facilityOperatorIds.training=trainRoom?roomOccupants(trainRoom):[];c.facilities.training=(trainRoom?.level??0) as 0|1|2|3
 c.facilityOperatorIds.workshop=factoryRoom?roomOccupants(factoryRoom):[];c.facilities.workshop=(factoryRoom?.level??0) as 0|1|2|3
 if(recycleRoom){c.facilities.recycle=recycleRoom.level as 1|2|3;c.facilityOperatorIds.recycle=roomOccupants(recycleRoom)}
 c.efficiencyResources.trainingOperatorIds=[...c.facilityOperatorIds.training]
 c.operatorMorale={...state.morale}
 // Dormitory skills continue during recovery, including the instant of entering at zero.
 const zeroMorale:string[]=[]
 for(let i=0;i<state.config.positions.length;i++){
  const p=state.config.positions[i]!
  if(!p.dormitory){
   const id=state.occupants[p.id]!
   if((state.morale[id]??24)<=0)zeroMorale.push(id)
  }
 }
 c.zeroMoraleOperatorIds=zeroMorale
 c.workaholicOperatorIds=[...(schedule.policies.workaholic??[])]
 return c
}

/** Integrates rates over actual joint rosters. This reports efficiency and duty, not order/resource settlement. */
export function simulateSchedule(schedule:CompiledSchedule,options:ScheduleSimulationOptions={},onProgress?:(progress:ScheduleSimulationProgress)=>void,orderClockFactory?:ScheduleOrderClockFactory):ScheduleSimulationReport {
 const schedulingModel=options.schedulingModel??'mower-default'
 if(!['mower-default','mower-alpha'].includes(schedulingModel))throw new Error('Invalid scheduling model')
 options={...options,schedulingModel,production:resolveInventoryProduction(schedule,options.production)}
 if(orderClockFactory&&(options.production||schedulingModel!=='mower-alpha'))throw new Error('Expected order clocks require production-off explicit alpha calendars')
 assertRunOrderMode(options.production?.runOrderMode)
 assertRunOrderMode(schedule.assumptions.runOrderSimulationMode)
 schedule=structuredClone(schedule)
 const capacityOverride=options.efficiencyResources?.droneCapacity
 if(capacityOverride!==undefined&&!isDroneCapacity(capacityOverride))throw new RangeError('无人机上限须为0或以上的安全整数')
 const droneCapacity=capacityOverride??resolveDroneCapacity(schedule.sourceWorkspace)
 schedule.sourceWorkspace.droneCapacity=droneCapacity
 options={...options,efficiencyResources:{...options.efficiencyResources,droneCapacity}}
 const fastScreening=Boolean(options.fastScreening)
 schedule.assumptions.runOrderSimulationMode='ideal'
 schedule.assumptions.idealRunOrderWakeOnly=fastScreening?false:!options.experimentalDisableIdealWake
 if(options.production){
  const target=options.production.droneTarget??'gold'
  schedule.assumptions.droneRoom=target==='none'?null:options.production.droneRoomId??(target==='trading'?options.production.droneTradingRoomId??schedule.rooms.find(room=>room.type==='trading')?.roomId:schedule.rooms.find(room=>room.type==='manufacture'&&room.product===target)?.roomId)??null
 }
 const sampleHours=options.sampleHours??336,warmupHours=options.warmupHours??0,maxStepHours=options.maxStepHours??.25,maxEvents=options.maxEvents??200000
 const values={sampleHours,warmupHours,maxStepHours,maxEvents}
 for(const key of numericKeys)if(!Number.isFinite(values[key]) || (key==='warmupHours'?values[key]<0:values[key]<=0))throw new Error(`Invalid ${key}`)
 if(!Number.isSafeInteger(maxEvents)||!Number.isFinite(sampleHours+warmupHours))throw new Error('Invalid simulation horizon/event limit')
 for(const [kind,table] of Object.entries({consumption:options.consumptionOverrides,recovery:options.recoveryOverrides,initialWorkHours:options.initialWorkHours,atmosphere:options.atmosphereByRoom}))for(const value of Object.values(table??{}))if(!Number.isFinite(value)||(kind!=='consumption'&&value<0))throw new Error(`Invalid ${kind} override`)
 const warmupModel=options.warmupModel??'continuous'
 if(!['continuous','hourly'].includes(warmupModel))throw new Error('Invalid warmup model')
 const report:ScheduleSimulationReport={schemaVersion:1,engine:'mower-morale-v1',success:false,elapsedHours:0,observedHours:0,
  assumptions:{schedulingModel,sampleHours,warmupHours,maxStepHours,warmupModel,restingThreshold:schedule.assumptions.restingThreshold??.65,operationDurationHours:0,dormAtmosphere:'各宿舍默认等级上限；可逐室覆盖',singleRecoveryTarget:'显式目标映射优先，资格不符时不转投他人；自动与已确认目标先检查单回资格，禁止自身和菲亚梅塔，单回技能持有者仅在唯一待恢复候选时合格；有效普通目标保持至失效，重选按最低心情和槽位顺序'},
  inputs:{schedule,options:structuredClone(options)},operators:[],rooms:[],events:[],segments:[],diagnostics:[]}
 let reportScheduleCloned=false
 const ensureReportScheduleIsolated=()=>{
  if(!reportScheduleCloned){
   report.inputs.schedule=structuredClone(schedule)
   reportScheduleCloned=true
  }
 }
 const diagnostic=(code:string,message:string)=>{if(!report.diagnostics.some(d=>d.code===code&&d.message===message))report.diagnostics.push({code,message})}
 if(options.production?.inventoryMode==='finite')diagnostic('FINITE_INVENTORY_MODEL','使用预设初始库存；从预热开始连续扣料、收取和交付，采样时不重置。无外源收入或自动补货；缺料停止相应生产或交付。回收站随机材料未计入物品库存。')
 for(const d of schedule.diagnostics)diagnostic(d.code,d.message)
 diagnostic('MOWER_SCHEDULING_MODEL',schedulingModel==='mower-default'?'使用 Mower 默认兼容换班策略；按六阶段评估副表，保留完整任务保护':'使用 Mower alpha 排班模型：副表分组与嵌套条件、共享绑组和恢复任务')
 if(schedule.diagnostics.some(d=>d.severity==='error'||d.code==='UNKNOWN_OPERATOR'))return report
 const inventory=options.operatorInventory===undefined?undefined:compileOperatorInventory(options.operatorInventory)
 const operatorRecords=inventory?inventoryOperatorRecords(inventory):undefined
 if(inventory&&!inventory.valid){for(const issue of inventory.diagnostics)diagnostic('INVENTORY_INVALID',issue.message);return report}
 if(inventory){
  // Imported inventories may contain only idle cards; staffed rooms come from the schedule.
  const admission=validateScheduleInventory(schedule,inventory,options.efficiencyResources,'efficiency-resources')
  if(!admission.valid){for(const issue of admission.diagnostics)diagnostic(issue.code,issue.message);return report}
 }
 if(schedule.assumptions.elitePhase!==2){diagnostic('SKILL_STAGE_UNSUPPORTED','当前动态模拟使用已校对的最高基建技能；较低精英阶段尚未编译');return report}
 if(schedule.assumptions.operationDurationHours!==0){diagnostic('OPERATION_DURATION_UNSUPPORTED','当前模拟仅支持忽略换人操作耗时');return report}
 const receptionClues=createReceptionClueTimeline(warmupHours,inventory,options.initialWorkHours)
 report.receptionClues=receptionClues.report()
 diagnostic('RECEPTION_CLUE_PRODUCTION_MODEL','线索产量按20小时基准、宿舍等级上限氛围和实际在岗练度计算；产量固定开启交流，仅已解锁且正常工作的交流技能获得额外30%。暖机完成数剔除，未完成进度延续；不计信用或加权收益。')
 if(schedule.runOrderPolicies.length&&!options.production)diagnostic('ORDER_LIFECYCLE_NOT_SIMULATED','保留跑单配置；本报告统计日常班组效率，尚未模拟每单插入干员、收单与资源结算')
 diagnostic('TIME_INTEGRATION_MODEL',`使用${warmupModel==='hourly'?'整小时':'连续'}暖机，最大步长 ${maxStepHours} h；复制取整等非线性效率采用区间中点数值积分，可缩小步长检查敏感性`)
 diagnostic('SINGLE_RECOVERY_TARGET_ASSUMPTION','单回始终排除自身和菲亚梅塔；单回技能持有者仅在唯一待恢复候选时合格，不主动锁单回；后续入住可使其资格失效，确认或显式指定不能绕过资格。普通有效目标保持至回满、离宿或宿管变化，重选按最低心情，同心情按槽位顺序')
 let state:RuntimeState
 let backups:ReturnType<typeof createBackupPlanController> | undefined
 try{
  const runtimeConfig=compiledScheduleToRuntimeConfig(schedule)
  // Supported run orders are ideal production events and reserve no roster time.
  runtimeConfig.mowerTaskScheduling={...runtimeConfig.mowerTaskScheduling,adjustForRunOrders:false}
  runtimeConfig.mowerAlpha=schedulingModel==='mower-alpha'
  runtimeConfig.mowerSingleRecoverySkillNames=OPERATORS.filter(op=>hasSingleRecoverySkill(operatorFor({operatorRecords},op.charId))).map(op=>op.charId)
  normalizeMowerRecoveryBeds(runtimeConfig)
  // Mower scans unregistered global cards too. The imported library is the idle-card pool;
  // without it, every catalog operator is eligible, subject to native task/room exclusions.
  runtimeConfig.availableIdleOperators=inventory
   ? inventory.operators.map(op=>op.charId)
   : schedule.assumptions.idleOperators??OPERATORS.map(op=>op.charId)
  if(runtimeConfig.fiammetta&&!hasOperatorSkill({operatorRecords},runtimeConfig.fiammetta.operatorId,'dorm_exchangeAp[000]'))runtimeConfig.fiammetta=undefined
  if(fastScreening){
   runtimeConfig.mowerDeviceTiming={roomReturnMicros:0}
   runtimeConfig.mowerRunLoopClock=undefined
   runtimeConfig.mowerFastZeroDelayUI=true
  }
  state=createRosterRuntime(runtimeConfig)
  if(fastScreening)diagnostic('FAST_SCREENING_SIMULATION_MODEL','快速粗排模拟模式：保留 Mower 换班、心情、宿舍恢复与技能公式，跳过 0.5 秒返房/1 秒通知/1 微秒外层时钟、纯唤醒跑单及非阈值干员心情分段，用于高速多候选筛选。')
  else if(runtimeConfig.mowerDeviceTiming)diagnostic('MOWER_IO_CLOCK_MODEL','Mower 每房返回 0.5 秒及无临近任务时的通知检查 1 秒已纳入时间线；识别与其他点击耗时按 0 处理。已完成 run 后仍有同刻任务时，外层单调时钟推进 1 微秒；该适配步长不改任务时刻。')
  if(runtimeConfig.mowerAlpha)diagnostic('MOWER_CONTINUOUS_MOOD_MODEL','本地心情及读取值使用连续数值，未复现游戏心情条像素与识别误差。关闭菲亚梅塔防呆时，接近满心情的微小缺额可能产生密集充能；模拟保留该策略，不添加额外冷却。')
  backups=createBackupPlanController(schedule,state,{canUseFiammetta:id=>hasOperatorSkill({operatorRecords},id,'dorm_exchangeAp[000]')})
  for(const d of backups.diagnostics)diagnostic(d.code,d.message)
 }catch(error){diagnostic('INVALID_RUNTIME',String(error));return report}
 const total=warmupHours+sampleHours,initial=state.initialMorale??{...state.morale}
 let cachedPositionsConfig:RuntimeState['config']|undefined
 let cachedWorkPositions:RuntimePosition[]=[]
 let cachedDormPositions:RuntimePosition[]=[]
 const syncPositionsCache=()=>{
  if(state.config===cachedPositionsConfig)return
  cachedPositionsConfig=state.config
  cachedWorkPositions=[];cachedDormPositions=[]
  for(let i=0;i<state.config.positions.length;i++){
   const p=state.config.positions[i]!
   if(p.dormitory)cachedDormPositions.push(p)
   else cachedWorkPositions.push(p)
  }
 }
 const getWorkPositions=()=>{syncPositionsCache();return cachedWorkPositions}
 const getDormPositions=()=>{syncPositionsCache();return cachedDormPositions}
 let cachedDormRooms:CompiledSchedule['rooms']=[]
 let cachedDormAtmospheres:number[]=[]
 let cachedRoomById=new Map<string,CompiledSchedule['rooms'][number]>()
 let cachedRoomSlotKeys:string[][]=[]
 let cachedDesiredProducts:Record<string,string>={}
 let scheduleCacheRevision=0
 const refreshScheduleCaches=()=>{
  scheduleCacheRevision++
  cachedDormRooms=[]
  cachedDormAtmospheres=[]
  cachedRoomById.clear()
  cachedRoomSlotKeys=[]
  const desired:Record<string,string>={}
  const metadata=schedule.sourceWorkspace.compatibility.facilityMetadata
  const explicitDormAtmosphere=!schedule.assumptions.defaultsApplied.includes('dormAtmosphere')
  for(let i=0;i<schedule.rooms.length;i++){
   const r=schedule.rooms[i]!
   cachedRoomById.set(r.roomId,r)
   const keys:string[]=new Array(r.slots.length)
   for(let j=0;j<r.slots.length;j++)keys[j]=`${r.roomId}_${r.slots[j]!.slotIndex}`
   cachedRoomSlotKeys.push(keys)
   if(r.type==='dormitory'){
    cachedDormRooms.push(r)
    cachedDormAtmospheres.push(options.atmosphereByRoom?.[r.roomId]??(explicitDormAtmosphere?schedule.assumptions.dormAtmosphere:r.level*1000))
   }
   else if(r.type==='manufacture'||r.type==='trading'){
    const raw=metadata?.[r.roomId]?.rawProduct
    desired[r.roomId]=typeof raw==='string'&&parseProduct(raw)===r.product?raw:serializeProduct(r.type,r.product)!
   }
  }
  cachedDesiredProducts=desired
 }
 refreshScheduleCaches()
 const temporalBoundariesCache=new Map<string,readonly number[]>()
 const getCachedTemporalBoundaries=(id:string):readonly number[]=>{
  let boundaries=temporalBoundariesCache.get(id)
  if(boundaries===undefined){
   boundaries=getTemporalSkillBoundaries(id,{operatorRecords})
   temporalBoundariesCache.set(id,boundaries)
  }
  return boundaries
 }
 const entered=new Map<string,{position:string;revision:number;time:number}>()
 let temporalEntered:Array<{id:string;time:number;boundaries:readonly number[];maxBoundary:number}>=[]
 const temporalOperatorSet=new Set<string>()
 let sessionRevision=0
 let sessionsInitialized=false
 let hasActiveTemporalSkills=false,hasActiveContinuousWarmup=false
 let maxTemporalCapTime=-Infinity,cachedTemporalEvalTime=NaN
 const workingScratch=new Map<string,string>()
 const refreshSessions=(newEvents:readonly RuntimeEvent[]=EMPTY_EVENTS)=>{
  let reset:Set<string>|undefined
  if(newEvents.length){
   for(let i=0;i<newEvents.length;i++){
    const e=newEvents[i]!
    if(e.type==='fiammetta'){(reset??=new Set<string>()).add(e.operators[1]!)}
   }
  }
  const workPositions=getWorkPositions()
  const occs=state.occupants,revs=state.workPositionChanges
  if(sessionsInitialized&&reset===undefined){
   let workingCount=0,allMatch=true
   for(let i=0;i<workPositions.length;i++){
    const p=workPositions[i]!,occ=occs[p.id]
    if(!occ)continue
    workingCount++
    const prev=entered.get(occ)
    if(!prev||prev.position!==p.id||prev.revision!==(revs?.[occ]??0)){allMatch=false;break}
   }
   if(allMatch&&workingCount===entered.size)return
  }
  workingScratch.clear()
  for(let i=0;i<workPositions.length;i++){const p=workPositions[i]!;const occ=occs[p.id];if(occ)workingScratch.set(occ,p.id)}
  let changed=!sessionsInitialized
  for(const id of entered.keys())if(!workingScratch.has(id)){entered.delete(id);changed=true}
  for(const [id,position] of workingScratch){
   const revision=revs?.[id]??0,previous=entered.get(id)
   const isReset=reset?.has(id)??false
   if(previous?.position!==position||previous.revision!==revision||isReset){
    entered.set(id,{position,revision,time:state.time-(!sessionsInitialized&&!isReset?(options.initialWorkHours?.[id]??0):0)})
    changed=true
   }
  }
  sessionsInitialized=true
  if(changed){
   sessionRevision++
   cachedTemporalEvalTime=NaN
   temporalEntered=[]
   temporalOperatorSet.clear()
   maxTemporalCapTime=-Infinity
   for(const [id,session] of entered){
    const boundaries=getCachedTemporalBoundaries(id)
    if(boundaries.length>0){
     const maxBoundary=boundaries[boundaries.length-1]!
     temporalEntered.push({id,time:session.time,boundaries,maxBoundary})
     temporalOperatorSet.add(id)
     const capTime=session.time+maxBoundary
     if(capTime>maxTemporalCapTime)maxTemporalCapTime=capTime
    }
   }
   hasActiveTemporalSkills=temporalEntered.length>0
   hasActiveContinuousWarmup=warmupModel==='continuous'&&hasActiveTemporalSkills
  }
 }
 refreshSessions()
 const stats=new Map(Object.keys(state.morale).map(id=>[id,{operatorId:id,operatorName:OPERATOR_MAP.get(id)?.name??id,mainWorkHours:0,substituteWorkHours:0,workHours:0,exhaustedHours:0,restHours:0,idleHours:0,permanentPrimaryOccupancyHours:0,workFraction:0,workRestRatio:null,initialMorale:initial[id]!,finalMorale:initial[id]!} as SimulatedOperator]))
 const roomStats=new Map(projectScheduleState(schedule,state).rooms.map(r=>[r.id,{roomId:r.id,roomType:r.type,averageEfficiencyPercent:0,efficiencyPercentHours:0,occupiedHours:0,teams:[]} as SimulatedRoom]))
 if(schedule.rooms.some(r=>r.type==='recycle'))roomStats.set('recycle',{roomId:'recycle',roomType:'recycle',averageEfficiencyPercent:0,efficiencyPercentHours:0,occupiedHours:0,teams:[]})
  // Rate formulas depend on physical occupancy and discrete morale thresholds.
  // Keep the result across native I/O ticks while every input stays in the same band.
  let production:ReturnType<typeof createProductionTimeline>|undefined
  const emptyProducts:Readonly<Record<string,string>>={}
  let lastActualProducts:Readonly<Record<string,string>>|undefined
  let actualProductSignature=''
  const currentProducts=()=>production?production.actualProducts():emptyProducts
  const refreshProductRevision=()=>{
   const products=currentProducts()
   if(products===lastActualProducts)return
   lastActualProducts=products
   const signature=JSON.stringify(products)
   if(signature!==actualProductSignature){actualProductSignature=signature;rateRevision++;occupancyRevision++}
  }
  const automaticRecoveryTargets=new Map<string,{room:string;target:string;providerPosition:string;targetPosition:string}>()
  let rateRevision=0,workValidRev=-1,recoveryValidRev=-1,recoveryValidOrderVer=-1,occupancyRevision=0,moraleWriteRevision=0,moraleKeysRevision=0
  let cachedWork:Record<string,number>={},cachedRecovery:Record<string,number>={}
  let cachedBaseConfig:ReturnType<typeof projectScheduleState>|undefined,cachedBaseConfigRevision=-1
  const projectBaseConfig=(actualProducts:Readonly<Record<string,string>>):AppConfig=>{
   const c=createDefaultConfig()
   const occs=state.occupants,beds=state.bedOccupants
   const roomOccupants=(roomIdx:number)=>{
    const keys=cachedRoomSlotKeys[roomIdx]!,out:string[]=[]
    for(let j=0;j<keys.length;j++){
     const k=keys[j]!,id=occs[k]??beds[k]
     if(id)out.push(id)
    }
    return out
   }
   c.planName=schedule.sourceWorkspace.name
   c.efficiencyResources.droneCapacity=droneCapacity
   const outputRooms:AppConfig['rooms']=[]
   const dormLevels:(1|2|3|4|5)[]=[]
   const dormIds:string[][]=[]
   let dormOccupantCount=0
   const controlIds:string[]=[]
   let centralLevel:0|1|2|3|4|5=0,hasCentral=false
   let meetingIdx=-1,contactIdx=-1,trainIdx=-1,factoryIdx=-1,recycleIdx=-1
   for(let i=0;i<schedule.rooms.length;i++){
    const r=schedule.rooms[i]!
    if(r.type==='manufacture'||r.type==='trading'||r.type==='power'){
     const room=createRoom(r.roomId,r.type)
     room.level=r.level as 1|2|3;room.operatorIds=roomOccupants(i);room.operatorCount=room.operatorIds.length
     const product=parseProduct(actualProducts[r.roomId])??r.product
     if(product==='gold'||product==='exp'||product==='fragment')room.product=product
     room.strategy=product==='orundum'?'orundum':'gold';room.specialOrder='none';room.powerStaffed=room.operatorCount>0
     outputRooms.push(room)
    }else if(r.type==='dormitory'){
     dormLevels.push(r.level as 1|2|3|4|5)
     const ids=roomOccupants(i)
     dormIds.push(ids);dormOccupantCount+=ids.length
    }else if(r.type==='central'){
     if(!hasCentral){hasCentral=true;centralLevel=r.level as 0|1|2|3|4|5}
     const ids=roomOccupants(i)
     for(let j=0;j<ids.length;j++)controlIds.push(ids[j]!)
    }else if(r.type==='meeting'){if(meetingIdx===-1)meetingIdx=i}
    else if(r.type==='contact'){if(contactIdx===-1)contactIdx=i}
    else if(r.type==='train'){if(trainIdx===-1)trainIdx=i}
    else if(r.type==='factory'){if(factoryIdx===-1)factoryIdx=i}
    else if(r.type==='recycle'){if(recycleIdx===-1)recycleIdx=i}
   }
   c.rooms=outputRooms
   c.facilities.dormitories=dormLevels
   c.facilityOperatorIds.dormitories=dormIds
   c.dormitoryOccupantCount=dormOccupantCount
   c.controlOperatorIds=controlIds
   c.facilities.central=centralLevel
   c.facilityOperatorIds.reception=meetingIdx!==-1?roomOccupants(meetingIdx):[];c.facilities.reception=(meetingIdx!==-1?schedule.rooms[meetingIdx]!.level:0) as 0|1|2|3
   c.facilityOperatorIds.office=contactIdx!==-1?roomOccupants(contactIdx):[];c.facilities.office=(contactIdx!==-1?schedule.rooms[contactIdx]!.level:0) as 0|1|2|3
   c.facilityOperatorIds.training=trainIdx!==-1?roomOccupants(trainIdx):[];c.facilities.training=(trainIdx!==-1?schedule.rooms[trainIdx]!.level:0) as 0|1|2|3
   c.facilityOperatorIds.workshop=factoryIdx!==-1?roomOccupants(factoryIdx):[];c.facilities.workshop=(factoryIdx!==-1?schedule.rooms[factoryIdx]!.level:0) as 0|1|2|3
   if(recycleIdx!==-1){c.facilities.recycle=schedule.rooms[recycleIdx]!.level as 1|2|3;c.facilityOperatorIds.recycle=roomOccupants(recycleIdx)}
   c.efficiencyResources.trainingOperatorIds=[...c.facilityOperatorIds.training]
   c.workaholicOperatorIds=[...(schedule.policies.workaholic??[])]
   c.operatorRecords=operatorRecords
   c.jayeElite0=options.jayeElite0
   Object.assign(c.efficiencyResources,options.efficiencyResources)
   return c
  }
  const ensureBaseConfig=()=>{
   if(!cachedBaseConfig||cachedBaseConfigRevision!==occupancyRevision){
    cachedBaseConfig=projectBaseConfig(currentProducts())
    cachedBaseConfigRevision=occupancyRevision
   }
   return cachedBaseConfig
  }
  const operatorThresholdMask=new Map<string,number>()
  let thresholdMaskOccRev=-1
  const rateMoodBandMasked=(mask:number,value:number)=>{
   let band=(value>0?1:0)|(value>=24-EPS?2:0)
   if(mask!==0){
    if((mask&(MASK_12|MASK_TOTTER))!==0){
     if(value<=12)band|=4
     if(Math.abs(value-12)<EPS)band|=128
    }
    if((mask&MASK_18)!==0){
     if(value<=18)band|=8
     if(Math.abs(value-18)<EPS)band|=512
    }
    if((mask&(MASK_20|MASK_TOTTER))!==0){
     if(value<=20)band|=16
     if(Math.abs(value-20)<EPS)band|=1024
    }
    if((mask&MASK_TOTTER)!==0){
     if(value<=4)band|=2048
     if(value<=8)band|=4096
     if(value<=16)band|=8192
     if(Math.abs(value-4)<EPS)band|=32
     if(Math.abs(value-8)<EPS)band|=64
     if(Math.abs(value-16)<EPS)band|=256
    }
   }
   return band
  }
 let trackedMorale=state.morale,trackedOccupants=state.occupants,trackedBeds=state.bedOccupants,trackedConfig=state.config
 let inSettle=false
 let steadyStateSynced=false
 let syncedMowerPhysEpoch=-1
 const lastOccKeys:string[]=[],lastOccVals:string[]=[]
 const lastBedKeys:string[]=[],lastBedVals:string[]=[]
 let cachedMoraleKeys:string[]=[]
 const moraleKeyToIndex=new Map<string,number>()
 const lastMoraleVals:number[]=[],lastMoraleBands:number[]=[],lastMoraleMasks:number[]=[]
 const ensureThresholdMasks=(refreshBands=true)=>{
  if(thresholdMaskOccRev===occupancyRevision)return
  thresholdMaskOccRev=occupancyRevision
  operatorThresholdMask.clear()
  const base=ensureBaseConfig()
  const controlIds=base.controlOperatorIds
  for(let i=0;i<controlIds.length;i++){
   const id=controlIds[i]!
   if(id==='char_2023_ling'||id==='char_2015_dusk'){
    operatorThresholdMask.set(id,(operatorThresholdMask.get(id)??0)|MASK_12)
   }
  }
  const rooms=base.rooms
  for(let i=0;i<rooms.length;i++){
   const r=rooms[i]!
   if(r.type==='manufacture'){
    for(let j=0;j<r.operatorIds.length;j++){
     if(r.operatorIds[j]==='char_4062_totter'){
      operatorThresholdMask.set('char_4062_totter',(operatorThresholdMask.get('char_4062_totter')??0)|MASK_TOTTER)
     }
    }
   }
  }
  const dormIdsList=base.facilityOperatorIds.dormitories
  for(let i=0;i<dormIdsList.length;i++){
   const ids=dormIdsList[i]!
   let dormTiredMask=0
   for(let j=0;j<ids.length;j++){
    const id=ids[j]!
    if(hasOperatorSkill(base,id,'dorm_rec_all&tired[000]'))dormTiredMask|=MASK_18
    if(hasOperatorSkill(base,id,'dorm_rec_all&tired[100]'))dormTiredMask|=MASK_20
   }
   if(dormTiredMask!==0){
    for(let j=0;j<ids.length;j++){
     const id=ids[j]!
     operatorThresholdMask.set(id,(operatorThresholdMask.get(id)??0)|dormTiredMask)
    }
   }
  }
  if(refreshBands){
   const m=state.morale
   lastMoraleMasks.length=cachedMoraleKeys.length
   for(let i=0;i<cachedMoraleKeys.length;i++){
    const k=cachedMoraleKeys[i]!
    const mask=operatorThresholdMask.get(k)??0
    lastMoraleMasks[i]=mask
    const v=m[k]
    lastMoraleBands[i]=v===undefined?-1:rateMoodBandMasked(mask,v)
   }
  }
 }
 const snapshotStringMap=(map:Record<string,string>,keys:string[],vals:string[])=>{
  keys.length=0;vals.length=0
  for(const k in map){keys.push(k);vals.push(map[k]!)}
 }
 const checkStringMapChanged=(map:Record<string,string>,keys:string[],vals:string[]):boolean=>{
  let count=0
  for(const k in map){
   if(count>=keys.length||keys[count]!==k||vals[count]!==map[k]){
    snapshotStringMap(map,keys,vals)
    return true
   }
   count++
  }
  if(count!==keys.length){
   snapshotStringMap(map,keys,vals)
   return true
  }
  return false
 }
 const snapshotMoraleFull=()=>{
  ensureThresholdMasks(false)
  const m=state.morale
  const nextKeys:string[]=[]
  moraleKeyToIndex.clear()
  lastMoraleVals.length=0;lastMoraleBands.length=0;lastMoraleMasks.length=0
  let idx=0
  for(const k in m){
   nextKeys.push(k)
   moraleKeyToIndex.set(k,idx++)
   const v=m[k]!
   const mask=operatorThresholdMask.get(k)??0
   lastMoraleVals.push(v)
   lastMoraleMasks.push(mask)
   lastMoraleBands.push(rateMoodBandMasked(mask,v))
  }
  cachedMoraleKeys=nextKeys
 }
 snapshotStringMap(state.occupants,lastOccKeys,lastOccVals)
 snapshotStringMap(state.bedOccupants,lastBedKeys,lastBedVals)
 snapshotMoraleFull()
 steadyStateSynced=!orderClockFactory
 let cachedAdvanceDerivsRef:Record<string,number>|undefined
 let cachedAdvanceKeysRev=-1
 let cachedAdvanceIdx:number[]=[]
 const syncMoraleValues=()=>{
  ensureThresholdMasks(true)
  const m=state.morale
  let anyChanged=false,bandChanged=false
  for(let i=0;i<cachedMoraleKeys.length;i++){
   const v=m[cachedMoraleKeys[i]!]!
   if(v!==lastMoraleVals[i]){
    lastMoraleVals[i]=v
    anyChanged=true
    const mask=lastMoraleMasks[i]!
    const band=mask===0?((v>0?1:0)|(v>=24-EPS?2:0)):rateMoodBandMasked(mask,v)
    if(band!==lastMoraleBands[i]){
     lastMoraleBands[i]=band
     bandChanged=true
    }
   }
  }
  if(anyChanged)moraleWriteRevision++
  if(bandChanged)rateRevision++
 }
 const syncMoraleAfterAdvance=(derivs:Record<string,number>,snappedIds:readonly string[]|undefined,wasSynced:boolean)=>{
  if(!wasSynced||state.morale!==trackedMorale){
   syncedMowerPhysEpoch=-1
   syncMoraleValues()
   return
  }
  if(thresholdMaskOccRev!==occupancyRevision){
   syncMoraleValues()
   return
  }
  const active=activeMoraleRatesCache.get(derivs)
  if(!active){
   syncMoraleValues()
   return
  }
  const aIds=active.ids
  if(cachedAdvanceDerivsRef!==derivs||cachedAdvanceKeysRev!==moraleKeysRevision){
   const nextIdx:number[]=new Array(aIds.length)
   for(let i=0;i<aIds.length;i++){
    const idx=moraleKeyToIndex.get(aIds[i]!)
    if(idx===undefined){syncMoraleFull();return}
    nextIdx[i]=idx
   }
   cachedAdvanceIdx=nextIdx
   cachedAdvanceDerivsRef=derivs
   cachedAdvanceKeysRev=moraleKeysRevision
  }
  const m=state.morale
  let anyChanged=false,bandChanged=false
  for(let i=0;i<cachedAdvanceIdx.length;i++){
   const idx=cachedAdvanceIdx[i]!
   const v=m[cachedMoraleKeys[idx]!]!
   if(v!==lastMoraleVals[idx]){
    lastMoraleVals[idx]=v
    anyChanged=true
    const mask=lastMoraleMasks[idx]!
    const band=mask===0?((v>0?1:0)|(v>=24-EPS?2:0)):rateMoodBandMasked(mask,v)
    if(band!==lastMoraleBands[idx]){
     lastMoraleBands[idx]=band
     bandChanged=true
    }
   }
  }
  const unsnapped=active.unsnappedZeroIds
  for(let i=0;i<unsnapped.length;i++){
   const id=unsnapped[i]!
   const idx=moraleKeyToIndex.get(id)
   if(idx===undefined){syncMoraleFull();return}
   const v=m[id]!
   if(v!==lastMoraleVals[idx]){
    lastMoraleVals[idx]=v
    anyChanged=true
    const mask=lastMoraleMasks[idx]!
    const band=mask===0?((v>0?1:0)|(v>=24-EPS?2:0)):rateMoodBandMasked(mask,v)
    if(band!==lastMoraleBands[idx]){
     lastMoraleBands[idx]=band
     bandChanged=true
    }
   }
  }
  if(snappedIds!==undefined&&snappedIds!==aIds){
   for(let i=0;i<snappedIds.length;i++){
    const id=snappedIds[i]!
    const idx=moraleKeyToIndex.get(id)
    if(idx===undefined){syncMoraleFull();return}
    const v=m[id]!
    if(v!==lastMoraleVals[idx]){
     lastMoraleVals[idx]=v
     anyChanged=true
     const mask=lastMoraleMasks[idx]!
     const band=mask===0?((v>0?1:0)|(v>=24-EPS?2:0)):rateMoodBandMasked(mask,v)
     if(band!==lastMoraleBands[idx]){
      lastMoraleBands[idx]=band
      bandChanged=true
     }
    }
   }
  }
  if(anyChanged)moraleWriteRevision++
  if(bandChanged)rateRevision++
 }
 const syncMoraleFull=()=>{
  ensureThresholdMasks(true)
  const m=state.morale
  let count=0,keysChanged=false,anyChanged=false,bandChanged=false
  for(const k in m){
   const v=m[k]!
   if(count>=cachedMoraleKeys.length||cachedMoraleKeys[count]!==k){keysChanged=true;break}
   if(v!==lastMoraleVals[count]){
    lastMoraleVals[count]=v
    anyChanged=true
    const mask=lastMoraleMasks[count]!
    const band=mask===0?((v>0?1:0)|(v>=24-EPS?2:0)):rateMoodBandMasked(mask,v)
    if(band!==lastMoraleBands[count]){
     lastMoraleBands[count]=band
     bandChanged=true
    }
   }
   count++
  }
  if(keysChanged||count!==cachedMoraleKeys.length){
   snapshotMoraleFull()
   moraleKeysRevision++;moraleWriteRevision++;rateRevision++
   return
  }
  if(anyChanged)moraleWriteRevision++
  if(bandChanged)rateRevision++
 }
 const syncTrackedReferences=(force=false)=>{
  if(
   !orderClockFactory&&
   state.config.mowerSourcePlan!==undefined&&
   syncedMowerPhysEpoch>0&&
   syncedMowerPhysEpoch===getMowerPhysicalMutationEpoch(state)&&
   state.config===trackedConfig&&
   state.occupants===trackedOccupants&&
   state.bedOccupants===trackedBeds&&
   state.morale===trackedMorale
  ){
   return
  }
  let configOrRefChanged=false
  if(state.config!==trackedConfig){trackedConfig=state.config;rateRevision++;occupancyRevision++;configOrRefChanged=true}
  // Runtime replaces the bed map atomically after group reservations/reordering.
  if(state.occupants!==trackedOccupants){
   trackedOccupants=state.occupants
   snapshotStringMap(state.occupants,lastOccKeys,lastOccVals)
   rateRevision++;occupancyRevision++;configOrRefChanged=true
  }else if((inSettle||force)&&checkStringMapChanged(state.occupants,lastOccKeys,lastOccVals)){
   rateRevision++;occupancyRevision++
  }
  if(state.bedOccupants!==trackedBeds){
   trackedBeds=state.bedOccupants
   snapshotStringMap(state.bedOccupants,lastBedKeys,lastBedVals)
   rateRevision++;occupancyRevision++;configOrRefChanged=true
  }else if((inSettle||force)&&checkStringMapChanged(state.bedOccupants,lastBedKeys,lastBedVals)){
   rateRevision++;occupancyRevision++
  }
  if(state.morale!==trackedMorale){
   trackedMorale=state.morale
   snapshotMoraleFull()
   rateRevision++;moraleWriteRevision++;moraleKeysRevision++
  }else if(inSettle||force||configOrRefChanged){
   syncMoraleFull()
  }
  syncedMowerPhysEpoch=state.config.mowerSourcePlan!==undefined?getMowerPhysicalMutationEpoch(state):-1
 }
 const getMoraleKeys=():readonly string[]=>{
  if(!steadyStateSynced||inSettle)syncTrackedReferences()
  return cachedMoraleKeys
 }
 const getBaseConfig=()=>{
  if(!steadyStateSynced||inSettle)syncTrackedReferences()
  refreshProductRevision()
  return ensureBaseConfig()
 }
 let cachedWorkOccupants:(string|undefined)[]=[],cachedWorkOccRev=-1
 const getWorkOccupants=():readonly (string|undefined)[]=>{
  if(cachedWorkOccRev!==occupancyRevision){
   const workPositions=getWorkPositions()
   cachedWorkOccupants=new Array(workPositions.length)
   for(let i=0;i<workPositions.length;i++)cachedWorkOccupants[i]=state.occupants[workPositions[i]!.id]
   cachedWorkOccRev=occupancyRevision
  }
  return cachedWorkOccupants
 }
 let cachedEvalVersion=-1,cachedZeroMorale='',cachedMoodEffCode=-1,cachedTemporalPhase=''
 let cachedStaticEvalKey=0,cachedFrameRateRev=-1
 let cachedEvaluations:ProductionFrame['evaluations']|undefined
 let cachedGlobalContext:ReturnType<typeof buildRiicGlobalContext>|undefined
 interface DormCacheEntry {
  roomId:string
  dormLevel:number
  dormAtmo:number|undefined
  ids:string[]
  hasMop:Uint8Array
  mopRoom:string[]
  mopIndex:number[]
  mopVer:number[]
  valid:boolean
  scheduleRev:number
  dormMoodMask:number
  centralDormKey:string
  orderVer:number
  powerCount:number
  wanderingCount:number
  suiCount:number
  resonanceTier:number
  hasSingle:boolean
  globalMask:number
  tiredMask:number
  providers:string[]
  rates:[string,number][]
 }
 const dormRecoveryCache:DormCacheEntry[]=[]
 const presentProvidersScratch=new Set<string>()
 const computeEffectivePowerCount=(c:AppConfig,zeroIds:readonly string[]):number=>{
  let powerCount=0,greyRoomId:string|undefined,greyy2Active=false,medic2InPower=false
  const hasZero=zeroIds.length>0
  const isActive=(id:string)=>!hasZero||!zeroIds.includes(id)
  const rooms=c.rooms
  for(let i=0;i<rooms.length;i++){
   const r=rooms[i]!
   if(r.type!=='power')continue
   powerCount++
   const opIds=r.operatorIds
   for(let j=0;j<opIds.length;j++){
    const id=opIds[j]!
    if(greyRoomId===undefined&&id==='char_1027_greyy2'){
     greyRoomId=r.id
     greyy2Active=isActive(id)&&hasOperatorSkill(c,id,'power_count[000]')
    }
    if(id==='char_285_medic2'&&operatorFor(c,id)!==undefined)medic2InPower=true
   }
  }
  let greyBonus=0
  if(greyRoomId!==undefined&&greyy2Active){
   let otherPlatform=false
   for(let i=0;i<rooms.length&&!otherPlatform;i++){
    const r=rooms[i]!
    if(r.type!=='power'||r.id===greyRoomId)continue
    const opIds=r.operatorIds
    for(let j=0;j<opIds.length;j++){
     const id=opIds[j]!
     if(WORK_PLATFORM_IDS.has(id)&&isActive(id)){otherPlatform=true;break}
    }
   }
   if(!otherPlatform)greyBonus=1
  }
  let eunectesBonus=0
  if(medic2InPower){
   const ctrl=c.controlOperatorIds
   for(let i=0;i<ctrl.length;i++){
    const id=ctrl[i]!
    if(id==='char_416_zumama'&&isActive(id)&&hasOperatorSkill(c,id,'control_pow_bot[000]')){eunectesBonus=2;break}
   }
  }
  return powerCount+greyBonus+eunectesBonus
 }
 const flagCountSeen=new Set<string>()
 const countPresentFlagCapped4=(c:AppConfig,flagBit:number):number=>{
  flagCountSeen.clear()
  let count=0
  const scan=(ids:readonly string[])=>{
   for(let i=0;i<ids.length&&count<4;i++){
    const id=ids[i]!
    if(flagCountSeen.has(id))continue
    flagCountSeen.add(id)
    const op=operatorFor(c,id)
    if(op!==undefined&&(getOpFlags(op)&flagBit)!==0)count++
   }
  }
  const rooms=c.rooms
  for(let i=0;i<rooms.length&&count<4;i++)scan(rooms[i]!.operatorIds)
  if(count<4)scan(c.controlOperatorIds)
  const dorms=c.facilityOperatorIds.dormitories
  for(let i=0;i<dorms.length&&count<4;i++)scan(dorms[i]!)
  if(count<4)scan(c.facilityOperatorIds.reception)
  if(count<4)scan(c.facilityOperatorIds.workshop)
  if(count<4)scan(c.facilityOperatorIds.office)
  if(count<4)scan(c.facilityOperatorIds.training)
  if(count<4&&c.facilities.recycle&&c.facilityOperatorIds.recycle)scan(c.facilityOperatorIds.recycle)
  if(count<4)scan(c.efficiencyResources.extraWorkplaceOperatorIds)
  return count
 }
  const updateRates=(needWork:boolean,needRecovery:boolean)=>{
   const recoveryOrderVersion=state.mowerSource?.data.recoveryOrderVersion??0
   if(steadyStateSynced&&!inSettle){
    refreshProductRevision()
   }else{
    syncTrackedReferences()
    refreshProductRevision()
   }
   let doWork=needWork&&workValidRev!==rateRevision
   let doRecovery=needRecovery&&(recoveryValidRev!==rateRevision||recoveryValidOrderVer!==recoveryOrderVersion)
   if(!doWork&&!doRecovery)return
   ensureThresholdMasks(true)
   let hasBoundaryHit=false
   if(operatorThresholdMask.size>0){
    const sm=state.morale
    for(const [id,mask] of operatorThresholdMask){
     const m=sm[id]
     if(m===undefined)continue
     if(
      ((mask&(MASK_12|MASK_TOTTER))!==0&&Math.abs(m-12)<EPS)||
      ((mask&MASK_18)!==0&&Math.abs(m-18)<EPS)||
      ((mask&(MASK_20|MASK_TOTTER))!==0&&Math.abs(m-20)<EPS)||
      ((mask&MASK_TOTTER)!==0&&(Math.abs(m-4)<EPS||Math.abs(m-8)<EPS||Math.abs(m-16)<EPS))
     ){hasBoundaryHit=true;break}
    }
   }
   if(hasBoundaryHit){doWork=true;doRecovery=true}
   const base=ensureBaseConfig()
   const workOccupants=getWorkOccupants()
   const zeroMoraleOperatorIds:string[]=[]
   for(let i=0;i<workOccupants.length;i++){
    const id=workOccupants[i]
    if(id!==undefined&&(state.morale[id]??24)<=0)zeroMoraleOperatorIds.push(id)
   }
   const operatorMorale:Record<string,number>=hasBoundaryHit?{...state.morale}:state.morale
   const c:AppConfig={...base,operatorMorale,zeroMoraleOperatorIds}
   let atBoundary=false
   if(doWork){
    const snapshot=currentMoraleRates(c,{includeDetails:false})
    for(const message of snapshot.unquantified)diagnostic('UNQUANTIFIED_WORK_RATE',message)
    let work=snapshot.rates
    if(hasBoundaryHit){
     let restingIds:Set<string>|undefined
     // Strict mood thresholds use the directional limit in an evaluation copy, never alter physical mood.
     for(const [id,mask] of operatorThresholdMask){
      const m=c.operatorMorale[id]
      if(m===undefined)continue
      const hit=
       ((mask&(MASK_12|MASK_TOTTER))!==0&&Math.abs(m-12)<EPS)||
       ((mask&MASK_18)!==0&&Math.abs(m-18)<EPS)||
       ((mask&(MASK_20|MASK_TOTTER))!==0&&Math.abs(m-20)<EPS)||
       ((mask&MASK_TOTTER)!==0&&(Math.abs(m-4)<EPS||Math.abs(m-8)<EPS||Math.abs(m-16)<EPS))
      if(hit){
       if(!restingIds){
        restingIds=new Set<string>()
        for(const key in state.bedOccupants)restingIds.add(state.bedOccupants[key]!)
        const dormPositions=getDormPositions()
        for(let i=0;i<dormPositions.length;i++)restingIds.add(state.occupants[dormPositions[i]!.id]!)
       }
       const direction=restingIds.has(id)?1:-Math.sign(options.consumptionOverrides?.[id]??work[id]??0)
       c.operatorMorale[id]=m+direction*EPS*2;atBoundary=true
      }
     }
     if(atBoundary)work=currentMoraleRates(c,{includeDetails:false}).rates
    }
    cachedWork=options.consumptionOverrides?{...work,...options.consumptionOverrides}:work
    const workPositions=getWorkPositions()
    for(let i=0;i<workPositions.length;i++){
     const p=workPositions[i]!
     const id=workOccupants[i]
     if(!id)continue
     if(cachedWork[id]===undefined){
      cachedWork[id]=0
      const room=cachedRoomById.get(p.roomId)
      if(room?.type==='factory'||room?.type==='train')diagnostic('PASSIVE_AUXILIARY_OCCUPANCY',`${p.roomId} / ${OPERATOR_MAP.get(id)?.name??id}：本次只模拟闲置进驻，不执行加工或训练任务，心情消耗 0/h`)
      else if((state.morale[id]??24)>0)diagnostic('UNQUANTIFIED_WORK_RATE',`${p.roomId} / ${OPERATOR_MAP.get(id)?.name??id}：尚未建模该设施的任务心情消耗；当前按未执行任务的 0/h`)
     }
    }
    workValidRev=rateRevision
   }
   if(doRecovery){
    cachedRecovery={}
    const dorms=cachedDormRooms
    const zeroMoraleKey=zeroMoraleOperatorIds.length?zeroMoraleOperatorIds.join(','):''
    const lingDuskCode=((c.operatorMorale.char_2023_ling??24)>12?1:0)|((c.operatorMorale.char_2015_dusk??24)>12?2:0)
    const controlIds=c.controlOperatorIds
    let centralDormKey=''
    for(let i=0;i<controlIds.length;i++){
     const id=controlIds[i]!
     if((c.operatorMorale[id]??24)>0&&(zeroMoraleOperatorIds.length===0||!zeroMoraleOperatorIds.includes(id))){
      const op=operatorFor(c,id)
      if(op!==undefined&&(getOpFlags(op)&OP_FLAG_CONTROL_DORM)!==0){
       if(centralDormKey)centralDormKey+=','
       centralDormKey+=id
      }
     }
    }
    let sharedGlobal:ReturnType<typeof buildRiicGlobalContext>|undefined=
     !atBoundary&&
     cachedGlobalContext!==undefined&&
     cachedEvalVersion===occupancyRevision&&
     cachedZeroMorale===zeroMoraleKey&&
     (cachedMoodEffCode&3)===lingDuskCode
      ? cachedGlobalContext
      : undefined
    const getSharedGlobal=()=>sharedGlobal??=buildRiicGlobalContext(c,undefined,EMPTY_MORALE_MAP)
    let cachedPowerCount=-1,cachedWanderingCount=-1,cachedSuiCount=-1,cachedResonanceTier=-1
    let confirmedTargets:ReturnType<typeof mowerConfirmedRecoveryTargets>|undefined
    let confirmedTargetsComputed=false
    presentProvidersScratch.clear()
    const mowerOps=state.mowerSource?.data.operators
    for(let index=0;index<dorms.length;index++){
     const room=dorms[index]!
     const ids=c.facilityOperatorIds.dormitories[index]??[]
     const dormLevel=c.facilities.dormitories[index]??0
     const dormAtmo=cachedDormAtmospheres[index]
     let entry=dormRecoveryCache[index]
     let idsMatch=entry!==undefined&&entry.roomId===room.roomId&&entry.dormLevel===dormLevel&&entry.dormAtmo===dormAtmo&&entry.ids.length===ids.length
     if(idsMatch){
      const e=entry!
      for(let j=0;j<ids.length;j++){
       const id=ids[j]!
       if(e.ids[j]!==id){idsMatch=false;break}
       const mop=mowerOps?.[id]
       if(mop!==undefined){
        if(e.hasMop[j]!==1||e.mopRoom[j]!==mop.currentRoom||e.mopIndex[j]!==mop.currentIndex||e.mopVer[j]!==mop.dormPositionVersion){idsMatch=false;break}
       }else if(e.hasMop[j]!==0){idsMatch=false;break}
      }
     }
     if(!idsMatch){
      let hasSingle=false,globalMask=0,tiredMask=0
      const providers:string[]=[]
      const n=ids.length
      const savedIds=new Array<string>(n)
      const hasMop=new Uint8Array(n)
      const mopRoom=new Array<string>(n)
      const mopIndex=new Array<number>(n)
      const mopVer=new Array<number>(n)
      for(let j=0;j<n;j++){
       const id=ids[j]!
       savedIds[j]=id
       const mop=mowerOps?.[id]
       if(mop!==undefined){
        hasMop[j]=1;mopRoom[j]=mop.currentRoom;mopIndex[j]=mop.currentIndex;mopVer[j]=mop.dormPositionVersion
       }else{
        mopRoom[j]='';mopIndex[j]=j;mopVer[j]=0
       }
       const op=operatorFor(c,id)
       if(!op)continue
       if(hasSingleRecoverySkill(op)){hasSingle=true;providers.push(id)}
       const skills=op.skills
       for(let k=0;k<skills.length;k++){
        const skill=skills[k]!
        if(skill.roomType!=='DORMITORY')continue
        const b=skill.buffId
        if(b==='dorm_rec_all&tired[000]')tiredMask|=MASK_18
        else if(b==='dorm_rec_all&tired[100]')tiredMask|=MASK_20
        else if(b==='dorm_rec_all&profession[000]')globalMask|=GLOBAL_PROFESSION
        else if(b==='dorm_rec_all&bd[000]')globalMask|=GLOBAL_BD
        else if(b==='dorm_rec_all&group[000]')globalMask|=GLOBAL_GROUP
        else if(b.startsWith('dorm_powToRecAll['))globalMask|=GLOBAL_POWER
       }
      }
      entry={roomId:room.roomId,dormLevel,dormAtmo,ids:savedIds,hasMop,mopRoom,mopIndex,mopVer,valid:false,scheduleRev:-1,dormMoodMask:-1,centralDormKey:'',orderVer:-1,powerCount:-1,wanderingCount:-1,suiCount:-1,resonanceTier:-1,hasSingle,globalMask,tiredMask,providers,rates:[]}
      dormRecoveryCache[index]=entry
     }
     const e=entry!
     let dormMoodMask=0
     for(let j=0;j<ids.length;j++){
      const m=c.operatorMorale[ids[j]!]??24
      let bits=m<24-EPS?1:0
      if((e.tiredMask&MASK_18)!==0&&m<=18)bits|=2
      if((e.tiredMask&MASK_20)!==0&&m<=20)bits|=4
      dormMoodMask|=bits<<(j*3)
     }
     let pCount=-1,wCount=-1,sCount=-1,rTier=-1
     if(e.globalMask!==0){
      const gm=e.globalMask
      if((gm&GLOBAL_POWER)!==0){
       if(cachedPowerCount===-1)cachedPowerCount=sharedGlobal!==undefined?sharedGlobal.effectivePowerStations.count:computeEffectivePowerCount(c,zeroMoraleOperatorIds)
       pCount=cachedPowerCount
      }
      if((gm&GLOBAL_PROFESSION)!==0){
       if(cachedWanderingCount===-1)cachedWanderingCount=countPresentFlagCapped4(c,OP_FLAG_WANDERING)
       wCount=cachedWanderingCount
      }
      if((gm&GLOBAL_GROUP)!==0){
       if(cachedSuiCount===-1)cachedSuiCount=countPresentFlagCapped4(c,OP_FLAG_SUI)
       sCount=cachedSuiCount
      }
      if((gm&GLOBAL_BD)!==0){
       if(cachedResonanceTier===-1)cachedResonanceTier=Math.floor(getSharedGlobal().silentResonance.effective/5)
       rTier=cachedResonanceTier
      }
     }
     const effOrderVer=e.hasSingle?recoveryOrderVersion:0
     if(
      e.valid&&
      e.scheduleRev===scheduleCacheRevision&&
      e.dormMoodMask===dormMoodMask&&
      e.centralDormKey===centralDormKey&&
      e.orderVer===effOrderVer&&
      e.powerCount===pCount&&
      e.wanderingCount===wCount&&
      e.suiCount===sCount&&
      e.resonanceTier===rTier
     ){
      for(let j=0;j<e.providers.length;j++)presentProvidersScratch.add(e.providers[j]!)
      for(let j=0;j<e.rates.length;j++){const pair=e.rates[j]!;cachedRecovery[pair[0]]=pair[1]}
      continue
     }
     const targets=new Map<string,string>(),suppressedSingleProviders=new Set<string>()
     if(e.hasSingle){
      if(!confirmedTargetsComputed){
       confirmedTargetsComputed=true
       confirmedTargets=state.mowerSource?mowerConfirmedRecoveryTargets(state.mowerSource.data):undefined
      }
      const dormOps:NonNullable<ReturnType<typeof operatorFor>>[]=[]
      for(let k=0;k<ids.length;k++){const op=operatorFor(c,ids[k]!);if(op)dormOps.push(op)}
      const position=(id:string)=>{
       const op=mowerOps?.[id]
       return op?`${op.currentRoom}:${op.currentIndex}:${op.dormPositionVersion}`:`${room.roomId}:${ids.indexOf(id)}`
      }
      for(let j=0;j<e.providers.length;j++){
       const id=e.providers[j]!
       presentProvidersScratch.add(id)
       const candidates=eligibleSingleRecoveryTargets(dormOps,id,other=>c.operatorMorale[other]??24).map(op=>op.charId)
       const confirmed=confirmedTargets?.get(room.roomId)?.get(id)
       const requested=options.recoveryTargetByProvider?.[id]
       if(requested!==undefined){
        automaticRecoveryTargets.delete(id)
        if(candidates.includes(requested))targets.set(id,requested)
        else suppressedSingleProviders.add(id)
        continue
       }
       let target=confirmed&&candidates.includes(confirmed)?confirmed:undefined
       if(target)automaticRecoveryTargets.delete(id)
       else{
        const previous=automaticRecoveryTargets.get(id)
        if(previous?.room===room.roomId&&candidates.includes(previous.target)
          &&previous.providerPosition===position(id)&&previous.targetPosition===position(previous.target))target=previous.target
        else{
         // Stable sorting keeps slot order only when eligible residents have equal morale.
         target=candidates.sort((a,b)=>(c.operatorMorale[a]??24)-(c.operatorMorale[b]??24))[0]
         if(target)automaticRecoveryTargets.set(id,{room:room.roomId,target,providerPosition:position(id),targetPosition:position(target)})
         else automaticRecoveryTargets.delete(id)
        }
       }
       if(target)targets.set(id,target)
      }
     }
     const recovery=evaluateDormitoryRecovery(c,index,EMPTY_MORALE_MAP,dormAtmo!,targets,false,suppressedSingleProviders,false,e.globalMask!==0?getSharedGlobal():undefined)
     const ratePairs:[string,number][]=[]
     for(const [id,rate] of recovery.rates){cachedRecovery[id]=rate;ratePairs.push([id,rate])}
     e.valid=true;e.scheduleRev=scheduleCacheRevision;e.dormMoodMask=dormMoodMask;e.centralDormKey=centralDormKey;e.orderVer=effOrderVer;e.powerCount=pCount;e.wanderingCount=wCount;e.suiCount=sCount;e.resonanceTier=rTier
     e.rates=ratePairs
     for(const message of recovery.unquantified)diagnostic('UNQUANTIFIED_RECOVERY',`${room.roomId}: ${message}`)
    }
    if(automaticRecoveryTargets.size>0)for(const provider of automaticRecoveryTargets.keys())if(!presentProvidersScratch.has(provider))automaticRecoveryTargets.delete(provider)
    if(options.recoveryOverrides)Object.assign(cachedRecovery,options.recoveryOverrides)
    recoveryValidRev=rateRevision
    recoveryValidOrderVer=recoveryOrderVersion
   }
  }
  const rates:RuntimeRates={workRate:id=>{updateRates(true,false);return cachedWork[id]??0},recoveryRate:id=>{updateRates(false,true);return cachedRecovery[id]??0},snapshotRates:()=>{updateRates(true,true);return {work:cachedWork,recovery:cachedRecovery}},thresholds:fastScreening?(id=>{ensureThresholdMasks(false);return MASKED_RATE_THRESHOLDS[operatorThresholdMask.get(id)??0] as number[]}):(()=>RATE_THRESHOLDS)}
  rates.forecastRates=projected=>{
   const config=projectScheduleState(schedule,projected,currentProducts())
   config.operatorRecords=operatorRecords;Object.assign(config.efficiencyResources,options.efficiencyResources)
   const forecast=mowerCoordinationRates(config,cachedDormAtmospheres,{work:options.consumptionOverrides,recovery:options.recoveryOverrides})
   for(const position of projected.config.positions)if(!position.dormitory){
    const id=projected.occupants[position.id]
    if(id&&forecast.work[id]===undefined&&(['factory','train'].includes(position.roomId)||projected.morale[id]===0))forecast.work[id]=0
   }
   return forecast
  }
  let derivativeRevision=-1,derivativeOrderVer=-1,derivatives:Record<string,number>={}
  const derivativeRates=()=>{
   updateRates(true,true)
   const orderVer=state.mowerSource?.data.recoveryOrderVersion??0
   if(derivativeRevision!==rateRevision||derivativeOrderVer!==orderVer){derivatives=createActiveMoraleDerivatives(state,cachedWork,cachedRecovery,cachedMoraleKeys);derivativeRevision=rateRevision;derivativeOrderVer=orderVer}
   return derivatives
  }
 const blockedMessages=new Map<string,{code:string;message:string}>()
 const deferrals:NonNullable<ScheduleSimulationReport['shiftDeferrals']>=[]
 const pendingDeferrals=new Map<string,typeof deferrals[number]>()
 const blockedMembers=new Map<string,string[]>()
 const refreshGroups=()=>{blockedMembers.clear(); for(const p of state.config.positions.filter(p=>!p.dormitory&&!p.permanent)){
  const key=p.group?`group:${p.group}`:`slot:${p.id}`
  blockedMembers.set(key,[...(blockedMembers.get(key)??[]),p.primary])
 }
 }
 refreshGroups()
 let appliedBackupSchedule=backups!.schedule
 const synchronizeBackupSchedule=()=>{
  if(backups!.schedule===appliedBackupSchedule)return
  ensureReportScheduleIsolated()
  appliedBackupSchedule=backups!.schedule
  Object.assign(schedule,appliedBackupSchedule)
  refreshScheduleCaches()
  workValidRev=-1;recoveryValidRev=-1;derivativeRevision=-1;occupancyRevision++;steadyStateSynced=false;syncedMowerPhysEpoch=-1;refreshGroups()
 }
 let backupFailed=false
 const settleUnsafe=(canFastNoop:boolean):boolean=>{
  // Capture each planning pass: a deduplicated message alone cannot prove
  // whether an already recovered group blocked again later.
  const preDiags=state.diagnostics
  let hasBlockedPre=false
  for(let i=0;i<preDiags.length;i++){if(preDiags[i]!.code==='group-blocked'){hasBlockedPre=true;break}}
  if(hasBlockedPre)state.diagnostics=preDiags.filter(d=>d.code!=='group-blocked')
  const count=state.events.length
  const beforePhysEpoch=canFastNoop?getMowerPhysicalMutationEpoch(state):0
  const beforeConfig=state.config
  const beforeOccRef=state.occupants
  const beforeBedRef=state.bedOccupants
  const beforeMoraleRef=state.morale
  const phase=(timing:Parameters<NonNullable<typeof backups>['evaluate']>[0])=>{
   const previousConfig=state.config,changed=backups?.evaluate(timing)??false
   if(changed||state.config!==previousConfig)synchronizeBackupSchedule()
   return changed
  }
  if(!state.config.mowerSourcePlan)phase('BEGINNING')
  settleRoster(state,rates,0,phase)
  // Complete alpha shift previews activate their effective plan inside the
  // source runtime, before the next phase callback can observe a config change.
  synchronizeBackupSchedule()
  let passes=0
  while(!state.config.mowerSourcePlan&&phase('END')){
   if(++passes>64)throw new Error('副表同刻任务链循环')
   settleRoster(state,rates,0,phase)
  }
  const noEvents=state.events.length===count
  const events=noEvents?EMPTY_EVENTS:state.events.slice(count)
  if(!noEvents&&pendingDeferrals.size>0){
   for(const [key,episode] of pendingDeferrals)if(isDeferredShiftResolved(episode,events as RuntimeEvent[])){
    episode.resolvedAt=state.time;pendingDeferrals.delete(key)
   }
  }
  const postDiags=state.diagnostics
  for(let i=0;i<postDiags.length;i++){
   const d=postDiags[i]!
   if(d.code==='group-blocked'){
    blockedMessages.set(d.message,d)
    const key=[...blockedMembers.keys()].find(k=>d.message===`${k}: insufficient available candidates or beds; original occupants retained`)
    if(key&&!pendingDeferrals.has(key)){
     const episode={key,operatorIds:[...blockedMembers.get(key)!],blockedAt:state.time}
     deferrals.push(episode);pendingDeferrals.set(key,episode)
    }
   }
  }
  if(
   canFastNoop&&
   beforePhysEpoch>0&&
   syncedMowerPhysEpoch===beforePhysEpoch&&
   beforePhysEpoch===getMowerPhysicalMutationEpoch(state)&&
   beforeConfig===state.config&&
   noEvents&&
   beforeOccRef===state.occupants&&
   beforeBedRef===state.bedOccupants&&
   beforeMoraleRef===state.morale
  ){
   return true
  }
  // Occupancy, config, recovery order and morale bands already invalidate the
  // physical rates above. An I/O return by itself changes none of those inputs.
  refreshSessions(events)
  return false
 }
 const settle=()=>{
  if(backupFailed)return
  const canFastNoop=steadyStateSynced&&!orderClockFactory&&state.config.mowerSourcePlan!==undefined&&syncedMowerPhysEpoch>0
  inSettle=true
  steadyStateSynced=false
  let noop=false
  try{noop=settleUnsafe(canFastNoop)}catch(error){backupFailed=true;syncedMowerPhysEpoch=-1;diagnostic('BACKUP_EXECUTION_FAILED',error instanceof Error?error.message:String(error))}finally{if(!noop)syncTrackedReferences(true);inSettle=false;steadyStateSynced=!orderClockFactory}
 }
 let cachedPresentIds:string[]=[],cachedPresentOccRev=-1
 const getPresentIds=(base:AppConfig):readonly string[]=>{
  if(cachedPresentOccRev!==occupancyRevision){
   const set=new Set<string>()
   const workPositions=getWorkPositions()
   for(let i=0;i<workPositions.length;i++){const occ=state.occupants[workPositions[i]!.id];if(occ)set.add(occ)}
   const dormPositions=getDormPositions()
   for(let i=0;i<dormPositions.length;i++){const occ=state.occupants[dormPositions[i]!.id];if(occ)set.add(occ)}
   for(const key in state.bedOccupants){const occ=state.bedOccupants[key];if(occ)set.add(occ)}
   for(const id of base.efficiencyResources.extraWorkplaceOperatorIds)set.add(id)
   for(const id of base.efficiencyResources.trainingOperatorIds)set.add(id)
   set.add('char_2023_ling');set.add('char_2015_dusk');set.add('char_4062_totter')
   cachedPresentIds=[...set]
   cachedPresentOccRev=occupancyRevision
  }
  return cachedPresentIds
 }
 let cachedTemporalRooms:AppConfig['rooms']=[],cachedTemporalRoomsOccRev=-1,cachedTemporalRoomsSessionRev=-1
 const getTemporalRooms=(base:AppConfig):AppConfig['rooms']=>{
  if(cachedTemporalRoomsOccRev!==occupancyRevision||cachedTemporalRoomsSessionRev!==sessionRevision){
   cachedTemporalRooms=[]
   if(hasActiveTemporalSkills){
    for(let i=0;i<base.rooms.length;i++){
     const room=base.rooms[i]!
     for(let j=0;j<room.operatorIds.length;j++){
      if(temporalOperatorSet.has(room.operatorIds[j]!)){cachedTemporalRooms.push(room);break}
     }
    }
   }
   cachedTemporalRoomsOccRev=occupancyRevision
   cachedTemporalRoomsSessionRev=sessionRevision
  }
  return cachedTemporalRooms
 }
 let cachedActiveSet:Set<string>|undefined,cachedActiveKeysRev=-1,cachedActiveZeroKey=''
 const getActiveSet=(zeroMoraleIds:readonly string[],zeroMoraleKey:string):Set<string>=>{
  const keys=getMoraleKeys()
  if(cachedActiveSet&&cachedActiveKeysRev===moraleKeysRevision&&cachedActiveZeroKey===zeroMoraleKey)return cachedActiveSet
  const next=new Set<string>(keys)
  for(let i=0;i<zeroMoraleIds.length;i++)next.delete(zeroMoraleIds[i]!)
  cachedActiveSet=next;cachedActiveKeysRev=moraleKeysRevision;cachedActiveZeroKey=zeroMoraleKey
  return next
 }
 let cachedZeroFrame:ProductionFrame|undefined,cachedZeroFrameTime=NaN,cachedZeroFrameOccRev=-1,cachedZeroFrameMoraleRev=-1,cachedZeroFrameSessionRev=-1,cachedZeroFrameDesired:Record<string,string>|undefined
 interface AdditiveTemporalTerm {
  id:string
  spec:AdditiveTemporalSpec
 }
 interface AdditiveTemporalRoomPlan {
  baseResult:OperatorEfficiencyResult
  staticSkillBonus:number
  waaiFuStaticCopyable:number|undefined
  terms:readonly AdditiveTemporalTerm[]
 }
 interface RoomEvalCacheEntry {
  result:OperatorEfficiencyResult
  additiveTemporal?:{staticSkillBonus:number;waaiFuStaticCopyable:number|undefined;terms:readonly AdditiveTemporalTerm[]}
 }
 const prevRoomEvals=new Map<string,Map<string,RoomEvalCacheEntry>>()
 const currentRoomAdditiveTemporal=new Map<string,AdditiveTemporalRoomPlan>()
 const reusableWorkHours=new Map<string,number>()
 const analyzeAdditiveTemporalRoom=(room:AppConfig['rooms'][number],c:AppConfig,active:Set<string>):{terms:AdditiveTemporalTerm[];stableSum:number;hasWaaiFu:boolean}|null=>{
  if(room.type!=='manufacture'&&room.type!=='power')return null
  const isManu=room.type==='manufacture'
  const targetRoomType=isManu?'MANUFACTURE':'POWER'
  const opIds=room.operatorIds
  const terms:AdditiveTemporalTerm[]=[]
  let stableSum=0,hasWaaiFu=false
  for(let i=0;i<opIds.length;i++){
   const id=opIds[i]!
   if(!active.has(id))continue
   const op=operatorFor(c,id)
   if(op===undefined)continue
   const skills=op.skills
   for(let j=0;j<skills.length;j++){
    const s=skills[j]!
    if(isManu){
     if(s.roomType==='MANUFACTURE'&&s.description.includes('其他干员提供的生产力全部归零'))return null
     if(s.buffId==='manu_prod_spd_variable2[000]'){
      if(id!=='char_243_waaifu')return null
      hasWaaiFu=true
     }
    }
    if(s.roomType!==targetRoomType)continue
    if(isWarmupSkill(s.buffId)){
     const spec=ADDITIVE_TEMPORAL_SKILLS.get(s.buffId)
     if(spec===undefined||spec.roomType!==targetRoomType||CLASS_LINK_RE_SIM.test(s.description))return null
     terms.push({id,spec})
     stableSum+=spec.stableBonus
    }
   }
  }
  return {terms,stableSum,hasWaaiFu}
 }
 const extractWaaiFuTemporalBase=(
  detailed:OperatorEfficiencyResult,
  room:AppConfig['rooms'][number],
  c:AppConfig,
  stableSum:number,
 ):{staticSkillBonus:number;waaiFuStaticCopyable:number}|null=>{
  let copiedStable=0
  let waaiFuCopyableStable=0
  const contribs=detailed.operatorContributions
  for(let i=0;i<contribs.length;i++){
   const contrib=contribs[i]!
   const id=contrib.operatorId
   if(id==='char_243_waaifu'){
    const copyName=contrib.operatorName+'·配合意识'
    for(let j=0;j<contrib.items.length;j++){
     const it=contrib.items[j]!
     if(it.name===copyName){copiedStable+=it.value;break}
    }
    continue
   }
   if(!room.operatorIds.includes(id))continue
   const op=operatorFor(c,id)
   if(op===undefined)continue
   const copyableNames=new Set<string>()
   for(let j=0;j<op.skills.length;j++){
    const s=op.skills[j]!
    if(s.roomType!=='MANUFACTURE')continue
    if(FACILITY_BASED_MANU_BUFFS.has(s.buffId)||FACILITY_COUNT_RE.test(s.description))continue
    copyableNames.add(op.name+'·'+s.name)
   }
   for(let j=0;j<contrib.items.length;j++){
    const it=contrib.items[j]!
    if(copyableNames.has(it.name)||it.name==='薇薇安娜·烛骑士微光'){
     waaiFuCopyableStable+=it.value
    }
   }
  }
  const expectedCopied=Math.min(40,Math.floor(waaiFuCopyableStable/5)*5)
  if(expectedCopied!==copiedStable)return null
  return {
   staticSkillBonus:detailed.skillBonus-stableSum-copiedStable,
   waaiFuStaticCopyable:waaiFuCopyableStable-stableSum,
  }
 }
 const evalAdditiveTemporalResult=(baseResult:OperatorEfficiencyResult,staticSkillBonus:number,waaiFuStaticCopyable:number|undefined,terms:readonly AdditiveTemporalTerm[],now:number,prevResult:OperatorEfficiencyResult|undefined):OperatorEfficiencyResult=>{
  let tempBonus=0
  for(let k=0;k<terms.length;k++){
   const term=terms[k]!,spec=term.spec
   const session=entered.get(term.id)
   if(session===undefined){
    tempBonus+=spec.stableBonus
   }else{
    const elapsed=now-session.time
    const clamped=elapsed>0?elapsed:0
    if(spec.delayedThreshold>0){
     if(clamped>=spec.delayedThreshold)tempBonus+=spec.delayedBonus
    }else{
     const h=warmupModel==='hourly'?Math.floor(clamped):clamped
     const val=spec.initial+spec.slope*h
     tempBonus+=val<spec.cap?val:spec.cap
    }
   }
  }
  const copied=waaiFuStaticCopyable!==undefined?Math.min(40,Math.floor((waaiFuStaticCopyable+tempBonus)/5)*5):0
  const nextSkillBonus=staticSkillBonus+tempBonus+copied
  const nextEff=100+baseResult.staffBonus+nextSkillBonus
  if(nextSkillBonus===baseResult.skillBonus&&nextEff===baseResult.efficiencyPercent)return baseResult
  if(prevResult!==undefined&&prevResult.skillBonus===nextSkillBonus&&prevResult.efficiencyPercent===nextEff)return prevResult
  return {...baseResult,efficiencyPercent:nextEff,skillBonus:nextSkillBonus}
 }
 const updateTemporalEvaluations=(
  evaluations:ProductionFrame['evaluations'],
  temporalRooms:AppConfig['rooms'],
  now:number,
  config:AppConfig,
  active:Set<string>,
  morale:Map<string,number>,
  context:ReturnType<typeof buildRiicGlobalContext>,
 ):{evaluations:ProductionFrame['evaluations'];changed:boolean}=>{
  let cloned=false,workHoursReady=false
  for(let i=0;i<temporalRooms.length;i++){
   const room=temporalRooms[i]!
   const plan=currentRoomAdditiveTemporal.get(room.id)
   if(plan!==undefined){
    const prevEval=evaluations[room.id]
    const nextEval=evalAdditiveTemporalResult(plan.baseResult,plan.staticSkillBonus,plan.waaiFuStaticCopyable,plan.terms,now,prevEval)
    if(nextEval!==prevEval){
     if(!cloned){evaluations={...evaluations};cloned=true}
     evaluations[room.id]=nextEval
    }
    continue
   }
   if(!workHoursReady){
    reusableWorkHours.clear()
    for(let k=0;k<temporalEntered.length;k++){
     const entry=temporalEntered[k]!
     reusableWorkHours.set(entry.id,Math.max(0,now-entry.time))
    }
    workHoursReady=true
   }
   if(!cloned){evaluations={...evaluations};cloned=true}
   evaluations[room.id]=evaluateOperators(room,config,active,morale,context,{workHoursByOperator:reusableWorkHours,warmupModel},room.type==='trading'&&room.operatorIds.includes('char_272_strong')?undefined:NO_DETAILS)
  }
  return {evaluations,changed:cloned}
 }
 const computeMoodEffCode=(lingMood:number,duskMood:number,totterMood:number):number=>
  (lingMood>12?1:0)|(duskMood>12?2:0)|(totterMood<12?4:0)|(Math.floor(Math.max(0,24-totterMood)/4)<<3)
 const canReuseFrameAtCurrentRateRev=():boolean=>{
  if(cachedZeroFrame===undefined||cachedZeroFrame.staticEvaluationKey!==cachedStaticEvalKey)return false
  if(rateRevision===cachedFrameRateRev)return true
  const workOccupants=getWorkOccupants()
  const activeSet=cachedZeroFrame.active
  const sm=state.morale
  for(let i=0;i<workOccupants.length;i++){
   const occ=workOccupants[i]
   if(occ!==undefined&&((sm[occ]??0)<=0)!==!activeSet.has(occ))return false
  }
  cachedFrameRateRev=rateRevision
  return true
 }
 let cachedTemporalPhaseStart=Infinity,cachedTemporalPhaseEnd=-Infinity
 const computeTemporalPhaseKey=(now:number):string=>{
  let key=''
  let lo=-Infinity,hi=Infinity
  for(let i=0;i<temporalEntered.length;i++){
   const entry=temporalEntered[i]!
   if(i>0)key+=','
   const rawElapsed=now-entry.time
   const clamped=rawElapsed>0?rawElapsed:0
   const floored=Math.floor(clamped)
   const capped=floored<entry.maxBoundary?floored:entry.maxBoundary
   key+=entry.id+':'+capped
   if(rawElapsed<0){
    if(entry.time<hi)hi=entry.time
   }else if(floored<entry.maxBoundary){
    const sTime=entry.time+floored,eTime=entry.time+floored+1
    if(sTime>lo)lo=sTime
    if(eTime<hi)hi=eTime
   }else{
    const sTime=entry.time+entry.maxBoundary
    if(sTime>lo)lo=sTime
   }
  }
  cachedTemporalPhaseStart=lo
  cachedTemporalPhaseEnd=hi
  return key
 }
 const isProductionStaticUnchanged=(staticKey:number,rooms:AppConfig['rooms']|undefined,recycleLevel:number):boolean=>{
  if(!steadyStateSynced||inSettle||orderClockFactory)return false
  refreshProductRevision()
  if(
   cachedZeroFrame===undefined||
   staticKey!==cachedStaticEvalKey||
   occupancyRevision!==cachedEvalVersion||
   moraleKeysRevision!==cachedActiveKeysRev||
   sessionRevision!==cachedZeroFrameSessionRev||
   cachedDesiredProducts!==cachedZeroFrameDesired||
   cachedZeroFrame.config.rooms!==rooms||
   (cachedZeroFrame.config.facilities.recycle??0)!==recycleLevel||
   !canReuseFrameAtCurrentRateRev()
  )return false
  const sm=state.morale
  return computeMoodEffCode(sm.char_2023_ling??24,sm.char_2015_dusk??24,sm.char_4062_totter??24)===cachedMoodEffCode
 }
 const frameAt=(offset:number,preparedDerivatives?:Record<string,number>):ProductionFrame=>{
  if(steadyStateSynced&&!inSettle){
   refreshProductRevision()
  }else{
   syncTrackedReferences()
   refreshProductRevision()
  }
  if(
   offset===0&&cachedZeroFrame&&
   cachedZeroFrameTime===state.time&&
   cachedZeroFrameOccRev===occupancyRevision&&
   cachedZeroFrameMoraleRev===moraleWriteRevision&&
   cachedZeroFrameSessionRev===sessionRevision&&
   cachedZeroFrameDesired===cachedDesiredProducts
  )return cachedZeroFrame
  const stateMorale=state.morale
  // Fast path: reuse cached config/active/morale/globalContext while occupancy, zero-morale and mood efficiency bands hold.
  if(
   !orderClockFactory&&
   cachedZeroFrame&&
   occupancyRevision===cachedEvalVersion&&
   moraleKeysRevision===cachedActiveKeysRev&&
   sessionRevision===cachedZeroFrameSessionRev&&
   cachedDesiredProducts===cachedZeroFrameDesired&&
   canReuseFrameAtCurrentRateRev()
  ){
   if(offset===0){
    const moodEffCode=computeMoodEffCode(stateMorale.char_2023_ling??24,stateMorale.char_2015_dusk??24,stateMorale.char_4062_totter??24)
    if(moodEffCode===cachedMoodEffCode){
     const now=state.time
     let evaluations=cachedEvaluations!
     let evalsChanged=false
     if(hasActiveTemporalSkills){
      const temporalRooms=getTemporalRooms(ensureBaseConfig())
      if(temporalRooms.length>0){
       const temporalAtCap=now>=maxTemporalCapTime&&cachedTemporalEvalTime>=maxTemporalCapTime
       if(!temporalAtCap){
        const inSameHourlyWindow=!hasActiveContinuousWarmup&&!Number.isNaN(cachedTemporalEvalTime)&&now>=cachedTemporalPhaseStart&&now<cachedTemporalPhaseEnd-1e-9
        if(!inSameHourlyWindow){
         const temporalPhaseKey=hasActiveContinuousWarmup?'':computeTemporalPhaseKey(now)
         if(hasActiveContinuousWarmup||temporalPhaseKey!==cachedTemporalPhase||Number.isNaN(cachedTemporalEvalTime)){
          const updated=updateTemporalEvaluations(evaluations,temporalRooms,now,cachedZeroFrame.config,cachedZeroFrame.active,cachedZeroFrame.morale,cachedGlobalContext!)
          evaluations=updated.evaluations
          cachedEvaluations=evaluations
          cachedTemporalPhase=temporalPhaseKey
          cachedTemporalEvalTime=now
          evalsChanged=updated.changed
         }
        }
       }
      }
     }
     if(!evalsChanged&&evaluations===cachedZeroFrame.evaluations){
      cachedZeroFrame.time=now
      cachedZeroFrameTime=now;cachedZeroFrameMoraleRev=moraleWriteRevision
      return cachedZeroFrame
     }
     const result:ProductionFrame={time:now,config:cachedZeroFrame.config,active:cachedZeroFrame.active,morale:cachedZeroFrame.morale,evaluations,desiredProducts:cachedDesiredProducts,staticEvaluationKey:cachedStaticEvalKey,globalContext:cachedGlobalContext}
     cachedZeroFrame=result;cachedZeroFrameTime=now;cachedZeroFrameMoraleRev=moraleWriteRevision
     return result
    }
   }else if(hasActiveContinuousWarmup){
    const derivative=preparedDerivatives??derivativeRates()
    const lingRaw=stateMorale.char_2023_ling,duskRaw=stateMorale.char_2015_dusk,totterRaw=stateMorale.char_4062_totter
    const lingProj=lingRaw!==undefined?Math.max(0,Math.min(24,lingRaw+(derivative.char_2023_ling??0)*offset)):24
    const duskProj=duskRaw!==undefined?Math.max(0,Math.min(24,duskRaw+(derivative.char_2015_dusk??0)*offset)):24
    const totterProj=totterRaw!==undefined?Math.max(0,Math.min(24,totterRaw+(derivative.char_4062_totter??0)*offset)):24
    const moodEffCode=computeMoodEffCode(lingProj,duskProj,totterProj)
    if(moodEffCode===cachedMoodEffCode){
     const workOccupants=getWorkOccupants()
     const activeSet=cachedZeroFrame.active
     let zeroChanged=false
     for(let i=0;i<workOccupants.length;i++){
      const occ=workOccupants[i]
      if(occ===undefined)continue
      const raw=stateMorale[occ]
      const proj=raw!==undefined?Math.max(0,Math.min(24,raw+(derivative[occ]??0)*offset)):0
      if((proj<=0)!==!activeSet.has(occ)){zeroChanged=true;break}
     }
     if(!zeroChanged){
      const now=state.time+offset
      let evaluations=cachedEvaluations!
      const temporalRooms=getTemporalRooms(ensureBaseConfig())
      if(temporalRooms.length>0&&!(now>=maxTemporalCapTime&&cachedTemporalEvalTime>=maxTemporalCapTime)){
       const updated=updateTemporalEvaluations(evaluations,temporalRooms,now,cachedZeroFrame.config,cachedZeroFrame.active,cachedZeroFrame.morale,cachedGlobalContext!)
       evaluations=updated.evaluations
       cachedEvaluations=evaluations
       cachedTemporalEvalTime=now
      }
      return {time:now,config:cachedZeroFrame.config,active:cachedZeroFrame.active,morale:cachedZeroFrame.morale,evaluations,desiredProducts:cachedDesiredProducts,staticEvaluationKey:cachedStaticEvalKey,globalContext:cachedGlobalContext}
     }
    }
   }
  }
  const base=ensureBaseConfig()
  const workOccupants=getWorkOccupants()
  const presentIds=getPresentIds(base)
  const derivative=offset!==0?(preparedDerivatives??derivativeRates()):undefined
  const operatorMorale:Record<string,number>={}
  const morale=new Map<string,number>()
  for(let i=0;i<presentIds.length;i++){
   const id=presentIds[i]!
   const raw=stateMorale[id]
   if(raw!==undefined){
    const value=derivative?Math.max(0,Math.min(24,raw+(derivative[id]??0)*offset)):raw
    operatorMorale[id]=value
    morale.set(id,value)
   }
  }
  const zeroMoraleOperatorIds:string[]=[]
  for(let i=0;i<workOccupants.length;i++){
   const occ=workOccupants[i]
   if(occ!==undefined&&(operatorMorale[occ]??0)<=0)zeroMoraleOperatorIds.push(occ)
  }
  const zeroMoraleKey=zeroMoraleOperatorIds.length?zeroMoraleOperatorIds.join(','):''
  // These are the mood-dependent production rules; zero-morale activity has its own key.
  // A global resource boundary must invalidate every room, including rooms without warmup.
  const moodEffCode=computeMoodEffCode(operatorMorale.char_2023_ling??24,operatorMorale.char_2015_dusk??24,operatorMorale.char_4062_totter??24)
  // Hourly curves advance by each operator's current session, including fractional entry/Fia times.
  const now=state.time+offset
  const temporalPhaseKey=hasActiveTemporalSkills&&!hasActiveContinuousWarmup?computeTemporalPhaseKey(now):''
  const active=getActiveSet(zeroMoraleOperatorIds,zeroMoraleKey)
  const c:AppConfig={...base,operatorMorale,zeroMoraleOperatorIds}
  let evaluations=cachedEvaluations
  const fullEvaluationChanged=!evaluations||occupancyRevision!==cachedEvalVersion||zeroMoraleKey!==cachedZeroMorale||moodEffCode!==cachedMoodEffCode
  if(fullEvaluationChanged){
   const context=buildRiicGlobalContext(c,active,morale)
   cachedGlobalContext=context
   const ctrlIds=c.controlOperatorIds
   let activeControlKey='',hasDolris=false,hasGladiia=false
   for(let i=0;i<ctrlIds.length;i++){
    const id=ctrlIds[i]!
    if(!active.has(id))continue
    if(activeControlKey)activeControlKey+=','
    activeControlKey+=id
    if(id==='char_4184_dolris')hasDolris=true
    else if(id==='char_474_glady'||operatorFor(c,id)?.name==='歌蕾蒂娅')hasGladiia=true
   }
   const dormCountSuffix=hasDolris?`|D${c.dormitoryOccupantCount}`:''
   let gladiiaSuffix=''
   if(hasGladiia){
    const abyssalSet=new Set<string>()
    for(let i=0;i<c.rooms.length;i++){
     const r=c.rooms[i]!
     if(r.type!=='manufacture')continue
     const opIds=r.operatorIds
     for(let j=0;j<opIds.length;j++){
      const id=opIds[j]!,op=OPERATOR_MAP.get(id)
      if(op!==undefined&&(getOpFlags(op)&OP_FLAG_ABYSSAL)!==0)abyssalSet.add(id)
     }
    }
    gladiiaSuffix=`|A${abyssalSet.size}`
   }
   const manuControlKey=`${context.centralManufactureBonus}|${activeControlKey}${dormCountSuffix}${gladiiaSuffix}`
   const tradeControlKey=`${scheduleCacheRevision}|${activeControlKey}${dormCountSuffix}`
   const globalScalarKey=`${scheduleCacheRevision}|${context.dreamLayers}|${context.thoughtChain.effective}|${context.silentResonance.effective}|${context.goldProductionLines.effective}|${context.physicalGoldProductionLines}|${context.durinGoldProductionLines}|${context.engineeringRobots}|${context.effectivePowerStations.count}|${context.tradeStationCount}|${context.monsterCuisine}|${context.worldlyFireworks}|${context.suiFacilities}|${context.eliteFacilities}|${context.woodCatnip}|${context.ursuSpecialDrink}|${context.droneCapacity}|${context.centralManufactureBonus}|${context.trainingOperatorIds.length?context.trainingOperatorIds.join(','):''}`
   let workHoursReady=false
   currentRoomAdditiveTemporal.clear()
   evaluations={}
   for(let i=0;i<c.rooms.length;i++){
    const room=c.rooms[i]!
    const opIds=room.operatorIds
    let ownKey=`${room.type}|${room.level}|${room.product}|${room.strategy}|${room.skillBonus}`
    let depMask=0,isTemporalRoom=false,hasJaye=false
    for(let j=0;j<opIds.length;j++){
     const id=opIds[j]!
     ownKey+=active.has(id)?`|${id}:1`:`|${id}:0`
     if(room.type==='trading'&&id==='char_272_strong')hasJaye=true
     if(hasActiveTemporalSkills&&temporalOperatorSet.has(id))isTemporalRoom=true
     const op=operatorFor(c,id)
     if(op!==undefined)depMask|=getOperatorEvalDepMask(op)
    }
    const controlKey=room.type==='manufacture'?manuControlKey:room.type==='trading'?tradeControlKey:''
    const canCache=(depMask&EVAL_DEP_CROSS)===0
    let roomCache:Map<string,RoomEvalCacheEntry>|undefined
    let cacheKey=''
    let prev:RoomEvalCacheEntry|undefined
    if(canCache){
     cacheKey=ownKey+'#'+controlKey+((depMask&EVAL_DEP_SCALAR)!==0?'#'+globalScalarKey:'')+((depMask&EVAL_DEP_TOTTER)!==0?'#'+moodEffCode:'')
     roomCache=prevRoomEvals.get(room.id)
     if(roomCache===undefined){roomCache=new Map();prevRoomEvals.set(room.id,roomCache)}
     prev=roomCache.get(cacheKey)
    }
    if(!isTemporalRoom){
     if(prev!==undefined){
      evaluations[room.id]=prev.result
      continue
     }
     const result=evaluateOperators(room,c,active,morale,context,undefined,hasJaye?undefined:NO_DETAILS)
     evaluations[room.id]=result
     if(roomCache!==undefined){
      if(roomCache.size>=32)roomCache.clear()
      roomCache.set(cacheKey,{result})
     }
     for(const text of result.unquantifiedSkills)diagnostic('UNQUANTIFIED_EFFICIENCY',`${room.id}: ${text}`)
     continue
    }
    const additive=analyzeAdditiveTemporalRoom(room,c,active)
    if(additive!==null){
     let baseResult:OperatorEfficiencyResult|undefined
     let staticSkillBonus=0
     let waaiFuStaticCopyable:number|undefined
     if(prev!==undefined&&prev.additiveTemporal!==undefined){
      baseResult=prev.result
      staticSkillBonus=prev.additiveTemporal.staticSkillBonus
      waaiFuStaticCopyable=prev.additiveTemporal.waaiFuStaticCopyable
     }else if(!additive.hasWaaiFu||additive.terms.length===0){
      baseResult=evaluateOperators(room,c,active,morale,context,undefined,NO_DETAILS)
      staticSkillBonus=baseResult.skillBonus-additive.stableSum
      if(roomCache!==undefined){
       if(roomCache.size>=32)roomCache.clear()
       roomCache.set(cacheKey,{result:baseResult,additiveTemporal:{staticSkillBonus,waaiFuStaticCopyable:undefined,terms:additive.terms}})
      }
      for(const text of baseResult.unquantifiedSkills)diagnostic('UNQUANTIFIED_EFFICIENCY',`${room.id}: ${text}`)
     }else{
      const detailed=evaluateOperators(room,c,active,morale,context,undefined,undefined)
      const extracted=extractWaaiFuTemporalBase(detailed,room,c,additive.stableSum)
      if(extracted!==null){
       baseResult={...detailed,operatorNames:[],details:[],operatorContributions:[],roomContributions:[]}
       staticSkillBonus=extracted.staticSkillBonus
       waaiFuStaticCopyable=extracted.waaiFuStaticCopyable
       if(roomCache!==undefined){
        if(roomCache.size>=32)roomCache.clear()
        roomCache.set(cacheKey,{result:baseResult,additiveTemporal:{staticSkillBonus,waaiFuStaticCopyable,terms:additive.terms}})
       }
       for(const text of baseResult.unquantifiedSkills)diagnostic('UNQUANTIFIED_EFFICIENCY',`${room.id}: ${text}`)
      }
     }
     if(baseResult!==undefined){
      if(additive.terms.length>0){
       currentRoomAdditiveTemporal.set(room.id,{baseResult,staticSkillBonus,waaiFuStaticCopyable,terms:additive.terms})
       evaluations[room.id]=evalAdditiveTemporalResult(baseResult,staticSkillBonus,waaiFuStaticCopyable,additive.terms,now,undefined)
      }else{
       evaluations[room.id]=baseResult
      }
      continue
     }
    }
    if(!workHoursReady){
     reusableWorkHours.clear()
     for(let k=0;k<temporalEntered.length;k++){
      const entry=temporalEntered[k]!
      reusableWorkHours.set(entry.id,Math.max(0,now-entry.time))
     }
     workHoursReady=true
    }
    const result=evaluateOperators(room,c,active,morale,context,{workHoursByOperator:reusableWorkHours,warmupModel},hasJaye?undefined:NO_DETAILS)
    evaluations[room.id]=result
    for(const text of result.unquantifiedSkills)diagnostic('UNQUANTIFIED_EFFICIENCY',`${room.id}: ${text}`)
   }
   cachedStaticEvalKey++
   cachedEvalVersion=occupancyRevision;cachedZeroMorale=zeroMoraleKey;cachedMoodEffCode=moodEffCode;cachedTemporalPhase=temporalPhaseKey;cachedEvaluations=evaluations
   cachedTemporalEvalTime=now
   if(offset!==0)cachedFrameRateRev=-1
  }else if(hasActiveTemporalSkills&&(hasActiveContinuousWarmup||temporalPhaseKey!==cachedTemporalPhase||Number.isNaN(cachedTemporalEvalTime))){
   const temporalRooms=getTemporalRooms(base)
   if(temporalRooms.length>0&&!(now>=maxTemporalCapTime&&cachedTemporalEvalTime>=maxTemporalCapTime)){
    const updated=updateTemporalEvaluations(evaluations!,temporalRooms,now,c,active,morale,cachedGlobalContext!)
    evaluations=updated.evaluations
    cachedEvaluations=evaluations
    cachedTemporalEvalTime=now
   }
   cachedTemporalPhase=temporalPhaseKey
  }
  const result:ProductionFrame={time:now,config:c,active,morale,evaluations:evaluations!,desiredProducts:cachedDesiredProducts,staticEvaluationKey:cachedStaticEvalKey,globalContext:cachedGlobalContext}
  if(offset===0){
   cachedZeroFrame=result;cachedZeroFrameTime=state.time;cachedZeroFrameOccRev=occupancyRevision
   cachedZeroFrameMoraleRev=moraleWriteRevision;cachedZeroFrameSessionRev=sessionRevision;cachedZeroFrameDesired=cachedDesiredProducts
   cachedFrameRateRev=rateRevision
  }
  return result
 }
 const receptionWorkHours=new Map<string,number>()
 let clueMoraleObj:Record<string,number>={},clueConfig:AppConfig|undefined,clueMoraleOccRev=-1,clueHasInes=false,clueCachePrimed=false
 const clueZeroMorale:string[]=[]
 let lastClueOccRev=-1,lastClueZeroKey='',lastClueLingDusk=-1,clueStaticKey=0
 const clueCacheHint:ReceptionClueCacheHint={staticKey:0,globalContext:undefined}
 const observeReceptionClues=(dt:number,midpointConfig?:AppConfig,preparedDerivatives?:Record<string,number>)=>{
  const base=getBaseConfig()
  const receptionIds=base.facilityOperatorIds.reception
  if(!base.facilities.reception||receptionIds.length===0){
   clueCachePrimed=false
   receptionClues.observe(base,state.time,state.time+dt)
   return
  }
  let config=midpointConfig
  let cacheHint:ReceptionClueCacheHint|undefined
  if(!config){
   const offset=dt/2
   const workOccupants=getWorkOccupants()
   const derivative=preparedDerivatives??derivativeRates()
   const stateMorale=state.morale
   if(clueMoraleOccRev!==occupancyRevision){
    clueMoraleObj={}
    clueConfig={...base,operatorMorale:clueMoraleObj,zeroMoraleOperatorIds:clueZeroMorale}
    clueMoraleOccRev=occupancyRevision
    clueHasInes=receptionIds.includes('char_4087_ines')
    clueCachePrimed=false
   }
   const lingRaw=stateMorale.char_2023_ling
   const lingVal=lingRaw!==undefined?Math.max(0,Math.min(24,lingRaw+(derivative.char_2023_ling??0)*offset)):24
   const duskRaw=stateMorale.char_2015_dusk
   const duskVal=duskRaw!==undefined?Math.max(0,Math.min(24,duskRaw+(derivative.char_2015_dusk??0)*offset)):24
   const clueLingDusk=(lingVal>12?1:0)|(duskVal>12?2:0)
   if(clueCachePrimed&&!clueHasInes&&occupancyRevision===lastClueOccRev&&clueLingDusk===lastClueLingDusk){
    let zeroIdx=0,zeroSame=true
    for(let i=0;i<workOccupants.length;i++){
     const occ=workOccupants[i]
     if(occ===undefined)continue
     const raw=stateMorale[occ]
     if(raw===undefined||raw+(derivative[occ]??0)*offset<=0){
      if(zeroIdx>=clueZeroMorale.length||clueZeroMorale[zeroIdx]!==occ){zeroSame=false;break}
      zeroIdx++
     }
    }
    if(zeroSame&&zeroIdx===clueZeroMorale.length){
     clueCacheHint.staticKey=clueStaticKey
     clueCacheHint.globalContext=undefined
     receptionClues.observe(clueConfig!,state.time,state.time+dt,undefined,clueCacheHint)
     return
    }
   }
   const operatorMorale=clueMoraleObj
   clueZeroMorale.length=0
   for(let i=0;i<workOccupants.length;i++){
    const occ=workOccupants[i]
    if(occ===undefined)continue
    const raw=stateMorale[occ]
    const value=raw!==undefined?Math.max(0,Math.min(24,raw+(derivative[occ]??0)*offset)):0
    if(raw!==undefined)operatorMorale[occ]=value
    if(value<=0)clueZeroMorale.push(occ)
   }
   if(lingRaw!==undefined)operatorMorale.char_2023_ling=lingVal
   if(duskRaw!==undefined)operatorMorale.char_2015_dusk=duskVal
   config=clueConfig!
   const clueZeroKey=clueZeroMorale.length?clueZeroMorale.join(','):''
   if(occupancyRevision!==lastClueOccRev||clueZeroKey!==lastClueZeroKey||clueLingDusk!==lastClueLingDusk){
    lastClueOccRev=occupancyRevision
    lastClueZeroKey=clueZeroKey
    lastClueLingDusk=clueLingDusk
    clueStaticKey++
   }
   const canReuseGlobal=
    cachedGlobalContext!==undefined&&
    occupancyRevision===cachedEvalVersion&&
    clueZeroKey===cachedZeroMorale&&
    clueLingDusk===(cachedMoodEffCode&3)
   clueCacheHint.staticKey=clueStaticKey
   clueCacheHint.globalContext=canReuseGlobal?cachedGlobalContext:undefined
   cacheHint=clueCacheHint
  }
  if(clueHasInes){
   receptionWorkHours.clear()
   for(let i=0;i<receptionIds.length;i++){
    const id=receptionIds[i]!,session=entered.get(id)
    if(session)receptionWorkHours.set(id,Math.max(0,state.time-session.time))
   }
   receptionClues.observe(config,state.time,state.time+dt,receptionWorkHours,cacheHint)
  }else{
   receptionClues.observe(config,state.time,state.time+dt,undefined,cacheHint)
  }
  if(cacheHint!==undefined&&dt>0)clueCachePrimed=true
 }
 const efficiencies=(frame:ProductionFrame):Record<string,number>=>{
  const result:Record<string,number>={}
  for(const id in frame.evaluations)result[id]=frame.evaluations[id]!.efficiencyPercent
  if(frame.config.facilities.recycle)result.recycle=evaluateRecycleEfficiency(frame.config,{activeIds:frame.active}).efficiencyPercent
  return result
 }
 const getZeroFrame=()=>frameAt(0)
 production=options.production?createProductionTimeline(schedule,state,options.production,warmupHours,diagnostic,!!state.config.mowerSourcePlan):undefined
 // Real facilities exist before native scheduling first reads a countdown.
 production?.settle(getZeroFrame)
 if(production&&state.config.mowerSourcePlan){
  Object.assign(rates,createMowerClueIO(state))
  diagnostic('MOWER_CLUE_OBSERVATION_MODEL','调度观察中的线索交流固定关闭，Party Time 为空，不执行线索待办及交流任务；独立线索产量按固定开启交流计算。')
  Object.assign(rates,createMowerProductionIO(state,production,getZeroFrame))
  diagnostic('MOWER_ORDER_OBSERVATION_MODEL','理想跑单在新单开始时锁定佩佩/可露希尔模式，在普通订单完成时转换但书/龙舌兰收益；保留 Mower 订单读取、任务排序与唤醒，不执行临时换人；常规换班、收取及无人机任务仍按 Mower 时间线执行。')
 }
 if(orderClockFactory)ensureReportScheduleIsolated()
 const orderClock=orderClockFactory?.(schedule,state,getZeroFrame)
 if(orderClock){
  Object.assign(rates,orderClock.rates)
  if(orderClock.diagnostics)for(const issue of orderClock.diagnostics)diagnostic(issue.code,issue.message)
  else diagnostic('DUTY_EXPECTED_ORDER_CALENDAR','期望订单倒计时仅用于理论工休预测；及时收取、无限容量，无完整生产账本、通知、线索或原生等价保证。')
 }
 const settleFacilities=()=>{production?.settle(getZeroFrame,isProductionStaticUnchanged);if(orderClock?.settle)orderClock.settle(frameAt(0))}
 if(orderClock)orderClock.settle?.(frameAt(0))
 let steps=0,lastProgress=-1,lastPhase=''
 const activityMonitor=onProgress?createSimulationActivityMonitor():undefined
 // Production-only subdivisions preserve the independent morale clock. Inventory/product
 // conditions can change staffing at those boundaries and must recompute from live morale.
 const independentMoraleClock=(!!production||!!orderClock)&&!state.mowerBackupObservationWakeMicros&&(options.production?.runOrderMode??'ideal')==='ideal'
 let moraleStep:{end:number;ids:string[];values:number[];actionAt:number;occRev:number}|undefined
 const reportProgress=()=>{
  if(!onProgress)return
  const percent=Math.floor(state.time/total*100),phase=state.time<warmupHours-EPS?'warmup':'sampling'
  const activity=activityMonitor?.capture(state,steps)
  if(percent!==lastProgress||phase!==lastPhase||activity){
   lastProgress=percent;lastPhase=phase
   onProgress({phase,elapsedHours:state.time,totalHours:total,warmupHours,activity:activity??activityMonitor?.latest})
  }
 }
 reportProgress()
 settle()
 if(backupFailed)return report
 settleFacilities()
 let statsOccRevision=-1,statsMoraleKeysRev=-1
 const cachedOccupantToPos=new Map<string,typeof state.config.positions[0]>()
 const cachedRestingSet=new Set<string>()
 let restingStats:SimulatedOperator[]=[]
 let permPrimaryStats:SimulatedOperator[]=[]
 let workingEntries:Array<{id:string;s:SimulatedOperator;isMain:boolean}>=[]
 let cachedRoomStatEntries:Array<{id:string;isRecycle:boolean;r:SimulatedRoom;team:SimulatedRoom['teams'][0];hasOccupants:boolean}>=[]
 const roomTeamByKey=new Map<string,Map<string,SimulatedRoom['teams'][0]>>()
 const updateStatsIndex=()=>{
  if(statsOccRevision===occupancyRevision)return
  statsOccRevision=occupancyRevision
  cachedOccupantToPos.clear()
  const positionsByRoom=new Map<string,string[]>()
  for(let i=0;i<state.config.positions.length;i++){
   const p=state.config.positions[i]!,occ=state.occupants[p.id]
   if(occ){
    cachedOccupantToPos.set(occ,p)
    let list=positionsByRoom.get(p.roomId)
    if(!list){list=[];positionsByRoom.set(p.roomId,list)}
    list.push(occ)
   }
  }
  cachedRestingSet.clear()
  for(const key in state.bedOccupants)cachedRestingSet.add(state.bedOccupants[key]!)
  const dormPositions=getDormPositions()
  for(let i=0;i<dormPositions.length;i++){const occ=state.occupants[dormPositions[i]!.id];if(occ)cachedRestingSet.add(occ)}
  restingStats=[];permPrimaryStats=[];workingEntries=[]
  for(const id of cachedRestingSet){
   const s=stats.get(id)
   if(s!==undefined)restingStats.push(s)
  }
  for(const [id,p] of cachedOccupantToPos){
   if(cachedRestingSet.has(id))continue
   const s=stats.get(id)
   if(s===undefined)continue
   if(p.permanent&&p.primary===id)permPrimaryStats.push(s)
   workingEntries.push({id,s,isMain:p.primary===id})
  }
  cachedRoomStatEntries=[]
  for(const [id,r] of roomStats){
   const ids=positionsByRoom.get(id)??[]
   ids.sort()
   const hasOccupants=ids.length>0,idKey=ids.join(',')
   let teamMap=roomTeamByKey.get(id)
   if(teamMap===undefined){teamMap=new Map();roomTeamByKey.set(id,teamMap)}
   let team=teamMap.get(idKey)
   if(!team){team={operatorIds:ids,hours:0,fraction:0};r.teams.push(team);teamMap.set(idKey,team)}
   cachedRoomStatEntries.push({id,isRecycle:id==='recycle',r,team,hasOccupants})
  }
 }
 let stepZeroFrame:ProductionFrame|undefined
 let stepLastOffset=NaN,stepLastFrame:ProductionFrame|undefined
 let stepFrames:Map<number,ProductionFrame>|undefined
 let currentStepDerivs:Record<string,number>|undefined
 const stepFrame=(offset:number)=>{
  if(offset===0)return stepZeroFrame??=frameAt(0)
  if(!orderClockFactory&&stepZeroFrame&&(!hasActiveContinuousWarmup||(state.time>=maxTemporalCapTime&&cachedTemporalEvalTime>=maxTemporalCapTime))){
   return stepZeroFrame
  }
  if(offset===stepLastOffset&&stepLastFrame)return stepLastFrame
  let value=stepFrames?.get(offset)
  if(!value){
   if(stepZeroFrame&&(!hasActiveContinuousWarmup||(state.time>=maxTemporalCapTime&&cachedTemporalEvalTime>=maxTemporalCapTime))){
    value={time:state.time+offset,config:stepZeroFrame.config,active:stepZeroFrame.active,morale:stepZeroFrame.morale,evaluations:stepZeroFrame.evaluations,desiredProducts:stepZeroFrame.desiredProducts,staticEvaluationKey:stepZeroFrame.staticEvaluationKey,globalContext:stepZeroFrame.globalContext}
   }else{
    value=frameAt(offset,currentStepDerivs)
   }
   if(stepLastFrame!==undefined){
    if(!stepFrames)stepFrames=new Map()
    if(stepFrames.size===0)stepFrames.set(stepLastOffset,stepLastFrame)
    stepFrames.set(offset,value)
   }
   stepLastOffset=offset;stepLastFrame=value
  }
  return value
 }
 while(state.time<total&&!backupFailed){
  reportProgress()
  if(steps++>=maxEvents){diagnostic('SIMULATION_EVENT_LIMIT',`达到 ${maxEvents} 个积分区间，结果未完成`);break}
  let action:number
  if(moraleStep){
   action=moraleStep.actionAt-state.time
  }else if(state.config.mowerSourcePlan){
   action=nextRosterActionHours(state,rates)
  }else{
   action=nextRosterActionHours(state,rates,derivativeRates())
  }
  if(action<=(state.config.mowerSourcePlan?0:EPS)){
   moraleStep=undefined;settle();settleFacilities()
   action=state.config.mowerSourcePlan?nextRosterActionHours(state,rates):nextRosterActionHours(state,rates,derivativeRates())
   if(action<=(state.config.mowerSourcePlan?0:EPS)){diagnostic('SIMULATION_SAME_TIME_ACTION','同刻调度未能稳定，结果未完成');break}
  }
  const stepDerivs=derivativeRates()
  currentStepDerivs=stepDerivs
  let dt:number
  if(moraleStep){dt=moraleStep.end-state.time}
  else{
   const stepCap=Math.min(maxStepHours,total-state.time,state.time<warmupHours-EPS?warmupHours-state.time:Infinity)
   if(state.config.mowerSourcePlan){
    let next=state.config.mowerPolicy&&action<stepCap?action:stepCap
    const time=state.time
    if(state.nextPlanningTime!==undefined){const d=state.nextPlanningTime-time;if(d>EPS&&d<next)next=d}
    if(state.nextFiammettaCheckTime!==undefined){const d=state.nextFiammettaCheckTime-time;if(d>EPS&&d<next)next=d}
    const deadlines=state.returnDeadlines
    if(deadlines)for(const k in deadlines){const d=deadlines[k]!-time;if(d>EPS&&d<next)next=d}
    dt=nextRosterEventHours(state,rates,false,stepDerivs,next)
   }else{
    dt=nextRosterEventHours(state,rates,true,stepDerivs,stepCap)
   }
  }
  if(!moraleStep&&hasActiveTemporalSkills){
   for(let i=0;i<temporalEntered.length;i++){
    const entry=temporalEntered[i]!,boundaries=entry.boundaries
    for(let j=0;j<boundaries.length;j++){const delay=boundaries[j]!+entry.time-state.time;if(delay>EPS&&delay<dt)dt=delay}
   }
  }
  if(independentMoraleClock&&!moraleStep){
   const active=activeMoraleRatesCache.get(stepDerivs)
   const stateMorale=state.morale
   if(active){
    const aIds=active.ids,aRates=active.rates,len=aIds.length
    const values=new Array<number>(len)
    for(let i=0;i<len;i++){
     const value=Math.max(0,Math.min(24,stateMorale[aIds[i]!]!+aRates[i]!*dt))
     values[i]=value<=EPS?0:value>=24-EPS?24:value
    }
    moraleStep={end:state.time+dt,ids:aIds,values,actionAt:state.time+action,occRev:occupancyRevision}
   }else{
    const keys=getMoraleKeys()
    const ids:string[]=[]
    const values:number[]=[]
    for(let i=0;i<keys.length;i++){
     const id=keys[i]!
     const d=stepDerivs[id]??0
     if(d!==0){
      const value=Math.max(0,Math.min(24,stateMorale[id]!+d*dt))
      ids.push(id)
      values.push(value<=EPS?0:value>=24-EPS?24:value)
     }
    }
    moraleStep={end:state.time+dt,ids,values,actionAt:state.time+action,occRev:occupancyRevision}
   }
  }
  stepZeroFrame=undefined
  stepLastOffset=NaN;stepLastFrame=undefined
  if(stepFrames&&stepFrames.size>0)stepFrames.clear()
  if(production)dt=production.nextStep(dt,stepFrame)
  if(orderClock?.nextStep)dt=orderClock.nextStep(dt,stepFrame)
  if(!Number.isFinite(dt)||dt<=0||state.time+dt===state.time){diagnostic('SIMULATION_STALLED','无法确定下一个正长度区间');break}
  const observed=state.time>=warmupHours-EPS
  if(observed){
   const keys=getMoraleKeys()
   if(statsMoraleKeysRev!==moraleKeysRevision){
    statsMoraleKeysRev=moraleKeysRevision
    for(let i=0;i<keys.length;i++){
     const id=keys[i]!
     if(!stats.has(id)){
      const initialMorale=initial[id]??state.config.initialMorale?.[id]??schedule.assumptions.initialMorale
      stats.set(id,{operatorId:id,operatorName:OPERATOR_MAP.get(id)?.name??id,mainWorkHours:0,substituteWorkHours:0,workHours:0,exhaustedHours:0,restHours:0,idleHours:0,permanentPrimaryOccupancyHours:0,workFraction:0,workRestRatio:null,initialMorale,finalMorale:state.morale[id]!})
      statsOccRevision=-1
     }
    }
   }
   const midFrame=stepFrame(dt/2)
   const hasRecycle=!!midFrame.config.facilities.recycle
   const recycleEff=hasRecycle?evaluateRecycleEfficiency(midFrame.config,{activeIds:midFrame.active}).efficiencyPercent:0
   updateStatsIndex()
   for(let i=0;i<permPrimaryStats.length;i++)permPrimaryStats[i]!.permanentPrimaryOccupancyHours!+=dt
   for(let i=0;i<restingStats.length;i++)restingStats[i]!.restHours+=dt
   const stateMorale=state.morale
   for(let i=0;i<workingEntries.length;i++){
    const entry=workingEntries[i]!,s=entry.s
    if((stateMorale[entry.id]??0)<=0&&(stepDerivs[entry.id]??0)<=0)s.exhaustedHours+=dt
    else{s.workHours+=dt;if(entry.isMain)s.mainWorkHours+=dt;else s.substituteWorkHours+=dt}
   }
   const evals=midFrame.evaluations
   for(let i=0;i<cachedRoomStatEntries.length;i++){
    const entry=cachedRoomStatEntries[i]!
    const pct=entry.isRecycle&&hasRecycle?recycleEff:(evals[entry.id]?.efficiencyPercent??0)
    entry.r.efficiencyPercentHours+=pct*dt
    if(entry.hasOccupants)entry.r.occupiedHours+=dt
    entry.team.hours+=dt
   }
   report.observedHours+=dt
   if(options.recordSegments)report.segments.push({start:state.time,end:state.time+dt,occupants:{...state.occupants},bedOccupants:{...state.bedOccupants},morale:{...state.morale},efficiencyPercent:efficiencies(midFrame)})
  }
  // The production frame shortcut can reuse start-of-interval morale; clues need the true midpoint.
  observeReceptionClues(dt,undefined,stepDerivs)
  production?.advance(dt,stepFrame(dt/2))
  orderClock?.advance(dt,stepFrame(dt/2))
  const wasSynced=steadyStateSynced
  steadyStateSynced=false
  advanceRoster(state,dt,rates,stepDerivs)
  let snappedIds:readonly string[]|undefined
  if(moraleStep&&Math.abs(state.time-moraleStep.end)<=EPS){
   state.time=moraleStep.end
   const {ids,values}=moraleStep
   const stateMorale=state.morale
   for(let i=0;i<ids.length;i++)stateMorale[ids[i]!]=values[i]!
   snappedIds=ids
   moraleStep=undefined
  }
  syncMoraleAfterAdvance(stepDerivs,snappedIds,wasSynced)
  steadyStateSynced=!orderClockFactory
  settleFacilities()
  refreshProductRevision()
  const actionDue=state.config.mowerSourcePlan
   ?!(moraleStep&&moraleStep.occRev===occupancyRevision&&state.time<moraleStep.actionAt-EPS)&&nextRosterActionHours(state,rates)===0
   :Math.abs(dt-action)<=EPS
  if(actionDue){moraleStep=undefined;settle();settleFacilities()}
 }
 const unresolvedFailures=state.mowerSource?.queue.tasks.filter(task=>task.executionFailure&&!task.coordinationDependencyWait)??[]
 for(const task of unresolvedFailures)diagnostic('MOWER_PENDING_TASK_FAILURE',`统计结束仍有未恢复的${task.type.displayValue}任务（${Object.keys(task.plan).join('、')}）：${task.executionFailure!.reason}；保留原任务和时间，本次收益演算未完整完成`)
 report.elapsedHours=state.time;report.success=!backupFailed&&!unresolvedFailures.length&&Math.abs(state.time-total)<EPS
 report.operators=[...stats.values()].map(s=>({...s,idleHours:Math.max(0,report.observedHours-s.workHours-s.exhaustedHours-s.restHours),initialMorale:initial[s.operatorId]??s.initialMorale,finalMorale:state.morale[s.operatorId]!,workFraction:report.observedHours?s.workHours/report.observedHours:0,workRestRatio:s.restHours>EPS?s.workHours/s.restHours:null}))
 report.rooms=[...roomStats.values()].map(r=>({...r,averageEfficiencyPercent:report.observedHours?r.efficiencyPercentHours/report.observedHours:0,teams:r.teams.map(t=>({...t,fraction:report.observedHours?t.hours/report.observedHours:0}))}))
 if(production){report.production=production.report();report.production.success&&=report.success}
 report.receptionClues=receptionClues.report()
 report.events=state.events.filter(e=>e.time>=warmupHours-EPS)
 report.shiftDeferrals=deferrals
 for(const d of state.diagnostics.filter(d=>d.code!=='group-blocked'))diagnostic(d.code,d.message)
 for(const d of blockedMessages.values()){
  const key=[...blockedMembers.keys()].find(k=>d.message===`${k}: insufficient available candidates or beds; original occupants retained`)
  const episodes=deferrals.filter(e=>e.key===key)
  if(report.success&&episodes.length&&episodes.every(e=>e.resolvedAt!==undefined))diagnostic('SHIFT_DEFERRED_RECOVERED',`${d.message}; ${episodes.length} 次延后均已由后续完整分组下班事件确认恢复`)
  else diagnostic(d.code,d.message)
 }
 reportProgress()
 return report
}
