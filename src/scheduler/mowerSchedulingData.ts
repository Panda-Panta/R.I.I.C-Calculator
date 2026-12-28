import type {BackupGroupState} from './backupGroups'
import {compileMowerOrdinaryRoster,type MowerOrdinaryRoster} from './mowerOrdinaryRoster'
import {mowerNormalRestGroups} from '../domain/mowerRosterRules'
import {mowerDormCandidateMood,mowerDormCandidateMoodForOp} from './mowerDormMood'
import type {MowerBackupGroupTask} from '../domain/mowerBackupGroupTasks'
import {isMowerRunOrderOperator,isTradeRunOrderOperator} from '../domain/shiftRunPolicy'
import {mowerRestingBindingGroups,mowerSharedReplacements,mowerSameGroupPrimaryReplacement} from './mowerSharedGroups'
// Decision state for the pinned Mower port. Reservations do not imply physical occupancy.
// Source: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
import {MowerOperatorState,OPERATOR_OWNER,EMPTY_DORM_MOOD_PEERS,cloneOperatorForOwner,mowerOperatorConstructEpoch,mowerReplacementCandidates,hasRestingMood,restingMood,type MowerMoodPolicy,type MowerOperatorOwner} from './mowerOperatorState'
import {type MowerTaskPlan,toMowerMicros} from './mowerTaskQueue'
export interface MowerDateTimeValue {timeMicros:number}
export class MowerDormState {
 constructor(public position:[string,number],public name='',public timeMicros?:number,public autoFree=false){}
 reset(){this.name='';this.timeMicros=undefined}
}
export interface RoomPositionBucket {epoch:number;first:(MowerOperatorState|undefined)[];last:(string|undefined)[]}
interface RoomPositionReader {get(room:string):RoomPositionBucket|undefined}
interface PosIndexView {byRoom:Record<string,RoomPositionBucket|undefined>;epoch:number;hasCollision:boolean}
interface PosRoomBucketsView {byRoom:RoomPositionReader;epoch:number}
interface DormPosEntry {entry:[number,MowerDormState];isGroup:boolean;next:DormPosEntry|undefined}
interface DormPosIndex {dorms:MowerDormState[];dormsLen:number;groupDorms:MowerDormState[];groupDormsLen:number;byRoom:Record<string,(DormPosEntry|undefined)[]|undefined>}
interface ArraySetCache {arr:readonly string[];len:number;set:Set<string>}
type RosterRole='primary'|'workers'|'exhaust'|'multi'
interface RosterOrdinals extends Record<RosterRole,number[]> {groups:string[];ordinary?:MowerOrdinaryRoster}
// A projection clones operators in registration order. Share only ordinals,
// never a reference to a different projection's mutable operator.
function compileRosterOrdinals(ops:readonly MowerOperatorState[]):RosterOrdinals {
 const primary:number[]=[],workers:number[]=[],exhaust:number[]=[],multi:number[]=[]
 const groups=new Set<string>()
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(op.operatorType==='high'){
   primary.push(i)
   if(!op.room.startsWith('dorm'))workers.push(i)
  }
  if(op.exhaustRequire)exhaust.push(i)
  if(op.multiGroup){
   multi.push(i)
   for(const binding of op.groupBindings)if(binding.group)groups.add(binding.group)
  }else if(op.group)groups.add(op.group)
 }
 return {primary,workers,exhaust,multi,groups:[...groups]}
}
interface SchedulingDataCache {
 privateRoster:boolean
 ordinals:RosterOrdinals|undefined
 roles:Partial<Record<RosterRole,readonly MowerOperatorState[]>>|undefined
 pendingArrival:MowerOperatorState|undefined
 opList:MowerOperatorState[]
 syncedConstructEpoch:number
 posByRoom:Record<string,RoomPositionBucket|undefined>
 posByRoomReader:RoomPositionReader|undefined
 posRoomBucketsView:PosRoomBucketsView|undefined
 posIndexView:PosIndexView
 posIndexDirty:boolean
 posHasCollision:boolean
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
const EMPTY_STRING_SET:ReadonlySet<string>=new Set()
const EMPTY_STRING_ARRAY:readonly string[]=[]
const EMPTY_OPS:readonly MowerOperatorState[]=[]
const EMPTY_PENDING_TRANSITIONS:Record<string,boolean>=Object.freeze({})
const DATA_FAST_CLONE=Symbol('MowerSchedulingData.cloneForProjection')
const LINEAR_NAME_LIMIT=4
let dataCloneSource:MowerSchedulingData|undefined
function cachedArrayHas(arr:readonly string[],name:string,cache:ArraySetCache|undefined,save:(next:ArraySetCache)=>void):boolean {
 const len=arr.length
 if(len===0)return false
 if(len<=LINEAR_NAME_LIMIT){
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
 policy?:Partial<MowerMoodPolicy>;freeRoom?:boolean;powerPlantCount?:number;planConditions?:boolean[];backupGroup?:BackupGroupState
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
 recoveryOrderVersion:number
 /** @internal */ posMutationEpoch:number
 /** @internal */ idleDormRefreshEpoch:number
 policy:MowerMoodPolicy;freeRoom:boolean;powerPlantCount:number;planConditions:boolean[];backupGroup:BackupGroupState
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
  if((o as unknown)===DATA_FAST_CLONE){
   const src=dataCloneSource!
   dataCloneSource=undefined
   const srcCache=src[DATA_CACHE]
   const srcList=src._syncOperators()
   const len=srcList.length
   const alpha=src.alpha
   this.backupGroupTasks=src.backupGroupTasks
   this.backupExplicitTasks=src.backupExplicitTasks
   this.adjustForRunOrders=src.adjustForRunOrders
   this.dormIsolation=src.dormIsolation
   this.alpha=alpha
   this.priorityReplacement=src.priorityReplacement
   this.freeRoomExclusions=src.freeRoomExclusions
   this.dormOrder=src.dormOrder
   this.standbyNames=src.standbyNames
   this.plan=src.plan
   const srcOps=src.operators
   // The simulator only appends freshly constructed registrations. Switching
   // plans replaces the data instance. Keep deletion checks for open rosters.
   const openRoster=!srcCache.privateRoster
   const newOps:Record<string,MowerOperatorState>=Object.create(null)
   const newOpList=new Array<MowerOperatorState>(len)
   const byRoom:Record<string,RoomPositionBucket|undefined>=Object.create(null)
   let outLen=0
   let deletedAny=false
   for(let i=0;i<len;i++){
    const orig=srcList[i]!
    const name=orig.name
    if(openRoster&&srcOps[name]!==orig){deletedAny=true;continue}
    const cloned=cloneOperatorForOwner(orig,this,alpha)
    newOps[name]=cloned
    newOpList[outLen++]=cloned
   }
   if(deletedAny)newOpList.length=outLen
   this.operators=newOps
   const srcDorms=src.dorms
   const dormsLen=srcDorms.length
   const newDorms=new Array<MowerDormState>(dormsLen)
   for(let i=0;i<dormsLen;i++){const b=srcDorms[i]!;newDorms[i]=new MowerDormState(b.position,b.name,b.timeMicros,b.autoFree)}
   this.dorms=newDorms
   this.nowMicros=src.nowMicros
   this.partyTime=src.partyTime
   this.runOrderRooms=src.runOrderRooms
   this.recoveryOrderVersion=0
   this.posMutationEpoch=0
   this.idleDormRefreshEpoch=0
   this.policy=src.policy
   this.freeRoom=src.freeRoom
   this.powerPlantCount=src.powerPlantCount
   this.planConditions=src.planConditions
   this.backupGroup=src.backupGroup
   const urs:Record<string,string[]>={}
   const srcUrs=src.urgentRecoverySupporters
   for(const k in srcUrs)urs[k]=srcUrs[k]!.slice()
   this.urgentRecoverySupporters=urs
   const grfm:Record<string,string[]>={}
   const srcGrfm=src.groupRecoveryFullMembers
   for(const k in srcGrfm)grfm[k]=srcGrfm[k]!.slice()
   this.groupRecoveryFullMembers=grfm
   this.groupRecoveryReturnMicros={...src.groupRecoveryReturnMicros}
   const srcGroupDorms=src.groupDorms
   const groupDormsLen=srcGroupDorms.length
   let newGroupDorms:MowerDormState[]
   if(groupDormsLen===0){
    newGroupDorms=[]
   }else{
    newGroupDorms=new Array<MowerDormState>(groupDormsLen)
    for(let i=0;i<groupDormsLen;i++){const b=srcGroupDorms[i]!;newGroupDorms[i]=new MowerDormState(b.position,b.name,b.timeMicros)}
   }
   this.groupDorms=newGroupDorms
   this.pendingGroupTransitions=EMPTY_PENDING_TRANSITIONS
   this.groupShiftState={...src.groupShiftState}
   this.groupMoodGapThresholdMinutes=src.groupMoodGapThresholdMinutes
   this.groupRestInFullOnMoodGap=src.groupRestInFullOnMoodGap
   this.groupMoodGapMaxExtraWaitHours=src.groupMoodGapMaxExtraWaitHours
   this.groupMoodGapExclusions=src.groupMoodGapExclusions.length?src.groupMoodGapExclusions.slice():[]
   this.mergeIntervalMinutes=src.mergeIntervalMinutes
   this.waitingRecoveryNames=src.waitingRecoveryNames
   this.busyRestingNames=src.busyRestingNames
   this.excludedCandidates=src.excludedCandidates
   this.restingPriorityNames=src.restingPriorityNames
   this.freeBlacklist=src.freeBlacklist
   this.recentShiftOnByRestUnit=src.recentShiftOnByRestUnit
   this.unregisteredIdleNames=src.unregisteredIdleNames
   this.dormMoodEstimates=src.dormMoodEstimates.size?new Map(src.dormMoodEstimates):src.dormMoodEstimates
   this.idleDormSearchExhausted=src.idleDormSearchExhausted
   this.idleDormSearchStoppedAtMicros=src.idleDormSearchStoppedAtMicros
   this.reservedProductReplacements=src.reservedProductReplacements
   this.reservedProductBeds=src.reservedProductBeds
   this.emergencyDormAgents=src.emergencyDormAgents
   const canShareOpCaches=!deletedAny&&srcCache.opList!==undefined&&srcCache.opList.length===len
   this[DATA_CACHE]={
    privateRoster:srcCache.privateRoster,
    ordinals:canShareOpCaches?srcCache.ordinals:undefined,
    roles:undefined,
    pendingArrival:undefined,
    opList:newOpList,
    syncedConstructEpoch:mowerOperatorConstructEpoch,
    posByRoom:byRoom,
    posByRoomReader:undefined,
    posRoomBucketsView:undefined,
    // A projection may finish without a position query. Index its final positions
    // on first read, using the same first/last and collision rules as a rebuild.
    posIndexView:{byRoom,epoch:0,hasCollision:false},
    posIndexDirty:true,
    posHasCollision:false,
    posEpoch:0,
    dormPosIndex:undefined,
    groupCache:canShareOpCaches?srcCache.groupCache:undefined,
    shiftGroupCache:canShareOpCaches?srcCache.shiftGroupCache:undefined,
    hasMultiGroup:canShareOpCaches?srcCache.hasMultiGroup:false,
    referencedReplacements:canShareOpCaches?srcCache.referencedReplacements:undefined,
    freeBlacklist:srcCache.freeBlacklist,
    restingPriority:srcCache.restingPriority,
    standbyNames:srcCache.standbyNames,
    priorityReplacement:srcCache.priorityReplacement,
    freeRoomExclusions:srcCache.freeRoomExclusions,
   }
   return
  }
  this.backupGroupTasks=o.backupGroupTasks??[]
  this.backupExplicitTasks=o.backupExplicitTasks??[]
  this.adjustForRunOrders=o.adjustForRunOrders
  this.dormIsolation=o.dormIsolation?.length?o.dormIsolation.map(group=>group.slice()):[]
  const alpha=o.alpha??false
  this.alpha=alpha
  this.priorityReplacement=o.priorityReplacement??[]
  this.freeRoomExclusions=o.freeRoomExclusions??[]
  this.dormOrder=o.dormOrder??[]
  this.standbyNames=o.standbyNames??[]
  this.plan=o.plan
  this.operators=o.operators
  this.dorms=o.dorms
  this.nowMicros=o.nowMicros
  this.partyTime=o.partyTime
  this.runOrderRooms=o.runOrderRooms??{}
  this.recoveryOrderVersion=0
  this.posMutationEpoch=0
  this.idleDormRefreshEpoch=0
  const initialOps:MowerOperatorState[]=[]
  const byRoom:Record<string,RoomPositionBucket|undefined>=Object.create(null)
  let hasCollision=false
  const ops=this.operators
  for(const key in ops){
   const op=ops[key]
   if(!op)continue
   op.alpha=alpha
   op[OPERATOR_OWNER]=this
   initialOps.push(op)
   const cr=op.currentRoom
   if(cr){
    const ci=op.currentIndex
    if(ci>=0){
     let bucket=byRoom[cr]
     if(bucket===undefined){
      bucket={epoch:1,first:[],last:[]}
      byRoom[cr]=bucket
     }
     if(bucket.first[ci]===undefined)bucket.first[ci]=op
     else hasCollision=true
     bucket.last[ci]=op.name
    }
   }
  }
  this.policy={restingThreshold:.65,rescueThreshold:.75,experimentalDormLogic:false,...o.policy,alpha}
  if(o.policy?.groupRestingThresholds)this.policy.groupRestingThresholds={...o.policy.groupRestingThresholds}
  this.freeRoom=o.freeRoom??false
  this.powerPlantCount=o.powerPlantCount??2
  this.planConditions=o.planConditions??[]
  this.backupGroup=o.backupGroup??'default'
  const urs:Record<string,string[]>={}
  if(o.urgentRecoverySupporters)for(const k in o.urgentRecoverySupporters)urs[k]=o.urgentRecoverySupporters[k]!.slice()
  this.urgentRecoverySupporters=urs
  const grfm:Record<string,string[]>={}
  if(o.groupRecoveryFullMembers)for(const k in o.groupRecoveryFullMembers)grfm[k]=o.groupRecoveryFullMembers[k]!.slice()
  this.groupRecoveryFullMembers=grfm
  this.groupRecoveryReturnMicros=o.groupRecoveryReturnMicros?{...o.groupRecoveryReturnMicros}:{}
  if(o.groupDorms){
   this.groupDorms=o.groupDorms
  }else{
   const gd:MowerDormState[]=[]
   for(let i=0;i<initialOps.length;i++){
    const op=initialOps[i]!
    if(!op.group||op.room.charCodeAt(0)!==100||!op.room.startsWith('dorm'))continue
    let matched=false
    if(op.multiGroup){
     const bindings=op.groupBindings
     for(let j=0;j<bindings.length;j++){
      const b=bindings[j]!,rep=b.replacement
      if(rep.includes('Free'))continue
      for(let k=0;k<rep.length;k++){
       const name=rep[k]!
       if(mowerSameGroupPrimaryReplacement(this,op,name,b.group)&&!ops[name]!.room.startsWith('dorm')){matched=true;break}
      }
      if(matched)break
     }
    }else{
     const rep=op.replacement
     if(!rep.includes('Free')){
      for(let k=0;k<rep.length;k++){
       const name=rep[k]!
       if(mowerSameGroupPrimaryReplacement(this,op,name,op.group)&&!ops[name]!.room.startsWith('dorm')){matched=true;break}
      }
     }
    }
    if(matched)gd.push(new MowerDormState([op.room,op.index]))
   }
   this.groupDorms=gd
  }
  this.pendingGroupTransitions=o.pendingGroupTransitions?{...o.pendingGroupTransitions}:{}
  this.groupShiftState=o.groupShiftState?{...o.groupShiftState}:{}
  this.groupMoodGapThresholdMinutes=o.groupMoodGapThresholdMinutes??60
  this.groupRestInFullOnMoodGap=o.groupRestInFullOnMoodGap??true
  this.groupMoodGapMaxExtraWaitHours=o.groupMoodGapMaxExtraWaitHours??0
  this.groupMoodGapExclusions=o.groupMoodGapExclusions?.length?o.groupMoodGapExclusions.slice():[]
  this.mergeIntervalMinutes=o.mergeIntervalMinutes??10
  this.waitingRecoveryNames=o.waitingRecoveryNames?.size?new Set(o.waitingRecoveryNames):new Set()
  this.busyRestingNames=o.busyRestingNames??new Set()
  this.excludedCandidates=o.excludedCandidates??new Set()
  this.restingPriorityNames=o.restingPriorityNames??[]
  this.freeBlacklist=o.freeBlacklist??[]
  this.recentShiftOnByRestUnit=o.recentShiftOnByRestUnit??new Map()
  this.unregisteredIdleNames=o.unregisteredIdleNames??[]
  this.dormMoodEstimates=o.dormMoodEstimates?.size?new Map(o.dormMoodEstimates):new Map()
  this.idleDormSearchExhausted=o.idleDormSearchExhausted??false
  this.idleDormSearchStoppedAtMicros=o.idleDormSearchStoppedAtMicros
  this.reservedProductReplacements=o.reservedProductReplacements??new Set()
  this.reservedProductBeds=o.reservedProductBeds??new Map()
  this.emergencyDormAgents=o.emergencyDormAgents??new Set()
  this[DATA_CACHE]={
   privateRoster:false,
   ordinals:undefined,
   roles:undefined,
   pendingArrival:undefined,
   opList:initialOps,
   syncedConstructEpoch:mowerOperatorConstructEpoch,
   posByRoom:byRoom,
   posByRoomReader:undefined,
   posRoomBucketsView:undefined,
   posIndexView:{byRoom,epoch:1,hasCollision},
   posIndexDirty:false,
   posHasCollision:hasCollision,
   posEpoch:1,
   dormPosIndex:undefined,
   groupCache:undefined,
   shiftGroupCache:undefined,
   hasMultiGroup:false,
   referencedReplacements:undefined,
   freeBlacklist:undefined,
   restingPriority:undefined,
   standbyNames:undefined,
   priorityReplacement:undefined,
   freeRoomExclusions:undefined,
  }
  if(alpha)for(const op of initialOps){
   if(!op.multiGroup||op.room.startsWith('dorm'))continue
   const normal=mowerNormalRestGroups(op.groupBindings.map(b=>b.group),group=>initialOps.some(owner=>
    !owner.room.startsWith('dorm')&&(owner.multiGroup||owner.group===group)&&mowerSameGroupPrimaryReplacement(this,owner,op.name,group)))
   op.shiftGroup=normal.length===1&&normal[0]||undefined
   if(op.shiftGroup){op.group=op.shiftGroup;op.replacement=op.replacementsForGroup(op.group).slice()}
  }
 }
 /** @internal Only the built-in simulator owns its operator records exclusively. */
 _usePrivateRoster():void{this[DATA_CACHE].privateRoster=true}
 /** @internal Only the built-in clock owns all mutations of this roster. */
 _isPrivateRoster():boolean{return this[DATA_CACHE].privateRoster}
 /** @internal */ _invalidatePositionIndex():void{const c=this[DATA_CACHE];c.pendingArrival=undefined;c.posIndexDirty=true;this.posMutationEpoch++}
 /** @internal */ _onOperatorPositionChanged(op:MowerOperatorState,oldRoom:string,oldIndex:number,newRoom:string,newIndex:number):void{
  this.posMutationEpoch++
  const c=this[DATA_CACHE]
  const byRoom=c.posByRoom
  const epoch=c.posEpoch
  if(c.posIndexDirty){
   // A room setter runs before the index setter. Permit only the very next
   // move to resolve a two-way overlap. A read in between, another move,
   // a registration or any real collision still requires an ordered rebuild.
   const pending=c.pendingArrival
   if(!pending)return
   c.pendingArrival=undefined
   if(op!==pending){
    if(pending.currentRoom!==oldRoom||pending.currentIndex!==oldIndex)return
    const bucket=byRoom[oldRoom]
    if(!bucket||bucket.epoch!==epoch||bucket.first[oldIndex]!==op)return
    bucket.first[oldIndex]=pending
    bucket.last[oldIndex]=pending.name
   }
   c.posIndexDirty=false
  }else if(c.posHasCollision){c.posIndexDirty=true;return}
  else if(oldRoom&&oldIndex>=0){
   const b=byRoom[oldRoom]
   if(b!==undefined&&b.epoch===epoch){
    if(b.first[oldIndex]===op){
     b.first[oldIndex]=undefined
     b.last[oldIndex]=undefined
    }else{
     c.posIndexDirty=true
     return
    }
   }
  }
  if(newRoom&&newIndex>=0){
   let b=byRoom[newRoom]
   if(b===undefined){
    b={epoch,first:[],last:[]}
    byRoom[newRoom]=b
   }else if(b.epoch!==epoch){
    b.epoch=epoch
    b.first.length=0
    b.last.length=0
   }
   if(b.first[newIndex]===undefined){
    b.first[newIndex]=op
    b.last[newIndex]=op.name
   }else{
    c.posIndexDirty=true
    if(c.privateRoster)c.pendingArrival=op
   }
  }
 }
 /** @internal */ _invalidateGroupCache():void{const c=this[DATA_CACHE];c.groupCache=undefined;c.shiftGroupCache=undefined;c.ordinals=undefined;c.roles=undefined}
 /** @internal */ _invalidateReplacementCache():void{
  const c=this[DATA_CACHE]
  c.referencedReplacements=undefined
  // Preferred cover eligibility depends on replacement count. Leave the
  // previous ordinals intact for projections with their own replacement lists.
  c.ordinals=undefined
 }
 /** @internal */ _invalidateAllOperatorCaches():void{this._invalidateGroupCache();this._invalidateReplacementCache()}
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
  c.pendingArrival=undefined
  c.posIndexDirty=true
  this._invalidateAllOperatorCaches()
  return next
 }
 syncOperatorRegistration(op:MowerOperatorState):void{
  if(op[OPERATOR_OWNER]!==this)this._syncOperators(true)
 }
 operatorList():readonly MowerOperatorState[]{
  return this._syncOperators()
 }
 /** @internal Static ordinary roles are valid only for the owned alpha roster. */
 _ordinaryRoster():MowerOrdinaryRoster|undefined{
  const c=this[DATA_CACHE]
  if(!c.privateRoster||!this.alpha)return
  const ops=this._syncOperators()
  const ordinals=c.ordinals??=compileRosterOrdinals(ops)
  return ordinals.ordinary??=compileMowerOrdinaryRoster(this,ops)
 }
 /** @internal External callers can mutate roles in place. In that case use
  * the complete list and let the caller apply the regular live checks. */
 _roleList(role:RosterRole):readonly MowerOperatorState[]{
  const ops=this._syncOperators(),c=this[DATA_CACHE]
  if(!c.privateRoster)return ops
  const roles=c.roles??={}
  const cached=roles[role]
  if(cached)return cached
  const indices=(c.ordinals??=compileRosterOrdinals(ops))[role]
  if(!indices.length)return roles[role]=EMPTY_OPS
  const selected=new Array<MowerOperatorState>(indices.length)
  for(let i=0;i<indices.length;i++)selected[i]=ops[indices[i]!]!
  return roles[role]=selected
 }
 /** @internal Includes each binding, in original first-seen order. */
 _bindingGroups():readonly string[]|undefined{
  const c=this[DATA_CACHE]
  if(!c.privateRoster)return
  const ops=this._syncOperators()
  return (c.ordinals??=compileRosterOrdinals(ops)).groups
 }
 cloneForProjection():MowerSchedulingData{
  dataCloneSource=this
  return new MowerSchedulingData(DATA_FAST_CLONE as unknown as MowerSchedulingDataOptions)
 }
 private _ensurePosIndex():Record<string,RoomPositionBucket|undefined>{
  const list=this._syncOperators()
  const c=this[DATA_CACHE]
  if(!c.posIndexDirty)return c.posByRoom
  c.pendingArrival=undefined
  c.posIndexDirty=false
  const epoch=++c.posEpoch
  const byRoom=c.posByRoom
  let hasCollision=false
  for(let i=0;i<list.length;i++){
   const op=list[i]!
   const room=op.currentRoom
   if(!room)continue
   const idx=op.currentIndex
   if(idx<0)continue
   let bucket=byRoom[room]
   if(bucket===undefined){
    bucket={epoch,first:[],last:[]}
    byRoom[room]=bucket
   }else if(bucket.epoch!==epoch){
    bucket.epoch=epoch
    bucket.first.length=0
    bucket.last.length=0
   }
   if(bucket.first[idx]===undefined)bucket.first[idx]=op
   else hasCollision=true
   bucket.last[idx]=op.name
  }
  c.posHasCollision=hasCollision
  const view=c.posIndexView
  view.epoch=epoch
  view.hasCollision=hasCollision
  return byRoom
 }
 /** @internal Direct position index view for scheduler internals. Do not mutate. */
 _getValidPosIndex():PosIndexView{
  const c=this[DATA_CACHE]
  if(c.posIndexDirty||c.syncedConstructEpoch!==mowerOperatorConstructEpoch)this._ensurePosIndex()
  return c.posIndexView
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
 // Callers can edit any of the five arrays in place without changing its length.
 isFreeBlacklisted(name:string):boolean{const c=this[DATA_CACHE];if(!c.privateRoster)return this.freeBlacklist.includes(name);return cachedArrayHas(this.freeBlacklist,name,c.freeBlacklist,v=>{c.freeBlacklist=v})}
 isRestingPriority(name:string):boolean{const c=this[DATA_CACHE];if(!c.privateRoster)return this.restingPriorityNames.includes(name);return cachedArrayHas(this.restingPriorityNames,name,c.restingPriority,v=>{c.restingPriority=v})}
 isStandbyListed(name:string):boolean{const c=this[DATA_CACHE];if(!c.privateRoster)return this.standbyNames.includes(name);return cachedArrayHas(this.standbyNames,name,c.standbyNames,v=>{c.standbyNames=v})}
 isPriorityReplacement(name:string):boolean{const c=this[DATA_CACHE];if(!c.privateRoster)return this.priorityReplacement.includes(name);return cachedArrayHas(this.priorityReplacement,name,c.priorityReplacement,v=>{c.priorityReplacement=v})}
 isFreeRoomExcludedName(name:string):boolean{const c=this[DATA_CACHE];if(!c.privateRoster)return this.freeRoomExclusions.includes(name);return cachedArrayHas(this.freeRoomExclusions,name,c.freeRoomExclusions,v=>{c.freeRoomExclusions=v})}
 /** A speculative bed choice must not initialize policy caches on the real roster. */
 canReadDormPrioritiesWithoutCaching():boolean{
  const c=this[DATA_CACHE]
  return c.privateRoster||c.referencedReplacements!==undefined
 }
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
  if(this[DATA_CACHE].privateRoster)return cached.slice()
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
  if(this[DATA_CACHE].privateRoster)return cached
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
 posRoomBuckets():PosRoomBucketsView{
  const c=this[DATA_CACHE]
  const byRoom=!c.posIndexDirty&&c.syncedConstructEpoch===mowerOperatorConstructEpoch?c.posByRoom:this._ensurePosIndex()
  let view=c.posRoomBucketsView
  if(!view){
   let reader=c.posByRoomReader
   if(!reader){
    reader={get(room:string){return byRoom[room]}}
    c.posByRoomReader=reader
   }
   view={byRoom:reader,epoch:c.posEpoch}
   c.posRoomBucketsView=view
  }else{
   view.epoch=c.posEpoch
  }
  return view
 }
 currentOperator(room:string,index:number):MowerOperatorState|undefined{
  if(!room||index<0){
   const list=this._syncOperators()
   for(let i=0;i<list.length;i++){const op=list[i]!;if(op.currentRoom===room&&op.currentIndex===index)return op}
   return undefined
  }
  const c=this[DATA_CACHE]
  const byRoom=!c.posIndexDirty&&c.syncedConstructEpoch===mowerOperatorConstructEpoch?c.posByRoom:this._ensurePosIndex()
  const bucket=byRoom[room]
  if(bucket===undefined||bucket.epoch!==c.posEpoch)return undefined
  const op=bucket.first[index]
  if(!c.privateRoster&&op!==undefined&&this.operators[op.name]!==op){
   this._syncOperators(true)
   const b2=this._ensurePosIndex()[room]
   return b2!==undefined&&b2.epoch===c.posEpoch?b2.first[index]:undefined
  }
  return op
 }
 /** @internal Read-only view of last-write occupant names per slot (sparse/undefined for vacant). Do not mutate. */
 currentRoomLast(room:string):readonly (string|undefined)[]|undefined{
  const c=this[DATA_CACHE]
  const byRoom=!c.posIndexDirty&&c.syncedConstructEpoch===mowerOperatorConstructEpoch?c.posByRoom:this._ensurePosIndex()
  const bucket=byRoom[room]
  if(bucket===undefined||bucket.epoch!==c.posEpoch)return undefined
  const last=bucket.last,ops=this.operators
  if(c.privateRoster)return last
  for(let i=0;i<last.length;i++){
   const n=last[i]
   if(n&&!ops[n]){
    this._syncOperators(true)
    const b2=this._ensurePosIndex()[room]
    return b2!==undefined&&b2.epoch===c.posEpoch?b2.last:undefined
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
   const byRoom=!c.posIndexDirty&&c.syncedConstructEpoch===mowerOperatorConstructEpoch?c.posByRoom:this._ensurePosIndex()
   const bucket=byRoom[room]
   let last=bucket!==undefined&&bucket.epoch===c.posEpoch?bucket.last:undefined
   if(last){
    let stale=false
    const ops=this.operators
    for(let i=0;i<len;i++){
     const n=last[i]
     if(!c.privateRoster&&n&&!ops[n]){stale=true;break}
     names[i]=n??''
    }
    if(stale){
     this._syncOperators(true)
     const b2=this._ensurePosIndex()[room]
     last=b2!==undefined&&b2.epoch===c.posEpoch?b2.last:undefined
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
 /** @internal Regular dorm recovery check for a bed known to belong only to `this.dorms`. */
 _recoveryRegularDorm(bed:MowerDormState,name:string):boolean{
  const pos=bed.position,room=pos[0],index=pos[1],native=this.plan[room]?.[index]
  return native==='Free'||bed.autoFree&&name!==native&&(!this.operators[native??'']?.multiGroup||this.effectiveFreeSlot(bed))
 }
 /** @internal Fast recovery check for a bed known to belong to `this.dorms`. */
 _recoveryRegularOrGroupDorm(bed:MowerDormState,name:string):boolean{
  const gd=this.groupDorms
  if(gd.length>0&&gd.includes(bed))return this._recoveryGroupDorm(bed,name)
  return this._recoveryRegularDorm(bed,name)
 }
 /** @internal Fast recovery check for a bed known to belong to `this.groupDorms`. */
 _recoveryGroupDormBed(bed:MowerDormState,name:string):boolean{
  return this._recoveryGroupDorm(bed,name)
 }
 getDormByName(name:string):[number,MowerDormState]|undefined {
  const op=this.operators[name];if(!op)return undefined
  const room=op.currentRoom,idx=op.currentIndex
  if(!room||idx<0||room.charCodeAt(0)!==100||!room.startsWith('dorm'))return undefined
  const dorms=this.dorms,groupDorms=this.groupDorms,dormsLen=dorms.length,gdLen=groupDorms.length
  const c=this[DATA_CACHE]
  let dpi=c.dormPosIndex
  if(!dpi||dpi.dorms!==dorms||dpi.dormsLen!==dormsLen||dpi.groupDorms!==groupDorms||dpi.groupDormsLen!==gdLen){
   const byRoom:Record<string,(DormPosEntry|undefined)[]|undefined>=Object.create(null)
   const gdSet=gdLen>4?new Set(groupDorms):undefined
   const append=(br:string,bi:number,entry:[number,MowerDormState],isGroup:boolean)=>{
    let arr=byRoom[br]
    if(arr===undefined){arr=[];byRoom[br]=arr}
    const node:DormPosEntry={entry,isGroup,next:undefined}
    const existing=arr[bi]
    if(existing===undefined){arr[bi]=node}
    else{let tail=existing;while(tail.next!==undefined)tail=tail.next;tail.next=node}
   }
   for(let i=0;i<dormsLen;i++){
    const bed=dorms[i]!
    const isGroup=gdLen>0&&(gdSet!==undefined?gdSet.has(bed):groupDorms.includes(bed))
    append(bed.position[0],bed.position[1],[i,bed],isGroup)
   }
   for(let i=0;i<gdLen;i++){
    const bed=groupDorms[i]!
    append(bed.position[0],bed.position[1],[dormsLen+i,bed],true)
   }
   dpi={dorms,dormsLen,groupDorms,groupDormsLen:gdLen,byRoom}
   c.dormPosIndex=dpi
  }
  const arr=dpi.byRoom[room]
  let node=arr!==undefined?arr[idx]:undefined
  let movedInPlace=false
  while(node!==undefined){
   const bed=node.entry[1]
   if(bed.position[0]!==room||bed.position[1]!==idx){movedInPlace=true;break}
   if(node.isGroup?this._recoveryGroupDorm(bed,name):this._recoveryRegularDorm(bed,name))return node.entry
   node=node.next
  }
  if(!movedInPlace)return undefined
  // Fallback only if a bed's position tuple was mutated in place after indexing.
  for(let i=0;i<dormsLen;i++){
   const bed=dorms[i]!
   if(bed.position[0]===room&&bed.position[1]===idx&&(gdLen>0&&groupDorms.includes(bed)?this._recoveryGroupDorm(bed,name):this._recoveryRegularDorm(bed,name)))return [i,bed]
  }
  for(let i=0;i<gdLen;i++){
   const bed=groupDorms[i]!
   if(bed.position[0]===room&&bed.position[1]===idx&&this._recoveryGroupDorm(bed,name))return [dormsLen+i,bed]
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
 isGroupShiftAnchor(op:MowerOperatorState):boolean{return op.isHigh()&&op.hasNormalShift&&!op.workaholic&&!op.room.startsWith('dorm')&&!this.canStandby(op)}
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
  if(this[DATA_CACHE].privateRoster)return cached.slice()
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
  if(this[DATA_CACHE].privateRoster)return cached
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
 restMoodComplete(name:string,op=this.operators[name]):boolean {
  if(!op?.restMoodLimit)return false
  const mood=mowerDormCandidateMoodForOp(this,op,name)
  return mood!==undefined&&(mood>=op.upperLimit||this.alpha&&!op.currentRoom&&op.restMoodReleaseLimit===op.upperLimit)
 }
 freeRoomExcluded(name:string,op=this.operators[name]):boolean {return this.alpha&&this.isFreeRoomExcludedName(name)&&!!op&&!op.workaholic&&!this.isFreeBlacklisted(name)&&!this.restMoodComplete(name,op)}
 // The four Mower runners never count toward ordinary relief. An observed
 // U-Official counts unless reserved by the effective trade plan.
 isRunOrderReplacement(name:string):boolean {
  const op=this.operators[name],native=op?.nativeName??name
  return isTradeRunOrderOperator(native)&&(!op||this.excludedCandidates.has(name)||isMowerRunOrderOperator(native))
 }
 replacementExhausted(name:string,owner?:MowerOperatorState):boolean{
  const op=this.operators[name]
  if(op?.workaholic||owner?.room.startsWith('dorm'))return false
  if(owner){
   const candidates=owner.multiGroup?mowerSharedReplacements(owner,mowerRestingBindingGroups(this,owner)):owner.replacement
   let ordinaryCount=0,firstOrdinary=''
   for(let i=0;i<candidates.length;i++){
    const c=candidates[i]!
    if(c!=='Free'&&!this.isRunOrderReplacement(c)){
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
   for(let i=0;i<list.length;i++){const op=list[i]!;op.dormMoodFallback='';op.dormMoodPeers=EMPTY_DORM_MOOD_PEERS;op.idleRestCheck=undefined}
  }else{
   for(const name of names){this.dormMoodEstimates.delete(name);const op=this.operators[name];if(op){op.dormMoodFallback='';op.dormMoodPeers=EMPTY_DORM_MOOD_PEERS;op.idleRestCheck=undefined}}
  }
  return true
 }
 skipIdleDormRelease(name:string):boolean {
  if(this.alpha){const op=this.operators[name];return this.freeRoomExcluded(name)||!!(this.freeRoom&&op?.isResting()&&op.dormMoodFallback===op.currentRoom&&!this.isFreeBlacklisted(name)&&!op.workaholic&&hasRestingMood(op,this.nowMicros)&&restingMood(op,this.nowMicros)>=op.upperLimit&&!op.restMoodLimit)}
  if(this.policy.experimentalDormLogic)throw new Error('Experimental dorm exclusions are not yet ported');return false
 }
}
