import {describe,it,expect} from 'vitest'
import oracle from './fixtures/mower-current-room-duplicate-cache-alpha.json'
import {MowerSchedulingData} from './mowerSchedulingData'
import {MowerOperatorState} from './mowerOperatorState'
import {mowerCorrectionPlan} from './mowerCorrection'
import {mowerUpdateDetail} from './mowerObservations'
import {commitMowerGroupShifts} from './mowerSharedGroups'

function privateRoster(){
 const A=new MowerOperatorState({name:'A',currentRoom:'work',currentIndex:0})
 const B=new MowerOperatorState({name:'B',currentRoom:'dorm',currentIndex:0})
 const C=new MowerOperatorState({name:'C',currentRoom:'work',currentIndex:1})
 const data=new MowerSchedulingData({operators:{A,B,C},plan:{work:['A','C'],dorm:['B','Free']},dorms:[],nowMicros:0,alpha:true})
 data._usePrivateRoster()
 return {data,A,B,C}
}
describe('private roster position updates',()=>{
 it('shares registration order without sharing operator state across projections',()=>{
  const {data,A,B,C}=privateRoster()
  A.operatorType='high';A.room='dorm';A.group='g'
  B.operatorType='high';B.room='work';B.groupBindings=[{group:'h',replacement:[]},{group:'g',replacement:[]}]
  C.exhaustRequire=true
  expect(data._roleList('workers')).toEqual([B])
  expect(data._roleList('primary')).toEqual([A,B])
  expect(data._roleList('exhaust')).toEqual([C])
  expect(data._roleList('multi')).toEqual([B])
  const clone=data.cloneForProjection()
  const projected=clone._roleList('workers')[0]!
  expect(projected).toBe(clone.operators.B)
  expect(projected).not.toBe(B)
  projected.mood=13
  expect(B.mood).toBe(24)
  commitMowerGroupShifts(clone,{h:true})
  expect(Object.entries(clone.groupShiftState)).toEqual([['g',false],['h',true]])
  expect(data.groupShiftState).toEqual({})
  B.groupBindings=[]
  B.group='k'
  const D=new MowerOperatorState({name:'D',operatorType:'high',room:'work',group:'z'})
  data.operators.D=D
  expect(data._roleList('workers')).toEqual([B,D])
  expect(data._roleList('multi')).toEqual([])
  expect(data._bindingGroups()).toEqual(['g','k','z'])
  expect(clone._bindingGroups()).toEqual(['g','h'])
 })
 it('keeps mutable registrations on the ordinary scan outside the simulator',()=>{
  const A=new MowerOperatorState({name:'A'})
  A.groupBindings=[]
  const data=new MowerSchedulingData({operators:{A},plan:{},dorms:[],nowMicros:0})
  commitMowerGroupShifts(data,{})
  A.groupBindings.push({group:'x',replacement:[]},{group:'y',replacement:[]})
  commitMowerGroupShifts(data,{y:true})
  expect(data.groupShiftState).toEqual({x:false,y:true})
 })
 it('resolves the arrival or the displacement without losing another slot',()=>{
  const {data,A,B,C}=privateRoster()
  mowerUpdateDetail(data,'A',13,'dorm',1)
  expect(data.currentRoom('dorm',true)).toEqual(['B','A'])
  expect(data.currentOperator('work',1)).toBe(C)
  B.currentIndex=1
  A.currentIndex=0
  expect(data.currentOperator('dorm',1)).toBe(B)
  expect(data.currentRoom('dorm',true)).toEqual(['A','B'])
  expect(data._getValidPosIndex().hasCollision).toBe(false)
 })
 it('rebuilds before an intervening read, including an exception inside the observation callback',()=>{
  const {data,A,B}=privateRoster()
  expect(()=>mowerUpdateDetail(data,'B',13,'work',1,true,new Set(),()=>{
   expect(data.currentOperator('work',0)).toBe(A)
   expect(data.currentRoom('work',true)).toEqual(['B','C'])
   expect(data._getValidPosIndex().hasCollision).toBe(true)
   throw new Error('stop')
  })).toThrow('stop')
  expect(B.currentIndex).toBe(0)
  A.currentRoom='dorm'
  expect(data.currentOperator('work',0)).toBe(B)
  expect(data.currentRoom('work',true)).toEqual(['B','C'])
 })
 it('falls back after unrelated moves and fresh registrations while a slot is disputed',()=>{
  const {data,A,B,C}=privateRoster()
  A.currentRoom='dorm'
  C.currentIndex=0
  B.currentIndex=1
  expect(data.currentOperator('work',0)).toBe(C)
  expect(data.currentRoom('dorm',true)).toEqual(['A','B'])
  B.currentIndex=0
  const D=new MowerOperatorState({name:'D',currentRoom:'dorm',currentIndex:0})
  data.operators.D=D
  data.syncOperatorRegistration(D)
  B.currentIndex=1
  expect(data.currentOperator('dorm',0)).toBe(A)
  expect(data.currentRoom('dorm',true)).toEqual(['D','B'])
  const clone=data.cloneForProjection()
  clone.operators.D!.currentRoom=''
  expect(clone.currentRoom('dorm',true)).toEqual(['A','B'])
  expect(data.currentRoom('dorm',true)).toEqual(['D','B'])
 })
})
describe('actual Mower duplicate cached positions',()=>{
 for(const fixture of oracle.cases)it('preserves separate room and per-slot lookups for '+fixture.input.order.join(','),()=>{
  const operators=Object.fromEntries(fixture.input.order.map(name=>[name,new MowerOperatorState({name,room:name==='A'?'room_A':'',index:name==='A'?0:-1,operatorType:name==='A'?'high':'low',currentRoom:'room_A',currentIndex:0,mood:20,timeStampMicros:0})]))
  const data=new MowerSchedulingData({operators,plan:{room_A:['A']},dorms:[],nowMicros:0})
  expect(data.currentRoom('room_A',true)).toEqual(fixture.output.currentRoom)
  expect(data.currentOperator('room_A',0)?.name).toBe(fixture.output.currentOperator)
  expect(mowerCorrectionPlan(data)).toEqual(fixture.output.correction)
 })
})
