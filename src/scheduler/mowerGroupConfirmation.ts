// Mower alpha ae9fc322, base_schedule.py group_shift_expected (MIT).
// Explicit execution targets outlive completed rooms; only observations confirm a shift.
import {alphaPosition,alphaDormExcluded} from './mowerDormPolicy'
import type {MowerSchedulingData} from './mowerSchedulingData'
import {commitMowerGroupShifts,mowerArrangementGroupTransitions,mowerRestingBindingGroups,mowerSharedReplacements} from './mowerSharedGroups'
import type {MowerTaskPlan} from './mowerTaskQueue'

export type MowerGroupExpectedTargets=Record<string,string>
export interface MowerGroupConfirmationTask {
 plan:MowerTaskPlan
 groupShiftTransitions:Record<string,boolean>
 groupShiftExpected?:MowerGroupExpectedTargets
 simpleDormFill?:boolean
 trainingSkippedSlots?:readonly number[]
}
export interface MowerGroupConfirmationOptions {
 /** The existing mastery/facility adapter may suppress only its protected positions. */
 suppressFacilityArrangement?:(plan:MowerTaskPlan)=>void
}
const explicit=(name:string)=>name!=='Current'&&name!=='Free'&&name!==''
function hasOwnKeys(obj:Record<string,unknown>|undefined):boolean {
 if(!obj)return false
 for(const _ in obj)return true
 return false
}
function parseIndexAfterSep(key:string,sep:number):number {
 if(key.length===sep+2){
  const c=key.charCodeAt(sep+1)
  if(c>=48&&c<=57)return c-48
 }
 return Number(key.slice(sep+1))
}
function expectedPlan(data:MowerSchedulingData,targets:MowerGroupExpectedTargets):MowerTaskPlan {
 const plan:MowerTaskPlan={},dataPlan=data.plan
 for(const key in targets){
  const sep=key.lastIndexOf('\0')
  const room=key.slice(0,sep),index=parseIndexAfterSep(key,sep),slots=dataPlan[room]
  if(!slots||!Number.isInteger(index)||index<0||index>=slots.length)continue
  let row=plan[room]
  if(!row){row=new Array<string>(slots.length).fill('Current');plan[room]=row}
  row[index]=targets[key]!
 }
 return plan
}
function targetsIn(plan:MowerTaskPlan):MowerGroupExpectedTargets {
 const out:MowerGroupExpectedTargets={}
 for(const room in plan){
  const row=plan[room]!
  for(let index=0;index<row.length;index++){
   const name=row[index]!
   if(explicit(name))out[alphaPosition(room,index)]=name
  }
 }
 return out
}
/** A fixed dorm post remains fixed even when its resident reaches a personal cap. */
function dynamicPosition(data:MowerSchedulingData,room:string,index:number,name:string,transitions:Record<string,boolean>):boolean {
 if(!room.startsWith('dorm'))return false
 const primary=data.plan[room]?.[index]
 if(primary==='Free')return true
 if(!data.alpha)return data.dynamicDormPosition(room,index,name)
 const owner=data.operators[primary??'']
 if(!owner?.group||!owner.room.startsWith('dorm')||owner.nativeName==='菲亚梅塔'||name===primary||name==='Current')return false
 const replacements=owner.multiGroup?mowerSharedReplacements(owner,mowerRestingBindingGroups(data,owner,transitions)):owner.replacement
 return replacements.includes('Free')
}
function cancelRecoveryTargets(data:MowerSchedulingData,task:MowerGroupConfirmationTask,plan:MowerTaskPlan,transitions:Record<string,boolean>):void {
 const expected=task.groupShiftExpected??={}
 for(const room in plan){
  if(!room.startsWith('dorm'))continue
  const row=plan[room]!,taskRow=task.plan[room]
  for(let index=0;index<row.length;index++){
   const name=row[index]!
   if(!explicit(name)||task.simpleDormFill&&data.currentOperator(room,index)?.name===name||!dynamicPosition(data,room,index,name,transitions))continue
   if(!alphaDormExcluded(data,name)&&!data.restMoodComplete(name))continue
   const key=alphaPosition(room,index)
   if(expected[key]===name){
    delete expected[key]
    if(taskRow?.[index]===name)taskRow[index]='Free'
   }
   row[index]='Free'
  }
 }
}
function suppress(task:MowerGroupConfirmationTask,plan:MowerTaskPlan,options:MowerGroupConfirmationOptions):void {
 const skipped=task.trainingSkippedSlots
 if(skipped&&skipped.length){
  const train=plan.train
  if(train){
   const len=train.length
   for(let i=0;i<skipped.length;i++){const index=skipped[i]!;if(index<len)train[index]='Current'}
  }
 }
 options.suppressFacilityArrangement?.(plan)
}

/** Synchronize legal cancellation before capacity/selection checks, without recreating completed rooms. */
export function prepareMowerGroupExecutionTargets(data:MowerSchedulingData,task:MowerGroupConfirmationTask,options:MowerGroupConfirmationOptions={}):void {
 const expected=task.groupShiftExpected
 if(!hasOwnKeys(expected)){
  if(task.trainingSkippedSlots?.length||options.suppressFacilityArrangement)suppress(task,task.plan,options)
  if(!expected)task.groupShiftExpected={}
  return
 }
 const hasSuppress=!!(task.trainingSkippedSlots?.length||options.suppressFacilityArrangement)
 if(!hasSuppress){
  const dataPlan=data.plan,dOps=data.operators,alpha=data.alpha,simpleFill=!!task.simpleDormFill
  let needsFull=false
  for(const key in expected!){
   const name=expected![key]!
   if(!explicit(name)){needsFull=true;break}
   const sep=key.lastIndexOf('\0')
   if(sep<=0){needsFull=true;break}
   const index=parseIndexAfterSep(key,sep)
   if(!Number.isInteger(index)||index<0){needsFull=true;break}
   if(key.length!==sep+2&&String(index)!==key.slice(sep+1)){needsFull=true;break}
   const room=key.slice(0,sep),slots=dataPlan[room]
   if(!slots||index>=slots.length){needsFull=true;break}
   if(room.charCodeAt(0)===100&&room.startsWith('dorm')){
    const primary=slots[index]
    let maybeDynamic=primary==='Free'||!alpha
    if(!maybeDynamic){
     const owner=dOps[primary??'']
     if(owner?.group&&owner.room.startsWith('dorm')&&owner.nativeName!=='菲亚梅塔'&&name!==primary)maybeDynamic=true
    }
    if(maybeDynamic&&!(simpleFill&&data.currentOperator(room,index)?.name===name)){
     if(alphaDormExcluded(data,name)||data.restMoodComplete(name)){needsFull=true;break}
    }
   }
  }
  if(!needsFull)return
 }
 const plan=expectedPlan(data,expected!)
 const original=mowerArrangementGroupTransitions(data,plan)
 const transitions:Record<string,boolean>={}
 for(const g in task.groupShiftTransitions)transitions[g]=task.groupShiftTransitions[g]!
 const planTransitions=mowerArrangementGroupTransitions(data,task.plan)
 for(const g in planTransitions)transitions[g]=planTransitions[g]!
 cancelRecoveryTargets(data,task,plan,transitions)
 if(hasSuppress){
  suppress(task,task.plan,options);suppress(task,plan,options)
 }
 const remaining=mowerArrangementGroupTransitions(data,plan)
 for(const group in original)if(!(group in remaining))delete task.groupShiftTransitions[group]
 for(const group in remaining){const resting=remaining[group]!;if(resting!==original[group])task.groupShiftTransitions[group]=resting}
 task.groupShiftExpected=targetsIn(plan)
}

/** Called after the full arrangement has been normalized and accepted for physical execution. */
export function rememberMowerGroupTargets(data:MowerSchedulingData,task:MowerGroupConfirmationTask,options:MowerGroupConfirmationOptions={}):void {
 if(hasOwnKeys(task.groupShiftTransitions)){
  const expected=task.groupShiftExpected??={},taskPlan=task.plan
  for(const room in taskPlan){
   const row=taskPlan[room]!
   for(let index=0;index<row.length;index++){
    const name=row[index]!
    if(name==='Current')continue
    const key=alphaPosition(room,index);delete expected[key]
    if(explicit(name)){
     for(const other in expected)if(expected[other]===name)delete expected[other]
     expected[key]=name
    }
   }
  }
 }
 prepareMowerGroupExecutionTargets(data,task,options)
}

export function relocateMowerGroupTargets(task:MowerGroupConfirmationTask,room:string,agents:readonly string[]):void {
 relocateAndCheckMowerGroupTargets(task,room,agents)
}

/** Temporary single-recovery lists must not relocate final targets. When every
 * target occurs exactly once, relocation itself establishes the required row. */
export function relocateAndCheckMowerGroupTargets(task:MowerGroupConfirmationTask,room:string,agents:readonly string[]):boolean {
 const expected=task.groupShiftExpected
 if(!expected)return true
 const roomLen=room.length
 // Unchanged targets still move to the end in their original key order.
 // Only write those keys if another room follows. Noncanonical, displaced or
 // duplicate targets retain the original collision and repair rules.
 let matched:string[]|undefined,suffix=true
 for(const key in expected){
  if(key.charCodeAt(roomLen)!==0||!key.startsWith(room)||key.indexOf('\0',roomLen+1)>=0){
   if(matched)suffix=false
   continue
  }
  const name=expected[key]!,index=agents.indexOf(name)
  if(index<0||index>9||key.length!==roomLen+2||key.charCodeAt(roomLen+1)!==index+48||agents.indexOf(name,index+1)>=0){
   return relocateChangedTargets(expected,room,agents)
  }
  ;(matched??=[]).push(key)
 }
 if(matched&&!suffix)for(const key of matched){
  const name=expected[key]!
  delete expected[key];expected[key]=name
 }
 return true
}
function relocateChangedTargets(expected:MowerGroupExpectedTargets,room:string,agents:readonly string[]):boolean {
 const roomLen=room.length
 let complete=true
 let relocated:MowerGroupExpectedTargets|undefined
 for(const key in expected){
  if(key.lastIndexOf('\0')!==roomLen||!key.startsWith(room))continue
  const name=expected[key]!
  const index=agents.indexOf(name)
  if(index<0){complete=false;continue}
  if(agents.indexOf(name,index+1)>=0)complete=false
  delete expected[key]
  ;(relocated??={})[alphaPosition(room,index)]=name
 }
 if(relocated)for(const key in relocated)expected[key]=relocated[key]!
 return complete
}

/** Restore final targets after incidental padding/recovery reordering; train is selected one slot at a time. */
export function enforceMowerGroupTargets(data:MowerSchedulingData,task:MowerGroupConfirmationTask,room:string,agents:string[],options:MowerGroupConfirmationOptions={}):boolean {
 if(room==='train')return false
 const expected=task.groupShiftExpected
 if(!hasOwnKeys(expected))return false
 const roomLen=room.length
 if(!options.suppressFacilityArrangement){
  const slots=data.plan[room]
  if(!slots)return false
  const slotsLen=slots.length
  let requiredIdx:number[]|undefined,requiredNames:string[]|undefined
  for(const key in expected!){
   if(key.length<=roomLen+1||key.charCodeAt(roomLen)!==0||!key.startsWith(room)||key.lastIndexOf('\0')!==roomLen)continue
   const index=parseIndexAfterSep(key,roomLen)
   if(!Number.isInteger(index)||index<0||index>=slotsLen)continue
   const name=expected![key]!
   if(!explicit(name))continue
   if(!requiredIdx){requiredIdx=[index];requiredNames=[name]}
   else{requiredIdx.push(index);requiredNames!.push(name)}
  }
  if(!requiredIdx)return false
  const reqLen=requiredIdx.length
  let conflicts=false
  for(let i=0;i<reqLen;i++){
   const index=requiredIdx[i]!,name=requiredNames![i]!,agent=agents[index]
   if(agent!==name&&!(agent==='Current'&&data.currentOperator(room,index)?.name===name)){conflicts=true;break}
  }
  let duplicate=false
  if(!conflicts){
   for(let index=0;index<agents.length;index++){
    const name=agents[index]!
    const pos=requiredNames!.indexOf(name)
    if(pos>=0){
     let matchesSlot=false
     for(let i=pos;i<reqLen;i++)if(requiredNames![i]===name&&requiredIdx[i]===index){matchesSlot=true;break}
     if(!matchesSlot){duplicate=true;break}
    }
   }
  }
  if(!conflicts&&!duplicate)return false
  const row=task.plan[room]??=agents.slice()
  for(let t=0;t<2;t++){
   const target=t===0?agents:row
   for(let index=0;index<target.length;index++){
    const name=target[index]!
    const pos=requiredNames!.indexOf(name)
    if(pos>=0){
     let matchesSlot=false
     for(let i=pos;i<reqLen;i++)if(requiredNames![i]===name&&requiredIdx[i]===index){matchesSlot=true;break}
     if(!matchesSlot)target[index]='Free'
    }
   }
   for(let i=0;i<reqLen;i++){
    const index=requiredIdx[i]!,name=requiredNames![i]!
    while(target.length<=index)target.push('Current')
    target[index]=name
   }
  }
  return true
 }
 let hasRoomKey=false
 for(const key in expected){
  if(key.lastIndexOf('\0')===roomLen&&key.startsWith(room)){hasRoomKey=true;break}
 }
 if(!hasRoomKey)return false
 const requiredPlan=expectedPlan(data,expected!)
 suppress(task,requiredPlan,options)
 const reqRow=requiredPlan[room]
 if(!reqRow)return false
 const requiredIdx:number[]=[],requiredNames:string[]=[]
 for(let index=0;index<reqRow.length;index++){
  const name=reqRow[index]!
  if(explicit(name)){requiredIdx.push(index);requiredNames.push(name)}
 }
 const reqLen=requiredIdx.length
 if(!reqLen)return false
 let conflicts=false
 for(let i=0;i<reqLen;i++){
  const index=requiredIdx[i]!,name=requiredNames[i]!,agent=agents[index]
  if(agent!==name&&!(agent==='Current'&&data.currentOperator(room,index)?.name===name)){conflicts=true;break}
 }
 let duplicate=false
 if(!conflicts){
  for(let index=0;index<agents.length;index++){
   const name=agents[index]!
   if(requiredNames.includes(name)&&reqRow[index]!==name){duplicate=true;break}
  }
 }
 if(!conflicts&&!duplicate)return false
 const row=task.plan[room]??=agents.slice()
 for(let t=0;t<2;t++){
  const target=t===0?agents:row
  for(let index=0;index<target.length;index++){
   const name=target[index]!
   if(requiredNames.includes(name)&&reqRow[index]!==name)target[index]='Free'
  }
  for(let i=0;i<reqLen;i++){
   const index=requiredIdx[i]!,name=requiredNames[i]!
   while(target.length<=index)target.push('Current')
   target[index]=name
  }
 }
 return true
}

/** Actual personal-cap departure also cancels the same dynamic target in other retained tasks. */
export function cancelMowerReleasedGroupTargets(data:MowerSchedulingData,tasks:readonly MowerGroupConfirmationTask[],name:string):void {
 for(let t=0;t<tasks.length;t++){
  const task=tasks[t]!,expected=task.groupShiftExpected
  if(!hasOwnKeys(expected))continue
  let selected:MowerGroupExpectedTargets|undefined
  for(const key in expected)if(expected[key]===name)(selected??={})[key]=name
  if(!selected)continue
  const plan=expectedPlan(data,selected)
  const pendingKeys:string[]=[]
  for(const key in selected){
   const sep=key.lastIndexOf('\0'),room=key.slice(0,sep),index=parseIndexAfterSep(key,sep)
   if(task.plan[room]?.[index]===name)pendingKeys.push(key)
  }
  const transitions:Record<string,boolean>={}
  for(const g in task.groupShiftTransitions)transitions[g]=task.groupShiftTransitions[g]!
  const planTransitions=mowerArrangementGroupTransitions(data,task.plan)
  for(const g in planTransitions)transitions[g]=planTransitions[g]!
  cancelRecoveryTargets(data,task,plan,transitions)
  if(pendingKeys.length){
   const currentExpected=task.groupShiftExpected
   let changedRooms:Set<string>|undefined
   for(let i=0;i<pendingKeys.length;i++){
    const key=pendingKeys[i]!
    if(!currentExpected||!(key in currentExpected)){
     const sep=key.lastIndexOf('\0'),room=key.slice(0,sep),index=parseIndexAfterSep(key,sep)
     task.plan[room]![index]='Current'
     ;(changedRooms??=new Set()).add(room)
    }
   }
   if(changedRooms){
    for(const room of changedRooms){
     const row=task.plan[room]!
     let allCurrent=true
     for(let i=0;i<row.length;i++)if(row[i]!=='Current'){allCurrent=false;break}
     if(allCurrent)delete task.plan[room]
    }
   }
  }
 }
}

export interface MowerGroupConfirmationResult {
 complete:boolean
 missing:MowerTaskPlan
 differences:{room:string;index:number;expected:string;actual:string}[]
}
/** Failure retains only missing work and leaves task time/group state untouched. */
export function completeMowerGroupConfirmation(data:MowerSchedulingData,task:MowerGroupConfirmationTask):MowerGroupConfirmationResult {
 const missing:MowerTaskPlan={},differences:MowerGroupConfirmationResult['differences']=[]
 const expected=task.groupShiftExpected
 if(hasOwnKeys(expected)){
  const dataPlan=data.plan
  for(const key in expected){
   const sep=key.lastIndexOf('\0'),room=key.slice(0,sep),index=parseIndexAfterSep(key,sep)
   const name=expected[key]!,actual=data.currentOperator(room,index)?.name??''
   if(actual===name)continue
   let row=missing[room]
   if(!row){row=new Array<string>(dataPlan[room]?.length??index+1).fill('Current');missing[room]=row}
   row[index]=name
   differences.push({room,index,expected:name,actual})
  }
  if(differences.length){task.plan=missing;return {complete:false,missing,differences}}
 }
 commitMowerGroupShifts(data,task.groupShiftTransitions)
 task.groupShiftExpected={}
 return {complete:true,missing,differences}
}
