// Port of dorm_recovery.py and default ensure_dorm_recovery_order, Mower alpha.
// Source: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
import {MowerArrangementError} from './mowerArrangementError'
import {mowerDormCandidateMood} from './mowerAlphaCandidates'
import {hasRestingMood,restingMood,type MowerOperatorState,type MowerRecoveryManager} from './mowerOperatorState'
import type {MowerSchedulingData,MowerDormState} from './mowerSchedulingData'
import {MOWER_TASK_TYPES as T,type MowerTask,type MowerTaskQueue} from './mowerTaskQueue'
export function mowerRecoveryManagers(data:MowerSchedulingData,room:string,names:string[]):MowerRecoveryManager[]{
 if(names.length!==data.plan[room]?.length)return []
 const ops=data.operators
 for(let i=0;i<names.length;i++){
  const manager=ops[names[i]!]
  if(manager?.singleRecoveryManager)return [[manager.name,i,manager.dormPositionVersion]]
 }
 return []
}
export function mowerRecoveryTarget(data:MowerSchedulingData,room:string,names:string[]):MowerOperatorState|undefined {
 if(!room.startsWith('dorm')||names.length!==data.plan[room]?.length)return undefined
 const ops=data.operators
 let managerName:string|undefined
 for(let i=0;i<names.length;i++){
  const op=ops[names[i]!]
  if(op?.singleRecoveryManager){managerName=op.name;break}
 }
 const isAlpha=data.alpha,groupDorms=data.groupDorms,hasGroupDorms=isAlpha&&groupDorms.length>0
 let targetIndex=-1
 for(let i=0;i<names.length;i++){
  const name=names[i]!
  if(name===managerName)continue
  if(data.dynamicDormPosition(room,i,name)){targetIndex=i;break}
  if(hasGroupDorms){
   let bed:MowerDormState|undefined
   for(let j=0;j<groupDorms.length;j++){
    const c=groupDorms[j]!
    if(c.position[0]===room&&c.position[1]===i){bed=c;break}
   }
   if(bed&&data.recoveryDorm(bed,name)){targetIndex=i;break}
  }
 }
 if(targetIndex<0)return undefined
 const target=ops[names[targetIndex]!]
 return target&&!target.singleRecoveryManager&&target.mood<24&&!target.room.startsWith('dorm')?target:undefined
}
function active(op:MowerOperatorState,room:string,index:number){return op.dormRecoveryRoom===room&&op.dormRecoveryIndex===index&&op.currentRoom===room&&op.currentIndex===index}
function tierWithRefs(data:MowerSchedulingData,op:MowerOperatorState,nonAlphaRefs?:Set<string>):number {
 const name=op.name
 if(data.isFreeBlacklisted(name)||op.workaholic)return 7
 if(data.isRestingPriority(name))return 0
 if(op.room==='train'&&op.index===0||op.currentRoom==='train'&&op.currentIndex===0)return 5
 if(op.isHigh())return op.restingPriority==='high'?1:op.restingPriority==='low'?2:4
 if(op.restingFromTrain)return 5
 if(data.alpha)return data.hasReferencedReplacement(name)?5:6
 return nonAlphaRefs!.has(name)?5:6
}
/** Known full padding only; unregistered UI candidates cannot confirm a 24-mood cache. */
function fullPadding(data:MowerSchedulingData,excluded:Set<string>,room:string):string[] {
 const currentResidents=data.currentRoom(room,true),residents=new Set(currentResidents),support=data.currentOperator('train',0)?.name
 const ops=data.operatorList(),now=data.nowMicros,isAlpha=data.alpha,expDorm=data.policy.experimentalDormLogic
 const busy=data.busyRestingNames,hasBusy=busy.size>0
 let nonAlphaRefs:Set<string>|undefined
 const candidates:{name:string;mood:number;tier:number}[]=[]
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!,name=op.name
  if(excluded.has(name)||(hasBusy&&busy.has(name))||name===support||op.isHigh()||(isAlpha&&op.singleRecoveryManager)||(op.currentRoom&&!(residents.has(name)&&op.isResting()))||data.restMoodComplete(name))continue
  if(data.isFreeBlacklisted(name)||op.workaholic)continue
  if(op.restMoodLimit)continue
  const checked=expDorm&&!op.currentRoom&&op.idleRestCheck!==undefined&&op.idleRestCheck[0]>=op.upperLimit&&op.idleRestCheck[1]===op.mood&&op.idleRestCheck[2]===op.timeStampMicros
  const rMood=restingMood(op,now)
  if(!checked&&rMood<op.upperLimit)continue
  if(!hasRestingMood(op,now)||rMood<24)continue
  if(!isAlpha&&!nonAlphaRefs){
   nonAlphaRefs=new Set<string>()
   for(let j=0;j<ops.length;j++){
    const owner=ops[j]!
    if(owner.nativeName==='菲亚梅塔')continue
    const rep=owner.replacement
    for(let k=0;k<rep.length;k++)nonAlphaRefs.add(rep[k]!)
   }
  }
  const opTier=tierWithRefs(data,op,nonAlphaRefs)
  if(opTier===7)continue
  candidates.push({name,mood:rMood,tier:opTier})
 }
 if(candidates.length>1)candidates.sort((a,b)=>a.mood-b.mood||a.tier-b.tier)
 const out=new Array<string>(candidates.length)
 for(let i=0;i<candidates.length;i++)out[i]=candidates[i]!.name
 return out
}
interface RecoveryOrderComputation {
 retained:string[]
 target:MowerOperatorState
 targetIndex:number
}
function computeRecoveryOrderPlan(data:MowerSchedulingData,room:string,names:string[],reserved?:string[],collectReserved?:(excluded:Set<string>)=>void):RecoveryOrderComputation|undefined {
 if(!room.startsWith('dorm')||names.length!==data.plan[room]?.length)return undefined
 const ops=data.operators
 let managerOp:MowerOperatorState|undefined,managerIndex=-1
 for(let i=0;i<names.length;i++){
  const op=ops[names[i]!]
  if(op?.singleRecoveryManager){managerOp=op;managerIndex=i;break}
 }
 if(!managerOp)return undefined
 const managerName=managerOp.name
 const isAlpha=data.alpha,groupDorms=data.groupDorms,hasGroupDorms=isAlpha&&groupDorms.length>0
 let foundIndex=-1
 for(let i=0;i<names.length;i++){
  const name=names[i]!
  if(name===managerName)continue
  if(data.dynamicDormPosition(room,i,name)){foundIndex=i;break}
  if(hasGroupDorms){
   let bed:MowerDormState|undefined
   for(let j=0;j<groupDorms.length;j++){
    const c=groupDorms[j]!
    if(c.position[0]===room&&c.position[1]===i){bed=c;break}
   }
   if(bed&&data.recoveryDorm(bed,name)){foundIndex=i;break}
  }
 }
 if(foundIndex<0)return undefined
 const target=ops[names[foundIndex]!]
 if(!target||target.singleRecoveryManager||target.mood>=24||target.room.startsWith('dorm'))return undefined
 const targetIndex=names.indexOf(target.name)
 const fixed=target.dormRecoveryFixed
 if(
  active(target,room,targetIndex)&&
  fixed.length===1&&
  fixed[0]![0]===managerName&&
  fixed[0]![1]===managerIndex&&
  fixed[0]![2]===managerOp.dormPositionVersion&&
  managerOp.currentRoom===room&&
  managerOp.currentIndex===managerIndex
 )return undefined
 const retained:string[]=[]
 let hasHole=false
 for(let index=0;index<names.length;index++){
  const name=names[index]!
  const op=ops[name]
  if(name===target.name||name===managerName||op?.nativeName==='菲亚梅塔'||isAlpha&&index<targetIndex&&op?.singleRecoveryManager){retained.push(name);continue}
  if(isAlpha&&index<targetIndex){
   if((mowerDormCandidateMood(data,name)??-1)>=24)retained.push(name)
   else{retained.push('');hasHole=true}
   continue
  }
  if(data.dynamicDormPosition(room,index,name)){retained.push('');hasHole=true;continue}
  if(data.dormReplacementForSlot(name,room,index)&&(!op||op.timeStampMicros===undefined||op.mood<24)){retained.push('');hasHole=true;continue}
  if(name===''||name==='Free'||name==='Current')return undefined
  retained.push(name)
 }
 while(retained.length&&!retained[retained.length-1])retained.pop()
 if(hasHole){
  let stillHasHole=false
  for(let i=0;i<retained.length;i++)if(!retained[i]){stillHasHole=true;break}
  if(stillHasHole){
   const excluded=new Set<string>(names)
   if(reserved)for(let i=0;i<reserved.length;i++)excluded.add(reserved[i]!)
   else if(collectReserved)collectReserved(excluded)
   const padding=fullPadding(data,excluded,room)
   let pIdx=0
   for(let i=0;i<retained.length;i++){
    if(!retained[i]){
     if(pIdx>=padding.length)return undefined
     retained[i]=padding[pIdx++]!
    }
   }
  }
 }
 return {retained,target,targetIndex}
}
export function mowerRecoveryOrderPlan(data:MowerSchedulingData,room:string,names:string[],reserved:string[]=[]):string[]|undefined {
 return computeRecoveryOrderPlan(data,room,names,reserved)?.retained
}
export function ensureMowerDormRecovery(data:MowerSchedulingData,queue:MowerTaskQueue,task:MowerTask,room:string,names:string[],hooks:{arrangeTemporary:(names:string[])=>void},observed?:{current?:string[]}):boolean {
 if(!room.startsWith('dorm')||task.type===T.FIAMMETTA)return false
 const pending=task.dormRecoveryRestore
 const computed=computeRecoveryOrderPlan(data,room,names,undefined,excluded=>{
  const tasks=queue.tasks
  for(let i=0;i<tasks.length;i++){
   const t=tasks[i]!,plan=t.plan
   for(const r in plan){
    if(t===task&&r===room)continue
    const row=plan[r]!
    for(let j=0;j<row.length;j++)excluded.add(row[j]!)
   }
  }
 })
 if(!computed)return pending.includes(room)
 const {retained,target,targetIndex:index}=computed
 const tasks=queue.tasks,minTime=task.timeMicros,maxTime=minTime+1_000_000
 for(let i=0;i<tasks.length;i++){
  const t=tasks[i]!
  if(t===task||t.timeMicros<minTime||t.timeMicros>maxTime)continue
  const upcoming=t.plan[room]
  if(upcoming&&upcoming.length>index){
   const u=upcoming[index]!
   if(u!=='Current'&&u!=='Free'&&u!==''&&u!==target.name)return pending.includes(room)
  }
 }
 if(!pending.includes(room))pending.push(room)
 // The initial admission already read this room. Only an actual temporary
 // arrangement changes its occupants, and its observed row must be verified.
 let current=observed?.current??data.currentRoom(room,true)!
 const nLen=names.length,rLen=retained.length
 let matchesExpected=true
 for(let i=0;i<nLen;i++){if((i<rLen?retained[i]!:'')!==current[i]){matchesExpected=false;break}}
 if(!matchesExpected){
  hooks.arrangeTemporary(retained);current=data.currentRoom(room,true)!
  for(let i=0;i<nLen;i++){
   if((i<rLen?retained[i]!:'')!==current[i]){
    const expected=[...retained,...new Array<string>(nLen-rLen).fill('')]
    throw new MowerArrangementError('Mower dorm recovery ordering observation failed '+JSON.stringify({room,expected,current}))
   }
  }
  if(observed)observed.current=current
 }
 let matchesNames=true
 for(let i=0;i<nLen;i++){if(names[i]!==current[i]){matchesNames=false;break}}
 if(!matchesNames){
  const bed=data.getDormByName(target.name)?.[1]
  if(bed?.name===target.name)bed.timeMicros=undefined
 }
 let paddingIncomplete=false
 if(data.alpha){
  const limit=index<rLen?index:rLen,ops=data.operators
  for(let i=0;i<limit;i++){
   const name=retained[i]!,op=ops[name]
   if(op?.nativeName==='菲亚梅塔'||op?.singleRecoveryManager)continue
   if((mowerDormCandidateMood(data,name)??-1)<24){paddingIncomplete=true;break}
  }
 }else{
  const ops=data.operators
  for(let i=0;i<rLen;i++){
   const name=retained[i]!
   if(names.includes(name))continue
   if(ops[name]!.mood<24){paddingIncomplete=true;break}
  }
 }
 if(paddingIncomplete){target.clearDormRecovery();data.recoveryOrderVersion++;return true}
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
