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
const HALF_HOUR_MICROS=toMowerMicros(.5)
const TWO_HALF_HOUR_MICROS=toMowerMicros(2.5)
const requested=(plan:MowerTaskPlan,room:string,index:number)=>plan[room]?.[index]??'Current'
const hasKeys=(obj:Record<string,unknown>)=>{for(const _ in obj)return true;return false}
const isDormRoom=(room:string)=>room.charCodeAt(0)===100&&room.startsWith('dorm')
const needRefresh25=(op:MowerOperatorState,nowMicros:number):boolean=>{
 const ts=op.timeStampMicros
 if(ts===undefined)return true
 const n=op.nativeName
 return ts+((n==='歌蕾蒂娅'||n==='见行者')?HALF_HOUR_MICROS:TWO_HALF_HOUR_MICROS)<nowMicros
}
function clonePlan(plan:MowerTaskPlan):MowerTaskPlan {
 const out:MowerTaskPlan={}
 for(const room in plan)out[room]=plan[room]!.slice()
 return out
}
export interface MowerCorrectionMeta {dormSuppressed:boolean;empty:boolean;usedPending:boolean;validUntilMicros?:number}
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
 if(op.operatorType!=='high')return false
 const isResting=op.isResting()
 const hasBackupExplicit=data.backupExplicitTasks.length>0
 if(isResting){
  if(data.alpha){const mood=mowerDormCandidateMood(data,op.name);if(mood!==undefined&&mood<op.upperLimit)return false}
  if(hasBackupExplicit&&mowerCoveredRecoveryPending(data,op))return false
  if(op.workaholic)return op.currentRoom!==op.room||op.currentIndex!==op.index
  if(!isDormRoom(op.room))return op.mood===-1||op.mood===24
  return op.currentRoom!==op.room||op.currentIndex!==op.index||needRefresh25(op,data.nowMicros)
 }
 if(!op.currentRoom&&hasBackupExplicit&&mowerCoveredRecoveryPending(data,op))return false
 if(op.workaholic)return op.currentRoom!==op.room||op.currentIndex!==op.index
 return op.currentRoom!==op.room||op.currentIndex!==op.index||needRefresh25(op,data.nowMicros)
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
 const original=clonePlan(plan),reserved=new Set<string>()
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
  let actualRow:readonly (string|undefined)[]|undefined,loadedActual=false
  for(let index=0;index<names.length;index++){
   const name=names[index]!
   if(!resting.has(name))continue
   const op=data.operators[name]!;if(room!==op.room||index!==op.index)continue
   if(!loadedActual){actualRow=data.currentRoomLast(room);loadedActual=true}
   const actual=actualRow?.[index]??''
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
 for(const group of recall)for(const name of data.groupReadonly(group)){const op=data.operators[name]!;if(!op.room.startsWith('dorm'))(plan[op.room]??=Array(data.plan[op.room]!.length).fill('Current'))[op.index]=name}
 for(const room in plan){
  const names=plan[room]!
  const actualRow=data.currentRoomLast(room)
  let allCurrent=true
  for(let index=0;index<names.length;index++){
   const name=names[index]!
   if(!placeholders.has(name)&&(actualRow?.[index]??'')===name&&!(data.alpha&&data.operators[name]&&needRefresh25(data.operators[name]!,data.nowMicros)))names[index]='Current'
   if(names[index]!=='Current')allCurrent=false
  }
  if(allCurrent)delete plan[room]
 }
}
export function mowerCorrectionPlan(data:MowerSchedulingData,skipDorm=false,explicitSlots:ReadonlySet<string>=new Set(),pending:readonly MowerTask[]=[],currentTask?:MowerTask,meta?:MowerCorrectionMeta):MowerTaskPlan {
 const plan:MowerTaskPlan={}
 let dormSuppressed=false,usedPending=false
 const trackValidUntil=!!meta&&data.alpha&&explicitSlots.size===0&&data.backupExplicitTasks.length===0&&data.waitingRecoveryNames.size===0&&data.busyRestingNames.size===0
 let validUntilMicros=trackValidUntil?Infinity:-Infinity
 const admitted=()=>{
  if(!hasKeys(plan)){
   if(meta){
    meta.dormSuppressed=dormSuppressed;meta.empty=true;meta.usedPending=usedPending
    if(trackValidUntil&&!dormSuppressed&&!usedPending){
     const dorms=data.dorms,groupDorms=data.groupDorms,now=data.nowMicros
     for(let i=0;i<dorms.length;i++){const b=dorms[i]!;if(b.name&&b.timeMicros!==undefined){if(b.timeMicros<=now){validUntilMicros=-Infinity;break}if(b.timeMicros<validUntilMicros)validUntilMicros=b.timeMicros}}
     for(let i=0;i<groupDorms.length;i++){const b=groupDorms[i]!;if(b.name&&b.timeMicros!==undefined){if(b.timeMicros<=now){validUntilMicros=-Infinity;break}if(b.timeMicros<validUntilMicros)validUntilMicros=b.timeMicros}}
     meta.validUntilMicros=validUntilMicros
    }else meta.validUntilMicros=-Infinity
   }
   return {}
  }
  let hasRetained=false
  for(let i=0;i<pending.length;i++){const t=pending[i]!;if(t!==currentTask&&t.retainsExecution){hasRetained=true;break}}
  if(!hasRetained){if(meta){meta.dormSuppressed=dormSuppressed;meta.empty=false;meta.usedPending=usedPending;meta.validUntilMicros=-Infinity}return plan}
  usedPending=true
  const result=admitMowerDerivedTasks(data,pending.filter(task=>task!==currentTask),[new MowerTask({type:T.SELF_CORRECTION,plan})])[0]?.plan??{}
  if(meta){meta.dormSuppressed=dormSuppressed;meta.empty=!hasKeys(result);meta.usedPending=true;meta.validUntilMicros=-Infinity}
  return result
 }
 const set=(room:string,index:number,name:string)=>{(plan[room]??=Array(data.plan[room]!.length).fill('Current'))[index]=name}
 const alpha=data.alpha,opMap=data.operators,waiting=data.waitingRecoveryNames,hasWaiting=waiting.size>0
 const excluded=data.excludedCandidates,hasExcluded=excluded.size>0
 const busyNames=data.busyRestingNames,hasBusy=busyNames.size>0
 const hasBackupExplicit=data.backupExplicitTasks.length>0
 const nowMicros=data.nowMicros
 const dataPlan=data.plan
 let {byRoom,epoch:posEpoch}=data.posRoomBuckets()
 for(const room in dataPlan){
  const names=dataPlan[room]!,isDorm=isDormRoom(room)
  const bucket=byRoom.get(room)
  let actualRow:readonly (string|undefined)[]|undefined=bucket&&bucket.epoch===posEpoch?bucket.last:undefined
  for(let index=0;index<names.length;index++){
   const name=names[index]!
   if(hasWaiting&&waiting.has(name)||alpha&&isDorm&&name==='Free')continue
   let actual=actualRow?.[index]??''
   if(actual&&!opMap[actual]){
    actualRow=data.currentRoomLast(room)
    const nextBuckets=data.posRoomBuckets();byRoom=nextBuckets.byRoom;posEpoch=nextBuckets.epoch
    actual=actualRow?.[index]??''
   }
   if(!actual){set(room,index,name);continue}
   if(name==='Free')continue
   const op=opMap[name]
   if(actual!==name&&!(op?.replacement.includes(actual)&&(!hasExcluded||!excluded.has(actual))))set(room,index,name)
  }
 }
 const ops=data.operatorList(),miss:MowerOperatorState[]=[]
 let trainBusy=false
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(hasBusy&&op.room==='train'&&busyNames.has(op.name))trainBusy=true
  if(op.operatorType!=='high')continue
  if(hasWaiting&&waiting.has(op.name)||alpha&&op.multiGroup||op.group&&isDormRoom(op.room)||data.isStandby(op.name)||hasBusy&&busyNames.has(op.name))continue
  const isResting=op.isResting()
  let notValid:boolean
  if(isResting){
   if(alpha){
    const mood=mowerDormCandidateMood(data,op.name)
    if(mood!==undefined&&mood<op.upperLimit){
     notValid=false
     if(trackValidUntil&&validUntilMicros>-Infinity){
      const ts=op.timeStampMicros
      if(ts!==undefined&&op.depletionRate<0){
       const cross=ts+Math.floor((op.mood-op.upperLimit)/op.depletionRate*3_600_000_000)
       if(cross<=nowMicros)validUntilMicros=-Infinity
       else if(cross-1<validUntilMicros)validUntilMicros=cross-1
      }else if(ts!==undefined&&op.depletionRate>0){
       validUntilMicros=-Infinity
      }
     }
    }else if(hasBackupExplicit&&mowerCoveredRecoveryPending(data,op))notValid=false
    else if(op.workaholic)notValid=op.currentRoom!==op.room||op.currentIndex!==op.index
    else if(!isDormRoom(op.room))notValid=op.mood===-1||op.mood===24
    else notValid=op.currentRoom!==op.room||op.currentIndex!==op.index||needRefresh25(op,nowMicros)
   }else{
    if(hasBackupExplicit&&mowerCoveredRecoveryPending(data,op))notValid=false
    else if(op.workaholic)notValid=op.currentRoom!==op.room||op.currentIndex!==op.index
    else if(!isDormRoom(op.room))notValid=op.mood===-1||op.mood===24
    else notValid=op.currentRoom!==op.room||op.currentIndex!==op.index||needRefresh25(op,nowMicros)
   }
  }else if(!op.currentRoom&&hasBackupExplicit&&mowerCoveredRecoveryPending(data,op)){
   notValid=false
  }else if(op.workaholic){
   notValid=op.currentRoom!==op.room||op.currentIndex!==op.index
  }else if(op.currentRoom!==op.room||op.currentIndex!==op.index){
   notValid=true
  }else{
   const ts=op.timeStampMicros
   if(ts===undefined)notValid=true
   else{
    const n=op.nativeName
    const expiry=ts+((n==='歌蕾蒂娅'||n==='见行者')?HALF_HOUR_MICROS:TWO_HALF_HOUR_MICROS)
    notValid=expiry<nowMicros
    if(!notValid&&trackValidUntil&&expiry<validUntilMicros)validUntilMicros=expiry
   }
  }
  if(notValid)miss.push(op)
 }
 for(let i=0;i<miss.length;i++){
  const op=miss[i]!
  const memberNames=op.group?data.groupReadonly(op.group):undefined
  const peers=memberNames?memberNames.map(n=>opMap[n]!):[]
  if(op.group&&(alpha?data.groupIsResting(op.group):peers.some(peer=>!isDormRoom(peer.room)&&!mowerNotValid(data,peer)&&peer.isResting()))&&(op.workaholic||alpha&&data.restMoodComplete(op.name)||op.timeStampMicros!==undefined&&(op.currentMood(nowMicros)>=op.upperLimit||op.mood>=op.upperLimit)))continue
  for(let j=0;j<peers.length;j++){
   const peer=peers[j]!
   if((!alpha||op.currentRoom!==op.room||op.currentIndex!==op.index)&&(!hasWaiting||!waiting.has(peer.name))&&!(hasBackupExplicit&&mowerCoveredRecoveryPending(data,peer))&&(!alpha||data.isGroupShiftAnchor(op))&&!isDormRoom(peer.room)&&(peer.currentRoom!==peer.room||peer.currentIndex!==peer.index))set(peer.room,peer.index,peer.name)
  }
  set(op.room,op.index,op.name)
  if(op.currentIndex!==-1&&op.currentIndex!==op.index||op.currentRoom&&op.currentRoom!==op.room)set(op.currentRoom,op.currentIndex,dataPlan[op.currentRoom]![op.currentIndex]!)
 }
 for(const group of data.groupKeys()){
  const memberNames=data.groupReadonly(group),mLen=memberNames.length
  if(!mLen)continue
  let coveredPending=false,hasWorking=false,hasOff=false
  for(let i=0;i<mLen;i++){
   const op=opMap[memberNames[i]!]!
   if(hasBackupExplicit&&(!op.currentRoom||op.isResting())&&mowerCoveredRecoveryPending(data,op)){coveredPending=true;break}
   if(hasWaiting&&waiting.has(op.name)||isDormRoom(op.room)||alpha&&(op.multiGroup||op.workaholic||data.canStandby(op)))continue
   if(op.currentRoom&&!op.isResting())hasWorking=true
   else hasOff=true
  }
  if(coveredPending||!hasWorking||!hasOff)continue
  for(let i=0;i<mLen;i++){
   const op=opMap[memberNames[i]!]!
   if(hasWaiting&&waiting.has(op.name)||isDormRoom(op.room)||alpha&&(op.multiGroup||op.workaholic||data.canStandby(op)))continue
   if(!op.currentRoom||op.isResting())set(op.room,op.index,op.name)
  }
 }
 if(skipDorm)for(const room in plan)if(isDormRoom(room)&&plan[room]!.every(n=>n==='Free'||n==='Current')){delete plan[room];dormSuppressed=true}
 if(trainBusy)delete plan.train
 preferMowerRestingReplacements(data,plan)
 if(alpha){
  alphaCorrectGroupDorms(data,plan)
  for(const room in plan)if(isDormRoom(room)){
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
   for(const room in dataPlan){
    const names=dataPlan[room]!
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
  let planNonEmpty=hasKeys(plan)
  if(planNonEmpty){
   const moving:MowerTaskPlan={}
   for(const room in plan){
    const row=plan[room]!,nextRow=new Array<string>(row.length)
    for(let index=0;index<row.length;index++){const name=row[index]!;nextRow[index]=data.currentOperator(room,index)?.name===name?'Current':name}
    moving[room]=nextRow
   }
   if(!normalizeMowerSharedArrangement(data,plan,mowerArrangementGroupTransitions(data,moving),explicitSlots)){
    if(meta){meta.dormSuppressed=dormSuppressed;meta.empty=true;meta.usedPending=usedPending;meta.validUntilMicros=-Infinity}
    return {}
   }
   planNonEmpty=false
   for(const room in plan){
    if(plan[room]!.every(n=>n==='Current'))delete plan[room]
    else planNonEmpty=true
   }
  }
  let offDuty:string[]|undefined,covered:string[]|undefined,displaced:MowerOperatorState[]|undefined
  for(let i=0;i<ops.length;i++){
   const op=ops[i]!
   if(op.operatorType!=='high'||op.workaholic||isDormRoom(op.room))continue
   if(!planNonEmpty&&op.currentRoom)continue
   const busy=hasBusy&&busyNames.has(op.name)
   if(busy)continue
   const restingOrOff=!op.currentRoom||op.isResting()
   if(op.restInFull&&restingOrOff&&!data.restMoodComplete(op.name)){
    const mood=mowerDormCandidateMood(data,op.name)
    if(mood!==undefined&&mood<op.upperLimit)(offDuty??=[]).push(op.name)
    else if(trackValidUntil&&op.depletionRate!==0)validUntilMicros=-Infinity
   }else if(trackValidUntil&&!op.currentRoom&&op.restInFull&&op.depletionRate!==0){
    validUntilMicros=-Infinity
   }
   if(hasBackupExplicit&&mowerCoveredRecoveryPending(data,op))(covered??=[]).push(op.name)
   if(planNonEmpty&&op.isResting()&&!data.getDormByName(op.name)){
    const planned=plan[op.currentRoom]?.[op.currentIndex]
    if(planned!==undefined&&planned!=='Current'&&planned!==op.name){
     const mood=mowerDormCandidateMood(data,op.name)
     if(mood!==undefined&&mood<op.upperLimit)(displaced??=[]).push(op)
    }
   }
  }
  if(offDuty||covered||displaced){
   usedPending=true
   const departed=new Set<string>()
   if(offDuty)for(let i=0;i<offDuty.length;i++)departed.add(offDuty[i]!)
   if(covered)for(let i=0;i<covered.length;i++)departed.add(covered[i]!)
   if(displaced)for(let i=0;i<displaced.length;i++)departed.add(displaced[i]!.name)
   if(planNonEmpty){
    for(const room in plan)if(!room.startsWith('dorm')){
     const row=plan[room]!
     for(let index=0;index<row.length;index++)if(departed.has(row[index]!))row[index]='Current'
    }
   }
   const completed=clonePlan(plan)
   if(completeMowerDepartedRecovery(data,completed,departed,pending.filter(task=>task!==currentTask),explicitSlots)){for(const room of Object.keys(plan))delete plan[room];Object.assign(plan,completed)}
   else if(displaced)for(let i=0;i<displaced.length;i++)set(displaced[i]!.currentRoom,displaced[i]!.currentIndex,'Current')
  }
  return admitted()
 }
 for(const group of data.groupKeys()){
  const members=data.groupReadonly(group),residents=members.map(n=>opMap[n]!).filter(op=>op.room.startsWith('dorm'))
  const recalling=members.some(n=>{const op=opMap[n]!;return !op.room.startsWith('dorm')&&!op.workaholic&&requested(plan,op.room,op.index)===n})
  const resting=data.groupIsResting(group)&&!recalling
  const changes:{room:string;index:number;name:string}[]=[]
  for(const op of residents){
   const actual=data.currentOperator(op.room,op.index);let desired=op.name
   if(resting){
    const candidates=data.replacementCandidates(op)
    if(actual&&candidates.includes(actual.name)){candidates.splice(candidates.indexOf(actual.name),1);candidates.unshift(actual.name)}
    const reserved=new Set([...Object.entries(plan).flatMap(([room,names])=>names.filter((_,index)=>room!==op.room||index!==op.index)),...changes.map(c=>c.name)])
    desired=candidates.find(n=>{const cover=opMap[n]!;return !excluded.has(n)&&!reserved.has(n)&&!busyNames.has(n)&&!cover.isHigh()&&(actual?.name===n||!mowerIsDormReplacement(data,n)&&(!cover.currentRoom||cover.isResting()))})??op.name
   }
   changes.push({room:op.room,index:op.index,name:desired})
  }
  for(const {room,index,name} of changes){const actual=data.currentOperator(room,index);if(!plan[room]&&actual?.name===name)continue;set(room,index,actual?.name===name?'Current':name)}
 }
 for(const room in plan)if(plan[room]!.every(n=>n==='Current'))delete plan[room]
 return admitted()
}
export function planMowerCorrection(data:MowerSchedulingData,queue:MowerTaskQueue,force=false,currentTask?:MowerTask,skipDorm=false,onSkip?:()=>void,options:MowerTaskSchedulingOptions={},meta?:MowerCorrectionMeta):MowerTask|undefined {
 const tasks=queue.tasks
 for(let i=0;i<tasks.length;i++)if(tasks[i]!.backupShiftActive)return undefined
 const plan=mowerCorrectionPlan(data,skipDorm,new Set(),tasks,currentTask,meta)
 let roomCount=0
 for(const _ in plan)roomCount++
 if(!roomCount)return undefined
 const next=queue.find({ignoreRunOrders:(options.adjustForRunOrders??data.adjustForRunOrders)===false}),off=queue.find({type:T.SHIFT_OFF})
 if(!force&&next&&roomCount*toMowerMicros(45/3600)>next.timeMicros-data.nowMicros||off&&!(force&&off===currentTask)){onSkip?.();return undefined}
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  if(task===currentTask||task.type!==T.SELF_CORRECTION)continue
  let taskRoomCount=0
  for(const _ in task.plan)taskRoomCount++
  if(taskRoomCount!==roomCount)continue
  let match=true
  for(const room in plan){
   const row=plan[room]!,tRow=task.plan[room]
   if(!tRow||tRow.length!==row.length){match=false;break}
   for(let j=0;j<row.length;j++)if(tRow[j]!==row[j]){match=false;break}
   if(!match)break
  }
  if(match)return task
 }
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
