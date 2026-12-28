import { hasSingleRecoverySkill } from '../engine/singleRecoveryEligibility'
import {createSimulationActivityMonitor, type SimulationActivity} from './simulationActivity'
import {isDeferredShiftResolved} from './shiftDeferrals'
import {resolveInventoryProduction} from './inventorySimulation'
import { parseProduct, serializeProduct } from '../domain/mowerProducts'
import {createMowerClueIO} from './mowerNativeClueIO'
import {createReceptionClueTimeline, type ReceptionClueCacheHint, type ReceptionClueReport} from './receptionClueTimeline'
import {createMowerProductionIO} from './mowerNativeProductionIO'
import {mowerConfirmedRecoveryTargets} from '../scheduler/mowerDormRecovery'
import {mowerOperatorConstructEpoch,OPERATOR_OWNER} from '../scheduler/mowerOperatorState'
import type { SegmentTimelineIndex } from './segmentTimelineIndex'
import { createBackupPlanController } from '../scheduler/backupPlans'
import { inventoryOperatorRecords, operatorFor, hasOperatorSkill } from '../domain/operatorContext'
import {createProductionTimeline,assertRunOrderMode,type ProductionOptions,type ProductionReport,type ProductionFrame} from './productionTimeline'
import {createDefaultConfig,createRoom} from '../domain/defaults'
import { isDroneCapacity, resolveDroneCapacity } from '../domain/droneCapacity'
import {OPERATORS,OPERATOR_MAP,type OperatorRecord} from '../domain/operators'
import {matchesRiicFaction,matchesRiicIdentity} from '../domain/riicIdentity'
import {hasRiicTag} from '../domain/riicTags'
import {isWanderingMedic} from '../engine/supportRecovery'
import {compileOperatorInventory,type OwnedOperatorInput} from '../domain/operatorInventory'
import {validateScheduleInventory} from '../scheduler/inventoryValidation'
import type {AppConfig,EfficiencyResources} from '../domain/types'
import {currentMoraleRates} from '../engine/morale'
import {evaluateRecycleEfficiency} from '../engine/supportFacilitySkills'
import {createDormRecoveryIndex,fillSingleRecoveryCandidates,type DormRecoveryLineup} from './dormRecoveryIndex'
import {createDormRateTable} from './dormRateTable'
import {evaluateDormitoryRecovery,DORM_POWER as GLOBAL_POWER,DORM_PROFESSION as GLOBAL_PROFESSION,DORM_GROUP as GLOBAL_GROUP,DORM_RESONANCE as GLOBAL_BD,DORM_TIRED_18 as MASK_18,DORM_TIRED_20 as MASK_20} from '../engine/dormitoryRecovery'
import {evaluateOperators,justiceKnightSupportsWildMane,type OperatorEfficiencyResult} from '../engine/operatorRules'
import {buildRiicGlobalContext,createFrameGlobalContext} from '../engine/globalContext'
import {getTemporalSkillBoundaries,isWarmupSkill} from '../engine/timeDependentSkills'
import type {CompiledSchedule} from '../scheduler/types'
import {compiledScheduleToRuntimeConfig} from '../scheduler/scheduleAdapter'
import {normalizeMowerRecoveryBeds} from '../scheduler/mowerRecoveryBeds'
import {advanceRoster,advanceRosterSynced,createRosterRuntime,MORALE_EPSILON,nextRosterEventHours,nextRosterActionHours,settleRoster,type RuntimeState,type RuntimeRates,type RuntimeEvent,type RuntimePosition} from '../scheduler/rosterRuntime'
import {ScheduleEventClock} from './scheduleEventClock'
import {activeMoraleRatesCache,createActiveMoraleDerivatives,createIndexedMoraleScratch,nextRosterMoraleEventHours} from '../scheduler/rosterMorale'
import {createClosedMowerClock,getMowerPhysicalMutationEpochs} from '../scheduler/mowerSourceRuntime'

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
const EMPTY_STRING_ARRAY:string[]=[]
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
const OP_FLAG_WANDERING=1
const OP_FLAG_SUI=2
const OP_FLAG_ABYSSAL=4
const OP_FLAG_CONTROL_DORM=8
const OP_FLAG_ELITE=2048
const OP_FLAG_DURIN=4096
const OP_FLAG_LGD=8192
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
 if(matchesRiicIdentity(op,'groupId','elite'))flags|=OP_FLAG_ELITE
 if(hasRiicTag(op,'durin'))flags|=OP_FLAG_DURIN
 if(matchesRiicIdentity(op,'groupId','lgd'))flags|=OP_FLAG_LGD
 const skills=op.skills
 for(let i=0;i<skills.length;i++){
  const s=skills[i]!
  const rt=s.roomType
  if(rt==='CONTROL'){
   if(CONTROL_DORM_DESC_RE.test(s.description))flags|=OP_FLAG_CONTROL_DORM
  }
 }
 opFlagsCache.set(op,flags)
 return flags
}
const EVAL_DEP_GENERAL_SCALAR=1
const EVAL_DEP_CROSS=2
const EVAL_DEP_TOTTER=4
const EVAL_DEP_PRESENT=8
const EVAL_DEP_DORM_OCC=16
const EVAL_DEP_JUSTICE=32
const EVAL_DEP_VIGIL=64
const EVAL_DEP_ULPIANUS=128
const EVAL_DEP_RHINE=256
const EVAL_DEP_PERCEPTION=512
const EVAL_DEP_SCALAR=EVAL_DEP_GENERAL_SCALAR|EVAL_DEP_PERCEPTION
const EVAL_DEP_NAMED=EVAL_DEP_JUSTICE|EVAL_DEP_VIGIL|EVAL_DEP_ULPIANUS|EVAL_DEP_RHINE
const FACILITY_COUNT_RE=/每个(?:发电站|贸易站)为当前制造站/
const PRESENT_DEP_BUFFS=new Set([
 'manu_prod_spd&bd[000]','manu_formula_spd&cost_bd[100]','manu_formula_spd&cost_bd[000]',
 'trade_ord_spd_ext[020]','trade_ord_spd_ext[021]',
 'trade_ord_spd_ext[001]','trade_ord_spd_ext[000]','trade_ord_spd&limit_tag[000]',
 'power_rec_rhine[000]',
])
const NON_DORM_OCC_SCALAR_BUFFS=new Set([
 'manu_formula_spd&dorm&lv[000]','manu_prod_spd_train&lv[000]','manu_constrLv[000]','manu_prod_bd[000]',
 'trade_ord_spd&dorm&lv[010]','trade_ord_spd&dorm&lv[000]','trade_ord_spd&meet[010]','trade_ord_spd&meet[000]',
 'power_rec_spd&dorm&lv[000]','power_rec_drone[000]','power_rec_spd_P[001]',
])
const SCALAR_DEP_BUFFS=new Set([
 'manu_prod_spd&limit&bd[000]','manu_prod_spd_bd[400]','manu_formula_spd&dorm&lv[000]',
 'manu_prod_spd_bd[300]','manu_prod_spd_train&lv[000]','manu_bd_to_bd[000]',
 'manu_prod_spd_bd[200]','manu_prod_spd_bd[201]','manu_constrLv[000]',
 'manu_prod_spd_bd[110]','manu_prod_spd_bd[100]','manu_prod_bd[000]','manu_cost[000]',
 'trade_ord_spd&tag[010]','trade_ord_spd&limit&bd[000]','trade_ord_spd&limit&bd[002]',
 'trade_ord_spd&dorm&lv[010]','trade_ord_spd&dorm&lv[000]','trade_ord_spd&meet[010]',
 'trade_ord_spd&meet[000]','trade_ord_spd&tag[020]','trade_ord_spd_bd[100]',
 'trade_ord_spd_bd_n2[000]',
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
const WANDERING_MEDIC_IDS=new Set<string>()
const SUI_OPERATOR_IDS=new Set<string>()
let STUB_WANDERING_OP:OperatorRecord|undefined
let STUB_SUI_OP:OperatorRecord|undefined
for(let i=0;i<OPERATORS.length;i++){
 const op=OPERATORS[i]!
 const isW=isWanderingMedic(op)
 const isS=matchesRiicFaction(op,'sui')
 if(isW){WANDERING_MEDIC_IDS.add(op.charId);if(!isS&&STUB_WANDERING_OP===undefined)STUB_WANDERING_OP=op}
 if(isS){SUI_OPERATOR_IDS.add(op.charId);if(!isW&&STUB_SUI_OP===undefined)STUB_SUI_OP=op}
}
const RECEPTION_DORM_OR_GLOBAL_BUFFS=new Set([
 'meet_spd_ext&P[000]','meet_spd_bd[001]','meet_spd_bd[002]',
 'control_meeting&mp_cost[000]','control_meeting&mp_cost[100]',
])
const operatorEvalDepCache=new WeakMap<OperatorRecord,number>()
function getOperatorEvalDepMask(op:OperatorRecord):number {
 let mask=operatorEvalDepCache.get(op)
 if(mask!==undefined)return mask
 mask=0
 if(op.charId==='char_4062_totter')mask|=EVAL_DEP_TOTTER
 if(op.name==='野鬃')mask|=EVAL_DEP_JUSTICE|EVAL_DEP_DORM_OCC
 const skills=op.skills
 for(let i=0;i<skills.length;i++){
  const s=skills[i]!,rt=s.roomType
  if(rt!=='MANUFACTURE'&&rt!=='TRADING'&&rt!=='POWER')continue
  const b=s.buffId
  if(CROSS_DEP_BUFFS.has(b)){
   mask|=EVAL_DEP_DORM_OCC
   if(PRESENT_DEP_BUFFS.has(b))mask|=EVAL_DEP_PRESENT
   if(b==='trade_ord_spd_ext[020]'||b==='trade_ord_spd_ext[021]')mask|=EVAL_DEP_VIGIL
   else if(b==='trade_ord_spd_ext[001]'||b==='trade_ord_spd_ext[000]')mask|=EVAL_DEP_ULPIANUS
   else if(b==='manu_formula_spd&cost_bd[100]')mask|=EVAL_DEP_RHINE
   else mask|=EVAL_DEP_CROSS
  }
  else if(b==='manu_prod_spd_bd[010]'||b==='manu_prod_spd_bd[000]'||b==='trade_ord_spd_bd[010]'||b==='trade_ord_spd_bd[000]'){
   mask|=EVAL_DEP_PERCEPTION|EVAL_DEP_DORM_OCC
  }
  else if(SCALAR_DEP_BUFFS.has(b)){mask|=EVAL_DEP_GENERAL_SCALAR;if(!NON_DORM_OCC_SCALAR_BUFFS.has(b))mask|=EVAL_DEP_DORM_OCC}
  else if(rt==='MANUFACTURE'&&FACILITY_COUNT_RE.test(s.description))mask|=EVAL_DEP_GENERAL_SCALAR
 }
 operatorEvalDepCache.set(op,mask)
 return mask
}
function atRateBoundary(mask:number,m:number):boolean {
 return ((mask&(MASK_12|MASK_TOTTER))!==0&&Math.abs(m-12)<EPS)||
  ((mask&MASK_18)!==0&&Math.abs(m-18)<EPS)||
  ((mask&(MASK_20|MASK_TOTTER))!==0&&Math.abs(m-20)<EPS)||
  ((mask&MASK_TOTTER)!==0&&(Math.abs(m-4)<EPS||Math.abs(m-8)<EPS||Math.abs(m-16)<EPS))
}
function rateMoodBandMasked(mask:number,value:number):number {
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
function computeMoodEffCode(lingMood:number,duskMood:number,totterMood:number):number {
 return (lingMood>12?1:0)|(duskMood>12?2:0)|(totterMood<12?4:0)|(Math.floor(Math.max(0,24-totterMood)/4)<<3)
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
export function simulateSchedule(schedule:CompiledSchedule,options:ScheduleSimulationOptions={},onProgress?:(progress:ScheduleSimulationProgress)=>void,orderClockFactory?:ScheduleOrderClockFactory,timeline?:SegmentTimelineIndex):ScheduleSimulationReport {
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
 if(options.production && (options.production.droneTarget!==undefined || options.production.droneRoomId!==undefined || options.production.droneTradingRoomId!==undefined || schedule.assumptions.droneRoom===undefined)){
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
 // A recorder receives live maps. Untracked writes invalidate the same
 // assumptions as an external order host, even when map identities survive.
 const recorder=orderClockFactory?undefined:timeline?.recorder
 const privateInputs=!orderClockFactory&&(!recorder||recorder.readsInputsOnly===true)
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
  if(privateInputs&&state.config.mowerSourcePlan)getMowerPhysicalMutationEpochs(state).privateRoster=true
  if(fastScreening)diagnostic('FAST_SCREENING_SIMULATION_MODEL','快速粗排模拟模式：保留 Mower 换班、心情、宿舍恢复与技能公式，跳过 0.5 秒返房/1 秒通知/1 微秒外层时钟、纯唤醒跑单及非阈值干员心情分段，用于高速多候选筛选。')
  else if(runtimeConfig.mowerDeviceTiming)diagnostic('MOWER_IO_CLOCK_MODEL','Mower 每房返回 0.5 秒及无临近任务时的通知检查 1 秒已纳入时间线；识别与其他点击耗时按 0 处理。已完成 run 后仍有同刻任务时，外层单调时钟推进 1 微秒；该适配步长不改任务时刻。')
  if(runtimeConfig.mowerAlpha)diagnostic('MOWER_CONTINUOUS_MOOD_MODEL','本地心情及读取值使用连续数值，未复现游戏心情条像素与识别误差。关闭菲亚梅塔防呆时，接近满心情的微小缺额可能产生密集充能；模拟保留该策略，不添加额外冷却。')
  backups=createBackupPlanController(schedule,state,{disableDrones:options.production?.droneTarget==='none',canUseFiammetta:id=>hasOperatorSkill({operatorRecords},id,'dorm_exchangeAp[000]')})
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
 const unassignedWorkSlots:string[]=[]
 let cachedDesiredProducts:Record<string,string>={}
 let scheduleCacheRevision=0
 const refreshScheduleCaches=()=>{
  scheduleCacheRevision++
  cachedDormRooms=[]
  cachedDormAtmospheres=[]
  cachedRoomById.clear()
  cachedRoomSlotKeys=[]
  unassignedWorkSlots.length=0
  const desired:Record<string,string>={}
  const metadata=schedule.sourceWorkspace.compatibility.facilityMetadata
  const explicitDormAtmosphere=!schedule.assumptions.defaultsApplied.includes('dormAtmosphere')
  for(let i=0;i<schedule.rooms.length;i++){
   const r=schedule.rooms[i]!
   cachedRoomById.set(r.roomId,r)
   const keys:string[]=new Array(r.slots.length)
   for(let j=0;j<r.slots.length;j++)keys[j]=`${r.roomId}_${r.slots[j]!.slotIndex}`
   cachedRoomSlotKeys.push(keys)
   if(r.type!=='dormitory'){
    for(let j=0;j<r.slots.length;j++)if(!r.slots[j]!.primaryOperatorId)unassignedWorkSlots.push(keys[j]!)
   }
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
 const entered=new Map<string,{position:string;revision:number;time:number;seen:number;nextPosition:string}>()
 let temporalEntered:Array<{id:string;time:number;boundaries:readonly number[];maxBoundary:number}>=[]
 const temporalOperatorSet=new Set<string>()
 let sessionRevision=0
 let sessionsInitialized=false
 let hasActiveTemporalSkills=false,hasActiveContinuousWarmup=false
 let maxTemporalCapTime=-Infinity,cachedTemporalEvalTime=NaN
 let sessionScan=0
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
  // Mark the current slot on the existing session. A transient duplicate
  // takes the last work slot, just as it did in the separate position map.
  const scan=++sessionScan
  let seen=0,check=!sessionsInitialized||reset!==undefined
  for(let i=0;i<workPositions.length;i++){
   const p=workPositions[i]!,id=occs[p.id]
   if(!id)continue
   const previous=entered.get(id)
   if(!previous){
    entered.set(id,{position:p.id,revision:NaN,time:0,seen:scan,nextPosition:p.id})
    seen++
    check=true
   }else{
    if(previous.seen!==scan){seen++;previous.seen=scan}
    previous.nextPosition=p.id
    if(!check&&(previous.position!==p.id||previous.revision!==(revs?.[id]??0)))check=true
   }
  }
  if(!check&&seen===entered.size)return
  let changed=!sessionsInitialized,temporalChanged=!sessionsInitialized
  for(const [id,previous] of entered){
   if(previous.seen!==scan){
    entered.delete(id)
    changed=true
    if(temporalOperatorSet.has(id))temporalChanged=true
    continue
   }
   const revision=revs?.[id]??0
   const isReset=reset?.has(id)??false
   if(previous.position!==previous.nextPosition||previous.revision!==revision||isReset){
    previous.position=previous.nextPosition
    previous.revision=revision
    previous.time=state.time-(!sessionsInitialized&&!isReset?(options.initialWorkHours?.[id]??0):0)
    if(!temporalChanged&&getCachedTemporalBoundaries(id).length>0)temporalChanged=true
    changed=true
   }
  }
  sessionsInitialized=true
  if(changed){
   sessionRevision++
   cachedTemporalEvalTime=NaN
   // Other sessions cannot change the order, start times or caps of the
   // temporal subset. Keep the general session revision for all consumers.
   if(!temporalChanged)return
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
   if(signature!==actualProductSignature){actualProductSignature=signature;productRevision++;rateRevision++;occupancyRevision++}
  }
  const automaticRecoveryTargets=new Map<string,{room:string;target:string;pRoom:string;pIdx:number;pVer:number;tRoom:string;tIdx:number;tVer:number}>()
  let rateRevision=0,workValidRev=-1,recoveryValidRev=-1,recoveryValidOrderVer=-1,occupancyRevision=0,occMapRevision=0,bedMapRevision=0,productRevision=0,moraleWriteRevision=0,moraleKeysRevision=0
  let cachedWork:Record<string,number>={},cachedRecovery:Record<string,number>=Object.create(null)
  const staleRecoveryIds:string[]=[]
  const touchedDorms:number[]=[]
  const dormRateTable=createDormRateTable(privateInputs,options.recoveryOverrides)
  let cachedBaseConfig:ReturnType<typeof projectScheduleState>|undefined,cachedBaseConfigRevision=-1
  let prevProjectOccMapRev=-1,prevProjectProdRev=-1,prevProjectSchedRev=-1,hasNonDormBed=false
  interface OutputRoomTemplate {
   schedIdx:number
   roomId:string
   defaultProduct:CompiledSchedule['rooms'][number]['product']
   templateRoom:AppConfig['rooms'][number]
  }
  let baseTemplateScheduleRev=-1
  let baseTemplateConfig:AppConfig|undefined
  let baseOutputSpecs:OutputRoomTemplate[]=[]
  let baseDormIndices:number[]=[]
  let baseCentralIndices:number[]=[]
  let baseMeetingIdx=-1,baseContactIdx=-1,baseTrainIdx=-1,baseFactoryIdx=-1,baseRecycleIdx=-1
  let prevOutputRooms:AppConfig['rooms']=[]
  let prevDormIds:string[][]=[]
  let prevControlIds:string[]=EMPTY_STRING_ARRAY
  let prevReceptionIds:string[]=EMPTY_STRING_ARRAY
  let prevOfficeIds:string[]=EMPTY_STRING_ARRAY
  let prevTrainingIds:string[]=EMPTY_STRING_ARRAY
  let prevWorkshopIds:string[]=EMPTY_STRING_ARRAY
  let prevRecycleIds:string[]=EMPTY_STRING_ARRAY
  let prevFacilityOperatorIds:AppConfig['facilityOperatorIds']|undefined
  let prevEfficiencyResources:AppConfig['efficiencyResources']|undefined
  const hasExplicitTrainingOverride=options.efficiencyResources?.trainingOperatorIds!==undefined
  const ensureBaseTemplate=()=>{
   if(baseTemplateScheduleRev===scheduleCacheRevision&&baseTemplateConfig!==undefined)return
   baseTemplateScheduleRev=scheduleCacheRevision
   const c=createDefaultConfig()
   c.planName=schedule.sourceWorkspace.name
   c.efficiencyResources.droneCapacity=droneCapacity
   const specs:OutputRoomTemplate[]=[]
   const dormLevels:(1|2|3|4|5)[]=[]
   const dormIndices:number[]=[]
   const centralIndices:number[]=[]
   let centralLevel:0|1|2|3|4|5=0,hasCentral=false
   let meetingIdx=-1,contactIdx=-1,trainIdx=-1,factoryIdx=-1,recycleIdx=-1
   for(let i=0;i<schedule.rooms.length;i++){
    const r=schedule.rooms[i]!
    if(r.type==='manufacture'||r.type==='trading'||r.type==='power'){
     const room=createRoom(r.roomId,r.type)
     room.level=r.level as 1|2|3
     room.operatorIds=EMPTY_STRING_ARRAY
     room.operatorCount=0
     room.specialOrder='none'
     room.powerStaffed=false
     specs.push({schedIdx:i,roomId:r.roomId,defaultProduct:r.product,templateRoom:room})
    }else if(r.type==='dormitory'){
     dormLevels.push(r.level as 1|2|3|4|5)
     dormIndices.push(i)
    }else if(r.type==='central'){
     if(!hasCentral){hasCentral=true;centralLevel=r.level as 0|1|2|3|4|5}
     centralIndices.push(i)
    }else if(r.type==='meeting'){if(meetingIdx===-1)meetingIdx=i}
    else if(r.type==='contact'){if(contactIdx===-1)contactIdx=i}
    else if(r.type==='train'){if(trainIdx===-1)trainIdx=i}
    else if(r.type==='factory'){if(factoryIdx===-1)factoryIdx=i}
    else if(r.type==='recycle'){if(recycleIdx===-1)recycleIdx=i}
   }
   c.facilities.dormitories=dormLevels
   c.facilities.central=centralLevel
   c.facilities.reception=(meetingIdx!==-1?schedule.rooms[meetingIdx]!.level:0) as 0|1|2|3
   c.facilities.office=(contactIdx!==-1?schedule.rooms[contactIdx]!.level:0) as 0|1|2|3
   c.facilities.training=(trainIdx!==-1?schedule.rooms[trainIdx]!.level:0) as 0|1|2|3
   c.facilities.workshop=(factoryIdx!==-1?schedule.rooms[factoryIdx]!.level:0) as 0|1|2|3
   if(recycleIdx!==-1)c.facilities.recycle=schedule.rooms[recycleIdx]!.level as 1|2|3
   c.workaholicOperatorIds=[...(schedule.policies.workaholic??[])]
   c.operatorRecords=operatorRecords
   c.jayeElite0=options.jayeElite0
   Object.assign(c.efficiencyResources,options.efficiencyResources)
   baseTemplateConfig=c
   baseOutputSpecs=specs
   baseDormIndices=dormIndices
   baseCentralIndices=centralIndices
   baseMeetingIdx=meetingIdx;baseContactIdx=contactIdx;baseTrainIdx=trainIdx;baseFactoryIdx=factoryIdx;baseRecycleIdx=recycleIdx
   prevOutputRooms=specs.map(s=>s.templateRoom)
   prevDormIds=dormIndices.map(()=>EMPTY_STRING_ARRAY)
   prevControlIds=EMPTY_STRING_ARRAY
   prevReceptionIds=EMPTY_STRING_ARRAY
   prevOfficeIds=EMPTY_STRING_ARRAY
   prevTrainingIds=EMPTY_STRING_ARRAY
   prevWorkshopIds=EMPTY_STRING_ARRAY
   prevRecycleIds=EMPTY_STRING_ARRAY
   prevFacilityOperatorIds={
    dormitories:prevDormIds,
    reception:prevReceptionIds,
    office:prevOfficeIds,
    training:prevTrainingIds,
    workshop:prevWorkshopIds,
    ...(recycleIdx!==-1?{recycle:prevRecycleIds}:{}),
   }
   prevEfficiencyResources=c.efficiencyResources
  }
  const roomOccupantsReuse=(roomIdx:number,prev:string[]):string[]=>{
   const keys=cachedRoomSlotKeys[roomIdx]!,occs=state.occupants,beds=state.bedOccupants
   let count=0,same=true
   for(let j=0;j<keys.length;j++){
    const k=keys[j]!,id=occs[k]??beds[k]
    if(id){
     if(same&&(count>=prev.length||prev[count]!==id))same=false
     count++
    }
   }
   if(same&&count===prev.length)return prev
   if(count===0)return EMPTY_STRING_ARRAY
   const out=new Array<string>(count)
   let idx=0
   for(let j=0;j<keys.length;j++){
    const k=keys[j]!,id=occs[k]??beds[k]
    if(id)out[idx++]=id
   }
   return out
  }
  const projectBaseConfig=(actualProducts:Readonly<Record<string,string>>):AppConfig=>{
   ensureBaseTemplate()
   const tpl=baseTemplateConfig!
   const dormOnlyUpdate=prevProjectOccMapRev===occMapRevision&&prevProjectProdRev===productRevision&&prevProjectSchedRev===scheduleCacheRevision&&!hasNonDormBed
   if(!dormOnlyUpdate){
    let roomsChanged=false
    let nextOutputRooms:AppConfig['rooms']|undefined
    for(let i=0;i<baseOutputSpecs.length;i++){
     const spec=baseOutputSpecs[i]!,prevRoom=prevOutputRooms[i]!
     const nextIds=roomOccupantsReuse(spec.schedIdx,prevRoom.operatorIds)
     const rawActual=actualProducts[spec.roomId]
     const parsed=rawActual!==undefined?parseProduct(rawActual):undefined
     const product=parsed??spec.defaultProduct
     const nextProduct=product==='gold'||product==='exp'||product==='fragment'?product:spec.templateRoom.product
     const nextStrategy=product==='orundum'?'orundum':'gold'
     const nextPowerStaffed=nextIds.length>0
     if(nextIds!==prevRoom.operatorIds||nextProduct!==prevRoom.product||nextStrategy!==prevRoom.strategy||nextPowerStaffed!==prevRoom.powerStaffed){
      if(!roomsChanged){roomsChanged=true;nextOutputRooms=prevOutputRooms.slice()}
      nextOutputRooms![i]={...prevRoom,operatorIds:nextIds,operatorCount:nextIds.length,product:nextProduct,strategy:nextStrategy,powerStaffed:nextPowerStaffed}
     }
    }
    if(roomsChanged)prevOutputRooms=nextOutputRooms!
   }
   let dormsChanged=false,dormOccupantCount=0
   let nextDormIds:string[][]|undefined
   for(let i=0;i<baseDormIndices.length;i++){
    const prevIds=prevDormIds[i]!
    const nextIds=roomOccupantsReuse(baseDormIndices[i]!,prevIds)
    dormOccupantCount+=nextIds.length
    if(nextIds!==prevIds){
     if(!dormsChanged){dormsChanged=true;nextDormIds=prevDormIds.slice()}
     nextDormIds![i]=nextIds
    }
   }
   if(dormsChanged)prevDormIds=nextDormIds!
   if(dormOnlyUpdate){
    if(dormsChanged){
     prevFacilityOperatorIds={
      dormitories:prevDormIds,
      reception:prevReceptionIds,
      office:prevOfficeIds,
      training:prevTrainingIds,
      workshop:prevWorkshopIds,
      ...(baseRecycleIdx!==-1?{recycle:prevRecycleIds}:{}),
     }
    }
   }else{
    if(baseCentralIndices.length===1){
     prevControlIds=roomOccupantsReuse(baseCentralIndices[0]!,prevControlIds)
    }else if(baseCentralIndices.length>1){
     const occs=state.occupants,beds=state.bedOccupants
     const ctrl:string[]=[]
     for(let i=0;i<baseCentralIndices.length;i++){
      const keys=cachedRoomSlotKeys[baseCentralIndices[i]!]!
      for(let j=0;j<keys.length;j++){const k=keys[j]!,id=occs[k]??beds[k];if(id)ctrl.push(id)}
     }
     prevControlIds=ctrl
    }
    const nextReceptionIds=baseMeetingIdx!==-1?roomOccupantsReuse(baseMeetingIdx,prevReceptionIds):EMPTY_STRING_ARRAY
    const nextOfficeIds=baseContactIdx!==-1?roomOccupantsReuse(baseContactIdx,prevOfficeIds):EMPTY_STRING_ARRAY
    const nextTrainingIds=baseTrainIdx!==-1?roomOccupantsReuse(baseTrainIdx,prevTrainingIds):EMPTY_STRING_ARRAY
    const nextWorkshopIds=baseFactoryIdx!==-1?roomOccupantsReuse(baseFactoryIdx,prevWorkshopIds):EMPTY_STRING_ARRAY
    const nextRecycleIds=baseRecycleIdx!==-1?roomOccupantsReuse(baseRecycleIdx,prevRecycleIds):EMPTY_STRING_ARRAY
    if(dormsChanged||nextReceptionIds!==prevReceptionIds||nextOfficeIds!==prevOfficeIds||nextTrainingIds!==prevTrainingIds||nextWorkshopIds!==prevWorkshopIds||nextRecycleIds!==prevRecycleIds){
     prevReceptionIds=nextReceptionIds
     prevOfficeIds=nextOfficeIds
     prevWorkshopIds=nextWorkshopIds
     prevRecycleIds=nextRecycleIds
     if(nextTrainingIds!==prevTrainingIds){
      prevTrainingIds=nextTrainingIds
      if(!hasExplicitTrainingOverride){
       prevEfficiencyResources={...prevEfficiencyResources!,trainingOperatorIds:nextTrainingIds}
      }
     }
     prevFacilityOperatorIds={
      dormitories:prevDormIds,
      reception:prevReceptionIds,
      office:prevOfficeIds,
      training:prevTrainingIds,
      workshop:prevWorkshopIds,
      ...(baseRecycleIdx!==-1?{recycle:prevRecycleIds}:{}),
     }
    }
    prevProjectOccMapRev=occMapRevision
    prevProjectProdRev=productRevision
    prevProjectSchedRev=scheduleCacheRevision
   }
   return {
    ...tpl,
    rooms:prevOutputRooms,
    controlOperatorIds:prevControlIds,
    dormitoryOccupantCount:dormOccupantCount,
    facilityOperatorIds:prevFacilityOperatorIds!,
    efficiencyResources:prevEfficiencyResources!,
   }
  }
  const ensureBaseConfig=()=>{
   if(!cachedBaseConfig||cachedBaseConfigRevision!==occupancyRevision){
    cachedBaseConfig=projectBaseConfig(currentProducts())
    cachedBaseConfigRevision=occupancyRevision
   }
   return cachedBaseConfig
  }
  const dormIndex=createDormRecoveryIndex({operatorRecords},WANDERING_MEDIC_IDS,SUI_OPERATOR_IDS,privateInputs)
  let operatorThresholdMask=new Map<string,number>()
  let nextThresholdMask=new Map<string,number>()
  let thresholdMaskOccRev=-1
  const thresholdMaskIds:string[]=[],thresholdMaskVals:number[]=[]
 const physEpochs=getMowerPhysicalMutationEpochs(state)
 let trackedMorale=state.morale,trackedOccupants=state.occupants,trackedBeds=state.bedOccupants,trackedConfig=state.config
 let inSettle=false
 let steadyStateSynced=false
 let syncedOccEpoch=-1,syncedBedEpoch=-1,syncedMoraleEpoch=-1,syncedConfigEpoch=-1
 const lastOccKeys:string[]=[],lastOccVals:string[]=[]
 const lastBedKeys:string[]=[],lastBedVals:string[]=[]
 let cachedMoraleKeys:string[]=[]
 const moraleKeyToIndex=new Map<string,number>()
 const lastMoraleVals:number[]=[],lastMoraleBands:number[]=[],lastMoraleMasks:number[]=[]
 let lingIdx=-1,duskIdx=-1,totterIdx=-1
 let hasUnsnappedMorale=false
 let moraleExternalWriteGen=0
 let tmWorkOccMapRev=-1,tmHasLing=false,tmHasDusk=false,tmHasTotter=false,tmHadDormTired=false,tmWorkSynced=false
 const ensureThresholdMasks=(refreshBands=true)=>{
  if(thresholdMaskOccRev===occupancyRevision)return
  thresholdMaskOccRev=occupancyRevision
  const base=ensureBaseConfig()
  const workChanged=tmWorkOccMapRev!==occMapRevision
  if(workChanged){
   tmWorkOccMapRev=occMapRevision
   const prevLing=tmHasLing,prevDusk=tmHasDusk,prevTotter=tmHasTotter
   tmHasLing=false;tmHasDusk=false;tmHasTotter=false
   const controlIds=base.controlOperatorIds
   for(let i=0;i<controlIds.length;i++){
    const id=controlIds[i]!
    if(id==='char_2023_ling')tmHasLing=true
    else if(id==='char_2015_dusk')tmHasDusk=true
   }
   const rooms=base.rooms
   for(let i=0;i<rooms.length;i++){
    const r=rooms[i]!
    if(r.type==='manufacture'){
     const opIds=r.operatorIds
     for(let j=0;j<opIds.length;j++){
      if(opIds[j]==='char_4062_totter'){tmHasTotter=true;break}
     }
     if(tmHasTotter)break
    }
   }
   if(tmHasLing!==prevLing||tmHasDusk!==prevDusk||tmHasTotter!==prevTotter)tmWorkSynced=false
  }
  dormIndex.sync(base.facilityOperatorIds.dormitories)
  const rooms=dormIndex.rooms
  let hasDormTired=false
  for(let i=0;i<rooms.length;i++)if(rooms[i]!.tiredMask){hasDormTired=true;break}
  if(!hasDormTired&&!tmHadDormTired&&tmWorkSynced)return
  nextThresholdMask.clear()
  if(tmHasLing)nextThresholdMask.set('char_2023_ling',MASK_12)
  if(tmHasDusk)nextThresholdMask.set('char_2015_dusk',MASK_12)
  if(tmHasTotter)nextThresholdMask.set('char_4062_totter',MASK_TOTTER)
  if(hasDormTired){
   for(let i=0;i<rooms.length;i++){
    const {ids,tiredMask}=rooms[i]!
    if(!tiredMask)continue
    for(let j=0;j<ids.length;j++){
     const id=ids[j]!
     nextThresholdMask.set(id,(nextThresholdMask.get(id)??0)|tiredMask)
    }
   }
  }
  tmHadDormTired=hasDormTired
  tmWorkSynced=true
  let same=nextThresholdMask.size===operatorThresholdMask.size
  if(same&&nextThresholdMask.size>0){
   for(const [id,mask] of nextThresholdMask){
    if(operatorThresholdMask.get(id)!==mask){same=false;break}
   }
  }
  if(same)return
  if(refreshBands&&lastMoraleMasks.length===cachedMoraleKeys.length){
   for(const [id,oldMask] of operatorThresholdMask){
    const newMask=nextThresholdMask.get(id)??0
    if(newMask!==oldMask){
     const idx=moraleKeyToIndex.get(id)
     if(idx!==undefined){
      lastMoraleMasks[idx]=newMask
      const v=lastMoraleVals[idx]
      lastMoraleBands[idx]=v===undefined?-1:rateMoodBandMasked(newMask,v)
     }
    }
   }
   for(const [id,newMask] of nextThresholdMask){
    if(!operatorThresholdMask.has(id)){
     const idx=moraleKeyToIndex.get(id)
     if(idx!==undefined){
      lastMoraleMasks[idx]=newMask
      const v=lastMoraleVals[idx]
      lastMoraleBands[idx]=v===undefined?-1:rateMoodBandMasked(newMask,v)
     }
    }
   }
  }
  const prev=operatorThresholdMask
  operatorThresholdMask=nextThresholdMask
  nextThresholdMask=prev
  thresholdMaskIds.length=0;thresholdMaskVals.length=0
  for(const [id,mask] of operatorThresholdMask){thresholdMaskIds.push(id);thresholdMaskVals.push(mask)}
 }
 const snapshotStringMap=(map:Record<string,string>,keys:string[],vals:string[])=>{
  keys.length=0;vals.length=0
  for(const k in map){keys.push(k);vals.push(map[k]!)}
 }
 const checkStringMapChanged=(map:Record<string,string>,keys:string[],vals:string[]):boolean=>{
  // Keep the matching prefix. Native maps contain plain slot values, so a
  // change only needs the remaining suffix copied in enumeration order.
  let count=0,changed=false
  for(const k in map){
   if(!changed&&(count>=keys.length||keys[count]!==k||vals[count]!==map[k])){
    if(orderClockFactory){snapshotStringMap(map,keys,vals);return true}
    changed=true
   }
   if(changed){keys[count]=k;vals[count]=map[k]!}
   count++
  }
  if(count<keys.length){
   if(orderClockFactory)snapshotStringMap(map,keys,vals)
   else{keys.length=count;vals.length=count}
   return true
  }
  return changed
 }
 const snapshotMoraleFull=()=>{
  ensureThresholdMasks(false)
  const m=state.morale
  const nextKeys:string[]=[]
  moraleKeyToIndex.clear()
  lastMoraleVals.length=0;lastMoraleBands.length=0;lastMoraleMasks.length=0
  lingIdx=-1;duskIdx=-1;totterIdx=-1
  let unsnapped=false
  let idx=0
  for(const k in m){
   nextKeys.push(k)
   moraleKeyToIndex.set(k,idx)
   if(k==='char_2023_ling')lingIdx=idx
   else if(k==='char_2015_dusk')duskIdx=idx
   else if(k==='char_4062_totter')totterIdx=idx
   idx++
   const v=m[k]!
   if(!unsnapped&&v!==0&&v!==24&&(v<=EPS||v>=24-EPS))unsnapped=true
   const mask=operatorThresholdMask.get(k)??0
   lastMoraleVals.push(v)
   lastMoraleMasks.push(mask)
   lastMoraleBands.push(rateMoodBandMasked(mask,v))
  }
  hasUnsnappedMorale=unsnapped
  moraleExternalWriteGen++
  cachedMoraleKeys=nextKeys
 }
 const updateHasNonDormBed=()=>{
  hasNonDormBed=false
  for(let i=0;i<lastBedKeys.length;i++){
   const k=lastBedKeys[i]!
   if(k.charCodeAt(0)!==100||!k.startsWith('dorm')){hasNonDormBed=true;break}
  }
 }
 snapshotStringMap(state.occupants,lastOccKeys,lastOccVals)
 snapshotStringMap(state.bedOccupants,lastBedKeys,lastBedVals)
 updateHasNonDormBed()
 snapshotMoraleFull()
 steadyStateSynced=!orderClockFactory
 let cachedAdvanceDerivsRef:Record<string,number>|undefined
 let cachedAdvanceKeysRev=-1
 let cachedAdvanceIdx:Int32Array=new Int32Array(0)
 let cachedAdvanceIdxValid=false
 const ensureAdvanceIdx=(derivs:Record<string,number>,aIds:readonly string[]):boolean=>{
  if(cachedAdvanceDerivsRef===derivs&&cachedAdvanceKeysRev===moraleKeysRevision)return cachedAdvanceIdxValid
  const len=aIds.length
  if(cachedAdvanceIdx.length<len)cachedAdvanceIdx=new Int32Array(Math.max(64,len))
  let valid=true
  for(let i=0;i<len;i++){
   const idx=moraleKeyToIndex.get(aIds[i]!)
   if(idx===undefined){valid=false;break}
   cachedAdvanceIdx[i]=idx
  }
  cachedAdvanceDerivsRef=derivs
  cachedAdvanceKeysRev=moraleKeysRevision
  cachedAdvanceIdxValid=valid
  return valid
 }
 const syncMoraleValues=()=>{
  ensureThresholdMasks(true)
  const m=state.morale
  let anyChanged=false,bandChanged=false,unsnapped=false
  for(let i=0;i<cachedMoraleKeys.length;i++){
   const v=m[cachedMoraleKeys[i]!]!
   if(!unsnapped&&v!==0&&v!==24&&(v<=EPS||v>=24-EPS))unsnapped=true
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
  hasUnsnappedMorale=unsnapped
  if(anyChanged){moraleWriteRevision++;moraleExternalWriteGen++}
  if(bandChanged)rateRevision++
 }
 const syncMoraleAfterAdvance=(derivs:Record<string,number>,snappedIds:readonly string[]|undefined,wasSynced:boolean)=>{
  if(!wasSynced||state.morale!==trackedMorale){
   syncedConfigEpoch=-1
   syncMoraleValues()
   return
  }
  if(thresholdMaskOccRev!==occupancyRevision){
   ensureThresholdMasks(true)
  }
  const active=activeMoraleRatesCache.get(derivs)
  if(!active){
   syncMoraleValues()
   return
  }
  const aIds=active.ids
  if(!ensureAdvanceIdx(derivs,aIds)){syncMoraleFull();return}
  const m=state.morale
  let anyChanged=false,bandChanged=false
  for(let i=0;i<aIds.length;i++){
   const idx=cachedAdvanceIdx[i]!
   const v=m[aIds[i]!]!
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
  hasUnsnappedMorale=false
  if(anyChanged)moraleWriteRevision++
  if(bandChanged)rateRevision++
 }
 const syncMoraleFull=()=>{
  ensureThresholdMasks(true)
  const m=state.morale
  let count=0,keysChanged=false,anyChanged=false,bandChanged=false,unsnapped=false
  for(const k in m){
   const v=m[k]!
   if(count>=cachedMoraleKeys.length||cachedMoraleKeys[count]!==k){keysChanged=true;break}
   if(!unsnapped&&v!==0&&v!==24&&(v<=EPS||v>=24-EPS))unsnapped=true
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
  hasUnsnappedMorale=unsnapped
  if(anyChanged){moraleWriteRevision++;moraleExternalWriteGen++}
  if(bandChanged)rateRevision++
 }
 const syncTrackedReferences=(force=false)=>{
  const isMower=!orderClockFactory&&state.config.mowerSourcePlan!==undefined
  if(
   isMower&&
   syncedConfigEpoch>0&&
   syncedOccEpoch===physEpochs.occ&&
   syncedBedEpoch===physEpochs.bed&&
   syncedMoraleEpoch===physEpochs.morale&&
   syncedConfigEpoch===physEpochs.config&&
   state.config===trackedConfig&&
   state.occupants===trackedOccupants&&
   state.bedOccupants===trackedBeds&&
   state.morale===trackedMorale
  ){
   return
  }
  const useEpochs=isMower&&syncedConfigEpoch>0&&syncedConfigEpoch===physEpochs.config
  let configChanged=false
  if(state.config!==trackedConfig){trackedConfig=state.config;rateRevision++;occupancyRevision++;occMapRevision++;bedMapRevision++;configChanged=true}
  // Runtime replaces the bed map atomically after group reservations/reordering.
  if(state.occupants!==trackedOccupants){
   trackedOccupants=state.occupants
   snapshotStringMap(state.occupants,lastOccKeys,lastOccVals)
   rateRevision++;occupancyRevision++;occMapRevision++
  }else if((inSettle||force)&&(!useEpochs||syncedOccEpoch!==physEpochs.occ)&&checkStringMapChanged(state.occupants,lastOccKeys,lastOccVals)){
   rateRevision++;occupancyRevision++;occMapRevision++
  }
  if(state.bedOccupants!==trackedBeds){
   trackedBeds=state.bedOccupants
   snapshotStringMap(state.bedOccupants,lastBedKeys,lastBedVals)
   updateHasNonDormBed()
   rateRevision++;occupancyRevision++;bedMapRevision++
  }else if((inSettle||force)&&(!useEpochs||syncedBedEpoch!==physEpochs.bed)&&checkStringMapChanged(state.bedOccupants,lastBedKeys,lastBedVals)){
   updateHasNonDormBed()
   rateRevision++;occupancyRevision++;bedMapRevision++
  }
  if(state.morale!==trackedMorale){
   trackedMorale=state.morale
   snapshotMoraleFull()
   rateRevision++;moraleWriteRevision++;moraleKeysRevision++
  }else if((inSettle||force||configChanged)&&(!useEpochs||configChanged||syncedMoraleEpoch!==physEpochs.morale)){
   syncMoraleFull()
  }
  if(isMower&&physEpochs.config>0){
   syncedOccEpoch=physEpochs.occ
   syncedBedEpoch=physEpochs.bed
   syncedMoraleEpoch=physEpochs.morale
   syncedConfigEpoch=physEpochs.config
  }else{
   syncedOccEpoch=-1;syncedBedEpoch=-1;syncedMoraleEpoch=-1;syncedConfigEpoch=-1
  }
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
  if(cachedWorkOccRev!==occMapRevision){
   const workPositions=getWorkPositions()
   cachedWorkOccupants=new Array(workPositions.length)
   for(let i=0;i<workPositions.length;i++)cachedWorkOccupants[i]=state.occupants[workPositions[i]!.id]
   cachedWorkOccRev=occMapRevision
  }
  return cachedWorkOccupants
 }
 let cachedZeroMoraleOccRev=-1,cachedZeroMoraleWriteRev=-1
 let cachedZeroMoraleIds:string[]=EMPTY_STRING_ARRAY,cachedZeroMoraleKeyStr='',cachedZeroMoraleHasMissing=false
 const getZeroMoraleSnapshot=(sm:Record<string,number>):{ids:string[];key:string;hasMissing:boolean}=>{
  if(cachedZeroMoraleOccRev!==occMapRevision||cachedZeroMoraleWriteRev!==moraleWriteRevision){
   const workOccupants=getWorkOccupants()
   let ids:string[]=EMPTY_STRING_ARRAY
   let hasMissing=false
   for(let i=0;i<workOccupants.length;i++){
    const id=workOccupants[i]
    if(id!==undefined){
     const m=sm[id]
     if(m===undefined){hasMissing=true}
     else if(m<=0){
      if(ids===EMPTY_STRING_ARRAY)ids=[id]
      else ids.push(id)
     }
    }
   }
   cachedZeroMoraleIds=ids
   cachedZeroMoraleKeyStr=ids.length?ids.join(','):''
   cachedZeroMoraleHasMissing=hasMissing
   cachedZeroMoraleOccRev=occMapRevision
   cachedZeroMoraleWriteRev=moraleWriteRevision
  }
  return {ids:cachedZeroMoraleIds,key:cachedZeroMoraleKeyStr,hasMissing:cachedZeroMoraleHasMissing}
 }
 let cachedEvalVersion=-1,cachedEvalOccMapRev=-1,cachedEvalProdRev=-1,cachedEvalSchedRev=-1,cachedEvalDormGlobalSig=-1,cachedEvalDormHitOccRev=-1,cachedEvalHasPresentDep=true,cachedEvalDormSigMode=-1
 let cachedZeroMorale='',cachedMoodEffCode=-1,cachedTemporalPhase=''
 let cachedStaticEvalKey=0,cachedFrameRateRev=-1
 let cachedEvaluations:ProductionFrame['evaluations']|undefined
 let cachedGlobalContext:ReturnType<typeof buildRiicGlobalContext>|undefined
 const noDormEnteredOverlap=(base:AppConfig):boolean=>{
  if(state.config.mowerSourcePlan===undefined||hasNonDormBed)return false
  const dorms=base.facilityOperatorIds.dormitories
  for(let i=0;i<dorms.length;i++){
   const dorm=dorms[i]!
   for(let j=0;j<dorm.length;j++){if(entered.has(dorm[j]!))return false}
  }
  return true
 }
 const scanDormGlobalSig=(base:AppConfig,includeCount=true):number=>{
  if(state.config.mowerSourcePlan===undefined)return -1
  const dorms=base.facilityOperatorIds.dormitories
  const dLen=dorms.length
  if(dLen>4||base.dormitoryOccupantCount>31)return -1
  let suiDorms=0,eliteDorms=0,iris=0,czerny=0,virtuosa=0,senshi=0,durinCount=0,lgdCount=0
  for(let i=0;i<dLen;i++){
   const dorm=dorms[i]!
   let hasSui=false,hasElite=false
   for(let j=0;j<dorm.length;j++){
    const id=dorm[j]!
    if(entered.has(id))return -1
    if(id==='char_338_iris'){if(iris!==0)return -1;iris=i+1}
    else if(id==='char_4047_pianst'){if(czerny!==0)return -1;czerny=i+1}
    else if(id==='char_245_cello'){if(virtuosa!==0||dorm.length>5)return -1;virtuosa=dorm.length}
    else if(id==='char_4143_sensi'){if(senshi!==0)return -1;senshi=i+1}
    const op=operatorFor(base,id)
    if(op!==undefined){
     const flags=getOpFlags(op)
     if((flags&OP_FLAG_SUI)!==0)hasSui=true
     if((flags&OP_FLAG_ELITE)!==0)hasElite=true
     if((flags&OP_FLAG_DURIN)!==0&&durinCount<4)durinCount++
     if((flags&OP_FLAG_LGD)!==0&&lgdCount<4)lgdCount++
    }
   }
   if(hasSui)suiDorms++
   if(hasElite)eliteDorms++
  }
  return (includeCount?base.dormitoryOccupantCount:0)|(suiDorms<<5)|(eliteDorms<<8)|(iris<<11)|(czerny<<14)|(virtuosa<<17)|(senshi<<20)|(durinCount<<23)|(lgdCount<<26)
 }
 // Settlement, frame selection and the following evaluation all inspect
 // the same projected dorms. Remember failed comparisons as well as hits.
 // A work-session change can introduce overlap without changing a dorm.
 let signatureDorms:string[][]|undefined,signatureSchedule=-1,signatureSession=-1,signatureWithCount=false,dormSignature=-1
 const computeDormGlobalSig=(base:AppConfig,includeCount=true):number=>{
  if(orderClockFactory||!state.config.mowerSourcePlan)return scanDormGlobalSig(base,includeCount)
  const dorms=base.facilityOperatorIds.dormitories
  if(dorms!==signatureDorms||signatureSchedule!==scheduleCacheRevision||signatureWithCount!==includeCount||
     (signatureSession!==sessionRevision&&(dormSignature<0||!noDormEnteredOverlap(base)))){
   dormSignature=scanDormGlobalSig(base,includeCount)
   signatureDorms=dorms;signatureSchedule=scheduleCacheRevision;signatureWithCount=includeCount
  }
  signatureSession=sessionRevision
  return dormSignature
 }
 interface DormCacheEntry {
  roomId:string
  dormLevel:number
  dormAtmo:number|undefined
  lineup:DormRecoveryLineup
  hasMop:Uint8Array|undefined
  mopRoom:string[]|undefined
  mopIndex:number[]|undefined
  mopVer:number[]|undefined
  valid:boolean
  scheduleRev:number
  dormMoodMask:number
  dormMoodMoraleWriteRev:number
  centralDormKey:string
  orderVer:number
  powerCount:number
  wanderingCount:number
  suiCount:number
  resonanceTier:number
  confirmedSig:string
  resolvedSig:string|number|undefined
  rateIds:string[]
  rateVals:number[]
 }
 const dormRecoveryCache:DormCacheEntry[]=[]
 let dormCacheGeneration=0,lastRecoveryDormGen=-1,lastRecoveryDormCount=-1
 let cachedGlobalPowerOccRev=-1,cachedGlobalPowerZeroKey='',cachedGlobalPowerVal=-1
 let cachedGlobalWanderingOccRev=-1,cachedGlobalWanderingVal=-1
 let cachedGlobalSuiOccRev=-1,cachedGlobalSuiVal=-1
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
 const computeSilentResonanceEffective=(c:AppConfig,zeroIds:readonly string[]):number=>{
  const override=c.efficiencyResources.tradingPerceptionInformation
  if(override>0)return override
  const hasZero=zeroIds.length>0
  const isActive=(id:string)=>!hasZero||!zeroIds.includes(id)
  let ebenholzActive=false,rosmontisActive=false
  const rooms=c.rooms
  for(let i=0;i<rooms.length;i++){
   const r=rooms[i]!
   if(r.type==='trading'){
    if(!ebenholzActive&&r.operatorIds.includes('char_4046_ebnhlz'))ebenholzActive=isActive('char_4046_ebnhlz')
   }else if(r.type==='manufacture'){
    if(!rosmontisActive&&r.operatorIds.includes('char_391_rosmon'))rosmontisActive=isActive('char_391_rosmon')
   }
  }
  const dorms=c.facilityOperatorIds.dormitories
  const dormLevels=c.facilities.dormitories
  const officeIds=c.facilityOperatorIds.office
  let perceptionValue=0
  if(ebenholzActive){
   perceptionValue+=c.dormitoryOccupantCount
   if(rosmontisActive)perceptionValue+=c.dormitoryOccupantCount
   if(officeIds.includes('char_436_whispr')&&isActive('char_436_whispr')&&hasOperatorSkill(c,'char_436_whispr','hire_spd_bd_n1[000]')){
    perceptionValue+=Math.max(0,c.facilities.office-1)*10
   }
   const ctrl=c.controlOperatorIds
   for(let i=0;i<ctrl.length;i++){
    const id=ctrl[i]!
    if(id==='char_2015_dusk'&&isActive(id)&&(c.operatorMorale.char_2015_dusk??24)>12)perceptionValue+=10
    else if(id==='char_2023_ling'&&isActive(id)&&hasOperatorSkill(c,id,'control_costToBD[000]')&&(c.operatorMorale.char_2023_ling??24)<=12)perceptionValue+=10
   }
   for(let i=0;i<dorms.length;i++){
    const ids=dorms[i]!,level=dormLevels[i]??0
    let hasIris=false,hasCzerny=false
    for(let j=0;j<ids.length;j++){
     const id=ids[j]!
     if(id==='char_338_iris')hasIris=true
     else if(id==='char_4047_pianst')hasCzerny=true
    }
    if(hasIris&&hasOperatorSkill(c,'char_338_iris','dorm_rec_bd_n1_n2[000]')&&hasOperatorSkill(c,'char_338_iris','dorm_rec_bd_n1[000]'))perceptionValue+=level
    if(hasCzerny&&hasOperatorSkill(c,'char_4047_pianst','dorm_rec_bd_n1[100]'))perceptionValue+=level
   }
  }
  let directResonanceValue=0
  if(officeIds.includes('char_4109_baslin')&&isActive('char_4109_baslin')&&hasOperatorSkill(c,'char_4109_baslin','hire_spd_bd_n1_n1[300]')){
   directResonanceValue+=Math.max(0,c.facilities.office-1)*15
  }
  for(let i=0;i<dorms.length;i++){
   const ids=dorms[i]!
   if(!ids.includes('char_245_cello'))continue
   if(ids.length<=1){
    if(ids.length===1&&operatorFor(c,ids[0]!)!==undefined)directResonanceValue+=1
   }else{
    flagCountSeen.clear()
    let amt=0
    for(let j=0;j<ids.length;j++){
     const id=ids[j]!
     if(!flagCountSeen.has(id)&&operatorFor(c,id)!==undefined){flagCountSeen.add(id);amt++}
    }
    directResonanceValue+=amt
   }
  }
  return perceptionValue+directResonanceValue
 }
 const dormStubPresentOps:OperatorRecord[]=[]
 const dormStubGlobal={effectivePowerStations:{count:0},silentResonance:{effective:0},presentOperators:dormStubPresentOps} as unknown as ReturnType<typeof buildRiicGlobalContext>
 let cachedGlobalResOccRev=-1,cachedGlobalResZeroKey='',cachedGlobalResLingDusk=-1,cachedGlobalResVal=-1
 const flagCountSeen=new Set<string>()
 let cachedNonDormFlagOccMapRev=-1,cachedNonDormFlagSchedRev=-1
 const nonDormWanderingIds:string[]=[],nonDormSuiIds:string[]=[]
 // Projected room arrays are replaced on any slot change. Extra workplaces
 // and arrays handed to an external clock can change in place.
 const roomsWithoutDormFlags=new WeakSet<readonly string[]>()
 const syncNonDormFlagIds=(c:AppConfig)=>{
  if(cachedNonDormFlagOccMapRev===occMapRevision&&cachedNonDormFlagSchedRev===scheduleCacheRevision)return
  cachedNonDormFlagOccMapRev=occMapRevision
  cachedNonDormFlagSchedRev=scheduleCacheRevision
  nonDormWanderingIds.length=0;nonDormSuiIds.length=0
  flagCountSeen.clear()
  const scan=(ids:readonly string[],stable=privateInputs)=>{
   if(ids.length===0||stable&&roomsWithoutDormFlags.has(ids))return
   let tagged=false
   for(let i=0;i<ids.length;i++){
    const id=ids[i]!
    const isW=WANDERING_MEDIC_IDS.has(id),isS=SUI_OPERATOR_IDS.has(id)
    if(!isW&&!isS)continue
    tagged=true
    if(flagCountSeen.has(id))continue
    flagCountSeen.add(id)
    if(isW&&nonDormWanderingIds.length<4)nonDormWanderingIds.push(id)
    if(isS&&nonDormSuiIds.length<4)nonDormSuiIds.push(id)
   }
   if(stable&&!tagged)roomsWithoutDormFlags.add(ids)
  }
  const rooms=c.rooms
  for(let i=0;i<rooms.length;i++)scan(rooms[i]!.operatorIds)
  scan(c.controlOperatorIds)
  scan(c.facilityOperatorIds.reception)
  scan(c.facilityOperatorIds.workshop)
  scan(c.facilityOperatorIds.office)
  scan(c.facilityOperatorIds.training)
  if(c.facilities.recycle&&c.facilityOperatorIds.recycle)scan(c.facilityOperatorIds.recycle)
  scan(c.efficiencyResources.extraWorkplaceOperatorIds,false)
 }
 const countPresentFlagCapped4=(c:AppConfig,flagBit:number):number=>{
  syncNonDormFlagIds(c)
  const wandering=flagBit===OP_FLAG_WANDERING
  const baseIds=wandering?nonDormWanderingIds:nonDormSuiIds
  let count=baseIds.length
  if(count>=4)return 4
  const dorms=dormIndex.rooms
  let seenExtra=false
  for(let i=0;i<dorms.length&&count<4;i++){
   const dorm=wandering?dorms[i]!.wandering:dorms[i]!.sui
   for(let j=0;j<dorm.length&&count<4;j++){
    const id=dorm[j]!
    let dup=false
    for(let k=0;k<baseIds.length;k++){if(baseIds[k]===id){dup=true;break}}
    if(dup)continue
    if(seenExtra){
     if(flagCountSeen.has(id))continue
     flagCountSeen.add(id)
    }else{
     flagCountSeen.clear()
     flagCountSeen.add(id)
     seenExtra=true
    }
    count++
   }
  }
  return count
 }
  let cachedWorkRateOccMapRev=-1,cachedWorkRateProdRev=-1,cachedWorkRateSchedRev=-1,cachedWorkDormCount=-1,cachedWorkZeroKey='',cachedWorkLingDusk=-1,cachedWorkGladiiaMask=-1,cachedWorkGladiiaDormKey='',lastWorkWasBoundary=false
  let workDataGen=0,recoveryDataGen=0
  let cachedWorkDepOccMapRev=-1,cachedWorkDepSchedRev=-1,cachedGladiiaInControl=false,cachedWorkNeedsDormCount=false
  let cachedGladiiaDormOccRev=-1,cachedDormAbyssalIds:string[]=EMPTY_STRING_ARRAY,cachedDormAbyssalKey=''
  const syncWorkDepFlags=(base:AppConfig)=>{
   if(cachedWorkDepOccMapRev===occMapRevision&&cachedWorkDepSchedRev===scheduleCacheRevision)return
   cachedWorkDepOccMapRev=occMapRevision
   cachedWorkDepSchedRev=scheduleCacheRevision
   let hasGladiia=false,needsDormCount=false
   const ctrl=base.controlOperatorIds
   for(let i=0;i<ctrl.length;i++){
    const id=ctrl[i]!
    if(id==='char_474_glady'||operatorFor(base,id)?.name==='歌蕾蒂娅')hasGladiia=true
    else if(id==='char_4184_dolris')needsDormCount=true
   }
   if(!needsDormCount){
    const rooms=base.rooms
    for(let i=0;i<rooms.length;i++){
     const r=rooms[i]!
     if(r.type==='trading'&&r.operatorIds.includes('char_455_nothin')){needsDormCount=true;break}
    }
   }
   cachedGladiiaInControl=hasGladiia
   cachedWorkNeedsDormCount=needsDormCount
  }
  const getGladiiaDormAbyssalState=(base:AppConfig,sm:Record<string,number>):number=>{
   syncWorkDepFlags(base)
   if(!cachedGladiiaInControl){cachedDormAbyssalIds=EMPTY_STRING_ARRAY;cachedDormAbyssalKey='';return 0}
   if(cachedGladiiaDormOccRev!==occupancyRevision){
    cachedGladiiaDormOccRev=occupancyRevision
    const ids:string[]=[]
    const dorms=base.facilityOperatorIds.dormitories
    for(let i=0;i<dorms.length;i++){
     const d=dorms[i]!
     for(let j=0;j<d.length;j++){
      const id=d[j]!,op=operatorFor(base,id)
      if(op!==undefined&&(getOpFlags(op)&OP_FLAG_ABYSSAL)!==0&&!ids.includes(id))ids.push(id)
     }
    }
    cachedDormAbyssalIds=ids.length>0?ids:EMPTY_STRING_ARRAY
    cachedDormAbyssalKey=ids.length>0?ids.join(','):''
   }
   if(cachedDormAbyssalIds.length===0)return 0
   let mask=0
   for(let i=0;i<cachedDormAbyssalIds.length;i++){
    if((sm[cachedDormAbyssalIds[i]!]??24)>=24-EPS)mask|=1<<i
   }
   return mask
  }
  let cachedControlDormSourceRef:readonly string[]|undefined,cachedControlDormIds:string[]=EMPTY_STRING_ARRAY
  let cachedUpdateConfig:AppConfig|undefined,cachedUpdateConfigBase:AppConfig|undefined,cachedUpdateConfigMorale:Record<string,number>|undefined,cachedUpdateConfigZeroIds:string[]|undefined
  let cachedConfirmedSource:object|undefined,cachedConfirmedOccRev=-1,cachedConfirmedOrderVer=-1
  let positionSource:object|undefined,positionEpoch=-1,positionConstructEpoch=-1
  let cachedConfirmedTargetsMap:ReturnType<typeof mowerConfirmedRecoveryTargets>|undefined
  const singleTargetsScratch=new Map<string,string>()
  const suppressedSingleScratch=new Set<string>()
  const singleCandIdsScratch:string[]=[]
  // Shift rotations revisit earlier work lineups. Keep the exact slot order, including
  // vacancies. The inventory is fixed for this run. Skip directional limits, zero
  // morale, non-work beds and Gladiia's extra dorm morale dependency.
  // A numeric key only chooses a candidate. Collisions and reindexed morale
  // keys are safe because every factor and slot is compared before reuse.
  // Both getWorkOccupants and roomOccupantsReuse replace changed arrays.
  type Lineup=readonly (string|undefined)[]
  const lineupKey=(ids:Lineup,seed:number)=>{
   let key=seed
   for(let i=0;i<ids.length;i++){
    const id=ids[i]
    key=Math.imul(key,31)+(id===undefined?-1:moraleKeyToIndex.get(id)??-2)
   }
   return key
  }
  const sameLineup=(a:Lineup,b:Lineup)=>{
   if(a===b)return true
   if(a.length!==b.length)return false
   for(let i=0;i<a.length;i++)if(a[i]!==b[i])return false
   return true
  }
  const workHistory=new Map<number,{ids:Lineup;scheduleCacheRevision:number;productRevision:number;lingDuskCodePre:number;dormWorkCount:number;work:Record<string,number>}>()
  const dormHistory=new Map<number,{
   ids:Lineup;scheduleCacheRevision:number;index:number;dormMoodMask:number;centralDormKey:string
   pCount:number;wCount:number;sCount:number;rTier:number;targetSlots:number;values:readonly number[]
  }>()
  const updateRates=(needWork:boolean,needRecovery:boolean)=>{
   const recoveryOrderVersion=state.mowerSource?.data.recoveryOrderVersion??0
   if(!steadyStateSynced||inSettle)syncTrackedReferences()
   if(currentProducts()!==lastActualProducts)refreshProductRevision()
   const doWork=needWork&&workValidRev!==rateRevision
   const doRecovery=needRecovery&&(recoveryValidRev!==rateRevision||recoveryValidOrderVer!==recoveryOrderVersion)
   if(!doWork&&!doRecovery)return
   updateRatesSlow(doWork,doRecovery,recoveryOrderVersion)
  }
  const updateRatesSlow=(doWork:boolean,doRecovery:boolean,recoveryOrderVersion:number)=>{
   ensureThresholdMasks(true)
   let hasBoundaryHit=false
   const tmLen=thresholdMaskIds.length
   const sm=state.morale
   if(tmLen>0){
    for(let i=0;i<tmLen;i++){
     const m=sm[thresholdMaskIds[i]!]
     if(m===undefined)continue
     const mask=thresholdMaskVals[i]!
     if(atRateBoundary(mask,m)){hasBoundaryHit=true;break}
    }
   }
   if(hasBoundaryHit){doWork=true;doRecovery=true}
   const base=ensureBaseConfig()
   const zeroSnap=getZeroMoraleSnapshot(sm)
   const zeroMoraleOperatorIds=zeroSnap.ids
   const zeroMoraleKey=zeroSnap.key
   const lingDuskCodePre=((sm.char_2023_ling??24)>12?1:0)|((sm.char_2015_dusk??24)>12?2:0)
   let c:AppConfig
   if(hasBoundaryHit){
    c={...base,operatorMorale:{...sm},zeroMoraleOperatorIds}
   }else if(cachedUpdateConfig!==undefined&&cachedUpdateConfigBase===base&&cachedUpdateConfigMorale===sm&&cachedUpdateConfigZeroIds===zeroMoraleOperatorIds){
    c=cachedUpdateConfig
   }else{
    c={...base,operatorMorale:sm,zeroMoraleOperatorIds}
    cachedUpdateConfig=c;cachedUpdateConfigBase=base;cachedUpdateConfigMorale=sm;cachedUpdateConfigZeroIds=zeroMoraleOperatorIds
   }
   let atBoundary=false
   // A dorm read often precedes a work-rate request for the same physical
   // state. Certify the old work result while all its dependencies are here.
   // Never compute a new work result (or emit its diagnostics) speculatively.
   if(doWork||(!orderClockFactory&&state.config.mowerSourcePlan&&workValidRev!==rateRevision&&
      occMapRevision===cachedWorkRateOccMapRev&&scheduleCacheRevision===cachedWorkRateSchedRev&&!cachedGladiiaInControl)){
    const gladiiaMask=hasBoundaryHit?-1:getGladiiaDormAbyssalState(base,sm)
    const gladiiaDormKey=cachedGladiiaInControl?cachedDormAbyssalKey:''
    const dormWorkCount=cachedWorkNeedsDormCount?base.dormitoryOccupantCount:0
    if(
     !hasBoundaryHit&&
     !lastWorkWasBoundary&&
     occMapRevision===cachedWorkRateOccMapRev&&
     productRevision===cachedWorkRateProdRev&&
     scheduleCacheRevision===cachedWorkRateSchedRev&&
     dormWorkCount===cachedWorkDormCount&&
     zeroMoraleKey===cachedWorkZeroKey&&
     lingDuskCodePre===cachedWorkLingDusk&&
     gladiiaMask===cachedWorkGladiiaMask&&
     gladiiaDormKey===cachedWorkGladiiaDormKey
    ){
     workValidRev=rateRevision
    }else if(doWork){
     const workOccupants=getWorkOccupants()
     // A physical Current occupant is absent from getWorkOccupants(), but still
     // changes station headcount and same-room effects.
     const workKey=!orderClockFactory&&state.config.mowerSourcePlan&&!hasBoundaryHit&&!hasNonDormBed&&!cachedGladiiaInControl&&zeroMoraleOperatorIds.length===0
      &&!unassignedWorkSlots.some(slot=>state.occupants[slot])
       ? lineupKey(workOccupants,lingDuskCodePre)
      : undefined
      const lastWork=workKey===undefined?undefined:workHistory.get(workKey)
      let work=lastWork&&lastWork.scheduleCacheRevision===scheduleCacheRevision&&lastWork.productRevision===productRevision&&
       lastWork.lingDuskCodePre===lingDuskCodePre&&lastWork.dormWorkCount===dormWorkCount&&sameLineup(lastWork.ids,workOccupants)
       ?lastWork.work:undefined
     if(work===undefined){
      const snapshot=currentMoraleRates(c,{includeDetails:false})
      for(const message of snapshot.unquantified)diagnostic('UNQUANTIFIED_WORK_RATE',message)
      work=snapshot.rates
      if(workKey!==undefined){
       if(workHistory.size>=192)workHistory.clear()
        workHistory.set(workKey,{ids:workOccupants,scheduleCacheRevision,productRevision,lingDuskCodePre,dormWorkCount,work})
      }
     }
     if(hasBoundaryHit){
      let restingIds:Set<string>|undefined
      // Strict mood thresholds use the directional limit in an evaluation copy, never alter physical mood.
      for(let ti=0;ti<tmLen;ti++){
       const id=thresholdMaskIds[ti]!,mask=thresholdMaskVals[ti]!
       const m=c.operatorMorale[id]
       if(m===undefined)continue
       if(atRateBoundary(mask,m)){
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
     workDataGen++
     cachedWorkRateOccMapRev=occMapRevision
     cachedWorkRateProdRev=productRevision
     cachedWorkRateSchedRev=scheduleCacheRevision
     cachedWorkDormCount=dormWorkCount
     cachedWorkZeroKey=zeroMoraleKey
     cachedWorkLingDusk=lingDuskCodePre
     cachedWorkGladiiaMask=gladiiaMask
     cachedWorkGladiiaDormKey=gladiiaDormKey
     lastWorkWasBoundary=hasBoundaryHit
     workValidRev=rateRevision
    }
   }
   if(doRecovery)updateRecoveryRates(c,atBoundary,lingDuskCodePre,zeroMoraleKey,zeroMoraleOperatorIds,recoveryOrderVersion)
  }
  // A work boundary can nudge the evaluation copy in the direction of travel.
  // Recovery consumes that same copy, while physical morale stays untouched.
  const updateRecoveryRates=(
   c:AppConfig,atBoundary:boolean,lingDuskCodePre:number,zeroMoraleKey:string,
   zeroMoraleOperatorIds:string[],recoveryOrderVersion:number,
  )=>{
   const dorms=cachedDormRooms
   if(!privateInputs)dormIndex.sync(c.facilityOperatorIds.dormitories,dorms.length)
   const lingDuskCode=atBoundary?(((c.operatorMorale.char_2023_ling??24)>12?1:0)|((c.operatorMorale.char_2015_dusk??24)>12?2:0)):lingDuskCodePre
   const controlIds=c.controlOperatorIds
   if(controlIds!==cachedControlDormSourceRef){
    cachedControlDormSourceRef=controlIds
    let cdIds:string[]=EMPTY_STRING_ARRAY
    for(let i=0;i<controlIds.length;i++){
     const id=controlIds[i]!,op=operatorFor(c,id)
     if(op!==undefined&&(getOpFlags(op)&OP_FLAG_CONTROL_DORM)!==0){
      if(cdIds===EMPTY_STRING_ARRAY)cdIds=[id]
      else cdIds.push(id)
     }
    }
    cachedControlDormIds=cdIds
   }
   let centralDormKey=''
   for(let i=0;i<cachedControlDormIds.length;i++){
    const id=cachedControlDormIds[i]!
    if((c.operatorMorale[id]??24)>0&&(zeroMoraleOperatorIds.length===0||!zeroMoraleOperatorIds.includes(id))){
     if(centralDormKey)centralDormKey+=','
     centralDormKey+=id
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
   let cachedPowerCount=-1,cachedWanderingCount=-1,cachedSuiCount=-1,cachedResonanceEff=-1,cachedResonanceTier=-1
   let confirmedTargets:ReturnType<typeof mowerConfirmedRecoveryTargets>|undefined
   let confirmedTargetsComputed=false
   const getConfirmedTargets=()=>{
    if(!confirmedTargetsComputed){
     confirmedTargetsComputed=true
     const src=state.mowerSource?.data
     if(!src){
      confirmedTargets=undefined
     }else if(src===cachedConfirmedSource&&occupancyRevision===cachedConfirmedOccRev&&recoveryOrderVersion===cachedConfirmedOrderVer){
      confirmedTargets=cachedConfirmedTargetsMap
     }else{
      confirmedTargets=mowerConfirmedRecoveryTargets(src)
      cachedConfirmedSource=src;cachedConfirmedOccRev=occupancyRevision;cachedConfirmedOrderVer=recoveryOrderVersion
      cachedConfirmedTargetsMap=confirmedTargets
     }
    }
    return confirmedTargets
   }
   // Sticky targets only need pruning when a provider can have left a room.
   // A provider moving between rooms must be looked up in the final lineup.
   let checkDepartures=!privateInputs||lastRecoveryDormCount!==dorms.length
   const source=state.mowerSource?.data,mowerOps=source?.operators
   // Both room and slot setters (including a round trip) notify the roster.
   // A missing or not-yet-attached resident cannot certify the next read.
   const observedEpoch=source?.posMutationEpoch??-1,constructEpoch=mowerOperatorConstructEpoch
   let trackPositions=privateInputs&&source?._isPrivateRoster()===true
   const reusePositions=trackPositions&&source===positionSource&&observedEpoch===positionEpoch&&
    constructEpoch===positionConstructEpoch&&lastRecoveryDormCount===dorms.length
   let allDormsHit=true
   staleRecoveryIds.length=0
   touchedDorms.length=0
   for(let index=0;index<dorms.length;index++){
    const room=dorms[index]!
    const lineup=dormIndex.rooms[index]!
    const {ids,providers,tiredMask,globalMask,roles}=lineup
    const hasSingle=providers.length>0
    const dormLevel=c.facilities.dormitories[index]??0
    const dormAtmo=cachedDormAtmospheres[index]
    let entry=dormRecoveryCache[index]
    const idsMatch=entry!==undefined&&entry.roomId===room.roomId&&entry.dormLevel===dormLevel&&entry.dormAtmo===dormAtmo&&
     (entry.lineup===lineup||sameLineup(entry.lineup.ids,ids))
    if(!idsMatch){
     if(entry&&!checkDepartures&&entry.lineup.providers.length&&!sameLineup(entry.lineup.providers,providers))checkDepartures=true
     const n=ids.length
     if(entry===undefined){
      entry={roomId:room.roomId,dormLevel,dormAtmo,lineup,hasMop:undefined,mopRoom:undefined,mopIndex:undefined,mopVer:undefined,valid:false,scheduleRev:-1,dormMoodMask:-1,dormMoodMoraleWriteRev:-1,centralDormKey:'',orderVer:-1,powerCount:-1,wanderingCount:-1,suiCount:-1,resonanceTier:-1,confirmedSig:'',resolvedSig:undefined,rateIds:[],rateVals:[]}
      dormRecoveryCache[index]=entry
     }else{
      entry.roomId=room.roomId;entry.dormLevel=dormLevel;entry.dormAtmo=dormAtmo;entry.lineup=lineup
      entry.valid=false;entry.scheduleRev=-1;entry.dormMoodMask=-1;entry.dormMoodMoraleWriteRev=-1;entry.orderVer=-1
      entry.confirmedSig='';entry.resolvedSig=undefined
     }
     if(hasSingle&&(!entry.hasMop||entry.hasMop.length<n)){
      entry.hasMop=new Uint8Array(Math.max(5,n))
      entry.mopRoom=new Array<string>(Math.max(5,n))
      entry.mopIndex=new Array<number>(Math.max(5,n))
      entry.mopVer=new Array<number>(Math.max(5,n))
     }
    }
    const e=entry!
    let positionsMatch=idsMatch
    if(hasSingle&&(!idsMatch||!reusePositions)){
     const hasMop=e.hasMop!,mopRoom=e.mopRoom!,mopIndex=e.mopIndex!,mopVer=e.mopVer!
     for(let j=0;j<ids.length;j++){
      const mop=mowerOps?.[ids[j]!]
      if(trackPositions&&mop?.[OPERATOR_OWNER]!==source)trackPositions=false
      if(mop!==undefined){
       if(hasMop[j]===1&&mopRoom[j]===mop.currentRoom&&mopIndex[j]===mop.currentIndex&&mopVer[j]===mop.dormPositionVersion)continue
       hasMop[j]=1;mopRoom[j]=mop.currentRoom;mopIndex[j]=mop.currentIndex;mopVer[j]=mop.dormPositionVersion
      }else{
       if(hasMop[j]===0)continue
       hasMop[j]=0;mopRoom[j]='';mopIndex[j]=j;mopVer[j]=0
      }
      positionsMatch=false
     }
    }
    let dormMoodMask:number
    if(!atBoundary&&e.valid&&e.dormMoodMoraleWriteRev===moraleWriteRevision){
     dormMoodMask=e.dormMoodMask
    }else{
     dormMoodMask=0
     for(let j=0;j<ids.length;j++){
      const m=c.operatorMorale[ids[j]!]??24
      let bits=m<24-EPS?1:0
      if((tiredMask&MASK_18)!==0&&m<=18)bits|=2
      if((tiredMask&MASK_20)!==0&&m<=20)bits|=4
      dormMoodMask|=bits<<(j*3)
     }
    }
    let pCount=-1,wCount=-1,sCount=-1,rTier=-1
    if(globalMask!==0){
     const gm=globalMask
     if((gm&GLOBAL_POWER)!==0){
      if(cachedPowerCount===-1){
       if(!atBoundary&&cachedGlobalPowerOccRev===occupancyRevision&&cachedGlobalPowerZeroKey===zeroMoraleKey){
        cachedPowerCount=cachedGlobalPowerVal
       }else{
        cachedPowerCount=sharedGlobal!==undefined?sharedGlobal.effectivePowerStations.count:computeEffectivePowerCount(c,zeroMoraleOperatorIds)
        if(!atBoundary){cachedGlobalPowerOccRev=occupancyRevision;cachedGlobalPowerZeroKey=zeroMoraleKey;cachedGlobalPowerVal=cachedPowerCount}
       }
      }
      pCount=cachedPowerCount
     }
     if((gm&GLOBAL_PROFESSION)!==0){
      if(cachedWanderingCount===-1){
       if(cachedGlobalWanderingOccRev===occupancyRevision)cachedWanderingCount=cachedGlobalWanderingVal
       else{cachedWanderingCount=countPresentFlagCapped4(c,OP_FLAG_WANDERING);cachedGlobalWanderingOccRev=occupancyRevision;cachedGlobalWanderingVal=cachedWanderingCount}
      }
      wCount=cachedWanderingCount
     }
     if((gm&GLOBAL_GROUP)!==0){
      if(cachedSuiCount===-1){
       if(cachedGlobalSuiOccRev===occupancyRevision)cachedSuiCount=cachedGlobalSuiVal
       else{cachedSuiCount=countPresentFlagCapped4(c,OP_FLAG_SUI);cachedGlobalSuiOccRev=occupancyRevision;cachedGlobalSuiVal=cachedSuiCount}
      }
      sCount=cachedSuiCount
     }
     if((gm&GLOBAL_BD)!==0){
      if(cachedResonanceTier===-1){
       if(!atBoundary&&cachedGlobalResOccRev===occupancyRevision&&cachedGlobalResZeroKey===zeroMoraleKey&&cachedGlobalResLingDusk===lingDuskCode){
        cachedResonanceEff=cachedGlobalResVal
       }else{
        cachedResonanceEff=sharedGlobal!==undefined?sharedGlobal.silentResonance.effective:computeSilentResonanceEffective(c,zeroMoraleOperatorIds)
        if(!atBoundary){cachedGlobalResOccRev=occupancyRevision;cachedGlobalResZeroKey=zeroMoraleKey;cachedGlobalResLingDusk=lingDuskCode;cachedGlobalResVal=cachedResonanceEff}
       }
       cachedResonanceTier=Math.floor(cachedResonanceEff/5)
      }
      rTier=cachedResonanceTier
     }
    }
    const effOrderVer=hasSingle?recoveryOrderVersion:0
    const sameFactors=
     e.valid&&
     e.scheduleRev===scheduleCacheRevision&&
     e.dormMoodMask===dormMoodMask&&
     e.centralDormKey===centralDormKey&&
     e.powerCount===pCount&&
     e.wanderingCount===wCount&&
     e.suiCount===sCount&&
     e.resonanceTier===rTier
    if(sameFactors&&positionsMatch){
     if(e.orderVer===effOrderVer){
      if(!atBoundary)e.dormMoodMoraleWriteRev=moraleWriteRevision
      continue
     }
     if(hasSingle){
      const ctRoom=getConfirmedTargets()?.get(room.roomId)
      let curSig=''
      if(providers.length===1){
       curSig=ctRoom?.get(providers[0]!)??''
      }else{
       for(let j=0;j<providers.length;j++){if(j>0)curSig+='|';curSig+=ctRoom?.get(providers[j]!)??''}
      }
      if(curSig===e.confirmedSig){
       e.orderVer=effOrderVer
       if(!atBoundary)e.dormMoodMoraleWriteRev=moraleWriteRevision
       continue
      }
     }
    }
    // Canonical rooms use three bits per provider: 0 absent, 1..5 a physical
    // target, 6 an explicitly suppressed bonus. Resolve every target now.
    // Only a formula miss needs the provider-to-ID maps.
    const compactTargets=roles!==undefined&&!atBoundary&&!!state.config.mowerSourcePlan
    let targetSlots=0
    let targets:Map<string,string>|undefined
    let suppressedSingleProviders:Set<string>|undefined
    let newConfirmedSig=''
    if(hasSingle){
     if(!compactTargets){
      singleTargetsScratch.clear()
      suppressedSingleScratch.clear()
      targets=singleTargetsScratch
      suppressedSingleProviders=suppressedSingleScratch
     }
     const ctRoom=getConfirmedTargets()?.get(room.roomId)
     const opMorale=c.operatorMorale
     for(let j=0;j<providers.length;j++){
      const id=providers[j]!
      const candLen=fillSingleRecoveryCandidates(lineup,id,dormMoodMask,opMorale,singleCandIdsScratch)
      const confirmed=ctRoom?.get(id)
      if(j>0)newConfirmedSig+='|'
      if(confirmed)newConfirmedSig+=confirmed
      const requested=options.recoveryTargetByProvider?.[id]
      if(requested!==undefined){
       automaticRecoveryTargets.delete(id)
       const valid=singleCandIdsScratch.includes(requested)
       if(compactTargets)targetSlots=targetSlots*8+(valid?ids.indexOf(requested)+1:6)
       else if(valid)targets!.set(id,requested)
       else suppressedSingleProviders!.add(id)
       continue
      }
      let target=confirmed&&singleCandIdsScratch.includes(confirmed)?confirmed:undefined
      if(target)automaticRecoveryTargets.delete(id)
      else{
       const previous=automaticRecoveryTargets.get(id)
       const pMop=mowerOps?.[id]
       const pRoom=pMop?pMop.currentRoom:room.roomId
       const pIdx=pMop?pMop.currentIndex:ids.indexOf(id)
       const pVer=pMop?pMop.dormPositionVersion:0
       if(previous&&previous.room===room.roomId&&singleCandIdsScratch.includes(previous.target)&&previous.pRoom===pRoom&&previous.pIdx===pIdx&&previous.pVer===pVer){
        const tMop=mowerOps?.[previous.target]
        const tRoom=tMop?tMop.currentRoom:room.roomId
        const tIdx=tMop?tMop.currentIndex:ids.indexOf(previous.target)
        const tVer=tMop?tMop.dormPositionVersion:0
        if(previous.tRoom===tRoom&&previous.tIdx===tIdx&&previous.tVer===tVer)target=previous.target
       }
       if(target===undefined){
        if(candLen===1){
         target=singleCandIdsScratch[0]!
        }else if(candLen>1){
         let bestId=singleCandIdsScratch[0]!
         let bestMood=opMorale[bestId]??24
         for(let k=1;k<candLen;k++){
          const cid=singleCandIdsScratch[k]!
          const cm=opMorale[cid]??24
          if(cm<bestMood){bestMood=cm;bestId=cid}
         }
         target=bestId
        }
        if(target){
         const tMop=mowerOps?.[target]
         const tRoom=tMop?tMop.currentRoom:room.roomId
         const tIdx=tMop?tMop.currentIndex:ids.indexOf(target)
         const tVer=tMop?tMop.dormPositionVersion:0
         if(previous){
          previous.room=room.roomId;previous.target=target;previous.pRoom=pRoom;previous.pIdx=pIdx;previous.pVer=pVer;previous.tRoom=tRoom;previous.tIdx=tIdx;previous.tVer=tVer
         }else{
          automaticRecoveryTargets.set(id,{room:room.roomId,target,pRoom,pIdx,pVer,tRoom,tIdx,tVer})
         }
        }else automaticRecoveryTargets.delete(id)
       }
      }
      if(compactTargets)targetSlots=targetSlots*8+(target?ids.indexOf(target)+1:0)
      else if(target)targets!.set(id,target)
     }
    }
    // Resolve requested, confirmed and sticky automatic targets first. Position
    // changes can invalidate any one of them even with the same physical IDs.
    let resolvedSig:string|number|undefined
    if(!orderClockFactory&&state.config.mowerSourcePlan&&!atBoundary&&ids.length<=5){
     if(compactTargets)resolvedSig=targetSlots
     else{
      resolvedSig=''
      for(let j=0;j<providers.length;j++){
       const id=providers[j]!
       if(j>0)resolvedSig+='|'
       resolvedSig+=suppressedSingleProviders!.has(id)?'-':targets!.get(id)??''
      }
     }
     if(sameFactors&&e.resolvedSig===resolvedSig){
      e.orderVer=effOrderVer;e.confirmedSig=newConfirmedSig;e.dormMoodMoraleWriteRev=moraleWriteRevision
      continue
     }
    }
    e.resolvedSig=resolvedSig
     const recoveryKey=resolvedSig===undefined||!roles?undefined:lineupKey(roles,(dormMoodMask*32768+targetSlots)*4+index)
     const lastDorm=recoveryKey===undefined?undefined:dormHistory.get(recoveryKey)
     const slotRates=lastDorm&&roles&&lastDorm.scheduleCacheRevision===scheduleCacheRevision&&lastDorm.index===index&&
      lastDorm.dormMoodMask===dormMoodMask&&lastDorm.centralDormKey===centralDormKey&&lastDorm.pCount===pCount&&
      lastDorm.wCount===wCount&&lastDorm.sCount===sCount&&lastDorm.rTier===rTier&&lastDorm.targetSlots===targetSlots&&
      sameLineup(lastDorm.ids,roles)?lastDorm.values:undefined
    const rIds=e.rateIds,rVals=e.rateVals
    const prevValid=e.valid&&(positionsMatch||resolvedSig!==undefined),prevLen=rIds.length
    touchedDorms.push(index)
    for(let k=0;k<prevLen;k++)staleRecoveryIds.push(rIds[k]!)
     let ratesChanged=!prevValid
     if(slotRates){
      for(let k=0;k<ids.length;k++){
       if(!ratesChanged&&(rIds[k]!==ids[k]||rVals[k]!==slotRates[k]))ratesChanged=true
       rIds[k]=ids[k]!;rVals[k]=slotRates[k]!
      }
      rIds.length=rVals.length=ids.length
     }else{
      let preparedGlobal:ReturnType<typeof buildRiicGlobalContext>|undefined
      if(globalMask!==0){
       if((globalMask&(GLOBAL_PROFESSION|GLOBAL_GROUP))!==0&&(STUB_WANDERING_OP===undefined||STUB_SUI_OP===undefined)){
        preparedGlobal=getSharedGlobal()
       }else{
        (dormStubGlobal.effectivePowerStations as {count:number}).count=pCount>=0?pCount:0
        ;(dormStubGlobal.silentResonance as {effective:number}).effective=cachedResonanceEff>=0?cachedResonanceEff:0
        dormStubPresentOps.length=0
        if((globalMask&GLOBAL_PROFESSION)!==0){for(let k=0;k<wCount;k++)dormStubPresentOps.push(STUB_WANDERING_OP!)}
        if((globalMask&GLOBAL_GROUP)!==0){for(let k=0;k<sCount;k++)dormStubPresentOps.push(STUB_SUI_OP!)}
        preparedGlobal=dormStubGlobal
       }
      }
      if(compactTargets&&hasSingle){
       singleTargetsScratch.clear()
       suppressedSingleScratch.clear()
       targets=singleTargetsScratch
       suppressedSingleProviders=suppressedSingleScratch
       for(let j=0;j<providers.length;j++){
        const code=(targetSlots>>>(3*(providers.length-1-j)))&7
        if(code===6)suppressedSingleProviders.add(providers[j]!)
        else if(code)targets.set(providers[j]!,ids[code-1]!)
       }
      }
      const recovery=evaluateDormitoryRecovery(c,index,EMPTY_MORALE_MAP,dormAtmo!,targets,false,suppressedSingleProviders,false,preparedGlobal)
      let rIdx=0
      for(const [id,rate] of recovery.rates){
       if(!ratesChanged&&(rIds[rIdx]!==id||rVals[rIdx]!==rate))ratesChanged=true
       rIds[rIdx]=id;rVals[rIdx]=rate
       rIdx++
      }
      rIds.length=rVals.length=rIdx
      if(recoveryKey!==undefined&&roles&&recovery.unquantified.length===0&&sameLineup(rIds,ids)){
       if(dormHistory.size>=512)dormHistory.clear()
       dormHistory.set(recoveryKey,{ids:roles,scheduleCacheRevision,index,dormMoodMask,centralDormKey,pCount,wCount,sCount,rTier,targetSlots,values:rVals.slice()})
      }
      for(const message of recovery.unquantified)diagnostic('UNQUANTIFIED_RECOVERY',`${room.roomId}: ${message}`)
    }
     if(rIds.length!==prevLen)ratesChanged=true
    e.valid=true;e.scheduleRev=scheduleCacheRevision;e.dormMoodMask=dormMoodMask;e.dormMoodMoraleWriteRev=atBoundary?-1:moraleWriteRevision;e.centralDormKey=centralDormKey;e.orderVer=effOrderVer;e.confirmedSig=newConfirmedSig;e.powerCount=pCount;e.wanderingCount=wCount;e.suiCount=sCount;e.resonanceTier=rTier
    if(ratesChanged){
     allDormsHit=false
     dormCacheGeneration++
    }
   }
   if(!allDormsHit||lastRecoveryDormGen!==dormCacheGeneration||lastRecoveryDormCount!==dorms.length){
    cachedRecovery=dormRateTable.refresh(dormRecoveryCache,dorms.length,touchedDorms,staleRecoveryIds)
    lastRecoveryDormGen=dormCacheGeneration
    lastRecoveryDormCount=dorms.length
    recoveryDataGen++
   }
   if(checkDepartures&&automaticRecoveryTargets.size>0){
    presentProvidersScratch.clear()
    for(let i=0;i<dorms.length;i++){
     const providers=dormIndex.rooms[i]!.providers
     for(let j=0;j<providers.length;j++)presentProvidersScratch.add(providers[j]!)
    }
    for(const provider of automaticRecoveryTargets.keys())if(!presentProvidersScratch.has(provider))automaticRecoveryTargets.delete(provider)
   }
   positionSource=trackPositions?source:undefined
   positionEpoch=observedEpoch
   positionConstructEpoch=constructEpoch
   recoveryValidRev=rateRevision
   recoveryValidOrderVer=recoveryOrderVersion
  }
  const rates:RuntimeRates={
   workRate:id=>{
    if(steadyStateSynced&&!inSettle&&workValidRev===rateRevision&&currentProducts()===lastActualProducts)return cachedWork[id]??0
    updateRates(true,false);return cachedWork[id]??0
   },
   recoveryRate:id=>{
    if(steadyStateSynced&&!inSettle&&recoveryValidRev===rateRevision&&recoveryValidOrderVer===(state.mowerSource?.data.recoveryOrderVersion??0)&&currentProducts()===lastActualProducts)return cachedRecovery[id]??0
    updateRates(false,true);return cachedRecovery[id]??0
   },
   snapshotRates:()=>{updateRates(true,true);return {work:cachedWork,recovery:cachedRecovery}},
   thresholds:fastScreening?(id=>{ensureThresholdMasks(true);return MASKED_RATE_THRESHOLDS[operatorThresholdMask.get(id)??0] as number[]}):(()=>RATE_THRESHOLDS),
  }
  let fcOccRef:Record<string,string>|undefined,fcBedRef:Record<string,string>|undefined,fcProdRef:Readonly<Record<string,string>>|undefined,fcSchedRev=-1
  let fcBaseConfig:AppConfig|undefined,fcRecovery:Record<string,number>|undefined,fcWorkPos:RuntimePosition[]|undefined
  let fcGladiiaInControl=false,fcDormAbyssalIds:string[]=EMPTY_STRING_ARRAY
  let fcLastZeroKey='',fcLastLingDusk=-1,fcLastGladiiaMask=-1,fcLastResult:{work:Readonly<Record<string,number>>;recovery:Readonly<Record<string,number>>}|undefined
  rates.forecastRates=projected=>{
   const actualProducts=currentProducts()
   const sameStaffing=fcBaseConfig!==undefined&&projected.occupants===fcOccRef&&projected.bedOccupants===fcBedRef&&actualProducts===fcProdRef&&scheduleCacheRevision===fcSchedRev
   if(!sameStaffing){
    ensureBaseTemplate()
    const tpl=baseTemplateConfig!,pOcc=projected.occupants,pBeds=projected.bedOccupants
    const readRoom=(roomIdx:number)=>{
     const keys=cachedRoomSlotKeys[roomIdx]!
     let count=0
     for(let j=0;j<keys.length;j++){const k=keys[j]!;if(pOcc[k]??pBeds[k])count++}
     if(count===0)return EMPTY_STRING_ARRAY
     const out=new Array<string>(count)
     let w=0
     for(let j=0;j<keys.length;j++){const k=keys[j]!,id=pOcc[k]??pBeds[k];if(id)out[w++]=id}
     return out
    }
    const outputRooms:AppConfig['rooms']=new Array(baseOutputSpecs.length)
    for(let i=0;i<baseOutputSpecs.length;i++){
     const spec=baseOutputSpecs[i]!,ids=readRoom(spec.schedIdx)
     const rawActual=actualProducts[spec.roomId],parsed=rawActual!==undefined?parseProduct(rawActual):undefined
     const product=parsed??spec.defaultProduct
     outputRooms[i]={...spec.templateRoom,operatorIds:ids,operatorCount:ids.length,product:product==='gold'||product==='exp'||product==='fragment'?product:spec.templateRoom.product,strategy:product==='orundum'?'orundum':'gold',powerStaffed:ids.length>0}
    }
    const dormIds:string[][]=new Array(baseDormIndices.length)
    let dormOccupantCount=0
    for(let i=0;i<baseDormIndices.length;i++){const ids=readRoom(baseDormIndices[i]!);dormIds[i]=ids;dormOccupantCount+=ids.length}
    let controlIds:string[]
    if(baseCentralIndices.length===1){
     controlIds=readRoom(baseCentralIndices[0]!)
    }else if(baseCentralIndices.length>1){
     controlIds=[]
     for(let i=0;i<baseCentralIndices.length;i++){const keys=cachedRoomSlotKeys[baseCentralIndices[i]!]!;for(let j=0;j<keys.length;j++){const k=keys[j]!,id=pOcc[k]??pBeds[k];if(id)controlIds.push(id)}}
    }else{
     controlIds=EMPTY_STRING_ARRAY
    }
    const receptionIds=baseMeetingIdx!==-1?readRoom(baseMeetingIdx):EMPTY_STRING_ARRAY
    const officeIds=baseContactIdx!==-1?readRoom(baseContactIdx):EMPTY_STRING_ARRAY
    const trainingIds=baseTrainIdx!==-1?readRoom(baseTrainIdx):EMPTY_STRING_ARRAY
    const workshopIds=baseFactoryIdx!==-1?readRoom(baseFactoryIdx):EMPTY_STRING_ARRAY
    const recycleIds=baseRecycleIdx!==-1?readRoom(baseRecycleIdx):EMPTY_STRING_ARRAY
    const effRes=hasExplicitTrainingOverride?tpl.efficiencyResources:{...tpl.efficiencyResources,trainingOperatorIds:trainingIds}
    fcBaseConfig={
     ...tpl,
     rooms:outputRooms,
     controlOperatorIds:controlIds,
     dormitoryOccupantCount:dormOccupantCount,
     facilityOperatorIds:{dormitories:dormIds,reception:receptionIds,office:officeIds,training:trainingIds,workshop:workshopIds,...(baseRecycleIdx!==-1?{recycle:recycleIds}:{})},
     efficiencyResources:effRes,
     operatorMorale:projected.morale,
     zeroMoraleOperatorIds:EMPTY_STRING_ARRAY,
    }
    fcGladiiaInControl=false
    for(let i=0;i<controlIds.length;i++){
     const id=controlIds[i]!
     if(id==='char_474_glady'||operatorFor(fcBaseConfig,id)?.name==='歌蕾蒂娅'){fcGladiiaInControl=true;break}
    }
    if(fcGladiiaInControl){
     const ids:string[]=[]
     for(let i=0;i<dormIds.length;i++){
      const d=dormIds[i]!
      for(let j=0;j<d.length;j++){
       const id=d[j]!,op=operatorFor(fcBaseConfig,id)
       if(op!==undefined&&(getOpFlags(op)&OP_FLAG_ABYSSAL)!==0&&!ids.includes(id))ids.push(id)
      }
     }
     fcDormAbyssalIds=ids.length>0?ids:EMPTY_STRING_ARRAY
    }else{
     fcDormAbyssalIds=EMPTY_STRING_ARRAY
    }
    const rec:Record<string,number>={}
    for(let i=0;i<dormIds.length;i++){
     const res=evaluateDormitoryRecovery(fcBaseConfig,i,EMPTY_MORALE_MAP,cachedDormAtmospheres[i],undefined,true,undefined,false)
     let hasOtherUnquantified=false
     for(let j=0;j<res.unquantified.length;j++){
      if(!res.unquantified[j]!.includes('未指定单体恢复目标')){hasOtherUnquantified=true;break}
     }
     if(hasOtherUnquantified)continue
     for(const [id,rate] of res.rates)rec[id]=rate
    }
    if(options.recoveryOverrides)Object.assign(rec,options.recoveryOverrides)
    fcRecovery=rec
    const wp:RuntimePosition[]=[]
    const pos=projected.config.positions
    for(let i=0;i<pos.length;i++){const p=pos[i]!;if(!p.dormitory)wp.push(p)}
    fcWorkPos=wp
    fcOccRef=pOcc;fcBedRef=pBeds;fcProdRef=actualProducts;fcSchedRev=scheduleCacheRevision
    fcLastResult=undefined
   }
   const pm=projected.morale,pOcc=projected.occupants,wp=fcWorkPos!
   let zeroIds:string[]=EMPTY_STRING_ARRAY
   for(let i=0;i<wp.length;i++){
    const id=pOcc[wp[i]!.id]
    if(id!==undefined&&(pm[id]??24)<=0){
     if(zeroIds===EMPTY_STRING_ARRAY)zeroIds=[id]
     else zeroIds.push(id)
    }
   }
   const zeroKey=zeroIds.length?zeroIds.join(','):''
   const lingDusk=((pm.char_2023_ling??24)>12?1:0)|((pm.char_2015_dusk??24)>12?2:0)
   let gladiiaMask=0
   if(fcGladiiaInControl){
    for(let i=0;i<fcDormAbyssalIds.length;i++){
     if((pm[fcDormAbyssalIds[i]!]??24)>=24-EPS)gladiiaMask|=1<<i
    }
   }
   if(fcLastResult!==undefined&&zeroKey===fcLastZeroKey&&lingDusk===fcLastLingDusk&&gladiiaMask===fcLastGladiiaMask){
    return fcLastResult
   }
   const cfg=fcBaseConfig!
   cfg.operatorMorale=pm
   cfg.zeroMoraleOperatorIds=zeroIds
   const snapshot=currentMoraleRates(cfg,{includeDetails:false})
   const work:Record<string,number>=snapshot.unquantified.length?{}:{...snapshot.rates}
   if(options.consumptionOverrides)Object.assign(work,options.consumptionOverrides)
   for(let i=0;i<wp.length;i++){
    const p=wp[i]!,id=pOcc[p.id]
    if(id!==undefined&&work[id]===undefined&&(p.roomId==='factory'||p.roomId==='train'||pm[id]===0))work[id]=0
   }
   const result={work,recovery:fcRecovery!}
   fcLastZeroKey=zeroKey;fcLastLingDusk=lingDusk;fcLastGladiiaMask=gladiiaMask;fcLastResult=result
   return result
  }
  let derivOccRev=-1,derivWorkGen=-1,derivRecGen=-1,derivKeysRev=-1,derivFiaId:string|undefined,derivHadUnsnapped=true
  let derivativeScratch:ReturnType<typeof createIndexedMoraleScratch>|undefined
  let movingExternalGen=-1
  let derivatives:Record<string,number>={}
  const derivativeRates=()=>{
   updateRates(true,true)
   const fiaId=state.config.fiammetta?.operatorId
   if(
    derivOccRev===occupancyRevision&&
    derivWorkGen===workDataGen&&
    derivRecGen===recoveryDataGen&&
    derivKeysRev===moraleKeysRevision&&
    derivFiaId===fiaId&&
    !hasUnsnappedMorale&&
    !derivHadUnsnapped
   ){
    return derivatives
   }
   if(steadyStateSynced&&!inSettle&&!orderClockFactory&&state.config.mowerSourcePlan&&!hasUnsnappedMorale){
    if(derivativeScratch?.keys!==cachedMoraleKeys)derivativeScratch=createIndexedMoraleScratch(cachedMoraleKeys,moraleKeyToIndex,lastMoraleVals)
    // A work generation changes whenever either the slot map or an input
    // to its rates changes. Bed transfers still have precedence on every fill.
    derivatives=derivativeScratch.fill(state,cachedWork,cachedRecovery,privateInputs?workDataGen:undefined)
    movingExternalGen=moraleExternalWriteGen
    // The lookup object is reused, but the ordered indices were just filled.
    cachedAdvanceIdx=derivativeScratch.advance
    cachedAdvanceDerivsRef=derivatives
    cachedAdvanceKeysRev=moraleKeysRevision
    cachedAdvanceIdxValid=true
    moraleBoundDerivs=undefined
   }else{
    movingExternalGen=-1
    derivatives=createActiveMoraleDerivatives(state,cachedWork,cachedRecovery,cachedMoraleKeys,!hasUnsnappedMorale)
   }
   derivOccRev=occupancyRevision
   derivWorkGen=workDataGen
   derivRecGen=recoveryDataGen
   derivKeysRev=moraleKeysRevision
   derivFiaId=fiaId
   derivHadUnsnapped=hasUnsnappedMorale
   return derivatives
  }
  let moraleBoundDerivs:Record<string,number>|undefined
  let moraleBoundOccRev=-1,moraleBoundExtGen=-1,moraleBoundMaskRev=-1
  let moraleBoundConfig:RuntimeState['config']|undefined
  let moraleBoundAbsTime=-Infinity
  let opMetaConfig:RuntimeState['config']|undefined,opMetaKeysRev=-1
  let opPrimaryPos:(RuntimePosition|undefined)[]=[]
  let opPrimaryUpper=new Float64Array(0)
  let opPrimaryShift=new Float64Array(0)
  let opPrimaryDynExhaust=new Uint8Array(0)
  let opIsFiaTarget=new Uint8Array(0)
  let moraleNextLen=0
  let moraleNextOpTarget=new Float64Array(0)
  let moraleTargetStart=new Float64Array(0),moraleTargetRate=new Float64Array(0)
  let moraleNextOpAbsEst=new Float64Array(64)
  const ensureOpMoraleMeta=()=>{
   if(opMetaConfig===state.config&&opMetaKeysRev===moraleKeysRevision)return
   opMetaConfig=state.config
   opMetaKeysRev=moraleKeysRevision
   const n=cachedMoraleKeys.length
   opPrimaryPos=new Array(n)
   opPrimaryUpper=new Float64Array(n)
   opPrimaryShift=new Float64Array(n)
   opPrimaryDynExhaust=new Uint8Array(n)
   opIsFiaTarget=new Uint8Array(n)
   moraleNextOpTarget=new Float64Array(n)
   moraleTargetStart=new Float64Array(n)
   moraleTargetRate=new Float64Array(n)
   opPrimaryUpper.fill(NaN)
   const policy=state.config.mowerPolicy
   const hasPolicy=Boolean(policy)
   const hasTaskBuffers=Boolean(policy?.taskBuffers)
   const positions=state.config.positions
   for(let i=0;i<positions.length;i++){
    const p=positions[i]!
    const idx=moraleKeyToIndex.get(p.primary)
    if(idx===undefined||opPrimaryPos[idx]!==undefined)continue
    opPrimaryPos[idx]=p
    const u=p.shiftOffThreshold!==undefined?(p.upperLimit??24):p.restToFull?24:(p.upperLimit??24)
    opPrimaryUpper[idx]=u
    if(p.exhaustRequired&&hasTaskBuffers){
     opPrimaryDynExhaust[idx]=1
     opPrimaryShift[idx]=p.lowerLimit??0
    }else{
     const l=p.shiftOffThreshold??(p.exhaustRequired?0:(p.lowerLimit??0))
     opPrimaryShift[idx]=hasPolicy&&!p.exhaustRequired?(l<u-2?l:u-2):l
    }
   }
   const fiaTargets=state.config.fiammetta?.orderedTargets
   if(fiaTargets){
    for(let i=0;i<fiaTargets.length;i++){
     const idx=moraleKeyToIndex.get(fiaTargets[i]!)
     if(idx!==undefined)opIsFiaTarget[idx]=1
    }
   }
  }
  const findNextOpTarget=(id:string,keyIdx:number,m:number,rate:number,fiaThreshold:number):number=>{
   const ths=fastScreening?MASKED_RATE_THRESHOLDS[lastMoraleMasks[keyIdx]??0]!:RATE_THRESHOLDS
   const u=opPrimaryUpper[keyIdx]!
   const stBase=opPrimaryShift[keyIdx]!
   const isDyn=opPrimaryDynExhaust[keyIdx]!
   const isFia=opIsFiaTarget[keyIdx]!
   if(rate<0){
    let best=-Infinity
    for(let j=ths.length-1;j>=0;j--){
     const th=ths[j]!
     if(m>th&&(th-m)/rate>EPS){best=th;break}
    }
    if(u===u){
     if(m>u&&u>best&&(u-m)/rate>EPS)best=u
     if(isDyn===1){
      if(stBase+2>best){
       const p=opPrimaryPos[keyIdx]!
       const wr=!p.dormitory&&state.occupants[p.id]===id?-rate:(cachedWork[p.primary]??0)
       const st=stBase+Math.min(2,.25+wr*.5)
       if(m>st&&st>best&&(st-m)/rate>EPS)best=st
      }
     }else if(m>stBase&&stBase>best&&(stBase-m)/rate>EPS){
      best=stBase
     }
    }
    if(isFia===1&&m>fiaThreshold&&fiaThreshold>best&&(fiaThreshold-m)/rate>EPS)best=fiaThreshold
    if(m>0&&0>best&&(0-m)/rate>EPS)best=0
    return best===-Infinity?NaN:best
   }else{
    let best=Infinity
    for(let j=0;j<ths.length;j++){
     const th=ths[j]!
     if(m<th&&(th-m)/rate>EPS){best=th;break}
    }
    if(u===u){
     if(isDyn===1){
      if(m<stBase+2){
       const p=opPrimaryPos[keyIdx]!
       const wr=cachedWork[p.primary]??0
       const st=stBase+Math.min(2,.25+wr*.5)
       if(m<st&&st<best&&(st-m)/rate>EPS)best=st
      }
     }else if(m<stBase&&stBase<best&&(stBase-m)/rate>EPS){
      best=stBase
     }
     if(m<u&&u<best&&(u-m)/rate>EPS)best=u
    }
    if(isFia===1&&m<fiaThreshold&&fiaThreshold<best&&(fiaThreshold-m)/rate>EPS)best=fiaThreshold
    if(m<24&&24<best&&(24-m)/rate>EPS)best=24
    return best===Infinity?NaN:best
   }
  }
  const hasNoMoraleCrossWithin=(cap:number,aIds:readonly string[],aRates:readonly number[],fiaThreshold:number):boolean=>{
   const sm=state.morale
   const useDense=steadyStateSynced&&!inSettle&&sm===trackedMorale
   const len=aIds.length
   for(let i=0;i<len;i++){
    const keyIdx=cachedAdvanceIdx[i]!
    const m=useDense?lastMoraleVals[keyIdx]!:sm[aIds[i]!]!
    const rate=aRates[i]!
    const u=opPrimaryUpper[keyIdx]!
    const stBase=opPrimaryShift[keyIdx]!
    const isDyn=opPrimaryDynExhaust[keyIdx]!
    const isFia=opIsFiaTarget[keyIdx]!
    if(rate<0){
     const lo=m+rate*cap-1e-6
     if(lo<=0)return false
     if(!fastScreening){
      if(Math.floor(lo*.25)!==Math.floor(m*.25)||(lo<=18&&m>18))return false
     }else{
      const mask=lastMoraleMasks[keyIdx]!
      if(mask!==0){
       const ths=MASKED_RATE_THRESHOLDS[mask]!
       for(let j=ths.length-1;j>=0;j--){const th=ths[j]!;if(th<m&&th>=lo)return false}
      }
     }
     if(u===u){
      if(u<m&&u>=lo)return false
      if(isDyn===1){if(stBase+2>=lo&&stBase<m)return false}
      else if(stBase<m&&stBase>=lo)return false
     }
     if(isFia===1&&fiaThreshold<m&&fiaThreshold>=lo)return false
    }else{
     const hi=m+rate*cap+1e-6
     if(hi>=24)return false
     if(!fastScreening){
      if(Math.floor(hi*.25)!==Math.floor(m*.25)||(m<18&&hi>=18))return false
     }else{
      const mask=lastMoraleMasks[keyIdx]!
      if(mask!==0){
       const ths=MASKED_RATE_THRESHOLDS[mask]!
       for(let j=0;j<ths.length;j++){const th=ths[j]!;if(th>m&&th<=hi)return false}
      }
     }
     if(u===u){
      if(u>m&&u<=hi)return false
      if(isDyn===1){if(m<stBase+2&&stBase<=hi)return false}
      else if(stBase>m&&stBase<=hi)return false
     }
     if(isFia===1&&fiaThreshold>m&&fiaThreshold<=hi)return false
    }
   }
   return true
  }
  const nextMoraleEventCapped=(cap:number,stepDerivs:Record<string,number>):number=>{
   if(thresholdMaskOccRev!==occupancyRevision)ensureThresholdMasks(true)
   const cacheValid=
    moraleBoundDerivs===stepDerivs&&
    moraleBoundOccRev===occupancyRevision&&
    moraleBoundConfig===state.config&&
    moraleBoundExtGen===moraleExternalWriteGen&&
    moraleBoundMaskRev===thresholdMaskOccRev
   const now=state.time
   if(cacheValid&&moraleBoundAbsTime-now>cap+1e-5){
    return cap
   }
   const active=activeMoraleRatesCache.get(stepDerivs)
   if(active!==undefined&&ensureAdvanceIdx(stepDerivs,active.ids)){
    ensureOpMoraleMeta()
    const aIds=active.ids,aRates=active.rates,len=aIds.length
    const fia=state.config.fiammetta
    const fiaThreshold=fia?(fia.threshold??21.6):0
    const sm=state.morale
    const useDense=steadyStateSynced&&!inSettle&&sm===trackedMorale
    if(cacheValid&&moraleNextLen===len){
     let bestDt=cap,newMinAbs=Infinity
     for(let i=0;i<len;i++){
      const est=moraleNextOpAbsEst[i]!
      if(est<=now+bestDt+1e-5){
       const keyIdx=cachedAdvanceIdx[i]!
       const id=aIds[i]!,m=useDense?lastMoraleVals[keyIdx]!:sm[id]!,rate=aRates[i]!
       let th=moraleNextOpTarget[keyIdx]!
       let t=th===th?(th-m)/rate:Infinity
       if(!(t>EPS)){
        th=findNextOpTarget(id,keyIdx,m,rate,fiaThreshold)
        moraleNextOpTarget[keyIdx]=th
        moraleTargetStart[keyIdx]=m
        t=th===th?(th-m)/rate:Infinity
       }
       const abs=now+t
       moraleNextOpAbsEst[i]=abs
       if(abs<newMinAbs)newMinAbs=abs
       if(t<bestDt)bestDt=t
      }else if(est<newMinAbs){
       newMinAbs=est
      }
     }
     moraleBoundAbsTime=newMinAbs
     return bestDt
    }
    if(cap<=0.005&&hasNoMoraleCrossWithin(cap,aIds,aRates,fiaThreshold)){
     return cap
    }
    if(moraleNextOpAbsEst.length<len)moraleNextOpAbsEst=new Float64Array(Math.max(len,moraleNextOpAbsEst.length*2))
    // A room move can reorder the active list without changing most operators'
    // next thresholds. Keep targets by morale key, never reuse a rounded time.
    // At the same rate, thresholds skipped within EPS stay behind us while
    // morale moves towards that target. Recheck dynamic or masked thresholds.
    const fixedThresholds=useDense&&!fastScreening&&!orderClockFactory
    let bestDt=cap,minAbs=Infinity
    for(let i=0;i<len;i++){
     const keyIdx=cachedAdvanceIdx[i]!
     const id=aIds[i]!,m=useDense?lastMoraleVals[keyIdx]!:sm[id]!,rate=aRates[i]!
     let th=moraleNextOpTarget[keyIdx]!
     let t=th===th?(th-m)/rate:Infinity
     if(!fixedThresholds||opPrimaryDynExhaust[keyIdx]||moraleTargetRate[keyIdx]!==rate||
        !(t>EPS)||(rate<0?m>moraleTargetStart[keyIdx]!:m<moraleTargetStart[keyIdx]!)){
      th=findNextOpTarget(id,keyIdx,m,rate,fiaThreshold)
      moraleNextOpTarget[keyIdx]=th
      moraleTargetStart[keyIdx]=m
      moraleTargetRate[keyIdx]=rate
      t=th===th?(th-m)/rate:Infinity
     }
     const abs=now+t
     moraleNextOpAbsEst[i]=abs
     if(abs<minAbs)minAbs=abs
     if(t<bestDt)bestDt=t
    }
    moraleNextLen=len
    moraleBoundDerivs=stepDerivs
    moraleBoundOccRev=occupancyRevision
    moraleBoundConfig=state.config
    moraleBoundExtGen=moraleExternalWriteGen
    moraleBoundMaskRev=thresholdMaskOccRev
    moraleBoundAbsTime=minAbs
    return bestDt
   }
   const rawDt=nextRosterMoraleEventHours(state,rates,Infinity,stepDerivs)
   moraleNextLen=-1
   moraleBoundDerivs=stepDerivs
   moraleBoundOccRev=occupancyRevision
   moraleBoundConfig=state.config
   moraleBoundExtGen=moraleExternalWriteGen
   moraleBoundMaskRev=thresholdMaskOccRev
   moraleBoundAbsTime=now+rawDt
   return rawDt<cap?rawDt:cap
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
  workValidRev=-1;recoveryValidRev=-1;cachedWorkRateOccMapRev=-1;derivOccRev=-1;occupancyRevision++;occMapRevision++;bedMapRevision++;steadyStateSynced=false;syncedConfigEpoch=-1;refreshGroups()
 }
 const phase=(timing:Parameters<NonNullable<typeof backups>['evaluate']>[0])=>{
  const previousConfig=state.config,changed=backups?.evaluate(timing)??false
  if(changed||state.config!==previousConfig)synchronizeBackupSchedule()
  return changed
 }
 // Only the built-in closed clock has exclusive access to the native queue.
 const closedClock=privateInputs&&state.config.mowerSourcePlan&&backups?.isNoopBackup?createClosedMowerClock(state,rates):undefined
 const nextNativeAction=closedClock?.nextActionHours??(()=>nextRosterActionHours(state,rates))
 let backupFailed=false
 const settleUnsafe=(canFastNoop:boolean):boolean=>{
  // Capture each planning pass: a deduplicated message alone cannot prove
  // whether an already recovered group blocked again later.
  const preDiags=state.diagnostics
  let hasBlockedPre=false
  for(let i=0;i<preDiags.length;i++){if(preDiags[i]!.code==='group-blocked'){hasBlockedPre=true;break}}
  if(hasBlockedPre)state.diagnostics=preDiags.filter(d=>d.code!=='group-blocked')
  const count=state.events.length
  const beforeOccEpoch=canFastNoop?physEpochs.occ:0
  const beforeBedEpoch=canFastNoop?physEpochs.bed:0
  const beforeMoraleEpoch=canFastNoop?physEpochs.morale:0
  const beforeConfigEpoch=canFastNoop?physEpochs.config:0
  const beforeConfig=state.config
  const beforeOccRef=state.occupants
  const beforeBedRef=state.bedOccupants
  const beforeMoraleRef=state.morale
  if(!state.config.mowerSourcePlan)phase('BEGINNING')
  // No active conditions or groups can change the plan in a closed simulation.
  const noHooks=!orderClockFactory&&state.config.mowerSourcePlan&&backups?.isNoopBackup&&(!state.mowerSource||state.mowerSource.data.backupGroup==='default')
  if(closedClock&&state.config.mowerSourcePlan)closedClock.settle(noHooks?undefined:phase)
  else settleRoster(state,rates,0,noHooks?undefined:phase)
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
  // A work-slot removal increments the occupancy epoch even on a same-pass
  // return. Check it and the events (including Fiammetta) before reusing sessions.
  const sameWork=canFastNoop&&
   beforeConfigEpoch>0&&
   syncedConfigEpoch===beforeConfigEpoch&&
   syncedOccEpoch===beforeOccEpoch&&
   beforeConfigEpoch===physEpochs.config&&
   beforeOccEpoch===physEpochs.occ&&
   beforeConfig===state.config&&
   noEvents&&
   beforeOccRef===state.occupants
  if(
   sameWork&&
   syncedBedEpoch===beforeBedEpoch&&
   syncedMoraleEpoch===beforeMoraleEpoch&&
   beforeBedEpoch===physEpochs.bed&&
   beforeMoraleEpoch===physEpochs.morale&&
   beforeBedRef===state.bedOccupants&&
   beforeMoraleRef===state.morale
  ){
   return true
  }
  // Bed or morale updates still need normal physical and facility settlement.
  if(!sameWork||!noHooks)refreshSessions(events)
  return false
 }
 const settle=():boolean=>{
  if(backupFailed)return true
  const canFastNoop=steadyStateSynced&&!orderClockFactory&&state.config.mowerSourcePlan!==undefined&&syncedConfigEpoch>0
  inSettle=true
  steadyStateSynced=false
  let noop=false
  try{noop=settleUnsafe(canFastNoop)}catch(error){backupFailed=true;syncedConfigEpoch=-1;diagnostic('BACKUP_EXECUTION_FAILED',error instanceof Error?error.message:String(error))}finally{if(!noop)syncTrackedReferences(true);inSettle=false;steadyStateSynced=!orderClockFactory}
  return noop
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
  startTime:number
 }
 interface AdditiveTemporalRoomPlan {
  baseResult:OperatorEfficiencyResult
  staticSkillBonus:number
  waaiFuStaticCopyable:number|undefined
  terms:readonly AdditiveTemporalTerm[]
  sessionRev:number
 }
 interface AdditiveTemporalAnalysis {
  terms:readonly AdditiveTemporalTerm[]
  stableSum:number
  hasWaaiFu:boolean
 }
 interface RoomEvalCacheEntry {
  result:OperatorEfficiencyResult
  additiveTemporal?:{staticSkillBonus:number;waaiFuStaticCopyable:number|undefined;analysis:AdditiveTemporalAnalysis}
 }
 interface RoomFastEvalSlot {
  roomRef:AppConfig['rooms'][number]
  activeBits:number
  ownKey:string
  depMask:number
  dormMode:number
  isTemporalRoom:boolean
  hasJaye:boolean
  controlKey:string
  scalarKey:string|number
  moodEffCode:number
  lastResult:OperatorEfficiencyResult|undefined
 }
 const prevRoomEvals=new Map<string,Map<string,RoomEvalCacheEntry>>()
 // Most history lookups combine the same long room and control rosters with
 // a changing resource value. Intern only the stable parts, once per run.
 // Original keys start with a room type or a number, never "~". Keep IDs
 // stable even at the bound by leaving additional parts in their full form.
 const rosterKeyIds=new Map<string,string>()
 const compactRosterKey=(key:string):string=>{
  const known=rosterKeyIds.get(key)
  if(known!==undefined)return known
  if(rosterKeyIds.size>=256)return key
  const token='~'+rosterKeyIds.size
  rosterKeyIds.set(key,token)
  return token
 }
 const rememberRoomEval=(history:Map<string,RoomEvalCacheEntry>,key:string,depMask:number,entry:RoomEvalCacheEntry)=>{
  // Perception can change on every bed movement. Retain the preceding
  // duty combinations as well as the current shift within a bounded history.
  const limit=(depMask&EVAL_DEP_PERCEPTION)!==0?128:32
  if(history.size>=limit&&!history.has(key))history.delete(history.keys().next().value!)
  history.set(key,entry)
 }
 // A roster, selected inventory and activity bits determine all static
 // dependencies. Changes to other sessions need not rebuild this binding.
 const bindRoom=(room:AppConfig['rooms'][number],c:AppConfig,activeBits:number):RoomFastEvalSlot=>{
  let key=`${room.type}|${room.level}|${room.product}|${room.strategy}|${room.skillBonus}`
  let depMask=0,dormMode=0,isTemporalRoom=false,hasJaye=false
  for(let j=0;j<room.operatorIds.length;j++){
   const id=room.operatorIds[j]!
   key+=(activeBits&(1<<j))!==0?`|${id}:1`:`|${id}:0`
   if(room.type==='trading'&&id==='char_272_strong')hasJaye=true
   const op=operatorFor(c,id)
   if(op!==undefined)depMask|=getOperatorEvalDepMask(op)
   if(hasActiveTemporalSkills&&temporalOperatorSet.has(id))isTemporalRoom=true
   if(id==='char_391_rosmon'||id==='char_4046_ebnhlz'||id==='char_455_nothin')dormMode=2
  }
  if((depMask&EVAL_DEP_DORM_OCC)!==0&&dormMode===0)dormMode=1
  return {roomRef:room,activeBits,ownKey:compactRosterKey(key),depMask,dormMode,isTemporalRoom,hasJaye,
   controlKey:'',scalarKey:'',moodEffCode:-1,lastResult:undefined}
 }
 let boundTemporalRoster:typeof temporalEntered|undefined
 const roomFastEvalSlots:RoomFastEvalSlot[]=[]
 const currentRoomAdditiveTemporal=new Map<string,AdditiveTemporalRoomPlan>()
 const reusableWorkHours=new Map<string,number>()
 const analyzeAdditiveTemporalRoom=(room:AppConfig['rooms'][number],c:AppConfig,active:Set<string>):AdditiveTemporalAnalysis|null=>{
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
     const sess=entered.get(id)
     terms.push({id,spec,startTime:sess!==undefined?sess.time:NaN})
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
   const term=terms[k]!,spec=term.spec,st=term.startTime
   if(st!==st){
    tempBonus+=spec.stableBonus
   }else{
    const elapsed=now-st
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
 const refreshSessionStarts=(terms:readonly AdditiveTemporalTerm[])=>{
  for(const term of terms)term.startTime=entered.get(term.id)?.time??NaN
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
    if(plan.sessionRev!==sessionRevision){
     refreshSessionStarts(plan.terms)
     plan.sessionRev=sessionRevision
    }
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
 const currentMoodEffCodeFast=():number=>{
  if(steadyStateSynced&&!inSettle&&state.morale===trackedMorale){
   const lingMood=lingIdx>=0?lastMoraleVals[lingIdx]!:24
   const duskMood=duskIdx>=0?lastMoraleVals[duskIdx]!:24
   if(totterIdx<0)return (lingMood>12?1:0)|(duskMood>12?2:0)
   const totterMood=lastMoraleVals[totterIdx]!
   return computeMoodEffCode(lingMood,duskMood,totterMood)
  }
  const sm=state.morale
  return computeMoodEffCode(sm.char_2023_ling??24,sm.char_2015_dusk??24,sm.char_4062_totter??24)
 }
 const isProductionStaticUnchanged=(staticKey:number,rooms:AppConfig['rooms']|undefined,recycleLevel:number):boolean=>{
  if(!steadyStateSynced||inSettle||orderClockFactory)return false
  refreshProductRevision()
  if(
   cachedZeroFrame===undefined||
   staticKey!==cachedStaticEvalKey||
   !isEvalOccupancyUnchanged()||
   moraleKeysRevision!==cachedActiveKeysRev||
   sessionRevision!==cachedZeroFrameSessionRev||
   cachedDesiredProducts!==cachedZeroFrameDesired||
   cachedZeroFrame.config.rooms!==rooms||
   (cachedZeroFrame.config.facilities.recycle??0)!==recycleLevel||
   !canReuseFrameAtCurrentRateRev()
  )return false
  return currentMoodEffCodeFast()===cachedMoodEffCode
 }
 const isEvalOccupancyUnchanged=():boolean=>{
  if(occupancyRevision===cachedEvalVersion||occupancyRevision===cachedEvalDormHitOccRev)return true
  if(!cachedEvalHasPresentDep&&occMapRevision===cachedEvalOccMapRev&&productRevision===cachedEvalProdRev&&scheduleCacheRevision===cachedEvalSchedRev){
   if(cachedEvalDormSigMode===0){
    if(noDormEnteredOverlap(ensureBaseConfig())){
     cachedEvalDormHitOccRev=occupancyRevision
     return true
    }
   }else if(cachedEvalDormSigMode>0&&cachedEvalDormGlobalSig>=0){
    const sig=computeDormGlobalSig(ensureBaseConfig(),cachedEvalDormSigMode===2)
    if(sig===cachedEvalDormGlobalSig){
     cachedEvalDormHitOccRev=occupancyRevision
     return true
    }
   }
  }
  return false
 }
 let scratchMidEvalBase:ProductionFrame['evaluations']|undefined
 let scratchMidEvaluations:ProductionFrame['evaluations']|undefined
 const scratchMidRoomEvals=new Map<string,OperatorEfficiencyResult>()
 let scratchMidFrame:ProductionFrame|undefined
 let currentTemporalAllAdditiveNonPower=false
 const frameAt=(offset:number,preparedDerivatives?:Record<string,number>,allowScratchMid=false):ProductionFrame=>{
  if(steadyStateSynced&&!inSettle){
   if(currentProducts()!==lastActualProducts)refreshProductRevision()
  }else{
   syncTrackedReferences()
   if(currentProducts()!==lastActualProducts)refreshProductRevision()
  }
  if(offset===0&&cachedZeroFrame!==undefined){
   if(
    cachedZeroFrameTime===state.time&&
    cachedZeroFrameOccRev===occupancyRevision&&
    cachedZeroFrameMoraleRev===moraleWriteRevision&&
    cachedZeroFrameSessionRev===sessionRevision&&
    cachedZeroFrameDesired===cachedDesiredProducts
   )return cachedZeroFrame
   if(
    !orderClockFactory&&
    moraleKeysRevision===cachedActiveKeysRev&&
    sessionRevision===cachedZeroFrameSessionRev&&
    cachedDesiredProducts===cachedZeroFrameDesired&&
    (occupancyRevision===cachedEvalVersion||occupancyRevision===cachedEvalDormHitOccRev||isEvalOccupancyUnchanged())&&
    (rateRevision===cachedFrameRateRev&&cachedZeroFrame.staticEvaluationKey===cachedStaticEvalKey||canReuseFrameAtCurrentRateRev())&&
    currentMoodEffCodeFast()===cachedMoodEffCode
   ){
    const now=state.time
    if(!hasActiveTemporalSkills||(now>=maxTemporalCapTime&&cachedTemporalEvalTime>=maxTemporalCapTime)){
     cachedZeroFrame.time=now
     cachedZeroFrameTime=now;cachedZeroFrameOccRev=occupancyRevision;cachedZeroFrameMoraleRev=moraleWriteRevision
     return cachedZeroFrame
    }
    return frameAtZeroTemporalFast(now)
   }
  }
  if(
   offset!==0&&
   hasActiveContinuousWarmup&&
   !orderClockFactory&&
   cachedZeroFrame!==undefined&&
   moraleKeysRevision===cachedActiveKeysRev&&
   sessionRevision===cachedZeroFrameSessionRev&&
   cachedDesiredProducts===cachedZeroFrameDesired&&
   (occupancyRevision===cachedEvalVersion||occupancyRevision===cachedEvalDormHitOccRev||isEvalOccupancyUnchanged())&&
   (rateRevision===cachedFrameRateRev&&cachedZeroFrame.staticEvaluationKey===cachedStaticEvalKey||canReuseFrameAtCurrentRateRev())
  ){
   const fastMid=frameAtMidTemporalFast(offset,preparedDerivatives,allowScratchMid)
   if(fastMid!==undefined)return fastMid
  }
  return frameAtSlow(offset,preparedDerivatives)
 }
 const frameAtMidTemporalFast=(offset:number,preparedDerivatives:Record<string,number>|undefined,allowScratchMid:boolean):ProductionFrame|undefined=>{
  const derivative=preparedDerivatives??derivativeRates()
  const skipMoraleScan=
   cachedZeroMorale===''&&
   derivative===moraleBoundDerivs&&
   moraleBoundOccRev===occupancyRevision&&
   moraleBoundConfig===state.config&&
   moraleBoundExtGen===moraleExternalWriteGen&&
   state.time+offset<moraleBoundAbsTime-EPS
  if(!skipMoraleScan){
   const stateMorale=state.morale
   const lingRaw=stateMorale.char_2023_ling,duskRaw=stateMorale.char_2015_dusk,totterRaw=stateMorale.char_4062_totter
   const lingProj=lingRaw!==undefined?Math.max(0,Math.min(24,lingRaw+(derivative.char_2023_ling??0)*offset)):24
   const duskProj=duskRaw!==undefined?Math.max(0,Math.min(24,duskRaw+(derivative.char_2015_dusk??0)*offset)):24
   const totterProj=totterRaw!==undefined?Math.max(0,Math.min(24,totterRaw+(derivative.char_4062_totter??0)*offset)):24
   if(computeMoodEffCode(lingProj,duskProj,totterProj)!==cachedMoodEffCode)return undefined
   const workOccupants=getWorkOccupants()
   const activeSet=cachedZeroFrame!.active
   for(let i=0;i<workOccupants.length;i++){
    const occ=workOccupants[i]
    if(occ===undefined)continue
    const raw=stateMorale[occ]
    const proj=raw!==undefined?Math.max(0,Math.min(24,raw+(derivative[occ]??0)*offset)):0
    if((proj<=0)!==!activeSet.has(occ))return undefined
   }
  }
  const now=state.time+offset
  const temporalRooms=cachedTemporalRoomsOccRev===occupancyRevision&&cachedTemporalRoomsSessionRev===sessionRevision
   ? cachedTemporalRooms
   : getTemporalRooms(ensureBaseConfig())
  const baseEvals=cachedEvaluations!
  if(temporalRooms.length===0||(now>=maxTemporalCapTime&&cachedTemporalEvalTime>=maxTemporalCapTime)){
   if(allowScratchMid){
    if(scratchMidFrame===undefined){
     scratchMidFrame={time:now,config:cachedZeroFrame!.config,active:cachedZeroFrame!.active,morale:cachedZeroFrame!.morale,evaluations:baseEvals,desiredProducts:cachedDesiredProducts,staticEvaluationKey:cachedStaticEvalKey,globalContext:cachedGlobalContext}
    }else{
     scratchMidFrame.time=now;scratchMidFrame.config=cachedZeroFrame!.config;scratchMidFrame.active=cachedZeroFrame!.active;scratchMidFrame.morale=cachedZeroFrame!.morale;scratchMidFrame.evaluations=baseEvals;scratchMidFrame.desiredProducts=cachedDesiredProducts;scratchMidFrame.staticEvaluationKey=cachedStaticEvalKey;scratchMidFrame.globalContext=cachedGlobalContext
    }
    return scratchMidFrame
   }
   return {time:now,config:cachedZeroFrame!.config,active:cachedZeroFrame!.active,morale:cachedZeroFrame!.morale,evaluations:baseEvals,desiredProducts:cachedDesiredProducts,staticEvaluationKey:cachedStaticEvalKey,globalContext:cachedGlobalContext}
  }
  let canUseScratch=allowScratchMid&&currentTemporalAllAdditiveNonPower&&currentRoomAdditiveTemporal.size===temporalRooms.length
  if(canUseScratch){
   for(let i=0;i<temporalRooms.length;i++){
    if(!currentRoomAdditiveTemporal.has(temporalRooms[i]!.id)){canUseScratch=false;break}
   }
  }
  if(canUseScratch){
   if(scratchMidEvalBase!==baseEvals||scratchMidEvaluations===undefined){
    scratchMidEvaluations={...baseEvals}
    scratchMidEvalBase=baseEvals
   }
   const outEvals=scratchMidEvaluations
   for(let i=0;i<temporalRooms.length;i++){
    const room=temporalRooms[i]!
    const plan=currentRoomAdditiveTemporal.get(room.id)!
    if(plan.sessionRev!==sessionRevision){
     refreshSessionStarts(plan.terms)
     plan.sessionRev=sessionRevision
    }
    let tempBonus=0
    const terms=plan.terms
    for(let k=0;k<terms.length;k++){
     const term=terms[k]!,spec=term.spec,st=term.startTime
     if(st!==st){
      tempBonus+=spec.stableBonus
     }else{
      const elapsed=now-st
      const clamped=elapsed>0?elapsed:0
      if(spec.delayedThreshold>0){
       if(clamped>=spec.delayedThreshold)tempBonus+=spec.delayedBonus
      }else{
       const val=spec.initial+spec.slope*clamped
       tempBonus+=val<spec.cap?val:spec.cap
      }
     }
    }
    const copied=plan.waaiFuStaticCopyable!==undefined?Math.min(40,Math.floor((plan.waaiFuStaticCopyable+tempBonus)/5)*5):0
    const nextSkillBonus=plan.staticSkillBonus+tempBonus+copied
    const baseRes=plan.baseResult
    const nextEff=100+baseRes.staffBonus+nextSkillBonus
    const prevEval=baseEvals[room.id]
    if(nextSkillBonus===baseRes.skillBonus&&nextEff===baseRes.efficiencyPercent){
     outEvals[room.id]=baseRes
    }else if(prevEval!==undefined&&prevEval.skillBonus===nextSkillBonus&&prevEval.efficiencyPercent===nextEff){
     outEvals[room.id]=prevEval
    }else{
     let scratch=scratchMidRoomEvals.get(room.id)
     if(scratch===undefined||scratch.staffBonus!==baseRes.staffBonus||scratch.quality!==baseRes.quality){
      scratch={...baseRes,efficiencyPercent:nextEff,skillBonus:nextSkillBonus}
      scratchMidRoomEvals.set(room.id,scratch)
     }else{
      scratch.efficiencyPercent=nextEff
      scratch.skillBonus=nextSkillBonus
     }
     outEvals[room.id]=scratch
    }
   }
   if(scratchMidFrame===undefined){
    scratchMidFrame={time:now,config:cachedZeroFrame!.config,active:cachedZeroFrame!.active,morale:cachedZeroFrame!.morale,evaluations:outEvals,desiredProducts:cachedDesiredProducts,staticEvaluationKey:cachedStaticEvalKey,globalContext:cachedGlobalContext}
   }else{
    scratchMidFrame.time=now;scratchMidFrame.config=cachedZeroFrame!.config;scratchMidFrame.active=cachedZeroFrame!.active;scratchMidFrame.morale=cachedZeroFrame!.morale;scratchMidFrame.evaluations=outEvals;scratchMidFrame.desiredProducts=cachedDesiredProducts;scratchMidFrame.staticEvaluationKey=cachedStaticEvalKey;scratchMidFrame.globalContext=cachedGlobalContext
   }
   return scratchMidFrame
  }
  const updated=updateTemporalEvaluations(baseEvals,temporalRooms,now,cachedZeroFrame!.config,cachedZeroFrame!.active,cachedZeroFrame!.morale,cachedGlobalContext!)
  return {time:now,config:cachedZeroFrame!.config,active:cachedZeroFrame!.active,morale:cachedZeroFrame!.morale,evaluations:updated.evaluations,desiredProducts:cachedDesiredProducts,staticEvaluationKey:cachedStaticEvalKey,globalContext:cachedGlobalContext}
 }
 const frameAtZeroTemporalFast=(now:number):ProductionFrame=>{
  let evaluations=cachedEvaluations!
  let evalsChanged=false
  const temporalRooms=cachedTemporalRoomsOccRev===occupancyRevision&&cachedTemporalRoomsSessionRev===sessionRevision
   ? cachedTemporalRooms
   : getTemporalRooms(ensureBaseConfig())
  if(temporalRooms.length>0){
   const temporalAtCap=now>=maxTemporalCapTime&&cachedTemporalEvalTime>=maxTemporalCapTime
   if(!temporalAtCap){
    const inSameHourlyWindow=!hasActiveContinuousWarmup&&!Number.isNaN(cachedTemporalEvalTime)&&now>=cachedTemporalPhaseStart&&now<cachedTemporalPhaseEnd-1e-9
    if(!inSameHourlyWindow){
     const temporalPhaseKey=hasActiveContinuousWarmup?'':computeTemporalPhaseKey(now)
     if(hasActiveContinuousWarmup||temporalPhaseKey!==cachedTemporalPhase||Number.isNaN(cachedTemporalEvalTime)){
      const updated=updateTemporalEvaluations(evaluations,temporalRooms,now,cachedZeroFrame!.config,cachedZeroFrame!.active,cachedZeroFrame!.morale,cachedGlobalContext!)
      evaluations=updated.evaluations
      cachedEvaluations=evaluations
      cachedTemporalPhase=temporalPhaseKey
      cachedTemporalEvalTime=now
      evalsChanged=updated.changed
     }
    }
   }
  }
  if(!evalsChanged&&evaluations===cachedZeroFrame!.evaluations){
   cachedZeroFrame!.time=now
   cachedZeroFrameTime=now;cachedZeroFrameOccRev=occupancyRevision;cachedZeroFrameMoraleRev=moraleWriteRevision
   return cachedZeroFrame!
  }
  const result:ProductionFrame={time:now,config:cachedZeroFrame!.config,active:cachedZeroFrame!.active,morale:cachedZeroFrame!.morale,evaluations,desiredProducts:cachedDesiredProducts,staticEvaluationKey:cachedStaticEvalKey,globalContext:cachedGlobalContext}
  cachedZeroFrame=result;cachedZeroFrameTime=now;cachedZeroFrameOccRev=occupancyRevision;cachedZeroFrameMoraleRev=moraleWriteRevision
  return result
 }
 // The projection shares immutable room/control lists and active sets within
 // one run. Only Dolris needs the dorm count and Gladiia the full room list.
 const buildControlKeys=(c:AppConfig,active:Set<string>,centralManufactureBonus:number)=>{
  let anyPresentDep=false
  let dormSigMode=0
  const ctrlIds=c.controlOperatorIds
  let activeControlKey='',hasDolris=false,hasGladiia=false
  for(let i=0;i<ctrlIds.length;i++){
   const id=ctrlIds[i]!
   if(!active.has(id))continue
   if(activeControlKey)activeControlKey+=','
   activeControlKey+=id
   if(id==='char_4184_dolris'){hasDolris=true;dormSigMode=2}
   else if(id==='char_474_glady'||operatorFor(c,id)?.name==='歌蕾蒂娅')hasGladiia=true
   else if(id==='char_2027_wang')anyPresentDep=true
   else{
    const op=operatorFor(c,id)
    if(op!==undefined){
     for(let sIdx=0;sIdx<op.skills.length;sIdx++){
      const b=op.skills[sIdx]!.buffId
      if(b==='control_token_prod_spd3[000]'){if(dormSigMode<1)dormSigMode=1}
      else if(b==='control_token_prod_spd2[000]'||b==='control_token_prod_spd[000]')anyPresentDep=true
     }
    }
   }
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
  const manuControlKey=compactRosterKey(`${centralManufactureBonus}|${activeControlKey}${dormCountSuffix}${gladiiaSuffix}`)
  const tradeControlKey=compactRosterKey(`${scheduleCacheRevision}|${activeControlKey}${dormCountSuffix}`)
  return {ctrlIds,active,centralManufactureBonus,
   dormCount:hasDolris?c.dormitoryOccupantCount:undefined,manufacturingRooms:hasGladiia?c.rooms:undefined,
   anyPresentDep,dormSigMode,manuControlKey,tradeControlKey}
 }
 let cachedControlKeys:ReturnType<typeof buildControlKeys>|undefined
 const frameGlobalContext=privateInputs?createFrameGlobalContext():buildRiicGlobalContext
 // Only room-level consumers of dorm resources and time need refreshing
 // on a bed-only transition. A control grant, overlap, caller overrides,
 // or an activity change requires the ordinary dependency pass.
 const dormEvaluationRooms:number[]=[]
 let boundProjection:AppConfig|undefined
 const ownsFrameInputs=privateInputs&&!options.efficiencyResources?.extraWorkplaceOperatorIds&&!hasExplicitTrainingOverride
 const frameAtSlow=(offset:number,preparedDerivatives?:Record<string,number>):ProductionFrame=>{
  const stateMorale=state.morale
  const base=ensureBaseConfig()
  const workOccupants=getWorkOccupants()
  let operatorMorale:Record<string,number>
  let morale:Map<string,number>
  let zeroMoraleOperatorIds:string[]
  let zeroMoraleKey:string
  if(offset===0&&!orderClockFactory){
   operatorMorale=stateMorale
   morale=EMPTY_MORALE_MAP as Map<string,number>
   const zeroSnap=getZeroMoraleSnapshot(stateMorale)
   if(!zeroSnap.hasMissing){
    zeroMoraleOperatorIds=zeroSnap.ids
    zeroMoraleKey=zeroSnap.key
   }else{
    zeroMoraleOperatorIds=EMPTY_STRING_ARRAY
    for(let i=0;i<workOccupants.length;i++){
     const occ=workOccupants[i]
     if(occ!==undefined&&(operatorMorale[occ]??0)<=0){
      if(zeroMoraleOperatorIds===EMPTY_STRING_ARRAY)zeroMoraleOperatorIds=[occ]
      else zeroMoraleOperatorIds.push(occ)
     }
    }
    zeroMoraleKey=zeroMoraleOperatorIds.length?zeroMoraleOperatorIds.join(','):''
   }
  }else{
   const presentIds=getPresentIds(base)
   const derivative=offset!==0?(preparedDerivatives??derivativeRates()):undefined
   operatorMorale={}
   morale=new Map<string,number>()
   for(let i=0;i<presentIds.length;i++){
    const id=presentIds[i]!
    const raw=stateMorale[id]
    if(raw!==undefined){
     const value=derivative?Math.max(0,Math.min(24,raw+(derivative[id]??0)*offset)):raw
     operatorMorale[id]=value
     morale.set(id,value)
    }
   }
   zeroMoraleOperatorIds=EMPTY_STRING_ARRAY
   for(let i=0;i<workOccupants.length;i++){
    const occ=workOccupants[i]
    if(occ!==undefined&&(operatorMorale[occ]??0)<=0){
     if(zeroMoraleOperatorIds===EMPTY_STRING_ARRAY)zeroMoraleOperatorIds=[occ]
     else zeroMoraleOperatorIds.push(occ)
    }
   }
   zeroMoraleKey=zeroMoraleOperatorIds.length?zeroMoraleOperatorIds.join(','):''
  }
  // These are the mood-dependent production rules; zero-morale activity has its own key.
  // A global resource boundary must invalidate every room, including rooms without warmup.
  const moodEffCode=computeMoodEffCode(operatorMorale.char_2023_ling??24,operatorMorale.char_2015_dusk??24,operatorMorale.char_4062_totter??24)
  // Hourly curves advance by each operator's current session, including fractional entry/Fia times.
  const now=state.time+offset
  const temporalPhaseKey=hasActiveTemporalSkills&&!hasActiveContinuousWarmup?computeTemporalPhaseKey(now):''
  const active=getActiveSet(zeroMoraleOperatorIds,zeroMoraleKey)
  const c:AppConfig={...base,operatorMorale,zeroMoraleOperatorIds}
  let evaluations=cachedEvaluations
  const fullEvaluationChanged=!evaluations||!isEvalOccupancyUnchanged()||zeroMoraleKey!==cachedZeroMorale||moodEffCode!==cachedMoodEffCode
  if(fullEvaluationChanged){
   // getActiveSet creates a new set on any activity change. With the same
   // schedule, each room slot still describes the previous full evaluation.
   const sameActivity=!orderClockFactory&&cachedControlKeys?.active===active&&cachedEvalSchedRev===scheduleCacheRevision
   const previousControls=cachedControlKeys
   const sameWork=ownsFrameInputs&&sameActivity&&!hasNonDormBed&&
    boundProjection?.rooms===c.rooms&&boundProjection.controlOperatorIds===c.controlOperatorIds&&
    boundProjection.facilityOperatorIds.office===c.facilityOperatorIds.office&&
    boundProjection.facilityOperatorIds.training===c.facilityOperatorIds.training&&
    boundProjection.facilityOperatorIds.reception===c.facilityOperatorIds.reception&&
    boundProjection.facilityOperatorIds.workshop===c.facilityOperatorIds.workshop&&
    boundProjection.facilityOperatorIds.recycle===c.facilityOperatorIds.recycle&&
    cachedEvalOccMapRev===occMapRevision&&cachedEvalProdRev===productRevision&&
    cachedMoodEffCode===moodEffCode&&cachedZeroMorale===zeroMoraleKey&&
    cachedEvalDormGlobalSig>=0&&computeDormGlobalSig(c,cachedEvalDormSigMode===2)>=0
   boundProjection=c
   const context=frameGlobalContext(c,active,morale,sameWork)
   cachedGlobalContext=context
   if(!cachedControlKeys||!sameActivity||cachedControlKeys.ctrlIds!==c.controlOperatorIds||
      cachedControlKeys.centralManufactureBonus!==context.centralManufactureBonus||
      (cachedControlKeys.dormCount!==undefined&&cachedControlKeys.dormCount!==c.dormitoryOccupantCount)||
      (cachedControlKeys.manufacturingRooms!==undefined&&cachedControlKeys.manufacturingRooms!==c.rooms)){
    cachedControlKeys=buildControlKeys(c,active,context.centralManufactureBonus)
   }
   const {manuControlKey,tradeControlKey}=cachedControlKeys
   let {anyPresentDep,dormSigMode}=cachedControlKeys
   // Facility-count rules and NON_DORM_OCC_SCALAR_BUFFS only consume the
   // facility key. Keep the full set for mixed rooms and dorm-dependent buffs.
   let facilityScalarKey:string|undefined
   let fullScalarKey:string|undefined
   let workHoursReady=false
   let allTemporalAdditiveNonPower=true
   const temporalRosterChanged=boundTemporalRoster!==temporalEntered
   boundTemporalRoster=temporalEntered
   currentRoomAdditiveTemporal.clear()
   const onlyDorm=sameWork&&previousControls===cachedControlKeys&&!temporalRosterChanged&&evaluations!==undefined
   if(onlyDorm){
    dormSigMode=cachedEvalDormSigMode
    evaluations={...evaluations}
   }else{
    dormEvaluationRooms.length=0
    evaluations={}
   }
   const roomCount=onlyDorm?dormEvaluationRooms.length:c.rooms.length
   for(let index=0;index<roomCount;index++){
    const i=onlyDorm?dormEvaluationRooms[index]!:index
    const room=c.rooms[i]!
    const opIds=room.operatorIds
    let slot=roomFastEvalSlots[i]
    let activeBits=0
    if(sameActivity&&slot?.roomRef===room)activeBits=slot.activeBits
    else for(let j=0;j<opIds.length;j++){if(active.has(opIds[j]!))activeBits|=1<<j}
    let controlKey=room.type==='manufacture'?manuControlKey:room.type==='trading'?tradeControlKey:''
    if(slot===undefined||slot.roomRef!==room||slot.activeBits!==activeBits){
     slot=bindRoom(room,c,activeBits)
     roomFastEvalSlots[i]=slot
    }else if(temporalRosterChanged){
     // A session may start, disappear or reset even if the visible roster
     // is unchanged. Rebind only the time-dependent classification here.
     let temporal=false
     if(hasActiveTemporalSkills){
      for(let j=0;j<opIds.length;j++){if(temporalOperatorSet.has(opIds[j]!)){temporal=true;break}}
     }
     if(temporal!==slot.isTemporalRoom){slot.isTemporalRoom=temporal;slot.lastResult=undefined}
    }
    const {ownKey,depMask,isTemporalRoom,hasJaye}=slot
    if(!onlyDorm&&(isTemporalRoom||(depMask&(EVAL_DEP_CROSS|EVAL_DEP_DORM_OCC|EVAL_DEP_PRESENT))!==0)){
     dormEvaluationRooms.push(i)
    }
    if((depMask&EVAL_DEP_PRESENT)!==0)anyPresentDep=true
    else if(dormSigMode<slot.dormMode)dormSigMode=slot.dormMode
    // A pure perception consumer reads just one final resource. Even another
    // facility-count skill in this room must retain the full dependency key.
    let globalScalarKey:string|number=''
    if(depMask&EVAL_DEP_SCALAR){
     if(depMask===(EVAL_DEP_DORM_OCC|EVAL_DEP_PERCEPTION)&&room.type==='manufacture'){
      globalScalarKey=context.thoughtChain.effective
     }else if(depMask===(EVAL_DEP_DORM_OCC|EVAL_DEP_PERCEPTION)&&room.type==='trading'){
      globalScalarKey=context.silentResonance.effective
     }else{
      facilityScalarKey??=`${scheduleCacheRevision}|${context.engineeringRobots}|${context.effectivePowerStations.count}|${context.tradeStationCount}|${context.ursuSpecialDrink}|${context.droneCapacity}|${context.centralManufactureBonus}|${context.trainingOperatorIds.length?context.trainingOperatorIds.join(','):''}`
      if(!(depMask&EVAL_DEP_DORM_OCC))globalScalarKey=facilityScalarKey
      else{
       fullScalarKey??=`${facilityScalarKey}|${context.dreamLayers}|${context.thoughtChain.effective}|${context.silentResonance.effective}|${context.goldProductionLines.effective}|${context.physicalGoldProductionLines}|${context.durinGoldProductionLines}|${context.monsterCuisine}|${context.worldlyFireworks}|${context.suiFacilities}|${context.eliteFacilities}|${context.woodCatnip}`
       globalScalarKey=fullScalarKey
      }
     }
    }
    // Only reuse static cross-room results whose external inputs are fully
    // represented here. A second, unclassified cross-room skill still opts out.
    const named=depMask&EVAL_DEP_NAMED
    const canCache=(depMask&EVAL_DEP_CROSS)===0&&(!named||(!isTemporalRoom&&!hasJaye))
    if(named&&canCache){
     let value=0
     if((named&EVAL_DEP_JUSTICE)&&justiceKnightSupportsWildMane(c,active))value|=1
     // These three skills read physical presence, including exhausted residents.
     if(named&~EVAL_DEP_JUSTICE){
      const present=context.presentOperators
      for(let j=0;j<present.length;j++){
       const op=present[j]!
       if((named&EVAL_DEP_VIGIL)&&op.name==='伺夜')value|=2
       if((named&EVAL_DEP_ULPIANUS)&&op.name==='乌尔比安')value|=4
       if((named&EVAL_DEP_RHINE)&&matchesRiicIdentity(op,'groupId','rhine'))value+=8
      }
     }
     controlKey+='|X'+value
    }
    if(
     !isTemporalRoom&&
     canCache&&
     slot.lastResult!==undefined&&
     slot.controlKey===controlKey&&
     ((depMask&EVAL_DEP_SCALAR)===0||slot.scalarKey===globalScalarKey)&&
     ((depMask&EVAL_DEP_TOTTER)===0||slot.moodEffCode===moodEffCode)
    ){
     evaluations[room.id]=slot.lastResult
     continue
    }
    let roomCache:Map<string,RoomEvalCacheEntry>|undefined
    let cacheKey=''
    let prev:RoomEvalCacheEntry|undefined
    if(canCache){
     const resourceKey=typeof globalScalarKey==='number'?scheduleCacheRevision+'|'+globalScalarKey:globalScalarKey
     cacheKey=ownKey+'#'+controlKey+((depMask&EVAL_DEP_SCALAR)!==0?'#'+resourceKey:'')+((depMask&EVAL_DEP_TOTTER)!==0?'#'+moodEffCode:'')
     roomCache=prevRoomEvals.get(room.id)
     if(roomCache===undefined){roomCache=new Map();prevRoomEvals.set(room.id,roomCache)}
     prev=roomCache.get(cacheKey)
    }
    if(!isTemporalRoom){
     if(prev!==undefined){
      evaluations[room.id]=prev.result
      slot.controlKey=controlKey;slot.scalarKey=globalScalarKey;slot.moodEffCode=moodEffCode;slot.lastResult=prev.result
      continue
     }
     const result=evaluateOperators(room,c,active,morale,context,undefined,hasJaye?undefined:NO_DETAILS)
     evaluations[room.id]=result
     if(roomCache!==undefined){
      rememberRoomEval(roomCache,cacheKey,depMask,{result})
      slot.controlKey=controlKey;slot.scalarKey=globalScalarKey;slot.moodEffCode=moodEffCode;slot.lastResult=result
     }
     for(const text of result.unquantifiedSkills)diagnostic('UNQUANTIFIED_EFFICIENCY',`${room.id}: ${text}`)
     continue
    }
    const additive=prev?.additiveTemporal?.analysis??analyzeAdditiveTemporalRoom(room,c,active)
    if(additive!==null){
     let baseResult:OperatorEfficiencyResult|undefined
     let staticSkillBonus=0
     let waaiFuStaticCopyable:number|undefined
     if(prev!==undefined&&prev.additiveTemporal!==undefined){
      // The skill terms are unchanged. Rebind their starts after re-entry
      // or a Fiammetta reset before evaluating the current instant.
      refreshSessionStarts(additive.terms)
      baseResult=prev.result
      staticSkillBonus=prev.additiveTemporal.staticSkillBonus
      waaiFuStaticCopyable=prev.additiveTemporal.waaiFuStaticCopyable
     }else if(!additive.hasWaaiFu||additive.terms.length===0){
      baseResult=evaluateOperators(room,c,active,morale,context,undefined,NO_DETAILS)
      staticSkillBonus=baseResult.skillBonus-additive.stableSum
      if(roomCache!==undefined){
       rememberRoomEval(roomCache,cacheKey,depMask,{result:baseResult,additiveTemporal:{staticSkillBonus,waaiFuStaticCopyable:undefined,analysis:additive}})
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
        rememberRoomEval(roomCache,cacheKey,depMask,{result:baseResult,additiveTemporal:{staticSkillBonus,waaiFuStaticCopyable,analysis:additive}})
       }
       for(const text of baseResult.unquantifiedSkills)diagnostic('UNQUANTIFIED_EFFICIENCY',`${room.id}: ${text}`)
      }
     }
     if(baseResult!==undefined){
      if(additive.terms.length>0){
       if(room.type==='power')allTemporalAdditiveNonPower=false
       currentRoomAdditiveTemporal.set(room.id,{baseResult,staticSkillBonus,waaiFuStaticCopyable,terms:additive.terms,sessionRev:sessionRevision})
       evaluations[room.id]=evalAdditiveTemporalResult(baseResult,staticSkillBonus,waaiFuStaticCopyable,additive.terms,now,undefined)
      }else{
       allTemporalAdditiveNonPower=false
       evaluations[room.id]=baseResult
      }
      continue
     }
    }
    allTemporalAdditiveNonPower=false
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
   currentTemporalAllAdditiveNonPower=allTemporalAdditiveNonPower
   scratchMidEvalBase=undefined
   cachedStaticEvalKey++
   cachedEvalVersion=occupancyRevision;cachedEvalOccMapRev=occMapRevision;cachedEvalProdRev=productRevision;cachedEvalSchedRev=scheduleCacheRevision
   cachedEvalHasPresentDep=anyPresentDep
   cachedEvalDormSigMode=anyPresentDep?-1:dormSigMode
   cachedEvalDormGlobalSig=anyPresentDep||dormSigMode===0?-1:computeDormGlobalSig(base,dormSigMode===2)
   cachedEvalDormHitOccRev=occupancyRevision
   cachedZeroMorale=zeroMoraleKey;cachedMoodEffCode=moodEffCode;cachedTemporalPhase=temporalPhaseKey;cachedEvaluations=evaluations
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
 let lastClueOccRev=-1,lastClueZeroKey='',lastClueLingDusk=-1,clueStaticKey=0,clueRateRev=-1,clueHadZeroWithPosRate=false
 let lastClueRecIds:readonly string[]|undefined,lastClueCtrlIds:readonly string[]|undefined,lastClueOfficeIds:readonly string[]|undefined,lastClueSchedRev=-1
 let clueHasDormOrGlobalDep=false,lastClueLocalAwakeMask=-1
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
   const controlIds=base.controlOperatorIds
   const officeIds=base.facilityOperatorIds.office
   const localStaffSame=
    receptionIds===lastClueRecIds&&
    controlIds===lastClueCtrlIds&&
    officeIds===lastClueOfficeIds&&
    scheduleCacheRevision===lastClueSchedRev
   if(!localStaffSame){
    lastClueRecIds=receptionIds;lastClueCtrlIds=controlIds;lastClueOfficeIds=officeIds;lastClueSchedRev=scheduleCacheRevision
    clueHasInes=receptionIds.includes('char_4087_ines')
    let hasGlobal=false
    for(let i=0;i<receptionIds.length&&!hasGlobal;i++){
     const op=operatorFor(base,receptionIds[i]!)
     if(op){for(let j=0;j<op.skills.length;j++){if(RECEPTION_DORM_OR_GLOBAL_BUFFS.has(op.skills[j]!.buffId)){hasGlobal=true;break}}}
    }
    for(let i=0;i<controlIds.length&&!hasGlobal;i++){
     const op=operatorFor(base,controlIds[i]!)
     if(op){for(let j=0;j<op.skills.length;j++){if(RECEPTION_DORM_OR_GLOBAL_BUFFS.has(op.skills[j]!.buffId)){hasGlobal=true;break}}}
    }
    clueHasDormOrGlobalDep=hasGlobal
    clueCachePrimed=false
    clueMoraleOccRev=-1
   }
   const offset=dt/2
   const derivative=preparedDerivatives??derivativeRates()
   const stateMorale=state.morale
   if(!clueHasDormOrGlobalDep){
    if(clueCachePrimed&&clueRateRev===rateRevision&&!clueHadZeroWithPosRate){
     clueCacheHint.staticKey=clueStaticKey
     clueCacheHint.globalContext=undefined
     if(clueHasInes){
      receptionWorkHours.clear()
      for(let i=0;i<receptionIds.length;i++){
       const id=receptionIds[i]!,session=entered.get(id)
       if(session)receptionWorkHours.set(id,Math.max(0,state.time-session.time))
      }
      receptionClues.observe(clueConfig!,state.time,state.time+dt,receptionWorkHours,clueCacheHint)
     }else{
      receptionClues.observe(clueConfig!,state.time,state.time+dt,undefined,clueCacheHint)
     }
     return
    }
    let awakeMask=0,bit=1,hadZeroPos=false
    const checkLocal=(ids:readonly string[])=>{
     for(let i=0;i<ids.length;i++){
      const id=ids[i]!,raw=stateMorale[id],rate=derivative[id]??0
      if(raw!==undefined&&raw<=0&&rate>0)hadZeroPos=true
      const val=raw!==undefined?Math.max(0,Math.min(24,raw+rate*offset)):0
      if(val>0)awakeMask|=bit
      bit<<=1
     }
    }
    checkLocal(receptionIds);checkLocal(controlIds);checkLocal(officeIds)
    if(clueCachePrimed&&awakeMask===lastClueLocalAwakeMask){
     clueRateRev=rateRevision;clueHadZeroWithPosRate=hadZeroPos
     clueCacheHint.staticKey=clueStaticKey
     clueCacheHint.globalContext=undefined
     if(clueHasInes){
      receptionWorkHours.clear()
      for(let i=0;i<receptionIds.length;i++){
       const id=receptionIds[i]!,session=entered.get(id)
       if(session)receptionWorkHours.set(id,Math.max(0,state.time-session.time))
      }
      receptionClues.observe(clueConfig!,state.time,state.time+dt,receptionWorkHours,clueCacheHint)
     }else{
      receptionClues.observe(clueConfig!,state.time,state.time+dt,undefined,clueCacheHint)
     }
     return
    }
    if(clueMoraleOccRev!==occupancyRevision){
     clueMoraleObj={}
     clueConfig={...base,operatorMorale:clueMoraleObj,zeroMoraleOperatorIds:clueZeroMorale}
     clueMoraleOccRev=occupancyRevision
    }
    const operatorMorale=clueMoraleObj
    clueZeroMorale.length=0
    const writeLocal=(ids:readonly string[])=>{
     for(let i=0;i<ids.length;i++){
      const id=ids[i]!,raw=stateMorale[id],rate=derivative[id]??0
      const value=raw!==undefined?Math.max(0,Math.min(24,raw+rate*offset)):0
      if(raw!==undefined)operatorMorale[id]=value
      if(value<=0)clueZeroMorale.push(id)
     }
    }
    writeLocal(receptionIds);writeLocal(controlIds);writeLocal(officeIds)
    clueRateRev=rateRevision;clueHadZeroWithPosRate=hadZeroPos
    lastClueLocalAwakeMask=awakeMask
    clueStaticKey++
    config=clueConfig!
    clueCacheHint.staticKey=clueStaticKey
    clueCacheHint.globalContext=undefined
    cacheHint=clueCacheHint
   }else{
    const workOccupants=getWorkOccupants()
    if(clueMoraleOccRev!==occupancyRevision){
     clueMoraleObj={}
     clueConfig={...base,operatorMorale:clueMoraleObj,zeroMoraleOperatorIds:clueZeroMorale}
     clueMoraleOccRev=occupancyRevision
     clueCachePrimed=false
    }
    const lingRaw=lingIdx>=0&&steadyStateSynced&&stateMorale===trackedMorale?lastMoraleVals[lingIdx]:stateMorale.char_2023_ling
    const lingVal=lingRaw!==undefined?Math.max(0,Math.min(24,lingRaw+(derivative.char_2023_ling??0)*offset)):24
    const duskRaw=duskIdx>=0&&steadyStateSynced&&stateMorale===trackedMorale?lastMoraleVals[duskIdx]:stateMorale.char_2015_dusk
    const duskVal=duskRaw!==undefined?Math.max(0,Math.min(24,duskRaw+(derivative.char_2015_dusk??0)*offset)):24
    const clueLingDusk=(lingVal>12?1:0)|(duskVal>12?2:0)
    if(clueCachePrimed&&occupancyRevision===lastClueOccRev&&clueLingDusk===lastClueLingDusk){
     let zeroSame=true
     if(clueRateRev!==rateRevision||clueHadZeroWithPosRate){
      let zeroIdx=0
      let hadZeroPos=false
      for(let i=0;i<workOccupants.length;i++){
       const occ=workOccupants[i]
       if(occ===undefined)continue
       const raw=stateMorale[occ]
       const rate=derivative[occ]??0
       if(raw!==undefined&&raw<=0&&rate>0)hadZeroPos=true
       if(raw===undefined||raw+rate*offset<=0){
        if(zeroIdx>=clueZeroMorale.length||clueZeroMorale[zeroIdx]!==occ){zeroSame=false;break}
        zeroIdx++
       }
      }
      if(zeroSame&&zeroIdx===clueZeroMorale.length){
       clueRateRev=rateRevision
       clueHadZeroWithPosRate=hadZeroPos
      }else{
       zeroSame=false
      }
     }
     if(zeroSame){
      clueCacheHint.staticKey=clueStaticKey
      clueCacheHint.globalContext=undefined
      if(clueHasInes){
       receptionWorkHours.clear()
       for(let i=0;i<receptionIds.length;i++){
        const id=receptionIds[i]!,session=entered.get(id)
        if(session)receptionWorkHours.set(id,Math.max(0,state.time-session.time))
       }
       receptionClues.observe(clueConfig!,state.time,state.time+dt,receptionWorkHours,clueCacheHint)
      }else{
       receptionClues.observe(clueConfig!,state.time,state.time+dt,undefined,clueCacheHint)
      }
      return
     }
    }
    const operatorMorale=clueMoraleObj
    clueZeroMorale.length=0
    let hadZeroPos=false
    for(let i=0;i<workOccupants.length;i++){
     const occ=workOccupants[i]
     if(occ===undefined)continue
     const raw=stateMorale[occ]
     const rate=derivative[occ]??0
     if(raw!==undefined&&raw<=0&&rate>0)hadZeroPos=true
     const value=raw!==undefined?Math.max(0,Math.min(24,raw+rate*offset)):0
     if(raw!==undefined)operatorMorale[occ]=value
     if(value<=0)clueZeroMorale.push(occ)
    }
    clueRateRev=rateRevision
    clueHadZeroWithPosRate=hadZeroPos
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
 const getZeroFrame=()=>frameAt(0)
 // Hourly evaluations change by replacement. Continuous midpoint frames can
 // reuse scratch storage, and custom observers may edit the frame in place.
 const ownedConstantFrames=privateInputs&&warmupModel==='hourly'
 production=options.production?createProductionTimeline(schedule,state,options.production,warmupHours,diagnostic,!!state.config.mowerSourcePlan,fastScreening,ownedConstantFrames):undefined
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
 const eventClock=new ScheduleEventClock(!privateInputs)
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
 let statsOccRevision=-1,statsOccMapRevision=-1,statsMoraleKeysRev=-1
 type StatEntry={id:string;idx:number;s:SimulatedOperator;isMain:boolean;isPermPrimary:boolean;workRev:number;restRev:number}
 // Work and rest can overlap during arrangements. The first work slot wins and rest takes priority.
 const statById=new Map<string,StatEntry>()
 let workStatRev=0,restStatRev=0
 const restingStats:SimulatedOperator[]=[],permPrimaryStats:SimulatedOperator[]=[]
 const workingEntries:StatEntry[]=[],workPosEntries:StatEntry[]=[]
 let hadWorkDormOverlap=true
 type RoomTeam=SimulatedRoom['teams'][number]
 const cachedRoomStatEntries:Array<{id:string;isRecycle:boolean;r:SimulatedRoom;team:RoomTeam;hasOccupants:boolean}>=[]
 type RoomBuffer={id:string;r:SimulatedRoom;teamMap:Map<string,RoomTeam>;ids:string[];count:number;dirty:boolean}
 const roomStatList:RoomBuffer[]=[]
 const roomIdToBuf=new Map<string,RoomBuffer>()
 for(const [id,r] of roomStats){
  const item={id,r,teamMap:new Map<string,RoomTeam>(),ids:[],count:0,dirty:true}
  roomStatList.push(item)
  roomIdToBuf.set(id,item)
 }
 let statsPosBufConfig:RuntimeState['config']|undefined
 let statsPosBufs:(RoomBuffer|undefined)[]=[]
 let lastSimRecycleConfig:AppConfig|undefined,lastSimRecycleActive:Set<string>|undefined,cachedSimRecycleEff=0
 const updateStatsIndex=()=>{
  const occMapChanged=statsOccMapRevision!==occMapRevision
  statsOccRevision=occupancyRevision
  statsOccMapRevision=occMapRevision
  const positions=state.config.positions,occs=state.occupants
  restStatRev++
  if(occMapChanged){
   workStatRev++
   if(statById.size!==stats.size){
    for(const [id,s] of stats)if(!statById.has(id))statById.set(id,{id,s,idx:-1,isMain:false,isPermPrimary:false,workRev:-1,restRev:-1})
   }
   if(statsPosBufConfig!==state.config){
    statsPosBufConfig=state.config
    statsPosBufs=positions.map(p=>roomIdToBuf.get(p.roomId))
   }
   workPosEntries.length=0
   for(let i=0;i<positions.length;i++){
    const p=positions[i]!,occ=occs[p.id]
    if(!occ)continue
    if(!p.dormitory){
     const entry=statById.get(occ)
     if(entry&&entry.workRev!==workStatRev){
      entry.workRev=workStatRev
      entry.idx=moraleKeyToIndex.get(occ)??-1
      entry.isMain=p.primary===occ
      entry.isPermPrimary=Boolean(p.permanent&&entry.isMain)
      workPosEntries.push(entry)
     }
    }
    const item=statsPosBufs[i]
    if(item){
     const slot=item.count++
     if(item.ids[slot]!==occ){item.ids[slot]=occ;item.dirty=true}
    }
   }
   // Keep slot order for comparison. Only changed rooms need a sorted team lookup.
   for(let i=0;i<roomStatList.length;i++){
    const item=roomStatList[i]!,n=item.count
    item.count=0
    if(!item.dirty&&item.ids.length===n)continue
    item.ids.length=n
    item.dirty=false
    const operatorIds=n===0?EMPTY_STRING_ARRAY:item.ids.slice().sort()
    const idKey=operatorIds.join(',')
    let team=item.teamMap.get(idKey)
    if(!team){team={operatorIds,hours:0,fraction:0};item.r.teams.push(team);item.teamMap.set(idKey,team)}
    cachedRoomStatEntries[i]={id:item.id,isRecycle:item.id==='recycle',r:item.r,team,hasOccupants:n>0}
   }
  }
  restingStats.length=0
  let hasOverlap=false
  const beds=state.bedOccupants
  for(const key in beds){
   const entry=statById.get(beds[key]!)
   if(entry&&entry.restRev!==restStatRev){
    entry.restRev=restStatRev
    if(entry.workRev===workStatRev)hasOverlap=true
    restingStats.push(entry.s)
   }
  }
  const dormPositions=getDormPositions()
  for(let i=0;i<dormPositions.length;i++){
   const id=occs[dormPositions[i]!.id]
   if(!id)continue
   const entry=statById.get(id)
   if(entry&&entry.restRev!==restStatRev){
    entry.restRev=restStatRev
    if(entry.workRev===workStatRev)hasOverlap=true
    restingStats.push(entry.s)
   }
  }
  if(!occMapChanged&&!hasOverlap&&!hadWorkDormOverlap)return
  hadWorkDormOverlap=hasOverlap
  permPrimaryStats.length=0;workingEntries.length=0
  for(let i=0;i<workPosEntries.length;i++){
   const e=workPosEntries[i]!
   if(hasOverlap&&e.restRev===restStatRev)continue
   if(e.isPermPrimary)permPrimaryStats.push(e.s)
   workingEntries.push(e)
  }
 }
 let stepZeroFrame:ProductionFrame|undefined
 let stepLastOffset=NaN,stepLastFrame:ProductionFrame|undefined
 let stepFrames:Map<number,ProductionFrame>|undefined
 let currentStepDerivs:Record<string,number>|undefined
 const stepFrame=(offset:number)=>{
  if(offset===0)return stepZeroFrame??=frameAt(0)
  if(!orderClockFactory&&(!hasActiveContinuousWarmup||(state.time>=maxTemporalCapTime&&cachedTemporalEvalTime>=maxTemporalCapTime))){
   return stepZeroFrame??=frameAt(0)
  }
  if(offset===stepLastOffset&&stepLastFrame)return stepLastFrame
  let value=stepFrames?.get(offset)
  if(!value){
   if(stepZeroFrame&&(!hasActiveContinuousWarmup||(state.time>=maxTemporalCapTime&&cachedTemporalEvalTime>=maxTemporalCapTime))){
    value={time:state.time+offset,config:stepZeroFrame.config,active:stepZeroFrame.active,morale:stepZeroFrame.morale,evaluations:stepZeroFrame.evaluations,desiredProducts:stepZeroFrame.desiredProducts,staticEvaluationKey:stepZeroFrame.staticEvaluationKey,globalContext:stepZeroFrame.globalContext}
   }else{
    value=frameAt(offset,currentStepDerivs,stepLastFrame===undefined)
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
 // Keep per-interval additions in simulation order, even when a team stays put.
 const accumulateStats=(dt:number,evals:ProductionFrame['evaluations'],recycleEff:number|undefined,stepDerivs:Record<string,number>)=>{
  if(statsOccRevision!==occupancyRevision)updateStatsIndex()
  for(let i=0;i<permPrimaryStats.length;i++)permPrimaryStats[i]!.permanentPrimaryOccupancyHours!+=dt
  for(let i=0;i<restingStats.length;i++)restingStats[i]!.restHours+=dt
  const stateMorale=state.morale
  const useDenseMorale=steadyStateSynced&&stateMorale===trackedMorale
  for(let i=0;i<workingEntries.length;i++){
   const entry=workingEntries[i]!,s=entry.s
   const mVal=useDenseMorale&&entry.idx>=0?lastMoraleVals[entry.idx]!:(stateMorale[entry.id]??0)
   if(mVal<=0&&(stepDerivs[entry.id]??0)<=0)s.exhaustedHours+=dt
   else{s.workHours+=dt;if(entry.isMain)s.mainWorkHours+=dt;else s.substituteWorkHours+=dt}
  }
  for(let i=0;i<cachedRoomStatEntries.length;i++){
   const entry=cachedRoomStatEntries[i]!
   const pct=entry.isRecycle&&recycleEff!==undefined?recycleEff:(evals[entry.id]?.efficiencyPercent??0)
   entry.r.efficiencyPercentHours+=pct*dt
   if(entry.hasOccupants)entry.r.occupiedHours+=dt
   entry.team.hours+=dt
  }
  report.observedHours+=dt
 }
 // Each reported interval must keep its own maps. Between shifts copy the
 // previous plain snapshot instead of enumerating the mutable runtime maps.
 // A work-only move also changes occupancyRevision. Carry the bed snapshot
 // forward until the bed mapping itself (including key order) is invalidated.
 let segmentOccRev=-1,segmentBedRev=-1,segmentMoraleRev=-1,segmentRateRev=-1
 let segmentMoraleValues:number[]|undefined
 const recordPlainSegment=(dt:number,frame:ProductionFrame,recycleEff:number)=>{
  const rows=report.segments
  const prev=steadyStateSynced?rows[rows.length-1]:undefined
  const occupants={...(prev&&segmentOccRev===occMapRevision?prev.occupants:state.occupants)}
  const bedOccupants={...(prev&&segmentBedRev===bedMapRevision?prev.bedOccupants:state.bedOccupants)}
  let morale:Record<string,number>
  if(prev&&segmentMoraleRev===moraleKeysRevision&&state.morale===trackedMorale){
   morale={...prev.morale}
   // Compare dense values, including signed zero, before doing a keyed write.
   const old=segmentMoraleValues??=cachedMoraleKeys.map(id=>prev.morale[id]!)
   for(let i=0;i<cachedMoraleKeys.length;i++){
    const value=lastMoraleVals[i]!
    if(!Object.is(old[i],value)){
     old[i]=value
     morale[cachedMoraleKeys[i]!]=value
    }
   }
  }else{
   morale={...state.morale}
   segmentMoraleValues=undefined
  }
  const efficiencyPercent:Record<string,number>={}
  for(const id in frame.evaluations)efficiencyPercent[id]=frame.evaluations[id]!.efficiencyPercent
  if(frame.config.facilities.recycle)efficiencyPercent.recycle=recycleEff
  rows.push({start:state.time,end:state.time+dt,occupants,bedOccupants,morale,efficiencyPercent})
 }
 if(ownedConstantFrames&&options.recordSegments)recorder?.beginHourly?.(report.segments)
 let previousStart=0,previousEnd=0
 const recordSegment=(dt:number,frame:ProductionFrame,recycleEff:number)=>{
  const rows=report.segments
  const prev=steadyStateSynced&&rows.length!==0
  const start=state.time,end=start+dt
  // Rate revisions include all crossings of zero morale. Never collapse the
  // first sampled row into warmup, or a zero-length interval into either side.
  const sameState=!!timeline&&prev&&segmentRateRev===rateRevision&&segmentOccRev===occMapRevision&&
   segmentBedRev===bedMapRevision&&segmentMoraleRev===moraleKeysRevision&&
   previousStart>=warmupHours&&previousEnd>previousStart&&end>start
  if(recorder){
   recorder.record(rows,start,end,prev&&segmentOccRev===occMapRevision?undefined:state.occupants,
    prev&&segmentBedRev===bedMapRevision?undefined:state.bedOccupants,state.morale,cachedMoraleKeys,
    prev&&segmentMoraleRev===moraleKeysRevision&&state.morale===trackedMorale?lastMoraleVals:undefined,
    frame,recycleEff)
  }else recordPlainSegment(dt,frame,recycleEff)
  previousStart=start;previousEnd=end
  segmentRateRev=rateRevision
  segmentOccRev=occMapRevision;segmentBedRev=bedMapRevision;segmentMoraleRev=moraleKeysRevision
  timeline?.append(rows,sameState)
 }
 // Sampling happens before either clock advances. Warmup shares the same
 // event boundaries but skips the operator and room report entirely.
 const sampleInterval=(dt:number,stepDerivs:Record<string,number>)=>{
  const keys=getMoraleKeys()
  if(statsMoraleKeysRev!==moraleKeysRevision){
   statsMoraleKeysRev=moraleKeysRevision
   for(let i=0;i<keys.length;i++){
    const id=keys[i]!
    if(!stats.has(id)){
     const initialMorale=initial[id]??state.config.initialMorale?.[id]??schedule.assumptions.initialMorale
     stats.set(id,{operatorId:id,operatorName:OPERATOR_MAP.get(id)?.name??id,mainWorkHours:0,substituteWorkHours:0,workHours:0,exhaustedHours:0,restHours:0,idleHours:0,permanentPrimaryOccupancyHours:0,workFraction:0,workRestRatio:null,initialMorale,finalMorale:state.morale[id]!})
     statsOccRevision=-1;statsOccMapRevision=-1
    }
   }
  }
  const midFrame=stepFrame(dt/2)
  const hasRecycle=!!midFrame.config.facilities.recycle
  let recycleEff=0
  if(hasRecycle){
   if(midFrame.config===lastSimRecycleConfig&&midFrame.active===lastSimRecycleActive){
    recycleEff=cachedSimRecycleEff
   }else{
    lastSimRecycleConfig=midFrame.config;lastSimRecycleActive=midFrame.active
    cachedSimRecycleEff=evaluateRecycleEfficiency(midFrame.config,{activeIds:midFrame.active}).efficiencyPercent
    recycleEff=cachedSimRecycleEff
   }
  }
  accumulateStats(dt,midFrame.evaluations,hasRecycle?recycleEff:undefined,stepDerivs)
  if(options.recordSegments)recordSegment(dt,midFrame,recycleEff)
 }
 const advanceMorale=(dt:number,stepDerivs:Record<string,number>)=>{
  const wasSynced=steadyStateSynced
  steadyStateSynced=false
  const activeStep=activeMoraleRatesCache.get(stepDerivs)
  const endpoint=eventClock.suspended&&Math.abs(state.time+dt-eventClock.end)<=EPS?eventClock:undefined
  if(
   wasSynced&&
   state.morale===trackedMorale&&
   activeStep!==undefined&&
   activeStep.unsnappedZeroIds.length===0&&
   (!endpoint||endpoint.ids===activeStep.ids)&&
   (!state.config.mowerPolicy||state.config.mowerSourcePlan!==undefined)&&
   ensureAdvanceIdx(stepDerivs,activeStep.ids)
  ){
   if(thresholdMaskOccRev!==occupancyRevision)ensureThresholdMasks(true)
   // The intermediate advance was immediately overwritten in the same ID
   // order. Restore the original endpoint while updating bands and epochs.
   // A Fiammetta exchange can move a saturated operator without changing its
   // derivative. Use the complete list until the next physical rate sweep.
   const moving=movingExternalGen===moraleExternalWriteGen?derivativeScratch?.moving:undefined
   const advFlags=advanceRosterSynced(state,dt,activeStep.ids,activeStep.rates,cachedAdvanceIdx,lastMoraleVals,lastMoraleMasks,lastMoraleBands,rateMoodBandMasked,endpoint?.values,moving)
   if((advFlags&1)!==0)moraleWriteRevision++
   if((advFlags&2)!==0)rateRevision++
   if(endpoint){state.time=endpoint.end;eventClock.interrupt();hasUnsnappedMorale=false}
  }else{
   advanceRoster(state,dt,rates,stepDerivs)
   let snappedIds:readonly string[]|undefined
   if(eventClock.suspended&&Math.abs(state.time-eventClock.end)<=EPS){
    state.time=eventClock.end
    const {ids,values}=eventClock
    const stateMorale=state.morale
    for(let i=0;i<ids.length;i++)stateMorale[ids[i]!]=values[i]!
    snappedIds=ids
    movingExternalGen=-1
    eventClock.interrupt()
   }
   syncMoraleAfterAdvance(stepDerivs,snappedIds,wasSynced)
  }
  steadyStateSynced=!orderClockFactory
 }
 // Keep boundary selection and advancement in a small loop, separate from
 // schedule setup, rule compilation and final report materialization.
 const runIntervals=()=>{
  while(state.time<total&&!backupFailed){
   reportProgress()
   if(steps++>=maxEvents){diagnostic('SIMULATION_EVENT_LIMIT',`达到 ${maxEvents} 个积分区间，结果未完成`);break}
   let action=eventClock.suspended||state.config.mowerSourcePlan
    ?eventClock.delay(state.time,nextNativeAction)
    :nextRosterActionHours(state,rates,derivativeRates())
   if(action<=(state.config.mowerSourcePlan?0:EPS)){
    eventClock.interrupt();settle();settleFacilities()
    action=state.config.mowerSourcePlan?nextNativeAction():nextRosterActionHours(state,rates,derivativeRates())
    if(action<=(state.config.mowerSourcePlan?0:EPS)){diagnostic('SIMULATION_SAME_TIME_ACTION','同刻调度未能稳定，结果未完成');break}
   }
   const stepDerivs=derivativeRates()
   currentStepDerivs=stepDerivs
   let dt:number
   if(eventClock.suspended){dt=eventClock.end-state.time}
   else{
    const stepCap=Math.min(maxStepHours,total-state.time,state.time<warmupHours-EPS?warmupHours-state.time:Infinity)
    if(state.config.mowerSourcePlan){
     const next=state.config.mowerPolicy&&action<stepCap?action:stepCap
     dt=nextMoraleEventCapped(eventClock.capDeadlines(state,next),stepDerivs)
    }else{
     dt=nextRosterEventHours(state,rates,true,stepDerivs,stepCap)
    }
   }
   if(!eventClock.suspended&&hasActiveTemporalSkills&&state.time<maxTemporalCapTime){
    dt=eventClock.capSkills(state.time,dt,temporalEntered)
   }
   const rosterDt=dt
   stepZeroFrame=undefined
   stepLastOffset=NaN;stepLastFrame=undefined
   if(stepFrames&&stepFrames.size>0)stepFrames.clear()
   if(production)dt=production.nextStep(dt,stepFrame)
   if(orderClock?.nextStep)dt=orderClock.nextStep(dt,stepFrame)
   if(independentMoraleClock&&!eventClock.suspended&&dt<rosterDt){
    eventClock.suspend(state,rosterDt,action,occupancyRevision,stepDerivs,activeMoraleRatesCache.get(stepDerivs),getMoraleKeys)
   }
   if(!Number.isFinite(dt)||dt<=0||state.time+dt===state.time){diagnostic('SIMULATION_STALLED','无法确定下一个正长度区间');break}
   if(state.time>=warmupHours-EPS)sampleInterval(dt,stepDerivs)
   // The production frame shortcut can reuse start-of-interval morale; clues need the true midpoint.
   observeReceptionClues(dt,undefined,stepDerivs)
   production?.advance(dt,stepFrame(dt/2))
   orderClock?.advance(dt,stepFrame(dt/2))
   advanceMorale(dt,stepDerivs)
   settleFacilities()
   refreshProductRevision()
   const actionDue=state.config.mowerSourcePlan
    ?eventClock.nativeDue(state.time,occupancyRevision,nextNativeAction)
    :Math.abs(dt-action)<=EPS
   if(actionDue){
    eventClock.interrupt()
    const beforeProdMut=production?.getNativeMutationVersion()??0
    const noop=settle()
    if(!noop||orderClock!==undefined||(production!==undefined&&production.getNativeMutationVersion()!==beforeProdMut)){
     settleFacilities()
    }
   }
  }
 }
 runIntervals()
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
 if(recorder)timeline!.finish(report)
 return report
}
