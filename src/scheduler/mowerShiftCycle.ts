import {mowerExhaustTaskSignatures,invalidateMowerExhaustTasks,type MowerExhaustRoomContext} from './mowerExhaustReservations'
import type {BackupSelection} from './backupGroups'
import {suppressMowerRetainedArrangements} from './mowerRetainedRecovery'
import {completeMowerBackupDepartureRecovery} from './mowerBackupDepartureRecovery'
import {mowerExhaustGroups} from './mowerExhaustPolicy'
import {planMowerDormIsolation} from './mowerDormIsolation'
import {inheritMowerBackupRefreshRules} from './mowerBackupRefresh'
import {normalizeMowerSharedArrangement,mowerArrangementGroupTransitions,commitMowerGroupShifts} from './mowerSharedGroups'
// Complete in-memory arrangement replay, Mower alpha b2d9ac8 (MIT).
import type {MowerSchedulingData} from './mowerSchedulingData'
import type {MowerBackupGroupTask} from '../domain/mowerBackupGroupTasks'
import {MowerShiftPreviewError} from './mowerNativeErrors'
import {simplifyMowerAlphaDormFill} from './mowerAlphaTaskProtection'
import {mowerAlphaFillPlan,mowerDormTaskReservations} from './mowerAlphaCandidates'
export {mowerAlphaFillPlan} from './mowerAlphaCandidates'
import {projectMowerArrangements} from './mowerObservations'
import {mowerResting,mowerTryReorder,type MowerRestingOptions} from './mowerOrdinaryPlanning'
import {mowerCorrectionPlan} from './mowerCorrection'
import {alphaPosition,alphaPrioritizeRecovery,alphaRestingTier} from './mowerAlphaDorm'
import {MowerTask,MowerTaskQueue,MOWER_TASK_TYPES as T,toMowerMicros,type MowerTaskPlan} from './mowerTaskQueue'

const hasOwnKeys=(obj:Record<string,unknown>|undefined):boolean=>{if(!obj)return false;for(const _ in obj)return true;return false}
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
 swap(data:MowerSchedulingData,conditions:boolean[],groupId?:string):MowerSchedulingData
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
const assigned=(plan:MowerTaskPlan)=>{
 const out=new Set<string>()
 for(const room in plan){
  if(room.startsWith('dorm'))continue
  const names=plan[room]!
  for(let i=0;i<names.length;i++){
   const n=names[i]!
   if(n!=='Current'&&n!=='Free'&&n!=='')out.add(n)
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
 if(task.backupGroupRequest!==undefined)copy.backupGroupRequest={...task.backupGroupRequest}
 if(task.waitingForcedRest!==undefined)copy.waitingForcedRest=task.waitingForcedRest.slice()
 if(task.backupRefreshRules!==undefined){
  const rules:typeof task.backupRefreshRules={}
  for(const k in task.backupRefreshRules){const r=task.backupRefreshRules[k]!;rules[k]={drained:r.drained,trading:[r.trading[0],r.trading[1].slice()]}}
  copy.backupRefreshRules=rules
 }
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
 if(!data.alpha||![T.SHIFT_OFF,T.EXHAUST_OFF].includes(task.type)||!same(data.planConditions,conditions)||coalesced.some(t=>t.type!==T.FILL_DORM)||Object.values(final).some(row=>row.includes('Free')||row.includes('')))return false
 const projected=projectMowerArrangements(data,[intent])
 const targets=Object.values(data.operators).filter(op=>{
  const next=projected.operators[op.name]
  return op.isHigh()&&!op.room.startsWith('dorm')&&!!op.currentRoom&&!op.isResting()&&!!next&&(!next.currentRoom||next.isResting())
 })
 if(!targets.length||targets.some(op=>{const next=simulation.operators[op.name];return !next||next.currentRoom!==op.currentRoom||next.currentIndex!==op.currentIndex}))return false
 const names=new Set([...Object.keys(data.operators),...Object.keys(simulation.operators)])
 const changes=[...names].filter(name=>{const old=data.operators[name],next=simulation.operators[name];return (old?.currentRoom??'')!==(next?.currentRoom??'')||(old?.currentIndex??-1)!==(next?.currentIndex??-1)})
 return changes.length>0&&changes.every(name=>{
  const old=data.operators[name],next=simulation.operators[name]
  return !!old&&!!next&&!old.isHigh()&&!next.isHigh()&&old.isResting()&&next.isResting()&&next.temporaryDormFill
 })
}

/** Backup rules can invalidate only part of a previously batched ordinary departure. */
function filterExhaustedOrdinaryIntent(data:MowerSchedulingData,rules:MowerSchedulingData,task:MowerTask,intent:MowerTaskPlan,transitions:Record<string,boolean>,explicitSlots:ReadonlySet<string>=task.backupExplicitSlots):boolean{
 if(!task.ordinaryCoordination||task.backupShiftActive||task.productShiftLocked)return false
 const exhausted=mowerExhaustGroups(rules),blocked=new Set<string>(),blockedGroups=new Set<string>()
 for(const name of task.coordinationRequestNames){
  const op=rules.operators[name]
  if(!op||op.multiGroup&&!op.independentRest||!op.exhaustRequire&&!exhausted.has(op.group))continue
  const members=op.group?data.shiftGroupMembers(op.group):[name]
  if(members.some(member=>{const original=data.operators[member];return !!original&&explicitSlots.has(alphaPosition(original.currentRoom,original.currentIndex))||Object.entries(intent).some(([room,row])=>row.some((assigned,index)=>assigned===member&&explicitSlots.has(alphaPosition(room,index))))}))continue
  if(op.group)blockedGroups.add(op.group)
  members.forEach(member=>blocked.add(member))
 }
 let changed=false
 const removedCovers=new Set<string>()
 for(const name of blocked){
  const op=data.operators[name]
  if(!op||!op.currentRoom||op.isResting()&&!op.room.startsWith('dorm')||op.multiGroup&&op.groupBindings.some(binding=>binding.group&&!blockedGroups.has(binding.group)&&rules.groupIsResting(binding.group)))continue
  for(const [room,row] of Object.entries(intent))if(room.startsWith('dorm'))row.forEach((resident,index)=>{if(resident===name){row[index]='Current';changed=true}})
  const row=intent[op.currentRoom]
  if(row&&row[op.currentIndex]!==undefined&&row[op.currentIndex]!=='Current'&&row[op.currentIndex]!==name){removedCovers.add(row[op.currentIndex]!);row[op.currentIndex]='Current';changed=true}
  if(op.group)delete transitions[op.group]
 }
 const retainedAssignments=new Set(Object.values(intent).flat())
 for(const [room,row] of Object.entries(intent))if(room.startsWith('dorm'))row.forEach((name,index)=>{
  const current=data.currentOperator(room,index)
  if(name==='Free'&&!explicitSlots.has(alphaPosition(room,index))&&current&&removedCovers.has(current.name)&&!retainedAssignments.has(current.name))row[index]='Current'
 })
 return changed
}

function cancelIncidentalGroupReturns(data:MowerSchedulingData,intent:MowerTaskPlan,explicitSlots:ReadonlySet<string>):void {
 const explicit:MowerTaskPlan={}
 for(const [room,row] of Object.entries(intent))explicit[room]=row.map((name,index)=>explicitSlots.has(alphaPosition(room,index))?name:'Current')
 const departing=new Set(Object.entries(mowerArrangementGroupTransitions(data,explicit)).filter(([,resting])=>resting).map(([group])=>group))
 if(!departing.size)return
 for(const [room,row] of Object.entries(intent))row.forEach((name,index)=>{
  const op=data.operators[name]
  if(op&&departing.has(op.group)&&op.room===room&&op.index===index&&!explicitSlots.has(alphaPosition(room,index)))row[index]='Current'
 })
}

/** Retain original shift intent only where the backup keeps the same primary slot owner. */
function retainedMowerBackupTransitions(data:MowerSchedulingData,effective:MowerSchedulingData,intent:MowerTaskPlan):Record<string,boolean> {
 const unchangedIntent=Object.fromEntries(Object.entries(intent).map(([room,row])=>[room,row.map((name,index)=>{
  return data.plan[room]?.[index]===effective.plan[room]?.[index]?name:'Current'
 })]))
 return mowerArrangementGroupTransitions(data,unchangedIntent)
}

/** Reproject ordinary migrations from physical state; retain only explicit tasks triggered in this preview. */
export function prepareMowerShiftBackup(data:MowerSchedulingData,task:MowerTask,model:MowerShiftModel,pendingTasks?:MowerTask[]):void{
 delete task.previewReturnVeto
 data.backupExplicitTasks=model.explicitTasks??data.backupExplicitTasks
 if(!model.count||task.backupShiftActive||task.arrangementStarted||![T.SHIFT_ON,T.SHIFT_OFF,T.EXHAUST_OFF,T.SELF_CORRECTION,T.RE_ORDER].includes(task.type))return
 const intent=clonePlan(task.backupShiftIntent??task.plan),original=[...data.planConditions],entrySlots=new Set(task.backupExplicitSlots)
 let transitions=task.productShiftLocked?{...task.groupShiftTransitions}:mowerArrangementGroupTransitions(data,intent)
 const returning=new Set(Object.entries(transitions).filter(([group,resting])=>!resting&&data.groupIsResting(group)).map(([group])=>group))
 let seed=projectMowerArrangements(data,[intent])
 commitMowerGroupShifts(seed,transitions)
 let selection=selectionFor(model,seed),conditions=selection.conditions;const seen=new Set<string>()
 for(let pass=0;pass<64;pass++){
  const key=JSON.stringify([selection.groupId,conditions,intent]);if(seen.has(key))throw new MowerShiftPreviewError('上下班副表推演出现循环，保留原任务，暂不执行换人');seen.add(key)
  const simulation=model.swap(projectMowerArrangements(seed,[]),conditions,selection.groupId)
  if(filterExhaustedOrdinaryIntent(data,simulation,task,intent,transitions,entrySlots)){seed=projectMowerArrangements(data,[intent]);commitMowerGroupShifts(seed,transitions);selection=selectionFor(model,seed);conditions=selection.conditions;continue}
  const transition=model.transition(data,simulation,original,conditions,seed,pendingTasks),entry:MowerTaskPlan={}
  for(const slot of model.explicitSlots?.(original,conditions)??[]){
   const [room,index]=slot.split('\0'),name=transition[room!]?.[Number(index)]
   if(name===undefined||name==='Current')continue
   ;(entry[room!]??=Array(simulation.plan[room!]!.length).fill('Current'))[Number(index)]=name;entrySlots.add(slot)
  }
  if(Object.keys(entry).length){
   for(const [condition,active] of conditions.entries())if(active&&!original[condition]&&model.conditionObservationNames?.[condition]?.length){
    const specified=model.explicitTasks?.[condition]??{}
    const explicit=Object.fromEntries(Object.entries(specified).map(([room,row])=>[room,row.map((name,index)=>entry[room]?.[index]===name?name:'Current')]))
    if(Object.entries(mowerArrangementGroupTransitions(simulation,explicit)).some(([group,resting])=>resting&&returning.has(group))){
     const proof=task.previewReturnVeto??={conditions:[],names:[]}
     proof.conditions=[...new Set([...proof.conditions,condition])];proof.names=[...new Set([...proof.names,...model.conditionObservationNames[condition]!])]
    }
   }
   mergeMowerShiftTransition(intent,entry,simulation)
   cancelIncidentalGroupReturns(simulation,intent,entrySlots)
   transitions={...(task.productShiftLocked?task.groupShiftTransitions:retainedMowerBackupTransitions(data,simulation,intent)),...mowerArrangementGroupTransitions(simulation,intent)}
   seed=projectMowerArrangements(data,[intent]);commitMowerGroupShifts(seed,transitions)
  }
  const merged=clonePlan(intent)
  mergeMowerShiftTransition(merged,transition,simulation)
  const effective=model.swap(projectMowerArrangements(data,[]),conditions,selection.groupId),reserved=mowerDormTaskReservations(effective,pendingTasks??[])
  const completed=completeMowerBackupDepartureRecovery(effective,merged,entrySlots,reserved.slots,pendingTasks,false,true)
  if(!completed)throw new MowerShiftPreviewError('副表下班干员尚无可用恢复床位，保留原任务')
  for(const [room,row] of Object.entries(completed))if(room.startsWith('dorm'))row.forEach((name,index)=>{
   const op=effective.operators[name]
   if(!op||!entrySlots.has(alphaPosition(op.room,op.index))||!op.replacement.includes(merged[op.room]?.[op.index]??'')||merged[room]?.[index]===name)return
   ;(intent[room]??=Array(effective.plan[room]!.length).fill('Current'))[index]=name;entrySlots.add(alphaPosition(room,index))
  })
  for(const room of Object.keys(merged))delete merged[room]
  Object.assign(merged,completed)
  const projected=projectMowerArrangements(effective,[merged]),nextSelection=selectionFor(model,projected),next=nextSelection.conditions
  if(same(next,conditions)&&nextSelection.groupId===selection.groupId){
   task.backupGroup=selection.groupId
   // A backup workaholic override removes anchors, not the group's scheduled return.
   // Changed slot owners require fresh transitions; effective departures supersede returns.
   task.groupShiftTransitions={...(task.productShiftLocked?transitions:retainedMowerBackupTransitions(data,simulation,intent)),...mowerArrangementGroupTransitions(simulation,merged)}
   task.backupExplicitSlots=entrySlots
   if(same(conditions,original)&&selection.groupId===data.backupGroup&&JSON.stringify(merged)===JSON.stringify(intent)){task.plan=intent;delete task.backupShiftIntent;delete task.backupShiftConditions;return}
   task.backupShiftIntent=intent;task.backupShiftConditions=[...conditions];task.plan=stripMowerCurrent(merged);return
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
 const plan=step.plan,ops=data.operators,fillPlan=step.dormFillPlan
 const isFillType=step.type===T.FILL_DORM||step.type===T.RELEASE_DORM
 const isShiftOffType=step.type===T.SHIFT_OFF||step.type===T.EXHAUST_OFF
 for(const room in plan){
  if(!room.startsWith('dorm'))continue
  const names=plan[room]!,fillRow=fillPlan[room]
  for(let index=0;index<names.length;index++){
   const name=names[index]!
   const op=ops[name],old=previous.get(name)
   if(!op||!old||(name!=='Free'&&name!==op.name))continue
   const ordinary=fillRow?.[index]
   if(isFillType||step.simpleDormFill||ordinary===name||ordinary==='Free'||dormFillPlanHasName(fillPlan,name)){
    if((old[0]!==room||old[1]!==index)&&!old[0].startsWith('dorm')&&!op.isHigh()&&data.dynamicDormPosition(room,index))op.temporaryDormFill=true
   }else if(isShiftOffType)op.temporaryDormFill=false
  }
 }
}
export function recordMowerDormAdmissionSingle(data:MowerSchedulingData,step:MowerTask,targetName:string,oldRoom:string,oldIndex:number):void{
 const plan=step.plan,op=data.operators[targetName]
 if(!op)return
 const fillPlan=step.dormFillPlan
 const isFillType=step.type===T.FILL_DORM||step.type===T.RELEASE_DORM
 const isShiftOffType=step.type===T.SHIFT_OFF||step.type===T.EXHAUST_OFF
 for(const room in plan){
  if(!room.startsWith('dorm'))continue
  const names=plan[room]!
  for(let index=0;index<names.length;index++){
   const name=names[index]!
   if(name!==targetName)continue
   const ordinary=fillPlan[room]?.[index]
   if(isFillType||step.simpleDormFill||ordinary===name||ordinary==='Free'||dormFillPlanHasName(fillPlan,name)){
    if((oldRoom!==room||oldIndex!==index)&&!oldRoom.startsWith('dorm')&&!op.isHigh()&&data.dynamicDormPosition(room,index))op.temporaryDormFill=true
   }else if(isShiftOffType)op.temporaryDormFill=false
  }
 }
}
export function prepareMowerShiftCycle(data:MowerSchedulingData,task:MowerTask,queue:MowerTaskQueue,model:MowerShiftModel,options:MowerRestingOptions={},dependencyProofs:ReadonlyMap<MowerTask,MowerTaskPlan>=new Map()):void{
 delete task.previewReturnVeto
 if(task.backupShiftActive||task.arrangementStarted)return
 if(task.exhaustSupport){prepareMowerShiftBackup(data,task,model,queue.tasks.filter(t=>t!==task));return}
 const probe=new MowerTask({time:data.nowMicros/3_600_000_000,type:T.FILL_DORM});simplifyMowerAlphaDormFill(probe,queue.tasks,data.nowMicros,options.priorityScheduling)
 if(probe.simpleDormFill||task.productShiftLocked||queue.tasks.some(t=>t!==task&&(t.type===T.FIAMMETTA&&t.timeMicros<=data.nowMicros||t.backupShiftActive||t.productShiftLocked))){
  prepareMowerShiftBackup(data,task,model,queue.tasks.filter(t=>t!==task))
  const reserved=mowerDormTaskReservations(data,queue.tasks.filter(t=>t!==task&&t.type!==T.SHIFT_ON))
  task.plan=planMowerDormIsolation(data,task.plan,new Set([...reserved.slots,...task.backupExplicitSlots]),reserved.names);return
 }
 const ordinary=[T.SHIFT_ON,T.SHIFT_OFF,T.EXHAUST_OFF,T.SELF_CORRECTION,T.RE_ORDER,T.FILL_DORM]
 const candidates=queue.tasks.filter(t=>t!==task&&!t.backupGroupRequest&&!t.retainsExecution&&!t.arrangementStarted&&!t.exhaustSupport&&!t.urgentRecoveryRequestNames.length&&ordinary.includes(t.type)&&Object.keys(t.plan).length&&t.timeMicros<=data.nowMicros&&!t.strictMoodLimit&&!t.dormRecoveryRestore.length),coalesced:MowerTask[]=[]
 let intent=clonePlan(task.backupShiftIntent??task.plan),explicitSlots=new Set(task.backupExplicitSlots)
 const explicitPlan=(plan:MowerTaskPlan,slots:ReadonlySet<string>)=>Object.fromEntries(Object.entries(plan).map(([room,row])=>[room,row.map((name,index)=>slots.has(alphaPosition(room,index))?name:'Current')]))
 for(const queued of [...candidates].sort((a,b)=>a.timeMicros-b.timeMicros)){
  if(queued.type!==T.FILL_DORM){
   const combined=clonePlan(intent),explicit=explicitPlan(intent,explicitSlots),combinedSlots=new Set([...explicitSlots,...queued.backupExplicitSlots])
   mergeMowerShiftTransition(combined,queued.backupShiftIntent??queued.plan,data)
   mergeMowerShiftTransition(explicit,explicitPlan(queued.plan,queued.backupExplicitSlots),data)
   mergeMowerShiftTransition(combined,explicit,data)
   if(!normalizeMowerSharedArrangement(data,combined,undefined,combinedSlots))continue
   intent=combined;explicitSlots=combinedSlots
  }
  coalesced.push(queued)
 }
 const pending=queue.tasks.filter(t=>t!==task&&!coalesced.includes(t)),returning=new Set<string>(),unresolved=new Set<string>(),ordinaryUnknown=new Set<string>(),seen=new Set<string>()
 const pendingExhaust=mowerExhaustTaskSignatures(data,pending,model.exhaustRoomContext?.(data))
 let simulation=projectMowerArrangements(data,[]),step=new MowerTask({type:task.type,plan:intent})
 step.groupShiftTransitions=mowerArrangementGroupTransitions(data,intent)
 const returningGroups=new Set<string>()
 let initialCorrection=task.initialStaffing
 const sources=[task,...coalesced],required=new Set<string>()
 for(const source of sources)if(!source.ordinaryCoordination&&[T.SHIFT_OFF,T.EXHAUST_OFF].includes(source.type))for(const [room,row] of Object.entries(source.plan))if(room.startsWith('dorm'))for(const name of row){const op=data.operators[name];if(op&&!op.isResting())required.add(op.group?'group:'+op.group:'operator:'+name)}
 step.coordinationRequestNames=[...new Set(sources.filter(candidate=>candidate.ordinaryCoordination).flatMap(candidate=>candidate.coordinationRequestNames))].filter(name=>{const op=data.operators[name];return !required.has(op?.group?'group:'+op.group:'operator:'+name)})
 step.ordinaryCoordination=step.coordinationRequestNames.length>0
 const ordinaryRequests=new Set(step.coordinationRequestNames)
 step.backupExplicitSlots=new Set(explicitSlots)
 step.dormFillPlan=clonePlan(task.dormFillPlan)
 for(let pass=0;pass<64;pass++){
  const previousDormLayout=dormRebalanceSignature(simulation)
  prepareMowerShiftBackup(simulation,step,model,pending)
  if(pass===0){intent=clonePlan(step.backupShiftIntent??step.plan);task.previewReturnVeto=step.previewReturnVeto}
  const conditions=step.backupShiftConditions??simulation.planConditions
  simulation=model.swap(simulation,conditions,step.backupGroup)
  invalidateMowerExhaustTasks(simulation,pending,pendingExhaust,model.exhaustRoomContext?.(simulation))
  if(!initialCorrection)for(const [group,resting] of Object.entries(step.groupShiftTransitions))if(!resting&&simulation.groupIsResting(group))returningGroups.add(group)
  commitMowerGroupShifts(simulation,step.groupShiftTransitions)
  step.backupExplicitSlots.forEach(slot=>explicitSlots.add(slot))
  const reserved=mowerDormTaskReservations(simulation,pending.filter(t=>t.type!==T.SHIFT_ON||t.retainsExecution||t.backupShiftActive||t.productShiftLocked||t.dormRecoveryRestore.length||hasOwnKeys(t.groupShiftExpected)))
  for(const name of options.reservedNames??[])reserved.names.add(name)
  for(const slot of options.reservedSlots??[])reserved.slots.add(slot)
  let hasNonDormExplicit=false
  if(explicitSlots.size>0){
   for(const slot of explicitSlots){
    if(slot.length>0&&!slot.startsWith('dorm')&&slot.charCodeAt(0)!==0){hasNonDormExplicit=true;break}
   }
  }
  const completed=hasNonDormExplicit?completeMowerBackupDepartureRecovery(simulation,step.plan,explicitSlots,reserved.slots,pending,false,true):clonePlan(step.plan)
  if(!completed)throw new MowerShiftPreviewError('副表下班干员尚无可用恢复床位，保留原任务')
  const reservedBeds=new Set([...reserved.slots,...explicitSlots])
  step.plan=alphaPrioritizeRecovery(simulation,completed,{},reservedBeds,reserved.names,previousDormLayout!==dormRebalanceSignature(simulation))
  step.plan=planMowerDormIsolation(simulation,step.plan,reservedBeds,reserved.names)
  if(!normalizeMowerSharedArrangement(simulation,step.plan,undefined,explicitSlots))throw new MowerShiftPreviewError('绑组共享替班冲突，保留原任务并等待岗位释放')
  suppressMowerRetainedArrangements(simulation,step.plan,pending,dependencyProofs)
  let returnPlan=step.plan
  if(initialCorrection){
   returnPlan=explicitPlan(step.plan,explicitSlots)
   for(const queued of coalesced)if(!queued.initialStaffing)mergeMowerShiftTransition(returnPlan,queued.plan,simulation)
  }
  for(const name of assigned(returnPlan)){const op=simulation.operators[name];if(op&&(!op.currentRoom||op.isResting()))returning.add(name)}
  let positions:Map<string,[string,number]>|undefined
  for(const room in step.plan){
   if(!room.startsWith('dorm'))continue
   const row=step.plan[room]!
   for(let i=0;i<row.length;i++){
    const name=row[i]!,op=simulation.operators[name]
    if(op){if(!positions)positions=new Map();if(!positions.has(name))positions.set(name,[op.currentRoom,op.currentIndex])}
   }
  }
  for(const [group,resting] of Object.entries(mowerArrangementGroupTransitions(simulation,returnPlan)))if(!resting&&simulation.groupIsResting(group))returningGroups.add(group)
  initialCorrection=false
  simulation=projectMowerArrangements(simulation,[step.plan])
  if(positions)recordMowerDormAdmissions(simulation,step,positions)
  for(const room in step.plan){
   const names=step.plan[room]!,fillRow=step.dormFillPlan[room]
   for(let index=0;index<names.length;index++){
    const name=names[index]!,key=alphaPosition(room,index)
    if(name==='Free'){unresolved.add(key);if(fillRow?.[index]==='Free')ordinaryUnknown.add(key);else ordinaryUnknown.delete(key)}
    else if(name!=='Current'){unresolved.delete(key);ordinaryUnknown.delete(key)}
   }
  }
  let key=conditions.join(',')+'\x02'+(explicitSlots.size?[...explicitSlots].sort().join('\x01'):'')+'\x02'+(unresolved.size?[...unresolved].sort().join('\x01'):'')
  const simOps=simulation.operatorList()
  for(let i=0;i<simOps.length;i++){const op=simOps[i]!;key+='\x02'+op.name+'\x01'+op.currentRoom+'\x01'+op.currentIndex}
  if(seen.has(key))throw new MowerShiftPreviewError('完整换班预演出现循环，保留原任务，暂不执行换人');seen.add(key)
  const localQueue=new MowerTaskQueue();localQueue.tasks=pending.map(cloneMowerShiftTask)
  const previousLocalTaskCount=localQueue.tasks.length
  const rest=mowerResting(simulation,localQueue,{...options,returning,returningGroups,isDormReplacement:name=>{const op=simulation.operators[name];return !!op&&op.currentRoom.startsWith('dorm')&&simulation.dormReplacementForSlot(name,op.currentRoom,op.currentIndex)},isMasteryBusy:name=>simulation.busyRestingNames.has(name)})
  // Native collects the appended suffix by its original length. Metadata may
  // remove an older task in the same pass; retain that exact classification boundary.
  const restRequests=localQueue.tasks.slice(previousLocalTaskCount).filter(candidate=>candidate.type===T.SHIFT_OFF&&candidate.ordinaryCoordination).flatMap(candidate=>candidate.coordinationRequestNames)
  const reorder=mowerTryReorder(simulation,rest)
  if(reorder)mergeMowerPlanOverlay(rest,reorder,simulation)
  let next=stripMowerCurrent(rest),fill:MowerTaskPlan={}
  if(!hasOwnKeys(next)){next=mowerCorrectionPlan(simulation,false,explicitSlots,pending,step);for(const room in next){const names=next[room]!;for(let index=0;index<names.length;index++){if(simulation.currentOperator(room,index)?.name===names[index])names[index]='Current'}}next=stripMowerCurrent(next)}
  if(!hasOwnKeys(next)){fill=mowerAlphaFillPlan(simulation,pending);next=clonePlan(fill)}
  if(unresolved.size>0)for(const room in next){const names=next[room]!;for(let index=0;index<names.length;index++){if(names[index]==='Free'&&unresolved.has(alphaPosition(room,index)))names[index]='Current'}}
  next=stripMowerCurrent(next)
  suppressMowerRetainedArrangements(simulation,next,pending,dependencyProofs)
  if(hasOwnKeys(next)){
   step=new MowerTask({type:T.SHIFT_OFF,plan:next})
   step.ordinaryCoordination=restRequests.length>0;step.coordinationRequestNames=[...new Set(restRequests)]
   step.coordinationRequestNames.forEach(name=>ordinaryRequests.add(name));step.backupExplicitSlots=new Set(explicitSlots);step.dormFillPlan=fill;continue
  }
  const final:MowerTaskPlan={}
  for(const [room,names] of Object.entries(simulation.plan))names.forEach((_,index)=>{const old=data.currentOperator(room,index)?.name??'',name=simulation.currentOperator(room,index)?.name??'';if(old!==name||unresolved.has(alphaPosition(room,index)))(final[room]??=Array(names.length).fill('Current'))[index]=name||'Free'})
  if(cancelledShiftLeavesOnlyDormFill(data,simulation,task,intent,conditions,coalesced,final))throw new MowerShiftPreviewError('原下班意图被完全取消，仅剩普通填床换位，保留原任务，暂不执行换人')
  task.groupShiftTransitions=Object.fromEntries(Object.entries(simulation.groupShiftState).filter(([group,resting])=>data.groupIsResting(group)!==resting))
  task.coordinationRequestNames=[...ordinaryRequests].filter(name=>!data.operators[name]?.isResting()&&simulation.operators[name]?.isResting());task.ordinaryCoordination=task.coordinationRequestNames.length>0
  task.backupExplicitSlots=explicitSlots
  task.backupShiftIntent=intent;task.backupShiftConditions=[...conditions];task.backupGroup=simulation.backupGroup;task.plan=final
  inheritMowerBackupRefreshRules(task,coalesced)
  task.dormFillPlan=Object.fromEntries(Object.entries(final).filter(([room])=>room.startsWith('dorm')).map(([room,names])=>[room,names.map((name,index)=>simulation.operators[name]?.temporaryDormFill||ordinaryUnknown.has(alphaPosition(room,index))?name:'Current')]))
  queue.tasks=queue.tasks.filter(t=>!coalesced.includes(t))
  for(const [room,names] of Object.entries(final))if(room.startsWith('dorm'))for(const name of names)if(data.operators[name])data.operators[name]!.dormMoodFallback=simulation.operators[name]!.dormMoodFallback
  return
 }
 throw new MowerShiftPreviewError('完整换班预演未收敛，保留原任务，暂不执行换人')
}

/** New backup intent supersedes overlapping due tasks, including transitive overlap. */
export function coalesceMowerBackupTransition(data:MowerSchedulingData,transition:MowerTaskPlan,tasks:MowerTask[]):{plan:MowerTaskPlan;consumed:MowerTask[]}{
 const footprint=(plan:MowerTaskPlan)=>({names:new Set(Object.values(plan).flat().filter(n=>!['Current','Free',''].includes(n))),slots:new Set(Object.entries(plan).flatMap(([r,names])=>names.flatMap((n,i)=>!['Current',''].includes(n)?[alphaPosition(r,i)]:[])))})
 const affected=footprint(transition),consumed:MowerTask[]=[]
 let remaining=tasks.filter(t=>!t.backupGroupRequest&&!t.retainsExecution&&!t.arrangementStarted&&!t.exhaustSupport&&!t.urgentRecoveryRequestNames.length&&[T.SHIFT_ON,T.SHIFT_OFF,T.SELF_CORRECTION,T.RE_ORDER,T.NOT_SPECIFIC,T.FILL_DORM].includes(t.type)&&Object.keys(t.plan).length&&Math.min(t.timeMicros,t.arrangementRetryDueMicros??t.timeMicros)<=data.nowMicros+toMowerMicros(1/60)&&!t.strictMoodLimit&&!t.dormRecoveryRestore.length)
 while(remaining.length){let matched=false;for(const t of [...remaining]){const f=footprint(t.plan);if(![...f.names].some(n=>affected.names.has(n))&&![...f.slots].some(s=>affected.slots.has(s)))continue;matched=true;consumed.push(t);f.names.forEach(n=>affected.names.add(n));f.slots.forEach(s=>affected.slots.add(s));remaining=remaining.filter(v=>v!==t)}if(!matched)break}
 if(!consumed.length)return {plan:transition,consumed}
 const plan:MowerTaskPlan={}
 for(const task of [...consumed].sort((a,b)=>a.timeMicros-b.timeMicros)){const intent=clonePlan(task.plan);filterExhaustedOrdinaryIntent(data,data,task,intent,{...task.groupShiftTransitions});mergeMowerShiftTransition(plan,intent,data)}
 mergeMowerShiftTransition(plan,transition,data)
 return {plan:stripMowerCurrent(plan),consumed}
}
