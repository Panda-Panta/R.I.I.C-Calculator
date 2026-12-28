import {describe,expect,it} from 'vitest'
import {MowerOperatorState} from './mowerOperatorState'
import {MowerSchedulingData} from './mowerSchedulingData'
import {nextMowerMoodPlanningWake,nextOwnedMowerMoodPlanningWake} from './mowerPlanningWake'
import {createClosedMowerClock,getMowerPhysicalMutationEpochs,getMowerSourceRuntime,settleMowerSource} from './mowerSourceRuntime'
import {MowerTask,fromMowerMicros,toMowerMicros} from './mowerTaskQueue'
import {createRosterRuntime} from './rosterRuntime'

function fixture(){
 const state=createRosterRuntime({
  positions:[{id:'room_a_0',roomId:'room_a',primary:'A',candidates:['R']},{id:'room_b_0',roomId:'room_b',primary:'B',candidates:[]}],
  beds:[],initialMorale:{A:14,B:8,R:24},
 })
 const a=new MowerOperatorState({name:'A',room:'room_a',index:0,currentRoom:'room_a',currentIndex:0,operatorType:'high',group:'a'})
 const b=new MowerOperatorState({name:'B',room:'room_b',index:0,currentRoom:'room_b',currentIndex:0,operatorType:'high',group:'b'})
 const data=new MowerSchedulingData({
  alpha:true,operators:{B:b,A:a,R:new MowerOperatorState({name:'R'})},
  plan:{room_a:['A'],room_b:['B']},dorms:[],nowMicros:0,
  policy:{restingThreshold:.5,groupRestingThresholds:{b:.25}},
 })
 data._usePrivateRoster()
 const work:Record<string,number>={A:1,B:1,R:1}
 const rates={workRate:()=>0,recoveryRate:()=>0,snapshotRates:()=>({work,recovery:{}})}
 function wake(revision=0){
  const actual=nextOwnedMowerMoodPlanningWake(state,data,work,revision)
  expect(actual).toEqual(nextMowerMoodPlanningWake(state,data,rates))
  return actual
 }
 return {state,data,a,b,work,wake}
}

describe('private idle planning clock',()=>{
 it('retains roster order for ties and reads current morale, rates and availability',()=>{
  const {state,data,work,a,wake}=fixture()
  expect(wake()).toEqual({timeMicros:toMowerMicros(2),names:['B','A']})
  data.busyRestingNames.add('B')
  expect(wake()?.names).toEqual(['A'])
  a.currentRoom='dormitory_1'
  expect(wake()).toBeUndefined()
  a.currentRoom='room_a'
  data.busyRestingNames.clear()
  work.A=0
  work.B=2
  expect(wake()).toEqual({timeMicros:toMowerMicros(1),names:['B']})
  state.morale.B=6
  expect(wake()).toBeUndefined()
  state.morale.B=6+1e-11
  state.time=fromMowerMicros(7.5)
  data.nowMicros=toMowerMicros(state.time)
  expect(wake()?.timeMicros).toBe(9)
 })
 it('invalidates on slot writes, map replacement, changed group and new exhaust membership',()=>{
  const {state,data,b,wake}=fixture()
  expect(wake()?.names).toEqual(['B','A'])
  state.occupants.room_a_0='R'
  expect(wake(1)?.names).toEqual(['B'])
  state.occupants={...state.occupants,room_a_0:'A'}
  expect(wake(1)?.names).toEqual(['B','A'])
  b.group='a'
  expect(wake(1)?.names).toEqual(['A'])
  data.operators.C=new MowerOperatorState({name:'C',room:'room_c',group:'a',operatorType:'high',exhaustRequire:true})
  expect(wake(1)).toBeUndefined()
 })
 it.each([true,false])('only reuses a just-read snapshot in the owned clock (owned=%s)',owned=>{
  const state=createRosterRuntime({
   positions:[{id:'room_1_1_0',roomId:'room_1_1',primary:'A',candidates:['R']}],
   beds:[{id:'dormitory_1_0',roomId:'dormitory_1',vip:true}],initialMorale:{A:22,R:24},
   mowerPolicy:{restingThreshold:.65,powerPlantCount:2,opeRestingPriority:[]},mowerAlpha:true,
   mowerSourcePlan:{room_1_1:[{agent:'A',group:'',replacement:['R']}],dormitory_1:[{agent:'Free',group:'',replacement:[]}]},
   mowerSourceRules:{workaholic:[],exhaustRequire:[],restInFull:[],lowPriority:[],refreshDrained:[],lingMode:0},
  })
  let reads=0
  const rates={workRate:()=>1,recoveryRate:()=>4,snapshotRates:()=>{reads++;return {work:{A:1},recovery:{}}}}
  getMowerPhysicalMutationEpochs(state).privateRoster=owned
  settleMowerSource(state,rates)
  state.config.mowerTaskScheduling={adjustForRunOrders:false}
  state.config.mowerRunLoopClock={minimumClockStepMicros:1,notificationSleepMicros:0}
  const source=getMowerSourceRuntime(state),clock=createClosedMowerClock(state,rates)
  source.queue.tasks=[new MowerTask({time:1})]
  source.runReturn={wakeMicros:4,finishFallback:false}
  clock.settle()
  state.time=fromMowerMicros(4)
  clock.settle()
  reads=0
  expect(toMowerMicros(clock.nextActionHours())).toBe(toMowerMicros(1)-4)
  expect(source.planningWake?.names).toEqual(['A'])
  expect(reads).toBe(owned?1:2)
 })
})
