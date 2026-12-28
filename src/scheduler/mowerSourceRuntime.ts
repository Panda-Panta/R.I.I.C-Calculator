import {classifyClosedMowerWait,MowerWait,validMowerClock} from './mowerExecutionClock'
import {mowerInitialStaffingBlocked} from './mowerInitialStaffing'
import {isMowerFiammetta,mowerInitialMorale} from './mowerInitialMorale'
import {MowerBackupRecoveryBlocked} from './mowerBackupDepartureRecovery'
import {parkMowerBackupDepartureRecovery,parkMowerPreviewRecovery,resumeMowerPreviewRecovery,nextMowerPreviewRecoveryObservation,type MowerPreviewRecoveryWait} from './mowerPreviewRecoveryWait'
import {previewMowerBackupRecoveryRetry} from './mowerPreviewRecoveryAdmission'
import {mowerVerifiedRecoveryDependencyReturn,mowerRecoveryDependencyProofs} from './mowerRecoveryDependency'
import {mowerOrdinaryCoordinationNeeded,mowerPendingExhaust} from './mowerExhaustPolicy'
import {hasSingleRecoverySkill} from '../engine/singleRecoveryEligibility'
import {retainMowerFailedTask,resumeMowerFailedTasks} from './mowerTaskFailure'
import {syncMowerReplacementChecks,runMowerReplacementCheck,invalidateMowerReplacementChecks,mowerReplacementCheckLastSyncHadTargets,type MowerReplacementCheckOptions} from './mowerReplacementCheck'
import {rememberMowerGroupTargets,prepareMowerGroupExecutionTargets,relocateAndCheckMowerGroupTargets,enforceMowerGroupTargets,completeMowerGroupConfirmation,cancelMowerReleasedGroupTargets} from './mowerGroupConfirmation'
import {mowerGroupShiftPredecessors,MowerGroupPredecessorBlocked} from './mowerGroupPredecessors'
import {mowerArrangementGroupTransitions,normalizeMowerSharedArrangement,commitMowerGroupShifts} from './mowerSharedGroups'
import {mergeMowerBackupRefreshRule} from './mowerBackupRefresh'
import {executeMowerReload} from './mowerReload'
import {MowerExitError,MowerRecognizeError,MowerShiftPreviewError,MowerRoomArrangementDeferred,rethrowMowerInfraFatal} from './mowerNativeErrors'
import {executeMowerTodoTask,type MowerTodoTaskState} from './mowerTodoTask'
import {executeMowerClueNew,runMowerClueFlow,setMowerPartyTime,type MowerClueLifecycleState} from './mowerClueLifecycle'
import {collectMowerInfraNotification,collectMowerTodoList} from './mowerNotification'
import {bridgeMowerNativeIO,type MowerNativeIOYield} from './mowerRunOrderBridge'
import {planDefaultRunOrder,type RunOrderPlanningState,type RunOrderPlanningSeam,type RunOrderGenerator} from './mowerRunOrderPlanning'
import {executeMowerRunOrderStartup,mowerStartupMoodSignature,canReuseMowerStartupMood} from './mowerRunOrderStartup'
import {executeMowerArrangementOrderTail,executeMowerRunOrderTail,mowerOrderReadDispatchTasks,mowerOrderReadPriorityTasks,nextMowerOrderReadTask} from './mowerRunOrderTail'
// Headless adapter for pinned default Mower task decisions.
// Source: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
// Physical room reads come from the RIIC simulation; reservations and observations stay separate.
// Trade runner recognition extends the pinned source list with U-Official for this app.
import {mowerPlanEntries} from './mowerPlanOrder'
import {initializeMowerAlphaMoodLimits} from './mowerMoodLimits'
import {scheduleMowerTasks,protectMowerSupportSwaps,type MowerTaskSchedulingOptions} from './mowerTaskScheduling'
import {deferMowerAlphaDorm} from './mowerAlphaTaskProtection'
import {mowerRegisteredDormPeers,planMowerAlphaDormFill} from './mowerAlphaCandidates'
import {fillMowerAlphaEmptyDorms} from './mowerAlphaDormPlanning'
import {deferMowerArrangementRetry} from './mowerArrangementRetry'
import {mowerRefreshTradingSpec,refreshMowerRunOrderTime} from './mowerRunOrderRefresh'
import {MowerArrangementError} from './mowerArrangementError'
import {OPERATOR_MAP} from '../domain/operators'
import {allSlotReplacements,isTradeRunOrderOperator} from '../domain/shiftRunPolicy'
import type {BackupTiming} from './backupPlans'
import type {RuntimeState,RuntimeRates,RuntimeConfig} from './rosterRuntime'
import {nextRosterMoraleEventHours,rosterMoraleEpoch} from './rosterMorale'
import {hasObservedFullMood,MowerOperatorState,type MowerGroupBinding} from './mowerOperatorState'
import {MowerSchedulingData,MowerDormState} from './mowerSchedulingData'
import {MowerTask,MowerTaskQueue,MOWER_TASK_TYPES as T,toMowerMicros,fromMowerMicros,isMowerRunOrderTask,type MowerTaskPlan} from './mowerTaskQueue'
import {executeMowerTaskArrangementSteps,type MowerRoomReturn,type MowerBackupResult} from './mowerTaskExecutor'
import {projectMowerArrangements,invalidateMowerDormTime,mowerUpdateDetail,mowerRefreshDormTime,mowerCorrectDorm,mowerSettledIdleBed,mowerRoomReadIndexes,shouldMowerReadMood,mowerHasMeasuredDormDeparture} from './mowerObservations'
import {mowerIsDormReplacement,planMowerCorrection,prepareMowerCorrectionRecovery,refreshMowerDerivedCorrection,type MowerCorrectionMeta} from './mowerCorrection'
import {planMowerOrdinary,mowerGetRestingPlan,mowerTryReorder,mowerPlanningHasNearTask} from './mowerOrdinaryPlanning'
import {planMowerMetadata,mowerRestUnitKey} from './mowerMetadata'
import {mowerReplacementDependencyNames,mowerReplacementReservations,planMowerPreferredReplacementRestore,mowerCoordinationRequestFulfilled} from './mowerReplacementCoordination'
import {reconcileMowerUrgentRecovery,mowerUrgentPendingSupporters,recordMowerUrgentSupport,recordMowerUrgentRecovery,inheritMowerUrgentRecovery} from './mowerUrgentRecovery'
import {validateMowerCoordinationSupport} from './mowerAlphaExhaustSupport'
import {planMowerExhaustSupport} from './mowerExhaustPlanning'
import {selectMowerFiaTarget,mowerFiaReadyMicros,mowerFiaTargetsFull} from './mowerFiammetta'
import {prepareMowerDormSelection,mowerArrangementReadIndexes} from './mowerSelection'
import {prepareMowerShiftCycle,recordMowerDormAdmissionSingle,type MowerShiftModel} from './mowerShiftCycle'
import {checkpointMowerShift,originalMowerShift,rollbackMowerShift} from './mowerShiftJournal'
import {prepareMowerRunEntry,nextMowerRunRecoveryMicros} from './mowerRunLifecycle'
import {ensureMowerDormRecovery} from './mowerDormRecovery'
import {normalizeMowerRecoveryBeds} from './mowerRecoveryBeds'
import {mowerDormCapacityAllows,mowerMayHaveConditionalBeds} from './mowerDormCapacity'
import {mowerUnfinishedReturnMembers,splitMowerRecoveryTask} from './mowerGroupRecovery'
import {mowerMandatoryReleaseNames,prepareMowerRelease} from './mowerRelease'
import {MowerPhysicalRooms} from './mowerPhysicalRooms'
import {nextMowerMoodPlanningWake,nextOwnedMowerMoodPlanningWake,type MowerPlanningWake} from './mowerPlanningWake'
import {mowerProtectedShift,prepareMowerShiftBeds} from './mowerShiftProtection'
import {mowerForcedWorkGroups,mowerHeldRestGroups,MowerForcedRestBlocked,syncMowerBackupGroupTasks} from './mowerBackupGroupTasks'
export interface MowerBackupContext {appendEmptyTask:boolean;restoreOnDeactivate:boolean;customTimeMicros?:number}
export interface MowerPhysicalMutationEpochs {
 /** Internal simulation only. External order clocks can mutate operator identities. */
 privateRoster?:boolean
 occ:number
 bed:number
 morale:number
 config:number
}
const mowerPhysicalMutationEpochsMap=new WeakMap<RuntimeState,MowerPhysicalMutationEpochs>()
export function getMowerPhysicalMutationEpochs(s:RuntimeState):MowerPhysicalMutationEpochs {
 let e=mowerPhysicalMutationEpochsMap.get(s)
 if(!e){e={occ:0,bed:0,morale:0,config:0};mowerPhysicalMutationEpochsMap.set(s,e)}
 return e
}
export function getMowerPhysicalMutationEpoch(s:RuntimeState):number {
 const e=mowerPhysicalMutationEpochsMap.get(s)
 return e?e.occ+e.bed+e.morale+e.config:0
}
function bumpMowerAllPhysicalEpochs(s:RuntimeState):void {
 const e=getMowerPhysicalMutationEpochs(s)
 e.occ++;e.bed++;e.morale++;e.config++
}
function bumpMowerMoraleEpoch(s:RuntimeState):void {
 getMowerPhysicalMutationEpochs(s).morale++
}
export interface MowerSourceRuntime {
 lastArrangedRoom?:string
 arrangementOrderReadDone?:boolean
 startupRunOrderCheckPending?:boolean
 startupMoodObservations?:Record<string,string>
 waitingRecovery?:MowerPreviewRecoveryWait[]
 initialStaffingPending?:boolean
 waitingGroupShifts?:{task:MowerTask;predecessors:readonly MowerTask[]}[]
 waitingGroupNames?:Set<string>
 backupGroupTaskState?:{issued:Set<string>;held:Set<string>}
 data:MowerSchedulingData;queue:MowerTaskQueue;config:RuntimeConfig;initial:boolean;firstInit:boolean;error?:boolean
 activeTask?:MowerTask;lastTodoMicros?:number|null;lastClueMicros?:number|null;partyTimeMicros?:number|null;droneTimeMicros?:number|null;reloadTimeMicros?:number|null;baseRunAborted?:boolean
 runFlags?:{planned:boolean;todoTask:boolean;collectNotification:boolean}
 execution?:{task:MowerTask;steps:Generator<MowerRoomReturn,boolean,void>;wakeMicros:number;intent:MowerTaskPlan;data:MowerSchedulingData;lastBoundary?:MowerRoomReturn;positions?:Record<string,[string,number]>}
 phaseExecution?:{steps:Generator<MowerRoomReturn,void,void>;wakeMicros:number;skipPlanning:boolean;previewNoop?:boolean;startup?:true}
 runReturn?:{wakeMicros:number;finishFallback:boolean}
 conditionWakeMicros?:number
 planningWake?:MowerPlanningWake;planningMoodRefreshNames?:string[]
 lastTrainMoodReadMicros?:number;lastWakeMicros?:number;trace:{timeMicros:number;type:string;plan:MowerTaskPlan;metadata:string}[]
}
const slotIndex=(id:string)=>Number(id.slice(id.lastIndexOf('_')+1))
const isConfiguredTradeRoom=(config:RuntimeConfig,room:string)=>config.runOrderPolicies?.some(policy=>policy.roomId===room)??false
const hasOwnKeys=(obj:Record<string,unknown>|undefined):boolean=>{if(!obj)return false;for(const _ in obj)return true;return false}
const EMPTY_STRING_SET:ReadonlySet<string>=new Set()
const EMPTY_NUMBER_ARRAY:readonly number[]=[]
const EMPTY_GROUP_TRANSITIONS:Record<string,boolean>={}
const TRUE_EXHAUST_ROOMS:ReadonlySet<string>=new Set(['central'])
const HALF_HOUR_MICROS=toMowerMicros(.5)
const TWO_HOUR_MICROS=toMowerMicros(2)
const TWO_HALF_HOUR_MICROS=toMowerMicros(2.5)

interface ReplacementSyncCache {
 valid:boolean
 emptyFastPath:boolean
 data:MowerSchedulingData
 opsRef:readonly MowerOperatorState[]
 config:RuntimeConfig
 initial:boolean
 products:Readonly<Record<string,string|null>>|undefined
 refreshDrainedLen:number
 nextDueTaskMicros:number
 nextActiveCheckMicros:number
 hasActiveCheck:boolean
 wgLen:number
 wrLen:number
 busySize:number
 resProdRepSize:number
 resProdBedSize:number
 exclSize:number
 syncEpoch:number
 posMutationEpoch:number
 idleDormRefreshEpoch:number
 physMutEpoch:number
 opCount:number
 taskCount:number
 tasks:MowerTask[]
 taskTimes:number[]
 taskFlags:number[]
 taskRevs:number[]
 taskPlans:MowerTaskPlan[]
}
interface PlanningWakeCache {
 time:number
 data:MowerSchedulingData
 rates:RuntimeRates
 occupants:Record<string,string>
 syncEpoch:number
 posEpoch:number
 physMutEpoch:number
 moraleEpoch:number
 workRef:Readonly<Record<string,number>>
 wake:MowerPlanningWake|undefined
}
interface ReadAgentMoodCache {
 data:MowerSchedulingData
 freshCovers:boolean
 syncEpoch:number
 posEpoch:number
 lastTrain:number|undefined
 opCount:number
 nextStaleMicros:number
}
interface EmptyCorrectionCache {
 data:MowerSchedulingData
 syncEpoch:number
 posEpoch:number
 idleEpoch:number
 opCount:number
 exclSize:number
 estSize:number
 validUntilMicros:number
}
interface FailedResumeCache {
 valid:boolean
 data:MowerSchedulingData
 opsRef:readonly MowerOperatorState[]
 config:RuntimeConfig
 products:Readonly<Record<string,string|null>>|undefined
 syncEpoch:number
 planMutEpoch:number
 posMutationEpoch:number
 physMutEpoch:number
 hasNonEmptySets:boolean
 busySize:number
 exclSize:number
 resProdRepSize:number
 resProdBedSize:number
 backupGroupTasksLen:number
 planCondLen:number
 planCondVals:boolean[]
 opCount:number
 groupShiftCount:number
 groupShiftKeys:string[]
 groupShiftVals:boolean[]
 resCount:number
 tasks:MowerTask[]
 taskFailures:unknown[]
 taskPlans:MowerTaskPlan[]
 taskExps:Record<string,string>[]
 taskTrans:Record<string,boolean>[]
 taskFlags:number[]
 failedCount:number
 failedFailures:unknown[]
 obsData?:MowerSchedulingData
 obsOpsRef?:readonly MowerOperatorState[]
 obsCount:number
 obsOps:MowerOperatorState[]
 obsTimes:(number|null)[]
}
interface CoordForecastCacheEntry {
 posEpoch:number
 state:RuntimeState
 source:MowerSourceRuntime
 config:RuntimeConfig
 opCount:number
 ops:readonly MowerOperatorState[]
 moods:number[]
 occupants:Record<string,string>
 bedOccupants:Record<string,string>
 morale:Record<string,number>
 runtimeState:RuntimeState
}
const coordForecastCache=new WeakMap<MowerSchedulingData,CoordForecastCacheEntry>()
const coordBedSlotsScratch=new Set<string>()
const failedObsSeenScratch=new Set<string>()
interface SourcePerfCache {
 physicalRooms?:MowerPhysicalRooms
 syncEpoch:number
 physicalEpoch:number
 planMutEpoch:number
 physEpochsState?:RuntimeState
 physEpochs?:MowerPhysicalMutationEpochs
 lastProjectedData?:MowerSchedulingData
 lastProjectedPhysicalEpoch:number
 lastProjectedOccBedCfgEpoch:number
 lastProjectedPosEpoch:number
 lastProjectedExclSize:number
 lastProjectedOcc?:Record<string,string>
 lastProjectedBedOcc?:Record<string,string>
 highOpsData?:MowerSchedulingData
 highOps?:MowerOperatorState[]
 highOpsNonDorm?:Uint8Array
 lastTaskProjData?:MowerSchedulingData
 lastTaskProjPlanMutEpoch:number
 lastReturnDeadlines?:Record<string,number>
 projShiftOnCount:number
 projShiftOnTasks:MowerTask[]
 projShiftOnTimes:number[]
 projShiftOnPlans:MowerTaskPlan[]
 groupShiftsReadyData?:MowerSchedulingData
 onRoomChangedState?:RuntimeState
 onRoomChanged?:(changed:MowerOperatorState,started?:boolean)=>void
 boundState?:RuntimeState
 boundRates?:RuntimeRates
 skipFn?:()=>void
 dependencyReturnFn?:(data:MowerSchedulingData,retained:MowerTask,candidate:MowerTask,pending:readonly MowerTask[])=>boolean
 onSolverExceptionFn?:(error:unknown)=>void
 isDormReplacementFn?:(n:string)=>boolean
 isMasteryBusyFn?:(n:string)=>boolean
 onSolverBlockedFn?:(names:string[])=>void
 coordRatesFn?:(projected:MowerSchedulingData)=>{work:Readonly<Record<string,number>>;recovery:Readonly<Record<string,number>>}|undefined
 workSlotsPos?:RuntimeConfig['positions']
 workSlotsLen:number
 workSlotsSet?:Set<string>
 bedSlotsRef?:RuntimeConfig['beds']
 bedSlotsLen:number
 bedSlotsSet?:Set<string>
 bedRoomsSet?:Set<string>
 ptValid:boolean
 ptData?:MowerSchedulingData
 ptTasksRef?:MowerTask[]
 ptTasksLen:number
 ptHasNonEmpty:boolean
 ptTasks:MowerTask[]
 ptExpRefs:Record<string,string>[]
 repSync?:ReplacementSyncCache
 failedResume?:FailedResumeCache
 planningWake?:PlanningWakeCache
 arrangementBase?:{intent:MowerTaskPlan;data:MowerSchedulingData;bindings:readonly string[];transitions:Record<string,boolean>}
 readMood?:ReadAgentMoodCache
 emptyCorr?:EmptyCorrectionCache
}
const sourcePerfMap=new WeakMap<MowerSourceRuntime,SourcePerfCache>()
function getSourcePerf(source:MowerSourceRuntime):SourcePerfCache {
 let perf=sourcePerfMap.get(source)
 if(!perf){perf={syncEpoch:0,physicalEpoch:0,planMutEpoch:0,lastProjectedPhysicalEpoch:-1,lastProjectedOccBedCfgEpoch:-1,lastProjectedPosEpoch:-1,lastProjectedExclSize:-1,lastTaskProjPlanMutEpoch:-1,projShiftOnCount:-1,projShiftOnTasks:[],projShiftOnTimes:[],projShiftOnPlans:[],workSlotsLen:-1,bedSlotsLen:-1,ptValid:false,ptTasksLen:-1,ptHasNonEmpty:false,ptTasks:[],ptExpRefs:[]};sourcePerfMap.set(source,perf)}
 return perf
}
function getCachedPhysEpochs(s:RuntimeState,perf:SourcePerfCache):MowerPhysicalMutationEpochs {
 if(perf.physEpochsState===s&&perf.physEpochs)return perf.physEpochs
 const e=getMowerPhysicalMutationEpochs(s)
 perf.physEpochsState=s
 perf.physEpochs=e
 return e
}
function getCachedPhysMutEpoch(s:RuntimeState,perf:SourcePerfCache):number {
 const e=getCachedPhysEpochs(s,perf)
 return e.occ+e.bed+e.morale+e.config
}
function getCachedOccBedCfgEpoch(s:RuntimeState,perf:SourcePerfCache):number {
 const e=getCachedPhysEpochs(s,perf)
 return e.occ+e.bed+e.config
}
function markSyncDirty(source:MowerSourceRuntime):void {
 getSourcePerf(source).syncEpoch++
}
function markPhysicalDirty(source:MowerSourceRuntime):void {
 const perf=getSourcePerf(source)
 perf.syncEpoch++
 perf.physicalEpoch++
}
function isReservingOrFailedTask(t:MowerTask):boolean {
 return !!(t.executionFailure||t.executionRetained||t.backupShiftActive||t.productShiftLocked||t.dormRecoveryRestore.length||t.urgentRecoveryReservedNames.length||t.urgentRecoveryReservedSlots.length||hasOwnKeys(t.groupShiftExpected))
}
function tryResumeFailedTasks(s:RuntimeState,source:MowerSourceRuntime,perf:SourcePerfCache):boolean {
 const queue=source.queue,tasks=queue.tasks,tLen=tasks.length
 let hasFailed=false
 for(let i=0;i<tLen;i++){
  const t=tasks[i]!
  if(t.executionFailure&&!t.replacementCheck){hasFailed=true;break}
 }
 if(!hasFailed)return false
 const data=source.data,curPhysMutEpoch=getCachedPhysMutEpoch(s,perf),ops=data.operatorList()
 const c=perf.failedResume
 if(
  c!==undefined&&
  c.valid&&
  c.data===data&&
  c.opsRef===ops&&
  c.config===s.config&&
  c.products===s.mowerFacilityProducts&&
  c.posMutationEpoch===data.posMutationEpoch&&
  c.planMutEpoch===perf.planMutEpoch&&
  c.physMutEpoch===curPhysMutEpoch&&
  (!c.hasNonEmptySets||c.syncEpoch===perf.syncEpoch)&&
  c.busySize===data.busyRestingNames.size&&
  c.exclSize===data.excludedCandidates.size&&
  c.resProdRepSize===data.reservedProductReplacements.size&&
  c.resProdBedSize===data.reservedProductBeds.size&&
  c.backupGroupTasksLen===data.backupGroupTasks.length&&
  c.opCount===ops.length
 ){
  let match=true
  if(c.backupGroupTasksLen>0){
   const conds=data.planConditions
   if(conds.length!==c.planCondLen){match=false}
   else{
    const cVals=c.planCondVals
    for(let i=0;i<conds.length;i++)if(conds[i]!==cVals[i]){match=false;break}
   }
  }
  if(match){
   const gs=data.groupShiftState
   let gsCount=0
   for(const k in gs){
    if(gsCount>=c.groupShiftCount||c.groupShiftKeys[gsCount]!==k||c.groupShiftVals[gsCount]!==gs[k]){match=false;break}
    gsCount++
   }
   if(match&&gsCount!==c.groupShiftCount)match=false
  }
  if(match){
   const cTasks=c.tasks,cFails=c.taskFailures,cPlans=c.taskPlans,cExps=c.taskExps,cTrans=c.taskTrans,cFlags=c.taskFlags,cResCount=c.resCount
   let rIdx=0
   for(let i=0;i<tLen;i++){
    const t=tasks[i]!
    if(!isReservingOrFailedTask(t))continue
    if(rIdx>=cResCount){match=false;break}
    const flags=(t.executionRetained?1:0)|(t.backupShiftActive?2:0)|(t.productShiftLocked?4:0)|(t.dormRecoveryRestore.length?8:0)|(t.urgentRecoveryReservedNames.length?16:0)|(t.urgentRecoveryReservedSlots.length?32:0)
    if(t!==cTasks[rIdx]||t.executionFailure!==cFails[rIdx]||t.plan!==cPlans[rIdx]||t.groupShiftExpected!==cExps[rIdx]||t.groupShiftTransitions!==cTrans[rIdx]||flags!==cFlags[rIdx]){match=false;break}
    rIdx++
   }
   if(match&&rIdx!==cResCount)match=false
  }
  if(match){
   const obsOps=c.obsOps,obsTimes=c.obsTimes,obsLen=c.obsCount
   for(let i=0;i<obsLen;i++){
    const op=obsOps[i]!
    const ts=op.moodIsPrediction?null:(op.timeStampMicros??null)
    if(ts!==obsTimes[i]){match=false;break}
   }
  }
  if(match)return false
 }
 const resumed=resumeMowerFailedTasks(s,data,queue)
 if(resumed){
  if(perf.failedResume)perf.failedResume.valid=false
  perf.planMutEpoch++
  return true
 }
 const postTasks=queue.tasks,postLen=postTasks.length
 let cacheable=true
 for(let i=0;i<postLen;i++){
  const t=postTasks[i]!
  const f=t.executionFailure
  if(!f||t.replacementCheck)continue
  if(t.waitingForcedRest||f.reason.startsWith('组员尚未确认回满心情')||f.reason.startsWith('需要回满的主班心情尚未满足要求')){cacheable=false;break}
 }
 if(!cacheable){
  if(perf.failedResume)perf.failedResume.valid=false
  return false
 }
 let entry=perf.failedResume
 if(!entry){
  entry={
   valid:false,data,opsRef:ops,config:s.config,products:s.mowerFacilityProducts,
   syncEpoch:0,planMutEpoch:0,posMutationEpoch:0,physMutEpoch:0,hasNonEmptySets:false,
   busySize:0,exclSize:0,resProdRepSize:0,resProdBedSize:0,backupGroupTasksLen:0,planCondLen:0,planCondVals:[],opCount:0,
   groupShiftCount:0,groupShiftKeys:[],groupShiftVals:[],
   resCount:0,tasks:[],taskFailures:[],taskPlans:[],taskExps:[],taskTrans:[],taskFlags:[],
   failedCount:0,failedFailures:[],
   obsCount:0,obsOps:[],obsTimes:[],
  }
  perf.failedResume=entry
 }
 const postOps=data.operatorList()
 const sameObsSource=entry.obsData===data&&entry.obsOpsRef===postOps
 entry.data=data;entry.opsRef=postOps;entry.config=s.config;entry.products=s.mowerFacilityProducts
 entry.syncEpoch=perf.syncEpoch;entry.planMutEpoch=perf.planMutEpoch;entry.posMutationEpoch=data.posMutationEpoch;entry.physMutEpoch=curPhysMutEpoch
 const busySize=data.busyRestingNames.size,exclSize=data.excludedCandidates.size
 const resProdRepSize=data.reservedProductReplacements.size,resProdBedSize=data.reservedProductBeds.size
 entry.busySize=busySize;entry.exclSize=exclSize;entry.resProdRepSize=resProdRepSize;entry.resProdBedSize=resProdBedSize
 entry.hasNonEmptySets=(busySize|exclSize|resProdRepSize|resProdBedSize)!==0
 entry.backupGroupTasksLen=data.backupGroupTasks.length
 if(entry.backupGroupTasksLen>0){
  const conds=data.planConditions
  entry.planCondLen=conds.length
  for(let i=0;i<conds.length;i++)entry.planCondVals[i]=conds[i]!
 }else{
  entry.planCondLen=0
 }
 entry.opCount=postOps.length
 let gsCount=0
 const gs=data.groupShiftState
 for(const k in gs){entry.groupShiftKeys[gsCount]=k;entry.groupShiftVals[gsCount]=gs[k]!;gsCount++}
 entry.groupShiftCount=gsCount
 let rIdx=0,fIdx=0,sameFailures=sameObsSource
 const prevFailedCount=entry.failedCount,prevFailedFailures=entry.failedFailures
 for(let i=0;i<postLen;i++){
  const t=postTasks[i]!
  if(!isReservingOrFailedTask(t))continue
  entry.tasks[rIdx]=t;entry.taskFailures[rIdx]=t.executionFailure;entry.taskPlans[rIdx]=t.plan
  entry.taskExps[rIdx]=t.groupShiftExpected;entry.taskTrans[rIdx]=t.groupShiftTransitions
  entry.taskFlags[rIdx]=(t.executionRetained?1:0)|(t.backupShiftActive?2:0)|(t.productShiftLocked?4:0)|(t.dormRecoveryRestore.length?8:0)|(t.urgentRecoveryReservedNames.length?16:0)|(t.urgentRecoveryReservedSlots.length?32:0)
  rIdx++
  const f=t.executionFailure
  if(f&&!t.replacementCheck){
   if(sameFailures&&(fIdx>=prevFailedCount||prevFailedFailures[fIdx]!==f))sameFailures=false
   prevFailedFailures[fIdx]=f
   fIdx++
  }
 }
 if(fIdx!==prevFailedCount)sameFailures=false
 entry.resCount=rIdx
 entry.failedCount=fIdx
 if(entry.tasks.length>rIdx){entry.tasks.length=rIdx;entry.taskFailures.length=rIdx;entry.taskPlans.length=rIdx;entry.taskExps.length=rIdx;entry.taskTrans.length=rIdx}
 if(prevFailedFailures.length>fIdx)prevFailedFailures.length=fIdx
 if(sameFailures){
  const obsOps=entry.obsOps,obsTimes=entry.obsTimes,obsLen=entry.obsCount
  for(let i=0;i<obsLen;i++){
   const op=obsOps[i]!
   obsTimes[i]=op.moodIsPrediction?null:(op.timeStampMicros??null)
  }
 }else{
  failedObsSeenScratch.clear()
  let obsCount=0
  const opMap=data.operators
  for(let i=0;i<fIdx;i++){
   const f=prevFailedFailures[i] as {snapshot:{observations:Record<string,unknown>}}
   const obs=f.snapshot.observations
   for(const name in obs){
    if(failedObsSeenScratch.has(name))continue
    const op=opMap[name]
    if(!op)continue
    failedObsSeenScratch.add(name)
    entry.obsOps[obsCount]=op
    entry.obsTimes[obsCount]=op.moodIsPrediction?null:(op.timeStampMicros??null)
    obsCount++
   }
  }
  failedObsSeenScratch.clear()
  if(entry.obsOps.length>obsCount)entry.obsOps.length=obsCount
  entry.obsCount=obsCount
  entry.obsData=data
  entry.obsOpsRef=postOps
 }
 entry.valid=true
 return false
}
function hasDiagnostic(s:RuntimeState,code:string):boolean {
 const ds=s.diagnostics
 for(let i=0;i<ds.length;i++)if(ds[i]!.code===code)return true
 return false
}
function peekNextOrderReadTask(queue:MowerTaskQueue,nowMicros:number,options?:MowerTaskSchedulingOptions):MowerTask|undefined {
 const tasks=queue.tasks
 for(let i=0;i<tasks.length;i++){
  const t=tasks[i]!
  if(t.executionFailure)continue
  if(t.type!==T.REFRESH_TIME)return t
  return nextMowerOrderReadTask(queue,nowMicros,options)
 }
 return undefined
}
function namesContains(names:readonly string[],value:string):boolean {
 for(let i=0;i<names.length;i++)if(names[i]===value)return true
 return false
}
function planContainsName(plan:MowerTaskPlan|undefined,name:string):boolean {
 if(!plan)return false
 for(const room in plan){
  const row=plan[room]!
  for(let i=0;i<row.length;i++)if(row[i]===name)return true
 }
 return false
}
function findFirstTask(queue:MowerTaskQueue,ignoreRunOrders:boolean):MowerTask|undefined {
 const tasks=queue.tasks
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  if(task.executionFailure)continue
  if(ignoreRunOrders&&(task.type===T.RUN_ORDER||task.type===T.REFRESH_TIME))continue
  return task
 }
 return undefined
}
const roomSlotNamesCache=new Map<string,string[]>()
const groupReturnKeyCache=new Map<string,string>()
const slotReturnKeyCache=new Map<string,string>()
const INDEX_SEQUENCES:readonly (readonly number[])[]=[[],[0],[0,1],[0,1,2],[0,1,2,3],[0,1,2,3,4]]
function getRoomIndexSequence(len:number):readonly number[] {
 if(len<INDEX_SEQUENCES.length)return INDEX_SEQUENCES[len]!
 const out=new Array<number>(len)
 for(let i=0;i<len;i++)out[i]=i
 return out
}
function getGroupReturnKey(group:string):string {
 let k=groupReturnKeyCache.get(group)
 if(k===undefined){
  // Group names are user-defined and can change between runs of a warm worker.
  if(groupReturnKeyCache.size>=256)groupReturnKeyCache.clear()
  k='group:'+group
  groupReturnKeyCache.set(group,k)
 }
 return k
}
function getSlotReturnKey(room:string,index:number):string {
 const slot=index>=0?getRoomSlots(room,index+1)[index]!:room+'_'+index
 let k=slotReturnKeyCache.get(slot)
 if(k===undefined){k='slot:'+slot;slotReturnKeyCache.set(slot,k)}
 return k
}
function getRoomSlots(room:string,minLen:number):string[] {
 let slots=roomSlotNamesCache.get(room)
 if(!slots){
  const len=minLen>5?minLen:5
  slots=new Array<string>(len)
  const prefix=room+'_'
  for(let i=0;i<len;i++)slots[i]=prefix+i
  roomSlotNamesCache.set(room,slots)
 }else if(slots.length<minLen){
  const prefix=room+'_'
  for(let i=slots.length;i<minLen;i++)slots.push(prefix+i)
 }
 return slots
}
const confirmTargetIsBedScratch:boolean[]=[]
const confirmConcreteNamesScratch:string[]=[]
function replacementRosterUnchanged(cache:ReplacementSyncCache,s:RuntimeState,source:MowerSourceRuntime):boolean {
 const data=source.data
 if(!cache.valid||cache.data!==data||cache.config!==s.config||cache.initial!==source.initial||cache.posMutationEpoch!==data.posMutationEpoch)return false
 const ops=data.operatorList()
 return cache.opsRef===ops&&ops.length===cache.opCount
}
function isReplacementSyncCacheValid(cache:ReplacementSyncCache,s:RuntimeState,source:MowerSourceRuntime,perf:SourcePerfCache):boolean {
 if(!replacementRosterUnchanged(cache,s,source))return false
 const data=source.data
 const tasks=source.queue.tasks,tLen=tasks.length
 if(cache.emptyFastPath){
  for(let i=0;i<tLen;i++)if(tasks[i]!.replacementCheck)return false
  return true
 }
 if(cache.products!==s.mowerFacilityProducts||cache.syncEpoch!==perf.syncEpoch)return false
 if(cache.idleDormRefreshEpoch!==data.idleDormRefreshEpoch||cache.physMutEpoch!==getCachedPhysMutEpoch(s,perf))return false
 if(data.nowMicros>=cache.nextDueTaskMicros)return false
 if(data.pendingGroupTransitions!==EMPTY_GROUP_TRANSITIONS&&hasOwnKeys(data.pendingGroupTransitions))return false
 if((s.config.mowerSourceRules?.refreshDrained.length??0)!==cache.refreshDrainedLen)return false
 if((source.waitingGroupShifts?.length??0)!==cache.wgLen||(source.waitingRecovery?.length??0)!==cache.wrLen)return false
 if(data.busyRestingNames.size!==cache.busySize||data.reservedProductReplacements.size!==cache.resProdRepSize||data.reservedProductBeds.size!==cache.resProdBedSize||data.excludedCandidates.size!==cache.exclSize)return false
 if(tLen!==cache.taskCount)return false
 for(let i=0;i<tLen;i++){
  const t=tasks[i]!
  if(t!==cache.tasks[i]||t.timeMicros!==cache.taskTimes[i]||t.plan!==cache.taskPlans[i])return false
  const flags=(t.executionFailure?1:0)|(t.backupShiftActive?2:0)|(t.executionRetained?4:0)|(t.replacementCheck?8:0)
  if(flags!==cache.taskFlags[i])return false
  if((t.replacementCheck?.revision??-1)!==cache.taskRevs[i])return false
 }
 return true
}
/** Check the live queue once per call. Never reuse a verdict across an I/O
 * boundary, an observation callback or a caller's edits to task objects. */
function plainMowerQueue(s:RuntimeState,source:MowerSourceRuntime,perf:SourcePerfCache,checkReplacements:boolean):boolean {
 const data=source.data
 if(source.initial||source.activeTask||data.pendingGroupTransitions!==EMPTY_GROUP_TRANSITIONS||
    !source.waitingGroupNames||source.waitingGroupNames.size||source.waitingGroupShifts?.length||
    source.waitingRecovery?.length||data.waitingRecoveryNames.size)return false
 // This is the same empty-target case as syncReplacementChecks. A single
 // newly queued check, failed task or unconfirmed group requires the full path.
 if(checkReplacements&&data.alpha&&(!perf.repSync?.emptyFastPath||!replacementRosterUnchanged(perf.repSync,s,source)))return false
 const tasks=source.queue.tasks
 let same=perf.ptValid&&perf.ptData===data&&perf.ptTasksRef===tasks&&perf.ptTasksLen===tasks.length
 let previous=-Infinity
 for(let i=0;i<tasks.length;i++){
  const t=tasks[i]!
  if(t.executionFailure||t.replacementCheck||t.exhaustSupport||t.type===T.EXHAUST_OFF||
     t.timeMicros<previous||hasOwnKeys(t.groupShiftExpected))return false
  previous=t.timeMicros
  if(same&&(t!==perf.ptTasks[i]||t.groupShiftExpected!==perf.ptExpRefs[i]))same=false
 }
 // A caller can replace the array and later restore a previously seen array.
 // Record the same task identities the ordinary transition scan would retain.
 if(!same)recordPendingGroupTransitions(source,perf,EMPTY_GROUP_TRANSITIONS)
 return true
}
function captureReplacementSyncCache(s:RuntimeState,source:MowerSourceRuntime,perf:SourcePerfCache,emergencyFrozen:boolean):void {
 const data=source.data
 const ops=data.operatorList()
 const tasks=source.queue.tasks,tLen=tasks.length,nowMicros=data.nowMicros
 let hasAnyCheck=false,hasActiveCheck=false,nextActiveCheckMicros=Infinity
 for(let i=0;i<tLen;i++){
  const t=tasks[i]!
  if(t.replacementCheck){
   hasAnyCheck=true
   if(!t.executionFailure){
    hasActiveCheck=true
    if(t.timeMicros<nextActiveCheckMicros)nextActiveCheckMicros=t.timeMicros
   }
  }
 }
 const emptyFastPath=!hasAnyCheck&&!emergencyFrozen&&!mowerReplacementCheckLastSyncHadTargets(data)&&!data.hasMultiGroup()
 if(!emptyFastPath&&data.pendingGroupTransitions!==EMPTY_GROUP_TRANSITIONS&&hasOwnKeys(data.pendingGroupTransitions)){
  if(perf.repSync)perf.repSync.valid=false
  return
 }
 let c=perf.repSync
 if(!c){
  c={
   valid:false,emptyFastPath:false,data,opsRef:ops,config:s.config,initial:source.initial,products:s.mowerFacilityProducts,
   refreshDrainedLen:0,nextDueTaskMicros:Infinity,nextActiveCheckMicros:Infinity,hasActiveCheck:false,wgLen:0,wrLen:0,
   busySize:0,resProdRepSize:0,resProdBedSize:0,exclSize:0,syncEpoch:0,posMutationEpoch:0,idleDormRefreshEpoch:0,physMutEpoch:0,opCount:0,
   taskCount:0,tasks:[],taskTimes:[],taskFlags:[],taskRevs:[],taskPlans:[],
  }
  perf.repSync=c
 }
 c.emptyFastPath=emptyFastPath
 c.valid=true
 c.data=data;c.opsRef=ops;c.config=s.config;c.initial=source.initial
 c.posMutationEpoch=data.posMutationEpoch
 c.opCount=ops.length
 c.hasActiveCheck=hasActiveCheck
 c.nextActiveCheckMicros=nextActiveCheckMicros
 if(emptyFastPath)return
 let nextDueTaskMicros=Infinity
 const cTasks=c.tasks,taskTimes=c.taskTimes,taskFlags=c.taskFlags,taskRevs=c.taskRevs,taskPlans=c.taskPlans
 for(let i=0;i<tLen;i++){
  const t=tasks[i]!
  cTasks[i]=t
  taskTimes[i]=t.timeMicros
  taskPlans[i]=t.plan
  taskFlags[i]=(t.executionFailure?1:0)|(t.backupShiftActive?2:0)|(t.executionRetained?4:0)|(t.replacementCheck?8:0)
  taskRevs[i]=t.replacementCheck?.revision??-1
  if(!t.replacementCheck&&t.timeMicros>nowMicros&&t.timeMicros<nextDueTaskMicros&&hasOwnKeys(t.plan))nextDueTaskMicros=t.timeMicros
 }
 if(cTasks.length>tLen){cTasks.length=tLen;taskPlans.length=tLen}
 c.products=s.mowerFacilityProducts
 c.refreshDrainedLen=s.config.mowerSourceRules?.refreshDrained.length??0
 c.nextDueTaskMicros=nextDueTaskMicros
 c.wgLen=source.waitingGroupShifts?.length??0
 c.wrLen=source.waitingRecovery?.length??0
 c.busySize=data.busyRestingNames.size
 c.resProdRepSize=data.reservedProductReplacements.size
 c.resProdBedSize=data.reservedProductBeds.size
 c.exclSize=data.excludedCandidates.size
 c.syncEpoch=perf.syncEpoch
 c.idleDormRefreshEpoch=data.idleDormRefreshEpoch
 c.physMutEpoch=getCachedPhysMutEpoch(s,perf)
 c.taskCount=tLen
}
function clonePlan(plan:MowerTaskPlan):MowerTaskPlan {
 const out:MowerTaskPlan={}
 for(const room in plan)out[room]=plan[room]!.slice()
 return out
}
function capturePositions(data:MowerSchedulingData):Record<string,[string,number]> {
 const out:Record<string,[string,number]>=Object.create(null),list=data.operatorList()
 for(let i=0;i<list.length;i++){const op=list[i]!;out[op.name]=[op.currentRoom,op.currentIndex]}
 return out
}
function hasEmptyDormOrFillTask(data:MowerSchedulingData,tasks:readonly MowerTask[]):boolean {
 for(let i=0;i<tasks.length;i++){
  const t=tasks[i]!
  if(t.type===T.FILL_DORM&&t.timeMicros<=data.nowMicros&&!t.arrangementRetryRoom&&!t.dormRecoveryRestore.length&&!t.productShiftLocked&&!t.backupShiftActive&&!t.strictMoodLimit)return true
 }
 const dorms=data.dorms
 for(let i=0;i<dorms.length;i++){
  const b=dorms[i]!
  if(!b.name&&data.effectiveFreeSlot(b)&&!data.currentOperator(b.position[0],b.position[1]))return true
 }
 return false
}
function hasTaskReservations(data:MowerSchedulingData,tasks:readonly MowerTask[]):boolean {
 if(data.busyRestingNames.size||data.reservedProductReplacements.size||data.reservedProductBeds.size||data.backupGroupTasks.length)return true
 for(let i=0;i<tasks.length;i++){
  const t=tasks[i]!
  if(t.retainsExecution||t.urgentRecoveryReservedNames.length||t.urgentRecoveryReservedSlots.length||hasOwnKeys(t.groupShiftExpected)||t.productShiftLocked||t.backupShiftActive||t.dormRecoveryRestore.length)return true
 }
 return false
}
function urgentPendingSupporters(tasks:readonly MowerTask[]):ReadonlySet<string> {
 for(let i=0;i<tasks.length;i++)if(tasks[i]!.urgentRecoverySupportNames.length)return mowerUrgentPendingSupporters(tasks)
 return EMPTY_STRING_SET
}
const workSlotSetCache=new WeakMap<RuntimeConfig['positions'],{len:number;set:Set<string>}>()
function getWorkSlotSet(positions:RuntimeConfig['positions'],perf?:SourcePerfCache):Set<string>{
 const len=positions.length
 if(perf&&perf.workSlotsPos===positions&&perf.workSlotsLen===len&&perf.workSlotsSet)return perf.workSlotsSet
 const cached=workSlotSetCache.get(positions)
 if(cached&&cached.len===len){
  if(perf){perf.workSlotsPos=positions;perf.workSlotsLen=len;perf.workSlotsSet=cached.set}
  return cached.set
 }
 const set=new Set<string>()
 for(let i=0;i<len;i++){const p=positions[i]!;if(!p.dormitory)set.add(p.id)}
 workSlotSetCache.set(positions,{len,set})
 if(perf){perf.workSlotsPos=positions;perf.workSlotsLen=len;perf.workSlotsSet=set}
 return set
}
const bedSlotSetCache=new WeakMap<RuntimeConfig['beds'],{len:number;set:Set<string>;rooms:Set<string>}>()
function getBedSlotInfo(beds:RuntimeConfig['beds'],perf?:SourcePerfCache):{set:Set<string>;rooms:Set<string>}{
 const len=beds.length
 if(perf&&perf.bedSlotsRef===beds&&perf.bedSlotsLen===len&&perf.bedSlotsSet&&perf.bedRoomsSet)return {set:perf.bedSlotsSet,rooms:perf.bedRoomsSet}
 const cached=bedSlotSetCache.get(beds)
 if(cached&&cached.len===len){
  if(perf){perf.bedSlotsRef=beds;perf.bedSlotsLen=len;perf.bedSlotsSet=cached.set;perf.bedRoomsSet=cached.rooms}
  return cached
 }
 const set=new Set<string>(),rooms=new Set<string>()
 for(let i=0;i<len;i++){const b=beds[i]!;set.add(b.id);rooms.add(b.roomId)}
 const entry={len,set,rooms}
 bedSlotSetCache.set(beds,entry)
 if(perf){perf.bedSlotsRef=beds;perf.bedSlotsLen=len;perf.bedSlotsSet=set;perf.bedRoomsSet=rooms}
 return entry
}
const validIdleCache=new WeakMap<string[],{len:number;valid:string[];set:Set<string>}>()
function getValidAvailableIdleEntry(arr:string[]|undefined):{valid:string[];set:Set<string>}|undefined{
 if(!arr||!arr.length)return undefined
 const len=arr.length,cached=validIdleCache.get(arr)
 if(cached&&cached.len===len)return cached
 const valid:string[]=[],set=new Set<string>()
 for(let i=0;i<len;i++){const n=arr[i]!;if(OPERATOR_MAP.has(n)){valid.push(n);set.add(n)}}
 const entry={len,valid,set}
 validIdleCache.set(arr,entry)
 return entry
}
interface CompiledOpSpec {
 name:string
 nativeName:string
 room:string
 index:number
 group:string
 replacement:string[]
 groupBindings:MowerGroupBinding[]
 operatorType:'high'|'low'
 restingPriority:'high'|'low'|'standby'
 workaholic:boolean
 exhaustRequire:boolean
 restInFull:boolean
 lowerLimit:number
 upperLimit:number
 restMoodLimit:boolean
 refreshOrderRooms:[boolean,string[]]
 workshop:boolean
 singleRecoveryManager:boolean
}
interface CompiledDormSpec {
 id:string
 roomId:string
 index:number
 autoFree:boolean
}
interface CompiledMakeDataTemplate {
 isAlpha:boolean
 sourcePlan:RuntimeConfig['mowerSourcePlan']
 orderedSourcePlan:RunOrderPlanningState['plan']
 rules:RuntimeConfig['mowerSourceRules']
 singleRecNames:RuntimeConfig['mowerSingleRecoverySkillNames']
 positionsLen:number
 bedsLen:number
 idleLen:number
 dormOrder:RuntimeConfig['mowerDormOrder']
 restMoodLimits:Record<string,number>|undefined
 planRows:Record<string,string[]>
 opSpecs:CompiledOpSpec[]
 opSpecNames:Set<string>
 runOrderRoomNames:string[]
 dormSpecs:CompiledDormSpec[]
 refreshTradingNames:string[]
 lowPrioritySet:Set<string>|undefined
 workaholicSet:Set<string>|undefined
 exhaustRequireSet:Set<string>|undefined
 restInFullSet:Set<string>|undefined
 singleRecSet:Set<string>|undefined
 positionByPrimary:Map<string,RuntimeConfig['positions'][number]>
}
const makeDataTemplateCache=new WeakMap<RuntimeConfig,CompiledMakeDataTemplate>()
function getCompiledMakeDataTemplate(config:RuntimeConfig):CompiledMakeDataTemplate {
 const isAlpha=!!config.mowerAlpha
 const rules=config.mowerSourceRules!
 const idleLen=config.idleOperators?.length??0
 const restMoodLimits=config.mowerPolicy?.restMoodLimits
 const cached=makeDataTemplateCache.get(config)
 if(
  cached!==undefined&&
  cached.isAlpha===isAlpha&&
  cached.sourcePlan===config.mowerSourcePlan&&
  cached.rules===rules&&
  cached.singleRecNames===config.mowerSingleRecoverySkillNames&&
  cached.positionsLen===config.positions.length&&
  cached.bedsLen===config.beds.length&&
  cached.idleLen===idleLen&&
  cached.dormOrder===config.mowerDormOrder&&
  cached.restMoodLimits===restMoodLimits
 ){
  return cached
 }
 const entries=mowerPlanEntries(config.mowerSourcePlan!)
 const source:Record<string,typeof entries[number][1]>={}
 const primary=new Set<string>()
 const planRows:Record<string,string[]>={}
 for(let i=0;i<entries.length;i++){
  const [room,slots]=entries[i]!
  source[room]=slots
  const row=new Array<string>(slots.length)
  for(let j=0;j<slots.length;j++){
   const agent=slots[j]!.agent
   row[j]=agent
   if(agent!==''&&agent!=='Free'&&agent!=='Current')primary.add(agent)
  }
  planRows[room]=row
 }
 const positionByPrimary=new Map<string,RuntimeConfig['positions'][number]>()
 const cfgPositions=config.positions
 for(let i=0;i<cfgPositions.length;i++){
  const p=cfgPositions[i]!
  if(!positionByPrimary.has(p.primary))positionByPrimary.set(p.primary,p)
 }
 const rawRefreshTrading=rules.refreshTrading
 const refreshTradingNames:string[]=rawRefreshTrading&&rawRefreshTrading.length?rawRefreshTrading.map(entry=>OPERATOR_MAP.get(entry)?.name??entry):[]
 const lowPrioritySet=rules.lowPriority.length?new Set(rules.lowPriority):undefined
 const workaholicSet=rules.workaholic.length?new Set(rules.workaholic):undefined
 const exhaustRequireSet=rules.exhaustRequire.length?new Set(rules.exhaustRequire):undefined
 const restInFullSet=rules.restInFull.length?new Set(rules.restInFull):undefined
 const standbySet=rules.standby&&rules.standby.length?new Set(rules.standby):undefined
 const singleRecSet=config.mowerSingleRecoverySkillNames===undefined?undefined:new Set(config.mowerSingleRecoverySkillNames)
 const opSpecs:CompiledOpSpec[]=[]
 const opSpecNames=new Set<string>()
 const addSpec=(name:string,room='',index=-1,group='',replacement:string[]=[],groupBindings:MowerGroupBinding[]=[])=>{
  if(name===''||name==='Free'||name==='Current'||opSpecNames.has(name))return
  opSpecNames.add(name)
  const position=positionByPrimary.get(name)
  const opRec=OPERATOR_MAP.get(name)
  const nativeName=opRec?.name??name
  const restLimit=restMoodLimits?.[name]
  const operatorType:'high'|'low'=primary.has(name)&&!!room?'high':'low'
  const workaholic=workaholicSet?.has(name)??false
  const exhaustRequire=exhaustRequireSet?.has(name)??false
  const restInFull=restInFullSet?.has(name)??false
  const workshop=nativeName==='年'||nativeName==='司霆惊蛰'||nativeName==='九色鹿'
  let restingPriority:'high'|'low'|'standby'=(lowPrioritySet?.has(name)||!room)?'low':'high'
  if(standbySet?.has(name)&&operatorType==='high'&&(isAlpha||!!group)&&!room.startsWith('dorm')&&!workaholic&&!exhaustRequire&&!restInFull&&(isAlpha||!workshop)){
   restingPriority='standby'
  }
  opSpecs.push({
   name,nativeName,room,index,group,replacement,groupBindings,operatorType,restingPriority,
   workaholic,exhaustRequire,restInFull,
   lowerLimit:position?.lowerLimit??0,
   upperLimit:position?.upperLimit??restLimit??24,
   restMoodLimit:!!restLimit,
   refreshOrderRooms:mowerRefreshTradingSpec(nativeName,refreshTradingNames),
   workshop,
   singleRecoveryManager:singleRecSet!==undefined?singleRecSet.has(name):hasSingleRecoverySkill(opRec),
  })
 }
 for(let i=0;i<entries.length;i++){
  const [room,slots]=entries[i]!
  for(let index=0;index<slots.length;index++){const p=slots[index]!;addSpec(p.agent,room,index,p.group,p.replacement.slice(),p.groupBindings)}
 }
 for(let i=0;i<entries.length;i++){
  const slots=entries[i]![1]
  for(let index=0;index<slots.length;index++){
   const p=slots[index]!
   if(OPERATOR_MAP.get(p.agent)?.name==='菲亚梅塔')continue
   const rep=p.replacement
   for(let j=0;j<rep.length;j++)addSpec(rep[j]!)
   const bindings=p.groupBindings
   if(bindings)for(let j=0;j<bindings.length;j++){const brep=bindings[j]!.replacement;for(let k=0;k<brep.length;k++)addSpec(brep[k]!)}
  }
 }
 if(config.idleOperators)for(let i=0;i<config.idleOperators.length;i++)addSpec(config.idleOperators[i]!)
 const runOrderRoomNames:string[]=[]
 for(let i=0;i<entries.length;i++){
  const [room,slots]=entries[i]!
  if(!room.startsWith('room'))continue
  let isRo=false
  for(let j=0;j<slots.length&&!isRo;j++){
   const slot=slots[j]!,rep=allSlotReplacements(slot.replacement,slot.groupBindings)
   for(let k=0;k<rep.length;k++){
    const id=rep[k]!
    if(isTradeRunOrderOperator(id)&&((OPERATOR_MAP.get(id)?.name??id)!=='U-Official'||isConfiguredTradeRoom(config,room))){isRo=true;break}
   }
  }
  if(isRo)runOrderRoomNames.push(room)
 }
 normalizeMowerRecoveryBeds(config)
 let dormSpecs:CompiledDormSpec[]
 if(isAlpha){
  const roomOrder=(config.mowerDormOrder??['dormitory_1','dormitory_2','dormitory_3','dormitory_4']).filter(option=>!option.endsWith('_low'))
  const roomOrderMap=new Map<string,number>()
  for(let i=0;i<roomOrder.length;i++)roomOrderMap.set(roomOrder[i]!,i)
  const managed=config.beds.filter(b=>b.managedRecovery!==false)
  managed.sort((a,b)=>(roomOrderMap.get(a.roomId)??-1)-(roomOrderMap.get(b.roomId)??-1)||slotIndex(a.id)-slotIndex(b.id))
  dormSpecs=new Array<CompiledDormSpec>(managed.length)
  for(let i=0;i<managed.length;i++){
   const b=managed[i]!,idx=slotIndex(b.id),slotDef=source[b.roomId]?.[idx]
   let hasFree=slotDef?.replacement.includes('Free')??false
   if(!hasFree&&slotDef?.groupBindings){
    const gb=slotDef.groupBindings
    for(let j=0;j<gb.length;j++){if(gb[j]!.replacement.includes('Free')){hasFree=true;break}}
   }
   dormSpecs[i]={id:b.id,roomId:b.roomId,index:idx,autoFree:hasFree}
  }
 }else{
  const managed=config.beds.filter(b=>b.managedRecovery!==false).sort((a,b)=>Number(b.vip)-Number(a.vip))
  dormSpecs=managed.map(b=>({id:b.id,roomId:b.roomId,index:slotIndex(b.id),autoFree:false}))
 }
 const tpl:CompiledMakeDataTemplate={
  isAlpha,sourcePlan:config.mowerSourcePlan,orderedSourcePlan:source,rules,singleRecNames:config.mowerSingleRecoverySkillNames,
  positionsLen:config.positions.length,bedsLen:config.beds.length,idleLen,dormOrder:config.mowerDormOrder,restMoodLimits,
  planRows,opSpecs,opSpecNames,runOrderRoomNames,dormSpecs,refreshTradingNames,lowPrioritySet,workaholicSet,exhaustRequireSet,restInFullSet,singleRecSet,positionByPrimary,
 }
 makeDataTemplateCache.set(config,tpl)
 return tpl
}
export function makeMowerSchedulingData(s:RuntimeState,previous?:{data:MowerSchedulingData}):MowerSchedulingData {
 const config=s.config,tpl=getCompiledMakeDataTemplate(config),rules=config.mowerSourceRules!,operators:Record<string,MowerOperatorState>={}
 const prevOps=previous?.data.operators
 const initialMoraleCfg=config.initialMorale
 const restMoodLimitsCfg=config.mowerPolicy?.restMoodLimits
 const isAlpha=tpl.isAlpha
 const initMoraleMap=s.initialMorale??=(s.initialMorale={})
 const opSpecs=tpl.opSpecs
 for(let i=0;i<opSpecs.length;i++){
  const sp=opSpecs[i]!,name=sp.name
  let m=s.morale[name]
  if(m===undefined){m=mowerInitialMorale(name,initialMoraleCfg?.[name]??24);s.morale[name]=m}
  if(initMoraleMap[name]===undefined)initMoraleMap[name]=m
  const old=prevOps?.[name]
  const op=new MowerOperatorState({name,nativeName:sp.nativeName,room:sp.room,index:sp.index,group:sp.group,replacement:sp.replacement.length?sp.replacement.slice():[],groupBindings:sp.groupBindings,operatorType:sp.operatorType,restingPriority:sp.restingPriority,workaholic:sp.workaholic,exhaustRequire:sp.exhaustRequire,restInFull:sp.restInFull,lowerLimit:sp.lowerLimit,upperLimit:sp.upperLimit,restMoodLimit:sp.restMoodLimit,mood:old?.mood??24,timeStampMicros:old?.timeStampMicros,depletionRate:old?.depletionRate,currentRoom:old?.currentRoom??'',currentIndex:old?.currentIndex??-1,dormPositionVersion:old?.dormPositionVersion,dormRecoveryRoom:old?.dormRecoveryRoom,dormRecoveryIndex:old?.dormRecoveryIndex,dormRecoveryFixed:old?.dormRecoveryFixed,restingFromTrain:old?.restingFromTrain,idleRestCheck:old?.idleRestCheck})
  op.refreshOrderRooms=sp.refreshOrderRooms
  op.workshop=sp.workshop
  op.singleRecoveryManager=sp.singleRecoveryManager
  if(old){op.temporaryDormFill=old.temporaryDormFill;op.dormMoodFallback=old.dormMoodFallback;op.dormMoodPeers={...old.dormMoodPeers};op.restMoodReleaseLimit=old.restMoodReleaseLimit;op.moodIsPrediction=old.moodIsPrediction}
  operators[name]=op
 }
 if(prevOps){
  for(const name in prevOps){
   if(operators[name]||name===''||name==='Free'||name==='Current')continue
   let m=s.morale[name]
   if(m===undefined){m=mowerInitialMorale(name,initialMoraleCfg?.[name]??24);s.morale[name]=m}
   if(initMoraleMap[name]===undefined)initMoraleMap[name]=m
   const old=prevOps[name]!,position=tpl.positionByPrimary.get(name),opRec=OPERATOR_MAP.get(name),nativeName=opRec?.name??name,restLimit=restMoodLimitsCfg?.[name]
   const op=new MowerOperatorState({name,nativeName,room:'',index:-1,group:'',replacement:[],groupBindings:[],operatorType:'low',restingPriority:'low',workaholic:tpl.workaholicSet?.has(name)??false,exhaustRequire:tpl.exhaustRequireSet?.has(name)??false,restInFull:tpl.restInFullSet?.has(name)??false,lowerLimit:position?.lowerLimit??0,upperLimit:position?.upperLimit??restLimit??24,restMoodLimit:!!restLimit,mood:old.mood,timeStampMicros:old.timeStampMicros,depletionRate:old.depletionRate,currentRoom:old.currentRoom,currentIndex:old.currentIndex,dormPositionVersion:old.dormPositionVersion,dormRecoveryRoom:old.dormRecoveryRoom,dormRecoveryIndex:old.dormRecoveryIndex,dormRecoveryFixed:old.dormRecoveryFixed,restingFromTrain:old.restingFromTrain,idleRestCheck:old.idleRestCheck})
   op.refreshOrderRooms=mowerRefreshTradingSpec(nativeName,tpl.refreshTradingNames)
   op.workshop=nativeName==='年'||nativeName==='司霆惊蛰'||nativeName==='九色鹿'
   op.singleRecoveryManager=tpl.singleRecSet!==undefined?tpl.singleRecSet.has(name):hasSingleRecoverySkill(opRec)
   op.temporaryDormFill=old.temporaryDormFill;op.dormMoodFallback=old.dormMoodFallback;op.dormMoodPeers={...old.dormMoodPeers};op.restMoodReleaseLimit=old.restMoodReleaseLimit;op.moodIsPrediction=old.moodIsPrediction
   operators[name]=op
  }
 }
 // Operators.refresh_run_order_rooms preserves only still eligible rooms.
 const runOrderRooms:MowerSchedulingData['runOrderRooms']={}
 if(config.mowerRunOrderEnabled!==false&&!config.mowerMaintenanceRunOrderPaused){
  const roNames=tpl.runOrderRoomNames
  for(const room of roNames)runOrderRooms[room]=previous?.data.runOrderRooms[room]??{}
 }
 let dorms:MowerDormState[]
 if(isAlpha){
  const oldBeds=new Map<string,MowerDormState>()
  if(previous){
   const prevDorms=previous.data.dorms
   for(let i=0;i<prevDorms.length;i++){const b=prevDorms[i]!;oldBeds.set(b.position[0]+'_'+b.position[1],b)}
  }
  const specs=tpl.dormSpecs
  dorms=new Array<MowerDormState>(specs.length)
  for(let i=0;i<specs.length;i++){
   const sp=specs[i]!,old=oldBeds.get(sp.id)
   dorms[i]=new MowerDormState([sp.roomId,sp.index],old?.name??'',old?.timeMicros,sp.autoFree)
  }
 }else if(previous?.data.dorms){
  dorms=previous.data.dorms
 }else{
  const specs=tpl.dormSpecs
  dorms=new Array<MowerDormState>(specs.length)
  for(let i=0;i<specs.length;i++){const sp=specs[i]!;dorms[i]=new MowerDormState([sp.roomId,sp.index])}
 }
 const planCopy:Record<string,string[]>={}
 for(const room in tpl.planRows)planCopy[room]=tpl.planRows[room]!.slice()
 const data=new MowerSchedulingData({backupGroupTasks:s.mowerShiftModel?.groupTasks??previous?.data.backupGroupTasks,backupExplicitTasks:s.mowerShiftModel?.explicitTasks??previous?.data.backupExplicitTasks,dormIsolation:config.mowerDormIsolation,alpha:config.mowerAlpha,priorityReplacement:rules.priorityReplacement,freeRoomExclusions:rules.freeRoomExclusions,standbyNames:rules.standby,dormOrder:config.mowerDormOrder,plan:planCopy,operators,dorms,runOrderRooms,nowMicros:toMowerMicros(s.time),policy:{restingThreshold:config.mowerPolicy!.restingThreshold,groupRestingThresholds:config.mowerPolicy?.groupRestingThresholds,rescueThreshold:config.mowerPolicy?.rescueThreshold??.75},freeRoom:config.mowerPolicy?.freeRoom,groupRestInFullOnMoodGap:config.mowerPolicy?.groupRestInFullOnMoodGap,groupMoodGapMaxExtraWaitHours:config.mowerPolicy?.groupMoodGapMaxExtraWaitHours,groupMoodGapExclusions:config.mowerPolicy?.groupMoodGapExclusions,groupMoodGapThresholdMinutes:config.mowerPolicy?.groupMoodGapThresholdMinutes,groupShiftState:previous?.data.groupShiftState,groupRecoveryFullMembers:previous?.data.groupRecoveryFullMembers,urgentRecoverySupporters:previous?.data.urgentRecoverySupporters,groupRecoveryReturnMicros:previous?.data.groupRecoveryReturnMicros,mergeIntervalMinutes:config.mowerPolicy?.mergeIntervalMinutes,powerPlantCount:config.mowerPolicy?.powerPlantCount,planConditions:previous?.data.planConditions,backupGroup:previous?.data.backupGroup,partyTime:config.mowerServices?.enableParty===false?undefined:previous?.data.partyTime,restingPriorityNames:config.mowerPolicy?.opeRestingPriority,freeBlacklist:config.freeBlacklist,excludedCandidates:new Set(config.excludedCandidates),recentShiftOnByRestUnit:previous?.data.recentShiftOnByRestUnit})
 if(mowerPhysicalMutationEpochsMap.get(s)?.privateRoster)data._usePrivateRoster()
 if(data.alpha){
  let prevLimits:Record<string,number>|undefined
  if(prevOps){
   prevLimits={}
   for(const name in prevOps)prevLimits[name]=prevOps[name]!.upperLimit
  }
  initializeMowerAlphaMoodLimits(data,rules.lingMode,config.mowerMoodLimits,prevLimits??{})
 }
 if(data.alpha&&config.mowerInitialMorale?.fromUpperLimit){
  const explicit=new Set(config.mowerInitialMorale.explicitOperators)
  for(const name in operators){
   const op=operators[name]!
   if(!prevOps?.[op.name]&&!explicit.has(op.name)&&!isMowerFiammetta(op.name)){
    s.morale[op.name]=op.upperLimit
    op.mood=op.upperLimit
    initMoraleMap[op.name]=op.upperLimit
   }
  }
 }
 const prevGroupDorms=previous?.data.groupDorms
 if(prevGroupDorms&&prevGroupDorms.length){
  for(let i=0;i<data.groupDorms.length;i++){
   const bed=data.groupDorms[i]!
   for(let j=0;j<prevGroupDorms.length;j++){
    const old=prevGroupDorms[j]!
    if(old.position[0]===bed.position[0]&&old.position[1]===bed.position[1]){bed.name=old.name;bed.timeMicros=old.timeMicros;break}
   }
  }
 }
 if(data.alpha&&previous)commitMowerGroupShifts(data,{})
 data.adjustForRunOrders=config.mowerTaskScheduling?.adjustForRunOrders
 data.unregisteredIdleNames=config.availableIdleOperators??[]
 data.waitingRecoveryNames=new Set(previous?.data.waitingRecoveryNames)
 data.dormMoodEstimates=new Map(previous?.data.dormMoodEstimates);data.idleDormSearchExhausted=previous?.data.idleDormSearchExhausted??false;data.idleDormSearchStoppedAtMicros=previous?.data.idleDormSearchStoppedAtMicros
 data.reservedProductReplacements=previous?.data.reservedProductReplacements??new Set();data.reservedProductBeds=previous?.data.reservedProductBeds??new Map();data.emergencyDormAgents=previous?.data.emergencyDormAgents??new Set()
 bumpMowerAllPhysicalEpochs(s)
 return data
}
function syncPendingGroupTransitions(source:MowerSourceRuntime,force=false,existingPerf?:SourcePerfCache):void {
 const perf=existingPerf??getSourcePerf(source)
 const tasks=source.queue.tasks,tLen=tasks.length
 if(!force&&!source.activeTask&&!source.execution&&perf.ptValid&&!perf.ptHasNonEmpty&&perf.ptData===source.data&&perf.ptTasksRef===tasks&&perf.ptTasksLen===tLen){
  const ptTasks=perf.ptTasks,ptExpRefs=perf.ptExpRefs
  let match=true
  for(let i=0;i<tLen;i++){
   const t=tasks[i]!
   if(t!==ptTasks[i]||t.groupShiftExpected!==ptExpRefs[i]){match=false;break}
  }
  if(match)return
 }
 recordPendingGroupTransitions(source,perf,pendingMowerGroupTransitions(source))
}
function recordPendingGroupTransitions(source:MowerSourceRuntime,perf:SourcePerfCache,result:Record<string,boolean>):void {
 const tasks=source.queue.tasks,tLen=tasks.length
 source.data.pendingGroupTransitions=result
 perf.ptData=source.data
 perf.ptTasksRef=tasks
 perf.ptTasksLen=tLen
 perf.ptHasNonEmpty=result!==EMPTY_GROUP_TRANSITIONS||!!source.activeTask||!!source.execution
 if(!perf.ptHasNonEmpty){
  const ptTasks=perf.ptTasks,ptExpRefs=perf.ptExpRefs
  for(let i=0;i<tLen;i++){
   const t=tasks[i]!
   ptTasks[i]=t;ptExpRefs[i]=t.groupShiftExpected
  }
  if(ptTasks.length>tLen){ptTasks.length=tLen;ptExpRefs.length=tLen}
  perf.ptValid=true
 }else{
  perf.ptValid=false
 }
}
export function getMowerSourceRuntime(s:RuntimeState):MowerSourceRuntime {
 if(!s.mowerSource){
  const data=makeMowerSchedulingData(s)
  // The scheduler clears these fields thousands of times per window. Keep
  // their shape stable and release the task or generator by clearing its value.
  s.mowerSource={
   data,queue:new MowerTaskQueue(),config:s.config,initial:true,firstInit:true,startupRunOrderCheckPending:true,trace:[],
   activeTask:undefined,arrangementOrderReadDone:undefined,baseRunAborted:undefined,conditionWakeMicros:undefined,
   execution:undefined,lastArrangedRoom:undefined,phaseExecution:undefined,planningMoodRefreshNames:undefined,
   planningWake:undefined,runReturn:undefined,startupMoodObservations:undefined,
  }
  s.mowerSource.queue.tasks.push(new MowerTask({time:s.time}))
 }
 const source=s.mowerSource
 if(source.config!==s.config){
  const previousRooms=source.data.runOrderRooms
  source.data=makeMowerSchedulingData(s,source);source.config=s.config;source.firstInit=false
  // Remove obsolete estimates only on activation. A preview cannot cancel an
  // in-flight arrangement or the runner's pending restoration.
  const paused=s.config.mowerMaintenanceRunOrderPaused,rooms=source.data.runOrderRooms
  if(paused||Object.keys(previousRooms).some(room=>!(room in rooms)))source.queue.tasks=source.queue.tasks.filter(task=>
   ![T.RUN_ORDER,T.REFRESH_TIME].includes(task.type)||!paused&&(!(task.metadata in previousRooms)||task.metadata in rooms)
   ||task===source.activeTask||task===source.execution?.task||task.backupShiftActive||task.arrangementStarted||task.retainsExecution||Object.keys(task.plan).length>0)
  if(s.config.mowerServices?.enableParty===false){
   source.partyTimeMicros=null
   source.queue.tasks=source.queue.tasks.filter(task=>![T.CLUE,T.CLUE_PARTY].includes(task.type))
  }
 }
 source.data.nowMicros=toMowerMicros(s.time)
 syncPendingGroupTransitions(source)
 refreshMowerGroupWaitNames(source)
 return source
}
function mowerReservationTasks(source:MowerSourceRuntime,exclude?:MowerTask):readonly MowerTask[] {
 const hasWaiting=!!source.waitingGroupShifts?.length||!!source.waitingRecovery?.length
 if(!hasWaiting){
  const tasks=source.queue.tasks
  if(exclude===undefined||!tasks.includes(exclude))return tasks
  return tasks.filter(task=>task!==exclude)
 }
 const seen=new Set<MowerTask>(),out:MowerTask[]=[]
 const add=(task:MowerTask)=>{if(task!==exclude&&!seen.has(task)){seen.add(task);out.push(task)}}
 const tasks=source.queue.tasks
 for(let i=0;i<tasks.length;i++)add(tasks[i]!)
 const wg=source.waitingGroupShifts
 if(wg)for(let i=0;i<wg.length;i++)add(wg[i]!.task)
 const wr=source.waitingRecovery
 if(wr)for(let i=0;i<wr.length;i++)add(wr[i]!.task)
 return out
}
function resumeMowerSourcePreviewRecovery(state:RuntimeState,source:MowerSourceRuntime):boolean {
 if(!source.waitingRecovery?.length&&!source.data.waitingRecoveryNames.size)return false
 const model=state.mowerShiftModel
 return resumeMowerPreviewRecovery(source,model?task=>previewMowerBackupRecoveryRetry(source.data,task,model,source.queue.tasks.filter(other=>other!==task)):undefined)
}
function refreshMowerGroupWaitNames(source:MowerSourceRuntime):void {
 if(!source.waitingGroupNames?.size&&!source.waitingGroupShifts?.length){
  if(!source.waitingGroupNames)source.waitingGroupNames=new Set()
  return
 }
 const recoveryNames=new Set(source.waitingRecovery?.flatMap(wait=>[...Object.values(wait.task.plan).flat(),...Object.values(wait.task.groupShiftExpected??{})])??[])
 for(const name of source.waitingGroupNames??[])if(!recoveryNames.has(name))source.data.waitingRecoveryNames.delete(name)
 source.waitingGroupNames=new Set(source.waitingGroupShifts?.flatMap(wait=>[...Object.values(wait.task.plan).flat(),...Object.values(wait.task.groupShiftExpected??{})]).filter(name=>!!source.data.operators[name])??[])
 for(const name of source.waitingGroupNames)source.data.waitingRecoveryNames.add(name)
}
function assertMowerGroupPredecessors(source:MowerSourceRuntime,task:MowerTask,data=source.data):void {
 if(!data.alpha||task.type===T.FIAMMETTA||task.type===T.RELEASE_DORM||!Object.keys(task.plan).length)return
 prepareMowerGroupExecutionTargets(data,task)
 const transitions={...task.groupShiftTransitions,...mowerArrangementGroupTransitions(data,task.plan)}
 const previous=mowerGroupShiftPredecessors(data,task,task.plan,transitions,source.queue.tasks,{protectedNames:data.busyRestingNames})
 if(previous.length)throw new MowerGroupPredecessorBlocked(previous)
}
function parkMowerGroupPredecessors(source:MowerSourceRuntime,task:MowerTask,predecessors:readonly MowerTask[]):void {
 source.queue.tasks=source.queue.tasks.filter(pending=>pending!==task)
 const waiting=source.waitingGroupShifts??=[]
 const previous=waiting.find(wait=>wait.task===task)
 if(previous)previous.predecessors=[...predecessors]
 else waiting.push({task,predecessors:[...predecessors]})
 refreshMowerGroupWaitNames(source)
}
/** Previous task identities remain the gate; elapsed time cannot release a queued unconfirmed shift. */
function resumeMowerGroupPredecessors(source:MowerSourceRuntime):boolean {
 if(source.initial||source.execution||source.phaseExecution)return false
 if(!source.waitingGroupShifts?.length&&!source.waitingGroupNames?.size)return false
 let resumed=false
 for(const wait of [...(source.waitingGroupShifts??[])]){
  if(wait.predecessors.some(previous=>source.queue.tasks.includes(previous)&&hasOwnKeys(previous.groupShiftExpected)))continue
  refreshMowerDerivedCorrection(source.data,wait.task,source.queue.tasks)
  try{assertMowerGroupPredecessors(source,wait.task)}catch(error){
   if(!(error instanceof MowerGroupPredecessorBlocked))throw error
   wait.predecessors=error.predecessors;continue
  }
  source.waitingGroupShifts=source.waitingGroupShifts?.filter(candidate=>candidate!==wait)
  if(!source.queue.tasks.includes(wait.task))source.queue.tasks.push(wait.task)
  resumed=true
 }
 refreshMowerGroupWaitNames(source)
 if(resumed){source.runReturn=undefined;source.queue.sort()}
 return resumed
}
function pendingMowerGroupTransitions(source:MowerSourceRuntime):Record<string,boolean> {
 let transitions:Record<string,boolean>|undefined
 const tasks=source.queue.tasks
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  let hasExp=false
  const exp=task.groupShiftExpected
  for(const _ in exp){hasExp=true;break}
  if(hasExp){
   let hasGst=false
   for(const _ in task.groupShiftTransitions){hasGst=true;break}
   let hasPlan=false
   for(const _ in task.plan){hasPlan=true;break}
   const planTrans=hasPlan?mowerArrangementGroupTransitions(source.data,task.plan):undefined
   let hasPt=false
   if(planTrans)for(const _ in planTrans){hasPt=true;break}
   if(hasGst||hasPt){
    transitions??={}
    if(hasGst)Object.assign(transitions,task.groupShiftTransitions)
    if(hasPt)Object.assign(transitions,planTrans!)
   }
  }
 }
 const active=source.activeTask
 if(active){
  let hasGst=false
  for(const _ in active.groupShiftTransitions){hasGst=true;break}
  let hasPlan=false
  for(const _ in active.plan){hasPlan=true;break}
  if(hasGst||hasPlan){
   const planTrans=hasPlan?mowerArrangementGroupTransitions(source.data,active.plan):undefined
   let hasPt=false
   if(planTrans)for(const _ in planTrans){hasPt=true;break}
   if(hasGst||hasPt){
    transitions??={}
    if(hasGst)Object.assign(transitions,active.groupShiftTransitions)
    if(hasPt)Object.assign(transitions,planTrans!)
   }
  }
 }
 if(!transitions)return EMPTY_GROUP_TRANSITIONS
 return transitions
}
/** Numerical event wake for a run whose preview cannot commit a physical move.
 * Retain task identities/deadlines, and stop at morale boundaries as well as the
 * next explicit task or native stale-task rebuild instead of polling at 1 us.
 */
function nextMowerDecisionMicros(s:RuntimeState,rates:RuntimeRates):number {
 const {data,queue}=getMowerSourceRuntime(s),queued=nextMowerRunRecoveryMicros(queue,data.nowMicros,data.alpha,s.config.mowerTaskScheduling)
 const moraleHours=nextRosterMoraleEventHours(s,rates)
 const conditionWake=Math.min(s.mowerShiftModel?.nextConditionWakeMicros?.(data)??Infinity,s.mowerBackupObservationWakeMicros?.()??Infinity)
 return Math.min(queued,conditionWake,Number.isFinite(moraleHours)?data.nowMicros+Math.max(1,toMowerMicros(moraleHours)):Infinity)
}
function physicalRooms(s:RuntimeState,data:MowerSchedulingData,perf:SourcePerfCache):MowerPhysicalRooms|undefined {
 if(!data._isPrivateRoster())return
 const epoch=getCachedOccBedCfgEpoch(s,perf)
 let rooms=perf.physicalRooms
 if(!rooms||rooms.data!==data||rooms.occupants!==s.occupants||rooms.beds!==s.bedOccupants||!rooms.sameDormTables()||rooms.epoch!==epoch&&!rooms.recheck(epoch)){
  rooms=perf.physicalRooms=new MowerPhysicalRooms(data,s,epoch,getWorkSlotSet(s.config.positions,perf))
 }
 if(rooms.valid)return rooms
}
function physicalRoom(s:RuntimeState,room:string,length:number):string[] {
 const names=new Array<string>(length),occ=s.occupants,beds=s.bedOccupants,slots=getRoomSlots(room,length)
 for(let i=0;i<length;i++){
  const slot=slots[i]!
  names[i]=slot in beds?beds[slot]!:(occ[slot]??'')
 }
 return names
}
function physicalRate(s:RuntimeState,rates:RuntimeRates,name:string,room:string):number {
 if(room.startsWith('dorm'))return name===s.config.fiammetta?.operatorId?2:rates.recoveryRate(name,room,s)
 return -rates.workRate(name,room,s)
}
function replacementCheckOptions(s:RuntimeState,rates:RuntimeRates,currentTask?:MowerTask,source?:MowerSourceRuntime,lazyProtected=false):MowerReplacementCheckOptions {
 const runtime=source??getMowerSourceRuntime(s),data=runtime.data
 const computeProtected=()=>{
  // The check adds forced-cover reservations for its own target separately.
  const reservations=mowerReplacementReservations(data,mowerReservationTasks(runtime,currentTask),[],{ignoreForcedCovers:true})
  return new Set([...data.busyRestingNames,...reservations.reservedNames])
 }
 const eagerProtected=lazyProtected?undefined:computeProtected()
 let lazyCache:Set<string>|undefined
 let emergencyFrozen=false
 const tasks=runtime.queue.tasks
 for(let i=0;i<tasks.length;i++){const task=tasks[i]!;if(task!==currentTask&&!task.executionFailure&&task.backupShiftActive){emergencyFrozen=true;break}}
 return {currentTask,initialMoodReadPending:runtime.initial,
  emergencyFrozen,
  get protectedNames(){return eagerProtected??(lazyCache??=computeProtected())},
  productByRoom:s.mowerFacilityProducts,
  refreshDrainedNames:s.config.mowerSourceRules?.refreshDrained,
  readRoom:(room,index)=>{observeRoom(s,rates,room,currentTask,[index])},
  effectiveDepletionRate:name=>{const op=data.operators[name];return op?.currentRoom&&!op.isResting()?rates.workRate(name,op.currentRoom,s):undefined},
 }
}
function syncReplacementChecks(s:RuntimeState,rates:RuntimeRates,existingSource?:MowerSourceRuntime,existingPerf?:SourcePerfCache):void {
 const source=existingSource??getMowerSourceRuntime(s)
 if(!source.data.alpha||source.execution||source.phaseExecution)return
 let next=Infinity
 let haveCachedNext=false
 if(!source.initial){
  const perf=existingPerf??getSourcePerf(source)
  if(!perf.repSync||!isReplacementSyncCacheValid(perf.repSync,s,source,perf)){
   const opts=replacementCheckOptions(s,rates,undefined,source,true)
   syncMowerReplacementChecks(source.data,source.queue,opts)
   captureReplacementSyncCache(s,source,perf,!!opts.emergencyFrozen)
  }
  if(!source.runReturn)return
  if(perf.repSync?.valid){
   if(!perf.repSync.hasActiveCheck)return
   next=perf.repSync.nextActiveCheckMicros
   haveCachedNext=true
  }
 }
 if(!source.runReturn)return
 if(!haveCachedNext){
  const tasks=source.queue.tasks
  for(let i=0;i<tasks.length;i++){
   const task=tasks[i]!
   if(task.replacementCheck&&!task.executionFailure&&task.timeMicros<next)next=task.timeMicros
  }
 }
 if(next===Infinity)return
 // A room operation can leave a check overdue without changing its original deadline.
 // Shorten an outer wait only to a future wake; once reached, keep it due so
 // repeated action queries cannot postpone the check or rewind the run clock.
 const wake=next<=source.data.nowMicros?source.data.nowMicros+(s.config.mowerRunLoopClock?.minimumClockStepMicros??1):next
 if(source.runReturn&&wake<source.runReturn.wakeMicros)source.runReturn.wakeMicros=wake
}
/** Operator.current_room setter calls this before index/mood assignment, also on cleanup. */
function currentRoomChanged(s:RuntimeState,op:MowerOperatorState,startedWorking=false,existingSource?:MowerSourceRuntime):void {
 const source=existingSource&&existingSource.config===s.config?existingSource:getMowerSourceRuntime(s),{data,queue}=source
 if(source.firstInit||data.operators[op.name]!==op)return
 if(data.alpha&&startedWorking){
  const qTasks=queue.tasks
  let matched:MowerTask[]|undefined
  for(let i=0;i<qTasks.length;i++){
   const task=qTasks[i]!
   if(task===source.activeTask||task.type!==T.SHIFT_ON)continue
   if(planContainsName(task.plan,op.name)||planContainsName(task.backupShiftIntent,op.name))(matched??=[]).push(task)
  }
  if(matched){
   for(let i=0;i<matched.length;i++){
    const task=matched[i]!
    if(task.backupShiftIntent&&!task.backupShiftActive){task.plan=clonePlan(task.backupShiftIntent);delete task.backupShiftIntent;delete task.backupShiftConditions;delete task.backupGroup}
    task.plan=Object.fromEntries(Object.entries(task.plan).filter(([,row])=>row.some(name=>name!==op.name&&name!=='Current')).map(([room,row])=>[room,row.map(name=>name===op.name?'Current':name)]))
    if(!Object.values(task.plan).flat().some(name=>!['Current','Free',''].includes(name)))queue.consume(task)
   }
  }
 }
 const rulesDrained=s.config.mowerSourceRules!.refreshDrained
 const curDrained=rulesDrained.length>0&&rulesDrained.includes(op.name)
 const curTrading=op.refreshOrderRooms
 const previous=source.activeTask?.backupRefreshRules?.[op.name]
 let drained=curDrained,trading=curTrading
 if(previous){
  const merged=mergeMowerBackupRefreshRule(previous,{drained:curDrained,trading:curTrading})
  drained=merged.drained;trading=merged.trading
 }
 if(s.config.mowerRunOrderEnabled!==false&&trading[0])for(const room of trading[1].length?trading[1]:Object.keys(data.runOrderRooms))refreshMowerRunOrderTime(queue,data.nowMicros,room)
 if(!drained)return
 markSyncDirty(source)
 invalidateMowerReplacementChecks(data,queue)
 const solved=new Set<string>()
 const invalidateExhaust=(member:MowerOperatorState)=>{
  if(data.alpha&&!member.currentRoom&&member.depletionRate===0&&hasObservedFullMood(member)&&!member.moodIsPrediction)return
  member.timeStampMicros=undefined
 }
 for(const exhaust of data._roleList('exhaust')){
  if(!exhaust.exhaustRequire||solved.has(exhaust.name))continue
  const queued=queue.find({time:s.time+1/60,type:T.EXHAUST_OFF,metadata:exhaust.name,comparison:'>'})
  if(queued){queue.consume(queued);queued.metadata.split(',').forEach(n=>{solved.add(n);if(data.operators[n])invalidateExhaust(data.operators[n]!)})}
  else invalidateExhaust(exhaust)
 }
 if(solved.size)queue.tasks.push(new MowerTask({time:s.time}))
}
function getPerfOnRoomChanged(s:RuntimeState,source:MowerSourceRuntime,perf:SourcePerfCache):(changed:MowerOperatorState,started?:boolean)=>void {
 let fn=perf.onRoomChanged
 if(!fn||perf.onRoomChangedState!==s){
  fn=(changed:MowerOperatorState,started?:boolean)=>currentRoomChanged(s,changed,started,source)
  perf.onRoomChangedState=s
  perf.onRoomChanged=fn
 }
 return fn
}
function removeStringFromArray(arr:string[],value:string):string[] {
 const out:string[]=[]
 for(let i=0;i<arr.length;i++){const x=arr[i]!;if(x!==value)out.push(x)}
 return out
}
function observeRoom(s:RuntimeState,rates:RuntimeRates,room:string,task?:MowerTask,readTimes:readonly number[]=EMPTY_NUMBER_ARRAY,departingPlan?:readonly string[],confirmedPlan?:readonly string[],observedWorkDepartures:ReadonlySet<string>=EMPTY_STRING_SET,existingSource?:MowerSourceRuntime,existingPerf?:SourcePerfCache):ReadonlySet<string> {
 let measuredWorkDepartures:Set<string>|undefined
 const source=existingSource&&existingSource.config===s.config?existingSource:getMowerSourceRuntime(s),{data,queue}=source
 const perf=existingPerf??getSourcePerf(source)
 const physical=physicalRooms(s,data,perf)?.byRoom[room]
 const names=physical?.names??physicalRoom(s,room,data.plan[room]?.length??5)
 perf.syncEpoch++
 const isDormRoom=room.length>0&&room.charCodeAt(0)===100&&room.startsWith('dorm')
 const activeReadTimes=!isDormRoom&&readTimes.length===0?0:mowerRoomReadIndexes(data,room,task,readTimes,true,physical?.automaticReads)
 let hasDormInTaskPlan=!!(data.alpha&&task&&isDormRoom&&task.plan[room])
 if(data.alpha&&task&&!hasDormInTaskPlan){
  const plan=task.plan
  for(const r in plan)if(r.length>0&&r.charCodeAt(0)===100&&r.startsWith('dorm')){hasDormInTaskPlan=true;break}
 }
 const firstTask=findFirstTask(queue,data.adjustForRunOrders===false)
 const onRoomChanged=getPerfOnRoomChanged(s,source,perf)
 // Pre-identify departing operators from the O(1) position index when collision-free.
 const preView=data._getValidPosIndex()
 let fastDepartMode=0 // 0 = fallback full scan, 1 = zero departures, 2 = single departure
 let singleDepartOp:MowerOperatorState|undefined
 if(!preView.hasCollision){
  const bucket=preView.byRoom[room]
  if(bucket===undefined||bucket.epoch!==preView.epoch){
   fastDepartMode=1
  }else{
   const first=bucket.first
   let depCount=0
   for(let i=0;i<first.length;i++){
    const op=first[i]
    if(op!==undefined&&op.name!==names[i]&&op.currentRoom===room&&!namesContains(names,op.name)){
     depCount++
     if(depCount===1)singleDepartOp=op
     else break
    }
   }
   if(depCount===0)fastDepartMode=1
   else if(depCount===1)fastDepartMode=2
  }
 }
 for(let index=0;index<names.length;index++){
  const name=names[index]!
  let op=data.operators[name]
  if(!op&&name&&getValidAvailableIdleEntry(s.config.availableIdleOperators)?.set.has(name)){
   const rules=s.config.mowerSourceRules!
   if(s.morale[name]===undefined){s.morale[name]=mowerInitialMorale(name,s.config.initialMorale?.[name]??24);bumpMowerMoraleEpoch(s)}
   markPhysicalDirty(source)
   const nativeName=OPERATOR_MAP.get(name)!.name
   op=new MowerOperatorState({name,nativeName,room:'',index:-1,operatorType:'low',restingPriority:'low',mood:24,lowerLimit:0,upperLimit:s.config.mowerPolicy?.restMoodLimits?.[name]??24,restMoodLimit:s.config.mowerPolicy?.restMoodLimits?.[name]!==undefined,workaholic:rules.workaholic.includes(name),exhaustRequire:rules.exhaustRequire.includes(name),restInFull:rules.restInFull.includes(name)})
   op.refreshOrderRooms=mowerRefreshTradingSpec(nativeName,(rules.refreshTrading??[]).map(entry=>OPERATOR_MAP.get(entry)?.name??entry))
   op.workshop=nativeName==='年'||nativeName==='司霆惊蛰'||nativeName==='九色鹿'
   data.operators[name]=op
   op.alpha=data.alpha
  }
  if(!op)continue
  const departing=departingPlan!==undefined&&index<departingPlan.length&&departingPlan[index]!==name&&departingPlan[index]!=='Current'&&!namesContains(departingPlan,name)
  const timerRequested=typeof activeReadTimes==='number'?(activeReadTimes&(1<<index))!==0:activeReadTimes.includes(index)
  // A requested timer always measures mood, except for Fia's restricted dorm read.
  const read=departing&&task?.type!==T.FIAMMETTA||
   timerRequested&&(!isDormRoom||task?.type!==T.FIAMMETTA)||
   shouldMowerReadMood(data,name,room,index,timerRequested,task,firstTask)
  const prevRoom=op.currentRoom,prevIndex=op.currentIndex
  const displayedMood=read?s.morale[name]!:timerRequested?op.currentMood(data.nowMicros):undefined
  const fixedBed=physical?.fixedBeds?.[index]
  const missing=mowerUpdateDetail(data,name,read?displayedMood!:op.mood,room,index,read,TRUE_EXHAUST_ROOMS,onRoomChanged,fixedBed)
  if(read)op.moodIsPrediction=false
  if(read&&departing&&!isDormRoom)(measuredWorkDepartures??=new Set()).add(name)
  // A high operator can only clear a previous temporary admission.
  if(hasDormInTaskPlan&&(op.temporaryDormFill||!op.isHigh()))recordMowerDormAdmissionSingle(data,task!,name,prevRoom,prevIndex)
  if(data.alpha&&read&&task?.idleDormSearchNames[room]?.includes(name)){task.idleDormSearchNames[room]=removeStringFromArray(task.idleDormSearchNames[room]!,name);if(s.morale[name]!>=op.upperLimit)data.stopIdleDormSearch()}
  // update_detail can only request the current index and only on a measured read.
  if(timerRequested||missing===index){
   let due:number
   if(displayedMood===24||(room==='meeting'||room==='factory')&&!read){
    due=data.nowMicros
   }else{
    const mood=s.morale[name]!,rate=physicalRate(s,rates,name,room),remaining=isDormRoom?24-mood:mood
    due=rate!==0?data.nowMicros+toMowerMicros(Math.max(0,remaining/Math.abs(rate))):data.nowMicros
   }
   mowerRefreshDormTime(data,room,index,name,due,TRUE_EXHAUST_ROOMS,fixedBed)
  }
 }
 if(fastDepartMode!==1){
  const ops=fastDepartMode===0?data.operatorList():undefined
  const count=ops?ops.length:1
  for(let i=0;i<count;i++){
   const op=ops?ops[i]!:singleDepartOp!
   if(op.currentRoom!==room||namesContains(names,op.name))continue
   const measuredDeparture=data.alpha&&(isDormRoom?mowerHasMeasuredDormDeparture(data,op,room,names,task,confirmedPlan):observedWorkDepartures.has(op.name)&&op.timeStampMicros===data.nowMicros&&!op.moodIsPrediction)
   const bed=data.getDormByName(op.name)?.[1];if(bed?.name===op.name)bed.reset()
   if(measuredDeparture)op.depletionRate=0
   op.currentRoom='';currentRoomChanged(s,op,false,source);op.currentIndex=-1
   if(data.alpha&&!measuredDeparture)op.timeStampMicros=undefined
   if(data.alpha&&isDormRoom&&task?.strictMoodLimit&&task.metadata===op.name)op.restMoodReleaseLimit=op.upperLimit
   if(data.alpha&&isDormRoom&&measuredDeparture&&data.restMoodComplete(op.name))cancelMowerReleasedGroupTargets(data,mowerReservationTasks(source),op.name)
   if(data.freeRoom&&task&&task.type!==T.SHIFT_OFF){const release=queue.find({type:T.RELEASE_DORM,metadata:op.name});if(release&&release!==task){if(data.alpha){release.removeReleaseDormOperator(op.name);if(!hasOwnKeys(release.plan))queue.consume(release)}else queue.consume(release)}}
  }
 }
 if(data.alpha&&task?.idleDormShiftGroups){
  const shiftGroups=task.idleDormShiftGroups
  for(const group in shiftGroups){
   const members=shiftGroups[group]!
   let allResting=true
   for(let i=0;i<members.length;i++)if(!data.operators[members[i]!]?.isResting()){allResting=false;break}
   if(allResting){data.refreshIdleDormSearch('成组下班已完成',new Set(members));delete shiftGroups[group]}
  }
 }
 return measuredWorkDepartures??EMPTY_STRING_SET
}
/** Missing dorm observations must be read before a projected return can erase its intent. */
function readMissingMowerReturnRecovery(s:RuntimeState,rates:RuntimeRates,task:MowerTask,existingSource?:MowerSourceRuntime):void {
 if(task.arrangementStarted||task.backupShiftActive||task.productShiftLocked||![T.SHIFT_ON,T.SELF_CORRECTION,T.RE_ORDER].includes(task.type))return
 const source=existingSource&&existingSource.config===s.config?existingSource:getMowerSourceRuntime(s),{data}=source
 const requested=new Set<string>(),groups=new Set<string>()
 for(const room in task.plan){
  if(room.startsWith('dorm'))continue
  const row=task.plan[room]!
  for(let index=0;index<row.length;index++){
   const name=row[index]!,op=data.operators[name]
   if(op?.room!==room||op.index!==index)continue
   requested.add(name)
   if(op.group)groups.add(op.group)
  }
 }
 if(!requested.size)return
 let rooms:Map<string,number[]>|undefined
 for(const op of data.operatorList())if(op.isResting()&&(requested.has(op.name)||groups.has(op.group))){
  const bed=data.getDormByName(op.name)?.[1]
  if(op.timeStampMicros!==undefined&&!op.moodIsPrediction&&(!bed||bed.timeMicros!==undefined))continue
  rooms??=new Map()
  const indexes=rooms.get(op.currentRoom)
  if(indexes)indexes.push(op.currentIndex)
  else rooms.set(op.currentRoom,[op.currentIndex])
 }
 if(rooms)for(const [room,indexes] of rooms)observeRoom(s,rates,room,task,indexes,undefined,undefined,EMPTY_STRING_SET,source)
}
function readAgentMood(s:RuntimeState,rates:RuntimeRates,existingSource?:MowerSourceRuntime,existingPerf?:SourcePerfCache):boolean {
 const source=existingSource&&existingSource.config===s.config?existingSource:getMowerSourceRuntime(s),{data}=source,ops=data.operatorList(),nowMicros=data.nowMicros
 const perf=existingPerf??getSourcePerf(source),rm=perf.readMood
 if(rm&&rm.data===data&&rm.syncEpoch===perf.syncEpoch&&rm.posEpoch===data.posMutationEpoch&&rm.lastTrain===source.lastTrainMoodReadMicros&&rm.opCount===ops.length&&nowMicros<=rm.nextStaleMicros)return false
 let rooms:Set<string>|undefined
 const positions=data.posMutationEpoch
 let indexed=true
 let nextStaleMicros=Infinity
 for(let i=0;i<ops.length;i++){
  const o=ops[i]!
  if(o.currentRoom&&(!Number.isInteger(o.currentIndex)||o.currentIndex<0||o.currentIndex>=5))indexed=false
  if(!o.room)continue
  const native=o.nativeName
  const limit=(native==='歌蕾蒂娅'||native==='见行者')?HALF_HOUR_MICROS:TWO_HOUR_MICROS
  const ts=o.timeStampMicros
  if(ts===undefined){(rooms??=new Set()).add(o.room)}
  else{
   const staleAt=ts+limit
   if(staleAt<nowMicros)(rooms??=new Set()).add(o.room)
   else if(staleAt<nextStaleMicros)nextStaleMicros=staleAt
  }
 }
 if(data.plan.train){
  const last=source.lastTrainMoodReadMicros
  if(last===undefined){(rooms??=new Set()).add('train')}
  else{
   const trainStale=last+TWO_HALF_HOUR_MICROS
   if(nowMicros>=trainStale)(rooms??=new Set()).add('train')
   else if(trainStale-1<nextStaleMicros)nextStaleMicros=trainStale-1
  }
 }
 let observedAny=false
 if(rooms)for(const room of rooms){
  if(room==='train'){const last=source.lastTrainMoodReadMicros;if(last!==undefined&&nowMicros-last<TWO_HALF_HOUR_MICROS)continue}
  // The test below only asks whether every current occupant is fresh.
  // An observation can move operators, so recheck membership for each room.
  const list=data.operatorList()
  const view=indexed&&list===ops&&positions===data.posMutationEpoch?data._getValidPosIndex():undefined
  const bucket=view&&!view.hasCollision?view.byRoom[room]:undefined
  const curOps=view&&bucket&&bucket.epoch===view.epoch?bucket.first:list
  let hasCurrent=false,allFresh=true
  for(let i=0;i<curOps.length;i++){
   const o=curOps[i]
   if(!o||o.currentRoom!==room)continue
   hasCurrent=true
   const native=o.nativeName
   const limit=(native==='歌蕾蒂娅'||native==='见行者')?HALF_HOUR_MICROS:TWO_HALF_HOUR_MICROS
   if(!(o.timeStampMicros!==undefined&&o.timeStampMicros>nowMicros-limit)){allFresh=false;break}
   // A stale primary can be away while the current cover is still fresh.
   // Covers expire at equality. Primary timestamps above expire strictly after.
   const until=o.timeStampMicros+limit-1
   if(until<nextStaleMicros)nextStaleMicros=until
  }
  if(hasCurrent&&allFresh)continue
  if(room==='train')source.lastTrainMoodReadMicros=nowMicros
  observeRoom(s,rates,room,undefined,room==='central'?getRoomIndexSequence(data.plan[room]!.length):EMPTY_NUMBER_ARRAY,undefined,undefined,EMPTY_STRING_SET,source,perf)
  observedAny=true
 }
 if(observedAny||rooms&&(!data.alpha||!data._isPrivateRoster()))return observedAny
 const dorms=data.dorms,groupDorms=data.groupDorms
 for(let i=0;i<dorms.length;i++){const b=dorms[i]!;if(b.name&&b.timeMicros!==undefined&&b.timeMicros<nextStaleMicros&&!mowerSettledIdleBed(data,b))nextStaleMicros=b.timeMicros}
 for(let i=0;i<groupDorms.length;i++){const b=groupDorms[i]!;if(b.name&&b.timeMicros!==undefined&&b.timeMicros<nextStaleMicros)nextStaleMicros=b.timeMicros}
 if(rm){rm.data=data;rm.freshCovers=!!rooms;rm.syncEpoch=perf.syncEpoch;rm.posEpoch=data.posMutationEpoch;rm.lastTrain=source.lastTrainMoodReadMicros;rm.opCount=ops.length;rm.nextStaleMicros=nextStaleMicros}
 else perf.readMood={data,freshCovers:!!rooms,syncEpoch:perf.syncEpoch,posEpoch:data.posMutationEpoch,lastTrain:source.lastTrainMoodReadMicros,opCount:ops.length,nextStaleMicros}
 return false
}
// Most observations leave only one or two possible absences. Remove names
// found anywhere in the physical roster, retaining registration order.
function removePresentOperators(missing:string[],occupants:Record<string,string>):void {
 for(const slot in occupants){
  const index=missing.indexOf(occupants[slot]!)
  if(index!==-1){
   missing.splice(index,1)
   if(!missing.length)return
  }
 }
}
function projectPublicState(s:RuntimeState,existingSource?:MowerSourceRuntime,existingPerf?:SourcePerfCache):void {
 const source=existingSource??getMowerSourceRuntime(s),{data,queue}=source
 const perf=existingPerf??getSourcePerf(source)
 const curOccBedCfgEpoch=getCachedOccBedCfgEpoch(s,perf)
 const curExclSize=data.excludedCandidates.size
 const skipOpScan=perf.lastProjectedData===data
  &&perf.lastProjectedPhysicalEpoch===perf.physicalEpoch
  &&perf.lastProjectedOccBedCfgEpoch===curOccBedCfgEpoch
  &&perf.lastProjectedPosEpoch===data.posMutationEpoch
  &&perf.lastProjectedExclSize===curExclSize
  &&perf.lastProjectedOcc===s.occupants
  &&perf.lastProjectedBedOcc===s.bedOccupants
  &&s.completedRest!==undefined
  &&s.standbyWorkaholics!==undefined
  &&s.pendingRest!==undefined
 if(!skipOpScan){
  const bedOcc=s.bedOccupants,occ=s.occupants,physical=physicalRooms(s,data,perf)
  const completedRest:string[]=[],standbyWorkaholics:string[]=[],pendingRest:string[]=[]
  let highOps=perf.highOps,highNonDorm=perf.highOpsNonDorm
  if(!highOps||!highNonDorm||perf.highOpsData!==data){
   const ops=data.operatorList()
   highOps=[]
   for(let i=0;i<ops.length;i++){const o=ops[i]!;if(o.operatorType==='high')highOps.push(o)}
   highNonDorm=new Uint8Array(highOps.length)
   for(let i=0;i<highOps.length;i++){const r=highOps[i]!.room;highNonDorm[i]=(r.length>0&&r.charCodeAt(0)===100&&r.startsWith('dorm'))?0:1}
   perf.highOps=highOps;perf.highOpsNonDorm=highNonDorm;perf.highOpsData=data
  }
  for(let i=0;i<highOps.length;i++){
   const o=highOps[i]!
   if(o.workaholic){if(!o.currentRoom)standbyWorkaholics.push(o.name);continue}
   if(!o.currentRoom&&o.timeStampMicros!==undefined&&o.mood>=o.upperLimit){completedRest.push(o.name);continue}
   if(!highNonDorm[i])continue
   if(physical){
    if(physical.byName[o.name])continue
   }else if(o.currentRoom&&o.currentIndex>=0&&o.currentIndex<5){
    const slot=getRoomSlots(o.currentRoom,5)[o.currentIndex]!
    if(occ[slot]===o.name||bedOcc[slot]===o.name)continue
   }
   pendingRest.push(o.name)
  }
  if(pendingRest.length){
   if(!physical){
    removePresentOperators(pendingRest,bedOcc)
    if(pendingRest.length)removePresentOperators(pendingRest,occ)
   }
   let count=0
   for(const name of pendingRest)if(!data.isStandby(name))pendingRest[count++]=name
   pendingRest.length=count
  }
  s.completedRest=completedRest
  s.standbyWorkaholics=standbyWorkaholics
  s.pendingRest=pendingRest
  perf.lastProjectedData=data
  perf.lastProjectedPhysicalEpoch=perf.physicalEpoch
  perf.lastProjectedOccBedCfgEpoch=curOccBedCfgEpoch
  perf.lastProjectedPosEpoch=data.posMutationEpoch
  perf.lastProjectedExclSize=curExclSize
  perf.lastProjectedOcc=s.occupants
  perf.lastProjectedBedOcc=s.bedOccupants
 }
 const tasks=queue.tasks,tLen=tasks.length
 let nextPlanningTime=Infinity,nextFiammettaCheckTime=Infinity
 let shiftOnMatch=perf.lastTaskProjData===data
  &&perf.lastTaskProjPlanMutEpoch===perf.planMutEpoch
  &&s.returnDeadlines===perf.lastReturnDeadlines
  &&perf.projShiftOnCount>=0
 const pTasks=perf.projShiftOnTasks,pTimes=perf.projShiftOnTimes,pPlans=perf.projShiftOnPlans,pCount=perf.projShiftOnCount
 let shiftOnIdx=0
 for(let i=0;i<tLen;i++){
  const task=tasks[i]!
  const type=task.type
  if(type===T.SHIFT_ON){
   if(shiftOnMatch){
    if(shiftOnIdx>=pCount||task!==pTasks[shiftOnIdx]||task.timeMicros!==pTimes[shiftOnIdx]||task.plan!==pPlans[shiftOnIdx])shiftOnMatch=false
   }
   pTasks[shiftOnIdx]=task;pTimes[shiftOnIdx]=task.timeMicros;pPlans[shiftOnIdx]=task.plan
   shiftOnIdx++
  }else if(type===T.NOT_SPECIFIC){
   if(!hasOwnKeys(task.plan)){const tm=task.time;if(tm<nextPlanningTime)nextPlanningTime=tm}
  }else if(type===T.FIAMMETTA){
   const tm=task.time;if(tm<nextFiammettaCheckTime)nextFiammettaCheckTime=tm
  }
 }
 s.nextPlanningTime=nextPlanningTime
 s.nextFiammettaCheckTime=nextFiammettaCheckTime
 if(shiftOnMatch&&shiftOnIdx===pCount)return
 if(pTasks.length>shiftOnIdx){pTasks.length=shiftOnIdx;pPlans.length=shiftOnIdx}
 const returnDeadlines:Record<string,number>={}
 const opMap=data.operators
 for(let i=0;i<shiftOnIdx;i++){
  const task=pTasks[i]!,plan=pPlans[i]!,tm=task.time
  for(const room in plan){
   const row=plan[room]!
   for(let j=0;j<row.length;j++){
    const name=row[j]!
    if(name==='Current'||name==='Free'||name==='')continue
    const op=opMap[name]
    if(op&&op.room&&!(op.room.charCodeAt(0)===100&&op.room.startsWith('dorm')))returnDeadlines[op.group?getGroupReturnKey(op.group):getSlotReturnKey(op.room,op.index)]=tm
   }
  }
 }
 s.returnDeadlines=returnDeadlines
 perf.lastTaskProjData=data
 perf.lastTaskProjPlanMutEpoch=perf.planMutEpoch
 perf.lastReturnDeadlines=returnDeadlines
 perf.projShiftOnCount=shiftOnIdx
}
/** Concrete game confirmation seam: a partial list leaves trailing slots empty. */
function confirmPhysicalRoom(s:RuntimeState,room:string,names:string[],existingSource?:MowerSourceRuntime,existingPerf?:SourcePerfCache):void {
 const source=existingSource??(s.config.mowerAlpha?getMowerSourceRuntime(s):s.mowerSource)
 const perf=existingPerf??(source?getSourcePerf(source):undefined)
 const bedInfo=getBedSlotInfo(s.config.beds,perf),bedSlots=bedInfo.set
 const isDormRoom=room.startsWith('dorm')
 const checkBedsInRoom=isDormRoom||bedInfo.rooms.has(room)
 const nLen=names.length
 const roomSlots=getRoomSlots(room,nLen)
 const alphaData=s.config.mowerAlpha&&isDormRoom?source!.data:undefined
 for(let i=0;i<nLen;i++){
  const slot=roomSlots[i]!
  confirmTargetIsBedScratch[i]=bedSlots.has(slot)||(alphaData!==undefined&&alphaData.dynamicDormPosition(room,i))
 }
 if(perf&&source){
  const rooms=physicalRooms(s,source.data,perf)
  if(rooms){
   const changed=rooms.confirm(s,room,names,confirmTargetIsBedScratch,checkBedsInRoom)
   if(changed!==undefined){
    if(changed){
     perf.syncEpoch++;perf.physicalEpoch++
     const epochs=getCachedPhysEpochs(s,perf)
     if(changed&1)epochs.occ++
     if(changed&2)epochs.bed++
     rooms.epoch=epochs.occ+epochs.bed+epochs.config
    }
    return
   }
  }
 }
 // Only a rejected or externally owned selection needs a complete map scan.
 const workSlots=getWorkSlotSet(s.config.positions,perf)
 const occ=s.occupants,beds=s.bedOccupants,prefix=room+'_',prefixLen=prefix.length,p0=prefix.charCodeAt(0),pLast=prefix.charCodeAt(prefixLen-2)
 let cLen=0
 for(let i=0;i<nLen;i++){
  const name=names[i]!
  if(name!==''&&name!=='Free'&&name!=='Current')confirmConcreteNamesScratch[cLen++]=name
 }
 const c0=cLen>0?confirmConcreteNamesScratch[0]!:'\0'
 const c1=cLen>1?confirmConcreteNamesScratch[1]!:'\0'
 const c2=cLen>2?confirmConcreteNamesScratch[2]!:'\0'
 const c3=cLen>3?confirmConcreteNamesScratch[3]!:'\0'
 const c4=cLen>4?confirmConcreteNamesScratch[4]!:'\0'
 let occChanged=false,bedChanged=false
 let removedNames:string[]|undefined,removedSlots:string[]|undefined
 for(const slot of Object.keys(occ)){
  const val=occ[slot]!
  if(slot.length>prefixLen&&slot.charCodeAt(prefixLen-2)===pLast&&slot.charCodeAt(0)===p0&&slot.startsWith(prefix)){
   const idx=slot.length===prefixLen+1?slot.charCodeAt(prefixLen)-48:Number(slot.slice(prefixLen))
   if(idx>=0&&idx<nLen&&names[idx]===val&&val!=='Free'&&!confirmTargetIsBedScratch[idx])continue
   if(workSlots.has(slot)){
    if(!removedNames){removedNames=[val];removedSlots=[slot]}
    else{removedNames.push(val);removedSlots!.push(slot)}
   }
   delete occ[slot]
   occChanged=true
  }else if(cLen>0){
   let matched=val===c0||val===c1||val===c2||val===c3||val===c4
   if(!matched&&cLen>5){for(let i=5;i<cLen;i++)if(confirmConcreteNamesScratch[i]===val){matched=true;break}}
   if(matched){
    if(workSlots.has(slot)){
     if(!removedNames){removedNames=[val];removedSlots=[slot]}
     else{removedNames.push(val);removedSlots!.push(slot)}
    }
    delete occ[slot]
    occChanged=true
   }
  }
 }
 if(checkBedsInRoom||cLen>0){
  for(const slot of Object.keys(beds)){
   const val=beds[slot]!
   if(checkBedsInRoom&&slot.length>prefixLen&&slot.charCodeAt(prefixLen-2)===pLast&&slot.charCodeAt(0)===p0&&slot.startsWith(prefix)){
    const idx=slot.length===prefixLen+1?slot.charCodeAt(prefixLen)-48:Number(slot.slice(prefixLen))
    if(idx>=0&&idx<nLen&&names[idx]===val&&val!=='Free'&&confirmTargetIsBedScratch[idx])continue
    delete beds[slot]
    bedChanged=true
   }else if(cLen>0){
    let matched=val===c0||val===c1||val===c2||val===c3||val===c4
    if(!matched&&cLen>5){for(let i=5;i<cLen;i++)if(confirmConcreteNamesScratch[i]===val){matched=true;break}}
    if(matched){
     delete beds[slot]
     bedChanged=true
    }
   }
  }
 }
 for(let index=0;index<nLen;index++){
  const name=names[index]!
  if(name!=='Free'){
   const slot=roomSlots[index]!
   if(confirmTargetIsBedScratch[index]){
    if(beds[slot]!==name){beds[slot]=name;bedChanged=true}
   }else{
    if(occ[slot]!==name){occ[slot]=name;occChanged=true}
   }
  }
 }
 if(occChanged||bedChanged){
  if(perf){perf.syncEpoch++;perf.physicalEpoch++}
  else if(source)markPhysicalDirty(source)
  const epochs=perf?getCachedPhysEpochs(s,perf):getMowerPhysicalMutationEpochs(s)
  if(occChanged)epochs.occ++
  if(bedChanged)epochs.bed++
 }
 if(removedNames){
  for(let i=0;i<removedNames.length;i++){
   const name=removedNames[i]!,oldSlot=removedSlots![i]!
   let curSlot:string|undefined
   for(let j=0;j<nLen;j++){
    if(names[j]===name){
     const sl=roomSlots[j]!
     if(occ[sl]===name&&workSlots.has(sl))curSlot=sl
    }
   }
   if(curSlot!==oldSlot){
    s.workPositionChanges??={}
    s.workPositionChanges[name]=(s.workPositionChanges[name]??0)+1
   }
  }
 }
}
interface FreeCandidatePool {
 head:string[]
 rejectedIdle:string[]|undefined
 validIdle:readonly string[]|undefined
 nextIdleIdx:number
 tail:string[]|undefined
 registered:Record<string,MowerOperatorState>
 forbidden:Set<string>
}
function sortNamesByMorale(arr:string[],morale:Record<string,number>):void {
 arr.sort((a,b)=>(morale[a]??24)-(morale[b]??24))
}
/** Native get_free_list includes both registered idle operators and unregistered catalog cards. */
function buildFreeCandidatePool(s:RuntimeState,data:MowerSchedulingData,forbidden:Set<string>,includeUnregistered=true):FreeCandidatePool {
 const ops=data.operatorList(),known:MowerOperatorState[]=[]
 let hasLowOrdinary=false
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(forbidden.has(op.name)||op.workaholic||op.currentRoom||data.isFreeBlacklisted(op.name))continue
  if(op.isHigh()&&!data.isStandby(op.name))continue
  if(data.restMoodComplete(op.name))continue
  known.push(op)
  if(!hasLowOrdinary&&!op.workshop&&op.currentMood(data.nowMicros)<=22)hasLowOrdinary=true
 }
 const morale=s.morale,below24:string[]=[],at24:string[]=[],above24:string[]=[]
 for(let i=0;i<known.length;i++){
  const op=known[i]!
  if(hasLowOrdinary&&op.workshop)continue
  const m=morale[op.name]??24
  if(m<24)below24.push(op.name)
  else if(m===24)at24.push(op.name)
  else above24.push(op.name)
 }
 const registered=data.operators
 let lazyIdle:readonly string[]|undefined
 if(includeUnregistered){
  const idleEntry=getValidAvailableIdleEntry(s.config.availableIdleOperators)
  if(idleEntry){
   const idleSet=idleEntry.set
   let hasUnregNon24=false
   for(const name in morale){
    if(!registered[name]&&morale[name]!==24&&idleSet.has(name)){hasUnregNon24=true;break}
   }
   if(hasUnregNon24){
    const validIdle=idleEntry.valid
    for(let i=0;i<validIdle.length;i++){
     const name=validIdle[i]!
     if(registered[name]||forbidden.has(name))continue
     const m=morale[name]??24
     if(m<24)below24.push(name)
     else if(m===24)at24.push(name)
     else above24.push(name)
    }
   }else{
    lazyIdle=idleEntry.valid
   }
  }
 }
 if(below24.length>1)sortNamesByMorale(below24,morale)
 if(above24.length>1)sortNamesByMorale(above24,morale)
 let head:string[]
 if(!below24.length){
  head=at24
 }else if(!at24.length){
  head=below24
 }else{
  head=below24
  for(let i=0;i<at24.length;i++)head.push(at24[i]!)
 }
 return {head,rejectedIdle:undefined,validIdle:lazyIdle,nextIdleIdx:0,tail:above24.length?above24:undefined,registered,forbidden}
}
function recordMowerAlphaDormCard(s:RuntimeState,data:MowerSchedulingData,task:MowerTask,room:string,name:string,previousPeers?:readonly string[]):readonly string[]|undefined {
 if(!data.alpha||!room.startsWith('dorm'))return
 const peers=previousPeers??mowerRegisteredDormPeers(data)
 const known=data.operators[name]
 if(s.morale[name]===undefined){s.morale[name]=mowerInitialMorale(name,s.config.initialMorale?.[name]??24);bumpMowerMoraleEpoch(s)}
 const op=data.operators[name]??=new MowerOperatorState({alpha:true,name,nativeName:OPERATOR_MAP.get(name)?.name??name})
 op.dormMoodFallback=room
 const times:Record<string,unknown>=Object.create(null)
 for(const peer of peers)if(peer!==name)times[peer]=data.operators[peer]!.timeStampMicros
 op.dormMoodPeers=times
 ;(task.idleDormSearchNames[room]??=[]).push(name)
 // Existing cards only record private timestamps. A newly registered card
 // changes the next peer list even before its first physical observation.
 return known?peers:undefined
}
/** Resolve each Free against the complete in-flight row, including earlier concrete picks. */
function takeMowerFreeCardFromPool(data:MowerSchedulingData,pool:FreeCandidatePool,room:string,index:number,row:string[],task:MowerTask):string|undefined {
 const checkCapacity=data.alpha&&room.startsWith('dorm')&&(!data._isPrivateRoster()||mowerMayHaveConditionalBeds(data))
 const pos:[string,number]|undefined=checkCapacity?[room,index]:undefined
 const planWithRow:MowerTaskPlan|undefined=checkCapacity?{...task.plan,[room]:row}:undefined
 const head=pool.head
 for(let i=0;i<head.length;i++){
  const name=head[i]!
  if(name==='')continue
  if(!checkCapacity||mowerDormCapacityAllows(data,name,pos!,planWithRow!,undefined,task.groupShiftTransitions)){
   head[i]=''
   return name
  }
 }
 const rejected=pool.rejectedIdle
 if(rejected){
  for(let i=0;i<rejected.length;i++){
   const name=rejected[i]!
   if(name==='')continue
   if(!checkCapacity||mowerDormCapacityAllows(data,name,pos!,planWithRow!,undefined,task.groupShiftTransitions)){
    rejected[i]=''
    return name
   }
  }
 }
 const validIdle=pool.validIdle
 if(validIdle){
  const registered=pool.registered,forbidden=pool.forbidden,vLen=validIdle.length
  while(pool.nextIdleIdx<vLen){
   const name=validIdle[pool.nextIdleIdx++]!
   if(registered[name]||forbidden.has(name))continue
   if(!checkCapacity||mowerDormCapacityAllows(data,name,pos!,planWithRow!,undefined,task.groupShiftTransitions)){
    return name
   }
   ;(pool.rejectedIdle??=[]).push(name)
  }
 }
 const tail=pool.tail
 if(tail){
  for(let i=0;i<tail.length;i++){
   const name=tail[i]!
   if(name==='')continue
   if(!checkCapacity||mowerDormCapacityAllows(data,name,pos!,planWithRow!,undefined,task.groupShiftTransitions)){
    tail[i]=''
    return name
   }
  }
 }
 return undefined
}
/** Resolve a private recovery row in place. The final task plan is kept separate. */
function selectRecoveryNames(s:RuntimeState,room:string,selected:string[],task:MowerTask,source:MowerSourceRuntime):string[] {
 const {data}=source.config===s.config?source:getMowerSourceRuntime(s)
 prepareMowerDormSelection(data,selected,room,true,false,task)
 if(!namesContains(selected,'Free'))return selected
 const trainee=data.currentOperator('train',0)?.name
 const pool=buildFreeCandidatePool(s,data,buildArrangeForbidden(s,selected,task,trainee),true)
 for(let index=0;index<selected.length;index++)if(selected[index]==='Free'){
  const card=takeMowerFreeCardFromPool(data,pool,room,index,selected,task);if(!card)throw new MowerArrangementError('Mower Free selection needs an owned idle operator: '+room+'_'+index)
  selected[index]=card
 }
 return selected
}
function collectRefreshDormIndexes(data:MowerSchedulingData,room:string,resolved:readonly string[],task:MowerTask):readonly number[] {
 invalidateMowerDormTime(data,room)
 // mowerRoomReadIndexes already requests every Free slot except on Fia tasks.
 const automatic=task.type===T.FIAMMETTA?undefined:data.plan[room]
 let indexes:number[]|undefined
 const dorms=data.dorms,groupDorms=data.groupDorms
 for(let i=0;i<dorms.length;i++){
  const bed=dorms[i]!
  if(bed.position[0]!==room)continue
  const idx=bed.position[1],name=resolved[idx]
  if(name&&automatic?.[idx]!=='Free'&&data._recoveryRegularOrGroupDorm(bed,name))(indexes??=[]).push(idx)
 }
 for(let i=0;i<groupDorms.length;i++){
  const bed=groupDorms[i]!
  if(bed.position[0]!==room)continue
  const idx=bed.position[1],name=resolved[idx]
  if(name&&automatic?.[idx]!=='Free'&&data._recoveryGroupDormBed(bed,name))(indexes??=[]).push(idx)
 }
 return indexes??EMPTY_NUMBER_ARRAY
}
function freePlanIndexes(data:MowerSchedulingData,room:string):number[] {
 const row=data.plan[room]!,out:number[]=[]
 for(let i=0;i<row.length;i++)if(row[i]==='Free')out.push(i)
 return out
}
function buildArrangeForbidden(s:RuntimeState,resolved:readonly string[],task:MowerTask,trainee:string|undefined):Set<string> {
 const set=new Set<string>(resolved)
 const plan=task.plan
 for(const r in plan){const row=plan[r]!;for(let i=0;i<row.length;i++)set.add(row[i]!)}
 const bl=s.config.freeBlacklist
 if(bl)for(let i=0;i<bl.length;i++)set.add(bl[i]!)
 if(trainee)set.add(trainee)
 return set
}
function stringArraysEqual(a:readonly string[],b:readonly string[]):boolean {
 if(a.length!==b.length)return false
 for(let i=0;i<a.length;i++)if(a[i]!==b[i])return false
 return true
}
function runEnsureDormRecovery(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache,task:MowerTask,room:string,resolved:string[],observed?:{current?:string[]}):boolean {
 const data=source.data
 return ensureMowerDormRecovery(data,source.queue,task,room,resolved,{
  arrangeTemporary:retained=>{
   const selected=selectRecoveryNames(s,room,retained,task,source)
   // Only the observation requires a full row. Confirming a short list clears
   // the trailing beds instead of writing empty occupants into those slots.
   const length=data.plan[room]!.length
   const confirmed=selected.length===length?selected:selected.slice()
   while(confirmed.length<length)confirmed.push('')
   // Observe departures before temporary single-target ordering removes them.
   // Completion is valid only after observing this exact intermediate roster.
   observeRoom(s,rates,room,task,EMPTY_NUMBER_ARRAY,confirmed,undefined,EMPTY_STRING_SET,source,perf)
   confirmPhysicalRoom(s,room,selected,source,perf)
   observeRoom(s,rates,room,task,EMPTY_NUMBER_ARRAY,undefined,confirmed,EMPTY_STRING_SET,source,perf)
  }
 },observed)
}
function resolveWorkshopDormFreeSlots(s:RuntimeState,data:MowerSchedulingData,room:string,resolved:string[],task:MowerTask,trainee:string|undefined):void {
 let ordinary:MowerOperatorState[]|undefined
 const now=data.nowMicros
 for(let index=0;index<resolved.length;index++)if(resolved[index]==='Free'){
  const cur=data.currentOperator(room,index)
  if(cur?.workshop&&cur.currentMood(now)<cur.upperLimit&&!namesContains(resolved,cur.name)){
   if(!ordinary){
    const pool=buildFreeCandidatePool(s,data,buildArrangeForbidden(s,resolved,task,trainee),false)
    ordinary=[]
    const opMap=data.operators
    const head=pool.head
    for(let j=0;j<head.length;j++){const op=opMap[head[j]!];if(op&&!op.workshop&&op.currentMood(now)<=22)ordinary.push(op)}
    if(pool.tail)for(let j=0;j<pool.tail.length;j++){const op=opMap[pool.tail[j]!];if(op&&!op.workshop&&op.currentMood(now)<=22)ordinary.push(op)}
    if(ordinary.length>1)ordinary.sort((a,b)=>a.currentMood(now)-b.currentMood(now))
   }
   const pos:[string,number]=[room,index]
   const planWithRow:MowerTaskPlan|undefined=data.alpha?{...task.plan,[room]:resolved}:undefined
   let eligible=-1
   for(let j=0;j<ordinary.length;j++){
    if(!data.alpha||mowerDormCapacityAllows(data,ordinary[j]!.name,pos,planWithRow!,undefined,task.groupShiftTransitions)){eligible=j;break}
   }
   const next=(eligible<0?undefined:ordinary.splice(eligible,1)[0])??cur;resolved[index]=next.name
  }
 }
}
function arrangeRoom(s:RuntimeState,rates:RuntimeRates,room:string,names:string[],getTime:boolean,task:MowerTask,chooseError=0,sharedRestoration:MowerTaskPlan={},existingSource?:MowerSourceRuntime,existingPerf?:SourcePerfCache):MowerTaskPlan|void {
 const source=existingSource&&existingSource.config===s.config?existingSource:getMowerSourceRuntime(s),{data}=source
 const perf=existingPerf??getSourcePerf(source)
 if(data.alpha)prepareMowerGroupExecutionTargets(data,task)
 // refresh_current_room uses cached positions when all requested slots are known.
 let current=data.currentRoom(room,true)!
 for(let i=0;i<current.length;i++)if(!current[i]&&names[i]==='Current'){
  observeRoom(s,rates,room,task,EMPTY_NUMBER_ARRAY,undefined,undefined,EMPTY_STRING_SET,source,perf)
  current=data.currentRoom(room,true)!
  break
 }
 const fia=s.config.fiammetta?.operatorId
 const resolved=new Array<string>(names.length)
 let changed=false
 for(let index=0;index<names.length;index++){
  const requested=names[index]!
  let name=requested==='Current'?(current[index]||'Free'):(requested||'Free')
  // Check the original row so a later explicit move still wins over Current.
  if(requested==='Current'&&name!=='Current'&&name!=='Free'&&namesContains(names,name))name='Free'
  if(name!=='Free')for(let prev=0;prev<index;prev++)if(resolved[prev]===name){name='Free';break}
  resolved[index]=name
  if(name!==requested)changed=true
 }
 if(changed){names.splice(0,names.length,...resolved);perf.planMutEpoch++}
 // Restoration is reserved for Fiammetta; ideal runners never enter a trade room.
 let restoration:MowerTaskPlan|undefined,fiammettaCharge=false
 if(room in data.runOrderRooms&&task.type!==T.RUN_ORDER&&!stringArraysEqual(resolved,current))
  refreshMowerRunOrderTime(source.queue,data.nowMicros,room)
 // Native captures both Fia restoration rooms before exact-noop detection (7525-7533).
 const hasFiaInResolved=!!fia&&namesContains(resolved,fia)
 if(hasFiaInResolved&&resolved.length===2&&chooseError===0){
  const target=data.operators[resolved[0]!]!
  restoration={[room]:current.slice(),[target.room]:data.currentRoom(target.room,true)!}
  Object.assign(sharedRestoration,restoration)
 }
 // Native final dorm confirmation invalidates every timer because co-residents change recovery rates.
 const fiaArrangement=task.type===T.FIAMMETTA&&hasFiaInResolved
 // Native admission resolves the final roster before recovery ordering and no-op detection.
 const isDormRoom=room.length>0&&room.charCodeAt(0)===100&&room.startsWith('dorm')
 if(isDormRoom){
  prepareMowerDormSelection(data,resolved,room,false,false,task)
  if(!relocateAndCheckMowerGroupTargets(task,room,resolved))enforceMowerGroupTargets(data,task,room,resolved)
  if(!stringArraysEqual(names,resolved)){names.splice(0,names.length,...resolved);perf.planMutEpoch++}
 }
 const refreshDorm=data.alpha&&isDormRoom&&!fiaArrangement
 const resumingRecovery=isDormRoom&&task.dormRecoveryRestore.includes(room)
 const canEnsureRecovery=isDormRoom&&task.type!==T.FIAMMETTA
 const admission=canEnsureRecovery?{current}:undefined
 let recoveryOrdered=admission?runEnsureDormRecovery(s,rates,source,perf,task,room,resolved,admission):false
 // Only a temporary recovery arrangement can change the observed positions here.
 const afterRecovery=admission?.current??current
 if(stringArraysEqual(resolved,afterRecovery)){
  if(refreshDorm&&getTime)observeRoom(s,rates,room,task,collectRefreshDormIndexes(data,room,resolved,task),undefined,undefined,EMPTY_STRING_SET,source,perf)
  return restoration
 }
 // Native get_agent_from_room(departing_plan) reads departures before selection.
 const observedWorkDepartures=data.alpha&&task.type!==T.RUN_ORDER&&task.type!==T.FIAMMETTA&&room!=='train'?observeRoom(s,rates,room,task,EMPTY_NUMBER_ARRAY,resolved,undefined,EMPTY_STRING_SET,source,perf):EMPTY_STRING_SET
 if(fiaArrangement&&resolved.length===2){
  fiammettaCharge=true
  restoration=sharedRestoration
 }
 // Alpha rebuilds these timers from the confirmed dorm roster below.
 let readTimes=refreshDorm?EMPTY_NUMBER_ARRAY:recoveryOrdered?freePlanIndexes(data,room):mowerArrangementReadIndexes(data,room,resolved,getTime,task)
 // Default get_free_list; the UI chooses eligible idle cards in ascending physical mood.
 // Account-specific tie order is the provided roster registration order.
 let traineeLoaded=false,trainee:string|undefined
 if(isDormRoom&&namesContains(resolved,'Free')){
  let hasWorkshopCur=false
  for(let index=0;index<resolved.length;index++)if(resolved[index]==='Free'){
   const cur=data.currentOperator(room,index)
   if(cur?.workshop&&cur.currentMood(data.nowMicros)<cur.upperLimit&&!namesContains(resolved,cur.name)){hasWorkshopCur=true;break}
  }
  if(hasWorkshopCur){
   trainee=data.currentOperator('train',0)?.name;traineeLoaded=true
   resolveWorkshopDormFreeSlots(s,data,room,resolved,task,trainee)
  }
 }
 // choose_agent mutates the list shared with task.plan after no-op detection.
 // Ordinary work rows have already been deduplicated above. Keep the experimental policy check.
 if(isDormRoom||data.policy.experimentalDormLogic||task.simpleDormFill)prepareMowerDormSelection(data,resolved,room,recoveryOrdered,false,task)
 const repaired=data.alpha&&(recoveryOrdered||!relocateAndCheckMowerGroupTargets(task,room,resolved))&&enforceMowerGroupTargets(data,task,room,resolved)
 if(!stringArraysEqual(names,resolved)){names.splice(0,names.length,...resolved);perf.planMutEpoch++}
 const picking=namesContains(resolved,'Free')
 if(picking){
  if(!traineeLoaded){trainee=data.currentOperator('train',0)?.name;traineeLoaded=true}
  const pool=buildFreeCandidatePool(s,data,buildArrangeForbidden(s,resolved,task,trainee),true)
  let peers:readonly string[]|undefined
  for(let index=0;index<resolved.length;index++)if(resolved[index]==='Free'){
   const card=takeMowerFreeCardFromPool(data,pool,room,index,resolved,task)
   if(!card)throw new MowerArrangementError('Mower Free selection needs an owned idle operator: '+room+'_'+index)
   peers=recordMowerAlphaDormCard(s,data,task,room,card,peers)
   resolved[index]=card
  }
  if(!stringArraysEqual(names,resolved)){names.splice(0,names.length,...resolved);perf.planMutEpoch++}
 }
 // Ideal selection knows the concrete Free cards before confirmation. Establish
 // their real recovery order now, so an identical following backup can reuse it.
 if(data.adjustForRunOrders===false&&!resumingRecovery&&canEnsureRecovery){
  // An already preserved, concrete row was just checked above. Without a
  // repair or new pick, only a fresh temporary observation can change it.
  const checked:{current?:string[]}|undefined=data.alpha&&recoveryOrdered&&!picking&&!repaired?{}:undefined
  recoveryOrdered=runEnsureDormRecovery(s,rates,source,perf,task,room,resolved,checked)
  // A temporary observation may prove a card has already reached its custom
  // recovery limit. Such completed cards are excluded from subsequent picks.
  while(recoveryOrdered&&(!checked||checked.current)){
   const prepared=resolved.slice();prepareMowerDormSelection(data,prepared,room,true,false,task);enforceMowerGroupTargets(data,task,room,prepared)
   if(stringArraysEqual(prepared,resolved))break
   const selected=selectRecoveryNames(s,room,prepared.slice(),task,source)
   let peers:readonly string[]|undefined
   for(let index=0;index<prepared.length;index++)if(prepared[index]==='Free')peers=recordMowerAlphaDormCard(s,data,task,room,selected[index]!,peers)
   resolved.splice(0,resolved.length,...selected);names.splice(0,names.length,...resolved)
   recoveryOrdered=runEnsureDormRecovery(s,rates,source,perf,task,room,resolved)
  }
  // Alpha dorm timers are always rebuilt after the final confirmation below.
  if(recoveryOrdered&&!data.alpha)readTimes=freePlanIndexes(data,room)
 }
 if(fiammettaCharge&&fia){
  const target=resolved[0]!,old=s.morale[target]!
  if(old>=24-1e-8&&s.morale[fia]!>=24-1e-8)throw new MowerShiftPreviewError('菲亚梅塔与实际充能目标均已满心情，保留充能任务，等待相关实测或安排更新')
  s.morale[target]=24;s.morale[fia]=old;s.lastFiammettaTime=s.time
  bumpMowerMoraleEpoch(s);markPhysicalDirty(source)
  s.events.push({time:s.time,type:'fiammetta',operators:[fia,target],moraleBefore:[24,old],moraleAfter:[old,24]})
  data.operators[fia]!.timeStampMicros=undefined;data.operators[target]!.timeStampMicros=undefined
 }
 confirmPhysicalRoom(s,room,resolved,source,perf)

 observeRoom(s,rates,room,task,refreshDorm?collectRefreshDormIndexes(data,room,resolved,task):readTimes,undefined,undefined,observedWorkDepartures,source,perf)
 return restoration
}
/** The executor already yields after a completed room. A nested generator
 * is needed only when selection itself has to wait for another attempt. */
function arrangeRoomSteps(s:RuntimeState,rates:RuntimeRates,room:string,names:string[],getTime:boolean,task:MowerTask,restoration:MowerTaskPlan,existingSource:MowerSourceRuntime,existingPerf:SourcePerfCache):MowerTaskPlan|void|Generator<MowerRoomReturn,MowerTaskPlan|void,void>{
 const initSource=existingSource.config===s.config?existingSource:getMowerSourceRuntime(s)
 if(initSource.data.alpha&&task.arrangementRetryRoom===room)return retryRoomSteps(s,rates,room,names,getTime,task,restoration,existingSource,existingPerf,true)
 try{
  const perf=initSource===existingSource?existingPerf:getSourcePerf(initSource)
  const result=arrangeRoom(s,rates,room,names,getTime,task,0,restoration,initSource,perf)
  initSource.lastArrangedRoom=room
  return result
 }catch(error){
  return retryRoomSteps(s,rates,room,names,getTime,task,restoration,existingSource,existingPerf,false,error)
 }
}
/** Four attempts with three back(0.5) boundaries. A deferred task has
 * already waited and begins with the same reconciliation as a retry. */
function* retryRoomSteps(s:RuntimeState,rates:RuntimeRates,room:string,names:string[],getTime:boolean,task:MowerTask,restoration:MowerTaskPlan,existingSource:MowerSourceRuntime,existingPerf:SourcePerfCache,deferred:boolean,error?:unknown):Generator<MowerRoomReturn,MowerTaskPlan|void,void>{
 for(let attempt=0;;attempt++){
  if(!deferred||attempt>0){
   rethrowMowerInfraFatal(error)
   if(error instanceof MowerShiftPreviewError)throw error
   const {data,queue}=existingSource.config===s.config?existingSource:getMowerSourceRuntime(s),queued=data.alpha&&![T.RUN_ORDER,T.FIAMMETTA,T.SKILL_UPGRADE,T.SWAP_SUPPORT].includes(task.type)&&queue.tasks.includes(task)
   const urgent=queued&&!task.dormRecoveryRestore.length&&queue.tasks.some(t=>t!==task&&!t.executionFailure&&[T.FIAMMETTA,T.RUN_ORDER,T.SWAP_SUPPORT,T.SKILL_UPGRADE].includes(t.type)&&(t.type!==T.RUN_ORDER||s.config.mowerTaskScheduling?.adjustForRunOrders!==false)&&t.timeMicros<=data.nowMicros+toMowerMicros(1/60))
   if(queued&&(attempt>=3||urgent))throw new MowerRoomArrangementDeferred(room,error)
   if(attempt>=3)throw error
   yield {room,delayMicros:500_000}
  }
  try{
   const source=existingSource.config===s.config?existingSource:getMowerSourceRuntime(s)
   const perf=source===existingSource?existingPerf:getSourcePerf(source)
   observeRoom(s,rates,room,task,EMPTY_NUMBER_ARRAY,undefined,undefined,EMPTY_STRING_SET,source,perf)
   const actual=source.data.currentRoom(room,true)!
   const matched=actual.length===names.length&&actual.every((name,index)=>name===names[index]||names[index]==='Free')
   const result=matched?restoration:arrangeRoom(s,rates,room,names,getTime,task,attempt+1,restoration,source,perf)
   source.lastArrangedRoom=room
   return result
  }catch(next){error=next}
 }
}
// Most planning passes already have a Fiammetta task and no imminent exhaustion.
// Keep timer reads and group updates outside the scan over all operators.
function scheduleFiammetta(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,fia:NonNullable<RuntimeConfig['fiammetta']>):void {
 const {data,queue}=source
 const op=data.operators[fia.operatorId]
 if(!op?.room.startsWith('dorm'))return
 const ready=mowerFiaReadyMicros(op,data.nowMicros,()=>{
  const index=op.currentIndex===-1?op.index:op.currentIndex
  observeRoom(s,rates,op.room,undefined,[index],undefined,undefined,EMPTY_STRING_SET,source)
  return data.nowMicros+toMowerMicros(Math.max(0,(24-s.morale[fia.operatorId]!)/2))
 })
 if(ready>data.nowMicros||!mowerFiaTargetsFull(data,fia.orderedTargets)){
  const task=new MowerTask({type:T.FIAMMETTA});task.timeMicros=ready;queue.tasks.push(task)
 }
}
function scheduleExhaustOff(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,data:MowerSchedulingData,queue:MowerTaskQueue,op:MowerOperatorState):boolean {
 observeRoom(s,rates,op.currentRoom,undefined,[op.currentIndex],undefined,undefined,EMPTY_STRING_SET,source)
 const rate=-physicalRate(s,rates,op.name,op.currentRoom),mood=s.morale[op.name]!,group=op.group?data.group(op.group).map(n=>data.operators[n]!):[]
 const fullGroups=new Set(data.operatorList().filter(p=>p.restInFull&&p.group&&!p.room.startsWith('dorm')).map(p=>p.group))
 const margin=op.restInFull||fullGroups.has(op.group)?10:30
 let due=data.nowMicros
 if(rate>0&&mood>0)due=data.nowMicros+toMowerMicros((mood-op.lowerLimit)/rate-margin/60)
 else if(op.currentMood(data.nowMicros)>op.lowerLimit+.25&&op.depletionRate!==0)due=data.nowMicros+toMowerMicros((op.currentMood(data.nowMicros)-op.lowerLimit-.25)/op.depletionRate-margin/60)
 const exhaustedTime=due<data.nowMicros
 due=Math.max(data.nowMicros,due)
 let shared=false
 if(op.group)for(const peer of group.filter(p=>p.exhaustRequire)){
  const old=mowerPendingExhaust(queue.tasks,peer.name)
  if(!old)continue
  if(!old.retainsExecution){
   old.timeMicros=Math.min(old.timeMicros,due)
   if(!old.metadata.split(',').includes(op.name))old.metadata+=','+op.name
  }
  shared=true
 }
 if(!shared){const task=new MowerTask({type:T.EXHAUST_OFF,metadata:op.name});task.timeMicros=due;queue.tasks.push(task)}
 return exhaustedTime
}
function scheduleFiaAndExhaust(s:RuntimeState,rates:RuntimeRates,existingSource?:MowerSourceRuntime):void {
 const source=existingSource&&existingSource.config===s.config?existingSource:getMowerSourceRuntime(s),{data,queue}=source,fia=s.config.fiammetta
 if(fia){
  let hasFia=false
  const qTasks=queue.tasks
  for(let i=0;i<qTasks.length;i++)if(qTasks[i]!.type===T.FIAMMETTA){hasFia=true;break}
  if(!hasFia)scheduleFiammetta(s,rates,source,fia)
 }
 const ops=data._roleList('exhaust'),working=mowerForcedWorkGroups(data)
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(!op.exhaustRequire||working.has(op.group)||op.isResting()||!op.isHigh()||!data.plan[op.currentRoom]||op.currentMood(data.nowMicros)>op.lowerLimit+2||mowerPendingExhaust(queue.tasks,op.name))continue
  if(scheduleExhaustOff(s,rates,source,data,queue,op))break
 }
}
/** Read live native room data; primary-only data.plan loses replacement lists. */
export function mowerRunOrderContext(s:RuntimeState,existingSource?:MowerSourceRuntime):[RunOrderPlanningState,RunOrderPlanningSeam]{
 const source=existingSource&&existingSource.config===s.config?existingSource:getMowerSourceRuntime(s)
 // The simulator's compiled template already contains the source rows in
 // native order. Each read still takes the live rooms, queue and policy.
 const template=source.data._isPrivateRoster()?makeDataTemplateCache.get(s.config):undefined
 const state:RunOrderPlanningState={
  plan:template&&template.sourcePlan===s.config.mowerSourcePlan?template.orderedSourcePlan:Object.fromEntries(mowerPlanEntries(s.config.mowerSourcePlan!)),
  runOrderRooms:Object.keys(source.data.runOrderRooms),queue:source.queue,
  configuredDelayMinutes:s.config.mowerTaskScheduling?.configuredDelayMinutes??3,
  droneRoom:s.config.mowerDroneRoom??null,flags:source.runFlags!,
 }
 const seam:RunOrderPlanningSeam={
  nowMicros:()=>toMowerMicros(s.time),
  currentDormOccupants:room=>(s.mowerSource&&s.mowerSource.config===s.config?s.mowerSource:getMowerSourceRuntime(s)).data.currentRoom(room),
  scheduling:{...s.config.mowerTaskScheduling,alpha:source.data.alpha},
 }
 return [state,seam]
}
/** A failed ordinary read owns an independent refresh, not the remaining batch. */
function* readMowerOrderRoom(s:RuntimeState,rates:RuntimeRates,room:string,refresh?:MowerTask,existingSource?:MowerSourceRuntime):Generator<MowerNativeIOYield,boolean,void>{
 const source=existingSource&&existingSource.config===s.config?existingSource:getMowerSourceRuntime(s),startedAt=source.data.nowMicros,[state,seam]=mowerRunOrderContext(s,source)
 try{
  yield* bridgeMowerNativeIO(planDefaultRunOrder(state,seam,room),request=>rates.mowerRunOrderIO!(request,s))
  if(refresh&&source.queue.tasks.includes(refresh))source.queue.consume(refresh)
  return true
 }catch(error){
  rethrowMowerInfraFatal(error)
  const pending=refresh??source.queue.tasks.find(task=>task.type===T.REFRESH_TIME&&task.metadata===room)??new MowerTask({time:fromMowerMicros(startedAt),type:T.REFRESH_TIME,metadata:room})
  if(!source.queue.tasks.includes(pending))source.queue.tasks.push(pending)
  retainMowerFailedTask(s,getMowerSourceRuntime(s).data,pending,error instanceof Error?error.message:String(error),[room])
  s.diagnostics.push({code:'mower-order-read-failed',message:room+': '+(error instanceof Error?error.message:String(error))})
  const returnMain=(function*():RunOrderGenerator<void>{
   const observation=yield {kind:'return-main',room}
   if(!Number.isSafeInteger(observation.observedAtMicros)||observation.observedAtMicros!==toMowerMicros(s.time))throw new Error('Order failure return must describe the advanced scheduler wall clock')
  })()
  yield* bridgeMowerNativeIO(returnMain,request=>rates.mowerRunOrderIO!(request,s))
  return false
 }
}
function mowerClueState(s:RuntimeState):MowerClueLifecycleState {
 const source=getMowerSourceRuntime(s)
 return {
  queue:source.queue,flags:source.runFlags!,
  get partyTimeMicros(){return source.partyTimeMicros??null},
  set partyTimeMicros(value){source.partyTimeMicros=value},
  get dataPartyTime(){const value=getMowerSourceRuntime(s).data.partyTime;return typeof value==='boolean'?value:value?.timeMicros??null},
  set dataPartyTime(value){getMowerSourceRuntime(s).data.partyTime=typeof value==='number'?{timeMicros:value}:value},
  get lastClueMicros(){return source.lastClueMicros??null},
  set lastClueMicros(value){source.lastClueMicros=value},
  leifengMode:s.config.mowerServices?.leifengMode??true,clueCount:s.config.mowerClueObservations?.clueCount??0,clueCountLimit:9,
  mall:{maaMallEnable:true,maaMallMode:'maa'},waitingScenes:[],
 }
}
/** The startup visit completes on the ordinary I/O clock before initialization. */
function continueMowerStartup(s:RuntimeState,rates:RuntimeRates,existingSource?:MowerSourceRuntime):boolean {
 const source=existingSource&&existingSource.config===s.config?existingSource:getMowerSourceRuntime(s),previous=source.phaseExecution
 if(previous&&!previous.startup||source.execution)return false
 if(previous?.startup&&previous.wakeMicros>source.data.nowMicros)return true
 if(!previous&&source.startupRunOrderCheckPending===false)return false
 if(!rates.mowerRunOrderIO){source.startupRunOrderCheckPending=false;if(hasOwnKeys(source.data.runOrderRooms)&&!hasDiagnostic(s,'mower-run-order-io-unavailable'))s.diagnostics.push({code:'mower-run-order-io-unavailable',message:'Native run-order lifecycle observations are absent; full Mower parity is unavailable'});return false}
 const [state,seam]=mowerRunOrderContext(s)
 const steps=previous?.steps??bridgeMowerNativeIO(executeMowerRunOrderStartup(source,state,{
  ...seam,maintenancePaused:()=>!!s.config.mowerMaintenanceRunOrderPaused,
  readMood:room=>{
   const data=getMowerSourceRuntime(s).data,names=physicalRoom(s,room,data.plan[room]?.length??5)
   if(names.some(name=>name&&(!Number.isFinite(s.morale[name])||s.morale[name]!<0||s.morale[name]!>24)))throw new MowerRecognizeError('启动读单未核实槽位心情：'+room)
   observeRoom(s,rates,room,undefined,names.map((_,index)=>index))
   if(names.some((name,index)=>name&&(!data.operators[name]||data.operators[name]!.moodIsPrediction||data.operators[name]!.timeStampMicros!==data.nowMicros||data.operators[name]!.currentRoom!==room||data.operators[name]!.currentIndex!==index)))throw new MowerRecognizeError('启动读单未核实实际驻员：'+room)
   ;(source.startupMoodObservations??={})[room]=mowerStartupMoodSignature(data,room)
  },
  onReadFailure:(room,error)=>s.diagnostics.push({code:'mower-startup-order-read-failed',message:room+': '+(error instanceof Error?error.message:String(error))}),
 }),request=>rates.mowerRunOrderIO!(request,s))
 let next=steps.next()
 while(!next.done&&next.value.delayMicros===0)next=steps.next()
 if(!next.done){source.phaseExecution={steps,wakeMicros:toMowerMicros(s.time)+next.value.delayMicros,skipPlanning:false,startup:true};return true}
 if(previous?.startup)source.phaseExecution=undefined
 return false
}
function runMowerCorrectDorm(data:MowerSchedulingData,perf:SourcePerfCache):void {
 const now=data.nowMicros,ops=data.operators,dorms=data.dorms,groupDorms=data.groupDorms
 let needsCorrect=false,settled=false
 for(let i=0;i<dorms.length;i++){
  const bed=dorms[i]!
  if(!bed.name)continue
  const op=ops[bed.name]
  if(!op)continue
  if(!data._recoveryRegularOrGroupDorm(bed,bed.name)||op.currentRoom!==bed.position[0]||op.currentIndex!==bed.position[1]){needsCorrect=true;break}
  if(bed.timeMicros!==undefined&&bed.timeMicros<now){
   if(!mowerSettledIdleBed(data,bed)){needsCorrect=true;break}
   settled=true
  }
 }
 if(!needsCorrect&&groupDorms.length){
  for(let i=0;i<groupDorms.length;i++){
   const bed=groupDorms[i]!
   if(!bed.name)continue
   const op=ops[bed.name]
   if(!op)continue
   if(!data.recoveryDorm(bed,bed.name)||op.currentRoom!==bed.position[0]||op.currentIndex!==bed.position[1]||(bed.timeMicros!==undefined&&bed.timeMicros<now)){needsCorrect=true;break}
  }
 }
 if(needsCorrect){mowerCorrectDorm(data);perf.syncEpoch++}
 else if(settled){
  // Keep other public projections and wake checks on their normal epoch.
  // Only reuse these two reads if no observable field needed correction.
  const before=perf.syncEpoch++,ec=perf.emptyCorr,rm=perf.readMood
  if(ec?.data===data&&ec.syncEpoch===before)ec.syncEpoch=perf.syncEpoch
  if(rm?.data===data&&rm.syncEpoch===before)rm.syncEpoch=perf.syncEpoch
 }
}
interface MowerPlanningStartState {
 proceed:boolean
 corrData:MowerSchedulingData
 corrSyncEpoch:number
 corrIdleRefreshEpoch:number
 corrMeta:MowerCorrectionMeta
}
function skipRunFlags(source:MowerSourceRuntime):void {
 const f=source.runFlags
 if(f){f.planned=true;f.todoTask=true;f.collectNotification=true}
 else source.runFlags={planned:true,todoTask:true,collectNotification:true}
}
function getPerfSkipFn(source:MowerSourceRuntime,perf:SourcePerfCache):()=>void {
 return perf.skipFn??=(()=>skipRunFlags(source))
}
function getPerfDependencyReturnFn(s:RuntimeState,perf:SourcePerfCache):(data:MowerSchedulingData,retained:MowerTask,candidate:MowerTask,pending:readonly MowerTask[])=>boolean {
 if(perf.boundState!==s||!perf.dependencyReturnFn){
  perf.boundState=s
  perf.boundRates=undefined
  perf.dependencyReturnFn=(data:MowerSchedulingData,retained:MowerTask,candidate:MowerTask,pending:readonly MowerTask[])=>!!s.mowerShiftModel&&mowerVerifiedRecoveryDependencyReturn(data,retained,candidate,pending,s.mowerShiftModel)
  perf.onSolverExceptionFn=undefined
  perf.onSolverBlockedFn=undefined
  perf.coordRatesFn=undefined
 }
 return perf.dependencyReturnFn
}
function computeCoordinationRates(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,projected:MowerSchedulingData){
 if(!rates.forecastRates)return undefined
 const pOps=projected.operatorList()
 const cached=coordForecastCache.get(projected)
 if(
  cached!==undefined&&
  cached.posEpoch===projected.posMutationEpoch&&
  cached.state===s&&
  cached.source===source&&
  cached.config===s.config&&
  cached.opCount===pOps.length
 ){
  const moods=cached.moods,morale=cached.morale
  for(let i=0;i<pOps.length;i++){
   const op=pOps[i]!,m=op.mood
   if(m!==moods[i]){moods[i]=m;morale[op.name]=m}
  }
  cached.runtimeState.time=fromMowerMicros(projected.nowMicros)
  return rates.forecastRates(cached.runtimeState)
 }
 coordBedSlotsScratch.clear()
 const pDorms=projected.dorms,pGroupDorms=projected.groupDorms
 for(let i=0;i<pDorms.length;i++){const pos=pDorms[i]!.position;coordBedSlotsScratch.add(getRoomSlots(pos[0],pos[1]+1)[pos[1]]!)}
 for(let i=0;i<pGroupDorms.length;i++){const pos=pGroupDorms[i]!.position;coordBedSlotsScratch.add(getRoomSlots(pos[0],pos[1]+1)[pos[1]]!)}
 const occupants:Record<string,string>={},bedOccupants:Record<string,string>={},morale:Record<string,number>={}
 const moods=new Array<number>(pOps.length)
 for(let i=0;i<pOps.length;i++){
  const op=pOps[i]!,m=op.mood
  moods[i]=m
  morale[op.name]=m
  const cr=op.currentRoom
  if(cr){
   const ci=op.currentIndex
   const key=ci>=0?getRoomSlots(cr,ci+1)[ci]!:cr+'_'+ci
   ;(coordBedSlotsScratch.has(key)?bedOccupants:occupants)[key]=op.name
  }
 }
 coordBedSlotsScratch.clear()
 const runtimeState:RuntimeState={...s,time:fromMowerMicros(projected.nowMicros),occupants,bedOccupants,morale,mowerSource:{...source,data:projected}}
 coordForecastCache.set(projected,{posEpoch:projected.posMutationEpoch,state:s,source,config:s.config,opCount:pOps.length,ops:pOps,moods,occupants,bedOccupants,morale,runtimeState})
 return rates.forecastRates(runtimeState)
}
function ensurePerfSolverFns(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache):void {
 const depFn=getPerfDependencyReturnFn(s,perf)
 void depFn
 if(!perf.onSolverExceptionFn){
  perf.onSolverExceptionFn=(error:unknown)=>s.diagnostics.push({code:'mower-plan-solver-exception',message:error instanceof Error?error.message:String(error)})
 }
 if(!perf.isDormReplacementFn){
  perf.isDormReplacementFn=(n:string)=>mowerIsDormReplacement(source.data,n)
 }
 if(!perf.isMasteryBusyFn){
  perf.isMasteryBusyFn=(n:string)=>source.data.busyRestingNames.has(n)
 }
 if(!perf.onSolverBlockedFn){
  perf.onSolverBlockedFn=(names:string[])=>{
   const op=source.data.operators[names[0]!]!,key=op.group?'group:'+op.group:'slot:'+op.room+'_'+op.index,message=key+': insufficient available candidates or beds; original occupants retained'
   if(!s.diagnostics.some(d=>d.code==='group-blocked'&&d.message===message))s.diagnostics.push({code:'group-blocked',message})
  }
 }
 if(perf.boundRates!==rates||!perf.coordRatesFn){
  perf.boundRates=rates
  perf.coordRatesFn=(projected:MowerSchedulingData)=>computeCoordinationRates(s,rates,source,projected)
 }
}
function buildMowerSolverOptions(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache){
 ensurePerfSolverFns(s,rates,source,perf)
 const curData=source.config===s.config?source.data:getMowerSourceRuntime(s).data
 const resTasks=mowerReservationTasks(source,source.activeTask)
 const reservations=hasTaskReservations(curData,resTasks)
  ?mowerReplacementReservations(curData,resTasks,source.activeTask?.urgentRecoveryRequestNames)
  :{reservedNames:EMPTY_STRING_SET,reservedSlots:EMPTY_STRING_SET}
 return {
  dependencyReturn:perf.dependencyReturnFn!,
  urgentRecoveryPendingSupporters:urgentPendingSupporters(source.queue.tasks),
  urgentExhaust:!!source.activeTask&&!source.activeTask.ordinaryCoordination&&(source.activeTask.type===T.EXHAUST_OFF||source.activeTask.exhaustSupport),
  reservedNames:reservations.reservedNames,
  reservedSlots:reservations.reservedSlots,
  coordinationRates:perf.coordRatesFn!,
  priorityScheduling:s.config.mowerTaskScheduling,
  onException:perf.onSolverExceptionFn!,
  fiaTargets:s.config.fiammetta?.orderedTargets??[],
  isDormReplacement:perf.isDormReplacementFn!,
  isMasteryBusy:perf.isMasteryBusyFn!,
  onBlocked:perf.onSolverBlockedFn!,
 }
}
function syncMowerGroupRequests(s:RuntimeState,source:MowerSourceRuntime,perf:SourcePerfCache):boolean {
 const data=source.data
 if(!data.backupGroupTasks.length)return false
 const queue=source.queue
 const groupTasks=source.backupGroupTaskState??={issued:new Set(),held:new Set()}
 const parked=[...(source.waitingRecovery??[]),...(source.waitingGroupShifts??[])].map(wait=>wait.task)
 syncMowerBackupGroupTasks(data,queue,groupTasks.issued,parked)
 if(source.waitingRecovery)source.waitingRecovery=source.waitingRecovery.filter(wait=>parked.includes(wait.task))
 if(source.waitingGroupShifts)source.waitingGroupShifts=source.waitingGroupShifts.filter(wait=>parked.includes(wait.task))
 const held=mowerHeldRestGroups(data)
 const released=[...groupTasks.held].some(group=>!held.has(group))
 if(released||queue.tasks.some(task=>task.waitingForcedRest)){
  tryResumeFailedTasks(s,source,perf)
 }
 if(released)planMowerMetadata(data,queue,getPerfDependencyReturnFn(s,perf))
 groupTasks.held=held
 return true
}
function runMowerBackupPhase(s:RuntimeState,source:MowerSourceRuntime,perf:SourcePerfCache,onPhase:((phase:BackupTiming)=>boolean)|undefined,phase:BackupTiming,_task?:MowerTask,context:MowerBackupContext={appendEmptyTask:true,restoreOnDeactivate:false}):MowerBackupResult {
 if(!onPhase)return {changed:false,generated:[]}
 const queue=source.queue,qTasks=queue.tasks,nowMicros=source.data.nowMicros
 for(let i=0;i<qTasks.length;i++){
  const t=qTasks[i]!
  if(t.executionFailure)continue
  if(t.backupShiftActive)return {changed:false,generated:[]}
  if(t.type===T.FIAMMETTA&&t.timeMicros<=nowMicros)return {changed:false,generated:[]}
 }
 if(_task?.type===T.FIAMMETTA)return {changed:false,generated:[]}
 const previousConfig=s.config
 s.mowerBackupContext=context;s.mowerBackupGenerated=[]
 const changed=onPhase(phase)
 const generated=s.mowerBackupGenerated??[];delete s.mowerBackupContext
 if(source.config!==s.config||generated.length)getMowerSourceRuntime(s)
 if(changed||previousConfig!==s.config){perf.syncEpoch++;perf.physicalEpoch++;bumpMowerAllPhysicalEpochs(s)}
 for(let i=0;i<generated.length;i++){const task=generated[i]!;if(!queue.tasks.includes(task))queue.tasks.push(task)}
 if(previousConfig!==s.config){
  let hasMetaTask=false
  const curTasks=queue.tasks
  for(let i=0;i<curTasks.length;i++){const tt=curTasks[i]!.type;if(tt===T.SHIFT_ON||tt===T.RELEASE_DORM){hasMetaTask=true;break}}
  if(hasMetaTask)planMowerMetadata(source.data,queue,getPerfDependencyReturnFn(s,perf))
 }
 if(s.mowerSource!==source||source.config!==s.config)throw new Error('Mower source config identity lost')
 return {changed,generated}
}
function* mowerClueSteps(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache,onPhase:((phase:BackupTiming)=>boolean)|undefined,flow:boolean):Generator<MowerNativeIOYield,null,void>{
 if(!rates.mowerClueIO)throw new Error('Native clue lifecycle requires explicit observations')
 const generator=(flow?runMowerClueFlow:executeMowerClueNew)(mowerClueState(s),{nowMicros:()=>toMowerMicros(s.time)})
 return yield* bridgeMowerNativeIO(generator,request=>{
  if(request.kind!=='backup-plan')return rates.mowerClueIO!(request,s)
  return {delayMicros:0,observe:()=>({kind:request.kind,observedAtMicros:toMowerMicros(s.time),value:runMowerBackupPhase(s,source,perf,onPhase,'END')})}
 },()=> 'meeting')
}
function* mowerClueTaskGen(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache,onPhase:((phase:BackupTiming)=>boolean)|undefined,task:MowerTask):Generator<MowerRoomReturn,boolean,void>{
 yield* mowerClueSteps(s,rates,source,perf,onPhase,true)
 source.queue.consume(task)
 return true
}
function* mowerRefreshTaskGen(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,task:MowerTask):Generator<MowerRoomReturn,boolean,void>{
 if(yield* readMowerOrderRoom(s,rates,task.metadata,task,source)){source.runFlags!.todoTask=true;source.runFlags!.collectNotification=true}
 return true
}
function noPendingMowerTask(s:RuntimeState,queue:MowerTaskQueue,minutes:number):boolean {
 const limit=toMowerMicros(s.time)+minutes*60_000_000
 const qTasks=queue.tasks
 for(let i=0;i<qTasks.length;i++){const t=qTasks[i]!;if(!t.executionFailure&&t.timeMicros<limit)return false}
 return true
}
function todoTaskNeedsIO(s:RuntimeState,source:MowerSourceRuntime):boolean {
 const settings=s.config.mowerServices,nowMicros=toMowerMicros(s.time),queue=source.queue
 const enableParty=settings?.enableParty??true
 const lastClue=source.lastClueMicros??null
 if(enableParty&&(lastClue===null||nowMicros-lastClue>3_600_000_000)&&noPendingMowerTask(s,queue,3))return true
 const droneRoom=s.config.mowerDroneRoom??null
 const droneTime=source.droneTimeMicros??null
 if(droneRoom!==null&&(droneTime===null||droneTime<nowMicros-toMowerMicros(settings?.droneIntervalHours??3))&&noPendingMowerTask(s,queue,2))return true
 const reloadRooms=settings?.reloadRooms??null
 const reloadTime=source.reloadTimeMicros??null
 if(reloadRooms!==null&&noPendingMowerTask(s,queue,2)&&(reloadTime===null||reloadTime<nowMicros-toMowerMicros(settings?.maaGapHours??3)))return true
 return false
}
function runMowerPlanningStart(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache):MowerPlanningStartState {
 if(source.planningMoodRefreshNames){
  const current=source.data,rooms=new Map<string,number[]>()
  for(const name of source.planningMoodRefreshNames){
   const op=current.operators[name];if(!op?.currentRoom)continue
   const indexes=rooms.get(op.currentRoom)??[]
   indexes.push(op.currentIndex);rooms.set(op.currentRoom,indexes)
  }
  source.planningMoodRefreshNames=undefined
  for(const [room,indexes] of rooms)observeRoom(s,rates,room,undefined,indexes,undefined,undefined,EMPTY_STRING_SET,source,perf)
 }
 readAgentMood(s,rates,source,perf)
 const corrData=source.data
 const corrSyncEpoch=perf.syncEpoch
 const corrIdleRefreshEpoch=corrData.idleDormRefreshEpoch
 const ec=perf.emptyCorr
 const corrMeta:MowerCorrectionMeta={dormSuppressed:false,empty:false,usedPending:false}
 let proceed:boolean
 if(ec&&ec.data===corrData&&ec.syncEpoch===corrSyncEpoch&&ec.posEpoch===corrData.posMutationEpoch&&ec.idleEpoch===corrIdleRefreshEpoch&&corrData.nowMicros<=ec.validUntilMicros&&corrData.alpha&&!corrData.waitingRecoveryNames.size&&!corrData.busyRestingNames.size&&!corrData.backupExplicitTasks.length&&!hasOwnKeys(corrData.groupRecoveryFullMembers)&&corrData.excludedCandidates.size===ec.exclSize&&corrData.dormMoodEstimates.size===ec.estSize&&corrData.operatorList().length===ec.opCount&&(corrData.pendingGroupTransitions===EMPTY_GROUP_TRANSITIONS||!hasOwnKeys(corrData.pendingGroupTransitions))){
  corrMeta.empty=true
  proceed=true
 }else{
  proceed=!planMowerCorrection(corrData,source.queue,false,undefined,true,getPerfSkipFn(source,perf),s.config.mowerTaskScheduling,corrMeta)
  if(proceed&&corrMeta.empty&&!corrMeta.dormSuppressed&&!corrMeta.usedPending&&corrMeta.validUntilMicros!==undefined&&corrMeta.validUntilMicros>=corrData.nowMicros&&corrData.alpha&&!corrData.waitingRecoveryNames.size&&!corrData.busyRestingNames.size&&!corrData.backupExplicitTasks.length&&(corrData.pendingGroupTransitions===EMPTY_GROUP_TRANSITIONS||!hasOwnKeys(corrData.pendingGroupTransitions))){
   perf.emptyCorr={data:corrData,syncEpoch:corrSyncEpoch,posEpoch:corrData.posMutationEpoch,idleEpoch:corrIdleRefreshEpoch,opCount:corrData.operatorList().length,exclSize:corrData.excludedCandidates.size,estSize:corrData.dormMoodEstimates.size,validUntilMicros:corrMeta.validUntilMicros}
  }
 }
 return {proceed,corrData,corrSyncEpoch,corrIdleRefreshEpoch,corrMeta}
}
function runMowerPlanningAfterOrder(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache,onPhase:((phase:BackupTiming)=>boolean)|undefined,ranOrderTail:boolean,st:MowerPlanningStartState):void {
 const queue=source.queue
 const current=source.config===s.config?source.data:getMowerSourceRuntime(s).data
 scheduleFiaAndExhaust(s,rates,source)
 const ordinaryPlan=planMowerOrdinary(current,queue,buildMowerSolverOptions(s,rates,source,perf))
 if(ordinaryPlan&&hasOwnKeys(ordinaryPlan))perf.syncEpoch++
 let filledEmptyDorms=false,dormFillTask:MowerTask|undefined
 if(current.alpha){
  if(hasEmptyDormOrFillTask(current,queue.tasks)){fillMowerAlphaEmptyDorms(current,queue,{priorityScheduling:s.config.mowerTaskScheduling},true);filledEmptyDorms=true}
  if(current.freeRoom||!queue.find({time:s.time+5/60,ignoreRunOrders:s.config.mowerTaskScheduling?.adjustForRunOrders===false}))dormFillTask=planMowerAlphaDormFill(current,queue,false,s.config.mowerTaskScheduling)
 }
 if(!mowerPlanningHasNearTask(current,queue,s.config.mowerTaskScheduling)){
  const observedAny=readAgentMood(s,rates,source,perf)
  const canReuseEmpty=current.alpha
   &&!observedAny
   &&st.corrMeta.empty
   &&!st.corrMeta.dormSuppressed
   &&!st.corrMeta.usedPending
   &&!ranOrderTail
   &&!filledEmptyDorms
   &&!dormFillTask
   &&current===st.corrData
   &&perf.syncEpoch===st.corrSyncEpoch
   &&current.idleDormRefreshEpoch===st.corrIdleRefreshEpoch
   &&(!ordinaryPlan||!hasOwnKeys(ordinaryPlan))
  if(canReuseEmpty)runMowerBackupPhase(s,source,perf,onPhase,'END')
  else if(!planMowerCorrection(current,queue,false,undefined,false,getPerfSkipFn(source,perf),s.config.mowerTaskScheduling))runMowerBackupPhase(s,source,perf,onPhase,'END')
 }
}
function tryRunMowerOrderTailSync(s:RuntimeState,source:MowerSourceRuntime,perf:SourcePerfCache):'noop'|'mutated-noop'|'needs-io' {
 const queue=source.queue
 const curData=source.config===s.config?source.data:getMowerSourceRuntime(s).data
 const roRooms=curData.runOrderRooms
 if(!hasOwnKeys(roRooms))return 'noop'
 const plan=curData.plan
 for(const room in plan){
  if(room.includes('dormitory')&&curData.currentRoom(room)?.length!==5)return 'noop'
 }
 let mutated=false
 if(tryResumeFailedTasks(s,source,perf))mutated=true
 const nowMicros=toMowerMicros(s.time),qTasks=queue.tasks
 for(const room in roRooms){
  let found=false
  for(let i=0;i<qTasks.length;i++){
   const t=qTasks[i]!
   if(isMowerRunOrderTask(t)&&(t.metadata===room||room in t.plan)){found=true;break}
  }
  if(!found){qTasks.push(new MowerTask({time:fromMowerMicros(nowMicros),type:T.REFRESH_TIME,metadata:room}));mutated=true}
 }
 let hasDueRefresh=false
 for(let i=0;i<qTasks.length;i++){
  const t=qTasks[i]!
  if(t.type===T.REFRESH_TIME&&!t.executionFailure&&t.timeMicros<=nowMicros&&(t.metadata in roRooms)){hasDueRefresh=true;break}
 }
 if(!hasDueRefresh)return mutated?'mutated-noop':'noop'
 if(mowerOrderReadPriorityTasks(qTasks,nowMicros,{...s.config.mowerTaskScheduling,alpha:curData.alpha}).length)return mutated?'mutated-noop':'noop'
 return 'needs-io'
}
function* returnMowerToInfraMain(s:RuntimeState):Generator<MowerRoomReturn,void,void>{
 if(!s.mowerUI||s.mowerUI.scene==='INFRA_MAIN'||s.mowerUI.scene==='INFRA_TODOLIST')return
 if(s.mowerUI.scene!=='INFRA_DETAILS')throw new Error('Native scene graph input is unavailable for '+s.mowerUI.scene)
 // graph.py infra_back directly calls BaseSolver.back(), whose default sleep is one second.
 yield {room:s.mowerUI.lastRoom,delayMicros:s.config.mowerFastZeroDelayUI?0:1_000_000,nativeRunOrderIO:true}
 s.mowerUI.scene='INFRA_MAIN';s.mowerUI.lastRoom=''
}
function* mowerPlanningSteps(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache,onPhase:((phase:BackupTiming)=>boolean)|undefined,ranSyncPreamble:boolean,skipPlanning:boolean,pendingOrderTailSt:MowerPlanningStartState|undefined):Generator<MowerRoomReturn,void,void>{
 const queue=source.queue
 if(s.mowerUI&&s.mowerUI.scene!=='INFRA_MAIN'&&s.mowerUI.scene!=='INFRA_TODOLIST')yield* returnMowerToInfraMain(s)
 if(!ranSyncPreamble&&(skipPlanning||queue.find({time:s.time+1/60,ignoreRunOrders:s.config.mowerTaskScheduling?.adjustForRunOrders===false})))skipRunFlags(source)
 if(!source.runFlags!.planned){
  try {
  const st=pendingOrderTailSt??runMowerPlanningStart(s,rates,source,perf)
  if(st.proceed){
   let ranOrderTail=false
   if(rates.mowerRunOrderIO&&!source.arrangementOrderReadDone){
    ranOrderTail=true
    const [state,seam]=mowerRunOrderContext(s,source)
    yield* executeMowerRunOrderTail(state,{
     ...seam,resumeFailures:()=>{if(source.config!==s.config)getMowerSourceRuntime(s);tryResumeFailedTasks(s,source,perf)},
     readRoom:(room,refresh)=>readMowerOrderRoom(s,rates,room,refresh,source),
    },source.lastArrangedRoom)
   }else if(!rates.mowerRunOrderIO&&hasOwnKeys(source.data.runOrderRooms)&&!hasDiagnostic(s,'mower-run-order-io-unavailable')){
    s.diagnostics.push({code:'mower-run-order-io-unavailable',message:'Native run-order lifecycle observations are absent; full Mower parity is unavailable'})
   }
   runMowerPlanningAfterOrder(s,rates,source,perf,onPhase,ranOrderTail,st)
  }else skipRunFlags(source)
  }catch(error){
   rethrowMowerInfraFatal(error)
   s.diagnostics.push({code:'mower-planning-exception',message:error instanceof Error?error.message:String(error)})
   source.error=true
  }
  source.runFlags!.planned=true
 }
 if(s.mowerUI&&s.mowerUI.scene!=='INFRA_MAIN'&&s.mowerUI.scene!=='INFRA_TODOLIST')yield* returnMowerToInfraMain(s)
 let retryTimes=3
 while(!source.runFlags!.todoTask){
  try {
  if(rates.mowerTodoTaskIO&&rates.mowerClueIO){
   const settings=s.config.mowerServices
   const todoState:MowerTodoTaskState={
    queue,flags:source.runFlags!,enableParty:settings?.enableParty??true,
    get lastClueMicros(){return source.lastClueMicros??null},set lastClueMicros(value){source.lastClueMicros=value},
    get droneRoom(){return s.config.mowerDroneRoom??null},get runOrderRooms(){return []},
    get droneTimeMicros(){return source.droneTimeMicros??null},set droneTimeMicros(value){source.droneTimeMicros=value},
    droneIntervalHours:settings?.droneIntervalHours??3,reloadRooms:settings?.reloadRooms??null,
    get reloadTimeMicros(){return source.reloadTimeMicros??null},set reloadTimeMicros(value){source.reloadTimeMicros=value},
    maaGapHours:settings?.maaGapHours??3,
   }
   yield* bridgeMowerNativeIO(executeMowerTodoTask(todoState,{nowMicros:()=>toMowerMicros(s.time)}),request=>{
    if(request.kind==='reload')return (function*(){
     const reloadState={rooms:request.rooms,reloadTimeMicros:source.reloadTimeMicros??null,width:1920,height:1080,waitingScenes:[]}
     const value=yield* bridgeMowerNativeIO(executeMowerReload(reloadState,{nowMicros:()=>toMowerMicros(s.time),isMowerExit:error=>error instanceof MowerExitError}),step=>{
      if(!rates.mowerReloadIO)throw new Error('Native nonempty reload lifecycle observations are unavailable')
      return rates.mowerReloadIO(step,s)
     })
     return {kind:request.kind,observedAtMicros:toMowerMicros(s.time),value:{result:value,reloadTimeMicros:reloadState.reloadTimeMicros}}
    })()
    if(request.kind!=='clue-new')return rates.mowerTodoTaskIO!(request,s)
    return (function*(){const value=yield* mowerClueSteps(s,rates,source,perf,onPhase,false);return {kind:request.kind,observedAtMicros:toMowerMicros(s.time),value}})()
   })
  }else{
   if(!hasDiagnostic(s,'mower-todo-io-unavailable'))s.diagnostics.push({code:'mower-todo-io-unavailable',message:'Native clue/drone/reload lifecycle input is unavailable in this decision-only run'})
   source.runFlags!.todoTask=true
  }
  }catch(error){
   if(!(error instanceof MowerRecognizeError))throw error
   s.diagnostics.push({code:'mower-todo-recognize-retry',message:error.message})
   --retryTimes
   yield {room:'',delayMicros:3_000_000,nativeRunOrderIO:true}
   if(retryTimes===0){source.baseRunAborted=true;return}
  }
 }
 if(rates.mowerNotificationIO){
  const notificationState={queue,flags:source.runFlags!,
   get collectRecycle(){return s.config.mowerRecycleBuilt||Object.prototype.hasOwnProperty.call(s.config.mowerSourcePlan??{},'recycle')},
   get lastTodoMicros(){return source.lastTodoMicros??null},set lastTodoMicros(value:number|null){source.lastTodoMicros=value}}
  retryTimes=3
  while(!source.runFlags!.collectNotification||rates.mowerTodoListVisible?.()){
  try {
  const seam={nowMicros:()=>toMowerMicros(s.time)}
  if(s.mowerUI&&s.mowerUI.scene!=='INFRA_MAIN'&&s.mowerUI.scene!=='INFRA_TODOLIST')yield* returnMowerToInfraMain(s)
  if(!source.runFlags!.collectNotification){
   yield* bridgeMowerNativeIO(collectMowerInfraNotification(notificationState,seam),request=>rates.mowerNotificationIO!(request,s),()=> '')
   // BaseSolver.run resets its budget after each successful transition.
   retryTimes=3
  }
  while(rates.mowerTodoListVisible?.()){
   yield* bridgeMowerNativeIO(collectMowerTodoList(notificationState,seam),request=>rates.mowerNotificationIO!(request,s),()=> '')
   retryTimes=3
  }
  break
  }catch(error){
   if(!(error instanceof MowerRecognizeError))throw error
   s.diagnostics.push({code:'mower-notification-recognize-retry',message:error.message})
   --retryTimes
   yield {room:'',delayMicros:3_000_000,nativeRunOrderIO:true}
   if(retryTimes===0){source.baseRunAborted=true;return}
  }
  }
 }
}
function observeAndResumePreviewRecovery(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache):boolean {
 let changed=false
 if(nextMowerPreviewRecoveryObservation(source)<=source.data.nowMicros){
  const rooms=new Set(source.waitingRecovery?.flatMap(wait=>Object.entries(wait.deadlines).filter(([,due])=>due<=source.data.nowMicros).map(([room])=>room)))
  for(const room of rooms){invalidateMowerDormTime(source.data,room);observeRoom(s,rates,room,undefined,source.data.plan[room]?.map((_,i)=>i)??EMPTY_NUMBER_ARRAY,undefined,undefined,EMPTY_STRING_SET,source,perf);changed=true}
 }
 if(resumeMowerSourcePreviewRecovery(s,source)){source.runReturn=undefined;source.queue.sort();changed=true}
 return changed
}
function initializeMowerRooms(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache):void {
 for(const room of Object.keys(source.data.plan)){
  if(!canReuseMowerStartupMood(source.data,room,source.startupMoodObservations?.[room])){
   observeRoom(s,rates,room,undefined,room==='central'||source.startupMoodObservations?.[room]!==undefined?source.data.plan[room]!.map((_,i)=>i):EMPTY_NUMBER_ARRAY,undefined,undefined,EMPTY_STRING_SET,source,perf)
  }
 }
 source.initial=false;source.firstInit=false;source.initialStaffingPending=source.data.alpha;source.startupMoodObservations=undefined
}
function previewMowerShiftTask(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache,task:MowerTask,data:MowerSchedulingData):{parked:boolean;previewNoop:boolean;data:MowerSchedulingData} {
 const queue=source.queue
 const model:MowerShiftModel=s.mowerShiftModel??{count:0,evaluate:d=>d.planConditions,swap:d=>d,transition:()=>({}),activate:()=>{}}
 if(!task.initialStaffing){
  if(prepareMowerCorrectionRecovery(data,task,queue.tasks))perf.planMutEpoch++
  readMissingMowerReturnRecovery(s,rates,task,source)
  if(prepareMowerCorrectionRecovery(data,task,queue.tasks))perf.planMutEpoch++
 }
 assertMowerGroupPredecessors(source,task)
 const independentTasks:MowerTask[]=[]
 if(!task.initialStaffing)splitMowerRecoveryTask(data,task,independentTasks,mowerUnfinishedReturnMembers(data,task,s.config.mowerTaskScheduling))
 const checkpoint=checkpointMowerShift(data,task,queue,model)
 let previewNoop=false
 try {
  commitMowerGroupShifts(data,{})
  const transitions=mowerArrangementGroupTransitions(data,task.plan)
  task.groupShiftTransitions=task.arrangementStarted||task.backupShiftActive||task.productShiftLocked?{...task.groupShiftTransitions,...transitions}:transitions
  if((task.arrangementStarted||task.backupShiftActive||task.productShiftLocked)&&!normalizeMowerSharedArrangement(data,task.plan,task.groupShiftTransitions,task.backupExplicitSlots))throw new MowerShiftPreviewError('绑组共享替班冲突，保留原任务并等待岗位释放')
  const dependencyProofs=mowerRecoveryDependencyProofs(data,task,queue.tasks,model)
  prepareMowerShiftCycle(data,task,queue,model,buildMowerSolverOptions(s,rates,source,perf),dependencyProofs,checkpoint.journal)
  // Only the built-in empty model can validate unchanged rules against the live
  // bindings. Keep a private projection for custom swaps and recovery targets.
  const unchanged=model.emptyPlanSwap===model.swap&&task.backupShiftConditions?.length===0
   &&(task.backupGroup===undefined||task.backupGroup===data.backupGroup)
   &&!hasOwnKeys(data.pendingGroupTransitions)&&!data.hasMultiGroup()
   &&!hasOwnKeys(task.groupShiftExpected)&&!queue.tasks.some(t=>hasOwnKeys(t.groupShiftExpected))
  const previewRules=task.backupShiftConditions&&!unchanged?model.swap(projectMowerArrangements(data,[]),task.backupShiftConditions,task.backupGroup):data
  if(!normalizeMowerSharedArrangement(previewRules,task.plan,task.groupShiftTransitions,task.backupExplicitSlots))throw new MowerShiftPreviewError('绑组共享替班冲突，保留原任务并等待岗位释放')
  if(!task.arrangementStarted){
   const forced=mowerHeldRestGroups(previewRules,true),working=mowerForcedWorkGroups(previewRules)
   if(working.size||forced.size){
    const projected=mowerArrangementGroupTransitions(previewRules,task.plan)
    for(const group of working){
     if(task.groupShiftTransitions[group]??projected[group])throw new MowerShiftPreviewError('副表要求整组强制上班，等待副表退出')
    }
    const blocked=Object.entries(projected)
     .filter(([group,resting])=>!resting&&data.groupIsResting(group)&&forced.has(group)).map(([group])=>group)
    if(blocked.length)throw new MowerForcedRestBlocked(blocked)
   }
  }
  assertMowerGroupPredecessors(source,task,previewRules)
  previewNoop=!hasOwnKeys(task.plan)
  if(previewNoop&&parkMowerPreviewRecovery(source,task,originalMowerShift(checkpoint,task),checkpoint.pending,model.observationNames))return {parked:true,previewNoop,data}
  if(task.exhaustSupport&&task.coordinationRequestNames.length){
   const effective=task.backupShiftConditions?model.swap(projectMowerArrangements(data,[]),task.backupShiftConditions,task.backupGroup):data
   const projected=projectMowerArrangements(data,[task.plan]),recalls=Object.values(data.operators).some(op=>op.isHigh()&&op.isResting()&&projected.operators[op.name]?.currentRoom===op.room&&!op.room.startsWith('dorm'))
   if(recalls&&task.ordinaryCoordination&&task.backupShiftConditions&&JSON.stringify(task.backupShiftConditions)!==JSON.stringify(data.planConditions))throw new MowerShiftPreviewError('副表改变召回条件，保留任务等待实际配置确认')
   if(!validateMowerCoordinationSupport(effective,task.plan,coordinationMembers(effective,task.coordinationRequestNames),{...buildMowerSolverOptions(s,rates,source,perf),requestNames:task.coordinationRequestNames}))throw new MowerShiftPreviewError('替班交接条件已变化，保留原任务等待依赖释放')
  }
  if(task.preferredReplacementRestore&&task.backupShiftConditions){
   const effective=model.swap(projectMowerArrangements(data,[]),task.backupShiftConditions,task.backupGroup),reserved=mowerReplacementReservations(effective,mowerReservationTasks(source,task)),current=planMowerPreferredReplacementRestore(effective,reserved.reservedNames,reserved.reservedSlots)
   if(Object.entries(task.plan).some(([room,row])=>row.some((name,index)=>name!=='Current'&&!task.backupExplicitSlots.has(room+'\0'+index)&&current[room]?.[index]!==name)))throw new MowerShiftPreviewError('副表改变首选替班，等待实际配置后重新协调')
  }
 }catch(error){
  rollbackMowerShift(checkpoint,task,queue)
  throw error
 }finally{queue.tasks.push(...independentTasks)}
 if(task.backupShiftConditions){model.activate(task.backupShiftConditions,task);bumpMowerAllPhysicalEpochs(s);perf.syncEpoch++;perf.physicalEpoch++;data=getMowerSourceRuntime(s).data;task.backupShiftActive=true}
 return {parked:false,previewNoop,data}
}
// Expand anew when a pending support task is retried under an effective backup.
function coordinationMembers(data:MowerSchedulingData,requestNames:readonly string[]):string[] {
 const members=new Set<string>()
 for(const name of requestNames){
  const op=data.operators[name]
  if(op?.group)for(const member of data.shiftGroupMembersReadonly(op.group))members.add(member)
  else if(op)members.add(name)
 }
 return [...members]
}
function dispatchMowerExhaustOffTask(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache,onPhase:((phase:BackupTiming)=>boolean)|undefined,task:MowerTask,data:MowerSchedulingData):{parked:boolean;skipPlanning:boolean} {
 const queue=source.queue
 const requestNames=task.coordinationRequestNames.length?task.coordinationRequestNames:task.metadata.split(',')
 const members=coordinationMembers(data,requestNames),plan:MowerTaskPlan={}
 const pendingSupport=queue.tasks.find(other=>other!==task&&other.exhaustSupport&&other.coordinationRequestNames.some(name=>members.includes(name)))
 if(pendingSupport){
  const dependencies=mowerReplacementDependencyNames(data,members),rooms=[...new Set([...dependencies].flatMap(name=>{const op=data.operators[name];return op?[op.room,op.currentRoom].filter(Boolean):[]}).concat(data.allDorms().map(bed=>bed.position[0])))]
  task.coordinationRequestNames=requestNames.slice()
  retainMowerFailedTask(s,data,task,'等待已排定的替班交接',rooms);task.coordinationDependencyWait=true
  return {parked:true,skipPlanning:false}
 }
 let skipPlanning=false
 const solverOpts={...buildMowerSolverOptions(s,rates,source,perf),requestNames}
 mowerGetRestingPlan(data,[...members],[],plan,solverOpts)
 if(Object.keys(plan).length){
  const reorder=mowerTryReorder(data,plan);if(reorder)Object.assign(plan,reorder)
  const departure=new MowerTask({time:s.time,type:T.SHIFT_OFF,plan});inheritMowerUrgentRecovery(departure,task);if(task.backupGroupRequest)departure.backupGroupRequest=task.backupGroupRequest;departure.ordinaryCoordination=task.ordinaryCoordination;departure.coordinationRequestNames=task.ordinaryCoordination?requestNames.slice():[];queue.tasks.push(departure)
 }else{
  const support=planMowerExhaustSupport(data,members,solverOpts)
  if(support&&Object.keys(support).length){
   const supportTask=new MowerTask({time:s.time,type:T.SELF_CORRECTION,plan:support});supportTask.exhaustSupport=true;if(task.backupGroupRequest)supportTask.backupGroupRequest=task.backupGroupRequest;supportTask.ordinaryCoordination=task.ordinaryCoordination;supportTask.coordinationRequestNames=requestNames.slice()
   queue.tasks.push(supportTask);skipPlanning=true
   const dependencies=mowerReplacementDependencyNames(data,members),rooms=[...new Set([...dependencies].flatMap(name=>{const op=data.operators[name];return op?[op.room,op.currentRoom].filter(Boolean):[]}).concat(data.allDorms().map(bed=>bed.position[0])))]
   task.coordinationRequestNames=requestNames.slice()
   retainMowerFailedTask(s,data,task,'等待替班交接完成',rooms);task.coordinationDependencyWait=true
  }
  else {
   solverOpts.onBlocked(members);skipPlanning=true
   const dependencies=mowerReplacementDependencyNames(data,members),rooms=[...new Set([...dependencies].flatMap(name=>{const op=data.operators[name];return op?[op.room,op.currentRoom].filter(Boolean):[]}).concat(data.allDorms().map(bed=>bed.position[0])))]
   retainMowerFailedTask(s,data,task,'替班或床位依赖尚未释放',rooms);task.coordinationDependencyWait=true
  }
 }
 if(!task.executionFailure)queue.consume(task)
 if(queue.find({ignoreRunOrders:s.config.mowerTaskScheduling?.adjustForRunOrders===false})?.type===T.SHIFT_ON)runMowerBackupPhase(s,source,perf,onPhase,'AFTER_PLANNING',task)
 return {parked:false,skipPlanning}
}
type MowerArrangement=NonNullable<MowerSourceRuntime['execution']>
const enum ArrangementResult { Wait, Plan, SkipPlanning }

/** Allocate the executor and its captured observation hooks just once. Do not
 * expose it as in flight until a real positive-duration boundary is reached. */
function startMowerArrangement(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache,onPhase:((phase:BackupTiming)=>boolean)|undefined,task:MowerTask,data:MowerSchedulingData):MowerArrangement {
 const queue=source.queue
 if(data.alpha){
  assertMowerGroupPredecessors(source,task)
  task.groupShiftTransitions={...task.groupShiftTransitions,...mowerArrangementGroupTransitions(data,task.plan)}
  rememberMowerGroupTargets(data,task)
 }
 perf.ptValid=false
 const transitions=mowerArrangementGroupTransitions(data,task.plan)
 data.pendingGroupTransitions={...transitions,...task.groupShiftTransitions}
 const intent=clonePlan(task.plan),positions=capturePositions(data)
 // Only multi-group bindings consult live recovery when resolving a plan.
 // A new roster or a changed group/replacement invalidates the binding list.
 if(!onPhase&&data.alpha&&data._isPrivateRoster()&&!data.hasMultiGroup()){
  perf.arrangementBase={intent,data,bindings:data._bindingGroups()!,transitions}
 }
 const skipFn=getPerfSkipFn(source,perf)
 const depFn=getPerfDependencyReturnFn(s,perf)
 const rooms=executeMowerTaskArrangementSteps(task,queue,{
  protectShift:mowerProtectedShift(task),alpha:data.alpha,adjustForRunOrders:s.config.mowerTaskScheduling?.adjustForRunOrders,
  backup:(phase,_task,context)=>runMowerBackupPhase(s,source,perf,onPhase,phase,_task,context),
  arrangeRoom:(room,names,getTime,current,restoration)=>arrangeRoomSteps(s,rates,room,names,getTime,current,restoration,source,perf),
  metadata:()=>{planMowerMetadata(source.config===s.config?source.data:getMowerSourceRuntime(s).data,queue,depFn)},
  completeArrangement:current=>{
   const actual=source.config===s.config?source.data:getMowerSourceRuntime(s).data
   if(!actual.alpha)return true
   prepareMowerGroupExecutionTargets(actual,current)
   const confirmation=completeMowerGroupConfirmation(actual,current)
   if(confirmation.complete)return true
   retainMowerFailedTask(s,actual,current,'换班实测驻员与目标不一致',Object.keys(confirmation.missing))
   source.error=false
   return false
  },
  corrections:()=>{readAgentMood(s,rates,source);const correction=planMowerCorrection(source.config===s.config?source.data:getMowerSourceRuntime(s).data,queue,true,task,false,skipFn,s.config.mowerTaskScheduling);return correction?[correction]:[]},
  prepareRelease:current=>{
   const actual=source.config===s.config?source.data:getMowerSourceRuntime(s).data,rooms=new Map<string,number[]>()
   for(const name of mowerMandatoryReleaseNames(actual,current)){
    const op=actual.operators[name]!,bed=actual.getDormByName(name)?.[1]
    if(bed)bed.timeMicros=undefined
    const indexes=rooms.get(op.currentRoom)??[];indexes.push(op.currentIndex);rooms.set(op.currentRoom,indexes)
   }
   for(const [room,indexes] of rooms)observeRoom(s,rates,room,current,indexes,undefined,undefined,EMPTY_STRING_SET,source,perf)
   // Release may install a predicted timestamp before a room is deferred.
   if(perf.readMood?.freshCovers)perf.readMood=undefined
   return prepareMowerRelease(actual,queue,current,s.config.mowerTaskScheduling)
  },
  deferRoom:(room,current)=>deferMowerAlphaDorm(current,queue.tasks,room,(source.config===s.config?source.data:getMowerSourceRuntime(s).data).nowMicros,s.config.mowerTaskScheduling),
  skip:skipFn,
 })
 // The private executor never changes a Fiammetta task's type. Its final
 // return has no order read, as when the simulation has no order adapter.
 const steps=data._isPrivateRoster()&&(task.type===T.FIAMMETTA||!rates.mowerRunOrderIO)?rooms:executeMowerArrangementOrderTail(rooms,task,function*(){
  if(!rates.mowerRunOrderIO)return
  source.arrangementOrderReadDone=true
  const [state,seam]=mowerRunOrderContext(s,source)
  yield* executeMowerRunOrderTail(state,{
   ...seam,resumeFailures:()=>{if(source.config!==s.config)getMowerSourceRuntime(s);tryResumeFailedTasks(s,source,perf)},
   readRoom:(room,refresh)=>readMowerOrderRoom(s,rates,room,refresh,source),
  },source.lastArrangedRoom)
 })
 return {task,steps,wakeMicros:0,intent,data,lastBoundary:undefined,positions}
}

function resumeMowerArrangement(s:RuntimeState,source:MowerSourceRuntime,perf:SourcePerfCache,running:MowerArrangement,data:MowerSchedulingData):ArrangementResult {
 // Finished rooms disappear from task.plan. Resolve the original intent
 // and reapply the current task's confirmations on every resume.
 perf.ptValid=false
 const base=perf.arrangementBase
 const transitions=base&&base.intent===running.intent&&base.data===data&&base.bindings===data._bindingGroups()
  ?base.transitions:mowerArrangementGroupTransitions(data,running.intent)
 data.pendingGroupTransitions={...transitions,...running.task.groupShiftTransitions}
 return advanceMowerArrangement(s,source,perf,running,data,true)
}
function advanceMowerArrangement(s:RuntimeState,source:MowerSourceRuntime,perf:SourcePerfCache,running:MowerArrangement,data:MowerSchedulingData,resuming=false):ArrangementResult {
 const queue=source.queue,{task,steps,intent}=running,positions=running.positions??capturePositions(data)
 if(data.alpha&&!task.idleDormShiftGroups&&(task.type===T.SHIFT_OFF||task.type===T.EXHAUST_OFF||task.type===T.SELF_CORRECTION||task.type===T.RE_ORDER)){
  const groups:Record<string,string[]>={}
  for(const [room,row] of Object.entries(intent))if(room.startsWith('dorm'))for(const name of row){const op=data.operators[name];if(op?.isHigh()&&op.group&&!op.room.startsWith('dorm')&&!op.workaholic&&!op.isResting())(groups[op.group]??=[]).push(name)}
  task.idleDormShiftGroups=Object.fromEntries(Object.entries(groups).filter(([,names])=>names.length>=2))
 }
 let lastBoundary=running.lastBoundary
 const roomReturnMicros=s.config.mowerDeviceTiming?.roomReturnMicros??0
 let next:IteratorResult<MowerRoomReturn,boolean>
 let delay:number
 while(true){
  if(lastBoundary&&(!lastBoundary.nativeRunOrderIO||lastBoundary.returnsInfraMain)&&s.mowerUI)s.mowerUI.scene='INFRA_MAIN'
  next=steps.next();lastBoundary=next.done?undefined:next.value
  const observed=source.config===s.config?source.data:getMowerSourceRuntime(s).data
  if(observed.alpha){
   recordMowerUrgentSupport(observed,task,queue.tasks,positions)
   recordMowerUrgentRecovery(observed,task,queue.tasks)
   if(hasOwnKeys(observed.urgentRecoverySupporters))reconcileMowerUrgentRecovery(observed)
  }
  delay=next.done?0:next.value.nativeRunOrderIO?next.value.delayMicros:(s.config.mowerDeviceTiming?.roomReturnMicros??roomReturnMicros)
  if(!Number.isSafeInteger(delay)||delay<0)throw new Error('Invalid Mower device clock')
  if(next.done||delay!==0)break
 }
 if(!next.done){
  running.wakeMicros=data.nowMicros+delay
  running.lastBoundary=next.value
  if(!resuming)source.execution=running
  return ArrangementResult.Wait
 }
 source.execution=undefined
 perf.arrangementBase=undefined
 syncPendingGroupTransitions(source,true,perf)
 const success=next.value,eventData=running.data
 const skipPlanning=!success||task.type===T.RE_ORDER
 if(success&&data.alpha){
  const actual=source.config===s.config?source.data:getMowerSourceRuntime(s).data,off:string[]=[],on:string[]=[]
  const ops=actual._roleList('workers')
  for(let i=0;i<ops.length;i++){
   const op=ops[i]!
   if(!op.isHigh()||(op.room.charCodeAt(0)===100&&op.room.startsWith('dorm')))continue
   const old=positions[op.name];if(!old)continue
   if(old[0]&&!(old[0].charCodeAt(0)===100&&old[0].startsWith('dorm'))&&op.isResting())off.push(op.name)
   if((old[0]!==op.room||old[1]!==op.index)&&op.currentRoom===op.room&&op.currentIndex===op.index)on.push(op.name)
  }
  recordMowerUrgentSupport(actual,task,queue.tasks,positions)
  recordMowerUrgentRecovery(actual,task,queue.tasks)
  if(hasOwnKeys(actual.urgentRecoverySupporters))reconcileMowerUrgentRecovery(actual)
  if(off.length)s.events.push({time:s.time,type:'shift-off',operators:off})
  if(on.length)s.events.push({time:s.time,type:'shift-on',operators:on,...(task.type===T.SELF_CORRECTION?{reason:'position-correction' as const}:{})})
 }else if(success&&(task.type===T.SHIFT_OFF||task.type===T.SHIFT_ON||task.type===T.SELF_CORRECTION)){
  const names=task.type===T.SHIFT_OFF?Object.values(eventData.operators).filter(op=>op.isHigh()&&!op.room.startsWith('dorm')&&Object.entries(intent).some(([room,slots])=>op.room===room&&slots[op.index]!=='Current'&&slots[op.index]!==op.name)).map(o=>o.name):Object.values(intent).flat().filter(n=>eventData.operators[n]?.isHigh()&&!eventData.operators[n]!.room.startsWith('dorm'))
  if(task.type===T.SHIFT_ON||task.type===T.SELF_CORRECTION)for(const name of names){
   const op=eventData.operators[name]!
   if(op.currentRoom===op.room&&op.currentIndex===op.index)eventData.recentShiftOnByRestUnit.set(mowerRestUnitKey(op),eventData.nowMicros)
  }
  if(names.length)s.events.push({time:s.time,type:task.type===T.SHIFT_OFF?'shift-off':'shift-on',operators:names,...(task.type===T.SELF_CORRECTION?{reason:'position-correction' as const}:{})})
 }
 return skipPlanning?ArrangementResult.SkipPlanning:ArrangementResult.Plan
}
function pruneFulfilledExhaustTasks(source:MowerSourceRuntime,hasExhaustOff:boolean,hasExhaustSupport:boolean):boolean {
 const queue=source.queue
 let changed=false
 const execTask=source.execution?.task
 if(hasExhaustOff){
  const snap=queue.tasks.slice()
  for(let i=0;i<snap.length;i++){
   const task=snap[i]!
   if(task!==execTask&&task.type===T.EXHAUST_OFF&&(task.backupGroupRequest?source.data.groupIsResting(task.backupGroupRequest.group):mowerCoordinationRequestFulfilled(source.data,task.metadata.split(',')))){
    queue.consume(task);changed=true
   }
  }
 }
 if(hasExhaustSupport){
  const snap=queue.tasks.slice()
  for(let i=0;i<snap.length;i++){
   const task=snap[i]!
   if(task===execTask||!task.exhaustSupport||!task.coordinationRequestNames.length)continue
   const curTasks=queue.tasks,reqNames=task.coordinationRequestNames
   let matched=false
   for(let j=0;j<curTasks.length&&!matched;j++){
    const req=curTasks[j]!
    if(req.type!==T.EXHAUST_OFF)continue
    const parts=req.metadata.split(',')
    for(let k=0;k<parts.length;k++)if(namesContains(reqNames,parts[k]!)){matched=true;break}
   }
   if(!matched){queue.consume(task);changed=true}
  }
 }
 return changed
}
function isPreviewNoopDecisionOnly(queue:MowerTaskQueue,nowMicros:number,sched:RuntimeConfig['mowerTaskScheduling']):boolean {
 const dispatched=mowerOrderReadDispatchTasks(queue.tasks,nowMicros,sched)
 let count=0
 for(let i=0;i<dispatched.length;i++){
  const t=dispatched[i]!
  if(t.timeMicros>nowMicros)continue
  if(sched?.adjustForRunOrders===false&&isMowerRunOrderTask(t))continue
  count++
  const tt=t.type
  if(tt!==T.SHIFT_ON&&tt!==T.SHIFT_OFF&&tt!==T.EXHAUST_OFF&&tt!==T.SELF_CORRECTION&&tt!==T.RE_ORDER&&tt!==T.FILL_DORM&&tt!==T.NOT_SPECIFIC)return false
 }
 return count>0
}
/** A priority reservation can only hold a REFRESH_TIME. An ordinary due
 * task is enough to advance the outer clock, even in an unsorted queue. */
function hasDueDispatch(tasks:readonly MowerTask[],nowMicros:number,sched:RuntimeConfig['mowerTaskScheduling']):boolean {
 let refreshDue=false
 for(let i=0;i<tasks.length;i++){
  const t=tasks[i]!
  if(!t.executionFailure&&t.timeMicros<=nowMicros){
   if(t.type!==T.REFRESH_TIME)return true
   refreshDue=true
  }
 }
 return refreshDue&&!mowerOrderReadPriorityTasks(tasks,nowMicros,sched).length
}
function finishMowerRunClock(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,queue:MowerTaskQueue,data:MowerSchedulingData,clock:NonNullable<RuntimeConfig['mowerRunLoopClock']>,skipPlanning:boolean,previewNoop:boolean|undefined):void {
 // Keep the caller's clock and data: a backup activation may have changed s.config.
 if(source.error)prepareMowerRunEntry(queue,data.nowMicros,data.alpha,s.config.mowerTaskScheduling)
 const notification=!source.runFlags?.collectNotification&&!skipPlanning&&!queue.find({time:s.time+1/60,ignoreRunOrders:s.config.mowerTaskScheduling?.adjustForRunOrders===false})?clock.notificationSleepMicros:0
 if(previewNoop&&isPreviewNoopDecisionOnly(queue,data.nowMicros,s.config.mowerTaskScheduling)){
  source.runReturn={wakeMicros:nextMowerDecisionMicros(s,rates),finishFallback:false}
 }else if(notification>0)source.runReturn={wakeMicros:data.nowMicros+notification,finishFallback:true}
 else {
  source.runFlags!.collectNotification=true
  queue.ensureFallback(s.time,s.config.mowerTaskScheduling)
  if(hasDueDispatch(queue.tasks,data.nowMicros,s.config.mowerTaskScheduling))source.runReturn={wakeMicros:data.nowMicros+clock.minimumClockStepMicros,finishFallback:false}
 }
}
function clearExpiredPartyTime(s:RuntimeState):void {
 setMowerPartyTime(mowerClueState(s),null,{nowMicros:()=>toMowerMicros(s.time)})
}
function formatNonConvergenceError(queue:MowerTaskQueue,source:MowerSourceRuntime):string {
 return 'Mower source task chain did not converge '+JSON.stringify({queue:queue.tasks.slice(0,4).map(t=>({type:t.type.key,plan:t.plan,time:t.time})),trace:source.trace.slice(-5)})
}
/** True resumes the same run with a different queued task. */
function recoverMowerTaskError(s:RuntimeState,source:MowerSourceRuntime,task:MowerTask,data:MowerSchedulingData,error:unknown):boolean {
 const queue=source.queue
 // The driver can fail after a yield, outside the executor's try/finally.
 if(!(data.alpha&&(error instanceof MowerRoomArrangementDeferred||error instanceof MowerGroupPredecessorBlocked)))task.backupShiftActive=false
 rethrowMowerInfraFatal(error)
 if(error instanceof MowerGroupPredecessorBlocked){parkMowerGroupPredecessors(source,task,error.predecessors);source.execution=undefined;source.activeTask=undefined;source.error=false;return true}
 if(error instanceof MowerBackupRecoveryBlocked&&parkMowerBackupDepartureRecovery(source,task,error,s.mowerShiftModel?.observationNames)){source.execution=undefined;source.activeTask=undefined;source.error=false;return true}
 s.diagnostics.push({code:'mower-task-exception',message:error instanceof Error?error.message:String(error)})
 source.execution=undefined
 if(data.alpha&&error instanceof MowerRoomArrangementDeferred){
  deferMowerArrangementRetry(task,queue,error.room,data.nowMicros);skipRunFlags(source)
  if(s.mowerUI){s.mowerUI.scene='INFRA_MAIN';s.mowerUI.lastRoom=''}
 }else{
  source.error=true;skipRunFlags(source)
  if(error instanceof MowerShiftPreviewError){
   retainMowerFailedTask(s,data,task,error.message)
   if(error instanceof MowerForcedRestBlocked)task.waitingForcedRest=error.groups
   source.error=false
   source.activeTask=undefined
   return true
  }
 }
 return false
}
/** Planning, native I/O and fallback are shared by first dispatch and resume.
 * A clocked run always stops at this boundary, even after a zero-delay phase. */
function continueMowerRun(s:RuntimeState,rates:RuntimeRates,onPhase:((phase:BackupTiming)=>boolean)|undefined,source:MowerSourceRuntime,perf:SourcePerfCache,data:MowerSchedulingData,clock:RuntimeConfig['mowerRunLoopClock'],skipPlanning:boolean,previewNoop:boolean,runningPhase?:MowerSourceRuntime['phaseExecution']):boolean {
 const queue=source.queue
 source.activeTask=undefined // Native infra_main clears self.task before planning (1169).
 if(s.config.mowerFastZeroDelayUI&&s.mowerUI?.scene==='INFRA_DETAILS'){s.mowerUI.scene='INFRA_MAIN';s.mowerUI.lastRoom=''}
 const uiNeedsReturn=!!s.mowerUI&&s.mowerUI.scene!=='INFRA_MAIN'&&s.mowerUI.scene!=='INFRA_TODOLIST'
 let pendingOrderTailSt:MowerPlanningStartState|undefined
 let ranSyncPreamble=false
 if(!runningPhase&&!uiNeedsReturn){
  ranSyncPreamble=true
  if(skipPlanning||queue.find({time:s.time+1/60,ignoreRunOrders:s.config.mowerTaskScheduling?.adjustForRunOrders===false}))skipRunFlags(source)
  if(!source.runFlags!.planned){
   try {
    const st=runMowerPlanningStart(s,rates,source,perf)
    if(st.proceed){
     if(!rates.mowerRunOrderIO){
      if(hasOwnKeys(source.data.runOrderRooms)&&!hasDiagnostic(s,'mower-run-order-io-unavailable')){
       s.diagnostics.push({code:'mower-run-order-io-unavailable',message:'Native run-order lifecycle observations are absent; full Mower parity is unavailable'})
      }
      runMowerPlanningAfterOrder(s,rates,source,perf,onPhase,false,st)
      source.runFlags!.planned=true
     }else if(source.arrangementOrderReadDone){
      runMowerPlanningAfterOrder(s,rates,source,perf,onPhase,false,st)
      source.runFlags!.planned=true
     }else{
      const tail=tryRunMowerOrderTailSync(s,source,perf)
      if(tail!=='needs-io'){
       runMowerPlanningAfterOrder(s,rates,source,perf,onPhase,tail==='mutated-noop',st)
       source.runFlags!.planned=true
      }else{
       pendingOrderTailSt=st
      }
     }
    }else{
     skipRunFlags(source)
     source.runFlags!.planned=true
    }
   }catch(error){
    rethrowMowerInfraFatal(error)
    s.diagnostics.push({code:'mower-planning-exception',message:error instanceof Error?error.message:String(error)})
    source.error=true
    source.runFlags!.planned=true
   }
  }
  if(source.runFlags!.planned&&!source.runFlags!.todoTask){
   if(!(rates.mowerTodoTaskIO&&rates.mowerClueIO)){
    if(!hasDiagnostic(s,'mower-todo-io-unavailable'))s.diagnostics.push({code:'mower-todo-io-unavailable',message:'Native clue/drone/reload lifecycle input is unavailable in this decision-only run'})
    source.runFlags!.todoTask=true
   }else if(!todoTaskNeedsIO(s,source)){
    source.runFlags!.todoTask=true
   }
  }
  if(source.runFlags!.planned&&source.runFlags!.todoTask&&rates.mowerNotificationIO&&!source.runFlags!.collectNotification&&!rates.mowerTodoListVisible?.()){
   if(!noPendingMowerTask(s,queue,1))source.runFlags!.collectNotification=true
  }
 }
 const needsPhaseGen=!!runningPhase||uiNeedsReturn||!source.runFlags!.planned||!source.runFlags!.todoTask||(!!rates.mowerNotificationIO&&(!source.runFlags!.collectNotification||!!rates.mowerTodoListVisible?.()))
 if(needsPhaseGen){
  const phaseSteps=runningPhase?.steps??mowerPlanningSteps(s,rates,source,perf,onPhase,ranSyncPreamble,skipPlanning,pendingOrderTailSt)
  let phaseNext=phaseSteps.next()
  while(!phaseNext.done&&phaseNext.value.delayMicros===0)phaseNext=phaseSteps.next()
  if(!phaseNext.done){
   // Planning may yield for native order/notification I/O after an empty preview.
   // Retain that decision until the whole run finishes, including repeated yields.
   if(runningPhase){runningPhase.wakeMicros=toMowerMicros(s.time)+phaseNext.value.delayMicros}
   else source.phaseExecution={steps:phaseSteps,wakeMicros:toMowerMicros(s.time)+phaseNext.value.delayMicros,skipPlanning,previewNoop}
   return true
  }
 }
 return completeMowerRun(s,rates,source,perf,clock,skipPlanning,previewNoop,data)
}
function completeMowerRun(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache,clock:RuntimeConfig['mowerRunLoopClock'],skipPlanning:boolean,previewNoop:boolean|undefined,initialData?:MowerSchedulingData):boolean {
 const queue=source.queue
 source.phaseExecution=undefined
 // A completed native phase may release a real reservation. Admit that work before
 // the existing outer-run clock is selected; a next-action query must not discover it late.
 resumeMowerSourcePreviewRecovery(s,source)
 if(source.config!==s.config)getMowerSourceRuntime(s)
 tryResumeFailedTasks(s,source,perf)
 const data=initialData??source.data
 if(source.baseRunAborted){
  source.baseRunAborted=undefined
  source.runReturn={wakeMicros:toMowerMicros(s.time)+(clock?.minimumClockStepMicros??1),finishFallback:false}
  return true
 }
 if(clock){
  finishMowerRunClock(s,rates,source,queue,data,clock,skipPlanning,previewNoop)
  return true
 }
 source.runFlags!.collectNotification=true
 if(source.error)prepareMowerRunEntry(queue,data.nowMicros,false,s.config.mowerTaskScheduling)
 else queue.ensureFallback(s.time,s.config.mowerTaskScheduling)
 return false
}
function settleMowerSourceLoop(s:RuntimeState,rates:RuntimeRates,onPhase:((phase:BackupTiming)=>boolean)|undefined,source:MowerSourceRuntime,perf:SourcePerfCache,startEpoch:number,publicDirty:boolean,checksClean:boolean):void {
 const queue=source.queue
 let failedDirty=false
 const observedWake=!source.execution&&!source.phaseExecution&&source.runReturn?s.mowerBackupObservationWakeMicros?.():undefined
 if(!source.execution&&!source.phaseExecution&&(!source.runReturn||observedWake!==undefined&&observedWake<=source.data.nowMicros)&&source.conditionWakeMicros!==undefined&&source.conditionWakeMicros<=source.data.nowMicros){
  source.conditionWakeMicros=undefined
  if(observedWake!==undefined)source.runReturn=undefined
  runMowerBackupPhase(s,source,perf,onPhase,'END')
  checksClean=false
  failedDirty=true
 }
 if(!source.execution&&!source.phaseExecution&&(source.waitingRecovery?.length||source.data.waitingRecoveryNames.size)){
  if(observeAndResumePreviewRecovery(s,rates,source,perf)){checksClean=false;failedDirty=true}
 }
 if(source.initial){
  initializeMowerRooms(s,rates,source,perf)
  checksClean=false
  failedDirty=true
 }
 if(resumeMowerGroupPredecessors(source)){checksClean=false;failedDirty=true}
 if(!checksClean){syncReplacementChecks(s,rates,source,perf);checksClean=true;failedDirty=true}
 // Recovery reads can release a retained dependency in this same run.
 // Admit it before dispatch so a next-action query cannot reveal overdue work.
 if(failedDirty&&!source.execution&&!source.phaseExecution&&tryResumeFailedTasks(s,source,perf)){source.runReturn=undefined;checksClean=false;publicDirty=true}
 const clock=s.config.mowerRunLoopClock
 if(clock&&!validMowerClock(clock))throw new Error('Invalid Mower outer clock')
 if(source.runReturn){
  if(source.runReturn.wakeMicros>source.data.nowMicros){
   if(publicDirty||!checksClean||perf.syncEpoch!==startEpoch)projectPublicState(s,source,perf)
   return
  }
  let fallbackAdded=false
  if(source.runReturn.finishFallback){source.runFlags!.collectNotification=true;fallbackAdded=queue.ensureFallback(s.time,s.config.mowerTaskScheduling)!==undefined}
  source.runReturn=undefined;queue.sort();checksClean=false
  if(fallbackAdded)publicDirty=true
  const pending=peekNextOrderReadTask(queue,source.data.nowMicros,s.config.mowerTaskScheduling)
  if(!pending||pending.timeMicros>source.data.nowMicros){
   if(publicDirty||perf.syncEpoch!==startEpoch)projectPublicState(s,source,perf)
   return
  }
 }
 driveMowerRun(s,rates,onPhase,source,perf,clock,startEpoch,publicDirty,checksClean)
}
const enum RunEntry { Inspect, Plain, ResumeAfterError }
function driveMowerRun(s:RuntimeState,rates:RuntimeRates,onPhase:((phase:BackupTiming)=>boolean)|undefined,source:MowerSourceRuntime,perf:SourcePerfCache,clock:RuntimeConfig['mowerRunLoopClock'],startEpoch:number,publicDirty:boolean,checksClean:boolean,entry=RunEntry.Inspect):void {
 const queue=source.queue
 let pass=entry===RunEntry.ResumeAfterError?1:0
 if(!pass&&!source.execution&&!source.phaseExecution){
  source.runFlags={planned:false,todoTask:false,collectNotification:false};source.error=false
  if(source.partyTimeMicros!==undefined&&source.partyTimeMicros!==null&&source.partyTimeMicros<source.data.nowMicros){
   clearExpiredPartyTime(s)
   entry=RunEntry.Inspect
  }
  if(clock){
   prepareMowerRunEntry(queue,source.data.nowMicros,source.data.alpha,s.config.mowerTaskScheduling)
   // A closed plain queue already proved that there are no replacement
   // targets or checks. Entry can remove tasks or add a blank one, never
   // create a replacement. Staffing and group changes below revoke this.
   checksClean=entry===RunEntry.Plain
   publicDirty=true
  }
 }
 let schedulingData:MowerSchedulingData|undefined
 let cachedScheduling:MowerTaskSchedulingOptions|undefined
 for(;pass<256;pass++){
  const running=source.execution,runningPhase=source.phaseExecution
  if(runningPhase&&runningPhase.wakeMicros>source.data.nowMicros)break
  if(running&&running.wakeMicros>source.data.nowMicros)break
  publicDirty=true
  if(!running&&!runningPhase){
   if(resumeMowerGroupPredecessors(source))checksClean=false
   if(source.initialStaffingPending&&!mowerInitialStaffingBlocked(mowerReservationTasks(source),source.data.nowMicros)){
    const correction=planMowerCorrection(source.data,queue,true,undefined,false,undefined,s.config.mowerTaskScheduling)
    if(correction)correction.initialStaffing=true
    source.initialStaffingPending=false
    checksClean=false
   }
   if(syncMowerGroupRequests(s,source,perf))checksClean=false
   if(!checksClean){syncReplacementChecks(s,rates,source,perf);checksClean=true}
   const curData=source.data
   if(curData.alpha&&hasEmptyDormOrFillTask(curData,queue.tasks))fillMowerAlphaEmptyDorms(curData,queue,buildMowerSolverOptions(s,rates,source,perf))
   if(schedulingData!==curData){
    schedulingData=curData
    cachedScheduling={...s.config.mowerTaskScheduling,alpha:curData.alpha,mergeIntervalMinutes:curData.mergeIntervalMinutes,experimental:curData.policy.experimentalDormLogic}
   }
   scheduleMowerTasks(queue.tasks,curData.nowMicros,cachedScheduling!)
   // Alpha handles support inside scheduleMowerTasks, including stable
   // placement of retained failures after the dispatchable tasks.
   if(!curData.alpha)protectMowerSupportSwaps(queue.tasks,curData.nowMicros,cachedScheduling!)
  }
  checksClean=false
  const selected=runningPhase?undefined:running?.task??peekNextOrderReadTask(queue,source.data.nowMicros,s.config.mowerTaskScheduling)
  const task=selected&&(running||selected.timeMicros<=source.data.nowMicros)?selected:undefined
  if(!task&&!runningPhase)break
  if(!running&&!runningPhase){
   runMowerCorrectDorm(source.data,perf)
   if(onPhase)runMowerBackupPhase(s,source,perf,onPhase,'BEGINNING',task)
   if(source.data.backupGroupTasks.length)syncMowerGroupRequests(s,source,perf)
  }
  let data=source.data
  // infra_main must not execute a task removed by entry metadata rebuilding.
  if(task&&!running&&(!queue.tasks.includes(task)||task.timeMicros>data.nowMicros)){
   skipRunFlags(source)
   // Native returns from infra_main here. Complete the same outer-run clock
   // boundary as every other finished run; the replacement task keeps its time.
   queue.sort()
   const pending=peekNextOrderReadTask(queue,data.nowMicros,s.config.mowerTaskScheduling)
   if(clock&&pending&&pending.timeMicros<=data.nowMicros)source.runReturn={wakeMicros:data.nowMicros+clock.minimumClockStepMicros,finishFallback:false}
   break
  }
  let skipPlanning=runningPhase?.skipPlanning??false,previewNoop=runningPhase?.previewNoop??false
  if(task){
   if(task.type===T.SHIFT_ON)perf.planMutEpoch++
   try {
    source.activeTask=task
    if(!running&&task.replacementCheck){
     if(runMowerReplacementCheck(data,queue,task,replacementCheckOptions(s,rates,task)))queue.consume(task)
     source.activeTask=undefined;queue.sort();continue
    }
    if(!running&&!task.backupShiftActive&&!task.productShiftLocked&&!task.backupExplicitSlots.size&&task.ordinaryCoordination&&(task.exhaustSupport||task.type===T.SHIFT_OFF||task.type===T.EXHAUST_OFF)&&!mowerOrdinaryCoordinationNeeded(data,task.coordinationRequestNames.length?task.coordinationRequestNames:task.metadata.split(','))){queue.consume(task);source.activeTask=undefined;continue}
    if(!running&&data.alpha&&task.exhaustSupport&&!task.arrangementStarted&&!task.backupShiftActive&&!task.productShiftLocked){
     const requestNames=task.coordinationRequestNames,names=coordinationMembers(data,requestNames)
     task.plan=names.length?planMowerExhaustSupport(data,names,{...buildMowerSolverOptions(s,rates,source,perf),requestNames})??{}:{}
     if(task.backupShiftIntent)task.backupShiftIntent=clonePlan(task.plan)
     task.groupShiftTransitions=mowerArrangementGroupTransitions(data,task.plan)
    }
    if(!running&&task.preferredReplacementRestore){
     const reservations=mowerReplacementReservations(data,mowerReservationTasks(source,task))
     const qTasks=queue.tasks
     for(let i=0;i<qTasks.length;i++){
      const pending=qTasks[i]!
      if(pending!==task&&pending.type===T.EXHAUST_OFF&&pending.timeMicros<=data.nowMicros){
       for(const name of mowerReplacementDependencyNames(data,pending.metadata.split(',')))reservations.reservedNames.add(name)
      }
     }
     task.plan=planMowerPreferredReplacementRestore(data,reservations.reservedNames,reservations.reservedSlots)
     if(!hasOwnKeys(task.plan)){queue.consume(task);source.activeTask=undefined;continue}
    }
    if(!running&&data.alpha&&(task.type===T.SHIFT_ON||task.type===T.SHIFT_OFF||task.type===T.EXHAUST_OFF||task.type===T.SELF_CORRECTION||task.type===T.RE_ORDER)&&hasOwnKeys(task.plan)){
     const prevRes=previewMowerShiftTask(s,rates,source,perf,task,data)
     previewNoop=prevRes.previewNoop
     data=prevRes.data
     if(prevRes.parked){source.activeTask=undefined;continue}
    }
    if(!running&&mowerProtectedShift(task)){
     const prepared=prepareMowerShiftBeds(data,task,queue.tasks)
     if(!prepared.ready){
      task.timeMicros=prepared.retryAtMicros;queue.sort()
      const parts:string[]=[]
      for(let i=0;i<prepared.names.length;i++)parts.push(data.operators[prepared.names[i]!]!.nativeName)
      const message=parts.join('、')+': forced dorm task waits for valid recovery beds'
      let dup=false
      for(let i=0;i<s.diagnostics.length;i++){const d=s.diagnostics[i]!;if(d.code==='mower-shift-bed-conflict'&&d.message===message){dup=true;break}}
      if(!dup)s.diagnostics.push({code:'mower-shift-bed-conflict',message})
      source.activeTask=undefined;skipRunFlags(source)
      // The blocked task now owns a future bed deadline. Finish already due
      // independent work in this run instead of exposing a zero-time wake.
      const next=peekNextOrderReadTask(queue,data.nowMicros,s.config.mowerTaskScheduling)
      if(next&&next.timeMicros<=data.nowMicros)continue
      break
     }
     task.plan=prepared.plan
    }
    if(!running){source.lastArrangedRoom=undefined;source.arrangementOrderReadDone=undefined;source.trace.push({timeMicros:data.nowMicros,type:task.type.key,plan:clonePlan(task.plan),metadata:task.metadata});if(source.trace.length>300)source.trace.shift()}
    if(task.type===T.CLUE||task.type===T.CLUE_PARTY){
     const steps=running?.steps??mowerClueTaskGen(s,rates,source,perf,onPhase,task)
     let next=steps.next()
     while(!next.done&&next.value.delayMicros===0)next=steps.next()
     if(!next.done){source.execution={task,steps,wakeMicros:data.nowMicros+next.value.delayMicros,intent:running?.intent??{},data:running?.data??data};break}
     source.execution=undefined
    }else if(task.type===T.REFRESH_TIME&&rates.mowerRunOrderIO){
     const steps=running?.steps??mowerRefreshTaskGen(s,rates,source,task)
     let next=steps.next()
     while(!next.done&&next.value.delayMicros===0)next=steps.next()
     if(!next.done){source.execution={task,steps,wakeMicros:data.nowMicros+next.value.delayMicros,intent:running?.intent??{},data:running?.data??data};break}
     source.execution=undefined
    }else if(!running&&task.type===T.RUN_ORDER){
     // Keep the native pre-order wake, then recheck at the observed completion time.
     // The queued task suppresses repeated reads of this still-pending order.
     if(task.wakeOnlyCompletion)queue.consume(task)
     else {
      if(task.observedOrderDueMicros===undefined)throw new Error('Wake-only order has no observed completion deadline')
      task.wakeOnlyCompletion=true;task.plan={}
      task.timeMicros=Math.max(data.nowMicros+1,task.observedOrderDueMicros)
      queue.sort()
     }
    }else if(!running&&task.type===T.FIAMMETTA&&!hasOwnKeys(task.plan)){
     const fia=s.config.fiammetta,target=fia?selectMowerFiaTarget(data,fia.orderedTargets,fia.fool??true,(fia.threshold??21.6)/24):undefined
     if(target&&fia){
      queue.tasks.push(new MowerTask({time:task.time,type:T.FIAMMETTA,plan:{[data.operators[fia.operatorId]!.room]:[target,fia.operatorId]},metadata:target}))
      const qt=queue.tasks
      for(let i=0;i<qt.length;i++){const old=qt[i]!;if(old.type===T.SHIFT_ON&&planContainsName(old.plan,target)){old.time=task.time+1/3600;queue.sort();break}}
     }else if(fia&&!mowerFiaTargetsFull(data,fia.orderedTargets)){
      const delay=(24-(fia.threshold??21.6))/2
      // At threshold 1 an excluded target would requeue at this same instant forever.
      if(delay>0)queue.tasks.push(new MowerTask({time:task.time+delay,type:T.FIAMMETTA}))
     }
     queue.consume(task)
    }else if(!running&&task.type===T.EXHAUST_OFF&&!hasOwnKeys(task.plan)){
     const exhRes=dispatchMowerExhaustOffTask(s,rates,source,perf,onPhase,task,data)
     if(exhRes.parked){source.activeTask=undefined;continue}
     if(exhRes.skipPlanning)skipPlanning=true
    }else if(!running&&!hasOwnKeys(task.plan)&&!task.backupShiftActive&&!hasOwnKeys(task.groupShiftExpected)&&!hasOwnKeys(task.groupShiftTransitions)&&!task.exhaustSupport&&!task.urgentRecoveryRequestNames.length&&!task.urgentRecoverySupportNames.length){
     if(data.alpha&&(perf.groupShiftsReadyData!==data||data.hasMultiGroup())){
      commitMowerGroupShifts(data,{})
      if(!data.hasMultiGroup())perf.groupShiftsReadyData=data
     }
     queue.consume(task)
     if(onPhase&&queue.find({ignoreRunOrders:s.config.mowerTaskScheduling?.adjustForRunOrders===false})?.type===T.SHIFT_ON){
      const result=runMowerBackupPhase(s,source,perf,onPhase,'AFTER_PLANNING',task,{appendEmptyTask:true,restoreOnDeactivate:false})
      for(let i=0;i<result.generated.length;i++){const g=result.generated[i]!;if(!queue.tasks.includes(g))queue.tasks.push(g)}
     }
     const actual=source.config===s.config?source.data:getMowerSourceRuntime(s).data
     if(actual.alpha){
      const qTasks=queue.tasks
      for(let i=0;i<qTasks.length;i++)if(qTasks[i]!.urgentRecoverySupportNames.length){recordMowerUrgentRecovery(actual,task,qTasks);break}
      if(hasOwnKeys(actual.urgentRecoverySupporters))reconcileMowerUrgentRecovery(actual)
     }
     skipPlanning=task.type===T.RE_ORDER
    }else{
     const result=running?resumeMowerArrangement(s,source,perf,running,data):
      advanceMowerArrangement(s,source,perf,startMowerArrangement(s,rates,source,perf,onPhase,task,data),data)
     if(result===ArrangementResult.Wait)break
     skipPlanning=result===ArrangementResult.SkipPlanning
    }
   }catch(error){
    if(recoverMowerTaskError(s,source,task,data,error))continue
    skipPlanning=true
   }
  }
  if(continueMowerRun(s,rates,onPhase,source,perf,data,clock,skipPlanning,previewNoop,runningPhase))break
 }
 if(pass===256)throw new Error(formatNonConvergenceError(queue,source))
 queue.sort()
 if(publicDirty||!checksClean||perf.syncEpoch!==startEpoch)projectPublicState(s,source,perf)
 source.lastWakeMicros=source.data.nowMicros
}
export function settleMowerSource(s:RuntimeState,rates:RuntimeRates,onPhase?:(phase:BackupTiming)=>boolean):void {
 const existing=s.mowerSource
 const existed=!!existing,prevConfig=existing?.config
 let plain=false
 let source:MowerSourceRuntime,perf:SourcePerfCache
 if(existed&&prevConfig===s.config){
  source=existing
  perf=getSourcePerf(source)
  source.data.nowMicros=toMowerMicros(s.time)
  plain=!source.execution&&!source.phaseExecution&&!source.runReturn?.finishFallback&&source.startupRunOrderCheckPending===false&&
   !hasOwnKeys(source.data.urgentRecoverySupporters)&&plainMowerQueue(s,source,perf,true)
  if(!plain){syncPendingGroupTransitions(source,false,perf);refreshMowerGroupWaitNames(source)}
 }else{
  source=getMowerSourceRuntime(s)
  perf=getSourcePerf(source)
 }
 const queue=source.queue
 const startEpoch=perf.syncEpoch
 let publicDirty=!existed||prevConfig!==s.config||s.completedRest===undefined
 if(prevConfig&&prevConfig!==s.config){perf.syncEpoch++;perf.physicalEpoch++;bumpMowerAllPhysicalEpochs(s)}
 if((source.phaseExecution?.startup||source.startupRunOrderCheckPending!==false)&&continueMowerStartup(s,rates,source)){perf.syncEpoch++;perf.physicalEpoch++;projectPublicState(s,source,perf);return}
 if(hasOwnKeys(source.data.urgentRecoverySupporters))reconcileMowerUrgentRecovery(source.data)
 const inFlight=!!source.execution||!!source.phaseExecution
 if(!inFlight&&!plain){
  if(resumeMowerGroupPredecessors(source))publicDirty=true
  const queueRefBeforeSync=queue.tasks,queueLenBeforeSync=queue.tasks.length
  syncReplacementChecks(s,rates,source,perf)
  if(queue.tasks!==queueRefBeforeSync||queue.tasks.length!==queueLenBeforeSync)publicDirty=true
 }
 let checksClean=true
 let hasExhaustOff=false,hasExhaustSupport=false,hasFailedTask=false
 if(!plain){
  const qt=queue.tasks
  for(let i=0;i<qt.length;i++){
   const t=qt[i]!
   if(t.type===T.EXHAUST_OFF)hasExhaustOff=true
   if(t.exhaustSupport)hasExhaustSupport=true
   if(t.executionFailure&&!t.replacementCheck)hasFailedTask=true
  }
 }
 if((hasExhaustOff||hasExhaustSupport)&&pruneFulfilledExhaustTasks(source,hasExhaustOff,hasExhaustSupport)){checksClean=false;publicDirty=true}
 if(hasFailedTask&&tryResumeFailedTasks(s,source,perf)){checksClean=false;publicDirty=true;if(!inFlight)source.runReturn=undefined}
 if(!source.execution&&!source.phaseExecution&&!source.runReturn&&source.planningWake&&source.planningWake.timeMicros<=source.data.nowMicros){
  const merged=new Set(source.planningMoodRefreshNames)
  for(let i=0;i<source.planningWake.names.length;i++)merged.add(source.planningWake.names[i]!)
  source.planningMoodRefreshNames=Array.from(merged)
  const qt=queue.tasks
  let hasEmptyDue=false
  for(let i=0;i<qt.length;i++){const t=qt[i]!;if(t.type===T.NOT_SPECIFIC&&!hasOwnKeys(t.plan)&&t.timeMicros<=source.data.nowMicros){hasEmptyDue=true;break}}
  if(!hasEmptyDue){queue.tasks.push(new MowerTask({time:s.time}));checksClean=false}
  source.planningWake=undefined;queue.sort();publicDirty=true
 }
 dispatchMowerSource(s,rates,onPhase,source,perf,startEpoch,publicDirty,checksClean,plain)
}

/** The current task is still pinned in the queue. A yield only advances
 * its existing executor, never re-enters selection or preflight. */
function resumeClosedMowerRoom(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache,clock:NonNullable<RuntimeConfig['mowerRunLoopClock']>):void {
 const running=source.execution!,task=running.task,data=source.data
 if(task.type===T.SHIFT_ON)perf.planMutEpoch++
 let result:ArrangementResult
 try{
  result=resumeMowerArrangement(s,source,perf,running,data)
 }catch(error){
  if(recoverMowerTaskError(s,source,task,data,error)){
   // This was already the first pass. A parked task must not start a new
   // native run, reset runFlags or regain a full 256-pass budget.
   driveMowerRun(s,rates,undefined,source,perf,clock,perf.syncEpoch,true,false,RunEntry.ResumeAfterError)
   return
  }
  result=ArrangementResult.SkipPlanning
 }
 if(result!==ArrangementResult.Wait)continueMowerRun(s,rates,undefined,source,perf,data,clock,result===ArrangementResult.SkipPlanning,false)
 source.queue.sort()
 projectPublicState(s,source,perf)
 source.lastWakeMicros=source.data.nowMicros
}

/** Single owner only. No external order host or active backup may write the
 * queue between calls. Reclassify after every yield, including repeated I/O. */
export function createClosedMowerClock(s:RuntimeState,rates:RuntimeRates){
 let kind=MowerWait.Inspect
 let owner:MowerSourceRuntime|undefined
 let cache:SourcePerfCache
 const nextActionHours=()=>{
  const source=owner
  if(!source||source!==s.mowerSource||source.config!==s.config||s.mowerBackupObservationWakeMicros){
   owner=undefined
   return nextMowerSourceActionHours(s,rates)
  }
  const now=source.data.nowMicros=toMowerMicros(s.time)
  if(kind===MowerWait.Idle)return nextIdleMowerActionHours(s,source,cache,rates,true)
  const wake=kind===MowerWait.Room?source.execution!.wakeMicros:
   kind===MowerWait.Phase?source.phaseExecution!.wakeMicros:source.runReturn!.wakeMicros
  return Math.max(0,fromMowerMicros(wake-now))
 }
 const resume=(source:MowerSourceRuntime)=>{
  const now=source.data.nowMicros=toMowerMicros(s.time)
  const clock=s.config.mowerRunLoopClock
  if(!clock||!validMowerClock(clock)){settleMowerSource(s,rates);return}
  if(kind===MowerWait.Room){
   if(source.execution!.wakeMicros<=now){resumeClosedMowerRoom(s,rates,source,cache,clock);return}
   syncPendingGroupTransitions(source,false,cache)
   source.lastWakeMicros=now
   return
  }
  if(kind===MowerWait.Phase){
   syncPendingGroupTransitions(source,false,cache)
   const phase=source.phaseExecution!
   if(phase.wakeMicros>now){source.lastWakeMicros=now;return}
   resumeMowerPhase(s,rates,source,cache,clock,phase,cache.syncEpoch,false,true)
   return
  }
  if(kind===MowerWait.Return){
   if(source.runReturn!.wakeMicros>now)return
   source.runReturn=undefined
   const task=peekNextOrderReadTask(source.queue,now,s.config.mowerTaskScheduling)
   if(!task||task.timeMicros>now)return
  }else if(source.planningWake&&source.planningWake.timeMicros<=now||source.conditionWakeMicros!==undefined&&source.conditionWakeMicros<=now){
   // Admit newly due mood checks and backup observations via the full path.
   settleMowerSource(s,rates)
   return
  }
  driveMowerRun(s,rates,undefined,source,cache,clock,cache.syncEpoch,false,true,RunEntry.Plain)
 }
 const settle=(onPhase?: (phase:BackupTiming)=>boolean)=>{
  const source=owner
  owner=undefined
  if(!onPhase&&source&&source===s.mowerSource&&source.config===s.config&&!s.mowerBackupObservationWakeMicros)resume(source)
  else settleMowerSource(s,rates,onPhase)
  const next=s.mowerSource
  if(!onPhase&&next){
   kind=classifyClosedMowerWait(s,next)
   if(kind===MowerWait.Inspect)return
   if(next!==source)cache=getSourcePerf(next)
   if((kind===MowerWait.Idle||kind===MowerWait.Return)&&!plainMowerQueue(s,next,cache,true))return
   owner=next
  }
 }
 return {nextActionHours,settle}
}

function resumeMowerPhase(s:RuntimeState,rates:RuntimeRates,source:MowerSourceRuntime,perf:SourcePerfCache,clock:RuntimeConfig['mowerRunLoopClock'],runningPhase:NonNullable<MowerSourceRuntime['phaseExecution']>,startEpoch:number,publicDirty:boolean,checksClean:boolean):boolean {
 const queue=source.queue
 if(s.config.mowerFastZeroDelayUI&&s.mowerUI?.scene==='INFRA_DETAILS'){s.mowerUI.scene='INFRA_MAIN';s.mowerUI.lastRoom=''}
 const startTasksRef=queue.tasks,startTaskLen=startTasksRef.length,startPosEpoch=source.data.posMutationEpoch,startData=source.data,startPlanMutEpoch=perf.planMutEpoch
 let phaseNext=runningPhase.steps.next()
 while(!phaseNext.done&&phaseNext.value.delayMicros===0)phaseNext=runningPhase.steps.next()
 if(!phaseNext.done){
  runningPhase.wakeMicros=toMowerMicros(s.time)+phaseNext.value.delayMicros
  const queueChanged=queue.tasks!==startTasksRef||queue.tasks.length!==startTaskLen
  if(!checksClean||queueChanged)queue.sort()
  if(publicDirty||!checksClean||queueChanged||perf.syncEpoch!==startEpoch||perf.planMutEpoch!==startPlanMutEpoch||source.data!==startData||source.data.posMutationEpoch!==startPosEpoch)projectPublicState(s,source,perf)
  source.lastWakeMicros=source.data.nowMicros
  return true
 }
 if(!completeMowerRun(s,rates,source,perf,clock,runningPhase.skipPlanning,runningPhase.previewNoop))return false
 queue.sort()
 projectPublicState(s,source,perf)
 source.lastWakeMicros=source.data.nowMicros
 return true
}

function dispatchMowerSource(s:RuntimeState,rates:RuntimeRates,onPhase:((phase:BackupTiming)=>boolean)|undefined,source:MowerSourceRuntime,perf:SourcePerfCache,startEpoch:number,publicDirty:boolean,checksClean:boolean,plain=false):void {
 const queue=source.queue
 // Fast-return / fast-resume path for execution/phaseExecution before entering loop.
 if((source.execution||source.phaseExecution)&&!source.initial&&!source.runReturn){
  const clock=s.config.mowerRunLoopClock
  if(!clock||validMowerClock(clock)){
   const runningPhase=source.phaseExecution
   if(runningPhase){
    if(runningPhase.wakeMicros>source.data.nowMicros){
     if(!checksClean)queue.sort()
     if(publicDirty||!checksClean||perf.syncEpoch!==startEpoch)projectPublicState(s,source,perf)
     source.lastWakeMicros=source.data.nowMicros
     return
    }
    if(resumeMowerPhase(s,rates,source,perf,clock,runningPhase,startEpoch,publicDirty,checksClean))return
    publicDirty=true
    checksClean=false
   }else if(source.execution!.wakeMicros>source.data.nowMicros){
    if(!checksClean)queue.sort()
    if(publicDirty||!checksClean||perf.syncEpoch!==startEpoch)projectPublicState(s,source,perf)
    source.lastWakeMicros=source.data.nowMicros
    return
   }
  }
 }
 // Fast-return path for waiting runReturn before entering loop.
 if(
  source.runReturn&&
  !source.execution&&
  !source.phaseExecution&&
  !source.initial&&
  !source.waitingRecovery?.length&&
  !(source.conditionWakeMicros!==undefined&&source.conditionWakeMicros<=source.data.nowMicros)
 ){
  const clock=s.config.mowerRunLoopClock
  if(!clock||validMowerClock(clock)){
   if(source.runReturn.wakeMicros>source.data.nowMicros){
    if(publicDirty||!checksClean||perf.syncEpoch!==startEpoch)projectPublicState(s,source,perf)
    return
   }
   let fallbackAdded=false
   if(source.runReturn.finishFallback){source.runFlags!.collectNotification=true;fallbackAdded=queue.ensureFallback(s.time,s.config.mowerTaskScheduling)!==undefined}
   source.runReturn=undefined
   // A plain return has neither a fallback to add nor a queue mutation.
   if(!plain){queue.sort();checksClean=false}
   if(fallbackAdded)publicDirty=true
   const pending=peekNextOrderReadTask(queue,source.data.nowMicros,s.config.mowerTaskScheduling)
   if(!pending||pending.timeMicros>source.data.nowMicros){
    if(publicDirty||perf.syncEpoch!==startEpoch)projectPublicState(s,source,perf)
    return
   }
  }
 }
 settleMowerSourceLoop(s,rates,onPhase,source,perf,startEpoch,publicDirty,checksClean)
}
export function nextMowerSourceActionHours(s:RuntimeState,rates?:RuntimeRates):number {
 const existing=s.mowerSource
 if(existing&&existing.config===s.config&&(existing.execution||existing.phaseExecution)){
  existing.data.nowMicros=toMowerMicros(s.time)
  const perf=getSourcePerf(existing)
  if(tryResumeFailedTasks(s,existing,perf))existing.queue.sort()
  const running=existing.execution?.wakeMicros??existing.phaseExecution!.wakeMicros
  return Math.max(0,(running-existing.data.nowMicros)/3_600_000_000)
 }
 let source:MowerSourceRuntime,perf:SourcePerfCache
 let plain=false
 if(existing&&existing.config===s.config){
  source=existing
  perf=getSourcePerf(source)
  source.data.nowMicros=toMowerMicros(s.time)
  plain=plainMowerQueue(s,source,perf,!!rates)
  if(!plain){syncPendingGroupTransitions(source,false,perf);refreshMowerGroupWaitNames(source)}
 }else{
  source=getMowerSourceRuntime(s)
  perf=getSourcePerf(source)
 }
 if(source.execution||source.phaseExecution){
  if(tryResumeFailedTasks(s,source,perf))source.queue.sort()
  const running=source.execution?.wakeMicros??source.phaseExecution!.wakeMicros
  return Math.max(0,(running-source.data.nowMicros)/3_600_000_000)
 }
 if(!plain){
  let queueMutated=resumeMowerGroupPredecessors(source)
  if(rates){
   const qRef=source.queue.tasks,qLen=qRef.length
   syncReplacementChecks(s,rates,source,perf)
   if(source.queue.tasks!==qRef||source.queue.tasks.length!==qLen)queueMutated=true
  }
  if(resumeMowerSourcePreviewRecovery(s,source)){source.runReturn=undefined;queueMutated=true}
  if(tryResumeFailedTasks(s,source,perf)){source.runReturn=undefined;queueMutated=true}
  if(source.runReturn?.wakeMicros===undefined||queueMutated)source.queue.sort()
 }
 return nextIdleMowerActionHours(s,source,perf,rates)
}
function nextIdleMowerActionHours(s:RuntimeState,source:MowerSourceRuntime,perf:SourcePerfCache,rates?:RuntimeRates,closed=false):number {
 const running=source.runReturn?.wakeMicros
 if(running===undefined)source.conditionWakeMicros??=s.mowerShiftModel?.nextIdleConditionWakeMicros?.(source.data)
 // New ledger or product observations may wake an idle/sleeping outer run, never an in-flight room operation.
 const observationWake=s.mowerBackupObservationWakeMicros?.()
 if(observationWake!==undefined)source.conditionWakeMicros=Math.min(source.conditionWakeMicros??Infinity,observationWake)
 const nextTaskMicros=running===undefined?(peekNextOrderReadTask(source.queue,source.data.nowMicros,s.config.mowerTaskScheduling)?.timeMicros??Infinity):Infinity
 const previewObs=source.waitingRecovery?.length?nextMowerPreviewRecoveryObservation(source):Infinity
 if(running===undefined&&rates&&s.config.mowerTaskScheduling?.adjustForRunOrders===false){
  // Physical integration can reach the threshold before its ceil deadline,
  // while the rounded scheduler clock is still one microsecond behind.
  if(!source.planningWake||source.planningWake.timeMicros>source.data.nowMicros+1){
   const pw=perf.planningWake
   const mEpoch=rosterMoraleEpoch.get(s)??0
   const snapWork=rates.snapshotRates?rates.snapshotRates().work:undefined
   const curPosEpoch=source.data.posMutationEpoch
   const curPhysMutEpoch=getCachedPhysMutEpoch(s,perf)
   const envUnchanged=!!pw&&snapWork!==undefined&&pw.workRef===snapWork&&pw.data===source.data&&pw.rates===rates&&pw.occupants===s.occupants&&pw.syncEpoch===perf.syncEpoch&&pw.posEpoch===curPosEpoch&&pw.physMutEpoch===curPhysMutEpoch&&pw.wake===source.planningWake
   const otherMin=Math.min(nextTaskMicros,source.conditionWakeMicros??Infinity,observationWake??Infinity,previewObs)
   if(envUnchanged&&pw.time===s.time&&pw.moraleEpoch===mEpoch){
    source.planningWake=pw.wake
   }else if(envUnchanged&&s.time>pw.time&&mEpoch>pw.moraleEpoch&&(!pw.wake||(otherMin<pw.wake.timeMicros-1_000_000&&source.data.nowMicros<pw.wake.timeMicros-1_000_000))){
    source.planningWake=pw.wake
   }else{
    // Only the owned clock can reuse the just-read rate snapshot. A live
    // host can mutate its roster and observe every call to snapshotRates.
    source.planningWake=closed&&snapWork!==undefined&&source.data.alpha&&!source.data.hasMultiGroup()
     ?nextOwnedMowerMoodPlanningWake(s,source.data,snapWork,getCachedPhysEpochs(s,perf).occ)
     :nextMowerMoodPlanningWake(s,source.data,rates)
    if(snapWork!==undefined){
     perf.planningWake={time:s.time,data:source.data,rates,occupants:s.occupants,syncEpoch:perf.syncEpoch,posEpoch:curPosEpoch,physMutEpoch:curPhysMutEpoch,moraleEpoch:mEpoch,workRef:snapWork,wake:source.planningWake}
    }
   }
  }
 }
 const dispatch=running??Math.min(nextTaskMicros,source.planningWake?.timeMicros??Infinity,source.conditionWakeMicros??Infinity)
 const next=Math.min(dispatch,observationWake??Infinity,previewObs)
 return Math.max(0,(next-source.data.nowMicros)/3_600_000_000)
}
