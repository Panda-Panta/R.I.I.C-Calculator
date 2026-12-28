import {mowerHeldRestGroups} from './mowerBackupGroupTasks'
import {prepareMowerCorrectionRecovery,refreshMowerDerivedCorrection} from './mowerCorrection'
import {reconcileMowerRetainedRecovery} from './mowerRetainedRecovery'
// Port of base_schedule task failure snapshots, Mower alpha 3ad69f15 (MIT).
import {mowerDependencyGraphVersion,mowerReplacementDependencyNames,mowerReplacementReservations} from './mowerReplacementCoordination'
import {clearMowerExecutionFailure,MOWER_TASK_TYPES as T} from './mowerTaskQueue'
import type {RuntimeConfig,RuntimeState} from './rosterRuntime'
import type {MowerSchedulingData} from './mowerSchedulingData'
import type {MowerGroupBinding,MowerOperatorState} from './mowerOperatorState'
import type {MowerTask,MowerTaskPlan,MowerTaskQueue,MowerTaskType} from './mowerTaskQueue'
import {mowerArrangementGroupTransitions,mowerRestingBindingGroups,mowerSharedReplacements} from './mowerSharedGroups'
import type {MowerBackupGroupTask} from '../domain/mowerBackupGroupTasks'

export interface MowerTaskFailureSnapshot {
 intent:string
 observations:Record<string,[string,number,number|null]>
}

type SourcePlanSlot={agent:string;group:string;replacement:string[];groupBindings?:{group:string;replacement:string[]}[]}

interface BindingSnap {
 group:string
 repRef:readonly string[]
 repItems:string[]
}
interface SlotSnap {
 slotRef:SourcePlanSlot
 agent:string
 group:string
 repRef:readonly string[]
 repItems:string[]
 bindingsRef:readonly {group:string;replacement:string[]}[]|undefined
 bindings:BindingSnap[]|undefined
}
interface LiveSlotSnap {
 agent:string
 opRef:MowerOperatorState|undefined
 group:string
 repRef:readonly string[]|undefined
 repItems:string[]|undefined
 bindingsRef:readonly MowerGroupBinding[]|undefined
 bindings:BindingSnap[]|undefined
}
interface MultiOpSnap {
 op:MowerOperatorState
 room:string
 index:number
 bindingsRef:readonly MowerGroupBinding[]
 bindings:BindingSnap[]
}
interface PlanSnap {
 rooms:string[]
 rows:string[][]
}
interface KVSnap<V> {
 keys:string[]
 vals:V[]
}
interface ReservingTaskSnap {
 task:MowerTask
 retainsExecution:boolean
 type:MowerTaskType
 metadata:string
 plan:PlanSnap|undefined
 expected:KVSnap<string>|undefined
 releaseTargets:KVSnap<string>|undefined
 urgResNames:string[]
 urgResSlots:string[]
 productShiftLocked:boolean
 productLockNames:string[]
 productLockSlots:string[]
 backupShiftActive:boolean
 dormRecoveryRestore:string[]
 backupExplicitSlots:string[]
}
interface FailureCheckCache {
 snapshotRef:MowerTaskFailureSnapshot
 rooms:string[]
 dataRef:MowerSchedulingData
 configRef:RuntimeConfig
 alpha:boolean
 posMutationEpoch:number
 opsRef:readonly MowerOperatorState[]
 opsLen:number
 dataPlanRef:Record<string,string[]>
 taskType:MowerTaskType
 taskMetadata:string
 derivedCorrection:boolean
 taskPlan:PlanSnap
 expected:KVSnap<string>
 transitions:KVSnap<boolean>
 coordReqNames:string[]
 hasCoordDeps:boolean
 depGraphVersion:number
 dormPlanCount:number
 roomList:string[]
 srcPlanRef:Record<string,SourcePlanSlot[]>|undefined
 srcRooms:(SlotSnap[]|undefined)[]
 liveRooms:LiveSlotSnap[][]
 roomProducts:unknown[]
 gsState:KVSnap<boolean>
 hasMultiGroup:boolean
 multiOps:MultiOpSnap[]
 sortedNames:string[]
 busySize:number
 nameBusy:Uint8Array
 exclSize:number
 nameExcl:Uint8Array
 resProdRepSize:number
 nameResProdRep:Uint8Array
 resProdBedKeys:string[]
 backupGroupTasksRef:readonly (readonly MowerBackupGroupTask[])[]
 backupGroupTasksLen:number
 planCondVals:boolean[]|undefined
 reservingTasks:ReservingTaskSnap[]
 hasRetainedOther:boolean
 watchedOps:MowerOperatorState[]
 watchedNames:string[]
 watchedOpRooms:string[]
 watchedStamps:(number|null)[]
}

const failureCache=new WeakMap<object,FailureCheckCache>()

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

function sameStringArray(a:readonly string[],b:readonly string[]):boolean {
 if(a.length!==b.length)return false
 for(let i=0;i<a.length;i++)if(a[i]!==b[i])return false
 return true
}
function snapPlan(plan:MowerTaskPlan):PlanSnap {
 const rooms:string[]=[],rows:string[][]=[]
 for(const room in plan){rooms.push(room);rows.push(plan[room]!.slice())}
 return {rooms,rows}
}
function planMatches(plan:MowerTaskPlan,snap:PlanSnap):boolean {
 let count=0
 for(const _ in plan)count++
 if(count!==snap.rooms.length)return false
 for(let i=0;i<snap.rooms.length;i++){
  const row=plan[snap.rooms[i]!]
  if(!row||!sameStringArray(row,snap.rows[i]!))return false
 }
 return true
}
function snapKV<V>(obj:Record<string,V>|undefined):KVSnap<V> {
 const keys:string[]=[],vals:V[]=[]
 if(obj)for(const k in obj){keys.push(k);vals.push(obj[k]!)}
 return {keys,vals}
}
function kvMatches<V>(obj:Record<string,V>|undefined,snap:KVSnap<V>):boolean {
 if(!obj)return snap.keys.length===0
 let count=0
 for(const _ in obj)count++
 if(count!==snap.keys.length)return false
 for(let i=0;i<snap.keys.length;i++){
  const k=snap.keys[i]!
  if(!(k in obj)||obj[k]!==snap.vals[i])return false
 }
 return true
}
function snapBindings(bindings:readonly {group:string;replacement:string[]}[]):BindingSnap[] {
 const out=new Array<BindingSnap>(bindings.length)
 for(let i=0;i<bindings.length;i++){
  const b=bindings[i]!
  out[i]={group:b.group,repRef:b.replacement,repItems:b.replacement.slice()}
 }
 return out
}
function bindingsMatch(bindings:readonly {group:string;replacement:string[]}[]|undefined,ref:readonly {group:string;replacement:string[]}[]|undefined,snaps:BindingSnap[]|undefined):boolean {
 if(bindings!==ref)return false
 if(!bindings)return true
 if(bindings.length!==snaps!.length)return false
 for(let i=0;i<bindings.length;i++){
  const b=bindings[i]!,s=snaps![i]!
  if(b.group!==s.group||b.replacement!==s.repRef||!sameStringArray(b.replacement,s.repItems))return false
 }
 return true
}
function countDormRooms(plan:Record<string,string[]>):number {
 let n=0
 for(const r in plan)if(r.charCodeAt(0)===100&&r.startsWith('dorm'))n++
 return n
}
function isReservingOtherTask(t:MowerTask):boolean {
 return t.retainsExecution||t.backupShiftActive||t.productShiftLocked||t.dormRecoveryRestore.length>0||t.urgentRecoveryReservedNames.length>0||t.urgentRecoveryReservedSlots.length>0||hasOwnKeys(t.groupShiftExpected)
}
function snapReleaseTargets(t:MowerTask):KVSnap<string>|undefined {
 if(!t.retainsExecution||t.type!==T.RELEASE_DORM)return undefined
 const targets=t.releaseDormTargets()
 const keys:string[]=[],vals:string[]=[]
 for(const name in targets){
  const pos=targets[name]!
  keys.push(name);vals.push(pos[0]+'\0'+pos[1])
 }
 return {keys,vals}
}
function releaseTargetsMatch(t:MowerTask,snap:KVSnap<string>|undefined):boolean {
 if(!t.retainsExecution||t.type!==T.RELEASE_DORM)return snap===undefined
 if(!snap)return false
 const targets=t.releaseDormTargets()
 let count=0
 for(const _ in targets)count++
 if(count!==snap.keys.length)return false
 for(let i=0;i<snap.keys.length;i++){
  const pos=targets[snap.keys[i]!]
  if(!pos||pos[0]+'\0'+pos[1]!==snap.vals[i])return false
 }
 return true
}
function setMatchesArray(set:ReadonlySet<string>,arr:readonly string[]):boolean {
 if(set.size!==arr.length)return false
 for(let i=0;i<arr.length;i++)if(!set.has(arr[i]!))return false
 return true
}
function snapReservingTask(t:MowerTask):ReservingTaskSnap {
 const needsPlan=t.retainsExecution||t.backupShiftActive||t.dormRecoveryRestore.length>0
 return {
  task:t,
  retainsExecution:t.retainsExecution,
  type:t.type,
  metadata:t.metadata,
  plan:needsPlan?snapPlan(t.plan):undefined,
  expected:hasOwnKeys(t.groupShiftExpected)?snapKV(t.groupShiftExpected):undefined,
  releaseTargets:snapReleaseTargets(t),
  urgResNames:t.urgentRecoveryReservedNames.slice(),
  urgResSlots:t.urgentRecoveryReservedSlots.slice(),
  productShiftLocked:t.productShiftLocked,
  productLockNames:t.productShiftLocked&&t.productLockNames.size?Array.from(t.productLockNames):[],
  productLockSlots:t.productShiftLocked&&t.productLockSlots.size?Array.from(t.productLockSlots):[],
  backupShiftActive:t.backupShiftActive,
  dormRecoveryRestore:t.dormRecoveryRestore.slice(),
  backupExplicitSlots:t.backupShiftActive&&t.backupExplicitSlots.size?Array.from(t.backupExplicitSlots):[],
 }
}
function reservingTaskMatches(t:MowerTask,s:ReservingTaskSnap):boolean {
 if(t!==s.task||t.retainsExecution!==s.retainsExecution||t.type!==s.type||t.metadata!==s.metadata||t.productShiftLocked!==s.productShiftLocked||t.backupShiftActive!==s.backupShiftActive)return false
 if(!sameStringArray(t.urgentRecoveryReservedNames,s.urgResNames)||!sameStringArray(t.urgentRecoveryReservedSlots,s.urgResSlots))return false
 if(!sameStringArray(t.dormRecoveryRestore,s.dormRecoveryRestore))return false
 if(s.expected){if(!kvMatches(t.groupShiftExpected,s.expected))return false}
 else if(hasOwnKeys(t.groupShiftExpected))return false
 if(s.plan){if(!planMatches(t.plan,s.plan))return false}
 if(!releaseTargetsMatch(t,s.releaseTargets))return false
 if(t.productShiftLocked){
  if(!setMatchesArray(t.productLockNames,s.productLockNames)||!setMatchesArray(t.productLockSlots,s.productLockSlots))return false
 }
 if(t.backupShiftActive){
  if(!setMatchesArray(t.backupExplicitSlots,s.backupExplicitSlots))return false
 }
 return true
}

function buildSnapshotAndCache(state:RuntimeState,data:MowerSchedulingData,task:MowerTask,rooms:readonly string[]):{snap:MowerTaskFailureSnapshot;cache:FailureCheckCache} {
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
 const hasCoordDeps=task.type===T.EXHAUST_OFF||task.coordinationRequestNames.length>0
 let dormPlanCount=0
 if(hasCoordDeps){
  const deps=mowerReplacementDependencyNames(data,task.coordinationRequestNames.length?task.coordinationRequestNames:task.metadata.split(','))
  for(const name of deps)names.add(name)
  // Native coordination failures depend on the entire connected handoff and its beds.
  for(const room in data.plan)if(room.charCodeAt(0)===100&&room.startsWith('dorm')){addRoom(room);dormPlanCount++}
  for(const name of names){
   const op=opMap[name]
   if(op){addRoom(op.room);if(op.currentRoom)addRoom(op.currentRoom)}
  }
 }
 const sourceTasks=state.mowerSource?.queue.tasks
 const otherTasks:MowerTask[]=[]
 const reservingTasks:ReservingTaskSnap[]=[]
 let hasRetainedOther=false
 if(sourceTasks){
  for(let i=0;i<sourceTasks.length;i++){
   const other=sourceTasks[i]!
   if(other===task)continue
   otherTasks.push(other)
   if(isReservingOtherTask(other)){
    reservingTasks.push(snapReservingTask(other))
    if(other.retainsExecution)hasRetainedOther=true
   }
  }
 }
 const reservations=mowerReplacementReservations(data,otherTasks)
 const transitions:Record<string,boolean>=hasOwnKeys(taskPlan)?mowerArrangementGroupTransitions(data,taskPlan):{}
 if(task.groupShiftTransitions)for(const g in task.groupShiftTransitions)transitions[g]=task.groupShiftTransitions[g]!
 const hasTransitions=hasOwnKeys(transitions)
 // A rejected normalization leaves implicit shared rooms out of task.plan.
 // Track only those followers and the covers required by their resting bindings.
 const ops=data.operatorList()
 const shared:[string,string,number,string[],string[]][]=[]
 const multiOps:MultiOpSnap[]=[]
 const hasMultiGroup=data.hasMultiGroup()
 if(data.alpha&&hasMultiGroup){
  for(let i=0;i<ops.length;i++){
   const op=ops[i]!
   if(!op.multiGroup)continue
   multiOps.push({op,room:op.room,index:op.index,bindingsRef:op.groupBindings,bindings:snapBindings(op.groupBindings)})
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
 const srcRooms=new Array<SlotSnap[]|undefined>(roomList.length)
 const liveRooms=new Array<LiveSlotSnap[]>(roomList.length)
 const roomProducts=new Array<unknown>(roomList.length)
 for(let i=0;i<roomList.length;i++){
  const room=roomList[i]!
  const srcRow=srcPlan?.[room]
  effectivePlan[room]=srcRow
  if(srcRow){
   const sRow=new Array<SlotSnap>(srcRow.length)
   for(let j=0;j<srcRow.length;j++){
    const sl=srcRow[j]!
    sRow[j]={
     slotRef:sl,
     agent:sl.agent,
     group:sl.group,
     repRef:sl.replacement,
     repItems:sl.replacement.slice(),
     bindingsRef:sl.groupBindings,
     bindings:sl.groupBindings?snapBindings(sl.groupBindings):undefined,
    }
   }
   srcRooms[i]=sRow
  }else{
   srcRooms[i]=undefined
  }
  const planRow=data.plan[room]
  const liveRow=planRow?new Array(planRow.length):[]
  const lRow=planRow?new Array<LiveSlotSnap>(planRow.length):[]
  if(planRow){
   for(let j=0;j<planRow.length;j++){
    const agent=planRow[j]!,op=opMap[agent]
    liveRow[j]={agent,group:op?.group??'',replacement:op?.replacement??[],groupBindings:op?.groupBindings??[]}
    lRow[j]={
     agent,
     opRef:op,
     group:op?.group??'',
     repRef:op?.replacement,
     repItems:op?op.replacement.slice():undefined,
     bindingsRef:op?.groupBindings,
     bindings:op&&op.groupBindings.length?snapBindings(op.groupBindings):undefined,
    }
   }
  }
  livePlan[room]=liveRow
  liveRooms[i]=lRow
  const prod=facProducts?.[room]??null
  products[room]=prod
  roomProducts[i]=prod
 }
 const sortedNames=Array.from(names).sort()
 const sLen=sortedNames.length
 const eligibility=new Array<[string,boolean,boolean,boolean]>(sLen)
 const busy=data.busyRestingNames,excluded=data.excludedCandidates,resNames=reservations.reservedNames
 const resProdRep=data.reservedProductReplacements
 const nameBusy=new Uint8Array(sLen),nameExcl=new Uint8Array(sLen),nameResProdRep=new Uint8Array(sLen)
 for(let i=0;i<sLen;i++){
  const name=sortedNames[i]!
  const isBusy=busy.has(name),isExcl=excluded.has(name)
  if(isBusy)nameBusy[i]=1
  if(isExcl)nameExcl[i]=1
  if(resProdRep.size&&resProdRep.has(name))nameResProdRep[i]=1
  eligibility[i]=[name,isBusy,isExcl,resNames.has(name)]
 }
 const reservedSlots:string[]=[]
 for(const slot of reservations.reservedSlots){
  if(roomSet.has(slot.slice(0,slot.indexOf('\0'))))reservedSlots.push(slot)
 }
 if(reservedSlots.length>1)reservedSlots.sort()
 const observations:Record<string,[string,number,number|null]>={}
 const watchedOps:MowerOperatorState[]=[]
 const watchedNames:string[]=[]
 const watchedOpRooms:string[]=[]
 const watchedStamps:(number|null)[]=[]
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(names.has(op.name)||roomSet.has(op.currentRoom)){
   const stamp=op.moodIsPrediction?null:op.timeStampMicros??null
   observations[op.name]=[op.currentRoom,op.currentIndex,stamp]
   watchedOps.push(op)
   watchedNames.push(op.name)
   watchedOpRooms.push(op.room)
   watchedStamps.push(stamp)
  }
 }
 const snap:MowerTaskFailureSnapshot={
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
 const cache:FailureCheckCache={
  snapshotRef:snap,
  rooms:[...rooms],
  dataRef:data,
  configRef:state.config,
  alpha:data.alpha,
  posMutationEpoch:data.posMutationEpoch,
  opsRef:ops,
  opsLen:ops.length,
  dataPlanRef:data.plan,
  taskType:task.type,
  taskMetadata:task.metadata,
  derivedCorrection:task.derivedCorrection,
  taskPlan:snapPlan(taskPlan),
  expected:snapKV(expected),
  transitions:snapKV(task.groupShiftTransitions),
  coordReqNames:task.coordinationRequestNames.slice(),
  hasCoordDeps,
  depGraphVersion:hasCoordDeps||hasRetainedOther||(task.derivedCorrection&&task.type===T.SELF_CORRECTION)?mowerDependencyGraphVersion(data):0,
  dormPlanCount,
  roomList,
  srcPlanRef:srcPlan,
  srcRooms,
  liveRooms,
  roomProducts,
  gsState:snapKV(data.groupShiftState),
  hasMultiGroup,
  multiOps,
  sortedNames,
  busySize:busy.size,
  nameBusy,
  exclSize:excluded.size,
  nameExcl,
  resProdRepSize:resProdRep.size,
  nameResProdRep,
  resProdBedKeys:data.reservedProductBeds.size?Array.from(data.reservedProductBeds.keys()):[],
  backupGroupTasksRef:data.backupGroupTasks,
  backupGroupTasksLen:data.backupGroupTasks.length,
  planCondVals:data.backupGroupTasks.length?data.planConditions.slice():undefined,
  reservingTasks,
  hasRetainedOther,
  watchedOps,
  watchedNames,
  watchedOpRooms,
  watchedStamps,
 }
 return {snap,cache}
}

function isFailureCacheValid(
 state:RuntimeState,
 data:MowerSchedulingData,
 task:MowerTask,
 failure:{reason:string;rooms:string[];snapshot:MowerTaskFailureSnapshot},
 c:FailureCheckCache,
):boolean {
 if(failure.snapshot!==c.snapshotRef)return false
 if(data!==c.dataRef||state.config!==c.configRef||data.alpha!==c.alpha)return false
 if(data.posMutationEpoch!==c.posMutationEpoch||data.plan!==c.dataPlanRef)return false
 const ops=data.operatorList()
 if(ops!==c.opsRef||ops.length!==c.opsLen)return false
 if(task.type!==c.taskType||task.metadata!==c.taskMetadata||task.derivedCorrection!==c.derivedCorrection)return false
 if(!sameStringArray(failure.rooms,c.rooms))return false
 if(!sameStringArray(task.coordinationRequestNames,c.coordReqNames))return false
 const watchedOps=c.watchedOps,watchedStamps=c.watchedStamps,watchedOpRooms=c.watchedOpRooms
 const wLen=watchedOps.length
 let hasPredToClear=false
 for(let i=0;i<wLen;i++){
  const op=watchedOps[i]!
  if(c.hasCoordDeps&&op.room!==watchedOpRooms[i])return false
  if(op.moodIsPrediction){
   if(watchedStamps[i]!==null)hasPredToClear=true
  }else{
   const stamp=op.timeStampMicros??null
   if(stamp!==watchedStamps[i])return false
  }
 }
 if(!planMatches(task.plan,c.taskPlan))return false
 if(!kvMatches(task.groupShiftExpected,c.expected))return false
 if(!kvMatches(task.groupShiftTransitions,c.transitions))return false
 if(!kvMatches(data.groupShiftState,c.gsState))return false

 if(c.hasCoordDeps){
  if(countDormRooms(data.plan)!==c.dormPlanCount)return false
  if(mowerDependencyGraphVersion(data)!==c.depGraphVersion)return false
 }else if(c.hasRetainedOther||(c.derivedCorrection&&c.taskType===T.SELF_CORRECTION)){
  if(mowerDependencyGraphVersion(data)!==c.depGraphVersion)return false
 }

 if(data.alpha){
  if(data.hasMultiGroup()!==c.hasMultiGroup)return false
  const mOps=c.multiOps
  for(let i=0;i<mOps.length;i++){
   const m=mOps[i]!,op=m.op
   if(op.room!==m.room||op.index!==m.index||!bindingsMatch(op.groupBindings,m.bindingsRef,m.bindings))return false
  }
 }

 const srcPlan=state.config.mowerSourcePlan
 const facProducts=state.mowerFacilityProducts
 const roomList=c.roomList,opMap=data.operators,dataPlan=data.plan
 for(let i=0;i<roomList.length;i++){
  const room=roomList[i]!
  if((facProducts?.[room]??null)!==c.roomProducts[i])return false
  const srcRow=srcPlan?.[room],cachedSrc=c.srcRooms[i]
  if(srcRow===undefined){
   if(cachedSrc!==undefined)return false
  }else{
   if(cachedSrc===undefined||srcRow.length!==cachedSrc.length)return false
   for(let j=0;j<srcRow.length;j++){
    const sl=srcRow[j]!,cs=cachedSrc[j]!
    if(sl!==cs.slotRef||sl.agent!==cs.agent||sl.group!==cs.group||sl.replacement!==cs.repRef||!sameStringArray(sl.replacement,cs.repItems))return false
    if(!bindingsMatch(sl.groupBindings,cs.bindingsRef,cs.bindings))return false
   }
  }
  const planRow=dataPlan[room],cachedLive=c.liveRooms[i]!
  if(!planRow){
   if(cachedLive.length!==0)return false
  }else{
   if(planRow.length!==cachedLive.length)return false
   for(let j=0;j<planRow.length;j++){
    const agent=planRow[j]!,cl=cachedLive[j]!
    if(agent!==cl.agent)return false
    const op=opMap[agent]
    if(op!==cl.opRef)return false
    if(op){
     if(op.group!==cl.group||op.replacement!==cl.repRef||!sameStringArray(op.replacement,cl.repItems!))return false
     if(op.groupBindings.length){
      if(!bindingsMatch(op.groupBindings,cl.bindingsRef,cl.bindings))return false
     }else if(cl.bindings!==undefined){
      return false
     }
    }
   }
  }
 }

 const sortedNames=c.sortedNames,sLen=sortedNames.length
 const busy=data.busyRestingNames
 if(busy.size!==0||c.busySize!==0){
  const nameBusy=c.nameBusy
  for(let i=0;i<sLen;i++)if((busy.has(sortedNames[i]!) ? 1 : 0)!==nameBusy[i])return false
 }
 const excluded=data.excludedCandidates
 if(excluded.size!==0||c.exclSize!==0){
  const nameExcl=c.nameExcl
  for(let i=0;i<sLen;i++)if((excluded.has(sortedNames[i]!) ? 1 : 0)!==nameExcl[i])return false
 }
 const resProdRep=data.reservedProductReplacements
 if(resProdRep.size!==0||c.resProdRepSize!==0){
  const nameResProdRep=c.nameResProdRep
  for(let i=0;i<sLen;i++)if((resProdRep.has(sortedNames[i]!) ? 1 : 0)!==nameResProdRep[i])return false
 }
 const resProdBeds=data.reservedProductBeds
 if(resProdBeds.size!==c.resProdBedKeys.length)return false
 if(resProdBeds.size){
  const keys=c.resProdBedKeys
  for(let i=0;i<keys.length;i++)if(!resProdBeds.has(keys[i]!))return false
 }
 if(data.backupGroupTasks!==c.backupGroupTasksRef||data.backupGroupTasks.length!==c.backupGroupTasksLen)return false
 if(c.backupGroupTasksLen>0){
  const conds=data.planConditions,cachedConds=c.planCondVals!
  if(conds.length!==cachedConds.length)return false
  for(let i=0;i<conds.length;i++)if(conds[i]!==cachedConds[i])return false
 }

 const sourceTasks=state.mowerSource?.queue.tasks
 const cachedReserving=c.reservingTasks
 if(!sourceTasks){
  if(cachedReserving.length!==0)return false
 }else{
  let rIdx=0
  for(let i=0;i<sourceTasks.length;i++){
   const other=sourceTasks[i]!
   if(other===task||!isReservingOtherTask(other))continue
   if(rIdx>=cachedReserving.length||!reservingTaskMatches(other,cachedReserving[rIdx]!))return false
   rIdx++
  }
  if(rIdx!==cachedReserving.length)return false
 }

 if(hasPredToClear){
  const obs=failure.snapshot.observations,watchedNames=c.watchedNames
  for(let i=0;i<wLen;i++){
   if(watchedOps[i]!.moodIsPrediction&&watchedStamps[i]!==null){
    obs[watchedNames[i]!]![2]=null
    watchedStamps[i]=null
   }
  }
 }
 return true
}

/** Retain remaining work and its deadline; only the dispatch view is suspended. */
export function retainMowerFailedTask(state:RuntimeState,data:MowerSchedulingData,task:MowerTask,reason:string,rooms=Object.keys(task.plan)):void {
 const {snap,cache}=buildSnapshotAndCache(state,data,task,rooms)
 const failure={reason,rooms:[...rooms],snapshot:snap}
 task.executionFailure=failure
 failureCache.set(failure,cache)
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
   clearMowerExecutionFailure(task,data._isPrivateRoster())
   task.executionRetained=true;changed=true
   continue
  }
  if((failure.reason.startsWith('组员尚未确认回满心情')||failure.reason.startsWith('需要回满的主班心情尚未满足要求'))&&prepareMowerCorrectionRecovery(data,task,tasks)){
   clearMowerExecutionFailure(task,data._isPrivateRoster());task.coordinationDependencyWait=false;task.executionRetained=false;changed=true
   continue
  }
  const cached=failureCache.get(failure)
  if(cached&&isFailureCacheValid(state,data,task,failure,cached))continue
  reconcileMowerRetainedRecovery(data,task)
  // A prediction replacing a measurement does not constitute new evidence.
  const obs=failure.snapshot.observations,opMap=data.operators
  for(const name in obs)if(opMap[name]?.moodIsPrediction)obs[name]![2]=null
  // A changed entry alone proves inequality, whether it is still watched
  // or would disappear from the rebuilt snapshot. Replaced operators and
  // uncached failures take the full comparison path.
  let observedChange=false
  if(cached&&cached.snapshotRef===failure.snapshot&&cached.opsRef===data.operatorList()){
   for(let j=0;j<cached.watchedOps.length;j++){
    const op=cached.watchedOps[j]!,name=cached.watchedNames[j]!,before=obs[name]
    if(!before||op.name!==name||opMap[name]!==op)continue
    const stamp=op.moodIsPrediction?null:op.timeStampMicros??null
    if(op.currentRoom!==before[0]||op.currentIndex!==before[1]||stamp!==before[2]){
     observedChange=true
     break
    }
   }
  }
  if(!observedChange){
   const {snap,cache}=buildSnapshotAndCache(state,data,task,failure.rooms)
   if(snapshotsEqual(snap,failure.snapshot)){
    cache.snapshotRef=failure.snapshot
    failureCache.set(failure,cache)
    continue
   }
  }
  refreshMowerDerivedCorrection(data,task,tasks)
  clearMowerExecutionFailure(task,data._isPrivateRoster());task.coordinationDependencyWait=false;task.executionRetained=true;changed=true
 }
 return changed
}
