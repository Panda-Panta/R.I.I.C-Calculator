// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { computed, defineComponent, h, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useSmartRosterGeneration } from './useSmartRosterGeneration'
import { useWorkbenchCalculation } from './useWorkbenchCalculation'
import { useWorkbenchPersistence } from './useWorkbenchPersistence'
import { createWorkbenchSession } from '../session'
import { useRosterWorkbenchStore } from '../store'
import { createDefaultConfig } from '../../domain/defaults'
import { calculate } from '../../engine/calculate'
import type { RosterWorkspace } from '../../domain/roster'
import type { SmartRosterResult } from '../../optimizer/smartRoster'
import * as smartRoster from '../../optimizer/smartRoster'
import * as rust from '../rustSimulation'
import { EDITION } from '../../domain/edition'
import { exportMowerJson } from '../compat/mowerJson'

const workers: PendingWorker[] = []
class PendingWorker {
  onmessage: ((event: MessageEvent) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  onmessageerror: (() => void) | null = null
  postMessage = vi.fn()
  terminate = vi.fn()
  constructor() { workers.push(this) }
}
let wrapper: VueWrapper
let api: ReturnType<typeof useSmartRosterGeneration>
let session: ReturnType<typeof createWorkbenchSession>
let store: ReturnType<typeof useRosterWorkbenchStore>
let calculationApi: ReturnType<typeof useWorkbenchCalculation>
let persistence: ReturnType<typeof useWorkbenchPersistence>
const config = { seed: 42, trials: 10, maxStaticEvals: 500, simulationTopK: 10,
  simulationSampleHours: 24, simulationWarmupHours: 6, enableDeepSearch: false, droneTarget: 'none' as const }
function completed(workspace: RosterWorkspace): SmartRosterResult {
  return { status: 'draft', workspace, score: 100, calculationReport: calculate(createDefaultConfig()), diagnostics: [], specialOperators: [],
    phases: { static: { candidates: [], bestScore: 100 }, simulation: null, search: null } }
}
const deliver = (callback: NonNullable<PendingWorker['onmessage']>, report: SmartRosterResult) => callback({ data: { type: 'complete', report } } as MessageEvent)
const deliverIncumbent = (callback: NonNullable<PendingWorker['onmessage']>, report: SmartRosterResult) => callback({ data: { type: 'incumbent', report } } as MessageEvent)

beforeEach(() => {
  workers.length = 0; localStorage.clear()
  vi.stubGlobal('Worker', PendingWorker); vi.stubEnv('VITEST', '')
  setActivePinia(createPinia()); store = useRosterWorkbenchStore(); session = createWorkbenchSession()
  session.operatorInventory.value = { enabled: true, valid: true, entries: [{ operator: '芬', elitePhase: 1, level: 55 }] }
  wrapper = mount(defineComponent({ setup() {
    api = useSmartRosterGeneration(store, session)
    calculationApi = useWorkbenchCalculation(store, session, computed(() => ({ isValid: true, criticalErrors: [], warnings: [], issues: [], power: { generation: 810, consumption: 810, margin: 0, sufficient: true } })))
    persistence = useWorkbenchPersistence(store, session)
    return () => h('div')
  } }))
})
afterEach(() => { wrapper.unmount(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs() })

it.each(['current', 'stored'] as const)('rereads the %s inventory when confirming generation options', source => {
  if (source === 'stored') {
    session.operatorInventory.value.enabled = false
    localStorage.setItem('arcinc-operator-inventory-v1', JSON.stringify({ enabled: false, text: '芬,1,55' }))
  }
  api.handleAutoGenerate()
  expect(api.smartRosterConfigModalOpen.value).toBe(true)
  expect(workers).toHaveLength(0)

  if (source === 'current') {
    session.operatorInventory.value = { enabled: true, valid: true, entries: [{ operator: '香草', elitePhase: 1, level: 55 }] }
  } else {
    localStorage.setItem('arcinc-operator-inventory-v1', JSON.stringify({ enabled: false, text: '香草,1,55' }))
  }
  api.handleConfirmSmartRosterConfig(config)
  expect(api.smartRosterConfigModalOpen.value).toBe(false)
  expect(workers[0]!.postMessage.mock.calls[0]![0].entries).toEqual([{ operator: '香草', elitePhase: 1, level: 55 }])
})

it('prefers the current enabled valid inventory over stored text', () => {
  localStorage.setItem('arcinc-operator-inventory-v1', JSON.stringify({ text: '香草,1,55' }))
  api.handleAutoGenerate(config)
  expect(workers[0]!.postMessage.mock.calls[0]![0].entries).toEqual([{ operator: '芬', elitePhase: 1, level: 55 }])
})

it.each([
  { label: 'disabled', enabled: false, valid: true, empty: false },
  { label: 'invalid', enabled: true, valid: false, empty: false },
  { label: 'empty', enabled: true, valid: true, empty: true },
])('falls back from an $label current inventory to stored text regardless of its saved enabled flag', ({ enabled, valid, empty }) => {
  session.operatorInventory.value = { enabled, valid, entries: empty ? [] : [{ operator: '芬', elitePhase: 1, level: 55 }] }
  localStorage.setItem('arcinc-operator-inventory-v1', JSON.stringify({ enabled: false, text: '香草,1,55' }))
  api.handleAutoGenerate(config)
  expect(workers[0]!.postMessage.mock.calls[0]![0].entries).toEqual([{ operator: '香草', elitePhase: 1, level: 55 }])
})

it.each([null, '{', 'null', JSON.stringify({ text: '芬,9,55' }), JSON.stringify({ text: 42 })])('keeps the missing-inventory message for unusable stored data: %j', raw => {
  session.operatorInventory.value = { enabled: true, valid: false, entries: [] }
  if (raw !== null) localStorage.setItem('arcinc-operator-inventory-v1', raw)
  const expected = '无法自动生成排班：请先在「设置」子页面或点击「导入干员库」录入您持有的干员与练度。'
  api.handleAutoGenerate(config)
  expect(session.replaceStatusMessage.value).toBe(expected)
  api.handleConfirmSmartRosterConfig(config)
  expect(session.replaceStatusMessage.value).toBe(expected)
  expect(workers).toHaveLength(0)
})

it('rejects confirmation if the previously available inventory has been removed', () => {
  api.handleAutoGenerate()
  expect(api.smartRosterConfigModalOpen.value).toBe(true)
  session.operatorInventory.value = { enabled: true, valid: true, entries: [] }
  api.handleConfirmSmartRosterConfig(config)
  expect(api.smartRosterConfigModalOpen.value).toBe(false)
  expect(workers).toHaveLength(0)
  expect(session.replaceStatusMessage.value).toBe('无法自动生成排班：请先在「设置」子页面或点击「导入干员库」录入您持有的干员与练度。')
})

it('preserves storage-read exceptions at both generation entry points', () => {
  session.operatorInventory.value = { enabled: true, valid: false, entries: [] }
  const failure = new Error('storage read unavailable')
  const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw failure })
  try {
    expect(() => api.handleAutoGenerate()).toThrow(failure)
    expect(() => api.handleConfirmSmartRosterConfig(config)).toThrow(failure)
    expect(workers).toHaveLength(0)
  } finally { read.mockRestore() }
})

it('uses two stages for a legacy request without a deep-search choice', () => {
  const legacy = { ...config }
  Reflect.deleteProperty(legacy, 'enableDeepSearch')
  api.handleConfirmSmartRosterConfig(legacy)
  expect(workers[0]!.postMessage.mock.calls[0]![0].options.enableDeepSearch).toBe(false)
})

it('requests one initial roster independently of legacy candidate counts while preserving explicit simulation settings', () => {
  const saved = { ...config, trials: 17, simulationTopK: 11, maxStaticEvals: 7000, simulationSampleHours: 72, simulationWarmupHours: 24 }
  const before = structuredClone(saved)
  api.handleConfirmSmartRosterConfig(saved)
  const options = workers[0]!.postMessage.mock.calls[0]![0].options
  expect(options).toMatchObject({
    branchCount: 1, seed: 42, simulationSampleHours: 72, simulationWarmupHours: 24, enableDeepSearch: false,
  })
  expect(options).not.toHaveProperty('trials')
  expect(options).not.toHaveProperty('simulationTopK')
  expect(options).not.toHaveProperty('maxStaticEvals')
  expect(saved).toEqual(before)
})

it('preserves an explicit optional deep-search request', () => {
  api.handleConfirmSmartRosterConfig({ ...config, enableDeepSearch: true })
  expect(workers[0]!.postMessage.mock.calls[0]![0].options.enableDeepSearch).toBe(true)
})

it('defaults legacy requests to no conditional backup generation', () => {
  api.handleConfirmSmartRosterConfig(config)
  expect(workers[0]!.postMessage.mock.calls[0]![0].options.enableBackupGeneration).toBe(false)
})

it('defaults legacy requests to fast generation without freely combining presets or extra optimization', () => {
  api.handleConfirmSmartRosterConfig(config)
  expect(workers[0]!.postMessage.mock.calls[0]![0].options).toMatchObject({
    enableMainOptimization: false, allowFreeCombinations: false, optimizationMaxSimulations: 3, optimizationTimeBudgetMs: 30000,
  })
})

it('uses independent high-quality budgets and reports the exact-clock result and its diagnostic', () => {
  const incoming = { ...config, enableHighQualitySearch: true, enableNeuralRanking: true,
    highQualityMaxSimulations: 0, highQualityTimeBudgetMs: -1, enableBackupGeneration: true,
    enableMainOptimization: true, allowFreeCombinations: true, enableDeepSearch: true, fastScreening: true,
    optimizationMaxSimulations: 7, optimizationTimeBudgetMs: 30000 }
  const original = structuredClone(incoming)
  api.handleConfirmSmartRosterConfig(incoming)
  const worker = workers[0]!
  const { options, base } = worker.postMessage.mock.calls[0]![0]
  expect(options).toMatchObject({ enableHighQualitySearch: true, enableNeuralRanking: true,
    highQualityMaxSimulations: 1, highQualityTimeBudgetMs: 1000, enableBackupGeneration: true,
    allowFreeCombinations: true, enableDeepSearch: false, enableMainOptimization: false,
    simulationWarmupHours: 6, simulationSampleHours: 24, seed: 42 })
  expect(options).not.toHaveProperty('fastScreening')
  expect(options).not.toHaveProperty('optimizationMaxSimulations')
  expect(options).not.toHaveProperty('optimizationTimeBudgetMs')
  expect(incoming).toEqual(original)
  const report = completed(base)
  const message = '高优搜索未找到合格方案，保留快速结果。'
  report.diagnostics.push({ code: 'HIGH_QUALITY_NO_QUALIFIED_RESULT', message })
  deliver(worker.onmessage!, report)
  expect(session.replaceStatusMessage.value).toContain(message)
  expect(session.calculationStatus.value).not.toContain('高速粗排')
})

it.each([false, true])('shows a scored draft with concrete unresolved reasons instead of success (high quality=%j)', enableHighQualitySearch => {
  api.handleConfirmSmartRosterConfig({ ...config, enableHighQualitySearch })
  const worker = workers[0]!
  const report = completed(worker.postMessage.mock.calls[0]![0].base)
  if (enableHighQualitySearch) {
    report.phases.highQuality = { simulations: 3, dispatched: 3, budget: 3, rounds: 1, uniqueCandidates: 3,
      cacheHits: 0, accepted: 0, gain: null, qualityRepaired: false, globalOptimumProven: false,
      neuralRanked: 0, neuralPicks: 0, backupSimulations: 0, termination: 'simulation-budget', candidates: [] }
    report.diagnostics.push({ code: 'HIGH_QUALITY_RESULT', message: '高优搜索额外仿真 3/3 次，0 份候选合格。未找到合格方案，当前草案的工休质量待确认。' })
  }
  report.diagnostics.push({ code: 'MAIN_ROSTER_QUALITY_UNCONFIRMED',
    message: '排班已完成演算，工休及收益质量仍待确认：group-blocked：A: insufficient available candidates or beds; original occupants retained；存在疲劳占岗；存在普通干员疲劳占岗；存在期末尚未确认恢复的换班延后。' })
  deliver(worker.onmessage!, report)
  const message = session.replaceStatusMessage.value
  expect(message).toContain('排班草案')
  expect(message).toContain('100.0 分/日')
  expect(message).toContain('工休及收益质量待确认')
  expect(message).toContain('替补或床位不足')
  expect(message?.match(/疲劳占岗/g)).toHaveLength(1)
  expect(message).toContain('换班延后')
  expect(message).not.toMatch(/成功|确认的排班|合格|group-blocked/)
  if (enableHighQualitySearch) expect(message).toContain('高优搜索额外仿真 3/3 次')
  expect(session.calculationStatus.value).toContain('质量待确认')
  expect(session.calculationStatus.value).not.toContain('验证产出')
  expect(session.calculationReport.value).toBe(report.calculationReport)
})

it('preserves an assumption-only draft reason and excludes it from verified snapshots', () => {
  api.handleConfirmSmartRosterConfig(config)
  const worker = workers[0]!
  const report = completed(worker.postMessage.mock.calls[0]![0].base)
  report.diagnostics.push({ code: 'MAIN_ROSTER_QUALITY_UNCONFIRMED', message: '生产假设仍待核实' })
  deliverIncumbent(worker.onmessage!, report)
  expect(api.hasVerifiedIncumbent.value).toBe(false)
  deliver(worker.onmessage!, report)
  expect(session.replaceStatusMessage.value).toContain('生产假设仍待核实')
  expect(session.replaceStatusMessage.value).not.toMatch(/成功|疲劳|换班延后/)
})

it('does not send saved neural settings outside high-quality search', () => {
  api.handleConfirmSmartRosterConfig({ ...config, enableNeuralRanking: true, highQualityMaxSimulations: 96 })
  const { options } = workers[0]!.postMessage.mock.calls[0]![0]
  expect(options).not.toHaveProperty('enableNeuralRanking')
  expect(options).not.toHaveProperty('highQualityMaxSimulations')
})

it('forwards explicit main optimization and free-combination budgets without changing the config', () => {
  const incoming = { ...config, enableMainOptimization: true, allowFreeCombinations: true, optimizationMaxSimulations: 5, optimizationTimeBudgetMs: 90000 }
  const original = structuredClone(incoming)
  api.handleConfirmSmartRosterConfig(incoming)
  expect(workers[0]!.postMessage.mock.calls[0]![0].options).toMatchObject({
    enableMainOptimization: true, allowFreeCombinations: true, optimizationMaxSimulations: 5, optimizationTimeBudgetMs: 90000,
  })
  expect(incoming).toEqual(original)
})

it('bounds extra simulation work and requires true for either main optimization option', () => {
  const incoming = { ...config, optimizationMaxSimulations: 100, optimizationTimeBudgetMs: 1000000 }
  Reflect.set(incoming, 'enableMainOptimization', 'true')
  Reflect.set(incoming, 'allowFreeCombinations', 'true')
  api.handleConfirmSmartRosterConfig(incoming)
  expect(workers[0]!.postMessage.mock.calls[0]![0].options).toMatchObject({
    enableMainOptimization: false, allowFreeCombinations: false, optimizationMaxSimulations: 8, optimizationTimeBudgetMs: 300000,
  })
})

it('keeps the existing default budget for legacy backup requests', () => {
  api.handleConfirmSmartRosterConfig({ ...config, enableBackupGeneration: true })
  expect(workers[0]!.postMessage.mock.calls[0]![0].options).toMatchObject({
    enableBackupGeneration: true, optimizationMaxSimulations: 3, optimizationTimeBudgetMs: 30000,
  })
})

it.each([false, true])('forwards backup budgets bounded to four simulations when main optimization is %j', enableMainOptimization => {
  const incoming = { ...config, enableMainOptimization, enableBackupGeneration: true, optimizationMaxSimulations: 8, optimizationTimeBudgetMs: 999999 }
  const original = structuredClone(incoming)
  api.handleConfirmSmartRosterConfig(incoming)
  expect(workers[0]!.postMessage.mock.calls[0]![0].options).toMatchObject({
    enableBackupGeneration: true, enableMainOptimization, optimizationMaxSimulations: 4, optimizationTimeBudgetMs: 300000,
  })
  expect(incoming).toEqual(original)
})

it.each(['main', 'backup'] as const)('keeps confirmed %s snapshots private until manual stop, then adopts the best roster and its same-run report', async mode => {
  api.handleConfirmSmartRosterConfig({ ...config, enableMainOptimization: mode === 'main', enableBackupGeneration: mode === 'backup' })
  const worker = workers[0]!, callback = worker.onmessage!
  const original = JSON.stringify(store.workspace)
  const report = completed(worker.postMessage.mock.calls[0]![0].base)
  report.workspace!.name = 'confirmed best'
  if (mode === 'backup') report.workspace!.compatibility.backupPlans = [{ name: 'confirmed backup', trigger: 'True' }]
  deliverIncumbent(callback, report)
  expect(JSON.stringify(store.workspace)).toBe(original)
  expect(session.calculationReport.value).toBeNull()
  expect(session.isGeneratingRoster.value).toBe(true)
  expect(api.hasVerifiedIncumbent.value).toBe(true)
  expect(worker.terminate).not.toHaveBeenCalled()
  const worse = structuredClone(report)
  worse.workspace!.name = 'worse confirmed'
  worse.score = 90
  deliverIncumbent(callback, worse)
  api.handleAbortAutoGenerate()
  await nextTick()
  expect(store.workspace.name).toBe('confirmed best')
  expect(session.calculationReport.value).toBe(report.calculationReport)
  expect(store.workspace.compatibility.backupPlans).toEqual(report.workspace!.compatibility.backupPlans)
  expect(session.calculationStatus.value).toContain('本次排班验证产出')
  expect(session.replaceStatusMessage.value).toContain('结束优化')
  expect(session.replaceStatusMessage.value).toContain('保留')
  expect(session.isGeneratingRoster.value).toBe(false)
  expect(api.hasVerifiedIncumbent.value).toBe(false)
  expect(worker.terminate).toHaveBeenCalledOnce()
  const stale = structuredClone(report)
  stale.workspace!.name = 'late complete'
  deliver(callback, stale)
  deliverIncumbent(callback, stale)
  expect(store.workspace.name).toBe('confirmed best')
})

it('invalidates generation when an import removes the primary, ignoring late progress, completion and errors', async () => {
  api.handleConfirmSmartRosterConfig({ ...config, enableHighQualitySearch: true })
  const worker = workers[0]!, callback = worker.onmessage!, error = worker.onerror!, messageError = worker.onmessageerror!
  const original = JSON.stringify(store.workspace)
  const stale = completed(worker.postMessage.mock.calls[0]![0].base)
  stale.workspace!.mainPlan.facilities.room_1_1.slots[0]!.occupant = { kind: 'operator', operatorId: 'char_123_fang' }
  deliverIncumbent(callback, stale)
  persistence.handleInventoryImported([{ operator: '芬', elitePhase: 1, level: 55 }], '芬,1,55')
  expect(api.hasVerifiedIncumbent.value).toBe(true)
  persistence.handleInventoryImported([{ operator: '香草', elitePhase: 1, level: 55 }], '香草,1,55')
  expect(session.isGeneratingRoster.value).toBe(false)
  expect(api.hasVerifiedIncumbent.value).toBe(false)
  expect(worker.terminate).toHaveBeenCalledOnce()
  const importMessage = session.replaceStatusMessage.value
  callback({ data: { type: 'progress', progress: { phase: 'searching', phaseProgress: .9, label: 'stale', incumbent: stale } } } as MessageEvent)
  deliverIncumbent(callback, stale)
  api.handleAbortAutoGenerate()
  deliver(callback, stale)
  error({ message: 'late' } as ErrorEvent)
  messageError()
  await nextTick()
  expect(api.generationProgress.value).toBeNull()
  expect(session.replaceStatusMessage.value).toBe(importMessage)
  expect(session.calculationReport.value).toBeNull()
  expect(JSON.stringify(store.workspace)).toBe(original)
  expect(session.operatorInventory.value.entries[0]!.operator).toBe('香草')
})

it('stops immediately on a change to the same operator’s level', () => {
  api.handleConfirmSmartRosterConfig(config)
  session.operatorInventory.value.entries[0]!.level--
  expect(session.isGeneratingRoster.value).toBe(false)
  expect(session.replaceStatusMessage.value).toContain('干员库已变更')
})

it.each(['storage', 'complete', 'abort', 'error'])('checks a changed fallback inventory on %s', action => {
  const key = 'arcinc-operator-inventory-v1'
  session.operatorInventory.value.enabled = false
  localStorage.setItem(key, JSON.stringify({ text: '芬,1,55' }))
  api.handleConfirmSmartRosterConfig(config)
  const worker = workers[0]!, callback = worker.onmessage!
  const stale = completed(worker.postMessage.mock.calls[0]![0].base)
  stale.workspace!.name = 'stale'
  deliverIncumbent(callback, stale)
  localStorage.setItem(key, JSON.stringify({ text: '香草,1,55' }))
  if (action === 'storage') window.dispatchEvent(new StorageEvent('storage', { key }))
  if (action === 'complete') deliver(callback, stale)
  if (action === 'abort') api.handleAbortAutoGenerate()
  if (action === 'error') worker.onmessageerror!()
  expect(store.workspace.name).not.toBe('stale')
  expect(session.calculationReport.value).toBeNull()
  expect(session.isGeneratingRoster.value).toBe(false)
  expect(session.replaceStatusMessage.value).toContain('干员库已变更')
})

it.each(['error', 'onerror', 'onmessageerror'])('keeps the best verified snapshot and its report on Worker %s', async failure => {
  api.handleConfirmSmartRosterConfig({ ...config, enableHighQualitySearch: true })
  const worker = workers[0]!, callback = worker.onmessage!
  const best = completed(worker.postMessage.mock.calls[0]![0].base)
  best.workspace!.name = 'verified'
  deliverIncumbent(callback, best)
  const worse = structuredClone(best)
  worse.workspace!.name = 'worse'
  worse.score = 90
  deliverIncumbent(callback, worse)
  if (failure === 'error') callback({ data: { type: 'error', error: '内部异常' } } as MessageEvent)
  else if (failure === 'onerror') worker.onerror!({ message: '内部异常' } as ErrorEvent)
  else worker.onmessageerror!()
  deliver(callback, worse)
  await nextTick()
  expect(worker.terminate).toHaveBeenCalledOnce()
  expect(store.workspace.name).toBe('verified')
  expect(session.calculationReport.value).toBe(best.calculationReport)
  expect(session.isGeneratingRoster.value).toBe(false)
  expect(api.hasVerifiedIncumbent.value).toBe(false)
  expect(session.replaceStatusMessage.value).toContain(failure === 'onmessageerror' ? '无法读取 Worker 消息' : '内部异常')
  expect(session.replaceStatusMessage.value).toContain('保留本次完整仿真确认的较优排班')
})

it('reports Worker failure without inventing a verified result', () => {
  api.handleConfirmSmartRosterConfig(config)
  const worker = workers[0]!, before = JSON.stringify(store.workspace)
  worker.onerror!({ message: '未能执行' } as ErrorEvent)
  expect(session.replaceStatusMessage.value).toContain('未能执行')
  expect(session.replaceStatusMessage.value).toContain('尚无可保留的已验证排班')
  expect(session.calculationReport.value).toBeNull()
  expect(JSON.stringify(store.workspace)).toBe(before)
})

it.each(['unavailable', 'constructor', 'postMessage'])('waits for Rust before local generation after Worker %s failure', async reason => {
  vi.stubGlobal('Worker', reason === 'unavailable' ? undefined : class extends PendingWorker {
    constructor() {
      super()
      if (reason === 'constructor') throw new Error('Worker unavailable')
      this.postMessage.mockImplementation(() => { throw new Error('post failed') })
    }
  })
  let ready!: () => void
  const initialize = vi.spyOn(rust, 'ensureRustSimulation').mockReturnValueOnce(new Promise<void>(resolve => { ready = resolve }))
  const run = vi.spyOn(smartRoster, 'runSmartRoster').mockImplementationOnce(base => completed(base))
  api.handleConfirmSmartRosterConfig(config)
  expect(initialize).toHaveBeenCalledOnce()
  expect(run).not.toHaveBeenCalled()
  expect(session.isGeneratingRoster.value).toBe(true)
  if (reason === 'postMessage') expect(workers[0]!.terminate).toHaveBeenCalledOnce()
  ready()
  await flushPromises()
  expect(run).toHaveBeenCalledOnce()
  expect(session.isGeneratingRoster.value).toBe(false)
  expect(session.replaceStatusMessage.value).toContain('排班成功')
})

it('reports a local Rust initialization failure without running or replacing the roster', async () => {
  vi.stubGlobal('Worker', undefined)
  vi.spyOn(rust, 'ensureRustSimulation').mockRejectedValueOnce(new Error('无法加载 WASM'))
  const run = vi.spyOn(smartRoster, 'runSmartRoster')
  const before = JSON.stringify(store.workspace)
  api.handleConfirmSmartRosterConfig(config)
  await flushPromises()
  expect(run).not.toHaveBeenCalled()
  expect(session.isGeneratingRoster.value).toBe(false)
  expect(session.replaceStatusMessage.value).toContain('无法加载 WASM')
  expect(JSON.stringify(store.workspace)).toBe(before)
})

it.each(['ready', 'rejected'])('ignores stale local Rust startup after cancellation and restart (%s)', async outcome => {
  vi.stubGlobal('Worker', undefined)
  let ready!: () => void, fail!: (reason: Error) => void
  vi.spyOn(rust, 'ensureRustSimulation').mockReturnValueOnce(new Promise<void>((resolve, reject) => {
    ready = resolve
    fail = reject
  }))
  const run = vi.spyOn(smartRoster, 'runSmartRoster')
  api.handleConfirmSmartRosterConfig(config)
  api.handleAbortAutoGenerate()
  vi.stubGlobal('Worker', PendingWorker)
  api.handleConfirmSmartRosterConfig(config)
  const currentStatus = session.replaceStatusMessage.value
  if (outcome === 'ready') ready()
  else fail(new Error('expired startup'))
  await flushPromises()
  expect(run).not.toHaveBeenCalled()
  expect(session.isGeneratingRoster.value).toBe(true)
  expect(workers[0]!.terminate).not.toHaveBeenCalled()
  expect(session.replaceStatusMessage.value).toBe(currentStatus)
})

it('checks same-tab storage changes before starting the local search', async () => {
  vi.stubGlobal('Worker', undefined)
  session.operatorInventory.value.enabled = false
  localStorage.setItem('arcinc-operator-inventory-v1', JSON.stringify({ text: '芬,1,55' }))
  vi.spyOn(rust, 'ensureRustSimulation').mockResolvedValueOnce(undefined)
  const run = vi.spyOn(smartRoster, 'runSmartRoster')
  api.handleConfirmSmartRosterConfig(config)
  localStorage.setItem('arcinc-operator-inventory-v1', JSON.stringify({ text: '香草,1,55' }))
  await flushPromises()
  expect(run).not.toHaveBeenCalled()
  expect(session.isGeneratingRoster.value).toBe(false)
  expect(session.replaceStatusMessage.value).toContain('干员库已变更')
})

it('keeps a verified snapshot received in progress before a synchronous fallback error', async () => {
  vi.stubGlobal('Worker', undefined)
  vi.spyOn(rust, 'ensureRustSimulation').mockResolvedValueOnce(undefined)
  const run = vi.spyOn(smartRoster, 'runSmartRoster').mockImplementationOnce((base, _entries, _options, progress) => {
    const incumbent = completed(base)
    incumbent.workspace!.name = 'verified fallback'
    progress?.({ phase: 'searching', phaseProgress: .3, label: '比较', incumbent })
    throw new Error('同步中断')
  })
  try {
    api.handleConfirmSmartRosterConfig({ ...config, enableHighQualitySearch: true })
    await flushPromises()
    expect(store.workspace.name).toBe('verified fallback')
    expect(session.calculationReport.value).not.toBeNull()
    expect(session.replaceStatusMessage.value).toContain('同步中断')
    expect(session.replaceStatusMessage.value).toContain('保留本次完整仿真确认的较优排班')
    expect(session.isGeneratingRoster.value).toBe(false)
  } finally { run.mockRestore() }
})

it.each(['blocked', 'workspace', 'score', 'report', 'summary', 'report score'] as const)('does not retain an unknown or incomplete incumbent: %s', kind => {
  api.handleConfirmSmartRosterConfig({ ...config, enableMainOptimization: true })
  const worker = workers[0]!, callback = worker.onmessage!
  const original = JSON.stringify(store.workspace)
  const report = completed(worker.postMessage.mock.calls[0]![0].base)
  if (kind === 'blocked') report.status = 'blocked'
  else if (kind === 'workspace') report.workspace = null
  else if (kind === 'score') report.score = Number.NaN
  else if (kind === 'report') delete report.calculationReport
  else if (kind === 'summary') report.calculationReport!.summary = null
  else report.calculationReport!.summary!.totalScore82 = Number.NaN
  deliverIncumbent(callback, report)
  expect(api.hasVerifiedIncumbent.value).toBe(false)
  api.handleAbortAutoGenerate()
  expect(JSON.stringify(store.workspace)).toBe(original)
  expect(session.calculationReport.value).toBeNull()
  expect(session.replaceStatusMessage.value).toBe('已中止自动排班计算。')
})

it.each([
  { kind: 'weights', backup: false }, { kind: 'edit', backup: false }, { kind: 'unmount', backup: false },
  { kind: 'weights', backup: true }, { kind: 'edit', backup: true }, { kind: 'unmount', backup: true },
])('discards a confirmed incumbent after $kind cancellation (backup=$backup) and ignores all late results', ({ kind, backup }) => {
  api.handleConfirmSmartRosterConfig({ ...config, enableMainOptimization: !backup, enableBackupGeneration: backup })
  const worker = workers[0]!, callback = worker.onmessage!
  const stale = completed(worker.postMessage.mock.calls[0]![0].base)
  stale.workspace!.name = 'stale confirmed'
  deliverIncumbent(callback, stale)
  expect(api.hasVerifiedIncumbent.value).toBe(true)
  if (kind === 'weights') session.simSettings.value.productionWeights = { exp: 3, gold: .8, orders: .2, fragments: 0, orundum: 0 }
  else if (kind === 'edit') store.updateFacility('room_1_1', { product: 'exp' })
  else wrapper.unmount()
  const current = JSON.stringify(store.workspace)
  expect(api.hasVerifiedIncumbent.value).toBe(false)
  api.handleAbortAutoGenerate()
  deliverIncumbent(callback, stale)
  deliver(callback, stale)
  expect(JSON.stringify(store.workspace)).toBe(current)
  expect(session.calculationReport.value).toBeNull()
  expect(session.isGeneratingRoster.value).toBe(false)
  expect(worker.terminate).toHaveBeenCalledOnce()
})

it.each([false, 'false', 'true', 1, null, {}])('does not opt into backup generation for non-true preference %j', value => {
  const incoming = { ...config }
  Reflect.set(incoming, 'enableBackupGeneration', value)
  api.handleConfirmSmartRosterConfig(incoming)
  expect(workers[0]!.postMessage.mock.calls[0]![0].options.enableBackupGeneration).toBe(false)
})

it('forwards both optional comparisons without mutating their config', () => {
  const incoming = { ...config, enableDeepSearch: true, enableBackupGeneration: true }
  const original = structuredClone(incoming)
  api.handleConfirmSmartRosterConfig(incoming)
  expect(workers[0]!.postMessage.mock.calls[0]![0].options).toMatchObject({ enableDeepSearch: true, enableBackupGeneration: true })
  expect(incoming).toEqual(original)
})

it('retains a returned backup with its same-run report, persisted draft and income-worker input', async () => {
  api.handleConfirmSmartRosterConfig({ ...config, enableBackupGeneration: true })
  const report = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  const backup = { name: '条件副表', trigger: 'True', plan: { room_1_1: { plans: [{ agent: '芬', group: '', replacement: ['香草'] }] } } }
  report.workspace!.name = 'generated main and backup'
  report.workspace!.compatibility.backupPlans = [backup]
  report.workspace!.compatibility.importedHasBackupPlans = true
  const exportedBefore = JSON.parse(exportMowerJson(report.workspace!)).backup_plans
  deliver(workers[0]!.onmessage!, report)
  await nextTick()
  session.activeTab.value = 'logs'
  await nextTick()
  expect(store.workspace.compatibility.backupPlans).toEqual([backup])
  expect(session.calculationReport.value).toBe(report.calculationReport)
  expect(session.calculationStatus.value).toContain('本次排班验证产出')
  const saved = JSON.parse(localStorage.getItem(`arc-income-calculator-workspace-v8-${EDITION.storageNamespace}`)!)
  expect(saved.compatibility.backupPlans).toEqual([backup])
  expect(JSON.parse(localStorage.getItem(`arc-income-calculator-report-v1-${EDITION.storageNamespace}`)!)).toEqual(report.calculationReport)
  expect(JSON.parse(exportMowerJson(store.workspace)).backup_plans).toEqual(exportedBefore)
  calculationApi.handleConfirmCalculation({ droneTarget: 'none', droneTradingRoomId: '', useOperatorInventory: true })
  expect(workers[1]!.postMessage.mock.calls[0]![0].workspace.compatibility.backupPlans).toEqual([backup])
  expect(store.workspace.compatibility.backupPlans).toEqual([backup])
})

it.each(['primary', 'facility', 'policy', 'backup', 'import'] as const)('keeps a newer %s edit when a pending generation returns its older snapshot', kind => {
  api.handleConfirmSmartRosterConfig(config)
  const callback = workers[0]!.onmessage!, original = workers[0]!.postMessage.mock.calls[0]![0].base as RosterWorkspace
  if (kind === 'primary') store.updateSlotOccupant('room_1_1', 0, { kind: 'operator', operatorId: 'char_102_texas' })
  else if (kind === 'facility') store.updateFacility('room_1_1', { product: 'exp' })
  else if (kind === 'policy') store.updateConf({ rest_in_full: ['char_102_texas'] })
  else if (kind === 'backup') store.workspace.compatibility.backupPlans.push({ name: 'new', trigger: 'False' })
  else store.loadWorkspace({ ...original, name: 'new imported plan' })
  const edited = JSON.stringify(store.workspace)
  deliver(callback, completed(original))
  expect(JSON.stringify(store.workspace)).toBe(edited)
  expect(session.isGeneratingRoster.value).toBe(false)
  expect(session.calculationReport.value).toBeNull()
  expect(session.replaceStatusMessage.value).toContain('已变更')
})

it('accepts its own completed workspace and report after its weight initialization without cancelling itself', async () => {
  api.handleConfirmSmartRosterConfig({ ...config, productionWeights: { exp: 2, gold: .8, orders: .2, fragments: 0, orundum: 0 } })
  const report = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  report.workspace!.name = 'generated plan'
  store.selectRoom('central')
  deliver(workers[0]!.onmessage!, report)
  await nextTick()
  expect(store.workspace.name).toBe('generated plan')
  expect(session.calculationReport.value).toEqual(report.calculationReport)
  expect(session.isGeneratingRoster.value).toBe(false)
  expect(session.replaceStatusMessage.value).toContain('排班成功')
})

it.each([
  { status: 'limited', message: '已到计算预算' },
  { status: 'invalid', message: '分配优化未完成，已验证并保留初始方案' },
  { status: 'unsupported', message: '当前配置未进入制造组优化' },
] as const)('shows the $status allocation outcome without invalidating its verified report', async ({ status, message }) => {
  api.handleConfirmSmartRosterConfig(config)
  const report = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  report.workspace!.name = `verified ${status}`
  report.phases.calculation = { status, libraryComplete: status !== 'limited', columnCount: 2, quantifiedColumnCount: 2,
    initialObjective: 100, frozenComponents: [], elapsedMs: 1, proofScope: 'quantified-manufacturing-model-only' }
  deliver(workers[0]!.onmessage!, report)
  await nextTick()
  expect(store.workspace.name).toBe(`verified ${status}`)
  expect(session.calculationReport.value).toEqual(report.calculationReport)
  expect(session.calculationStatus.value).toContain('本次排班验证产出')
  expect(session.replaceStatusMessage.value).toContain(message)
  expect(session.replaceStatusMessage.value).toContain('100.0 分/日')
  expect(session.calculationError.value).toBeNull()
  expect(session.isGeneratingRoster.value).toBe(false)
  expect(workers[0]!.terminate).toHaveBeenCalledOnce()
})

it('does not label a non-budget supported-scope limit as an exhausted budget', async () => {
  api.handleConfirmSmartRosterConfig(config)
  const report = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  report.phases.calculation = { status: 'limited', libraryComplete: true, columnCount: 3, quantifiedColumnCount: 2,
    initialObjective: 100, frozenComponents: [], elapsedMs: 1, proofScope: 'quantified-manufacturing-model-only' }
  deliver(workers[0]!.onmessage!, report)
  await nextTick()
  expect(session.replaceStatusMessage.value).toContain('分配计算受当前支持范围限制')
  expect(session.replaceStatusMessage.value).not.toContain('已到计算预算')
  expect(session.calculationReport.value).toEqual(report.calculationReport)
})

it('keeps the normal success wording for a complete allocation', () => {
  api.handleConfirmSmartRosterConfig(config)
  const report = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  report.phases.calculation = { status: 'complete', libraryComplete: true, columnCount: 2, quantifiedColumnCount: 2,
    initialObjective: 100, frozenComponents: [], elapsedMs: 1, proofScope: 'quantified-manufacturing-model-only' }
  deliver(workers[0]!.onmessage!, report)
  expect(session.replaceStatusMessage.value).toBe('一键排班成功！已保留当前建筑与已配置干员，并采用完整仿真确认的排班（加权预测：100.0 分/日）。')
})

it.each([
  { improved: true, qualityRepaired: false, gain: 12.34, message: '本次持续优化额外提高 12.3 分/日' },
  { improved: false, qualityRepaired: true, gain: -20, message: '采用工休完整性合格的方案' },
  { improved: true, qualityRepaired: true, gain: 20, message: '采用工休完整性合格的方案' },
  { improved: false, qualityRepaired: false, gain: 0, message: '额外比较未发现更高产出' },
])('describes the continuous optimization outcome accurately: $message', ({ improved, qualityRepaired, gain, message }) => {
  api.handleConfirmSmartRosterConfig({ ...config, enableMainOptimization: true })
  const report = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  report.phases.mainOptimization = { generatedCandidates: 4, evaluatedCandidates: 3, cacheHits: 0, acceptedCandidates: 2,
    improved, qualityRepaired, gain, termination: 'simulation-budget', candidates: [] }
  deliver(workers[0]!.onmessage!, report)
  expect(session.replaceStatusMessage.value).toContain(message)
  if (qualityRepaired) expect(session.replaceStatusMessage.value).not.toContain('额外提高')
  expect(session.calculationReport.value).toBe(report.calculationReport)
  expect(session.replaceStatusMessage.value).not.toMatch(/generatedCandidates|cacheHits|候选预算|ALNS|F仿真/)
})

it.each([
  { code: 'MAIN_OPTIMIZATION_NO_QUALIFIED_RESULT', message: '预算内未找到满足新增工休收益质量门槛的方案，保留快速入口结果及其原有诊断。', hasSummary: true },
  { code: 'MAIN_OPTIMIZATION_FAILED', message: '持续优化未完成，保留最近已完成排班及其同次报告：测试中断', hasSummary: false },
])('prioritizes the original $code diagnostic instead of claiming continuous optimization succeeded', ({ code, message, hasSummary }) => {
  api.handleConfirmSmartRosterConfig({ ...config, enableMainOptimization: true })
  const report = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  report.diagnostics.push({ code, message })
  if (hasSummary) report.phases.mainOptimization = { generatedCandidates: 4, evaluatedCandidates: 3, cacheHits: 0, acceptedCandidates: 0,
    improved: false, qualityRepaired: false, gain: 0, termination: 'simulation-budget', candidates: [] }
  deliver(workers[0]!.onmessage!, report)
  expect(session.replaceStatusMessage.value).toContain(message)
  expect(session.replaceStatusMessage.value?.startsWith(message)).toBe(true)
  expect(session.replaceStatusMessage.value).not.toContain('排班成功')
  expect(session.replaceStatusMessage.value).not.toContain('未发现更高产出')
  expect(session.replaceStatusMessage.value).not.toContain('工休完整性合格')
  expect(session.calculationReport.value).toBe(report.calculationReport)
})

it.each([
  { improved: true, qualityRepaired: false, gain: 12.34, message: '本次联合主副表比较额外提高 12.3 分/日' },
  { improved: false, qualityRepaired: true, gain: -20, message: '联合主副表比较已采用工休完整性合格的方案' },
  { improved: true, qualityRepaired: true, gain: 20, message: '联合主副表比较已采用工休完整性合格的方案' },
  { improved: false, qualityRepaired: false, gain: 0, message: '联合主副表比较未发现更高产出' },
])('describes the joint backup outcome without implying both optimization modes ran: $message', ({ improved, qualityRepaired, gain, message }) => {
  api.handleConfirmSmartRosterConfig({ ...config, enableBackupGeneration: true, enableMainOptimization: true })
  const report = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  report.phases.jointBackup = { generatedCandidates: 4, evaluatedCandidates: 3, simulations: 3, cacheHits: 0, acceptedCandidates: 2,
    improved, qualityRepaired, gain, termination: 'simulation-budget', candidates: [] }
  deliver(workers[0]!.onmessage!, report)
  expect(session.replaceStatusMessage.value).toContain(message)
  expect(session.replaceStatusMessage.value).not.toContain('本次持续优化')
  if (qualityRepaired) expect(session.replaceStatusMessage.value).not.toContain('额外提高')
  expect(session.calculationReport.value).toBe(report.calculationReport)
})

it.each([
  { code: 'JOINT_BACKUP_NO_QUALIFIED_RESULT', message: '预算内未找到工休完整性合格的联合主副表，保留原快速结果及其诊断。', hasSummary: true },
  { code: 'JOINT_BACKUP_EVALUATION_FAILED', message: '条件副表比较未完成，保留已验证方案：测试中断', hasSummary: false },
])('prioritizes the original $code warning even without a joint summary', ({ code, message, hasSummary }) => {
  api.handleConfirmSmartRosterConfig({ ...config, enableBackupGeneration: true })
  const report = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  report.diagnostics.push({ code, message })
  if (hasSummary) report.phases.jointBackup = { generatedCandidates: 4, evaluatedCandidates: 3, simulations: 3, cacheHits: 0, acceptedCandidates: 0,
    improved: false, qualityRepaired: false, gain: 0, termination: 'simulation-budget', candidates: [] }
  deliver(workers[0]!.onmessage!, report)
  expect(session.replaceStatusMessage.value?.startsWith(message)).toBe(true)
  expect(session.replaceStatusMessage.value).not.toContain('排班成功')
  expect(session.replaceStatusMessage.value).not.toContain('未发现更高产出')
  expect(session.calculationReport.value).toBe(report.calculationReport)
})

it('does not call an optional deep-comparison winner the initial roster after allocation failed', () => {
  api.handleConfirmSmartRosterConfig({ ...config, enableDeepSearch: true })
  const report = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  report.phases.calculation = { status: 'invalid', libraryComplete: true, columnCount: 2, quantifiedColumnCount: 2,
    initialObjective: 100, frozenComponents: [], elapsedMs: 1, proofScope: 'quantified-manufacturing-model-only' }
  deliver(workers[0]!.onmessage!, report)
  expect(session.replaceStatusMessage.value).toContain('分配优化未完成，已采用完整仿真验证的方案')
  expect(session.replaceStatusMessage.value).not.toContain('保留初始方案')
  expect(session.calculationReport.value).toEqual(report.calculationReport)
})

it('does not call a joint backup comparison winner the initial roster after allocation failed', () => {
  api.handleConfirmSmartRosterConfig({ ...config, enableBackupGeneration: true })
  const report = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  report.phases.calculation = { status: 'invalid', libraryComplete: true, columnCount: 2, quantifiedColumnCount: 2,
    initialObjective: 100, frozenComponents: [], elapsedMs: 1, proofScope: 'quantified-manufacturing-model-only' }
  deliver(workers[0]!.onmessage!, report)
  expect(session.replaceStatusMessage.value).toContain('分配优化未完成，已采用完整仿真验证的方案')
  expect(session.replaceStatusMessage.value).not.toContain('保留初始方案')
  expect(session.calculationReport.value).toBe(report.calculationReport)
})

it('ignores cancelled callbacks after weights change and a new generation starts', () => {
  api.handleConfirmSmartRosterConfig(config)
  const callback = workers[0]!.onmessage!, stale = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  stale.workspace!.name = 'stale'
  session.simSettings.value.productionWeights = { exp: 3, gold: .8, orders: .2, fragments: 0, orundum: 0 }
  api.handleConfirmSmartRosterConfig(config)
  deliver(callback, stale)
  expect(store.workspace.name).not.toBe('stale')
  expect(session.isGeneratingRoster.value).toBe(true)
  const current = completed(workers[1]!.postMessage.mock.calls[0]![0].base)
  current.workspace!.name = 'current'
  deliver(workers[1]!.onmessage!, current)
  expect(store.workspace.name).toBe('current')
})

it.each([undefined, false, 'false', 'true', 1, null, {}])('omits fastScreening from worker options when preference is %j', value => {
  const incoming = { ...config }
  if (value !== undefined) Reflect.set(incoming, 'fastScreening', value)
  api.handleConfirmSmartRosterConfig(incoming)
  const options = workers[0]!.postMessage.mock.calls[0]![0].options
  expect(options).not.toHaveProperty('fastScreening')
  const report = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  deliver(workers[0]!.onmessage!, report)
  expect(session.calculationStatus.value).toBe('当前显示本次排班验证产出（预热 6 小时，采样 24 小时）。点击「计算产出」可按收益设置独立计算并生成时间轴。')
})

it('forwards explicit fastScreening to worker options and notes exact recalculation in status', () => {
  const incoming = { ...config, fastScreening: true }
  const original = structuredClone(incoming)
  api.handleConfirmSmartRosterConfig(incoming)
  expect(workers[0]!.postMessage.mock.calls[0]![0].options.fastScreening).toBe(true)
  expect(incoming).toEqual(original)
  const report = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  deliver(workers[0]!.onmessage!, report)
  expect(session.calculationStatus.value).toContain('本次排班验证产出')
  expect(session.calculationStatus.value).toContain('高速粗排筛选')
  expect(session.calculationStatus.value).toContain('点击「计算产出」')
})

it('ignores a captured generation callback after unmounting', () => {
  api.handleConfirmSmartRosterConfig(config)
  const callback = workers[0]!.onmessage!, stale = completed(workers[0]!.postMessage.mock.calls[0]![0].base)
  const previous = JSON.stringify(store.workspace)
  stale.workspace!.name = 'after unmount'
  wrapper.unmount()
  deliver(callback, stale)
  expect(JSON.stringify(store.workspace)).toBe(previous)
  expect(session.calculationReport.value).toBeNull()
})
