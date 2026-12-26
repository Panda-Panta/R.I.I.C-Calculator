// Port of _group_shift_predecessors, Mower alpha ae9fc322 (MIT).
// Started arrangements own their groups, named positions and actual occupants.
import {alphaPosition} from './mowerAlphaDorm'
import {mowerRetainedRecoveryMayReturn} from './mowerRetainedRecovery'
import type {MowerSchedulingData} from './mowerSchedulingData'
import {mowerArrangementGroupTransitions} from './mowerSharedGroups'
import type {MowerTask,MowerTaskPlan} from './mowerTaskQueue'

export interface MowerGroupPredecessorOptions {
 protectedNames?:ReadonlySet<string>
 suppressFacilityArrangement?:(plan:MowerTaskPlan)=>void
}
type Footprint={groups:Set<string>;slots:Set<string>;names:Set<string>}
const hasKeys=(obj:Record<string,unknown>|undefined):boolean=>{
 if(!obj)return false
 for(const _ in obj)return true
 return false
}
function clonePlan(plan:MowerTaskPlan):MowerTaskPlan {
 const out:MowerTaskPlan={}
 for(const room in plan)out[room]=plan[room]!.slice()
 return out
}
function footprint(data:MowerSchedulingData,input:MowerTaskPlan,shifts:Record<string,boolean>,options:MowerGroupPredecessorOptions):Footprint {
 const suppress=options.suppressFacilityArrangement
 let plan:MowerTaskPlan
 const groups=new Set<string>()
 if(suppress){
  plan=clonePlan(input)
  const hasShifts=hasKeys(shifts)
  const original=hasShifts?mowerArrangementGroupTransitions(data,plan):undefined
  suppress(plan)
  if(!hasKeys(plan))return {groups,slots:new Set<string>(),names:new Set<string>()}
  if(hasShifts){
   const remaining=mowerArrangementGroupTransitions(data,plan)
   for(const group in shifts){if(!(group in original!)||group in remaining)groups.add(group)}
  }
 }else{
  plan=input
  if(!hasKeys(plan))return {groups,slots:new Set<string>(),names:new Set<string>()}
  for(const group in shifts)groups.add(group)
 }
 const slots=new Set<string>(),names=new Set<string>()
 for(const room in plan){
  const row=plan[room]!
  for(let index=0;index<row.length;index++){
   const name=row[index]!
   if(name!=='Current'){
    slots.add(alphaPosition(room,index))
    const cur=data.currentOperator(room,index)
    if(cur)names.add(cur.name)
    if(name!=='Free'&&name!=='')names.add(name)
   }
  }
 }
 if(groups.size&&data.hasMultiGroup()){
  const ops=data.operatorList(),protectedNames=options.protectedNames
  for(let i=0;i<ops.length;i++){
   const op=ops[i]!
   if(!op.multiGroup||(protectedNames&&protectedNames.has(op.name)))continue
   const bindings=op.groupBindings
   let matched=false
   for(let j=0;j<bindings.length;j++){if(groups.has(bindings[j]!.group)){matched=true;break}}
   if(!matched)continue
   names.add(op.name)
   const pos=alphaPosition(op.room,op.index)
   if(!slots.has(pos)){
    slots.add(pos)
    const cur=data.currentOperator(op.room,op.index)
    if(cur)names.add(cur.name)
   }
  }
 }
 return {groups,slots,names}
}
function intersects(left:Set<string>,right:Set<string>):boolean {
 if(!left.size||!right.size)return false
 const [smaller,larger]=left.size<=right.size?[left,right]:[right,left]
 for(const value of smaller)if(larger.has(value))return true
 return false
}

/** Returns real task identities; their completion/removal, rather than clock time, releases admission. */
export function mowerGroupShiftPredecessors(data:MowerSchedulingData,task:MowerTask,plan:MowerTaskPlan,transitions:Record<string,boolean>,pending:readonly MowerTask[],options:MowerGroupPredecessorOptions={}):MowerTask[] {
 let hasCandidate=false
 for(let i=0;i<pending.length;i++){
  const previous=pending[i]!
  if(previous!==task&&hasKeys(previous.groupShiftExpected)){hasCandidate=true;break}
 }
 if(!hasCandidate)return []
 const desired=footprint(data,plan,transitions,options),predecessors:MowerTask[]=[]
 const ops=data.operators,dataPlan=data.plan
 for(let i=0;i<pending.length;i++){
  const previous=pending[i]!
  const expected=previous.groupShiftExpected
  if(previous===task||!hasKeys(expected))continue
  const arrangement=clonePlan(previous.plan)
  for(const slot in expected){
   const name=expected![slot]!
   const separator=slot.lastIndexOf('\0'),room=slot.slice(0,separator),index=Number(slot.slice(separator+1))
   if(!Number.isInteger(index)||index<0)continue
   const row=arrangement[room]??=Array(Math.max(dataPlan[room]?.length??0,index+1)).fill('Current')
   while(row.length<=index)row.push('Current')
   row[index]=name
  }
  const owned=footprint(data,arrangement,previous.groupShiftTransitions,options)
  for(const group in transitions){
   if(transitions[group]||!mowerRetainedRecoveryMayReturn(data,previous,group))continue
   owned.groups.delete(group)
   const members=data.shiftGroupMembersReadonly(group)
   for(let j=0;j<members.length;j++){
    const name=members[j]!
    owned.names.delete(name)
    const op=ops[name];if(!op)continue
    owned.slots.delete(alphaPosition(op.room,op.index));owned.slots.delete(alphaPosition(op.currentRoom,op.currentIndex))
   }
  }
  if(intersects(desired.groups,owned.groups)||intersects(desired.slots,owned.slots)||intersects(desired.names,owned.names))predecessors.push(previous)
 }
 return predecessors
}

export class MowerGroupPredecessorBlocked extends Error {
 override name='MowerGroupPredecessorBlocked'
 constructor(readonly predecessors:readonly MowerTask[]){super('前序换班尚未完成实测确认，保留原任务等待前序完成')}
}
