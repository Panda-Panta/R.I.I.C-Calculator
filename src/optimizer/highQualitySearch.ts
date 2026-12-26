import type { RosterWorkspace } from '../domain/roster'
import type { OperatorInventory, OwnedOperatorInput } from '../domain/operatorInventory'
import { candidateScoreImproves, isQualifiedCandidateSimulation, type CandidateSimulationBatch, type CandidateSimulationJob, type CandidateSimulationResult } from './candidateSimulation'
import type { CandidateSimulationCache } from './candidateSimulationCache'
import type { GeneratedBackupDescriptor } from './generatedBackupTypes'
import { generateJointBackupCandidates } from './jointBackupGenerator'
import { selectJointBackupTriggers } from './jointBackupObservers'
import { enumerateChargeOrders } from './chargeOrderSearch'
import { createHighQualityAdmission } from './highQualityAdmission'
import { generateHighQualityProposals } from './highQualityProposals'
import { generateHighQualityRecovery } from './highQualityRecovery'
import { mainPlanOnly } from './mainPlanOnly'
import { createRosterFeatures } from './rosterRankerFeatures'
import { neuralPriority } from './neuralRosterRanker'

interface Proposal { id: string; workspace: RosterWorkspace; family: string; generatedBackup?: GeneratedBackupDescriptor }
interface Pending { id: string; family: string; key: string; job: CandidateSimulationJob; priority?: number }
interface Observation {
  id: string
  family: string
  score: number | null
  eligible: boolean
  neuralPick: boolean
  cached: boolean
  diagnostics: string[]
}
export interface HighQualitySummary {
  dispatched: number
  simulations: number
  budget: number
  rounds: number
  uniqueCandidates: number
  cacheHits: number
  accepted: number
  selectedId?: string
  gain: number | null
  qualityRepaired: boolean
  globalOptimumProven: false
  neuralRanked: number
  neuralPicks: number
  backupSimulations: number
  termination: 'complete' | 'simulation-budget' | 'time-budget' | 'invalid-budget' | 'interrupted'
  candidates: Observation[]
  chargeOrders?: { total: number; completed: number; eligible: number; bestScore: number | null; bestId?: string }
}
export interface HighQualityResult {
  workspace: RosterWorkspace
  generatedBackup?: GeneratedBackupDescriptor
  evidence: CandidateSimulationResult
  summary: HighQualitySummary
}
interface SearchInput {
  baseline: CandidateSimulationJob
  evidence: CandidateSimulationResult
  alternatives: { id: string; workspace: RosterWorkspace }[]
  inventory: OperatorInventory
  entries: readonly OwnedOperatorInput[]
  userBase: RosterWorkspace
  lockedPositions: ReadonlySet<string>
  lockedOperators: ReadonlySet<string>
  cache: CandidateSimulationCache
  makeJob: (workspace: RosterWorkspace, generatedBackup?: GeneratedBackupDescriptor) => CandidateSimulationJob
  allowFreeCombinations: boolean
  enableBackupGeneration: boolean
  enableNeuralRanking: boolean
  maxSimulations?: number
  timeBudgetMs?: number
  now?: () => number
  onIncumbent?: (snapshot: HighQualityResult) => void
  onProgress?: (current: number, total: number, best?: number) => void
}

/** Expand several verified main plans. Every variant (including a composed move)
 * has its own exact cache key and must pass the same full-window quality check. */
export function* highQualitySearchSteps(input: SearchInput): Generator<CandidateSimulationBatch, HighQualityResult, CandidateSimulationResult[]> {
  const { cache, inventory, baseline, evidence } = input
  const startQualified = isQualifiedCandidateSimulation(evidence)
  const now = input.now ?? Date.now, started = now()
  const count = input.maxSimulations ?? 24, duration = input.timeBudgetMs ?? 180_000
  const valid = [count, duration].every(n => Number.isFinite(n) && n >= 0)
  const limit = valid ? Math.min(96, Math.floor(count)) : 0
  const expired = () => now() - started >= Math.min(duration, 1_800_000)
  const stats: HighQualitySummary = {
    budget: limit, dispatched: 0, simulations: 0, rounds: 0, uniqueCandidates: 0, cacheHits: 0, accepted: 0,
    neuralRanked: 0, neuralPicks: 0, backupSimulations: 0, candidates: [], globalOptimumProven: false,
    gain: startQualified ? 0 : null, qualityRepaired: false, termination: 'complete',
  }
  const best: HighQualityResult = { workspace: baseline.workspace, evidence, summary: stats }
  const snapshot = () => structuredClone(best)
  const publish = () => {
    if (isQualifiedCandidateSimulation(best.evidence)) input.onIncumbent?.(snapshot())
  }
  publish()
  if (!valid || !limit || expired()) {
    stats.termination = !valid ? 'invalid-budget' : !limit ? 'simulation-budget' : 'time-budget'
    return snapshot()
  }

  const seedKey = cache.key(baseline)
  const seed = mainPlanOnly(baseline.workspace)
  const admit = createHighQualityAdmission(seed, input)
  const seen = new Set([seedKey])
  const queue: Pending[] = []
  const exact = new Set<string>()
  const frontier = [{ key: seedKey, workspace: seed, evidence }]
  const expanded = new Set<string>()
  let features: ReturnType<typeof createRosterFeatures> | undefined
  if (input.enableNeuralRanking) {
    try { features = createRosterFeatures(seed, inventory) } catch { /* Ordinary proposal order remains available. */ }
  }
  const recordOrder = (key: string, id: string, result: CandidateSimulationResult, range = stats.chargeOrders) => {
    if (!range || !exact.has(key) || !result.completed || !Number.isFinite(result.simScore)) return
    range.completed++
    if (!isQualifiedCandidateSimulation(result)) return
    range.eligible++
    if (range.bestScore === null || result.simScore > range.bestScore) {
      range.bestScore = result.simScore
      range.bestId = id
    }
  }

  const record = (target: HighQualitySummary, row: Pending, result: CandidateSimulationResult, cached: boolean, neuralPick: boolean) => {
    const { key, id, family, job } = row
    if (cache.key(job) !== key) {
      target.candidates.push({ id, family, cached, neuralPick, eligible: false, score: null, diagnostics: ['仿真期间候选输入已改变'] })
      return undefined
    }
    const eligible = isQualifiedCandidateSimulation(result)
    target.candidates.push({ id, family, cached, neuralPick, eligible,
      diagnostics: [...result.diagnostics, ...result.quality?.issues ?? []],
      score: result.completed && Number.isFinite(result.simScore) ? result.simScore : null })
    recordOrder(key, id, result, target.chargeOrders)
    if (eligible) target.accepted++
    return eligible
  }
  const accept = (row: Pending, result: CandidateSimulationResult, cached: boolean, neuralPick: boolean) => {
    const { key, id, job } = row
    const eligible = record(stats, row, result, cached, neuralPick)
    if (eligible === undefined) return
    if (!cached) cache.remember(key, result)
    if (result.completed && Number.isFinite(result.simScore) && !job.generatedBackup && !exact.has(key)) {
      frontier.push({ key, workspace: mainPlanOnly(job.workspace), evidence: result })
    }
    if (!eligible) return
    if (isQualifiedCandidateSimulation(best.evidence) && !candidateScoreImproves(result.simScore, best.evidence.simScore)) return
    best.workspace = job.workspace
    best.generatedBackup = job.generatedBackup
    best.evidence = result
    stats.gain = startQualified ? result.simScore - evidence.simScore : null
    stats.qualityRepaired = !startQualified
    stats.selectedId = id
    if (cached) publish()
  }

  const offer = (proposal: Proposal) => {
    const { family, id, generatedBackup } = proposal
    let job: CandidateSimulationJob
    try { job = input.makeJob(structuredClone(proposal.workspace), generatedBackup) }
    catch { return }
    const key = cache.key(job)
    if (seen.has(key)) return
    seen.add(key)
    if (!admit(job)) return
    stats.uniqueCandidates++
    const row: Pending = { family, id, key, job }
    if (family === 'charge') exact.add(key)
    const cached = cache.get(job)
    if (cached) {
      stats.cacheHits++
      accept(row, cached, true, false)
      return
    }
    if (features && !generatedBackup && family !== 'charge' && family !== 'repair') {
      try {
        row.priority = neuralPriority(features(job.workspace))
        if (row.priority !== undefined) stats.neuralRanked++
      } catch { /* Keep this candidate in the deterministic exploration queue. */ }
    }
    queue.push(row)
  }
  const extend = (parent: typeof frontier[number]) => {
    expanded.add(parent.key)
    stats.rounds++
    const { candidates } = generateHighQualityProposals(parent.workspace, inventory, { ...input, maxCandidates: 28 })
    const prefix = 'r' + stats.rounds + ':'
    const hints = parent.evidence.recoveryHints
    if (hints && !baseline.retainedBackupPlans && !isQualifiedCandidateSimulation(best.evidence)) {
      for (const candidate of generateHighQualityRecovery(parent.workspace, inventory, input, hints)) {
        if (expired()) return
        offer({ ...candidate, id: prefix + candidate.id, family: 'repair' })
      }
    }
    for (const candidate of candidates) {
      if (expired()) return
      offer({ ...candidate, id: prefix + candidate.id })
    }
    if (!input.enableBackupGeneration || baseline.retainedBackupPlans || expired()) return
    // Select two-sided pairs. A recovery change by itself is never a production overlay.
    const sources = [{ id: 'parent', workspace: parent.workspace }, ...candidates,
      ...input.alternatives.map(c => ({ id: c.id, workspace: mainPlanOnly(c.workspace) }))]
    const triggers = selectJointBackupTriggers(sources, inventory, 8)
    if (!triggers.length || expired()) return
    const backups = generateJointBackupCandidates(sources, input.entries, {
      triggers, lockedPositions: input.lockedPositions, lockedOperators: input.lockedOperators, maxCandidates: 8,
    })
    for (const candidate of backups.candidates) {
      if (expired()) break
      offer({ ...candidate, id: prefix + candidate.id, family: 'backup' })
    }
  }

  // Interleave exploitation with separate opportunities for recovery, different
  // teams and requested conditional overlays. Never prune a job by prediction.
  let chargePicks = 0
  const used = new Map<string, number>()
  const take = (ordinal: number) => {
    const orderCount = (stats.chargeOrders?.total ?? 1) - 1
    const ordersWanted = orderCount <= limit / 2 ? orderCount : Number(limit >= 12)
    const chargeDue = ordersWanted > 0 && chargePicks < Math.floor(ordinal * ordersWanted / limit)
    let index = !isQualifiedCandidateSimulation(best.evidence) ? queue.findIndex(row => row.family === 'repair') : -1
    if (index < 0 && chargeDue) index = queue.findIndex(row => row.family === 'charge')
    if (index < 0 && stats.backupSimulations < Math.floor((ordinal + 2) / 4)) {
      index = queue.findIndex(row => row.family === 'backup')
    }
    let neuralPick = false
    if (index < 0 && features && ordinal % 2 === 1) {
      for (const [i, row] of queue.entries()) {
        if (row.priority !== undefined && (index < 0 || row.priority > queue[index]!.priority!)) index = i
      }
      neuralPick = index >= 0
    }
    // Small budgets should still try a charge change, dorm support and
    // their compound state. A pure family round-robin can miss all but one.
    if (index < 0 && ordinal <= 6 && (used.get('recovery') ?? 0) < Math.floor(ordinal / 2)) {
      index = queue.findIndex(row => row.family === 'recovery')
    }
    if (index < 0) {
      for (const [i, row] of queue.entries()) {
        if (row.family === 'charge' || row.family === 'backup') continue
        if (index < 0 || (used.get(row.family) ?? 0) < (used.get(queue[index]!.family) ?? 0)) index = i
      }
    }
    const row = queue.splice(Math.max(0, index), 1)[0]!
    if (neuralPick) stats.neuralPicks++
    if (row.family === 'backup') stats.backupSimulations++
    if (row.family === 'charge') chargePicks++
    used.set(row.family, (used.get(row.family) ?? 0) + 1)
    return { row, neuralPick }
  }
  const nextParent = () => frontier.filter(item => !expanded.has(item.key))
    .sort((a, b) => Number(isQualifiedCandidateSimulation(b.evidence)) - Number(isQualifiedCandidateSimulation(a.evidence))
      || b.evidence.simScore - a.evidence.simScore)[0]
  try {
    if (!baseline.retainedBackupPlans) {
      const orders = enumerateChargeOrders(seed, inventory, input)
      if (orders.length && cache.key(input.makeJob(structuredClone(orders[0]!.workspace))) === seedKey) {
        stats.chargeOrders = { total: orders.length, completed: 0, eligible: 0, bestScore: null }
        exact.add(seedKey)
        recordOrder(seedKey, orders[0]!.id, evidence)
        for (const order of orders.slice(1)) {
          if (expired()) break
          offer({ ...order, family: 'charge' })
        }
      }
    }
    if (!expired()) extend(frontier[0]!)
    for (const alternative of input.alternatives) {
      if (expired()) break
      offer({ id: 'primary:' + alternative.id, workspace: mainPlanOnly(alternative.workspace), family: 'primary' })
    }
    while (stats.simulations < limit && !expired()) {
      if ((stats.simulations >= stats.rounds * 8 || !queue.length) && stats.rounds < 12) {
        const parent = nextParent()
        if (parent) {
          const prior = queue.splice(0)
          extend(parent)
          queue.push(...prior)
          if (expired()) break
          if (!queue.length) continue
        }
      }
      if (!queue.length) break
      const size = Math.min(4, queue.length, limit - stats.simulations)
      const batch = Array.from({ length: size }, (_, i) => take(stats.simulations + i + 1))
      const completed = new Map<number, CandidateSimulationResult>()
      const progress = () => input.onProgress?.(stats.candidates.length - stats.cacheHits, limit,
        isQualifiedCandidateSimulation(best.evidence) ? best.evidence.simScore : undefined)
      progress()
      stats.dispatched += batch.length
      stats.simulations += batch.length
      let preview = isQualifiedCandidateSimulation(best.evidence) ? best.evidence.simScore : undefined
      // An interrupted snapshot reports only returned jobs. Keep the dispatch
      // count separately so a partially completed batch is never called complete.
      const accountPartial = (target: HighQualitySummary, commit: boolean) => {
        for (const [i, { row, neuralPick }] of batch.entries()) {
          const value = completed.get(i)
          if (!value) {
            target.simulations--
            if (neuralPick) target.neuralPicks--
            if (row.family === 'backup') target.backupSimulations--
          } else if (commit) accept(row, value, false, neuralPick)
          else record(target, row, value, false, neuralPick)
        }
        target.termination = 'interrupted'
      }
      let results: CandidateSimulationResult[]
      try {
        results = yield {
          jobs: batch.map(item => item.row.job),
          onComplete: (summary, i) => {
            completed.set(i, summary)
            const row = batch[i]!.row
            // A user can stop between worker completions. Publish the verified
            // improvement immediately without reordering the next search wave.
            if (isQualifiedCandidateSimulation(summary) && cache.key(row.job) === row.key &&
                (preview === undefined || candidateScoreImproves(summary.simScore, preview))) {
              preview = summary.simScore
              if (input.onIncumbent) {
                const partial = { ...stats, selectedId: row.id, candidates: stats.candidates.slice(),
                  chargeOrders: stats.chargeOrders && { ...stats.chargeOrders },
                  qualityRepaired: !startQualified, gain: startQualified ? summary.simScore - evidence.simScore : null }
                accountPartial(partial, false)
                input.onIncumbent(structuredClone({ workspace: row.job.workspace, generatedBackup: row.job.generatedBackup,
                  evidence: summary, summary: partial }))
              }
            }
            input.onProgress?.(stats.simulations - size + completed.size, limit, preview)
          },
        }
      } catch {
        accountPartial(stats, true)
        return snapshot()
      }
      // A parallel batch may finish in any order. Stable input order breaks ties.
      for (const [i, { row, neuralPick }] of batch.entries()) accept(row, results[i]!, false, neuralPick)
      if (preview !== best.evidence.simScore) publish()
      progress()
    }
    if (stats.simulations >= limit) stats.termination = 'simulation-budget'
    else if (expired()) stats.termination = 'time-budget'
  } catch {
    stats.termination = 'interrupted'
  }
  return snapshot()
}

export function highQualityMessage(
  result: HighQualityResult, options: { enableBackupGeneration?: boolean; enableNeuralRanking?: boolean }, retained: boolean,
): string {
  const { summary: s } = result
  const notes = [`高优搜索额外仿真 ${s.simulations}/${s.budget} 次，${s.accepted} 份候选合格。`]
  if (s.termination === 'invalid-budget') notes.push('预算无效。')
  if (s.termination === 'time-budget') notes.push('已到时间预算。')
  if (s.termination === 'interrupted') notes.push(`比较中断，已派发 ${s.dispatched} 次，保留已验证的结果。`)
  if (!isQualifiedCandidateSimulation(result.evidence)) notes.push('未找到合格方案，当前草案的工休质量待确认。')
  else if (s.qualityRepaired) notes.push('初始方案未通过工休校验，已选用合格方案。')
  else if (s.gain !== null && s.gain > 0) notes.push(`较初始方案提高 ${s.gain.toFixed(1)} 分/日。`)
  else notes.push('本次未找到更高产出的合格方案。')
  if (options.enableNeuralRanking) notes.push(s.neuralPicks
    ? `神经网络优先安排了 ${s.neuralPicks} 次仿真。` : '本次沿用常规候选顺序。')
  if (retained) notes.push('原有副表已一同演算并保留。')
  else if (options.enableBackupGeneration) notes.push(`其中含 ${s.backupSimulations} 次条件副表比较${result.generatedBackup ? '，已采用联动副表' : ''}。`)
  const range = s.chargeOrders
  if (range && range.completed === range.total && range.bestScore !== null) {
    notes.push(`固定初始主班与菲亚名单的 ${range.total} 种顺序已全部比较，合格最高 ${range.bestScore.toFixed(1)} 分/日。`)
  }
  return notes.join('')
}
