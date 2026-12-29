// One invocation runs one cold, serial simulation. Loading and verification are outside the timer.
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const { values } = parseArgs({ options: {
  input: { type: 'string' }, 'source-root': { type: 'string' },
  hours: { type: 'string', default: '72' }, warmup: { type: 'string', default: '24' },
  report: { type: 'boolean' }, help: { type: 'boolean' },
} })
if (values.help) {
  console.log(`node scripts/benchmark-simulation.mjs [--input <Mower.json>] [--source-root <tree>]
      [--hours 72] [--warmup 24] [--report]
Default input is validation/mower-output-2026-09-27/roster.json.
The selected source tree supplies its Rust WASM build or its historical TypeScript simulator.
For a Rust tree, first run node scripts/rust-simulation/build-wasm.mjs in that tree.
Both modes use seed 42, hourly warmup curves, a quarter-hour step cap and no drones.
--report uses the worker's snapshot recorder when available, builds the timeline and
checks a local structured-clone round trip. reportReadyMs ends at receipt and
totalMs includes the first full read. Both exclude worker startup, browser messaging
latency and rendering.`)
  process.exit(0)
}
const sampleHours = Number(values.hours), warmupHours = Number(values.warmup)
if (!(sampleHours > 0 && warmupHours >= 0 && Number.isFinite(sampleHours + warmupHours))) {
  throw new Error('Use positive sample hours and non-negative warmup hours.')
}
const input = readFileSync(values.input ?? join(root, 'validation/mower-output-2026-09-27/roster.json'), 'utf8')
const sourceRoot = values['source-root'] ? resolve(values['source-root']) : root
const sha256 = data => createHash('sha256').update(data).digest('hex')
const require = createRequire(import.meta.url)
const { build } = require(require.resolve('esbuild', { paths: [require.resolve('vite')] }))
const modules = ['compat/mowerJson', 'calculationBridge', 'calculationResultTransport', 'timeline/timelineModel']
// Load the selected tree's binary explicitly. The normal Node loader resolves
// from cwd, which may point at a different source revision during comparisons.
const rust = existsSync(join(sourceRoot, 'src/workbench/rustSimulation.ts'))
const wasmPath = join(sourceRoot, 'rust/simulator/target/wasm32-unknown-unknown/release/riic_simulator.wasm')
if (rust && !existsSync(wasmPath)) throw new Error(`Missing ${wasmPath}. Run node scripts/rust-simulation/build-wasm.mjs in the selected source tree.`)
const wasm = rust ? readFileSync(wasmPath) : undefined
if (rust) modules.push('rustSimulation')
// --source-root also accepts revisions predating the timeline index.
if (values.report && existsSync(join(sourceRoot, 'src/simulator/segmentTimelineIndex.ts'))) modules.push('../simulator/segmentTimelineIndex')
if (values.report && existsSync(join(sourceRoot, 'src/workbench/workerSegmentRecorder.ts'))) modules.push('workerSegmentRecorder')
const { outputFiles } = await build({
  stdin: { contents: modules.map(name => `export * from './src/workbench/${name}'`).join('\n'), resolveDir: sourceRoot },
  bundle: true, platform: 'node', format: 'esm', write: false,
})
const folder = mkdtempSync(join(tmpdir(), 'riic-simulation-'))
const bundle = join(folder, 'engine.mjs')
let engine
try {
  writeFileSync(bundle, outputFiles[0].contents)
  engine = await import(pathToFileURL(bundle).href)
  if (wasm) engine.initRustSimulation(wasm)
} finally {
  unlinkSync(bundle)
  rmdirSync(folder)
}
const workspace = engine.importMowerJson(input)
const simulationOptions = {
  warmupHours, sampleHours, maxStepHours: .25, warmupModel: 'hourly', recordSegments: !!values.report,
  production: { seed: 42, outputMode: 'potential', runOrderMode: 'ideal', droneTarget: 'none' },
}
const cpu = process.cpuUsage(), start = performance.now()
const recorder = values.report && engine.WorkerSegmentRecorder ? new engine.WorkerSegmentRecorder() : undefined
const index = values.report && engine.SegmentTimelineIndex ? new engine.SegmentTimelineIndex(recorder) : undefined
const result = engine.runCalculationBridge(workspace, { engine: 'simulation', simulationOptions }, values.report ? () => {} : undefined, index)
const simulated = performance.now()
const report = result.simulationReport
if (!result.success || !report?.success) throw new Error(result.error ?? 'Simulation did not finish')
// Reading report.segments before the worker sends it would decode all snapshots.
const points = recorder?.timeline(report)
const timelineReport = points ? report : index?.forTimeline(report) ?? report
const timelineData = values.report ? engine.buildTimelineData(timelineReport, points) : null
const charted = performance.now()
let chunks = 0, received
if (values.report) {
  const receiver = engine.createCalculationResultReceiver({ deferSegments: true })
  const sender = engine.createCalculationResultSender(message => {
    const transfer = []
    if (message.type === 'result-chunk') {
      chunks++
      for (const record of message.records) if (record.kind === 'segment-run') transfer.push(record.values)
    }
    const reply = receiver.accept(structuredClone(message, { transfer }))
    if (reply.acknowledge !== undefined) sender.acknowledge(reply.acknowledge)
    if (reply.complete) received = reply.complete
  }, { prepareNext: true, recorder })
  await sender.sendResult({ result, timelineData })
}
const ready = performance.now()
// Count the initial decode in the total even though the UI can display the
// precomputed timeline without reading any of the individual snapshots.
if (values.report) void received.result.simulationReport.segments
const end = values.report ? performance.now() : ready
const used = process.cpuUsage(cpu)
if (values.report && !isDeepStrictEqual(received, { result, timelineData })) throw new Error('Report changed during transport')

if (index && !isDeepStrictEqual(timelineData, engine.buildTimelineData(report))) throw new Error('Indexed timeline differs from the full timeline')

// Hash snapshots incrementally so verification does not need a second report-sized string.
const rows = createHash('sha256')
for (const row of report.segments) rows.update(JSON.stringify(row)).update('\n')
const segmentHash = rows.digest('hex')
console.log(JSON.stringify({
  node: process.version, sourceRoot, backend: rust ? 'rust-wasm' : 'typescript', wasmSha256: wasm ? sha256(wasm) : null,
  bundle: sha256(outputFiles[0].contents), input: sha256(input), simulationOptions,
  observedHours: report.observedHours, events: report.events.length, segments: report.segments.length, timelineSegments: points?.length ?? timelineReport.segments.length, chunks,
  simulationMs: simulated - start, timelineMs: charted - simulated, localTransportMs: end - charted,
  ...(values.report && { reportReadyMs: ready - start, firstReadMs: end - ready }),
  totalMs: end - start, cpuMs: (used.user + used.system) / 1000,
  resultHash: sha256(JSON.stringify(result, (_k, value) => value === report.segments ? segmentHash : value)),
  timelineHash: timelineData ? sha256(JSON.stringify(timelineData)) : null,
}))
