import {planMowerPreferredReplacementRestore,mowerReplacementDependencyNames,mowerReplacementReservations} from './mowerReplacementCoordination'
import {mowerRestingBindingGroups,mowerSharedReplacements,normalizeMowerSharedArrangement} from './mowerSharedGroups'
import {mowerHeldRestGroups} from './mowerBackupGroupTasks'
import {mowerGroupRecoveryDeadline,mowerRecoveryMoodComplete,mowerObservedRecoveryDeadline} from './mowerGroupRecovery'
import {admitMowerDerivedTasks,type MowerDependencyReturnAdmission} from './mowerTaskDerivation'
// Mower b2d9ac8 scheduler_task.plan_metadata; recovery gap updated to ab0a4e5 (MIT, Copyright 2021 Nano).
import {hasObservedFullMood,hasRestingMood} from './mowerOperatorState'
import {projectMowerArrangements} from './mowerObservations'
import {alphaPosition,alphaRebalanceClosingDorms} from './mowerAlphaDorm'
import {generateMowerDormTasks,mergeMowerAlphaReleases,mowerArrangementResources,mowerAfterPendingArrangements,type MowerDormBatch,type MowerReturnTargets} from './mowerDormTasks'
import {MowerTask,MOWER_TASK_TYPES as T,toMowerMicros,isMowerRunOrderTask,type MowerTaskQueue,type MowerTaskPlan} from './mowerTaskQueue'
import type {MowerOperatorState} from './mowerOperatorState'
import type {MowerSchedulingData,MowerDormState} from './mowerSchedulingData'

function hasOwnKeys(obj:Record<string,unknown>|undefined):boolean {
 if(!obj)return false
 for(const _ in obj)return true
 return false
}
const ONE_HOUR_MICROS=toMowerMicros(1)
const EIGHT_MIN_MICROS=toMowerMicros(8/60)
const EMPTY_STRING_SET:ReadonlySet<string>=new Set()
const EMPTY_PENDING_TRANSITIONS:Record<string,boolean>=Object.freeze({})
const alphaMetaLastQueue=new WeakMap<MowerSchedulingData,MowerTaskQueue>()

interface AlphaMetadataCache {
 valid:boolean
 queue:MowerTaskQueue
 validFromMicros:number
 validUntilMicros:number
 posMutationEpoch:number
 idleDormRefreshEpoch:number
 idleDormSearchExhausted:boolean
 idleDormSearchStoppedAtMicros:number|undefined
 opCount:number
 exclSize:number
 exclItems:string[]
 resProdRepSize:number
 freeRoom:boolean
 mergeIntervalMinutes:number
 adjustForRunOrders:boolean|undefined
 groupRestInFullOnMoodGap:boolean
 groupMoodGapThresholdMinutes:number
 groupMoodGapMaxExtraWaitHours:number
 planCondLen:number
 planConds:boolean[]
 gsCount:number
 gsKeys:string[]
 gsVals:boolean[]
 dormCount:number
 dormNames:string[]
 dormTimes:(number|undefined)[]
 dormAutoFree:boolean[]
 groupDormCount:number
 groupDormNames:string[]
 groupDormTimes:(number|undefined)[]
 watchedCount:number
 wOps:MowerOperatorState[]
 wMood:number[]
 wStamp:(number|undefined)[]
 wRate:number[]
 wPred:boolean[]
 wUpper:number[]
 wRestLimit:boolean[]
 wReleaseLimit:(number|undefined)[]
 wFallback:string[]
 wObs:([string,number,number,number]|undefined)[]
 derivedCount:number
 derivedTasks:MowerTask[]
 derivedTimes:number[]
 retainedCount:number
 retainedTasks:MowerTask[]
 minReleaseTime:number
 postReleaseCount:number
 postReleaseTasks:MowerTask[]
 postReleaseTimes:number[]
}
const alphaMetaCacheMap=new WeakMap<MowerSchedulingData,AlphaMetadataCache>()

function sortTasksByTimeMicros(tasks:MowerTask[]):void {
 const len=tasks.length
 if(len<=1)return
 for(let i=1;i<len;i++){
  if(tasks[i-1]!.timeMicros>tasks[i]!.timeMicros){
   tasks.sort((a,b)=>a.timeMicros-b.timeMicros)
   return
  }
 }
}

function sortActiveKeepingRetained(queue:MowerTaskQueue):void {
 const tasks=queue.tasks,len=tasks.length
 if(len<=1)return
 let seenRetained=false,needFix=false,prevActiveTime=-Infinity
 for(let i=0;i<len;i++){
  const t=tasks[i]!
  if(t.retainsExecution){seenRetained=true;continue}
  if(seenRetained){needFix=true;break}
  if(t.timeMicros<prevActiveTime){needFix=true;break}
  prevActiveTime=t.timeMicros
 }
 if(!needFix)return
 const active:MowerTask[]=[],retained:MowerTask[]=[]
 for(let i=0;i<len;i++){const t=tasks[i]!;if(t.retainsExecution)retained.push(t);else active.push(t)}
 sortTasksByTimeMicros(active)
 queue.tasks=[...active,...retained]
}
function isInertRetainedTask(t:MowerTask):boolean {
 if(t.backupShiftActive||t.productShiftLocked||t.backupGroupRequest)return false
 if(t.type===T.RELEASE_DORM||t.type===T.FILL_DORM)return false
 for(const _ in t.groupShiftExpected)return false
 for(const _ in t.plan)return false
 return true
}
function isAlphaMetaCacheHit(c:AlphaMetadataCache,actual:MowerSchedulingData,queue:MowerTaskQueue):boolean {
 if(!c.valid||c.queue!==queue)return false
 const now=actual.nowMicros
 if(now<c.validFromMicros||now>=c.validUntilMicros)return false
 if(actual.posMutationEpoch!==c.posMutationEpoch||actual.idleDormRefreshEpoch!==c.idleDormRefreshEpoch)return false
 if(actual.idleDormSearchExhausted!==c.idleDormSearchExhausted||actual.idleDormSearchStoppedAtMicros!==c.idleDormSearchStoppedAtMicros)return false
 if(actual.groupMoodGapExclusions.length||actual.waitingRecoveryNames.size||actual.busyRestingNames.size||actual.backupGroupTasks.length||actual.dormMoodEstimates.size||actual.reservedProductReplacements.size!==c.resProdRepSize)return false
 if(actual.excludedCandidates.size!==c.exclSize)return false
 if(c.exclSize){
  const excl=actual.excludedCandidates,items=c.exclItems
  for(let i=0;i<c.exclSize;i++)if(!excl.has(items[i]!))return false
 }
 if(actual.freeRoom!==c.freeRoom||actual.mergeIntervalMinutes!==c.mergeIntervalMinutes||actual.adjustForRunOrders!==c.adjustForRunOrders)return false
 if(actual.groupRestInFullOnMoodGap!==c.groupRestInFullOnMoodGap||actual.groupMoodGapThresholdMinutes!==c.groupMoodGapThresholdMinutes||actual.groupMoodGapMaxExtraWaitHours!==c.groupMoodGapMaxExtraWaitHours)return false
 const pc=actual.planConditions
 if(pc.length!==c.planCondLen)return false
 for(let i=0;i<pc.length;i++)if(pc[i]!==c.planConds[i])return false
 const gs=actual.groupShiftState
 let gsCount=0
 for(const _ in gs)gsCount++
 if(gsCount!==c.gsCount)return false
 for(let i=0;i<c.gsCount;i++)if(gs[c.gsKeys[i]!]!==c.gsVals[i])return false
 if(actual.operatorList().length!==c.opCount)return false
 const dorms=actual.dorms
 if(dorms.length!==c.dormCount)return false
 for(let i=0;i<dorms.length;i++){
  const b=dorms[i]!
  if(b.name!==c.dormNames[i]||b.timeMicros!==c.dormTimes[i]||b.autoFree!==c.dormAutoFree[i])return false
 }
 const groupDorms=actual.groupDorms
 if(groupDorms.length!==c.groupDormCount)return false
 for(let i=0;i<groupDorms.length;i++){
  const b=groupDorms[i]!
  if(b.name!==c.groupDormNames[i]||b.timeMicros!==c.groupDormTimes[i])return false
 }
 const wOps=c.wOps
 for(let i=0;i<c.watchedCount;i++){
  const op=wOps[i]!
  if(op.mood!==c.wMood[i]||op.timeStampMicros!==c.wStamp[i]||op.depletionRate!==c.wRate[i]||op.moodIsPrediction!==c.wPred[i]||op.upperLimit!==c.wUpper[i]||op.restMoodLimit!==c.wRestLimit[i]||op.restMoodReleaseLimit!==c.wReleaseLimit[i]||op.dormMoodFallback!==c.wFallback[i]||op.dormRecoveryObservation!==c.wObs[i])return false
 }
 const tasks=queue.tasks,tLen=tasks.length
 const dLen=c.derivedCount,dTasks=c.derivedTasks,dTimes=c.derivedTimes
 const rLen=c.retainedCount,rTasks=c.retainedTasks
 const minRel=c.minReleaseTime,splitOrders=actual.adjustForRunOrders===false
 const pLen=c.postReleaseCount,pTasks=c.postReleaseTasks,pTimes=c.postReleaseTimes
 let matchedDerived=0,matchedPost=0,matchedRetained=0
 for(let i=0;i<tLen;i++){
  const t=tasks[i]!
  if(t.backupShiftActive||t.productShiftLocked||t.backupGroupRequest)return false
  for(const _ in t.groupShiftExpected)return false
  if(t.retainsExecution){
   if(t.type===T.RELEASE_DORM||t.type===T.FILL_DORM)return false
   for(const _ in t.plan)return false
   let found=false
   for(let j=0;j<rLen;j++){if(rTasks[j]===t){found=true;break}}
   if(!found)return false
   matchedRetained++
   continue
  }
  const type=t.type
  if(type===T.SHIFT_ON||type===T.RELEASE_DORM){
   let found=false
   for(let j=0;j<dLen;j++){if(dTasks[j]===t&&dTimes[j]===t.timeMicros){found=true;break}}
   if(!found)return false
   matchedDerived++
   continue
  }
  if((type===T.SELF_CORRECTION||type===T.RE_ORDER)&&!t.executionFailure){
   for(const _ in t.plan)return false
  }
  if(type===T.FILL_DORM&&!t.dormRecoveryRestore.length)return false
  if(minRel!==Infinity&&t.timeMicros>=minRel&&!(splitOrders&&isMowerRunOrderTask(t))){
   let found=false
   for(let j=0;j<pLen;j++){if(pTasks[j]===t&&pTimes[j]===t.timeMicros){found=true;break}}
   if(!found)return false
   matchedPost++
  }
 }
 return matchedDerived===dLen&&matchedPost===pLen&&matchedRetained===rLen
}

function captureAlphaMetaCache(actual:MowerSchedulingData,queue:MowerTaskQueue,now:number):void {
 let validUntilMicros=Infinity
 if(actual.idleDormSearchExhausted&&actual.idleDormSearchStoppedAtMicros!==undefined){
  const until=actual.idleDormSearchStoppedAtMicros+ONE_HOUR_MICROS
  if(until<=now){if(now+1<validUntilMicros)validUntilMicros=now+1}
  else if(until<validUntilMicros)validUntilMicros=until
 }
 const actualOps=actual.operators
 const dorms=actual.dorms,groupDorms=actual.groupDorms,hasGroupDorms=groupDorms.length>0
 const savedPending=actual.pendingGroupTransitions
 const swappedPending=hasOwnKeys(savedPending)
 if(swappedPending)actual.pendingGroupTransitions=EMPTY_PENDING_TRANSITIONS
 try {
  for(let i=0;i<dorms.length;i++){
   const b=dorms[i]!
   if(!b.name)continue
   const isGroupDorm=hasGroupDorms&&groupDorms.includes(b)
   if(!isGroupDorm&&!actual.effectiveFreeSlot(b))continue
   const op=actualOps[b.name]
   if(!op)continue
   const isHigh=op.isHigh()
   const freeEligible=actual.freeRoom&&!op.restMoodLimit&&!actual.skipIdleDormRelease(op.name)
   if(!isHigh&&!freeEligible)continue
   if(b.timeMicros!==undefined){
    if(b.timeMicros<=now){if(now+1<validUntilMicros)validUntilMicros=now+1}
    else if(b.timeMicros<validUntilMicros)validUntilMicros=b.timeMicros
    if(isHigh&&(!op.restInFull||!!op.group)){
     const ordClamp=b.timeMicros-EIGHT_MIN_MICROS+1_000_000
     if(ordClamp<=now){if(now+1<validUntilMicros)validUntilMicros=now+1}
     else if(ordClamp<validUntilMicros)validUntilMicros=ordClamp
    }
   }
   if(freeEligible&&hasObservedFullMood(op)){
    if(now+1<validUntilMicros)validUntilMicros=now+1
   }
  }
 }finally{
  if(swappedPending)actual.pendingGroupTransitions=savedPending
 }
 if(hasGroupDorms){
  for(let i=0;i<groupDorms.length;i++){
   const b=groupDorms[i]!
   if(!b.name||b.timeMicros===undefined)continue
   if(b.timeMicros<=now){if(now+1<validUntilMicros)validUntilMicros=now+1}
   else if(b.timeMicros<validUntilMicros)validUntilMicros=b.timeMicros
   const op=actualOps[b.name]
   if(op&&op.isHigh()&&(!op.restInFull||!!op.group)){
    const ordClamp=b.timeMicros-EIGHT_MIN_MICROS+1_000_000
    if(ordClamp<=now){if(now+1<validUntilMicros)validUntilMicros=now+1}
    else if(ordClamp<validUntilMicros)validUntilMicros=ordClamp
   }
  }
 }
 if(validUntilMicros>now+1&&actual.groupMoodGapMaxExtraWaitHours>0){
  const extra=toMowerMicros(actual.groupMoodGapMaxExtraWaitHours)
  const grrm=actual.groupRecoveryReturnMicros
  for(const g in grrm){
   const cap=grrm[g]!+extra
   if(cap>now&&cap<validUntilMicros)validUntilMicros=cap
  }
 }
 const tasks=queue.tasks
 let minReleaseTime=Infinity
 for(let i=0;i<tasks.length;i++){
  const t=tasks[i]!
  if(t.backupShiftActive||t.productShiftLocked||t.backupGroupRequest){validUntilMicros=-Infinity;break}
  if(t.retainsExecution){if(!isInertRetainedTask(t)){validUntilMicros=-Infinity;break}continue}
  if(t.type===T.SHIFT_ON||t.type===T.RELEASE_DORM){
   if(t.timeMicros<=now){if(now+1<validUntilMicros)validUntilMicros=now+1}
   else if(t.timeMicros<validUntilMicros)validUntilMicros=t.timeMicros
   if(t.type===T.RELEASE_DORM){
    const rs=t.releaseStartMicros??t.timeMicros
    if(rs<minReleaseTime)minReleaseTime=rs
   }
  }
 }
 const ops=actual.operatorList()
 let c=alphaMetaCacheMap.get(actual)
 if(validUntilMicros<=now){if(c)c.valid=false;return}
 if(!c){
  c={
   valid:false,queue,validFromMicros:now,validUntilMicros,
   posMutationEpoch:0,idleDormRefreshEpoch:0,idleDormSearchExhausted:false,idleDormSearchStoppedAtMicros:undefined,
   opCount:0,exclSize:0,exclItems:[],resProdRepSize:0,freeRoom:false,mergeIntervalMinutes:0,adjustForRunOrders:undefined,
   groupRestInFullOnMoodGap:false,groupMoodGapThresholdMinutes:0,groupMoodGapMaxExtraWaitHours:0,
   planCondLen:0,planConds:[],gsCount:0,gsKeys:[],gsVals:[],
   dormCount:0,dormNames:[],dormTimes:[],dormAutoFree:[],
   groupDormCount:0,groupDormNames:[],groupDormTimes:[],
   watchedCount:0,wOps:[],wMood:[],wStamp:[],wRate:[],wPred:[],wUpper:[],wRestLimit:[],wReleaseLimit:[],wFallback:[],wObs:[],
   derivedCount:0,derivedTasks:[],derivedTimes:[],retainedCount:0,retainedTasks:[],minReleaseTime:Infinity,
   postReleaseCount:0,postReleaseTasks:[],postReleaseTimes:[],
  }
  alphaMetaCacheMap.set(actual,c)
 }
 let wCount=0
 const wOps=c.wOps,wMood=c.wMood,wStamp=c.wStamp,wRate=c.wRate,wPred=c.wPred,wUpper=c.wUpper,wRestLimit=c.wRestLimit,wReleaseLimit=c.wReleaseLimit,wFallback=c.wFallback,wObs=c.wObs
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(op.currentRoom?!op.isResting():!op.isHigh())continue
  const ts=op.timeStampMicros,rate=op.depletionRate
  if(ts!==undefined&&rate!==0){
   const pred=op.mood-rate*(now-ts)/3_600_000_000
   if(rate<0){
    // Extrapolated mood increases with time; once pred > 24, currentMood stays constant at op.mood.
    if(pred<0){
     if(now+1<validUntilMicros)validUntilMicros=now+1
    }else if(pred<=24){
     if(pred<op.upperLimit){
      const cross=ts+Math.floor((op.mood-op.upperLimit)/rate*3_600_000_000)
      const lim=cross>now?cross:now+1
      if(lim<validUntilMicros)validUntilMicros=lim
     }
     const cross24=ts+Math.floor((op.mood-24)/rate*3_600_000_000)
     const lim24=cross24>now?cross24:now+1
     if(lim24<validUntilMicros)validUntilMicros=lim24
    }
   }else{
    // Extrapolated mood decreases with time; once pred < 0, currentMood stays constant at op.mood.
    if(pred>24){
     if(now+1<validUntilMicros)validUntilMicros=now+1
    }else if(pred>=0){
     if(pred>=op.upperLimit){
      const cross=ts+Math.floor((op.mood-op.upperLimit)/rate*3_600_000_000)
      const lim=cross>now?cross:now+1
      if(lim<validUntilMicros)validUntilMicros=lim
     }
     if(pred>=24&&now+1<validUntilMicros)validUntilMicros=now+1
     const cross0=ts+Math.floor(op.mood/rate*3_600_000_000)
     const lim0=cross0>now?cross0:now+1
     if(lim0<validUntilMicros)validUntilMicros=lim0
    }
   }
  }
  wOps[wCount]=op;wMood[wCount]=op.mood;wStamp[wCount]=ts;wRate[wCount]=rate;wPred[wCount]=op.moodIsPrediction
  wUpper[wCount]=op.upperLimit;wRestLimit[wCount]=op.restMoodLimit;wReleaseLimit[wCount]=op.restMoodReleaseLimit
  wFallback[wCount]=op.dormMoodFallback;wObs[wCount]=op.dormRecoveryObservation
  wCount++
 }
 if(wOps.length>wCount)wOps.length=wCount
 if(validUntilMicros<=now){c.valid=false;return}
 c.valid=true;c.queue=queue;c.validFromMicros=now;c.validUntilMicros=validUntilMicros
 c.posMutationEpoch=actual.posMutationEpoch;c.idleDormRefreshEpoch=actual.idleDormRefreshEpoch
 c.idleDormSearchExhausted=actual.idleDormSearchExhausted;c.idleDormSearchStoppedAtMicros=actual.idleDormSearchStoppedAtMicros
 c.opCount=ops.length
 const excl=actual.excludedCandidates
 c.exclSize=excl.size
 if(c.exclSize){
  let ei=0
  for(const name of excl)c.exclItems[ei++]=name
  if(c.exclItems.length>ei)c.exclItems.length=ei
 }
 c.resProdRepSize=actual.reservedProductReplacements.size
 c.freeRoom=actual.freeRoom;c.mergeIntervalMinutes=actual.mergeIntervalMinutes;c.adjustForRunOrders=actual.adjustForRunOrders
 c.groupRestInFullOnMoodGap=actual.groupRestInFullOnMoodGap;c.groupMoodGapThresholdMinutes=actual.groupMoodGapThresholdMinutes;c.groupMoodGapMaxExtraWaitHours=actual.groupMoodGapMaxExtraWaitHours
 const pc=actual.planConditions
 c.planCondLen=pc.length
 for(let i=0;i<pc.length;i++)c.planConds[i]=pc[i]!
 const gs=actual.groupShiftState
 let gsCount=0
 for(const k in gs){c.gsKeys[gsCount]=k;c.gsVals[gsCount]=gs[k]!;gsCount++}
 c.gsCount=gsCount
 c.dormCount=dorms.length
 for(let i=0;i<dorms.length;i++){const b=dorms[i]!;c.dormNames[i]=b.name;c.dormTimes[i]=b.timeMicros;c.dormAutoFree[i]=b.autoFree}
 c.groupDormCount=groupDorms.length
 for(let i=0;i<groupDorms.length;i++){const b=groupDorms[i]!;c.groupDormNames[i]=b.name;c.groupDormTimes[i]=b.timeMicros}
 c.watchedCount=wCount
 let dCount=0,pCount=0,rCount=0
 const splitOrders=actual.adjustForRunOrders===false
 for(let i=0;i<tasks.length;i++){
  const t=tasks[i]!
  if(t.retainsExecution){c.retainedTasks[rCount++]=t;continue}
  if(t.type===T.SHIFT_ON||t.type===T.RELEASE_DORM){c.derivedTasks[dCount]=t;c.derivedTimes[dCount]=t.timeMicros;dCount++}
  else if(minReleaseTime!==Infinity&&t.timeMicros>=minReleaseTime&&!(splitOrders&&isMowerRunOrderTask(t))){c.postReleaseTasks[pCount]=t;c.postReleaseTimes[pCount]=t.timeMicros;pCount++}
 }
 if(c.derivedTasks.length>dCount)c.derivedTasks.length=dCount
 if(c.postReleaseTasks.length>pCount)c.postReleaseTasks.length=pCount
 if(c.retainedTasks.length>rCount)c.retainedTasks.length=rCount
 c.derivedCount=dCount;c.retainedCount=rCount;c.minReleaseTime=minReleaseTime;c.postReleaseCount=pCount
}
function hasClosingAutoFreeDorm(data:MowerSchedulingData,plan:MowerTaskPlan):boolean {
 const dorms=data.dorms
 let hasAutoFree=false
 for(let i=0;i<dorms.length;i++){if(dorms[i]!.autoFree){hasAutoFree=true;break}}
 if(!hasAutoFree)return false
 for(const room in plan){
  const row=plan[room]!,planRow=data.plan[room]
  if(!planRow)continue
  for(let index=0;index<row.length;index++){
   const name=row[index]!
   if(name===''||name==='Current'||name==='Free'||planRow[index]!==name)continue
   for(let i=0;i<dorms.length;i++){
    const b=dorms[i]!
    if(b.autoFree&&b.position[0]===room&&b.position[1]===index)return true
   }
  }
 }
 return false
}

function hasPreferredRestoreCandidate(actual:MowerSchedulingData):boolean {
 const indices=actual._ordinaryRoster()?.preferred,ops=actual.operatorList(),opMap=actual.operators,busy=actual.busyRestingNames,excl=actual.excludedCandidates,resProd=actual.reservedProductReplacements
 const hasBusy=busy.size>0,hasExcl=excl.size>0,hasResProd=resProd.size>0
 for(let i=0,len=indices?.length??ops.length;i<len;i++){
  const owner=ops[indices?indices[i]!:i]!
  if(!owner.isHigh()||(!owner.multiGroup&&owner.replacement.length<=1)||(owner.currentRoom&&!owner.isResting())||(owner.room.charCodeAt(0)===100&&owner.room.startsWith('dorm'))||(hasBusy&&busy.has(owner.name)))continue
  const current=actual.currentOperator(owner.room,owner.index)
  if(!current||(hasBusy&&busy.has(current.name))||(hasExcl&&excl.has(current.name))||(hasResProd&&resProd.has(current.name)))continue
  const ordered=owner.multiGroup?mowerSharedReplacements(owner,mowerRestingBindingGroups(actual,owner)):owner.replacement
  const index=ordered.indexOf(current.name)
  if(index<=0)continue
  for(let k=0;k<index;k++){
   const prefName=ordered[k]!
   if((hasBusy&&busy.has(prefName))||(hasExcl&&excl.has(prefName))||(hasResProd&&resProd.has(prefName)))continue
   const prefOp=opMap[prefName]
   if(prefOp&&(!prefOp.currentRoom||prefOp.isResting()))return true
  }
 }
 return false
}

export function planMowerAlphaMetadata(actual:MowerSchedulingData,queue:MowerTaskQueue,limited:MowerTask[],dependencyReturn?:MowerDependencyReturnAdmission):void {
 if(!limited.length){
  const cached=alphaMetaCacheMap.get(actual)
  if(cached&&isAlphaMetaCacheHit(cached,actual,queue)){
   if(cached.retainedCount)sortActiveKeepingRetained(queue)
   else sortTasksByTimeMicros(queue.tasks)
   return
  }
 }
 // Partial execution keeps its confirmed destinations and the untouched ordinary
 // queue. Personal upper-limit departures still follow actual bed observations.
 const tasks=queue.tasks
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  if(!task.executionFailure&&(task.backupShiftActive||hasOwnKeys(task.groupShiftExpected))){
   queue.tasks=tasks.filter(t=>!t.strictMoodLimit)
   if(limited.length)queue.tasks.push(...limited)
   const prev=alphaMetaCacheMap.get(actual);if(prev)prev.valid=false
   return
  }
 }
 for(let i=0;i<actual.groupMoodGapExclusions.length;i++){const group=actual.groupMoodGapExclusions[i]!;delete actual.groupRecoveryFullMembers[group];delete actual.groupRecoveryReturnMicros[group]}
 actual.refreshIdleDormSearch()
 let names:Set<string>|undefined,slots:Set<string>|undefined,groups:Set<string>|undefined
 const existing:MowerReturnTargets={}
 let hasActiveCondition=false
 for(let i=0;i<actual.planConditions.length;i++){if(actual.planConditions[i]){hasActiveCondition=true;break}}
 let hasPreviousReturns=false
 const actualOps=actual.operators
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  if(task.productShiftLocked){
   if(task.productLockNames.size){
    names??=new Set()
    for(const n of task.productLockNames){names.add(n);const g=actualOps[n]?.group;if(g)(groups??=new Set()).add(g)}
   }
   if(task.productLockSlots.size){
    slots??=new Set()
    for(const s of task.productLockSlots)slots.add(s)
   }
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
   if(!task.productShiftLocked)hasPreviousReturns=true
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
 const useActual=!pending.length
 const savedPendingTransitions=actual.pendingGroupTransitions
 const swappedPending=useActual&&hasOwnKeys(savedPendingTransitions)
 const data=useActual?actual:projectMowerArrangements(actual,pending.length===1?[pending[0]!.plan]:pending.map(t=>t.plan)),now=data.nowMicros
 const held=data.backupGroupTasks.length?mowerHeldRestGroups(data):EMPTY_STRING_SET
 const dataOps=data.operators
 const dataFreeRoom=data.freeRoom
 const dataHasMultiGroup=data.hasMultiGroup()
 // Known bed times do not need historical returns. Resolve the old queue only
 // on demand, comparing the original position version to the projected one.
 let previousReturns:Map<string,number|undefined>|undefined
 const previousReturnTime=(name:string)=>{
  if(!hasPreviousReturns)return undefined
  if(!previousReturns){
   previousReturns=new Map()
   for(let i=0;i<tasks.length;i++){
    const task=tasks[i]!
    if(task.type!==T.SHIFT_ON||task.productShiftLocked)continue
    for(const room of Object.keys(task.plan)){
     if(room.startsWith('dorm'))continue
     const row=task.plan[room]!
     for(let j=0;j<row.length;j++){
      const worker=row[j]!,op=actualOps[worker]
      if(!op||op.currentRoom&&!op.isResting())continue
      const version=task.recoveryPositionVersions[worker]??op.dormPositionVersion
      // A stale later entry must still override an earlier valid one.
      previousReturns.set(worker,version===dataOps[worker]?.dormPositionVersion?task.timeMicros:undefined)
     }
    }
   }
  }
  return previousReturns.get(name)
 }
 const normalReturnTime=(beds:MowerDormState[]):number|undefined=>{
  let minKnown=Infinity
  for(let i=0;i<beds.length;i++){const t=beds[i]!.timeMicros;if(t!==undefined&&t<minKnown)minKnown=t}
  if(minKnown!==Infinity)return minKnown
  if(!hasPreviousReturns)return undefined
  let minPrev=Infinity
  for(let i=0;i<beds.length;i++){const due=previousReturnTime(beds[i]!.name);if(due!==undefined&&due<minPrev)minPrev=due}
  // generateMowerDormTasks applies the ordinary eight-minute lead once.
  return minPrev!==Infinity?minPrev+EIGHT_MIN_MICROS:undefined
 }

 const waitingForActualGroup=(name:string)=>{const op=actualOps[name];return !!op?.independentRest&&mowerRestingBindingGroups(actual,op).length>0}
 const grouped=new Map<string,MowerDormState[]>(),free:MowerDormState[]=[]
 const hasSlots=!!slots?.size,hasNames=!!names?.size,hasGroups=!!groups?.size
 const dorms=data.dorms,groupDorms=data.groupDorms,hasGroupDorms=groupDorms.length>0
 let batches:Map<number,MowerDormBatch>|undefined
 const add=(time:number,beds:MowerDormState[],full:boolean)=>{const map=batches??=new Map();const previous=map.get(time);if(previous){for(let i=0;i<beds.length;i++)previous.dorms.push(beds[i]!);previous.restInFull=!!(previous.restInFull||full)}else map.set(time,{timeMicros:time,dorms:beds.slice(),restInFull:full})}
 const addSingle=(time:number,bed:MowerDormState,full:boolean)=>{const map=batches??=new Map();const previous=map.get(time);if(previous){previous.dorms.push(bed);previous.restInFull=!!(previous.restInFull||full)}else map.set(time,{timeMicros:time,dorms:[bed],restInFull:full})}
 let nonRestingRecoveryBackup:Map<string,[string[]|undefined,number|undefined]>|undefined
 const snapshotNonRestingRecovery=(group:string)=>{
  if(!useActual||nonRestingRecoveryBackup?.has(group)||actual.groupIsResting(group))return
  ;(nonRestingRecoveryBackup??=new Map()).set(group,[actual.groupRecoveryFullMembers[group]?.slice(),actual.groupRecoveryReturnMicros[group]])
 }
 let recoveryCache:Map<string,{requiredNames:string[];timeMicros:number|undefined}>|undefined
 const getGroupRecovery=(group:string)=>{
  let rec=recoveryCache?.get(group)
  if(rec===undefined){
   snapshotNonRestingRecovery(group)
   rec=mowerGroupRecoveryDeadline(data,group)
   ;(recoveryCache??=new Map()).set(group,rec)
  }
  return rec
 }
 const priority:MowerDormState[]=[],ordinary:MowerDormState[]=[],fallback:MowerDormState[]=[]
 if(swappedPending)actual.pendingGroupTransitions=EMPTY_PENDING_TRANSITIONS
 try {
 const visitDorm=(bed:MowerDormState,isGroupDorm:boolean,isRegularDorm:boolean)=>{
  if(!bed.name)return
  const op=dataOps[bed.name]
  if(!op||(!isGroupDorm&&!data.effectiveFreeSlot(bed))||(hasNames&&names!.has(op.name))||(hasGroups&&groups!.has(op.group))||(hasSlots&&slots!.has(alphaPosition(bed.position[0],bed.position[1]))))return
  if(!waitingForActualGroup(op.name)&&(op.hasNormalShift||op.independentRest)&&(!op.group||data.isGroupShiftAnchor(op)||op.isHigh()&&!op.workaholic&&!op.room.startsWith('dorm')&&data.groupRecoveryFullMembers[op.group]?.includes(op.name))){
   let list=grouped.get(op.group)
   if(!list){list=[];grouped.set(op.group,list)}
   list.push(bed)
  }
  if(dataFreeRoom&&isRegularDorm&&!op.restMoodLimit&&!data.skipIdleDormRelease(op.name))free.push(bed)
 }
 for(let i=0;i<dorms.length;i++){
  const bed=dorms[i]!
  if(bed.name)visitDorm(bed,hasGroupDorms&&groupDorms.includes(bed),true)
 }
 if(hasGroupDorms){
  for(let i=0;i<groupDorms.length;i++){
   const bed=groupDorms[i]!
   if(bed.name)visitDorm(bed,true,dorms.includes(bed))
  }
 }
 for(const [group,beds] of grouped){
  if(held.has(group))continue
  priority.length=0;ordinary.length=0;fallback.length=0
  for(let i=0;i<beds.length;i++){
   const b=beds[i]!,op=dataOps[b.name]!
   if((!op.hasNormalShift&&!op.independentRest)||!op.isHigh())continue
   if(op.restingPriority==='high')priority.push(b)
   if(op.restingPriority!=='standby')ordinary.push(b)
   if(!(group&&data.canStandby(op)))fallback.push(b)
  }
  const high=priority.length?priority:ordinary.length?ordinary:fallback
  if(group){
   const recovery=getGroupRecovery(group)
   let recTime=recovery.timeMicros
   if(hasPreviousReturns&&recovery.requiredNames.length){
    let maxPrev=-Infinity
    for(let i=0;i<recovery.requiredNames.length;i++){
     const name=recovery.requiredNames[i]!,op=dataOps[name]!,due=previousReturnTime(name)
     if(due!==undefined&&due>maxPrev&&!mowerRecoveryMoodComplete(data,op)&&mowerObservedRecoveryDeadline(data,op)===undefined)maxPrev=due
    }
    if(maxPrev!==-Infinity)recTime=recTime===undefined?maxPrev:Math.max(maxPrev,recTime)
   }
   if(!useActual&&data.groupRecoveryFullMembers[group]&&data.groupIsResting(group)&&actual.groupIsResting(group)){actual.groupRecoveryFullMembers[group]=data.groupRecoveryFullMembers[group]!.slice();if(data.groupRecoveryReturnMicros[group]!==undefined)actual.groupRecoveryReturnMicros[group]=data.groupRecoveryReturnMicros[group]!}
   if(recTime!==undefined){
    add(recTime,high.length?high:beds.filter(b=>dataOps[b.name]!.isHigh()),true)
    continue
   }
   const ordinaryDue=normalReturnTime(high)
   if(ordinaryDue!==undefined)add(ordinaryDue,high,false)
  }
  if(high.length&&!group)for(let i=0;i<high.length;i++){
   const b=high[i]!,full=dataOps[b.name]!.restInFull
   let due:number|undefined
   if(full){due=b.timeMicros??previousReturnTime(b.name)}
   else if(b.timeMicros!==undefined){due=b.timeMicros}
   else if(hasPreviousReturns){const p=previousReturnTime(b.name);if(p!==undefined)due=p+EIGHT_MIN_MICROS}
   if(due!==undefined)addSingle(due,b,full)
  }
 }
 let releases:Map<number,MowerDormBatch>|undefined
 if(dataFreeRoom&&free.length){
  for(let i=0;i<free.length;i++){const b=free[i]!,op=dataOps[b.name]!,observed=hasObservedFullMood(op);if(b.timeMicros===undefined&&!observed)continue;const time=observed?now:b.timeMicros!;const map=releases??=new Map(),previous=map.get(time);if(previous)previous.dorms.push(b);else map.set(time,{timeMicros:time,dorms:[b],restInFull:null})}
 }
 const allBatches:MowerDormBatch[]=[]
 if(batches)for(const b of batches.values())allBatches.push(b)
 if(releases)for(const r of releases.values())allBatches.push(r)
 let generated:MowerTask[]=[]
 if(allBatches.length){
  const rawGenerated=generateMowerDormTasks(allBatches,data,existing,pending)
  if(swappedPending)actual.pendingGroupTransitions=savedPendingTransitions
  generated=admitMowerDerivedTasks(actual,queue.tasks,rawGenerated,dependencyReturn)
  if(swappedPending)actual.pendingGroupTransitions=EMPTY_PENDING_TRANSITIONS
 }
 if(generated.length)queue.tasks.push(...generated)
 let returning:Set<string>|undefined
 const opList=data._roleList('workers'),busyResting=data.busyRestingNames,hasBusyResting=busyResting.size>0
 for(let i=0;i<opList.length;i++){
  const op=opList[i]!
  if(op.currentRoom||!op.isHigh()||(op.room.charCodeAt(0)===100&&op.room.startsWith('dorm'))||(op.group&&data.canStandby(op))||(!op.hasNormalShift&&(!op.independentRest||mowerRestingBindingGroups(data,op).length))||waitingForActualGroup(op.name))continue
  const recovery=op.group?getGroupRecovery(op.group):undefined
  const strict=!!recovery?.requiredNames.length||recovery?.timeMicros!==undefined
  const recoveredPrimaryGroup=!!op.group&&data.groupRestInFullOnMoodGap&&data.groupIsResting(op.group)&&hasObservedFullMood(op)&&!op.moodIsPrediction
  if(!(recoveredPrimaryGroup||data.restMoodComplete(op.name)||op.independentRest&&hasRestingMood(op,now)&&op.currentMood(now)>=op.upperLimit||strict&&hasObservedFullMood(op)))continue
  if(!useActual&&op.group&&data.groupRecoveryFullMembers[op.group]&&data.groupIsResting(op.group)&&actual.groupIsResting(op.group)){actual.groupRecoveryFullMembers[op.group]=data.groupRecoveryFullMembers[op.group]!.slice();if(data.groupRecoveryReturnMicros[op.group]!==undefined)actual.groupRecoveryReturnMicros[op.group]=data.groupRecoveryReturnMicros[op.group]!}
  if(strict&&recovery!.timeMicros===undefined)continue
  let members:readonly string[]
  if(op.group){
   const raw=data.shiftGroupMembersReadonly(op.group)
   if(dataHasMultiGroup){
    const filtered:string[]=[]
    for(let j=0;j<raw.length;j++){const n=raw[j]!;if(!dataOps[n]!.independentRest)filtered.push(n)}
    members=filtered
   }else members=raw
  }else members=[op.name]
  if(held.has(op.group)||(hasGroups&&groups!.has(op.group)))continue
  if(!returning&&generated.length){
   returning=new Set<string>()
   for(let i=0;i<generated.length;i++){
    const plan=generated[i]!.plan
    for(const room in plan){const row=plan[room]!;for(let j=0;j<row.length;j++)returning.add(row[j]!)}
   }
  }
  let memberBlocked=false
  for(let j=0;j<members.length;j++){
   const n=members[j]!
   if((returning&&returning.has(n))||(hasNames&&names!.has(n))||(hasBusyResting&&busyResting.has(n))){memberBlocked=true;break}
  }
  if(memberBlocked)continue
  if(!strict){
   let allReady=true
   for(let j=0;j<members.length;j++){
    const o=dataOps[members[j]!]!
    if(!o.hasNormalShift||o.shiftGroup&&o.shiftGroup!==op.group||o.room.startsWith('dorm')||o.workaholic||(o.group&&data.canStandby(o)))continue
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
  const recalled=hasClosingAutoFreeDorm(data,plan)?alphaRebalanceClosingDorms(projectMowerArrangements(data,[]),plan,participants):new Set(participants)
  let blocked=false
  for(const n of recalled){if((hasNames&&names!.has(n))||data.busyRestingNames.has(n)){blocked=true;break}}
  if(!blocked&&hasSlots)for(const s of mowerArrangementResources(plan).slots){if(slots!.has(s)){blocked=true;break}}
  if(blocked)continue
  const task=new MowerTask({type:T.SHIFT_ON,plan});task.timeMicros=Math.max(recovery?.timeMicros??now,mowerAfterPendingArrangements(plan,pending))
  if(swappedPending)actual.pendingGroupTransitions=savedPendingTransitions
  const admitted=admitMowerDerivedTasks(actual,queue.tasks,[task],dependencyReturn)
  if(swappedPending)actual.pendingGroupTransitions=EMPTY_PENDING_TRANSITIONS
  if(admitted.length)queue.tasks.push(...admitted)
  returning??=new Set()
  for(let j=0;j<participants.length;j++)returning.add(participants[j]!)
  for(const n of recalled)returning.add(n)
 }
 }finally{
  if(swappedPending)actual.pendingGroupTransitions=savedPendingTransitions
  if(nonRestingRecoveryBackup&&nonRestingRecoveryBackup.size){
   for(const [group,[full,ret]] of nonRestingRecoveryBackup){
    if(full===undefined)delete actual.groupRecoveryFullMembers[group]
    else actual.groupRecoveryFullMembers[group]=full
    if(ret===undefined)delete actual.groupRecoveryReturnMicros[group]
    else actual.groupRecoveryReturnMicros[group]=ret
   }
  }
 }
 // A due coordination intent owns its cover dependency until the physical handoff finishes.
 const hasPrefRestore=hasPreferredRestoreCandidate(actual)
 if(hasPrefRestore){
  const coordinationReservations=mowerReplacementReservations(actual,queue.tasks)
  const protectedNames=coordinationReservations.reservedNames,protectedSlots=coordinationReservations.reservedSlots
  if(names)for(const n of names)protectedNames.add(n)
  if(slots)for(const s of slots)protectedSlots.add(s)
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
 }
 if(limited.length){const admitted=admitMowerDerivedTasks(actual,queue.tasks,limited,dependencyReturn);if(admitted.length)queue.tasks.push(...admitted)}
 const allCurrent=queue.tasks
 let hasRetained=false,hasBlockingRetained=false
 for(let i=0;i<allCurrent.length;i++){
  const t=allCurrent[i]!
  if(t.retainsExecution){
   hasRetained=true
   if(!isInertRetainedTask(t)){hasBlockingRetained=true;break}
  }
 }
 if(!hasRetained){
  mergeMowerAlphaReleases(allCurrent,data.mergeIntervalMinutes,{adjustForRunOrders:actual.adjustForRunOrders})
 }else{
  const retained:MowerTask[]=[],active:MowerTask[]=[]
  for(let i=0;i<allCurrent.length;i++){const task=allCurrent[i]!;if(task.retainsExecution)retained.push(task);else active.push(task)}
  mergeMowerAlphaReleases(active,data.mergeIntervalMinutes,{adjustForRunOrders:actual.adjustForRunOrders})
  queue.tasks=[...active,...retained]
 }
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
 if(!limited.length&&useActual&&!hasPrefRestore&&!hasBlockingRetained&&!hasCheckableFillDorm&&!pending.length&&!actual.groupMoodGapExclusions.length&&!actual.waitingRecoveryNames.size&&!actual.busyRestingNames.size&&!actual.backupGroupTasks.length&&!actual.dormMoodEstimates.size&&!actual.reservedProductReplacements.size&&!hasNames&&!hasSlots&&!hasGroups){
  if(alphaMetaLastQueue.get(actual)===queue){
   captureAlphaMetaCache(actual,queue,now)
  }else{
   alphaMetaLastQueue.set(actual,queue)
   const prev=alphaMetaCacheMap.get(actual);if(prev)prev.valid=false
  }
 }else{
  const prev=alphaMetaCacheMap.get(actual);if(prev)prev.valid=false
 }
}
