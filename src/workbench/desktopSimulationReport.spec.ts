import { expect, it } from 'vitest'
import type { ScheduleSegment, ScheduleSimulationReport } from '../simulator/scheduleSimulation'
import { createCalculationResultReceiver, createCalculationResultSender, type CalculationResultPayload } from './calculationResultTransport'
import { decodeDesktopSimulationReport } from './desktopSimulationReport'
import type { SegmentRun } from './segmentRun'
import { buildTimelineData } from './timeline/timelineModel'
import { WorkerSegmentRecorder } from './workerSegmentRecorder'

type Run = Omit<SegmentRun, 'kind' | 'values'>
type Message = { report: ScheduleSimulationReport; runs: Run[]; numbers: number[] }

function fixture(count: number): ScheduleSimulationReport {
  const segments: ScheduleSegment[] = []
  for (let i = 0; i < count; i++) {
    const occupants: Record<string, string> = {}, bedOccupants: Record<string, string> = {}
    if (i % 31 < 24) occupants.room_1_1_0 = 'a'
    if (i % 31 >= 17) occupants.room_1_1_1 = 'b'
    if (i % 13 < 5) bedOccupants.dormitory_1_0 = 'b'
    if (i === 60 || i === 61) bedOccupants.dormitory_1_1 = 'unlisted'
    const a = i === 2 ? -0 : i % 17 < 7 ? i / 13 : 0, b = (i % 24) + .125
    // A different column order from run 3 onwards. Also change efficiency
    // within uninterrupted duty intervals and preserve one zero-length row.
    const morale = i < 129 ? { a, b } : { b, a }
    const efficiencyPercent = i < 129 ? { room_1_1: i / 3, recycle: 0 } : { recycle: i / 7, room_1_1: 125 }
    segments.push({ start: i, end: i === 90 ? i : i + 1, occupants, bedOccupants, morale, efficiencyPercent })
  }
  return {
    schemaVersion: 1, engine: 'mower-morale-v1', success: true, elapsedHours: count, observedHours: count,
    inputs: { options: { recordSegments: true }, schedule: { rooms: [
      { roomId: 'room_1_1', type: 'manufacture', level: 3, slots: [] },
      { roomId: 'dormitory_1', type: 'dormitory', level: 1, slots: [] },
    ] } },
    assumptions: { sampleHours: count || 1, warmupHours: count > 3 ? 2.5 : 0 },
    diagnostics: [{ code: 'TEST', message: '工位与床位' }], segments,
    operators: [], events: [], rooms: [],
  } as unknown as ScheduleSimulationReport
}

// Generate the wire representation independently of the worker's packer.
function pack(source: ScheduleSimulationReport, singleFirst = true): Message {
  const { segments } = source
  const runs: Run[] = [], numbers: number[] = []
  for (let index = 0; index < segments.length;) {
    const count = index === (singleFirst ? 0 : 128) ? 1 : Math.min(128, segments.length - index)
    const first = segments[index]!, work: Run['work'] = {}, beds: Run['beds'] = {}
    for (let row = 1; row < count; row++) {
      const segment = segments[index + row]!, prev = segments[index + row - 1]!
      if (JSON.stringify(segment.occupants) !== JSON.stringify(prev.occupants)) work[row] = segment.occupants
      if (JSON.stringify(segment.bedOccupants) !== JSON.stringify(prev.bedOccupants)) beds[row] = segment.bedOccupants
      numbers.push(segment.start, segment.end, ...Object.values(segment.morale), ...Object.values(segment.efficiencyPercent))
    }
    runs.push({ index, count, first, work, beds })
    index += count
  }
  return { report: { ...source, segments: [] }, runs, numbers }
}

function encode({ report, runs, numbers }: Message): ArrayBuffer {
  const encoder = new TextEncoder()
  let json = encoder.encode(JSON.stringify({ report, runs }))
  if (json.length % 8 === 0) json = encoder.encode(JSON.stringify({ report, runs }) + ' ')
  const offset = 16 + Math.ceil(json.length / 8) * 8
  const bytes = new Uint8Array(offset + numbers.length * 8)
  const view = new DataView(bytes.buffer)
  bytes.set(encoder.encode('RIICIPC1'))
  view.setUint32(8, json.byteLength, true)
  bytes.set(json, 16)
  numbers.forEach((value, i) => view.setFloat64(offset + i * 8, value, true))
  return bytes.buffer
}

it.each([0, 1, 3, 129, 260])('restores %i desktop rows and builds exactly the ordinary report timeline', count => {
  const source = fixture(count), recorder = new WorkerSegmentRecorder()
  const report = decodeDesktopSimulationReport(encode(pack(source)), recorder)
  const points = recorder.timeline(report)
  expect(points).toBeDefined()
  if (count > 128) expect(points!.length).toBeLessThan(count)
  expect(buildTimelineData(report, points)).toStrictEqual(buildTimelineData(source))
  expect(Object.getOwnPropertyDescriptor(report, 'segments')?.get).toBeTypeOf('function')
  expect(report).toStrictEqual(source)
  expect(JSON.stringify(report)).toBe(JSON.stringify(source))
  for (const key of ['occupants', 'bedOccupants', 'morale', 'efficiencyPercent'] as const) {
    expect(new Set(report.segments.map(row => row[key])).size).toBe(count)
  }
  if (count >= 3) expect(report.segments[2]!.morale.a).toBe(-0)
})

it.each([
  { maxChunkBytes: undefined, singleFirst: true, wide: false },
  { maxChunkBytes: undefined, singleFirst: false, wide: false },
  { maxChunkBytes: undefined, singleFirst: false, wide: true },
  { maxChunkBytes: 8192, singleFirst: false, wide: false },
])('keeps transfers within budget and the source intact ($maxChunkBytes, $singleFirst, $wide)', async ({ maxChunkBytes, singleFirst, wide }) => {
  const source = fixture(1030), recorder = new WorkerSegmentRecorder()
  if (wide) {
    // The desktop writer limits row count, not the browser message cost.
    // Force a single native run beyond the default 512 KiB transfer budget.
    for (let row = 0; row < 128; row++) {
      source.segments[row]!.morale = Object.fromEntries(Array.from({ length: 441 }, (_, i) => ['char_' + i, row + i]))
      source.segments[row]!.occupants = Object.fromEntries(Array.from({ length: 15 }, (_, i) => ['room_1_' + i, 'char_' + (row + i)]))
    }
  }
  const buffer = encode(pack(source, singleFirst))
  const report = decodeDesktopSimulationReport(buffer, recorder)
  const receiver = createCalculationResultReceiver({ deferSegments: true })
  let complete: CalculationResultPayload | undefined, packed = 0, longest = 0
  const sender = createCalculationResultSender(message => {
    const transfer: ArrayBuffer[] = []
    if (message.type === 'result-chunk') for (const record of message.records) {
      if (record.kind !== 'segment-run') continue
      if (wide && record.index === 0) expect(record.count).toBeLessThan(128)
      packed += record.count
      longest = Math.max(longest, record.count)
      transfer.push(record.values)
    }
    const reply = receiver.accept(structuredClone(message, { transfer }))
    if (reply.acknowledge !== undefined) queueMicrotask(() => sender.acknowledge(reply.acknowledge!))
    if (reply.complete) complete = reply.complete
  }, { recorder, maxChunkBytes, prepareNext: true })
  await sender.sendResult({
    result: {
      success: true, simulationReport: report, report: null,
      validation: { isValid: true, issues: [], criticalErrors: [], warnings: [], power: { generation: 0, consumption: 0, margin: 0, sufficient: true } },
    },
    timelineData: null,
  })
  expect(packed).toBeGreaterThan(900)
  if (maxChunkBytes) expect(longest).toBeLessThan(128)
  expect(buffer.byteLength).toBeGreaterThan(0)
  const restored = complete!.result.simulationReport!
  // The existing receiver opts into deferred decoding only when the
  // first record is a packed run. A singleton uses the ordinary value path.
  if (!singleFirst) expect(Object.getOwnPropertyDescriptor(restored, 'segments')?.get).toBeTypeOf('function')
  expect(Object.getOwnPropertyDescriptor(report, 'segments')?.get).toBeTypeOf('function')
  expect(restored).toStrictEqual(source)
  expect(report).toStrictEqual(source)
})

it('retains exact chart boundaries and independent reports after a later job', () => {
  const recorder = new WorkerSegmentRecorder(), source = fixture(258)
  for (const [i, row] of source.segments.entries()) {
    row.occupants = i < 40 ? { room_1_1_0: 'a', room_1_1_1: 'b' } : { room_1_1_1: 'b', room_1_1_0: 'a' }
    row.bedOccupants = i < 120 ? {} : { dormitory_1_0: 'c' }
    row.morale = i < 129 ? { a: i === 45 ? 0 : 8, b: i / 10 } : { b: i / 10, a: 5, c: i / 11 }
  }
  const report = decodeDesktopSimulationReport(encode(pack(source)), recorder)
  const points = recorder.timeline(report)!
  expect(points.length).toBeLessThan(32)
  expect(buildTimelineData(report, points)).toStrictEqual(buildTimelineData(source))
  const next = decodeDesktopSimulationReport(encode(pack(fixture(4))), recorder)
  expect(report.segments).toStrictEqual(source.segments)
  report.segments[2]!.occupants.room_1_1_0 = 'different'
  expect(recorder.timeline(next)).toBeDefined()
  expect(next.segments).toStrictEqual(fixture(4).segments)
})

it('rejects invalid framing and padding before accepting any rows', () => {
  const bytes = encode(pack(fixture(4)))
  const length = new DataView(bytes).getUint32(8, true)
  const bad = (buffer: ArrayBuffer) => expect(() => decodeDesktopSimulationReport(buffer, new WorkerSegmentRecorder())).toThrow('桌面仿真报告无效')
  bad(bytes.slice(0, 15))
  bad(bytes.slice(0, -1))
  bad(new Uint8Array([...new Uint8Array(bytes), 0]).buffer)
  for (const at of [0, 12, 16, 16 + length]) {
    const copy = bytes.slice(0)
    new DataView(copy).setUint8(at, 255)
    bad(copy)
  }
  const long = bytes.slice(0)
  new DataView(long).setUint32(8, 0xffffffff, true)
  bad(long)
})

it('rejects bad indices, shapes, slots and values without replacing an existing private report', () => {
  const source = fixture(4), recorder = new WorkerSegmentRecorder()
  const report = decodeDesktopSimulationReport(encode(pack(source)), recorder)
  const mutations: ((m: Message) => void)[] = [
    m => { m.report.segments = [source.segments[0]!] },
    m => { m.report.inputs.options.recordSegments = false },
    m => { m.runs[0]!.work[1] = {} },
    m => { m.runs[1]!.index = 2 },
    m => { m.runs[1]!.count = 0 },
    m => { m.runs[1]!.count = 129 },
    m => { m.runs[1]!.count = 2.5 },
    m => { m.runs[1]!.first.morale.extra = 1 },
    m => { Object.assign(m.runs[1]!.first.efficiencyPercent, { recycle: 'bad' }) },
    m => { Object.assign(m.runs[1]!.first, { extra: true }) },
    m => { m.runs[1]!.beds[3] = {} },
    m => { m.runs[1]!.work[0] = {} },
    m => { Object.assign(m.runs[1]!.work, { '01': {} }) },
    m => { Object.assign(m.runs[1]!.beds, { 1: { dorm: 42 } }) },
    m => { m.numbers[1] = -1 },
    m => { m.numbers[3] = Infinity },
    m => { m.numbers[4] = NaN },
  ]
  for (const mutate of mutations) {
    const message = pack(fixture(4))
    mutate(message)
    expect(() => decodeDesktopSimulationReport(encode(message), recorder)).toThrow('桌面仿真报告无效')
  }
  expect(recorder.timeline(report)).toBeDefined()
  expect(report).toStrictEqual(source)
})
