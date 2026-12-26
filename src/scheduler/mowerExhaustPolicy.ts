// Preserve native group exhaustion admission (Mower e6c06a5b1, MIT).
import type {MowerSchedulingData} from './mowerSchedulingData'
import {mowerForcedWorkGroups} from './mowerBackupGroupTasks'
import {mowerDormCandidateMoodForOp} from './mowerDormMood'
import {restingThresholdFor,type MowerOperatorState} from './mowerOperatorState'
import {MOWER_TASK_TYPES as T,type MowerTask} from './mowerTaskQueue'

interface ExhaustGroupCache {
 list:readonly MowerOperatorState[]
 ops:MowerOperatorState[]
 groupNames:string[]
 set:Set<string>
}
const EXHAUST_GROUP_CACHE=new WeakMap<MowerSchedulingData,ExhaustGroupCache>()
const EMPTY_STRING_SET=new Set<string>()
const isDormRoom=(room:string)=>room.length>0&&room.charCodeAt(0)===100&&room.startsWith('dorm')

/** Exhaustion changes ordinary eligibility for the whole anchored group. */
export function mowerExhaustGroups(data:MowerSchedulingData):Set<string> {
 const list=data.operatorList(),len=list.length
 const cached=EXHAUST_GROUP_CACHE.get(data)
 if(cached&&cached.list===list){
  const cOps=cached.ops,cGroups=cached.groupNames,cLen=cOps.length
  let hit=0,match=true
  for(let i=0;i<len;i++){
   const op=list[i]!
   if(op.exhaustRequire&&op.group&&op.hasNormalShift&&!isDormRoom(op.room)){
    if(hit<cLen&&cOps[hit]===op&&cGroups[hit]===op.group){hit++}
    else{match=false;break}
   }
  }
  if(match&&hit===cLen)return cached.set
 }
 let ops:MowerOperatorState[]|undefined,groupNames:string[]|undefined,set:Set<string>|undefined
 for(let i=0;i<len;i++){
  const op=list[i]!
  if(op.exhaustRequire&&op.group&&op.hasNormalShift&&!isDormRoom(op.room)){
   if(!set){ops=[];groupNames=[];set=new Set()}
   ops!.push(op);groupNames!.push(op.group);set.add(op.group)
  }
 }
 if(!set){
  EXHAUST_GROUP_CACHE.set(data,{list,ops:[],groupNames:[],set:EMPTY_STRING_SET})
  return EMPTY_STRING_SET
 }
 EXHAUST_GROUP_CACHE.set(data,{list,ops:ops!,groupNames:groupNames!,set})
 return set
}

/** Revalidate an ordinary request after a backup change or an observed charge. */
export function mowerOrdinaryCoordinationNeeded(data:MowerSchedulingData,names:readonly string[]):boolean {
 const nLen=names.length
 if(!nLen)return false
 const ops=data.operators,busy=data.busyRestingNames,reservedProd=data.reservedProductReplacements,policy=data.policy
 let exhausted:Set<string>|undefined
 const working=mowerForcedWorkGroups(data)
 const isEligible=(name:string):boolean=>{
  const op=ops[name]
  if(!op||op.operatorType!=='high'||(!op.hasNormalShift&&!op.independentRest)||(op.group&&!data.isGroupShiftAnchor(op))||op.isResting()||(op.restingPriority==='standby'&&data.isStandby(name))||op.room==='factory'||op.room==='train'||op.currentRoom==='factory'||op.currentRoom==='train'||(busy.size>0&&busy.has(name))||(reservedProd.size>0&&reservedProd.has(name))||op.exhaustRequire||op.workaholic||data.isFreeBlacklisted(name))return false
  if(op.group&&(working.has(op.group)||(exhausted??=mowerExhaustGroups(data)).has(op.group)))return false
  const mood=mowerDormCandidateMoodForOp(data,op,name)
  if(mood===undefined||mood>=op.upperLimit)return false
  const threshold=op.lowerLimit+(op.upperLimit-op.lowerLimit)*restingThresholdFor(op,policy)
  return mood<=(op.customMoodLimit?threshold:Math.floor(threshold))&&(op.customMoodLimit||op.upperLimit-mood>=2)
 }
 let unitCount=0
 let seenUnits:Set<string>|undefined
 for(let i=0;i<nLen;i++){
  const name=names[i]!,op=ops[name]
  if(!op||op.operatorType!=='high'||isDormRoom(op.room)||op.workaholic)continue
  if(op.multiGroup){
   if(!op.independentRest&&!op.shiftGroup)continue
   let followsRequestedGroup=false
   const bindings=op.groupBindings
   for(let j=0;j<nLen;j++){
    const other=names[j]!
    if(other===name)continue
    const otherGroup=ops[other]?.group
    if(!otherGroup)continue
    for(let b=0;b<bindings.length;b++){
     if(bindings[b]!.group===otherGroup){followsRequestedGroup=true;break}
    }
    if(followsRequestedGroup)break
   }
   if(followsRequestedGroup)continue
  }
  const group=op.group
  if(nLen>1){
   const key=group?'g:'+group:'o:'+name
   if(seenUnits?.has(key))continue
   ;(seenUnits??=new Set()).add(key)
  }
  unitCount++
  if(group){
   const members=data.shiftGroupMembersReadonly(group)
   let anyEligible=false
   for(let m=0;m<members.length;m++){if(ops[members[m]!]!.group===group&&isEligible(members[m]!)){anyEligible=true;break}}
   if(!anyEligible)return false
  }else{
   if(!isEligible(name))return false
  }
 }
 return unitCount>0
}

function csvContains(csv:string,target:string):boolean {
 const tLen=target.length,cLen=csv.length
 if(tLen===0){
  if(cLen===0)return true
  return csv.charCodeAt(0)===44||csv.charCodeAt(cLen-1)===44||csv.indexOf(',,')!==-1
 }
 let pos=0
 while(pos<=cLen-tLen){
  const idx=csv.indexOf(target,pos)
  if(idx===-1)return false
  const end=idx+tLen
  if((idx===0||csv.charCodeAt(idx-1)===44)&&(end===cLen||csv.charCodeAt(end)===44))return true
  pos=idx+1
 }
 return false
}

/** Retained failures still own their request; dispatch visibility is unrelated. */
export function mowerPendingExhaust(tasks:readonly MowerTask[],name:string):MowerTask|undefined {
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  if(task.type===T.EXHAUST_OFF&&csvContains(task.metadata,name))return task
 }
 return undefined
}
