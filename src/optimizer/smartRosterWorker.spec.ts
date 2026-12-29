import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SmartRosterProgress, SmartRosterResult } from './smartRoster'

const { run, dispose, initialize, pool } = vi.hoisted(() => ({
  run: vi.fn(), dispose: vi.fn(), initialize: vi.fn(), pool: { initializationError: undefined as Error | undefined },
}))
vi.mock('../workbench/rustSimulation', () => ({ ensureRustSimulation: initialize }))
vi.mock('./smartRoster', () => ({ runSmartRosterParallel: run }))
vi.mock('./candidateSimulationPool', () => ({
  CandidateSimulationPool: class {
    run = vi.fn()
    dispose = dispose
    get initializationError() { return pool.initializationError }
  },
  candidateConcurrency: () => 2,
}))
const worker = { onmessage: null as ((event: MessageEvent) => Promise<void>) | null, postMessage: vi.fn() }

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  initialize.mockResolvedValue(undefined)
  pool.initializationError = undefined
  vi.stubGlobal('self', worker)
  await import('./smartRosterWorker')
})
afterEach(() => vi.unstubAllGlobals())

it('awaits its own Rust instance before entering the synchronous parts of the search', async () => {
  let ready!: () => void
  initialize.mockReturnValueOnce(new Promise<void>(resolve => { ready = resolve }))
  const done = worker.onmessage!(new MessageEvent('message', { data: { base: {}, entries: [] } }))
  expect(initialize).toHaveBeenCalledOnce()
  expect(run).not.toHaveBeenCalled()
  ready()
  await done
  expect(run).toHaveBeenCalledOnce()
})

it('reports startup failure and releases the pool without starting a search', async () => {
  initialize.mockRejectedValueOnce(new Error('WASM unavailable'))
  await worker.onmessage!(new MessageEvent('message', { data: { base: {}, entries: [] } }))
  expect(run).not.toHaveBeenCalled()
  expect(worker.postMessage.mock.calls).toEqual([[{ type: 'error', error: 'WASM unavailable' }]])
  expect(dispose).toHaveBeenCalledOnce()
})

it('surfaces a nested startup failure even if the optimizer returns its last verified result', async () => {
  const incumbent = { status: 'draft', score: 100 } as SmartRosterResult
  run.mockImplementation((_base, _entries, _options, _executor, progress) => {
    progress({ phase: 'searching', phaseProgress: .5, label: '优化中', incumbent })
    pool.initializationError = new Error('nested WASM unavailable')
    progress({ phase: 'done', phaseProgress: 1, label: '完成' })
    return incumbent
  })
  await worker.onmessage!(new MessageEvent('message', { data: { base: {}, entries: [] } }))
  expect(worker.postMessage.mock.calls.map(([value]) => value.type)).toEqual(['incumbent', 'progress', 'error'])
  expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'error', error: 'nested WASM unavailable' })
})

it('sends a confirmed incumbent separately and keeps ordinary progress and complete messages compatible', async () => {
  const incumbent = { status: 'draft', score: 100 } as SmartRosterResult
  const report = { status: 'draft', score: 110 } as SmartRosterResult
  run.mockImplementation((_base: unknown, _entries: unknown, _options: unknown, _executor: unknown, progress: (value: SmartRosterProgress) => void) => {
    progress({ phase: 'searching', phaseProgress: .5, label: '优化中', bestScore: 100, incumbent })
    progress({ phase: 'searching', phaseProgress: .75, label: '继续优化', bestScore: 100 })
    return report
  })
  const options = { enableMainOptimization: true, allowFreeCombinations: true, optimizationMaxSimulations: 3, optimizationTimeBudgetMs: 30000 }
  await worker.onmessage!({ data: { base: {}, entries: [], options } } as MessageEvent)
  expect(run.mock.calls[0]![2]).toEqual(options)
  expect(run.mock.calls[0]![5]).toBe(2)
  expect(worker.postMessage.mock.calls.map(([message]) => message)).toEqual([
    { type: 'incumbent', report: incumbent },
    { type: 'progress', progress: { phase: 'searching', phaseProgress: .5, label: '优化中', bestScore: 100 } },
    { type: 'progress', progress: { phase: 'searching', phaseProgress: .75, label: '继续优化', bestScore: 100 } },
    { type: 'complete', report },
  ])
  expect(dispose).toHaveBeenCalled()
})

it('reports an optimization failure after a confirmed incumbent without announcing a new complete result', async () => {
  const incumbent = { status: 'draft', score: 100 } as SmartRosterResult
  run.mockImplementation((_base: unknown, _entries: unknown, _options: unknown, _executor: unknown, progress: (value: SmartRosterProgress) => void) => {
    progress({ phase: 'searching', phaseProgress: .5, label: '优化中', incumbent })
    throw new Error('optimization failed')
  })
  await worker.onmessage!({ data: { base: {}, entries: [] } } as MessageEvent)
  expect(worker.postMessage).toHaveBeenCalledWith({ type: 'incumbent', report: incumbent })
  expect(worker.postMessage).toHaveBeenLastCalledWith({ type: 'error', error: 'optimization failed' })
  expect(worker.postMessage.mock.calls.some(([message]) => message.type === 'complete')).toBe(false)
  expect(dispose).toHaveBeenCalledOnce()
})
