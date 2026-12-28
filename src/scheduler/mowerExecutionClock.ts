import type {MowerSourceRuntime} from './mowerSourceRuntime'
import {MOWER_TASK_TYPES as T} from './mowerTaskQueue'
import type {RuntimeConfig,RuntimeState} from './rosterRuntime'

/** A continuation is valid for one interval of the exclusively owned clock.
 * Every boundary that can execute user or scheduler code ends the interval. */
export const enum MowerWait { Inspect, Room, Phase, Return, Idle }

export function validMowerClock(clock:NonNullable<RuntimeConfig['mowerRunLoopClock']>):boolean {
 return Number.isSafeInteger(clock.minimumClockStepMicros)&&clock.minimumClockStepMicros>=1&&
  Number.isSafeInteger(clock.notificationSleepMicros)&&clock.notificationSleepMicros>=0
}

/** Return and Idle also require plainMowerQueue's replacement and ordering proof.
 * Room and Phase defer dispatch, but failures and coordination can still change
 * the queue during a device wait. Inspect those through the public scheduler. */
export function classifyClosedMowerWait(s:RuntimeState,source:MowerSourceRuntime):MowerWait {
 const clock=s.config.mowerRunLoopClock
 if(!clock||!validMowerClock(clock)||source.config!==s.config||source.initial||
    source.startupRunOrderCheckPending!==false||s.completedRest===undefined||
    source.waitingGroupNames?.size!==0||source.waitingGroupShifts?.length||
    source.waitingRecovery?.length||source.data.waitingRecoveryNames.size)return MowerWait.Inspect
 for(const _ in source.data.urgentRecoverySupporters)return MowerWait.Inspect
 const run=source.execution,phase=source.phaseExecution
 if(!run&&!phase){
  // An external model may modify the queue or wake a sleeping run on observation.
  if(!source.data._isPrivateRoster()||s.mowerBackupObservationWakeMicros||
     s.mowerShiftModel&&s.mowerShiftModel.emptyPlanSwap!==s.mowerShiftModel.swap||
     source.runReturn?.finishFallback||source.conditionWakeMicros!==undefined)return MowerWait.Inspect
  return source.runReturn?MowerWait.Return:MowerWait.Idle
 }
 if(source.runReturn||phase?.startup||
    run&&(!run.positions||run.task!==source.activeTask||phase||run.data!==source.data))return MowerWait.Inspect
 const tasks=source.queue.tasks
 for(let i=0;i<tasks.length;i++){
  const task=tasks[i]!
  if(task.executionFailure||task.exhaustSupport||task.type===T.EXHAUST_OFF)return MowerWait.Inspect
 }
 return run?MowerWait.Room:MowerWait.Phase
}
