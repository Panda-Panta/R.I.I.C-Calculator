import {describe,it,expect} from 'vitest'
import {createDefaultWorkspace} from '../workbench/defaults'
import {compileRosterSchedule} from '../scheduler/compileRosterSchedule'
import {compiledScheduleToRuntimeConfig} from '../scheduler/scheduleAdapter'
import {createRosterRuntime} from '../scheduler/rosterRuntime'
import {projectScheduleState} from './scheduleSimulation'
import {evaluateOperators} from '../engine/operatorRules'
import {createProductionTimeline,type ProductionFrame} from './productionTimeline'
function scenario(native=false,outputMode:'potential'|'settled'='potential'){
 const workspace=createDefaultWorkspace()
 for(const facility of Object.values(workspace.mainPlan.facilities))facility.slots=[]
 workspace.mainPlan.facilities.room_3_1.slots=[{occupant:{kind:'operator',operatorId:'芬'},groupId:null,replacements:[]}]
 const schedule=compileRosterSchedule(workspace),state=createRosterRuntime(compiledScheduleToRuntimeConfig(schedule))
 const frame=():ProductionFrame=>{
  const config=projectScheduleState(schedule,state),active=new Set(Object.keys(state.morale)),morale=new Map(Object.entries(state.morale))
  return {time:state.time,config,active,morale,evaluations:Object.fromEntries(config.rooms.map(room=>[room.id,evaluateOperators(room,config,active,morale)]))}
 }
 const controller=createProductionTimeline(schedule,state,{outputMode,collectionIntervalHours:1000,droneTarget:'none',initialResources:{drone:native?235:50,gold:10000},seed:42},0,()=>{},native)
 controller.settle(frame)
 return {state,frame,controller}
}
describe('native order I/O observes the shared production state',()=>{
 it('marks warmup while all timers run and rechecks the next batch after an intervening drone action',()=>{
  const workspace=createDefaultWorkspace()
  workspace.mainPlan.facilities.room_1_1.product='gold'
  workspace.mainPlan.facilities.room_1_1.slots=[]
  const schedule=compileRosterSchedule(workspace)
  schedule.rooms=schedule.rooms.filter(r=>r.roomId==='room_1_1')
  const state=createRosterRuntime(compiledScheduleToRuntimeConfig(schedule))
  const config=projectScheduleState(schedule,state),active=new Set<string>(),morale=new Map<string,number>()
  const evaluations=Object.fromEntries(config.rooms.map(room=>[room.id,evaluateOperators(room,config,active,morale)]))
  const frame=():ProductionFrame=>({time:state.time,config,active,morale,evaluations,staticEvaluationKey:1})
  const timeline=createProductionTimeline(schedule,state,{initialResources:{drone:100},droneTarget:'none'},.05,()=>{},true)
  timeline.settle(frame)
  timeline.advance(.05,frame())
  state.time=.05
  timeline.settle(frame,()=>true)
  const opening=timeline.report().drones.stock
  // 72 base minutes minus 3 natural minutes leaves 69. Spending 22 drones
  // leaves only 3, inside a step previously too small to reach this batch.
  expect(timeline.nextStep(.055,frame)).toBe(.055)
  timeline.nativeSpendManufacturingDrones('room_1_1',22)
  const dt=timeline.nextStep(.055,frame)
  expect(dt).toBe(.05)
  timeline.advance(dt,frame())
  state.time+=dt
  timeline.settle(frame,()=>true)
  const report=timeline.report()
  expect(report.sample.opening.drone).toBe(opening)
  expect(report.sample.outflows.drone).toBe(22)
  expect(report.sample.completed.gold).toBe(1)
  expect(report.manufacturing[0]!.remainingBaseMinutes).toBe(72)
 })

 it('keeps live observation getters local when states are inherited or proxied',()=>{
  const a=scenario(true),b=scenario(false)
  const proxy=new Proxy(a.state,{})
  const inherited=Object.create(b.state) as typeof b.state
  for(const key of ['mowerInventoryCounts','mowerFacilityProducts','mowerFacilityTypes'] as const){
   expect(Object.keys(a.state)).toContain(key)
   expect(proxy[key]).toEqual(a.state[key])
   expect(inherited[key]).toEqual(b.state[key])
   expect({...a.state}[key]).toEqual(a.state[key])
  }
  expect(proxy.mowerFacilityProducts).not.toBe(inherited.mowerFacilityProducts)
 })
 it('reads the live remaining time after production and clock advancement',()=>{
  const {state,frame,controller}=scenario()
  const before=controller.nativeRemainingSeconds('room_3_1',frame())
  controller.advance(.1,frame());state.time=.1
  expect(controller.nativeRemainingSeconds('room_3_1',frame())).toBeCloseTo(before-360,8)
 })
 it('spends real stock once and reads the updated deadline without rerolling the current order',()=>{
  const {frame,controller}=scenario(),before=controller.nativeRemainingSeconds('room_3_1',frame())
  const orders=controller.report().events.filter(e=>e.type==='order-started')
  controller.nativeSpendTradeDrones('room_3_1',3,frame())
  const after=controller.report()
  expect(after.drones.consumed).toBe(3);expect(after.drones.stock).toBe(47)
  expect(controller.nativeRemainingSeconds('room_3_1',frame())).toBeCloseTo(before-9*60/(frame().evaluations.room_3_1!.efficiencyPercent/100),8)
  expect(after.events.filter(e=>e.type==='order-started')).toEqual(orders)
  expect(after.ledger.outflows.drone).toBe(3)
 })
 it.each(['settled','potential'] as const)('retains a completed order until a native receipt action in %s mode',outputMode=>{
  const {frame,controller}=scenario(true,outputMode)
  const required=controller.nativeTradeRequiredDrones('room_3_1')
  controller.nativeSpendTradeDrones('room_3_1',required,frame())
  controller.settle(frame)
  const pending=controller.report()
  expect(pending.trading[0]!.completedOrders).toBe(1)
  expect(pending.trading[0]!.collectedOrders).toBe(0)
  expect(pending.trading[0]!.pendingOrders).toHaveLength(1)
  expect(pending.ledger.balances.lmd??0).toBe(0)
  controller.nativeAcceptOrder('room_3_1',frame())
  const accepted=controller.report()
  expect(accepted.trading[0]!.collectedOrders).toBe(1)
  expect(accepted.trading[0]!.pendingOrders).toHaveLength(0)
  expect(accepted.ledger.balances.lmd).toBeGreaterThan(0)
 })

 it('rejects an unavailable facility and refuses unbacked drone stock',()=>{
  const {frame,controller}=scenario(),before=structuredClone(controller.report())
  expect(()=>controller.nativeRemainingSeconds('unknown',frame())).toThrow('facility')
  expect(()=>controller.nativeSpendTradeDrones('room_3_1',51,frame())).toThrow('spend')
  expect(controller.report()).toEqual(before)
 })
})
