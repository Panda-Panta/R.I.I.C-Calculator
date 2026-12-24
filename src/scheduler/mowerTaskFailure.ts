import {mowerHeldRestGroups} from './mowerBackupGroupTasks'
import {prepareMowerCorrectionRecovery,refreshMowerDerivedCorrection} from './mowerCorrection'
import {reconcileMowerRetainedRecovery} from './mowerRetainedRecovery'
// Port of base_schedule task failure snapshots, Mower alpha 3ad69f15 (MIT).
import {mowerReplacementDependencyNames,mowerReplacementReservations} from './mowerReplacementCoordination'
import {MOWER_TASK_TYPES as T} from './mowerTaskQueue'
import type {RuntimeState} from './rosterRuntime'
import type {MowerSchedulingData} from './mowerSchedulingData'
import type {MowerTask,MowerTaskQueue} from './mowerTaskQueue'
import {mowerArrangementGroupTransitions,mowerRestingBindingGroups,mowerSharedReplacements} from './mowerSharedGroups'

export interface MowerTaskFailureSnapshot {
 intent:string
 observations:Record<string,[string,number,number|null]>
}

function hasOwnKeys(obj:Record<string,unknown>|undefined):boolean {
 if(!obj)return false
 for(const _ in obj)return true
 return false
}
function snapshotsEqual(a:MowerTaskFailureSnapshot,b:MowerTaskFailureSnapshot):boolean {
 if(a.intent!==b.intent)return false
 const obsA=a.observations,obsB=b.observations
 let countA=0
 for(const k in obsA){
  countA++
  const vb=obsB[k]
  if(!vb)return false
  const va=obsA[k]!
  if(va[0]!==vb[0]||va[1]!==vb[1]||va[2]!==vb[2])return false
 }
 let countB=0
 for(const _ in obsB)countB++
 return countA===countB
}

function snapshot(state:RuntimeState,data:MowerSchedulingData,task:MowerTask,rooms:readonly string[]):MowerTaskFailureSnapshot {
 const roomSet=new Set<string>(),roomList:string[]=[]
 const addRoom=(room:string)=>{if(!roomSet.has(room)){roomSet.add(room);roomList.push(room)}}
 for(let i=0;i<rooms.length;i++)addRoom(rooms[i]!)
 const expected=task.groupShiftExpected
 if(expected)for(const key in expected)addRoom(key.slice(0,key.lastIndexOf('\0')))
 const names=new Set<string>()
 const taskPlan=task.plan
 for(const room in taskPlan){const row=taskPlan[room]!;for(let i=0;i<row.length;i++)names.add(row[i]!)}
 if(expected)for(const key in expected)names.add(expected[key]!)
 const opMap=data.operators
 if(task.type===T.EXHAUST_OFF||task.coordinationRequestNames.length){
  const deps=mowerReplacementDependencyNames(data,task.coordinationRequestNames.length?task.coordinationRequestNames:task.metadata.split(','))
  for(const name of deps)names.add(name)
  // Native coordination failures depend on the entire connected handoff and its beds.
  for(const room in data.plan)if(room.startsWith('dorm'))addRoom(room)
  for(const name of names){
   const op=opMap[name]
   if(op){addRoom(op.room);if(op.currentRoom)addRoom(op.currentRoom)}
  }
 }
 const sourceTasks=state.mowerSource?.queue.tasks
 const otherTasks:MowerTask[]=[]
 if(sourceTasks)for(let i=0;i<sourceTasks.length;i++){const other=sourceTasks[i]!;if(other!==task)otherTasks.push(other)}
 const reservations=mowerReplacementReservations(data,otherTasks)
 const transitions:Record<string,boolean>=hasOwnKeys(taskPlan)?mowerArrangementGroupTransitions(data,taskPlan):{}
 if(task.groupShiftTransitions)for(const g in task.groupShiftTransitions)transitions[g]=task.groupShiftTransitions[g]!
 const hasTransitions=hasOwnKeys(transitions)
 // A rejected normalization leaves implicit shared rooms out of task.plan.
 // Track only those followers and the covers required by their resting bindings.
 const ops=data.operatorList()
 const shared:[string,string,number,string[],string[]][]=[]
 if(data.alpha){
  for(let i=0;i<ops.length;i++){
   const op=ops[i]!
   if(!op.multiGroup)continue
   let match=op.index<(taskPlan[op.room]?.length??0)
   if(!match&&hasTransitions){
    const bindings=op.groupBindings
    for(let j=0;j<bindings.length;j++){if(bindings[j]!.group in transitions){match=true;break}}
   }
   if(!match)continue
   const groups=mowerRestingBindingGroups(data,op,transitions),replacements=groups.length?mowerSharedReplacements(op,groups):[]
   names.add(op.name)
   for(let j=0;j<replacements.length;j++)names.add(replacements[j]!)
   shared.push([op.name,op.room,op.index,groups,replacements])
  }
 }
 const correctionGroupList:[string,boolean][]=[]
 if(task.derivedCorrection&&task.type===T.SELF_CORRECTION){
  const cgSet=new Set<string>()
  const addOpGroups=(name:string|undefined)=>{
   const op=name?opMap[name]:undefined
   if(!op)return
   if(op.group)cgSet.add(op.group)
   const bindings=op.groupBindings
   for(let b=0;b<bindings.length;b++){const g=bindings[b]!.group;if(g)cgSet.add(g)}
  }
  for(const room in taskPlan){
   const row=taskPlan[room]!,planRow=data.plan[room]
   for(let index=0;index<row.length;index++){
    const name=row[index]!
    if(name==='Current')continue
    addOpGroups(name)
    addOpGroups(planRow?.[index])
   }
  }
  if(cgSet.size){
   const sortedGroups=Array.from(cgSet).sort()
   for(let i=0;i<sortedGroups.length;i++){const g=sortedGroups[i]!;correctionGroupList.push([g,data.groupIsResting(g)])}
  }
 }
 const effectivePlan:Record<string,unknown>={}
 const livePlan:Record<string,{agent:string;group:string;replacement:string[];groupBindings:unknown[]}[]>={}
 const products:Record<string,unknown>={}
 const srcPlan=state.config.mowerSourcePlan,facProducts=state.mowerFacilityProducts
 for(let i=0;i<roomList.length;i++){
  const room=roomList[i]!
  effectivePlan[room]=srcPlan?.[room]
  const planRow=data.plan[room]
  const liveRow=planRow?new Array(planRow.length):[]
  if(planRow){
   for(let j=0;j<planRow.length;j++){
    const agent=planRow[j]!,op=opMap[agent]
    liveRow[j]={agent,group:op?.group??'',replacement:op?.replacement??[],groupBindings:op?.groupBindings??[]}
   }
  }
  livePlan[room]=liveRow
  products[room]=facProducts?.[room]??null
 }
 const sortedNames=Array.from(names).sort()
 const eligibility=new Array<[string,boolean,boolean,boolean]>(sortedNames.length)
 const busy=data.busyRestingNames,excluded=data.excludedCandidates,resNames=reservations.reservedNames
 for(let i=0;i<sortedNames.length;i++){
  const name=sortedNames[i]!
  eligibility[i]=[name,busy.has(name),excluded.has(name),resNames.has(name)]
 }
 const reservedSlots:string[]=[]
 for(const slot of reservations.reservedSlots){
  if(roomSet.has(slot.slice(0,slot.indexOf('\0'))))reservedSlots.push(slot)
 }
 if(reservedSlots.length>1)reservedSlots.sort()
 const observations:Record<string,[string,number,number|null]>={}
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(names.has(op.name)||roomSet.has(op.currentRoom)){
   observations[op.name]=[op.currentRoom,op.currentIndex,op.moodIsPrediction?null:op.timeStampMicros??null]
  }
 }
 return {
  intent:JSON.stringify({plan:taskPlan,metadata:task.metadata,expected:expected??{},
   correctionGroups:correctionGroupList,
   effectivePlan,
   // Local plan rows store names; native Plan slot vars also retain live replacement order.
   livePlan,
   products,
   shared,
   eligibility,
   reservedSlots,
  }),
  observations,
 }
}

/** Retain remaining work and its deadline; only the dispatch view is suspended. */
export function retainMowerFailedTask(state:RuntimeState,data:MowerSchedulingData,task:MowerTask,reason:string,rooms=Object.keys(task.plan)):void {
 task.executionFailure={reason,rooms:[...rooms],snapshot:snapshot(state,data,task,rooms)}
}

/** Fast read-only check for any non-replacement-check task retaining an execution failure. */
export function hasMowerFailedTasks(tasks:readonly MowerTask[]):boolean {
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  if(task.executionFailure&&!task.replacementCheck)return true
 }
 return false
}

/** Clock/prediction changes cannot admit an exhausted failure. */
export function resumeMowerFailedTasks(state:RuntimeState,data:MowerSchedulingData,queue:MowerTaskQueue):boolean {
 const tasks=queue.tasks,len=tasks.length
 let changed=false
 let held:Set<string>|undefined
 for(let i=0;i<len;i++){
  const task=tasks[i]!
  const failure=task.executionFailure
  if(!failure)continue
  // Replacement checks use their own scoped observation and reservation snapshots.
  if(task.replacementCheck)continue
  if(task.waitingForcedRest){
   held??=mowerHeldRestGroups(data,true)
   let stillHeld=false
   for(let j=0;j<task.waitingForcedRest.length;j++){if(held.has(task.waitingForcedRest[j]!)){stillHeld=true;break}}
   if(stillHeld)continue
   delete task.waitingForcedRest
   delete task.executionFailure
   task.executionRetained=true;changed=true
   continue
  }
  if((failure.reason.startsWith('组员尚未确认回满心情')||failure.reason.startsWith('需要回满的主班心情尚未满足要求'))&&prepareMowerCorrectionRecovery(data,task,tasks)){
   delete task.executionFailure;task.coordinationDependencyWait=false;task.executionRetained=false;changed=true
   continue
  }
  reconcileMowerRetainedRecovery(data,task)
  // A prediction replacing a measurement does not constitute new evidence.
  const obs=failure.snapshot.observations,opMap=data.operators
  for(const name in obs)if(opMap[name]?.moodIsPrediction)obs[name]![2]=null
  if(snapshotsEqual(snapshot(state,data,task,failure.rooms),failure.snapshot))continue
  refreshMowerDerivedCorrection(data,task,tasks)
  delete task.executionFailure;task.coordinationDependencyWait=false;task.executionRetained=true;changed=true
 }
 return changed
}
