// Build only the original TS reference. The native side is a prebuilt,
// standalone executable that receives the identical JSON file.
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { cpus } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { buildReference, epochMs, hash, inputKind, mowerOptions, root, workerDefaults } from './reference.mjs'
import { compareReports, readReport } from './compare-reports.mjs'
import { measure, once } from './measure.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const string = { type: 'string' }, boolean = { type: 'boolean' }
const { values: args } = parseArgs({ options: {
  input: string, out: string, exe: string, 'reference-root': string,
  hours: string, warmup: string, segments: string, 'max-events': string,
  cold: string, warm: string, preheat: string, 'allow-incomplete': boolean,
  'keep-reports': boolean, 'reference-only': boolean, 'diff-only': boolean, help: boolean,
} })
if (args.help) {
  console.log('node scripts/rust-simulation/compare.mjs --input <JSON> --out <new-dir>\n' +
    '  [--exe <riic-simulator>] [--reference-root <tree>] [--reference-only] [--diff-only]\n' +
    '  [--cold 2] [--warm 4] [--preheat 1] [--allow-incomplete] [--keep-reports]\n' +
    '  [--hours 336] [--warmup 24] [--segments true|false] [--max-events 200000]\n' +
    'Inputs: simulation worker message, {workspace,options,assumptions}, or Mower JSON.\n' +
    'First compare full reports. Benchmarks then recompute them without file export.\n' +
    'Cold starts new processes. Warm reuses one process per engine. Both alternate serially.\n' +
    '--keep-reports retains raw reports including private data. Use a private output directory.')
  process.exit(0)
}
if (!args.input || !args.out) throw new Error('Required: --input and --out')
if (args.segments !== undefined && !['true', 'false'].includes(args.segments)) throw new Error('Use --segments true or false')

function number(key, fallback, min, integer = true) {
  const n = args[key] === undefined ? fallback : Number(args[key])
  if (!Number.isFinite(n) || n < min || (integer && !Number.isSafeInteger(n))) throw new Error('Invalid --' + key)
  return n
}
const rounds = {
  cold: args['diff-only'] ? 0 : number('cold', 2, 0),
  warm: args['diff-only'] ? 0 : number('warm', 4, 0),
}
rounds.preheat = rounds.warm ? number('preheat', 1, 1) : 0
const out = resolve(args.out)
const exe = resolve(args.exe ?? join(root, 'rust/simulator/target/release/riic-simulator' + (process.platform === 'win32' ? '.exe' : '')))
const bundle = join(out, 'reference.mjs')
const temporary = []
const fileHash = path => hash(readFileSync(path))

// Do not pass TS-imported Mower data to Rust. Without overrides even the
// original byte layout is shared. Any overrides preserve the source format,
// except that raw Mower uses the supported {workspace: raw,options} envelope.
function inputFile() {
  let file = resolve(args.input)
  const raw = readFileSync(file)
  let data
  try { data = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')) } catch { throw new Error('Invalid JSON input') }
  const kind = inputKind(data)
  const overrides = {}
  if (args.hours !== undefined) overrides.sampleHours = number('hours', 0, Number.MIN_VALUE, false)
  if (args.warmup !== undefined) overrides.warmupHours = number('warmup', 0, 0, false)
  if (args.segments !== undefined) overrides.recordSegments = args.segments === 'true'
  if (args['max-events'] !== undefined) overrides.maxEvents = number('max-events', 0, 1)
  const options = kind === 'worker' ? data.options.simulationOptions : data.options
  if (options?.fastScreening || options?.experimentalDisableIdealWake) throw new Error('Use full simulation options')
  if (Object.keys(overrides).length) {
    if (kind === 'mower') data = { workspace: data, options: mowerOptions(), assumptions: {} }
    const target = kind === 'worker' ? (data.options.simulationOptions ??= workerDefaults()) : (data.options ??= {})
    Object.assign(target, overrides)
    file = join(out, 'input.json')
    writeFileSync(file, JSON.stringify(data), { flag: 'wx' })
    temporary.push(file)
  }
  const evidence = { kind, raw: hash(raw), effective: fileHash(file), overrides }
  const check = () => {
    if (fileHash(file) !== evidence.effective || (temporary.includes(file) && fileHash(args.input) !== evidence.raw)) {
      throw new Error('Input changed during comparison')
    }
  }
  return { file, evidence, check }
}

function rustSources() {
  // Hash the local crate separately. Only the executable hash identifies the
  // bytes actually run; do not infer that an arbitrary --exe came from here.
  const crate = join(root, 'rust/simulator')
  const sources = readdirSync(join(crate, 'src'), { recursive: true }).filter(p => p.endsWith('.rs') || p.endsWith('.txt'))
  const files = ['Cargo.toml', 'Cargo.lock',
    '../../src/data/operators.generated.json', '../../src/data/riic-term-evidence.json',
    ...sources.map(p => 'src/' + p.replaceAll('\\', '/')).sort()]
  return hash(JSON.stringify(files.map(p => [p, fileHash(join(crate, p))])))
}

function validate(sides, input) {
  const outputs = {}
  for (const [name, side] of Object.entries(sides)) {
    const path = join(out, name + '.json')
    if (!args['keep-reports']) temporary.push(path)
    const { wallMs } = once(side, ['--output', path])
    input.check()
    outputs[name] = { path, wallMs }
  }
  const reports = {}, loaded = {}
  for (const [name, output] of Object.entries(outputs)) {
    loaded[name] = readReport(output.path)
    reports[name] = { ...loaded[name].summary, exportWallMs: output.wallMs }
  }
  const reference = loaded.reference.report
  const { assumptions, inputs } = reference
  const config = {
    epochMs, sampleHours: assumptions.sampleHours, warmupHours: assumptions.warmupHours,
    maxStepHours: assumptions.maxStepHours, maxEvents: inputs.options.maxEvents ?? 200000, warmupModel: assumptions.warmupModel,
    schedulingModel: assumptions.schedulingModel, recordSegments: !!inputs.options.recordSegments,
    inventorySize: inputs.options.operatorInventory?.length, seed: reference.production?.assumptions.seed,
    outputMode: reference.production?.assumptions.outputMode, droneTarget: reference.production?.assumptions.droneTarget,
  }
  const comparison = loaded.rust ? compareReports(loaded.reference, loaded.rust) : undefined
  const complete = Object.values(reports).every(r => r.success === true && r.productionSuccess !== false)
  const ok = comparison?.equal !== false && (complete || !!args['allow-incomplete'])
  return { ok, complete, config, comparison, reports }
}

async function main() {
  const input = inputFile()
  const reference = await buildReference(resolve(args['reference-root'] ?? root), bundle)
  temporary.push(bundle)
  const sides = { reference: {
    name: 'reference', command: process.execPath,
    args: [join(here, 'reference.mjs'), '--bundle', bundle, '--input', input.file],
  } }
  let binary
  if (!args['reference-only']) {
    binary = fileHash(exe)
    sides.rust = { name: 'rust', command: exe, args: ['--input', input.file] }
  }
  const scripts = ['reference.mjs', 'compare.mjs', 'compare-reports.mjs', 'measure.mjs']
  const harness = hash(scripts.map(file => fileHash(join(here, file))).join(''))
  const localRustSources = binary && !args.exe ? rustSources() : undefined
  const validation = validate(sides, input)
  const timings = validation.ok && validation.complete ? await measure(sides, validation.reports, rounds, input.check) : {}
  if (fileHash(bundle) !== reference.bundle || (binary && fileHash(exe) !== binary)) throw new Error('Engine changed during benchmark')
  const evidence = {
    ...validation, referenceOnly: !binary, reference, binary, localRustSources, harness, input: input.evidence,
    node: process.version, platform: process.platform, arch: process.arch, cpu: cpus()[0]?.model,
    rounds, statistics: timings.statistics,
  }
  writeFileSync(join(out, 'comparison.json'), JSON.stringify({ ...evidence, samples: timings.samples }, null, 2) + '\n', { flag: 'wx' })
  console.log(JSON.stringify(evidence))
  if (!validation.ok) process.exitCode = 1
}

mkdirSync(dirname(out), { recursive: true })
mkdirSync(out)
try {
  await main()
} finally {
  for (const file of temporary) {
    try { unlinkSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}
