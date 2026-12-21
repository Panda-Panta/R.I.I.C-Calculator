import {mowerCoveredRecoveryPending,completeMowerDepartedRecovery} from './mowerBackupDepartureRecovery'
import {mowerDormCandidateMood} from './mowerAlphaCandidates'
import {normalizeMowerSharedArrangement,mowerSameGroupPrimaryReplacement,mowerArrangementGroupTransitions} from './mowerSharedGroups'
import {admitMowerDerivedTasks} from './mowerTaskDerivation'
import {mowerActiveUrgentRecoveryNames} from './mowerUrgentRecovery'
import {mowerGroupRecoveryWorkers,mowerRecoveryMoodComplete} from './mowerGroupRecovery'
// Port of default agent_get_mood correction and prefer_resting_replacements.
// Source: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
import type {MowerOperatorState} from './mowerOperatorState'
import type {MowerSchedulingData} from './mowerSchedulingData'
import type {MowerTaskSchedulingOptions} from './mowerTaskScheduling'
import {alphaCorrectGroupDorms,alphaPosition} from './mowerAlphaDorm'
import {MowerTask,MOWER_TASK_TYPES as T,fromMowerMicros,toMowerMicros,type MowerTaskPlan,type MowerTaskQueue} from './mowerTaskQueue'
const placeholders=new Set(['','Current','Free'])
const requested=(plan:MowerTaskPlan,room:string,index:number)=>plan[room]?.[index]??'Current'
const hasKeys=(obj:Record<string,unknown>)=>{for(const _ in obj)return true;return false}
/** Port of resting_correction.off_duty_full_recovery_members, Mower b1a7c951 (MIT). */
export function mowerOffDutyFullRecoveryMembers(data:MowerSchedulingData):Set<string> {
 const result=new Set<string>()
 if(!data.alpha)return result
 const ops=data.operatorList()
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(!op.isHigh()||!op.restInFull||op.workaholic||op.room.startsWith('dorm')||op.currentRoom&&!op.isResting()||data.restMoodComplete(op.name))continue
  const mood=mowerDormCandidateMood(data,op.name)
  if(mood!==undefined&&mood<op.upperLimit)result.add(op.name)
 }
 return result
}

export function mowerNotValid(data:MowerSchedulingData,op:MowerOperatorState):boolean {
 if(!op.isHigh())return false
 if(data.alpha&&op.isResting()){const mood=mowerDormCandidateMood(data,op.name);if(mood!==undefined&&mood<op.upperLimit)return false}
 if(mowerCoveredRecoveryPending(data,op))return false
 if(op.workaholic)return op.currentRoom!==op.room||op.currentIndex!==op.index
 if(!op.room.startsWith('dorm')&&op.isResting())return op.mood===-1||op.mood===24
 return op.needToRefresh(data.nowMicros,2.5)||op.currentRoom!==op.room||op.currentIndex!==op.index
}
export function mowerIsDormReplacement(data:MowerSchedulingData,name:string):boolean {
 const op=data.operators[name]!;if(!op.currentRoom.startsWith('dorm'))return false
 if(data.alpha)return data.dormReplacementForSlot(name,op.currentRoom,op.currentIndex)
 const residentName=data.plan[op.currentRoom]?.[op.currentIndex],resident=residentName?data.operators[residentName]:undefined
 return !!resident?.group&&resident.nativeName!=='菲亚梅塔'&&resident.replacement.includes(name)
}
export function preferMowerRestingReplacements(data:MowerSchedulingData,plan:MowerTaskPlan):void {
 if(!hasKeys(plan))return
 const ends=new Map<string,number|undefined>()
 const dorms=data.dorms,groupDorms=data.groupDorms
 for(let i=0;i<dorms.length;i++){const b=dorms[i]!;if(b.name)ends.set(b.name,b.timeMicros)}
 for(let i=0;i<groupDorms.length;i++){const b=groupDorms[i]!;if(b.name)ends.set(b.name,b.timeMicros)}
 const resting=new Set<string>(),groups=new Set<string>(),ops=data.operatorList()
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(!op.isHigh()||op.workaholic||op.room.startsWith('dorm')||!op.isResting()&&!mowerCoveredRecoveryPending(data,op))continue
  const end=ends.get(op.name),mood=data.alpha?mowerDormCandidateMood(data,op.name):op.mood,unfinished=end!==undefined?end>data.nowMicros:mood!==undefined&&mood>=0&&mood<op.upperLimit
  if(unfinished){resting.add(op.name);if(op.group&&(!data.alpha||data.isGroupShiftAnchor(op)))groups.add(op.group)}
 }
 for(const group of groups){
  const members=(data.alpha?data.shiftGroupMembers(group):data.group(group)).map(n=>data.operators[n]!).filter(op=>!op.room.startsWith('dorm')&&!op.workaholic)
  const hasWorkingMember=members.some(op=>data.alpha
   ?data.isGroupShiftAnchor(op)&&!!op.currentRoom&&!op.isResting()
   :!op.isResting()&&!(!op.currentRoom&&(data.canStandby(op)||op.timeStampMicros!==undefined&&op.mood>=op.upperLimit)))
  if(hasWorkingMember)data.group(group).forEach(n=>{if(!mowerCoveredRecoveryPending(data,data.operators[n]!))resting.delete(n)})
  else members.forEach(op=>resting.add(op.name))
 }
 const protectedRecovery=data.alpha?mowerActiveUrgentRecoveryNames(data):new Set<string>()
 mowerOffDutyFullRecoveryMembers(data).forEach(name=>protectedRecovery.add(name))
 if(data.alpha){
  const allGroups=new Set<string>()
  for(let i=0;i<ops.length;i++){
   const op=ops[i]!
   if(op.multiGroup){for(let j=0;j<op.groupBindings.length;j++){const g=op.groupBindings[j]!.group;if(g)allGroups.add(g)}}
   else if(op.group)allGroups.add(op.group)
  }
  for(const group of allGroups){
   const workers=mowerGroupRecoveryWorkers(data,group)
   if(workers.some(op=>op.isResting())&&workers.some(op=>op.restInFull&&(op.moodIsPrediction||!mowerRecoveryMoodComplete(data,op)&&!(!op.currentRoom&&data.restMoodComplete(op.name)))))for(const member of data.shiftGroupMembers(group)){
    const op=data.operators[member]!
    if(!op.room.startsWith('dorm')&&!op.workaholic)protectedRecovery.add(member)
   }
  }
 }
 for(const name of [...protectedRecovery]){
  const op=data.operators[name]!
  if(op.group&&data.isGroupShiftAnchor(op))for(const member of data.shiftGroupMembers(op.group))if(!data.operators[member]!.room.startsWith('dorm')&&!data.operators[member]!.workaholic)protectedRecovery.add(member)
 }
 protectedRecovery.forEach(name=>resting.add(name))
 if(!resting.size)return
 const original=structuredClone(plan),reserved=new Set<string>()
 for(const room in plan){
  const row=plan[room]!
  for(let i=0;i<row.length;i++){const n=row[i]!;if(!placeholders.has(n)&&!resting.has(n))reserved.add(n)}
 }
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(!op.currentRoom||op.isResting())continue
  const target=requested(original,op.currentRoom,op.currentIndex)
  if(target==='Current'||target===op.name||resting.has(target)&&data.operators[target]!.replacement.includes(op.name))reserved.add(op.name)
 }
 const recall=new Set<string>()
 for(const room in plan){
  if(room.startsWith('dorm'))continue
  const names=plan[room]!
  let actualRow:string[]|undefined
  for(let index=0;index<names.length;index++){
   const name=names[index]!
   if(!resting.has(name))continue
   const op=data.operators[name]!;if(room!==op.room||index!==op.index)continue
   actualRow??=data.currentRoom(room,true)!
   const actual=actualRow[index]
   if(actual===name||actual&&op.replacement.includes(actual)&&!data.excludedCandidates.has(actual)){names[index]='Current';continue}
   const candidate=data.replacementCandidates(op).find(n=>{
    const cover=data.operators[n];if(!cover||cover.isHigh()&&(!data.alpha||!mowerSameGroupPrimaryReplacement(data,op,n))||reserved.has(n)||resting.has(n)||data.excludedCandidates.has(n)||mowerIsDormReplacement(data,n)||data.busyRestingNames.has(n)||data.alpha&&data.replacementExhausted(n,op))return false
    if(!cover.currentRoom||cover.isResting()||cover.currentRoom===room)return true
    const replacement=requested(original,cover.currentRoom,cover.currentIndex)
    return !placeholders.has(replacement)&&!resting.has(replacement)&&replacement!==cover.name
   })
   if(candidate){names[index]=candidate;reserved.add(candidate)}else if(protectedRecovery.has(name))names[index]='Current';else if(op.group&&(!data.alpha||data.isGroupShiftAnchor(op)))recall.add(op.group);else if(data.alpha&&op.exhaustRequire&&op.restInFull)names[index]='Current'
  }
 }
 for(const group of recall)for(const name of data.group(group)){const op=data.operators[name]!;if(!op.room.startsWith('dorm'))(plan[op.room]??=Array(data.plan[op.room]!.length).fill('Current'))[op.index]=name}
 for(const room in plan){
  const names=plan[room]!
  const actualRow=data.currentRoom(room,true)!
  let allCurrent=true
  for(let index=0;index<names.length;index++){
   const name=names[index]!
   if(!placeholders.has(name)&&actualRow[index]===name&&!(data.alpha&&data.operators[name]?.needToRefresh(data.nowMicros,2.5)))names[index]='Current'
   if(names[index]!=='Current')allCurrent=false
  }
  if(allCurrent)delete plan[room]
 }
}
export function mowerCorrectionPlan(data:MowerSchedulingData,skipDorm=false,explicitSlots:ReadonlySet<string>=new Set(),pending:readonly MowerTask[]=[],currentTask?:MowerTask):MowerTaskPlan {
 const plan:MowerTaskPlan={}
 const admitted=()=>{
  if(!hasKeys(plan))return {}
  let hasRetained=false
  for(let i=0;i<pending.length;i++){const t=pending[i]!;if(t!==currentTask&&t.retainsExecution){hasRetained=true;break}}
  if(!hasRetained)return plan
  return admitMowerDerivedTasks(data,pending.filter(task=>task!==currentTask),[new MowerTask({type:T.SELF_CORRECTION,plan})])[0]?.plan??{}
 }
 const set=(room:string,index:number,name:string)=>{(plan[room]??=Array(data.plan[room]!.length).fill('Current'))[index]=name}
 for(const room in data.plan){
  const names=data.plan[room]!,isDorm=room.startsWith('dorm'),actualRow=data.currentRoom(room,true)!
  for(let index=0;index<names.length;index++){
   const name=names[index]!
   if(data.waitingRecoveryNames.has(name)||data.alpha&&isDorm&&name==='Free')continue
   const actual=actualRow[index]
   if(!actual){set(room,index,name);continue}
   if(name==='Free')continue
   const op=data.operators[name]
   if(actual!==name&&!(op?.replacement.includes(actual)&&!data.excludedCandidates.has(actual)))set(room,index,name)
  }
 }
 const ops=data.operatorList(),miss:MowerOperatorState[]=[],groups=new Set<string>()
 let trainBusy=false
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(op.group)groups.add(op.group)
  if(op.room==='train'&&data.busyRestingNames.has(op.name))trainBusy=true
  if(!data.waitingRecoveryNames.has(op.name)&&mowerNotValid(data,op)&&!(data.alpha&&op.multiGroup)&&!(op.group&&op.room.startsWith('dorm'))&&!data.isStandby(op.name)&&!data.busyRestingNames.has(op.name))miss.push(op)
 }
 for(let i=0;i<miss.length;i++){
  const op=miss[i]!
  const peers=op.group?data.group(op.group).map(n=>data.operators[n]!):[]
  if(op.group&&(data.alpha?data.groupIsResting(op.group):peers.some(peer=>!peer.room.startsWith('dorm')&&!mowerNotValid(data,peer)&&peer.isResting()))&&(op.workaholic||data.alpha&&data.restMoodComplete(op.name)||op.timeStampMicros!==undefined&&(op.currentMood(data.nowMicros)>=op.upperLimit||op.mood>=op.upperLimit)))continue
  for(const peer of peers)if((!data.alpha||op.currentRoom!==op.room||op.currentIndex!==op.index)&&!data.waitingRecoveryNames.has(peer.name)&&!mowerCoveredRecoveryPending(data,peer)&&(!data.alpha||data.isGroupShiftAnchor(op))&&!peer.room.startsWith('dorm')&&(peer.currentRoom!==peer.room||peer.currentIndex!==peer.index))set(peer.room,peer.index,peer.name)
  set(op.room,op.index,op.name)
  if(op.currentIndex!==-1&&op.currentIndex!==op.index||op.currentRoom&&op.currentRoom!==op.room)set(op.currentRoom,op.currentIndex,data.plan[op.currentRoom]![op.currentIndex]!)
 }
 for(const group of groups){
  const memberNames=data.group(group)
  let coveredPending=false
  for(let i=0;i<memberNames.length;i++)if(mowerCoveredRecoveryPending(data,data.operators[memberNames[i]!]!)){coveredPending=true;break}
  if(coveredPending)continue
  const peers:MowerOperatorState[]=[]
  let hasWorking=false,hasOff=false
  for(let i=0;i<memberNames.length;i++){
   const op=data.operators[memberNames[i]!]!
   if(data.waitingRecoveryNames.has(op.name)||op.room.startsWith('dorm')||data.alpha&&(op.multiGroup||op.workaholic||data.canStandby(op)))continue
   peers.push(op)
   if(op.currentRoom&&!op.isResting())hasWorking=true
   else hasOff=true
  }
  if(hasWorking&&hasOff)for(let i=0;i<peers.length;i++){const op=peers[i]!;if(!op.currentRoom||op.isResting())set(op.room,op.index,op.name)}
 }
 if(skipDorm)for(const room in plan)if(room.startsWith('dorm')&&plan[room]!.every(n=>n==='Free'||n==='Current'))delete plan[room]
 if(trainBusy)delete plan.train
 preferMowerRestingReplacements(data,plan)
 if(data.alpha){
  alphaCorrectGroupDorms(data,plan)
  for(const room in plan)if(room.startsWith('dorm')){
   const names=plan[room]!
   let allCurrent=true
   for(let index=0;index<names.length;index++){
    const name=names[index]!
    if(data.restMoodComplete(name)&&data.currentOperator(room,index)?.name!==name)names[index]='Current'
    if(names[index]!=='Current')allCurrent=false
   }
   if(allCurrent)delete plan[room]
  }
  // Explicit backup positions retain physical occupancy through correction.
  // Source: 3de2b2ac agent_get_mood and _merge_shift_transition (MIT).
  if(explicitSlots.size){
   const explicit:{room:string;index:number;name:string}[]=[],destinations=new Map<string,string>()
   for(const room in data.plan){
    const names=data.plan[room]!
    for(let index=0;index<names.length;index++){
     const pos=alphaPosition(room,index)
     if(!explicitSlots.has(pos))continue
     const name=data.currentOperator(room,index)?.name??'Free'
     explicit.push({room,index,name});if(!placeholders.has(name))destinations.set(name,pos)
    }
   }
   for(const room in plan){
    const names=plan[room]!
    for(let index=0;index<names.length;index++){
     const destination=destinations.get(names[index]!)
     if(destination!==undefined&&destination!==alphaPosition(room,index))names[index]='Current'
    }
   }
   for(let i=0;i<explicit.length;i++){const {room,index,name}=explicit[i]!;set(room,index,name)}
  }
  // Same-slot rereads remain in the correction but do not change group duty.
  if(hasKeys(plan)){
   const moving:MowerTaskPlan={}
   for(const room in plan){
    const row=plan[room]!,nextRow=new Array<string>(row.length)
    for(let index=0;index<row.length;index++){const name=row[index]!;nextRow[index]=data.currentOperator(room,index)?.name===name?'Current':name}
    moving[room]=nextRow
   }
   if(!normalizeMowerSharedArrangement(data,plan,mowerArrangementGroupTransitions(data,moving),explicitSlots))return {}
   for(const room in plan)if(plan[room]!.every(n=>n==='Current'))delete plan[room]
  }
  const offDuty:string[]=[],covered:string[]=[],displaced:MowerOperatorState[]=[]
  for(let i=0;i<ops.length;i++){
   const op=ops[i]!
   if(!op.isHigh()||op.workaholic||op.room.startsWith('dorm'))continue
   const busy=data.busyRestingNames.has(op.name)
   const restingOrOff=!op.currentRoom||op.isResting()
   if(!busy&&op.restInFull&&restingOrOff&&!data.restMoodComplete(op.name)){
    const mood=mowerDormCandidateMood(data,op.name)
    if(mood!==undefined&&mood<op.upperLimit)offDuty.push(op.name)
   }
   if(!busy&&mowerCoveredRecoveryPending(data,op))covered.push(op.name)
   if(!busy&&op.isResting()&&!data.getDormByName(op.name)){
    const planned=plan[op.currentRoom]?.[op.currentIndex]
    if(planned!==undefined&&planned!=='Current'&&planned!==op.name){
     const mood=mowerDormCandidateMood(data,op.name)
     if(mood!==undefined&&mood<op.upperLimit)displaced.push(op)
    }
   }
  }
  if(offDuty.length||covered.length||displaced.length){
   const departed=new Set<string>()
   for(let i=0;i<offDuty.length;i++)departed.add(offDuty[i]!)
   for(let i=0;i<covered.length;i++)departed.add(covered[i]!)
   for(let i=0;i<displaced.length;i++)departed.add(displaced[i]!.name)
   for(const room in plan)if(!room.startsWith('dorm')){
    const row=plan[room]!
    for(let index=0;index<row.length;index++)if(departed.has(row[index]!))row[index]='Current'
   }
   const completed=structuredClone(plan)
   if(completeMowerDepartedRecovery(data,completed,departed,pending.filter(task=>task!==currentTask),explicitSlots)){for(const room of Object.keys(plan))delete plan[room];Object.assign(plan,completed)}
   else for(let i=0;i<displaced.length;i++)set(displaced[i]!.currentRoom,displaced[i]!.currentIndex,'Current')
  }
  return admitted()
 }
 for(const group of groups){
  const members=data.group(group),residents=members.map(n=>data.operators[n]!).filter(op=>op.room.startsWith('dorm'))
  const recalling=members.some(n=>{const op=data.operators[n]!;return !op.room.startsWith('dorm')&&!op.workaholic&&requested(plan,op.room,op.index)===n})
  const resting=data.groupIsResting(group)&&!recalling
  const changes:{room:string;index:number;name:string}[]=[]
  for(const op of residents){
   const actual=data.currentOperator(op.room,op.index);let desired=op.name
   if(resting){
    const candidates=data.replacementCandidates(op)
    if(actual&&candidates.includes(actual.name)){candidates.splice(candidates.indexOf(actual.name),1);candidates.unshift(actual.name)}
    const reserved=new Set([...Object.entries(plan).flatMap(([room,names])=>names.filter((_,index)=>room!==op.room||index!==op.index)),...changes.map(c=>c.name)])
    desired=candidates.find(n=>{const cover=data.operators[n]!;return !data.excludedCandidates.has(n)&&!reserved.has(n)&&!data.busyRestingNames.has(n)&&!cover.isHigh()&&(actual?.name===n||!mowerIsDormReplacement(data,n)&&(!cover.currentRoom||cover.isResting()))})??op.name
   }
   changes.push({room:op.room,index:op.index,name:desired})
  }
  for(const {room,index,name} of changes){const actual=data.currentOperator(room,index);if(!plan[room]&&actual?.name===name)continue;set(room,index,actual?.name===name?'Current':name)}
 }
 for(const room in plan)if(plan[room]!.every(n=>n==='Current'))delete plan[room]
 return admitted()
}
export function planMowerCorrection(data:MowerSchedulingData,queue:MowerTaskQueue,force=false,currentTask?:MowerTask,skipDorm=false,onSkip?:()=>void,options:MowerTaskSchedulingOptions={}):MowerTask|undefined {
 if(queue.tasks.some(task=>task.backupShiftActive))return undefined
 const plan=mowerCorrectionPlan(data,skipDorm,new Set(),queue.tasks,currentTask);if(!Object.keys(plan).length)return undefined
 const next=queue.find({ignoreRunOrders:(options.adjustForRunOrders??data.adjustForRunOrders)===false}),off=queue.find({type:T.SHIFT_OFF})
 if(!force&&next&&Object.keys(plan).length*toMowerMicros(45/3600)>next.timeMicros-data.nowMicros||off&&!(force&&off===currentTask)){onSkip?.();return undefined}
 const duplicate=queue.tasks.find(task=>task!==currentTask&&task.type===T.SELF_CORRECTION&&Object.keys(task.plan).length===Object.keys(plan).length&&Object.entries(plan).every(([room,row])=>task.plan[room]?.length===row.length&&row.every((name,index)=>task.plan[room]![index]===name)))
 if(duplicate)return duplicate
 const task=new MowerTask({plan,type:T.SELF_CORRECTION,time:fromMowerMicros(data.nowMicros)});task.derivedCorrection=true;task.correctionSkipDorm=skipDorm;queue.tasks.push(task);return task
}

/** Port of _prepare_correction_recovery: a saved ordinary recall must first restore unfinished recovery. */
export function prepareMowerCorrectionRecovery(data:MowerSchedulingData,task:MowerTask,pending:readonly MowerTask[]):boolean {
 if(!data.alpha||task.type!==T.SELF_CORRECTION||!task.derivedCorrection||task.metadata||task.arrangementStarted||task.backupShiftActive||task.backupExplicitSlots.size||task.productShiftLocked||task.exhaustSupport||task.ordinaryCoordination||task.preferredReplacementRestore||task.dormRecoveryRestore.length)return false
 const names=new Set([...mowerOffDutyFullRecoveryMembers(data)].filter(name=>{
  const op=data.operators[name]!,row=task.plan[op.room]
  return !data.busyRestingNames.has(name)&&row!==undefined&&op.index<row.length&&row[op.index]!=='Current'
 }))
 if(!names.size)return false
 const previous=JSON.stringify(task.plan)
 preferMowerRestingReplacements(data,task.plan)
 completeMowerDepartedRecovery(data,task.plan,names,pending.filter(other=>other!==task))
 if(JSON.stringify(task.plan)===previous)return false
 delete task.backupShiftIntent;delete task.backupShiftConditions
 task.groupShiftTransitions={};task.dormFillPlan={}
 return true
}

/** New observations invalidate a derived correction, but never an explicit or started arrangement. */
export function refreshMowerDerivedCorrection(data:MowerSchedulingData,task:MowerTask,pending:readonly MowerTask[]):boolean {
 if(!task.derivedCorrection||task.type!==T.SELF_CORRECTION||task.arrangementStarted||task.backupShiftActive||task.backupShiftIntent||task.backupShiftConditions||task.backupRefreshRules||task.backupExplicitSlots.size||task.productShiftLocked||task.productLockNames.size||task.productLockSlots.size||task.exhaustSupport||task.ordinaryCoordination||task.preferredReplacementRestore||task.dormRecoveryRestore.length||task.coordinationRequestNames.length||task.strictMoodLimit||task.advanceSupportSwap||task.arrangementRetryDueMicros!==undefined||task.arrangementRetryRoom!==undefined||task.arrangementRetryCount!==undefined||task.metadata)return false
 task.plan=mowerCorrectionPlan(data,task.correctionSkipDorm,new Set(),pending,task)
 task.groupShiftTransitions={};task.dormFillPlan={}
 delete task.previewReturnVeto
 return true
}
