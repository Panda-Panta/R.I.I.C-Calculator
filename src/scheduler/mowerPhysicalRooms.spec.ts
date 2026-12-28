import {describe,it,expect} from 'vitest'
import {createRosterRuntime} from './rosterRuntime'
import {MowerSchedulingData} from './mowerSchedulingData'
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
