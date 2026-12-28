// Port of default prepare_dorm_selection, called by actual choose_agent after no-op checks.
// Default: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88; alpha cancellation: ab0a4e5bec23f6f8d7c37b0648f05dda28f31866.
// Mower (MIT, Copyright 2021 Nano).
import type {MowerSchedulingData} from './mowerSchedulingData'
import {alphaDormExcluded,alphaRestingTier} from './mowerDormPolicy'
import {mowerDormCapacityAllows,mowerMayHaveConditionalBeds} from './mowerDormCapacity'
import {mowerArrangementGroupTransitions,mowerRestingBindingGroups,mowerSharedReplacements,type MowerGroupTransitions} from './mowerSharedGroups'
import type {MowerTask,MowerTaskPlan} from './mowerTaskQueue'

const isDormRoom=(room:string)=>room.length>0&&room.charCodeAt(0)===100&&room.startsWith('dorm')
function dynamicSelectionPosition(data:MowerSchedulingData,room:string,index:number,name:string,getTransitions:()=>MowerGroupTransitions):boolean {
 const resident=data.plan[room]?.[index]
 if(!isDormRoom(room)||resident===undefined)return false
 if(resident==='Free')return true
 const owner=data.operators[resident]
 if(!owner?.group||!isDormRoom(owner.room)||owner.nativeName==='菲亚梅塔'||name===resident||name==='Current')return false
 return (owner.multiGroup?mowerSharedReplacements(owner,mowerRestingBindingGroups(data,owner,getTransitions())):owner.replacement).includes('Free')
}
export function mowerDormReplacementForSlot(data:MowerSchedulingData,name:string,room:string,index:number):boolean {
 const resident=data.operators[data.plan[room]?.[index]??'']
 if(data.alpha)return data.dormReplacementForSlot(name,room,index)
 return isDormRoom(room)&&!!resident?.group&&resident.nativeName!=='菲亚梅塔'&&resident.replacement.includes(name)
}
export function prepareMowerDormSelection(data:MowerSchedulingData,names:string[],room:string,preserve=false,moodProbe=false,task?:MowerTask):void {
 const alpha=data.alpha
 if(alpha&&(moodProbe||task?.type.key==='FIAMMETTA'))return
 if(data.policy.experimentalDormLogic)throw new Error('Experimental selection and recovery ordering require their source port')
 const len=names.length
 const isDorm=isDormRoom(room)
 const simpleFill=alpha&&!!task?.simpleDormFill
 if(!isDorm){
  for(let index=0;index<len;index++){
   const name=names[index]!
   if(name===''||name==='Free'||name==='Current')continue
   if(simpleFill&&data.currentOperator(room,index)?.name===name)continue
   for(let prev=0;prev<index;prev++){
    if(names[prev]===name){names[index]='Free';break}
   }
  }
  return
 }
 let orig:string[]|undefined
 let capacityPlan:MowerTaskPlan|undefined
 let transitions:MowerGroupTransitions|undefined
 const getCapacityPlan=():MowerTaskPlan=>{
  if(!capacityPlan)capacityPlan={...task?.plan,[room]:names}
  return capacityPlan
 }
 const getTransitions=():MowerGroupTransitions=>{
  if(!transitions){
   const basePlan=orig?{...task?.plan,[room]:orig}:getCapacityPlan()
   transitions={...data.pendingGroupTransitions,...task?.groupShiftTransitions,...mowerArrangementGroupTransitions(data,basePlan)}
  }
  return transitions
 }
 const ops=data.operators,planRow=data.plan[room]
 const checkCapacity=alpha&&(!data._isPrivateRoster()||mowerMayHaveConditionalBeds(data))
 let quotaChecks:number[]|undefined
 for(let index=0;index<len;index++){
  const name=names[index]!
  if(simpleFill&&data.currentOperator(room,index)?.name===name)continue
  if(name!==''&&name!=='Free'&&name!=='Current'){
   const ref=orig??names
   for(let prev=0;prev<index;prev++){
    if(ref[prev]===name){
     if(!orig)orig=names.slice()
     names[index]='Free'
     break
    }
   }
  }
  const curName=names[index]!
  const op=ops[curName]
  if(!op){
   // An unregistered card can still have an explicit recovery priority.
   if(checkCapacity&&curName!==''&&curName!=='Free'&&curName!=='Current')(quotaChecks??=[]).push(index)
   continue
  }
  const dynamic=alpha?dynamicSelectionPosition(data,room,index,op.name,getTransitions):planRow?.[index]==='Free'
  const limited=!moodProbe&&dynamic&&op.restMoodLimit&&data.restMoodComplete(op.name)
  // Alpha cancels excluded or personally capped recovery targets, not ordinary full-mood names.
  const excluded=alpha&&!preserve&&dynamic&&alphaDormExcluded(data,op.name)
  const full=!alpha&&!preserve&&op.mood===op.upperLimit&&!isDormRoom(op.room)&&!mowerDormReplacementForSlot(data,op.name,room,index)
  if(limited||full||excluded){
   if(!orig)orig=names.slice()
   names[index]='Free'
   if(!alpha&&(limited||full))op.depletionRate=0
  }else if(checkCapacity&&(op.name!==curName||dynamic))(quotaChecks??=[]).push(index)
 }
 // Eligibility is fixed during selection. Capacity still sees the complete
 // row after cancellations and every preceding rejection, in slot order.
 if(quotaChecks){
  for(const index of quotaChecks){
   const name=names[index]!
   if(name===''||name==='Free'||name==='Current'||!dynamicSelectionPosition(data,room,index,name,getTransitions)||data.currentOperator(room,index)?.name===name)continue
   if(alphaRestingTier(data,name)>3)continue
   if(!mowerDormCapacityAllows(data,name,[room,index],getCapacityPlan(),undefined,getTransitions()))names[index]='Free'
  }
 }
}

/** agent_arrange_room captures timer indexes before choose_agent mutates shared names. */
export function mowerArrangementReadIndexes(data:MowerSchedulingData,room:string,names:string[],getTime:boolean,task:import('./mowerTaskQueue').MowerTask):number[] {
 const ops=data.operators
 if(task.type.key==='FIAMMETTA'){
  let hasFia=false
  for(let i=0;i<names.length;i++){if(ops[names[i]!]?.nativeName==='菲亚梅塔'){hasFia=true;break}}
  if(hasFia){
   const out:number[]=[]
   for(let i=0;i<names.length;i++){
    const name=names[i]!
    if(ops[name]?.nativeName==='菲亚梅塔'||name===task.metadata)out.push(i)
   }
   return out
  }
 }
 if(!getTime)return []
 if(isDormRoom(room)&&data.freeRoom){
  const planRow=data.plan[room],out:number[]=[]
  if(planRow){
   for(let i=0;i<planRow.length;i++){
    if(planRow[i]==='Free'||(data.alpha&&data.dynamicDormPosition(room,i)))out.push(i)
   }
  }
  return out
 }
 const dorms=data.dorms
 let hasRoom=false
 for(let i=0;i<dorms.length;i++){if(dorms[i]!.position[0]===room){hasRoom=true;break}}
 if(!hasRoom)return []
 const out:number[]=[]
 for(let i=0;i<names.length;i++){
  const op=ops[names[i]!]
  if(op&&!isDormRoom(op.room)&&(data.freeRoom||op.operatorType==='high'))out.push(i)
 }
 return out
}
