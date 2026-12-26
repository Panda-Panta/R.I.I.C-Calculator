// node --import tsx scripts/collect-roster-ranker.ts <output-dir> <first-index> <count>
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { exampleRequest } from './roster-ranker-examples'
import { compileOperatorInventory } from '../src/domain/operatorInventory'
import { runSmartRosterParallel } from '../src/optimizer/smartRoster'
import { simulateCandidate, isQualifiedCandidateSimulation, type CandidateSimulationJob } from '../src/optimizer/candidateSimulation'
import { applyGeneratedRecoveryPolicy } from '../src/optimizer/generatedRecoveryPolicy'
import { applyGeneratedWarmupPolicy } from '../src/optimizer/generatedWarmupPolicy'
import { generateHighQualityProposals } from '../src/optimizer/highQualityProposals'
import { createRosterFeatures, RANKER_FEATURE_VERSION } from '../src/optimizer/rosterRankerFeatures'

const [dir, from, length] = process.argv.slice(2)
const first = Number(from), count = Number(length)
if (!dir || ![first, count].every(n => Number.isSafeInteger(n) && n >= 0) || count === 0) {
  throw new Error('Specify output directory, first case index and case count')
}
mkdirSync(dir, { recursive: true })

async function sample(index: number) {
  const { workspace, entries, options, layout } = exampleRequest(index)
  const inventory = compileOperatorInventory(entries)
  let reference: CandidateSimulationJob | undefined
  const anchor = await runSmartRosterParallel(workspace, entries, options, async (jobs, complete) => {
    reference ??= jobs[0]
    return jobs.map((job, i) => {
      const summary = simulateCandidate(job)
      complete(summary, i)
      return summary
    })
  })
  const rows: { features: number[]; score: number | null; family: string }[] = []
  const result = { index, version: RANKER_FEATURE_VERSION, layout, operators: entries.length,
    baseline: anchor.diagnostics.some(d => d.code === 'MAIN_ROSTER_QUALITY_UNCONFIRMED') ? null : anchor.score, rows }
  if (!anchor.workspace || anchor.status !== 'draft' || !reference) return result
  const features = createRosterFeatures(anchor.workspace, inventory)
  const proposals = generateHighQualityProposals(anchor.workspace, inventory, {
    userBase: workspace, lockedPositions: new Set(), lockedOperators: new Set(),
    allowFreeCombinations: options.allowFreeCombinations === true, maxCandidates: 24,
  })
  const seen = new Set([JSON.stringify(anchor.workspace)])
  for (const { workspace: draft, family } of proposals.candidates) {
    if (!applyGeneratedWarmupPolicy(draft, inventory).valid) continue
    applyGeneratedRecoveryPolicy(draft)
    const key = JSON.stringify(draft)
    if (seen.has(key)) continue
    seen.add(key)
    const vector = features(draft)
    const summary = simulateCandidate({ ...reference, workspace: draft })
    if (summary.completed) rows.push({ features: vector, family,
      score: isQualifiedCandidateSimulation(summary) ? summary.simScore : null })
  }
  return result
}

for (let i = first; i < first + count; i++) {
  const start = Date.now()
  const data = await sample(i)
  writeFileSync(join(dir, `case-${i}.json`), JSON.stringify(data) + '\n', { flag: 'wx' })
  console.log(i, data.layout, data.operators, data.baseline?.toFixed(1), data.rows.length,
    data.rows.filter(r => r.score !== null).length, Date.now() - start)
}
