import {describe,it,expect} from 'vitest'
import {createDefaultWorkspace} from '../workbench/defaults'
import {compileRosterSchedule} from '../scheduler/compileRosterSchedule'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import {simulateSchedule, projectScheduleState,type ScheduleSimulationReport} from './scheduleSimulation'
import {createRosterRuntime} from '../scheduler/rosterRuntime'
import {compiledScheduleToRuntimeConfig} from '../scheduler/scheduleAdapter'

function scenario(primary='砾',candidate?:string){
 const ws=createDefaultWorkspace()
 ws.mainPlan.facilities.room_1_1.slots=[{occupant:{kind:'operator',operatorId:primary},groupId:null,replacements:candidate?[candidate]:[]}]
 ws.mainPlan.facilities.room_1_1.level=1
 ws.mainPlan.facilities.dormitory_1.level=1
 ws.mainPlan.facilities.dormitory_1.slots=[{occupant:{kind:'free'},groupId:null,replacements:[]}]
 if(!candidate)ws.mainPlan.conf.workaholic=[primary]
 return compileRosterSchedule(ws)
}

function expectRetainedFullCharge(report:ScheduleSimulationReport,hours:number){
 expect(report.success,JSON.stringify(report.diagnostics.slice(-5))).toBe(false)
 expect(report.production?.success).toBe(false)
 expect(report.operators.find(operator=>operator.operatorId===id('菲亚梅塔'))?.initialMorale).toBe(16)
 expect(report.elapsedHours).toBeCloseTo(hours,8)
 expect(report.observedHours).toBeCloseTo(hours,8)
 expect(report.diagnostics).toContainEqual(expect.objectContaining({code:'MOWER_PENDING_TASK_FAILURE',message:expect.stringContaining('菲亚梅塔与实际充能目标均已满心情')}))
 expect(report.diagnostics.some(d=>d.code==='SIMULATION_EVENT_LIMIT'||d.code==='SIMULATION_SAME_TIME_ACTION')).toBe(false)
 expect(report.events.filter(e=>e.type==='fiammetta'&&e.moraleBefore?.[0]===24&&e.moraleBefore?.[1]===24)).toHaveLength(0)
 expect(report.segments.length).toBeGreaterThan(0)
 expect(report.segments.every(segment=>segment.end>segment.start)).toBe(true)
 expect(report.segments.reduce((total,segment)=>total+segment.end-segment.start,0)).toBeCloseTo(hours,8)
}
describe('time-dependent Mower schedule simulation',()=>{
 it('matches the full physical clock at every boundary across exchanges and changes of duty',()=>{
  const ws=createDefaultWorkspace()
  const slot=(operatorId:string,replacements:string[]=[])=>({occupant:{kind:'operator' as const,operatorId},groupId:null,replacements})
  ws.mainPlan.facilities.room_1_1.slots=[slot('砾'),slot('斑点',['芬'])]
  ws.mainPlan.conf.workaholic=['砾']
  ws.mainPlan.facilities.dormitory_1.slots=[slot('菲亚梅塔',['砾']),slot('闪灵'),{occupant:{kind:'free'},groupId:null,replacements:[]}]
  const schedule=compileRosterSchedule(ws,{operatorMorale:{[id('砾')]:19.999999998,[id('斑点')]:0}})
  const options={schedulingModel:'mower-alpha' as const,sampleHours:12.75,maxStepHours:.57,recordSegments:true}
  const result=simulateSchedule(schedule,options)
  // An observation host disables the indexed native advance, even if it
  // contributes no events, rate overrides or extra boundaries.
  const reference=simulateSchedule(schedule,options,undefined,()=>({rates:{},advance(){},diagnostics:[]}))
  expect(result.success&&reference.success).toBe(true)
  expect(result.events.filter(e=>e.type==='fiammetta').length).toBeGreaterThan(1)
  expect(result.operators.find(o=>o.operatorId===id('芬'))!.substituteWorkHours).toBeGreaterThan(0)
  expect(result.segments).toStrictEqual(reference.segments)
  expect(result.operators).toStrictEqual(reference.operators)
  expect(result.events).toStrictEqual(reference.events)
 })
 it.each(['mower-default','mower-alpha'] as const)('records an explicitly selected %s model without changing caller options',schedulingModel=>{
  const options={sampleHours:.01,schedulingModel},before={...options}
  const report=simulateSchedule(scenario(),options)
  expect(report.success).toBe(true)
  expect(report.assumptions.schedulingModel).toBe(schedulingModel)
  expect(report.inputs.options.schedulingModel).toBe(schedulingModel)
  expect(options).toEqual(before)
 })
 it.each(['mower-default','mower-alpha'] as const)('keeps %s snapshots independent across shift and dorm changes',schedulingModel=>{
  const schedule=scenario('砾','芬')
  const options={schedulingModel,sampleHours:48,maxStepHours:.25,production:{outputMode:'potential',runOrderMode:'ideal',droneTarget:'none',seed:42} as const}
  const {segments,operators,rooms,production,events}=simulateSchedule(schedule,{...options,recordSegments:true})
  const reference=simulateSchedule(schedule,options)
  expect(production?.success).toBe(true)
  expect({operators,rooms,production,events}).toEqual({operators:reference.operators,rooms:reference.rooms,production:reference.production,events:reference.events})
  expect(segments[0]!.start).toBe(0)
  expect(segments[segments.length-1]!.end).toBeCloseTo(48,8)
  expect(new Set(segments.map(row=>JSON.stringify(row.occupants))).size).toBeGreaterThan(1)
  expect(new Set(segments.map(row=>JSON.stringify(row.bedOccupants))).size).toBeGreaterThan(1)
  for(const key of ['occupants','bedOccupants','morale','efficiencyPercent'] as const){
   expect(new Set(segments.map(row=>row[key])).size).toBe(segments.length)
  }
  const i=segments.findIndex((row,j)=>j>0&&row.morale[id('砾')]!<segments[j-1]!.morale[id('砾')]!)
  expect(i).toBeGreaterThan(0)
  const first=segments[i-1]!,next=segments[i]!
  expect(first.end).toBe(next.start)
  expect(first.morale[id('砾')]!).toBeGreaterThan(next.morale[id('砾')]!)
  const before=JSON.stringify(next)
  first.morale[id('砾')]=0
  first.occupants[Object.keys(first.occupants)[0]!]='other'
  expect(JSON.stringify(next)).toBe(before)
 })
 it('keeps idle morale stable while continuous warmup and exhaustion change adjacent snapshots',()=>{
  const schedule=scenario('阿罗玛','斑点')
  const active=id('阿罗玛'),idle=id('斑点')
  schedule.restPools=[]
  schedule.assumptions.operatorMorale[idle]=2
  const result=simulateSchedule(schedule,{sampleHours:5.5,maxStepHours:.25,recordSegments:true,
   warmupModel:'continuous',consumptionOverrides:{[active]:5}})
  expect(result.success).toBe(true)
  const {segments}=result
  const first=segments[0]!,last=segments[segments.length-1]!
  expect(first.morale[active]).toBe(24)
  expect(last.morale[active]).toBe(0)
  expect(last.efficiencyPercent.room_1_1).toBe(100)
  const keys=Object.keys(first.morale)
  for(const row of segments){
   expect(Object.keys(row.morale)).toEqual(keys)
   expect(row.morale[idle]).toBe(2)
   expect(row.morale[active]).toBeCloseTo(Math.max(0,24-5*row.start),7)
   if(row.morale[active]!>0)expect(row.efficiencyPercent.room_1_1).toBeCloseTo(126+row.start+row.end,7)
  }
  first.morale[idle]=0
  expect(last.morale[idle]).toBe(2)
  expect(result.operators.find(s=>s.operatorId===active)!.exhaustedHours).toBeCloseTo(.7,7)
 })
 it.each(['mower-default','mower-alpha'] as const)('uses the physical %s room size after a vacant Current slot is filled',schedulingModel=>{
  const ws=createDefaultWorkspace()
  const {room_1_1:room,dormitory_1:dorm}=ws.mainPlan.facilities
  room.level=3
  room.slots=[
   {occupant:{kind:'operator',operatorId:'砾'},groupId:null,replacements:['芬']},
   {occupant:{kind:'empty'},groupId:null,replacements:[]},
   {occupant:{kind:'operator',operatorId:'休谟斯'},groupId:null,replacements:[]},
  ]
  dorm.level=1
  dorm.slots=[{occupant:{kind:'free'},groupId:null,replacements:[]}]
  ws.mainPlan.conf.workaholic=['休谟斯']
  const schedule=compileRosterSchedule(ws,{idleOperators:['香草','克洛丝','炎熔','史都华德','安赛尔','米格鲁']})
  const report=simulateSchedule(schedule,{schedulingModel,sampleHours:36,maxStepHours:1,recordSegments:true})
  expect(report.success,JSON.stringify(report.diagnostics.slice(-3))).toBe(true)
  const {segments}=report
  const gravel=id('砾'),humus=id('休谟斯'),vanilla=id('香草')
  expect(segments[0]!.occupants.room_1_1_1).toBeUndefined()
  // The same two scheduled workers now share the room with a third physical occupant.
  const i=segments.findIndex(s=>s.occupants.room_1_1_0===gravel&&s.occupants.room_1_1_1===vanilla&&s.end-s.start>0.4)
  expect(i).toBeGreaterThan(0)
  const current=segments[i]!,next=segments[i+1]!
  expect(current.occupants.room_1_1_2).toBe(humus)
  expect(current.bedOccupants.dormitory_1_0).toBe(id('芬'))
  expect(current.efficiencyPercent.room_1_1).toBe(163)
  for(const worker of [gravel,humus]){
   expect((current.morale[worker]!-next.morale[worker]!)/(current.end-current.start)).toBeCloseTo(0.9,8)
  }
  expect(report.operators.find(o=>o.operatorId===gravel)!.finalMorale).toBeCloseTo(16.453232457944,8)
  expect(report.rooms.find(r=>r.roomId==='room_1_1')!.averageEfficiencyPercent).toBeCloseTo(152.77470515181,8)
 })
 it('rejects an unknown scheduling model instead of silently choosing an algorithm',()=>{
  // @ts-expect-error Imported report options can contain an invalid model.
  expect(()=>simulateSchedule(scenario(),{schedulingModel:'unknown'})).toThrow('Invalid scheduling model')
 })
 it('default single recovery selects a recipient who can receive outside healing',()=>{
  const ws=createDefaultWorkspace();ws.mainPlan.facilities.dormitory_1.level=1
  ws.mainPlan.facilities.dormitory_1.slots=['闪灵','菲亚梅塔','芬'].map(name=>({occupant:{kind:'operator' as const,operatorId:name},groupId:null,replacements:[]}))
  const s=compileRosterSchedule(ws,{operatorMorale:{[id('菲亚梅塔')]:0,[id('芬')]:10}})
  const r=simulateSchedule(s,{sampleHours:1})
  expect(r.success).toBe(true)
  expect(r.operators.find(o=>o.operatorId===id('菲亚梅塔'))!.initialMorale).toBe(16)
  expect(r.operators.find(o=>o.operatorId===id('菲亚梅塔'))!.finalMorale).toBeCloseTo(18)
  expect(r.operators.find(o=>o.operatorId===id('芬'))!.finalMorale).toBeCloseTo(12.75)
  // Fiammetta cannot receive outside healing; an explicit invalid target is not redirected.
  const explicit=simulateSchedule(s,{sampleHours:1,recoveryTargetByProvider:{[id('闪灵')]:id('菲亚梅塔')}})
  expect(explicit.operators.find(o=>o.operatorId===id('菲亚梅塔'))!.finalMorale).toBeCloseTo(18)
  expect(explicit.operators.find(o=>o.operatorId===id('芬'))!.finalMorale).toBeCloseTo(12)
 })
 it('integrates actual warmup instead of the stationary peak',()=>{
  const s=scenario('阿罗玛')
  const r=simulateSchedule(s,{sampleHours:10,maxStepHours:1,warmupModel:'continuous',consumptionOverrides:{[id('阿罗玛')]:0.5}})
  expect(r.success).toBe(true)
  expect(r.rooms.find(x=>x.roomId==='room_1_1')!.averageEfficiencyPercent).toBeCloseTo(136,7)
  expect(r.operators.find(x=>x.operatorId===id('阿罗玛'))!.workHours).toBe(10)
 })
 it('also evaluates the explicitly selected hourly warmup model',()=>{
  const r=simulateSchedule(scenario('阿罗玛'),{sampleHours:10,maxStepHours:1,warmupModel:'hourly',consumptionOverrides:{[id('阿罗玛')]:0.5}})
  expect(r.rooms.find(x=>x.roomId==='room_1_1')!.averageEfficiencyPercent).toBeCloseTo(135,7)
 })
 it('measures main and substitute duty from repeated bed-constrained cycles',()=>{
  const s=scenario('砾','斑点')
  const r=simulateSchedule(s,{sampleHours:27,consumptionOverrides:{[id('砾')]:1,[id('斑点')]:1},recoveryOverrides:{[id('砾')]:2,[id('斑点')]:2}})
  expect(r.success).toBe(true)
  const a=r.operators.find(x=>x.operatorId===id('砾'))!
  // Full-catalog Free selection can change recovery and shift timing.
  expect(a.mainWorkHours).toBeGreaterThan(0)
  expect(a.restHours).toBeGreaterThan(0)
  expect(a.workFraction).toBeCloseTo(a.workHours/27,6)
  expect(r.operators.find(x=>x.operatorId===id('斑点'))!.substituteWorkHours).toBeGreaterThan(0)
  for(const op of r.operators)expect(op.workHours+op.exhaustedHours+op.restHours+op.idleHours).toBeCloseTo(27,7)
 })
 it('never restores an unassigned substitute without a dormitory slot',()=>{
  const s=scenario('砾','斑点');s.restPools=[];s.assumptions.operatorMorale[id('斑点')]=2
  const r=simulateSchedule(s,{sampleHours:30,consumptionOverrides:{[id('砾')]:1}})
  const op=r.operators.find(x=>x.operatorId===id('斑点'))!
  expect(op.finalMorale).toBe(2)
  expect(op.idleHours).toBe(30)
  expect(r.operators.find(x=>x.operatorId===id('斑点'))!.restHours).toBe(0)
 })
 it('separates the observation window from preconditioning',()=>{
  const r=simulateSchedule(scenario('阿罗玛'),{warmupHours:10,sampleHours:5,warmupModel:'continuous',consumptionOverrides:{[id('阿罗玛')]:0}})
  expect(r.rooms.find(x=>x.roomId==='room_1_1')!.averageEfficiencyPercent).toBeCloseTo(146,7)
  expect(r.operators.find(x=>x.operatorId===id('阿罗玛'))!.workHours).toBeCloseTo(5,8)
  expect(r.elapsedHours).toBe(15)
 })
 it('preserves zero morale physical presence without granting worker efficiency',()=>{
  const s=scenario('砾');s.assumptions.operatorMorale[id('砾')]=0;s.operators[id('砾')]!.morale=0
  const r=simulateSchedule(s,{sampleHours:2})
  expect(r.rooms.find(x=>x.roomId==='room_1_1')!.averageEfficiencyPercent).toBeCloseTo(100,8)
  expect(r.operators.find(x=>x.operatorId===id('砾'))!.exhaustedHours).toBe(2)
 })
 it.each([0,.1])('keeps Gladiia manufacturing grants across zero morale, starting at %s',initialMorale=>{
  const ws=createDefaultWorkspace(),gladiia=id('歌蕾蒂娅'),hunters=['乌尔比安','斯卡蒂','幽灵鲨','安哲拉'].map(id)
  for(const room of Object.values(ws.mainPlan.facilities))room.slots=[]
  const slots=(names:string[])=>names.map(operatorId=>({occupant:{kind:'operator' as const,operatorId},groupId:null,replacements:[]}))
  ws.mainPlan.facilities.central.slots=slots([gladiia])
  ws.mainPlan.facilities.room_1_1.slots=slots(hunters.slice(0,2))
  ws.mainPlan.facilities.room_1_2.slots=slots(hunters.slice(2))
  ws.mainPlan.conf.workaholic=[gladiia,...hunters]
  const schedule=compileRosterSchedule(ws,{operatorMorale:Object.fromEntries(hunters.map(name=>[name,initialMorale]))})
  const report=simulateSchedule(schedule,{sampleHours:1,consumptionOverrides:{[gladiia]:0,...Object.fromEntries(hunters.map(name=>[name,1]))}})
  expect(report.success).toBe(true)
  for(const roomId of ['room_1_1','room_1_2'])expect(report.rooms.find(room=>room.roomId===roomId)!.averageEfficiencyPercent).toBeCloseTo(180+2*initialMorale,8)
  for(const name of hunters){
   const op=report.operators.find(op=>op.operatorId===name)!
   expect(op.exhaustedHours).toBeCloseTo(1-initialMorale,8);expect(op.finalMorale).toBe(0);expect(op.restHours).toBe(0)
  }
 })
 it('projects real bed occupancy and never uses empty Free placeholders as residents',()=>{
  const s=scenario('砾','斑点'), state=createRosterRuntime(compiledScheduleToRuntimeConfig(s))
  expect(projectScheduleState(s,state).dormitoryOccupantCount).toBe(0)
  state.occupants.room_1_1_0=id('斑点');state.bedOccupants.dormitory_1_0=id('砾')
  const c=projectScheduleState(s,state)
  expect(c.dormitoryOccupantCount).toBe(1)
  expect(c.rooms.find(x=>x.id==='room_1_1')!.operatorIds).toEqual([id('斑点')])
  expect(c.facilityOperatorIds.dormitories[0]).toEqual([id('砾')])
 })
 it('does not mutate the compiled schedule and produces deterministic output',()=>{
  const s=scenario('砾','斑点'),copy=structuredClone(s),options={sampleHours:40,recordSegments:true}
  const a=simulateSchedule(s,options), b=simulateSchedule(s,options)
  expect(s).toEqual(copy);expect(a).toEqual(b)
  const saved=JSON.parse(JSON.stringify(a.inputs));expect(simulateSchedule(saved.schedule,saved.options)).toEqual(a)
  expect(a.segments.every(x=>x.end>x.start)).toBe(true)
 })

 it('preserves imported warmup until Fiammetta recovers, then resets it on exchange',()=>{
  const ws=createDefaultWorkspace();ws.mainPlan.facilities.room_1_1.slots=[{occupant:{kind:'operator',operatorId:'阿罗玛'},groupId:null,replacements:[]}];ws.mainPlan.conf.workaholic=['阿罗玛']
  ws.mainPlan.facilities.dormitory_1.slots=[{occupant:{kind:'operator',operatorId:'菲亚梅塔'},groupId:null,replacements:['阿罗玛']}]
  const s=compileRosterSchedule(ws,{operatorMorale:{[id('阿罗玛')]:20}})
  const r=simulateSchedule(s,{sampleHours:5,initialWorkHours:{[id('阿罗玛')]:10}})
  const exchange=r.events.find(event=>event.type==='fiammetta')
  expect(r.success).toBe(true)
  expect(exchange?.time).toBeCloseTo(4,8)
  expect(exchange?.moraleBefore?.[0]).toBe(24)
  expect(r.events.some(event=>event.type==='fiammetta'&&event.time<4)).toBe(false)
  // Four hours at the imported maximum (146%), then one hour of new warmup (127%).
  expect(r.rooms.find(x=>x.roomId==='room_1_1')!.averageEfficiencyPercent).toBeCloseTo((4*146+127)/5,2)
 })

 it.each([{relief:[]}, {relief:['芬']}])('rejects a missing or relief-only charge target before the first task %#', ({relief})=>{
  const ws=createDefaultWorkspace()
  ws.mainPlan.facilities.room_1_1.slots=[{occupant:{kind:'operator',operatorId:'砾'},groupId:null,replacements:relief}]
  ws.mainPlan.facilities.dormitory_1.slots=[{occupant:{kind:'operator',operatorId:'菲亚梅塔'},groupId:null,replacements:['芬']}]
  const r=simulateSchedule(compileRosterSchedule(ws),{schedulingModel:'mower-alpha',sampleHours:5,maxEvents:100})
  expect(r.elapsedHours).toBe(0)
  expect(r.diagnostics).toContainEqual(expect.objectContaining({code:'INVALID_FIAMMETTA_TARGET',message:expect.stringContaining('芬')}))
 })

 it('retains a full-to-full Fiammetta charge after initial recovery without exhausting the event budget',()=>{
  const ws=createDefaultWorkspace()
  ws.mainPlan.facilities.dormitory_1.slots=[{occupant:{kind:'operator',operatorId:'菲亚梅塔'},groupId:null,replacements:['重岳']}]
  ws.mainPlan.facilities.dormitory_2.slots=[{occupant:{kind:'operator',operatorId:'重岳'},groupId:null,replacements:[]}]
  const s=compileRosterSchedule(ws,{fiammettaFool:false})
  const r=simulateSchedule(s,{sampleHours:4.05,maxEvents:1000,recordSegments:true,production:{outputMode:'potential',runOrderMode:'ideal',droneTarget:'none'}})
  expectRetainedFullCharge(r,4.05)
  expect(r.operators.find(o=>o.operatorId===id('菲亚梅塔'))?.finalMorale).toBe(24)
  expect(r.operators.find(o=>o.operatorId===id('重岳'))?.finalMorale).toBe(24)
 })

 it('retains the charge when a full working Fiammetta target resolves to a full Free card',()=>{
  const ws=createDefaultWorkspace()
  ws.mainPlan.facilities.room_1_1.slots=[{occupant:{kind:'operator',operatorId:'阿罗玛'},groupId:null,replacements:[]}]
  ws.mainPlan.facilities.dormitory_1.slots=[{occupant:{kind:'operator',operatorId:'菲亚梅塔'},groupId:null,replacements:['阿罗玛']}]
  const s=compileRosterSchedule(ws,{fiammettaFool:false,idleOperators:[id('重岳')]})
  const r=simulateSchedule(s,{sampleHours:4.1,maxEvents:1000,consumptionOverrides:{[id('阿罗玛')]:0},recordSegments:true,production:{outputMode:'potential',runOrderMode:'ideal',droneTarget:'none'}})
  expectRetainedFullCharge(r,4.1)
  expect(r.operators.find(o=>o.operatorId===id('重岳'))?.finalMorale).toBe(24)
  expect(r.operators.find(o=>o.operatorId===id('阿罗玛'))!.finalMorale).toBe(24)
  expect(r.operators.find(o=>o.operatorId===id('阿罗玛'))!.workHours).toBeCloseTo(4.1,8)
 })

 it('starts Fiammetta at sixteen despite saved twenty-three, then reports the retained full charge',()=>{
  const ws=createDefaultWorkspace()
  ws.mainPlan.facilities.dormitory_1.slots=[{occupant:{kind:'operator',operatorId:'菲亚梅塔'},groupId:null,replacements:['重岳']}]
  ws.mainPlan.facilities.dormitory_2.slots=[{occupant:{kind:'operator',operatorId:'重岳'},groupId:null,replacements:[]}]
  const s=compileRosterSchedule(ws,{fiammettaFool:false,operatorMorale:{[id('菲亚梅塔')]:23}})
  const r=simulateSchedule(s,{sampleHours:4.6,maxEvents:1000,recordSegments:true,production:{outputMode:'potential',runOrderMode:'ideal',droneTarget:'none'}})
  expectRetainedFullCharge(r,4.6)
  expect(r.operators.find(o=>o.operatorId===id('菲亚梅塔'))?.initialMorale).toBe(16)
  expect(r.events.filter(e=>e.type==='fiammetta')).toHaveLength(0)
  expect(r.operators.find(o=>o.operatorId===id('菲亚梅塔'))?.finalMorale).toBe(24)
 })

 it('honors explicitly compiled atmosphere before the max-atmosphere default',()=>{
  const ws=createDefaultWorkspace();ws.mainPlan.facilities.dormitory_1.level=5;ws.mainPlan.facilities.dormitory_1.slots=[{occupant:{kind:'operator',operatorId:'芬'},groupId:null,replacements:[]}]
  const s=compileRosterSchedule(ws,{operatorMorale:{[id('芬')]:10},dormAtmosphere:0})
  const r=simulateSchedule(s,{sampleHours:1})
  expect(r.operators.find(x=>x.operatorId===id('芬'))!.finalMorale).toBe(12)
 })

 it('does not change roster decisions when only the numerical step is refined',()=>{
  const ws=createDefaultWorkspace()
  ws.mainPlan.facilities.room_1_1.slots=[{occupant:{kind:'operator',operatorId:'砾'},groupId:'g',replacements:['芬']},{occupant:{kind:'operator',operatorId:'斑点'},groupId:'g',replacements:['香草']}]
  ws.mainPlan.facilities.dormitory_1.slots=[{occupant:{kind:'operator',operatorId:'菲亚梅塔'},groupId:null,replacements:['砾']},{occupant:{kind:'free'},groupId:null,replacements:[]},{occupant:{kind:'free'},groupId:null,replacements:[]}]
  const s=compileRosterSchedule(ws,{operatorMorale:{[id('砾')]:15,[id('斑点')]:0,[id('菲亚梅塔')]:0}})
  const options={sampleHours:4,consumptionOverrides:{[id('砾')]:1,[id('斑点')]:1,[id('芬')]:1,[id('香草')]:1},recoveryOverrides:{[id('砾')]:10,[id('斑点')]:1,[id('芬')]:1,[id('香草')]:1}}
  const a=simulateSchedule(s,{...options,maxStepHours:.25}),b=simulateSchedule(s,{...options,maxStepHours:1})
  expect(a.success).toBe(true);expect(a.events.map(e=>[e.type,e.time])).toEqual(b.events.map(e=>[e.type,e.time]))
  expect(a.operators.find(o=>o.operatorId===id('斑点'))!.workHours).toBeCloseTo(b.operators.find(o=>o.operatorId===id('斑点'))!.workHours,8)
 },20000)

 it('does not select a numerically full resident as the default single-recovery target',()=>{
  const ws=createDefaultWorkspace();ws.mainPlan.facilities.dormitory_1.level=5
  ws.mainPlan.facilities.dormitory_1.slots=['深靛','砾','斑点'].map(name=>({occupant:{kind:'operator' as const,operatorId:name},groupId:null,replacements:[]}))
  const s=compileRosterSchedule(ws,{operatorMorale:{[id('砾')]:24-1e-11,[id('斑点')]:10}})
  const r=simulateSchedule(s,{sampleHours:1})
  expect(r.operators.find(o=>o.operatorId===id('斑点'))!.finalMorale).toBeCloseTo(14.55,8)
  expect(r.diagnostics.some(d=>d.message.includes('指定单体目标不满足条件'))).toBe(false)
 })
 it('rejects invalid simulation windows and never labels partial output as complete',()=>{
  expect(()=>simulateSchedule(scenario(),{sampleHours:0})).toThrow()
  expect(()=>simulateSchedule(scenario(),{sampleHours:24,maxStepHours:NaN})).toThrow()
  const result=simulateSchedule(scenario(),{sampleHours:100,maxEvents:2})
  expect(result.success).toBe(false)
  expect(result.diagnostics.some(x=>x.code==='SIMULATION_EVENT_LIMIT')).toBe(true)
 })
})


function idleCatalogScenario(bedCount=2) {
 const ws=createDefaultWorkspace()
 ws.mainPlan.facilities.room_1_1.slots=[{occupant:{kind:'operator' as const,operatorId:'砾'},groupId:null,replacements:['斑点']}]
 ws.mainPlan.facilities.dormitory_1.slots=[
  {occupant:{kind:'free' as const},groupId:null,replacements:[]},
  {occupant:{kind:'free' as const},groupId:null,replacements:[]},
 ].slice(0,bedCount)
 return compileRosterSchedule(ws,{operatorMorale:{[id('砾')]:1}})
}

it('uses catalog idle cards when no operator library is imported',()=>{
 const result=simulateSchedule(idleCatalogScenario(),{sampleHours:.05,maxEvents:500,recordSegments:true})
 expect(result.success,JSON.stringify(result.diagnostics.slice(-8))).toBe(true)
 expect(result.segments.some(segment=>Object.values(segment.bedOccupants).some(name=>![id('砾'),id('斑点')].includes(name)))).toBe(true)
})

it('uses an imported idle-only library without rejecting on-duty roster operators absent from it',()=>{
 const idleNames=['芬','杜林','安赛尔','史都华德','芙蓉','夜刀']
 const result=simulateSchedule(idleCatalogScenario(),{sampleHours:.05,maxEvents:500,recordSegments:true,operatorInventory:idleNames.map(operator=>({operator,elitePhase:0,level:1}))})
 expect(result.success,JSON.stringify(result.diagnostics.slice(-8))).toBe(true)
 expect(result.diagnostics.some(entry=>entry.code==='INVENTORY_OPERATOR_NOT_OWNED'||entry.code==='BACKUP_INVENTORY_MISSING')).toBe(false)
 expect(result.segments.some(segment=>Object.values(segment.bedOccupants).includes(id('芬'))),JSON.stringify(result.segments.slice(0,3).map(x=>x.bedOccupants))).toBe(true)
 expect(result.segments.every(segment=>Object.values(segment.bedOccupants).every(name=>[id('砾'),id('斑点'),...idleNames.map(id)].includes(name)))).toBe(true)
})

it.each([['刺玫',18],['撷英调香师',20]] as const)('integrates %s separate fatigue extra only until morale %s',(provider,threshold)=>{
 const ws=createDefaultWorkspace()
 ws.mainPlan.facilities.dormitory_1.level=5
 ws.mainPlan.facilities.dormitory_1.slots=[provider,'杜林','芬'].map(name=>({occupant:{kind:'operator' as const,operatorId:name},groupId:null,replacements:[]}))
 const schedule=compileRosterSchedule(ws,{operatorMorale:{[id('芬')]:threshold-1}})
 const before=structuredClone(schedule)
 for(const maxStepHours of [.05,1]){
  const report=simulateSchedule(schedule,{sampleHours:.5,maxStepHours})
  expect(report.success).toBe(true)
  // First point recovers at 4.35/h; the remaining time recovers at 4.25/h.
  const expected=threshold+(.5-1/4.35)*4.25
  expect(report.operators.find(op=>op.operatorId===id('芬'))!.finalMorale).toBeCloseTo(expected,7)
 }
 expect(schedule).toEqual(before)
})
it('opt-in fastScreening mode preserves core shift rules while collapsing sub-second UI clocks and emits explicit diagnostic',()=>{
 const schedule=scenario('砾','斑点'),before=structuredClone(schedule)
 const exact=simulateSchedule(schedule,{schedulingModel:'mower-alpha',sampleHours:24,maxStepHours:.25})
 const fast=simulateSchedule(schedule,{schedulingModel:'mower-alpha',sampleHours:24,maxStepHours:.5,fastScreening:true})
 expect(exact.success).toBe(true)
 expect(fast.success).toBe(true)
 expect(exact.diagnostics.some(d=>d.code==='FAST_SCREENING_SIMULATION_MODEL')).toBe(false)
 expect(fast.diagnostics.some(d=>d.code==='FAST_SCREENING_SIMULATION_MODEL')).toBe(true)
 expect(fast.diagnostics.some(d=>d.code==='MOWER_IO_CLOCK_MODEL')).toBe(false)
 expect(fast.observedHours).toBeCloseTo(24,5)
 expect(schedule).toEqual(before)
})
