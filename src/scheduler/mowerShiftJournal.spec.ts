import {describe,expect,it,vi} from 'vitest'
import {MowerOperatorState} from './mowerOperatorState'
import {MowerSchedulingData,MowerDormState} from './mowerSchedulingData'
import {MOWER_TASK_TYPES as T,MowerTask,MowerTaskQueue} from './mowerTaskQueue'
import {checkpointMowerShift,originalMowerShift,rollbackMowerShift} from './mowerShiftJournal'
import {prepareMowerShiftCycle,type MowerShiftModel} from './mowerShiftCycle'
import * as ordinary from './mowerOrdinaryPlanning'
import * as correction from './mowerCorrection'
import * as candidates from './mowerAlphaCandidates'
import {commitMowerGroupShifts,mowerArrangementGroupTransitions} from './mowerSharedGroups'

function fixture(){
 const operators:Record<string,MowerOperatorState>={}
 const plan={room_1_1:['A','B'],room_1_2:['C'],dormitory_1:['K0','K1','Free','Free','Free']}
 for(const [room,row] of Object.entries(plan))row.forEach((name,index)=>{
  if(name!=='Free')operators[name]=new MowerOperatorState({name,room,index,currentRoom:room,currentIndex:index,operatorType:'high'})
 })
 for(const [index,name] of ['R','S'].entries()){
  operators[name]=new MowerOperatorState({name,currentRoom:'dormitory_1',currentIndex:index+2,temporaryDormFill:true,dormMoodFallback:'dormitory_1',mood:15,timeStampMicros:0})
 }
 const dorms=[new MowerDormState(['dormitory_1',2],'R',123),new MowerDormState(['dormitory_1',3],'S',456)]
 const data=new MowerSchedulingData({alpha:true,operators,plan,dorms,nowMicros:0})
 const swap=(d:MowerSchedulingData)=>d
 const model:MowerShiftModel={count:0,swap,emptyPlanSwap:swap,evaluate:()=>[],transition:()=>({}),activate:()=>{}}
 const task=new MowerTask({type:T.SHIFT_ON,plan:{room_1_1:['R','C'],room_1_2:['R']}})
 const queue=new MowerTaskQueue(),other=new MowerTask({type:T.RUN_ORDER,time:99})
 queue.tasks=[task,other]
 return {data,task,queue,other,model}
}

describe('private shift preview',()=>{
 it('restores task ownership, queue identity and the first fallback after multiple writes',()=>{
  const {data,task,queue,other,model}=fixture()
  data._usePrivateRoster()
  task.backupExplicitSlots.add('room_1_1\0'+'0')
  task.groupShiftTransitions={before:true}
  delete task.executionFailure
  const before=structuredClone(task),keys=Object.keys(task)
  const checkpoint=checkpointMowerShift(data,task,queue,model)
  expect(checkpoint.journal).toBeDefined()
  task.plan={};task.groupShiftTransitions={after:false};task.backupExplicitSlots=new Set()
  task.coordinationRequestNames=['changed'];task.ordinaryCoordination=true
  task.backupGroup='changed';task.backupShiftConditions=[];task.backupShiftIntent={room_1_1:['B','A']}
  task.dormFillPlan={dormitory_1:['Free']};task.backupRefreshRules={A:{drained:true,trading:[false,[]]}}
  task.previewReturnVeto={names:['A'],conditions:[1]}
  queue.tasks=[task]
  const resident=data.operators.R!
  checkpoint.journal!.writeFallback(resident,'dormitory_2')
  checkpoint.journal!.writeFallback(resident,'')
  checkpoint.journal!.writeFallback(resident,'')
  expect(resident.dormMoodFallback).toBe('')
  const saved=originalMowerShift(checkpoint,task)
  expect(saved.plan).toEqual(before.plan)
  saved.plan.room_1_1![0]='changed'
  rollbackMowerShift(checkpoint,task,queue)
  expect(structuredClone(task)).toEqual(before)
  expect(Object.keys(task)).toEqual(keys)
  expect(queue.tasks).toHaveLength(2)
  expect(queue.tasks[0]).toBe(task);expect(queue.tasks[1]).toBe(other)
  expect(resident.dormMoodFallback).toBe('dormitory_1')
 })
 it('journals a changed fallback from a real completed projection before final validation',()=>{
  const {data,task,queue,model}=fixture()
  data._usePrivateRoster()
  const departing=data.operators.A!
  departing.group='a';departing.replacement=['R'];departing.mood=5;departing.timeStampMicros=0
  departing.dormMoodFallback='dormitory_2'
  task.type=T.SHIFT_OFF
  task.plan={room_1_1:['R','Current'],dormitory_1:['Current','Current','A','Current','Current']}
  const intent=structuredClone(task.plan)
  const checkpoint=checkpointMowerShift(data,task,queue,model)
  expect(checkpoint.journal).toBeDefined()
  commitMowerGroupShifts(data,{})
  task.groupShiftTransitions=mowerArrangementGroupTransitions(data,task.plan)
  prepareMowerShiftCycle(data,task,queue,model,{},undefined,checkpoint.journal)
  expect(task.plan.dormitory_1).toContain('A')
  expect(departing.dormMoodFallback).toBe('')
  expect(departing.currentRoom).toBe('room_1_1')
  rollbackMowerShift(checkpoint,task,queue)
  expect(departing.dormMoodFallback).toBe('dormitory_2')
  expect(task.plan).toEqual(intent)
 })
 it.each([false,true])('includes a vacated unmentioned room and respects urgent reservations=%s',urgent=>{
  const {data,task,queue,other,model}=fixture()
  data._usePrivateRoster()
  task.plan={room_1_1:['C','Current']}
  if(urgent)other.urgentRecoveryReservedSlots=['room_1_1\0'+'0']
  const checkpoint=checkpointMowerShift(data,task,queue,model)
  expect(checkpoint.journal).toBeDefined()
  // Stop correction from refilling the vacated room in a second pass.
  const skipCorrection=vi.spyOn(correction,'mowerCorrectionPlan').mockReturnValue({})
  try{prepareMowerShiftCycle(data,task,queue,model,{},undefined,checkpoint.journal)}
  finally{skipCorrection.mockRestore()}
  expect(task.plan).toEqual(urgent?{}:{room_1_1:['C','Current'],room_1_2:['Free']})
  expect(task.backupShiftIntent).toEqual({room_1_1:['C','Current']})
  expect(data.operators.C!.currentRoom).toBe('room_1_2')
  expect(data.currentOperator('room_1_1',0)?.name).toBe('A')
 })
 it('keeps untouched Current rows and detaches the final arrangement from the original intent',()=>{
  const {data,task,queue,model}=fixture()
  data._usePrivateRoster()
  const source=task.plan={room_1_1:['C','Current'],room_1_2:['Current'],dormitory_1:Array<string>(5).fill('Current')}
  const original=structuredClone(source)
  const checkpoint=checkpointMowerShift(data,task,queue,model)
  expect(checkpoint.journal).toBeDefined()
  const skipCorrection=vi.spyOn(correction,'mowerCorrectionPlan').mockReturnValue({})
  try{prepareMowerShiftCycle(data,task,queue,model,{},undefined,checkpoint.journal)}
  finally{skipCorrection.mockRestore()}
  expect(task.plan).toEqual({room_1_1:['C','Current'],room_1_2:['Free']})
  expect(task.backupShiftIntent).toEqual(original)
  expect(task.backupShiftIntent!.room_1_1).not.toBe(source.room_1_1)
  expect(task.backupShiftIntent!.dormitory_1).not.toBe(source.dormitory_1)
  task.plan.room_1_1![0]='edited'
  expect(task.backupShiftIntent).toEqual(original)
  task.backupShiftIntent!.room_1_2![0]='edited'
  expect(source).toEqual(original)
  rollbackMowerShift(checkpoint,task,queue)
  expect(task.plan).toEqual(original)
 })
 it('collects only appended ordinary requests across separate preview steps',()=>{
  const {data,task,queue,other,model}=fixture()
  data._usePrivateRoster()
  task.plan={room_1_1:['Current','Current']}
  other.ordinaryCoordination=true;other.coordinationRequestNames=['B']
  const checkpoint=checkpointMowerShift(data,task,queue,model)
  const extra=new MowerTask({type:T.SHIFT_OFF,plan:{room_1_1:['R','Current'],dormitory_1:['Current','Current','A','Current','Current']}})
  extra.ordinaryCoordination=true;extra.coordinationRequestNames=['A','A','C']
  const rest=vi.spyOn(ordinary,'mowerResting')
   .mockImplementationOnce((_,local)=>{local.tasks.push(extra);return extra.plan})
   .mockReturnValue({})
  const reorder=vi.spyOn(ordinary,'mowerTryReorder').mockReturnValue({})
  const skipCorrection=vi.spyOn(correction,'mowerCorrectionPlan').mockReturnValue({})
  try{
   prepareMowerShiftCycle(data,task,queue,model,{},undefined,checkpoint.journal)
   expect(rest).toHaveBeenCalledTimes(2)
  }finally{rest.mockRestore();reorder.mockRestore();skipCorrection.mockRestore()}
  expect(task.backupShiftIntent).toEqual({room_1_1:['Current','Current']})
  expect(task.plan.dormitory_1).toContain('A')
  expect(task.coordinationRequestNames).toEqual(['A'])
  expect(task.ordinaryCoordination).toBe(true)
  expect(extra.coordinationRequestNames).toEqual(['A','A','C'])
  expect(data.operators.A!.currentRoom).toBe('room_1_1')
  expect(queue.tasks).toEqual([task,other])
 })
 it.each([false,true])('detects a repeated state and refreshes pending standby claims=%s',standby=>{
  const {data,task,queue,other,model}=fixture()
  data._usePrivateRoster()
  task.plan={room_1_1:['A','Current']}
  if(standby){
   other.type=T.SHIFT_ON;other.plan={room_1_1:['Current','B']}
   other.dormRecoveryRestore=['B']
  }
  const before=structuredClone(task),original=JSON.stringify(data)
  const checkpoint=checkpointMowerShift(data,task,queue,model)
  const rest=vi.spyOn(ordinary,'mowerResting').mockReturnValue({room_1_1:['A','Current']})
  const reorder=vi.spyOn(ordinary,'mowerTryReorder').mockReturnValue({})
  const reservations=vi.spyOn(candidates,'mowerDormTaskReservations')
  try{
   expect(()=>prepareMowerShiftCycle(data,task,queue,model,{},undefined,checkpoint.journal)).toThrow('完整换班预演出现循环')
   expect(rest).toHaveBeenCalledTimes(1)
   expect(reservations).toHaveBeenCalledTimes(standby?2:1)
  }finally{rest.mockRestore();reorder.mockRestore();reservations.mockRestore()}
  rollbackMowerShift(checkpoint,task,queue)
  expect(structuredClone(task)).toEqual(before)
  expect(queue.tasks).toEqual([task,other])
  expect(JSON.stringify(data)).toBe(original)
 })
 it.each(['public','custom','backup','shared','missingField'] as const)('keeps eager copies for %s inputs and rolls back in-place edits',mode=>{
  const {data,task,queue,other,model}=fixture()
  if(mode!=='public')data._usePrivateRoster()
  if(mode==='custom')model.swap=d=>d
  if(mode==='backup')model.count=1
  if(mode==='shared')data.operators.A!.groupBindings=[{group:'a',replacement:['R']},{group:'b',replacement:['S']}]
  if(mode==='missingField')delete task.backupShiftIntent
  const checkpoint=checkpointMowerShift(data,task,queue,model)
  expect(checkpoint.journal).toBeUndefined()
  task.plan.room_1_1![0]='edited';task.backupExplicitSlots.add('edited')
  task.backupShiftIntent={};queue.tasks.pop()
  data.operators.S!.dormMoodFallback='edited'
  rollbackMowerShift(checkpoint,task,queue)
  expect(task.plan.room_1_1).toEqual(['R','C'])
  expect(task.backupExplicitSlots.size).toBe(0)
  expect(Object.prototype.hasOwnProperty.call(task,'backupShiftIntent')).toBe(mode!=='missingField')
  expect(queue.tasks[1]).toBe(other)
  expect(data.operators.S!.dormMoodFallback).toBe('dormitory_1')
 })
 it.each(['arrangementStarted','productShiftLocked','backupShiftActive'] as const)('retains physical progress once %s is set',flag=>{
  const {data,task,queue,model}=fixture()
  data._usePrivateRoster();task[flag]=true
  const checkpoint=checkpointMowerShift(data,task,queue,model)
  expect(checkpoint.journal).toBeUndefined()
  task.plan={};queue.tasks=[task];data.operators.S!.dormMoodFallback=''
  rollbackMowerShift(checkpoint,task,queue)
  expect(task.plan).toEqual({});expect(queue.tasks).toEqual([task])
  expect(data.operators.S!.dormMoodFallback).toBe('')
 })
 it.each([false,true])('matches full projection with repeated destinations, implicit moves, bed timers and collision=%s',collision=>{
  const preview=(sparse:boolean)=>{
   const {data,queue,task,model}=fixture()
   data._usePrivateRoster()
   if(collision)data.operators.B!.currentIndex=0
   const checkpoint=checkpointMowerShift(data,task,queue,model)
   expect(checkpoint.journal).toBeDefined()
   const original=JSON.stringify(data)
   const stop=new Error('stop after projection')
   let result:MowerSchedulingData|undefined
   const spy=vi.spyOn(ordinary,'mowerResting').mockImplementationOnce(sim=>{result=sim;throw stop})
   try{
    expect(()=>prepareMowerShiftCycle(data,task,queue,model,{reservedNames:new Set(['S'])},undefined,sparse?checkpoint.journal:undefined)).toThrow(stop)
   }finally{spy.mockRestore()}
   expect(JSON.stringify(data)).toBe(original)
   return result!
  }
  const expected=preview(false),actual=preview(true)
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected))
  expect(actual.operators.R!.currentRoom).toBe('room_1_2')
  expect(actual.operators.R!.temporaryDormFill).toBe(false)
  expect(actual.operators.C!.currentRoom).toBe('room_1_1')
  expect(actual.dorms[0]!.timeMicros).toBeUndefined()
  expect(actual.dorms[1]!.timeMicros).toBe(456)
 })
})
