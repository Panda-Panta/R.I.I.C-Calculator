import { runScheduleSimulationBridge } from '../workbench/scheduleSimulationBridge'
import { scoreSimulationProduction } from '../simulator/productionScore'
import { hasConsumptionSkill } from './fixedDuty'
import type { SpecialOperatorSimData } from './smartRoster'
import { summarizeIncome, type IncomeCase } from './incomeComparison'
import type { CalculationReport } from '../domain/types'
import { simulationReportToCalculationReport } from '../workbench/simulationCalculationReport'
import type { RecoveryHints } from './highQualityRecovery'
import { recoveryGroupCapacityIssues } from './recoveryGroupCapacity'
import type { ScheduleSimulationProgress } from '../simulator/scheduleSimulation'
import type { GeneratedBackupDescriptor } from './generatedBackupTypes'
import { validateGeneratedBackupCandidate } from './generatedBackupAdmission'
import { evaluateMainRosterDuty, type MainRosterDutyQuality } from './mainRosterDutyEvaluation'

export interface CandidateSimulationJob {
  workspace: Parameters<typeof runScheduleSimulationBridge>[0]
  options: Parameters<typeof runScheduleSimulationBridge>[1]
  assumptions: Parameters<typeof runScheduleSimulationBridge>[2]
  /** Four-scenario income search needs the integrity evidence as well as the score. */
  incomeComparison?: boolean
  /** Explicit admission to the bounded generated main/backup family, not a user setting. */
  generatedBackup?: GeneratedBackupDescriptor
  /** Exact original user plans for high-quality comparisons. Never mix these with generated rules. */
  retainedBackupPlans?: readonly unknown[]
  collectRecoveryHints?: boolean
}

// Candidate ranking needs a summary, not the full event/production trace.
// Keep full reports local to each worker to avoid copying them between threads.
export interface CandidateSimulationResult {
  completed: boolean
  simScore: number
  diagnostics: string[]
  specialOperators?: SpecialOperatorSimData[]
  incomeCase?: IncomeCase
  /** Compact display report of this same completed run; no timeline/segment payload. */
  calculationReport?: CalculationReport
  /** Same-run integrity/duty evidence. Main optimization requires eligible=true;
   * legacy completed retains its existing execution/comparison semantics. */
  quality?: MainRosterDutyQuality
  /** Incomplete group rests and ordinary exhaustion only, no event trace. */
  recoveryHints?: RecoveryHints
}

/** Extra policy searches share one same-run qualification rule. Legacy completed
 * still describes execution, so an unknown or exhausted result is not promoted.
 */
export function isQualifiedCandidateSimulation(summary: CandidateSimulationResult | undefined): summary is CandidateSimulationResult {
  const displayed = summary?.calculationReport?.summary?.totalScore82
  const quality = summary?.quality
  return summary?.completed === true && Number.isFinite(summary.simScore) && quality?.eligible === true &&
    quality.strict === true && quality.ordinaryExhaustedHours !== null &&
    Number.isFinite(quality.ordinaryExhaustedHours) && quality.ordinaryExhaustedHours >= 0 && quality.ordinaryExhaustedHours <= 1e-7 &&
    quality.pendingDeferrals === 0 &&
    typeof displayed === 'number' && Number.isFinite(displayed) &&
    Math.abs(displayed - summary.simScore) <= 1e-6 * Math.max(1, Math.abs(summary.simScore))
}

/** Full-window clocks can differ by roundoff even for identical product counts. */
export function candidateScoreImproves(candidate: number, baseline: number): boolean {
  return Number.isFinite(candidate) && Number.isFinite(baseline) &&
    candidate - baseline > Math.max(1e-6, 1e-9 * Math.max(1, Math.abs(candidate), Math.abs(baseline)))
}

export interface CandidateSimulationBatch {
  jobs: CandidateSimulationJob[]
  onComplete: (result: CandidateSimulationResult, index: number) => void
  onProgress?: (progress: ScheduleSimulationProgress, index: number) => void
}

export type CandidateWorkerMessage = CandidateSimulationResult | { type: 'progress'; progress: ScheduleSimulationProgress }

export type CandidateBatchExecutor = (
  jobs: CandidateSimulationJob[],
  onComplete: CandidateSimulationBatch['onComplete'],
  onProgress?: CandidateSimulationBatch['onProgress'],
) => Promise<CandidateSimulationResult[]>

export function simulateCandidate(job: CandidateSimulationJob): CandidateSimulationResult {
  return simulateCandidateWithProgress(job)
}

const hasOwn = Object.prototype.hasOwnProperty

function isJsonOmitted(v: unknown): boolean {
  return v === undefined || typeof v === 'function' || typeof v === 'symbol'
}

/** Strict structural check matching JSON.stringify(a) === JSON.stringify(b); returns false on any exotic shape so caller falls back. */
function jsonStructurallyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a === 'number' && !Number.isFinite(a)) return b === null || (typeof b === 'number' && !Number.isFinite(b))
  if (typeof b === 'number' && !Number.isFinite(b)) return a === null
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (typeof (a as { toJSON?: unknown }).toJSON === 'function' || typeof (b as { toJSON?: unknown }).toJSON === 'function') return false
  const aArr = Array.isArray(a)
  if (aArr !== Array.isArray(b)) return false
  if (aArr) {
    const aa = a as unknown[]
    const bb = b as unknown[]
    if (aa.length !== bb.length) return false
    for (let i = 0; i < aa.length; i++) {
      const av = isJsonOmitted(aa[i]) ? null : aa[i]
      const bv = isJsonOmitted(bb[i]) ? null : bb[i]
      if (!jsonStructurallyEqual(av, bv)) return false
    }
    return true
  }
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const aKeys = Object.keys(ao)
  const bKeys = Object.keys(bo)
  let ai = 0
  let bi = 0
  while (true) {
    while (ai < aKeys.length && isJsonOmitted(ao[aKeys[ai]!])) ai++
    while (bi < bKeys.length && isJsonOmitted(bo[bKeys[bi]!])) bi++
    if (ai >= aKeys.length && bi >= bKeys.length) return true
    if (ai >= aKeys.length || bi >= bKeys.length) return false
    const ak = aKeys[ai++]!
    const bk = bKeys[bi++]!
    if (ak !== bk || !hasOwn.call(bo, ak)) return false
    if (!jsonStructurallyEqual(ao[ak], bo[bk])) return false
  }
}

function collectSpecialOperators(
  operators: readonly {
    operatorId: string
    operatorName: string
    workFraction: number
    workRestRatio: number | null
    workHours: number
    restHours: number
    exhaustedHours: number
    finalMorale: number
  }[],
): SpecialOperatorSimData[] {
  const out: SpecialOperatorSimData[] = []
  for (let i = 0; i < operators.length; i++) {
    const op = operators[i]!
    if (!hasConsumptionSkill(op.operatorId)) continue
    out.push({
      operatorId: op.operatorId, operatorName: op.operatorName, workFraction: op.workFraction,
      workRestRatio: op.workRestRatio, workHours: op.workHours, restHours: op.restHours,
      exhaustedHours: op.exhaustedHours, finalMorale: op.finalMorale,
    })
  }
  return out
}

export function simulateCandidateWithProgress(job: CandidateSimulationJob, onProgress?: (progress: ScheduleSimulationProgress) => void): CandidateSimulationResult {
  if (job.retainedBackupPlans !== undefined) {
    if (!Array.isArray(job.retainedBackupPlans) || !job.retainedBackupPlans.length || job.generatedBackup !== undefined ||
        job.incomeComparison || JSON.stringify(job.retainedBackupPlans) !== JSON.stringify(job.workspace.compatibility.backupPlans)) {
      return { completed: false, simScore: 0, diagnostics: ['RETAINED_BACKUP_PLANS_MISMATCH'] }
    }
  } else if (job.generatedBackup !== undefined) {
    const admission = validateGeneratedBackupCandidate(job)
    if (!admission.valid) return { completed: false, simScore: 0, diagnostics: admission.diagnostics }
  } else if (!job.incomeComparison && job.workspace.compatibility.backupPlans.length) return { completed: false, simScore: 0, diagnostics: ['AUTOMATIC_BACKUP_PLANS_FORBIDDEN'] }
  if (!job.incomeComparison && job.generatedBackup === undefined) {
    const issues = recoveryGroupCapacityIssues(job.workspace)
    if (issues.length) return { completed: false, simScore: 0, diagnostics: issues.map(d => `[${d.code}] ${d.message}`) }
  }
  const response = runScheduleSimulationBridge(job.workspace, job.options, job.assumptions, onProgress)
  const report = response.report
  const reportMainPlan = report?.inputs?.schedule?.sourceWorkspace?.mainPlan
  const workspaceForDuty = report && reportMainPlan !== undefined && jsonStructurallyEqual(job.workspace.mainPlan, reportMainPlan)
    ? undefined
    : job.workspace
  const duty = report ? evaluateMainRosterDuty(report, workspaceForDuty, {
    sampleHours: job.options?.sampleHours ?? 336, warmupHours: job.options?.warmupHours ?? 0,
  }) : undefined
  const quality: MainRosterDutyQuality | undefined = duty ? {
    eligible: duty.eligible, strict: duty.strict, ordinaryExhaustedHours: duty.ordinaryExhaustedHours,
    pendingDeferrals: duty.pendingDeferrals, issues: duty.issues,
  } : undefined
  if (job.generatedBackup !== undefined) {
    if (!report) return { completed: false, simScore: 0, diagnostics: [response.error ?? '模拟未返回报告'] }
    const incomeCase = duty?.incomeCase ?? summarizeIncome(report)
    if (!report.production?.sample.completed || !incomeCase.output || !Number.isFinite(incomeCase.output.daily.total)) {
      incomeCase.issues.push('生成副表候选缺少完整的有限采样产出')
      incomeCase.eligible = false
    }
    // Legacy imported income comparisons retain their diagnostic policy. New
    // generated rules must execute, rather than silently surviving a condition error.
    for (let i = 0; i < report.diagnostics.length; i++) {
      const issue = report.diagnostics[i]!
      if (issue.code === 'MOWER_BACKUP_CONDITION_ERROR') {
        incomeCase.issues.push(`[${issue.code}] ${issue.message}`)
        incomeCase.eligible = false
      }
    }
    return { completed: incomeCase.eligible, simScore: incomeCase.output?.daily.total ?? 0,
      diagnostics: incomeCase.issues, incomeCase,
      quality,
      ...(incomeCase.eligible ? { calculationReport: simulationReportToCalculationReport(job.workspace, report) } : {}),
      specialOperators: collectSpecialOperators(report.operators),
    }
  }
  if (job.incomeComparison) {
    if (!report) throw new Error(response.error ?? '模拟未返回报告')
    // Preserve failed/incomplete evidence for compareIncome; never replace it with a zero label.
    const incomeCase = duty?.incomeCase ?? summarizeIncome(report)
    return { completed: incomeCase.eligible, simScore: incomeCase.output?.daily.total ?? 0,
      diagnostics: incomeCase.issues, incomeCase, quality }
  }
  if (!report?.success || !report.production?.success) {
    const diagnostics: string[] = []
    if (response.error) diagnostics.push(response.error)
    if (report) {
      for (let i = 0; i < report.diagnostics.length; i++) {
        const d = report.diagnostics[i]!
        diagnostics.push(`[${d.code}] ${d.message}`)
      }
    }
    return { completed: false, simScore: 0, diagnostics, ...(quality ? { quality } : {}) }
  }
  const hasCompletedSample = Boolean(report.production.sample.completed && report.observedHours > 0)
  const recoveryHints: RecoveryHints | undefined = job.collectRecoveryHints && !job.retainedBackupPlans &&
    hasCompletedSample && duty?.windowCompleted && !duty.eligible ? {
      deferred: (report.shiftDeferrals ?? []).filter(episode => episode.resolvedAt === undefined).map(episode => episode.operatorIds),
      fatigued: duty.operators.filter(op => !op.permanentExhaustionExempt && (op.exhaustedHours ?? 0) > 1e-7)
        .sort((a, b) => b.exhaustedHours! - a.exhaustedHours!).map(op => op.operatorId),
      unverifiedPepe: report.diagnostics.some(issue => issue.code === 'PEPE_DRONE_UNVERIFIED'),
    } : undefined
  return {
    ...(recoveryHints ? { recoveryHints } : {}),
    completed: hasCompletedSample,
    simScore: hasCompletedSample
      ? duty?.incomeCase?.output?.daily.total ?? scoreSimulationProduction(report).total : 0,
    diagnostics: [],
    quality,
    ...(hasCompletedSample
      ? { calculationReport: simulationReportToCalculationReport(job.workspace, report) } : {}),
    specialOperators: collectSpecialOperators(report.operators),
  }
}
