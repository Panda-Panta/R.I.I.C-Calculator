// Compare equal full simulation budgets on synthetic inventories absent from training.
// node --import tsx scripts/evaluate-roster-ranker.ts <new-directory> <first-index> <count> <budget>
import { mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { exampleRequest } from './roster-ranker-examples'
import { runSmartRoster } from '../src/optimizer/smartRoster'
import { candidateScoreImproves } from '../src/optimizer/candidateSimulation'
import weights from '../src/optimizer/rosterRankerWeights.json'

const [dir, from, length, budget] = process.argv.slice(2)
const first = Number(from), count = Number(length), limit = Number(budget)
if (!dir || ![first, count, limit].every(n => Number.isSafeInteger(n) && n >= 0) || !count || limit < 1 || limit > 96) {
  throw new Error('Specify a new output directory, first case index, count and budget (1–96)')
}
if (weights.metadata.examples.some(i => first <= i && i < first + count)) throw new Error('Training and evaluation cases overlap')
mkdirSync(dir)
const sha = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex')
const modelSha256 = sha(weights)

function measure(index: number, enabled: boolean) {
  const { workspace, entries, options, layout } = exampleRequest(index)
  const request = { workspace, entries, options: { ...options, enableHighQualitySearch: true,
    highQualityMaxSimulations: limit, highQualityTimeBudgetMs: 1800000 } }
  const requestSha256 = sha(request)
  const start = performance.now()
  const result = runSmartRoster(workspace, entries, { ...request.options, enableNeuralRanking: enabled })
  const elapsedMs = performance.now() - start
  const summary = result.phases.highQuality
  const eligible = result.status === 'draft' && !result.diagnostics.some(d => d.code === 'MAIN_ROSTER_QUALITY_UNCONFIRMED')
  if (eligible && (result.score === null || result.calculationReport?.summary?.totalScore82 === undefined ||
      Math.abs(result.score - result.calculationReport.summary.totalScore82) > 1e-5)) throw new Error('Report/score mismatch')
  return { index, layout, requestSha256, modelSha256, budget: limit, enabled, elapsedMs,
    earlyTrials: result.phases.simulation?.candidates.length ?? 0, earlyScore: result.phases.simulation?.bestScore,
    status: result.status, score: eligible ? result.score : null, summary,
    warnings: result.diagnostics.filter(d => /QUALITY|FAILED/.test(d.code)) }
}

const totals = { wins: 0, ties: 0, losses: 0, qualifiedOnlyWith: 0, qualifiedOnlyWithout: 0, neither: 0, gain: 0 }
for (let index = first; index < first + count; index++) {
  const reversed = index % 2 === 1
  const a = measure(index, reversed), b = measure(index, !reversed)
  const [off, on] = reversed ? [b, a] as const : [a, b] as const
  if (off.requestSha256 !== on.requestSha256 || off.earlyTrials !== on.earlyTrials || off.earlyScore !== on.earlyScore) {
    throw new Error(`Mismatched starting conditions for case ${index}`)
  }
  if (on.score === null) {
    if (off.score === null) totals.neither++
    else totals.qualifiedOnlyWithout++
  } else if (off.score === null) totals.qualifiedOnlyWith++
  else {
    totals.gain += on.score - off.score
    if (candidateScoreImproves(on.score, off.score)) totals.wins++
    else if (candidateScoreImproves(off.score, on.score)) totals.losses++
    else totals.ties++
  }
  writeFileSync(join(dir, `pair-${index}.json`), JSON.stringify({ off, on }) + '\n', { flag: 'wx' })
  console.log(index, off.layout, off.score, on.score, off.summary?.simulations, on.summary?.simulations, on.summary?.neuralPicks)
}
console.log(totals)
