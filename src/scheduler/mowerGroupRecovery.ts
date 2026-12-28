import {mowerDormCandidateMood,mowerSchedulingMoodObservation} from './mowerAlphaCandidates'
import {mowerForcedWorkGroups,mowerForcedWorkReturn} from './mowerBackupGroupTasks'
import {type MowerOperatorState} from './mowerOperatorState'
import type {MowerSchedulingData} from './mowerSchedulingData'
import {toMowerMicros,roundMowerMicros,MowerTask,MOWER_TASK_TYPES as T} from './mowerTaskQueue'
import {mowerArrangementGroupTransitions} from './mowerSharedGroups'
import {alphaDormMinutes} from './mowerAlphaTaskProtection'
import type {MowerTaskSchedulingOptions} from './mowerTaskScheduling'

export function mowerRecoveryMoodComplete(data:MowerSchedulingData,op:MowerOperatorState|undefined):boolean {
 const mood=op?mowerDormCandidateMood(data,op.name):undefined
 return !!op&&mood!==undefined&&mood>=op.upperLimit
}
export function mowerObservedRecoveryDeadline(data:MowerSchedulingData,op:MowerOperatorState):number|undefined {
 const bed=data.getDormByName(op.name)?.[1]
 if(bed)return bed.timeMicros
 const observed=op.dormRecoveryObservation
 if(!observed||op.moodIsPrediction||observed[0]!==op.currentRoom||observed[1]!==op.currentIndex||observed[2]!==op.timeStampMicros)return undefined
 return op.mood<24?observed[2]+roundMowerMicros((op.upperLimit-op.mood)*(observed[3]-observed[2])/(24-op.mood)):observed[3]
}
/** Work primaries participating in group recovery, excluding standby and personal rest. */
export function mowerGroupRecoveryWorkers(data:MowerSchedulingData,group:string):MowerOperatorState[]{
 const workers:MowerOperatorState[]=[]
 for(const name of data.shiftGroupMembersReadonly(group)){
  const op=data.operators[name]!
  if(op.isHigh()&&!op.room.startsWith('dorm')&&!op.workaholic&&!op.independentRest&&(!op.shiftGroup||op.shiftGroup===group)&&!data.canStandby(op)&&(op.isResting()||!op.currentRoom))workers.push(op)
 }
 return workers
}
function completedAt(data:MowerSchedulingData,op:MowerOperatorState):number|undefined {
 if(mowerRecoveryMoodComplete(data,op)||!op.currentRoom&&!op.moodIsPrediction&&data.restMoodComplete(op.name))return data.nowMicros
 return mowerObservedRecoveryDeadline(data,op)
}
/** The extra-wait cap limits only the gap wait; explicit full recovery remains binding. */
export function mowerGroupRecoveryDeadline(data:MowerSchedulingData,group:string):{requiredNames:string[];timeMicros:number|undefined}{
 const workers=mowerGroupRecoveryWorkers(data,group),excluded=data.groupMoodGapExclusions.includes(group)
 if(excluded){delete data.groupRecoveryFullMembers[group];delete data.groupRecoveryReturnMicros[group]}
 const previous=data.groupRecoveryFullMembers[group],checkGap=!excluded&&(!!previous||data.groupRestInFullOnMoodGap)
 const gapWorkers:{op:MowerOperatorState;due:number|undefined}[]=[],requiredNames:string[]=[]
 let timeMicros:number|undefined,first=Infinity,last=-Infinity,known=0
 // All deadlines in this decision share the same observation and bed positions.
 for(const op of workers){
  const anchor=checkGap&&data.isGroupShiftAnchor(op)
  if(!anchor&&!op.restInFull)continue
  const due=completedAt(data,op)
  if(op.restInFull){
   requiredNames.push(op.name)
   if(due!==undefined)timeMicros=Math.max(timeMicros??data.nowMicros,due)
  }
  if(anchor){
   gapWorkers.push({op,due})
   if(due!==undefined){first=Math.min(first,due);last=Math.max(last,due);known++}
  }
 }
 if(!previous&&!(known>1&&last-first>toMowerMicros(data.groupMoodGapThresholdMinutes/60)))return {requiredNames,timeMicros}

 const gapNames:string[]=[]
 let priority=-1,earliest:number|undefined,latest:number|undefined,unknown=false
 for(const {op,due} of gapWorkers){
  // Select the resident class before comparing deadlines. An unknown high
  // priority resident does not transfer the ordinary lead to a lower class.
  const resident=op.isResting(),rank=resident?(op.restingPriority==='high'?2:1):0
  if(rank>priority){priority=rank;earliest=due}
  else if(rank===priority&&due!==undefined)earliest=Math.min(earliest??due,due)
  if(previous&&!resident&&!previous.includes(op.name))continue
  gapNames.push(op.name)
  if(due===undefined)unknown=true
  else latest=Math.max(latest??due,due)
 }
 data.groupRecoveryFullMembers[group]=gapNames
 if(!gapNames.length)return {requiredNames,timeMicros}
 if(data.groupRecoveryReturnMicros[group]===undefined&&earliest!==undefined)data.groupRecoveryReturnMicros[group]=Math.max(data.nowMicros,earliest-toMowerMicros(8/60))
 const anchor=data.groupRecoveryReturnMicros[group]
 const cap=data.groupMoodGapMaxExtraWaitHours>0&&anchor!==undefined?anchor+toMowerMicros(data.groupMoodGapMaxExtraWaitHours):undefined
 if(cap===undefined||data.nowMicros<cap)for(const name of gapNames)if(!requiredNames.includes(name))requiredNames.push(name)
 // Native ae9fc322 keeps known deadlines and still requires members awaiting a read.
 const gapDue=cap===undefined?latest:unknown||latest===undefined?cap:Math.min(latest,cap)
 if(gapDue!==undefined)timeMicros=Math.max(timeMicros??data.nowMicros,gapDue)
 return {requiredNames,timeMicros}
}

/** Actual recovery may finish within the existing room-operation allowance. */
export function mowerRecoveryReady(data:MowerSchedulingData,op:MowerOperatorState|undefined,options:MowerTaskSchedulingOptions={}):boolean {
 if(!op)return false
 if(mowerRecoveryMoodComplete(data,op))return true
 if(op.moodIsPrediction||op.timeStampMicros===undefined||!Number.isFinite(op.mood)||op.mood<0||op.mood>24)return false
 const observation=mowerSchedulingMoodObservation(data,op.name)
 if(observation&&observation[1]>op.timeStampMicros)return false
 if(!op.currentRoom&&data.restMoodComplete(op.name))return true
 if(!op.isResting())return false
 const due=mowerObservedRecoveryDeadline(data,op)
 return due!==undefined&&due>data.nowMicros&&due-data.nowMicros<=toMowerMicros(alphaDormMinutes(op.currentRoom,options)/60)
}

/** Split only untouched ordinary rooms with no shared occupants or group dependencies. */
export function splitMowerRecoveryTask(data:MowerSchedulingData,task:MowerTask,pending:MowerTask[],unfinished:Iterable<string>):void {
 if(![T.SHIFT_ON,T.SELF_CORRECTION,T.RE_ORDER].includes(task.type)||task.metadata||task.arrangementStarted||task.backupShiftActive||task.backupExplicitSlots.size||task.backupRefreshRules||task.productShiftLocked||task.exhaustSupport||task.ordinaryCoordination||task.preferredReplacementRestore||task.dormRecoveryRestore.length||task.arrangementRetryRoom||task.backupShiftIntent!==undefined||task.backupShiftConditions!==undefined)return
 const resources=(names:Iterable<string>)=>{
  const result=new Set<string>()
  for(const name of names){const op=data.operators[name];if(!op)continue;result.add('operator:'+name);for(const group of op.multiGroup?op.groupBindings.map(binding=>binding.group):[op.group])if(group)result.add('group:'+group)}
  return result
 }
 const involved=new Map<string,Set<string>>()
 for(const [room,row] of Object.entries(task.plan)){
  const names=new Set<string>()
  row.forEach((name,index)=>{if(name==='Current')return;names.add(name);const occupant=data.currentOperator(room,index);if(occupant)names.add(occupant.name);const owner=data.plan[room]?.[index];if(owner)names.add(owner)})
  involved.set(room,resources(names))
 }
 const blocked=new Set<string>(),related=resources(unfinished)
 for(;;){const connected=[...involved].filter(([room,names])=>!blocked.has(room)&&[...names].some(name=>related.has(name)));if(!connected.length)break;for(const [room,names] of connected){blocked.add(room);for(const name of names)related.add(name)}}
 if(!blocked.size)return
 const independent=Object.fromEntries(Object.entries(task.plan).filter(([room])=>!blocked.has(room)).map(([room,row])=>[room,[...row]]))
 if(!Object.keys(independent).length)return
 const sibling=new MowerTask({time:task.time,type:task.type,plan:independent});sibling.derivedCorrection=task.derivedCorrection;sibling.correctionSkipDorm=task.correctionSkipDorm
 const siblingNames=new Set(Object.values(independent).flat())
 sibling.recoveryPositionVersions=Object.fromEntries(Object.entries(task.recoveryPositionVersions).filter(([name])=>siblingNames.has(name)))
 task.plan=Object.fromEntries(Object.entries(task.plan).filter(([room])=>blocked.has(room)))
 task.groupShiftTransitions=mowerArrangementGroupTransitions(data,task.plan)
 pending.push(sibling)
}

export function mowerUnfinishedReturnMembers(data:MowerSchedulingData,task:MowerTask,options:MowerTaskSchedulingOptions={}):Set<string>{
 const required=new Set<string>()
 const working=mowerForcedWorkGroups(data)
 for(const [room,row] of Object.entries(task.plan))if(!room.startsWith('dorm'))row.forEach((name,index)=>{
  if(task.backupExplicitSlots.has(room+'\0'+index))return
  const op=data.operators[name];if(!op||op.room!==room||op.index!==index||op.currentRoom!==''&&!op.isResting())return
  if(working.size&&mowerForcedWorkReturn(data,name,working))return
  if(op.restInFull&&!op.workaholic)required.add(name)
  if(op.group)for(const member of mowerGroupRecoveryDeadline(data,op.group).requiredNames)required.add(member)
 })
 return new Set([...required].filter(name=>!mowerRecoveryReady(data,data.operators[name],options)))
}
