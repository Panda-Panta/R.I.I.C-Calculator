import type {MowerOperatorState} from './mowerOperatorState'
import type {MowerSchedulingData} from './mowerSchedulingData'
import {cloneMowerShiftTask,type MowerShiftModel} from './mowerShiftCycle'
import type {MowerTask,MowerTaskQueue} from './mowerTaskQueue'

// A fresh shift under the built-in empty model replaces these task fields. Its
// input plans are read-only: only shared bindings can normalize them in place.
// The real queue is replaced (coalescing), never spliced by a private preview.
export class MowerShiftJournal {
 private readonly fields
 private readonly hadRefresh:boolean
 private readonly hadVeto:boolean
 private fallbacks?:[MowerOperatorState,string][]
 private constructor(task:MowerTask){
  this.fields={
   plan:task.plan,groupShiftTransitions:task.groupShiftTransitions,
   coordinationRequestNames:task.coordinationRequestNames,ordinaryCoordination:task.ordinaryCoordination,
   backupExplicitSlots:task.backupExplicitSlots,backupShiftIntent:task.backupShiftIntent,
   backupShiftConditions:task.backupShiftConditions,backupGroup:task.backupGroup,
   dormFillPlan:task.dormFillPlan,backupRefreshRules:task.backupRefreshRules,previewReturnVeto:task.previewReturnVeto,
  }
  this.hadRefresh=Object.prototype.hasOwnProperty.call(task,'backupRefreshRules')
  this.hadVeto=Object.prototype.hasOwnProperty.call(task,'previewReturnVeto')
 }
 static begin(data:MowerSchedulingData,task:MowerTask,model:MowerShiftModel):MowerShiftJournal|undefined{
  // A custom model can mutate any live fallback through a closure. A replacement
  // check may throw during structuredClone, which must still precede preview.
  if(!data.alpha||!data._isPrivateRoster()||model.count||model.emptyPlanSwap!==model.swap||
   task.arrangementStarted||task.backupShiftActive||task.productShiftLocked||
   task.replacementCheck!==undefined||task.exhaustSupport||task.preferredReplacementRestore||
   data.planConditions.length||task.backupShiftConditions||task.backupShiftIntent||data.hasMultiGroup())return
  // Optional class fields may have been deleted by a previous preview.
  if(!Object.prototype.hasOwnProperty.call(task,'backupShiftConditions')||
   !Object.prototype.hasOwnProperty.call(task,'backupShiftIntent')||
   !Object.prototype.hasOwnProperty.call(task,'backupGroup'))return
  return new MowerShiftJournal(task)
 }
 /** Materialize a detached input for cloneMowerShiftTask only if needed. */
 entryTask(task:MowerTask):MowerTask{
  const before=Object.assign(Object.create(Object.getPrototypeOf(task)) as MowerTask,task,this.fields)
  if(!this.hadRefresh)delete before.backupRefreshRules
  if(!this.hadVeto)delete before.previewReturnVeto
  return before
 }
 writeFallback(op:MowerOperatorState,value:string):void{
  if(op.dormMoodFallback===value)return
  ;(this.fallbacks??=[]).push([op,op.dormMoodFallback])
  op.dormMoodFallback=value
 }
 rollbackFallbacks():void{
  const changes=this.fallbacks
  if(changes)for(let i=changes.length-1;i>=0;i--){
   const [op,previous]=changes[i]!
   op.dormMoodFallback=previous
  }
 }
}

type MowerPreviewCheckpoint=
 | {journal:MowerShiftJournal;pending:MowerTask[]}
 | {journal:undefined;pending:MowerTask[];original:MowerTask;keys:string[];operators:readonly MowerOperatorState[];fallbacks:string[]}

/** Keep the complete snapshot for public rosters, callbacks and backup swaps. */
export function checkpointMowerShift(data:MowerSchedulingData,task:MowerTask,queue:MowerTaskQueue,model:MowerShiftModel):MowerPreviewCheckpoint{
 const journal=MowerShiftJournal.begin(data,task,model)
 if(journal)return {journal,pending:queue.tasks}
 const keys=Object.keys(task),original=cloneMowerShiftTask(task),pending=queue.tasks.slice()
 const operators=data.operatorList(),fallbacks=new Array<string>(operators.length)
 for(let i=0;i<operators.length;i++)fallbacks[i]=operators[i]!.dormMoodFallback
 return {journal:undefined,pending,original,keys,operators,fallbacks}
}
export function originalMowerShift(checkpoint:MowerPreviewCheckpoint,task:MowerTask):MowerTask{
 return checkpoint.journal?cloneMowerShiftTask(checkpoint.journal.entryTask(task)):checkpoint.original
}
export function rollbackMowerShift(checkpoint:MowerPreviewCheckpoint,task:MowerTask,queue:MowerTaskQueue):void{
 const entry=checkpoint.journal?checkpoint.journal.entryTask(task):checkpoint.original
 if(entry.arrangementStarted||entry.backupShiftActive||entry.productShiftLocked)return
 const original=checkpoint.journal?cloneMowerShiftTask(entry):entry
 const keys=new Set(checkpoint.journal?Object.keys(entry):checkpoint.keys)
 for(const key of Object.keys(task))if(!keys.has(key))Reflect.deleteProperty(task,key)
 Object.assign(task,Object.fromEntries(Object.entries(original).filter(([key])=>keys.has(key))))
 if(checkpoint.journal){
  queue.tasks=checkpoint.pending.slice()
  checkpoint.journal.rollbackFallbacks()
 }else{
  queue.tasks=checkpoint.pending
  const {operators,fallbacks}=checkpoint
  for(let i=0;i<operators.length;i++)operators[i]!.dormMoodFallback=fallbacks[i]!
 }
}
