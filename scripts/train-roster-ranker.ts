// Offline only. node --import tsx scripts/train-roster-ranker.ts <sample-dir> <new-model.json>
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RANKER_FEATURE_VERSION } from '../src/optimizer/rosterRankerFeatures'
import type { RosterNetwork } from '../src/optimizer/neuralRosterRanker'

type Row = { score: number | null; features: number[] }
type Sample = { version: number; index: number; rows: Row[] }
const [dir, file] = process.argv.slice(2)
if (!dir || !file) throw new Error('Specify a directory containing synthetic case-N.json samples and a new output file')
const data: Sample[] = readdirSync(dir).filter(name => /^case-\d+\.json$/.test(name))
  .map(name => JSON.parse(readFileSync(join(dir, name), 'utf8'))).sort((a, b) => a.index - b.index)
const width = data.find(item => item.rows.length)?.rows[0]?.features.length
if (!width || new Set(data.map(item => item.index)).size !== data.length ||
    data.some(item => item.version !== RANKER_FEATURE_VERSION || item.rows.some(row =>
      row.features.length !== width || !row.features.every(Number.isFinite) || !(row.score === null || Number.isFinite(row.score))))) {
  throw new Error('Empty, duplicate, malformed or incompatible samples')
}

// Compare alternatives within a single inventory/layout/seed/window only. A
// failed duty check ranks below any qualified schedule and has no numeric label.
const pairs: { first: number[]; second: number[]; weight: number }[] = []
for (const { rows } of data) {
  for (const winner of rows) for (const loser of rows) {
    if (winner.score === null || loser.score !== null && winner.score - loser.score <= 1e-4) continue
    if (winner.features.every((v, i) => v === loser.features[i])) continue
    const weight = loser.score === null ? 1 : Math.min(1.5, 0.35 + (winner.score - loser.score) / 1200)
    pairs.push({ first: winner.features, second: loser.features, weight })
  }
}
if (!pairs.length) throw new Error('No distinct ordered pairs to train on')

let state = 73193
function random() {
  state = (1664525 * state + 1013904223) >>> 0
  return state / 4294967296
}
const units = 8, epochs = 16
const init = () => (random() - 0.5) * 0.4
const model: RosterNetwork = {
  version: RANKER_FEATURE_VERSION,
  hidden: Array.from({ length: units }, () => Array.from({ length: width }, init)),
  bias: Array.from({ length: units }, init), output: Array.from({ length: units }, init),
}
const activation = (x: number[]) => model.hidden.map((w, i) =>
  Math.tanh(w.reduce((sum, v, j) => sum + v * x[j]!, model.bias[i]!)))
for (let epoch = 0; epoch < epochs; epoch++) {
  for (let i = pairs.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[pairs[i], pairs[j]] = [pairs[j]!, pairs[i]!]
  }
  const step = 0.025 / (1 + epoch * 0.18), decay = 1 - 0.001 * step
  for (const { first, second, weight } of pairs) {
    const a = activation(first), b = activation(second)
    // Gradient ascent on log sigmoid(score(first) - score(second)).
    const delta = model.output.reduce((sum, v, i) => sum + v * (a[i]! - b[i]!), 0)
    const scale = step * weight / (1 + Math.exp(delta))
    for (const [i, row] of model.hidden.entries()) {
      const coefficient = scale * model.output[i]!
      const da = coefficient * (1 - a[i]! ** 2), db = coefficient * (1 - b[i]! ** 2)
      for (let j = 0; j < width; j++) row[j] = row[j]! * decay + da * first[j]! - db * second[j]!
      model.bias[i] = model.bias[i]! * decay + da - db
      model.output[i] = model.output[i]! * decay + scale * (a[i]! - b[i]!)
    }
  }
}

const metadata = {
  examples: data.map(item => item.index), completed: data.reduce((n, item) => n + item.rows.length, 0),
  pairs: pairs.length, sourceSha256: createHash('sha256').update(JSON.stringify(data)).digest('hex'),
}
const round = (_: string, value: unknown) => typeof value === 'number' ? Number(value.toFixed(8)) : value
writeFileSync(file, JSON.stringify({ ...model, metadata }, round) + '\n', { flag: 'wx' })
console.log(metadata)
