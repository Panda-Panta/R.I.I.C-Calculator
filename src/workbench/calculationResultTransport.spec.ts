import { expect, it } from 'vitest'
import { serializeReportJson } from './reportExport'
import { CALCULATION_RESULT_CHUNK_BYTES, createCalculationResultReceiver, createCalculationResultSender, type CalculationResultMessage, type CalculationResultPayload } from './calculationResultTransport'

function report(extra: Record<string, unknown> = {}): CalculationResultPayload {
  return {
    result: { success: false, report: null, error: 'fixture only', validation: {
      isValid: true, criticalErrors: [], warnings: [], issues: [],
      power: { generation: 0, consumption: 0, margin: 0, sufficient: true },
      ...extra,
    } },
    timelineData: { totalHours: 744, warmupHours: 72, observedHours: 672, facilityTracks: [], operatorTracks: [], events: [] },
  }
}
const large = () => report({ segments: Array.from({ length: 20 }, (_, index) => ({ index, text: '完整报告中文\u0000😀'.repeat(90) })) })

async function capture(payload: CalculationResultPayload, maxChunkBytes = 4096, prepareNext = false) {
  const messages: CalculationResultMessage[] = []
  const sender = createCalculationResultSender(message => {
    messages.push(structuredClone(message))
    if (message.type === 'result-chunk') queueMicrotask(() => sender.acknowledge(message.sequence))
  }, { maxChunkBytes, prepareNext })
  await sender.sendResult(payload)
  return messages
}

it('keeps the complete message for genuinely small results', async () => {
  const payload = report()
  const messages = await capture(payload, CALCULATION_RESULT_CHUNK_BYTES)
  expect(messages).toEqual([{ type: 'complete', ...payload }])
  expect(createCalculationResultReceiver().accept(messages[0]!)).toEqual({ complete: payload })
})

it('round trips every field through bounded clones without retaining or stringifying a complete JSON document', async () => {
  const payload = large()
  const original = structuredClone(payload)
  const messages = await capture(payload)
  expect(messages[0]?.type).toBe('result-start')
  expect(messages[messages.length - 1]?.type).toBe('result-end')
  expect(messages.filter(message => message.type === 'result-chunk').length).toBeGreaterThan(10)
  const receiver = createCalculationResultReceiver()
  let completed: CalculationResultPayload | undefined
  for (const message of messages) {
    expect(new TextEncoder().encode(JSON.stringify(message)).length).toBeLessThanOrEqual(4096)
    const received = receiver.accept(message)
    if (message.type === 'result-chunk') expect(received).toEqual({ acknowledge: message.sequence })
    else if (message.type !== 'result-end') expect(received.complete).toBeUndefined()
    completed = received.complete ?? completed
  }
  expect(completed).toEqual(original)
  expect(payload).toEqual(original)
})

it('splits an oversized scalar and preserves UTF-16, empty containers, sparse arrays, undefined and exceptional numbers', async () => {
  const sparse = new Array(5)
  sparse[3] = undefined
  const payload = report({ text: '至简😀\u0000\ud800\udc00'.repeat(4000), emptyArray: [], emptyObject: {}, undefined, nan: NaN, positive: Infinity, negative: -Infinity, negativeZero: -0, sparse })
  const receiver = createCalculationResultReceiver()
  let completed: CalculationResultPayload | undefined
  for (const message of await capture(payload, 1024)) completed = receiver.accept(message).complete ?? completed
  expect(completed).toEqual(payload)
  expect(Object.prototype.hasOwnProperty.call(completed!.result.validation, 'undefined')).toBe(true)
  expect(Object.is(Reflect.get(completed!.result.validation, 'negativeZero'), -0)).toBe(true)
  expect(Object.keys(Reflect.get(completed!.result.validation, 'sparse'))).toEqual(['3'])
})

it('preserves dangerous own keys across container boundaries without modifying prototypes', async () => {
  const edge = { ['__proto__']: { polluted: '值'.repeat(10000) }, constructor: { prototype: '保留' }, prototype: {} }
  const payload = report({ edge })
  const receiver = createCalculationResultReceiver()
  let completed: CalculationResultPayload | undefined
  for (const message of await capture(payload)) completed = receiver.accept(message).complete ?? completed
  const restored = Reflect.get(completed!.result.validation, 'edge')
  expect(restored).toEqual(edge)
  expect(Object.prototype.hasOwnProperty.call(restored, '__proto__')).toBe(true)
  expect(Object.getPrototypeOf(restored)).toBe(Object.prototype)
  expect(Reflect.get({}, 'polluted')).toBeUndefined()
})

it('waits for each acknowledgement before posting the next chunk or completion', async () => {
  const messages: CalculationResultMessage[] = []
  const sender = createCalculationResultSender(message => messages.push(message), { maxChunkBytes: 4096 })
  const sent = sender.sendResult(large())
  expect(messages.map(message => message.type)).toEqual(['result-start', 'result-chunk'])
  await Promise.resolve()
  expect(messages).toHaveLength(2)
  let acknowledged = -1
  while (messages[messages.length - 1]?.type !== 'result-end') {
    const last = messages[messages.length - 1]!
    expect(last.type).toBe('result-chunk')
    if (last.type !== 'result-chunk') throw new Error('Expected chunk')
    expect(last.sequence).toBe(++acknowledged)
    sender.acknowledge(last.sequence)
    await Promise.resolve()
    await Promise.resolve()
  }
  await sent
})

it.each(['out-of-order', 'duplicate'] as const)('rejects %s acknowledgements and never emits completion', async kind => {
  const messages: CalculationResultMessage[] = []
  const sender = createCalculationResultSender(message => messages.push(message), { maxChunkBytes: 4096 })
  const sent = sender.sendResult(large())
  const rejected = expect(sent).rejects.toThrow('确认序号不连续')
  if (kind === 'duplicate') sender.acknowledge(0)
  expect(() => sender.acknowledge(kind === 'duplicate' ? 0 : 1)).toThrow('确认序号不连续')
  await rejected
  expect(messages.some(message => message.type === 'result-end')).toBe(false)
})

it('surfaces a clone/send failure without emitting result-end', async () => {
  const messages: CalculationResultMessage[] = []
  const sender = createCalculationResultSender(message => {
    messages.push(message)
    if (message.type === 'result-chunk') throw new DOMException('clone rejected', 'DataCloneError')
  })
  await expect(sender.sendResult(report({ text: '巨大报告'.repeat(200000) }))).rejects.toThrow('clone rejected')
  expect(messages.map(message => message.type)).toEqual(['result-start', 'result-chunk'])
})

it('rejects repeated sends, cycles and unsupported report values explicitly', async () => {
  const sender = createCalculationResultSender(() => {})
  await sender.sendResult(report())
  await expect(sender.sendResult(report())).rejects.toThrow('重复发送')
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  await expect(createCalculationResultSender(() => {}).sendResult(report({ cyclic }))).rejects.toThrow('循环引用')
  await expect(createCalculationResultSender(() => {}).sendResult(report({ date: new Date(0) }))).rejects.toThrow('不支持的数据类型')
})

it('fails explicitly for an individual property name larger than the budget instead of dropping it', async () => {
  const messages: CalculationResultMessage[] = []
  const sender = createCalculationResultSender(message => {
    messages.push(message)
    if (message.type === 'result-chunk') queueMicrotask(() => sender.acknowledge(message.sequence))
  }, { maxChunkBytes: 4096 })
  await expect(sender.sendResult(report({ ['超长未知键'.repeat(2000)]: '保留或明确失败' }))).rejects.toThrow('字段超过分块预算')
  expect(messages.some(message => message.type === 'complete' || message.type === 'result-end')).toBe(false)
})

it.each(['before-start', 'duplicate-start', 'out-of-order', 'duplicate-chunk', 'truncated', 'wrong-record-count', 'unclosed'] as const)('rejects %s streams before publishing a report', async kind => {
  const messages = await capture(large())
  const start = messages[0]!
  const firstChunk = messages[1]!
  const end = messages[messages.length - 1]!
  const receiver = createCalculationResultReceiver()
  if (kind === 'before-start') expect(() => receiver.accept(firstChunk)).toThrow('尚未开始')
  else {
    receiver.accept(start)
    if (kind === 'duplicate-start') expect(() => receiver.accept(start)).toThrow('传输头')
    else if (kind === 'out-of-order') expect(() => receiver.accept({ ...firstChunk, sequence: 1 } as CalculationResultMessage)).toThrow('序号不连续')
    else if (kind === 'duplicate-chunk') {
      receiver.accept(firstChunk)
      expect(() => receiver.accept(firstChunk)).toThrow('序号不连续')
    } else if (kind === 'truncated') expect(() => receiver.accept(end)).toThrow('截断')
    else if (kind === 'wrong-record-count') {
      for (const message of messages.slice(1, -1)) receiver.accept(message)
      expect(() => receiver.accept({ ...end, records: 0 } as CalculationResultMessage)).toThrow('计数不一致')
    } else {
      receiver.accept({ type: 'result-chunk', sequence: 0, records: [{ kind: 'open', key: null, container: 'object', entries: 1 }] })
      expect(() => receiver.accept({ type: 'result-end', chunks: 1, records: 1 })).toThrow('截断')
    }
  }
  expect(() => receiver.accept(end)).toThrow('已结束')
})

it('rejects a container closed before all entries arrive and overlong text parts', () => {
  const receiver = createCalculationResultReceiver()
  receiver.accept({ type: 'result-start', version: 1, maxChunkBytes: 4096 })
  expect(() => receiver.accept({ type: 'result-chunk', sequence: 0, records: [
    { kind: 'open', key: null, container: 'object', entries: 1 }, { kind: 'close' },
  ] })).toThrow('尚未完整')
  const text = createCalculationResultReceiver()
  text.accept({ type: 'result-start', version: 1, maxChunkBytes: 4096 })
  expect(() => text.accept({ type: 'result-chunk', sequence: 0, records: [{ kind: 'string', key: null, length: 1 }, { kind: 'text', value: 'too long' }] })).toThrow('文本分片越界')
})

it.each([
  { length: 2, first: '1', error: '报告字段重复' },
  { length: 1, first: '0', error: '报告数组索引越界' },
])('checks a sequential index after the array already received key $first', ({ length, first, error }) => {
  const receiver = createCalculationResultReceiver()
  receiver.accept({ type: 'result-start', version: 1, maxChunkBytes: 4096 })
  expect(receiver.accept({ type: 'result-chunk', sequence: 0, records: [
    { kind: 'open', key: null, container: 'array', entries: 2, length },
    { kind: 'value', key: first, value: 42 },
  ] })).toEqual({ acknowledge: 0 })
  expect(() => receiver.accept({ type: 'result-chunk', sequence: 1, records: [
    { kind: 'value', key: '1', value: 7 },
  ] })).toThrow(error)
  expect(() => receiver.accept({ type: 'result-end', chunks: 2, records: 3 })).toThrow('已结束')
})

it('keeps the same worker chunk boundaries for dense records, named array keys and split text', async () => {
  const ledger = Array.from({ length: 64 }, (_, i) => ({
    time: i / 7, change: { delta: i - 5, labels: ['赤金', '作战记录'] },
    details: i === 31 ? '很长😀'.repeat(300) : undefined,
  }))
  Object.defineProperty(ledger, '__proto__', { value: '保留', enumerable: true })
  Object.assign(ledger, { '01': '命名字段' })
  const payload = report({ ledger })
  const expected = await capture(payload, 2048)
  const actual = await capture(payload, 2048, true)
  expect(actual).toStrictEqual(expected)
  const receiver = createCalculationResultReceiver()
  let completed: CalculationResultPayload | undefined
  for (const message of actual) completed = receiver.accept(message).complete ?? completed
  expect(completed).toStrictEqual(payload)
  const result = Reflect.get(completed!.result.validation, 'ledger')
  expect(Object.keys(result)).toEqual(Object.keys(ledger))
  expect(Object.getPrototypeOf(result)).toBe(Array.prototype)
  expect(result.__proto__).toBe('保留')
  expect(result['01']).toBe('命名字段')
})

function segmentReport() {
  const payload = report()
  const segments = Array.from({ length: 320 }, (_, i) => ({
    start: i / 3600, end: (i + 1) / 3600,
    occupants: { a: i < 152 ? '砾' : '芬' }, bedOccupants: { b: i < 155 ? '芬' : '砾' },
    morale: { ['__proto__']: 4, ...(i < 202 ? { 砾: i / 7, 芬: 24 } : { 芬: 24, 砾: i / 7 }) },
    efficiencyPercent: { facility: i === 1 ? -0 : i === 2 ? NaN : i === 3 ? Infinity : i / 3 },
  }))
  Object.assign(payload.result, { simulationReport: { segments } })
  return { payload, segments }
}

it('packs only matching snapshots and restores ordered, independent rows within the wire budget', async () => {
  const { payload, segments } = segmentReport()
  Object.assign(segments[87]!, { extra: 'keep me' })
  const receiver = createCalculationResultReceiver()
  let completed: CalculationResultPayload | undefined
  let packed = 0
  for (const message of await capture(payload, 16384)) {
    let bytes = new TextEncoder().encode(JSON.stringify(message)).length
    if (message.type === 'result-chunk') for (const record of message.records) {
      if (record.kind !== 'segment-run') continue
      bytes += record.values.byteLength
      packed += record.count
      expect(record.count).toBeLessThanOrEqual(128)
    }
    expect(bytes).toBeLessThanOrEqual(16384)
    completed = receiver.accept(message).complete ?? completed
  }
  expect(packed).toBeGreaterThan(300)
  expect(completed).toStrictEqual(payload)
  expect(JSON.stringify(completed)).toBe(JSON.stringify(payload))
  const restored = completed!.result.simulationReport!.segments
  for (const key of ['occupants', 'bedOccupants', 'morale', 'efficiencyPercent'] as const) {
    expect(new Set(restored.map(row => row[key])).size).toBe(segments.length)
  }
  expect(Object.is(restored[1]!.efficiencyPercent.facility, -0)).toBe(true)
  expect(restored[1]!.morale['__proto__']).toBe(4)
  restored[0]!.morale['砾'] = 42
  expect(restored[1]!.morale['砾']).toBe(1 / 7)
  expect(segments[0]!.morale['砾']).toBe(0)
})

it('preserves holes and noncanonical segment fields with the ordinary transport', async () => {
  const { payload, segments } = segmentReport()
  delete segments[7]
  Object.assign(segments[8]!.morale, { future: null })
  const receiver = createCalculationResultReceiver()
  let completed: CalculationResultPayload | undefined
  for (const message of await capture(payload)) {
    if (message.type === 'result-chunk') expect(message.records.some(r => r.kind === 'segment-run')).toBe(false)
    completed = receiver.accept(message).complete ?? completed
  }
  expect(completed).toStrictEqual(payload)
})

it('charges the same exact byte limit for a batch of deferred work and bed changes as for immediate decoding', async () => {
  const messages = await capture(segmentReport().payload, 16384)
  const run = messages.flatMap(m => m.type === 'result-chunk' ? m.records : []).find(r => r.kind === 'segment-run')
  if (!run || run.kind !== 'segment-run' || run.count < 12) throw new Error('Expected a long packed run')
  run.work = { 1: { ['__proto__']: '砾', 主岗: '甲😀' }, 10: {} }
  run.beds = { 11: { 床位: '乙', '01': '' } }
  const length = run.count * 2
  const accept = (deferSegments: boolean, maxChunkBytes: number) => {
    const receiver = createCalculationResultReceiver({ deferSegments })
    receiver.accept({ type: 'result-start', version: 1, maxChunkBytes })
    receiver.accept({ type: 'result-chunk', sequence: 0, records: [
      { kind: 'open', key: null, container: 'object', entries: 2 },
      { kind: 'open', key: 'result', container: 'object', entries: 2 },
      { kind: 'open', key: 'simulationReport', container: 'object', entries: 1 },
      { kind: 'open', key: 'segments', container: 'array', entries: length, length },
    ] })
    return receiver.accept({ type: 'result-chunk', sequence: 1, records: [run, { ...run, index: run.count }] })
  }
  // The regular receiver supplies the boundary independently of the fused check.
  let low = 2048, high = 32768
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    try { accept(false, mid); high = mid }
    catch (error) {
      if (!(error instanceof Error) || !error.message.includes('超过预算')) throw error
      low = mid + 1
    }
  }
  expect(accept(false, high)).toEqual({ acknowledge: 1 })
  expect(accept(true, high)).toEqual({ acknowledge: 1 })
  expect(() => accept(true, high - 1)).toThrow('超过预算')
})

it.each(['index', 'count', 'buffer', 'oversized', 'header', 'offset', 'bad-bed',
  'missing-work', 'missing-beds', 'missing-first-slot', 'null-work', 'noncanonical-offset', 'nested-work-value',
] as const)('rejects a corrupted segment %s before acknowledging it', async kind => {
  const receivers = [createCalculationResultReceiver(), createCalculationResultReceiver({ deferSegments: true })]
  for (const message of await capture(segmentReport().payload, 16384)) {
    const run = message.type === 'result-chunk' && message.records.find(r => r.kind === 'segment-run')
    if (!run || run.kind !== 'segment-run') {
      for (const receiver of receivers) receiver.accept(message)
      continue
    }
    if (kind === 'index') run.index++
    if (kind === 'count') run.count = 129
    if (kind === 'buffer') run.values = run.values.slice(1)
    if (kind === 'oversized') run.values = new ArrayBuffer(16384)
    if (kind === 'header') Object.assign(run, { extra: true })
    if (kind === 'offset') run.work[run.count] = {}
    if (kind === 'bad-bed') Object.assign(run.beds, { 1: { slot: 7 } })
    if (kind === 'missing-work') Reflect.deleteProperty(run, 'work')
    if (kind === 'missing-beds') Reflect.deleteProperty(run, 'beds')
    if (kind === 'missing-first-slot') Reflect.deleteProperty(run.first, 'occupants')
    if (kind === 'null-work') Object.assign(run, { work: null })
    if (kind === 'noncanonical-offset') Object.assign(run.work, { '01': { slot: '芬' } })
    if (kind === 'nested-work-value') Object.assign(run.work, { 1: { ['__proto__']: { invalid: true } } })
    for (const receiver of receivers) {
      expect(() => receiver.accept(message)).toThrow(/时间段分块|超过预算/)
      expect(() => receiver.accept(message)).toThrow('已结束')
    }
    return
  }
  throw new Error('Expected a packed segment run')
})

it('prepares worker batches without posting a second one before acknowledgement', async () => {
  const payload = large()
  const expected = await capture(payload)
  const messages: CalculationResultMessage[] = []
  const sender = createCalculationResultSender(message => messages.push(structuredClone(message)), {
    maxChunkBytes: 4096, prepareNext: true,
  })
  const pending = sender.sendResult(payload)
  for (const chunk of expected) {
    if (chunk.type !== 'result-chunk') continue
    await Promise.resolve()
    await Promise.resolve()
    expect(messages).toHaveLength(chunk.sequence + 2)
    expect(messages[messages.length - 1]).toStrictEqual(chunk)
    sender.acknowledge(chunk.sequence)
  }
  await pending
  expect(messages).toStrictEqual(expected)
})

it('keeps worker-owned numeric columns and changed slot maps lossless across batches', async () => {
  const { payload, segments } = segmentReport()
  const values = [1, -0, -0, 0, Number.MIN_VALUE, NaN, NaN, Infinity, -Infinity, 1]
  for (const [i, row] of segments.entries()) {
    const n = values[i % values.length]!
    Object.assign(row, {
      occupants: i < 83 ? { a: '甲', b: '乙' } : { b: '乙', a: '甲' },
      bedOccupants: i < 107 ? { 床: '甲' } : i < 256 ? {} : { 床: '乙' },
      morale: { ['__proto__']: n, 甲: n, 乙: 24 },
      efficiencyPercent: { facility: n },
    })
  }
  // An unrecognised scalar must retain its type on the generic path.
  Object.assign(segments[145]!.morale, { 甲: null })
  const expected = await capture(payload, 8192)
  const actual = await capture(payload, 8192, true)
  expect(actual).toStrictEqual(expected)
  const receiver = createCalculationResultReceiver()
  let completed: CalculationResultPayload | undefined
  for (const message of actual) completed = receiver.accept(message).complete ?? completed
  expect(completed).toStrictEqual(payload)
  const restored = completed!.result.simulationReport!.segments
  expect(Object.keys(restored[83]!.occupants)).toEqual(['b', 'a'])
  expect(Object.is(restored[2]!.morale['__proto__'], -0)).toBe(true)
  expect(Object.is(restored[3]!.morale['__proto__'], 0)).toBe(true)
  expect(restored[145]!.morale['甲']).toBeNull()
  for (const field of ['occupants', 'bedOccupants', 'morale', 'efficiencyPercent'] as const) {
    expect(new Set(restored.map(row => row[field])).size).toBe(segments.length)
  }
})

it('does not publish a prepared batch if its predecessor is rejected', async () => {
  const chunks: number[] = []
  const sender = createCalculationResultSender(message => {
    if (message.type === 'result-chunk') chunks.push(message.sequence)
  }, { maxChunkBytes: 4096, prepareNext: true })
  const pending = sender.sendResult(large())
  expect(chunks).toEqual([0])
  expect(() => sender.acknowledge(2)).toThrow(/确认序号不连续/)
  await expect(pending).rejects.toThrow(/确认序号不连续/)
  expect(chunks).toEqual([0])
})

it('keeps the await boundary for callers using the default sender', async () => {
  const chunks: number[] = []
  const sender = createCalculationResultSender(message => {
    if (message.type === 'result-chunk') chunks.push(message.sequence)
  }, { maxChunkBytes: 4096 })
  const pending = sender.sendResult(large())
  sender.acknowledge(0)
  await Promise.resolve()
  expect(chunks).toEqual([0])
  await Promise.resolve()
  expect(chunks).toEqual([0, 1])
  expect(() => sender.acknowledge(99)).toThrow(/确认序号不连续/)
  await expect(pending).rejects.toThrow(/确认序号不连续/)
})

it.each([false, true])('rejects a final ACK repeated between awaits (prepareNext=%s)', async prepareNext => {
  const payload = report({ text: 'x'.repeat(2000) })
  const chunks = (await capture(payload)).filter(m => m.type === 'result-chunk').length
  const posted: string[] = []
  const sender = createCalculationResultSender(message => {
    posted.push(message.type)
    if (message.type !== 'result-chunk') return
    queueMicrotask(() => {
      sender.acknowledge(message.sequence)
      if (message.sequence === chunks - 1) queueMicrotask(() => {
        expect(() => sender.acknowledge(message.sequence)).toThrow('确认序号不连续')
      })
    })
  }, { maxChunkBytes: 4096, prepareNext })
  await expect(sender.sendResult(payload)).rejects.toThrow('确认序号不连续')
  expect(posted).not.toContain('result-end')
})

it('defers subsequent reads for ordinary callers until after their acknowledgement callback', async () => {
  const payload = large()
  const reads: number[] = []
  let value = 0
  let awaitingAck = false
  Object.defineProperty(payload.timelineData!, 'totalHours', {
    enumerable: true,
    get() {
      expect(awaitingAck).toBe(false)
      reads.push(value)
      return value
    },
  })
  const receiver = createCalculationResultReceiver()
  let completed: CalculationResultPayload | undefined
  const sender = createCalculationResultSender(message => {
    const received = receiver.accept(structuredClone(message))
    if (received.complete) completed = received.complete
    if (message.type !== 'result-chunk') return
    awaitingAck = true
    queueMicrotask(() => {
      sender.acknowledge(message.sequence)
      queueMicrotask(() => { awaitingAck = false; value = 72 })
    })
  }, { maxChunkBytes: 4096 })
  await sender.sendResult(payload)
  expect(completed!.timelineData!.totalHours).toBe(72)
  expect(new Set(reads)).toEqual(new Set([72]))
})

it('waits for the current ACK before reporting a future encoding error', async () => {
  const payload = report({ ...large().result.validation, ['超长未知键'.repeat(2000)]: true })
  const posted: string[] = []
  let checked = 0
  const sender = createCalculationResultSender(message => {
    posted.push(message.type)
    if (message.type === 'result-chunk') {
      const sequence = message.sequence
      setTimeout(() => {
        checked++
        sender.acknowledge(sequence)
      }, 0)
    }
  }, { maxChunkBytes: 4096, prepareNext: true })
  await expect(sender.sendResult(payload)).rejects.toThrow('字段超过分块预算')
  expect(checked).toBeGreaterThan(1)
  expect(posted.filter(t => t === 'result-chunk')).toHaveLength(checked)
  expect(posted).not.toContain('result-end')
})

it('keeps packed rows out of summary exports and restores a mixed report once on full read', async () => {
  const { payload, segments } = segmentReport()
  Object.assign(segments[87]!, { extra: 'ordinary row' })
  Object.assign(payload.result.simulationReport!, { observedHours: 7 })
  const receiver = createCalculationResultReceiver({ deferSegments: true })
  let complete: CalculationResultPayload | undefined
  for (const message of await capture(payload, 16384)) complete = receiver.accept(message).complete
  const report = complete!.result.simulationReport!, original = payload.result.simulationReport!
  expect(serializeReportJson(report, 'summary')).toBe(JSON.stringify({ ...original, segments: [] }, null, 2))
  expect(Object.getOwnPropertyDescriptor(report, 'segments')?.get).toBeTypeOf('function')
  expect(serializeReportJson(report, 'full')).toBe(JSON.stringify(original))
  expect(Object.getOwnPropertyDescriptor(report, 'segments')).toMatchObject({ writable: true, enumerable: true })
  expect(complete).toStrictEqual(payload)
  expect(report.segments).toBe(report.segments)
  expect(new Set(report.segments.map(row => row.morale)).size).toBe(segments.length)
})

it('supports replacement before first read and frozen reports', async () => {
  const { payload } = segmentReport()
  for (const replace of [true, false]) {
    const receiver = createCalculationResultReceiver({ deferSegments: true })
    let complete: CalculationResultPayload | undefined
    for (const message of await capture(payload, 16384)) complete = receiver.accept(message).complete
    const report = complete!.result.simulationReport!
    expect(Object.getOwnPropertyDescriptor(report, 'segments')?.get).toBeTypeOf('function')
    if (replace) {
      const empty: typeof report.segments = []
      report.segments = empty
      expect(report.segments).toBe(empty)
    } else {
      Object.freeze(report)
      expect(report.segments).toStrictEqual(payload.result.simulationReport!.segments)
      expect(report.segments).toBe(report.segments)
    }
  }
})

it('keeps a deferred report independent of changed slots and edits to a later result', async () => {
  async function receive(payload: CalculationResultPayload) {
    const receiver = createCalculationResultReceiver({ deferSegments: true })
    let complete: CalculationResultPayload | undefined
    for (const message of await capture(payload, 16384, true)) complete = receiver.accept(message).complete
    return complete!.result.simulationReport!
  }
  const { payload, segments } = segmentReport()
  const original = structuredClone(segments)
  const earlier = await receive(payload)
  segments[12]!.occupants.a = '保留'
  segments[12]!.bedOccupants.b = '变更'
  const later = await receive(payload)
  expect(later.segments).toStrictEqual(segments)
  later.segments[12]!.occupants.a = '手改'
  later.segments[12]!.bedOccupants.b = '手改'
  expect(Object.getOwnPropertyDescriptor(earlier, 'segments')?.get).toBeTypeOf('function')
  expect(earlier.segments).toStrictEqual(original)
  expect(later.segments[13]).toStrictEqual(original[13])
})

it.each([true, false])('rejects index overlap before ACK, packed block first %s', async packedFirst => {
  const receiver = createCalculationResultReceiver({ deferSegments: true })
  for (const message of await capture(segmentReport().payload, 16384)) {
    if (message.type === 'result-chunk') {
      const index = message.records.findIndex(item => item.kind === 'segment-run')
      const run = message.records[index]
      if (run?.kind === 'segment-run') {
        if (!packedFirst) run.index++
        message.records.splice(index + Number(packedFirst), 0, { kind: 'value', key: '1', value: null })
        expect(() => receiver.accept(message)).toThrow(/报告字段重复|时间段分块/)
        expect(() => receiver.accept(message)).toThrow('已结束')
        return
      }
    }
    receiver.accept(message)
  }
  throw new Error('Expected a packed segment run')
})
