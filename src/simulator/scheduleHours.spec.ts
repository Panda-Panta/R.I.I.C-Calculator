import { expect, it, vi } from 'vitest'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { createDefaultWorkspace } from '../workbench/defaults'
import * as production from './productionTimeline'
import { simulateSchedule } from './scheduleSimulation'

// Subtracting segment timestamps can change the low bits of dt. Observe the
// actual durations passed to production, without providing an external clock.
it.each([
  { replacement: true, maxEvents: 10000 },
  { replacement: false, maxEvents: 333 },
])('adds the exact ordered hours across warmup, shifts and a partial final block %#', ({ replacement, maxEvents }) => {
  const workspace = createDefaultWorkspace()
  const { room_1_1: room, dormitory_1: dorm } = workspace.mainPlan.facilities
  room.level = 1
  room.slots = [{ occupant: { kind: 'operator', operatorId: '砾' }, groupId: null, replacements: replacement ? ['芬'] : [] }]
  if (replacement) {
    dorm.level = 1
    dorm.slots = [{ occupant: { kind: 'free' }, groupId: null, replacements: [] }]
  } else workspace.mainPlan.conf.workaholic = ['砾']
  const schedule = compileRosterSchedule(workspace, { idleOperators: [] })
  const primary = id('砾'), substitute = id('芬')
  const durations: number[] = []
  const create = production.createProductionTimeline
  const observer = vi.spyOn(production, 'createProductionTimeline').mockImplementation((...args) => {
    const timeline = create(...args)
    const advance = timeline.advance
    timeline.advance = (hours, frame) => { durations.push(hours); advance(hours, frame) }
    return timeline
  })
  const report = (() => {
    try {
      return simulateSchedule(schedule, {
        schedulingModel: 'mower-alpha', sampleHours: 64, warmupHours: .135, maxStepHours: .073,
        maxEvents, recordSegments: true, consumptionOverrides: { [primary]: replacement ? 1 : 5, [substitute]: 1 },
        production: { outputMode: 'potential', droneTarget: 'none', runOrderMode: 'ideal', seed: 42 },
      })
    } finally { observer.mockRestore() }
  })()
  expect(report.success).toBe(replacement)
  if (!replacement) expect(report.diagnostics.some(d => d.code === 'SIMULATION_EVENT_LIMIT')).toBe(true)
  const steps = durations.slice(-report.segments.length)
  expect(steps.length).toBeGreaterThan(128)
  expect(steps.length).toBeLessThan(durations.length)
  expect(report.observedHours).toBe(steps.reduce((a, b) => a + b, 0))
  for (const op of report.operators) {
    let main = 0, alternate = 0, work = 0, rest = 0, exhausted = 0
    for (const [i, row] of report.segments.entries()) {
      const dt = steps[i]!
      if (Object.values(row.bedOccupants).includes(op.operatorId)) rest += dt
      else if (row.occupants.room_1_1_0 === op.operatorId) {
        if (row.morale[op.operatorId]! <= 0) exhausted += dt
        else {
          work += dt
          if (op.operatorId === primary) main += dt
          else alternate += dt
        }
      }
    }
    expect([op.mainWorkHours, op.substituteWorkHours, op.workHours, op.restHours, op.exhaustedHours])
      .toStrictEqual([main, alternate, work, rest, exhausted])
  }
  const observed = report.rooms.find(r => r.roomId === 'room_1_1')!
  const teams = new Map<string, number>()
  let occupied = 0, efficiency = 0
  for (const [i, row] of report.segments.entries()) {
    const dt = steps[i]!, occupant = row.occupants.room_1_1_0 ?? ''
    if (occupant) occupied += dt
    efficiency += (row.efficiencyPercent.room_1_1 ?? 0) * dt
    teams.set(occupant, (teams.get(occupant) ?? 0) + dt)
  }
  expect(observed.occupiedHours).toBe(occupied)
  expect(observed.efficiencyPercentHours).toBe(efficiency)
  expect(observed.teams.map(team => [team.operatorIds.join(','), team.hours])).toStrictEqual([...teams])
  if (replacement) expect(teams.has(substitute)).toBe(true)
  else expect(report.operators.find(op => op.operatorId === primary)!.exhaustedHours).toBeGreaterThan(0)
})
