import weights from './rosterRankerWeights.json'
import { RANKER_FEATURE_VERSION } from './rosterRankerFeatures'

export interface RosterNetwork {
  version: number
  hidden: number[][]
  bias: number[]
  output: number[]
}

/** Pairwise rank score, never an estimate of actual income or proof of admission. */
export function neuralPriority(features: readonly number[], model: RosterNetwork = weights): number | undefined {
  if (model.version !== RANKER_FEATURE_VERSION || !model.hidden.length ||
      model.bias.length !== model.hidden.length || model.output.length !== model.hidden.length) return
  let score = 0
  for (const [i, row] of model.hidden.entries()) {
    if (row.length !== features.length) return
    let z = model.bias[i]!
    for (let j = 0; j < features.length; j++) z += features[j]! * row[j]!
    score += model.output[i]! * Math.tanh(z)
  }
  return Number.isFinite(score) ? score : undefined
}
