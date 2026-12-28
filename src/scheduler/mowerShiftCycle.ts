import {mowerExhaustTaskSignatures,invalidateMowerExhaustTasks,type MowerExhaustRoomContext} from './mowerExhaustReservations'
import {sameBackupGroups,type BackupSelection,type BackupGroupState} from './backupGroups'
import {suppressMowerRetainedArrangements} from './mowerRetainedRecovery'
import {completeMowerBackupDepartureRecovery} from './mowerBackupDepartureRecovery'
import {mowerExhaustGroups} from './mowerExhaustPolicy'
import {planMowerDormIsolation} from './mowerDormIsolation'
import {inheritMowerBackupRefreshRules} from './mowerBackupRefresh'
import {normalizeMowerSharedArrangement,mowerArrangementGroupTransitions,commitMowerGroupShifts} from './mowerSharedGroups'
// Complete in-memory arrangement replay, Mower alpha b2d9ac8 (MIT).
import type {MowerSchedulingData} from './mowerSchedulingData'
import type {MowerShiftJournal} from './mowerShiftJournal'
import type {MowerOperatorState} from './mowerOperatorState'
import {mowerForcedWorkGroups} from './mowerBackupGroupTasks'
import type {MowerBackupGroupTask} from '../domain/mowerBackupGroupTasks'
import {MowerShiftPreviewError} from './mowerNativeErrors'
import {mowerAlphaFillPlan,mowerDormTaskReservations} from './mowerAlphaCandidates'
export {mowerAlphaFillPlan} from './mowerAlphaCandidates'
import {projectMowerArrangements} from './mowerObservations'
import {mowerResting,mowerTryReorder,type MowerRestingOptions} from './mowerOrdinaryPlanning'
import {mowerCorrectionPlan} from './mowerCorrection'
import {alphaPosition,alphaPrioritizeRecovery,alphaRestingTier} from './mowerAlphaDorm'
import {MowerTask,MowerTaskQueue,MOWER_TASK_TYPES as T,setMowerTaskType,toMowerMicros,type MowerTaskPlan} from './mowerTaskQueue'

const ONE_MIN_MICROS=toMowerMicros(1/60)
const EMPTY_TASKS:MowerTask[]=[]
const EMPTY_PLAN:MowerTaskPlan={}
const EMPTY_STRING_SET:ReadonlySet<string>=new Set()
const EMPTY_EXHAUST_SIGS:ReadonlyMap<MowerTask,string>=new Map()
const EMPTY_PROOFS:ReadonlyMap<MowerTask,MowerTaskPlan>=new Map()
const isDormRoom=(room:string)=>room.length>0&&room.charCodeAt(0)===100&&room.startsWith('dorm')
const hasOwnKeys=(obj:Record<string,unknown>|undefined):boolean=>{if(!obj)return false;for(const _ in obj)return true;return false}
function stripAllCurrentInPlace(plan:MowerTaskPlan):void {
 for(const room in plan){
  const names=plan[room]!
  let hasActive=false
  for(let i=0;i<names.length;i++){if(names[i]!=='Current'){hasActive=true;break}}
  if(!hasActive)delete plan[room]
 }
}
function buildCycleSeenKey(conditions:readonly boolean[],explicitSlots:ReadonlySet<string>,unresolved:ReadonlySet<string>,simulation:MowerSchedulingData,initial?:MowerSchedulingData):string {
 let key=conditions.join(',')+'\x02'+(explicitSlots.size?[...explicitSlots].sort().join('\x01'):'')+'\x02'+(unresolved.size?[...unresolved].sort().join('\x01'):'')
 // A private no-swap replay keeps its entire roster. Unchanged positions are
 // implicit in the same starting state throughout this cycle.
 const simOps=simulation.operatorList(),before=initial?.operators
 for(let i=0;i<simOps.length;i++){
  const op=simOps[i]!,original=before?.[op.name]
  if(original&&op.currentRoom===original.currentRoom&&op.currentIndex===original.currentIndex)continue
  key+='\x02'+op.name+'\x01'+op.currentRoom+'\x01'+op.currentIndex
 }
 return key
}
function hasAutoFreeBed(data:MowerSchedulingData):boolean {
 const dorms=data.dorms
 for(let i=0;i<dorms.length;i++)if(dorms[i]!.autoFree)return true
 return false
}
// The first private pass starts from a freshly normalized clone. Only incoming
// operators and the previous occupants of overwritten slots can change position.
// Gather both before clearing any slot, including moves out of Current slots.
function affectedShiftOperators(projected:MowerSchedulingData,plan:MowerTaskPlan) {
 const index=projected._getValidPosIndex()
 if(index.hasCollision||Object.prototype.hasOwnProperty.call(plan,''))return
 const affected=new Set<MowerOperatorState>()
 for(const room in plan){
  if(!Object.prototype.hasOwnProperty.call(plan,room))continue
  const row=plan[room]!,bucket=index.byRoom[room]
  const first=bucket?.epoch===index.epoch?bucket.first:undefined
  for(let i=0;i<row.length;i++){
   const name=row[i]!,current=first?.[i],incoming=projected.operators[name]
   if(current&&name!=='Current')affected.add(current)
   if(incoming)affected.add(incoming)
  }
 }
 return [...affected]
}
/** In-place equivalent of `projectMowerArrangements(projected, [plan])` for a private simulation clone. */
function projectPlanInPlace(projected:MowerSchedulingData,plan:MowerTaskPlan,groupTransitions:Record<string,boolean>,freshPrivate=false,changedRooms?:Set<string>):void {
 const alpha=projected.alpha
 const ops=freshPrivate?affectedShiftOperators(projected,plan)??projected.operatorList():projected.operatorList()
 const opMap=projected.operators
 const dorms=projected.dorms
 const groupDorms=projected.groupDorms
 if(hasOwnKeys(projected.pendingGroupTransitions))projected.pendingGroupTransitions={}
 let timerPos:Map<string,[string,number]>|undefined
 let timerTime:Map<string,number|undefined>|undefined
 for(let i=0;i<dorms.length;i++){
  const b=dorms[i]!
  if(b.name&&(b.timeMicros!==undefined||timerTime?.has(b.name))){
   if(!timerPos){timerPos=new Map();timerTime=new Map()}
   timerPos.set(b.name,b.position);timerTime!.set(b.name,b.timeMicros)
  }
 }
 for(let i=0;i<groupDorms.length;i++){
  const b=groupDorms[i]!
  if(b.name&&(b.timeMicros!==undefined||timerTime?.has(b.name))){
   if(!timerPos){timerPos=new Map();timerTime=new Map()}
   timerPos.set(b.name,b.position);timerTime!.set(b.name,b.timeMicros)
  }
 }
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!,idx=op.currentIndex,room=op.currentRoom
  if(alpha){
   if(room!==op.dormMoodFallback){
    if(op.dormMoodFallback)op.dormMoodFallback=''
    if(hasOwnKeys(op.dormMoodPeers))op.dormMoodPeers={}
   }
   if(room&&op.restMoodReleaseLimit!==undefined)op.restMoodReleaseLimit=undefined
   if(op.temporaryDormFill&&!isDormRoom(room))op.temporaryDormFill=false
  }
  if(idx<0)continue
  if(Object.prototype.hasOwnProperty.call(plan,room)){
   const row=plan[room]!
   if(idx<row.length&&row[idx]!=='Current'){
    if(alpha)op.setProjectedPosition('',-1)
    else{op.currentRoom='';op.currentIndex=-1}
   }
  }
 }
 for(const room in plan){
  if(!Object.prototype.hasOwnProperty.call(plan,room))continue
  changedRooms?.add(room)
  const names=plan[room]!
  for(let index=0;index<names.length;index++){
   const op=opMap[names[index]!]
   if(op){
    // A move can vacate a slot in an unmentioned room, even a Current slot.
    if(changedRooms&&op.currentRoom)changedRooms.add(op.currentRoom)
    if(alpha){op.setProjectedPosition(room,index);op.restMoodReleaseLimit=undefined}
    else{op.currentRoom=room;op.currentIndex=index}
   }
  }
 }
 if(alpha){
  commitMowerGroupShifts(projected,groupTransitions)
  for(let i=0;i<ops.length;i++){const op=ops[i]!;if(op.temporaryDormFill&&!op.isResting())op.temporaryDormFill=false}
 }
 const posIdx=projected._getValidPosIndex(),byRoom=posIdx.byRoom,epoch=posIdx.epoch
 for(let i=0;i<dorms.length;i++){
  const bed=dorms[i]!,pos=bed.position,bucket=byRoom[pos[0]]
  const op=bucket!==undefined&&bucket.epoch===epoch?bucket.first[pos[1]]:undefined
  if(op&&projected._recoveryRegularOrGroupDorm(bed,op.name)){
   bed.name=op.name
   if(timerPos){
    const prevPos=timerPos.get(op.name)
    bed.timeMicros=!alpha||(prevPos&&prevPos[0]===pos[0]&&prevPos[1]===pos[1])?timerTime!.get(op.name):undefined
   }else bed.timeMicros=undefined
  }else bed.reset()
 }
 for(let i=0;i<groupDorms.length;i++){
  const bed=groupDorms[i]!,pos=bed.position,bucket=byRoom[pos[0]]
  const op=bucket!==undefined&&bucket.epoch===epoch?bucket.first[pos[1]]:undefined
  if(op&&projected._recoveryGroupDormBed(bed,op.name)){
   bed.name=op.name
   if(timerPos){
    const prevPos=timerPos.get(op.name)
    bed.timeMicros=!alpha||(prevPos&&prevPos[0]===pos[0]&&prevPos[1]===pos[1])?timerTime!.get(op.name):undefined
   }else bed.timeMicros=undefined
  }else bed.reset()
 }
 projected.recoveryOrderVersion++
}
function explicitPlan(plan:MowerTaskPlan,slots:ReadonlySet<string>):MowerTaskPlan {
 const out:MowerTaskPlan={},hasSlots=slots.size>0
 for(const room in plan){
  const row=plan[room]!,len=row.length,next=new Array<string>(len)
  if(!hasSlots)next.fill('Current')
  else for(let index=0;index<len;index++)next[index]=slots.has(alphaPosition(room,index))?row[index]!:'Current'
  out[room]=next
 }
 return out
}
function isOrdinaryCoalesceType(type:MowerTask['type']):boolean {
 return type===T.SHIFT_ON||type===T.SHIFT_OFF||type===T.EXHAUST_OFF||type===T.SELF_CORRECTION||type===T.RE_ORDER||type===T.FILL_DORM
}
function isBackupCoalesceType(type:MowerTask['type']):boolean {
 return type===T.SHIFT_ON||type===T.SHIFT_OFF||type===T.SELF_CORRECTION||type===T.RE_ORDER||type===T.NOT_SPECIFIC||type===T.FILL_DORM
}
function clonePlan(plan:MowerTaskPlan):MowerTaskPlan {
 const out:MowerTaskPlan={}
 for(const room in plan)out[room]=plan[room]!.slice()
 return out
}
function clonePlanInto(target:MowerTaskPlan,source:MowerTaskPlan):void {
 for(const room in source)target[room]=source[room]!.slice()
}

/** Only actual bed layout/tier changes justify a plan-swap recovery reorder. */
function dormRebalanceSignature(data:MowerSchedulingData):string {
 let out=data.dormOrder.join(',')
 const dorms=data.dorms,plan=data.plan,ops=data.operators
 for(let i=0;i<dorms.length;i++){
  const bed=dorms[i]!,pos=bed.position,room=pos[0],index=pos[1],primary=plan[room]?.[index]??''
  out+='\0'+room+'\x01'+index+'\x01'+(primary==='Free'?'F':'A\x01'+primary+'\x01'+(ops[primary]?.group??''))+'\x01'+(data.effectiveFreeSlot(bed)?'1':'0')+'\x01'+bed.name+'\x01'+(bed.name?alphaRestingTier(data,bed.name):'-')
 }
 return out
}

export interface MowerShiftModel {
 /** Identity of the no-backup swap, invalidated if a caller replaces swap. */
 emptyPlanSwap?:MowerShiftModel['swap']
 count:number
 exhaustRoomContext?(data:MowerSchedulingData):MowerExhaustRoomContext
 observationNames?:readonly string[]
 conditionObservationNames?:readonly (readonly string[])[]
 explicitTasks?:readonly MowerTaskPlan[]
 groupTasks?:readonly (readonly MowerBackupGroupTask[])[]
 explicitSlots?(original:boolean[],conditions:boolean[]):ReadonlySet<string>
 /** Recovery retries retain discrete observation for time-dependent conditions. */
 nextConditionWakeMicros?(data:MowerSchedulingData):number|undefined
 nextIdleConditionWakeMicros?(data:MowerSchedulingData):number|undefined
 select?(data:MowerSchedulingData):BackupSelection
 evaluate(data:MowerSchedulingData):boolean[]
 swap(data:MowerSchedulingData,conditions:boolean[],groupId?:BackupGroupState):MowerSchedulingData
 transition(previous:MowerSchedulingData,next:MowerSchedulingData,original:boolean[],conditions:boolean[],previousRecovery?:MowerSchedulingData,pendingTasks?:MowerTask[]):MowerTaskPlan
 activate(conditions:boolean[],task?:MowerTask):void
}
const selectionFor=(model:MowerShiftModel,data:MowerSchedulingData):BackupSelection=>model.select?.(data)??{groupId:data.backupGroup,conditions:model.evaluate(data)}
const same=(a:boolean[],b:boolean[])=>a.length===b.length&&a.every((v,i)=>v===b[i])
export function mergeMowerPlanOverlay(target:MowerTaskPlan,overlay:MowerTaskPlan,data:MowerSchedulingData):void{
 const plan=data.plan
 for(const room in overlay){
  const slots=plan[room];if(!slots)continue
  const names=overlay[room]!,limit=names.length<slots.length?names.length:slots.length
  let row=target[room]
  if(!row){row=new Array<string>(slots.length).fill('Current');target[room]=row}
  for(let index=0;index<limit;index++){const name=names[index]!;if(name!=='Current')row[index]=name}
 }
}
export function mergeMowerShiftTransition(target:MowerTaskPlan,overlay:MowerTaskPlan,data:MowerSchedulingData):void{
 const destinations=new Map<string,string>()
 for(const room in overlay){
  const names=overlay[room]!
  for(let index=0;index<names.length;index++){
   const name=names[index]!
   if(name!=='Current'&&name!=='Free'&&name!=='')destinations.set(name,alphaPosition(room,index))
  }
 }
 if(destinations.size>0){
  for(const room in target){
   const names=target[room]!
   for(let index=0;index<names.length;index++){
    const destination=destinations.get(names[index]!)
    if(destination!==undefined&&destination!==alphaPosition(room,index))names[index]='Current'
   }
  }
 }
 mergeMowerPlanOverlay(target,overlay,data)
}
export function stripMowerCurrent(plan:MowerTaskPlan):MowerTaskPlan{
 const out:MowerTaskPlan={}
 for(const room in plan){
  const names=plan[room]!
  for(let i=0;i<names.length;i++){
   if(names[i]!=='Current'){out[room]=names;break}
  }
 }
 return out
}
/** Native deepcopy isolates every task field while preserving the shared type identity. */
export function cloneMowerShiftTask(task:MowerTask):MowerTask {
 const copy=new MowerTask({type:task.type})
 copy.timeMicros=task.timeMicros
 clonePlanInto(copy.plan,task.plan)
 copy.metadata=task.metadata
 copy.adjusted=task.adjusted
 copy.strictMoodLimit=task.strictMoodLimit
 copy.moodLimit=task.moodLimit
 copy.wakeOnlyCompletion=task.wakeOnlyCompletion
 copy.executionRetained=task.executionRetained
 copy.derivedCorrection=task.derivedCorrection
 copy.initialStaffing=task.initialStaffing
 copy.correctionSkipDorm=task.correctionSkipDorm
 for(const k in task.groupShiftTransitions)copy.groupShiftTransitions[k]=task.groupShiftTransitions[k]!
 for(const k in task.groupShiftExpected)copy.groupShiftExpected[k]=task.groupShiftExpected[k]!
 for(const k in task.recoveryPositionVersions)copy.recoveryPositionVersions[k]=task.recoveryPositionVersions[k]!
 copy.arrangementStarted=task.arrangementStarted
 copy.productShiftLocked=task.productShiftLocked
 copy.ordinaryCoordination=task.ordinaryCoordination
 copy.exhaustSupport=task.exhaustSupport
 if(task.coordinationRequestNames.length)copy.coordinationRequestNames=task.coordinationRequestNames.slice()
 if(task.urgentRecoveryRequestNames.length)copy.urgentRecoveryRequestNames=task.urgentRecoveryRequestNames.slice()
 if(task.urgentRecoverySupportNames.length)copy.urgentRecoverySupportNames=task.urgentRecoverySupportNames.slice()
 if(task.urgentRecoveryReservedNames.length)copy.urgentRecoveryReservedNames=task.urgentRecoveryReservedNames.slice()
 if(task.urgentRecoveryReservedSlots.length)copy.urgentRecoveryReservedSlots=task.urgentRecoveryReservedSlots.slice()
 copy.preferredReplacementRestore=task.preferredReplacementRestore
 copy.coordinationDependencyWait=task.coordinationDependencyWait
 copy.backupShiftActive=task.backupShiftActive
 if(task.backupExplicitSlots.size)for(const slot of task.backupExplicitSlots)copy.backupExplicitSlots.add(slot)
 clonePlanInto(copy.dormFillPlan,task.dormFillPlan)
 copy.simpleDormFill=task.simpleDormFill
 if(task.dormRecoveryRestore.length)copy.dormRecoveryRestore=task.dormRecoveryRestore.slice()
 if(task.dormMoodResidents.length)copy.dormMoodResidents=task.dormMoodResidents.slice()
 clonePlanInto(copy.idleDormSearchNames,task.idleDormSearchNames)
 copy.advanceSupportSwap=task.advanceSupportSwap
 if(task.productLockNames.size)for(const n of task.productLockNames)copy.productLockNames.add(n)
 if(task.productLockSlots.size)for(const s of task.productLockSlots)copy.productLockSlots.add(s)
 if(task.observedOrderDueMicros!==undefined)copy.observedOrderDueMicros=task.observedOrderDueMicros
 if(task.executionFailure!==undefined){
  const f=task.executionFailure,obs:Record<string,[string,number,number|null]>={}
  for(const k in f.snapshot.observations){const o=f.snapshot.observations[k]!;obs[k]=[o[0],o[1],o[2]]}
  copy.executionFailure={reason:f.reason,rooms:f.rooms.slice(),snapshot:{intent:f.snapshot.intent,observations:obs}}
 }
 if(task.replacementCheck!==undefined)copy.replacementCheck=structuredClone(task.replacementCheck)
 if(task.previewReturnVeto!==undefined)copy.previewReturnVeto={conditions:task.previewReturnVeto.conditions.slice(),names:task.previewReturnVeto.names.slice()}
 else if(Object.prototype.hasOwnProperty.call(task,'previewReturnVeto'))copy.previewReturnVeto=undefined
 if(task.backupGroupRequest!==undefined)copy.backupGroupRequest={...task.backupGroupRequest}
 if(task.waitingForcedRest!==undefined)copy.waitingForcedRest=task.waitingForcedRest.slice()
 if(task.backupRefreshRules!==undefined){
  const rules:typeof task.backupRefreshRules={}
  for(const k in task.backupRefreshRules){const r=task.backupRefreshRules[k]!;rules[k]={drained:r.drained,trading:[r.trading[0],r.trading[1].slice()]}}
  copy.backupRefreshRules=rules
 }else if(Object.prototype.hasOwnProperty.call(task,'backupRefreshRules'))copy.backupRefreshRules=undefined
 if(task.backupGroup!==undefined)copy.backupGroup=task.backupGroup
 if(task.backupShiftIntent!==undefined)copy.backupShiftIntent=clonePlan(task.backupShiftIntent)
 if(task.backupShiftConditions!==undefined)copy.backupShiftConditions=task.backupShiftConditions.slice()
 if(task.arrangementRetryDueMicros!==undefined)copy.arrangementRetryDueMicros=task.arrangementRetryDueMicros
 if(task.arrangementRetryRoom!==undefined)copy.arrangementRetryRoom=task.arrangementRetryRoom
 if(task.arrangementRetryCount!==undefined)copy.arrangementRetryCount=task.arrangementRetryCount
 if(task.idleDormShiftGroups!==undefined)copy.idleDormShiftGroups=clonePlan(task.idleDormShiftGroups)
 if(task.releaseTargets!==undefined){
  const rt:Record<string,[string,number]>={}
  for(const k in task.releaseTargets){const p=task.releaseTargets[k]!;rt[k]=[p[0],p[1]]}
  copy.releaseTargets=rt
 }
 if(task.releaseStartMicros!==undefined)copy.releaseStartMicros=task.releaseStartMicros
 if(task.moodLimitDeadlineMicros!==undefined)copy.moodLimitDeadlineMicros=task.moodLimitDeadlineMicros
 return copy
}

/** Application protection beyond pinned alpha: a canceled shift must not complete through incidental bed swaps. */
function cancelledShiftLeavesOnlyDormFill(data:MowerSchedulingData,simulation:MowerSchedulingData,task:MowerTask,intent:MowerTaskPlan,conditions:boolean[],coalesced:MowerTask[],final:MowerTaskPlan):boolean{
 if(!data.alpha||(task.type!==T.SHIFT_OFF&&task.type!==T.EXHAUST_OFF)||!same(data.planConditions,conditions))return false
 for(let i=0;i<coalesced.length;i++)if(coalesced[i]!.type!==T.FILL_DORM)return false
 for(const room in final){
  const row=final[room]!
  for(let i=0;i<row.length;i++){const n=row[i]!;if(n==='Free'||n==='')return false}
 }
 // Check the final positions first. Only a pure dorm-fill change needs an intent projection.
 const simOps=simulation.operators
 let changedCount=0
 for(const name in data.operators){
  const old=data.operators[name],next=simOps[name]
  if((old?.currentRoom??'')!==(next?.currentRoom??'')||(old?.currentIndex??-1)!==(next?.currentIndex??-1)){
   changedCount++
   if(!old||!next||old.isHigh()||next.isHigh()||!old.isResting()||!next.isResting()||!next.temporaryDormFill)return false
  }
 }
 for(const name in simOps){
  if(name in data.operators)continue
  const next=simOps[name]
  if((next?.currentRoom??'')!==''||(next?.currentIndex??-1)!==-1)return false
 }
 if(!changedCount)return false
 const projected=projectMowerArrangements(data,[intent])
 const dataOps=data.operatorList(),projOps=projected.operators
 let hasTarget=false
 for(let i=0;i<dataOps.length;i++){
  const op=dataOps[i]!
  if(!op.isHigh()||op.room.startsWith('dorm')||!op.currentRoom||op.isResting())continue
  const next=projOps[op.name]
  if(!next||(next.currentRoom&&!next.isResting()))continue
  hasTarget=true
  const simOp=simOps[op.name]
  if(!simOp||simOp.currentRoom!==op.currentRoom||simOp.currentIndex!==op.currentIndex)return false
 }
 return hasTarget
}

// Replay steps never enter a queue. Give them their own writable intent and
// backup fields, without allocating failure, release, lock or retry state.
type ShiftPreviewStep=Pick<MowerTask,
 'type'|'plan'|'groupShiftTransitions'|'dormFillPlan'|'simpleDormFill'|'backupExplicitSlots'|
 'backupGroup'|'backupShiftConditions'|'backupShiftIntent'|'previewReturnVeto'|
 'ordinaryCoordination'|'coordinationRequestNames'|'backupShiftActive'|'productShiftLocked'|'arrangementStarted'>
function newShiftPreviewStep(type:MowerTask['type'],plan:MowerTaskPlan,explicitSlots:ReadonlySet<string>,dormFillPlan:MowerTaskPlan):ShiftPreviewStep{
 return {type:setMowerTaskType(type),plan,groupShiftTransitions:{},dormFillPlan,simpleDormFill:false,
  backupExplicitSlots:new Set(explicitSlots),ordinaryCoordination:false,coordinationRequestNames:[],
  backupShiftActive:false,productShiftLocked:false,arrangementStarted:false}
}

/** Backup rules can invalidate only part of a previously batched ordinary departure. */
function filterExhaustedOrdinaryIntent(data:MowerSchedulingData,rules:MowerSchedulingData,task:ShiftPreviewStep,intent:MowerTaskPlan,transitions:Record<string,boolean>,explicitSlots:ReadonlySet<string>=task.backupExplicitSlots):boolean{
 if(!task.ordinaryCoordination||task.backupShiftActive||task.productShiftLocked)return false
 const exhausted=mowerExhaustGroups(rules),reqNames=task.coordinationRequestNames
 if(!reqNames.length)return false
 const hasExplicit=explicitSlots.size>0
 let blocked:Set<string>|undefined,blockedGroups:Set<string>|undefined
 for(let i=0;i<reqNames.length;i++){
  const name=reqNames[i]!,op=rules.operators[name]
  if(!op||(!op.hasNormalShift&&!op.independentRest)||(!op.exhaustRequire&&!exhausted.has(op.group)))continue
  const members=op.group?data.shiftGroupMembersReadonly(op.group):[name]
  let isExplicit=false
  if(hasExplicit){
   for(let j=0;j<members.length;j++){
    const member=members[j]!,original=data.operators[member]
    if(original&&explicitSlots.has(alphaPosition(original.currentRoom,original.currentIndex))){isExplicit=true;break}
    for(const room in intent){
     const row=intent[room]!
     for(let idx=0;idx<row.length;idx++){if(row[idx]===member&&explicitSlots.has(alphaPosition(room,idx))){isExplicit=true;break}}
     if(isExplicit)break
    }
    if(isExplicit)break
   }
  }
  if(isExplicit)continue
  if(op.group)(blockedGroups??=new Set()).add(op.group)
  blocked??=new Set()
  for(let j=0;j<members.length;j++)blocked.add(members[j]!)
 }
 if(!blocked)return false
 let changed=false
 let removedCovers:Set<string>|undefined
 for(const name of blocked){
  const op=data.operators[name]
  if(!op||!op.currentRoom||(op.isResting()&&!op.room.startsWith('dorm')))continue
  if(op.multiGroup){
   let otherResting=false
   const bindings=op.groupBindings
   for(let j=0;j<bindings.length;j++){
    const g=bindings[j]!.group
    if(g&&(!blockedGroups||!blockedGroups.has(g))&&rules.groupIsResting(g)){otherResting=true;break}
   }
   if(otherResting)continue
  }
  for(const room in intent){
   if(!room.startsWith('dorm'))continue
   const row=intent[room]!
   for(let idx=0;idx<row.length;idx++)if(row[idx]===name){row[idx]='Current';changed=true}
  }
  const row=intent[op.currentRoom]
  if(row&&row[op.currentIndex]!==undefined&&row[op.currentIndex]!=='Current'&&row[op.currentIndex]!==name){
   (removedCovers??=new Set()).add(row[op.currentIndex]!)
   row[op.currentIndex]='Current';changed=true
  }
  if(op.group)delete transitions[op.group]
 }
 if(removedCovers){
  const retainedAssignments=new Set<string>()
  for(const room in intent){const row=intent[room]!;for(let i=0;i<row.length;i++)retainedAssignments.add(row[i]!)}
  for(const room in intent){
   if(!room.startsWith('dorm'))continue
   const row=intent[room]!
   for(let index=0;index<row.length;index++){
    if(row[index]!=='Free'||(hasExplicit&&explicitSlots.has(alphaPosition(room,index))))continue
    const current=data.currentOperator(room,index)
    if(current&&removedCovers.has(current.name)&&!retainedAssignments.has(current.name))row[index]='Current'
   }
  }
 }
 return changed
}

function cancelIncidentalGroupReturns(data:MowerSchedulingData,intent:MowerTaskPlan,explicitSlots:ReadonlySet<string>):void {
 const explicit=explicitPlan(intent,explicitSlots)
 const transitions=mowerArrangementGroupTransitions(data,explicit)
 let departing:Set<string>|undefined
 for(const group in transitions)if(transitions[group])(departing??=new Set()).add(group)
 if(!departing)return
 const ops=data.operators
 for(const room in intent){
  const row=intent[room]!
  for(let index=0;index<row.length;index++){
   const op=ops[row[index]!]
   if(op&&departing.has(op.group)&&op.room===room&&op.index===index&&!explicitSlots.has(alphaPosition(room,index)))row[index]='Current'
  }
 }
}

/** Retain original shift intent only where the backup keeps the same primary slot owner. */
function retainedMowerBackupTransitions(data:MowerSchedulingData,effective:MowerSchedulingData,intent:MowerTaskPlan):Record<string,boolean> {
 const unchangedIntent:MowerTaskPlan={},dataPlan=data.plan,effPlan=effective.plan
 for(const room in intent){
  const row=intent[room]!,dRow=dataPlan[room],eRow=effPlan[room],len=row.length
  const next=new Array<string>(len)
  for(let index=0;index<len;index++)next[index]=dRow?.[index]===eRow?.[index]?row[index]!:'Current'
  unchangedIntent[room]=next
 }
 return mowerArrangementGroupTransitions(data,unchangedIntent)
}

/** Reproject ordinary migrations from physical state; retain only explicit tasks triggered in this preview. */
export function prepareMowerShiftBackup(data:MowerSchedulingData,task:MowerTask,model:MowerShiftModel,pendingTasks?:MowerTask[]):void{
 prepareStepBackup(data,task,model,pendingTasks)
}
function prepareStepBackup(data:MowerSchedulingData,task:ShiftPreviewStep,model:MowerShiftModel,pendingTasks?:MowerTask[]):void{
 delete task.previewReturnVeto
 data.backupExplicitTasks=model.explicitTasks??data.backupExplicitTasks
 if(!model.count||task.backupShiftActive||task.arrangementStarted||(task.type!==T.SHIFT_ON&&task.type!==T.SHIFT_OFF&&task.type!==T.EXHAUST_OFF&&task.type!==T.SELF_CORRECTION&&task.type!==T.RE_ORDER))return
 const intent=clonePlan(task.backupShiftIntent??task.plan),original=data.planConditions.slice(),entrySlots=new Set(task.backupExplicitSlots)
 const requested=mowerArrangementGroupTransitions(data,intent)
 const working=mowerForcedWorkGroups(data)
 if(working.size)for(const group in requested)if(requested[group]&&working.has(group))throw new MowerShiftPreviewError('副表要求整组强制上班，等待副表退出')
 let transitions=task.productShiftLocked?{...task.groupShiftTransitions}:requested
 const returning=new Set<string>()
 for(const group in transitions)if(!transitions[group]&&data.groupIsResting(group))returning.add(group)
 let seed=projectMowerArrangements(data,[intent])
 commitMowerGroupShifts(seed,transitions)
 let selection=selectionFor(model,seed),conditions=selection.conditions;const seen=new Set<string>()
 for(let pass=0;pass<64;pass++){
  const key=JSON.stringify([selection.groupId,conditions,intent]);if(seen.has(key))throw new MowerShiftPreviewError('上下班副表推演出现循环，保留原任务，暂不执行换人');seen.add(key)
  const simulation=model.swap(projectMowerArrangements(seed,[]),conditions,selection.groupId)
  if(filterExhaustedOrdinaryIntent(data,simulation,task,intent,transitions,entrySlots)){seed=projectMowerArrangements(data,[intent]);commitMowerGroupShifts(seed,transitions);selection=selectionFor(model,seed);conditions=selection.conditions;continue}
  const transition=model.transition(data,simulation,original,conditions,seed,pendingTasks),entry:MowerTaskPlan={}
  const eSlots=model.explicitSlots?.(original,conditions)
  if(eSlots){
   for(const slot of eSlots){
    const sep=slot.indexOf('\0'),room=slot.slice(0,sep),index=Number(slot.slice(sep+1)),name=transition[room]?.[index]
    if(name===undefined||name==='Current')continue
    ;(entry[room]??=new Array<string>(simulation.plan[room]!.length).fill('Current'))[index]=name;entrySlots.add(slot)
   }
  }
  if(hasOwnKeys(entry)){
   for(let condition=0;condition<conditions.length;condition++){
    if(!conditions[condition]||original[condition]||!model.conditionObservationNames?.[condition]?.length)continue
    const specified=model.explicitTasks?.[condition]??{},explicit:MowerTaskPlan={}
    for(const room in specified){
     const row=specified[room]!,entryRow=entry[room],next=new Array<string>(row.length)
     for(let idx=0;idx<row.length;idx++)next[idx]=entryRow?.[idx]===row[idx]?row[idx]!:'Current'
     explicit[room]=next
    }
    const expTrans=mowerArrangementGroupTransitions(simulation,explicit)
    let vetoed=false
    for(const group in expTrans)if(expTrans[group]&&returning.has(group)){vetoed=true;break}
    if(vetoed){
     const proof=task.previewReturnVeto??={conditions:[],names:[]}
     if(!proof.conditions.includes(condition))proof.conditions.push(condition)
     const obsNames=model.conditionObservationNames[condition]!
     for(let j=0;j<obsNames.length;j++){const n=obsNames[j]!;if(!proof.names.includes(n))proof.names.push(n)}
    }
   }
   mergeMowerShiftTransition(intent,entry,simulation)
   cancelIncidentalGroupReturns(simulation,intent,entrySlots)
   transitions={...(task.productShiftLocked?task.groupShiftTransitions:retainedMowerBackupTransitions(data,simulation,intent)),...mowerArrangementGroupTransitions(simulation,intent)}
   seed=projectMowerArrangements(data,[intent]);commitMowerGroupShifts(seed,transitions)
  }
  const merged=clonePlan(intent)
  mergeMowerShiftTransition(merged,transition,simulation)
  const effective=model.swap(projectMowerArrangements(data,[]),conditions,selection.groupId),reserved=mowerDormTaskReservations(effective,pendingTasks??EMPTY_TASKS)
  const completed=completeMowerBackupDepartureRecovery(effective,merged,entrySlots,reserved.slots,pendingTasks,false,true)
  if(!completed)throw new MowerShiftPreviewError('副表下班干员尚无可用恢复床位，保留原任务')
  for(const room in completed){
   if(!room.startsWith('dorm'))continue
   const row=completed[room]!
   for(let index=0;index<row.length;index++){
    const name=row[index]!,op=effective.operators[name]
    if(!op||!entrySlots.has(alphaPosition(op.room,op.index))||!op.replacement.includes(merged[op.room]?.[op.index]??'')||merged[room]?.[index]===name)continue
    ;(intent[room]??=new Array<string>(effective.plan[room]!.length).fill('Current'))[index]=name;entrySlots.add(alphaPosition(room,index))
   }
  }
  for(const room in merged)delete merged[room]
  Object.assign(merged,completed)
  const projected=projectMowerArrangements(effective,[merged]),nextSelection=selectionFor(model,projected),next=nextSelection.conditions
  if(same(next,conditions)&&sameBackupGroups(nextSelection.groupId,selection.groupId)){
   task.backupGroup=selection.groupId
   // A backup workaholic override removes anchors, not the group's scheduled return.
   // Changed slot owners require fresh transitions; effective departures supersede returns.
   task.groupShiftTransitions={...(task.productShiftLocked?transitions:retainedMowerBackupTransitions(data,simulation,intent)),...mowerArrangementGroupTransitions(simulation,merged)}
   task.backupExplicitSlots=entrySlots
   if(same(conditions,original)&&sameBackupGroups(selection.groupId,data.backupGroup)&&JSON.stringify(merged)===JSON.stringify(intent)){task.plan=intent;delete task.backupShiftIntent;delete task.backupShiftConditions;return}
   task.backupShiftIntent=intent;task.backupShiftConditions=conditions.slice();task.plan=stripMowerCurrent(merged);return
  }
  conditions=next;selection=nextSelection
 }
 throw new MowerShiftPreviewError('上下班副表推演未收敛，保留原任务，暂不执行换人')
}

function dormFillPlanHasName(dormFillPlan:MowerTaskPlan,name:string):boolean {
 for(const r in dormFillPlan){
  const row=dormFillPlan[r]!
  for(let i=0;i<row.length;i++)if(row[i]===name)return true
 }
 return false
}
export function recordMowerDormAdmissions(data:MowerSchedulingData,step:MowerTask,previous:Map<string,[string,number]>):void{
 recordStepDormAdmissions(data,step,previous)
}
function recordStepDormAdmissions(data:MowerSchedulingData,step:ShiftPreviewStep,previous:Map<string,[string,number]>):void{
 const plan=step.plan,ops=data.operators,fillPlan=step.dormFillPlan
 const isFillType=step.type===T.FILL_DORM||step.type===T.RELEASE_DORM
 const isShiftOffType=step.type===T.SHIFT_OFF||step.type===T.EXHAUST_OFF
 const hasFillPlan=!isFillType&&!step.simpleDormFill&&hasOwnKeys(fillPlan)
 for(const room in plan){
  if(!isDormRoom(room))continue
  const names=plan[room]!,fillRow=hasFillPlan?fillPlan[room]:undefined
  for(let index=0;index<names.length;index++){
   const name=names[index]!
   const op=ops[name],old=previous.get(name)
   if(!op||!old||(name!=='Free'&&name!==op.name))continue
   const canSetTrue=!op.temporaryDormFill&&!op.isHigh()&&!isDormRoom(old[0])&&(old[0]!==room||old[1]!==index)
   const canSetFalse=op.temporaryDormFill&&isShiftOffType
   if(!canSetTrue&&!canSetFalse)continue
   let isFill=isFillType||step.simpleDormFill
   if(!isFill&&hasFillPlan){
    const ordinary=fillRow?.[index]
    isFill=ordinary===name||ordinary==='Free'||dormFillPlanHasName(fillPlan,name)
   }
   if(isFill){
    if(canSetTrue&&data.dynamicDormPosition(room,index))op.temporaryDormFill=true
   }else if(isShiftOffType)op.temporaryDormFill=false
  }
 }
}
export function recordMowerDormAdmissionSingle(data:MowerSchedulingData,step:MowerTask,targetName:string,oldRoom:string,oldIndex:number):void{
 const op=data.operators[targetName]
 if(!op)return
 const isShiftOffType=step.type===T.SHIFT_OFF||step.type===T.EXHAUST_OFF
 const canSetTrue=!op.temporaryDormFill&&!op.isHigh()&&!isDormRoom(oldRoom)
 const canSetFalse=op.temporaryDormFill&&isShiftOffType
 if(!canSetTrue&&!canSetFalse)return
 const isFillType=step.type===T.FILL_DORM||step.type===T.RELEASE_DORM
 const fillPlan=step.dormFillPlan
 const alwaysFill=isFillType||step.simpleDormFill
 const hasFillPlan=!alwaysFill&&hasOwnKeys(fillPlan)
 if(canSetTrue&&!canSetFalse&&!alwaysFill&&!hasFillPlan)return
 const plan=step.plan
 let inFillPlan:boolean|undefined
 for(const room in plan){
  if(!isDormRoom(room))continue
  const names=plan[room]!
  for(let index=0;index<names.length;index++){
   if(names[index]!==targetName)continue
   let isFill=alwaysFill
   if(!isFill&&hasFillPlan){
    const ordinary=fillPlan[room]?.[index]
    isFill=ordinary===targetName||ordinary==='Free'||(inFillPlan??=dormFillPlanHasName(fillPlan,targetName))
   }
   if(isFill){
    if((oldRoom!==room||oldIndex!==index)&&!isDormRoom(oldRoom)&&!op.isHigh()&&data.dynamicDormPosition(room,index))op.temporaryDormFill=true
   }else if(isShiftOffType)op.temporaryDormFill=false
  }
 }
}
/** Resting owns its queue for exactly one pass. Ordinary pending tasks are
 * read-only: removeDerived drops the old returns/releases before writing any
 * versions or merging releases. A retained task can expose the whole queue
 * to dependencyReturn and a group request can survive removeDerived. Keep
 * full isolation in both cases, including structured replacement checks. */
function previewRestingQueue(pending:MowerTask[]):MowerTaskQueue {
 const queue=new MowerTaskQueue()
 for(let i=0;i<pending.length;i++){
  const t=pending[i]!
  if(t.retainsExecution||t.backupGroupRequest||t.replacementCheck!==undefined){
   queue.tasks=pending.map(cloneMowerShiftTask)
   return queue
  }
 }
 if(pending.length)queue.tasks=pending.slice()
 return queue
}
export function prepareMowerShiftCycle(data:MowerSchedulingData,task:MowerTask,queue:MowerTaskQueue,model:MowerShiftModel,options:MowerRestingOptions={},dependencyProofs:ReadonlyMap<MowerTask,MowerTaskPlan>=EMPTY_PROOFS,journal?:MowerShiftJournal):void{
 delete task.previewReturnVeto
 if(task.backupShiftActive||task.arrangementStarted)return
 const qTasks=queue.tasks,qLen=qTasks.length,now=data.nowMicros
 if(task.exhaustSupport){
  const others:MowerTask[]=[]
  for(let i=0;i<qLen;i++){const t=qTasks[i]!;if(t!==task)others.push(t)}
  prepareMowerShiftBackup(data,task,model,others);return
 }
 let blockFullCycle=task.productShiftLocked
 if(!blockFullCycle){
  const pOpts=options.priorityScheduling
  const end=now+toMowerMicros(Math.max(10,(pOpts?.configuredDelayMinutes??3)*2)/60)
  const checkRunOrder=pOpts?.adjustForRunOrders!==false
  const checkMastery=pOpts?.enableMastery!==false
  for(let i=0;i<qLen;i++){
   const t=qTasks[i]!
   if(((checkRunOrder&&t.type===T.RUN_ORDER)||(checkMastery&&t.type===T.SWAP_SUPPORT))&&t.timeMicros<=end){blockFullCycle=true;break}
   if(t!==task&&((t.type===T.FIAMMETTA&&t.timeMicros<=now)||t.backupShiftActive||t.productShiftLocked)){blockFullCycle=true;break}
  }
 }
 if(blockFullCycle){
  const others:MowerTask[]=[],nonShiftOn:MowerTask[]=[]
  for(let i=0;i<qLen;i++){
   const t=qTasks[i]!
   if(t!==task){others.push(t);if(t.type!==T.SHIFT_ON)nonShiftOn.push(t)}
  }
  prepareMowerShiftBackup(data,task,model,others)
  if(data.dormIsolation.length){
   const reserved=mowerDormTaskReservations(data,nonShiftOn)
   const reservedBeds=task.backupExplicitSlots.size?new Set([...reserved.slots,...task.backupExplicitSlots]):reserved.slots
   task.plan=planMowerDormIsolation(data,task.plan,reservedBeds,reserved.names)
  }
  return
 }
 const candidates:MowerTask[]=[],coalesced:MowerTask[]=[]
 for(let i=0;i<qLen;i++){
  const t=qTasks[i]!
  if(t!==task&&!t.backupGroupRequest&&!t.retainsExecution&&!t.arrangementStarted&&!t.exhaustSupport&&!t.urgentRecoveryRequestNames.length&&isOrdinaryCoalesceType(t.type)&&hasOwnKeys(t.plan)&&t.timeMicros<=now&&!t.strictMoodLimit&&!t.dormRecoveryRestore.length)candidates.push(t)
 }
 let intent=clonePlan(task.backupShiftIntent??task.plan),explicitSlots=new Set(task.backupExplicitSlots)
 if(candidates.length>1)candidates.sort((a,b)=>a.timeMicros-b.timeMicros)
 for(let i=0;i<candidates.length;i++){
  const queued=candidates[i]!
  if(queued.type!==T.FILL_DORM){
   const combined=clonePlan(intent),explicit=explicitPlan(intent,explicitSlots)
   const combinedSlots=queued.backupExplicitSlots.size?new Set([...explicitSlots,...queued.backupExplicitSlots]):new Set(explicitSlots)
   mergeMowerShiftTransition(combined,queued.backupShiftIntent??queued.plan,data)
   mergeMowerShiftTransition(explicit,explicitPlan(queued.plan,queued.backupExplicitSlots),data)
   mergeMowerShiftTransition(combined,explicit,data)
   if(!normalizeMowerSharedArrangement(data,combined,undefined,combinedSlots))continue
   intent=combined;explicitSlots=combinedSlots
  }
  coalesced.push(queued)
 }
 const pending:MowerTask[]=[]
 if(coalesced.length){
  for(let i=0;i<qLen;i++){const t=qTasks[i]!;if(t!==task&&!coalesced.includes(t))pending.push(t)}
 }else{
  for(let i=0;i<qLen;i++){const t=qTasks[i]!;if(t!==task)pending.push(t)}
 }
 // Without a backup swap, shared bindings, retained work or urgent claims,
 // normalization can only remove all-Current rows. Empty rows have no group
 // transitions. This private projection changes positions only during replay.
 const simple=!!journal&&!dependencyProofs.size&&!pending.some(t=>t.retainsExecution||t.urgentRecoveryReservedNames.length||t.urgentRecoveryReservedSlots.length)
 const changedRooms=simple?new Set<string>():undefined
 const returning=new Set<string>(),unresolved=new Set<string>(),ordinaryUnknown=new Set<string>()
 let seen:Set<string>|undefined
 let hasExhaustCandidate=false
 for(let i=0;i<pending.length;i++){
  const t=pending[i]!
  if(t.type===T.EXHAUST_OFF&&!t.backupGroupRequest&&!t.retainsExecution&&!hasOwnKeys(t.plan)){hasExhaustCandidate=true;break}
 }
 const pendingExhaust=hasExhaustCandidate?mowerExhaustTaskSignatures(data,pending,model.exhaustRoomContext?.(data)):EMPTY_EXHAUST_SIGS
 let simulation=projectMowerArrangements(data,[]),step=newShiftPreviewStep(task.type,intent,explicitSlots,clonePlan(task.dormFillPlan))
 // The private preview has just computed these transitions on this intent.
 step.groupShiftTransitions=journal&&!coalesced.length?task.groupShiftTransitions:mowerArrangementGroupTransitions(data,intent)
 const returningGroups=new Set<string>()
 let initialCorrection=task.initialStaffing
 const hasCoalesced=coalesced.length>0
 let hasAnyOrdinaryCoord=task.ordinaryCoordination&&task.coordinationRequestNames.length>0
 if(!hasAnyOrdinaryCoord&&hasCoalesced){
  for(let i=0;i<coalesced.length;i++){if(coalesced[i]!.ordinaryCoordination&&coalesced[i]!.coordinationRequestNames.length>0){hasAnyOrdinaryCoord=true;break}}
 }
 if(hasAnyOrdinaryCoord){
  const required=new Set<string>(),dataOps=data.operators
  const collectRequired=(source:MowerTask)=>{
   if(source.ordinaryCoordination||(source.type!==T.SHIFT_OFF&&source.type!==T.EXHAUST_OFF))return
   for(const room in source.plan){
    if(!isDormRoom(room))continue
    const row=source.plan[room]!
    for(let i=0;i<row.length;i++){const name=row[i]!,op=dataOps[name];if(op&&!op.isResting())required.add(op.group?'group:'+op.group:'operator:'+name)}
   }
  }
  collectRequired(task)
  for(let i=0;i<coalesced.length;i++)collectRequired(coalesced[i]!)
  const reqSet=new Set<string>(),reqList:string[]=[]
  const addCoord=(source:MowerTask)=>{
   if(!source.ordinaryCoordination)return
   const names=source.coordinationRequestNames
   for(let i=0;i<names.length;i++){
    const name=names[i]!
    if(reqSet.has(name))continue
    reqSet.add(name)
    const op=dataOps[name]
    if(!required.has(op?.group?'group:'+op.group:'operator:'+name))reqList.push(name)
   }
  }
  addCoord(task)
  for(let i=0;i<coalesced.length;i++)addCoord(coalesced[i]!)
  step.coordinationRequestNames=reqList
  step.ordinaryCoordination=reqList.length>0
 }
 const ordinaryRequests=new Set<string>(step.coordinationRequestNames)
 const reservedPending:MowerTask[]=[]
 let reservedNames:ReadonlySet<string>=EMPTY_STRING_SET,reservedSlots:ReadonlySet<string>=EMPTY_STRING_SET
 let stableReservations=false
 const isDormReplacement=(name:string)=>{const op=simulation.operators[name];return !!op&&isDormRoom(op.currentRoom)&&simulation.dormReplacementForSlot(name,op.currentRoom,op.currentIndex)}
 const isMasteryBusy=(name:string)=>simulation.busyRestingNames.has(name)
 const restingOpts:MowerRestingOptions={...options,returning,returningGroups,isDormReplacement,isMasteryBusy}
 const hasOptReservedNames=!!options.reservedNames?.size,hasOptReservedSlots=!!options.reservedSlots?.size
 for(let pass=0;pass<64;pass++){
  prepareStepBackup(simulation,step,model,pending)
  // Save the first private intent even when later passes add corrections.
  if(pass===0){
   intent=step.backupShiftIntent??step.plan
   if(step.previewReturnVeto)task.previewReturnVeto=step.previewReturnVeto
  }
  const conditions=step.backupShiftConditions??simulation.planConditions
  const prevSim=simulation
  simulation=model.swap(simulation,conditions,step.backupGroup)
  if(pendingExhaust.size>0&&(simulation!==prevSim||model.count>0))invalidateMowerExhaustTasks(simulation,pending,pendingExhaust,model.exhaustRoomContext?.(simulation))
  if(!initialCorrection)for(const group in step.groupShiftTransitions)if(!step.groupShiftTransitions[group]&&simulation.groupIsResting(group))returningGroups.add(group)
  let previousDormLayout:string|undefined
  if(simulation===prevSim&&hasOwnKeys(step.groupShiftTransitions)&&(hasAutoFreeBed(simulation)||simulation.hasMultiGroup()))previousDormLayout=dormRebalanceSignature(simulation)
  commitMowerGroupShifts(simulation,step.groupShiftTransitions)
  if(step.backupExplicitSlots.size)for(const slot of step.backupExplicitSlots)explicitSlots.add(slot)
  if(!stableReservations){
   // A private replay keeps both the clock and the real pending queue fixed.
   // A retained SHIFT_ON in the reservation list can still depend on changing
   // standby positions. Recompute whenever one survives the ordinary filter.
   stableReservations=simple&&!hasOptReservedNames&&!hasOptReservedSlots
   reservedPending.length=0
   for(let i=0;i<pending.length;i++){
    const t=pending[i]!
    if(t.type===T.SHIFT_ON){
     if(!t.retainsExecution&&!t.backupShiftActive&&!t.productShiftLocked&&!t.dormRecoveryRestore.length&&!hasOwnKeys(t.groupShiftExpected))continue
     stableReservations=false
    }
    reservedPending.push(t)
   }
   if(reservedPending.length>0||hasOptReservedNames||hasOptReservedSlots){
    const reserved=mowerDormTaskReservations(simulation,reservedPending)
    if(hasOptReservedNames)for(const name of options.reservedNames!)reserved.names.add(name)
    if(hasOptReservedSlots)for(const slot of options.reservedSlots!)reserved.slots.add(slot)
    reservedNames=reserved.names;reservedSlots=reserved.slots
   }else{
    reservedNames=EMPTY_STRING_SET;reservedSlots=EMPTY_STRING_SET
   }
  }
  let hasNonDormExplicit=false
  if(explicitSlots.size>0){
   for(const slot of explicitSlots){
    if(slot.length>0&&!isDormRoom(slot)&&slot.charCodeAt(0)!==0){hasNonDormExplicit=true;break}
   }
  }
  // In a simple preview the ranking helpers either return the input unchanged
  // or own the edited rows. Neither normalization nor replay writes a row.
  const completed=hasNonDormExplicit?completeMowerBackupDepartureRecovery(simulation,step.plan,explicitSlots,reservedSlots,pending,false,true):simple?step.plan:clonePlan(step.plan)
  if(!completed)throw new MowerShiftPreviewError('副表下班干员尚无可用恢复床位，保留原任务')
  const reservedBeds=explicitSlots.size?(reservedSlots.size?new Set([...reservedSlots,...explicitSlots]):explicitSlots):reservedSlots
  const layoutChanged=simulation!==prevSim
   ?dormRebalanceSignature(prevSim)!==dormRebalanceSignature(simulation)
   :previousDormLayout!==undefined&&previousDormLayout!==dormRebalanceSignature(simulation)
  step.plan=alphaPrioritizeRecovery(simulation,completed,EMPTY_PLAN,reservedBeds,reservedNames,layoutChanged)
  if(simulation.dormIsolation.length)step.plan=planMowerDormIsolation(simulation,step.plan,reservedBeds,reservedNames)
  const directTransitions=simple?mowerArrangementGroupTransitions(simulation,step.plan):undefined
  if(!normalizeMowerSharedArrangement(simulation,step.plan,directTransitions,explicitSlots))throw new MowerShiftPreviewError('绑组共享替班冲突，保留原任务并等待岗位释放')
  if(hasOwnKeys(step.plan)){
   if(!simple&&pending.length>0)suppressMowerRetainedArrangements(simulation,step.plan,pending,dependencyProofs)
   else if(step.plan===intent)step.plan=stripMowerCurrent(step.plan)
   else stripAllCurrentInPlace(step.plan)
  }
  let returnPlan=step.plan
  if(initialCorrection){
   returnPlan=explicitPlan(step.plan,explicitSlots)
   for(let i=0;i<coalesced.length;i++){const queued=coalesced[i]!;if(!queued.initialStaffing)mergeMowerShiftTransition(returnPlan,queued.plan,simulation)}
  }
  const simOpsMap=simulation.operators
  for(const room in returnPlan){
   if(isDormRoom(room))continue
   const row=returnPlan[room]!
   for(let i=0;i<row.length;i++){
    const name=row[i]!
    if(name==='Current'||name==='Free'||name==='')continue
    const op=simOpsMap[name]
    if(op&&(!op.currentRoom||op.isResting()))returning.add(name)
   }
  }
  let positions:Map<string,[string,number]>|undefined
  for(const room in step.plan){
   if(!isDormRoom(room))continue
   const row=step.plan[room]!
   for(let i=0;i<row.length;i++){
    const name=row[i]!,op=simOpsMap[name]
    // Only incoming fillers and prior temporary residents can change admission.
    if(!op||!op.temporaryDormFill&&(op.isHigh()||isDormRoom(op.currentRoom)))continue
    positions??=new Map()
    if(!positions.has(name))positions.set(name,[op.currentRoom,op.currentIndex])
   }
  }
  const returnTransitions=returnPlan===step.plan&&directTransitions?directTransitions:mowerArrangementGroupTransitions(simulation,returnPlan)
  for(const group in returnTransitions)if(!returnTransitions[group]&&simulation.groupIsResting(group))returningGroups.add(group)
  initialCorrection=false
  // Initial correction can use a narrower return plan than the actual step.
  const stepTransitions=returnPlan===step.plan?returnTransitions:directTransitions??mowerArrangementGroupTransitions(simulation,step.plan)
  projectPlanInPlace(simulation,step.plan,stepTransitions,!!journal&&pass===0&&simulation===prevSim,changedRooms)
  if(positions)recordStepDormAdmissions(simulation,step,positions)
  for(const room in step.plan){
   const names=step.plan[room]!,fillRow=step.dormFillPlan[room]
   for(let index=0;index<names.length;index++){
    const name=names[index]!,key=alphaPosition(room,index)
    if(name==='Free'){unresolved.add(key);if(fillRow?.[index]==='Free')ordinaryUnknown.add(key);else ordinaryUnknown.delete(key)}
    else if(name!=='Current'){unresolved.delete(key);ordinaryUnknown.delete(key)}
   }
  }
  if(pass>0){
   const key=buildCycleSeenKey(conditions,explicitSlots,unresolved,simulation,simple?data:undefined)
   if(seen!.has(key))throw new MowerShiftPreviewError('完整换班预演出现循环，保留原任务，暂不执行换人')
   seen!.add(key)
  }
  const previousLocalTaskCount=pending.length
  const localQueue=previewRestingQueue(pending)
  const rest=mowerResting(simulation,localQueue,restingOpts)
  // Native collects the appended suffix by its original length. Metadata may
  // remove an older task in the same pass; retain that exact classification boundary.
  let restRequests:string[]|undefined
  const lTasks=localQueue.tasks
  for(let i=previousLocalTaskCount;i<lTasks.length;i++){
   const candidate=lTasks[i]!
   if(candidate.type===T.SHIFT_OFF&&candidate.ordinaryCoordination&&candidate.coordinationRequestNames.length){
    restRequests??=[]
    const cNames=candidate.coordinationRequestNames
    for(let j=0;j<cNames.length;j++)restRequests.push(cNames[j]!)
   }
  }
  const reorder=mowerTryReorder(simulation,rest)
  if(reorder)mergeMowerPlanOverlay(rest,reorder,simulation)
  let next=stripMowerCurrent(rest),fill:MowerTaskPlan={}
  if(!hasOwnKeys(next)){
   // Only the real pending tasks are visible to correction. The transient
   // step is never a member of that queue, so there is no identity to exclude.
   next=mowerCorrectionPlan(simulation,false,explicitSlots,pending)
   if(hasOwnKeys(next)){
    const cPos=simulation._getValidPosIndex(),cByRoom=cPos.byRoom,cEpoch=cPos.epoch
    for(const room in next){
     const names=next[room]!,bucket=cByRoom[room],first=bucket!==undefined&&bucket.epoch===cEpoch?bucket.first:undefined
     for(let index=0;index<names.length;index++){
      const curOp=first?.[index]
      if(curOp!==undefined&&curOp.name===names[index])names[index]='Current'
     }
    }
    next=stripMowerCurrent(next)
   }
  }
  if(!hasOwnKeys(next)){
   fill=mowerAlphaFillPlan(simulation,pending)
   if(hasOwnKeys(fill))next=clonePlan(fill)
  }
  if(hasOwnKeys(next)){
   if(unresolved.size>0){
    for(const room in next){
     const names=next[room]!
     for(let index=0;index<names.length;index++){
      if(names[index]==='Free'&&unresolved.has(alphaPosition(room,index)))names[index]='Current'
     }
    }
    next=stripMowerCurrent(next)
   }
   if(pending.length>0&&hasOwnKeys(next)){
    if(simple)stripAllCurrentInPlace(next)
    else suppressMowerRetainedArrangements(simulation,next,pending,dependencyProofs)
   }
  }
  if(hasOwnKeys(next)){
   if(pass===0){seen=new Set<string>();seen.add(buildCycleSeenKey(conditions,explicitSlots,unresolved,simulation,simple?data:undefined))}
   step=newShiftPreviewStep(T.SHIFT_OFF,next,explicitSlots,fill)
   if(restRequests&&restRequests.length){
    step.ordinaryCoordination=true
    const uniq:string[]=[]
    for(let i=0;i<restRequests.length;i++){const n=restRequests[i]!;if(!uniq.includes(n))uniq.push(n);ordinaryRequests.add(n)}
    step.coordinationRequestNames=uniq
   }
   continue
  }
  const final:MowerTaskPlan={},simPlan=simulation.plan,hasUnresolved=unresolved.size>0
  const dPos=data._getValidPosIndex(),dByRoom=dPos.byRoom,dEpoch=dPos.epoch
  const sPos=simulation._getValidPosIndex(),sByRoom=sPos.byRoom,sEpoch=sPos.epoch
  const dOps=data.operators,sOps=simulation.operators
  for(const room in simPlan){
   if(changedRooms&&!changedRooms.has(room))continue
   const names=simPlan[room]!,len=names.length
   const dBucket=dByRoom[room],dFirst=dBucket!==undefined&&dBucket.epoch===dEpoch?dBucket.first:undefined
   const sBucket=sByRoom[room],sFirst=sBucket!==undefined&&sBucket.epoch===sEpoch?sBucket.first:undefined
   for(let index=0;index<len;index++){
    const dOp=dFirst?.[index],old=dOp!==undefined&&dOps[dOp.name]===dOp?dOp.name:(dOp!==undefined?data.currentOperator(room,index)?.name??'':'')
    const sOp=sFirst?.[index],name=sOp!==undefined&&sOps[sOp.name]===sOp?sOp.name:(sOp!==undefined?simulation.currentOperator(room,index)?.name??'':'')
    if(old!==name||(hasUnresolved&&unresolved.has(alphaPosition(room,index)))){
     (final[room]??=new Array<string>(len).fill('Current'))[index]=name||'Free'
    }
   }
  }
  if(cancelledShiftLeavesOnlyDormFill(data,simulation,task,intent,conditions,coalesced,final))throw new MowerShiftPreviewError('原下班意图被完全取消，仅剩普通填床换位，保留原任务，暂不执行换人')
  const transitions:Record<string,boolean>={},simGS=simulation.groupShiftState
  for(const group in simGS){const resting=simGS[group]!;if(data.groupIsResting(group)!==resting)transitions[group]=resting}
  task.groupShiftTransitions=transitions
  const coordOut:string[]=[]
  if(ordinaryRequests.size){
   for(const name of ordinaryRequests)if(!dOps[name]?.isResting()&&sOps[name]?.isResting())coordOut.push(name)
  }
  task.coordinationRequestNames=coordOut;task.ordinaryCoordination=coordOut.length>0
  task.backupExplicitSlots=explicitSlots
  task.backupShiftIntent=intent;task.backupShiftConditions=conditions.slice();task.backupGroup=simulation.backupGroup;task.plan=final
  inheritMowerBackupRefreshRules(task,coalesced)
  const dormFill:MowerTaskPlan={},hasOrdUnknown=ordinaryUnknown.size>0
  for(const room in final){
   if(!isDormRoom(room))continue
   const names=final[room]!,len=names.length,row=new Array<string>(len)
   for(let index=0;index<len;index++){
    const name=names[index]!
    row[index]=sOps[name]?.temporaryDormFill||(hasOrdUnknown&&ordinaryUnknown.has(alphaPosition(room,index)))?name:'Current'
   }
   dormFill[room]=row
  }
  task.dormFillPlan=dormFill
  if(coalesced.length){
   const kept:MowerTask[]=[]
   for(let i=0;i<queue.tasks.length;i++){const t=queue.tasks[i]!;if(!coalesced.includes(t))kept.push(t)}
   queue.tasks=kept
  }
  for(const room in final){
   if(!isDormRoom(room))continue
   const names=final[room]!
   for(let i=0;i<names.length;i++){
    const name=names[i]!,op=dOps[name]
    if(!op)continue
    const fallback=sOps[name]!.dormMoodFallback
    if(journal)journal.writeFallback(op,fallback)
    else op.dormMoodFallback=fallback
   }
  }
  return
 }
 throw new MowerShiftPreviewError('完整换班预演未收敛，保留原任务，暂不执行换人')
}

function addPlanFootprint(plan:MowerTaskPlan,names:Set<string>,slots:Set<string>):void {
 for(const r in plan){
  const row=plan[r]!
  for(let i=0;i<row.length;i++){
   const n=row[i]!
   if(n!=='Current'&&n!==''){
    slots.add(alphaPosition(r,i))
    if(n!=='Free')names.add(n)
   }
  }
 }
}
function planOverlapsFootprint(plan:MowerTaskPlan,names:Set<string>,slots:Set<string>):boolean {
 for(const r in plan){
  const row=plan[r]!
  for(let i=0;i<row.length;i++){
   const n=row[i]!
   if(n!=='Current'&&n!==''){
    if((n!=='Free'&&names.has(n))||slots.has(alphaPosition(r,i)))return true
   }
  }
 }
 return false
}
/** New backup intent supersedes overlapping due tasks, including transitive overlap. */
export function coalesceMowerBackupTransition(data:MowerSchedulingData,transition:MowerTaskPlan,tasks:MowerTask[]):{plan:MowerTaskPlan;consumed:MowerTask[]}{
 const deadline=data.nowMicros+ONE_MIN_MICROS
 let remaining:MowerTask[]|undefined
 for(let i=0;i<tasks.length;i++){
  const t=tasks[i]!
  if(t.backupGroupRequest||t.retainsExecution||t.arrangementStarted||t.exhaustSupport||t.urgentRecoveryRequestNames.length||t.strictMoodLimit||t.dormRecoveryRestore.length||!isBackupCoalesceType(t.type)||!hasOwnKeys(t.plan))continue
  const due=t.arrangementRetryDueMicros!==undefined&&t.arrangementRetryDueMicros<t.timeMicros?t.arrangementRetryDueMicros:t.timeMicros
  if(due<=deadline)(remaining??=[]).push(t)
 }
 if(!remaining||!hasOwnKeys(transition))return {plan:transition,consumed:[]}
 const affectedNames=new Set<string>(),affectedSlots=new Set<string>()
 addPlanFootprint(transition,affectedNames,affectedSlots)
 const consumed:MowerTask[]=[]
 let remLen=remaining.length
 while(remLen>0){
  let matched=false,writeIdx=0
  for(let i=0;i<remLen;i++){
   const t=remaining[i]!
   if(planOverlapsFootprint(t.plan,affectedNames,affectedSlots)){
    matched=true
    consumed.push(t)
    addPlanFootprint(t.plan,affectedNames,affectedSlots)
   }else{
    remaining[writeIdx++]=t
   }
  }
  remLen=writeIdx
  if(!matched)break
 }
 if(!consumed.length)return {plan:transition,consumed}
 if(consumed.length>1)consumed.sort((a,b)=>a.timeMicros-b.timeMicros)
 const plan:MowerTaskPlan={}
 for(let i=0;i<consumed.length;i++){
  const task=consumed[i]!,intent=clonePlan(task.plan)
  filterExhaustedOrdinaryIntent(data,data,task,intent,{...task.groupShiftTransitions})
  mergeMowerShiftTransition(plan,intent,data)
 }
 mergeMowerShiftTransition(plan,transition,data)
 return {plan:stripMowerCurrent(plan),consumed}
}
