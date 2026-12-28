import {parkMowerPreviewRecovery,resumeMowerPreviewRecovery} from './mowerPreviewRecoveryWait'
import {planMowerCorrection} from './mowerCorrection'
import {cloneMowerShiftTask} from './mowerShiftCycle'
import {describe,it,expect} from 'vitest'
import {createRosterRuntime} from './rosterRuntime'
import {MowerOperatorState} from './mowerOperatorState'
import {MowerSchedulingData} from './mowerSchedulingData'
import {MowerTask,MowerTaskQueue,MOWER_TASK_TYPES as T,toMowerMicros} from './mowerTaskQueue'
import {retainMowerFailedTask,resumeMowerFailedTasks} from './mowerTaskFailure'
import {prepareMowerRunEntry} from './mowerRunLifecycle'
import {scheduleMowerTasks} from './mowerTaskScheduling'
import {normalizeMowerSharedArrangement} from './mowerSharedGroups'

function fixture(){
 const state=createRosterRuntime({positions:[],beds:[],mowerSourcePlan:{room_1_1:[{agent:'A',group:'',replacement:['R']}]}})
 state.mowerFacilityProducts={room_1_1:'gold'}
 const data=new MowerSchedulingData({alpha:true,plan:{room_1_1:['A']},operators:{A:new MowerOperatorState({name:'A',room:'room_1_1',index:0,currentRoom:'room_1_1',currentIndex:0,mood:12,timeStampMicros:0}),R:new MowerOperatorState({name:'R',mood:24,timeStampMicros:0})},dorms:[],nowMicros:0})
 const task=new MowerTask({type:T.SHIFT_ON,plan:{room_1_1:['R']}}),queue=new MowerTaskQueue();queue.tasks=[task]
 retainMowerFailedTask(state,data,task,'failed preview')
 return {state,data,task,queue}
}

describe('native task failures retain work and release dispatch',()=>{
 it('does not resume from clock advancement or predictions and preserves the original deadline',()=>{
  const {state,data,task,queue}=fixture()
  state.time=4;data.nowMicros=toMowerMicros(4)
  data.operators.A!.moodIsPrediction=true;data.operators.A!.mood=0;data.operators.A!.timeStampMicros=data.nowMicros
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(false)
  expect(task.executionFailure).toBeDefined();expect(task.timeMicros).toBe(0)
  prepareMowerRunEntry(queue,data.nowMicros,true)
  expect(queue.tasks).toContain(task)
  expect(task.timeMicros).toBe(0)
 })
 it.each(['measurement','position','effective-plan','product','reservation'])('resumes after a new relevant %s',change=>{
  const {state,data,task,queue}=fixture()
  if(change==='measurement')data.operators.A!.timeStampMicros=1
  if(change==='position')data.operators.A!.currentRoom='dormitory_1'
  if(change==='effective-plan')state.config.mowerSourcePlan!.room_1_1![0]!.replacement=[]
  if(change==='product')state.mowerFacilityProducts={room_1_1:'exp3'}
  if(change==='reservation')data.reservedProductReplacements.add('R')
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(true)
  expect(queue.tasks).toEqual([task]);expect(task.executionFailure).toBeUndefined()
  expect(task.executionRetained).toBe(true);expect(task.timeMicros).toBe(0)
  prepareMowerRunEntry(queue,toMowerMicros(2),true)
  expect(queue.tasks).toContain(task)
  queue.removeDerived();expect(queue.tasks).toContain(task)
 })
 it.each([false,true])('clears consecutive failures with private roster = %s',privateRoster=>{
  const {state,data,task,queue}=fixture()
  if(privateRoster)data._usePrivateRoster()
  const originalKeys=Object.keys(task)
  for(const stamp of [1,2]){
   const suspended=cloneMowerShiftTask(task)
   expect(resumeMowerFailedTasks(state,data,queue)).toBe(false)
   data.operators.A!.timeStampMicros=stamp
   expect(resumeMowerFailedTasks(state,data,queue)).toBe(true)
   expect(task.executionFailure).toBeUndefined()
   expect(Object.keys(task)).toEqual(privateRoster?originalKeys:originalKeys.filter(k=>k!=='executionFailure'))
   expect(task.retainsExecution).toBe(true)
   expect(suspended.executionFailure?.reason).toBe(stamp===1?'failed preview':'retry failed')
   expect(cloneMowerShiftTask(task).executionFailure).toBeUndefined()
   if(stamp===1)retainMowerFailedTask(state,data,task,'retry failed')
  }
 })
 it('keeps the same failed task suspended when only unrelated global backup conditions change',()=>{
  const {state,data,task,queue}=fixture(),failure=task.executionFailure,plan=structuredClone(task.plan)
  data.planConditions=[true,false,true]
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(false)
  expect(queue.tasks).toEqual([task]);expect(task.executionFailure).toBe(failure)
  expect(task.plan).toEqual(plan);expect(task.timeMicros).toBe(0)
 })
 it('still resumes the retained work after its actual replacement reservation is released',()=>{
  const {state,data,task,queue}=fixture()
  data.reservedProductReplacements.add('R');retainMowerFailedTask(state,data,task,'replacement reserved')
  data.planConditions=[true]
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(false)
  data.reservedProductReplacements.delete('R')
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(true)
  expect(queue.tasks).toEqual([task]);expect(task.executionFailure).toBeUndefined();expect(task.timeMicros).toBe(0)
 })
 it('ignores unrelated observations and product changes',()=>{
  const {state,data,task,queue}=fixture()
  data.operators.X=new MowerOperatorState({name:'X',currentRoom:'room_2_1',currentIndex:0,mood:3,timeStampMicros:1})
  state.mowerFacilityProducts={room_1_1:'gold',room_2_1:'exp3'}
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(false)
  expect(task.executionFailure).toBeDefined()
 })
 it('keeps completed group targets in the failure observation scope and clones their retained state independently',()=>{
  const {state,data,task,queue}=fixture()
  data.plan.room_2_1=['S'];data.operators.S=new MowerOperatorState({name:'S',currentRoom:'room_2_1',currentIndex:0,mood:24,timeStampMicros:0})
  task.groupShiftExpected={['room_2_1\0'+'0']:'S'}
  retainMowerFailedTask(state,data,task,'换班实测驻员与目标不一致')
  const copied=cloneMowerShiftTask(task)
  copied.groupShiftExpected['room_2_1\0'+'0']='other';copied.executionFailure!.snapshot.observations.S![1]=3
  expect(task.groupShiftExpected['room_2_1\0'+'0']).toBe('S');expect(task.executionFailure!.snapshot.observations.S![1]).toBe(0)
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(false)
  data.operators.S.currentRoom='';data.operators.S.currentIndex=-1
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(true)
  expect(queue.tasks).toContain(task);expect(task.timeMicros).toBe(0)
 })
 it('clones request membership, locks and recovery continuations without sharing mutable state',()=>{
  const task=new MowerTask({type:T.SHIFT_OFF})
  task.coordinationRequestNames=['A'];task.productLockNames.add('A');task.productLockSlots.add('room_1_1\0'+'0')
  task.dormRecoveryRestore=['dormitory_1'];task.idleDormSearchNames={dormitory_1:['I']}
  task.releaseTargets={A:['dormitory_1',2]};task.backupRefreshRules={A:{drained:true,trading:[true,['X']]}}
  const copy=cloneMowerShiftTask(task)
  expect(copy.type).toBe(task.type);expect(copy).toBeInstanceOf(MowerTask)
  copy.coordinationRequestNames.push('B');copy.productLockNames.add('B');copy.productLockSlots.clear()
  copy.dormRecoveryRestore.push('dormitory_2');copy.idleDormSearchNames.dormitory_1!.push('Other')
  copy.releaseTargets!.A![1]=4;copy.backupRefreshRules!.A!.trading[1].push('Y')
  expect(task.coordinationRequestNames).toEqual(['A']);expect([...task.productLockNames]).toEqual(['A'])
  expect(task.productLockSlots.size).toBe(1);expect(task.dormRecoveryRestore).toEqual(['dormitory_1'])
  expect(task.idleDormSearchNames).toEqual({dormitory_1:['I']});expect(task.releaseTargets).toEqual({A:['dormitory_1',2]})
  expect(task.backupRefreshRules!.A!.trading[1]).toEqual(['X'])
 })
 it('excludes suspended failures from dispatch and scheduling without rewriting remaining work',()=>{
  const {task,queue}=fixture(),other=new MowerTask({time:1,type:T.FIAMMETTA}),plan=structuredClone(task.plan)
  queue.tasks.push(other);queue.sort()
  expect(queue.find()).toBe(other)
  scheduleMowerTasks(queue.tasks,toMowerMicros(1),{alpha:true,adjustForRunOrders:false})
  expect(queue.find()).toBe(other)
  expect(queue.tasks).toContain(task);expect(task.plan).toEqual(plan);expect(task.timeMicros).toBe(0)
  queue.removeDerived();expect(queue.tasks).toContain(task)
 })
})

function sharedFailureFixture(){
 const {state,data,task,queue}=fixture()
 data.operators.A!.operatorType='high';data.operators.A!.group='a';data.operators.A!.replacement=['R']
 data.groupShiftState={a:false,b:false}
 data.plan.room_1_3=['F']
 data.operators.F=new MowerOperatorState({name:'F',room:'room_1_3',index:0,currentRoom:'room_1_3',currentIndex:0,group:'a',replacement:['C'],groupBindings:[{group:'a',replacement:['C']},{group:'b',replacement:['D']}],operatorType:'high',mood:10,timeStampMicros:0})
 data.operators.C=new MowerOperatorState({name:'C',currentRoom:'train',currentIndex:0,mood:24,timeStampMicros:0})
 data.operators.D=new MowerOperatorState({name:'D',currentRoom:'train',currentIndex:1,mood:24,timeStampMicros:0})
 task.type=T.SHIFT_OFF
 expect(normalizeMowerSharedArrangement(data,task.plan)).toBe(false)
 expect(task.plan).toEqual({room_1_1:['R']})
 retainMowerFailedTask(state,data,task,'implicit shared replacement busy')
 return {state,data,task,queue}
}

describe('failed task dependencies from implicit shared followers',()=>{
 it('resumes the same original task when another room releases its implicit shared replacement',()=>{
  const {state,data,task,queue}=sharedFailureFixture(),plan=structuredClone(task.plan)
  data.operators.C!.currentRoom='';data.operators.C!.currentIndex=-1;data.operators.C!.timeStampMicros=1
  const feasible=structuredClone(task.plan)
  expect(normalizeMowerSharedArrangement(data,feasible)).toBe(true)
  expect(feasible).toEqual({room_1_1:['R'],room_1_3:['C']})
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(true)
  expect(queue.tasks).toEqual([task]);expect(task.timeMicros).toBe(0);expect(task.plan).toEqual(plan)
  expect(task.executionFailure).toBeUndefined()
 })
 it('resumes after a new actual measurement of the relevant shared replacement',()=>{
  const {state,data,task,queue}=sharedFailureFixture()
  data.operators.C!.timeStampMicros=1;data.operators.C!.mood=20;data.operators.C!.moodIsPrediction=false
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(true)
  expect(task.executionFailure).toBeUndefined()
 })
 it.each(['inactive-binding','unrelated','prediction'])('keeps the failure suspended for %s changes',change=>{
  const {state,data,task,queue}=sharedFailureFixture()
  if(change==='inactive-binding'){data.operators.D!.currentRoom='';data.operators.D!.currentIndex=-1;data.operators.D!.timeStampMicros=1}
  if(change==='unrelated')data.operators.Unrelated=new MowerOperatorState({name:'Unrelated',currentRoom:'room_3_3',currentIndex:0,mood:3,timeStampMicros:1})
  if(change==='prediction'){data.operators.C!.timeStampMicros=1;data.operators.C!.mood=0;data.operators.C!.moodIsPrediction=true}
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(false)
  expect(task.executionFailure).toBeDefined();expect(task.timeMicros).toBe(0)
 })
 it('resumes after the relevant shared binding selects a different replacement',()=>{
  const {state,data,task,queue}=sharedFailureFixture()
  data.operators.E=new MowerOperatorState({name:'E',mood:24,timeStampMicros:0})
  data.operators.F!.groupBindings[0]!.replacement=['E']
  expect(normalizeMowerSharedArrangement(data,structuredClone(task.plan))).toBe(true)
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(true)
  expect(task.executionFailure).toBeUndefined()
 })
})
function derivedCorrectionFixture(){
 const {state,data,queue}=fixture()
 queue.tasks=[]
 data.operators.A!.operatorType='high';data.operators.A!.replacement=['R']
 data.operators.A!.currentRoom='';data.operators.A!.currentIndex=-1
 data.operators.R!.currentRoom='room_1_1';data.operators.R!.currentIndex=0
 const task=planMowerCorrection(data,queue,true)!
 expect(task).toBeDefined();expect(task.derivedCorrection).toBe(true)
 expect(task.plan).toEqual({room_1_1:['A']})
 retainMowerFailedTask(state,data,task,'correction blocked')
 return {state,data,queue,task}
}

describe('observation-derived correction refresh',()=>{
 it('rebuilds through the real planner and failure resume while keeping task identity and deadline',()=>{
  const {state,data,queue,task}=derivedCorrectionFixture(),originalTime=task.timeMicros
  data.nowMicros=toMowerMicros(3)
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(false)
  expect(task.plan).toEqual({room_1_1:['A']})
  data.operators.A!.currentRoom='room_1_1';data.operators.A!.currentIndex=0;data.operators.A!.timeStampMicros=data.nowMicros
  data.operators.R!.currentRoom='';data.operators.R!.currentIndex=-1
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(true)
  expect(queue.tasks[0]).toBe(task);expect(task.timeMicros).toBe(originalTime)
  expect(task.plan).toEqual({});expect(task.executionFailure).toBeUndefined()
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(false)
  expect(cloneMowerShiftTask(task).derivedCorrection).toBe(true)
  expect(JSON.parse(JSON.stringify(task)).derivedCorrection).toBe(true)
 })
 it.each(['unknown','started','backup-active','backup-intent','backup-conditions','backup-explicit','product','support','restoration','strict','retry','metadata'])('preserves %s remaining or explicit requests',kind=>{
  const {state,data,queue,task}=derivedCorrectionFixture()
  if(kind==='unknown')task.derivedCorrection=false
  if(kind==='started')task.arrangementStarted=true
  if(kind==='backup-active')task.backupShiftActive=true
  if(kind==='backup-intent')task.backupShiftIntent=structuredClone(task.plan)
  if(kind==='backup-conditions')task.backupShiftConditions=[true]
  if(kind==='backup-explicit')task.backupExplicitSlots.add('room_1_1\0'+'0')
  if(kind==='product')task.productShiftLocked=true
  if(kind==='support')task.exhaustSupport=true
  if(kind==='restoration')task.dormRecoveryRestore=['A']
  if(kind==='strict')task.strictMoodLimit=true
  if(kind==='retry')task.arrangementRetryRoom='room_1_1'
  if(kind==='metadata')task.metadata='explicit request'
  retainMowerFailedTask(state,data,task,'blocked')
  const plan=structuredClone(task.plan)
  data.operators.A!.currentRoom='room_1_1';data.operators.A!.currentIndex=0;data.operators.A!.timeStampMicros=1
  data.operators.R!.currentRoom='';data.operators.R!.currentIndex=-1
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(true)
  expect(task.plan).toEqual(plan);expect(task.timeMicros).toBe(0)
 })
})

function groupCorrectionFixture(){
 const {state,data,queue}=fixture();queue.tasks=[]
 Object.assign(data.operators.A!,{operatorType:'high',group:'g',replacement:['R'],currentRoom:'',currentIndex:-1,mood:24})
 Object.assign(data.operators.R!,{currentRoom:'room_1_1',currentIndex:0})
 data.groupShiftState={g:false,unrelated:false}
 const task=planMowerCorrection(data,queue,true)!
 expect(task.plan).toEqual({room_1_1:['A']})
 return {state,data,queue,task}
}
describe('derived corrections after confirmed group changes and preview waits',()=>{
 it('refreshes only after a relevant confirmed group change',()=>{
  const {state,data,queue,task}=groupCorrectionFixture()
  retainMowerFailedTask(state,data,task,'blocked')
  data.groupShiftState.unrelated=true
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(false)
  data.groupShiftState.g=true
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(true)
  expect(task.plan).toEqual({});expect(queue.tasks[0]).toBe(task);expect(task.timeMicros).toBe(0)
 })
 it('ignores the unrelated group behind a Current slot',()=>{
  const {state,data,queue,task}=groupCorrectionFixture()
  data.plan.room_1_1!.push('B');task.plan.room_1_1!.push('Current')
  data.operators.B=new MowerOperatorState({name:'B',room:'room_1_1',index:1,currentRoom:'room_1_1',currentIndex:1,group:'unrelated',operatorType:'high',mood:24,timeStampMicros:0})
  retainMowerFailedTask(state,data,task,'blocked')
  data.groupShiftState.unrelated=true
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(false)
 })
 it('tracks an inferred resting group when no explicit group state exists',()=>{
  const {state,data,queue,task}=groupCorrectionFixture()
  delete data.groupShiftState.g
  data.operators.P=new MowerOperatorState({name:'P',room:'room_2_1',index:0,currentRoom:'room_2_1',currentIndex:0,group:'g',operatorType:'high',mood:10,timeStampMicros:0})
  retainMowerFailedTask(state,data,task,'blocked')
  data.operators.P!.currentRoom='dormitory_1';data.operators.P!.currentIndex=0
  expect(resumeMowerFailedTasks(state,data,queue)).toBe(true)
  expect(task.plan).toEqual({})
 })
 it.each([false,true])('refreshes a released backup-veto wait only for known derived intent; explicit=%s',explicit=>{
  const source=groupCorrectionFixture(),{data,queue,task}=source
  if(explicit)task.derivedCorrection=false
  const original=cloneMowerShiftTask(task)
  task.plan={};task.previewReturnVeto={conditions:[0],names:['A']};data.planConditions=[true]
  expect(parkMowerPreviewRecovery(source,task,original,[task])).toBe(true)
  expect(resumeMowerPreviewRecovery(source)).toBe(false)
  expect(data.waitingRecoveryNames.has('A')).toBe(true)
  data.groupShiftState.g=true
  expect(resumeMowerPreviewRecovery(source)).toBe(true)
  expect(data.waitingRecoveryNames.has('A')).toBe(false)
  expect(task.plan).toEqual(explicit?{room_1_1:['A']}:{})
  expect(queue.tasks[0]).toBe(task);expect(task.timeMicros).toBe(0)
  expect(task.executionFailure).toBeUndefined()
 })
})
