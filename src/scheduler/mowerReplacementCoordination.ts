import {mowerDormCandidateMood} from './mowerAlphaCandidates'
import {mowerRetainedTaskReservations} from './mowerRetainedRecovery'
import {mowerUrgentRecallBlocked} from './mowerUrgentRecovery'
import {mowerForcedGroupCovers} from './mowerBackupGroupTasks'
import {alphaPosition,mowerMatchReplacements} from './mowerAlphaDorm'
import {mowerGroupRecoveryDeadline,mowerRecoveryReady} from './mowerGroupRecovery'
import {hasObservedFullMood,rescueMoodThreshold,MowerOperatorState} from './mowerOperatorState'
import {projectMowerArrangements} from './mowerObservations'
import type {MowerRestingOptions} from './mowerOrdinaryPlanning'
import type {MowerSchedulingData} from './mowerSchedulingData'
import {mowerRestingBindingGroups,mowerSharedReplacements,mowerSameGroupPrimaryReplacement} from './mowerSharedGroups'
import {toMowerMicros,type MowerTask,type MowerTaskPlan} from './mowerTaskQueue'

export interface MowerCoordinationRates {work:Readonly<Record<string,number>>;recovery:Readonly<Record<string,number>>}
const EMPTY_OPTIONS:MowerRestingOptions={}
function hasOwnKeys(obj:Record<string,unknown>|undefined):boolean {
 if(!obj)return false
 for(const _ in obj)return true
 return false
}
function replacements(data:MowerSchedulingData,op:MowerOperatorState,required?:ReadonlySet<string>):string[]{
 if(!op.multiGroup)return op.replacement
 let transitions:Record<string,boolean>|undefined
 if(required&&required.size){
  for(const name of required){
   const worker=data.operators[name]
   if(worker&&worker.group&&data.isGroupShiftAnchor(worker))(transitions??={})[worker.group]=true
  }
 }
 return mowerSharedReplacements(op,mowerRestingBindingGroups(data,op,transitions))
}
/** Keep the native same-group primary exception; unrelated primaries remain unavailable. */
export function mowerCoordinationPrimaryReplacement(data:MowerSchedulingData,owner:MowerOperatorState,name:string,required?:ReadonlySet<string>):boolean {
 if(!owner.multiGroup)return mowerSameGroupPrimaryReplacement(data,owner,name,owner.group)
 let transitions:Record<string,boolean>|undefined
 if(required&&required.size){
  for(const id of required){
   const op=data.operators[id]
   if(op&&op.group&&data.isGroupShiftAnchor(op))(transitions??={})[op.group]=true
  }
 }
 const groups=mowerRestingBindingGroups(data,owner,transitions)
 for(let i=0;i<groups.length;i++)if(mowerSameGroupPrimaryReplacement(data,owner,name,groups[i]!))return true
 return false
}
function eligible(data:MowerSchedulingData,name:string,owner:MowerOperatorState,options:MowerRestingOptions,required?:ReadonlySet<string>):boolean {
 const cover=data.operators[name]
 if(!cover)return false
 if(cover.isHigh()&&!mowerCoordinationPrimaryReplacement(data,owner,name,required))return false
 if(data.busyRestingNames.has(name)||options.reservedNames?.has(name)||data.reservedProductReplacements.has(name)||data.excludedCandidates.has(name)||options.isMasteryBusy?.(name))return false
 if(data.dormReplacementForSlot(name,cover.currentRoom,cover.currentIndex))return false
 if(options.reservedSlots?.size&&options.reservedSlots.has(alphaPosition(cover.currentRoom,cover.currentIndex)))return false
 return owner.room.startsWith('dorm')||!data.replacementExhausted(name,owner)
}
function coveredOwner(data:MowerSchedulingData,name:string):MowerOperatorState|undefined {
 const cover=data.operators[name]
 if(!cover?.currentRoom||cover.isResting()||cover.currentRoom==='train')return
 const owner=data.operators[data.plan[cover.currentRoom]?.[cover.currentIndex]??'']
 if(owner&&owner.name!==name&&(!owner.currentRoom||owner.isResting())&&!data.busyRestingNames.has(owner.name))return owner
}
/** Include every resting owner reached through a shared cover, not only the first conflict. */
export function planMowerReplacementHandoff(data:MowerSchedulingData,candidates:string[],options:MowerRestingOptions={}):MowerTaskPlan|undefined {
 const required=new Set(candidates),owners=new Map<string,MowerOperatorState>(),choices:Record<string,string[]>={}
 const visit=(name:string):void=>{
  if(owners.has(name))return
  const owner=data.operators[name];if(!owner||!data.plan[owner.room]||options.reservedNames?.has(name)||options.reservedSlots?.has(alphaPosition(owner.room,owner.index)))return
  owners.set(name,owner)
  const raw=replacements(data,owner,required)
  if(owner.room.startsWith('dorm')&&raw.includes('Free')){choices[name]=[];return}
  const ranked=data.replacementCandidates(new MowerOperatorState({...owner,replacement:raw}))
  choices[name]=ranked.filter(cover=>{
   const sameGroup=mowerCoordinationPrimaryReplacement(data,owner,cover,required)
   if(required.has(cover)&&!sameGroup||!eligible(data,cover,owner,options,required))return false
   const worker=data.operators[cover]!
   if(!worker.currentRoom||worker.isResting()||sameGroup&&required.has(cover)&&worker.currentRoom===worker.room&&worker.currentIndex===worker.index)return true
   const occupant=coveredOwner(data,cover)
   if(!occupant||options.reservedSlots?.has(alphaPosition(occupant.room,occupant.index))||!replacements(data,occupant,required).includes(cover))return false
   visit(occupant.name);return true
  })
 }
 candidates.forEach(visit)
 // Existing owners keep their preferred choices unless a constrained requester needs them.
 const ordered=Object.fromEntries([...owners].filter(([,op])=>!(op.room.startsWith('dorm')&&replacements(data,op,required).includes('Free'))).sort(([a],[b])=>Number(required.has(a))-Number(required.has(b))).map(([name])=>[name,choices[name]!]))
 if(candidates.some(name=>!owners.has(name)))return
 const matching=mowerMatchReplacements(ordered)
 if(!matching)return
 const plan:MowerTaskPlan={}
 for(const [name,cover] of Object.entries(matching))if(!required.has(name)){
  const owner=owners.get(name)!
  if(data.currentOperator(owner.room,owner.index)?.name!==cover)(plan[owner.room]??=Array(data.plan[owner.room]!.length).fill('Current'))[owner.index]=cover
 }
 return plan
}
/** Restore preferences from the effective plan only; never move a working preferred cover. */
export function planMowerPreferredReplacementRestore(data:MowerSchedulingData,protectedNames?:ReadonlySet<string>,protectedSlots?:ReadonlySet<string>):MowerTaskPlan {
 const plan:MowerTaskPlan={};let state=data,changed=true
 const hasProtectedNames=!!protectedNames?.size,hasProtectedSlots=!!protectedSlots?.size
 const slotOptions:MowerRestingOptions=hasProtectedSlots?{reservedSlots:protectedSlots}:EMPTY_OPTIONS
 while(changed){
  changed=false
  const ops=state.operatorList(),opMap=state.operators,busy=state.busyRestingNames
  for(let i=0;i<ops.length;i++){
   const owner=ops[i]!
   if(!owner.isHigh()||(owner.currentRoom&&!owner.isResting())||owner.room.startsWith('dorm')||busy.has(owner.name)||(hasProtectedNames&&protectedNames!.has(owner.name))||(hasProtectedSlots&&protectedSlots!.has(alphaPosition(owner.room,owner.index))))continue
   const current=state.currentOperator(owner.room,owner.index)
   if(!current)continue
   const ordered=replacements(state,owner),index=ordered.indexOf(current.name)
   if(index<=0||(hasProtectedNames&&protectedNames!.has(current.name))||!eligible(state,current.name,owner,EMPTY_OPTIONS))continue
   let preferred:string|undefined
   for(let k=0;k<index;k++){
    const name=ordered[k]!
    if(hasProtectedNames&&protectedNames!.has(name))continue
    const prefOp=opMap[name]
    if(!prefOp||(prefOp.currentRoom&&!prefOp.isResting()))continue
    if(eligible(state,name,owner,slotOptions)){preferred=name;break}
   }
   if(!preferred)continue
   ;(plan[owner.room]??=Array(state.plan[owner.room]!.length).fill('Current'))[owner.index]=preferred
   state=projectMowerArrangements(data,[plan]);changed=true
  }
 }
 return plan
}
/** A cover/bed conflict connects all group peers and all owners sharing any candidate. */
export function mowerReplacementDependencyNames(data:MowerSchedulingData,seeds:Iterable<string>):Set<string>{
 const names=new Set(seeds)
 if(!names.size)return names
 const ops=data.operatorList(),len=ops.length
 // This closure changes only names; rebuild membership on every call after live group changes.
 const membersByGroup=new Map<string,string[]>()
 const opCovers=new Array<string[]>(len)
 for(let i=0;i<len;i++){
  const op=ops[i]!
  opCovers[i]=replacements(data,op)
  if(op.multiGroup){
   const bindings=op.groupBindings
   for(let j=0;j<bindings.length;j++){
    const group=bindings[j]!.group
    if(!group)continue
    let members=membersByGroup.get(group)
    if(!members){members=[op.name];membersByGroup.set(group,members)}
    else if(!members.includes(op.name))members.push(op.name)
   }
  }else if(op.group){
   let members=membersByGroup.get(op.group)
   if(members)members.push(op.name);else membersByGroup.set(op.group,[op.name])
  }
 }
 const done=new Uint8Array(len)
 let changed=true
 while(changed){
  changed=false
  for(let i=0;i<len;i++){
   if(done[i])continue
   const op=ops[i]!,covers=opCovers[i]!,peers=op.group?membersByGroup.get(op.group):undefined
   let matched=names.has(op.name)
   if(!matched){
    for(let j=0;j<covers.length;j++){if(names.has(covers[j]!)){matched=true;break}}
   }
   if(!matched&&peers){
    for(let j=0;j<peers.length;j++){if(names.has(peers[j]!)){matched=true;break}}
   }
   if(!matched)continue
   done[i]=1
   if(op.name&&!names.has(op.name)){names.add(op.name);changed=true}
   for(let j=0;j<covers.length;j++){const c=covers[j]!;if(c&&c!=='Free'&&!names.has(c)){names.add(c);changed=true}}
   if(peers)for(let j=0;j<peers.length;j++){const p=peers[j]!;if(p&&!names.has(p)){names.add(p);changed=true}}
  }
 }
 return names
}
function recallMood(data:MowerSchedulingData,op:MowerOperatorState):number|undefined {
 return mowerDormCandidateMood(data,op.name)
}
/** Ordinary recall starts at the requester's rescue line and requires observed target mood for its endurance forecast. */
export function mowerRecallMoodAdmissible(data:MowerSchedulingData,recalled:ReadonlySet<string>,candidates:readonly string[]):boolean {
 const anchor=(op:MowerOperatorState)=>op.isHigh()&&!op.room.startsWith('dorm')&&!op.workaholic&&!data.canStandby(op)&&(!op.multiGroup||candidates.length===1&&op.independentRest)
 const requesters=candidates.map(name=>data.operators[name]).filter((op):op is MowerOperatorState=>!!op&&anchor(op)&&!!op.currentRoom&&!op.isResting())
 const reached=(op:MowerOperatorState,limit:number)=>{const mood=recallMood(data,op);return mood!==undefined&&mood<=limit}
 if(!requesters.some(op=>reached(op,rescueMoodThreshold(op,data.policy))))return false
 return [...recalled].map(name=>data.operators[name]).every(op=>{
  if(!op)return false
  if(!anchor(op))return true
  const mood=recallMood(data,op)
  return mood!==undefined
 })
}
/** Recall is admitted only with a complete post-admission recovery/depletion forecast. */
export function mowerRecallCanSustain(original:MowerSchedulingData,admitted:MowerSchedulingData,recalled:ReadonlySet<string>,candidates:readonly string[],options:MowerRestingOptions):boolean {
 if(recalled.size){
  if(mowerUrgentRecallBlocked(original,candidates,options.urgentRecoveryPendingSupporters))return false
  for(const name of recalled)if(name in original.urgentRecoverySupporters)return false
 }
 const hasPendingTransitions=hasOwnKeys(original.pendingGroupTransitions)
 let checkedGroups:Set<string>|undefined
 for(const name of recalled){
  const op=original.operators[name];if(!op||!op.isResting())continue
  if(op.restInFull&&!mowerRecoveryReady(original,op,options.priorityScheduling))return false
  if(op.group&&!(checkedGroups?.has(op.group))){
   (checkedGroups??=new Set()).add(op.group)
   let requiredNames:string[]
   if(hasPendingTransitions){
    requiredNames=mowerGroupRecoveryDeadline(projectMowerArrangements(original,[]),op.group).requiredNames
   }else{
    const prevFull=original.groupRecoveryFullMembers[op.group]
    const savedFull=prevFull?prevFull.slice():undefined
    const savedRet=original.groupRecoveryReturnMicros[op.group]
    try{requiredNames=mowerGroupRecoveryDeadline(original,op.group).requiredNames}
    finally{
     if(savedFull===undefined)delete original.groupRecoveryFullMembers[op.group]
     else original.groupRecoveryFullMembers[op.group]=savedFull
     if(savedRet===undefined)delete original.groupRecoveryReturnMicros[op.group]
     else original.groupRecoveryReturnMicros[op.group]=savedRet
    }
   }
   for(let i=0;i<requiredNames.length;i++){
    const member=requiredNames[i]!,memberOp=original.operators[member]!
    if((!options.urgentExhaust||memberOp.restInFull)&&!mowerRecoveryReady(original,memberOp,options.priorityScheduling))return false
   }
  }
 }
 if(options.urgentExhaust)return true
 if(!mowerRecallMoodAdmissible(original,recalled,candidates))return false
 if(!options.coordinationRates)return false
 let connected=mowerReplacementDependencyNames(original,[...candidates,...recalled])
 // Beds are shared resources too; do not assume an unrelated resident releases a bed early.
 for(const bed of admitted.dorms)if(bed.name&&admitted.operators[bed.name]?.isHigh())connected.add(bed.name)
 for(const bed of admitted.groupDorms)if(bed.name&&admitted.operators[bed.name]?.isHigh())connected.add(bed.name)
 connected=mowerReplacementDependencyNames(original,connected)
 const shadow=projectMowerArrangements(admitted,[])
 const shadowOps=shadow.operatorList()
 const actors:MowerOperatorState[]=[]
 for(let i=0;i<shadowOps.length;i++){
  const op=shadowOps[i]!
  const source=original.operators[op.name]
  const mood=source?mowerDormCandidateMood(original,source.name):undefined
  if(op.currentRoom){
   if(mood===undefined)return false
   actors.push(op)
  }
  op.mood=mood??op.mood;op.timeStampMicros=shadow.nowMicros;op.depletionRate=0
 }
 const waiting:MowerOperatorState[]=[]
 for(const name of connected){
  const op=shadow.operators[name]
  if(op?.isHigh()&&op.isResting()&&!op.workaholic&&!op.room.startsWith('dorm'))waiting.push(op)
 }
 if(!waiting.length)return false
 // Fixed staffing is deliberately conservative: no hypothetical future rescue is credited.
 // Every physical actor participates in mood boundaries because global skills affect rates.
 const velocities=new Array<number>(actors.length)
 for(let step=0;step<actors.length*16+1;step++){
  let allFull=true
  for(let i=0;i<waiting.length;i++)if(waiting[i]!.mood<waiting[i]!.upperLimit-1e-8){allFull=false;break}
  if(allFull)return true
  const rates=options.coordinationRates(shadow);if(!rates)return false
  let hours=Infinity
  for(let i=0;i<actors.length;i++){
   const op=actors[i]!,resting=op.isResting()
   const rate=resting?rates.recovery[op.name]:rates.work[op.name]
   if(rate===undefined||!Number.isFinite(rate)||resting&&rate<0)return false
   const velocity=resting?rate:-rate;velocities[i]=velocity
   if(connected.has(op.name)&&!resting&&!op.workaholic&&op.mood<=op.lowerLimit+1e-8)return false
   if(velocity===0)continue
   const mood=op.mood
   const check=(value:number)=>{if(velocity>0?value>mood+1e-8:value<mood-1e-8){const h=(value-mood)/velocity;if(h<hours)hours=h}}
   check(0);check(4);check(8);check(12);check(16);check(18);check(20);check(24);check(op.lowerLimit);check(op.upperLimit)
  }
  if(!Number.isFinite(hours)||hours<=0)return false
  const deltaMicros=toMowerMicros(hours),nextNow=shadow.nowMicros+deltaMicros
  for(let i=0;i<actors.length;i++){const op=actors[i]!;op.mood=Math.max(0,Math.min(24,op.mood+velocities[i]!*hours));op.timeStampMicros=nextNow}
  shadow.nowMicros=nextNow
 }
 return false
}

/** Active explicit arrangements and product reservations take precedence over coordination. */
export function mowerReplacementReservations(
 data:MowerSchedulingData,tasks:readonly MowerTask[],ownRecovery:readonly string[]=[],
 options:{ignoreForcedCovers?:boolean;ownForcedSlot?:string}={},
):{reservedNames:Set<string>;reservedSlots:Set<string>}{
 const retained=mowerRetainedTaskReservations(data,tasks,undefined,[],ownRecovery)
 const reservedNames=retained.names,reservedSlots=retained.slots
 for(const n of data.busyRestingNames)reservedNames.add(n)
 for(const n of data.reservedProductReplacements)reservedNames.add(n)
 for(const s of data.reservedProductBeds.keys())reservedSlots.add(s)
 if(!options.ignoreForcedCovers){
  const forced=mowerForcedGroupCovers(data,options.ownForcedSlot)
  for(const name of forced.names)reservedNames.add(name)
  for(const slot of forced.slots)reservedSlots.add(slot)
 }
 const ops=data.operators,ownLen=ownRecovery.length
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  const expected=task.groupShiftExpected
  if(expected)for(const slot in expected){reservedSlots.add(slot);reservedNames.add(expected[slot]!)}
  if(task.urgentRecoveryReservedNames.length||task.urgentRecoveryReservedSlots.length){
   if(!ownLen||task.urgentRecoveryRequestNames.length!==ownLen||!task.urgentRecoveryRequestNames.every(name=>ownRecovery.includes(name))){
    for(let j=0;j<task.urgentRecoveryReservedNames.length;j++)reservedNames.add(task.urgentRecoveryReservedNames[j]!)
    for(let j=0;j<task.urgentRecoveryReservedSlots.length;j++)reservedSlots.add(task.urgentRecoveryReservedSlots[j]!)
   }
  }
  if(task.productShiftLocked){
   for(const name of task.productLockNames)reservedNames.add(name)
   for(const slot of task.productLockSlots)reservedSlots.add(slot)
  }
  if(task.backupShiftActive||task.dormRecoveryRestore.length){
   for(let j=0;j<task.dormRecoveryRestore.length;j++)reservedNames.add(task.dormRecoveryRestore[j]!)
   const plan=task.plan
   for(const room in plan){
    const row=plan[room]!
    for(let index=0;index<row.length;index++){
     const name=row[index]!
     if(name!=='Current'){reservedSlots.add(alphaPosition(room,index));if(ops[name])reservedNames.add(name)}
    }
   }
  }
  if(task.backupShiftActive&&task.backupExplicitSlots.size){
   for(const slot of task.backupExplicitSlots){
    reservedSlots.add(slot)
    const sep=slot.indexOf('\0'),room=slot.slice(0,sep),index=Number(slot.slice(sep+1))
    const name=task.plan[room]?.[index]
    if(name&&ops[name])reservedNames.add(name)
   }
  }
 }
 return {reservedNames,reservedSlots}
}

/** Another committed shift can satisfy a retained request before its own task resumes. */
export function mowerCoordinationRequestFulfilled(data:MowerSchedulingData,names:readonly string[]):boolean {
 const requested=[...new Set(names.flatMap(name=>{const op=data.operators[name];return op?.group?data.shiftGroupMembers(op.group):op?[name]:[]}))]
 const anchors=requested.map(name=>data.operators[name]!).filter(op=>op.isHigh()&&!op.room.startsWith('dorm')&&!op.workaholic&&(!op.multiGroup||op.independentRest))
 return anchors.length>0&&anchors.every(op=>op.isResting()||data.isStandby(op.name)||!op.currentRoom&&hasObservedFullMood(op))
}
