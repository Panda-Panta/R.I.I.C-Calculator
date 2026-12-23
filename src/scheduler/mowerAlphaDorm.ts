import {MowerShiftPreviewError} from './mowerNativeErrors'
import {mowerDormIsolationCost} from './mowerDormIsolation'
import {mowerDormCapacityAllows} from './mowerDormCapacity'
import { orderMowerAlphaDormIndices } from './mowerDormOrder'
import {mowerSameGroupPrimaryReplacement,mowerArrangementGroupTransitions} from './mowerSharedGroups'
// October 3 alpha b2d9ac85fe070e805aadf0d5f44fc095c1e95253 (Mower, MIT).
// Shared identity and takeover rules; actual room I/O stays in the adapter.
import {restingMood,hasRestingMood} from './mowerOperatorState'
import type {MowerSchedulingData,MowerDormState} from './mowerSchedulingData'
import {projectMowerArrangements} from './mowerObservations'
import type {MowerTaskPlan} from './mowerTaskQueue'
import {alphaPosition,alphaFullDormFiller,alphaRestingTier,alphaRestingKey,compareAlphaKeys,alphaBedTakeoverAllowed} from './mowerDormPolicy'

export {alphaPosition,alphaFullDynamicCandidate,alphaFullDormFiller,alphaRestingTier,alphaRestingKey,compareAlphaKeys,alphaBedTakeoverAllowed} from './mowerDormPolicy'
export {mowerMatchReplacements} from './mowerSharedGroups'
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
 if(reqTier===7||data.restMoodComplete(name))return undefined
 let vip=0
 for(const room in data.plan)if(room.startsWith('dorm'))vip++
 const indices=orderMowerAlphaDormIndices(data,activeGroups)
 let lowOrder=reqTier<=1
 if(!lowOrder){
  const dOrder=data.dormOrder
  for(let i=0;i<dOrder.length;i++)if(dOrder[i]!.endsWith('_low')){lowOrder=true;break}
 }
 const dorms=data.dorms,hasReserved=!!reservedSlots?.size,isSingleManager=!!data.operators[name]?.singleRecoveryManager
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
   const [tier,mood]=alphaRestingKey(data,bed.name)
   c0=alphaFullDormFiller(data,bed.name)?1:2;c1=-tier;c2=single;c3=isolation;c4=-mood
  }
  if(bestIdx===undefined||c0<b0||(c0===b0&&(c1<b1||(c1===b1&&(c2<b2||(c2===b2&&(c3<b3||(c3===b3&&c4<b4)))))))){
   bestIdx=i;b0=c0;b1=c1;b2=c2;b3=c3;b4=c4
  }
 }
 return bestIdx
}
/** Allocate recovery tiers in configured bed order; equal tiers retain actual beds. */
export function alphaPrioritizeRecovery(data:MowerSchedulingData,plan:MowerTaskPlan,preceding:MowerTaskPlan={},reservedSlots:ReadonlySet<string>=new Set(),reservedNames:ReadonlySet<string>=new Set(),configurationChanged=false):MowerTaskPlan{
 if(!hasOwnKeys(plan)&&!hasOwnKeys(preceding)&&!configurationChanged)return plan
 const projected=projectMowerArrangements(data,[preceding,plan])
 const explicit=new Set<string>()
 for(const room in preceding){const row=preceding[room]!;for(let i=0;i<row.length;i++)explicit.add(row[i]!)}
 for(const room in plan){const row=plan[room]!;for(let i=0;i<row.length;i++)explicit.add(row[i]!)}
 const lockedRooms=new Set<string>()
 for(const slot of reservedSlots)lockedRooms.add(slot.slice(0,slot.indexOf('\0')))
 for(const slot of data.reservedProductBeds.keys())lockedRooms.add(slot.slice(0,slot.indexOf('\0')))
 for(let i=0;i<data.dorms.length;i++){
  const bed=data.dorms[i]!,op=data.operators[bed.name]
  if(op&&!explicit.has(op.name)&&(op.currentRoom!==bed.position[0]||op.currentIndex!==bed.position[1]))lockedRooms.add(bed.position[0])
 }
 const orderedIndices=orderMowerAlphaDormIndices(projected)
 const effectiveBeds:MowerDormState[]=[]
 for(let i=0;i<orderedIndices.length;i++){
  const bed=projected.dorms[orderedIndices[i]!]!
  if(!projected.effectiveFreeSlot(bed))continue
  effectiveBeds.push(bed)
  if(bed.name&&(!projected.operators[bed.name]||reservedNames.has(bed.name)||projected.freeRoomExcluded(bed.name)||projected.restMoodComplete(bed.name)||alphaRestingTier(projected,bed.name)===7))lockedRooms.add(bed.position[0])
 }
 const beds:MowerDormState[]=[]
 for(let i=0;i<effectiveBeds.length;i++){
  const bed=effectiveBeds[i]!
  if(!lockedRooms.has(bed.position[0]))beds.push(bed)
 }
 const actual=new Map<string,string>()
 let allSame=true
 for(let i=0;i<beds.length;i++){
  const b=beds[i]!,pos=alphaPosition(b.position[0],b.position[1]),cur=data.currentOperator(b.position[0],b.position[1])?.name??''
  actual.set(pos,cur)
  if(cur!==b.name)allSame=false
 }
 if(!configurationChanged&&allSame)return plan
 const first=new Map<string,number>()
 for(let i=0;i<beds.length;i++){
  const bed=beds[i]!,r=bed.position[0],idx=bed.position[1],prev=first.get(r)
  if(prev===undefined||idx<prev)first.set(r,idx)
 }
 const isFirst=(bed:MowerDormState)=>bed.position[1]===first.get(bed.position[0])
 const groups:MowerDormState[][]=[]
 for(let i=0;i<beds.length;i++){
  const bed=beds[i]!
  const previous=groups[groups.length-1]
  if(previous&&!isFirst(bed)&&previous[0]!.position[0]===bed.position[0]&&!isFirst(previous[0]!))previous.push(bed)
  else groups.push([bed])
 }
 const fillerTier=8
 const tierCache=new Map<string,number>(),keyCache=new Map<string,[number,number]>()
 const tier=(name:string)=>{
  if(!name)return fillerTier
  let v=tierCache.get(name)
  if(v===undefined){
   const op=projected.operators[name]!
   v=hasRestingMood(op,projected.nowMicros)&&restingMood(op,projected.nowMicros)>=op.upperLimit?fillerTier:alphaRestingTier(projected,name)
   tierCache.set(name,v)
  }
  return v
 }
 const restingKey=(name:string):[number,number]=>{
  let k=keyCache.get(name)
  if(!k){k=alphaRestingKey(projected,name);keyCache.set(name,k)}
  return k
 }
 const names:string[]=[]
 const desired:number[]=new Array(beds.length)
 for(let i=0;i<beds.length;i++){
  const n=beds[i]!.name
  if(n)names.push(n)
  desired[i]=tier(n)
 }
 if(names.length>1)names.sort((a,b)=>compareAlphaKeys(restingKey(a),restingKey(b)))
 if(desired.length>1)desired.sort((a,b)=>a-b)
 const allocations=new Map<string,string>()
 let offset=0
 const quotas:Map<number,number>[]=new Array(groups.length)
 for(let g=0;g<groups.length;g++){
  const group=groups[g]!,quota=new Map<number,number>()
  for(let j=0;j<group.length;j++){const level=desired[offset+j]!;quota.set(level,(quota.get(level)??0)+1)}
  offset+=group.length
  quotas[g]=quota
 }
 const assign=(bed:MowerDormState,name:string,quota:Map<number,number>,level:number)=>{
  allocations.set(alphaPosition(bed.position[0],bed.position[1]),name);quota.set(level,quota.get(level)!-1)
  if(name){const idx=names.indexOf(name);if(idx>=0)names.splice(idx,1)}
 }
 const retain=(index:number,completedOnly=false)=>{
  const quota=quotas[index]!,group=groups[index]!
  for(let j=0;j<group.length;j++){
   const bed=group[j]!,key=alphaPosition(bed.position[0],bed.position[1]),level=tier(bed.name)
   if(allocations.has(key)||completedOnly&&(!bed.name||level!==fillerTier))continue
   if(bed.name&&actual.get(key)===bed.name&&names.includes(bed.name)&&quota.get(level))assign(bed,bed.name,quota,level)
  }
 }
 const fill=(index:number,includeFillers=false)=>{
  const quota=quotas[index]!,group=groups[index]!,vacant:MowerDormState[]=[]
  for(let j=0;j<group.length;j++){const b=group[j]!;if(!allocations.has(alphaPosition(b.position[0],b.position[1])))vacant.push(b)}
  let vCursor=0
  const entries=[...quota].sort(([a],[b])=>a-b)
  for(let e=0;e<entries.length;e++){
   const [level,count]=entries[e]!
   if(level===fillerTier&&!includeFillers)continue
   for(let i=0;i<count;i++){
    let found=''
    for(let n=0;n<names.length;n++){if(tier(names[n]!)===level){found=names[n]!;break}}
    assign(vacant[vCursor++]!,found,quota,level)
   }
  }
 }
 const targets:number[]=[],ordinary:number[]=[]
 for(let i=0;i<groups.length;i++){if(isFirst(groups[i]![0]!))targets.push(i);else ordinary.push(i)}
 // Quotas already follow the full order, including ordinary beds before later single-target beds.
 for(let i=0;i<groups.length;i++)retain(i,true)
 for(let i=0;i<targets.length;i++)retain(targets[i]!)
 for(let i=0;i<targets.length;i++)fill(targets[i]!)
 for(let i=0;i<ordinary.length;i++)retain(ordinary[i]!)
 for(let i=0;i<ordinary.length;i++)fill(ordinary[i]!)
 for(let i=0;i<groups.length;i++)fill(i,true)
 let targetChanged=false
 for(let i=0;i<targets.length;i++){
  const pos=alphaPosition(groups[targets[i]!]![0]!.position[0],groups[targets[i]!]![0]!.position[1])
  if(allocations.get(pos)!==actual.get(pos)){targetChanged=true;break}
 }
 if(targetChanged){
  // A changed single-target owner releases equal-tier bed preservation across dorms.
  // Keep full-morale padding in its compatible quota; rank recovering residents first.
  const remaining:string[]=[]
  for(let i=0;i<beds.length;i++){const n=beds[i]!.name;if(n&&tier(n)!==fillerTier)remaining.push(n)}
  for(const [position,name] of allocations)if(tier(name)!==fillerTier)allocations.delete(position)
  for(let g=0;g<groups.length;g++){
   const group=groups[g]!,slots:MowerDormState[]=[],residents=new Set<string|undefined>()
   for(let j=0;j<group.length;j++){
    const b=group[j]!,pos=alphaPosition(b.position[0],b.position[1])
    if(!allocations.has(pos)){slots.push(b);residents.add(actual.get(pos))}
   }
   remaining.sort((a,b)=>compareAlphaKeys(restingKey(a),restingKey(b))||Number(residents.has(b))-Number(residents.has(a)))
   const selected=remaining.splice(0,slots.length)
   for(let j=0;j<slots.length;j++){
    const position=alphaPosition(slots[j]!.position[0],slots[j]!.position[1]),name=actual.get(position)??'',index=selected.indexOf(name)
    if(index>=0){allocations.set(position,name);selected.splice(index,1)}
   }
   let sCursor=0
   for(let j=0;j<slots.length;j++){const position=alphaPosition(slots[j]!.position[0],slots[j]!.position[1]);if(!allocations.has(position))allocations.set(position,selected[sCursor++]!)}
  }
 }
 // Preserve protected rooms and occupied-bed tiers while keeping skill-bearing workers off multi-Free first beds.
 const providers:string[]=[]
 for(const name of allocations.values())if(name&&projected.operators[name]?.singleRecoveryManager&&tier(name)!==fillerTier)providers.push(name)
 if(providers.length){
  const allBeds=effectiveBeds,placed=new Set<string>()
  if(providers.length>1)providers.sort((a,b)=>compareAlphaKeys(restingKey(a),restingKey(b)))
  for(let p=0;p<providers.length;p++){
   const name=providers[p]!
   let source:MowerDormState|undefined
   for(let i=0;i<beds.length;i++){if(allocations.get(alphaPosition(beds[i]!.position[0],beds[i]!.position[1]))===name){source=beds[i]!;break}}
   const sourceCost=singleRecoveryBedCost(source!,allBeds),nameTier=tier(name)
   let destination:MowerDormState|undefined
   for(let i=0;i<beds.length;i++){
    const b=beds[i]!,occupant=allocations.get(alphaPosition(b.position[0],b.position[1]))??''
    if(!placed.has(occupant)&&singleRecoveryBedCost(b,allBeds)<sourceCost&&(!occupant||tier(occupant)===nameTier)){destination=b;break}
   }
   if(destination){const sourceKey=alphaPosition(source!.position[0],source!.position[1]),targetKey=alphaPosition(destination.position[0],destination.position[1]);allocations.set(sourceKey,allocations.get(targetKey)??'');allocations.set(targetKey,name)}
   placed.add(name)
  }
 }
 const result=clonePlan(plan)
 for(let i=0;i<beds.length;i++){
  const bed=beds[i]!,name=allocations.get(alphaPosition(bed.position[0],bed.position[1]))!
  if(name!==bed.name)(result[bed.position[0]]??=Array(projected.plan[bed.position[0]]!.length).fill('Current'))[bed.position[1]]=name||'Free'
 }
 return result
}
export function alphaCorrectGroupDorms(data:MowerSchedulingData,plan:MowerTaskPlan,positions?:Set<string>):void{
 const ops=data.operatorList(),opMap=data.operators
 const residentsByGroup=new Map<string,MowerSchedulingData['operators'][string][]>()
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(!op.group||op.multiGroup||!op.room.startsWith('dorm'))continue
  if(positions&&!positions.has(alphaPosition(op.room,op.index)))continue
  let list=residentsByGroup.get(op.group)
  if(!list){list=[];residentsByGroup.set(op.group,list)}
  list.push(op)
 }
 if(residentsByGroup.size){
  for(const [group,residents] of residentsByGroup){
   let resting=data.groupIsResting(group)
   if(resting){
    const members=data.group(group)
    for(let i=0;i<members.length;i++){
     const n=members[i]!,op=opMap[n]!
     if(!op.room.startsWith('dorm')&&!op.workaholic&&plan[op.room]?.[op.index]===n){resting=false;break}
    }
   }
   const rLen=residents.length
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
export function alphaRebalanceDorms(data:MowerSchedulingData,previous:MowerDormState[],reserved=new Set<string>(),reservedSlots:ReadonlySet<string>=new Set()):MowerTaskPlan {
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
