// Port of handle_error(force=True), Mower alpha c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88.
// MIT, Copyright 2021 Nano. Clock advancement belongs to the device/controller adapter.
import {MowerTask,MowerTaskQueue,MOWER_TASK_TYPES as T,fromMowerMicros,isMowerRunOrderTask,toMowerMicros} from './mowerTaskQueue'
import type {MowerTaskSchedulingOptions} from './mowerTaskScheduling'
const STALE_TASK_MICROS=900_000_000
const preserved=[T.SKILL_UPGRADE,T.SWAP_SUPPORT,T.REFRESH_TIME,T.SWITCH_PRODUCT]
const future=[T.RUN_ORDER,T.FURNITURE,T.DEPOT,T.CLUE,T.WORKSHOP]

function keepTask(task:MowerTask,alpha:boolean):boolean {
 return task.retainsExecution||preserved.includes(task.type)||
  alpha&&(task.type===T.FIAMMETTA||task.strictMoodLimit||!!task.replacementCheck||Object.keys(task.groupShiftExpected).length!==0)
}

/** Skip identical zero-time error polls until a queued task or native stale rebuild can change the run. */
export function nextMowerRunRecoveryMicros(queue:MowerTaskQueue,nowMicros:number,alpha=false,options:MowerTaskSchedulingOptions={}):number {
 let due:number|undefined
 const ignoreOrders=options.adjustForRunOrders===false,tasks=queue.tasks
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  if(task.executionFailure||ignoreOrders&&isMowerRunOrderTask(task))continue
  if(task.timeMicros>nowMicros)due=Math.min(due??Infinity,task.timeMicros)
  if(!keepTask(task,alpha))due=Math.min(due??Infinity,task.timeMicros+STALE_TASK_MICROS+1)
 }
 return Math.max(nowMicros+1,due??nowMicros+1)
}

export function prepareMowerRunEntry(queue:MowerTaskQueue,nowMicros:number,alpha=false,options:MowerTaskSchedulingOptions={}):void {
 // Match find({time: fromMowerMicros(nowMicros)}), including its clock round trip.
 const before=queue.tasks.length?toMowerMicros(fromMowerMicros(nowMicros)):nowMicros,staleBefore=nowMicros-STALE_TASK_MICROS
 const ignoreOrders=options.adjustForRunOrders===false,tasks=queue.tasks
 let covered=false,rebuild=false
 for(let i=0;i<tasks.length;i++){
  const t=tasks[i]!
  if(t.executionFailure||ignoreOrders&&isMowerRunOrderTask(t))continue
  if(t.timeMicros<before||t.type===T.SKILL_UPGRADE)covered=true
  // Legacy retained types can trigger a stale rebuild but survive the filter.
  // Only alpha checks protected types and unconfirmed targets before rebuilding.
  if(t.timeMicros<staleBefore&&!(alpha?keepTask(t,true):t.retainsExecution))rebuild=true
  if(rebuild&&covered)break
 }
 if(rebuild)queue.tasks=tasks.filter(t=>keepTask(t,alpha)||alpha&&t.timeMicros>nowMicros&&future.includes(t.type))
 if(rebuild||!covered){
  const task=new MowerTask()
  task.timeMicros=nowMicros
  queue.tasks.push(task)
 }
}
