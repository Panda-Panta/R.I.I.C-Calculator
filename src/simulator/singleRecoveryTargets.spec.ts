import { afterEach, expect, it, vi } from 'vitest'
import { createDefaultWorkspace } from '../workbench/defaults'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { simulateSchedule, type ScheduleSimulationOptions } from './scheduleSimulation'
import { resolveOperatorCharId } from '../domain/operatorIdentifiers'
import * as recovery from '../scheduler/mowerDormRecovery'

const id = resolveOperatorCharId
function run(
  moods: Record<string, number>,
  { names = ['闪灵', '芬', '香草', '翎羽', '菲亚梅塔'], confirmed, ...options }: ScheduleSimulationOptions & { names?: string[]; confirmed?: string } = {}
) {
  const workspace = createDefaultWorkspace()
  workspace.mainPlan.facilities.dormitory_1.level = 5
  workspace.mainPlan.facilities.dormitory_1.slots = names.map((name) => ({
    occupant: { kind: 'operator', operatorId: name },
    groupId: null,
    replacements: []
  }))
  if (confirmed)
    vi.spyOn(recovery, 'mowerConfirmedRecoveryTargets').mockReturnValue(
      new Map([['dormitory_1', new Map([[id('闪灵'), id(confirmed)]])]])
    )
  const schedule = compileRosterSchedule(workspace, {
    operatorMorale: Object.fromEntries(
      Object.entries(moods).map(([name, mood]) => [id(name), mood])
    )
  })
  const report = simulateSchedule(schedule, {
    schedulingModel: 'mower-alpha',
    sampleHours: 0.1,
    maxStepHours: 0.05,
    ...options
  })
  expect(report.success, JSON.stringify(report.diagnostics)).toBe(true)
  return Object.fromEntries(report.operators.map((op) => [op.operatorName, op.finalMorale]))
}
afterEach(() => vi.restoreAllMocks())

it('gives unconfirmed recovery to the lowest-morale eligible resident instead of the first slot', () => {
  const result = run({ 芬: 15, 香草: 5, 翎羽: 10 })
  expect(result.芬).toBeCloseTo(15.4, 7)
  expect(result.香草).toBeCloseTo(5.475, 7)
  expect(result.翎羽).toBeCloseTo(10.4, 7)
})
it('preserves a valid confirmed target even when another resident has lower morale', () => {
  const result = run({ 芬: 15, 香草: 5 }, { confirmed: '芬' })
  expect(result.芬).toBeCloseTo(15.475, 7)
  expect(result.香草).toBeCloseTo(5.4, 7)
})
it.each(['满心情', '已离宿'])(
  'chooses the lowest eligible morale when the confirmed target is %s',
  (kind) => {
    const result = run(
      { 芬: kind === '满心情' ? 24 : 15, 香草: 5, 翎羽: 10 },
      { confirmed: kind === '满心情' ? '芬' : '黑键' }
    )
    expect(result.香草).toBeCloseTo(5.475, 7)
    expect(result.翎羽).toBeCloseTo(10.4, 7)
  }
)
it('excludes the provider and Fiammetta even when their morale is lower', () => {
  const result = run({ 闪灵: 0, 菲亚梅塔: 0, 芬: 20, 香草: 18 })
  expect(result.闪灵).toBeCloseTo(0.4, 7)
  // Fiammetta starts at sixteen, still lower than both eligible recipients.
  expect(result.菲亚梅塔).toBeCloseTo(16.2, 7)
  expect(result.香草).toBeCloseTo(18.475, 7)
})
it('uses slot order only to break an equal-morale tie', () => {
  const result = run({ 芬: 5, 香草: 5 })
  expect(result.芬).toBeCloseTo(5.475, 7)
  expect(result.香草).toBeCloseTo(5.4, 7)
})

it.each([0.05, 0.25, 1])(
  'keeps the selected automatic target across morale crossings, step=%s',
  (maxStepHours) => {
    const result = run({ 芬: 5.01, 香草: 5 }, { sampleHours: 3, maxStepHours })
    expect(result.芬).toBeCloseTo(17.01, 7)
    expect(result.香草).toBeCloseTo(19.25, 7)
  }
)
it.each([0.05, 0.25, 1])(
  'selects a new lowest-morale target after the automatic target fills, step=%s',
  (maxStepHours) => {
    const result = run({ 芬: 5.01, 香草: 5 }, { sampleHours: 4.2, maxStepHours })
    expect(result.香草).toBe(24)
    expect(result.芬).toBeCloseTo(21.96, 7)
  }
)

it('retains explicit target override precedence over confirmation and automatic selection', () => {
  const result = run(
    { 芬: 15, 香草: 5, 翎羽: 10 },
    {
      confirmed: '芬',
      recoveryTargetByProvider: { [id('闪灵')]: id('翎羽') }
    }
  )
  expect(result.芬).toBeCloseTo(15.4, 7)
  expect(result.香草).toBeCloseTo(5.4, 7)
  expect(result.翎羽).toBeCloseTo(10.475, 7)
})


it.each(['automatic', 'confirmed', 'explicit'] as const)(
  'does not retain a single-provider target among multiple unfinished recipients: %s',
  mode => {
    const result=run({深靛:1,芬:15},{
      names:['闪灵','深靛','芬'],
      confirmed:mode==='confirmed'?'深靛':undefined,
      recoveryTargetByProvider:mode==='explicit'?{[id('闪灵')]:id('深靛')}:undefined,
    })
    expect(result.深靛).toBeCloseTo(1.4,7)
    // Indigo's separate 0.55/h single bonus remains; only Shining's 0.75/h
    // explicit invalid assignment is withheld rather than redirected.
    expect(result.芬).toBeCloseTo(mode==='explicit'?15.455:15.475,7)
  },
)
it('allows another single provider as the sole unfinished recipient, ignoring full residents and Fiammetta',()=>{
  const result=run({深靛:1,菲亚梅塔:0},{names:['闪灵','深靛','芬','菲亚梅塔']})
  expect(result.深靛).toBeCloseTo(1.475,7)
  expect(result.菲亚梅塔).toBeCloseTo(16.2,7)
})
it('does not redirect an explicit self-target assumption to another recipient',()=>{
  const result=run({深靛:1,芬:15},{names:['深靛','芬'],recoveryTargetByProvider:{[id('深靛')]:id('深靛')}})
  expect(result.深靛).toBeCloseTo(1.4,7)
  expect(result.芬).toBeCloseTo(15.4,7)
})
it('does not redirect an explicit absent target while automatic selection remains available without it',()=>{
  const moods={芬:15,香草:5}
  const explicit=run(moods,{recoveryTargetByProvider:{[id('闪灵')]:id('黑键')}})
  expect(explicit.香草).toBeCloseTo(5.4,7)
  expect(run(moods).香草).toBeCloseTo(5.475,7)
})

it.each(['automatic','confirmed'] as const)('transfers %s single recovery after an ordinary resident actually enters the dorm',mode=>{
  const workspace=createDefaultWorkspace()
  for(const room of Object.values(workspace.mainPlan.facilities)){room.level=0;room.slots=[]}
  const slot=(name:string)=>({occupant:{kind:'operator' as const,operatorId:name},groupId:null,replacements:[]})
  const dorm=workspace.mainPlan.facilities.dormitory_1
  dorm.level=5;dorm.slots=['闪灵','深靛','香草'].map(slot)
  const work=workspace.mainPlan.facilities.room_1_1
  work.level=3;work.product='gold';work.slots=[slot('芬')]
  workspace.mainPlan.conf.workaholic=['芬','香草']
  const plans=(names:string[])=>({plans:names.map(agent=>({agent,group:'',replacement:[]}))})
  workspace.compatibility.backupPlans=[{
    name:'ordinary resident enters',trigger:"op_data.operators['深靛'].current_mood() >= 3",
    plan:{dormitory_1:plans(['闪灵','深靛','芬']),room_1_1:plans(['香草'])},
  }]
  if(mode==='confirmed')vi.spyOn(recovery,'mowerConfirmedRecoveryTargets').mockReturnValue(new Map([['dormitory_1',new Map([[id('闪灵'),id('深靛')]])]]))
  const schedule=compileRosterSchedule(workspace,{operatorMorale:{[id('深靛')]:1,[id('芬')]:15}})
  const report=simulateSchedule(schedule,{schedulingModel:'mower-alpha',sampleHours:4,maxStepHours:.05,recordSegments:true,production:{droneTarget:'none'},consumptionOverrides:{[id('芬')]:1,[id('香草')]:1}})
  expect(report.success,JSON.stringify(report.diagnostics)).toBe(true)
  const activated=report.events.find(event=>event.type==='backup-plan'&&event.active)
  expect(activated).toBeDefined()
  expect(activated!.time).toBeGreaterThan(0)
  const dormNames=(segment:typeof report.segments[number])=>Object.entries({...segment.occupants,...segment.bedOccupants}).filter(([position])=>position.startsWith('dormitory_1_')).map(([,name])=>name)
  const intervals=report.segments.flatMap((segment,index)=>{
    const next=report.segments[index+1]
    if(!next||segment.end-segment.start<1e-4||Math.abs(segment.end-next.start)>1e-8)return []
    const names=dormNames(segment),nextNames=dormNames(next)
    if(names.join(',')!==nextNames.join(','))return []
    return [{names,start:segment.start,indigo:(next.morale[id('深靛')]!-segment.morale[id('深靛')]!)/(segment.end-segment.start),fang:(next.morale[id('芬')]!-segment.morale[id('芬')]!)/(segment.end-segment.start)}]
  })
  const before=intervals.find(interval=>!interval.names.includes(id('芬')))
  const after=intervals.find(interval=>interval.names.includes(id('芬')))
  expect(before).toBeDefined();expect(after).toBeDefined()
  expect(before!.indigo).toBeCloseTo(4.75,7)
  expect(after!.start).toBeGreaterThan(before!.start)
  expect(after!.indigo).toBeCloseTo(4,7)
  expect(after!.fang).toBeCloseTo(4.75,7)
})

function recoveryWorkspace(names:string[]){
  const workspace=createDefaultWorkspace()
  for(const room of Object.values(workspace.mainPlan.facilities)){room.level=0;room.slots=[]}
  const dorm=workspace.mainPlan.facilities.dormitory_1
  dorm.level=5
  dorm.slots=names.map(operatorId=>({occupant:{kind:'operator' as const,operatorId},groupId:null,replacements:[]}))
  return workspace
}

it('reapplies slot rates to the new Free resident while preserving Schwarz’s named Ceylon bonus',()=>{
  const workspace=recoveryWorkspace(['黑'])
  workspace.mainPlan.facilities.dormitory_1.slots.push({occupant:{kind:'free'},groupId:null,replacements:[]})
  const room=workspace.mainPlan.facilities.room_1_1
  room.level=3
  const substitutes=['夜刀','黑角','克洛丝']
  room.slots=['芬','香草','锡兰'].map((operatorId,index)=>({
    occupant:{kind:'operator' as const,operatorId},groupId:null,replacements:[substitutes[index]!],
  }))
  const schedule=compileRosterSchedule(workspace,{idleOperators:[]})
  const fang=id('芬'),vanilla=id('香草'),ceylon=id('锡兰')
  const report=simulateSchedule(schedule,{
    schedulingModel:'mower-alpha',sampleHours:12,maxStepHours:.25,recordSegments:true,
    consumptionOverrides:{[fang]:5,[vanilla]:3,[ceylon]:1.7},
  })
  expect(report.success,JSON.stringify(report.diagnostics)).toBe(true)
  const seen=new Set<string>()
  for(let i=0;i+1<report.segments.length;i++){
    const s=report.segments[i]!,next=report.segments[i+1]!,resident=s.bedOccupants.dormitory_1_1
    if(!resident||![fang,vanilla,ceylon].includes(resident)||resident!==next.bedOccupants.dormitory_1_1)continue
    const dt=s.end-s.start,m=s.morale[resident]!
    if(dt<.001||m+dt*5>=24)continue
    seen.add(resident)
    expect((next.morale[resident]!-m)/dt).toBeCloseTo(resident===ceylon?5:4.55,8)
  }
  expect(seen).toEqual(new Set([fang,vanilla,ceylon]))
})

it.each(['mower-default','mower-alpha'] as const)('refreshes %s Lumen recovery on power exhaustion while keeping the selected recipient',schedulingModel=>{
  const workspace=recoveryWorkspace(['流明','闪灵','芬','香草'])
  const power=workspace.mainPlan.facilities.room_1_3
  power.level=3
  power.slots=[{occupant:{kind:'operator',operatorId:'承曦格雷伊'},groupId:null,replacements:[]}]
  workspace.mainPlan.conf.workaholic=['承曦格雷伊']
  const greyy=id('承曦格雷伊'),fang=id('芬'),vanilla=id('香草')
  const schedule=compileRosterSchedule(workspace,{operatorMorale:{[greyy]:.5,[fang]:5,[vanilla]:5.1}})
  const report=simulateSchedule(schedule,{schedulingModel,sampleHours:1,maxStepHours:.25,recordSegments:true,consumptionOverrides:{[greyy]:1}})
  expect(report.success).toBe(true)
  const exhausted=report.segments.find(segment=>segment.morale[greyy]===0)!
  expect(exhausted.start).toBeCloseTo(.5,8)
  expect(exhausted.morale[fang]).toBeCloseTo(7.5,8)
  expect(exhausted.morale[vanilla]).toBeCloseTo(7.225,8)
  // One physical plant remains. Fang keeps Shining's bonus despite passing Vanilla.
  const recovery=.5*4.25+.5*4.2
  expect(report.operators.find(op=>op.operatorId===fang)!.finalMorale).toBeCloseTo(5+recovery+.75,8)
  expect(report.operators.find(op=>op.operatorId===vanilla)!.finalMorale).toBeCloseTo(5.1+recovery,8)
})

it('drops only the elite dorm bonus when Radian exhausts, even with the same occupants and recovery bands',()=>{
  const workspace=recoveryWorkspace(['煌','芬'])
  const central=workspace.mainPlan.facilities.central
  central.level=5
  central.slots=[{occupant:{kind:'operator',operatorId:'电弧'},groupId:null,replacements:[]}]
  workspace.mainPlan.conf.workaholic=['电弧']
  const radian=id('电弧'),blaze=id('煌'),fang=id('芬')
  const schedule=compileRosterSchedule(workspace,{operatorMorale:{[radian]:.5,[blaze]:5,[fang]:6}})
  const report=simulateSchedule(schedule,{schedulingModel:'mower-alpha',sampleHours:1,maxStepHours:.25,recordSegments:true,consumptionOverrides:{[radian]:1}})
  expect(report.success).toBe(true)
  const exhausted=report.segments.find(segment=>segment.morale[radian]===0)!
  expect(exhausted.start).toBeCloseTo(.5,8)
  expect(exhausted.morale[blaze]).toBeCloseTo(7.05,8)
  expect(exhausted.morale[fang]).toBeCloseTo(8,8)
  expect(report.operators.find(op=>op.operatorId===blaze)!.finalMorale).toBeCloseTo(9.05,8)
  expect(report.operators.find(op=>op.operatorId===fang)!.finalMorale).toBeCloseTo(10,8)
})

it.each(['闪灵','芬','香草'])('rechecks the automatic target when %s leaves and reenters the same observed bed',name=>{
  const workspace=recoveryWorkspace(['闪灵','芬','香草'])
  const fang=id('芬'),vanilla=id('香草')
  const schedule=compileRosterSchedule(workspace,{operatorMorale:{[fang]:5,[vanilla]:5.1}})
  const observed=vi.spyOn(recovery,'mowerConfirmedRecoveryTargets')
  let reentry=0
  const report=simulateSchedule(schedule,{schedulingModel:'mower-alpha',sampleHours:1,maxStepHours:.25},({elapsedHours})=>{
    if(reentry||elapsedHours<.25)return
    // Reproduce an intermediate Mower observation. Physical IDs and final
    // coordinates stay identical. The recovery notification rechecks the position version.
    const data=observed.mock.calls[observed.mock.calls.length - 1]![0]
    const op=data.operators[id(name)]!,index=op.currentIndex
    expect(index).toBeGreaterThanOrEqual(0)
    op.currentIndex=-1
    op.currentIndex=index
    data.recoveryOrderVersion++
    reentry=elapsedHours
  })
  expect(report.success).toBe(true)
  expect(reentry).toBeGreaterThan(0)
  expect(reentry).toBeLessThan(1)
  const fangHours=name==='香草'?1:reentry
  expect(report.operators.find(op=>op.operatorId===fang)!.finalMorale).toBeCloseTo(5+4+.75*fangHours,8)
  expect(report.operators.find(op=>op.operatorId===vanilla)!.finalMorale).toBeCloseTo(5.1+4+.75*(1-fangHours),8)
})
