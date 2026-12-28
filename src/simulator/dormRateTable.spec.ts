import { expect, it } from 'vitest'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { createDefaultWorkspace } from '../workbench/defaults'
import { createDormRateTable } from './dormRateTable'
import { simulateSchedule } from './scheduleSimulation'

function room(rateIds: string[], rateVals: number[]) {
  return { rateIds, rateVals }
}

it('publishes a two-way transfer without reading an unrelated dorm', () => {
  const table = createDormRateTable(true)
  let reads = 0
  const stable = { rateIds: ['c'], get rateVals() { reads++; return [4.25] } }
  const rooms = [room(['a', 'x'], [4, 4]), stable, room(['b'], [5])]
  const rates = table.refresh(rooms, 3, [0, 1, 2], [])
  const initialReads = reads
  rooms[0] = room(['b'], [4.55])
  rooms[2] = room(['a', 'd'], [5.1, 5])
  expect(table.refresh(rooms, 3, [0, 2], ['a', 'x', 'b'])).toBe(rates)
  expect(reads).toBe(initialReads)
  expect(Object.entries(rates)).toEqual([['a', 5.1], ['x', 0], ['c', 4.25], ['b', 4.55], ['d', 5]])
})

it('keeps last-room precedence when an arriving resident is also in an unchanged room', () => {
  const table = createDormRateTable(true)
  const rooms = [room(['a'], [4]), room(['b'], [5])]
  const rates = table.refresh(rooms, 2, [0, 1], [])
  rooms[0] = room(['b', 'c'], [4, 4.55])
  table.refresh(rooms, 2, [0], ['a'])
  expect(Object.entries(rates)).toEqual([['a', 0], ['b', 5], ['c', 4.55]])
  rooms[1] = room([], [])
  table.refresh(rooms, 2, [1], ['b'])
  expect(rates.b).toBe(4)
  const resized = table.refresh(rooms, 1, [], [])
  expect(resized).not.toBe(rates)
  expect(Object.entries(resized)).toEqual([['b', 4], ['c', 4.55]])
})

it('distinguishes a resident with a zero rate from a departure', () => {
  const table = createDormRateTable(true)
  const rooms = [room(['a'], [4]), room(['b'], [-0])]
  const rates = table.refresh(rooms, 2, [0, 1], [])
  rooms[0] = room(['b'], [4])
  table.refresh(rooms, 2, [0], ['a'])
  expect(rates.b).toBe(-0)
})

it('reapplies all rooms for exposed snapshots and mutable overrides', () => {
  const overrides: Record<string, number> = { b: 0 }
  const rooms = [room(['a'], [4]), room(['b'], [5])]
  const exposed = createDormRateTable(false)
  const custom = createDormRateTable(true, overrides)
  const shared = exposed.refresh(rooms, 2, [0, 1], [])
  const overridden = custom.refresh(rooms, 2, [0, 1], [])
  expect(overridden.b).toBe(0)
  shared.b = 12
  delete overrides.b
  rooms[0] = room(['a'], [4.5])
  exposed.refresh(rooms, 2, [0], ['a'])
  custom.refresh(rooms, 2, [0], ['a'])
  expect(shared.b).toBe(5)
  expect(overridden.b).toBe(5)
})

it.each([true, false])('keeps suppressed and selected targets in physical provider order, reversed=%s', reversed => {
  const workspace = createDefaultWorkspace()
  const providers = reversed ? ['深靛', '闪灵'] : ['闪灵', '深靛']
  const dorm = workspace.mainPlan.facilities.dormitory_1
  dorm.level = 5
  dorm.slots = [...providers, '香草', '菲亚梅塔', '芬'].map(operatorId => ({
    occupant: { kind: 'operator' as const, operatorId }, groupId: null, replacements: [],
  }))
  const schedule = compileRosterSchedule(workspace, { operatorMorale: { [id('芬')]: 5, [id('香草')]: 1 } })
  const report = simulateSchedule(schedule, {
    schedulingModel: 'mower-alpha', sampleHours: 0.1, maxStepHours: 0.05,
    recoveryTargetByProvider: { [id('闪灵')]: id('菲亚梅塔'), [id('深靛')]: id('芬') },
  })
  expect(report.success, JSON.stringify(report.diagnostics)).toBe(true)
  const moods = Object.fromEntries(report.operators.map(op => [op.operatorName, op.finalMorale]))
  expect(moods.芬).toBeCloseTo(5.455, 7)
  expect(moods.香草).toBeCloseTo(1.4, 7)
})

it.each(['work', 'other dorm'])('reselects targets after a provider goes to %s and back', destination => {
  const workspace = createDefaultWorkspace()
  const rooms = workspace.mainPlan.facilities
  for (const room of Object.values(rooms)) { room.level = 0; room.slots = [] }
  const slot = (operatorId: string) => ({ occupant: { kind: 'operator' as const, operatorId }, groupId: null, replacements: [] })
  rooms.dormitory_1.level = rooms.dormitory_2.level = 1
  rooms.dormitory_1.slots = ['闪灵', '芬', '香草'].map(slot)
  rooms.dormitory_2.slots = ['深靛', '翎羽', '玫兰莎'].map(slot)
  rooms.room_1_1.level = 3
  rooms.room_1_1.product = 'gold'
  rooms.room_1_1.slots = [slot('黑角')]
  workspace.mainPlan.conf.workaholic = ['黑角', '深靛', '闪灵']
  const plans = (...names: string[]) => ({ plans: names.map(agent => ({ agent, group: '', replacement: [] })) })
  const swap = destination === 'other dorm'
  workspace.compatibility.backupPlans = [{
    name: 'transfer',
    trigger: "op_data.operators['芬'].current_mood() >= 5 and op_data.operators['芬'].current_mood() < 10",
    plan: swap ? { dormitory_1: plans('深靛', '芬', '香草'), dormitory_2: plans('闪灵', '翎羽', '玫兰莎') }
      : { dormitory_1: plans('黑角', '芬', '香草'), room_1_1: plans('闪灵') },
  }]
  const residents = ['芬', '香草', '翎羽', '玫兰莎'].map(name => id(name))
  const schedule = compileRosterSchedule(workspace, {
    operatorMorale: Object.fromEntries(residents.map((name, i) => [name, i % 2 ? 1.1 : 1])),
  })
  const report = simulateSchedule(schedule, {
    schedulingModel: 'mower-alpha', sampleHours: 5.8, maxStepHours: 0.12, recordSegments: true,
    production: { droneTarget: 'none' }, consumptionOverrides: { [id('黑角')]: 1 },
  })
  expect(report.success, JSON.stringify(report.diagnostics)).toBe(true)
  expect(report.events.filter(e => e.type === 'backup-plan').map(e => e.active)).toEqual([true, false])
  // The first target stays selected after passing the second in morale.
  // On return Shining must now select Vanilla. In the other room Indigo
  // keeps Plume or selects her again after swapping.
  const byPhase = [
    [2.75, 2, 2.55, 2],
    swap ? [2, 2.55, 2, 2.75] : [2, 2, 2.55, 2],
    [2, 2.75, 2.55, 2],
  ]
  const seen = new Set<number>()
  for (let i = 0; i + 1 < report.segments.length; i++) {
    const start = report.segments[i]!, end = report.segments[i + 1]!
    const dt = start.end - start.start
    if (dt < 0.01 || start.occupants.dormitory_1_0 !== end.occupants.dormitory_1_0) continue
    const phase = start.occupants.dormitory_1_0 !== id('闪灵') ? 1 : seen.has(1) ? 2 : 0
    seen.add(phase)
    residents.forEach((name, j) => {
      expect((end.morale[name]! - start.morale[name]!) / dt).toBeCloseTo(byPhase[phase]![j]!, 8)
    })
  }
  expect([...seen]).toEqual([0, 1, 2])
})
