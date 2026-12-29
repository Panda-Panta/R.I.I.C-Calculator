import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { performance } from 'node:perf_hooks'
import { closeNumber } from './compare-reports.mjs'

// The parent times externally visible wall time. Engine time comes only
// from the process doing the work. No JS code executes inside Rust.
export function once(side, args) {
  const argv = [...side.args, ...args]
  const start = performance.now()
  const child = spawnSync(side.command, argv, { encoding: 'utf8', windowsHide: true })
  const wallMs = performance.now() - start
  if (child.error) throw child.error
  if (child.status !== 0) throw new Error(side.name + ' failed (' + (child.status ?? child.signal) +
    '). Run its CLI directly with the same input to inspect private diagnostics.')
  return { text: child.stdout, wallMs }
}

function server(side) {
  const child = spawn(side.command, [...side.args, '--bench', '--server'], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let failure
  child.on('error', e => { failure = e })
  child.stdin.on('error', e => { failure = e })
  const done = new Promise(resolve => child.once('close', resolve))
  return {
    async run() {
      const start = performance.now()
      child.stdin.write('run\n')
      const line = await lines.next()
      const wallMs = performance.now() - start
      if (line.done) throw failure ?? new Error(side.name + ' exited before returning a measurement')
      return { text: line.value, wallMs }
    },
    async close() {
      child.stdin.end()
      const status = await done
      if (failure) throw failure
      if (status !== 0) throw new Error(side.name + ' server failed (' + status + ')')
    },
  }
}

export function validateSample({ text, wallMs }, side, expected) {
  let row
  try { row = JSON.parse(text) } catch { throw new Error(side + ' returned invalid benchmark JSON') }
  for (const key of ['success', 'events', 'segments', 'operators', 'rooms', 'productionEvents']) {
    if (row[key] !== expected[key]) throw new Error(side + ' measured a different ' + key)
  }
  for (const key of ['elapsedHours', 'observedHours']) {
    if (!closeNumber(row[key], expected[key])) throw new Error(side + ' measured a different ' + key)
  }
  if (!Number.isFinite(row.engineMs) || row.engineMs <= 0 || row.engineMs > wallMs + 1) {
    throw new Error(side + ' returned an invalid engine time')
  }
  return { wallMs, engineMs: row.engineMs }
}

function median(xs) {
  const sorted = [...xs].sort((a, b) => a - b)
  const i = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2
}

export function statistics(rows, field) {
  const referenceMedianMs = median(rows.map(row => row.reference[field]))
  if (!rows[0].rust) return { referenceMedianMs }
  const speedups = rows.map(row => row.reference[field] / row.rust[field])
  return {
    referenceMedianMs, rustMedianMs: median(rows.map(row => row.rust[field])),
    pairedMedianSpeedup: median(speedups), faster: speedups.filter(x => x > 1).length, speedups,
  }
}

export async function measure(sides, reports, rounds, checkInput) {
  const names = Object.keys(sides)
  const samples = [], statisticsByPhase = {}
  const servers = {}
  try {
    for (const phase of ['cold', 'preheat', 'warm']) {
      const rows = []
      for (let i = 0; i < rounds[phase]; i++) {
        const order = i % 2 ? [...names].reverse() : names
        const pair = { phase, round: i + 1, order }
        for (const name of order) {
          const side = sides[name]
          if (phase !== 'cold') servers[name] ??= server(side)
          const sample = phase === 'cold' ? once(side, ['--bench']) : await servers[name].run()
          pair[name] = validateSample(sample, name, reports[name])
          checkInput()
        }
        rows.push(pair)
        samples.push(pair)
      }
      if (phase !== 'preheat' && rows.length) {
        statisticsByPhase[phase] = {
          rounds: rows.length, engine: statistics(rows, 'engineMs'), wall: statistics(rows, 'wallMs'),
        }
      }
    }
  } finally {
    await Promise.all(Object.values(servers).map(s => s.close()))
  }
  return { statistics: statisticsByPhase, samples }
}
