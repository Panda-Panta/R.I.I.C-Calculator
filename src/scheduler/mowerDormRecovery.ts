// Port of dorm_recovery.py and default ensure_dorm_recovery_order, Mower alpha.
// Source: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
import {MowerArrangementError} from './mowerArrangementError'
import {mowerDormCandidateMood} from './mowerAlphaCandidates'
import {hasRestingMood,restingMood,type MowerOperatorState,type MowerRecoveryManager} from './mowerOperatorState'
import type {MowerSchedulingData} from './mowerSchedulingData'
import {MOWER_TASK_TYPES as T,type MowerTask,type MowerTaskQueue} from './mowerTaskQueue'
export function mowerRecoveryManagers(data:MowerSchedulingData,room:string,names:string[]):MowerRecoveryManager[]{
 if(names.length!==data.plan[room]?.length)return []
 const index=names.findIndex(name=>data.operators[name]?.singleRecoveryManager)
 if(index<0)return []
 const manager=data.operators[names[index]!]!
 return [[manager.name,index,manager.dormPositionVersion]]
}
export function mowerRecoveryTarget(data:MowerSchedulingData,room:string,names:string[]):MowerOperatorState|undefined {
 if(!room.startsWith('dorm')||names.length!==data.plan[room]?.length)return undefined
 const managerNames=new Set(mowerRecoveryManagers(data,room,names).map(([name])=>name))
 const index=names.findIndex((name,i)=>{
  if(managerNames.has(name))return false
  if(data.dynamicDormPosition(room,i,name))return true
  const bed=data.alpha?data.groupDorms.find(candidate=>candidate.position[0]===room&&candidate.position[1]===i):undefined
  return !!bed&&data.recoveryDorm(bed,name)
 })
 const target=data.operators[names[index]??'']
 return target&&!target.singleRecoveryManager&&target.mood<24&&!target.room.startsWith('dorm')?target:undefined
}
const sameManagers=(a:MowerRecoveryManager[],b:MowerRecoveryManager[])=>a.length===b.length&&a.every((x,i)=>x.every((v,j)=>v===b[i]![j]))
function active(op:MowerOperatorState,room:string,index:number){return op.dormRecoveryRoom===room&&op.dormRecoveryIndex===index&&op.currentRoom===room&&op.currentIndex===index}
function tier(data:MowerSchedulingData,name:string):number {
 const op=data.operators[name]!
 if(data.freeBlacklist.includes(name)||op.workaholic)return 7
 if(data.restingPriorityNames.includes(name))return 0
 if(op.room==='train'&&op.index===0||op.currentRoom==='train'&&op.currentIndex===0)return 5
 if(op.isHigh())return op.restingPriority==='high'?1:op.restingPriority==='low'?2:4
 if(op.restingFromTrain)return 5
 return data.operatorList().some(owner=>owner.nativeName!=='菲亚梅塔'&&(owner.replacement.includes(name)||data.alpha&&owner.groupBindings.some(binding=>binding.replacement.includes(name))))?5:6
}
/** Known full padding only; unregistered UI candidates cannot confirm a 24-mood cache. */
function fullPadding(data:MowerSchedulingData,excluded:Set<string>,room:string):string[] {
 const residents=new Set(data.currentRoom(room,true)),support=data.currentOperator('train',0)?.name
 return data.operatorList().filter(op=>{
  if(excluded.has(op.name)||data.busyRestingNames.has(op.name)||op.name===support||op.isHigh()||data.alpha&&op.singleRecoveryManager||op.currentRoom&&!(residents.has(op.name)&&op.isResting())||data.restMoodComplete(op.name)||tier(data,op.name)===7)return false
  const checked=data.policy.experimentalDormLogic&&!op.currentRoom&&op.idleRestCheck!==undefined&&op.idleRestCheck[0]>=op.upperLimit&&op.idleRestCheck[1]===op.mood&&op.idleRestCheck[2]===op.timeStampMicros
  if(!checked&&restingMood(op,data.nowMicros)<op.upperLimit)return false
  return !op.restMoodLimit&&hasRestingMood(op,data.nowMicros)&&restingMood(op,data.nowMicros)>=24
 }).sort((a,b)=>restingMood(a,data.nowMicros)-restingMood(b,data.nowMicros)||tier(data,a.name)-tier(data,b.name)).map(op=>op.name)
}
export function mowerRecoveryOrderPlan(data:MowerSchedulingData,room:string,names:string[],reserved:string[]=[]):string[]|undefined {
 const target=mowerRecoveryTarget(data,room,names);if(!target)return undefined
 const managers=mowerRecoveryManagers(data,room,names);if(!managers.length)return undefined
 const targetIndex=names.indexOf(target.name)
 if(active(target,room,targetIndex)&&sameManagers(target.dormRecoveryFixed,managers)&&managers.every(([name,i])=>data.operators[name]!.currentRoom===room&&data.operators[name]!.currentIndex===i))return undefined
 const managerNames=new Set(managers.map(([name])=>name)),retained:string[]=[]
 for(const [index,name] of names.entries()){
  const op=data.operators[name]
  if(name===target.name||managerNames.has(name)||op?.nativeName==='菲亚梅塔'||data.alpha&&index<targetIndex&&op?.singleRecoveryManager){retained.push(name);continue}
  if(data.alpha&&index<targetIndex){retained.push((mowerDormCandidateMood(data,name)??-1)>=24?name:'');continue}
  if(data.dynamicDormPosition(room,index,name)){retained.push('');continue}
  if(data.dormReplacementForSlot(name,room,index)&&(!op||op.timeStampMicros===undefined||op.mood<24)){retained.push('');continue}
  if(['','Free','Current'].includes(name))return undefined
  retained.push(name)
 }
 while(retained.length&&!retained[retained.length-1])retained.pop()
 if(retained.includes('')){
  const padding=fullPadding(data,new Set([...names,...reserved]),room)
  for(const [index,name] of retained.entries())if(!name){const next=padding.shift();if(!next)return undefined;retained[index]=next}
 }
 return retained
}
export function ensureMowerDormRecovery(data:MowerSchedulingData,queue:MowerTaskQueue,task:MowerTask,room:string,names:string[],hooks:{arrangeTemporary:(names:string[])=>void}):boolean {
 if(!room.startsWith('dorm')||task.type===T.FIAMMETTA)return false
 const pending=task.dormRecoveryRestore,reserved=queue.tasks.flatMap(t=>Object.entries(t.plan).flatMap(([r,n])=>t!==task||r!==room?n:[]))
 const retained=mowerRecoveryOrderPlan(data,room,names,reserved)
 if(!retained)return pending.includes(room)
 const target=mowerRecoveryTarget(data,room,names)!,index=names.indexOf(target.name)
 if(queue.tasks.some(t=>{const upcoming=t.plan[room];return t!==task&&t.timeMicros>=task.timeMicros&&t.timeMicros<=task.timeMicros+1_000_000&&upcoming&&upcoming.length>index&&!['Current','Free','',target.name].includes(upcoming[index]!)}))return pending.includes(room)
 if(!pending.includes(room))pending.push(room)
 let expected=[...retained,...Array(names.length-retained.length).fill('')]
 let current=data.currentRoom(room,true)!
 if(!expected.every((name,index)=>name===current[index])){
  hooks.arrangeTemporary(retained);current=data.currentRoom(room,true)!
  expected=[...retained,...Array(names.length-retained.length).fill('')]
  if(!expected.every((name,index)=>name===current[index]))throw new MowerArrangementError('Mower dorm recovery ordering observation failed '+JSON.stringify({room,expected,current}))
 }
 if(!names.every((name,index)=>name===current[index])){
  const bed=data.getDormByName(target.name)?.[1]
  if(bed?.name===target.name)bed.timeMicros=undefined
 }
 const padding=data.alpha?retained.slice(0,index).filter(name=>data.operators[name]?.nativeName!=='菲亚梅塔'&&!data.operators[name]?.singleRecoveryManager):retained.filter(name=>!names.includes(name))
 if(padding.some(name=>data.alpha?(mowerDormCandidateMood(data,name)??-1)<24:data.operators[name]!.mood<24)){target.clearDormRecovery();data.recoveryOrderVersion++;return true}
 if(target.mood<24){target.dormRecoveryRoom=room;target.dormRecoveryIndex=index;target.dormRecoveryFixed=mowerRecoveryManagers(data,room,names)}
 else target.clearDormRecovery()
 data.recoveryOrderVersion++
 return true
}
const EMPTY_RECOVERY_TARGETS=new Map<string,Map<string,string>>()
interface RecoveryMarkedCache {
 version:number
 opList:readonly MowerOperatorState[]
 marked:MowerOperatorState[]
}
const recoveryMarkedCache=new WeakMap<MowerSchedulingData,RecoveryMarkedCache>()
function markedRecoveryOperators(data:MowerSchedulingData):readonly MowerOperatorState[] {
 const ops=data.operatorList()
 const cached=recoveryMarkedCache.get(data)
 if(cached&&cached.version===data.recoveryOrderVersion&&cached.opList===ops)return cached.marked
 const marked:MowerOperatorState[]=[]
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(op.dormRecoveryRoom&&op.dormRecoveryFixed.length)marked.push(op)
 }
 recoveryMarkedCache.set(data,{version:data.recoveryOrderVersion,opList:ops,marked})
 return marked
}
/** Confirmed entry order for the physical recovery adapter; invalid markers fall back to explicit game modeling. */
export function mowerConfirmedRecoveryTarget(data:MowerSchedulingData,room:string,provider:string):string|undefined {
 const marked=markedRecoveryOperators(data)
 if(!marked.length)return undefined
 const opMap=data.operators
 for(let i=0;i<marked.length;i++){
  const op=marked[i]!
  if(op.singleRecoveryManager||!active(op,room,op.dormRecoveryIndex))continue
  const fixed=op.dormRecoveryFixed
  let hasProvider=false
  for(let j=0;j<fixed.length;j++){if(fixed[j]![0]===provider){hasProvider=true;break}}
  if(!hasProvider)continue
  let allValid=true
  for(let j=0;j<fixed.length;j++){
   const [name,index,version]=fixed[j]!
   const manager=opMap[name]
   if(!manager||manager.currentRoom!==room||manager.currentIndex!==index||manager.dormPositionVersion!==version){allValid=false;break}
  }
  if(allValid)return op.name
 }
 return undefined
}
/** Resolve every confirmed provider in one pass for a shared rate evaluation. */
export function mowerConfirmedRecoveryTargets(data:MowerSchedulingData):Map<string,Map<string,string>> {
 const marked=markedRecoveryOperators(data)
 if(!marked.length)return EMPTY_RECOVERY_TARGETS
 const opMap=data.operators
 let rooms:Map<string,Map<string,string>>|undefined
 for(let i=0;i<marked.length;i++){
  const op=marked[i]!
  const room=op.dormRecoveryRoom,index=op.dormRecoveryIndex
  if(op.singleRecoveryManager||!room||!active(op,room,index))continue
  const fixed=op.dormRecoveryFixed
  if(!fixed.length)continue
  let allValid=true
  for(let j=0;j<fixed.length;j++){
   const [name,position,version]=fixed[j]!
   const manager=opMap[name]
   if(!manager||manager.currentRoom!==room||manager.currentIndex!==position||manager.dormPositionVersion!==version){allValid=false;break}
  }
  if(!allValid)continue
  rooms??=new Map()
  let targets=rooms.get(room)
  if(!targets){targets=new Map();rooms.set(room,targets)}
  for(let j=0;j<fixed.length;j++){
   const provider=fixed[j]![0]
   if(!targets.has(provider))targets.set(provider,op.name)
  }
 }
 return rooms??EMPTY_RECOVERY_TARGETS
}
