import {describe,it,expect} from 'vitest'
import {createRosterRuntime} from './rosterRuntime'
import {MowerDormState,MowerSchedulingData} from './mowerSchedulingData'
import {MowerOperatorState} from './mowerOperatorState'
import {mowerRefreshDormTime,mowerRoomReadIndexes,mowerUpdateDetail} from './mowerObservations'
import {MOWER_TASK_TYPES as T,MowerTask} from './mowerTaskQueue'
import {MowerPhysicalRooms} from './mowerPhysicalRooms'

function fixture(){
 const state=createRosterRuntime({positions:[],beds:[]})
 state.occupants={work_1:'B',other_0:'C',work_0:'A',dorm_0:'K'}
 state.bedOccupants={dorm_1:'D'}
 const data=new MowerSchedulingData({plan:{work:['A','B'],other:['C'],dorm:['K','Free']},operators:{},dorms:[],nowMicros:0})
 const index=()=>new MowerPhysicalRooms(data,state,0,new Set(['work_0','work_1','other_0']))
 return {state,data,index}
}
describe('physical room confirmation for simulator-owned tables',()=>{
 it('keeps automatic reads separate from Fiammetta and live eligibility',()=>{
  const {state}=fixture(),room='dormitory_1'
  state.occupants={};state.bedOccupants={}
  const K=new MowerOperatorState({name:'K',room}),F=new MowerOperatorState({name:'F',room,nativeName:'菲亚梅塔'})
  const free=new MowerDormState([room,2]),automatic=new MowerDormState([room,3],'',undefined,true)
  const overlap=new MowerDormState([room,4])
  const data=new MowerSchedulingData({alpha:true,plan:{[room]:['K','F','Free','K','Free']},operators:{K,F},dorms:[free,automatic,overlap],nowMicros:0})
  data.groupDorms=[new MowerDormState([room,4])]
  const rooms=new MowerPhysicalRooms(data,state,0,new Set()),row=rooms.byRoom[room]!
  expect(row.fixedBeds).toEqual([null,null,free,undefined,undefined])
  expect(row.automaticReads).toBe(0b10110)
  for(const task of [undefined,new MowerTask({type:T.FIAMMETTA})]){
   const requested=[0,2,2,-1,1.5,31]
   expect(mowerRoomReadIndexes(data,room,task,requested,true,row.automaticReads)).toBe(mowerRoomReadIndexes(data,room,task,requested,true))
  }
  expect(rooms.sameDormTables()).toBe(true)
  data.dorms=[new MowerDormState([room,2]),automatic,overlap]
  expect(rooms.sameDormTables()).toBe(false)
  const rebuilt=new MowerPhysicalRooms(data,state,0,new Set())
  expect(rebuilt.byRoom[room]!.fixedBeds![2]).toBe(data.dorms[0])
  data.groupDorms.pop()
  expect(rebuilt.sameDormTables()).toBe(false)
 })
 it.each([false,true])('uses the original bed for departure and the new bed for confirmation (alpha=%s)',alpha=>{
  const state=createRosterRuntime({positions:[],beds:[]}),room='dormitory_1'
  const A=new MowerOperatorState({alpha,name:'A',currentRoom:room,currentIndex:0,mood:10,timeStampMicros:0})
  const first=new MowerDormState([room,0],'A',100),second=new MowerDormState([room,1])
  const data=new MowerSchedulingData({alpha,operators:{A},plan:{[room]:['Free','Free']},dorms:[first,second],nowMicros:10})
  data._usePrivateRoster()
  const beds=new MowerPhysicalRooms(data,state,0,new Set()).byRoom[room]!.fixedBeds!
  expect(mowerUpdateDetail(data,'A',12,room,0,true,undefined,undefined,beds[0])).toBe(alpha?undefined:0)
  expect(first.timeMicros).toBe(alpha?100:undefined)
  expect(mowerUpdateDetail(data,'A',12,room,1,true,undefined,undefined,beds[1])).toBe(1)
  expect(first.name).toBe('')
  expect(first.timeMicros).toBeUndefined()
  mowerRefreshDormTime(data,room,1,'A',200,undefined,beds[1])
  expect(second.name).toBe('A')
  expect(second.timeMicros).toBe(200)
  if(alpha)expect(A.dormRecoveryObservation).toEqual([room,1,10,200])
 })
 it('moves across tables in insertion order, retains exact slots, and clears a short row',()=>{
  const {state,index}=fixture(),rooms=index()
  expect(rooms.valid).toBe(true)
  expect(rooms.confirm(state,'work',['C','D'],[false,false],false)).toBe(3)
  expect(Object.keys(state.workPositionChanges!)).toEqual(['B','C','A'])
  expect(Object.keys(state.occupants)).toEqual(['dorm_0','work_0','work_1'])
  expect(rooms.byRoom.other!.names).toEqual([''])
  expect(rooms.byRoom.dorm!.names).toEqual(['K',''])
  expect(rooms.byRoom.work!.names).toEqual(['C','D'])
  expect(rooms.recheck(2)).toBe(true)
  expect(rooms.confirm(state,'work',['C','D'],[false,false],false)).toBe(0)
  expect(rooms.confirm(state,'work',['C'],[false],false)).toBe(1)
  expect(rooms.byName.D).toBeUndefined()
  expect(rooms.byRoom.work!.names).toEqual(['C',''])
  expect(state.workPositionChanges).toEqual({A:1,B:1,C:1,D:1})
  expect(rooms.confirm(state,'dorm',['K','B'],[true,true],true)).toBe(3)
  expect(state.occupants).toEqual({work_0:'C'})
  expect(state.bedOccupants).toEqual({dorm_0:'K',dorm_1:'B'})
  expect(rooms.confirm(state,'dorm',['K'],[false],true)).toBe(3)
  expect(state.bedOccupants).toEqual({})
  expect(rooms.recheck(5)).toBe(true)
 })
 it('declines irregular or ambiguous rows before any write',()=>{
  const {state,data,index}=fixture(),rooms=index()
  const before=JSON.stringify(state)
  for(const row of [['A','A'],['Free'],['Current'],[''],['A','B','C']]){
   expect(rooms.confirm(state,'work',row,[false,false],false)).toBeUndefined()
   expect(JSON.stringify(state)).toBe(before)
  }
  state.bedOccupants.dorm_1='A'
  expect(index().valid).toBe(false)
  state.bedOccupants.dorm_1='D'
  data.plan.work_more=['E']
  expect(index().valid).toBe(false)
 })
 it('rejects reordered, moved or edited tables at an epoch change',()=>{
  const {state,index}=fixture(),rooms=index()
  delete state.occupants.work_1
  expect(rooms.recheck(1)).toBe(false)
  state.occupants.work_1='B'
  expect(rooms.recheck(2)).toBe(false)
  const rebuilt=index()
  state.bedOccupants.dorm_1='E'
  expect(rebuilt.recheck(3)).toBe(false)
  expect(index().byRoom.dorm!.names).toEqual(['K','E'])
 })
})
