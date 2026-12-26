import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { compileOperatorInventory, fullCatalogIdleInventory } from '../domain/operatorInventory'
import type { RosterWorkspace } from '../domain/roster'
import type { CalculationReport } from '../domain/types'
import { createDefaultWorkspace } from '../workbench/defaults'
import { exportMowerJson, importMowerJson } from '../workbench/compat/mowerJson'
import { type CandidateSimulationJob, type CandidateSimulationResult, simulateCandidate } from './candidateSimulation'
import { CandidateSimulationCache } from './candidateSimulationCache'
import { createHighQualityAdmission, highQualityLockBase } from './highQualityAdmission'
import * as proposals from './highQualityProposals'
import { highQualitySearchSteps, highQualityMessage, type HighQualityResult } from './highQualitySearch'
import { enumerateChargeOrders } from './chargeOrderSearch'
import { neuralPriority } from './neuralRosterRanker'
import { createRosterFeatures } from './rosterRankerFeatures'
import { runSmartRosterParallel } from './smartRoster'

type Input = Parameters<typeof highQualitySearchSteps>[0]
const entries = fullCatalogIdleInventory()
const inventory = compileOperatorInventory(entries)

// Controlled scores exercise dispatch, order coverage and qualification, not production physics.
function summary(simScore: number, eligible = true): CandidateSimulationResult {
  return { completed: true, simScore, diagnostics: [], calculationReport: { summary: { totalScore82: simScore } } as CalculationReport,
    quality: { eligible, strict: eligible, ordinaryExhaustedHours: eligible ? 0 : 1, pendingDeferrals: 0, issues: [] } }
}

function setup(): Input {
  const userBase = createDefaultWorkspace(), workspace = structuredClone(userBase)
  const { room_1_1, dormitory_1 } = workspace.mainPlan.facilities
  const targets = ['砾', '阿罗玛', '槐琥']
  for (const [i, operatorId] of targets.entries()) {
    room_1_1.slots[i] = { occupant: { kind: 'operator', operatorId }, groupId: null, replacements: [] }
  }
  dormitory_1.slots[0] = { occupant: { kind: 'operator', operatorId: '菲亚梅塔' }, groupId: null, replacements: targets }
  const makeJob = (workspace: RosterWorkspace): CandidateSimulationJob => ({
    workspace, options: { warmupHours: 0, sampleHours: 2, operatorInventory: entries,
      maxStepHours: 0.25, production: { seed: 12, droneTarget: 'none' } }, assumptions: { restingThreshold: 0.65 },
  })
  return { baseline: makeJob(workspace), evidence: summary(100), alternatives: [], inventory, entries, userBase,
    lockedPositions: new Set(), lockedOperators: new Set(), cache: new CandidateSimulationCache(), makeJob,
    allowFreeCombinations: false, enableBackupGeneration: false, enableNeuralRanking: false,
    maxSimulations: 6, timeBudgetMs: 60_000 }
}

const order = (w: RosterWorkspace) => w.mainPlan.facilities.dormitory_1.slots[0]!.replacements.join('/')
const noMoves = () => vi.spyOn(proposals, 'generateHighQualityProposals').mockReturnValue({ candidates: [], diagnostics: [] })
afterEach(() => vi.restoreAllMocks())

describe('high-quality search', () => {
  it('exhausts exactly the fixed list, including an exact hit, in stable order and rejects a higher fatigued score', () => {
    noMoves()
    const input = setup(), anchor = structuredClone(input.baseline)
    const family = enumerateChargeOrders(input.baseline.workspace, inventory, input)
    expect(family).toHaveLength(6)
    const stored = input.makeJob(family[1]!.workspace)
    input.cache.remember(input.cache.key(stored), summary(102))
    input.maxSimulations = 4
    const run = highQualitySearchSteps(input)
    const step = run.next()
    if (step.done) throw new Error('Missing permutations')
    expect(step.value.jobs).toHaveLength(4)
    const eligible = '槐琥/阿罗玛/砾'
    const scores = step.value.jobs.map(job => order(job.workspace) === eligible ? summary(105) : summary(500, false))
    for (let i = scores.length - 1; i >= 0; i--) step.value.onComplete(scores[i]!, i)
    const end = run.next(scores)
    if (!end.done) throw new Error('Budget exceeded')
    expect(end.value.evidence.simScore).toBe(105)
    expect(order(end.value.workspace)).toBe(eligible)
    expect(end.value.summary).toMatchObject({ simulations: 4, cacheHits: 1, gain: 5, globalOptimumProven: false,
      chargeOrders: { total: 6, completed: 6, eligible: 3, bestScore: 105 } })
    expect(highQualityMessage(end.value, {}, false)).toContain('6 种顺序已全部比较')
    expect(input.baseline).toEqual(anchor)
  })

  it.each([true, false])('tries the reported delayed group before speculation with one trial (ranking %s)', enabled => {
    const input = setup()
    const { room_1_1 } = input.baseline.workspace.mainPlan.facilities
    room_1_1.slots[0]!.replacements = ['斑点']
    room_1_1.slots[1]!.replacements = ['红云']
    const hints = { deferred: [['阿罗玛', '砾']], fatigued: ['砾'], unverifiedPepe: false }
    const run = highQualitySearchSteps({ ...input, maxSimulations: 1, enableNeuralRanking: enabled,
      evidence: { ...summary(150, false), recoveryHints: hints } })
    const first = run.next()
    if (first.done) throw new Error('Missing recovery proposal')
    expect(first.value.jobs).toHaveLength(1)
    expect(order(first.value.jobs[0]!.workspace)).toEqual(['砾', '阿罗玛'].map(id).join('/'))
    const end = run.next([summary(120)])
    expect(end.value).toMatchObject({ evidence: { simScore: 120 }, summary: { qualityRepaired: true,
      simulations: 1, neuralPicks: 0, candidates: [{ family: 'repair', eligible: true }] } })
  })

  it('reports only completed orders when the soft deadline stops a second batch', () => {
    noMoves()
    const input = setup()
    let clock = 1
    input.now = () => clock
    const run = highQualitySearchSteps(input)
    const first = run.next()
    if (first.done) throw new Error('Missing first batch')
    clock += input.timeBudgetMs!
    const end = run.next(first.value.jobs.map(() => summary(90)))
    if (!end.done) throw new Error('Unexpected later batch')
    expect(end.value.summary).toMatchObject({ simulations: 4, termination: 'time-budget', chargeOrders: { completed: 5 } })
    expect(highQualityMessage(end.value, {}, false)).not.toContain('全部比较')
  })

  it.each([[-1, 10, 'invalid-budget'], [NaN, 500, 'invalid-budget'], [0, 1, 'simulation-budget'], [7, 0, 'time-budget']] as const)(
    'preserves the anchor at budget %i and %i ms', (maxSimulations, timeBudgetMs, termination) => {
      const input = setup()
      const end = highQualitySearchSteps({ ...input, maxSimulations, timeBudgetMs }).next()
      expect(end.done).toBe(true)
      expect(end.value).toMatchObject({ evidence: input.evidence, workspace: input.baseline.workspace,
        summary: { termination, simulations: 0, gain: 0 } })
    })

  it('immediately publishes a qualified repair and retains it across partial worker failure and external edits', () => {
    noMoves()
    const input = setup(), progress: HighQualityResult[] = []
    input.evidence = summary(200, false)
    const run = highQualitySearchSteps({ ...input, onIncumbent: value => progress.push(value) })
    const step = run.next()
    if (step.done) throw new Error('Missing jobs')
    expect(progress).toHaveLength(0)
    step.value.onComplete(summary(800, false), 1)
    expect(progress).toHaveLength(0)
    step.value.onComplete(summary(100), 2)
    expect(progress.slice(-1)[0]?.evidence.simScore).toBe(100)
    expect(progress.slice(-1)[0]?.summary).toMatchObject({ simulations: 2, dispatched: 4, accepted: 1,
      termination: 'interrupted', chargeOrders: { completed: 3, eligible: 1 } })
    expect(progress.slice(-1)[0]?.summary.candidates).toHaveLength(2)
    progress.slice(-1)[0]!.workspace.name = 'external'
    progress.slice(-1)[0]!.evidence.simScore = 5000
    const end = run.throw(new Error('worker disconnected'))
    if (!end.done) throw new Error('Unbounded retry')
    expect(end.value.workspace.name).not.toBe('external')
    expect(end.value.evidence.simScore).toBe(100)
    expect(end.value.summary).toMatchObject({ gain: null, qualityRepaired: true, termination: 'interrupted', dispatched: 4, simulations: 2 })
  })

  it('rejects results from inputs changed during dispatch or without matching reports', () => {
    noMoves()
    const input = setup()
    const run = highQualitySearchSteps({ ...input, maxSimulations: 2 })
    const step = run.next()
    if (step.done) throw new Error('Missing jobs')
    step.value.jobs[0]!.workspace.name = 'mutated'
    const end = run.next([summary(900), { ...summary(800), calculationReport: undefined }])
    expect(end.value).toMatchObject({ evidence: input.evidence, summary: { accepted: 0, gain: 0 } })
  })

  it('pads only missing trailing positions at the physical capacity without importing generated locks', () => {
    const { userBase, baseline: { workspace } } = setup()
    const original = userBase.mainPlan.facilities.meeting
    original.slots.length = 1
    original.slots[0]!.occupant = { kind: 'operator', operatorId: '芬' }
    const generated = workspace.mainPlan.facilities.meeting
    generated.slots[1]!.occupant = { kind: 'operator', operatorId: '香草' }
    const adjusted = highQualityLockBase(userBase, workspace).mainPlan.facilities.meeting
    expect(adjusted.slots).toEqual([original.slots[0], { occupant: { kind: 'empty' }, groupId: null, replacements: [] }])
    expect(original.slots).toHaveLength(1)
    generated.slots.push(structuredClone(generated.slots[1]!))
    expect(highQualityLockBase(userBase, workspace).mainPlan.facilities.meeting.slots).toEqual(original.slots)
    generated.slots.length = 2
    original.slots.push(...structuredClone(generated.slots))
    expect(highQualityLockBase(userBase, workspace).mainPlan.facilities.meeting.slots).toEqual(original.slots)
  })

  it('keeps ordered regular relief on an imported trade slot even before its primary is assigned', () => {
    const input = setup(), anchor = input.baseline.workspace
    const original = input.userBase.mainPlan.facilities.room_3_1.slots[0]!
    original.replacements = ['香草', '翎羽']
    const assigned = anchor.mainPlan.facilities.room_3_1.slots[0]!
    assigned.occupant = { kind: 'operator', operatorId: '芬' }
    assigned.replacements = ['可露希尔', ...original.replacements]
    const normalized = highQualityLockBase(input.userBase, anchor)
    expect(normalized.mainPlan.facilities.room_3_1.slots[0]!.occupant.kind).toBe('empty')
    expect(createHighQualityAdmission(anchor, { ...input, userBase: normalized })(input.baseline)).toBe(true)
    for (const replacements of [['可露希尔', '翎羽', '香草'], ['可露希尔', '翎羽']]) {
      assigned.replacements = replacements
      const locks = highQualityLockBase(input.userBase, anchor)
      expect(locks.mainPlan.facilities.room_3_1.slots[0]!.replacements).toEqual(original.replacements)
      expect(createHighQualityAdmission(anchor, { ...input, userBase: locks })(input.baseline)).toBe(false)
    }
  })

  it('keeps locks, inventory, building layout, policy and weights independent of ranking', () => {
    const input = setup(), original = input.baseline.workspace
    input.userBase.mainPlan.facilities.room_1_1.slots[0] = structuredClone(original.mainPlan.facilities.room_1_1.slots[0]!)
    const admit = createHighQualityAdmission(original, input)
    expect(admit(input.baseline)).toBe(true)
    const breakConstraint: ((workspace: RosterWorkspace) => void)[] = [
      w => { w.mainPlan.facilities.room_1_1.slots[0]!.replacements.push('斑点') },
      w => { w.mainPlan.facilities.room_1_1.slots[1]!.replacements.push('不存在') },
      w => { w.mainPlan.facilities.central.slots[0]!.occupant = { kind: 'operator', operatorId: '可露希尔' } },
      w => { w.mainPlan.facilities.room_1_1.slots[1]!.replacements.push('佩佩') },
      w => { w.mainPlan.facilities.room_1_1.level = 1 },
      w => { w.mainPlan.facilities.room_1_1.product = 'exp' },
      w => { w.mainPlan.conf.workaholic.push('槐琥') },
      w => { w.productionWeights = { exp: 3, gold: 1, orders: 2, fragments: 0, orundum: 0 } },
    ]
    for (const change of breakConstraint) {
      const job = structuredClone(input.baseline)
      change(job.workspace)
      expect(admit(job)).toBe(false)
    }
  })
})

describe('local candidate ranking', () => {
  it('uses the fitted neural weights and charge features with a finite fallback', () => {
    const input = setup()
    const features = createRosterFeatures(input.baseline.workspace, input.inventory)
    const vector = features(input.baseline.workspace)
    const changed = structuredClone(input.baseline.workspace)
    changed.mainPlan.facilities.dormitory_1.slots[0]!.replacements.splice(0, 1)
    expect(features(changed)).not.toEqual(vector)
    expect(Number.isFinite(neuralPriority(vector))).toBe(true)
    expect(neuralPriority([NaN, ...vector.slice(1)])).toBeUndefined()
    expect(neuralPriority(vector.slice(1))).toBeUndefined()
    expect(neuralPriority([1], { version: 1, hidden: [[2]], bias: [1], output: [3] })).toBeCloseTo(3 * Math.tanh(3))
  })

  it('does not confuse an automatically assigned runner with a user change to a regular relief role', async () => {
    const base = createDefaultWorkspace()
    const slot = base.mainPlan.facilities.room_3_1.slots[0]!
    slot.occupant = { kind: 'operator', operatorId: '芬' }
    slot.replacements = ['佩佩', '香草']
    const report = await runSmartRosterParallel(base, entries, { enableHighQualitySearch: true,
      highQualityMaxSimulations: 4, droneTarget: 'none', seed: 42 }, async (jobs, send) =>
      jobs.map((job, i) => {
        const locked = job.workspace.mainPlan.facilities.room_3_1.slots[0]!
        expect(locked.occupant).toEqual(slot.occupant)
        expect(locked.replacements.slice(-1)[0]).toBe('香草')
        const done = summary(500)
        send(done, i)
        return done
      }))
    expect(report.phases.highQuality?.simulations).toBe(4)
    expect(report.phases.highQuality?.termination).toBe('simulation-budget')
    expect(slot.replacements).toEqual(['佩佩', '香草'])
  }, 120000)

  it('searches partial imports and exports newly staffed rooms from jobs, snapshots and the final draft', async () => {
    const document = JSON.parse(exportMowerJson(createDefaultWorkspace()))
    const plan = document[document.default]
    delete plan.meeting
    plan.room_3_1.plans[0].replacement = ['香草']
    const base = importMowerJson(JSON.stringify(document))
    const untouched = structuredClone(base)
    expect(base.mainPlan.facilities.meeting.slots).toEqual([])
    const jobs: RosterWorkspace[] = [], snapshots: RosterWorkspace[] = []
    const result = await runSmartRosterParallel(base, entries, {
      enableHighQualitySearch: true, enableNeuralRanking: true, highQualityMaxSimulations: 4,
      simulationWarmupHours: 6, simulationSampleHours: 24, droneTarget: 'none', seed: 42,
    }, async (batch, send) => batch.map((job, index) => {
      jobs.push(structuredClone(job.workspace))
      const done = summary(500 + jobs.length)
      send(done, index)
      return done
    }), progress => {
      if (progress.incumbent?.workspace) snapshots.push(progress.incumbent.workspace)
    })
    expect(result.status).toBe('draft')
    expect(result.phases.highQuality?.simulations).toBe(4)
    expect(snapshots.length).toBeGreaterThan(1)
    for (const workspace of [...jobs, ...snapshots, result.workspace!]) {
      const output = JSON.parse(exportMowerJson(workspace))
      const native = output[output.default]
      expect(native.room_3_1.plans[0].replacement).toEqual(['可露希尔', '香草'])
      expect(native.meeting.plans).toHaveLength(2)
      expect(importMowerJson(JSON.stringify(output)).mainPlan.facilities.meeting.slots).toEqual(workspace.mainPlan.facilities.meeting.slots)
      expect(native.recycle).toBeUndefined()
    }
    expect(base).toEqual(untouched)
    expect(JSON.parse(exportMowerJson(base))[document.default].meeting).toBeUndefined()
  }, 120000)

  it('recovers a completed first-stage result if its sibling fails before the next phase', async () => {
    const base = createDefaultWorkspace()
    const published: number[] = []
    const report = await runSmartRosterParallel(base, entries, { enableHighQualitySearch: true,
      highQualityMaxSimulations: 4, droneTarget: 'none', seed: 42 }, async (jobs, send) => {
      expect(jobs.length).toBeGreaterThan(1)
      send(summary(132), 0)
      throw new Error('sibling failed')
    }, progress => {
      if (progress.incumbent?.score) {
        published.push(progress.incumbent.score)
        progress.incumbent.score = 999
      }
    })
    expect(published).toEqual([132])
    expect(report).toMatchObject({ status: 'draft', score: 132 })
    expect(report.diagnostics.slice(-1)[0]?.code).toBe('HIGH_QUALITY_INITIAL_INTERRUPTED')
  }, 120000)

  it('keeps original conditionals and exact clocks on every job, ignoring conflicting legacy modes', async () => {
    const base = createDefaultWorkspace()
    base.compatibility.backupPlans.push({ name: '用户副表', trigger: 'False', plan: {} })
    const original = structuredClone(base)
    const inspected: CandidateSimulationJob[] = []
    const result = await runSmartRosterParallel(base, entries, {
      enableHighQualitySearch: true, enableNeuralRanking: true, highQualityMaxSimulations: 5,
      enableBackupGeneration: true, enableMainOptimization: true, enableDeepSearch: true,
      simulationWarmupHours: 0, simulationSampleHours: 6, seed: 42, droneTarget: 'none', fastScreening: true,
    }, async (jobs, complete) => {
      inspected.push(...jobs)
      const results = jobs.map(job => simulateCandidate(job))
      for (let i = jobs.length - 1; i >= 0; i--) complete(results[i]!, i)
      return results
    })
    expect(base).toEqual(original)
    expect(result.status, JSON.stringify(result.diagnostics.slice(-3))).toBe('draft')
    expect(result.workspace?.compatibility.backupPlans).toEqual(original.compatibility.backupPlans)
    expect(result.score).toBeCloseTo(result.calculationReport!.summary!.totalScore82)
    expect(result.phases.highQuality?.simulations).toBe(5)
    expect(result.phases.highQuality?.neuralPicks).toBeGreaterThan(0)
    expect(result.phases.highQuality?.backupSimulations).toBe(0)
    expect(result.phases.mainOptimization).toBeUndefined()
    expect(result.phases.jointBackup).toBeUndefined()
    expect(result.phases.search).toBeNull()
    for (const job of inspected) {
      expect(job.generatedBackup).toBeUndefined()
      expect(job.workspace.compatibility.backupPlans).toEqual(original.compatibility.backupPlans)
      expect(job.options).toMatchObject({ warmupHours: 0, sampleHours: 6, maxStepHours: 0.25, production: { seed: 42 } })
      expect(job.options?.fastScreening).not.toBe(true)
    }
    const first = inspected[0]!, cache = new CandidateSimulationCache()
    const altered: CandidateSimulationJob = { ...first, retainedBackupPlans: [{ trigger: 'True', plan: {} }] }
    expect(cache.key(first)).not.toEqual(cache.key(altered))
    expect(simulateCandidate(altered).diagnostics).toContain('RETAINED_BACKUP_PLANS_MISMATCH')
  }, 120000)
})
