import { describe, expect, it } from 'vitest'
import { createDefaultConfig } from '../domain/defaults'
import { inventoryOperatorRecords } from '../domain/operatorContext'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { compileOperatorInventory } from '../domain/operatorInventory'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { simulateSchedule } from '../simulator/scheduleSimulation'
import { createDefaultWorkspace } from '../workbench/defaults'
import { buildRiicGlobalContext } from './globalContext'
import { evaluateOperators } from './operatorRules'

const morpheus = 'char_4152_morphs'
const iris = 'char_338_iris'

function tradingPost(morpheusPhase: number, irisPhase: number) {
  const inventory = compileOperatorInventory([
    { operator: morpheus, elitePhase: morpheusPhase, level: 1 },
    { operator: iris, elitePhase: irisPhase, level: 1 },
  ])
  expect(inventory.diagnostics).toEqual([])
  const config = createDefaultConfig()
  config.operatorRecords = inventoryOperatorRecords(inventory)
  const room = config.rooms.find(candidate => candidate.type === 'trading')!
  room.operatorIds = [morpheus]
  const contribution = (operatorId = morpheus) => evaluateOperators(room, config)
    .operatorContributions.find(operator => operator.operatorId === operatorId)!.skillBonus
  return { config, room, contribution }
}

describe('Morpheus and Iris dream layers', () => {
  it.each([
    [0, 0, 5, 20, 0],
    [1, 2, 5, 20, 5],
    [2, 0, 1, 28, 0],
    [2, 0, 5, 40, 0],
    [2, 2, 3, 34, 3],
  ] as const)('Morpheus E%s, Iris E%s, dorm level %s', (morpheusPhase, irisPhase, level, bonus, perception) => {
    const { config, contribution } = tradingPost(morpheusPhase, irisPhase)
    config.facilities.dormitories = [5, level]
    config.facilityOperatorIds.dormitories = [[id('芬'), id('香草')], [iris]]
    config.zeroMoraleOperatorIds = [iris]
    expect(contribution()).toBe(bonus)
    expect(buildRiicGlobalContext(config).perceptionInformation.derived).toBe(perception)
  })

  it('ignores perception from other providers, overrides and Iris outside a built dorm', () => {
    const { config, room, contribution } = tradingPost(2, 2)
    config.efficiencyResources.tradingPerceptionInformation = 40
    config.controlOperatorIds = [id('夕')]
    config.facilities.dormitories = [0, 5]
    config.facilityOperatorIds.dormitories = [[iris], []]
    expect(contribution()).toBe(25)
    config.facilityOperatorIds.dormitories = [[], []]
    room.operatorIds.push(iris)
    expect(contribution()).toBe(25)
    config.zeroMoraleOperatorIds = [morpheus]
    expect(contribution()).toBe(0)
  })

  it('passes actual dream efficiency to Snowsant and follows Shamare’s same-post reset', () => {
    const { config, room, contribution } = tradingPost(2, 0)
    room.operatorIds.push(id('雪雉'))
    expect(contribution(id('雪雉'))).toBe(25)
    config.facilityOperatorIds.dormitories = [[iris]]
    expect(contribution(id('雪雉'))).toBe(35)
    room.operatorIds.push(id('巫恋'))
    expect(contribution()).toBe(0)
  })
})

it.each(['mower-default', 'mower-alpha'] as const)('recalculates ongoing trade orders across Iris’s shifts in %s', schedulingModel => {
  const workspace = createDefaultWorkspace()
  for (const facility of Object.values(workspace.mainPlan.facilities)) {
    facility.level = 0
    facility.slots = []
  }
  const slot = (operatorId: string, replacements: string[] = []) => ({
    occupant: { kind: 'operator' as const, operatorId }, groupId: null, replacements,
  })
  const tradingId = 'room_3_1'
  Object.assign(workspace.mainPlan.facilities[tradingId], { level: 1, type: 'trading', product: 'money', slots: [slot(morpheus)] })
  Object.assign(workspace.mainPlan.facilities.room_1_1, { level: 1, type: 'manufacture', product: 'gold', slots: [slot(iris, [id('香草')])] })
  workspace.mainPlan.facilities.dormitory_1.level = 5
  workspace.mainPlan.facilities.dormitory_1.slots = [
    slot(id('杜林')), slot(id('闪灵')),
    ...Array.from({ length: 3 }, () => ({ occupant: { kind: 'free' as const }, groupId: null, replacements: [] })),
  ]
  workspace.mainPlan.conf.workaholic = [morpheus]
  const schedule = compileRosterSchedule(workspace, {
    operatorMorale: { [iris]: 20 }, idleOperators: ['芬', '巡林者', '安赛尔', '芙蓉', '空爆'].map(id),
  })
  const report = simulateSchedule(schedule, {
    schedulingModel, sampleHours: 12, recordSegments: true,
    consumptionOverrides: { [morpheus]: 0, [iris]: 1 },
    production: { outputMode: 'potential', droneTarget: 'none', seed: 42 },
  })
  expect(report.success, JSON.stringify(report.diagnostics)).toBe(true)
  const periods = report.segments.map(segment => {
    const resting = Object.values(segment.bedOccupants).includes(iris)
    const efficiency = resting ? 141 : 126
    expect(segment.efficiencyPercent[tradingId]).toBe(efficiency)
    return { start: segment.start, end: segment.end, efficiency }
  })
  expect(new Set(periods.map(period => period.efficiency))).toEqual(new Set([126, 141]))
  const orders = report.production!.events.filter(event => event.type === 'order-completed' && event.roomId === tradingId)
  expect(orders.length).toBeGreaterThan(0)
  for (const { order } of orders) {
    const workedMinutes = periods.reduce((sum, period) => {
      const hours = Math.max(0, Math.min(order!.completedAt, period.end) - Math.max(order!.startedAt, period.start))
      return sum + hours * 60 * period.efficiency / 100
    }, 0)
    expect(workedMinutes).toBeCloseTo(order!.baseMinutes, 6)
  }
})
