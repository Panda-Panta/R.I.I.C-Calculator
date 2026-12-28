import type { ScheduleSegment } from '../simulator/scheduleSimulation'
import type { WorkerSegmentRecorder } from './workerSegmentRecorder'
import { appendSegmentRun, packSegmentRun, validateSegmentRun, type SegmentRun } from './segmentRun'
import type { CalculationBridgeResult } from './calculationBridge'
import type { TimelineDataset } from './timeline/timelineModel'

export interface CalculationResultPayload {
  result: CalculationBridgeResult
  timelineData: TimelineDataset | null
}

type CalculationDataRecord =
  | SegmentRun
  | { kind: 'value'; key: string | null; value: unknown }
  | { kind: 'open'; key: string | null; container: 'array' | 'object'; entries: number; length?: number }
  | { kind: 'string'; key: string | null; length: number }
  | { kind: 'text'; value: string }
  | { kind: 'close' }

export type CalculationResultMessage =
  | ({ type: 'complete' } & CalculationResultPayload)
  | { type: 'result-start'; version: 1; maxChunkBytes: number }
  | { type: 'result-chunk'; sequence: number; records: CalculationDataRecord[] }
  | { type: 'result-end'; chunks: number; records: number }

export interface CalculationResultAcknowledgement { type: 'result-ack'; sequence: number }

/** Conservative structural cost, not a measurement of browser structured-clone memory. */
export const CALCULATION_RESULT_CHUNK_BYTES = 512 * 1024
const ENVELOPE_BYTES = 256
const MIN_CHUNK_BYTES = 1024
const MAX_DEPTH = 128
const failure = (detail: string) => new Error(`产出计算报告传输失败：${detail}`)
const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key)

function scalarCost(value: unknown): number {
  if (typeof value === 'string') return 16 + value.length * 6
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') return 16
  if (typeof value === 'bigint') return 16 + String(value).length * 2
  throw failure('报告包含不能传输的值')
}

/** Stop at the first over-budget subtree. Only containers need ancestor checks. */
function dataCost(value: unknown, budget: number, ancestors: object[] = [], deferred?: object): number {
  if (value === null || typeof value !== 'object') return scalarCost(value)
  if (value === deferred) return budget + 1
  if (ancestors.length > MAX_DEPTH || ancestors.includes(value)) throw failure('报告层级过深或包含循环引用')
  const prototype = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) throw failure('报告包含不支持的数据类型')
  ancestors.push(value)
  let cost = 32
  for (const key of Object.keys(value)) {
    cost += 16 + key.length * 6
    if (cost > budget) break
    const child = (value as Record<string, unknown>)[key]
    cost += child !== null && typeof child === 'object'
      ? dataCost(child, budget - cost, ancestors, deferred)
      : scalarCost(child)
    if (cost > budget) break
  }
  ancestors.pop()
  return cost
}

// The run header contains only fixed fields, one ordinary snapshot and a
// bounded block of doubles. Arbitrary binary values still use dataCost's rejection.
// Reserve the envelope of a run including its two empty slot maps.
const RUN_HEADER_BYTES = dataCost({ kind: 'segment-run', index: 0, count: 0, values: null, work: {}, beds: {}, first: null }, Infinity)
// Both encoders account for the same header, first row and slot changes.
// The default is the worker's normal per-message budget.
export function segmentRunSpace(first: ScheduleSegment, budget = CALCULATION_RESULT_CHUNK_BYTES - ENVELOPE_BYTES) {
  return budget - RUN_HEADER_BYTES - dataCost(first, budget)
}
export function slotChangeCost(offset: number, slots: Record<string, string>, budget: number) {
  return 16 + String(offset).length * 6 + dataCost(slots, budget)
}
const runFields = ['kind', 'index', 'count', 'first', 'values', 'work', 'beds']
function recordCost(record: CalculationDataRecord, budget: number, chargeChangesSeparately = false) {
  if (record.kind !== 'segment-run') return dataCost(record, budget)
  if (!(record.values instanceof ArrayBuffer) || Object.keys(record).length !== runFields.length || !runFields.every(key => own(record, key))) throw failure('时间段分块结构无效')
  const bytes = record.values.byteLength
  if (bytes > budget) return bytes
  const header = { ...record, values: null }
  if (chargeChangesSeparately) header.work = header.beds = {}
  return bytes + dataCost(header, budget - bytes)
}

interface EncodingContext {
  budget: number
  segments?: ScheduleSegment[]
  packed?: ReturnType<WorkerSegmentRecorder['forTransfer']>
  workerOwned: boolean
  ancestors: Set<object>
  append: (record: CalculationDataRecord, size?: number) => Generator<CalculationDataRecord[], void>
}

function packAt(rows: ScheduleSegment[], index: number, { budget, workerOwned }: EncodingContext) {
  if (index + 1 >= rows.length) return
  const available = segmentRunSpace(rows[index]!, budget)
  if (available > 0) return packSegmentRun(rows, index, available, slotChangeCost, workerOwned)
}

function * batchesFor(value: unknown, key: string | null, context: EncodingContext): Generator<CalculationDataRecord[], void> {
  const { budget, segments, ancestors, workerOwned, append } = context
  const valueRecord: CalculationDataRecord = { kind: 'value', key, value }
  const size = dataCost(valueRecord, budget, [], context.packed?.report)
  if (size <= budget) {
    // The private report cannot change between sizing and appending a subtree.
    // Ordinary callers may have accessors, so retain the second read for them.
    yield * append(valueRecord, workerOwned ? size : undefined)
    return
  }
  if (typeof value === 'string') {
    yield * append({ kind: 'string', key, length: value.length })
    // Six bytes per UTF-16 code unit also covers escaped control characters and CJK.
    const units = Math.floor((budget - 256) / 6)
    for (let offset = 0; offset < value.length; offset += units) yield * append({ kind: 'text', value: value.slice(offset, offset + units) })
    yield * append({ kind: 'close' })
    return
  }
  if (value === null || typeof value !== 'object') throw failure('单个报告字段超过分块预算')
  if (ancestors.size >= MAX_DEPTH || ancestors.has(value)) throw failure('报告层级过深或包含循环引用')
  ancestors.add(value)
  const keys = Object.keys(value)
  yield * append({ kind: 'open', key, container: Array.isArray(value) ? 'array' : 'object', entries: keys.length, ...(Array.isArray(value) ? { length: value.length } : {}) })
  // Only the actual dense simulation array uses packed samples. Unknown rows
  // and custom fields fall back to the general lossless format.
  const dense = key === 'segments' && value === segments && Array.isArray(segments) && keys.length === segments.length && keys.every((k, i) => k === String(i))
  for (let i = 0; i < keys.length; i++) {
    const childKey = keys[i]!
    if (context.packed && value === context.packed.report && childKey === 'segments') {
      const { length, records } = context.packed
      yield * append({ kind: 'open', key: childKey, container: 'array', entries: length, length })
      for (const item of records) {
        if (item.kind === 'value') {
          yield * batchesFor(item.value, item.key, context)
          continue
        }
        const size = recordCost(item, budget)
        if (size <= budget) yield * append(item, size)
        else {
          // A caller can choose a smaller limit than the worker. Repack just
          // this block and keep the original indices in the full report.
          const restored = new Array<ScheduleSegment>(item.count)
          appendSegmentRun(restored, 0, { ...item, index: 0 })
          for (let j = 0; j < item.count; j++) {
            const run = packAt(restored, j, context)
            if (run) {
              run.index += item.index
              yield * append(run)
              j += run.count - 1
            } else yield * batchesFor(restored[j], String(item.index + j), context)
          }
        }
      }
      yield * append({ kind: 'close' })
      continue
    }
    if (dense) {
      const run = packAt(segments, i, context)
      if (run) {
        yield * append(run)
        i += run.count - 1
        continue
      }
    }
    yield * batchesFor((value as Record<string, unknown>)[childKey], childKey, context)
  }
  yield * append({ kind: 'close' })
  ancestors.delete(value)
}

/**
 * Only one posted chunk can be awaiting acknowledgement. The worker owns
 * its finished report and may prepare the next batch while the UI decodes.
 * Leave prepareNext off unless the entire input is private and immutable.
 * Only the worker's own recorder may supply deferred snapshots. Ordinary
 * callers keep their original read order, including any accessors.
 */
export function createCalculationResultSender(
  send: (message: CalculationResultMessage) => void,
  options: { maxChunkBytes?: number; prepareNext?: boolean; recorder?: WorkerSegmentRecorder } = {},
) {
  const maxChunkBytes = options.maxChunkBytes ?? CALCULATION_RESULT_CHUNK_BYTES
  if (!Number.isSafeInteger(maxChunkBytes) || maxChunkBytes < MIN_CHUNK_BYTES || maxChunkBytes > CALCULATION_RESULT_CHUNK_BYTES) throw failure('分块预算无效')
  let used = false
  let failed: Error | undefined
  let pending: { sequence: number; resolve: () => void; reject: (error: Error) => void } | undefined

  function acknowledge(sequence: number): void {
    if (!pending || pending.sequence !== sequence) {
      failed = failure('报告确认序号不连续')
      pending?.reject(failed)
      pending = undefined
      throw failed
    }
    const accepted = pending
    pending = undefined
    accepted.resolve()
  }

  async function sendResult(payload: CalculationResultPayload): Promise<void> {
    if (used) throw failure('同一后台任务重复发送报告')
    used = true
    const complete: CalculationResultMessage = { type: 'complete', ...payload }
    const overlap = options.prepareNext === true
    const packed = overlap ? options.recorder?.forTransfer(payload.result.simulationReport, maxChunkBytes - ENVELOPE_BYTES) : undefined
    if (!packed && dataCost(complete, maxChunkBytes - ENVELOPE_BYTES) <= maxChunkBytes - ENVELOPE_BYTES) {
      send(complete)
      return
    }
    send({ type: 'result-start', version: 1, maxChunkBytes })
    // Keep at most one prepared batch and the record that crossed its boundary.
    function* batches(): Generator<CalculationDataRecord[], void> {
      const budget = maxChunkBytes - ENVELOPE_BYTES
      let records: CalculationDataRecord[] = []
      let cost = ENVELOPE_BYTES
      function* append(record: CalculationDataRecord, size = recordCost(record, budget)) {
        if (size > budget) throw failure('单个报告字段超过分块预算')
        if (cost + size > maxChunkBytes) {
          yield records
          records = []
          cost = ENVELOPE_BYTES
        }
        records.push(record)
        cost += size
      }
      yield * batchesFor(payload, null, {
        budget, segments: packed ? undefined : payload.result.simulationReport?.segments,
        ancestors: new Set<object>(), workerOwned: overlap, packed, append,
      })
      if (records.length) yield records
    }
    const stream = batches()
    let chunks = 0
    let recordCount = 0
    let next = stream.next()
    const flush = async (records: CalculationDataRecord[]) => {
      if (failed) throw failed
      const acknowledgement = new Promise<void>((resolve, reject) => {
        pending = { sequence: chunks, resolve, reject }
      })
      try { send({ type: 'result-chunk', sequence: chunks, records }) }
      catch (error) { pending = undefined; throw error }
      if (overlap && !failed) {
        try { next = stream.next() }
        catch (error) {
          await acknowledgement
          if (failed) throw failed
          throw error
        }
      }
      await acknowledgement
      if (failed) throw failed
      chunks++
      recordCount += records.length
    }
    while (!next.done) {
      await flush(next.value)
      // A duplicate ACK may arrive between flush resolving and this continuation.
      if (failed) throw failed
      if (!overlap) next = stream.next()
    }
    send({ type: 'result-end', chunks, records: recordCount })
  }
  return { acknowledge, sendResult }
}

type ContainerFrame = { kind: 'container'; key: string | null; value: Record<string, unknown> | unknown[]; expected: number; received: number; runs?: SegmentRun[] }
type TextFrame = { kind: 'text'; key: string | null; expected: number; received: number; parts: string[] }

function expandRows(rows: unknown[], runs: SegmentRun[]) {
  for (const run of runs) appendSegmentRun(rows, run.index, run)
  runs.length = 0
}

// Keep only the received blocks and the array. No worker or receiver state is
// needed if the user exports a previous report after another calculation.
function deferRows(report: object, rows: unknown[], runs: SegmentRun[]) {
  function publish(value: unknown) {
    Object.defineProperty(report, 'segments', { value, enumerable: true, writable: true, configurable: true })
  }
  Object.defineProperty(report, 'segments', {
    enumerable: true, configurable: true,
    get() {
      expandRows(rows, runs)
      if (Object.getOwnPropertyDescriptor(report, 'segments')?.configurable) publish(rows)
      return rows
    },
    set: publish,
  })
}

/** Only opt in for privately owned, structured-cloned worker messages. */
export function createCalculationResultReceiver({ deferSegments = false } = {}) {
  let state: 'idle' | 'receiving' | 'complete' | 'failed' = 'idle'
  let maxChunkBytes = CALCULATION_RESULT_CHUNK_BYTES
  let chunks = 0
  let recordCount = 0
  let root: unknown
  let hasRoot = false
  let deferred: { report: object; rows: unknown[]; runs: SegmentRun[] } | undefined
  const stack: (ContainerFrame | TextFrame)[] = []
  function assign(key: string | null, value: unknown): void {
    const parent = stack[stack.length - 1]
    if (!parent) {
      if (hasRoot || key !== null) throw failure('报告根节点重复或缺失')
      root = value
      hasRoot = true
      return
    }
    if (parent.kind !== 'container' || typeof key !== 'string' || parent.received >= parent.expected) throw failure('报告字段重复或层级错误')
    // Dense, in-order ledger and event arrays dominate the non-packed records.
    // Missing indices cannot invoke an inherited setter. All other keys still
    // use the generic checks, including sparse and previously assigned indices.
    if (Array.isArray(parent.value) && parent.received < parent.value.length && key === String(parent.received) && !(key in parent.value)) {
      parent.value[parent.received++] = value
      return
    }
    // An out-of-order key can overlap a packed range. Restore the pending
    // indices before the ordinary own-property check, including for 'open'.
    if (parent.runs && Array.isArray(parent.value)) {
      expandRows(parent.value, parent.runs)
      delete parent.runs
    }
    if (own(parent.value, key)) throw failure('报告字段重复或层级错误')
    if (Array.isArray(parent.value) && /^(0|[1-9]\d*)$/.test(key) && Number(key) >= parent.value.length) throw failure('报告数组索引越界')
    // defineProperty preserves __proto__/constructor keys without invoking setters.
    Object.defineProperty(parent.value, key, { value, enumerable: true, writable: true, configurable: true })
    parent.received++
  }
  function consumeRun(record: SegmentRun, budget: number): number {
    const frame = stack[stack.length - 1]
    const defer = frame?.kind === 'container' && (!!frame.runs || (deferSegments && frame.received === 0 && stack.length === 4
      && stack[1]?.key === 'result' && stack[2]?.key === 'simulationReport'))
    let bytes = recordCost(record, budget, defer)
    if (bytes > budget) throw failure('报告分块超过预算')
    if (frame?.kind !== 'container' || frame.key !== 'segments' || !Array.isArray(frame.value) || frame.expected !== frame.value.length) throw failure('时间段分块层级无效')
    if (defer) {
      // The header already includes the two empty change maps. As in dataCost,
      // each offset adds its key, one object, then a string pair per slot.
      validateSegmentRun(frame.value.length, frame.received, record, (offset, entries, units) => {
        bytes += 16 + offset.length * 6 + 32 + entries * 32 + units * 6
        if (bytes > budget) throw failure('报告分块超过预算')
      })
      frame.runs ??= []
      frame.runs.push(record)
    } else {
      appendSegmentRun(frame.value, frame.received, record)
    }
    frame.received += record.count
    return bytes
  }
  function consume(record: Exclude<CalculationDataRecord, SegmentRun>): void {
    if (record.kind === 'value') assign(record.key, record.value)
    else if (record.kind === 'open') {
      if (stack.length >= MAX_DEPTH || !Number.isSafeInteger(record.entries) || record.entries < 0) throw failure('报告容器计数无效')
      if (record.container !== 'array' && record.container !== 'object') throw failure('报告容器类型无效')
      if (record.container === 'array' && (!Number.isSafeInteger(record.length) || record.length! < 0 || record.length! > 0xffffffff)) throw failure('报告数组长度无效')
      const value: Record<string, unknown> | unknown[] = record.container === 'array' ? new Array(record.length) : {}
      assign(record.key, value)
      stack.push({ kind: 'container', key: record.key, value, expected: record.entries, received: 0 })
    } else if (record.kind === 'string') {
      if (stack[stack.length - 1]?.kind === 'text' || stack.length >= MAX_DEPTH || !Number.isSafeInteger(record.length) || record.length < 0) throw failure('报告文本长度或层级无效')
      stack.push({ kind: 'text', key: record.key, expected: record.length, received: 0, parts: [] })
    } else if (record.kind === 'text') {
      const frame = stack[stack.length - 1]
      if (!frame || frame.kind !== 'text' || typeof record.value !== 'string' || frame.received + record.value.length > frame.expected) throw failure('报告文本分片越界')
      frame.parts.push(record.value)
      frame.received += record.value.length
    } else if (record.kind === 'close') {
      const frame = stack.pop()
      if (!frame || frame.received !== frame.expected) throw failure('报告容器或文本尚未完整')
      if (frame.kind === 'text') assign(frame.key, frame.parts.join(''))
      else if (frame.runs && Array.isArray(frame.value)) {
        const parent = stack[stack.length - 1]
        if (parent?.kind !== 'container') throw failure('时间段分块层级无效')
        deferred = { report: parent.value, rows: frame.value, runs: frame.runs }
      }
    } else throw failure('报告记录类型无效')
  }
  function payload(value: unknown): CalculationResultPayload {
    if (!value || typeof value !== 'object' || !own(value, 'result') || !own(value, 'timelineData')) throw failure('报告结果缺失')
    const candidate = value as CalculationResultPayload
    if (!candidate.result || typeof candidate.result.success !== 'boolean') throw failure('报告结果无效')
    return candidate
  }
  function accept(message: CalculationResultMessage): { acknowledge?: number; complete?: CalculationResultPayload } {
    try {
      if (state === 'failed' || state === 'complete') throw failure('报告已结束')
      if (message.type === 'complete') {
        if (state !== 'idle') throw failure('分块报告被重复完成消息打断')
        // Existing small-result clients remain compatible; no large fast path is emitted.
        const complete = payload({ result: message.result, timelineData: message.timelineData ?? null })
        state = 'complete'
        return { complete }
      }
      if (message.type === 'result-start') {
        if (state !== 'idle' || message.version !== 1 || !Number.isSafeInteger(message.maxChunkBytes) || message.maxChunkBytes < MIN_CHUNK_BYTES || message.maxChunkBytes > CALCULATION_RESULT_CHUNK_BYTES) throw failure('报告传输头无效或重复')
        state = 'receiving'
        maxChunkBytes = message.maxChunkBytes
        return {}
      }
      if (state !== 'receiving') throw failure('尚未开始接收报告')
      if (message.type === 'result-chunk') {
        if (message.sequence !== chunks || !Array.isArray(message.records) || !message.records.length) throw failure('报告分块序号不连续或分块为空')
        let cost = ENVELOPE_BYTES
        for (const record of message.records) {
          if (record.kind === 'segment-run') {
            cost += consumeRun(record, maxChunkBytes - cost)
            continue
          }
          cost += recordCost(record, maxChunkBytes - cost)
          if (cost > maxChunkBytes) throw failure('报告分块超过预算')
          consume(record)
        }
        recordCount += message.records.length
        return { acknowledge: chunks++ }
      }
      if (message.type !== 'result-end' || message.chunks !== chunks || message.records !== recordCount || !hasRoot || stack.length) throw failure('报告被截断或完成计数不一致')
      const complete = payload(root)
      if (deferred) {
        deferRows(deferred.report, deferred.rows, deferred.runs)
        deferred = undefined
      }
      root = undefined
      state = 'complete'
      return { complete }
    } catch (error) {
      state = 'failed'
      root = undefined
      deferred = undefined
      stack.length = 0
      throw error
    }
  }
  return { accept }
}
