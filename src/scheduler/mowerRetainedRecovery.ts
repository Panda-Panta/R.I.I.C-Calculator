import type {MowerSchedulingData} from './mowerSchedulingData'
import type {MowerTask,MowerTaskPlan} from './mowerTaskQueue'
import {alphaPosition} from './mowerDormPolicy'

const EMPTY_STRINGS:readonly string[]=[]
const EMPTY_PROOFS:ReadonlyMap<MowerTask,MowerTaskPlan>=new Map()

/** Native retained_task_reservations: unfinished execution owns targets, actual occupants and group members. */
export function mowerRetainedTaskReservations(data:MowerSchedulingData,tasks:readonly MowerTask[],currentTask?:MowerTask,returningGroups:Iterable<string>=EMPTY_STRINGS,ownRecovery:readonly string[]=currentTask?.urgentRecoveryRequestNames??EMPTY_STRINGS):{names:Set<string>;slots:Set<string>} {
 const names=new Set<string>(),slots=new Set<string>()
 const hasReturning=Array.isArray(returningGroups)?returningGroups.length>0:returningGroups instanceof Set?returningGroups.size>0:true
 if(hasReturning){
  const returning=Array.isArray(returningGroups)?returningGroups:[...returningGroups]
  if(returning.length){
   for(let i=0;i<tasks.length;i++){
    const task=tasks[i]!
    if(task===currentTask||!task.retainsExecution)continue
    const reserved=mowerRetainedTaskReservations(data,[task])
    const released=new Set<string>()
    for(let g=0;g<returning.length;g++){
     const group=returning[g]!
     if(mowerRetainedRecoveryMayReturn(data,task,group)){
      const members=data.shiftGroupMembers(group)
      for(let m=0;m<members.length;m++)released.add(members[m]!)
     }
    }
    for(const name of released){
     reserved.names.delete(name)
     const op=data.operators[name];if(op){reserved.slots.delete(alphaPosition(op.room,op.index));reserved.slots.delete(alphaPosition(op.currentRoom,op.currentIndex))}
    }
    for(const name of reserved.names)names.add(name)
    for(const slot of reserved.slots)slots.add(slot)
   }
   return {names,slots}
  }
 }
 const ownLen=ownRecovery.length
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  if(task===currentTask)continue
  if(task.retainsExecution){
   const plan=task.plan
   for(const room in plan){
    if(!Object.prototype.hasOwnProperty.call(plan,room))continue
    const row=plan[room]!
    for(let idx=0;idx<row.length;idx++){
     const name=row[idx]!
     if(name!=='Current'){
      slots.add(alphaPosition(room,idx))
      if(name!=='Free'&&name!=='')names.add(name)
     }
    }
   }
   const expected=task.groupShiftExpected
   if(expected){
    for(const position in expected){
     if(!Object.prototype.hasOwnProperty.call(expected,position))continue
     const name=expected[position]!
     if(name!=='Current'){
      slots.add(position)
      if(name!=='Free'&&name!=='')names.add(name)
     }
    }
   }
   const releaseTargets=task.releaseDormTargets()
   for(const name in releaseTargets)if(Object.prototype.hasOwnProperty.call(releaseTargets,name))names.add(name)
  }
  const reqNames=task.urgentRecoveryReservedNames,reqSlots=task.urgentRecoveryReservedSlots
  if((reqNames.length||reqSlots.length)&&!(ownLen&&task.urgentRecoveryRequestNames.length===ownLen&&task.urgentRecoveryRequestNames.every(name=>ownRecovery.includes(name)))){
   for(let j=0;j<reqNames.length;j++)names.add(reqNames[j]!)
   for(let j=0;j<reqSlots.length;j++)slots.add(reqSlots[j]!)
  }
 }
 if(!names.size&&!slots.size)return {names,slots}
 if(slots.size){
  const ops=data.operatorList()
  for(let i=0;i<ops.length;i++){
   const op=ops[i]!
   if(slots.has(alphaPosition(op.currentRoom,op.currentIndex)))names.add(op.name)
  }
 }
 if(names.size){
  const groups=new Set<string>()
  for(const name of names){
   const op=data.operators[name]
   if(!op)continue
   if(op.multiGroup){
    const bindings=op.groupBindings
    for(let j=0;j<bindings.length;j++){const g=bindings[j]!.group;if(g)groups.add(g)}
   }else if(op.group)groups.add(op.group)
  }
  for(const group of groups){
   const members=data.group(group)
   for(let j=0;j<members.length;j++)names.add(members[j]!)
  }
  for(const name of names){
   const op=data.operators[name]
   if(op?.currentRoom&&op.currentIndex>=0)slots.add(alphaPosition(op.currentRoom,op.currentIndex))
  }
 }
 return {names,slots}
}

/** Derived preview moves cannot replay unfinished execution or borrow its occupants. */
export function suppressMowerRetainedArrangements(data:MowerSchedulingData,plan:MowerTaskPlan,pending:readonly MowerTask[],dependencyProofs:ReadonlyMap<MowerTask,MowerTaskPlan>=EMPTY_PROOFS):void {
 const returning=new Set<string>()
 for(const room in plan){
  if(!Object.prototype.hasOwnProperty.call(plan,room))continue
  const row=plan[room]!,planRow=data.plan[room]
  if(!planRow)continue
  for(let index=0;index<row.length;index++){
   const op=data.operators[planRow[index]??'']
   if(op?.group&&data.isGroupShiftAnchor(op)&&row[index]===op.name)returning.add(op.group)
  }
 }
 const unproved=dependencyProofs.size?pending.filter(task=>!dependencyProofs.has(task)):pending
 const reserved=mowerRetainedTaskReservations(data,unproved,undefined,returning)
 const proved:{proof:MowerTaskPlan;names:Set<string>;slots:Set<string>}[]=[]
 if(dependencyProofs.size){
  for(let i=0;i<pending.length;i++){
   const task=pending[i]!
   const proof=dependencyProofs.get(task)
   if(proof)proved.push({proof,...mowerRetainedTaskReservations(data,[task],undefined,returning)})
  }
 }
 const hasReserved=reserved.names.size>0||reserved.slots.size>0,hasProved=proved.length>0
 for(const room in plan){
  if(!Object.prototype.hasOwnProperty.call(plan,room))continue
  const row=plan[room]!
  let allCurrent=true
  for(let index=0;index<row.length;index++){
   const name=row[index]!
   if(hasReserved||hasProved){
    const pos=alphaPosition(room,index)
    let blocked=reserved.slots.has(pos)||reserved.names.has(name)
    if(!blocked&&hasProved){
     for(let j=0;j<proved.length;j++){
      const claim=proved[j]!
      if((claim.slots.has(pos)||claim.names.has(name))&&claim.proof[room]?.[index]!==name){blocked=true;break}
     }
    }
    if(blocked){row[index]='Current';continue}
   }
   if(name!=='Current')allCurrent=false
  }
  if(allCurrent)delete plan[room]
 }
}

/** A failed preview's incidental bed moves do not own another group's completed recovery. */
export function mowerRetainedRecoveryMayReturn(data:MowerSchedulingData,task:MowerTask,group:string):boolean {
 if(!task.executionFailure||task.backupShiftActive||task.productShiftLocked||task.dormRecoveryRestore.length)return false
 const intent=task.backupShiftIntent??task.plan,members=new Set(data.shiftGroupMembers(group))
 if(!members.size||Object.keys(task.releaseDormTargets()).some(name=>members.has(name)))return false
 for(const [room,row] of Object.entries(intent))for(const [index,name] of row.entries()){
  if(name==='Current'||name==='')continue
  const op=data.operators[name],owner=data.operators[data.plan[room]?.[index]??'']
  const explicit=task.backupExplicitSlots.has(alphaPosition(room,index))
  // Actual primary shifts and explicitly requested backup positions remain owned.
  if(owner&&members.has(owner.name)&&(!room.startsWith('dorm')||owner.room===room&&owner.index===index))return false
  if(op&&members.has(op.name)&&(!room.startsWith('dorm')||!data.canStandby(op)||explicit))return false
  if(explicit&&members.has(data.currentOperator(room,index)?.name??''))return false
 }
 return true
}

/** Reconcile only after an observed return; preserve the original task and unrelated remaining work. */
export function reconcileMowerRetainedRecovery(data:MowerSchedulingData,task:MowerTask):void {
 const failure=task.executionFailure;if(!failure)return
 const returnedGroups=new Set(data.operatorList().filter(op=>{
  const previous=failure.snapshot.observations[op.name]
  return !!op.group&&data.isGroupShiftAnchor(op)&&previous?.[0].startsWith('dorm')&&op.currentRoom===op.room&&op.currentIndex===op.index&&!op.moodIsPrediction&&mowerRetainedRecoveryMayReturn(data,task,op.group)
 }).map(op=>op.group).filter(group=>data.shiftGroupMembers(group).map(name=>data.operators[name]!).filter(op=>data.isGroupShiftAnchor(op)).every(op=>op.currentRoom===op.room&&op.currentIndex===op.index&&!op.moodIsPrediction)))
 const returned=new Set([...returnedGroups].flatMap(group=>data.shiftGroupMembers(group)).filter(name=>{const op=data.operators[name]!;return !op.room.startsWith('dorm')&&op.currentRoom===op.room&&op.currentIndex===op.index&&!op.moodIsPrediction}))
 if(!returned.size)return
 const prune=(plan:MowerTaskPlan)=>{
  for(const [room,row] of Object.entries(plan))if(room.startsWith('dorm')){
   row.forEach((name,index)=>{if(returned.has(name))row[index]='Current'})
   if(row.every(name=>['Current',''].includes(name)))delete plan[room]
  }
 }
 prune(task.plan)
 if(task.backupShiftIntent)prune(task.backupShiftIntent)
 prune(task.dormFillPlan)
 task.groupShiftExpected=Object.fromEntries(Object.entries(task.groupShiftExpected??{}).filter(([position,name])=>!position.slice(0,position.lastIndexOf('\0')).startsWith('dorm')||!returned.has(name)))
 for(const group of returnedGroups)delete task.groupShiftTransitions[group]
}
