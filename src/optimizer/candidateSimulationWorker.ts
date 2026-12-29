import { simulateCandidateWithProgress, type CandidateSimulationJob } from './candidateSimulation'
import type { CandidatePoolMessage } from './candidateSimulationPool'
import { ensureRustSimulation } from '../workbench/rustSimulation'

self.onmessage = async (event: MessageEvent<CandidateSimulationJob>) => {
  let stage: 'initialization' | 'simulation' = 'initialization'
  try {
    await ensureRustSimulation()
    stage = 'simulation'
    self.postMessage(simulateCandidateWithProgress(event.data, progress => self.postMessage({ type: 'progress', progress })))
  } catch (error) {
    // Rejections from an async handler do not reliably reach Worker.onerror.
    self.postMessage({ type: 'error', stage, error: error instanceof Error ? error.message : String(error) } satisfies CandidatePoolMessage)
  }
}
