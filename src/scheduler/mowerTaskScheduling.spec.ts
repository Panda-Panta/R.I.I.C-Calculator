import {describe,it,expect} from 'vitest'
import native from './fixtures/mower-task-scheduling-alpha.json'
import {MowerTask,MOWER_TASK_TYPES as T} from './mowerTaskQueue'
import {scheduleMowerTasks,type MowerTaskSchedulingOptions} from './mowerTaskScheduling'
function lists<T>(source:Record<string,unknown>,isValue:(value:unknown)=>value is T):Record<string,T[]> {
 return Object.fromEntries(Object.entries(source).map(([key,value])=>{
  if(!Array.isArray(value)||!value.every(isValue))throw new Error('Invalid native fixture list: '+key)
  return [key,value.filter(isValue)]
 }))
}
describe('actual full alpha task queue scheduling',()=>{
 it.each(native.cases)('matches $name',test=>{
  const input=test.input
  const tasks=input.tasks.map(task=>new MowerTask({time:task.seconds/3600,type:T[task.type as keyof typeof T],plan:lists(task.plan,(value):value is string=>typeof value==='string'),metadata:task.metadata,adjusted:task.adjusted,strictMoodLimit:task.strict}))
  const original=[...tasks]
  const options:MowerTaskSchedulingOptions={...input,maintenance:input.maintenance?input.maintenance.map(time=>time*1_000_000) as [number,number]:undefined,dormDurations:lists(input.dormDurations,(value):value is number=>typeof value==='number')}
  const conflict=scheduleMowerTasks(tasks,input.nowMicros,options)
  expect({tasks:tasks.map(task=>({originalIndex:original.indexOf(task),timeMicros:task.timeMicros,type:task.type.key,metadata:task.metadata,adjusted:task.adjusted,plan:task.plan})),conflict:conflict?conflict.map(task=>original.indexOf(task)):null}).toEqual(test.output)
 })
})

import {createDefaultWorkspace} from '../workbench/defaults'
import {compileRosterSchedule} from './compileRosterSchedule'
import {compiledScheduleToRuntimeConfig} from './scheduleAdapter'
import {createRosterRuntime} from './rosterRuntime'
import {getMowerSourceRuntime,settleMowerSource,nextMowerSourceActionHours} from './mowerSourceRuntime'
it('uses native scheduling before selecting the next task in the source run loop',()=>{
 const ws=createDefaultWorkspace()
 for(const room of Object.values(ws.mainPlan.facilities))room.slots=[]
 for(const [room,operatorId] of [['room_1_1','芬'],['room_1_2','米格鲁'],['room_1_3','香草']] as const)ws.mainPlan.facilities[room].slots=[{occupant:{kind:'operator',operatorId},groupId:null,replacements:[]}]
 const state=createRosterRuntime(compiledScheduleToRuntimeConfig(compileRosterSchedule(ws))),source=getMowerSourceRuntime(state)
 source.initial=false
 const down=new MowerTask({time:-1/3_600_000_000,type:T.SHIFT_OFF,plan:{room_1_1:['Current'],room_1_2:['Current'],room_1_3:['Current']}})
 const order=new MowerTask({time:100/3600,type:T.RUN_ORDER,metadata:'room_1_1'})
 source.queue.tasks=[down,order]
 settleMowerSource(state,{workRate:()=>1,recoveryRate:()=>2})
 expect(source.execution).toBeUndefined()
 expect(source.queue.tasks[0]).toBe(order)
 expect(down.timeMicros).toBe(101_000_000)
 expect(nextMowerSourceActionHours(state)).toBe(100/3600)
})

describe('ideal alpha queue without reservation windows',()=>{
 it('dispatches ordinary work first at a tie, retaining stable order and identity',()=>{
  const types=[T.REFRESH_TIME,T.RUN_ORDER,T.SHIFT_ON,T.NOT_SPECIFIC,T.SHIFT_OFF]
  const tasks=types.map((type,i)=>new MowerTask({type,time:i===4?1:2,metadata:String(i)}))
  const original=[...tasks]
  const options={alpha:true,adjustForRunOrders:false}
  expect(scheduleMowerTasks(tasks,0,options)).toBeUndefined()
  expect(tasks.map(t=>original.indexOf(t))).toEqual([4,2,3,0,1])
  const stable=[...tasks]
  scheduleMowerTasks(tasks,0,options)
  expect(tasks.every((t,i)=>t===stable[i])).toBe(true)
 })
 it('merges ordinary releases around ideal orders and leaves failed work last',()=>{
  const failed=new MowerTask({time:-1,type:T.SHIFT_ON,plan:{work:['A']}})
  failed.executionFailure={reason:'waiting',rooms:['work'],snapshot:{intent:'',observations:{}}}
  const first=new MowerTask({time:1,type:T.RELEASE_DORM,metadata:'A',plan:{dormitory_1:['Free','Current']}})
  const last=new MowerTask({time:1.1,type:T.RELEASE_DORM,metadata:'B',plan:{dormitory_1:['Current','Free']}})
  const order=new MowerTask({time:last.time,type:T.REFRESH_TIME})
  const queue=[failed,order,first,last],row=last.plan.dormitory_1
  scheduleMowerTasks(queue,0,{alpha:true,adjustForRunOrders:false,configuredDelayMinutes:3})
  expect(queue).toHaveLength(3)
  expect(queue[0]).toBe(last)
  expect(queue[1]).toBe(order)
  expect(queue[2]).toBe(failed)
  expect(last.plan.dormitory_1).toBe(row)
  expect(last.releaseStartMicros).toBe(first.timeMicros)
  expect(last.releaseDormTargets()).toEqual({A:['dormitory_1',0],B:['dormitory_1',1]})
 })
 it('respects strict releases and priority support swaps even under ideal orders',()=>{
  const options={alpha:true,adjustForRunOrders:false}
  const release=new MowerTask({time:1,type:T.RELEASE_DORM,strictMoodLimit:true,plan:{dormitory_1:['Free']}})
  const due=release.timeMicros
  scheduleMowerTasks([release],0,options)
  expect(release.moodLimitDeadlineMicros).toBe(due)
  expect(release.timeMicros).toBe(due-90_000_000)
  const swap=new MowerTask({type:T.SWAP_SUPPORT})
  const fill=new MowerTask({type:T.FILL_DORM,plan:{dormitory_1:['Free']}})
  scheduleMowerTasks([fill,swap],0,options)
  expect(fill.simpleDormFill).toBe(true)
  expect(fill.timeMicros).toBe(1_000_000)
 })
 it.each([
  {configuredDelayMinutes:1e12},{executionMinutes:1e12},{runOrderDelayMinutes:NaN},
  {dormDurations:{dormitory_1:[1e12]}},{mergeIntervalMinutes:Infinity},
 ])('keeps duration validation for custom configuration %j',options=>{
  const tasks=[new MowerTask({type:T.FILL_DORM,plan:{dormitory_1:['Free']}}),new MowerTask({type:T.RELEASE_DORM}),new MowerTask({type:T.SHIFT_ON,plan:{work:['A']}})]
  expect(()=>scheduleMowerTasks(tasks,0,{alpha:true,adjustForRunOrders:false,...options})).toThrow(/Invalid Mower task time/)
 })
})
