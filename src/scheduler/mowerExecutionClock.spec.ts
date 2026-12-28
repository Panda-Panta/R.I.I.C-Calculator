import {describe,expect,it} from 'vitest'
import {createRosterRuntime} from './rosterRuntime'
import {MowerWait,classifyClosedMowerWait} from './mowerExecutionClock'
import {createClosedMowerClock,getMowerPhysicalMutationEpochs,getMowerSourceRuntime,nextMowerSourceActionHours,settleMowerSource} from './mowerSourceRuntime'
import type {MowerRoomReturn} from './mowerTaskExecutor'
import {MowerGroupPredecessorBlocked} from './mowerGroupPredecessors'
import {MowerRoomArrangementDeferred} from './mowerNativeErrors'
import {MowerTask,MOWER_TASK_TYPES as T,fromMowerMicros,toMowerMicros} from './mowerTaskQueue'

const rates={workRate:()=>1,recoveryRate:()=>4}
function fixture(closed=true,owned=true){
 const state=createRosterRuntime({
  positions:[{id:'room_1_1_0',roomId:'room_1_1',primary:'A',candidates:['R'],lowerLimit:0,upperLimit:24,shiftOffThreshold:15}],
  beds:[{id:'dormitory_1_0',roomId:'dormitory_1',vip:true}],initialMorale:{A:22,R:24},idleOperators:[],
  mowerPolicy:{restingThreshold:.65,powerPlantCount:2,opeRestingPriority:[]},mowerAlpha:true,
  mowerSourcePlan:{room_1_1:[{agent:'A',group:'',replacement:['R']}],dormitory_1:[{agent:'Free',group:'',replacement:[]}]},
  mowerSourceRules:{workaholic:[],exhaustRequire:[],restInFull:[],lowPriority:[],refreshDrained:[],lingMode:0},
 })
 getMowerPhysicalMutationEpochs(state).privateRoster=owned
 settleMowerSource(state,rates)
 state.config.mowerRunLoopClock={minimumClockStepMicros:1,notificationSleepMicros:0}
 const source=getMowerSourceRuntime(state)
 const clock=closed?createClosedMowerClock(state,rates):{
  nextActionHours:()=>nextMowerSourceActionHours(state,rates),
  settle:()=>settleMowerSource(state,rates),
 }
 function at(micros:number){state.time=fromMowerMicros(micros)}
 return {state,source,clock,at}
}

describe('closed native clock continuations',()=>{
 it('keeps a plain outer wait separate from a later idle deadline at half-microsecond ties',()=>{
  const {state,source,clock,at}=fixture()
  source.queue.tasks=[new MowerTask({time:fromMowerMicros(31)})]
  source.runReturn={wakeMicros:8,finishFallback:false}
  clock.settle()
  expect(classifyClosedMowerWait(state,source)).toBe(MowerWait.Return)
  for(const [time,left] of [[.5,8],[1.5,6],[2.5,6],[7.4999,1],[7.5,0]] as const){
   at(time)
   expect(toMowerMicros(clock.nextActionHours())).toBe(left)
   expect(source.data.nowMicros).toBe(8-left)
  }
  const traceLength=source.trace.length
  clock.settle()
  expect(source.trace).toHaveLength(traceLength)
  expect(source.runReturn).toBeUndefined()
  expect(classifyClosedMowerWait(state,source)).toBe(MowerWait.Idle)
  expect(toMowerMicros(clock.nextActionHours())).toBe(23)
 })
 it('admits a mood wake in the first idle interval after returning',()=>{
  const {source,state,clock,at}=fixture()
  state.config.mowerTaskScheduling={adjustForRunOrders:false}
  source.queue.tasks=[new MowerTask({time:1})]
  source.runReturn={wakeMicros:2,finishFallback:false}
  source.planningWake={timeMicros:3,names:['A']}
  clock.settle()
  at(2)
  clock.settle()
  expect(toMowerMicros(clock.nextActionHours())).toBe(1)
  at(3)
  expect(clock.nextActionHours()).toBe(0)
  const before=source.trace.length
  clock.settle()
  expect(source.trace[before]?.timeMicros).toBe(3)
  expect(source.planningWake).toBeUndefined()
 })
 it('retains the current phase through zero-delay yields and then dispatches equal-time work in insertion order',()=>{
  function replay(closed:boolean){
   const {state,source,clock,at}=fixture(closed)
   source.queue.tasks=[]
   source.runFlags={planned:true,todoTask:true,collectNotification:true}
   const visited:number[]=[]
   function* steps(){
    for(const delayMicros of [2,0,3]){
     visited.push(source.data.nowMicros)
     if(delayMicros===0)for(const metadata of ['first','second'])source.queue.tasks.push(new MowerTask({time:state.time,metadata}))
     yield {room:'',delayMicros}
    }
   }
   source.phaseExecution={steps:steps(),wakeMicros:0,skipPlanning:false}
   const length=source.trace.length
   const snapshots=[]
   for(const time of [0,1,2,5,6,7]){
    at(time)
    clock.settle()
    snapshots.push([toMowerMicros(clock.nextActionHours()),source.phaseExecution?.wakeMicros,source.runReturn?.wakeMicros,
     source.queue.tasks.map(t=>[t.metadata,t.timeMicros]),source.lastWakeMicros])
   }
   return {visited,snapshots,trace:source.trace.slice(length)}
  }
  const actual=replay(true)
  expect(actual).toStrictEqual(replay(false))
  expect(actual.visited).toEqual([0,2,2])
  expect(actual.trace.slice(0,2).map(t=>t.metadata)).toEqual(['first','second'])
 })
 it('retains a room retry deadline and task identity after a deferred continuation',()=>{
  function replay(closed:boolean){
   const {source,clock,at}=fixture(closed)
   const task=new MowerTask({time:0,type:T.SHIFT_OFF,plan:{room_1_1:['R']}})
   task.arrangementStarted=true
   source.activeTask=task
   source.queue.tasks=[task]
   source.runFlags={planned:false,todoTask:false,collectNotification:false}
   function* steps():Generator<MowerRoomReturn,boolean,void>{
    yield {room:'room_1_1',delayMicros:7,nativeRunOrderIO:true}
    throw new MowerRoomArrangementDeferred('room_1_1',new Error('deferred read'))
   }
   source.execution={task,steps:steps(),data:source.data,wakeMicros:0,intent:task.plan,positions:{A:['room_1_1',0]}}
   clock.settle()
   at(7)
   expect(clock.nextActionHours()).toBe(0)
   clock.settle()
   expect(source.queue.tasks).toContain(task)
   expect(source.execution).toBeUndefined()
   expect(source.activeTask).toBeUndefined()
   return [task.arrangementRetryRoom,task.arrangementRetryCount,task.timeMicros,toMowerMicros(clock.nextActionHours())]
  }
  const actual=replay(true)
  expect(actual).toEqual(replay(false))
  expect(actual).toEqual(['room_1_1',1,60_000_007,60_000_000])
 })
 it('keeps a parked arrangement behind its original predecessor while executing other due work',()=>{
  function replay(closed:boolean){
   const {source,clock,at}=fixture(closed)
   const task=new MowerTask({type:T.SHIFT_OFF,plan:{room_1_1:['R']}})
   const predecessor=new MowerTask({time:1,type:T.SHIFT_ON,plan:{room_1_1:['A']}})
   predecessor.groupShiftExpected={['room_1_1\0'+'0']:'A'}
   const due=new MowerTask({time:0,metadata:'independent'})
   source.runFlags={planned:true,todoTask:true,collectNotification:true}
   source.activeTask=task
   source.queue.tasks=[task,due,predecessor]
   function* steps():Generator<MowerRoomReturn,boolean,void>{
    yield {room:'room_1_1',delayMicros:5,nativeRunOrderIO:true}
    throw new MowerGroupPredecessorBlocked([predecessor])
   }
   source.execution={task,steps:steps(),data:source.data,wakeMicros:0,intent:task.plan,positions:{A:['room_1_1',0]}}
   clock.settle()
   const before=source.trace.length
   at(5)
   clock.settle()
   expect(source.waitingGroupShifts?.[0]?.predecessors[0]).toBe(predecessor)
   expect(source.waitingGroupShifts?.[0]?.task).toBe(task)
   expect(source.queue.tasks).not.toContain(due)
   expect(source.queue.tasks).not.toContain(task)
   return {trace:source.trace.slice(before),next:clock.nextActionHours(),run:source.runFlags}
  }
  const actual=replay(true)
  expect(actual).toStrictEqual(replay(false))
  expect(actual.trace[0]?.metadata).toBe('independent')
 })
 it('adds a fallback only after the notification sleep has expired',()=>{
  const {source,state,clock,at}=fixture()
  state.config.mowerRunLoopClock!.notificationSleepMicros=11
  source.queue.tasks=[]
  source.runFlags={planned:true,todoTask:true,collectNotification:false}
  function* steps(){yield {room:'',delayMicros:2}}
  source.phaseExecution={steps:steps(),wakeMicros:0,skipPlanning:false}
  clock.settle()
  at(2)
  clock.settle()
  expect(source.runReturn).toEqual({wakeMicros:13,finishFallback:true})
  at(12)
  clock.settle()
  expect(source.queue.tasks).toHaveLength(0)
  expect(toMowerMicros(clock.nextActionHours())).toBe(1)
  at(13)
  clock.settle()
  expect(source.runFlags.collectNotification).toBe(true)
  expect(source.queue.tasks.map(t=>t.timeMicros)).toEqual([13+toMowerMicros(2.5)])
 })
 it('observes a newly installed wake callback before settling an outer wait',()=>{
  const {state,source,clock,at}=fixture()
  source.runReturn={wakeMicros:18,finishFallback:false}
  clock.settle()
  state.mowerBackupObservationWakeMicros=()=>4
  at(4)
  expect(clock.nextActionHours()).toBe(0)
  const phases:string[]=[]
  clock.settle(phase=>{phases.push(phase);return false})
  expect(phases[0]).toBe('END')
 })
 it('rejects a malformed outer clock even after a native phase has started',()=>{
  const {state,source,clock,at}=fixture()
  function* steps(){yield {room:'',delayMicros:2}}
  source.phaseExecution={steps:steps(),wakeMicros:0,skipPlanning:false}
  clock.settle()
  at(2)
  state.config.mowerRunLoopClock!.minimumClockStepMicros=0
  expect(()=>clock.settle()).toThrow('Invalid Mower outer clock')
 })
 it('rechecks live observation callbacks and externally owned task arrays',()=>{
  const {state,source,clock}=fixture(true,false)
  source.runReturn={wakeMicros:25,finishFallback:false}
  clock.settle()
  expect(classifyClosedMowerWait(state,source)).toBe(MowerWait.Inspect)
  state.mowerBackupObservationWakeMicros=()=>3
  expect(toMowerMicros(clock.nextActionHours())).toBe(3)
  state.mowerBackupObservationWakeMicros=()=>1
  expect(toMowerMicros(clock.nextActionHours())).toBe(1)
  source.runReturn=undefined
  source.conditionWakeMicros=undefined
  state.mowerBackupObservationWakeMicros=undefined
  source.queue.tasks=[new MowerTask({time:1})]
  expect(clock.nextActionHours()).toBe(1)
  source.queue.tasks[0]!.time=0
  expect(clock.nextActionHours()).toBe(0)
 })
})

it('refreshes the original room intent when a group changes between device returns',()=>{
 const {state,source,clock,at}=fixture()
 state.config.mowerDeviceTiming={roomReturnMicros:500_000}
 const task=new MowerTask({type:T.SHIFT_OFF,plan:{room_1_1:['R'],dormitory_1:['A']}})
 source.queue.tasks=[task]
 clock.settle()
 expect(source.execution?.task).toBe(task)
 expect(task.plan.room_1_1).toBeUndefined()
 expect(source.execution?.intent.room_1_1).toEqual(['R'])
 source.data.operators.A!.group='new-group'
 task.groupShiftTransitions={confirmed:false}
 at(500_000)
 clock.settle()
 expect(source.data.pendingGroupTransitions).toEqual({'new-group':true,confirmed:false})
 expect(source.execution?.wakeMicros).toBe(1_000_000)
})
