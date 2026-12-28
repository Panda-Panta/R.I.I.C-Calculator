import {mowerCoveredRecoveryPending,completeMowerDepartedRecovery} from './mowerBackupDepartureRecovery'
import {mowerDormCandidateMoodForOp} from './mowerDormMood'
import {mowerSettledIdleBed} from './mowerObservations'
import {normalizeMowerSharedArrangement,mowerSameGroupPrimaryReplacement,mowerArrangementGroupTransitions} from './mowerSharedGroups'
import {admitMowerDerivedTasks} from './mowerTaskDerivation'
import {mowerActiveUrgentRecoveryNames} from './mowerUrgentRecovery'
import {mowerGroupRecoveryDeadline,mowerGroupRecoveryWorkers,mowerRecoveryMoodComplete} from './mowerGroupRecovery'
import {mowerForcedWorkGroups} from './mowerBackupGroupTasks'
// Port of default agent_get_mood correction and prefer_resting_replacements.
// Source: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
import type {MowerOperatorState} from './mowerOperatorState'
import type {MowerSchedulingData} from './mowerSchedulingData'
import type {MowerTaskSchedulingOptions} from './mowerTaskScheduling'
import {alphaCorrectGroupDorms,alphaPosition} from './mowerAlphaDorm'
import {MowerTask,MOWER_TASK_TYPES as T,fromMowerMicros,toMowerMicros,type MowerTaskPlan,type MowerTaskQueue} from './mowerTaskQueue'
const EMPTY_STRING_SET:ReadonlySet<string>=new Set()
const EMPTY_TASKS:readonly MowerTask[]=[]
const HALF_HOUR_MICROS=toMowerMicros(.5)
const TWO_HALF_HOUR_MICROS=toMowerMicros(2.5)
const CORRECTION_GAP_MICROS=toMowerMicros(45/3600)
const isPlaceholder=(name:string)=>name===''||name==='Current'||name==='Free'
const requested=(plan:MowerTaskPlan,room:string,index:number)=>plan[room]?.[index]??'Current'
const hasKeys=(obj:Record<string,unknown>)=>{for(const _ in obj)return true;return false}
const isDormRoom=(room:string)=>room.length>0&&room.charCodeAt(0)===100&&room.startsWith('dorm')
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
function setSlot(plan:MowerTaskPlan,dataPlan:Record<string,string[]>,room:string,index:number,name:string):void {
 (plan[room]??=Array(dataPlan[room]!.length).fill('Current'))[index]=name
}
export interface MowerCorrectionMeta {dormSuppressed:boolean;empty:boolean;usedPending:boolean;validUntilMicros?:number}
function admitCorrectionPlan(
 data:MowerSchedulingData,
 plan:MowerTaskPlan,
 pending:readonly MowerTask[],
 currentTask:MowerTask|undefined,
 meta:MowerCorrectionMeta|undefined,
 dormSuppressed:boolean,
 usedPending:boolean,
 trackValidUntil:boolean,
 validUntilMicros:number,
):MowerTaskPlan {
 if(!hasKeys(plan)){
  if(meta){
   meta.dormSuppressed=dormSuppressed;meta.empty=true;meta.usedPending=usedPending
   if(trackValidUntil&&!dormSuppressed&&!usedPending){
    const dorms=data.dorms,groupDorms=data.groupDorms,now=data.nowMicros
    for(let i=0;i<dorms.length;i++){const b=dorms[i]!;if(b.name&&b.timeMicros!==undefined){if(b.timeMicros<=now){if(mowerSettledIdleBed(data,b))continue;validUntilMicros=-Infinity;break}if(b.timeMicros<validUntilMicros)validUntilMicros=b.timeMicros}}
    for(let i=0;i<groupDorms.length;i++){const b=groupDorms[i]!;if(b.name&&b.timeMicros!==undefined){if(b.timeMicros<=now){validUntilMicros=-Infinity;break}if(b.timeMicros<validUntilMicros)validUntilMicros=b.timeMicros}}
    meta.validUntilMicros=validUntilMicros
   }else meta.validUntilMicros=-Infinity
  }
  return {}
 }
 let hasRetained=false
 for(let i=0;i<pending.length;i++){const t=pending[i]!;if(t!==currentTask&&t.retainsExecution){hasRetained=true;break}}
 if(!hasRetained){if(meta){meta.dormSuppressed=dormSuppressed;meta.empty=false;meta.usedPending=usedPending;meta.validUntilMicros=-Infinity}return plan}
 const result=admitMowerDerivedTasks(data,pending.filter(task=>task!==currentTask),[new MowerTask({type:T.SELF_CORRECTION,plan})])[0]?.plan??{}
 if(meta){meta.dormSuppressed=dormSuppressed;meta.empty=!hasKeys(result);meta.usedPending=true;meta.validUntilMicros=-Infinity}
 return result
}
/** Mower 721c6c3: forced work releases group waits, not an explicit personal rest requirement. */
function activeGroupRecovery(data:MowerSchedulingData):ReadonlySet<string> {
 if(!data.alpha||!hasKeys(data.groupRecoveryFullMembers))return EMPTY_STRING_SET
 const working=mowerForcedWorkGroups(data)
 let required:Set<string>|undefined
 for(const group in data.groupRecoveryFullMembers){
  if(data.groupShiftState[group]===false||working.has(group))continue
  for(const name of mowerGroupRecoveryDeadline(data,group).requiredNames)(required??=new Set()).add(name)
 }
 return required??EMPTY_STRING_SET
}

/** Port of resting_correction.off_duty_full_recovery_members, Mower 721c6c3 (MIT). */
export function mowerOffDutyFullRecoveryMembers(data:MowerSchedulingData,required=activeGroupRecovery(data)):Set<string> {
 const result=new Set<string>()
 if(!data.alpha)return result
 const ops=data.operatorList()
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(op.operatorType!=='high'||!op.restInFull&&!required.has(op.name)||op.workaholic||isDormRoom(op.room))continue
  const curRoom=op.currentRoom
  if((curRoom&&!isDormRoom(curRoom))||(op.restMoodLimit&&data.restMoodComplete(op.name)))continue
  const mood=mowerDormCandidateMoodForOp(data,op)
  if(mood!==undefined&&mood<op.upperLimit)result.add(op.name)
 }
 return result
}

export function mowerNotValid(data:MowerSchedulingData,op:MowerOperatorState):boolean {
 if(op.operatorType!=='high')return false
 const curRoom=op.currentRoom
 const isResting=isDormRoom(curRoom)
 const hasBackupExplicit=data.backupExplicitTasks.length>0
 if(isResting){
  if(data.alpha){const mood=mowerDormCandidateMoodForOp(data,op);if(mood!==undefined&&mood<op.upperLimit)return false}
  if(hasBackupExplicit&&mowerCoveredRecoveryPending(data,op))return false
  if(op.workaholic)return curRoom!==op.room||op.currentIndex!==op.index
  if(!isDormRoom(op.room))return op.mood===-1||op.mood===24
  return curRoom!==op.room||op.currentIndex!==op.index||needRefresh25(op,data.nowMicros)
 }
 if(!curRoom&&hasBackupExplicit&&mowerCoveredRecoveryPending(data,op))return false
 if(op.workaholic)return curRoom!==op.room||op.currentIndex!==op.index
 return curRoom!==op.room||op.currentIndex!==op.index||needRefresh25(op,data.nowMicros)
}
export function mowerIsDormReplacement(data:MowerSchedulingData,name:string):boolean {
 const op=data.operators[name]!,curRoom=op.currentRoom
 if(!isDormRoom(curRoom))return false
 if(data.alpha)return data.dormReplacementForSlot(name,curRoom,op.currentIndex)
 const residentName=data.plan[curRoom]?.[op.currentIndex],resident=residentName?data.operators[residentName]:undefined
 return !!resident?.group&&resident.nativeName!=='菲亚梅塔'&&resident.replacement.includes(name)
}
export function preferMowerRestingReplacements(data:MowerSchedulingData,plan:MowerTaskPlan,required=activeGroupRecovery(data)):void {
 if(!hasKeys(plan))return
 const alpha=data.alpha,ops=data.operatorList(),opMap=data.operators,now=data.nowMicros
 const hasBackupExplicit=data.backupExplicitTasks.length>0
 let ends:Map<string,number|undefined>|undefined
 const resting=new Set<string>(),groups=new Set<string>()
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(op.operatorType!=='high'||op.workaholic||isDormRoom(op.room))continue
  const isResting=op.isResting()
  if(!isResting&&!(hasBackupExplicit&&mowerCoveredRecoveryPending(data,op)))continue
  if(!ends){
   ends=new Map<string,number|undefined>()
   const dorms=data.dorms,groupDorms=data.groupDorms
   for(let j=0;j<dorms.length;j++){const b=dorms[j]!;if(b.name)ends.set(b.name,b.timeMicros)}
   for(let j=0;j<groupDorms.length;j++){const b=groupDorms[j]!;if(b.name)ends.set(b.name,b.timeMicros)}
  }
  const end=ends.get(op.name),mood=alpha?mowerDormCandidateMoodForOp(data,op):op.mood
  const unfinished=end!==undefined?end>now:mood!==undefined&&mood>=0&&mood<op.upperLimit
  if(unfinished){resting.add(op.name);const g=op.group;if(g&&(!alpha||data.isGroupShiftAnchor(op)))groups.add(g)}
 }
 for(const group of groups){
  const memberNames=alpha?data.shiftGroupMembersReadonly(group):data.groupReadonly(group)
  let hasWorkingMember=false
  for(let i=0;i<memberNames.length;i++){
   const op=opMap[memberNames[i]!]!
   if(isDormRoom(op.room)||op.workaholic)continue
   const curRoom=op.currentRoom,opResting=isDormRoom(curRoom)
   if(alpha?data.isGroupShiftAnchor(op)&&!!curRoom&&!opResting:!opResting&&!(!curRoom&&(data.canStandby(op)||op.timeStampMicros!==undefined&&op.mood>=op.upperLimit))){hasWorkingMember=true;break}
  }
  if(hasWorkingMember){
   const gNames=data.groupReadonly(group)
   for(let i=0;i<gNames.length;i++){const n=gNames[i]!;if(!(hasBackupExplicit&&mowerCoveredRecoveryPending(data,opMap[n]!)))resting.delete(n)}
  }else{
   for(let i=0;i<memberNames.length;i++){
    const op=opMap[memberNames[i]!]!
    if(!isDormRoom(op.room)&&!op.workaholic)resting.add(op.name)
   }
  }
 }
 const protectedRecovery=alpha?mowerActiveUrgentRecoveryNames(data):new Set<string>()
 if(alpha){
  for(let i=0;i<ops.length;i++){
   const op=ops[i]!
   if(op.operatorType!=='high'||!op.restInFull&&!required.has(op.name)||op.workaholic||isDormRoom(op.room))continue
   const curRoom=op.currentRoom
   if((curRoom&&!isDormRoom(curRoom))||(op.restMoodLimit&&data.restMoodComplete(op.name)))continue
   const mood=mowerDormCandidateMoodForOp(data,op)
   if(mood!==undefined&&mood<op.upperLimit)protectedRecovery.add(op.name)
  }
  const hasMulti=data.hasMultiGroup()
  let allGroups:Iterable<string>
  if(!hasMulti){
   allGroups=data.groupKeys()
  }else{
   const set=new Set<string>()
   for(let i=0;i<ops.length;i++){
    const op=ops[i]!
    if(op.multiGroup){for(let j=0;j<op.groupBindings.length;j++){const g=op.groupBindings[j]!.group;if(g)set.add(g)}}
    else if(op.group)set.add(op.group)
   }
   allGroups=set
  }
  for(const group of allGroups){
   const workers=mowerGroupRecoveryWorkers(data,group)
   let anyResting=false,anyIncompleteFull=false
   for(let i=0;i<workers.length;i++){
    const op=workers[i]!
    if(op.isResting())anyResting=true
    if(op.restInFull&&(op.moodIsPrediction||!mowerRecoveryMoodComplete(data,op)&&!(!op.currentRoom&&op.restMoodLimit&&data.restMoodComplete(op.name))))anyIncompleteFull=true
   }
   if(anyResting&&anyIncompleteFull){
    const members=data.shiftGroupMembersReadonly(group)
    for(let i=0;i<members.length;i++){
     const member=members[i]!,op=opMap[member]!
     if(!isDormRoom(op.room)&&!op.workaholic)protectedRecovery.add(member)
    }
   }
  }
 }
 if(protectedRecovery.size){
  const snapshot=Array.from(protectedRecovery)
  for(let i=0;i<snapshot.length;i++){
   const op=opMap[snapshot[i]!]!
   const g=op.group
   if(g&&data.isGroupShiftAnchor(op)){
    const members=data.shiftGroupMembersReadonly(g)
    for(let j=0;j<members.length;j++){
     const member=members[j]!,mOp=opMap[member]!
     if(!isDormRoom(mOp.room)&&!mOp.workaholic)protectedRecovery.add(member)
    }
   }
  }
  for(const name of protectedRecovery)resting.add(name)
 }
 if(!resting.size)return
 const original=clonePlan(plan),reserved=new Set<string>()
 for(const room in plan){
  const row=plan[room]!
  for(let i=0;i<row.length;i++){const n=row[i]!;if(!isPlaceholder(n)&&!resting.has(n))reserved.add(n)}
 }
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  const curRoom=op.currentRoom
  if(!curRoom||isDormRoom(curRoom))continue
  const target=requested(original,curRoom,op.currentIndex)
  if(target==='Current'||target===op.name||resting.has(target)&&opMap[target]!.replacement.includes(op.name))reserved.add(op.name)
 }
 let recall:Set<string>|undefined
 const excluded=data.excludedCandidates,busyNames=data.busyRestingNames
 for(const room in plan){
  if(isDormRoom(room))continue
  const names=plan[room]!
  let actualRow:readonly (string|undefined)[]|undefined,loadedActual=false
  for(let index=0;index<names.length;index++){
   const name=names[index]!
   if(!resting.has(name))continue
   const op=opMap[name]!;if(room!==op.room||index!==op.index)continue
   if(!loadedActual){actualRow=data.currentRoomLast(room);loadedActual=true}
   const actual=actualRow?.[index]??''
   if(actual===name||actual&&op.replacement.includes(actual)&&!excluded.has(actual)){names[index]='Current';continue}
   const candidates=data.replacementCandidates(op)
   let candidate:string|undefined
   for(let c=0;c<candidates.length;c++){
    const n=candidates[c]!,cover=opMap[n]
    if(!cover||cover.operatorType==='high'&&(!alpha||!mowerSameGroupPrimaryReplacement(data,op,n))||reserved.has(n)||resting.has(n)||excluded.has(n)||mowerIsDormReplacement(data,n)||busyNames.has(n)||alpha&&data.replacementExhausted(n,op))continue
    const cRoom=cover.currentRoom
    if(!cRoom||isDormRoom(cRoom)||cRoom===room){candidate=n;break}
    const replacement=requested(original,cRoom,cover.currentIndex)
    if(!isPlaceholder(replacement)&&!resting.has(replacement)&&replacement!==cover.name){candidate=n;break}
   }
   if(candidate){names[index]=candidate;reserved.add(candidate)}else if(protectedRecovery.has(name))names[index]='Current';else if(op.group&&(!alpha||data.isGroupShiftAnchor(op)))(recall??=new Set()).add(op.group);else if(alpha&&op.exhaustRequire&&op.restInFull)names[index]='Current'
  }
 }
 if(recall){
  const dataPlan=data.plan
  for(const group of recall){
   const gNames=data.groupReadonly(group)
   for(let i=0;i<gNames.length;i++){
    const name=gNames[i]!,op=opMap[name]!
    if(!isDormRoom(op.room))setSlot(plan,dataPlan,op.room,op.index,name)
   }
  }
 }
 for(const room in plan){
  const names=plan[room]!
  const actualRow=data.currentRoomLast(room)
  let allCurrent=true
  for(let index=0;index<names.length;index++){
   const name=names[index]!
   if(!isPlaceholder(name)&&(actualRow?.[index]??'')===name&&!(alpha&&opMap[name]&&needRefresh25(opMap[name]!,now)))names[index]='Current'
   if(names[index]!=='Current')allCurrent=false
  }
  if(allCurrent)delete plan[room]
 }
}
function recoveringUntil(op:MowerOperatorState,now:number,until:number):number {
 const ts=op.timeStampMicros
 if(ts!==undefined&&op.depletionRate<0){
  const cross=ts+Math.floor((op.mood-op.upperLimit)/op.depletionRate*3_600_000_000)
  if(cross<=now)return -Infinity
  if(cross-1<until)return cross-1
 }else if(ts!==undefined&&op.depletionRate>0)return -Infinity
 return until
}

/**
 * Every required slot in this roster has a unique primary. With no collisions,
 * a worker at their own post proves the slot is correct. An absent worker must
 * be recovering, have a valid cover and be off with their entire group. All
 * other cases need the ordered correction pass below, including its side effects.
 * Return the same refresh deadline as that pass, or undefined if uncertain.
 */
function settledOrdinaryPosts(data:MowerSchedulingData,trackValidity:boolean):number|undefined {
 const posts=data._ordinaryRoster()?.correction
 if(!posts||data._getValidPosIndex().hasCollision)return
 const ops=data.operatorList(),now=data.nowMicros
 let until=Infinity,group='',working=false
 for(let i=0;i<posts.workers.length;i++){
  const op=ops[posts.workers[i]!]!
  const atPost=op.currentRoom===op.room&&op.currentIndex===op.index
  if(op.group){
   if(group===op.group){if(working!==atPost)return}
   else{group=op.group;working=atPost}
  }
  if(atPost){
   const ts=op.timeStampMicros
   if(ts===undefined)return
   const n=op.nativeName,expiry=ts+((n==='歌蕾蒂娅'||n==='见行者')?HALF_HOUR_MICROS:TWO_HALF_HOUR_MICROS)
   if(expiry<now)return
   if(expiry<until)until=expiry
  }else{
   if(!op.isResting())return
   const cover=data.currentOperator(op.room,op.index)
   if(!cover||!op.replacement.includes(cover.name)||data.excludedCandidates.has(cover.name))return
   const mood=mowerDormCandidateMoodForOp(data,op)
   if(mood===undefined||!(mood<op.upperLimit))return
   if(trackValidity)until=recoveringUntil(op,now,until)
  }
 }
 for(let i=0;i<posts.residents.length;i++){
  const op=ops[posts.residents[i]!]!
  if(op.currentRoom!==op.room||op.currentIndex!==op.index)return
  const mood=mowerDormCandidateMoodForOp(data,op)
  if(mood!==undefined&&mood<op.upperLimit){
   if(trackValidity)until=recoveringUntil(op,now,until)
  }else if(!op.workaholic&&needRefresh25(op,now))return
 }
 return until
}

export function mowerCorrectionPlan(data:MowerSchedulingData,skipDorm=false,explicitSlots:ReadonlySet<string>=EMPTY_STRING_SET,pending:readonly MowerTask[]=EMPTY_TASKS,currentTask?:MowerTask,meta?:MowerCorrectionMeta):MowerTaskPlan {
 const plan:MowerTaskPlan={}
 let dormSuppressed=false,usedPending=false
 const alpha=data.alpha,opMap=data.operators,waiting=data.waitingRecoveryNames,hasWaiting=waiting.size>0
 const excluded=data.excludedCandidates,hasExcluded=excluded.size>0
 const busyNames=data.busyRestingNames,hasBusy=busyNames.size>0
 const hasBackupExplicit=data.backupExplicitTasks.length>0
 const nowMicros=data.nowMicros
 const dataPlan=data.plan
 // A group wait cap can expire before any physical bed deadline.
 const ordinary=alpha&&explicitSlots.size===0&&!hasBackupExplicit&&!hasWaiting&&!hasBusy&&!hasKeys(data.groupRecoveryFullMembers)
 const trackValidUntil=!!meta&&ordinary
 if(ordinary){
  const until=settledOrdinaryPosts(data,trackValidUntil)
  if(until!==undefined)return meta?admitCorrectionPlan(data,plan,pending,currentTask,meta,false,false,true,until):plan
 }
 let validUntilMicros=trackValidUntil?Infinity:-Infinity
 let {byRoom,epoch:posEpoch}=data.posRoomBuckets()
 for(const room in dataPlan){
  const names=dataPlan[room]!,isDorm=isDormRoom(room),nLen=names.length
  const bucket=byRoom.get(room)
  let actualRow:readonly (string|undefined)[]|undefined=bucket&&bucket.epoch===posEpoch?bucket.last:undefined
  for(let index=0;index<nLen;index++){
   const name=names[index]!
   if((hasWaiting&&waiting.has(name))||(alpha&&isDorm&&name==='Free'))continue
   let actual=actualRow!==undefined?(actualRow[index]??''):''
   if(actual===name){
    if(actual){
     if(opMap[actual])continue
     actualRow=data.currentRoomLast(room)
     const nextBuckets=data.posRoomBuckets();byRoom=nextBuckets.byRoom;posEpoch=nextBuckets.epoch
     actual=actualRow!==undefined?(actualRow[index]??''):''
     if(!actual){setSlot(plan,dataPlan,room,index,name);continue}
     if(actual===name)continue
    }else{
     setSlot(plan,dataPlan,room,index,name);continue
    }
   }else if(actual){
    if(!opMap[actual]){
     actualRow=data.currentRoomLast(room)
     const nextBuckets=data.posRoomBuckets();byRoom=nextBuckets.byRoom;posEpoch=nextBuckets.epoch
     actual=actualRow!==undefined?(actualRow[index]??''):''
     if(!actual){setSlot(plan,dataPlan,room,index,name);continue}
     if(actual===name)continue
    }
   }else{
    setSlot(plan,dataPlan,room,index,name);continue
   }
   if(name==='Free')continue
   const op=opMap[name]
   if(op){
    const rep=op.replacement
    if(rep.length&&(!hasExcluded||!excluded.has(actual))){
     let matched=false
     for(let r=0;r<rep.length;r++){if(rep[r]===actual){matched=true;break}}
     if(matched)continue
    }
   }
   setSlot(plan,dataPlan,room,index,name)
  }
 }
 // The train busy check also sees low-priority registrations.
 const ops=hasBusy?data.operatorList():data._roleList('primary'),opsLen=ops.length
 const hasMulti=alpha&&data.hasMultiGroup()
 let miss:MowerOperatorState[]|undefined
 let offDutyOps:MowerOperatorState[]|undefined
 let trainBusy=false
 for(let i=0;i<opsLen;i++){
  const op=ops[i]!
  const opRoom=op.room
  if(hasBusy&&opRoom==='train'&&busyNames.has(op.name))trainBusy=true
  if(op.operatorType!=='high')continue
  const curRoom=op.currentRoom
  const roomIsDorm=isDormRoom(opRoom)
  if(alpha&&!curRoom&&!op.workaholic&&!roomIsDorm&&(!hasBusy||!busyNames.has(op.name))){
   (offDutyOps??=[]).push(op)
  }
  if((hasWaiting&&waiting.has(op.name))||(hasMulti&&op.multiGroup)||(roomIsDorm&&op.group)||(op.restingPriority==='standby'&&!curRoom&&data.isStandby(op.name))||(hasBusy&&busyNames.has(op.name)))continue
  const isResting=isDormRoom(curRoom)
  let notValid:boolean
  if(isResting){
   if(alpha){
    const mood=mowerDormCandidateMoodForOp(data,op)
    if(mood!==undefined&&mood<op.upperLimit){
     notValid=false
     if(trackValidUntil&&validUntilMicros>-Infinity)validUntilMicros=recoveringUntil(op,nowMicros,validUntilMicros)
    }else if(hasBackupExplicit&&mowerCoveredRecoveryPending(data,op))notValid=false
    else if(op.workaholic)notValid=curRoom!==opRoom||op.currentIndex!==op.index
    else if(!roomIsDorm)notValid=op.mood===-1||op.mood===24
    else notValid=curRoom!==opRoom||op.currentIndex!==op.index||needRefresh25(op,nowMicros)
   }else{
    if(hasBackupExplicit&&mowerCoveredRecoveryPending(data,op))notValid=false
    else if(op.workaholic)notValid=curRoom!==opRoom||op.currentIndex!==op.index
    else if(!roomIsDorm)notValid=op.mood===-1||op.mood===24
    else notValid=curRoom!==opRoom||op.currentIndex!==op.index||needRefresh25(op,nowMicros)
   }
  }else if(!curRoom&&hasBackupExplicit&&mowerCoveredRecoveryPending(data,op)){
   notValid=false
  }else if(op.workaholic){
   notValid=curRoom!==opRoom||op.currentIndex!==op.index
  }else if(curRoom!==opRoom||op.currentIndex!==op.index){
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
  if(notValid)(miss??=[]).push(op)
 }
 if(miss)for(let i=0;i<miss.length;i++){
  const op=miss[i]!
  const opGroup=op.group
  if(opGroup){
   const memberNames=data.groupReadonly(opGroup)
   let groupResting:boolean
   if(alpha)groupResting=data.groupIsResting(opGroup)
   else{
    groupResting=false
    for(let j=0;j<memberNames.length;j++){
     const peer=opMap[memberNames[j]!]!
     if(!isDormRoom(peer.room)&&!mowerNotValid(data,peer)&&peer.isResting()){groupResting=true;break}
    }
   }
   if(groupResting&&(op.workaholic||(alpha&&op.restMoodLimit&&data.restMoodComplete(op.name))||(op.timeStampMicros!==undefined&&(op.currentMood(nowMicros)>=op.upperLimit||op.mood>=op.upperLimit))))continue
   if((!alpha||op.currentRoom!==op.room||op.currentIndex!==op.index)&&(!alpha||data.isGroupShiftAnchor(op))){
    for(let j=0;j<memberNames.length;j++){
     const peer=opMap[memberNames[j]!]!
     if((!hasWaiting||!waiting.has(peer.name))&&!(hasBackupExplicit&&mowerCoveredRecoveryPending(data,peer))&&!isDormRoom(peer.room)&&(peer.currentRoom!==peer.room||peer.currentIndex!==peer.index))setSlot(plan,dataPlan,peer.room,peer.index,peer.name)
    }
   }
  }
  setSlot(plan,dataPlan,op.room,op.index,op.name)
  const curIdx=op.currentIndex,curRoom=op.currentRoom
  if(curIdx!==-1&&curIdx!==op.index||curRoom&&curRoom!==op.room)setSlot(plan,dataPlan,curRoom,curIdx,dataPlan[curRoom]![curIdx]!)
 }
 let hasSingleGroupDorm=false
 for(const group of data.groupKeys()){
  const memberNames=data.groupReadonly(group),mLen=memberNames.length
  if(!mLen)continue
  if(mLen===1){
   const op=opMap[memberNames[0]!]!
   if(!(hasMulti&&op.multiGroup)&&isDormRoom(op.room))hasSingleGroupDorm=true
   continue
  }
  let coveredPending=false,hasWorking=false,hasOff=false
  for(let i=0;i<mLen;i++){
   const op=opMap[memberNames[i]!]!
   const roomIsDorm=isDormRoom(op.room)
   if(roomIsDorm&&!(hasMulti&&op.multiGroup))hasSingleGroupDorm=true
   const curRoom=op.currentRoom,opResting=isDormRoom(curRoom)
   if(hasBackupExplicit&&(!curRoom||opResting)&&mowerCoveredRecoveryPending(data,op)){coveredPending=true;hasSingleGroupDorm=true;break}
   if((hasWaiting&&waiting.has(op.name))||roomIsDorm||(alpha&&((hasMulti&&op.multiGroup)||op.workaholic||(op.restingPriority==='standby'&&data.canStandby(op)))))continue
   if(curRoom&&!opResting)hasWorking=true
   else hasOff=true
  }
  if(coveredPending||!hasWorking||!hasOff)continue
  for(let i=0;i<mLen;i++){
   const op=opMap[memberNames[i]!]!
   if((hasWaiting&&waiting.has(op.name))||isDormRoom(op.room)||(alpha&&((hasMulti&&op.multiGroup)||op.workaholic||(op.restingPriority==='standby'&&data.canStandby(op)))))continue
   const curRoom=op.currentRoom
   if(!curRoom||isDormRoom(curRoom))setSlot(plan,dataPlan,op.room,op.index,op.name)
  }
 }
 if(skipDorm)for(const room of Object.keys(plan))if(isDormRoom(room)&&plan[room]!.every(n=>n==='Free'||n==='Current')){delete plan[room];dormSuppressed=true}
 if(trainBusy)delete plan.train
 const required=activeGroupRecovery(data)
 preferMowerRestingReplacements(data,plan,required)
 if(alpha){
  if(hasSingleGroupDorm){
   alphaCorrectGroupDorms(data,plan)
  }else{
   for(const room of Object.keys(plan)){
    const names=plan[room]!
    let allCurrent=true
    for(let i=0;i<names.length;i++){if(names[i]!=='Current'){allCurrent=false;break}}
    if(allCurrent)delete plan[room]
   }
  }
  for(const room of Object.keys(plan))if(isDormRoom(room)){
   const names=plan[room]!
   let allCurrent=true
   for(let index=0;index<names.length;index++){
    const name=names[index]!
    const op=opMap[name]
    if(op&&op.restMoodLimit&&data.restMoodComplete(name)&&data.currentOperator(room,index)?.name!==name)names[index]='Current'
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
     explicit.push({room,index,name});if(!isPlaceholder(name))destinations.set(name,pos)
    }
   }
   for(const room of Object.keys(plan)){
    const names=plan[room]!
    for(let index=0;index<names.length;index++){
     const destination=destinations.get(names[index]!)
     if(destination!==undefined&&destination!==alphaPosition(room,index))names[index]='Current'
    }
   }
   for(let i=0;i<explicit.length;i++){const {room,index,name}=explicit[i]!;setSlot(plan,dataPlan,room,index,name)}
  }
  // Same-slot rereads remain in the correction but do not change group duty.
  let planNonEmpty=hasKeys(plan)
  if(planNonEmpty){
   const moving:MowerTaskPlan={}
   for(const room of Object.keys(plan)){
    const row=plan[room]!,nextRow=new Array<string>(row.length)
    for(let index=0;index<row.length;index++){
     const name=row[index]!
     nextRow[index]=(!isPlaceholder(name)&&data.currentOperator(room,index)?.name===name)?'Current':name
    }
    moving[room]=nextRow
   }
   if(!normalizeMowerSharedArrangement(data,plan,mowerArrangementGroupTransitions(data,moving),explicitSlots)){
    if(meta){meta.dormSuppressed=dormSuppressed;meta.empty=true;meta.usedPending=usedPending;meta.validUntilMicros=-Infinity}
    return {}
   }
   planNonEmpty=false
   for(const room of Object.keys(plan)){
    if(plan[room]!.every(n=>n==='Current'))delete plan[room]
    else planNonEmpty=true
   }
  }
  let offDuty:string[]|undefined,covered:string[]|undefined,displaced:MowerOperatorState[]|undefined
  if(!planNonEmpty){
   if(offDutyOps){
    for(let i=0;i<offDutyOps.length;i++){
     const op=offDutyOps[i]!
     const needsFull=op.restInFull||required.has(op.name)
     if(needsFull&&!(op.restMoodLimit&&data.restMoodComplete(op.name))){
      const mood=mowerDormCandidateMoodForOp(data,op)
      if(mood!==undefined&&mood<op.upperLimit)(offDuty??=[]).push(op.name)
      else if(trackValidUntil&&op.depletionRate!==0)validUntilMicros=-Infinity
     }else if(trackValidUntil&&needsFull&&op.depletionRate!==0){
      validUntilMicros=-Infinity
     }
     if(hasBackupExplicit&&mowerCoveredRecoveryPending(data,op))(covered??=[]).push(op.name)
    }
   }
  }else{
   for(let i=0;i<opsLen;i++){
    const op=ops[i]!
    if(op.operatorType!=='high'||op.workaholic||isDormRoom(op.room))continue
    if(hasBusy&&busyNames.has(op.name))continue
    const curRoom=op.currentRoom,isResting=isDormRoom(curRoom)
    const restingOrOff=!curRoom||isResting
    const needsFull=op.restInFull||required.has(op.name)
    if(needsFull&&restingOrOff&&!(op.restMoodLimit&&data.restMoodComplete(op.name))){
     const mood=mowerDormCandidateMoodForOp(data,op)
     if(mood!==undefined&&mood<op.upperLimit)(offDuty??=[]).push(op.name)
     else if(trackValidUntil&&op.depletionRate!==0)validUntilMicros=-Infinity
    }else if(trackValidUntil&&!curRoom&&needsFull&&op.depletionRate!==0){
     validUntilMicros=-Infinity
    }
    if(hasBackupExplicit&&mowerCoveredRecoveryPending(data,op))(covered??=[]).push(op.name)
    if(isResting){
     const planned=plan[curRoom]?.[op.currentIndex]
     if(planned!==undefined&&planned!=='Current'&&planned!==op.name&&!data.getDormByName(op.name)){
      const mood=mowerDormCandidateMoodForOp(data,op)
      if(mood!==undefined&&mood<op.upperLimit)(displaced??=[]).push(op)
     }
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
    for(const room of Object.keys(plan))if(!isDormRoom(room)){
     const row=plan[room]!
     for(let index=0;index<row.length;index++)if(departed.has(row[index]!))row[index]='Current'
    }
   }
   const completed=clonePlan(plan)
   if(completeMowerDepartedRecovery(data,completed,departed,pending.filter(task=>task!==currentTask),explicitSlots)){for(const room of Object.keys(plan))delete plan[room];Object.assign(plan,completed)}
   else if(displaced)for(let i=0;i<displaced.length;i++)setSlot(plan,dataPlan,displaced[i]!.currentRoom,displaced[i]!.currentIndex,'Current')
  }
  return admitCorrectionPlan(data,plan,pending,currentTask,meta,dormSuppressed,usedPending,trackValidUntil,validUntilMicros)
 }
 if(hasSingleGroupDorm)for(const group of data.groupKeys()){
  const members=data.groupReadonly(group),residents=members.map(n=>opMap[n]!).filter(op=>isDormRoom(op.room))
  const recalling=members.some(n=>{const op=opMap[n]!;return !isDormRoom(op.room)&&!op.workaholic&&requested(plan,op.room,op.index)===n})
  const resting=data.groupIsResting(group)&&!recalling
  const changes:{room:string;index:number;name:string}[]=[]
  for(const op of residents){
   const actual=data.currentOperator(op.room,op.index);let desired=op.name
   if(resting){
    const candidates=data.replacementCandidates(op)
    if(actual&&candidates.includes(actual.name)){candidates.splice(candidates.indexOf(actual.name),1);candidates.unshift(actual.name)}
    const reserved=new Set([...Object.entries(plan).flatMap(([room,names])=>names.filter((_,index)=>room!==op.room||index!==op.index)),...changes.map(c=>c.name)])
    desired=candidates.find(n=>{const cover=opMap[n]!;return !excluded.has(n)&&!reserved.has(n)&&!busyNames.has(n)&&cover.operatorType!=='high'&&(actual?.name===n||!mowerIsDormReplacement(data,n)&&(!cover.currentRoom||cover.isResting()))})??op.name
   }
   changes.push({room:op.room,index:op.index,name:desired})
  }
  for(const {room,index,name} of changes){const actual=data.currentOperator(room,index);if(!plan[room]&&actual?.name===name)continue;setSlot(plan,dataPlan,room,index,actual?.name===name?'Current':name)}
 }
 for(const room in plan)if(plan[room]!.every(n=>n==='Current'))delete plan[room]
 return admitCorrectionPlan(data,plan,pending,currentTask,meta,dormSuppressed,usedPending,trackValidUntil,validUntilMicros)
}
export function planMowerCorrection(data:MowerSchedulingData,queue:MowerTaskQueue,force=false,currentTask?:MowerTask,skipDorm=false,onSkip?:()=>void,options:MowerTaskSchedulingOptions={},meta?:MowerCorrectionMeta):MowerTask|undefined {
 const tasks=queue.tasks
 for(let i=0;i<tasks.length;i++)if(tasks[i]!.backupShiftActive)return undefined
 const plan=mowerCorrectionPlan(data,skipDorm,EMPTY_STRING_SET,tasks,currentTask,meta)
 let roomCount=0
 for(const _ in plan)roomCount++
 if(!roomCount)return undefined
 const next=queue.find({ignoreRunOrders:(options.adjustForRunOrders??data.adjustForRunOrders)===false}),off=queue.find({type:T.SHIFT_OFF})
 if(!force&&next&&roomCount*CORRECTION_GAP_MICROS>next.timeMicros-data.nowMicros||off&&!(force&&off===currentTask)){onSkip?.();return undefined}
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
 const required=activeGroupRecovery(data)
 const names=new Set([...mowerOffDutyFullRecoveryMembers(data,required)].filter(name=>{
  const op=data.operators[name]!,row=task.plan[op.room]
  return !data.busyRestingNames.has(name)&&row!==undefined&&op.index<row.length&&row[op.index]!=='Current'
 }))
 if(!names.size)return false
 const previous=JSON.stringify(task.plan)
 preferMowerRestingReplacements(data,task.plan,required)
 completeMowerDepartedRecovery(data,task.plan,names,pending.filter(other=>other!==task))
 if(JSON.stringify(task.plan)===previous)return false
 delete task.backupShiftIntent;delete task.backupShiftConditions
 task.groupShiftTransitions={};task.dormFillPlan={}
 return true
}

/** New observations invalidate a derived correction, but never an explicit or started arrangement. */
export function refreshMowerDerivedCorrection(data:MowerSchedulingData,task:MowerTask,pending:readonly MowerTask[]):boolean {
 if(!task.derivedCorrection||task.type!==T.SELF_CORRECTION||task.arrangementStarted||task.backupShiftActive||task.backupShiftIntent||task.backupShiftConditions||task.backupRefreshRules||task.backupExplicitSlots.size||task.productShiftLocked||task.productLockNames.size||task.productLockSlots.size||task.exhaustSupport||task.ordinaryCoordination||task.preferredReplacementRestore||task.dormRecoveryRestore.length||task.coordinationRequestNames.length||task.strictMoodLimit||task.advanceSupportSwap||task.arrangementRetryDueMicros!==undefined||task.arrangementRetryRoom!==undefined||task.arrangementRetryCount!==undefined||task.metadata)return false
 task.plan=mowerCorrectionPlan(data,task.correctionSkipDorm,EMPTY_STRING_SET,pending,task)
 task.groupShiftTransitions={};task.dormFillPlan={}
 delete task.previewReturnVeto
 return true
}
