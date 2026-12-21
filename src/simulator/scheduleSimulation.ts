import { eligibleSingleRecoveryTargets, hasSingleRecoverySkill } from '../engine/singleRecoveryEligibility'
import {createSimulationActivityMonitor, type SimulationActivity} from './simulationActivity'
import {isDeferredShiftResolved} from './shiftDeferrals'
import {mowerCoordinationRates} from './mowerCoordinationRates'
import {resolveInventoryProduction} from './inventorySimulation'
import { parseProduct, serializeProduct } from '../domain/mowerProducts'
import {createMowerClueIO} from './mowerNativeClueIO'
import {createReceptionClueTimeline, type ReceptionClueReport} from './receptionClueTimeline'
import {createMowerProductionIO} from './mowerNativeProductionIO'
import {mowerConfirmedRecoveryTargets} from '../scheduler/mowerDormRecovery'
import { createBackupPlanController } from '../scheduler/backupPlans'
import { inventoryOperatorRecords, operatorFor, hasOperatorSkill } from '../domain/operatorContext'
import {createProductionTimeline,assertRunOrderMode,type ProductionOptions,type ProductionReport,type ProductionFrame} from './productionTimeline'
import {createDefaultConfig,createRoom} from '../domain/defaults'
import { isDroneCapacity, resolveDroneCapacity } from '../domain/droneCapacity'
import {OPERATORS,OPERATOR_MAP} from '../domain/operators'
import {compileOperatorInventory,type OwnedOperatorInput} from '../domain/operatorInventory'
import {validateScheduleInventory} from '../scheduler/inventoryValidation'
import type {AppConfig,EfficiencyResources} from '../domain/types'
import {currentMoraleRates} from '../engine/morale'
import {evaluateRecycleEfficiency} from '../engine/supportFacilitySkills'
import {evaluateDormitoryRecovery} from '../engine/dormitoryRecovery'
import {evaluateOperators} from '../engine/operatorRules'
import {buildRiicGlobalContext} from '../engine/globalContext'
import {getTemporalSkillBoundaries} from '../engine/timeDependentSkills'
import type {CompiledSchedule} from '../scheduler/types'
import {compiledScheduleToRuntimeConfig} from '../scheduler/scheduleAdapter'
import {normalizeMowerRecoveryBeds} from '../scheduler/mowerRecoveryBeds'
import {advanceRoster,createRosterRuntime,currentMoraleDerivatives,MORALE_EPSILON,nextRosterEventHours,nextRosterActionHours,settleRoster,type RuntimeState,type RuntimeRates,type RuntimeEvent,type RuntimePosition} from '../scheduler/rosterRuntime'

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
 schedule.assumptions.runOrderSimulationMode='ideal'
 schedule.assumptions.idealRunOrderWakeOnly=!options.experimentalDisableIdealWake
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
  inputs:{schedule:structuredClone(schedule),options:structuredClone(options)},operators:[],rooms:[],events:[],segments:[],diagnostics:[]}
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
  state=createRosterRuntime(runtimeConfig)
  if(runtimeConfig.mowerDeviceTiming)diagnostic('MOWER_IO_CLOCK_MODEL','Mower 每房返回 0.5 秒及无临近任务时的通知检查 1 秒已纳入时间线；识别与其他点击耗时按 0 处理。已完成 run 后仍有同刻任务时，外层单调时钟推进 1 微秒；该适配步长不改任务时刻。')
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
 let cachedDesiredProducts:Record<string,string>={}
 const refreshScheduleCaches=()=>{
  cachedDormRooms=[]
  cachedDormAtmospheres=[]
  cachedRoomById.clear()
  const desired:Record<string,string>={}
  const metadata=schedule.sourceWorkspace.compatibility.facilityMetadata
  const explicitDormAtmosphere=!schedule.assumptions.defaultsApplied.includes('dormAtmosphere')
  for(let i=0;i<schedule.rooms.length;i++){
   const r=schedule.rooms[i]!
   cachedRoomById.set(r.roomId,r)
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
 const refreshSessions=(newEvents:RuntimeEvent[]=[])=>{
  const reset=newEvents.length?new Set<string>():undefined
  if(reset)for(let i=0;i<newEvents.length;i++){const e=newEvents[i]!;if(e.type==='fiammetta')reset.add(e.operators[1]!)}
  const workPositions=getWorkPositions()
  const working=new Map<string,string>()
  for(let i=0;i<workPositions.length;i++){const p=workPositions[i]!;const occ=state.occupants[p.id];if(occ)working.set(occ,p.id)}
  let changed=!sessionsInitialized
  for(const id of entered.keys())if(!working.has(id)){entered.delete(id);changed=true}
  for(const [id,position] of working){
   const revision=state.workPositionChanges?.[id]??0,previous=entered.get(id)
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
  let cachedRecoveryOrderVersion=-1
  let rateRevision=0,cachedRevision=-1,occupancyRevision=0,moraleWriteRevision=0,moraleKeysRevision=0
  let cachedWork:Record<string,number>={},cachedRecovery:Record<string,number>={}
  const rateMoodBand=(value:number|undefined)=>{
   if(value===undefined)return -1
   let band=(value>0?1:0)|(value>=24-EPS?2:0)|(value<=12?4:0)|(value<=18?8:0)|(value<=20?16:0)
   if(Math.abs(value-4)<EPS)band|=32
   if(Math.abs(value-8)<EPS)band|=64
   if(Math.abs(value-12)<EPS)band|=128
   if(Math.abs(value-16)<EPS)band|=256
   if(Math.abs(value-18)<EPS)band|=512
   if(Math.abs(value-20)<EPS)band|=1024
   return band
  }
 let trackedMorale=state.morale,trackedOccupants=state.occupants,trackedBeds=state.bedOccupants,trackedConfig=state.config
 let inSettle=false
 const lastOccKeys:string[]=[],lastOccVals:string[]=[]
 const lastBedKeys:string[]=[],lastBedVals:string[]=[]
 let cachedMoraleKeys:string[]=[]
 const lastMoraleVals:number[]=[],lastMoraleBands:number[]=[]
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
  const m=state.morale
  const nextKeys:string[]=[]
  lastMoraleVals.length=0;lastMoraleBands.length=0
  for(const k in m){
   nextKeys.push(k)
   const v=m[k]!
   lastMoraleVals.push(v)
   lastMoraleBands.push(rateMoodBand(v))
  }
  cachedMoraleKeys=nextKeys
 }
 snapshotStringMap(state.occupants,lastOccKeys,lastOccVals)
 snapshotStringMap(state.bedOccupants,lastBedKeys,lastBedVals)
 snapshotMoraleFull()
 const syncMoraleValues=()=>{
  const m=state.morale
  let anyChanged=false,bandChanged=false
  for(let i=0;i<cachedMoraleKeys.length;i++){
   const v=m[cachedMoraleKeys[i]!]!
   if(v!==lastMoraleVals[i]){
    lastMoraleVals[i]=v
    anyChanged=true
    const band=rateMoodBand(v)
    if(band!==lastMoraleBands[i]){
     lastMoraleBands[i]=band
     bandChanged=true
    }
   }
  }
  if(anyChanged)moraleWriteRevision++
  if(bandChanged)rateRevision++
 }
 const syncMoraleFull=()=>{
  const m=state.morale
  let count=0,keysChanged=false,anyChanged=false,bandChanged=false
  for(const k in m){
   const v=m[k]!
   if(count>=cachedMoraleKeys.length||cachedMoraleKeys[count]!==k){keysChanged=true;break}
   if(v!==lastMoraleVals[count]){
    lastMoraleVals[count]=v
    anyChanged=true
    const band=rateMoodBand(v)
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
 }
 const getMoraleKeys=():readonly string[]=>{
  syncTrackedReferences()
  return cachedMoraleKeys
 }
 let cachedBaseConfig:ReturnType<typeof projectScheduleState>|undefined,cachedBaseConfigRevision=-1
 const ensureBaseConfig=()=>{
  if(!cachedBaseConfig||cachedBaseConfigRevision!==occupancyRevision){
   cachedBaseConfig=projectScheduleState(schedule,state,currentProducts());cachedBaseConfig.operatorRecords=operatorRecords;cachedBaseConfig.jayeElite0=options.jayeElite0;Object.assign(cachedBaseConfig.efficiencyResources,options.efficiencyResources)
   cachedBaseConfigRevision=occupancyRevision
  }
  return cachedBaseConfig
 }
 const getBaseConfig=()=>{
  syncTrackedReferences()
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
  const updateRates=()=>{
   const recoveryOrderVersion=state.mowerSource?.data.recoveryOrderVersion??0
   if(recoveryOrderVersion!==cachedRecoveryOrderVersion){cachedRecoveryOrderVersion=recoveryOrderVersion;rateRevision++}
   syncTrackedReferences()
   refreshProductRevision()
   if(cachedRevision===rateRevision)return
   cachedRevision=rateRevision
   const base=ensureBaseConfig()
   const operatorMorale:Record<string,number>={...state.morale}
   const workOccupants=getWorkOccupants()
   const zeroMoraleOperatorIds:string[]=[]
   for(let i=0;i<workOccupants.length;i++){
    const id=workOccupants[i]
    if(id!==undefined&&(state.morale[id]??24)<=0)zeroMoraleOperatorIds.push(id)
   }
   const c:AppConfig={...base,operatorMorale,zeroMoraleOperatorIds}
   const snapshot=currentMoraleRates(c,{includeDetails:false})
   for(const message of snapshot.unquantified)diagnostic('UNQUANTIFIED_WORK_RATE',message)
   let work=snapshot.rates,atBoundary=false
   let restingIds:Set<string>|undefined
   // Strict mood thresholds use the directional limit in an evaluation copy, never alter physical mood.
   for(const id in c.operatorMorale){
    const m=c.operatorMorale[id]!
    if(Math.abs(m-4)<EPS||Math.abs(m-8)<EPS||Math.abs(m-12)<EPS||Math.abs(m-16)<EPS||Math.abs(m-18)<EPS||Math.abs(m-20)<EPS){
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
   cachedWork={...work,...options.consumptionOverrides};cachedRecovery={}
   const dorms=cachedDormRooms,morale=new Map<string,number>()
   for(const id in c.operatorMorale)morale.set(id,c.operatorMorale[id]!)
   const confirmedTargets=state.mowerSource?mowerConfirmedRecoveryTargets(state.mowerSource.data):undefined
   const presentProviders=new Set<string>()
   for(let index=0;index<dorms.length;index++){
    const room=dorms[index]!
    const ids=c.facilityOperatorIds.dormitories[index]??[],targets=new Map<string,string>(),suppressedSingleProviders=new Set<string>()
    let dormOps:ReturnType<typeof operatorFor>[]|undefined
    const position=(id:string)=>{
     const op=state.mowerSource?.data.operators[id]
     return op?`${op.currentRoom}:${op.currentIndex}:${op.dormPositionVersion}`:`${room.roomId}:${ids.indexOf(id)}`
    }
    for(let j=0;j<ids.length;j++){
     const id=ids[j]!
     if(!hasSingleRecoverySkill(operatorFor(c,id)))continue
     presentProviders.add(id)
     if(!dormOps){
      dormOps=[]
      for(let k=0;k<ids.length;k++){const op=operatorFor(c,ids[k]!);if(op)dormOps.push(op)}
     }
     const candidates=eligibleSingleRecoveryTargets(dormOps as NonNullable<ReturnType<typeof operatorFor>>[],id,other=>morale.get(other)??24).map(op=>op.charId)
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
       target=candidates.sort((a,b)=>morale.get(a)!-morale.get(b)!)[0]
       if(target)automaticRecoveryTargets.set(id,{room:room.roomId,target,providerPosition:position(id),targetPosition:position(target)})
       else automaticRecoveryTargets.delete(id)
      }
     }
     if(target)targets.set(id,target)
    }
    const recovery=evaluateDormitoryRecovery(c,index,morale,cachedDormAtmospheres[index]!,targets,false,suppressedSingleProviders,false)
    for(const [id,rate] of recovery.rates)cachedRecovery[id]=rate
    for(const message of recovery.unquantified)diagnostic('UNQUANTIFIED_RECOVERY',`${room.roomId}: ${message}`)
   }
   for(const provider of automaticRecoveryTargets.keys())if(!presentProviders.has(provider))automaticRecoveryTargets.delete(provider)
   Object.assign(cachedRecovery,options.recoveryOverrides)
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
  }
  const rates:RuntimeRates={workRate:id=>{updateRates();return cachedWork[id]??0},recoveryRate:id=>{updateRates();return cachedRecovery[id]??0},snapshotRates:()=>{updateRates();return {work:cachedWork,recovery:cachedRecovery}},thresholds:()=>RATE_THRESHOLDS}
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
  let derivativeRevision=-1,derivatives:Record<string,number>={}
  const derivativeRates=()=>{
   updateRates()
   if(derivativeRevision!==rateRevision){derivatives=currentMoraleDerivatives(state,rates);derivativeRevision=rateRevision}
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
  appliedBackupSchedule=backups!.schedule
  Object.assign(schedule,appliedBackupSchedule)
  refreshScheduleCaches()
  cachedRevision=-1;derivativeRevision=-1;occupancyRevision++;refreshGroups()
 }
 let backupFailed=false
 const settleUnsafe=()=>{
  // Capture each planning pass: a deduplicated message alone cannot prove
  // whether an already recovered group blocked again later.
  state.diagnostics=state.diagnostics.filter(d=>d.code!=='group-blocked')
  const count=state.events.length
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
  const events=state.events.slice(count)
  for(const [key,episode] of pendingDeferrals)if(isDeferredShiftResolved(episode,events)){
   episode.resolvedAt=state.time;pendingDeferrals.delete(key)
  }
  for(const d of state.diagnostics.filter(d=>d.code==='group-blocked')){
   blockedMessages.set(d.message,d)
   const key=[...blockedMembers.keys()].find(k=>d.message===`${k}: insufficient available candidates or beds; original occupants retained`)
   if(key&&!pendingDeferrals.has(key)){
    const episode={key,operatorIds:[...blockedMembers.get(key)!],blockedAt:state.time}
    deferrals.push(episode);pendingDeferrals.set(key,episode)
   }
  }
  // Occupancy, config, recovery order and morale bands already invalidate the
  // physical rates above. An I/O return by itself changes none of those inputs.
  refreshSessions(events)
 }
 const settle=()=>{
  if(backupFailed)return
  inSettle=true
  try{settleUnsafe()}catch(error){backupFailed=true;diagnostic('BACKUP_EXECUTION_FAILED',error instanceof Error?error.message:String(error))}finally{syncTrackedReferences(true);inSettle=false}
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
 let cachedEvalVersion=-1,cachedZeroMorale='',cachedMoodEffCode=-1,cachedTemporalPhase=''
 let cachedStaticEvalKey=0,cachedFrameRateRev=-1
 let cachedEvaluations:ProductionFrame['evaluations']|undefined
 let cachedGlobalContext:ReturnType<typeof buildRiicGlobalContext>|undefined
 let cachedZeroFrame:ProductionFrame|undefined,cachedZeroFrameTime=NaN,cachedZeroFrameOccRev=-1,cachedZeroFrameMoraleRev=-1,cachedZeroFrameSessionRev=-1,cachedZeroFrameDesired:Record<string,string>|undefined
 const reusableWorkHours=new Map<string,number>()
 const computeMoodEffCode=(lingMood:number,duskMood:number,totterMood:number):number=>
  (lingMood>12?1:0)|(duskMood>12?2:0)|(totterMood<12?4:0)|(Math.floor(Math.max(0,24-totterMood)/4)<<3)
 const computeTemporalPhaseKey=(now:number):string=>{
  let key=''
  for(let i=0;i<temporalEntered.length;i++){
   const entry=temporalEntered[i]!
   if(i>0)key+=','
   key+=entry.id+':'+Math.min(entry.maxBoundary,Math.floor(Math.max(0,now-entry.time)))
  }
  return key
 }
 const frameAt=(offset:number):ProductionFrame=>{
  const base=getBaseConfig()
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
   rateRevision===cachedFrameRateRev&&
   moraleKeysRevision===cachedActiveKeysRev&&
   sessionRevision===cachedZeroFrameSessionRev&&
   cachedDesiredProducts===cachedZeroFrameDesired
  ){
   if(offset===0){
    const moodEffCode=computeMoodEffCode(stateMorale.char_2023_ling??24,stateMorale.char_2015_dusk??24,stateMorale.char_4062_totter??24)
    if(moodEffCode===cachedMoodEffCode){
     const now=state.time
     let evaluations=cachedEvaluations!
     if(hasActiveTemporalSkills){
      const temporalRooms=getTemporalRooms(base)
      if(temporalRooms.length>0){
       const temporalAtCap=now>=maxTemporalCapTime&&cachedTemporalEvalTime>=maxTemporalCapTime
       if(!temporalAtCap){
        const temporalPhaseKey=hasActiveContinuousWarmup?'':computeTemporalPhaseKey(now)
        if(hasActiveContinuousWarmup||temporalPhaseKey!==cachedTemporalPhase||Number.isNaN(cachedTemporalEvalTime)){
         const context=cachedGlobalContext!
         reusableWorkHours.clear()
         for(let i=0;i<temporalEntered.length;i++){
          const entry=temporalEntered[i]!
          reusableWorkHours.set(entry.id,Math.max(0,now-entry.time))
         }
         evaluations={...evaluations}
         for(let i=0;i<temporalRooms.length;i++){
          const room=temporalRooms[i]!
          evaluations[room.id]=evaluateOperators(room,cachedZeroFrame.config,cachedZeroFrame.active,cachedZeroFrame.morale,context,{workHoursByOperator:reusableWorkHours,warmupModel})
         }
         cachedEvaluations=evaluations
         cachedTemporalPhase=temporalPhaseKey
         cachedTemporalEvalTime=now
        }
       }
      }
     }
     const result:ProductionFrame={time:now,config:cachedZeroFrame.config,active:cachedZeroFrame.active,morale:cachedZeroFrame.morale,evaluations,desiredProducts:cachedDesiredProducts,staticEvaluationKey:cachedStaticEvalKey,globalContext:cachedGlobalContext}
     cachedZeroFrame=result;cachedZeroFrameTime=now;cachedZeroFrameMoraleRev=moraleWriteRevision
     return result
    }
   }else if(hasActiveContinuousWarmup){
    const derivative=derivativeRates()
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
      const temporalRooms=getTemporalRooms(base)
      if(temporalRooms.length>0&&!(now>=maxTemporalCapTime&&cachedTemporalEvalTime>=maxTemporalCapTime)){
       const context=cachedGlobalContext!
       reusableWorkHours.clear()
       for(let i=0;i<temporalEntered.length;i++){
        const entry=temporalEntered[i]!
        reusableWorkHours.set(entry.id,Math.max(0,now-entry.time))
       }
       evaluations={...evaluations}
       for(let i=0;i<temporalRooms.length;i++){
        const room=temporalRooms[i]!
        evaluations[room.id]=evaluateOperators(room,cachedZeroFrame.config,cachedZeroFrame.active,cachedZeroFrame.morale,context,{workHoursByOperator:reusableWorkHours,warmupModel})
       }
       cachedEvaluations=evaluations
       cachedTemporalEvalTime=now
      }
      return {time:now,config:cachedZeroFrame.config,active:cachedZeroFrame.active,morale:cachedZeroFrame.morale,evaluations,desiredProducts:cachedDesiredProducts,staticEvaluationKey:cachedStaticEvalKey,globalContext:cachedGlobalContext}
     }
    }
   }
  }
  const workOccupants=getWorkOccupants()
  const presentIds=getPresentIds(base)
  const derivative=offset!==0?derivativeRates():undefined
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
   const occ=workOccupants[i]!
   if((operatorMorale[occ]??0)<=0)zeroMoraleOperatorIds.push(occ)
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
   reusableWorkHours.clear()
   if(hasActiveTemporalSkills){
    for(let i=0;i<temporalEntered.length;i++){
     const entry=temporalEntered[i]!
     reusableWorkHours.set(entry.id,Math.max(0,now-entry.time))
    }
   }
   evaluations={}
   for(let i=0;i<c.rooms.length;i++){
    const room=c.rooms[i]!
    const result=evaluateOperators(room,c,active,morale,context,{workHoursByOperator:reusableWorkHours,warmupModel})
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
    const context=cachedGlobalContext!
    reusableWorkHours.clear()
    for(let i=0;i<temporalEntered.length;i++){
     const entry=temporalEntered[i]!
     reusableWorkHours.set(entry.id,Math.max(0,now-entry.time))
    }
    evaluations={...evaluations}
    for(let i=0;i<temporalRooms.length;i++){
     const room=temporalRooms[i]!
     evaluations[room.id]=evaluateOperators(room,c,active,morale,context,{workHoursByOperator:reusableWorkHours,warmupModel})
    }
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
 let clueMoraleObj:Record<string,number>={},clueMoraleOccRev=-1
 const clueZeroMorale:string[]=[]
 const observeReceptionClues=(dt:number,midpointConfig?:AppConfig)=>{
  const base=getBaseConfig()
  const receptionIds=base.facilityOperatorIds.reception
  if(!base.facilities.reception||receptionIds.length===0){
   receptionClues.observe(base,state.time,state.time+dt)
   return
  }
  let config=midpointConfig
  if(!config){
   const offset=dt/2
   const presentIds=getPresentIds(base)
   const workOccupants=getWorkOccupants()
   const derivative=derivativeRates()
   if(clueMoraleOccRev!==occupancyRevision){clueMoraleObj={};clueMoraleOccRev=occupancyRevision}
   const operatorMorale=clueMoraleObj
   const stateMorale=state.morale
   for(let i=0;i<presentIds.length;i++){
    const id=presentIds[i]!
    const raw=stateMorale[id]
    if(raw!==undefined)operatorMorale[id]=Math.max(0,Math.min(24,raw+(derivative[id]??0)*offset))
   }
   clueZeroMorale.length=0
   for(let i=0;i<workOccupants.length;i++){
    const occ=workOccupants[i]!
    if((operatorMorale[occ]??0)<=0)clueZeroMorale.push(occ)
   }
   config={...base,operatorMorale,zeroMoraleOperatorIds:clueZeroMorale}
  }
  receptionWorkHours.clear()
  for(let i=0;i<receptionIds.length;i++){
   const id=receptionIds[i]!,session=entered.get(id)
   if(session)receptionWorkHours.set(id,Math.max(0,state.time-session.time))
  }
  receptionClues.observe(config,state.time,state.time+dt,receptionWorkHours)
 }
 const efficiencies=(frame:ProductionFrame):Record<string,number>=>{
  const result:Record<string,number>={}
  for(const id in frame.evaluations)result[id]=frame.evaluations[id]!.efficiencyPercent
  if(frame.config.facilities.recycle)result.recycle=evaluateRecycleEfficiency(frame.config,{activeIds:frame.active}).efficiencyPercent
  return result
 }
 production=options.production?createProductionTimeline(schedule,state,options.production,warmupHours,diagnostic,!!state.config.mowerSourcePlan):undefined
 // Real facilities exist before native scheduling first reads a countdown.
 production?.settle(()=>frameAt(0))
 if(production&&state.config.mowerSourcePlan){
  Object.assign(rates,createMowerClueIO(state))
  diagnostic('MOWER_CLUE_OBSERVATION_MODEL','调度观察中的线索交流固定关闭，Party Time 为空，不执行线索待办及交流任务；独立线索产量按固定开启交流计算。')
  Object.assign(rates,createMowerProductionIO(state,production,()=>frameAt(0)))
  diagnostic('MOWER_ORDER_OBSERVATION_MODEL','理想跑单在新单开始时锁定佩佩/可露希尔模式，在普通订单完成时转换但书/龙舌兰收益；保留 Mower 订单读取、任务排序与唤醒，不执行临时换人；常规换班、收取及无人机任务仍按 Mower 时间线执行。')
 }
 const orderClock=orderClockFactory?.(schedule,state,()=>frameAt(0))
 if(orderClock){
  Object.assign(rates,orderClock.rates)
  if(orderClock.diagnostics)for(const issue of orderClock.diagnostics)diagnostic(issue.code,issue.message)
  else diagnostic('DUTY_EXPECTED_ORDER_CALENDAR','期望订单倒计时仅用于理论工休预测；及时收取、无限容量，无完整生产账本、通知、线索或原生等价保证。')
 }
 const settleFacilities=()=>{production?.settle(()=>frameAt(0));orderClock?.settle?.(frameAt(0))}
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
 let idleStats:SimulatedOperator[]=[]
 let permPrimaryStats:SimulatedOperator[]=[]
 let workingEntries:Array<{id:string;s:SimulatedOperator;isMain:boolean}>=[]
 let cachedRoomStatEntries:Array<{id:string;isRecycle:boolean;r:SimulatedRoom;team:SimulatedRoom['teams'][0];hasOccupants:boolean}>=[]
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
  restingStats=[];idleStats=[];permPrimaryStats=[];workingEntries=[]
  for(const [id,s] of stats){
   const p=cachedOccupantToPos.get(id),resting=cachedRestingSet.has(id)
   if(!resting&&p?.permanent&&p.primary===id)permPrimaryStats.push(s)
   if(resting)restingStats.push(s)
   else if(p)workingEntries.push({id,s,isMain:p.primary===id})
   else idleStats.push(s)
  }
  cachedRoomStatEntries=[]
  for(const [id,r] of roomStats){
   const ids=positionsByRoom.get(id)??[]
   ids.sort()
   const hasOccupants=ids.length>0,idKey=ids.join(',')
   let team=r.teams.find(t=>t.operatorIds.join(',')===idKey)
   if(!team){team={operatorIds:ids,hours:0,fraction:0};r.teams.push(team)}
   cachedRoomStatEntries.push({id,isRecycle:id==='recycle',r,team,hasOccupants})
  }
 }
 while(state.time<total&&!backupFailed){
  reportProgress()
  if(steps++>=maxEvents){diagnostic('SIMULATION_EVENT_LIMIT',`达到 ${maxEvents} 个积分区间，结果未完成`);break}
  let action=moraleStep?moraleStep.actionAt-state.time:nextRosterActionHours(state,rates)
  if(action<=(state.config.mowerSourcePlan?0:EPS)){moraleStep=undefined;settle();settleFacilities();action=nextRosterActionHours(state,rates);if(action<=(state.config.mowerSourcePlan?0:EPS)){diagnostic('SIMULATION_SAME_TIME_ACTION','同刻调度未能稳定，结果未完成');break}}
  let dt:number
  if(moraleStep){dt=moraleStep.end-state.time}
  else{
   const stepDerivs=derivativeRates()
   let eventDt:number
   if(state.config.mowerSourcePlan){
    let next=state.config.mowerPolicy?action:Infinity
    const time=state.time
    if(state.nextPlanningTime!==undefined){const d=state.nextPlanningTime-time;if(d>EPS&&d<next)next=d}
    if(state.nextFiammettaCheckTime!==undefined){const d=state.nextFiammettaCheckTime-time;if(d>EPS&&d<next)next=d}
    const deadlines=state.returnDeadlines
    if(deadlines)for(const k in deadlines){const d=deadlines[k]!-time;if(d>EPS&&d<next)next=d}
    eventDt=Math.min(next,nextRosterEventHours(state,rates,false,stepDerivs))
   }else{
    eventDt=nextRosterEventHours(state,rates,true,stepDerivs)
   }
   dt=Math.min(maxStepHours,total-state.time,eventDt,state.time<warmupHours-EPS?warmupHours-state.time:Infinity)
  }
  if(!moraleStep&&hasActiveTemporalSkills){
   for(let i=0;i<temporalEntered.length;i++){
    const entry=temporalEntered[i]!,boundaries=entry.boundaries
    for(let j=0;j<boundaries.length;j++){const delay=boundaries[j]!+entry.time-state.time;if(delay>EPS&&delay<dt)dt=delay}
   }
  }
  if(independentMoraleClock&&!moraleStep){
   const derivative=derivativeRates()
   const keys=getMoraleKeys()
   const ids:string[]=[]
   const values:number[]=[]
   const stateMorale=state.morale
   for(let i=0;i<keys.length;i++){
    const id=keys[i]!
    const d=derivative[id]??0
    if(d!==0){
     const value=Math.max(0,Math.min(24,stateMorale[id]!+d*dt))
     ids.push(id)
     values.push(value<=EPS?0:value>=24-EPS?24:value)
    }
   }
   moraleStep={end:state.time+dt,ids,values,actionAt:state.time+action,occRev:occupancyRevision}
  }
  let zeroFrame:ProductionFrame|undefined
  let lastOffset=NaN,lastFrame:ProductionFrame|undefined
  let frames:Map<number,ProductionFrame>|undefined
  const frame=(offset:number)=>{
   if(offset===0)return zeroFrame??=frameAt(0)
   if(offset===lastOffset&&lastFrame)return lastFrame
   let value=frames?.get(offset)
   if(!value){
    if(zeroFrame&&(!hasActiveContinuousWarmup||(state.time>=maxTemporalCapTime&&cachedTemporalEvalTime>=maxTemporalCapTime))){
     value={time:state.time+offset,config:zeroFrame.config,active:zeroFrame.active,morale:zeroFrame.morale,evaluations:zeroFrame.evaluations,desiredProducts:zeroFrame.desiredProducts,staticEvaluationKey:zeroFrame.staticEvaluationKey,globalContext:zeroFrame.globalContext}
    }else{
     value=frameAt(offset)
    }
    if(lastFrame!==undefined){
     if(!frames){frames=new Map();frames.set(lastOffset,lastFrame)}
     frames.set(offset,value)
    }
    lastOffset=offset;lastFrame=value
   }
   return value
  }
  if(production)dt=production.nextStep(dt,frame)
  if(orderClock?.nextStep)dt=orderClock.nextStep(dt,frame)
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
      stats.set(id,{operatorId:id,operatorName:OPERATOR_MAP.get(id)?.name??id,mainWorkHours:0,substituteWorkHours:0,workHours:0,exhaustedHours:0,restHours:0,idleHours:report.observedHours,permanentPrimaryOccupancyHours:0,workFraction:0,workRestRatio:null,initialMorale,finalMorale:state.morale[id]!})
      statsOccRevision=-1
     }
    }
   }
   const midFrame=frame(dt/2)
   const hasRecycle=!!midFrame.config.facilities.recycle
   const recycleEff=hasRecycle?evaluateRecycleEfficiency(midFrame.config,{activeIds:midFrame.active}).efficiencyPercent:0
   updateStatsIndex()
   for(let i=0;i<permPrimaryStats.length;i++)permPrimaryStats[i]!.permanentPrimaryOccupancyHours!+=dt
   for(let i=0;i<restingStats.length;i++)restingStats[i]!.restHours+=dt
   for(let i=0;i<idleStats.length;i++)idleStats[i]!.idleHours+=dt
   let stepDerivatives:Record<string,number>|undefined
   const stateMorale=state.morale
   for(let i=0;i<workingEntries.length;i++){
    const entry=workingEntries[i]!,s=entry.s
    if((stateMorale[entry.id]??0)<=0&&((stepDerivatives??=derivativeRates())[entry.id]??0)<=0)s.exhaustedHours+=dt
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
  observeReceptionClues(dt)
  production?.advance(dt,frame(dt/2))
  orderClock?.advance(dt,frame(dt/2))
  advanceRoster(state,dt,rates,derivativeRates())
  if(moraleStep&&Math.abs(state.time-moraleStep.end)<=EPS){
   state.time=moraleStep.end
   const {ids,values}=moraleStep
   const stateMorale=state.morale
   for(let i=0;i<ids.length;i++)stateMorale[ids[i]!]=values[i]!
   moraleStep=undefined
  }
  syncMoraleValues()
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
 report.operators=[...stats.values()].map(s=>({...s,initialMorale:initial[s.operatorId]??s.initialMorale,finalMorale:state.morale[s.operatorId]!,workFraction:report.observedHours?s.workHours/report.observedHours:0,workRestRatio:s.restHours>EPS?s.workHours/s.restHours:null}))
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
