// Ordinary replacement checks from ArkMowers/arknights-mower alpha ae9fc322 (MIT).
// Device reads are supplied by the caller; elapsed time and predictions are not new observations.
import {isTradeRunOrderOperator} from '../domain/shiftRunPolicy'
import {mowerDormTaskReservations} from './mowerAlphaCandidates'
import {alphaPosition} from './mowerAlphaDorm'
import {mowerRecoveryMoodComplete} from './mowerGroupRecovery'
import {MowerOperatorState} from './mowerOperatorState'
import {mowerReplacementReservations} from './mowerReplacementCoordination'
import type {MowerSchedulingData} from './mowerSchedulingData'
import {mowerRestingBindingGroups,mowerSharedReplacements,mowerSameGroupPrimaryReplacement} from './mowerSharedGroups'
import {MowerTask,MOWER_TASK_TYPES as T,fromMowerMicros,toMowerMicros,roundMowerMicros,type MowerTaskQueue} from './mowerTaskQueue'

export interface MowerReplacementCheckTarget {room:string;index:number;owner:string;cover:string}
type Observation=[room:string,index:number,mood:number|null,timeMicros:number|null,rate:number|null]
export interface MowerReplacementCheckSnapshot {
 target:MowerReplacementCheckTarget
 environment:string
 observations:Record<string,Observation>
 reservations:[names:string[],slots:string[]]
 roomObservations:Record<string,unknown>
 revision:number
}
export interface MowerReplacementCheckState {
 target:MowerReplacementCheckTarget
 revision:number
 /** New checks have no prior working deadline; omitted values preserve old task deadlines. */
 deadlineMicros?:number|null
 /** Environmental changes require a newer real sample before cache reuse. */
 readAfterMicros?:number
 source?:MowerReplacementCheckSnapshot
 failure?:{reason:string;dependency:boolean;snapshot:MowerReplacementCheckSnapshot}
}
export interface MowerReplacementCheckObservation {agent?:string;mood?:number;observed?:boolean;endMicros?:number}
export interface MowerReplacementCheckOptions {
 currentTask?:MowerTask
 initialMoodReadPending?:boolean
 emergencyFrozen?:boolean
 protectedNames?:ReadonlySet<string>
 productByRoom?:Readonly<Record<string,unknown>>
 roomObservations?:Readonly<Record<string,unknown>>
 refreshDrainedNames?:readonly string[]
 /** When cache reuse is unsafe, force a real target read. A void result uses its updated observation. */
 readRoom?:(room:string,index:number)=>MowerReplacementCheckObservation|void
 /** Ideal simulation may supply the actual working rate for the next deadline. */
 effectiveDepletionRate?:(name:string)=>number|undefined
}
const finiteMood=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=24
const equal=(left:unknown,right:unknown)=>JSON.stringify(left)===JSON.stringify(right)
const key=(target:MowerReplacementCheckTarget)=>target.room+'\0'+target.index+'\0'+target.owner+'\0'+target.cover
const trade=(data:MowerSchedulingData,name:string)=>isTradeRunOrderOperator(data.operators[name]?.nativeName??name)
function obsEqual(a:Observation|undefined,b:Observation|undefined):boolean {
 if(a===b)return true
 if(!a||!b)return false
 return a[0]===b[0]&&a[1]===b[1]&&a[2]===b[2]&&a[3]===b[3]&&a[4]===b[4]
}
function stringArraysEqual(a:readonly string[],b:readonly string[]):boolean {
 if(a.length!==b.length)return false
 for(let i=0;i<a.length;i++)if(a[i]!==b[i])return false
 return true
}
function snapshotsEqual(a:MowerReplacementCheckSnapshot,b:MowerReplacementCheckSnapshot):boolean {
 if(a===b)return true
 if(a.revision!==b.revision||a.environment!==b.environment)return false
 const ta=a.target,tb=b.target
 if(ta.room!==tb.room||ta.index!==tb.index||ta.owner!==tb.owner||ta.cover!==tb.cover)return false
 if(!stringArraysEqual(a.reservations[0],b.reservations[0])||!stringArraysEqual(a.reservations[1],b.reservations[1]))return false
 const oa=a.observations,ob=b.observations
 let ka=0,kb=0
 for(const k in oa){
  ka++
  if(!obsEqual(oa[k],ob[k]))return false
 }
 for(const _ in ob)kb++
 if(ka!==kb)return false
 const ra=a.roomObservations,rb=b.roomObservations
 let rka=0,rkb=0
 for(const k in ra){
  rka++
  const va=ra[k],vb=rb[k]
  if(!(k in rb))return false
  if(va!==vb&&!equal(va,vb))return false
 }
 for(const _ in rb)rkb++
 return rka===rkb
}
const lastSyncHadTargetsMap=new WeakMap<MowerSchedulingData,boolean>()
export function mowerReplacementCheckLastSyncHadTargets(data:MowerSchedulingData):boolean {
 return lastSyncHadTargetsMap.get(data)??true
}
function ordinaryReplacements(data:MowerSchedulingData,owner:MowerOperatorState):string[]{
 const candidates=owner.multiGroup?mowerSharedReplacements(owner,mowerRestingBindingGroups(data,owner)):owner.replacement
 const out:string[]=[]
 for(let i=0;i<candidates.length;i++){
  const name=candidates[i]!
  if(name!=='Free'&&!trade(data,name))out.push(name)
 }
 return out
}
function hasMultipleOrdinaryReplacementsWith(data:MowerSchedulingData,owner:MowerOperatorState,coverName:string):boolean {
 const raw=owner.multiGroup?mowerSharedReplacements(owner,mowerRestingBindingGroups(data,owner)):owner.replacement
 let foundCover=false,first='',distinct=0
 for(let i=0;i<raw.length;i++){
  const name=raw[i]!
  if(name==='Free'||trade(data,name))continue
  if(name===coverName)foundCover=true
  if(distinct===0){first=name;distinct=1}
  else if(distinct===1&&name!==first)distinct=2
  if(foundCover&&distinct>=2)return true
 }
 return false
}
function applies(data:MowerSchedulingData,target:MowerReplacementCheckTarget):boolean {
 const owner=data.operators[target.owner],cover=data.operators[target.cover]
 if((target.room.charCodeAt(0)===100&&target.room.startsWith('dorm'))||target.room==='train'||target.index<0||data.plan[target.room]?.[target.index]!==target.owner||!owner?.isHigh()||!cover||cover.isHigh()||cover.workaholic||cover.currentRoom!==target.room||cover.currentIndex!==target.index)return false
 return hasMultipleOrdinaryReplacementsWith(data,owner,target.cover)
}
function reservations(data:MowerSchedulingData,queue:MowerTaskQueue,task:MowerTask,options:MowerReplacementCheckOptions){
 const qTasks=queue.tasks
 const tasks:MowerTask[]=[]
 let hasCurrent=false
 for(let i=0;i<qTasks.length;i++){
  const other=qTasks[i]!
  if(other!==task){
   tasks.push(other)
   if(other===options.currentTask)hasCurrent=true
  }
 }
 if(options.currentTask&&options.currentTask!==task&&!hasCurrent)tasks.push(options.currentTask)
 const target=task.replacementCheck!.target
 const dorm=mowerDormTaskReservations(data,tasks)
 const retained=mowerReplacementReservations(data,tasks,[],{ownForcedSlot:alphaPosition(target.room,target.index)})
 for(const name of retained.reservedNames)dorm.names.add(name)
 for(const position of retained.reservedSlots)dorm.slots.add(position)
 // Failed concrete tasks retain their intended work positions as well as dorm admissions.
 for(let i=0;i<tasks.length;i++){
  const pending=tasks[i]!
  if(!pending.retainsExecution)continue
  const plan=pending.plan
  for(const room in plan){
   const row=plan[room]!
   for(let index=0;index<row.length;index++)if(row[index]!=='Current')dorm.slots.add(alphaPosition(room,index))
  }
 }
 if(options.protectedNames)for(const name of options.protectedNames)dorm.names.add(name)
 return dorm
}
export function mowerReplacementCheckSnapshot(data:MowerSchedulingData,queue:MowerTaskQueue,task:MowerTask,options:MowerReplacementCheckOptions={}):MowerReplacementCheckSnapshot {
 const check=task.replacementCheck!,target=check.target,opMap=data.operators,owner=opMap[target.owner]
 const candidates=owner?ordinaryReplacements(data,owner):[]
 const nameSet=new Set<string>(candidates)
 nameSet.add(target.owner)
 nameSet.add(target.cover)
 const sortedNames=Array.from(nameSet)
 if(sortedNames.length>1)sortedNames.sort()
 const roomSet=new Set<string>([target.room])
 const posSet=new Set<string>([alphaPosition(target.room,target.index)])
 const observations:Record<string,Observation>={}
 const limits:[string,number,number,boolean,boolean,boolean][]=[]
 const prevObs=check.source?.observations
 for(let i=0;i<sortedNames.length;i++){
  const name=sortedNames[i]!
  const op=opMap[name];if(!op)continue
  const cr=op.currentRoom,ci=op.currentIndex
  if(cr)roomSet.add(cr)
  posSet.add(alphaPosition(cr,ci))
  const previous=prevObs?.[name]
  const sample:Observation=op.moodIsPrediction||op.timeStampMicros===undefined||!finiteMood(op.mood)
   ?[cr,ci,previous?.[2]??null,previous?.[3]??null,previous?.[4]??null]
   :[cr,ci,op.mood,op.timeStampMicros,Number.isFinite(op.depletionRate)?op.depletionRate:null]
  observations[name]=sample
  limits.push([name,op.lowerLimit,op.upperLimit,op.restInFull,op.workaholic,data.excludedCandidates.has(name)])
 }
 const ops=data.operatorList()
 const occupants:[number,string][]=[]
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(op.currentRoom===target.room)occupants.push([op.currentIndex,op.name])
 }
 if(occupants.length>1)occupants.sort((a,b)=>a[0]-b[0]||a[1].localeCompare(b[1]))
 const refreshDrained:[string,string,number][]=[]
 const rdNames=options.refreshDrainedNames
 if(rdNames&&rdNames.length){
  for(let i=0;i<rdNames.length;i++){
   const name=rdNames[i]!,op=opMap[name]
   if(op)refreshDrained.push([name,op.currentRoom,op.currentIndex])
  }
  if(refreshDrained.length>1)refreshDrained.sort()
 }
 const reserved=reservations(data,queue,task,options)
 const resNames:string[]=[]
 for(let i=0;i<sortedNames.length;i++){
  const name=sortedNames[i]!
  if(reserved.names.has(name))resNames.push(name)
 }
 const resSlots:string[]=[]
 for(const position of posSet)if(reserved.slots.has(position))resSlots.push(position)
 if(resSlots.length>1)resSlots.sort()
 const sortedRooms=Array.from(roomSet)
 if(sortedRooms.length>1)sortedRooms.sort()
 const roomObservations:Record<string,unknown>={}
 const optRoomObs=options.roomObservations
 for(let i=0;i<sortedRooms.length;i++){
  const room=sortedRooms[i]!
  const val=optRoomObs?.[room]??null
  roomObservations[room]=val!==null&&typeof val==='object'?structuredClone(val):val
 }
 return {
  target:{room:target.room,index:target.index,owner:target.owner,cover:target.cover},
  environment:JSON.stringify({
   slots:data.plan[target.room],
   candidates,
   limits,
   occupants,
   product:options.productByRoom?.[target.room]??null,
   refreshDrained,
  }),
  observations,
  reservations:[resNames,resSlots],
  roomObservations,
  revision:check.revision,
 }
}
/** Preserve original task identity/deadline until relevant measured facts change. */
export function syncMowerReplacementChecks(data:MowerSchedulingData,queue:MowerTaskQueue,options:MowerReplacementCheckOptions={}):void {
 if(!data.alpha||options.initialMoodReadPending)return
 // Discovery does not move operators. Match currentOperator's first actor at a
 // coordinate, rather than currentRoom's deliberately last-write room view.
 let targets:Map<string,MowerReplacementCheckTarget>|undefined
 if(!options.emergencyFrozen){
  const plan=data.plan,ops=data.operators
  for(const room in plan){
   if((room.charCodeAt(0)===100&&room.startsWith('dorm'))||room==='train')continue
   const row=plan[room]!
   for(let index=0;index<row.length;index++){
    const coverOp=data.currentOperator(room,index)
    if(!coverOp||coverOp.isHigh()||coverOp.workaholic)continue
    const ownerName=row[index]!
    const ownerOp=ops[ownerName]
    if(!ownerOp||!ownerOp.isHigh())continue
    if(hasMultipleOrdinaryReplacementsWith(data,ownerOp,coverOp.name)){
     const target:MowerReplacementCheckTarget={room,index,owner:ownerName,cover:coverOp.name}
     ;(targets??=new Map()).set(key(target),target)
    }
   }
  }
 }
 const hadTargets=targets!==undefined&&targets.size>0
 lastSyncHadTargetsMap.set(data,hadTargets)
 const tasks=queue.tasks
 let hasExistingChecks=false
 for(let i=0;i<tasks.length;i++){if(tasks[i]!.replacementCheck){hasExistingChecks=true;break}}
 if(!hadTargets&&!hasExistingChecks)return
 const concrete=new Set<string>()
 const nowMicros=data.nowMicros,currentTask=options.currentTask
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  if(task.replacementCheck||task!==currentTask&&task.timeMicros>nowMicros)continue
  const taskPlan=task.plan
  for(const room in taskPlan){
   const row=taskPlan[room]!
   for(let index=0;index<row.length;index++){
    const name=row[index]!
    if(name!=='Current'&&name!==data.currentOperator(room,index)?.name)concrete.add(alphaPosition(room,index))
   }
  }
 }
 const existing=new Set<string>()
 let remove:Set<MowerTask>|undefined
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  const check=task.replacementCheck;if(!check)continue
  const id=key(check.target)
  if(!targets?.has(id)||existing.has(id)||concrete.has(alphaPosition(check.target.room,check.target.index))&&!task.retainsExecution){(remove??=new Set()).add(task);continue}
  existing.add(id)
  const previous=check.source,snapshot=mowerReplacementCheckSnapshot(data,queue,task,options),cover=data.operators[check.target.cover]!
  if(previous&&(previous.environment!==snapshot.environment||previous.revision!==snapshot.revision&&check.readAfterMicros===undefined))check.readAfterMicros=data.nowMicros
  const observation=snapshot.observations[cover.name]!,prior=previous?.observations[cover.name]
  const rateChanged=observation[4]!==null&&observation[4]>0&&observation[4]!==prior?.[4]
  if(previous&&!task.retainsExecution&&(previous.environment!==snapshot.environment||!obsEqual(prior,observation)&&!cover.moodIsPrediction&&cover.timeStampMicros!==undefined&&finiteMood(cover.mood)&&(cover.mood<=cover.lowerLimit||rateChanged)||previous.revision!==snapshot.revision))task.timeMicros=Math.min(task.timeMicros,data.nowMicros)
  check.source=snapshot
  if(check.failure&&!snapshotsEqual(check.failure.snapshot,snapshot)){
   delete check.failure;delete task.executionFailure;task.executionRetained=true
  }
 }
 if(remove)queue.tasks=tasks.filter(task=>!remove!.has(task))
 if(targets)for(const [id,target] of targets){
  if(existing.has(id)||concrete.has(alphaPosition(target.room,target.index)))continue
  const task=new MowerTask({time:fromMowerMicros(data.nowMicros),metadata:`替班心情检查：${data.operators[target.cover]!.nativeName}`})
  task.replacementCheck={target,revision:0,deadlineMicros:null}
  task.replacementCheck.source=mowerReplacementCheckSnapshot(data,queue,task,options)
  queue.tasks.push(task)
 }
}
export function invalidateMowerReplacementChecks(data:MowerSchedulingData,queue:MowerTaskQueue):void {
 for(const task of queue.tasks)if(task.replacementCheck){task.replacementCheck.readAfterMicros=data.nowMicros;task.replacementCheck.revision++;if(!task.retainsExecution)task.timeMicros=Math.min(task.timeMicros,data.nowMicros)}
}
export function cloneMowerReplacementCheck(task:MowerTask):MowerReplacementCheckState|undefined {
 return task.replacementCheck?structuredClone(task.replacementCheck):undefined
}
function retain(data:MowerSchedulingData,queue:MowerTaskQueue,task:MowerTask,reason:string,options:MowerReplacementCheckOptions,dependency=false):false {
 const check=task.replacementCheck!,snapshot=mowerReplacementCheckSnapshot(data,queue,task,options)
 check.source=snapshot;check.failure={reason,dependency,snapshot:structuredClone(snapshot)}
 task.executionFailure={reason,rooms:[check.target.room],snapshot:{intent:JSON.stringify(snapshot),observations:{}}}
 return false
}
function readValues(snapshot:MowerReplacementCheckSnapshot,room:string):MowerReplacementCheckSnapshot {
 const values=structuredClone(snapshot)
 for(const observation of Object.values(values.observations))if(observation[0]===room)observation[3]=null
 delete values.roomObservations[room]
 return values
}
// Native replacement_check._cached_work_mood, alpha 94a49b4 (MIT).
function cachedWorkMood(cover:MowerOperatorState,task:MowerTask,nowMicros:number):number|undefined {
 const sampledAt=cover.timeStampMicros,check=task.replacementCheck!
 const deadline=check.deadlineMicros===undefined?task.timeMicros:check.deadlineMicros
 if(sampledAt===undefined||!(sampledAt<=nowMicros)||cover.moodIsPrediction||!finiteMood(cover.mood)||cover.needToRefresh(nowMicros,2,cover.currentRoom)
  ||check.readAfterMicros!==undefined&&sampledAt<=check.readAfterMicros||deadline!==null&&sampledAt<deadline&&deadline<=nowMicros)return undefined
 const rate=cover.depletionRate,mood=cover.mood-(Number.isFinite(rate)&&rate>0?rate*fromMowerMicros(nowMicros-sampledAt):0)
 return mood>cover.lowerLimit?mood:undefined
}
/** Safe recent evidence may set a deadline; correction at its lower limit still requires a real read. */
export function runMowerReplacementCheck(data:MowerSchedulingData,queue:MowerTaskQueue,task:MowerTask,options:MowerReplacementCheckOptions={}):boolean {
 const check=task.replacementCheck;if(!check||!applies(data,check.target))return true
 const {target}=check,room=target.room
 const cached=cachedWorkMood(data.operators[target.cover]!,task,data.nowMicros)
 let observed:MowerReplacementCheckObservation|void=cached===undefined?undefined:{agent:target.cover,mood:cached}
 if(cached===undefined){
  const peers=queue.tasks.flatMap(peer=>peer!==task&&peer.replacementCheck?.failure?[{peer,failure:peer.replacementCheck.failure,before:mowerReplacementCheckSnapshot(data,queue,peer,options)}]:[])
  const preservePeers=()=>{
   for(const {peer,failure,before} of peers){
    if(peer.replacementCheck?.failure!==failure||!snapshotsEqual(failure.snapshot,before))continue
    const after=mowerReplacementCheckSnapshot(data,queue,peer,options)
    if(snapshotsEqual(readValues(before,room),readValues(after,room))){failure.snapshot=after;if(peer.executionFailure)peer.executionFailure.snapshot.intent=JSON.stringify(after)}
   }
  }
  try{observed=options.readRoom?.(room,target.index)}catch(error){
   preservePeers()
   return retain(data,queue,task,`替班心情检查未取得有效读数：${error instanceof Error?error.message:String(error)}`,options)
  }
  preservePeers()
  const actual=data.currentOperator(room,target.index)
  if(!observed)observed=actual?{agent:actual.name,mood:actual.mood,observed:!actual.moodIsPrediction&&actual.timeStampMicros===data.nowMicros}:{observed:false}
 }
 if(!observed||observed.observed===false||!finiteMood(observed.mood))return retain(data,queue,task,'替班心情检查未取得有效读数',options)
 if(observed.agent!==target.cover)return typeof observed.agent==='string'?true:retain(data,queue,task,'替班心情检查未确认原岗位驻员',options)
 if(!applies(data,target))return true
 delete check.readAfterMicros
 const cover=data.operators[target.cover]!,mood=observed.mood
 if(mood>cover.lowerLimit){
  const supplied=options.effectiveDepletionRate?.(cover.name),rate=supplied??cover.depletionRate,end=observed.endMicros
  let deadline:number
  if(Number.isFinite(rate)&&rate>0)deadline=data.nowMicros+toMowerMicros((mood-cover.lowerLimit)/rate)
  else if(room!=='recycle'&&end!==undefined&&Number.isSafeInteger(end)&&end>data.nowMicros)deadline=data.nowMicros+roundMowerMicros((end-data.nowMicros)*(mood-cover.lowerLimit)/mood)
  else return retain(data,queue,task,'替班心情仍高于下限，等待有效心情消耗观测',options,true)
  if(task.retainsExecution){
   const successor=new MowerTask({time:fromMowerMicros(deadline),metadata:task.metadata})
   successor.replacementCheck={target:structuredClone(target),revision:check.revision,deadlineMicros:deadline}
   successor.replacementCheck.source=mowerReplacementCheckSnapshot(data,queue,successor,options)
   queue.tasks.push(successor);return true
  }
  task.timeMicros=deadline;check.deadlineMicros=deadline;check.source=mowerReplacementCheckSnapshot(data,queue,task,options);return false
 }
 const reserved=reservations(data,queue,task,options)
 if(reserved.names.has(target.cover)||reserved.slots.has(alphaPosition(room,target.index)))return retain(data,queue,task,'替班岗位仍由其他任务预约',options)
 const owner=data.operators[target.owner]!,candidates=ordinaryReplacements(data,owner)
 const current=data.currentRoom(room,true)
 if(!current||target.index>=current.length)return retain(data,queue,task,'替班心情检查未确认房间驻员',options)
 current.forEach((name,index)=>{if(index!==target.index&&!['','Current','Free'].includes(name))reserved.names.add(name)})
 const ranked=data.replacementCandidates(new MowerOperatorState({...owner,replacement:candidates}))
 const replacement=ranked.find(name=>{
  const candidate=data.operators[name]
  return !!candidate&&name!==target.cover&&!reserved.names.has(name)&&!trade(data,name)&&!data.excludedCandidates.has(name)
   &&(!candidate.isHigh()||mowerSameGroupPrimaryReplacement(data,owner,name))&&(!candidate.currentRoom||candidate.isResting())
   &&candidate.timeStampMicros!==undefined&&finiteMood(candidate.mood)
   &&(!candidate.restInFull||!candidate.isResting()||mowerRecoveryMoodComplete(data,candidate))
   &&!data.dormReplacementForSlot(name,candidate.currentRoom,candidate.currentIndex)&&!data.busyRestingNames.has(name)&&!data.replacementExhausted(name,owner)
 })
 if(!replacement)return retain(data,queue,task,'替班达到个人心情下限，尚无可用候补',options)
 const row=Array<string>(data.plan[room]!.length).fill('Current');row[target.index]=replacement
 queue.tasks.push(new MowerTask({time:fromMowerMicros(data.nowMicros),type:T.SELF_CORRECTION,plan:{[room]:row}}))
 return true
}
