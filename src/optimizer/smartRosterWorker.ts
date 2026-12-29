import { runSmartRosterParallel } from './smartRoster'
import { CandidateSimulationPool, candidateConcurrency } from './candidateSimulationPool'
import type { SmartRosterWorkerRequest, SmartRosterWorkerResponse } from './smartRosterProtocol'
import { ensureRustSimulation } from '../workbench/rustSimulation'

// Preserve the original request type export for existing callers.
export type { SmartRosterWorkerRequest as SmartRosterWorkerMessage } from './smartRosterProtocol'

self.onmessage = async (event: MessageEvent<SmartRosterWorkerRequest>) => {
  const capacity = candidateConcurrency(globalThis.navigator?.hardwareConcurrency)
  const pool = new CandidateSimulationPool({ concurrency: capacity })
  try {
    // This worker also performs synchronous checks outside the candidate pool.
    await ensureRustSimulation()
    const { base, entries, options } = event.data
    const report = await runSmartRosterParallel(base, entries, options ?? {},
      (jobs, onComplete, onProgress) => pool.run(jobs, onComplete, onProgress), ({ incumbent, ...progress }) => {
      if (pool.initializationError) return
      if (incumbent) self.postMessage({ type: 'incumbent', report: incumbent } satisfies SmartRosterWorkerResponse)
      self.postMessage({ type: 'progress', progress } satisfies SmartRosterWorkerResponse)
    }, capacity)
    // Some search stages recover from interrupted batches by returning their
    // incumbent. Keep that checkpoint, but surface a failed engine startup.
    if (pool.initializationError) throw pool.initializationError
    pool.dispose()
    self.postMessage({ type: 'complete', report } satisfies SmartRosterWorkerResponse)
  } catch (cause) {
    const error = pool.initializationError ?? cause
    self.postMessage({
      type: 'error',
      error: error instanceof Error ? error.message : String(error),
    } satisfies SmartRosterWorkerResponse)
  } finally { pool.dispose() }
}
