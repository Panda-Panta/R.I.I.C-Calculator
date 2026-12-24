import {mowerDormCandidateMood} from './mowerDormMood'
import type {MowerBackupGroupTask} from '../domain/mowerBackupGroupTasks'
import {isTradeRunOrderOperator} from '../domain/shiftRunPolicy'
import {mowerRestingBindingGroups,mowerSharedReplacements,mowerSameGroupPrimaryReplacement} from './mowerSharedGroups'
// Decision state for the pinned Mower port. Reservations do not imply physical occupancy.
// Source: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
import {MowerOperatorState,OPERATOR_OWNER,mowerOperatorConstructEpoch,mowerReplacementCandidates,hasRestingMood,restingMood,type MowerMoodPolicy,type MowerOperatorOwner} from './mowerOperatorState'
import {type MowerTaskPlan,toMowerMicros} from './mowerTaskQueue'
export interface MowerDateTimeValue {timeMicros:number}
export class MowerDormState {
 constructor(public position:[string,number],public name='',public timeMicros?:number,public autoFree=false){}
 reset(){this.name='';this.timeMicros=undefined}
}
interface RoomPositionBucket {epoch:number;first:(MowerOperatorState|undefined)[];last:(string|undefined)[]}
interface DormPosIndex {dorms:MowerDormState[];dormsLen:number;byRoom:Map<string,([number,MowerDormState]|undefined)[]>}
interface ArraySetCache {arr:readonly string[];len:number;set:Set<string>}
interface SchedulingDataCache {
 opList:MowerOperatorState[]|undefined
 syncedConstructEpoch:number
 posByRoom:Map<string,RoomPositionBucket>|undefined
 posIndexDirty:boolean
 posEpoch:number
 dormPosIndex:DormPosIndex|undefined
 groupCache:Map<string,string[]>|undefined
 shiftGroupCache:Map<string,string[]>|undefined
 hasMultiGroup:boolean
 referencedReplacements:Set<string>|undefined
 freeBlacklist:ArraySetCache|undefined
 restingPriority:ArraySetCache|undefined
 standbyNames:ArraySetCache|undefined
 priorityReplacement:ArraySetCache|undefined
 freeRoomExclusions:ArraySetCache|undefined
}
const DATA_CACHE=Symbol('MowerSchedulingData.cache')
function createDataCache():SchedulingDataCache{
 return {opList:undefined,syncedConstructEpoch:-1,posByRoom:undefined,posIndexDirty:true,posEpoch:0,dormPosIndex:undefined,groupCache:undefined,shiftGroupCache:undefined,hasMultiGroup:false,referencedReplacements:undefined,freeBlacklist:undefined,restingPriority:undefined,standbyNames:undefined,priorityReplacement:undefined,freeRoomExclusions:undefined}
}
const EMPTY_STRING_SET:ReadonlySet<string>=new Set()
const EMPTY_STRING_ARRAY:readonly string[]=[]
const DATA_FAST_CLONE=Symbol('MowerSchedulingData.cloneForProjection')
let dataCloneSource:MowerSchedulingData|undefined
function cachedArrayHas(arr:readonly string[],name:string,cache:ArraySetCache|undefined,save:(next:ArraySetCache)=>void):boolean {
 const len=arr.length
 if(len===0)return false
 if(len<=4){
  for(let i=0;i<len;i++)if(arr[i]===name)return true
  return false
 }
 if(cache&&cache.arr===arr&&cache.len===len)return cache.set.has(name)
 const set=new Set(arr)
 save({arr,len,set})
 return set.has(name)
}
export interface MowerSchedulingDataOptions {
 backupGroupTasks?:readonly (readonly MowerBackupGroupTask[])[]
 backupExplicitTasks?:readonly MowerTaskPlan[]
 adjustForRunOrders?:boolean
 dormIsolation?:string[][]
 alpha?:boolean;priorityReplacement?:string[];freeRoomExclusions?:string[];dormOrder?:string[];standbyNames?:string[]
 plan:Record<string,string[]>;operators:Record<string,MowerOperatorState>;dorms:MowerDormState[];nowMicros:number;partyTime?:MowerDateTimeValue|boolean|null;runOrderRooms?:Record<string,Record<string,never>>
 policy?:Partial<MowerMoodPolicy>;freeRoom?:boolean;powerPlantCount?:number;planConditions?:boolean[];backupGroup?:string
 urgentRecoverySupporters?:Record<string,string[]>
 groupRecoveryFullMembers?:Record<string,string[]>
 groupRecoveryReturnMicros?:Record<string,number>
 groupDorms?:MowerDormState[]
 pendingGroupTransitions?:Record<string,boolean>;groupShiftState?:Record<string,boolean>;groupMoodGapThresholdMinutes?:number
 groupRestInFullOnMoodGap?:boolean;groupMoodGapMaxExtraWaitHours?:number;groupMoodGapExclusions?:string[];mergeIntervalMinutes?:number
 waitingRecoveryNames?:Set<string>
 busyRestingNames?:Set<string>;excludedCandidates?:Set<string>;restingPriorityNames?:string[];freeBlacklist?:string[]
 recentShiftOnByRestUnit?:Map<string,number>
 unregisteredIdleNames?:string[];dormMoodEstimates?:Map<string,[number,number]>;idleDormSearchExhausted?:boolean;idleDormSearchStoppedAtMicros?:number
 reservedProductReplacements?:Set<string>;reservedProductBeds?:Map<string,string>;emergencyDormAgents?:Set<string>
}
export class MowerSchedulingData implements MowerOperatorOwner {
 backupGroupTasks:readonly (readonly MowerBackupGroupTask[])[]
 backupExplicitTasks:readonly MowerTaskPlan[]
 adjustForRunOrders:boolean|undefined
 /** Runtime uses October 3 alpha; frozen September fixtures retain their source contract. */
 dormIsolation:string[][]
 alpha:boolean;priorityReplacement:string[];freeRoomExclusions:string[];dormOrder:string[]
 standbyNames:string[]
 plan:Record<string,string[]>;operators:Record<string,MowerOperatorState>;dorms:MowerDormState[];nowMicros:number;partyTime?:MowerDateTimeValue|boolean|null;runOrderRooms:Record<string,Record<string,never>>
 recoveryOrderVersion=0
 /** @internal */ posMutationEpoch=0
 /** @internal */ idleDormRefreshEpoch=0
 policy:MowerMoodPolicy;freeRoom:boolean;powerPlantCount:number;planConditions:boolean[];backupGroup:string
 urgentRecoverySupporters:Record<string,string[]>
 groupRecoveryFullMembers:Record<string,string[]>
 groupRecoveryReturnMicros:Record<string,number>
 groupDorms:MowerDormState[]
 pendingGroupTransitions:Record<string,boolean>;groupShiftState:Record<string,boolean>;groupMoodGapThresholdMinutes:number
 groupRestInFullOnMoodGap:boolean;groupMoodGapMaxExtraWaitHours:number;groupMoodGapExclusions:string[];mergeIntervalMinutes:number
 waitingRecoveryNames:Set<string>
 busyRestingNames:Set<string>;excludedCandidates:Set<string>;restingPriorityNames:string[];freeBlacklist:string[]
 recentShiftOnByRestUnit:Map<string,number>
 unregisteredIdleNames:string[];dormMoodEstimates:Map<string,[number,number]>;idleDormSearchExhausted:boolean;idleDormSearchStoppedAtMicros:number|undefined
 reservedProductReplacements:Set<string>;reservedProductBeds:Map<string,string>;emergencyDormAgents:Set<string>
 private [DATA_CACHE]:SchedulingDataCache
 constructor(o:MowerSchedulingDataOptions){
  const cache=createDataCache()
  this[DATA_CACHE]=cache
  if((o as unknown)===DATA_FAST_CLONE){
   const src=dataCloneSource!
   dataCloneSource=undefined
   const srcCache=src[DATA_CACHE]
   const srcList=src._syncOperators()
   const len=srcList.length
   const alpha=src.alpha
   this.backupGroupTasks=src.backupGroupTasks
   this.backupExplicitTasks=src.backupExplicitTasks
   this.dormIsolation=src.dormIsolation
   this.adjustForRunOrders=src.adjustForRunOrders
   this.alpha=alpha
   this.priorityReplacement=src.priorityReplacement
   this.freeRoomExclusions=src.freeRoomExclusions
   this.dormOrder=src.dormOrder
   this.standbyNames=src.standbyNames
   this.plan=src.plan
   const srcOps=src.operators
   const newOps:Record<string,MowerOperatorState>={}
   const newOpList:MowerOperatorState[]=[]
   let deletedAny=false
   for(let i=0;i<len;i++){
    const orig=srcList[i]!
    if(srcOps[orig.name]!==orig){deletedAny=true;continue}
    const cloned=orig.clone()
    cloned.alpha=alpha
    cloned[OPERATOR_OWNER]=this
    newOps[orig.name]=cloned
    newOpList.push(cloned)
   }
   this.operators=newOps
   cache.opList=newOpList
   cache.syncedConstructEpoch=mowerOperatorConstructEpoch
   const srcDorms=src.dorms
   const dormsLen=srcDorms.length
   const newDorms=new Array<MowerDormState>(dormsLen)
   for(let i=0;i<dormsLen;i++){const b=srcDorms[i]!;newDorms[i]=new MowerDormState(b.position,b.name,b.timeMicros,b.autoFree)}
   this.dorms=newDorms
   this.nowMicros=src.nowMicros
   this.partyTime=src.partyTime
   this.runOrderRooms=src.runOrderRooms
   this.policy=src.policy
   this.freeRoom=src.freeRoom
   this.powerPlantCount=src.powerPlantCount
   this.planConditions=src.planConditions
   this.backupGroup=src.backupGroup
   const urs:Record<string,string[]>={}
   const srcUrs=src.urgentRecoverySupporters
   for(const k in srcUrs)urs[k]=srcUrs[k]!.slice()
   this.urgentRecoverySupporters=urs
   const grrm:Record<string,number>={}
   const srcGrrm=src.groupRecoveryReturnMicros
   for(const k in srcGrrm)grrm[k]=srcGrrm[k]!
   this.groupRecoveryReturnMicros=grrm
   const grfm:Record<string,string[]>={}
   const srcGrfm=src.groupRecoveryFullMembers
   for(const k in srcGrfm)grfm[k]=srcGrfm[k]!.slice()
   this.groupRecoveryFullMembers=grfm
   const srcGroupDorms=src.groupDorms
   const groupDormsLen=srcGroupDorms.length
   const newGroupDorms=new Array<MowerDormState>(groupDormsLen)
   for(let i=0;i<groupDormsLen;i++){const b=srcGroupDorms[i]!;newGroupDorms[i]=new MowerDormState(b.position,b.name,b.timeMicros)}
   this.groupDorms=newGroupDorms
   this.pendingGroupTransitions={}
   const gs:Record<string,boolean>={}
   const srcGs=src.groupShiftState
   for(const k in srcGs)gs[k]=srcGs[k]!
   this.groupShiftState=gs
   this.groupMoodGapThresholdMinutes=src.groupMoodGapThresholdMinutes
   this.groupRestInFullOnMoodGap=src.groupRestInFullOnMoodGap
   this.groupMoodGapExclusions=src.groupMoodGapExclusions.length?src.groupMoodGapExclusions.slice():[]
   this.groupMoodGapMaxExtraWaitHours=src.groupMoodGapMaxExtraWaitHours
   this.mergeIntervalMinutes=src.mergeIntervalMinutes
   this.waitingRecoveryNames=src.waitingRecoveryNames.size?new Set(src.waitingRecoveryNames):new Set()
   this.busyRestingNames=src.busyRestingNames
   this.excludedCandidates=src.excludedCandidates
   this.restingPriorityNames=src.restingPriorityNames
   this.freeBlacklist=src.freeBlacklist
   this.recentShiftOnByRestUnit=src.recentShiftOnByRestUnit
   this.unregisteredIdleNames=src.unregisteredIdleNames
   this.dormMoodEstimates=src.dormMoodEstimates.size?new Map(src.dormMoodEstimates):new Map()
   this.idleDormSearchExhausted=src.idleDormSearchExhausted
   this.idleDormSearchStoppedAtMicros=src.idleDormSearchStoppedAtMicros
   this.reservedProductReplacements=src.reservedProductReplacements
   this.reservedProductBeds=src.reservedProductBeds
   this.emergencyDormAgents=src.emergencyDormAgents
   // Copy-on-write: share validated immutable caches from source.
   if(!deletedAny&&srcCache.opList&&srcCache.opList.length===len){
    cache.groupCache=srcCache.groupCache
    cache.shiftGroupCache=srcCache.shiftGroupCache
    cache.hasMultiGroup=srcCache.hasMultiGroup
    cache.referencedReplacements=srcCache.referencedReplacements
   }
   cache.freeBlacklist=srcCache.freeBlacklist
   cache.restingPriority=srcCache.restingPriority
   cache.standbyNames=srcCache.standbyNames
   cache.priorityReplacement=srcCache.priorityReplacement
   cache.freeRoomExclusions=srcCache.freeRoomExclusions
   return
  }
  this.backupGroupTasks=o.backupGroupTasks??[]
  this.backupExplicitTasks=o.backupExplicitTasks??[]
  this.dormIsolation=(o.dormIsolation??[]).map(group=>[...group])
  this.adjustForRunOrders=o.adjustForRunOrders
  this.alpha=o.alpha??false;this.priorityReplacement=o.priorityReplacement??[];this.freeRoomExclusions=o.freeRoomExclusions??[];this.dormOrder=o.dormOrder??[]
  this.standbyNames=o.standbyNames??[]
  this.plan=o.plan;this.operators=o.operators;this.dorms=o.dorms;this.nowMicros=o.nowMicros;this.partyTime=o.partyTime;this.runOrderRooms=o.runOrderRooms??{}
  const initialOps:MowerOperatorState[]=[]
  for(const key in this.operators){
   const op=this.operators[key]
   if(!op)continue
   op.alpha=this.alpha
   op[OPERATOR_OWNER]=this
   initialOps.push(op)
  }
  cache.opList=initialOps
  cache.syncedConstructEpoch=mowerOperatorConstructEpoch
  this.policy={restingThreshold:.65,rescueThreshold:.75,experimentalDormLogic:false,...o.policy,alpha:this.alpha}
  if(o.policy?.groupRestingThresholds)this.policy.groupRestingThresholds={...o.policy.groupRestingThresholds}
  this.freeRoom=o.freeRoom??false;this.powerPlantCount=o.powerPlantCount??2;this.planConditions=o.planConditions??[];this.backupGroup=o.backupGroup??'default'
  this.urgentRecoverySupporters=Object.fromEntries(Object.entries(o.urgentRecoverySupporters??{}).map(([name,supporters])=>[name,[...supporters]]))
  this.groupRecoveryReturnMicros={...o.groupRecoveryReturnMicros}
  this.groupRecoveryFullMembers=Object.fromEntries(Object.entries(o.groupRecoveryFullMembers??{}).map(([group,names])=>[group,[...names]]))
  this.groupDorms=o.groupDorms??initialOps.filter(op=>op.room.startsWith('dorm')&&op.group&&(op.multiGroup?op.groupBindings:[{group:op.group,replacement:op.replacement}]).some(binding=>!binding.replacement.includes('Free')&&binding.replacement.some(name=>mowerSameGroupPrimaryReplacement(this,op,name,binding.group)&&!this.operators[name]!.room.startsWith('dorm')))).map(op=>new MowerDormState([op.room,op.index]))
  this.pendingGroupTransitions={...o.pendingGroupTransitions};this.groupShiftState={...o.groupShiftState};this.groupMoodGapThresholdMinutes=o.groupMoodGapThresholdMinutes??60
  this.groupRestInFullOnMoodGap=o.groupRestInFullOnMoodGap??true
  this.groupMoodGapExclusions=[...(o.groupMoodGapExclusions??[])]
  this.groupMoodGapMaxExtraWaitHours=o.groupMoodGapMaxExtraWaitHours??0;this.mergeIntervalMinutes=o.mergeIntervalMinutes??10
  this.waitingRecoveryNames=new Set(o.waitingRecoveryNames)
  this.busyRestingNames=o.busyRestingNames??new Set();this.excludedCandidates=o.excludedCandidates??new Set()
  this.restingPriorityNames=o.restingPriorityNames??[];this.freeBlacklist=o.freeBlacklist??[]
  this.recentShiftOnByRestUnit=o.recentShiftOnByRestUnit??new Map()
  this.unregisteredIdleNames=o.unregisteredIdleNames??[];this.dormMoodEstimates=new Map(o.dormMoodEstimates);this.idleDormSearchExhausted=o.idleDormSearchExhausted??false;this.idleDormSearchStoppedAtMicros=o.idleDormSearchStoppedAtMicros
  this.reservedProductReplacements=o.reservedProductReplacements??new Set();this.reservedProductBeds=o.reservedProductBeds??new Map();this.emergencyDormAgents=o.emergencyDormAgents??new Set()
 }
 /** @internal */ _invalidatePositionIndex():void{this[DATA_CACHE].posIndexDirty=true;this.posMutationEpoch++}
 /** @internal */ _invalidateGroupCache():void{const c=this[DATA_CACHE];c.groupCache=undefined;c.shiftGroupCache=undefined}
 /** @internal */ _invalidateReplacementCache():void{this[DATA_CACHE].referencedReplacements=undefined}
 /** @internal */ _invalidateAllOperatorCaches():void{const c=this[DATA_CACHE];c.groupCache=undefined;c.shiftGroupCache=undefined;c.referencedReplacements=undefined}
 private _syncOperators(force=false):MowerOperatorState[]{
  const c=this[DATA_CACHE]
  if(!force&&c.opList&&c.syncedConstructEpoch===mowerOperatorConstructEpoch)return c.opList
  c.syncedConstructEpoch=mowerOperatorConstructEpoch
  const ops=this.operators,list=c.opList
  if(list&&!force){
   let changed=false,count=0
   for(const key in ops){
    const op=ops[key]
    if(!op)continue
    if(count>=list.length||list[count]!==op)changed=true
    if(op[OPERATOR_OWNER]!==this){op[OPERATOR_OWNER]=this;changed=true}
    count++
   }
   if(count!==list.length)changed=true
   if(!changed)return list
  }
  const next:MowerOperatorState[]=[]
  for(const key in ops){const op=ops[key];if(!op)continue;op[OPERATOR_OWNER]=this;next.push(op)}
  c.opList=next
  c.posIndexDirty=true
  c.groupCache=undefined
  c.shiftGroupCache=undefined
  c.referencedReplacements=undefined
  return next
 }
 syncOperatorRegistration(op:MowerOperatorState):void{
  if(op[OPERATOR_OWNER]!==this)this._syncOperators(true)
 }
 operatorList():readonly MowerOperatorState[]{
  return this._syncOperators()
 }
 cloneForProjection():MowerSchedulingData{
  dataCloneSource=this
  return new MowerSchedulingData(DATA_FAST_CLONE as unknown as MowerSchedulingDataOptions)
 }
 private _ensurePosIndex():Map<string,RoomPositionBucket>{
  const list=this._syncOperators()
  const c=this[DATA_CACHE]
  if(!c.posIndexDirty&&c.posByRoom)return c.posByRoom
  c.posIndexDirty=false
  const epoch=++c.posEpoch
  let byRoom=c.posByRoom
  if(!byRoom){byRoom=new Map();c.posByRoom=byRoom}
  for(let i=0;i<list.length;i++){
   const op=list[i]!
   const room=op.currentRoom
   if(!room)continue
   const idx=op.currentIndex
   if(idx<0)continue
   let bucket=byRoom.get(room)
   if(!bucket){
    bucket={epoch,first:[],last:[]}
    byRoom.set(room,bucket)
   }else if(bucket.epoch!==epoch){
    bucket.epoch=epoch
    bucket.first.length=0
    bucket.last.length=0
   }
   if(bucket.first[idx]===undefined)bucket.first[idx]=op
   bucket.last[idx]=op.name
  }
  return byRoom
 }
 private _ensureGroupCache():Map<string,string[]>{
  const list=this._syncOperators()
  const c=this[DATA_CACHE]
  if(c.groupCache)return c.groupCache
  const cache=new Map<string,string[]>()
  let hasMulti=false
  for(let i=0;i<list.length;i++){
   const op=list[i]!
   if(op.multiGroup)hasMulti=true
   const g=op.group
   if(!g)continue
   let arr=cache.get(g)
   if(!arr){arr=[];cache.set(g,arr)}
   arr.push(op.name)
  }
  c.groupCache=cache
  c.hasMultiGroup=hasMulti
  if(!hasMulti)c.shiftGroupCache=cache
  return cache
 }
 private _ensureShiftGroupCache():Map<string,string[]>{
  const list=this._syncOperators()
  const c=this[DATA_CACHE]
  if(c.shiftGroupCache)return c.shiftGroupCache
  const groupCache=this._ensureGroupCache()
  if(!c.hasMultiGroup)return groupCache
  const cache=new Map<string,string[]>()
  for(let i=0;i<list.length;i++){
   const op=list[i]!
   if(op.multiGroup){
    const bindings=op.groupBindings
    for(let j=0;j<bindings.length;j++){
     const g=bindings[j]!.group
     if(!g)continue
     let arr=cache.get(g)
     if(!arr){arr=[];cache.set(g,arr)}
     if(!arr.includes(op.name))arr.push(op.name)
    }
   }else{
    const g=op.group
    if(!g)continue
    let arr=cache.get(g)
    if(!arr){arr=[];cache.set(g,arr)}
    arr.push(op.name)
   }
  }
  c.shiftGroupCache=cache
  return cache
 }
 isFreeBlacklisted(name:string):boolean{const c=this[DATA_CACHE];return cachedArrayHas(this.freeBlacklist,name,c.freeBlacklist,v=>{c.freeBlacklist=v})}
 isRestingPriority(name:string):boolean{const c=this[DATA_CACHE];return cachedArrayHas(this.restingPriorityNames,name,c.restingPriority,v=>{c.restingPriority=v})}
 isStandbyListed(name:string):boolean{const c=this[DATA_CACHE];return cachedArrayHas(this.standbyNames,name,c.standbyNames,v=>{c.standbyNames=v})}
 isPriorityReplacement(name:string):boolean{const c=this[DATA_CACHE];return cachedArrayHas(this.priorityReplacement,name,c.priorityReplacement,v=>{c.priorityReplacement=v})}
 isFreeRoomExcludedName(name:string):boolean{const c=this[DATA_CACHE];return cachedArrayHas(this.freeRoomExclusions,name,c.freeRoomExclusions,v=>{c.freeRoomExclusions=v})}
 hasReferencedReplacement(name:string):boolean{
  const list=this._syncOperators()
  const c=this[DATA_CACHE]
  let set=c.referencedReplacements
  if(!set){
   set=new Set<string>()
   for(let i=0;i<list.length;i++){
    const owner=list[i]!
    if(owner.nativeName==='菲亚梅塔')continue
    const rep=owner.replacement
    for(let j=0;j<rep.length;j++)set.add(rep[j]!)
    const bindings=owner.groupBindings
    for(let j=0;j<bindings.length;j++){
     const brep=bindings[j]!.replacement
     for(let k=0;k<brep.length;k++)set.add(brep[k]!)
    }
   }
   c.referencedReplacements=set
  }
  return set.has(name)
 }
 /** ab0a4e5 execution semantics; stored autoFree beds enumerate potential capacity. */
 autoFreeDormSlot(room:string,index:number):boolean {
  const owner=this.operators[this.plan[room]?.[index]??'']
  if(!room.startsWith('dorm')||!owner?.group||!owner.room.startsWith('dorm')||owner.nativeName==='菲亚梅塔')return false
  const replacements=owner.multiGroup?mowerSharedReplacements(owner,mowerRestingBindingGroups(this,owner,this.pendingGroupTransitions)):owner.replacement
  return replacements.includes('Free')
 }
 dynamicDormPosition(room:string,index:number,name?:string):boolean {
  const resident=this.plan[room]?.[index]
  if(resident==='Free')return true
  if(this.alpha)return this.autoFreeDormSlot(room,index)&&(name===undefined||name!==resident&&name!=='Current')
  return !!this.policy.experimentalDormLogic&&this.dorms.some(b=>b.position[0]===room&&b.position[1]===index&&b.autoFree)
 }
 dormReplacementForSlot(name:string,room:string,index:number):boolean {
  const owner=this.operators[this.plan[room]?.[index]??'']
  return room.startsWith('dorm')&&!!owner?.group&&owner.nativeName!=='菲亚梅塔'&&!(this.alpha&&this.autoFreeDormSlot(room,index))&&(owner.replacement.includes(name)||this.alpha&&owner.groupBindings.some(binding=>binding.replacement.includes(name)))
 }
 group(name:string):string[]{
  if(!name){
   const list=this._syncOperators(),out:string[]=[]
   for(let i=0;i<list.length;i++)if(list[i]!.group==='')out.push(list[i]!.name)
   return out
  }
  const cached=this._ensureGroupCache().get(name)
  if(!cached)return []
  for(let i=0;i<cached.length;i++)if(!this.operators[cached[i]!]){
   this._syncOperators(true)
   const rebuilt=this._ensureGroupCache().get(name)
   return rebuilt?rebuilt.slice():[]
  }
  return cached.slice()
 }
 /** @internal Read-only cached group member list. Do not mutate. */
 groupReadonly(name:string):readonly string[]{
  if(!name)return this.group(name)
  const cached=this._ensureGroupCache().get(name)
  if(!cached)return EMPTY_STRING_ARRAY
  const ops=this.operators
  for(let i=0;i<cached.length;i++)if(!ops[cached[i]!]){
   this._syncOperators(true)
   return this._ensureGroupCache().get(name)??EMPTY_STRING_ARRAY
  }
  return cached
 }
 /** @internal Cached non-empty group names. */
 groupKeys():IterableIterator<string>{
  return this._ensureGroupCache().keys()
 }
 /** @internal Whether any registered operator has multiple group bindings. */
 hasMultiGroup():boolean{
  this._ensureGroupCache()
  return this[DATA_CACHE].hasMultiGroup
 }
 /** @internal Direct access to room position buckets for single-pass room lookups. */
 posRoomBuckets():{byRoom:Map<string,RoomPositionBucket>;epoch:number}{
  const c=this[DATA_CACHE]
  const byRoom=!c.posIndexDirty&&c.posByRoom&&c.opList&&c.syncedConstructEpoch===mowerOperatorConstructEpoch?c.posByRoom:this._ensurePosIndex()
  return {byRoom,epoch:c.posEpoch}
 }
 currentOperator(room:string,index:number):MowerOperatorState|undefined{
  if(!room||index<0){
   const list=this._syncOperators()
   for(let i=0;i<list.length;i++){const op=list[i]!;if(op.currentRoom===room&&op.currentIndex===index)return op}
   return undefined
  }
  const c=this[DATA_CACHE]
  const byRoom=!c.posIndexDirty&&c.posByRoom&&c.opList&&c.syncedConstructEpoch===mowerOperatorConstructEpoch?c.posByRoom:this._ensurePosIndex()
  const bucket=byRoom.get(room)
  if(!bucket||bucket.epoch!==c.posEpoch)return undefined
  const op=bucket.first[index]
  if(op&&this.operators[op.name]!==op){
   this._syncOperators(true)
   const b2=this._ensurePosIndex().get(room)
   return b2&&b2.epoch===c.posEpoch?b2.first[index]:undefined
  }
  return op
 }
 /** @internal Read-only view of last-write occupant names per slot (sparse/undefined for vacant). Do not mutate. */
 currentRoomLast(room:string):readonly (string|undefined)[]|undefined{
  const c=this[DATA_CACHE]
  const byRoom=!c.posIndexDirty&&c.posByRoom&&c.opList&&c.syncedConstructEpoch===mowerOperatorConstructEpoch?c.posByRoom:this._ensurePosIndex()
  const bucket=byRoom.get(room)
  if(!bucket||bucket.epoch!==c.posEpoch)return undefined
  const last=bucket.last,ops=this.operators
  for(let i=0;i<last.length;i++){
   const n=last[i]
   if(n&&!ops[n]){
    this._syncOperators(true)
    const b2=this._ensurePosIndex().get(room)
    return b2&&b2.epoch===c.posEpoch?b2.last:undefined
   }
  }
  return last
 }
 /** Native get_current_room uses a last-write map; get_current_operator remains first-match. */
 currentRoom(room:string,bypass=false,indexes?:number[]):string[]|undefined {
  const len=room==='train'?2:this.plan[room]!.length
  const names=new Array<string>(len)
  if(!room){
   const list=this._syncOperators()
   for(let i=0;i<len;i++)names[i]=''
   for(let i=0;i<list.length;i++){const op=list[i]!;if(op.currentRoom===''&&op.currentIndex>=0&&op.currentIndex<len)names[op.currentIndex]=op.name}
  }else{
   const c=this[DATA_CACHE]
   const byRoom=!c.posIndexDirty&&c.posByRoom&&c.opList&&c.syncedConstructEpoch===mowerOperatorConstructEpoch?c.posByRoom:this._ensurePosIndex()
   const bucket=byRoom.get(room)
   let last=bucket&&bucket.epoch===c.posEpoch?bucket.last:undefined
   if(last){
    let stale=false
    const ops=this.operators
    for(let i=0;i<len;i++){
     const n=last[i]
     if(n&&!ops[n]){stale=true;break}
     names[i]=n??''
    }
    if(stale){
     this._syncOperators(true)
     const b2=this._ensurePosIndex().get(room)
     last=b2&&b2.epoch===c.posEpoch?b2.last:undefined
     if(last)for(let i=0;i<len;i++)names[i]=last[i]??''
     else for(let i=0;i<len;i++)names[i]=''
    }
   }else{
    for(let i=0;i<len;i++)names[i]=''
   }
  }
  if(!bypass){
   if(indexes===undefined){for(let i=0;i<len;i++)if(!names[i])return undefined}
   else{for(let i=0;i<len;i++)if(!names[i]&&indexes.includes(i))return undefined}
  }
  return names
 }
 canStandby(op:MowerOperatorState):boolean{return op.restingPriority==='standby'&&op.operatorType==='high'&&!!(this.alpha||op.group||this.policy.experimentalDormLogic)&&!op.room.startsWith('dorm')&&!op.workaholic&&!op.exhaustRequire&&!op.restInFull&&!!(this.alpha||this.policy.experimentalDormLogic||!op.workshop)}
 private _recoveryGroupDorm(bed:MowerDormState,name:string):boolean{
  const owner=this.operators[this.plan[bed.position[0]]?.[bed.position[1]]??''],cover=this.operators[name]
  if(!owner||!cover||cover.room.startsWith('dorm'))return false
  const groups=owner.multiGroup?mowerRestingBindingGroups(this,owner,this.pendingGroupTransitions):[owner.group]
  if(owner.multiGroup&&!groups.length)groups.push(owner.group)
  return !mowerSharedReplacements(owner,groups).includes('Free')&&groups.some(group=>mowerSameGroupPrimaryReplacement(this,owner,name,group))
 }
 private _recoveryRegularDorm(bed:MowerDormState,name:string):boolean{
  const [room,index]=bed.position,native=this.plan[room]?.[index]
  return native==='Free'||bed.autoFree&&name!==native&&(!this.operators[native??'']?.multiGroup||this.effectiveFreeSlot(bed))
 }
 getDormByName(name:string):[number,MowerDormState]|undefined {
  const op=this.operators[name];if(!op)return undefined
  const room=op.currentRoom,idx=op.currentIndex
  if(!room||idx<0||room.charCodeAt(0)!==100||!room.startsWith('dorm'))return undefined
  const dorms=this.dorms,groupDorms=this.groupDorms,hasGroupDorms=groupDorms.length>0
  if(!hasGroupDorms){
   const c=this[DATA_CACHE]
   let dpi=c.dormPosIndex
   if(!dpi||dpi.dorms!==dorms||dpi.dormsLen!==dorms.length){
    const byRoom=new Map<string,([number,MowerDormState]|undefined)[]>()
    for(let i=0;i<dorms.length;i++){
     const bed=dorms[i]!
     const br=bed.position[0],bi=bed.position[1]
     let arr=byRoom.get(br)
     if(!arr){arr=[];byRoom.set(br,arr)}
     if(arr[bi]===undefined)arr[bi]=[i,bed]
    }
    dpi={dorms,dormsLen:dorms.length,byRoom}
    c.dormPosIndex=dpi
   }
   const entry=dpi.byRoom.get(room)?.[idx]
   if(entry){
    const bed=entry[1]
    if(bed.position[0]===room&&bed.position[1]===idx){
     return this._recoveryRegularDorm(bed,name)?entry:undefined
    }
   }
   // Fallback if bed.position was mutated in place
   for(let i=0;i<dorms.length;i++){
    const bed=dorms[i]!
    if(bed.position[0]===room&&bed.position[1]===idx&&this._recoveryRegularDorm(bed,name))return [i,bed]
   }
   return undefined
  }
  for(let i=0;i<dorms.length;i++){
   const bed=dorms[i]!
   if(bed.position[0]===room&&bed.position[1]===idx&&(groupDorms.includes(bed)?this._recoveryGroupDorm(bed,name):this._recoveryRegularDorm(bed,name)))return [i,bed]
  }
  const offset=dorms.length
  for(let i=0;i<groupDorms.length;i++){
   const bed=groupDorms[i]!
   if(bed.position[0]===room&&bed.position[1]===idx&&this._recoveryGroupDorm(bed,name))return [offset+i,bed]
  }
  return undefined
 }
 isStandby(name:string):boolean {
  const op=this.operators[name];if(!op||!this.canStandby(op)||op.currentRoom)return false
  const cover=this.currentOperator(op.room,op.index);if(!cover||!op.replacement.includes(cover.name)||this.excludedCandidates.has(cover.name))return false
  if(op.group){
   const members=this._ensureGroupCache().get(op.group)
   if(!members)return false
   for(let i=0;i<members.length;i++){
    const other=this.operators[members[i]!]
    if(!other)continue
    if(other.isHigh()&&(this.alpha?!this.canStandby(other):other.restingPriority==='high')&&!other.room.startsWith('dorm')&&!other.workaholic&&(this.alpha||this.policy.experimentalDormLogic||!other.workshop)&&other.isResting()&&!!this.getDormByName(other.name))return true
   }
   return false
  }
  const list=this._syncOperators()
  for(let i=0;i<list.length;i++){
   const other=list[i]!
   if(other.isHigh()&&(this.alpha?!this.canStandby(other):other.restingPriority==='high')&&!other.room.startsWith('dorm')&&!other.workaholic&&(this.alpha||this.policy.experimentalDormLogic||!other.workshop)&&other.isResting()&&!!this.getDormByName(other.name))return true
  }
  return false
 }
 isGroupShiftAnchor(op:MowerOperatorState):boolean{return op.isHigh()&&!op.multiGroup&&!op.workaholic&&!op.room.startsWith('dorm')&&!this.canStandby(op)}
 shiftGroupMembers(group:string):string[]{
  if(!group){
   const list=this._syncOperators(),out:string[]=[]
   for(let i=0;i<list.length;i++){
    const op=list[i]!
    if(op.multiGroup?op.groupBindings.some(binding=>binding.group===''):op.group==='')out.push(op.name)
   }
   return out
  }
  const cached=this._ensureShiftGroupCache().get(group)
  if(!cached)return []
  for(let i=0;i<cached.length;i++)if(!this.operators[cached[i]!]){
   this._syncOperators(true)
   const rebuilt=this._ensureShiftGroupCache().get(group)
   return rebuilt?rebuilt.slice():[]
  }
  return cached.slice()
 }
 /** @internal Read-only cached shift group member list. Do not mutate. */
 shiftGroupMembersReadonly(group:string):readonly string[]{
  if(!group)return this.shiftGroupMembers(group)
  const cached=this._ensureShiftGroupCache().get(group)
  if(!cached)return EMPTY_STRING_ARRAY
  const ops=this.operators
  for(let i=0;i<cached.length;i++)if(!ops[cached[i]!]){
   this._syncOperators(true)
   return this._ensureShiftGroupCache().get(group)??EMPTY_STRING_ARRAY
  }
  return cached
 }
 groupIsResting(group:string):boolean{
  const state=this.groupShiftState[group]
  if(state!==undefined)return state
  if(!group){
   const list=this._syncOperators()
   for(let i=0;i<list.length;i++){const op=list[i]!;if(op.group===''&&this.isGroupShiftAnchor(op)&&op.isResting())return true}
   return false
  }
  const members=this._ensureGroupCache().get(group)
  if(!members)return false
  for(let i=0;i<members.length;i++){
   const op=this.operators[members[i]!]
   if(op&&this.isGroupShiftAnchor(op)&&op.isResting())return true
  }
  return false
 }
 effectiveFreeSlot(bed:MowerDormState,inactiveGroups:ReadonlySet<string>=EMPTY_STRING_SET,activeGroups:ReadonlySet<string>=EMPTY_STRING_SET):boolean {
  const pos=bed.position,room=pos[0],index=pos[1],slots=this.plan[room]
  if(!slots||index<0||index>=slots.length)return false
  const name=slots[index];if(name==='Free')return true;if(!bed.autoFree)return false
  const resident=name?this.operators[name]:undefined;if(!resident)return false
  if(!resident.multiGroup){
   const g=resident.group
   if(!g||inactiveGroups.has(g))return false
   const isResting=activeGroups.has(g)||(this.pendingGroupTransitions[g]??this.groupIsResting(g))
   if(isResting)return resident.replacement.includes('Free')
   return resident.replacement.includes('Free')&&!!bed.name&&bed.name!==resident.name
  }
  const bindings=resident.groupBindings
  let hasResting=false,allRestingFree=true,hasInactive=false
  for(let i=0;i<bindings.length;i++){
   const b=bindings[i]!,g=b.group
   if(!g)continue
   if(inactiveGroups.has(g)){hasInactive=true;continue}
   if(activeGroups.has(g)||(this.pendingGroupTransitions[g]??this.groupIsResting(g))){
    hasResting=true
    if(!b.replacement.includes('Free'))allRestingFree=false
   }
  }
  if(hasResting)return allRestingFree
  return !!resident.group&&resident.replacement.includes('Free')&&!hasInactive&&!!bed.name&&bed.name!==resident.name
 }
 allDorms():MowerDormState[]{return this.groupDorms.length===0?this.dorms.slice():[...this.dorms,...this.groupDorms]}
 recoveryDorm(bed:MowerDormState,name:string):boolean {
  if(this.groupDorms.length>0&&this.groupDorms.includes(bed))return this._recoveryGroupDorm(bed,name)
  if(!this.dorms.includes(bed))return false
  return this._recoveryRegularDorm(bed,name)
 }
 restMoodComplete(name:string):boolean {const op=this.operators[name],mood=mowerDormCandidateMood(this,name);return !!op&&op.restMoodLimit&&mood!==undefined&&(mood>=op.upperLimit||this.alpha&&!op.currentRoom&&op.restMoodReleaseLimit===op.upperLimit)}
 freeRoomExcluded(name:string):boolean {const op=this.operators[name];return this.alpha&&this.isFreeRoomExcludedName(name)&&!!op&&!op.workaholic&&!this.isFreeBlacklisted(name)&&!this.restMoodComplete(name)}
 replacementExhausted(name:string,owner?:MowerOperatorState):boolean{
  const op=this.operators[name]
  if(op?.workaholic||owner?.room.startsWith('dorm'))return false
  if(owner){
   const candidates=owner.multiGroup?mowerSharedReplacements(owner,mowerRestingBindingGroups(this,owner)):owner.replacement
   let ordinaryCount=0,firstOrdinary=''
   for(let i=0;i<candidates.length;i++){
    const c=candidates[i]!
    if(c!=='Free'&&!isTradeRunOrderOperator(c)){
     if(ordinaryCount===0){firstOrdinary=c;ordinaryCount=1}
     else if(c!==firstOrdinary){ordinaryCount=2;break}
    }
   }
   if(ordinaryCount===1&&firstOrdinary===name)return false
  }
  const mood=mowerDormCandidateMood(this,name)
  return !!op&&mood!==undefined&&mood<=op.lowerLimit
 }
 /** Keep card observations local to a query; runtime state remains cloneable. */
 replacementCandidates(op:MowerOperatorState):string[]{
  return mowerReplacementCandidates(op,this.operators,this.policy,this.nowMicros,this.alpha?{mood:name=>mowerDormCandidateMood(this,name),exhausted:(name,owner)=>this.replacementExhausted(name,owner),complete:name=>this.restMoodComplete(name)}:undefined)
 }
 idleRestChecked(name:string):boolean {const op=this.operators[name],checked=op?.idleRestCheck;return !!op&&!op.currentRoom&&!!checked&&checked[0]>=op.upperLimit&&checked[1]===op.mood&&checked[2]===op.timeStampMicros}
 stopIdleDormSearch():void {if(!this.idleDormSearchExhausted){this.idleDormSearchExhausted=true;this.idleDormSearchStoppedAtMicros=this.nowMicros}}
 refreshIdleDormSearch(reason?:string,names?:Set<string>):boolean {
  if(!reason&&(!this.idleDormSearchExhausted||this.idleDormSearchStoppedAtMicros===undefined||this.nowMicros-this.idleDormSearchStoppedAtMicros<toMowerMicros(1)))return false
  this.idleDormSearchExhausted=false;this.idleDormSearchStoppedAtMicros=undefined
  this.idleDormRefreshEpoch++
  if(!names){
   this.dormMoodEstimates.clear()
   const list=this.operatorList()
   for(let i=0;i<list.length;i++){const op=list[i]!;op.dormMoodFallback='';op.dormMoodPeers={};op.idleRestCheck=undefined}
  }else{
   for(const name of names){this.dormMoodEstimates.delete(name);const op=this.operators[name];if(op){op.dormMoodFallback='';op.dormMoodPeers={};op.idleRestCheck=undefined}}
  }
  return true
 }
 skipIdleDormRelease(name:string):boolean {
  if(this.alpha){const op=this.operators[name];return this.freeRoomExcluded(name)||!!(this.freeRoom&&op?.isResting()&&op.dormMoodFallback===op.currentRoom&&!this.isFreeBlacklisted(name)&&!op.workaholic&&hasRestingMood(op,this.nowMicros)&&restingMood(op,this.nowMicros)>=op.upperLimit&&!op.restMoodLimit)}
  if(this.policy.experimentalDormLogic)throw new Error('Experimental dorm exclusions are not yet ported');return false
 }
}
