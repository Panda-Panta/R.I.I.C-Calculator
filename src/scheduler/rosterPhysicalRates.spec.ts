import {describe,expect,it} from 'vitest'
import {advanceRoster,advanceRosterSynced,capRosterDeadlines,createRosterRuntime,currentMoraleDerivatives,MORALE_EPSILON,moraleDerivative,nextRosterEventHours} from './rosterRuntime'
import {activeMoraleRatesCache,createActiveMoraleDerivatives,createIndexedMoraleScratch,nextRosterMoraleEventHours} from './rosterMorale'

const rates={workRate:()=>1,recoveryRate:()=>2}

describe('physical morale boundaries and planner deadlines',()=>{
 it('retains saturated residents for event lookup and split endpoints while advancing inward rates',()=>{
  const keys=['A','B','C','D']
  const state=createRosterRuntime({positions:keys.map((primary,i)=>({
   primary,id:String(i),roomId:i%2?'dormitory_1':'room_1_1',dormitory:i%2===1,candidates:[],
  })),beds:[]})
  state.morale={A:-0,B:24,C:24,D:0}
  const values=keys.map(id=>state.morale[id]!)
  const scratch=createIndexedMoraleScratch(keys,new Map(keys.map((id,i)=>[id,i])),values)
  const derivatives=scratch.fill(state,{A:1,C:1},{B:2,D:2})
  const active=activeMoraleRatesCache.get(derivatives)!
  expect(active.ids).toEqual(keys)
  expect(active.rates).toEqual([-1,2,-1,2])
  expect(scratch.moving.index.slice(0,scratch.moving.count)).toEqual(Int32Array.of(2,3))
  const bands=[0,3,3,0]
  const advance=(endpoint?:number[])=>advanceRosterSynced(state,.5,active.ids,active.rates,scratch.advance,values,
   [0,0,0,0],bands,()=>{throw new Error('unmasked morale')},endpoint,scratch.moving)
  expect(advance()).toBe(3)
  expect(state.morale).toEqual({A:-0,B:24,C:23.5,D:1})
  expect(advance([0,22,23,2])).toBe(3)
  expect(state.morale).toEqual({A:0,B:22,C:23,D:2})
  expect(bands).toEqual([0,1,1,1])
 })
 it('keeps only a future native return deadline and always checks the live planning and Fiammetta timers',()=>{
  const state=createRosterRuntime({positions:[],beds:[],mowerSourcePlan:{}})
  const cache={at:Infinity}
  const returns={late:4,first:1,near:1+MORALE_EPSILON/2}
  state.returnDeadlines=returns
  expect(capRosterDeadlines(state,.25,cache)).toBe(.25)
  state.time=.25
  expect(capRosterDeadlines(state,10,cache)).toBe(.75)
  state.nextPlanningTime=.75
  expect(capRosterDeadlines(state,10,cache)).toBe(.5)
  state.nextFiammettaCheckTime=.5
  expect(capRosterDeadlines(state,10,cache)).toBe(.25)
  state.time=1
  expect(capRosterDeadlines(state,10,cache)).toBe(3)
  state.returnDeadlines={earlier:1.125}
  expect(capRosterDeadlines(state,10,cache)).toBe(.125)
  state.returnDeadlines={}
  expect(capRosterDeadlines(state,10,cache)).toBe(10)
  state.returnDeadlines=returns
  expect(capRosterDeadlines(state,10,cache)).toBe(3)
 })

 it('keeps the earlier planning boundary while using prepared physical derivatives unchanged',()=>{
  const state=createRosterRuntime({positions:[{id:'work',roomId:'room_1_1',primary:'A',candidates:[]}],beds:[],initialMorale:{A:12}})
  state.nextPlanningTime=.25
  const before=structuredClone(state),prepared=Object.freeze({A:-2})
  const unexpectedRate=()=>{throw new Error('prepared derivatives must be reused')}
  const preparedRates={workRate:unexpectedRate,recoveryRate:unexpectedRate,snapshotRates:unexpectedRate}
  expect(nextRosterEventHours(state,preparedRates,true,prepared)).toBe(.25)
  expect(nextRosterEventHours(state,preparedRates,false,prepared)).toBe(6)
  expect(nextRosterMoraleEventHours(state,preparedRates,Infinity,prepared)).toBe(6)
  expect(state).toEqual(before)
  expect(prepared).toEqual({A:-2})
 })

 it('scans physical rates without entering the source planner or replacing its deadlines',()=>{
  const state=createRosterRuntime({
   positions:[{id:'work',roomId:'room_1_1',primary:'A',candidates:[]}],beds:[],initialMorale:{A:12},
   mowerSourcePlan:{room_1_1:[{agent:'A',group:'',replacement:[]}]},
   mowerPolicy:{restingThreshold:.65,powerPlantCount:2,opeRestingPriority:[]},
  })
  state.nextPlanningTime=.25;state.returnDeadlines={retained:.5}
  const before=structuredClone(state)
  let snapshots=0
  const unexpectedRate=()=>{throw new Error('the physical rate snapshot must be used')}
  const physicalRates={workRate:unexpectedRate,recoveryRate:unexpectedRate,snapshotRates:()=>{snapshots++;return {work:{A:2},recovery:{}}}}
  expect(nextRosterEventHours(state,physicalRates,false)).toBe(6)
  expect(nextRosterMoraleEventHours(state,physicalRates)).toBe(6)
  expect(snapshots).toBe(2)
  expect(state.mowerSource).toBeUndefined()
  expect(state).toEqual(before)
 })
})

describe('physical dorm residents across backup slot role changes',()=>{
 it('keeps recovering a resting worker when its bed becomes a fixed primary slot',()=>{
  const state=createRosterRuntime({
   positions:[{id:'work',roomId:'room_1_1',primary:'A',candidates:['X']}],
   beds:[{id:'dormitory_1_2',roomId:'dormitory_1',vip:true}],
   initialMorale:{A:20,X:18,P:24,Idle:17},idleOperators:['P','Idle'],
  })
  state.occupants.work='X';state.bedOccupants.dormitory_1_2='A'
  expect(moraleDerivative(state,'A',rates)).toBe(2)
  // A backup changes planned ownership without making a physical arrangement.
  state.config={...state.config,beds:[],positions:[...state.config.positions,
   {id:'dormitory_1_2',roomId:'dormitory_1',primary:'P',candidates:[],permanent:true,dormitory:true},
  ]}
  expect(moraleDerivative(state,'A',rates)).toBe(2)
  expect(currentMoraleDerivatives(state,rates)).toMatchObject({A:2,X:-1,P:0,Idle:0})
  expect(nextRosterEventHours(state,rates,false)).toBe(2)
  advanceRoster(state,1,rates)
  expect(state.morale).toMatchObject({A:22,X:17,P:24,Idle:17})
  expect(state.bedOccupants).toEqual({dormitory_1_2:'A'})
  expect(state.occupants).toEqual({work:'X'})
 })

 it.each([false,true])('keeps the fixed resident recovering when its slot becomes Free (cached rates: %s)',cached=>{
  const state=createRosterRuntime({
   positions:[{id:'dormitory_1_2',roomId:'dormitory_1',primary:'P',candidates:[],permanent:true,dormitory:true}],
   beds:[],initialMorale:{P:20},
  })
  const observedRates=cached?{...rates,snapshotRates:()=>({work:{},recovery:{P:2}})}:rates
  expect(state.occupants.dormitory_1_2).toBe('P')
  state.config={...state.config,positions:[],beds:[{id:'dormitory_1_2',roomId:'dormitory_1',vip:true}]}
  expect(moraleDerivative(state,'P',observedRates)).toBe(2)
  expect(currentMoraleDerivatives(state,observedRates).P).toBe(2)
  expect(nextRosterEventHours(state,observedRates,false)).toBe(2)
  advanceRoster(state,2,observedRates)
  expect(state.morale.P).toBe(24)
  expect(state.occupants.dormitory_1_2).toBe('P')
  expect(state.bedOccupants).toEqual({})
 })

 it.each(['occupants','bedOccupants'] as const)('keeps Fiammetta at two morale per hour in a fixed slot stored in %s',map=>{
  const state=createRosterRuntime({
   positions:[{id:'dormitory_1_0',roomId:'dormitory_1',primary:'Fia',candidates:[],permanent:true,dormitory:true}],
   beds:[],initialMorale:{Fia:20},fiammetta:{operatorId:'Fia',orderedTargets:[]},
  })
  state.occupants={};state.bedOccupants={};state[map].dormitory_1_0='Fia'
  const boostedRates={workRate:()=>1,recoveryRate:()=>9}
  expect(moraleDerivative(state,'Fia',boostedRates)).toBe(2)
  expect(currentMoraleDerivatives(state,boostedRates).Fia).toBe(2)
  advanceRoster(state,1,boostedRates)
  expect(state.morale.Fia).toBe(22)
 })
})

it('refreshes zero and departed rates while a split interval still holds its original active order',()=>{
 const state=createRosterRuntime({
  positions:[{id:'a',roomId:'room_1_1',primary:'A',candidates:[]},{id:'b',roomId:'room_1_2',primary:'B',candidates:[]}],
  beds:[{id:'bed',roomId:'dormitory_1',vip:true}],
  initialMorale:{A:12,B:10,C:8,Fia:16},idleOperators:['C'],fiammetta:{operatorId:'Fia',orderedTargets:[]},
 })
 const scratch={byId:Object.create(null) as Record<string,number>,placed:[] as string[]}
 state.bedOccupants.bed='C'
 const first=createActiveMoraleDerivatives(state,{A:0,B:2},{C:3},undefined,true,scratch)
 const pending=activeMoraleRatesCache.get(first)!
 expect(first.A).toBe(0)
 expect(pending.ids).toEqual(['C','B'])
 // During a transfer the same resident can be visible at work and in bed.
 state.bedOccupants.bed='Fia'
 state.occupants.b='Fia'
 const next=createActiveMoraleDerivatives(state,{A:1.5,Fia:4},{Fia:9},undefined,true,scratch)
 expect(next.B).toBeUndefined()
 expect(next.C).toBeUndefined()
 expect(activeMoraleRatesCache.get(next)).toMatchObject({ids:['Fia','A'],rates:[2,-1.5]})
 expect(pending).toMatchObject({ids:['C','B'],rates:[3,-2]})
 advanceRoster(state,1,rates,next)
 expect(state.morale).toMatchObject({A:10.5,B:10,C:8,Fia:18})
})

it('still rejects a non-finite derivative on an unchanged physical assignment',()=>{
 const state=createRosterRuntime({positions:[{id:'work',roomId:'room_1_1',primary:'A',candidates:[]}],beds:[],initialMorale:{A:12}})
 const scratch={byId:Object.create(null) as Record<string,number>,placed:[] as string[]}
 createActiveMoraleDerivatives(state,{A:1},{},undefined,true,scratch)
 expect(()=>createActiveMoraleDerivatives(state,{A:NaN},{},undefined,true,scratch)).toThrow('Non-finite morale rate: A')
})

it('preserves ordered active rates and dense indices across transfers, repeated slots and shorter backup layouts',()=>{
 const state=createRosterRuntime({
  positions:[{id:'a',roomId:'room_1_1',primary:'A',candidates:[]},{id:'b',roomId:'room_1_2',primary:'B',candidates:[]}],
  beds:[{id:'bed',roomId:'dormitory_1',vip:true}],
  initialMorale:{A:12,B:10,C:8,Fia:16},idleOperators:['C'],fiammetta:{operatorId:'Fia',orderedTargets:[]},
 })
 const keys=Object.keys(state.morale).reverse()
 const index=new Map(keys.map((id,i)=>[id,i]))
 const scratch=createIndexedMoraleScratch(keys,index,keys.map(id=>state.morale[id]!))
 const work={A:1,B:2,Fia:9},recovery={A:0,B:3,C:4,Fia:9}
 const compare=()=>{
  const reference=createActiveMoraleDerivatives(state,work,recovery,keys,true)
  const actual=scratch.fill(state,work,recovery)
  const active=activeMoraleRatesCache.get(actual)!
  for(const id of [...keys,'missing'])expect(actual[id]).toBe(reference[id])
  expect(active).toEqual(activeMoraleRatesCache.get(reference))
  expect(active.ids.map((_,i)=>keys[scratch.advance[i]!])).toEqual(active.ids)
  return active
 }
 state.bedOccupants.bed='C'
 const pending=compare()
 state.bedOccupants.bed='A'
 compare()
 state.bedOccupants.bed='B'
 state.occupants.b='Fia'
 compare()
 state.occupants.a='missing'
 state.bedOccupants.bed='Fia'
 compare()
 state.config={...state.config,beds:[],positions:[{id:'bed',roomId:'dormitory_1',primary:'A',candidates:[],dormitory:true}]}
 compare()
 expect(pending).toMatchObject({ids:['C','A','B'],rates:[4,-1,-2]})
 state.bedOccupants.bed='C'
 compare()
 recovery.C=NaN
 expect(compare).toThrow('Non-finite morale rate: C')
 expect(()=>scratch.fill(state,work,recovery)).toThrow('Non-finite morale rate: C')
})
