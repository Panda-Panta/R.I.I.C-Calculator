import {mowerDormIsolationCost,planMowerDormIsolation} from './mowerDormIsolation'
import {mowerDormCapacityAllows} from './mowerDormCapacity'
import {mowerRetainedTaskReservations} from './mowerRetainedRecovery'
// Shared dorm candidates and observed-card estimates, Mower alpha b2d9ac8 (MIT).
import {orderMowerAlphaDormIndices} from './mowerDormOrder'
import {hasRestingMood} from './mowerOperatorState'
import {alphaRestingTier,compareAlphaKeys,alphaPosition,alphaFullDynamicCandidate,alphaFullDormFiller,alphaBedTakeoverAllowed} from './mowerDormPolicy'
import {alphaSlotTakable,alphaPrioritizeRecovery} from './mowerAlphaDorm'
import {mowerDormCandidateMood} from './mowerDormMood'
import type {MowerSchedulingData} from './mowerSchedulingData'
import {MowerTask,MOWER_TASK_TYPES as T,type MowerTaskPlan,type MowerTaskQueue} from './mowerTaskQueue'
import {simplifyMowerAlphaDormFill} from './mowerAlphaTaskProtection'
import type {MowerTaskSchedulingOptions} from './mowerTaskScheduling'
export {mowerDormCandidateMood,mowerSchedulingMoodObservation} from './mowerDormMood'
function mowerAlphaDormCandidatesInternal(data:MowerSchedulingData,excluded=new Set<string>(),currentResidents=new Set<string>(),recoveringOnly=false){
 // Candidate state is fixed during this synchronous pass; rebuild keys on every call.
 const tiers=new Map<string,number>()
 const tier=(name:string):number=>{let value=tiers.get(name);if(value===undefined){value=alphaRestingTier(data,name);tiers.set(name,value)}return value}
 const support=data.currentOperator('train',0)?.name
 const recovering:string[]=[],full:string[]=[],specialUnknown:string[]=[]
 const opList=data.operatorList(),nowMicros=data.nowMicros,busy=data.busyRestingNames
 for(let i=0;i<opList.length;i++){
  const op=opList[i]!,name=op.name
  if(excluded.has(name)||busy.has(name)||name===support)continue
  if(op.isHigh()&&!data.isStandby(name))continue
  if(op.currentRoom&&!(currentResidents.has(name)&&op.isResting()))continue
  if(data.restMoodComplete(name)||tier(name)===7)continue
  const mood=mowerDormCandidateMood(data,name)
  if(!hasRestingMood(op,nowMicros)){
   if(mood!==undefined&&mood<op.upperLimit&&(!recoveringOnly||mood<24)||!recoveringOnly&&!op.isHigh()&&!op.restMoodLimit)specialUnknown.push(name)
  }else if(!data.idleRestChecked(name)&&mood!==undefined&&mood<op.upperLimit){
   recovering.push(name)
  }else if(!recoveringOnly&&!op.isHigh()&&!op.restMoodLimit){
   full.push(name)
  }
 }
 const estimates=new Map<string,[number,number,number]>(),recoveryKeys=new Map<string,[number,number]>()
 const estimateKey=(name:string):[number,number,number]=>{let key=estimates.get(name);if(!key){key=[Number(alphaFullDynamicCandidate(data,name)),mowerDormCandidateMood(data,name)??24,tier(name)];estimates.set(name,key)}return key}
 const recoveryKey=(name:string):[number,number]=>{let key=recoveryKeys.get(name);if(!key){key=[tier(name),(mowerDormCandidateMood(data,name)??24)-(data.operators[name]?.upperLimit??24)];recoveryKeys.set(name,key)}return key}
 const compare=(a:string,b:string)=>{const x=estimateKey(a),y=estimateKey(b);return x[0]-y[0]||x[1]-y[1]||x[2]-y[2]}
 if(recovering.length>1)recovering.sort((a,b)=>compareAlphaKeys(recoveryKey(a),recoveryKey(b)))
 if(recoveringOnly){
  if(specialUnknown.length>1)specialUnknown.sort(compare)
  return {recovering,full,unknown:specialUnknown,estimatedRecovering:specialUnknown,filling:full}
 }
 const defaultUnknown:string[]=[]
 let hasFullInDefault=false
 const unregistered=data.unregisteredIdleNames,ops=data.operators,hasEstimates=data.dormMoodEstimates.size>0
 for(let i=0;i<unregistered.length;i++){
  const n=unregistered[i]!
  if(ops[n]||excluded.has(n)||busy.has(n)||data.isFreeBlacklisted(n))continue
  const mood=hasEstimates&&data.dormMoodEstimates.has(n)?mowerDormCandidateMood(data,n):undefined
  const t=data.isRestingPriority(n)?0:data.isStandbyListed(n)?4:data.hasReferencedReplacement(n)?(data.isPriorityReplacement(n)?3:5):6
  if((mood===undefined||mood===24)&&t===6){
   defaultUnknown.push(n)
   if(mood===24)hasFullInDefault=true
  }else{
   tiers.set(n,t)
   specialUnknown.push(n)
  }
 }
 if(full.length>1)full.sort(compare)
 if(specialUnknown.length>1)specialUnknown.sort(compare)
 const splitIndex=(sorted:string[]):number=>{
  for(let i=0;i<sorted.length;i++){
   const k=estimateKey(sorted[i]!)
   if(k[0]>0||k[1]>24||k[1]===24&&k[2]>6)return i
  }
  return sorted.length
 }
 const specialFilling=[...recovering,...full,...specialUnknown]
 if(specialFilling.length>1)specialFilling.sort(compare)
 let filling:string[]
 if(!defaultUnknown.length){
  filling=specialFilling
 }else{
  const idx=splitIndex(specialFilling)
  filling=idx===specialFilling.length?[...specialFilling,...defaultUnknown]:[...specialFilling.slice(0,idx),...defaultUnknown,...specialFilling.slice(idx)]
 }
 const searchUnknown:string[]=[],estimatedRecovering:string[]=[]
 const uSplit=defaultUnknown.length?splitIndex(specialUnknown):specialUnknown.length
 for(let i=0;i<uSplit;i++){
  const n=specialUnknown[i]!,mood=mowerDormCandidateMood(data,n)
  if((mood??0)<24){
   searchUnknown.push(n)
   if(mood!==undefined&&mood<(ops[n]?.upperLimit??24))estimatedRecovering.push(n)
  }
 }
 if(defaultUnknown.length){
  if(!hasFullInDefault){
   for(let i=0;i<defaultUnknown.length;i++)searchUnknown.push(defaultUnknown[i]!)
  }else{
   for(let i=0;i<defaultUnknown.length;i++){
    const n=defaultUnknown[i]!
    if((mowerDormCandidateMood(data,n)??0)<24)searchUnknown.push(n)
   }
  }
 }
 for(let i=uSplit;i<specialUnknown.length;i++){
  const n=specialUnknown[i]!,mood=mowerDormCandidateMood(data,n)
  if((mood??0)<24){
   searchUnknown.push(n)
   if(mood!==undefined&&mood<(ops[n]?.upperLimit??24))estimatedRecovering.push(n)
  }
 }
 return {recovering,full,unknown:searchUnknown,estimatedRecovering,filling}
}
export function mowerAlphaDormCandidates(data:MowerSchedulingData,excluded=new Set<string>(),currentResidents=new Set<string>()){
 return mowerAlphaDormCandidatesInternal(data,excluded,currentResidents,false)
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
 const retained=mowerRetainedTaskReservations(data,pending),names=retained.names,slots=new Set<string>()
 for(const position of retained.slots){
  const sep=position.lastIndexOf('\0')
  if((sep===-1?position.length-1:sep)>=4&&position.startsWith('dorm'))slots.add(position)
 }
 const pLen=pending.length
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
   const row=taskPlan[room]!,isDorm=room.startsWith('dorm')
   for(let index=0;index<row.length;index++){
    const name=row[index]!
    if(isDorm&&name!=='Current')slots.add(alphaPosition(room,index))
    if(name!==''&&name!=='Current'&&name!=='Free'&&!(isShiftOn&&data.isStandby(name)))names.add(name)
   }
  }
 }
 return {names,slots}
}
function alphaFill(data:MowerSchedulingData,pending:MowerTask[],emptyOnly:boolean){
 const reserved=mowerDormTaskReservations(data,pending),vacancies=new Set<string>()
 const dorms=data.dorms
 for(let i=0;i<dorms.length;i++){
  const b=dorms[i]!
  if(b.name)continue
  const pos=alphaPosition(b.position[0],b.position[1])
  if(!reserved.slots.has(pos)&&data.effectiveFreeSlot(b)&&!data.currentOperator(b.position[0],b.position[1]))vacancies.add(pos)
 }
 const plan:MowerTaskPlan={},residents:string[]=[]
 const noVacancies=vacancies.size===0
 const priorityOnly=emptyOnly&&noVacancies
 const c=mowerAlphaDormCandidatesInternal(data,reserved.names,undefined,noVacancies)
 if(noVacancies&&!c.recovering.length&&!c.estimatedRecovering.length)return {plan,residents,vacancies}
 const recoveringOrigSet=new Set(c.recovering)
 const recoveringSet=new Set<string>(c.recovering)
 for(let i=0;i<c.estimatedRecovering.length;i++){const name=c.estimatedRecovering[i]!;if(data.operators[name])recoveringSet.add(name)}
 const recovering:string[]=[]
 const recKeys=new Map<string,[number,number]>()
 for(const name of recoveringSet){
  const t=alphaRestingTier(data,name)
  if(priorityOnly&&t>3)continue
  recovering.push(name)
  recKeys.set(name,[t,(mowerDormCandidateMood(data,name)??24)-data.operators[name]!.upperLimit])
 }
 if(recovering.length>1)recovering.sort((a,b)=>compareAlphaKeys(recKeys.get(a)!,recKeys.get(b)!))
 if(noVacancies&&!recovering.length)return {plan,residents,vacancies}
 if(!recovering.length&&!c.filling.length)return {plan,residents,vacancies}
 const recoveryNames=noVacancies?undefined:new Set(recovering)
 const unknownSet=noVacancies?undefined:new Set(c.unknown)
 const full=noVacancies?[]:c.filling.filter(n=>!recoveringOrigSet.has(n)&&!unknownSet!.has(n))
 const unknown=!noVacancies&&!!c.unknown.length
 const beds=orderMowerAlphaDormIndices(data).map(index=>data.dorms[index]!).sort((a,b)=>Number(!alphaFullDormFiller(data,a.name))-Number(!alphaFullDormFiller(data,b.name)))
 for(const bed of beds){
  if(plan[bed.position[0]]?.[bed.position[1]]!==undefined&&plan[bed.position[0]]![bed.position[1]]!=='Current')continue
  const position=alphaPosition(bed.position[0],bed.position[1]);if(reserved.slots.has(position)||!data.effectiveFreeSlot(bed))continue
  let occupant=data.operators[bed.name],incoming:string|undefined
  if(!noVacancies){if(!vacancies.has(position))continue;occupant=undefined}
  else {
   if(!occupant||occupant.currentRoom!==bed.position[0]||occupant.currentIndex!==bed.position[1]||data.freeRoomExcluded(occupant.name))continue
   const occupantFiller=alphaFullDormFiller(data,occupant.name)
   incoming=recovering.find(name=>{
    return (recoveringOrigSet.has(name)||recKeys.get(name)![0]<=3||occupantFiller)
     &&alphaBedTakeoverAllowed(data,name,occupant!.name)
     &&alphaSlotTakable(data,bed,name,undefined,plan)
   })
   if(!incoming)continue
  }
  if(incoming)recovering.splice(recovering.indexOf(incoming),1)
  else {incoming=recovering.find(name=>mowerDormCapacityAllows(data,name,bed.position,plan));if(incoming)recovering.splice(recovering.indexOf(incoming),1)}
  if(!incoming&&unknown){incoming='Free';if(occupant)residents.push(occupant.name)}
  if(!incoming){incoming=full.shift();if(!incoming)break;if(data.operators[incoming])data.operators[incoming]!.dormMoodFallback=bed.position[0];else incoming='Free'}
  let selected=bed
  if(!noVacancies&&data.dormIsolation.length&&incoming!=='Free'){
   const available=data.dorms.filter(candidate=>vacancies.has(alphaPosition(...candidate.position))&&(plan[candidate.position[0]]?.[candidate.position[1]]??'Current')==='Current'&&mowerDormCapacityAllows(data,incoming!,candidate.position,plan))
   selected=available.reduce((best,candidate)=>mowerDormIsolationCost(data,incoming!,...candidate.position,plan)<mowerDormIsolationCost(data,incoming!,...best.position,plan)?candidate:best,available[0]!)
   if(selected!==bed)beds.push(bed)
   if(!recoveryNames!.has(incoming)&&data.operators[incoming])data.operators[incoming]!.dormMoodFallback=selected.position[0]
  }
  ;(plan[selected.position[0]]??=Array(data.plan[selected.position[0]]!.length).fill('Current'))[selected.position[1]]=incoming
 }
 return {plan,residents,vacancies}
}
export function mowerAlphaFillPlan(data:MowerSchedulingData,pending:MowerTask[]):MowerTaskPlan{const reserved=mowerDormTaskReservations(data,pending);return planMowerDormIsolation(data,alphaPrioritizeRecovery(data,alphaFill(data,pending,true).plan,{},reserved.slots,reserved.names),reserved.slots,reserved.names)}
export function planMowerAlphaDormFill(data:MowerSchedulingData,queue:MowerTaskQueue,emptyOnly=false,options:MowerTaskSchedulingOptions={}):MowerTask|undefined {
 const result=alphaFill(data,queue.tasks,emptyOnly);if(!hasKeys(result.plan))return
 const task=new MowerTask({type:result.vacancies.size?T.FILL_DORM:T.NOT_SPECIFIC,plan:result.plan});task.timeMicros=data.nowMicros;task.dormFillPlan=clonePlan(result.plan);task.dormMoodResidents=result.residents
 if(result.vacancies.size)simplifyMowerAlphaDormFill(task,queue.tasks,data.nowMicros,options)
 const reserved=mowerDormTaskReservations(data,queue.tasks)
 if(!task.simpleDormFill)task.plan=alphaPrioritizeRecovery(data,task.plan,{},reserved.slots,reserved.names)
 const isolated=planMowerDormIsolation(data,task.plan,reserved.slots,reserved.names)
 if(!plansEqual(isolated,task.plan)){
  const filling=new Set<string>()
  for(const r in task.dormFillPlan){const row=task.dormFillPlan[r]!;for(let i=0;i<row.length;i++){const n=row[i]!;if(n!==''&&n!=='Current'&&n!=='Free')filling.add(n)}}
  const nextFill:MowerTaskPlan={}
  for(const room in isolated){
   if(!room.startsWith('dorm'))continue
   const row=isolated[room]!,mapped=new Array<string>(row.length)
   for(let i=0;i<row.length;i++){const n=row[i]!;mapped[i]=filling.has(n)||n==='Free'?n:'Current'}
   nextFill[room]=mapped
  }
  task.dormFillPlan=nextFill
 }
 task.plan=isolated
 queue.tasks.push(task);return task
}
