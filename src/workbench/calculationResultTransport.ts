import type { ScheduleSegment } from '../simulator/scheduleSimulation'
import { appendSegmentRun, packSegmentRun, type SegmentRun } from './segmentRun'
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
function dataCost(value: unknown, budget: number, ancestors: object[] = []): number {
  if (value === null || typeof value !== 'object') return scalarCost(value)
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
      ? dataCost(child, budget - cost, ancestors)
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
function changeCost(offset: number, slots: Record<string, string>, budget: number) {
  return 16 + String(offset).length * 6 + dataCost(slots, budget)
}
const runFields = ['kind', 'index', 'count', 'first', 'values', 'work', 'beds']
function recordCost(record: CalculationDataRecord, budget: number) {
  if (record.kind !== 'segment-run') return dataCost(record, budget)
  if (!(record.values instanceof ArrayBuffer) || Object.keys(record).length !== runFields.length || !runFields.every(key => own(record, key))) throw failure('时间段分块结构无效')
  const bytes = record.values.byteLength
  return bytes > budget ? bytes : bytes + dataCost({ ...record, values: null }, budget - bytes)
}

interface EncodingContext {
  budget: number
  segments?: ScheduleSegment[]
  workerOwned: boolean
  ancestors: Set<object>
}

function * recordsFor(value: unknown, key: string | null, context: EncodingContext): Generator<CalculationDataRecord> {
  const { budget, segments, ancestors, workerOwned } = context
  const valueRecord: CalculationDataRecord = { kind: 'value', key, value }
  if (dataCost(valueRecord, budget) <= budget) {
    yield valueRecord
    return
  }
  if (typeof value === 'string') {
    yield { kind: 'string', key, length: value.length }
    // Six bytes per UTF-16 code unit also covers escaped control characters and CJK.
    const units = Math.floor((budget - 256) / 6)
    for (let offset = 0; offset < value.length; offset += units) yield { kind: 'text', value: value.slice(offset, offset + units) }
    yield { kind: 'close' }
    return
  }
  if (value === null || typeof value !== 'object') throw failure('单个报告字段超过分块预算')
  if (ancestors.size >= MAX_DEPTH || ancestors.has(value)) throw failure('报告层级过深或包含循环引用')
  ancestors.add(value)
  const keys = Object.keys(value)
  yield { kind: 'open', key, container: Array.isArray(value) ? 'array' : 'object', entries: keys.length, ...(Array.isArray(value) ? { length: value.length } : {}) }
  // Only the actual dense simulation array uses packed samples. Unknown rows
  // and custom fields fall back to the general lossless format.
  const dense = key === 'segments' && value === segments && Array.isArray(segments) && keys.length === segments.length && keys.every((k, i) => k === String(i))
  for (let i = 0; i < keys.length; i++) {
    const childKey = keys[i]!
    if (dense && i + 1 < segments.length) {
      const available = budget - RUN_HEADER_BYTES - dataCost(segments[i], budget)
      const run = available > 0 ? packSegmentRun(segments, i, available, changeCost, workerOwned) : undefined
      if (run) {
        yield run
        i += run.count - 1
        continue
      }
    }
    yield * recordsFor((value as Record<string, unknown>)[childKey], childKey, context)
  }
  yield { kind: 'close' }
  ancestors.delete(value)
}

/**
 * Only one posted chunk can be awaiting acknowledgement. The worker owns
 * its finished report and may prepare the next batch while the UI decodes.
 * Leave prepareNext off unless the entire input is private plain data with
 * no accessors or mutations. Ordinary callers keep their original read order.
 */
export function createCalculationResultSender(
  send: (message: CalculationResultMessage) => void,
  options: { maxChunkBytes?: number; prepareNext?: boolean } = {},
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
    if (dataCost(complete, maxChunkBytes - ENVELOPE_BYTES) <= maxChunkBytes - ENVELOPE_BYTES) {
      send(complete)
      return
    }
    send({ type: 'result-start', version: 1, maxChunkBytes })
    const overlap = options.prepareNext === true
    // Keep at most one prepared batch and the record that crossed its boundary.
    function* batches(): Generator<CalculationDataRecord[], void> {
      const budget = maxChunkBytes - ENVELOPE_BYTES
      const context = { budget, segments: payload.result.simulationReport?.segments, ancestors: new Set<object>(), workerOwned: overlap }
      let records: CalculationDataRecord[] = []
      let cost = ENVELOPE_BYTES
      for (const record of recordsFor(payload, null, context)) {
        const size = recordCost(record, budget)
        if (size > budget) throw failure('单个报告字段超过分块预算')
        if (cost + size > maxChunkBytes) {
          yield records
          records = []
          cost = ENVELOPE_BYTES
        }
        records.push(record)
        cost += size
      }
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

type ContainerFrame = { kind: 'container'; key: string | null; value: Record<string, unknown> | unknown[]; expected: number; received: number }
type TextFrame = { kind: 'text'; key: string | null; expected: number; received: number; parts: string[] }

/** Assemble into the final data tree, retaining no second report or complete JSON string. */
export function createCalculationResultReceiver() {
  let state: 'idle' | 'receiving' | 'complete' | 'failed' = 'idle'
  let maxChunkBytes = CALCULATION_RESULT_CHUNK_BYTES
  let chunks = 0
  let recordCount = 0
  let root: unknown
  let hasRoot = false
  const stack: (ContainerFrame | TextFrame)[] = []
  function assign(key: string | null, value: unknown): void {
    const parent = stack[stack.length - 1]
    if (!parent) {
      if (hasRoot || key !== null) throw failure('报告根节点重复或缺失')
      root = value
      hasRoot = true
      return
    }
    if (parent.kind !== 'container' || typeof key !== 'string' || parent.received >= parent.expected || own(parent.value, key)) throw failure('报告字段重复或层级错误')
    if (Array.isArray(parent.value) && /^(0|[1-9]\d*)$/.test(key) && Number(key) >= parent.value.length) throw failure('报告数组索引越界')
    // defineProperty preserves __proto__/constructor keys without invoking setters.
    Object.defineProperty(parent.value, key, { value, enumerable: true, writable: true, configurable: true })
    parent.received++
  }
  function consume(record: CalculationDataRecord): void {
    if (record.kind === 'value') assign(record.key, record.value)
    else if (record.kind === 'segment-run') {
      const frame = stack[stack.length - 1]
      if (frame?.kind !== 'container' || frame.key !== 'segments' || !Array.isArray(frame.value) || frame.expected !== frame.value.length) throw failure('时间段分块层级无效')
      appendSegmentRun(frame.value, frame.received, record)
      frame.received += record.count
    } else if (record.kind === 'open') {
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
          cost += recordCost(record, maxChunkBytes - cost)
          if (cost > maxChunkBytes) throw failure('报告分块超过预算')
          consume(record)
        }
        recordCount += message.records.length
        return { acknowledge: chunks++ }
      }
      if (message.type !== 'result-end' || message.chunks !== chunks || message.records !== recordCount || !hasRoot || stack.length) throw failure('报告被截断或完成计数不一致')
      const complete = payload(root)
      root = undefined
      state = 'complete'
      return { complete }
    } catch (error) {
      state = 'failed'
      root = undefined
      stack.length = 0
      throw error
    }
  }
  return { accept }
}
