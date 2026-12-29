import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { initialize, simulate } = vi.hoisted(() => ({ initialize: vi.fn(), simulate: vi.fn() }))
vi.mock('../workbench/rustSimulation', () => ({ ensureRustSimulation: initialize }))
vi.mock('./candidateSimulation', () => ({ simulateCandidateWithProgress: simulate }))

const worker = { onmessage: null as ((event: MessageEvent) => Promise<void>) | null, postMessage: vi.fn() }
const job = { workspace: { name: 'test' } }
const dispatch = () => worker.onmessage!(new MessageEvent('message', { data: job }))

beforeEach(async () => {
  vi.resetModules()
  vi.resetAllMocks()
  initialize.mockResolvedValue(undefined)
  vi.stubGlobal('self', worker)
  await import('./candidateSimulationWorker')
})
afterEach(() => vi.unstubAllGlobals())

it('waits for the nested Rust instance, then forwards progress and the original result', async () => {
  let ready!: () => void
  initialize.mockReturnValueOnce(new Promise<void>(resolve => { ready = resolve }))
  const result = { completed: true, simScore: 9, diagnostics: [] }
  const progress = { elapsedHours: 2, totalHours: 4 }
  simulate.mockImplementation((input, onProgress) => {
    expect(input).toBe(job)
    onProgress(progress)
    return result
  })
  const done = dispatch()
  expect(initialize).toHaveBeenCalledOnce()
  expect(simulate).not.toHaveBeenCalled()
  expect(worker.postMessage).not.toHaveBeenCalled()
  ready()
  await done
  expect(worker.postMessage.mock.calls).toEqual([[{ type: 'progress', progress }], [result]])
})

it('returns an initialization error without attempting a candidate', async () => {
  initialize.mockRejectedValueOnce(new Error('missing WASM'))
  await dispatch()
  expect(simulate).not.toHaveBeenCalled()
  expect(worker.postMessage.mock.calls).toEqual([[{ type: 'error', stage: 'initialization', error: 'missing WASM' }]])
})

it('forwards synchronous simulation exceptions without producing a candidate score', async () => {
  simulate.mockImplementationOnce(() => { throw new Error('candidate failed') })
  await dispatch()
  expect(worker.postMessage.mock.calls).toEqual([[{ type: 'error', stage: 'simulation', error: 'candidate failed' }]])
})
