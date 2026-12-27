import { describe, expect, it } from 'vitest'
import { SegmentTimelineIndex } from '../simulator/segmentTimelineIndex'
import { buildTimelineData } from './timeline/timelineModel'
import { createDefaultWorkspace } from './defaults'
import { runCalculationBridge, simulationReportToCalculationReport } from './calculationBridge'

describe('runCalculationBridge engine options', () => {
  it.each(['mower-default', 'mower-alpha'] as const)('indexes the same %s timeline without dropping report segments', schedulingModel => {
    const workspace = createDefaultWorkspace()
    const room = workspace.mainPlan.facilities.room_1_1
    room.level = 1
    room.slots = [{ occupant: { kind: 'operator', operatorId: '砾' }, groupId: null, replacements: ['芬'] }]
    const dorm = workspace.mainPlan.facilities.dormitory_1
    dorm.level = 1
    dorm.slots = [{ occupant: { kind: 'free' }, groupId: null, replacements: [] }]
    const index = new SegmentTimelineIndex()
    const result = runCalculationBridge(workspace, {
      engine: 'simulation',
      simulationOptions: {
        schedulingModel, sampleHours: 48, warmupHours: 1.125, maxStepHours: .25, recordSegments: true,
        production: { outputMode: 'potential', runOrderMode: 'ideal', droneTarget: 'none', seed: 42 },
      },
    }, undefined, index)
    expect(result.success, result.error).toBe(true)
    const report = result.simulationReport!
    const rows = report.segments
    const timeline = index.forTimeline(report)
    expect(timeline.segments.length).toBeLessThan(rows.length)
    expect(new Set(rows.map(row => row.occupants.room_1_1_0)).size).toBeGreaterThan(1)
    expect(timeline.segments[0]).toBe(rows[0])
    expect(timeline.segments[timeline.segments.length - 1]).toBe(rows[rows.length - 1])
    expect(buildTimelineData(timeline)).toStrictEqual(buildTimelineData(report))
    expect(report.segments).toBe(rows)
    const other = { ...report, segments: rows.slice() }
    expect(index.forTimeline(other)).toBe(other)
  })

  it('retains the exact exhaustion boundary inside a long shift after warmup', () => {
    const workspace = createDefaultWorkspace()
    workspace.mainPlan.facilities.room_1_1.slots = [
      { occupant: { kind: 'operator', operatorId: '砾' }, groupId: null, replacements: [] },
    ]
    workspace.mainPlan.conf.workaholic = ['砾']
    const index = new SegmentTimelineIndex()
    const result = runCalculationBridge(workspace, {
      engine: 'simulation',
      simulationOptions: {
        warmupHours: .25, sampleHours: 12, maxStepHours: .125, recordSegments: true,
        consumptionOverrides: { char_237_gravel: 5 },
        production: { outputMode: 'potential', runOrderMode: 'ideal', droneTarget: 'none', seed: 42 },
      },
    }, undefined, index)
    expect(result.success, result.error).toBe(true)
    const report = result.simulationReport!
    const data = buildTimelineData(index.forTimeline(report))
    expect(data).toStrictEqual(buildTimelineData(report))
    const intervals = data.operatorTracks.find(t => t.operatorId === 'char_237_gravel')!.intervals
    expect(intervals.map(t => t.status)).toEqual(['working', 'exhausted'])
    expect(intervals[1]!.start).toBeCloseTo(24 / 5 - .25, 8)
    expect(intervals[1]!.end).toBe(12)
  })

  it('defaults to legacy engine and returns a valid report', () => {
    const ws = createDefaultWorkspace()
    const result = runCalculationBridge(ws)

    expect(result.success).toBe(true)
    expect(result.engine).toBe('legacy')
    expect(result.report).not.toBeNull()
    expect(result.report?.power.sufficient).toBe(true)
    expect(result.report?.summary).not.toHaveProperty('clueCount')
  })

  it('runs legacy engine explicitly when options.engine is legacy', () => {
    const ws = createDefaultWorkspace()
    const result = runCalculationBridge(ws, { engine: 'legacy' })

    expect(result.success).toBe(true)
    expect(result.engine).toBe('legacy')
    expect(result.report).not.toBeNull()
  })

  it('stops before calculation if validation fails', () => {
    const ws = createDefaultWorkspace()
    // Introduce critical error: duplicate primary operator in central
    ws.mainPlan.facilities.central.slots = [
      { occupant: { kind: 'operator', operatorId: '阿米娅' }, groupId: null, replacements: [] },
      { occupant: { kind: 'operator', operatorId: '阿米娅' }, groupId: null, replacements: [] },
    ]

    const result = runCalculationBridge(ws, { engine: 'legacy' })
    expect(result.success).toBe(false)
    expect(result.report).toBeNull()
    expect(result.validation.isValid).toBe(false)
  })

  it('runs simulation engine and returns converted report with 82 score', () => {
    const ws = createDefaultWorkspace()
    const result = runCalculationBridge(ws, {
      engine: 'simulation',
      simulationOptions: {
        warmupHours: 0,
        sampleHours: 24,
        warmupModel: 'hourly',
        production: {
          outputMode: 'potential',
          runOrderMode: 'ideal',
          droneTarget: 'gold',
        },
      },
    })

    expect(result.success).toBe(true)
    expect(result.engine).toBe('simulation')
    expect(result.report).not.toBeNull()
    expect(result.simulationReport).toBeDefined()
    expect(result.report?.summary?.totalScore82).toBeGreaterThan(0)
    expect(result.report?.power.sufficient).toBe(true)
  })
})

it('adds sampled clue totals and daily output without changing weighted income', () => {
  const workspace = createDefaultWorkspace()
  const result = runCalculationBridge(workspace, { engine: 'simulation', simulationOptions: { warmupHours: 0, sampleHours: 1 } })
  const report = result.simulationReport!
  report.observedHours = 48
  delete report.receptionClues
  const oldSummary = simulationReportToCalculationReport(workspace, report).summary!
  expect(oldSummary).not.toHaveProperty('clueCount')
  report.receptionClues = { completed: 7, progress: .9, exchangeMode: 'always-on' }
  const summary = simulationReportToCalculationReport(workspace, report).summary!
  expect(summary.clueCount).toBe(3.5)
  expect(summary.clueTotal).toBe(7)
  const { clueCount, clueTotal, ...income } = summary
  expect(income).toEqual(oldSummary)
})

it('does not convert an incomplete simulation into a successful zero output report',()=>{
 const r=runCalculationBridge(createDefaultWorkspace(),{engine:'simulation',simulationOptions:{sampleHours:24,maxEvents:1,production:{outputMode:'potential'}}})
 expect(r.success).toBe(false)
 expect(r.report).toBeNull()
 expect(r.simulationReport?.success).toBe(false)
 expect(r.error).toContain('未完成')
})

it('enables production when calculation callers supply only simulation timing options', () => {
  const r = runCalculationBridge(createDefaultWorkspace(), { engine: 'simulation', simulationOptions: { sampleHours: 24 } })
  expect(r.success).toBe(true)
  expect(r.simulationReport?.production?.success).toBe(true)
  expect(r.report?.summary?.orderLmd).toBeGreaterThan(0)
})

it('reports zero accepted drone charge when the simulated stock stays full', () => {
  const result = runCalculationBridge(createDefaultWorkspace(), {
    engine: 'simulation',
    simulationOptions: {
      sampleHours: 1,
      production: { outputMode: 'potential', droneTarget: 'none', initialResources: { drone: 250 } },
    },
  })
  expect(result.success).toBe(true)
  expect(result.simulationReport!.production!.sample.inflows.drone ?? 0).toBe(0)
  expect(result.report!.drones).toBe(0)
})
