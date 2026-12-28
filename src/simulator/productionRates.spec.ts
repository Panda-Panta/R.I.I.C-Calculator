import { describe, expect, it } from 'vitest'
import { evaluateOperators } from '../engine/operatorRules'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { createRosterRuntime } from '../scheduler/rosterRuntime'
import { compiledScheduleToRuntimeConfig } from '../scheduler/scheduleAdapter'
import { createDefaultWorkspace } from '../workbench/defaults'
import { ProductionRates } from './productionRates'
import { createProductionTimeline, type ProductionFrame } from './productionTimeline'
import { projectScheduleState, simulateSchedule } from './scheduleSimulation'
import { SegmentTimelineIndex } from './segmentTimelineIndex'

function scene(rooms: string[] = ['room_1_1'], product: 'gold' | 'fragment' = 'gold') {
  const workspace = createDefaultWorkspace()
  for (const room of Object.values(workspace.mainPlan.facilities)) {
    room.slots = []
    if (room.type === 'manufacture') room.product = product
  }
  const schedule = compileRosterSchedule(workspace)
  schedule.rooms = schedule.rooms.filter(room => rooms.includes(room.roomId))
  const state = createRosterRuntime(compiledScheduleToRuntimeConfig(schedule))
  const config = projectScheduleState(schedule, state)
  const frame: ProductionFrame = {
    time: 0, config, active: new Set(), morale: new Map(), staticEvaluationKey: 1,
    evaluations: Object.fromEntries(config.rooms.map(room => [room.id, evaluateOperators(room, config)])),
  }
  return { schedule, state, frame }
}

describe('production event boundaries', () => {
  it('uses the original multiplication order and a fixed-speed floor for special orders', () => {
    const { frame } = scene()
    const roomId = 'room_1_1'
    frame.evaluations[roomId]!.efficiencyPercent = 114
    const rates = new ProductionRates([{ roomId }], [])
    expect(rates.prepare(frame.evaluations)).toBe(true)
    const distance = .13 * 60 * 114 / 100
    expect(distance).toBeGreaterThan(.13 * 60 * (114 / 100))
    expect(rates.beforeAnyCompletion(.13, distance)).toBe(false)
    const fixed = new ProductionRates([], [{ roomId }])
    frame.evaluations = { [roomId]: { ...frame.evaluations[roomId]!, efficiencyPercent: 0 } }
    expect(fixed.prepare(frame.evaluations)).toBe(true)
    expect(fixed.beforeAnyCompletion(.25, 15)).toBe(false)
  })

  it('rechecks partial drone work and replacement hourly rates under one static key', () => {
    const { schedule, state, frame } = scene()
    const roomId = 'room_1_1'
    const engine = createProductionTimeline(schedule, state, { initialResources: { drone: 100 } }, 0, () => {}, true, false, true)
    const current = () => frame
    engine.settle(current)
    engine.advance(.05, frame)
    state.time = frame.time = .05
    engine.settle(current, () => true)
    expect(engine.nextStep(.055, current)).toBe(.055)
    engine.nativeSpendManufacturingDrones(roomId, 22)
    expect(engine.nextStep(.055, current)).toBe(.05)
    engine.advance(.05, frame)
    state.time = frame.time = .1
    engine.settle(current, () => true)
    expect(engine.nextStep(2, current)).toBe(1.2)
    frame.evaluations = { [roomId]: { ...frame.evaluations[roomId]!, efficiencyPercent: 300 } }
    expect(engine.nextStep(1, current)).toBe(.4)
  })

  it('settles simultaneous orders before competing factories buy the next batch', () => {
    const { schedule, state, frame } = scene(['room_1_1', 'room_1_2', 'room_3_1', 'room_3_2'], 'fragment')
    const timeline = createProductionTimeline(schedule, state, {
      inventoryMode: 'finite', initialResources: { orirock: 6, lmd: 4800 }, droneTarget: 'none',
    }, 0, () => {}, true, false, true)
    const current = () => frame
    timeline.settle(current)
    const initial = timeline.report()
    for (const t of initial.trading) frame.evaluations[t.roomId]!.efficiencyPercent = t.remainingBaseMinutes! / 60 * 100
    const before = initial.events.length
    timeline.advance(1, frame)
    state.time = frame.time = 1
    timeline.settle(current, () => true)
    const events = timeline.report().events.slice(before).filter(e => e.type !== 'drone-generated')
    expect(events.map(e => e.orderId ?? e.type)).toEqual([
      'room_3_1:1', 'room_3_2:1', 'manufacture-start:room_1_1', 'room_3_1:2', 'room_3_2:2',
    ])
    timeline.advance(.25, frame)
    expect(timeline.report().manufacturing.map(room => room.blockedMaterialHours)).toEqual([0, .25])
  })

  it('reads frame changes from an unmarked recorder before charging actual work', () => {
    const { schedule } = scene()
    const index = new SegmentTimelineIndex({
      record(rows, start, end, _work, _beds, _morale, _keys, _values, frame) {
        frame.evaluations.room_1_1!.efficiencyPercent = 200
        rows.push({ start, end, occupants: {}, bedOccupants: {}, morale: {}, efficiencyPercent: {} })
      },
      finish() {},
    })
    const result = simulateSchedule(schedule, {
      sampleHours: .25, warmupModel: 'hourly', recordSegments: true, production: { droneTarget: 'none' },
    }, undefined, undefined, index)
    expect(result.success).toBe(true)
    expect(result.production!.manufacturing[0]!.remainingBaseMinutes).toBeCloseTo(42, 10)
  })
})
