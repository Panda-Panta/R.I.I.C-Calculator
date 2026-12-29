// Run with node scripts/rust-simulation/compare-selftest.mjs.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildReference, hash, mowerOptions, root, writeReport } from './reference.mjs'
import { compareReports, compareResults, readReport, splitReport } from './compare-reports.mjs'
import { measure, once, statistics, validateSample } from './measure.mjs'

const fixture = () => ({
  success: true, segments: [{ start: 0, end: 1, morale: { privateKey: 20 }, efficiencyPercent: { room: 150 } }],
  events: [{ time: 1, type: 'shift-off', operators: ['a', 'b'], moraleBefore: [7, 6] }],
  diagnostics: [{ code: 'example', message: 'text' }], operators: [{ mainWorkHours: 1234.5 }], rooms: [],
  production: { ledger: { balances: { gold: 100 } }, manufacturing: [{ completedItems: 3 }], events: [],
    drones: { stock: 105.5, generated: 10000, consumed: 80 } },
})

test('large-array indexing ignores unrelated keys, quoted punctuation and nested arrays', () => {
  const a = fixture()
  a.inputs = { segments: [], text: '引号"中含有\\],}和[，' }
  a.segments = Array.from({ length: 514 }, (_, i) => ({ end: i, names: ['}], "segments": [', '\\'] }))
  const b = structuredClone(a)
  b.segments[512].end += 1e-6
  const l = splitReport(Buffer.from(JSON.stringify(a))), r = splitReport(Buffer.from(JSON.stringify(b, null, 2)))
  assert.equal(l.timeline.length, 514)
  assert.deepEqual(r.timeline.batch(256), b.segments.slice(256, 512))
  assert.equal(compareResults(l.report, r.report, [l.timeline, r.timeline]).difference.path, '$.report.segments[512].end')
  assert.equal(splitReport(Buffer.from('{"segments":[  ]}')).timeline.length, 0)
  assert.throws(() => splitReport(Buffer.from('{"inputs":{"segments":[]}}')))
})

test('object order and signed zero do not affect business results', () => {
  const a = fixture(), b = fixture()
  b.segments[0].start = -0
  b.diagnostics[0] = { message: 'text', code: 'example' }
  assert.equal(compareResults(a, b).exactValues, true)
  assert.equal(compareResults(a, b).maxAbsError, 0)
})

test('field-specific tolerances, maximum error and first failure are independent', () => {
  const a = fixture(), b = fixture()
  b.events[0].moraleBefore[0] += 1e-10
  b.segments[0].morale.privateKey += 1e-10
  b.segments[0].efficiencyPercent.room += 1e-10
  b.production.drones.generated += 1e-8
  const small = compareResults(a, b)
  assert.equal(small.equal, true)
  assert.equal(small.exactValues, false)
  assert.equal(small.maxErrorPath, '$.report.production.drones.generated')
  assert.equal(small.numericDifferences, 4)
  b.segments[0].end += 2e-9
  b.operators[0].mainWorkHours += 0.25
  const large = compareResults(a, b)
  assert.equal(large.difference.reason, 'tolerance')
  assert.equal(large.difference.path, '$.report.segments[0].end')
  assert.equal(large.maxAbsError, 0.25)
  assert.equal(large.maxErrorPath, '$.report.operators[0].mainWorkHours')
  assert.equal(large.firstBySection.operators.path, large.maxErrorPath)
})

test('discrete differences, missing fields, order, diagnostics and distinct nonfinite values fail', () => {
  for (const mutate of [
    r => { r.production.ledger.balances.gold += 1e-11 },
    r => { r.production.manufacturing[0].completedItems += 1e-11 },
    r => { r.production.drones.consumed += 1e-11 },
    r => { r.success = false },
    r => { r.events[0].type = 'shift-on' },
    r => { r.extra = null },
    r => { r.diagnostics[0].message = 'different' },
    r => { r.events[0].operators.reverse() },
    r => { r.events.push(r.events[0]) },
    r => { r.segments[0].end = Infinity },
    r => { r.segments[0].morale.privateKey = NaN },
  ]) {
    const a = fixture(), b = fixture()
    mutate(b)
    for (const result of [compareResults(a, b), compareResults(b, a)]) {
      assert.ok(result.difference)
      assert.ok(!JSON.stringify(result).includes('privateKey'))
    }
  }
})

test('only continuous drone generation may round within a spendable whole-drone boundary', () => {
  const a = fixture(), b = fixture()
  a.production.drones.stock = 20 - 1e-8 - 1e-10
  b.production.drones.stock = 20 - 1e-8 + 1e-10
  assert.equal(compareResults(a, b).difference.reason, 'discrete')
  b.production.drones.stock = 20 - 1e-8 - 2e-10
  assert.equal(compareResults(a, b).difference, null)
})

test('speedup statistics use the median of paired ratios', () => {
  const rows = [[12, 3], [30, 40], [20, 10], [6, 2]].map(([a, b]) =>
    ({ reference: { engineMs: a }, rust: { engineMs: b } }))
  assert.deepEqual(statistics(rows, 'engineMs'), {
    referenceMedianMs: 16, rustMedianMs: 6.5, faster: 3,
    pairedMedianSpeedup: 2.5, speedups: [4, .75, 2, 3],
  })
})

test('benchmark rejects a truncated or invalid measurement', () => {
  const expected = { success: true, elapsedHours: 96, observedHours: 72, events: 27,
    segments: 770, operators: 5, rooms: 3, productionEvents: 518 }
  const run = patch => validateSample({ wallMs: 100, text: JSON.stringify({ ...expected, engineMs: 50, ...patch }) }, 'test', expected)
  assert.deepEqual(run({}), { wallMs: 100, engineMs: 50 })
  for (const patch of [{ success: false }, { segments: 0 }, { productionEvents: 0 }, { observedHours: 24 }, { engineMs: -1 }]) {
    assert.throws(() => run(patch))
  }
})

test('unchanged TS reference agrees on all input envelopes and serial cold/warm runs', async () => {
  const base = join(root, 'artifacts')
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, 'reference-check-'))
  const paths = []
  const path = name => {
    const file = join(dir, name)
    paths.push(file)
    return file
  }
  try {
    const bundle = path('reference.mjs')
    await buildReference(root, bundle)
    const raw = fileURLToPath(new URL('./minimal.json', import.meta.url))
    const source = readFileSync(raw, 'utf8')
    const { importMowerJson } = await import(pathToFileURL(bundle).href)
    const workspace = importMowerJson(source), options = mowerOptions()
    const command = fileURLToPath(new URL('./reference.mjs', import.meta.url))
    const side = { name: 'reference', command: process.execPath, args: [command, '--bundle', bundle, '--input', raw] }
    const original = path('original.json')
    once(side, ['--output', original])
    const reference = readReport(original)
    assert.equal(reference.summary.success, true)
    assert.ok(reference.summary.segments > 0 && reference.summary.productionEvents > 0)
    assert.ok(reference.report.operators.some(o => o.substituteWorkHours > 0))
    const envelopes = [
      { workspace: JSON.parse(source), options }, { workspace, options, assumptions: {} },
      { workspace, options: { engine: 'simulation', simulationOptions: options, simulationAssumptions: {} } },
      { workspace: JSON.parse(source), options: { engine: 'simulation', simulationOptions: options } },
    ]
    for (const [i, input] of envelopes.entries()) {
      const request = path(i + '.json'), report = path(i + '-report.json')
      writeFileSync(request, JSON.stringify(input))
      once({ ...side, args: [...side.args.slice(0, -1), request] }, ['--output', report])
      assert.ok(compareReports(reference, readReport(report)).exactValues)
    }
    const changed = JSON.parse(readFileSync(original, 'utf8'))
    changed.segments[257].end += 2e-9
    const fault = path('fault.json')
    writeReport(fault, changed)
    assert.equal(compareReports(reference, readReport(fault)).difference.path, '$.report.segments[257].end')
    assert.throws(() => writeReport(fault, changed), { code: 'EEXIST' })
    const rounds = { cold: 1, preheat: 1, warm: 2 }
    const run = await measure({ reference: side, control: side },
      { reference: reference.summary, control: reference.summary }, rounds, () => assert.equal(hash(readFileSync(raw)), hash(source)))
    assert.deepEqual(run.samples.map(r => r.phase), ['cold', 'preheat', 'warm', 'warm'])
    assert.deepEqual(run.samples.at(-1).order, ['control', 'reference'])
    assert.equal(run.statistics.warm.rounds, 2)
    assert.ok(run.statistics.cold.engine.referenceMedianMs > 0)
  } finally {
    for (const file of paths) {
      try { unlinkSync(file) } catch (e) { if (e.code !== 'ENOENT') throw e }
    }
    rmdirSync(dir)
  }
})
