import type {MowerTaskPlan} from './mowerTaskQueue'
// Port of default available_free / _find_dorm_slot / assign_dorm(_group).
// Source: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
import {hasRestingMood,rescueMoodThreshold,restingMood,type MowerOperatorState} from './mowerOperatorState'
import {MowerDormState,type MowerSchedulingData} from './mowerSchedulingData'
import {alphaRestingTier,alphaRestingKey,compareAlphaKeys,alphaSlotTakable,alphaFindDormSlot,alphaFullDynamicCandidate,alphaBedTakeoverAllowed,alphaFullDormFiller,alphaPosition} from './mowerAlphaDorm'
import {orderMowerAlphaDormIndices} from './mowerDormOrder'
import {mowerDormCandidateMoodForOp} from './mowerDormMood'
const NO_STANDBY:ReadonlySet<string>=new Set()
function defaultOnly(data:MowerSchedulingData){if(data.policy.experimentalDormLogic)throw new Error('Experimental resting tiers require their source port')}
export function mowerStandbyCanYield(data:MowerSchedulingData,op:MowerOperatorState):boolean {
 return data.canStandby(op)&&hasRestingMood(op,data.nowMicros)&&restingMood(op,data.nowMicros)>=rescueMoodThreshold(op,data.policy)
}
export function mowerAvailableFree(data:MowerSchedulingData,type:'high'|'low'='high',now=data.nowMicros):number {
 if(data.alpha){
  const rooms=new Set<string>()
  let effective=0,high=0,low=0
  for(const bed of data.dorms){
   if(!data.effectiveFreeSlot(bed))continue
   rooms.add(bed.position[0]);effective++
   if(!data.operators[bed.name])continue
   if(alphaRestingTier(data,bed.name)<=1)high++
   else low++
  }
  return type==='high'?Math.max(0,rooms.size-high):effective-low-Math.max(high,rooms.size)
 }
 defaultOnly(data)
 const effective=data.dorms.filter(b=>data.effectiveFreeSlot(b))
 const count=new Set(effective.map(b=>b.position[0])).size
 let high=0,low=0
 for(const bed of effective){
  const op=data.operators[bed.name];if(!op||op.workshop)continue
  if(bed.timeMicros!==undefined&&bed.timeMicros<now){
   if(op.isHigh()){op.mood=op.upperLimit;op.depletionRate=0;op.timeStampMicros=now}
   continue
  }
  if(op.restingPriority==='high')high++;else low++
 }
 return type==='high'?Math.max(0,count-high):effective.length-low-Math.max(high,count)
}
export function mowerActiveHighRestingCount(data:MowerSchedulingData,now=data.nowMicros):number {
 if(data.alpha){
  let count=0
  for(const bed of data.dorms)if(data.effectiveFreeSlot(bed)&&data.operators[bed.name]?.isHigh()&&alphaRestingTier(data,bed.name)!==6)count++
  return count
 }
 defaultOnly(data)
 return data.dorms.filter(b=>{
  const op=data.operators[b.name]
  return data.effectiveFreeSlot(b)&&op?.isHigh()&&!mowerStandbyCanYield(data,op)&&!op.workshop&&!(b.timeMicros!==undefined&&b.timeMicros<now)
 }).length
}
export function mowerSlotTakable(data:MowerSchedulingData,bed:MowerDormState,protectResting:boolean,requester?:string):boolean {
 if(data.alpha)return alphaSlotTakable(data,bed,requester)
 defaultOnly(data)
 if(!data.effectiveFreeSlot(bed))return false
 const op=data.operators[bed.name];if(!op)return true
 if(data.skipIdleDormRelease(op.name))return false
 if(bed.timeMicros!==undefined&&bed.timeMicros<data.nowMicros)return true
 const incoming=requester?data.operators[requester]:undefined
 if(mowerStandbyCanYield(data,op)&&incoming?.isHigh()&&incoming.restingPriority==='high'&&!incoming.workshop)return true
 if(op.workshop&&incoming)return !incoming.workshop&&(incoming.isHigh()||incoming.currentMood(data.nowMicros)<=22)
 if(!op.isHigh())return !(protectResting&&op.isResting())
 return false
}
export function mowerFindDormSlot(data:MowerSchedulingData,name:string,used:Set<number>,groupResting=false,departingNames?:ReadonlySet<string>):number|undefined {
 if(data.alpha)return alphaFindDormSlot(data,name,used,groupResting?new Set([data.operators[name]!.group]):undefined)
 defaultOnly(data)
 if(data.restMoodComplete(name))return undefined
 const op=data.operators[name]!,high=op.restingPriority==='high'&&!op.workshop
 const takeover=high||groupResting&&data.canStandby(op)
 const vip=Object.keys(data.plan).filter(room=>room.startsWith('dorm')).length
 const indices=data.dorms.map((_,i)=>i)
 const order=high?indices:[...indices.slice(vip),...indices]
 return order.find(i=>{
  if(used.has(i))return false
  const bed=data.dorms[i]!,resident=data.operators[bed.name]
  // Only low replacements can release an unfinished bed here. Resting primary
  // operators keep the existing full-rest and group protection rules.
  const departing=departingNames?.has(bed.name)&&resident&&!resident.isHigh()&&resident.currentRoom===bed.position[0]&&resident.currentIndex===bed.position[1]&&data.effectiveFreeSlot(bed)
  return departing||mowerSlotTakable(data,bed,!takeover,name)
 })
}
export function mowerStandbyCandidates(data:MowerSchedulingData,names:string[]):Set<string> {
 const anchors=new Set(names.map(n=>data.operators[n]!).filter(op=>op.group&&op.isHigh()&&(data.alpha?!data.canStandby(op):op.restingPriority==='high')&&!op.workaholic&&(data.alpha||data.policy.experimentalDormLogic||!op.workshop)&&!op.room.startsWith('dorm')&&op.mood>=0&&op.mood<op.upperLimit&&op.currentMood(data.nowMicros)<op.upperLimit).map(op=>op.group))
 const hasAnchor=data.dorms.some(b=>{const op=data.operators[b.name];return !!op&&data.effectiveFreeSlot(b)&&op.isHigh()&&(data.alpha?!data.canStandby(op)&&!data.restMoodComplete(op.name):op.restingPriority==='high')})
 return new Set(names.filter(n=>{const op=data.operators[n]!;return data.canStandby(op)&&(anchors.has(op.group)||op.independentRest&&op.groupBindings.some(binding=>!!binding.group&&anchors.has(binding.group))||!op.group&&hasAnchor)}))
}
/** Try the shared ranking for priority workers on permanent Free beds. The
 * caller falls back to the full projected allocation on any uncertainty. */
export function tryMowerPriorityDormAdmissions(data:MowerSchedulingData,names:readonly string[],plan:MowerTaskPlan,reservedSlots:ReadonlySet<string>):MowerDormState[]|undefined{
 if(!names.length||!data.alpha||data.policy.experimentalDormLogic||data.groupDorms.length||data.dormIsolation.length||data.reservedProductBeds.size||data.hasMultiGroup()||!data.canReadDormPrioritiesWithoutCaching())return
 for(const _ in data.pendingGroupTransitions)return
 const ops=data.operators
 // A cover leaving a bed, a dorm edit or a conditional Free quota requires the projection.
 for(const room in plan){
  if(!room||room.startsWith('dorm'))return
  for(const name of plan[room]!)if(ops[name]?.isResting()||names.includes(name))return
 }
 for(const room in data.plan)if(room.startsWith('dorm'))for(const name of data.plan[room]!){
  if(name==='Free')continue
  const op=ops[name]
  if(op&&(op.replacement.includes('Free')||op.groupBindings.some(b=>b.replacement.includes('Free'))))return
 }
 const workers:{name:string;key:[number,number]}[]=[]
 for(const name of names){
  const op=ops[name]
  if(!op||op.name!==name||op.multiGroup||op.restMoodLimit||op.singleRecoveryManager||data.canStandby(op)||op.isResting()||op.currentRoom==='train')return
  const mood=mowerDormCandidateMoodForOp(data,op)
  if(mood===undefined||!Number.isFinite(op.upperLimit)||mood>=op.upperLimit)return
  const tier=alphaRestingTier(data,name)
  if(tier>1)return
  workers.push({name,key:[tier,mood-op.upperLimit]})
 }
 // Tiers 0 and 1 below their caps can take exactly the same occupants. With
 // no isolation or single-manager cost the best remaining bed is independent
 // of the worker, so sort once in the stable alphaFindDormSlot order.
 const beds:{bed:MowerDormState;kind:number;tier:number;deficit:number}[]=[]
 for(const index of orderMowerAlphaDormIndices(data)){
  const bed=data.dorms[index]!,[room,slot]=bed.position
  if(bed.autoFree||!room.startsWith('dorm')||data.plan[room]?.[slot]!=='Free'||(data.currentOperator(room,slot)?.name??'')!==bed.name)return
  if(reservedSlots.size&&reservedSlots.has(alphaPosition(room,slot)))continue
  if(!bed.name){beds.push({bed,kind:0,tier:0,deficit:0});continue}
  const occupant=ops[bed.name]
  if(!occupant||occupant.currentRoom!==room||occupant.currentIndex!==slot||occupant.multiGroup)return
  if(data.freeRoomExcluded(bed.name)||!alphaBedTakeoverAllowed(data,names[0]!,bed.name))continue
  const [tier,deficit]=alphaRestingKey(data,bed.name)
  if(!Number.isFinite(deficit))return
  beds.push({bed,kind:alphaFullDormFiller(data,bed.name)?1:2,tier,deficit})
 }
 if(beds.length<workers.length)return
 workers.sort((a,b)=>compareAlphaKeys(a.key,b.key))
 beds.sort((a,b)=>a.kind-b.kind||b.tier-a.tier||b.deficit-a.deficit)
 return workers.map(({name},i)=>new MowerDormState(beds[i]!.bed.position,name))
}
export function mowerAssignDormGroup(data:MowerSchedulingData,names:string[],activeGroups?:Set<string>,departingNames?:ReadonlySet<string>,plan:MowerTaskPlan={},reservedSlots:ReadonlySet<string>=new Set()):MowerDormState[]|undefined {
 defaultOnly(data)
 const ordered=names.filter(n=>!data.restMoodComplete(n))
 const optional=ordered.some(n=>data.canStandby(data.operators[n]!))?mowerStandbyCandidates(data,ordered):NO_STANDBY
 ordered.sort((a,b)=>{
  if(data.alpha)return Number(optional.has(a))-Number(optional.has(b))||Number(alphaFullDynamicCandidate(data,a))-Number(alphaFullDynamicCandidate(data,b))||compareAlphaKeys(alphaRestingKey(data,a),alphaRestingKey(data,b))
  const x=data.operators[a]!,y=data.operators[b]!
  return Number(x.restingPriority==='standby')-Number(y.restingPriority==='standby')||Number(x.restingPriority==='high')-Number(y.restingPriority==='high')
 })
 // Each row contains only names. Tentative beds must not leak into the input plan.
 const pending:MowerTaskPlan={}
 for(const room in plan)pending[room]=plan[room]!.slice()
 const used=new Set<number>(),assignments:{name:string;index:number}[]=[]
 for(const name of ordered){
  const index=data.alpha?alphaFindDormSlot(data,name,used,activeGroups,pending,reservedSlots):mowerFindDormSlot(data,name,used,true,departingNames)
  if(index===undefined){if(optional.has(name))continue;return undefined}
  used.add(index);assignments.push({name,index})
  const [room,position]=data.dorms[index]!.position
  ;(pending[room]??=Array(data.plan[room]!.length).fill('Current'))[position]=name
 }
 return assignments.map(({name,index})=>{const bed=data.dorms[index]!;bed.name=name;bed.timeMicros=undefined;return bed})
}
export function mowerAssignDorm(data:MowerSchedulingData,name:string,used=new Set<number>()):MowerDormState|undefined {
 const index=mowerFindDormSlot(data,name,used);if(index===undefined)return undefined
 used.add(index);const bed=data.dorms[index]!;bed.name=name;bed.timeMicros=undefined;return bed
}
export function mowerAverageMood(data:MowerSchedulingData):number {
 let current=0,total=0
 for(const name in data.operators){
  const op=data.operators[name]!
  if(!op.isHigh()||op.workaholic||op.isResting()||op.group&&op.room.startsWith('dorm')||op.group&&data.canStandby(op)||!op.currentRoom&&data.isStandby(op.name))continue
  current+=op.currentMood(data.nowMicros)-op.lowerLimit;total+=op.upperLimit-op.lowerLimit
 }
 return total?current/total:0
}
