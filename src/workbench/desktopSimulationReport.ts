import type { SegmentTimelineIndex } from '../simulator/segmentTimelineIndex'
import type { ScheduleSegment, ScheduleSimulationReport } from '../simulator/scheduleSimulation'
import { layout, maxRows, type SegmentRun } from './segmentRun'
import type { RecordedRun, WorkerSegmentRecorder } from './workerSegmentRecorder'

const magic = 'RIICIPC1'
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1
const failed = (detail: string) => new Error('桌面仿真报告无效：' + detail)

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function validReport(value: unknown): value is ScheduleSimulationReport {
  if (!object(value) || value.schemaVersion !== 1 || value.engine !== 'mower-morale-v1' ||
      typeof value.success !== 'boolean' || !nonnegative(value.elapsedHours) || !nonnegative(value.observedHours) ||
      !object(value.inputs) || !object(value.inputs.schedule) || !object(value.inputs.options) ||
      !object(value.assumptions) || !nonnegative(value.assumptions.warmupHours) || !nonnegative(value.assumptions.sampleHours) ||
      !Array.isArray(value.segments) || value.segments.length !== 0 ||
      !Array.isArray(value.operators) || !Array.isArray(value.rooms) ||
      !Array.isArray(value.events) || !Array.isArray(value.diagnostics)) return false
  const p = value.production
  return p === undefined || (object(p) && typeof p.success === 'boolean' && object(p.assumptions) &&
    object(p.sample) && Array.isArray(p.events) && Array.isArray(p.manufacturing) && Array.isArray(p.trading))
}

// Change keys are canonical decimal offsets within this run. Each slot map
// replaces the previous map, including removals and key reordering.
function validChanges(value: unknown, count: number): value is SegmentRun['work'] {
  if (!object(value)) return false
  for (const key of Object.keys(value)) {
    const at = Number(key), slots = value[key]
    if (!Number.isInteger(at) || at < 1 || at >= count || String(at) !== key ||
        !object(slots) || !Object.values(slots).every(id => typeof id === 'string')) return false
  }
  return true
}

function decodeRun(value: unknown, index: number, view: DataView, offset: number): RecordedRun {
  if (!object(value) || Object.keys(value).length !== 5 || value.index !== index ||
      typeof value.count !== 'number' || !Number.isInteger(value.count) || value.count < 1 || value.count > maxRows) {
    throw failed('时间段分块序号或行数错误')
  }
  const { count, work, beds } = value
  if (!validChanges(work, count) || !validChanges(beds, count)) throw failed('工位或床位变更无效')
  const first = value.first as ScheduleSegment
  const keys = layout(first)
  if (!keys || !nonnegative(first.start) || !Number.isFinite(first.end) || first.end < first.start ||
      !Object.values(first.morale).every(Number.isFinite) || !Object.values(first.efficiencyPercent).every(Number.isFinite)) {
    throw failed('时间段首行或列定义错误')
  }
  const size = (count - 1) * keys.width
  if (size > (view.byteLength - offset) / 8) throw failed('时间段数据不完整')
  const numbers = littleEndian ? new Float64Array(view.buffer, offset, size) : new Float64Array(size)
  const changes: number[] = []
  for (let at = 0; at < size; at++) {
    if (!littleEndian) numbers[at] = view.getFloat64(offset + at * 8, true)
    if (!Number.isFinite(numbers[at])) throw failed('时间段含非有限数值')
  }
  for (let row = 1, at = 0; row < count; row++, at += keys.width) {
    if (numbers[at]! < 0 || numbers[at + 1]! < numbers[at]!) throw failed('时间段起止值错误')
    if (work[row] || beds[row]) changes.push(row)
  }
  return { index, count, first, work, beds, keys, numbers, changes }
}

// timelineModel starts intervals from the first sample's location, status
// and efficiency, then extends only their end time and end morale. Inside a
// run both numeric schemas are fixed. Never skip a changed slot, a crossing
// of zero morale, an invalid-duration row or the warmup boundary.
function timelineEndpoints(runs: RecordedRun[], warmup: number) {
  const endpoints: number[] = []
  for (const { index, count, first, work, beds, numbers, keys } of runs) {
    endpoints.push(index)
    let previousValid = first.start >= warmup && first.end > first.start
    let continuing = false
    for (let row = 1, at = 0; row < count; row++, at += keys.width) {
      const start = numbers[at]!
      const valid = start >= warmup && numbers[at + 1]! > start
      let same = valid && previousValid && !work[row] && !beds[row]
      for (let j = 0; same && j < keys.morale.length; j++) {
        const column = at + 2 + j
        const previous = row === 1 ? first.morale[keys.morale[j]!]! : numbers[column - keys.width]!
        same = (previous <= 0) === (numbers[column]! <= 0)
      }
      if (same && continuing) endpoints[endpoints.length - 1] = index + row
      else endpoints.push(index + row)
      continuing = same
      previousValid = valid
    }
  }
  return endpoints
}

/** The worker owns this buffer through transport. Never transfer its backing
 * storage: the existing sender transfers only independent run copies. */
export function decodeDesktopSimulationReport(buffer: ArrayBuffer, recorder: WorkerSegmentRecorder, timeline?: SegmentTimelineIndex): ScheduleSimulationReport {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength < 16) throw failed('缺少协议头')
  const view = new DataView(buffer)
  for (let i = 0; i < magic.length; i++) {
    if (view.getUint8(i) !== magic.charCodeAt(i)) throw failed('不支持的协议版本')
  }
  const length = view.getUint32(8, true)
  let offset = Math.ceil((16 + length) / 8) * 8
  if (offset > buffer.byteLength || view.getUint32(12, true) !== 0) throw failed('元数据长度或保留字段错误')
  for (let i = 16 + length; i < offset; i++) if (view.getUint8(i) !== 0) throw failed('填充字节错误')
  let data: unknown
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(buffer, 16, length)))
  } catch {
    throw failed('元数据不是有效的 UTF-8 JSON')
  }
  if (!object(data) || Object.keys(data).length !== 2 || !validReport(data.report) || !Array.isArray(data.runs)) throw failed('报告结构错误')
  const { report, runs } = data
  let next = 0
  const blocks: RecordedRun[] = []
  for (const item of runs) {
    const run = decodeRun(item, next, view, offset)
    blocks.push(run)
    offset += run.numbers.byteLength
    next += run.count
  }
  if (offset !== buffer.byteLength) throw failed('时间段数据长度不符')
  if ((report.inputs.options.recordSegments === false && next > 0) ||
      (report.inputs.options.recordSegments && report.observedHours > 0 && !next)) throw failed('时间段与仿真参数不符')
  // Commit only after every block and byte has been checked.
  const endpoints = timelineEndpoints(blocks, report.assumptions.warmupHours)
  recorder.adoptRuns(report, blocks, endpoints)
  // Direct callers retain a public row index. Workers use packed blocks and
  // must never materialize the entire array just to render a chart.
  if (timeline && !timeline.recorder) timeline.adopt(report.segments, endpoints)
  return report
}
