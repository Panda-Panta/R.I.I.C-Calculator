import {MowerShiftPreviewError} from './mowerNativeErrors'
import {mowerDormIsolationCost} from './mowerDormIsolation'
import {mowerDormCapacityAllows} from './mowerDormCapacity'
import { orderMowerAlphaDormIndices } from './mowerDormOrder'
import {mowerSameGroupPrimaryReplacement,mowerArrangementGroupTransitions} from './mowerSharedGroups'
// October 3 alpha b2d9ac85fe070e805aadf0d5f44fc095c1e95253 (Mower, MIT).
// Shared identity and takeover rules; actual room I/O stays in the adapter.
import {restingMood,hasRestingMood,type MowerOperatorState} from './mowerOperatorState'
import {type MowerSchedulingData,MowerDormState} from './mowerSchedulingData'
import {projectMowerArrangements} from './mowerObservations'
import type {MowerTaskPlan} from './mowerTaskQueue'
import {mowerDormCandidateMood,mowerDormCandidateMoodForOp} from './mowerDormMood'
import {alphaPosition,alphaFullDormFiller,alphaRestingTier,alphaRestingKey,compareAlphaKeys,alphaBedTakeoverAllowed,alphaDormExcluded} from './mowerDormPolicy'

export {alphaPosition,alphaFullDynamicCandidate,alphaFullDormFiller,alphaRestingTier,alphaRestingKey,compareAlphaKeys,alphaBedTakeoverAllowed} from './mowerDormPolicy'
export {mowerMatchReplacements} from './mowerSharedGroups'
const EMPTY_STRING_SET:ReadonlySet<string>=new Set()
const EMPTY_PLAN:MowerTaskPlan={}
function hasOwnKeys(obj:Record<string,unknown>|undefined):boolean{
 if(!obj)return false
 for(const _ in obj)return true
 return false
}
function clonePlan(plan:MowerTaskPlan):MowerTaskPlan{
 const out:MowerTaskPlan={}
 for(const room in plan)out[room]=plan[room]!.slice()
 return out
}
function alphaSlotEffective(data:MowerSchedulingData,bed:MowerDormState,activeGroups?:Set<string>,plan?:MowerTaskPlan):boolean{
 const [room,index]=bed.position,slots=data.plan[room]
 if(!slots||index<0||index>=slots.length)return false
 if(slots[index]==='Free')return true
 if(!bed.autoFree)return false
 const hasPending=hasOwnKeys(data.pendingGroupTransitions)
 const hasPlan=hasOwnKeys(plan)
 const hasActive=!!activeGroups?.size
 if(!hasPending&&!hasPlan&&!hasActive)return data.effectiveFreeSlot(bed)
 const transitions:Record<string,boolean>={}
 if(hasPending)for(const g in data.pendingGroupTransitions)transitions[g]=data.pendingGroupTransitions[g]!
 if(hasPlan){
  const planTransitions=mowerArrangementGroupTransitions(data,plan!)
  for(const g in planTransitions)transitions[g]=planTransitions[g]!
 }
 if(hasActive)for(const g of activeGroups!)transitions[g]=true
 let inactive:Set<string>|undefined,active:Set<string>|undefined
 for(const g in transitions){
  if(transitions[g])(active??=new Set()).add(g)
  else (inactive??=new Set()).add(g)
 }
 return data.effectiveFreeSlot(bed,inactive,active)
}
export function alphaSlotTakable(data:MowerSchedulingData,bed:MowerDormState,requester?:string,activeGroups?:Set<string>,plan?:MowerTaskPlan):boolean{
 if(!alphaSlotEffective(data,bed,activeGroups,plan))return false
 if(requester&&!mowerDormCapacityAllows(data,requester,bed.position,plan,activeGroups))return false
 const room=bed.position[0],index=bed.position[1]
 if(data.reservedProductBeds.size){
  const reserved=data.reservedProductBeds.get(alphaPosition(room,index))
  if(reserved&&requester!==reserved){
   if(!requester)return false
   const t=alphaRestingTier(data,requester)
   if(t!==3&&t!==5&&t!==6)return false
  }
 }
 let name=bed.name
 if(!name){
  const actual=data.currentOperator(room,index)
  if(actual&&data.recoveryDorm(bed,actual.name))name=actual.name
 }
 if(!name)return true
 if(!requester)return false
 const op=data.operators[name]
 if(!op||op.currentRoom!==room||op.currentIndex!==index||data.freeRoomExcluded(name))return false
 return alphaBedTakeoverAllowed(data,requester,name)
}
/** Ordinary beds and sole-Free rooms follow the configured order; multi-Free first beds are a fallback. */
function singleRecoveryBedCost(bed:MowerDormState,beds:readonly MowerDormState[]):number{
 const room=bed.position[0],idx=bed.position[1]
 let count=0,minIdx=Infinity
 for(let i=0;i<beds.length;i++){
  const other=beds[i]!
  if(other.position[0]===room){count++;if(other.position[1]<minIdx)minIdx=other.position[1]}
 }
 return count>1&&idx===minIdx?1:0
}
export function alphaFindDormSlot(data:MowerSchedulingData,name:string,used:Set<number>,activeGroups?:Set<string>,plan?:MowerTaskPlan,reservedSlots?:ReadonlySet<string>):number|undefined{
 const reqTier=alphaRestingTier(data,name)
 const reqOp=data.operators[name]
 if(reqTier===7||(reqOp?.restMoodLimit&&data.restMoodComplete(name)))return undefined
 const indices=orderMowerAlphaDormIndices(data,activeGroups)
 let lowOrder=reqTier<=1
 if(!lowOrder){
  const dOrder=data.dormOrder
  for(let i=0;i<dOrder.length;i++)if(dOrder[i]!.endsWith('_low')){lowOrder=true;break}
 }
 let vip=0
 if(!lowOrder)for(const room in data.plan)if(room.startsWith('dorm'))vip++
 const dorms=data.dorms,ops=data.operators,hasReserved=!!reservedSlots?.size,isSingleManager=!!reqOp?.singleRecoveryManager
 let compatibleBeds:MowerDormState[]|undefined
 if(isSingleManager){
  compatibleBeds=[]
  for(let i=0;i<indices.length;i++){const b=dorms[indices[i]!]!;if(alphaSlotEffective(data,b,activeGroups,plan))compatibleBeds.push(b)}
 }
 const len=indices.length,start=lowOrder?0:vip
 let bestIdx:number|undefined,b0=0,b1=0,b2=0,b3=0,b4=0
 for(let step=0;step<len;step++){
  const i=indices[(start+step)%len]!
  if(used.has(i))continue
  const bed=dorms[i]!
  if(hasReserved&&reservedSlots!.has(alphaPosition(bed.position[0],bed.position[1])))continue
  if(!alphaSlotTakable(data,bed,name,activeGroups,plan))continue
  const isolation=mowerDormIsolationCost(data,name,bed.position[0],bed.position[1],plan)
  const single=isSingleManager?singleRecoveryBedCost(bed,compatibleBeds!):0
  let c0:number,c1:number,c2:number,c3:number,c4:number
  if(!bed.name){c0=0;c1=0;c2=single;c3=0;c4=isolation}
  else{
   const bedName=bed.name,bedOp=ops[bedName]
   const tier=alphaRestingTier(data,bedName)
   const mood=((bedOp?mowerDormCandidateMoodForOp(data,bedOp,bedName):mowerDormCandidateMood(data,bedName))??24)-(bedOp?.upperLimit??24)
   c0=alphaFullDormFiller(data,bedName)?1:2;c1=-tier;c2=single;c3=isolation;c4=-mood
  }
  if(bestIdx===undefined||c0<b0||(c0===b0&&(c1<b1||(c1===b1&&(c2<b2||(c2===b2&&(c3<b3||(c3===b3&&c4<b4)))))))){
   bestIdx=i;b0=c0;b1=c1;b2=c2;b3=c3;b4=c4
  }
 }
 return bestIdx
}
function planTouchesDormOrResting(data:MowerSchedulingData,plan:MowerTaskPlan):boolean {
 const ops=data.operators
 for(const room in plan){
  if(room.startsWith('dorm'))return true
  const row=plan[room]!
  for(let i=0;i<row.length;i++){
   const op=ops[row[i]!]
   if(op&&op.isResting())return true
  }
 }
 return false
}
/** For ordinary Free beds the allocator only observes the final occupant
 * and their mood/tier. It never consumes projected timer or work-room state.
 * A move out of a Current slot and a repeated name both obey the last
 * destination of that pass, including destinations outside the dorms. */
function projectFixedRecoveryBeds(data:MowerSchedulingData,plans:readonly MowerTaskPlan[]){
 // Avoid populating membership sets on the original during a speculative read.
 if(!data.alpha||!plans.length||!data.canReadDormPrioritiesWithoutCaching()||data.hasMultiGroup()||data._getValidPosIndex().hasCollision)return
 const beds=data.dorms
 for(let i=0;i<beds.length;i++){
  const bed=beds[i]!,[room,index]=bed.position
  if(bed.autoFree||!room.startsWith('dorm')||data.plan[room]?.[index]!=='Free')return
 }
 const names=new Array<string>(beds.length)
 const destinations=new Map<string,[string,number]>()
 for(let p=0;p<plans.length;p++){
  const plan=plans[p]!
  destinations.clear()
  for(const room in plan){
   if(!Object.prototype.hasOwnProperty.call(plan,room))continue
   const row=plan[room]!
   for(let j=0;j<row.length;j++){
    const name=row[j]!
    if(name&&name!=='Current'&&name!=='Free')destinations.set(name,[room,j])
   }
  }
  for(let i=0;i<beds.length;i++){
   const [room,index]=beds[i]!.position
   const row=Object.prototype.hasOwnProperty.call(plan,room)?plan[room]:undefined
   const assigned=row&&index<row.length?row[index]:'Current'
   const name=assigned==='Current'?(p?names[i]:data.currentOperator(room,index)?.name):assigned
   const dest=name?destinations.get(name):undefined
   names[i]=name&&name!=='Free'&&(!dest||dest[0]===room&&dest[1]===index)?name:''
  }
 }
 const dorms=beds.slice(),operators:Record<string,MowerOperatorState>=Object.create(null)
 for(let i=0;i<beds.length;i++){
  const bed=beds[i]!,name=names[i]!
  const op=name&&Object.prototype.hasOwnProperty.call(data.operators,name)?data.operators[name]:undefined
  if(bed.name!==(op?.name??''))dorms[i]=new MowerDormState(bed.position,op?.name)
  if(!op)continue
  if(op.currentRoom===bed.position[0]&&op.currentIndex===bed.position[1])operators[name]=op
  else{
   const incoming=op.clone()
   incoming.setProjectedPosition(bed.position[0],bed.position[1])
   incoming.restMoodReleaseLimit=undefined
   operators[name]=incoming
  }
 }
 return {dorms,operators}
}
interface RecoveryRank {name:string;raw:number;level:number;gap:number}
const compareRecovery=(a:RecoveryRank,b:RecoveryRank)=>a.raw-b.raw||a.gap-b.gap

/** Only the resident tie-break changes between rooms. Stable promotion must
 * include later ties too: a resident displaced now may win the next slot. */
function promoteResidents(ranked:RecoveryRank[],start:number,residents:string|ReadonlySet<string>,ordered:boolean):number {
 const matches=(name:string)=>typeof residents==='string'?residents===name:residents.has(name)
 if(!ordered){
  // Non-finite public limits may produce a non-transitive comparator.
  if(start)ranked.splice(0,start)
  ranked.sort((a,b)=>compareRecovery(a,b)||Number(matches(b.name))-Number(matches(a.name)))
  return 0
 }
 for(let i=start+1;i<ranked.length;i++){
  const item=ranked[i]!
  if(!matches(item.name))continue
  let dest=i
  while(dest>start){
   const prev=ranked[dest-1]!
   if(compareRecovery(prev,item)!==0||matches(prev.name))break
   ranked[dest--]=prev
  }
  ranked[dest]=item
 }
 return start
}
/** Allocate recovery tiers in configured bed order; equal tiers retain actual beds. */
export function alphaPrioritizeRecovery(data:MowerSchedulingData,plan:MowerTaskPlan,preceding:MowerTaskPlan=EMPTY_PLAN,reservedSlots:ReadonlySet<string>=EMPTY_STRING_SET,reservedNames:ReadonlySet<string>=EMPTY_STRING_SET,configurationChanged=false):MowerTaskPlan{
 const hasPlan=hasOwnKeys(plan),hasPreceding=hasOwnKeys(preceding)
 if(!hasPlan&&!hasPreceding&&!configurationChanged)return plan
 if(!configurationChanged&&!hasOwnKeys(data.pendingGroupTransitions)&&!data.hasMultiGroup()){
  const dorms=data.dorms
  let hasAutoFree=false
  for(let i=0;i<dorms.length;i++)if(dorms[i]!.autoFree){hasAutoFree=true;break}
  if(!hasAutoFree&&!(hasPlan&&planTouchesDormOrResting(data,plan))&&!(hasPreceding&&planTouchesDormOrResting(data,preceding))){
   let allStable=true
   for(let i=0;i<dorms.length;i++){
    const b=dorms[i]!
    if(!data.effectiveFreeSlot(b))continue
    const cur=data.currentOperator(b.position[0],b.position[1])
    if(cur&&!data.recoveryDorm(b,cur.name)){allStable=false;break}
   }
   if(allStable)return plan
  }
 }
 const plans=hasPreceding?(hasPlan?[preceding,plan]:[preceding]):hasPlan?[plan]:[]
 const fixed=projectFixedRecoveryBeds(data,plans)
 const projected=fixed||!plans.length&&!hasOwnKeys(data.pendingGroupTransitions)?data:projectMowerArrangements(data,plans)
 let lockedRooms:Set<string>|undefined
 if(reservedSlots.size){
  lockedRooms=new Set<string>()
  for(const slot of reservedSlots)lockedRooms.add(slot.slice(0,slot.indexOf('\0')))
 }
 if(data.reservedProductBeds.size){
  lockedRooms??=new Set<string>()
  for(const slot of data.reservedProductBeds.keys())lockedRooms.add(slot.slice(0,slot.indexOf('\0')))
 }
 let explicit:Set<string>|undefined
 const dataDorms=data.dorms,dataOps=data.operators
 for(let i=0;i<dataDorms.length;i++){
  const bed=dataDorms[i]!,op=dataOps[bed.name]
  if(op&&(op.currentRoom!==bed.position[0]||op.currentIndex!==bed.position[1])){
   if(!explicit){
    explicit=new Set<string>()
    if(hasPreceding)for(const room in preceding){const row=preceding[room]!;for(let j=0;j<row.length;j++)explicit.add(row[j]!)}
    if(hasPlan)for(const room in plan){const row=plan[room]!;for(let j=0;j<row.length;j++)explicit.add(row[j]!)}
   }
   if(!explicit.has(op.name))(lockedRooms??=new Set<string>()).add(bed.position[0])
  }
 }
 const orderedIndices=orderMowerAlphaDormIndices(projected)
 const projDorms=fixed?.dorms??projected.dorms,projOps=fixed?.operators??projected.operators
 const readExclusionOnly=projected.canReadDormPrioritiesWithoutCaching()
 const effectiveBeds:MowerDormState[]=[],hasReservedNames=reservedNames.size>0
 for(let i=0;i<orderedIndices.length;i++){
  const bed=projDorms[orderedIndices[i]!]!
  if(!projected.effectiveFreeSlot(bed))continue
  effectiveBeds.push(bed)
  const op=projOps[bed.name]
  if(bed.name&&(!op||(hasReservedNames&&reservedNames.has(bed.name))||projected.freeRoomExcluded(bed.name,op)||projected.restMoodComplete(bed.name,op)||(readExclusionOnly?alphaDormExcluded(projected,bed.name,op):alphaRestingTier(projected,bed.name,undefined,op)===7)))(lockedRooms??=new Set<string>()).add(bed.position[0])
 }
 const beds=lockedRooms?effectiveBeds.filter(b=>!lockedRooms.has(b.position[0])):effectiveBeds
 const bedCount=beds.length
 const actualNames=new Array<string>(bedCount)
 let allSame=true
 for(let i=0;i<bedCount;i++){
  const b=beds[i]!,cur=data.currentOperator(b.position[0],b.position[1])?.name??''
  actualNames[i]=cur
  if(cur!==b.name)allSame=false
 }
 if(!configurationChanged&&allSame)return plan
 const first=new Map<string,number>()
 for(let i=0;i<bedCount;i++){
  const bed=beds[i]!,r=bed.position[0],idx=bed.position[1],prev=first.get(r)
  if(prev===undefined||idx<prev)first.set(r,idx)
 }
 const isFirstBed=new Array<boolean>(bedCount)
 for(let i=0;i<bedCount;i++){const bed=beds[i]!;isFirstBed[i]=bed.position[1]===first.get(bed.position[0])}
 const groups:number[][]=[]
 for(let i=0;i<bedCount;i++){
  const previous=groups[groups.length-1]
  if(previous&&!isFirstBed[i]&&beds[previous[0]!]!.position[0]===beds[i]!.position[0]&&!isFirstBed[previous[0]!])previous.push(i)
  else groups.push([i])
 }
 const fillerTier=8
 const ranks=new Map<string,RecoveryRank>(),unplaced:RecoveryRank[]=[]
 const projNow=projected.nowMicros
 let ordered=true
 for(let i=0;i<bedCount;i++){
  const name=beds[i]!.name
  if(!name)continue
  let rank=ranks.get(name)
  if(!rank){
   const op=projOps[name]!,raw=alphaRestingTier(projected,name,undefined,op)
   const level=hasRestingMood(op,projNow)&&restingMood(op,projNow)>=op.upperLimit?fillerTier:raw
   const gap=(mowerDormCandidateMoodForOp(projected,op,name)??24)-(op.upperLimit??24)
   if(!Number.isFinite(gap))ordered=false
   ranks.set(name,rank={name,raw,level,gap})
  }
  unplaced.push(rank)
 }
 if(unplaced.length>1)unplaced.sort(compareRecovery)
 // Active levels equal their raw tiers. Removing completed residents from
 // this order gives both the sorted quotas and the initial recovery order.
 const desired=new Array<number>(bedCount).fill(fillerTier),remaining:RecoveryRank[]=[]
 let hasTies=false
 for(let i=0;i<unplaced.length;i++){
  const rank=unplaced[i]!
  if(rank.level===fillerTier)continue
  const prev=remaining[remaining.length-1]
  if(prev&&compareRecovery(prev,rank)===0)hasTies=true
  desired[remaining.length]=rank.level
  remaining.push(rank)
 }
 const allocated=new Array<string|undefined>(bedCount)
 const groupCount=groups.length
 // Each group is a contiguous slice of the sorted tiers. Consume one entry
 // per resident, keeping the remaining quotas in ascending order.
 const retain=(index:number,completedOnly=false)=>{
  const group=groups[index]!
  for(let j=0;j<group.length;j++){
   const bedIdx=group[j]!,name=beds[bedIdx]!.name
   if(!name||allocated[bedIdx]!==undefined||actualNames[bedIdx]!==name)continue
   const rank=ranks.get(name)!,level=rank.level
   if(completedOnly&&level!==fillerTier)continue
   const n=unplaced.indexOf(rank)
   if(n<0)continue
   for(let k=0;k<group.length;k++){
    const slot=group[k]!
    if(desired[slot]!==level)continue
    desired[slot]=-1;allocated[bedIdx]=name;unplaced.splice(n,1)
    break
   }
  }
 }
 const fill=(index:number,includeFillers=false)=>{
  const group=groups[index]!
  let cursor=0
  for(let j=0;j<group.length;j++){
   const slot=group[j]!,level=desired[slot]!
   if(level<0||!includeFillers&&level===fillerTier)continue
   while(allocated[group[cursor]!]!==undefined)cursor++
   let n=0
   while(n<unplaced.length&&unplaced[n]!.level!==level)n++
   allocated[group[cursor++]!]=unplaced[n]?.name??''
   if(n<unplaced.length)unplaced.splice(n,1)
   desired[slot]=-1
  }
 }
 const targets:number[]=[],ordinary:number[]=[]
 for(let i=0;i<groupCount;i++){if(isFirstBed[groups[i]![0]!])targets.push(i);else ordinary.push(i)}
 // Quotas already follow the full order, including ordinary beds before later single-target beds.
 for(let i=0;i<groupCount;i++)retain(i,true)
 for(let i=0;i<targets.length;i++)retain(targets[i]!)
 for(let i=0;i<targets.length;i++)fill(targets[i]!)
 for(let i=0;i<ordinary.length;i++)retain(ordinary[i]!)
 for(let i=0;i<ordinary.length;i++)fill(ordinary[i]!)
 for(let i=0;i<groupCount;i++)fill(i,true)
 let targetChanged=false
 for(let i=0;i<targets.length;i++){
  const bedIdx=groups[targets[i]!]![0]!
  if(allocated[bedIdx]!==actualNames[bedIdx]){targetChanged=true;break}
 }
 if(targetChanged){
  // A changed single-target owner releases equal-tier bed preservation across dorms.
  // Keep full-morale padding in its compatible quota; rank recovering residents first.
  if(!ordered){
   remaining.length=0
   for(let i=0;i<bedCount;i++){const rank=ranks.get(beds[i]!.name);if(rank&&rank.level!==fillerTier)remaining.push(rank)}
  }
  let cursor=0
  for(let i=0;i<bedCount;i++){const n=allocated[i];if(n&&ranks.get(n)!.level!==fillerTier)allocated[i]=undefined}
  for(let g=0;g<groupCount;g++){
   const group=groups[g]!
   if(group.length===1){
    const slot=group[0]!
    if(allocated[slot]!==undefined)continue
    const resident=actualNames[slot]!
    if(hasTies||!ordered)cursor=promoteResidents(remaining,cursor,resident,ordered)
    allocated[slot]=remaining[cursor++]?.name
    continue
   }
   const slots:number[]=[],residents=hasTies||!ordered?new Set<string>():undefined
   for(let j=0;j<group.length;j++){
    const bedIdx=group[j]!
    if(allocated[bedIdx]===undefined){slots.push(bedIdx);residents?.add(actualNames[bedIdx]!)}
   }
   if(!slots.length)continue
   if(residents)cursor=promoteResidents(remaining,cursor,residents,ordered)
   const selected:string[]=[]
   for(let j=0;j<slots.length&&cursor<remaining.length;j++)selected.push(remaining[cursor++]!.name)
   for(let j=0;j<slots.length;j++){
    const bedIdx=slots[j]!,name=actualNames[bedIdx]!,index=selected.indexOf(name)
    if(index>=0){allocated[bedIdx]=name;selected.splice(index,1)}
   }
   let sCursor=0
   for(let j=0;j<slots.length;j++){const bedIdx=slots[j]!;if(allocated[bedIdx]===undefined)allocated[bedIdx]=selected[sCursor++]!}
  }
 }
 // Preserve protected rooms and occupied-bed tiers while keeping skill-bearing workers off multi-Free first beds.
 const providers:string[]=[]
 for(let i=0;i<bedCount;i++){const name=allocated[i];if(name&&projOps[name]?.singleRecoveryManager&&ranks.get(name)!.level!==fillerTier)providers.push(name)}
 if(providers.length){
  const allBeds=effectiveBeds,placed=new Set<string>()
  if(providers.length>1)providers.sort((a,b)=>compareRecovery(ranks.get(a)!,ranks.get(b)!))
  for(let p=0;p<providers.length;p++){
   const name=providers[p]!
   let sourceIdx=-1
   for(let i=0;i<bedCount;i++){if(allocated[i]===name){sourceIdx=i;break}}
   const sourceCost=singleRecoveryBedCost(beds[sourceIdx]!,allBeds),nameTier=ranks.get(name)!.level
   if(!sourceCost){placed.add(name);continue}
   let destIdx=-1
   for(let i=0;i<bedCount;i++){
    const occupant=allocated[i]??''
    if(!placed.has(occupant)&&(!occupant||ranks.get(occupant)!.level===nameTier)&&singleRecoveryBedCost(beds[i]!,allBeds)<sourceCost){destIdx=i;break}
   }
   if(destIdx>=0){allocated[sourceIdx]=allocated[destIdx]??'';allocated[destIdx]=name}
   placed.add(name)
  }
 }
 let anyDiff=false
 for(let i=0;i<bedCount;i++){if(allocated[i]!==beds[i]!.name){anyDiff=true;break}}
 if(!anyDiff)return plan
 const result=clonePlan(plan),projPlan=projected.plan
 for(let i=0;i<bedCount;i++){
  const bed=beds[i]!,name=allocated[i]!
  if(name!==bed.name){
   const r=bed.position[0]
   ;(result[r]??=new Array<string>(projPlan[r]!.length).fill('Current'))[bed.position[1]]=name||'Free'
  }
 }
 return result
}
function groupIsRestingInPlan(data:MowerSchedulingData,plan:MowerTaskPlan,group:string):boolean{
 if(!data.groupIsResting(group))return false
 const members=data.groupReadonly(group),opMap=data.operators
 for(let i=0;i<members.length;i++){
  const n=members[i]!,op=opMap[n]!
  if(!(op.room.charCodeAt(0)===100&&op.room.startsWith('dorm'))&&!op.workaholic&&plan[op.room]?.[op.index]===n)return false
 }
 return true
}
function applySingleGroupDormCorrection(data:MowerSchedulingData,plan:MowerTaskPlan,group:string,op:MowerOperatorState):void{
 const resting=groupIsRestingInPlan(data,plan,group)
 const actual=data.currentOperator(op.room,op.index),actualName=actual?.name
 let desired=op.name
 if(resting){
  if(op.replacement.includes('Free')&&op.nativeName!=='菲亚梅塔')desired=actual&&actualName!==op.name?actualName!:'Free'
  else{
   const opMap=data.operators,candidates=data.replacementCandidates(op)
   if(actual){
    const aIdx=candidates.indexOf(actualName!)
    if(aIdx>0){candidates.splice(aIdx,1);candidates.unshift(actualName!)}
   }
   const reserved=new Set<string>()
   for(const room in plan){
    const row=plan[room]!
    for(let index=0;index<row.length;index++){if(room!==op.room||index!==op.index)reserved.add(row[index]!)}
   }
   let found:string|undefined
   for(let c=0;c<candidates.length;c++){
    const n=candidates[c]!,cover=opMap[n]
    if(cover&&!data.excludedCandidates.has(n)&&!reserved.has(n)&&!data.busyRestingNames.has(n)&&(!cover.isHigh()||mowerSameGroupPrimaryReplacement(data,op,n))&&(actualName===n||!data.dormReplacementForSlot(n,cover.currentRoom,cover.currentIndex)&&(!cover.currentRoom||cover.isResting()))){found=n;break}
   }
   desired=found??op.name
  }
 }
 if(!plan[op.room]&&actualName===desired)return
 ;(plan[op.room]??=Array(data.plan[op.room]!.length).fill('Current'))[op.index]=actualName===desired?'Current':desired
}
function applyGroupDormCorrection(data:MowerSchedulingData,plan:MowerTaskPlan,group:string,residents:readonly MowerOperatorState[]):void{
 const rLen=residents.length
 if(rLen===1){applySingleGroupDormCorrection(data,plan,group,residents[0]!);return}
 const opMap=data.operators
 const resting=groupIsRestingInPlan(data,plan,group)
 const desiredList=new Array<string>(rLen),actualNames=new Array<string|undefined>(rLen)
 for(let r=0;r<rLen;r++){
  const op=residents[r]!,actual=data.currentOperator(op.room,op.index)
  actualNames[r]=actual?.name
  let desired=op.name
  if(resting){
   if(op.replacement.includes('Free')&&op.nativeName!=='菲亚梅塔')desired=actual&&actual.name!==op.name?actual.name:'Free'
   else{
    const candidates=data.replacementCandidates(op)
    if(actual){
     const aIdx=candidates.indexOf(actual.name)
     if(aIdx>0){candidates.splice(aIdx,1);candidates.unshift(actual.name)}
    }
    const reserved=new Set<string>()
    for(const room in plan){
     const row=plan[room]!
     for(let index=0;index<row.length;index++){if(room!==op.room||index!==op.index)reserved.add(row[index]!)}
    }
    for(let k=0;k<r;k++)reserved.add(desiredList[k]!)
    let found:string|undefined
    for(let c=0;c<candidates.length;c++){
     const n=candidates[c]!,cover=opMap[n]
     if(cover&&!data.excludedCandidates.has(n)&&!reserved.has(n)&&!data.busyRestingNames.has(n)&&(!cover.isHigh()||mowerSameGroupPrimaryReplacement(data,op,n))&&(actual?.name===n||!data.dormReplacementForSlot(n,cover.currentRoom,cover.currentIndex)&&(!cover.currentRoom||cover.isResting()))){found=n;break}
    }
    desired=found??op.name
   }
  }
  desiredList[r]=desired
 }
 for(let r=0;r<rLen;r++){
  const op=residents[r]!,name=desiredList[r]!,actualName=actualNames[r]
  if(!plan[op.room]&&actualName===name)continue
  ;(plan[op.room]??=Array(data.plan[op.room]!.length).fill('Current'))[op.index]=actualName===name?'Current':name
 }
}
export function alphaCorrectGroupDorms(data:MowerSchedulingData,plan:MowerTaskPlan,positions?:Set<string>):void{
 const opMap=data.operators,hasMulti=data.hasMultiGroup()
 let firstGroup:string|undefined
 let firstResident:MowerOperatorState|undefined
 let firstResidents:MowerOperatorState[]|undefined
 let multiGroups=false
 for(const group of data.groupKeys()){
  const members=data.groupReadonly(group)
  let groupMatch=false
  for(let i=0;i<members.length;i++){
   const op=opMap[members[i]!]!
   if((hasMulti&&op.multiGroup)||op.room.charCodeAt(0)!==100||!op.room.startsWith('dorm'))continue
   if(positions&&!positions.has(alphaPosition(op.room,op.index)))continue
   if(!groupMatch){
    groupMatch=true
    if(firstGroup===undefined){firstGroup=group;firstResident=op}
    else{multiGroups=true;break}
   }else{
    if(!firstResidents)firstResidents=[firstResident!]
    firstResidents.push(op)
   }
  }
  if(multiGroups)break
 }
 if(multiGroups){
  const ops=data.operatorList()
  const residentsByGroup=new Map<string,MowerOperatorState[]>()
  for(let i=0;i<ops.length;i++){
   const op=ops[i]!
   if(!op.group||(hasMulti&&op.multiGroup)||op.room.charCodeAt(0)!==100||!op.room.startsWith('dorm'))continue
   if(positions&&!positions.has(alphaPosition(op.room,op.index)))continue
   let list=residentsByGroup.get(op.group)
   if(!list){list=[];residentsByGroup.set(op.group,list)}
   list.push(op)
  }
  for(const [group,residents] of residentsByGroup)applyGroupDormCorrection(data,plan,group,residents)
 }else if(firstGroup!==undefined){
  if(firstResidents)applyGroupDormCorrection(data,plan,firstGroup,firstResidents)
  else applySingleGroupDormCorrection(data,plan,firstGroup,firstResident!)
 }
 for(const room in plan){
  const names=plan[room]!
  let allCurrent=true
  for(let i=0;i<names.length;i++){if(names[i]!=='Current'){allCurrent=false;break}}
  if(allCurrent)delete plan[room]
 }
}
type MigrationCandidate={name:string;order:number;time?:number;position:[string,number]}
function alphaNativeReturn(data:MowerSchedulingData,plan:MowerTaskPlan,names:Iterable<string>):void {
 for(const name of names){const op=data.operators[name];if(!op?.room||!data.plan[op.room])continue;const row=plan[op.room]??=Array(data.plan[op.room]!.length).fill('Current');if(['Current',name].includes(row[op.index]!))row[op.index]=name}
}
function alphaRecoveryAssignments(data:MowerSchedulingData,beds:MowerDormState[],candidates:MigrationCandidate[],clear=true){
 const protectedNames=new Set(candidates.filter(c=>{const op=data.operators[c.name]!;return !!op.dormRecoveryRoom&&op.currentRoom===op.dormRecoveryRoom&&op.currentIndex===op.dormRecoveryIndex}).map(c=>c.name))
 const kept=candidates.slice(0,beds.length)
 for(const candidate of candidates.slice(beds.length))if(protectedNames.has(candidate.name)){
  const reverse=[...kept].reverse().findIndex(other=>!protectedNames.has(other.name)&&alphaRestingTier(data,candidate.name)<=alphaRestingTier(data,other.name))
  if(reverse>=0)kept[kept.length-1-reverse]=candidate
 }
 kept.sort((a,b)=>candidates.indexOf(a)-candidates.indexOf(b))
 const available=[...beds],assignments=new Map<string,MigrationCandidate>()
 const assign=(bed:MowerDormState,c:MigrationCandidate)=>{assignments.set(alphaPosition(...bed.position),c);available.splice(available.indexOf(bed),1)}
 for(const c of kept)if(protectedNames.has(c.name)){const op=data.operators[c.name]!,same=available.filter(b=>b.position[0]===op.dormRecoveryRoom),bed=same.find(b=>b.position[0]===op.currentRoom&&b.position[1]===op.currentIndex)??same[0];if(bed)assign(bed,c)}
 for(const c of kept)if(![...assignments.values()].includes(c)){const bed=available.find(b=>alphaPosition(...b.position)===alphaPosition(...c.position));if(bed)assign(bed,c)}
 for(const c of kept)if(![...assignments.values()].includes(c)&&available[0])assign(available[0],c)
 if(clear)for(const name of protectedNames){const op=data.operators[name]!,destination=[...assignments].find(([,c])=>c.name===name)?.[0];if(destination!==alphaPosition(op.currentRoom,op.currentIndex))op.clearDormRecovery()}
 const keptNames=new Set(kept.map(c=>c.name))
 return {assignments,dropped:candidates.filter(c=>!keptNames.has(c.name))}
}
/** Preserve valid beds; rank only decides who fits after capacity changes. */
export function alphaRebalanceDorms(data:MowerSchedulingData,previous:MowerDormState[],reserved:ReadonlySet<string>=EMPTY_STRING_SET,reservedSlots:ReadonlySet<string>=EMPTY_STRING_SET):MowerTaskPlan {
 const unique=new Map<string,MigrationCandidate>()
 previous.forEach((bed,order)=>{if(bed.name&&data.operators[bed.name]&&!reserved.has(bed.name)&&!unique.has(bed.name))unique.set(bed.name,{name:bed.name,order,time:bed.timeMicros,position:bed.position})})
 if(!unique.size)return {}
 const candidates=[...unique.values()].sort((a,b)=>compareAlphaKeys(alphaRestingKey(data,a.name),alphaRestingKey(data,b.name))||a.order-b.order),beds=data.dorms.filter(b=>data.effectiveFreeSlot(b)&&!reservedSlots.has(alphaPosition(...b.position)))
 const {assignments,dropped}=alphaRecoveryAssignments(data,beds,candidates),plan:MowerTaskPlan={},destinations=new Set<string>()
 for(const c of dropped){
  const op=data.operators[c.name]!;if(!op.isHigh())continue
  const recalling=op.group?data.group(op.group):[op.name]
  if(recalling.some(name=>{const member=data.operators[name]!;return reserved.has(name)||reservedSlots.has(alphaPosition(member.room,member.index))}))throw new MowerShiftPreviewError('宿舍迁移召回与已确认换人冲突，暂缓切表')
  alphaNativeReturn(data,plan,recalling)
 }
 for(const bed of beds){const c=assignments.get(alphaPosition(...bed.position));if(!c)continue;destinations.add(alphaPosition(...bed.position));if(data.currentOperator(...bed.position)?.name!==c.name)(plan[bed.position[0]]??=Array(data.plan[bed.position[0]]!.length).fill('Current'))[bed.position[1]]=c.name;bed.name=c.name;bed.timeMicros=c.time}
 const effective=new Set(beds.map(b=>alphaPosition(...b.position)))
 for(const c of candidates)if(!destinations.has(alphaPosition(...c.position))&&!reservedSlots.has(alphaPosition(...c.position))&&data.plan[c.position[0]]?.[c.position[1]]!==undefined)(plan[c.position[0]]??=Array(data.plan[c.position[0]]!.length).fill('Current'))[c.position[1]]=effective.has(alphaPosition(...c.position))?'Free':data.plan[c.position[0]]![c.position[1]]!
 for(const bed of data.dorms)if(!destinations.has(alphaPosition(...bed.position))&&!reservedSlots.has(alphaPosition(...bed.position)))bed.reset()
 return Object.fromEntries(Object.entries(plan).filter(([,names])=>names.some(n=>n!=='Current')))
}
/** Closing a temporary group bed recalls every member of a displaced main group. */
export function alphaRebalanceClosingDorms(data:MowerSchedulingData,plan:MowerTaskPlan,initial:Iterable<string>):Set<string> {
 const recalled=new Set(initial)
 const dorms=data.dorms
 let hasAutoFree=false
 for(let i=0;i<dorms.length;i++){if(dorms[i]!.autoFree){hasAutoFree=true;break}}
 if(!hasAutoFree)return recalled
 const closing=new Set<string>()
 for(const room in plan){
  const row=plan[room]!,planRow=data.plan[room]
  if(!planRow)continue
  for(let index=0;index<row.length;index++){
   const name=row[index]!
   if(name===''||name==='Current'||name==='Free'||planRow[index]!==name)continue
   for(let i=0;i<dorms.length;i++){
    const b=dorms[i]!
    if(b.autoFree&&b.position[0]===room&&b.position[1]===index){closing.add(alphaPosition(room,index));break}
   }
  }
 }
 if(!closing.size)return recalled
 const original=data.dorms.flatMap((bed,order)=>bed.name&&data.operators[bed.name]?[{name:bed.name,order,time:bed.timeMicros,position:bed.position}]:[])
 const inactive=new Set([...recalled].map(name=>data.operators[name]?.group??'').filter(Boolean))
 let beds:MowerDormState[]=[],candidates:MigrationCandidate[]=[]
 for(;;){
  beds=data.dorms.filter(b=>!closing.has(alphaPosition(...b.position))&&data.effectiveFreeSlot(b,inactive))
  const seen=new Set<string>()
  candidates=original.filter(c=>{const op=data.operators[c.name]!;if(seen.has(c.name)||recalled.has(c.name)||op.group&&inactive.has(op.group))return false;seen.add(c.name);return true}).sort((a,b)=>compareAlphaKeys(alphaRestingKey(data,a.name),alphaRestingKey(data,b.name))||a.order-b.order)
  const {dropped}=alphaRecoveryAssignments(data,beds,candidates,false)
  const groups=new Set(dropped.map(c=>data.operators[c.name]!).filter(op=>op.isHigh()&&op.group&&!inactive.has(op.group)).map(op=>op.group))
  if(!groups.size)break
  for(const group of groups){const members=data.group(group);members.forEach(name=>recalled.add(name));inactive.add(group);alphaNativeReturn(data,plan,members);for(const name of members){const op=data.operators[name]!;if(data.dorms.some(b=>b.position[0]===op.room&&b.position[1]===op.index&&b.autoFree))closing.add(alphaPosition(op.room,op.index))}}
 }
 const {assignments}=alphaRecoveryAssignments(data,beds,candidates)
 for(const bed of data.dorms){
  if(closing.has(alphaPosition(...bed.position))){bed.reset();continue}
  const c=assignments.get(alphaPosition(...bed.position)),desired=c?.name??''
  if(bed.name!==desired)(plan[bed.position[0]]??=Array(data.plan[bed.position[0]]!.length).fill('Current'))[bed.position[1]]=desired||'Free'
  bed.name=desired;bed.timeMicros=c?.time
 }
 return recalled
}
