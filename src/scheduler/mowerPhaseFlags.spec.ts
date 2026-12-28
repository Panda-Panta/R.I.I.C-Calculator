import {describe,it,expect} from 'vitest'
import {createDefaultWorkspace} from '../workbench/defaults'
import {compileRosterSchedule} from './compileRosterSchedule'
import {compiledScheduleToRuntimeConfig} from './scheduleAdapter'
import {createRosterRuntime} from './rosterRuntime'
import {getMowerSourceRuntime,nextMowerSourceActionHours,settleMowerSource} from './mowerSourceRuntime'
import {MowerTask,MOWER_TASK_TYPES as T} from './mowerTaskQueue'
const rates={workRate:()=>1,recoveryRate:()=>2}
function scenario(){
 const ws=createDefaultWorkspace()
 for(const room of Object.values(ws.mainPlan.facilities))room.slots=[]
 ws.mainPlan.facilities.room_1_1.slots=[{occupant:{kind:'operator',operatorId:'芬'},groupId:null,replacements:[]}]
 ws.mainPlan.conf.workaholic=['芬']
 const state=createRosterRuntime(compiledScheduleToRuntimeConfig(compileRosterSchedule(ws))),source=getMowerSourceRuntime(state)
 const task=new MowerTask();task.timeMicros=-1;source.queue.tasks=[task]
 return{state,source,task}
}
describe('default infra_main phase flags follow native execution',()=>{
 it('skips all phases at the actual one-minute pending-task gate after consuming the selected task',()=>{
  const {state,source,task}=scenario(),next=new MowerTask({time:50/3600})
  source.queue.tasks.push(next)
  settleMowerSource(state,rates)
  expect(source.queue.tasks).not.toContain(task)
  expect(source.runFlags).toEqual({planned:true,todoTask:true,collectNotification:true})
  expect(source.runReturn).toBeUndefined()
 })
 it('latches planned and todo before notification sleep, then completes notification after waking',()=>{
  const {state,source}=scenario()
  settleMowerSource(state,rates)
  expect(source.runReturn).toEqual({wakeMicros:1_000_000,finishFallback:true})
  expect(source.runFlags).toEqual({planned:true,todoTask:true,collectNotification:false})
  state.time=1/3600
  settleMowerSource(state,rates)
  expect(source.runReturn).toBeUndefined()
  expect(source.runFlags).toEqual({planned:true,todoTask:true,collectNotification:true})
 })
 it('RE_ORDER invokes native skip after the final room-return continuation',()=>{
  const {state,source}=scenario(),reorder=new MowerTask({type:T.RE_ORDER,plan:{room_1_1:['Current']}})
  reorder.timeMicros=-1
  source.queue.tasks=[reorder,new MowerTask({time:5})]
  settleMowerSource(state,rates)
  expect(source.execution).toBeDefined()
  state.time=source.execution!.wakeMicros/3_600_000_000
  settleMowerSource(state,rates)
  expect(source.execution).toBeUndefined()
  expect(source.runFlags).toEqual({planned:true,todoTask:true,collectNotification:true})
  expect(source.runReturn).toBeUndefined()
 })
})

describe('outer run wake and mutable dispatch queue',()=>{
 it.each([
  {until:60_000_000,ordinary:false,wake:undefined},
  {until:60_000_001,ordinary:false,wake:7},
  {until:60_000_000,ordinary:true,wake:7},
 ])('keeps an unread refresh behind a strict release at $until us, ordinary=$ordinary',({until,ordinary,wake})=>{
  const {state,source}=scenario()
  source.initial=false;source.startupRunOrderCheckPending=false
  state.config.mowerRunLoopClock={minimumClockStepMicros:7,notificationSleepMicros:1_000_000}
  const refresh=new MowerTask({type:T.REFRESH_TIME,metadata:'room_1_1'})
  const release=new MowerTask({type:T.RELEASE_DORM,strictMoodLimit:true,plan:{dormitory_1:['Free']}})
  release.timeMicros=until
  source.queue.tasks=[release,refresh]
  source.runFlags={planned:true,todoTask:true,collectNotification:true}
  source.phaseExecution={steps:(function*(){if(ordinary)source.queue.tasks.push(new MowerTask())})(),wakeMicros:0,skipPlanning:true}
  settleMowerSource(state,rates)
  expect(source.runReturn?.wakeMicros).toBe(wake)
  expect(nextMowerSourceActionHours(state)).toBe((wake??until)/3_600_000_000)
  expect(source.queue.tasks).toContain(refresh)
  expect(refresh.timeMicros).toBe(0)
 })
 it('reads changes to tasks, group assignments and observation deadlines even at the same clock',()=>{
  const {state,source}=scenario()
  source.initial=false;source.startupRunOrderCheckPending=false
  const a=new MowerTask({time:1}),b=new MowerTask({time:2})
  const first=[a,b]
  source.queue.tasks=first
  expect(nextMowerSourceActionHours(state,rates)).toBe(1)
  expect(nextMowerSourceActionHours(state,rates)).toBe(1)
  source.queue.tasks=[new MowerTask({time:3})]
  expect(nextMowerSourceActionHours(state,rates)).toBe(3)
  source.queue.tasks=first
  a.groupShiftExpected.room_1_1='芬'
  a.groupShiftTransitions.g=true
  b.timeMicros=49
  expect(nextMowerSourceActionHours(state,rates)).toBe(49/3_600_000_000)
  expect(source.queue.tasks[0]).toBe(b)
  expect(source.data.pendingGroupTransitions).toEqual({g:true})
  a.groupShiftExpected={}
  expect(nextMowerSourceActionHours(state,rates)).toBe(49/3_600_000_000)
  expect(source.data.pendingGroupTransitions).toEqual({})
  let observation=31
  state.mowerBackupObservationWakeMicros=()=>observation
  expect(nextMowerSourceActionHours(state,rates)).toBe(31/3_600_000_000)
  observation=11
  expect(nextMowerSourceActionHours(state,rates)).toBe(11/3_600_000_000)
 })
})
