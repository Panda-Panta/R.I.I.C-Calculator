import { describe, expect, it, vi } from 'vitest'
import { scoreSimulationProduction } from '../simulator/productionScore'
import { createDefaultWorkspace } from './defaults'
import { runRustSimulation } from './rustSimulation'
import { simulationReportToCalculationReport } from './simulationCalculationReport'
import { calculateFacilityPower } from './validate'

vi.mock('../engine/calculate', () => { throw new Error('报告转换不得加载旧预演引擎') })
vi.mock('../engine/morale', () => { throw new Error('报告转换不得重新仿真工休') })

function sample() {
  const workspace = createDefaultWorkspace()
  workspace.mainPlan.facilities.room_1_1.slots = [
    { occupant: { kind: 'operator', operatorId: '砾' }, groupId: null, replacements: ['芬'] },
  ]
  const report = runRustSimulation({ workspace, options: {
    engine: 'simulation',
    simulationOptions: {
      warmupHours: 0, sampleHours: 48, recordSegments: false,
      consumptionOverrides: { char_237_gravel: 1 },
      production: { outputMode: 'potential', droneTarget: 'gold', runOrderMode: 'ideal', seed: 42 },
    },
  } })
  expect(report.success).toBe(true)
  return { workspace, report }
}

describe('simulation calculation report', () => {
  it('displays Rust room and operator samples, with no timeline or second simulation', () => {
    const { workspace, report } = sample()
    const initial = structuredClone(report)
    const display = simulationReportToCalculationReport(workspace, report)
    const days = report.observedHours / 24
    expect(display.power).toEqual(calculateFacilityPower(workspace.mainPlan.facilities))
    expect(display.summary!.scoreBreakdown).toEqual(scoreSimulationProduction(report))
    expect(display.drones).toBe((report.production!.sample.inflows.drone ?? 0) / days)
    const room = report.rooms.find(r => r.roomId === 'room_1_1')!
    const factory = report.production!.manufacturing.find(r => r.roomId === room.roomId)!
    expect(display.manufacture.find(r => r.roomId === 'B101')).toMatchObject({
      efficiency: room.averageEfficiencyPercent / 100, operatorNames: ['砾'],
      count: factory.sampleCompletedItems / days, value: factory.sampleCompletedItems / days * 500,
    })
    const gravel = report.operators.find(o => o.operatorName === '砾')!
    expect(display.morale.find(o => o.operatorId === gravel.operatorId)).toMatchObject({
      initial: gravel.initialMorale, ending: gravel.finalMorale,
      roomId: 'B101', role: 'primary', initialConsumptionPerHour: 1,
    })
    expect(display.morale.find(o => o.operatorName === '芬')).toMatchObject({
      role: 'backup', roomId: 'B101', replacesOperatorId: gravel.operatorId,
    })
    expect(display.roomShiftDetails.B101![0]).toContain('砾')
    expect(display.trading.reduce((sum, room) => sum + room.lmd, 0)).toBeCloseTo(display.summary!.orderLmd)
    expect(report).toEqual(initial)
    display.manufacture[0]!.operatorNames.push('其他')
    display.roomShiftDetails.B101!.push('其他')
    const next = simulationReportToCalculationReport(workspace, report)
    expect(next.manufacture[0]!.operatorNames).not.toContain('其他')
    expect(next.roomShiftDetails.B101).not.toContain('其他')
  })

  it('keeps separate recipe counts, excludes warmup and distinguishes credited output from completed items', () => {
    const { workspace, report } = sample()
    report.assumptions.warmupHours = 2
    report.observedHours = 24
    report.elapsedHours = 26
    const production = report.production!
    const factory = production.manufacturing[0]!
    factory.sampleCompletedByProduct = { gold: 3, exp: 4 }
    factory.product = 'exp'
    production.manufacturing = [factory]
    production.sample.completed = { exp: 4000, gold: 3, orderLmd: 0 }
    production.sample.inflows = { exp: 1000, gold: 1, drone: 0 }
    const roomId = factory.roomId
    const collection = 'collect-manufacture:' + roomId
    production.events = [
      { time: 2, type: collection, delta: { gold: 30 } },
      { time: 4, type: 'manufacture-drone', roomId, amount: 24 },
      { time: 5, type: collection, delta: { gold: 1 } },
      { time: 6, type: 'product-switched', roomId, fromProduct: 'gold', toProduct: 'exp3' },
      { time: 8, type: 'native-manufacture-drone', roomId, amount: 31 },
      { time: 8, type: 'unused-drone-base-minutes', roomId, amount: 3 },
      { time: 26, type: collection, delta: { exp: 1000 } },
      { time: 27, type: collection, delta: { exp: 10000 } },
    ]
    const potential = simulationReportToCalculationReport(workspace, report)
    expect(potential.manufacture).toMatchObject([
      { product: 'gold', count: 3, droneExtra: 1 }, { product: 'exp', count: 4, droneExtra: .5 },
    ])
    production.assumptions.outputMode = 'settled'
    const settled = simulationReportToCalculationReport(workspace, report)
    expect(settled.manufacture).toMatchObject([
      { product: 'gold', count: 1, value: 500 }, { product: 'exp', count: 1, value: 1000 },
    ])
    expect(settled.summary).toMatchObject({ exp: 1000, goldCount: 1 })
    expect(settled.drones).toBe(0)
    report.success = false
    expect(() => simulationReportToCalculationReport(workspace, report)).toThrow('未完成')
  })

  it('reports shifts relative to the sample, including operators working across its start', () => {
    const { workspace, report } = sample()
    report.assumptions.warmupHours = 24
    report.observedHours = 24
    report.events = [
      { time: 5, type: 'shift-on', operators: ['芬'] },
      { time: 23, type: 'shift-off', operators: ['芬'] },
      { time: 24, type: 'shift-on', operators: ['砾'] },
      { time: 27, type: 'shift-off', operators: ['砾'] },
      { time: 27, type: 'shift-on', operators: ['芬'] },
      { time: 39, type: 'shift-on', operators: ['砾'] },
    ]
    const { morale } = simulationReportToCalculationReport(workspace, report)
    expect(morale.find(m => m.operatorName === '砾')).toMatchObject({ startedAt: 0, leftAt: 3 })
    expect(morale.find(m => m.operatorName === '芬')).toMatchObject({ startedAt: 3, leftAt: null })
  })

  it('counts room-specific drone work only once and waits for settlement of the accelerated order', () => {
    const { workspace, report } = sample()
    report.observedHours = 24
    report.elapsedHours = 24
    const production = report.production!
    const roomId = 'room_3_1'
    const order = production.events.find(e => e.roomId === roomId && e.order)!.order!
    production.assumptions.outputMode = 'settled'
    production.sample.inflows = {}
    production.events = [
      { time: 0, type: 'native-trade-drone', delta: { drone: -10 } },
      { time: 0, type: 'native-trade-drone', roomId, amount: 10 },
      { time: 4, type: 'order-completed', roomId, order },
    ]
    expect(simulationReportToCalculationReport(workspace, report).trading[0]).toMatchObject({
      roomId: 'B301', orders: 0, droneExtraOrders: 0,
    })
    production.events.push({ time: 5, type: 'order-collected', roomId, order })
    production.sample.inflows.lmd = order.lmdReward
    const display = simulationReportToCalculationReport(workspace, report)
    expect(display.trading[0]).toMatchObject({
      roomId: 'B301', orders: 1, lmd: order.lmdReward, droneExtraOrders: 30 / order.baseMinutes,
    })
    expect(display.summary?.orderLmd).toBe(order.lmdReward)
  })
})
