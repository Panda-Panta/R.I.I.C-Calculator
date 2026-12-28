import { expect, it } from 'vitest'
import type { ProductionFrame } from '../simulator/productionTimeline'
import type { ScheduleSegment, ScheduleSimulationReport } from '../simulator/scheduleSimulation'
import { SegmentTimelineIndex } from '../simulator/segmentTimelineIndex'
import { runCalculationBridge, type CalculationBridgeOptions } from './calculationBridge'
import { createCalculationResultReceiver, createCalculationResultSender, type CalculationResultPayload } from './calculationResultTransport'
import { createDefaultWorkspace } from './defaults'
import { buildTimelineData } from './timeline/timelineModel'
import { WorkerSegmentRecorder } from './workerSegmentRecorder'

async function transfer(payload: CalculationResultPayload, recorder: WorkerSegmentRecorder, maxChunkBytes?: number) {
  const receiver = createCalculationResultReceiver()
  let complete: CalculationResultPayload | undefined, packed = 0
  const sender = createCalculationResultSender(message => {
    const buffers: ArrayBuffer[] = []
    if (message.type === 'result-chunk') for (const item of message.records) {
      if (item.kind === 'segment-run') {
        packed += item.count
        buffers.push(item.values)
      }
    }
    const result = receiver.accept(structuredClone(message, { transfer: buffers }))
    if (result.acknowledge !== undefined) queueMicrotask(() => sender.acknowledge(result.acknowledge!))
    if (result.complete) complete = result.complete
  }, { prepareNext: true, recorder, maxChunkBytes })
  await sender.sendResult(payload)
  return { complete, packed }
}

it.each([
  { maxEvents: 10000, warmupModel: 'continuous' as const },
  { maxEvents: 165, warmupModel: 'continuous' as const },
  { maxEvents: 10000, warmupModel: 'hourly' as const },
])('preserves rows and endpoints under $warmupModel warmup with event budget $maxEvents', async ({ maxEvents, warmupModel }) => {
  const workspace = createDefaultWorkspace()
  const { room_1_1: room, dormitory_1: dorm } = workspace.mainPlan.facilities
  room.level = 1
  room.slots = [{ occupant: { kind: 'operator', operatorId: '阿罗玛' }, groupId: null, replacements: ['砾'] }]
  dorm.level = 1
  dorm.slots = [{ occupant: { kind: 'free' }, groupId: null, replacements: [] }]
  const options: CalculationBridgeOptions = { engine: 'simulation', simulationOptions: {
    schedulingModel: 'mower-alpha', warmupHours: .125, warmupModel,
    sampleHours: 48, maxStepHours: .0625, maxEvents, recordSegments: true,
    production: { outputMode: 'potential', runOrderMode: 'ideal', droneTarget: 'none', seed: 42 },
  } }
  const expected = runCalculationBridge(workspace, options)
  const recorder = new WorkerSegmentRecorder()
  const index = new SegmentTimelineIndex(recorder)
  const result = runCalculationBridge(workspace, options, undefined, index)
  expect(result.success).toBe(maxEvents === 10000)
  const timelineData = buildTimelineData(result.simulationReport!, recorder.timeline(result.simulationReport!))
  const timeline = buildTimelineData(expected.simulationReport!)
  expect(timelineData).toStrictEqual(timeline)
  const { complete, packed } = await transfer({ result, timelineData }, recorder)
  expect(complete).toStrictEqual({ result: expected, timelineData: timeline })
  if (result.success) {
    // Neither chart construction nor transfer should decode the private report.
    expect(Object.getOwnPropertyDescriptor(result.simulationReport!, 'segments')?.get).toBeTypeOf('function')
    expect(packed).toBeGreaterThan(128)
    expect(new Set(result.simulationReport!.segments.map(row => JSON.stringify(row.occupants))).size).toBeGreaterThan(1)
  }
  expect(structuredClone(result)).toStrictEqual(expected)
  expect(JSON.stringify(result)).toBe(JSON.stringify(expected))
  // An ordinary segment may have additional metadata unrelated to column storage.
  for (const row of expected.simulationReport!.segments) Object.assign(row, { numbers: [1] })
  expect(buildTimelineData(expected.simulationReport!)).toStrictEqual(timeline)
  for (const report of [result.simulationReport!, complete!.result.simulationReport!]) {
    for (const key of ['occupants', 'bedOccupants', 'morale', 'efficiencyPercent'] as const) {
      expect(new Set(report.segments.map(row => row[key])).size).toBe(report.segments.length)
    }
  }
})

it('copies ordered slot and numeric snapshots before the source arrays and evaluations are reused', async () => {
  const result = runCalculationBridge(createDefaultWorkspace(), { engine: 'simulation', simulationOptions: { sampleHours: .01 } })
  const recorder = new WorkerSegmentRecorder(), rows = result.simulationReport!.segments
  rows.length = 0
  const source: Record<string, number> = { a: 1, b: 2 }
  const mood = [1, 2]
  let keys = ['a', 'b']
  const work: Record<string, string> = { a: '1', b: '2' }, beds: Record<string, string> = { x: '3' }
  const room = { efficiencyPercent: 10 }
  const frame = { evaluations: { room }, config: { facilities: { recycle: {} } } } as unknown as ProductionFrame
  for (let i = 0; i < 140; i++) {
    if (i === 1) { delete work.a; work.a = '1'; delete beds.x }
    if (i === 3) { keys = ['b', 'a']; delete source.a; source.a = -0 }
    mood[0] = i === 1 ? -0 : i === 2 ? NaN : i
    mood[1] = Infinity
    room.efficiencyPercent = i / 3
    recorder.record(rows, i, i + .000001, i < 2 ? work : undefined, i < 2 ? beds : undefined,
      source, keys, i === 0 || i === 3 ? undefined : mood, frame, -i)
  }
  room.efficiencyPercent = 99
  work.a = 'changed'
  beds.x = 'changed'
  mood.fill(0)
  recorder.finish(result.simulationReport!, [])
  const payload = { result, timelineData: null }
  const { complete } = await transfer(payload, recorder, 2048)
  expect(complete).toStrictEqual(payload)
  expect(Object.keys(rows[0]!.occupants)).toEqual(['a', 'b'])
  expect(Object.keys(rows[1]!.occupants)).toEqual(['b', 'a'])
  expect(rows[1]!.bedOccupants).toEqual({})
  expect(rows[1]!.morale).toStrictEqual({ a: -0, b: Infinity })
  expect(rows[2]!.morale.a).toBeNaN()
  expect(Object.keys(rows[3]!.morale)).toEqual(['b', 'a'])
  expect(rows[4]!.morale).toStrictEqual({ b: 4, a: Infinity })
  expect(rows[138]!.efficiencyPercent).toStrictEqual({ room: 46, recycle: -138 })
  expect(rows[138]!.end).toBe(138.000001)
  rows[0]!.morale.a = 888
  rows[1]!.occupants.a = 'other'
  expect(rows[2]!.occupants.a).toBe('1')
  expect(rows[1]!.morale.a).toBe(-0)
})

it('packs wide morale tables under both the worker and a smaller sender budget', async () => {
  const result = runCalculationBridge(createDefaultWorkspace(), { engine: 'simulation', simulationOptions: { sampleHours: .01 } })
  const report = result.simulationReport!, rows = report.segments
  rows.length = 0
  const recorder = new WorkerSegmentRecorder()
  const keys = Array.from({ length: 441 }, (_, i) => 'char_' + i + '_operator')
  const source = Object.fromEntries(keys.map(id => [id, 24]))
  const values = keys.map(() => 24)
  const frame = { evaluations: {}, config: { facilities: {} } } as unknown as ProductionFrame
  for (let i = 0; i < 1030; i++) {
    values[0] = i / 64
    recorder.record(rows, i, i + 1, { room: keys[i % keys.length]! }, undefined, source, keys, values, frame, 0)
  }
  recorder.finish(report, [])
  for (const budget of [undefined, 128 * 1024]) {
    const { complete, packed } = await transfer({ result, timelineData: null }, recorder, budget)
    expect(packed).toBeGreaterThan(1000)
    const restored = complete!.result.simulationReport!.segments
    expect(restored).toHaveLength(1030)
    expect(restored.every((row, i) => row.morale[keys[0]!] === i / 64 && row.occupants.room === keys[i % keys.length])).toBe(true)
    expect(Object.getOwnPropertyDescriptor(report, 'segments')?.get).toBeTypeOf('function')
  }
})

it('keeps skipped slot changes and hourly columns across sparse endpoints and skipped blocks', () => {
  const recorder = new WorkerSegmentRecorder()
  const rows: ScheduleSegment[] = []
  const report = { segments: rows } as ScheduleSimulationReport
  const keys = ['a', 'b'], values = [0, 0]
  const source = { a: 0, b: 0 }
  const work = { room: 'a' }, beds = { dorm: 'b' }
  const frame = {
    config: { facilities: { recycle: 1 } },
    evaluations: { room: { efficiencyPercent: 100 }, recycle: { efficiencyPercent: 25 } },
  } as unknown as ProductionFrame
  const expected: ScheduleSegment[] = []
  recorder.beginHourly(rows)
  for (let i = 0; i < 400; i++) {
    const changedWork = [0, 2, 4, 10, 153, 264, 300].includes(i)
    const changedBed = [0, 3, 14, 200, 266, 302].includes(i)
    if (changedWork) work.room = 'op' + i
    if (changedBed) beds.dorm = 'bed' + i
    if (i === 7) frame.evaluations = {
      ...frame.evaluations, room: { ...frame.evaluations.room!, efficiencyPercent: 145.5 },
    }
    const recycle = i < 9 ? 0 : i < 20 ? -0 : 112
    values[0] = i === 6 ? -0 : i / 13
    values[1] = i === 11 ? NaN : i === 12 ? Infinity : 24 - i / 19
    recorder.record(rows, i, i + .25, changedWork ? work : undefined, changedBed ? beds : undefined,
      source, keys, values, frame, recycle)
    expected.push({
      start: i, end: i + .25, occupants: { ...work }, bedOccupants: { ...beds },
      morale: { a: values[0]!, b: values[1]! }, efficiencyPercent: { room: i < 7 ? 100 : 145.5, recycle },
    })
  }
  const endpoints = [0, 1, 6, 7, 9, 12, 18, 127, 256, 258, 271, 300, 310, 399]
  recorder.finish(report, endpoints)
  const points = recorder.timeline(report)!
  expect(points.map(point => {
    if (!('numbers' in point)) return point
    const columns = (index: Map<string, number>) =>
      Object.fromEntries([...index].map(([key, col]) => [key, point.numbers[point.offset + col]]))
    const { start, end, occupants, bedOccupants } = point
    return { start, end, occupants, bedOccupants, morale: columns(point.moods), efficiencyPercent: columns(point.efficiencies) }
  })).toStrictEqual(endpoints.map(i => expected[i]))
  expect(Object.getOwnPropertyDescriptor(report, 'segments')?.get).toBeTypeOf('function')
  expect(report.segments).toStrictEqual(expected)
})
