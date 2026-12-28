import {describe,it,expect} from 'vitest'
import {createDefaultWorkspace} from '../workbench/defaults'
import {compileRosterSchedule} from '../scheduler/compileRosterSchedule'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import {simulateSchedule,type ScheduleSimulationOptions} from './scheduleSimulation'

function crossing(control: '令' | '夕') {
 const ws=createDefaultWorkspace()
 ws.mainPlan.facilities.central.slots=[{occupant:{kind:'operator',operatorId:control},groupId:null,replacements:[]}]
 ws.mainPlan.facilities.room_2_1.slots=[{occupant:{kind:'operator',operatorId:'迷迭香'},groupId:null,replacements:[]}]
 ws.mainPlan.facilities.room_2_1.type='manufacture';ws.mainPlan.facilities.room_2_1.product='gold';ws.mainPlan.facilities.room_3_1.slots=[{occupant:{kind:'operator',operatorId:'黑键'},groupId:null,replacements:[]}];ws.mainPlan.conf.workaholic=[control,'迷迭香','黑键']
 return compileRosterSchedule(ws,{operatorMorale:{[id(control)]:13}})
}

const slot=(name:string)=>({occupant:{kind:'operator' as const,operatorId:id(name)},groupId:null,replacements:[]})
function emptyWorkspace(){
 const ws=createDefaultWorkspace()
 for(const facility of Object.values(ws.mainPlan.facilities)){facility.level=0;facility.slots=[]}
 return ws
}

function perceptionPair(manu:string[],trade:string[],control:string[],dorm:string[],options:ScheduleSimulationOptions){
 const ws=emptyWorkspace()
 const f=ws.mainPlan.facilities
 Object.assign(f.room_1_1,{level:3,slots:manu.map(slot)})
 Object.assign(f.room_3_1,{level:3,slots:trade.map(slot)})
 if(control.length)Object.assign(f.central,{level:5,slots:control.map(slot)})
 if(dorm.length)Object.assign(f.dormitory_1,{level:5,slots:dorm.map(slot)})
 const staff=[...control,...manu,...trade].map(id)
 ws.mainPlan.conf.workaholic=staff
 const operatorMorale=Object.fromEntries(staff.map(op=>[op,op===id('夕')?13:24]))
 const consumption=Object.fromEntries(staff.map(op=>[op,op===id('夕')?1:0]))
 const report=simulateSchedule(compileRosterSchedule(ws,{operatorMorale,idleOperators:[]}),{
  sampleHours:2,maxStepHours:.25,warmupModel:'hourly',recordSegments:true,
  production:{outputMode:'potential',droneTarget:'none',seed:42},...options,
  consumptionOverrides:{...consumption,...options.consumptionOverrides},
 })
 expect(report.success,JSON.stringify(report.diagnostics)).toBe(true)
 return report
}

describe('production efficiency caches follow actual mood skill boundaries',()=>{
 it('restores the original room and control bonuses after staggered shifts',()=>{
  const ws=emptyWorkspace(),f=ws.mainPlan.facilities
  Object.assign(f.central,{level:5,slots:[{...slot('阿米娅'),replacements:[id('芬')]}]})
  Object.assign(f.room_3_1,{level:3,slots:[slot('12F')]})
  Object.assign(f.room_1_1,{level:3,slots:[{...slot('白雪'),replacements:[id('夜刀')]}]})
  const free=()=>({occupant:{kind:'free'},groupId:null,replacements:[]})
  Object.assign(f.dormitory_1,{level:5,slots:[slot('杜林'),slot('黑角'),free(),free()]})
  ws.mainPlan.conf.workaholic=[id('12F')]
  const report=simulateSchedule(compileRosterSchedule(ws,{idleOperators:[]}),{
   schedulingModel:'mower-alpha',sampleHours:6,maxStepHours:.25,recordSegments:true,
   consumptionOverrides:{[id('阿米娅')]:4,[id('白雪')]:3,[id('12F')]:0,[id('夜刀')]:0,[id('芬')]:0},
   production:{outputMode:'potential',droneTarget:'none',seed:42},
  })
  expect(report.success,JSON.stringify(report.diagnostics)).toBe(true)
  // Amiya contributes 7% to trade, Yato contributes 15% to gold.
  // The original pair returns after visiting each intermediate combination.
  const changes:number[][]=[]
  for(const s of report.segments){
   const trade=s.efficiencyPercent.room_3_1!,gold=s.efficiencyPercent.room_1_1!
   const previous=changes[changes.length-1]
   if(previous?.[0]!==trade||previous[1]!==gold)changes.push([trade,gold])
  }
  expect(changes).toEqual([[108,101],[101,101],[101,116],[108,116],[108,101]])
 })

 it('updates Gladiia and Dolris grants when another factory and a dorm change with the same control team',()=>{
  const ws=emptyWorkspace(),f=ws.mainPlan.facilities
  const control=['歌蕾蒂娅','若叶睦','三角初华']
  Object.assign(f.central,{level:5,slots:control.map(slot)})
  Object.assign(f.room_1_1,{level:3,slots:[slot('斯卡蒂')]})
  Object.assign(f.room_1_2,{level:3,slots:[{...slot('幽灵鲨'),replacements:[id('芬')]}]})
  Object.assign(f.room_3_1,{level:3,slots:[slot('12F')]})
  Object.assign(f.dormitory_1,{level:5,slots:[slot('杜林'),slot('黑角'),slot('夜刀'),{occupant:{kind:'free'},groupId:null,replacements:[]}]})
  const fixed=[...control,'斯卡蒂','12F'].map(id)
  ws.mainPlan.conf.workaholic=fixed
  const report=simulateSchedule(compileRosterSchedule(ws,{idleOperators:[]}),{
   schedulingModel:'mower-alpha',sampleHours:8,maxEvents:1500,maxStepHours:.25,recordSegments:true,
   consumptionOverrides:{...Object.fromEntries(fixed.map(op=>[op,0])),[id('幽灵鲨')]:4},
   production:{outputMode:'potential',droneTarget:'none',seed:42},
  })
  expect(report.success,JSON.stringify(report.diagnostics)).toBe(true)
  // Two hunters become one. A fourth dorm occupant raises enthusiasm from
  // 23 to 24, which changes Mutsumi's trade bonus from 2 to 3.
  const pairs=report.segments.map(s=>[s.efficiencyPercent.room_1_1,s.efficiencyPercent.room_3_1])
  expect(pairs).toEqual(expect.arrayContaining([[121,103],[121,104],[111,103],[111,104]]))
 })

 it.each([0,2])('recomputes E%s perception and Waai Fu copying across a half-hour warmup and Dusk threshold',stage=>{
  const manu=['迷迭香','阿罗玛','槐琥'],trade=['黑键'],control=['夕']
  const report=perceptionPair(manu,trade,control,[],{
   operatorInventory:[...manu,...trade,...control].map(operator=>({
    operator,elitePhase:operator==='迷迭香'||operator==='黑键'?stage:2,level:1,
   })),
   initialWorkHours:{[id('阿罗玛')]:.5},
  })
  // Dusk supplies 10 perception for one hour. Waai Fu also copies Rosmontis;
  // Aroma's own skill grows on her session clock at 0.5 and 1.5 hours.
  const copied=stage===2?20:10
  const efficiencies=[.25,.75,1.25,1.75].map(time=>report.segments.find(s=>s.start<=time&&s.end>time)!.efficiencyPercent)
  expect(efficiencies.map(e=>e.room_1_1)).toEqual([153+copied,155+copied,155,157])
  const tradeBefore=stage===2?106:103
  expect(efficiencies.map(e=>e.room_3_1)).toEqual([tradeBefore,tradeBefore,101,101])
  expect(report.production!.manufacturing[0]!.sampleCompletedItems).toBe(2)
 })

 it('keeps worldly fireworks in the mixed trade key when both perception resources are overridden',()=>{
  const report=perceptionPair(['迷迭香'],['黑键','乌有'],['夕'],[],{
   efficiencyResources:{tradingPerceptionInformation:17,manufacturePerceptionInformation:13},
  })
  expect(report.segments.every(s=>s.efficiencyPercent.room_1_1===114)).toBe(true)
  // At 12 morale Dusk supplies 15 fireworks. Only Mr. Nothing gains from this.
  expect(report.segments[0]!.efficiencyPercent.room_3_1).toBe(110)
  expect(report.segments[report.segments.length-1]!.efficiencyPercent.room_3_1).toBe(125)
  expect(report.rooms.find(r=>r.roomId==='room_3_1')!.efficiencyPercentHours).toBeCloseTo(235,7)
 })

 it.each(['mower-default','mower-alpha'] as const)('preserves Virtuosa resonance when Rosmontis exhausts in %s',schedulingModel=>{
  const report=perceptionPair(['迷迭香'],['黑键'],[],['塑心','芬','夜刀','杜林'],{
   schedulingModel,consumptionOverrides:{[id('迷迭香')]:24},
  })
  // Four dorm occupants give 8 shared perception plus 4 direct resonance.
  // After exhaustion only Ebenholz supplies shared perception.
  expect(report.segments[0]!.efficiencyPercent).toMatchObject({room_1_1:109,room_3_1:107})
  expect(report.segments[report.segments.length-1]!.efficiencyPercent).toMatchObject({room_1_1:100,room_3_1:105})
  expect(report.rooms.find(r=>r.roomId==='room_3_1')!.efficiencyPercentHours).toBeCloseTo(212,7)
 })

 it.each(['令','夕'] as const)('%s refreshes perception after crossing 12 without a roster movement',(name)=>{
  const s=crossing(name),r=simulateSchedule(s,{sampleHours:2,maxStepHours:.25,warmupModel:'hourly',recordSegments:true,consumptionOverrides:{[id(name)]:1,[id('迷迭香')]:0}})
  expect(r.success).toBe(true)
  expect(r.events.filter(e=>e.type==='shift-off'||e.type==='shift-on')).toHaveLength(0)
  const before=r.segments.find(x=>x.start===0)!.efficiencyPercent.room_2_1!
  const after=r.segments.find(x=>x.start>=1.25)!.efficiencyPercent.room_2_1!
  expect(after-before).toBe(name==='令'?10:-10)
  expect(r.segments.find(x=>x.start>=1.25)!.efficiencyPercent.room_3_1!-r.segments[0]!.efficiencyPercent.room_3_1!).toBe(name==='令'?5:-5)
  expect(r.rooms.find(x=>x.roomId==='room_2_1')!.averageEfficiencyPercent).toBeCloseTo((before+after)/2,8)
 })
 it('Totter refreshes its local productivity after losing four mood points',()=>{
  const ws=createDefaultWorkspace();ws.mainPlan.facilities.room_2_1.slots=[{occupant:{kind:'operator',operatorId:'铅踝'},groupId:null,replacements:[]}];ws.mainPlan.facilities.room_2_1.type='manufacture';ws.mainPlan.facilities.room_2_1.product='gold';ws.mainPlan.conf.workaholic=['铅踝']
  const r=simulateSchedule(compileRosterSchedule(ws,{operatorMorale:{[id('铅踝')]:21}}),{sampleHours:2,maxStepHours:.25,warmupModel:'hourly',recordSegments:true,consumptionOverrides:{[id('铅踝')]:1}})
  expect(r.success).toBe(true);expect(r.events.filter(e=>e.type==='shift-off'||e.type==='shift-on')).toHaveLength(0)
  const before=r.segments.find(x=>x.start===0)!.efficiencyPercent.room_2_1!,after=r.segments.find(x=>x.start>=1.25)!.efficiencyPercent.room_2_1!
  expect(after-before).toBe(-5);expect(r.rooms.find(x=>x.roomId==='room_2_1')!.averageEfficiencyPercent).toBeCloseTo((before+after)/2,8)
 })
 it('hourly warmup uses the operator session hour rather than the wall clock hour',()=>{
  const ws=createDefaultWorkspace();ws.mainPlan.facilities.room_2_1.slots=[{occupant:{kind:'operator',operatorId:'阿罗玛'},groupId:null,replacements:[]}];ws.mainPlan.facilities.room_2_1.product='gold';ws.mainPlan.conf.workaholic=['阿罗玛']
  const r=simulateSchedule(compileRosterSchedule(ws),{sampleHours:1,maxStepHours:.25,warmupModel:'hourly',recordSegments:true,initialWorkHours:{[id('阿罗玛')]:.5},consumptionOverrides:{[id('阿罗玛')]:0}})
  expect(r.success).toBe(true);expect(r.events).toEqual([])
  expect(r.segments.filter(x=>x.start<.5).every(x=>x.efficiencyPercent.room_2_1===126)).toBe(true)
  expect(r.segments.filter(x=>x.start>=.5).every(x=>x.efficiencyPercent.room_2_1===128)).toBe(true)
  expect(r.rooms.find(x=>x.roomId==='room_2_1')!.averageEfficiencyPercent).toBeCloseTo(127,8)
 })

 it('Fiammetta resets hourly warmup at a fractional session start',()=>{
  const ws=createDefaultWorkspace();ws.mainPlan.facilities.room_2_1.slots=[{occupant:{kind:'operator',operatorId:'阿罗玛'},groupId:null,replacements:[]}];ws.mainPlan.facilities.room_2_1.product='gold';ws.mainPlan.conf.workaholic=['阿罗玛']
  ws.mainPlan.facilities.dormitory_1.slots=[{occupant:{kind:'operator',operatorId:'菲亚梅塔'},groupId:null,replacements:['阿罗玛']}]
  const r=simulateSchedule(compileRosterSchedule(ws,{operatorMorale:{[id('菲亚梅塔')]:23,[id('阿罗玛')]:20}}),{sampleHours:6.5,maxStepHours:.25,warmupModel:'hourly',recordSegments:true,consumptionOverrides:{[id('阿罗玛')]:1}})
  expect(r.success).toBe(true)
  const exchange=r.events.find(e=>e.type==='fiammetta')!.time
  expect(exchange).toBeCloseTo(4,8)
  expect(r.operators.find(operator=>operator.operatorId===id('菲亚梅塔'))!.initialMorale).toBe(16)
  expect(r.events.some(event=>event.type==='fiammetta'&&event.time<4)).toBe(false)
  const absence=r.segments.filter(x=>x.occupants.room_2_1_0!==id('阿罗玛'))
  expect(absence).not.toHaveLength(0)
  const returned=absence[absence.length-1]!.end
  expect((returned-exchange)*3600).toBeCloseTo(.5,4)
  const warmed=r.segments.find(x=>Math.abs(x.start-returned-1)<1e-8)
  expect(warmed?.efficiencyPercent.room_2_1).toBe(128)
  expect(r.segments.filter(x=>x.start>=returned&&x.start<returned+1-1e-8).every(x=>x.efficiencyPercent.room_2_1===126)).toBe(true)
  // The first four session hours average 129%; the post-charge session restarts at 126%.
  const expected=(129*exchange+100*(returned-exchange)+126+128+130*(6.5-returned-2))/6.5
  expect(r.rooms.find(x=>x.roomId==='room_2_1')!.averageEfficiencyPercent).toBeCloseTo(expected,8)
 })

})
