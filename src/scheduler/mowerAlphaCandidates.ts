import {mowerDormIsolationCost,planMowerDormIsolation} from './mowerDormIsolation'
import {mowerDormCapacityAllows} from './mowerDormCapacity'
import {mowerRetainedTaskReservations} from './mowerRetainedRecovery'
// Shared dorm candidates and observed-card estimates, Mower alpha b2d9ac8 (MIT).
import {orderMowerAlphaDormIndices} from './mowerDormOrder'
import {hasRestingMood,type MowerOperatorState} from './mowerOperatorState'
import {alphaRestingTier,compareAlphaKeys,alphaPosition,alphaFullDormFiller} from './mowerDormPolicy'
import {alphaSlotTakable,alphaPrioritizeRecovery} from './mowerAlphaDorm'
import {mowerDormCandidateMoodForOp} from './mowerDormMood'
import type {MowerSchedulingData,MowerDormState} from './mowerSchedulingData'
import {MowerTask,MOWER_TASK_TYPES as T,type MowerTaskPlan,type MowerTaskQueue} from './mowerTaskQueue'
import {simplifyMowerAlphaDormFill} from './mowerAlphaTaskProtection'
import type {MowerTaskSchedulingOptions} from './mowerTaskScheduling'
export {mowerDormCandidateMood,mowerSchedulingMoodObservation} from './mowerDormMood'

const ONE_HOUR_MICROS=3_600_000_000
const EMPTY_STRING_SET:ReadonlySet<string>=new Set()
const EMPTY_PLAN:MowerTaskPlan={}
const EMPTY_RESERVED:{names:ReadonlySet<string>;slots:ReadonlySet<string>}={names:EMPTY_STRING_SET,slots:EMPTY_STRING_SET}
const isDormRoom=(room:string)=>room.length>0&&room.charCodeAt(0)===100&&room.startsWith('dorm')

function unregisteredEstimateMood(estimates:Map<string,[number,number]>,nowMicros:number,name:string):number|undefined {
 const est=estimates.get(name)
 if(!est)return undefined
 const ev=est[0],elapsed=nowMicros-est[1]
 return Number.isFinite(ev)&&ev>=0&&ev<=24&&elapsed>=0&&elapsed<ONE_HOUR_MICROS?ev:undefined
}
function isIdleRestCheckedOp(op:MowerOperatorState):boolean {
 const checked=op.idleRestCheck
 return !op.currentRoom&&checked!==undefined&&checked[0]>=op.upperLimit&&checked[1]===op.mood&&checked[2]===op.timeStampMicros
}
function isFullDynamicOp(data:MowerSchedulingData,op:MowerOperatorState|undefined,name:string,mood:number|undefined):boolean {
 if(!op||mood===undefined||mood<op.upperLimit)return false
 if(op.operatorType==='high'&&isDormRoom(op.room))return false
 return !data.isFreeRoomExcludedName(name)
}

function mowerAlphaDormCandidatesInternal(data:MowerSchedulingData,excluded:ReadonlySet<string>=EMPTY_STRING_SET,currentResidents:ReadonlySet<string>=EMPTY_STRING_SET,recoveringOnly=false,registeredOnly=false){
 // Candidate state is fixed during this synchronous pass; rebuild keys on every call.
 const tiers=new Map<string,number>(),moods=new Map<string,number>()
 const tier=(name:string):number=>{let value=tiers.get(name);if(value===undefined){value=alphaRestingTier(data,name);tiers.set(name,value)}return value}
 const support=data.currentOperator('train',0)?.name
 const recovering:string[]=[],full:string[]=[],specialUnknown:string[]=[]
 const indices=data._ordinaryRoster()?.idle
 const opList=data.operatorList(),nowMicros=data.nowMicros,busy=data.busyRestingNames,alpha=data.alpha
 const hasExcluded=excluded.size>0,hasBusy=busy.size>0,hasResidents=currentResidents.size>0
 const hasFreeBlacklist=data.freeBlacklist.length>0
 for(let i=0,len=indices?.length??opList.length;i<len;i++){
  const op=opList[indices?indices[i]!:i]!,name=op.name
  if((hasExcluded&&excluded.has(name))||(hasBusy&&busy.has(name))||name===support)continue
  if(op.currentRoom&&!(hasResidents&&currentResidents.has(name)&&op.isResting()))continue
  const isHigh=op.operatorType==='high'
  if(isHigh&&(op.restingPriority!=='standby'||!data.isStandby(name)))continue
  if(op.workaholic||(hasFreeBlacklist&&data.isFreeBlacklisted(name)))continue
  const mood=mowerDormCandidateMoodForOp(data,op,name)
  if(op.restMoodLimit&&mood!==undefined&&(mood>=op.upperLimit||(alpha&&!op.currentRoom&&op.restMoodReleaseLimit===op.upperLimit)))continue
  if(recoveringOnly&&(mood===undefined||mood>=op.upperLimit))continue
  if(!hasRestingMood(op,nowMicros)){
   if((mood!==undefined&&mood<op.upperLimit&&(!recoveringOnly||mood<24))||(!recoveringOnly&&!isHigh&&!op.restMoodLimit)){
    specialUnknown.push(name)
    if(mood!==undefined)moods.set(name,mood)
   }
  }else if(!isIdleRestCheckedOp(op)&&mood!==undefined&&mood<op.upperLimit){
   recovering.push(name)
   moods.set(name,mood)
  }else if(!recoveringOnly&&!isHigh&&!op.restMoodLimit){
   full.push(name)
   if(mood!==undefined)moods.set(name,mood)
  }
 }
 const ops=data.operators
 if(registeredOnly&&data._isPrivateRoster()){
  // Card observations need just the registered filling order. The ordinary
  // list is a stable sort of recovering, full and unknown, in that order.
  // Equal recovering keys inherit the earlier sort by mood minus upper limit.
  const keys:{name:string;full:number;mood:number;tier:number;group:number;gap:number}[]=[]
  const append=(list:string[],group:number)=>{
   for(const name of list){
    const mood=moods.get(name),op=ops[name]!
    keys.push({name,full:Number(isFullDynamicOp(data,op,name,mood)),mood:mood??24,tier:alphaRestingTier(data,name),group,gap:group===0?(mood??24)-op.upperLimit:0})
   }
  }
  append(recovering,0);append(full,1);append(specialUnknown,2)
  keys.sort((a,b)=>a.full-b.full||a.mood-b.mood||a.tier-b.tier||a.group-b.group||a.gap-b.gap)
  return {recovering,full,unknown:specialUnknown,estimatedRecovering:[],filling:keys.map(key=>key.name)}
 }
 const estimates=new Map<string,[number,number,number]>(),recoveryKeys=new Map<string,[number,number]>()
 const estimateKey=(name:string):[number,number,number]=>{
  let key=estimates.get(name)
  if(!key){
   const mood=moods.get(name)
   key=[Number(isFullDynamicOp(data,ops[name],name,mood)),mood??24,tier(name)]
   estimates.set(name,key)
  }
  return key
 }
 const recoveryKey=(name:string):[number,number]=>{
  let key=recoveryKeys.get(name)
  if(!key){
   key=[tier(name),(moods.get(name)??24)-(ops[name]?.upperLimit??24)]
   recoveryKeys.set(name,key)
  }
  return key
 }
 const compare=(a:string,b:string)=>{const x=estimateKey(a),y=estimateKey(b);return x[0]-y[0]||x[1]-y[1]||x[2]-y[2]}
 if(recovering.length>1)recovering.sort((a,b)=>compareAlphaKeys(recoveryKey(a),recoveryKey(b)))
 if(recoveringOnly){
  if(specialUnknown.length>1)specialUnknown.sort(compare)
  return {recovering,full,unknown:specialUnknown,estimatedRecovering:specialUnknown,filling:full}
 }
 const defaultUnknown:string[]=[]
 let fullDefaultSet:Set<string>|undefined
 const unregistered=data.unregisteredIdleNames,uLen=unregistered.length
 if(!registeredOnly&&uLen>0){
  const dormEstimates=data.dormMoodEstimates,hasEstimates=dormEstimates.size>0
  const hasRestingPriority=data.restingPriorityNames.length>0
  const hasStandbyListed=data.standbyNames.length>0
  const hasPriorityRep=data.priorityReplacement.length>0
  for(let i=0;i<uLen;i++){
   const n=unregistered[i]!
   if(ops[n]||(hasExcluded&&excluded.has(n))||(hasBusy&&busy.has(n))||(hasFreeBlacklist&&data.isFreeBlacklisted(n)))continue
   const mood=hasEstimates?unregisteredEstimateMood(dormEstimates,nowMicros,n):undefined
   const t=hasRestingPriority&&data.isRestingPriority(n)?0:hasStandbyListed&&data.isStandbyListed(n)?4:data.hasReferencedReplacement(n)?(hasPriorityRep&&data.isPriorityReplacement(n)?3:5):6
   if((mood===undefined||mood===24)&&t===6){
    defaultUnknown.push(n)
    if(mood===24)(fullDefaultSet??=new Set()).add(n)
   }else{
    tiers.set(n,t)
    if(mood!==undefined)moods.set(n,mood)
    specialUnknown.push(n)
   }
  }
 }
 if(full.length>1)full.sort(compare)
 if(specialUnknown.length>1)specialUnknown.sort(compare)
 const splitIndex=(sorted:string[]):number=>{
  for(let i=0;i<sorted.length;i++){
   const k=estimateKey(sorted[i]!)
   if(k[0]>0||k[1]>24||(k[1]===24&&k[2]>6))return i
  }
  return sorted.length
 }
 const specialFilling=[...recovering,...full,...specialUnknown]
 if(specialFilling.length>1)specialFilling.sort(compare)
 let filling:string[]
 if(!defaultUnknown.length){
  filling=specialFilling
 }else if(!specialFilling.length){
  filling=defaultUnknown.slice()
 }else{
  const idx=splitIndex(specialFilling)
  filling=idx===specialFilling.length?[...specialFilling,...defaultUnknown]:[...specialFilling.slice(0,idx),...defaultUnknown,...specialFilling.slice(idx)]
 }
 const searchUnknown:string[]=[],estimatedRecovering:string[]=[]
 const uSplit=defaultUnknown.length?splitIndex(specialUnknown):specialUnknown.length
 for(let i=0;i<uSplit;i++){
  const n=specialUnknown[i]!,mood=moods.get(n)
  if((mood??0)<24){
   searchUnknown.push(n)
   if(mood!==undefined&&mood<(ops[n]?.upperLimit??24))estimatedRecovering.push(n)
  }
 }
 if(defaultUnknown.length){
  if(!fullDefaultSet){
   for(let i=0;i<defaultUnknown.length;i++)searchUnknown.push(defaultUnknown[i]!)
  }else{
   for(let i=0;i<defaultUnknown.length;i++){
    const n=defaultUnknown[i]!
    if(!fullDefaultSet.has(n))searchUnknown.push(n)
   }
  }
 }
 for(let i=uSplit;i<specialUnknown.length;i++){
  const n=specialUnknown[i]!,mood=moods.get(n)
  if((mood??0)<24){
   searchUnknown.push(n)
   if(mood!==undefined&&mood<(ops[n]?.upperLimit??24))estimatedRecovering.push(n)
  }
 }
 return {recovering,full,unknown:searchUnknown,estimatedRecovering,filling}
}
export function mowerAlphaDormCandidates(data:MowerSchedulingData,excluded:ReadonlySet<string>=EMPTY_STRING_SET,currentResidents:ReadonlySet<string>=EMPTY_STRING_SET){
 return mowerAlphaDormCandidatesInternal(data,excluded,currentResidents,false)
}
// Peer timestamps exist only for registered operators. Unregistered cards have
// independent sort keys, so omitting them preserves the stable order of all peers.
export function mowerRegisteredDormPeers(data:MowerSchedulingData):string[]{
 return mowerAlphaDormCandidatesInternal(data,EMPTY_STRING_SET,EMPTY_STRING_SET,false,true).filling
}
function hasKeys(obj:Record<string,unknown>):boolean {
 for(const _ in obj)return true
 return false
}
function clonePlan(plan:MowerTaskPlan):MowerTaskPlan {
 const out:MowerTaskPlan={}
 for(const room in plan)out[room]=plan[room]!.slice()
 return out
}
function plansEqual(a:MowerTaskPlan,b:MowerTaskPlan):boolean {
 let countA=0
 for(const room in a){
  countA++
  const rowA=a[room]!,rowB=b[room]
  if(!rowB||rowA.length!==rowB.length)return false
  for(let i=0;i<rowA.length;i++)if(rowA[i]!==rowB[i])return false
 }
 let countB=0
 for(const _ in b)countB++
 return countA===countB
}
export function mowerDormTaskReservations(data:MowerSchedulingData,pending:MowerTask[]){
 const pLen=pending.length
 if(pLen===0)return {names:new Set<string>(),slots:new Set<string>()}
 let hasRetainedOrUrgent=false
 for(let i=0;i<pLen;i++){
  const task=pending[i]!
  if(task.retainsExecution||task.urgentRecoveryReservedNames.length||task.urgentRecoveryReservedSlots.length){hasRetainedOrUrgent=true;break}
 }
 let names:Set<string>
 const slots=new Set<string>()
 if(hasRetainedOrUrgent){
  const retained=mowerRetainedTaskReservations(data,pending)
  names=retained.names
  for(const position of retained.slots){
   const sep=position.lastIndexOf('\0')
   if((sep===-1?position.length-1:sep)>=4&&position.startsWith('dorm'))slots.add(position)
  }
 }else{
  names=new Set<string>()
 }
 for(let i=0;i<pLen;i++){
  const task=pending[i]!
  const uNames=task.urgentRecoveryReservedNames
  for(let j=0;j<uNames.length;j++)names.add(uNames[j]!)
  const uSlots=task.urgentRecoveryReservedSlots
  for(let j=0;j<uSlots.length;j++)slots.add(uSlots[j]!)
  // A completed room leaves plan before the whole group is confirmed. Its
  // explicit destinations still reserve both the worker and recovery position.
  const expected=task.groupShiftExpected
  if(expected){
   for(const position in expected){
    const name=expected[position]!
    if(name!=='Current'){
     const sep=position.indexOf('\0')
     if((sep===-1||sep>=4)&&position.startsWith('dorm'))slots.add(position)
    }
    if(name!==''&&name!=='Current'&&name!=='Free')names.add(name)
   }
  }
 }
 for(let i=0;i<pLen;i++){
  const task=pending[i]!,taskPlan=task.plan
  // Future ordinary releases are rebuilt from observed beds after a move.
  if(task.type===T.RELEASE_DORM&&task.timeMicros>data.nowMicros&&!task.retainsExecution&&!task.strictMoodLimit&&!task.productShiftLocked){
   let roomCount=0,onlyRow:string[]|undefined
   for(const r in taskPlan){roomCount++;onlyRow=taskPlan[r];if(roomCount>1)break}
   if(roomCount===1&&onlyRow){
    const releaseTargets=task.releaseDormTargets()
    let targetCount=0
    for(const _ in releaseTargets)targetCount++
    if(targetCount>0){
     let valid=true,freeCount=0
     for(let j=0;j<onlyRow.length;j++){
      const n=onlyRow[j]!
      if(n==='Free')freeCount++
      else if(n!=='Current'){valid=false;break}
     }
     if(valid&&freeCount===targetCount)continue
    }
   }
  }
  const isShiftOn=task.type===T.SHIFT_ON
  for(const room in taskPlan){
   const row=taskPlan[room]!,isDorm=isDormRoom(room)
   for(let index=0;index<row.length;index++){
    const name=row[index]!
    if(isDorm&&name!=='Current')slots.add(alphaPosition(room,index))
    if(name!==''&&name!=='Current'&&name!=='Free'&&!(isShiftOn&&data.isStandby(name)))names.add(name)
   }
  }
 }
 return {names,slots}
}
function alphaFill(data:MowerSchedulingData,pending:MowerTask[],emptyOnly:boolean,precomputedReserved?:{names:ReadonlySet<string>;slots:ReadonlySet<string>}){
 const reserved=precomputedReserved??(pending.length?mowerDormTaskReservations(data,pending):EMPTY_RESERVED)
 const vacancies=new Set<string>(),dorms=data.dorms,hasReservedSlots=reserved.slots.size>0
 for(let i=0;i<dorms.length;i++){
  const b=dorms[i]!
  if(b.name)continue
  const pos=alphaPosition(b.position[0],b.position[1])
  if((!hasReservedSlots||!reserved.slots.has(pos))&&data.effectiveFreeSlot(b)&&!data.currentOperator(b.position[0],b.position[1]))vacancies.add(pos)
 }
 const plan:MowerTaskPlan={},residents:string[]=[]
 const noVacancies=vacancies.size===0
 const ops=data.operators
 // When there are no vacancies, fast-exit before scanning operators if no bed has a takeover-eligible resident (tier > 3).
 let fillerCount=0
 if(noVacancies){
  let hasTakeoverBed=false
  for(let i=0;i<dorms.length;i++){
   const b=dorms[i]!
   if(!b.name)continue
   const occupant=ops[b.name]
   if(!occupant||occupant.currentRoom!==b.position[0]||occupant.currentIndex!==b.position[1])continue
   if(hasReservedSlots&&reserved.slots.has(alphaPosition(b.position[0],b.position[1])))continue
   if(!data.effectiveFreeSlot(b)||data.freeRoomExcluded(occupant.name))continue
   if(alphaRestingTier(data,occupant.name)>3){hasTakeoverBed=true;break}
  }
  if(!hasTakeoverBed)return {plan,residents,vacancies}
 }
 const priorityOnly=emptyOnly&&noVacancies
 const excluded=reserved.names,busy=data.busyRestingNames,hasExcluded=excluded.size>0,hasBusy=busy.size>0
 const hasFreeBlacklist=data.freeBlacklist.length>0,nowMicros=data.nowMicros,alpha=data.alpha
 const support=data.currentOperator('train',0)?.name
 const indices=data._ordinaryRoster()?.idle,opList=data.operatorList()
 const origRecovering:string[]=[],estRecovering:string[]=[],fullOps:string[]=[],specialUnknown:string[]=[]
 const moods=new Map<string,number>(),tiers=new Map<string,number>()
 const getTier=(name:string):number=>{let v=tiers.get(name);if(v===undefined){v=alphaRestingTier(data,name);tiers.set(name,v)}return v}
 let hasUnknown=false
 for(let i=0,len=indices?.length??opList.length;i<len;i++){
  const op=opList[indices?indices[i]!:i]!,name=op.name
  if((hasExcluded&&excluded.has(name))||(hasBusy&&busy.has(name))||name===support)continue
  if(op.currentRoom)continue
  const isHigh=op.operatorType==='high'
  if(isHigh&&(op.restingPriority!=='standby'||!data.isStandby(name)))continue
  if(op.workaholic||(hasFreeBlacklist&&data.isFreeBlacklisted(name)))continue
  const mood=mowerDormCandidateMoodForOp(data,op,name)
  if(op.restMoodLimit&&mood!==undefined&&(mood>=op.upperLimit||(alpha&&op.restMoodReleaseLimit===op.upperLimit)))continue
  if(noVacancies&&(mood===undefined||mood>=op.upperLimit))continue
  if(!hasRestingMood(op,nowMicros)){
   if(mood!==undefined&&mood<op.upperLimit&&(!noVacancies||mood<24)){
    specialUnknown.push(name)
    moods.set(name,mood)
    if(mood<24){hasUnknown=true;estRecovering.push(name)}
   }else if(!noVacancies&&!isHigh&&!op.restMoodLimit){
    specialUnknown.push(name)
    if(mood!==undefined)moods.set(name,mood)
    if((mood??0)<24)hasUnknown=true
   }
  }else if(!isIdleRestCheckedOp(op)&&mood!==undefined&&mood<op.upperLimit){
   origRecovering.push(name)
   moods.set(name,mood)
  }else if(!noVacancies&&!isHigh&&!op.restMoodLimit){
   fullOps.push(name)
   if(mood!==undefined)moods.set(name,mood)
  }
 }
 if(noVacancies&&!origRecovering.length&&!estRecovering.length)return {plan,residents,vacancies}
 // When !noVacancies and !hasUnknown yet, check if ANY unregistered idle op has (mood ?? 0) < 24.
 // If so, `unknown` is true and `full` will never be reached — skip scanning all 360 unregistered ops!
 let defaultFullUnregistered:string[]|undefined
 if(!noVacancies&&!hasUnknown){
  const unregistered=data.unregisteredIdleNames,uLen=unregistered.length
  if(uLen>0){
   const dormEstimates=data.dormMoodEstimates,hasEstimates=dormEstimates.size>0
   const hasRestingPriority=data.restingPriorityNames.length>0
   const hasStandbyListed=data.standbyNames.length>0
   const hasPriorityRep=data.priorityReplacement.length>0
   for(let i=0;i<uLen;i++){
    const n=unregistered[i]!
    if(ops[n]||(hasExcluded&&excluded.has(n))||(hasBusy&&busy.has(n))||(hasFreeBlacklist&&data.isFreeBlacklisted(n)))continue
    const mood=hasEstimates?unregisteredEstimateMood(dormEstimates,nowMicros,n):undefined
    if((mood??0)<24){hasUnknown=true;break}
    const t=hasRestingPriority&&data.isRestingPriority(n)?0:hasStandbyListed&&data.isStandbyListed(n)?4:data.hasReferencedReplacement(n)?(hasPriorityRep&&data.isPriorityReplacement(n)?3:5):6
    if(t===6){(defaultFullUnregistered??=[]).push(n)}
    else{tiers.set(n,t);moods.set(n,mood!);specialUnknown.push(n)}
   }
  }
 }
 const recKeys=new Map<string,[number,number]>()
 const getRecKey=(name:string):[number,number]=>{
  let k=recKeys.get(name)
  if(!k){k=[getTier(name),(moods.get(name)??24)-ops[name]!.upperLimit];recKeys.set(name,k)}
  return k
 }
 // Preserve exact tie-breaking: origRecovering (in opList order) before estRecovering (in estimateKey order).
 if(estRecovering.length>1){
  const estCache=new Map<string,[number,number,number]>()
  const getEstKey=(name:string):[number,number,number]=>{
   let k=estCache.get(name)
   if(!k){const m=moods.get(name);k=[Number(isFullDynamicOp(data,ops[name],name,m)),m??24,getTier(name)];estCache.set(name,k)}
   return k
  }
  estRecovering.sort((a,b)=>{const x=getEstKey(a),y=getEstKey(b);return x[0]-y[0]||x[1]-y[1]||x[2]-y[2]})
 }
 const recoveringOrigSet=noVacancies&&estRecovering.length?new Set(origRecovering):undefined
 const recovering:string[]=[]
 for(let i=0;i<origRecovering.length;i++){
  const name=origRecovering[i]!,t=getTier(name)
  if(priorityOnly&&t>3)continue
  recovering.push(name)
  recKeys.set(name,[t,(moods.get(name)??24)-ops[name]!.upperLimit])
 }
 for(let i=0;i<estRecovering.length;i++){
  const name=estRecovering[i]!,t=getTier(name)
  if(priorityOnly&&t>3)continue
  recovering.push(name)
  recKeys.set(name,[t,(moods.get(name)??24)-ops[name]!.upperLimit])
 }
 if(recovering.length>1)recovering.sort((a,b)=>compareAlphaKeys(getRecKey(a),getRecKey(b)))
 if(noVacancies&&!recovering.length)return {plan,residents,vacancies}
 let full:string[]
 if(noVacancies||hasUnknown){
  full=[]
 }else{
  // Only reachable when !noVacancies && !hasUnknown: every specialUnknown/defaultFullUnregistered op has mood === 24.
  const specialFull:string[]=[]
  for(let i=0;i<fullOps.length;i++)specialFull.push(fullOps[i]!)
  for(let i=0;i<specialUnknown.length;i++)specialFull.push(specialUnknown[i]!)
  if(specialFull.length>1){
   const estCache=new Map<string,[number,number,number]>()
   const getEstKey=(name:string):[number,number,number]=>{
    let k=estCache.get(name)
    if(!k){const m=moods.get(name);k=[Number(isFullDynamicOp(data,ops[name],name,m)),m??24,getTier(name)];estCache.set(name,k)}
    return k
   }
   specialFull.sort((a,b)=>{const x=getEstKey(a),y=getEstKey(b);return x[0]-y[0]||x[1]-y[1]||x[2]-y[2]})
   if(defaultFullUnregistered?.length){
    let idx=specialFull.length
    for(let i=0;i<specialFull.length;i++){const k=getEstKey(specialFull[i]!);if(k[0]>0||k[1]>24||(k[1]===24&&k[2]>6)){idx=i;break}}
    full=idx===specialFull.length?[...specialFull,...defaultFullUnregistered]:[...specialFull.slice(0,idx),...defaultFullUnregistered,...specialFull.slice(idx)]
   }else{
    full=specialFull
   }
  }else if(defaultFullUnregistered?.length){
   if(specialFull.length===1){
    const n=specialFull[0]!,m=moods.get(n),k0=Number(isFullDynamicOp(data,ops[n],n,m)),k1=m??24,k2=getTier(n)
    full=(k0>0||k1>24||(k1===24&&k2>6))?[...defaultFullUnregistered,n]:[n,...defaultFullUnregistered]
   }else{
    full=defaultFullUnregistered
   }
  }else{
   full=specialFull
  }
 }
 if(!recovering.length&&!hasUnknown&&!full.length)return {plan,residents,vacancies}
 const recoveryNames=noVacancies?undefined:(recovering.length?new Set(recovering):EMPTY_STRING_SET)
 const orderedIndices=orderMowerAlphaDormIndices(data)
 let beds:MowerDormState[]
 if(noVacancies){
  const fillerBeds:MowerDormState[]=[],otherBeds:MowerDormState[]=[]
  for(let i=0;i<orderedIndices.length;i++){
   const bed=dorms[orderedIndices[i]!]!
   const pos=alphaPosition(bed.position[0],bed.position[1])
   if((hasReservedSlots&&reserved.slots.has(pos))||!data.effectiveFreeSlot(bed))continue
   const occupant=ops[bed.name]
   if(!occupant||occupant.currentRoom!==bed.position[0]||occupant.currentIndex!==bed.position[1]||data.freeRoomExcluded(occupant.name))continue
   // Tiers 0..3 are protected. A blacklisted or workaholic resident (7)
   // cannot be a full filler and cannot yield to a higher-priority worker.
   const tier=getTier(occupant.name)
   if(tier<=3||tier===7)continue
   if(alphaFullDormFiller(data,occupant.name))fillerBeds.push(bed)
   else otherBeds.push(bed)
  }
  fillerCount=fillerBeds.length
  beds=otherBeds.length?fillerBeds.concat(otherBeds):fillerBeds
 }else{
  beds=[]
  for(let i=0;i<orderedIndices.length;i++){
   const bed=dorms[orderedIndices[i]!]!
   if(vacancies.has(alphaPosition(bed.position[0],bed.position[1])))beds.push(bed)
  }
 }
 let fullCursor=0
 const hasIsolation=!noVacancies&&data.dormIsolation.length>0
 for(let bIdx=0;bIdx<beds.length;bIdx++){
  const bed=beds[bIdx]!
  if(plan[bed.position[0]]?.[bed.position[1]]!==undefined&&plan[bed.position[0]]![bed.position[1]]!=='Current')continue
  let occupant:MowerOperatorState|undefined,incoming:string|undefined
  if(noVacancies){
   occupant=ops[bed.name]!
   const occupantFiller=bIdx<fillerCount,residentTier=getTier(occupant.name)
   for(let r=0;r<recovering.length;r++){
    const name=recovering[r]!,tier=recKeys.get(name)![0]
    if(!occupantFiller&&(tier>=residentTier||tier>3&&recoveringOrigSet&&!recoveringOrigSet.has(name)))continue
    // The occupied-slot check includes the full takeover rule, including
    // mood, reservation and capacity checks against this tentative plan.
    if(alphaSlotTakable(data,bed,name,undefined,plan)){
     incoming=name;recovering.splice(r,1);break
    }
   }
   if(!incoming)continue
  }else{
   for(let r=0;r<recovering.length;r++){
    const name=recovering[r]!
    if(mowerDormCapacityAllows(data,name,bed.position,plan)){incoming=name;recovering.splice(r,1);break}
   }
  }
  if(!incoming&&hasUnknown){incoming='Free';if(occupant)residents.push(occupant.name)}
  if(!incoming){
   if(fullCursor>=full.length)break
   incoming=full[fullCursor++]!
   if(ops[incoming])ops[incoming]!.dormMoodFallback=bed.position[0]
   else incoming='Free'
  }
  let selected=bed
  if(hasIsolation&&incoming!=='Free'){
   const available:MowerDormState[]=[]
   for(let i=0;i<dorms.length;i++){
    const candidate=dorms[i]!
    if(vacancies.has(alphaPosition(candidate.position[0],candidate.position[1]))&&(plan[candidate.position[0]]?.[candidate.position[1]]??'Current')==='Current'&&mowerDormCapacityAllows(data,incoming,candidate.position,plan))available.push(candidate)
   }
   let best=available[0]!,bestCost=mowerDormIsolationCost(data,incoming,best.position[0],best.position[1],plan)
   for(let i=1;i<available.length;i++){
    const candidate=available[i]!,cost=mowerDormIsolationCost(data,incoming,candidate.position[0],candidate.position[1],plan)
    if(cost<bestCost){best=candidate;bestCost=cost}
   }
   selected=best
   if(selected!==bed)beds.push(bed)
   if(!recoveryNames!.has(incoming)&&ops[incoming])ops[incoming]!.dormMoodFallback=selected.position[0]
  }
  ;(plan[selected.position[0]]??=new Array<string>(data.plan[selected.position[0]]!.length).fill('Current'))[selected.position[1]]=incoming
 }
 return {plan,residents,vacancies}
}
/** If every bed is occupied, only an off-duty registered operator with an
 * actual or estimated recovery deficit can enter either takeover list.
 * Reservations and isolation can only remove options at that point. */
function mayFillDorms(data:MowerSchedulingData):boolean{
 const beds=data.dorms
 if(!beds.length)return false
 for(let i=0;i<beds.length;i++)if(!beds[i]!.name)return true
 const indices=data._ordinaryRoster()?.idle,ops=data.operatorList()
 for(let i=0,len=indices?.length??ops.length;i<len;i++){
  const op=ops[indices?indices[i]!:i]!
  if(op.currentRoom||op.workaholic||op.isHigh()&&op.restingPriority!=='standby')continue
  const mood=mowerDormCandidateMoodForOp(data,op)
  if(mood!==undefined&&mood<op.upperLimit)return true
 }
 return false
}
export function mowerAlphaFillPlan(data:MowerSchedulingData,pending:MowerTask[]):MowerTaskPlan{
 if(data._isPrivateRoster()&&!mayFillDorms(data))return {}
 const reserved=pending.length?mowerDormTaskReservations(data,pending):EMPTY_RESERVED
 const plan=alphaFill(data,pending,true,reserved).plan
 if(!hasKeys(plan))return plan
 const prioritized=alphaPrioritizeRecovery(data,plan,EMPTY_PLAN,reserved.slots,reserved.names)
 return data.dormIsolation.length?planMowerDormIsolation(data,prioritized,reserved.slots,reserved.names):prioritized
}
export function planMowerAlphaDormFill(data:MowerSchedulingData,queue:MowerTaskQueue,emptyOnly=false,options:MowerTaskSchedulingOptions={}):MowerTask|undefined {
 if(data._isPrivateRoster()&&!mayFillDorms(data))return
 const reserved=queue.tasks.length?mowerDormTaskReservations(data,queue.tasks):EMPTY_RESERVED
 const result=alphaFill(data,queue.tasks,emptyOnly,reserved);if(!hasKeys(result.plan))return
 const task=new MowerTask({type:result.vacancies.size?T.FILL_DORM:T.NOT_SPECIFIC,plan:result.plan});task.timeMicros=data.nowMicros;task.dormFillPlan=clonePlan(result.plan);task.dormMoodResidents=result.residents
 if(result.vacancies.size)simplifyMowerAlphaDormFill(task,queue.tasks,data.nowMicros,options)
 if(!task.simpleDormFill)task.plan=alphaPrioritizeRecovery(data,task.plan,EMPTY_PLAN,reserved.slots,reserved.names)
 const isolated=data.dormIsolation.length?planMowerDormIsolation(data,task.plan,reserved.slots,reserved.names):task.plan
 if(isolated!==task.plan&&!plansEqual(isolated,task.plan)){
  const filling=new Set<string>()
  for(const r in task.dormFillPlan){const row=task.dormFillPlan[r]!;for(let i=0;i<row.length;i++){const n=row[i]!;if(n!==''&&n!=='Current'&&n!=='Free')filling.add(n)}}
  const nextFill:MowerTaskPlan={}
  for(const room in isolated){
   if(!isDormRoom(room))continue
   const row=isolated[room]!,mapped=new Array<string>(row.length)
   for(let i=0;i<row.length;i++){const n=row[i]!;mapped[i]=filling.has(n)||n==='Free'?n:'Current'}
   nextFill[room]=mapped
  }
  task.dormFillPlan=nextFill
 }
 task.plan=isolated
 queue.tasks.push(task);return task
}
