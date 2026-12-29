import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ScheduleSimulationProgress } from '../simulator/scheduleSimulation'
import type { CalculationWorkerMessage } from './calculationWorker'
import { createCalculationResultReceiver } from './calculationResultTransport'

const { bridge, timeline, desktop, ensure } = vi.hoisted(() => ({
  bridge: vi.fn(), timeline: vi.fn(), desktop: vi.fn(), ensure: vi.fn(),
}))
vi.mock('./simulationCalculation', () => ({ runSimulationCalculation: bridge, runDesktopCalculation: desktop }))
vi.mock('./rustSimulation', () => ({ ensureRustSimulation: ensure }))
vi.mock('./timeline/timelineModel', () => ({ buildTimelineData: timeline }))
const worker = { onmessage: null as ((event: MessageEvent) => void | Promise<void>) | null, postMessage: vi.fn() }
beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  vi.stubGlobal('self', worker)
  await import('./calculationWorker')
})
afterEach(() => vi.unstubAllGlobals())

it('forwards activity unchanged with phase progress and completes normally', async () => {
  const activity = { status: 'slow' as const, message: '观察', capturedHours: 73, windowSeconds: 15, advancedHours: .01, iterations: 5, operators: [], recentEvents: [] }
  bridge.mockImplementation((_workspace: unknown, _options: unknown, progress: (value: ScheduleSimulationProgress) => void) => {
    progress({ phase: 'sampling', elapsedHours: 73, warmupHours: 72, totalHours: 240, activity })
    return { success: true }
  })
  await worker.onmessage!({ data: { workspace: {}, options: {} } } as MessageEvent)
  const messages = worker.postMessage.mock.calls.map(([message]) => message as CalculationWorkerMessage)
  expect(messages[1]).toEqual({ type: 'progress', progress: { label: '正在采样 1.0 / 168.0 小时', fraction: 73 / 240, activity } })
  expect(messages[messages.length - 1]).toEqual({ type: 'complete', result: { success: true }, timelineData: null })
})

it('reports an error after observed progress without pretending calculation completed', async () => {
  bridge.mockImplementation((_workspace: unknown, _options: unknown, progress: (value: ScheduleSimulationProgress) => void) => {
    progress({ phase: 'warmup', elapsedHours: 1, warmupHours: 72, totalHours: 240 })
    throw new Error('simulation failed')
  })
  await worker.onmessage!({ data: { workspace: {}, options: {} } } as MessageEvent)
  expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'error', error: 'simulation failed' })
  expect(worker.postMessage.mock.calls.some(([message]) => message.type === 'complete')).toBe(false)
})

it('returns a complete large report through bounded messages when one large clone is rejected', async () => {
  const result = { success: true, simulationReport: { segments: Array.from({ length: 96 }, (_, index) => ({ index, detail: '报告片段'.repeat(4096) })) } }
  bridge.mockReturnValue(result)
  const timelineData = { events: Array.from({ length: 48 }, (_, index) => ({ index, description: '时间线'.repeat(4096) })) }
  timeline.mockReturnValue(timelineData)
  const accepted: CalculationWorkerMessage[] = []
  worker.postMessage.mockImplementation((message: { type: string; sequence?: number }) => {
    if (new TextEncoder().encode(JSON.stringify(message)).length > 512 * 1024) throw new DOMException('Data cannot be cloned, out of memory.', 'DataCloneError')
    accepted.push(structuredClone(message) as CalculationWorkerMessage)
    if (message.type === 'result-chunk') queueMicrotask(() => worker.onmessage!({ data: { type: 'result-ack', sequence: message.sequence } } as MessageEvent))
  })
  await worker.onmessage!({ data: { workspace: {}, options: {} } } as MessageEvent)
  expect(accepted.some(message => message.type === 'error')).toBe(false)
  expect(accepted.filter(message => message.type === 'result-chunk').length).toBeGreaterThan(1)
  expect(accepted[accepted.length - 1]?.type).toBe('result-end')
  const receiver = createCalculationResultReceiver()
  const transferred = accepted.filter(message => message.type !== 'progress' && message.type !== 'error')
  let completed
  for (const message of transferred) completed = receiver.accept(message).complete ?? completed
  expect(completed).toEqual({ result, timelineData })
})

it('reports a failed chunk send without announcing completion', async () => {
  bridge.mockReturnValue({ success: true, simulationReport: { segments: [{ detail: '报告'.repeat(200000) }] } })
  timeline.mockReturnValue(null)
  worker.postMessage.mockImplementation((message: CalculationWorkerMessage) => {
    if (message.type === 'result-chunk') throw new DOMException('chunk send failed', 'DataCloneError')
  })
  await worker.onmessage!({ data: { workspace: {}, options: {} } } as MessageEvent)
  expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'error', error: 'chunk send failed' })
  expect(worker.postMessage.mock.calls.some(([message]) => message.type === 'complete' || message.type === 'result-end')).toBe(false)
})

it('transfers only the packed numbers and publishes all original snapshots after acknowledgement', async () => {
  const segments = Array.from({ length: 1024 }, (_, i) => ({
    start: i, end: i + 1, occupants: { slot: '砾' }, bedOccupants: { bed: i % 2 ? '芬' : '香草' },
    morale: { 砾: i / 100 }, efficiencyPercent: { room: 12.5 },
  }))
  const result = { success: true, simulationReport: { segments } }
  const before = structuredClone(result)
  bridge.mockReturnValue(result)
  timeline.mockReturnValue(null)
  const receiver = createCalculationResultReceiver()
  let transferred = 0, complete
  worker.postMessage.mockImplementation((message: CalculationWorkerMessage, options?: { transfer: ArrayBuffer[] }) => {
    if (message.type === 'progress') return
    if (message.type === 'error') throw Error(message.error)
    const copy = structuredClone(message, options)
    for (const buffer of options?.transfer ?? []) {
      expect(buffer.byteLength).toBe(0)
      transferred++
    }
    const received = receiver.accept(copy)
    if (received.complete) complete = received.complete
    if (received.acknowledge !== undefined) queueMicrotask(() => worker.onmessage!({ data: { type: 'result-ack', sequence: received.acknowledge } } as MessageEvent))
  })
  await worker.onmessage!({ data: { workspace: {}, options: {} } } as MessageEvent)
  expect(transferred).toBeGreaterThan(0)
  expect(result).toStrictEqual(before)
  expect(complete).toStrictEqual({ result: before, timelineData: null })
})

it('sends fresh chunk streams on consecutive requests and ignores ACKs from the previous stream', async () => {
  for (const requestId of [1, 2]) {
    const result = { success: true, report: { detail: String(requestId).repeat(100_000) } }
    bridge.mockReturnValueOnce(result)
    const receiver = createCalculationResultReceiver()
    let complete
    const sequences: number[] = []
    worker.postMessage.mockImplementation((message: CalculationWorkerMessage) => {
      expect(message.requestId).toBe(requestId)
      if (message.type === 'progress') return
      if (message.type === 'error') throw new Error(message.error)
      const received = receiver.accept(message)
      if (received.complete) complete = received.complete
      if (message.type !== 'result-chunk') return
      sequences.push(message.sequence)
      const ack = (id: number) => worker.onmessage!({ data: { type: 'result-ack', requestId: id, sequence: message.sequence } } as MessageEvent)
      queueMicrotask(() => {
        if (requestId === 2) void ack(1)
        void ack(requestId)
      })
    })
    const workspace = { name: 'plan-' + requestId }
    const options = { simulationOptions: { sampleHours: requestId * 24 } }
    await worker.onmessage!({ data: { requestId, workspace, options } } as MessageEvent)
    expect(bridge).toHaveBeenLastCalledWith(workspace, options, expect.any(Function), expect.objectContaining({ append: expect.any(Function) }))
    expect(sequences.length).toBeGreaterThan(1)
    expect(sequences[0]).toBe(0)
    expect(complete).toEqual({ result, timelineData: null })
  }
})

it('discards a prepared batch after a bad ACK and isolates the next request', async () => {
  bridge.mockReturnValueOnce({ success: true, report: { text: '测'.repeat(200_000) } })
  bridge.mockReturnValueOnce({ success: true, report: {} })
  const posted: CalculationWorkerMessage[] = []
  worker.postMessage.mockImplementation((message: CalculationWorkerMessage) => {
    if (message.type !== 'progress') posted.push(message)
    if (message.type === 'result-chunk') queueMicrotask(() => {
      void worker.onmessage!({ data: { type: 'result-ack', requestId: 1, sequence: 9 } } as MessageEvent)
    })
  })
  const request = (requestId: number) => worker.onmessage!({ data: { requestId, workspace: {}, options: {} } } as MessageEvent)
  await request(1)
  await request(2)
  expect(posted.map(m => [m.requestId, m.type])).toEqual([
    [1, 'result-start'], [1, 'result-chunk'], [1, 'error'], [2, 'complete'],
  ])
  expect(posted[2]).toMatchObject({ error: expect.stringContaining('确认序号不连续') })
})

it('rejects overlapping requests and duplicate IDs without running the bridge again', async () => {
  bridge.mockReturnValue({ success: true, report: {} })
  const request = (requestId: number) => worker.onmessage!({ data: { requestId, workspace: {}, options: {} } } as MessageEvent)
  const first = request(1)
  await request(2)
  await first
  const second = worker.postMessage.mock.calls.map(([message]) => message).filter(message => message.requestId === 2)
  expect(second).toEqual([{ type: 'error', requestId: 2, error: '后台计算请求重复或无效' }])
  await request(1)
  expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'error', requestId: 1, error: '后台计算请求重复或无效' })
  expect(bridge).toHaveBeenCalledOnce()
})

it('uses only the native job on the desktop and reports a missing executable', async () => {
  vi.stubGlobal('location', { origin: 'https://app.riic' })
  const request = { requestId: 1, desktopJob: 'job', workspace: {}, options: { engine: 'simulation' } }
  desktop.mockRejectedValueOnce(new Error('missing simulator'))
  await worker.onmessage!({ data: request } as MessageEvent)
  expect(desktop).toHaveBeenCalledWith('job', request.workspace, request.options, expect.any(Function), expect.anything())
  expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'error', error: 'missing simulator', requestId: 1 })
  expect(bridge).not.toHaveBeenCalled()
  expect(ensure).not.toHaveBeenCalled()
})

it('keeps the worker retryable when the WebAssembly asset is missing', async () => {
  vi.stubGlobal('location', { origin: 'https://example.invalid' })
  const request = { requestId: 1, workspace: {}, options: { engine: 'simulation' } }
  ensure.mockRejectedValueOnce(new Error('asset missing'))
  await worker.onmessage!({ data: request } as MessageEvent)
  expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'error', error: 'asset missing', requestId: 1 })
  expect(bridge).not.toHaveBeenCalled()
  bridge.mockReturnValueOnce({ success: true })
  await worker.onmessage!({ data: { ...request, requestId: 2 } } as MessageEvent)
  expect(ensure).toHaveBeenCalledTimes(2)
  expect(bridge).toHaveBeenCalledOnce()
  expect(desktop).not.toHaveBeenCalled()
})
