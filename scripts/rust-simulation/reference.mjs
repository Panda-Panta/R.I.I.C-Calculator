// Independent TS reference. Rust receives only the original input document.
// This adapter mirrors calculationBridge's worker defaults before calling
// the unmodified schedule bridge (including validation and compilation).
import { createHash } from 'node:crypto'
import { existsSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'

export const root = fileURLToPath(new URL('../../', import.meta.url))
export const hash = data => createHash('sha256').update(data).digest('hex')
export const epochMs = Date.UTC(2026, 0, 1)

export async function buildReference(tree, path) {
  const oracle = existsSync(join(tree, 'scripts/rust-simulation/tsReferenceBridge.ts'))
    ? './scripts/rust-simulation/tsReferenceBridge' : './src/workbench/scheduleSimulationBridge'
  const require = createRequire(import.meta.url)
  const esbuild = require(require.resolve('esbuild', { paths: [require.resolve('vite')] }))
  const { outputFiles, metafile } = await esbuild.build({
    absWorkingDir: tree, bundle: true, platform: 'node', format: 'esm', write: false, metafile: true,
    stdin: { resolveDir: tree, contents:
      `export { runScheduleSimulationBridge } from '${oracle}'\n` +
      "export { importMowerJson } from './src/workbench/compat/mowerJson'" },
  })
  const paths = Object.keys(metafile.inputs).filter(p => p !== '<stdin>').sort()
  if (paths.includes('src/workbench/rustSimulation.ts')) throw new Error('TypeScript reference imported the Rust runtime')
  const source = hash(JSON.stringify(paths.map(p => [p, hash(readFileSync(resolve(tree, p)))])))
  const bytes = outputFiles[0].contents
  writeFileSync(path, bytes, { flag: 'wx' })
  return { source, bundle: hash(bytes), esbuild: esbuild.version }
}

export function inputKind(data) {
  if (!data.workspace) return 'mower'
  if (data.options?.engine === 'simulation') return 'worker'
  if (data.options?.engine || data.options?.simulationOptions) throw new Error('Worker input must specify engine=simulation')
  return data.workspace.mainPlan ? 'bridge' : 'wrapped-mower'
}

export function mowerOptions() {
  return { sampleHours: 72, warmupHours: 24, maxStepHours: .25, warmupModel: 'hourly', recordSegments: true,
    production: { outputMode: 'potential', runOrderMode: 'ideal', droneTarget: 'none', seed: 42 } }
}

export function workerDefaults() {
  return { sampleHours: 168, warmupHours: 72, warmupModel: 'hourly' }
}

function simulate(engine, data, text) {
  const kind = inputKind(data)
  let { workspace, options = {}, assumptions = {} } = data
  if (kind === 'mower') {
    workspace = engine.importMowerJson(text)
    options = mowerOptions()
    assumptions = {}
  } else if (!workspace.mainPlan) {
    workspace = engine.importMowerJson(JSON.stringify(workspace))
  }
  if (kind === 'worker') {
    if (options.baseConfig?.productionWeights && !workspace.productionWeights) {
      workspace = { ...workspace, productionWeights: options.baseConfig.productionWeights }
    }
    const simulation = options.simulationOptions ?? workerDefaults()
    assumptions = options.simulationAssumptions ?? {}
    options = {
      ...simulation, jayeElite0: options.jayeElite0 ?? simulation.jayeElite0 ?? options.baseConfig?.jayeElite0,
      production: simulation.production ?? { outputMode: 'potential', runOrderMode: 'ideal', droneTarget: 'gold' },
      recordSegments: simulation.recordSegments ?? true,
    }
  }
  const { report } = engine.runScheduleSimulationBridge(workspace, options, assumptions)
  if (!report) throw new Error('Reference rejected this input before producing a report')
  return report
}

export function counts(report) {
  return {
    success: report.success, elapsedHours: report.elapsedHours, observedHours: report.observedHours,
    events: report.events?.length, segments: report.segments.length, operators: report.operators?.length,
    rooms: report.rooms?.length, productionEvents: report.production?.events?.length ?? 0,
  }
}

function finite(_key, value) {
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Non-finite reference report value')
  return value
}

// The 60-day timeline may exceed V8's maximum single string length. Write
// complete rows in batches; all fields use the ordinary JSON wire format.
export function writeReport(path, report) {
  const file = openSync(path, 'wx')
  try {
    const { segments, ...rest } = report
    writeFileSync(file, JSON.stringify(rest, finite).slice(0, -1) + ',"segments":[')
    for (let i = 0; i < segments.length; i += 256) {
      const chunk = JSON.stringify(segments.slice(i, i + 256), finite)
      writeFileSync(file, (i ? ',' : '') + chunk.slice(1, -1))
    }
    writeFileSync(file, ']}\n')
  } finally {
    closeSync(file)
  }
}

async function main() {
  const string = { type: 'string' }
  const { values } = parseArgs({ options: { bundle: string, input: string, output: string,
    'reference-root': string, bench: { type: 'boolean' }, server: { type: 'boolean' } } })
  if (!values.input || !!values.output === !!values.bench || (values.server && !values.bench)) {
    throw new Error('Use --input <path> --output <new-file> or --input <path> --bench [--server]')
  }
  let path = values.bundle, temp
  if (!path) {
    const dir = values.output ? dirname(resolve(values.output)) : join(root, 'artifacts')
    mkdirSync(dir, { recursive: true })
    temp = mkdtempSync(join(dir, 'reference-'))
    path = join(temp, 'engine.mjs')
    await buildReference(resolve(values['reference-root'] ?? root), path)
  }
  let engine
  try {
    engine = await import(pathToFileURL(path).href)
  } finally {
    if (temp) { unlinkSync(path); rmdirSync(temp) }
  }
  Date.now = () => epochMs
  const run = () => {
    const text = readFileSync(values.input, 'utf8').replace(/^\uFEFF/, '')
    const data = JSON.parse(text)
    const start = performance.now()
    const report = simulate(engine, data, text)
    const engineMs = performance.now() - start
    if (values.bench) {
      console.log(JSON.stringify({ engineMs, ...counts(report) }))
    } else {
      if (!isDeepStrictEqual(data, JSON.parse(text))) throw new Error('Reference changed its input')
      writeReport(values.output, report)
    }
  }
  if (values.server) {
    for await (const line of createInterface({ input: process.stdin })) {
      if (line !== 'run') throw new Error('Expected run')
      run()
    }
  } else run()
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main()
