import {describe,expect,it} from 'vitest'
import {createDefaultWorkspace} from '../workbench/defaults'
import {importMowerJson,exportMowerJson} from '../workbench/compat/mowerJson'
import {createBackupPlanController} from './backupPlans'
import {compileRosterSchedule} from './compileRosterSchedule'
import {compiledScheduleToRuntimeConfig} from './scheduleAdapter'
import {createRosterRuntime} from './rosterRuntime'
import {getMowerSourceRuntime} from './mowerSourceRuntime'
import {prepareMowerShiftBackup} from './mowerShiftCycle'
import {MowerTask,MOWER_TASK_TYPES as T} from './mowerTaskQueue'

function fixture(configure?:(workspace:ReturnType<typeof createDefaultWorkspace>)=>void){
 const workspace=createDefaultWorkspace()
 workspace.mainPlan.facilities.room_1_1.slots=[{occupant:{kind:'operator',operatorId:'char_123_fang'},groupId:null,replacements:['char_240_wyvern']}]
 workspace.compatibility.unrecognizedFields.backup_groups=[
  {id:'a',name:'A',trigger:"op_data.operators['芬'].is_working()"},
  {id:'b',name:'B',trigger:'True'},
 ]
 workspace.compatibility.backupPlans=[
  {name:'shared',trigger:'True'},
  {group_ids:['default'],type:'exclusive',trigger:'True'},
  {group_ids:['a'],trigger:'True'},
  {group_ids:['a'],type:'exclusive',trigger:'True'},
  {group_ids:['a'],type:'exclusive',trigger:'True'},
  {group_ids:['b'],trigger:'False'},
 ]
 configure?.(workspace)
 const compiled=compileRosterSchedule(workspace),config=compiledScheduleToRuntimeConfig(compiled)
 config.mowerAlpha=true
 const state=createRosterRuntime(config),controller=createBackupPlanController(compiled,state)
 return {workspace,state,controller,source:getMowerSourceRuntime(state)}
}
describe('backup group runtime',()=>{
 it('shares a backup across only its listed groups',()=>{
  const f=fixture(workspace=>{(workspace.compatibility.backupPlans[0] as Record<string,unknown>).group_ids=['a','b']})
  const data=f.source.data
  data.operators.char_123_fang!.currentRoom=''
  f.controller.evaluate('END')
  expect(f.source.data.backupGroup).toEqual(['default','b'])
  expect(f.controller.active[0]).toBe(true)
  f.source.data.backupGroup='default'
  f.source.data.operators.char_123_fang!.currentRoom='room_1_1';f.source.data.operators.char_123_fang!.currentIndex=0
  expect(f.state.mowerShiftModel!.select!(f.source.data).conditions[0]).toBe(true)
 })
 it('keeps the default exclusive when all custom conditions are false',()=>{
  const f=fixture(workspace=>{workspace.compatibility.unrecognizedFields.backup_groups=[{id:'a',name:'A',trigger:'False'},{id:'b',name:'B',trigger:'False'}]})
  f.controller.evaluate('END')
  expect(f.controller.active).toEqual([true,true,false,false,false,false])
  expect(f.source.data.backupGroup).toBe('default')
 })
 it('evaluates group-only inventory conditions for observation wakeups',()=>{
  const f=fixture(workspace=>{workspace.compatibility.unrecognizedFields.backup_groups=[{id:'a',name:'A',trigger:"op_data.inventory_count('赤金') > 0"},{id:'b',name:'B',trigger:'False'}]})
  expect(f.state.mowerBackupObservationWakeMicros).toBeTypeOf('function')
 })
 it('keeps defaults active and reselects legacy groups in document order',()=>{
  const f=fixture(),data=f.source.data,op=data.operators.char_123_fang!
  op.currentRoom='';op.currentIndex=-1
  f.controller.evaluate('END')
  expect(f.controller.active).toEqual([true,true,false,false,false,false])
  expect(f.source.data.backupGroup).toEqual(['default','b'])
  f.source.data.operators.char_123_fang!.currentRoom='room_1_1';f.source.data.operators.char_123_fang!.currentIndex=0
  f.controller.evaluate('END')
  expect(f.source.data.backupGroup).toEqual(['default','a'])
  expect(f.controller.active).toEqual([true,true,true,true,false,false])
 })
 it('keeps the active exclusive even when an earlier one is eligible',()=>{
  const f=fixture(),data=f.source.data
  data.backupGroup='a';data.planConditions=[false,false,true,false,true,false]
  data.operators.char_123_fang!.currentRoom='room_1_1'
  data.operators.char_123_fang!.currentIndex=0
  const selected=f.state.mowerShiftModel!.select!(data)
  expect(selected).toEqual({groupId:['default','a'],conditions:[true,true,true,false,true,false]})
 })
 it('keeps projected group selection isolated until activation',()=>{
  const f=fixture(),task=new MowerTask({type:T.SELF_CORRECTION,plan:{room_1_1:['char_240_wyvern']}})
  f.source.data.operators.char_123_fang!.currentRoom='room_1_1'
  f.source.data.operators.char_123_fang!.currentIndex=0
  prepareMowerShiftBackup(f.source.data,task,f.state.mowerShiftModel!)
  expect(task.backupGroup).toEqual(['default','b'])
  expect(f.source.data.backupGroup).toBe('default')
  f.state.mowerShiftModel!.activate(task.backupShiftConditions!,task)
  expect(f.source.data.backupGroup).toEqual(['default','b'])
 })
 it('roundtrips groups and types through calculator JSON export',()=>{
  const f=fixture(),json=exportMowerJson(f.workspace)
  const imported=importMowerJson(json)
  expect(JSON.parse(exportMowerJson(imported))).toEqual(JSON.parse(json))
  expect((imported.compatibility.unrecognizedFields.backup_groups as {trigger:unknown}[])[1]!.trigger).toEqual({left:'True',operator:'',right:''})
  expect((imported.compatibility.backupPlans[0] as {trigger:unknown}).trigger).toEqual({left:'True',operator:'',right:''})
 })
})

describe('Mower alpha concurrent backup groups',()=>{
 it('resolves asymmetric exclusions in declaration order and reserves all shared memberships',()=>{
  const f=fixture(w=>{
   w.compatibility.unrecognizedFields.backup_groups=[
    {id:'a',name:'A',exclusive_with:[]},
    {id:'b',name:'B',exclusive_with:['a']},
    {id:'c',name:'C',trigger:'True',exclusive_with:[]},
   ]
   w.compatibility.backupPlans=[
    {trigger:'True'},
    {group_ids:['a','c'],type:'exclusive',trigger:'True'},
    {group_ids:['c'],type:'exclusive',trigger:'True'},
    {group_ids:['a'],type:'exclusive',trigger:'True'},
    {group_ids:['b'],trigger:'True'},
    {group_ids:['default'],type:'exclusive',trigger:'True'},
   ]
  })
  const data=f.source.data,select=f.state.mowerShiftModel!.select!
  expect(select(data)).toEqual({groupId:['default','a','c'],conditions:[true,true,false,false,false,true]})
  data.planConditions=[true,false,true,false,false,true]
  expect(select(data).conditions).toEqual([true,false,true,true,false,true])
  expect((f.workspace.compatibility.unrecognizedFields.backup_groups as {exclusive_with:string[]}[])[0]!.exclusive_with).toEqual([])
 })
 it.each([['a'],['default'],['absent'],['b','b'],'b',null].map(excluded=>({excluded})))('rejects malformed exclusions %#',({excluded})=>{
  expect(()=>fixture(w=>{w.compatibility.unrecognizedFields.backup_groups=[
   {id:'a',name:'A',exclusive_with:excluded},
   {id:'b',name:'B'},
  ]})).toThrow(/互斥/)
 })
})
