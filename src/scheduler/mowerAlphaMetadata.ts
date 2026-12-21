import {planMowerPreferredReplacementRestore,mowerReplacementDependencyNames,mowerReplacementReservations} from './mowerReplacementCoordination'
import {mowerRestingBindingGroups,normalizeMowerSharedArrangement} from './mowerSharedGroups'
import {mowerHeldRestGroups} from './mowerBackupGroupTasks'
import {mowerGroupRecoveryDeadline,mowerRecoveryMoodComplete,mowerObservedRecoveryDeadline} from './mowerGroupRecovery'
import {admitMowerDerivedTasks,type MowerDependencyReturnAdmission} from './mowerTaskDerivation'
// Mower b2d9ac8 scheduler_task.plan_metadata; recovery gap updated to ab0a4e5 (MIT, Copyright 2021 Nano).
import {hasObservedFullMood,hasRestingMood} from './mowerOperatorState'
import {projectMowerArrangements} from './mowerObservations'
import {alphaPosition,alphaRebalanceClosingDorms} from './mowerAlphaDorm'
import {generateMowerDormTasks,mergeMowerAlphaReleases,mowerArrangementResources,mowerAfterPendingArrangements,type MowerDormBatch,type MowerReturnTargets} from './mowerDormTasks'
import {MowerTask,MOWER_TASK_TYPES as T,toMowerMicros,type MowerTaskQueue,type MowerTaskPlan} from './mowerTaskQueue'
import type {MowerSchedulingData,MowerDormState} from './mowerSchedulingData'

function hasOwnKeys(obj:Record<string,unknown>|undefined):boolean {
 if(!obj)return false
 for(const _ in obj)return true
 return false
}

export function planMowerAlphaMetadata(actual:MowerSchedulingData,queue:MowerTaskQueue,limited:MowerTask[],dependencyReturn?:MowerDependencyReturnAdmission):void {
 // Partial execution keeps its confirmed destinations and the untouched ordinary
 // queue. Personal upper-limit departures still follow actual bed observations.
 const tasks=queue.tasks
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  if(!task.executionFailure&&(task.backupShiftActive||hasOwnKeys(task.groupShiftExpected))){
   queue.tasks=tasks.filter(t=>!t.strictMoodLimit)
   if(limited.length)queue.tasks.push(...limited)
   return
  }
 }
 for(let i=0;i<actual.groupMoodGapExclusions.length;i++){const group=actual.groupMoodGapExclusions[i]!;delete actual.groupRecoveryFullMembers[group];delete actual.groupRecoveryReturnMicros[group]}
 actual.refreshIdleDormSearch()
 const names=new Set<string>(),slots=new Set<string>(),groups=new Set<string>()
 const existing:MowerReturnTargets={},hasActiveCondition=actual.planConditions.some(Boolean)
 const previousReturns=new Map<string,[number,number]>()
 const actualOps=actual.operators
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  if(task.productShiftLocked){
   for(const n of task.productLockNames){names.add(n);const g=actualOps[n]?.group;if(g)groups.add(g)}
   for(const s of task.productLockSlots)slots.add(s)
  }
  if(task.type===T.SHIFT_ON){
   const plan=task.plan
   if(hasActiveCondition){
    for(const room in plan){
     const row=plan[room]!
     for(let index=0;index<row.length;index++){
      const name=row[index]!
      if(name!==''&&name!=='Current'&&name!=='Free')existing[name]=[room,index]
     }
    }
   }
   if(!task.productShiftLocked){
    for(const room in plan){
     if(room.startsWith('dorm'))continue
     const row=plan[room]!
     for(let index=0;index<row.length;index++){
      const name=row[index]!
      const op=actualOps[name]
      if(op&&(!op.currentRoom||op.isResting()))previousReturns.set(name,[task.timeMicros,task.recoveryPositionVersions[name]??op.dormPositionVersion])
     }
    }
   }
  }
 }
 queue.removeDerived(true)
 const remaining=queue.tasks
 let hasCheckableFillDorm=false
 for(let i=0;i<remaining.length;i++){
  const t=remaining[i]!
  if(t.type===T.FILL_DORM&&!t.productShiftLocked&&!t.dormRecoveryRestore.length){hasCheckableFillDorm=true;break}
 }
 if(hasCheckableFillDorm){
  const reserved=new Set<string>()
  for(let i=0;i<remaining.length;i++){
   const t=remaining[i]!
   if(t.type===T.FILL_DORM)continue
   for(const s of mowerArrangementResources(t.plan).slots)if(s.startsWith('dorm'))reserved.add(s)
  }
  const vacancies=new Set<string>()
  for(let i=0;i<actual.dorms.length;i++){
   const b=actual.dorms[i]!
   if(b.name)continue
   const pos=alphaPosition(b.position[0],b.position[1])
   if(!reserved.has(pos)&&actual.effectiveFreeSlot(b)&&!actual.currentOperator(b.position[0],b.position[1]))vacancies.add(pos)
  }
  queue.tasks=remaining.filter(t=>{
   if(t.type!==T.FILL_DORM||t.productShiftLocked||t.dormRecoveryRestore.length)return true
   const resources=mowerArrangementResources(hasOwnKeys(t.dormFillPlan)?t.dormFillPlan:t.plan)
   if(resources.slots.size===0)return false
   for(const s of resources.slots)if(!vacancies.has(s))return false
   return true
  })
 }
 const afterTasks=queue.tasks,pending:MowerTask[]=[]
 for(let i=0;i<afterTasks.length;i++){
  const t=afterTasks[i]!
  if((t.type===T.SELF_CORRECTION||t.type===T.RE_ORDER)&&!t.executionFailure&&!t.productShiftLocked&&hasOwnKeys(t.plan))pending.push(t)
 }
 if(pending.length>1)pending.sort((a,b)=>a.timeMicros-b.timeMicros)
 const data=projectMowerArrangements(actual,pending.length?pending.map(t=>t.plan):[]),now=data.nowMicros
 const held=mowerHeldRestGroups(data)
 const previousReturnTime=(name:string)=>{const previous=previousReturns.get(name);return previous&&previous[1]===data.operators[name]?.dormPositionVersion?previous[0]:undefined}
 const normalReturnTime=(beds:MowerDormState[]):number|undefined=>{
  let minKnown=Infinity
  for(let i=0;i<beds.length;i++){const t=beds[i]!.timeMicros;if(t!==undefined&&t<minKnown)minKnown=t}
  if(minKnown!==Infinity)return minKnown
  let minPrev=Infinity
  for(let i=0;i<beds.length;i++){const due=previousReturnTime(beds[i]!.name);if(due!==undefined&&due<minPrev)minPrev=due}
  // generateMowerDormTasks applies the ordinary eight-minute lead once.
  return minPrev!==Infinity?minPrev+toMowerMicros(8/60):undefined
 }

 const waitingForActualGroup=(name:string)=>{const op=actualOps[name];return !!op?.independentRest&&mowerRestingBindingGroups(actual,op).length>0}
 const grouped=new Map<string,MowerDormState[]>(),free:MowerDormState[]=[]
 const hasSlots=slots.size>0,hasNames=names.size>0,hasGroups=groups.size>0
 const dorms=data.dorms,groupDorms=data.groupDorms,hasGroupDorms=groupDorms.length>0,dataOps=data.operators
 const visitDorm=(bed:MowerDormState,isGroupDorm:boolean,isRegularDorm:boolean)=>{
  const op=dataOps[bed.name]
  if(!op||(!isGroupDorm&&!data.effectiveFreeSlot(bed))||(hasNames&&names.has(op.name))||(hasGroups&&groups.has(op.group))||(hasSlots&&slots.has(alphaPosition(bed.position[0],bed.position[1]))))return
  if(!waitingForActualGroup(op.name)&&(!op.multiGroup||op.independentRest)&&(!op.group||data.isGroupShiftAnchor(op)||op.isHigh()&&!op.workaholic&&!op.room.startsWith('dorm')&&data.groupRecoveryFullMembers[op.group]?.includes(op.name))){
   let list=grouped.get(op.group)
   if(!list){list=[];grouped.set(op.group,list)}
   list.push(bed)
  }
  if(isRegularDorm&&!op.restMoodLimit&&!data.skipIdleDormRelease(op.name))free.push(bed)
 }
 for(let i=0;i<dorms.length;i++){
  const bed=dorms[i]!
  visitDorm(bed,hasGroupDorms&&groupDorms.includes(bed),true)
 }
 if(hasGroupDorms){
  for(let i=0;i<groupDorms.length;i++){
   const bed=groupDorms[i]!
   visitDorm(bed,true,dorms.includes(bed))
  }
 }
 const batches=new Map<number,MowerDormBatch>(),releases=new Map<number,MowerDormBatch>()
 const add=(time:number,beds:MowerDormState[],full:boolean)=>{const previous=batches.get(time);if(previous){for(let i=0;i<beds.length;i++)previous.dorms.push(beds[i]!);previous.restInFull=!!(previous.restInFull||full)}else batches.set(time,{timeMicros:time,dorms:beds.slice(),restInFull:full})}
 for(const [group,beds] of grouped){
  if(held.has(group))continue
  const priority:MowerDormState[]=[],ordinary:MowerDormState[]=[],fallback:MowerDormState[]=[]
  for(let i=0;i<beds.length;i++){
   const b=beds[i]!,op=dataOps[b.name]!
   if((op.multiGroup&&!op.independentRest)||!op.isHigh())continue
   if(op.restingPriority==='high')priority.push(b)
   if(op.restingPriority!=='standby')ordinary.push(b)
   if(!(group&&data.canStandby(op)))fallback.push(b)
  }
  const high=priority.length?priority:ordinary.length?ordinary:fallback
  if(group){
   const recovery=mowerGroupRecoveryDeadline(data,group)
   let maxPrev=-Infinity
   for(let i=0;i<recovery.requiredNames.length;i++){
    const name=recovery.requiredNames[i]!,op=dataOps[name]!,due=previousReturnTime(name)
    if(!mowerRecoveryMoodComplete(data,op)&&mowerObservedRecoveryDeadline(data,op)===undefined&&due!==undefined&&due>maxPrev)maxPrev=due
   }
   if(maxPrev!==-Infinity)recovery.timeMicros=recovery.timeMicros===undefined?maxPrev:Math.max(maxPrev,recovery.timeMicros)
   if(data.groupRecoveryFullMembers[group]&&data.groupIsResting(group)&&actual.groupIsResting(group)){actual.groupRecoveryFullMembers[group]=data.groupRecoveryFullMembers[group]!.slice();if(data.groupRecoveryReturnMicros[group]!==undefined)actual.groupRecoveryReturnMicros[group]=data.groupRecoveryReturnMicros[group]!}
   if(recovery.timeMicros!==undefined){
    add(recovery.timeMicros,high.length?high:beds.filter(b=>dataOps[b.name]!.isHigh()),true)
    continue
   }
   const ordinaryDue=normalReturnTime(high)
   if(ordinaryDue!==undefined)add(ordinaryDue,high,false)
  }
  if(high.length&&!group)for(let i=0;i<high.length;i++){const b=high[i]!,full=dataOps[b.name]!.restInFull,due=full?b.timeMicros??previousReturnTime(b.name):normalReturnTime([b]);if(due!==undefined)add(due,[b],full)}
 }
 if(data.freeRoom)for(let i=0;i<free.length;i++){const b=free[i]!,op=dataOps[b.name]!,observed=hasObservedFullMood(op);if(b.timeMicros===undefined&&!observed)continue;const time=observed?now:b.timeMicros!,previous=releases.get(time);if(previous)previous.dorms.push(b);else releases.set(time,{timeMicros:time,dorms:[b],restInFull:null})}
 const allBatches:MowerDormBatch[]=[]
 for(const b of batches.values())allBatches.push(b)
 for(const r of releases.values())allBatches.push(r)
 const generated=admitMowerDerivedTasks(actual,queue.tasks,generateMowerDormTasks(allBatches,data,existing,pending),dependencyReturn)
 if(generated.length)queue.tasks.push(...generated)
 const returning=new Set<string>()
 for(let i=0;i<generated.length;i++){
  const plan=generated[i]!.plan
  for(const room in plan){const row=plan[room]!;for(let j=0;j<row.length;j++)returning.add(row[j]!)}
 }
 const opList=data.operatorList()
 for(let i=0;i<opList.length;i++){
  const op=opList[i]!
  if(!op.isHigh()||op.currentRoom||op.room.startsWith('dorm')||(op.group&&data.canStandby(op))||(op.multiGroup&&(!op.independentRest||mowerRestingBindingGroups(data,op).length))||waitingForActualGroup(op.name))continue
  const recovery=op.group?mowerGroupRecoveryDeadline(data,op.group):undefined
  const strict=!!recovery?.requiredNames.length||recovery?.timeMicros!==undefined
  const recoveredPrimaryGroup=!!op.group&&data.groupRestInFullOnMoodGap&&data.groupIsResting(op.group)&&hasObservedFullMood(op)&&!op.moodIsPrediction
  if(!(recoveredPrimaryGroup||data.restMoodComplete(op.name)||op.independentRest&&hasRestingMood(op,now)&&op.currentMood(now)>=op.upperLimit||strict&&hasObservedFullMood(op)))continue
  if(op.group&&data.groupRecoveryFullMembers[op.group]&&data.groupIsResting(op.group)&&actual.groupIsResting(op.group)){actual.groupRecoveryFullMembers[op.group]=data.groupRecoveryFullMembers[op.group]!.slice();if(data.groupRecoveryReturnMicros[op.group]!==undefined)actual.groupRecoveryReturnMicros[op.group]=data.groupRecoveryReturnMicros[op.group]!}
  if(strict&&recovery!.timeMicros===undefined)continue
  const members=op.group?data.shiftGroupMembers(op.group).filter(name=>!dataOps[name]!.independentRest):[op.name]
  if(held.has(op.group)||groups.has(op.group)||members.some(n=>returning.has(n)||names.has(n)||data.busyRestingNames.has(n)))continue
  if(!strict){
   let allReady=true
   for(let j=0;j<members.length;j++){
    const o=dataOps[members[j]!]!
    if(o.multiGroup||o.room.startsWith('dorm')||o.workaholic||(o.group&&data.canStandby(o)))continue
    if(!(!o.currentRoom&&(data.canStandby(o)||hasRestingMood(o,now)&&o.currentMood(now)>=o.upperLimit))){allReady=false;break}
   }
   if(!allReady)continue
  }
  const plan:MowerTaskPlan={}
  for(let j=0;j<members.length;j++){
   const name=members[j]!,member=dataOps[name]!
   if(member.room&&data.plan[member.room]){const row=plan[member.room]??=Array(data.plan[member.room]!.length).fill('Current');if(row[member.index]==='Current'||row[member.index]===name)row[member.index]=name}
  }
  if(!normalizeMowerSharedArrangement(data,plan))continue
  const participants:string[]=[]
  for(let j=0;j<members.length;j++){
   const name=members[j]!
   for(const room in plan){if(plan[room]!.includes(name)){participants.push(name);break}}
  }
  const recalled=alphaRebalanceClosingDorms(projectMowerArrangements(data,[]),plan,participants),resources=mowerArrangementResources(plan)
  let blocked=false
  for(const n of recalled){if(names.has(n)||data.busyRestingNames.has(n)){blocked=true;break}}
  if(!blocked&&hasSlots)for(const s of resources.slots){if(slots.has(s)){blocked=true;break}}
  if(blocked)continue
  const task=new MowerTask({type:T.SHIFT_ON,plan});task.timeMicros=Math.max(recovery?.timeMicros??now,mowerAfterPendingArrangements(plan,pending))
  const admitted=admitMowerDerivedTasks(actual,queue.tasks,[task],dependencyReturn)
  if(admitted.length)queue.tasks.push(...admitted)
  for(let j=0;j<participants.length;j++)returning.add(participants[j]!)
  for(const n of recalled)returning.add(n)
 }
 // A due coordination intent owns its cover dependency until the physical handoff finishes.
 const coordinationReservations=mowerReplacementReservations(actual,queue.tasks)
 const protectedNames=new Set<string>(names),protectedSlots=new Set<string>(slots)
 for(const n of coordinationReservations.reservedNames)protectedNames.add(n)
 for(const s of coordinationReservations.reservedSlots)protectedSlots.add(s)
 const currentTasks=queue.tasks
 for(let i=0;i<currentTasks.length;i++){
  const task=currentTasks[i]!
  if(task.timeMicros>now||task.type===T.SHIFT_ON||task.type===T.RELEASE_DORM)continue
  if(hasOwnKeys(task.plan)){
   const resources=mowerArrangementResources(task.plan)
   for(const name of resources.names)protectedNames.add(name)
   for(const slot of resources.slots)protectedSlots.add(slot)
  }
  if(task.type===T.EXHAUST_OFF){
   const deps=mowerReplacementDependencyNames(data,task.metadata.split(','))
   for(const name of deps)protectedNames.add(name)
  }
 }
 const restore=planMowerPreferredReplacementRestore(actual,protectedNames,protectedSlots)
 if(hasOwnKeys(restore)){const task=new MowerTask({type:T.SELF_CORRECTION,plan:restore});task.timeMicros=now;task.exhaustSupport=true;task.preferredReplacementRestore=true;queue.tasks.push(task)}
 if(limited.length){const admitted=admitMowerDerivedTasks(actual,queue.tasks,limited,dependencyReturn);if(admitted.length)queue.tasks.push(...admitted)}
 const allCurrent=queue.tasks,retained:MowerTask[]=[],active:MowerTask[]=[]
 for(let i=0;i<allCurrent.length;i++){const task=allCurrent[i]!;if(task.retainsExecution)retained.push(task);else active.push(task)}
 mergeMowerAlphaReleases(active,data.mergeIntervalMinutes,{adjustForRunOrders:actual.adjustForRunOrders})
 queue.tasks=retained.length?[...active,...retained]:active
 const finalTasks=queue.tasks
 for(let i=0;i<finalTasks.length;i++){
  const task=finalTasks[i]!
  if(task.type!==T.SHIFT_ON||task.retainsExecution||task.productShiftLocked)continue
  const versions:Record<string,number>={},plan=task.plan
  for(const room in plan){
   const row=plan[room]!
   for(let j=0;j<row.length;j++){const name=row[j]!,op=dataOps[name];if(op)versions[name]=op.dormPositionVersion}
  }
  task.recoveryPositionVersions=versions
 }
}
