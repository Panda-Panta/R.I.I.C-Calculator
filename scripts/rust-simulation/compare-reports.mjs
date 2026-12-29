// Compare the public JSON reports produced by two independent executables.
// Never use reference intermediates, schedules or reports as simulator inputs.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { counts, hash } from './reference.mjs'

// Avoid including roster names, group keys and diagnostic text in differences.
function describe(value) {
  if (typeof value === 'string') return 'string#' + hash(value).slice(0, 12)
  if (Array.isArray(value)) return 'array(' + value.length + ')'
  if (value && typeof value === 'object') return 'object'
  return Object.is(value, -0) ? '-0' : String(value)
}

const fields = new Set((
  'report error success assumptions production receptionClues inputs options schedule ' +
  'operators rooms teams events segments diagnostics shiftDeferrals occupants bedOccupants ' +
  'type code message drones generated stock overflow consumed ledger sample opening closing ' +
  'balances delta inflows outflows net exp gold lmd drone fragment orundum orirock device amount completed ' +
  'manufacturing trading completedItems completedOrders pendingItems collectedOrders backupIndex order orderId roomId ' +
  'operatorId collectedItems sampleCompletedItems sampleCompletedByProduct recycle entries appliedReasons ' +
  'sourceWorkspace mainPlan facilities slots policy level source assumptions config inventoryMode productionWeights ' +
  'schemaVersion engine occupants dorms facilityId initial schedule roomType operatorName keys role strategy product ' +
  'teams operators orderedCandidates roster assignments validation slotIndex groupBindings mainPlan backupPlans ' +
  'runOrderMode seed sampleHours warmupHours maxStepHours collectionIntervalHours droneTarget outputMode ' +
  'workPositionChanges defaultsApplied positions primaryOperatorId'
).split(' '))

export const tolerance = { absolute: 1e-9, relative: 1e-12 }

// Default to exact comparison for identifiers, counts, resource balances,
// inputs, assumptions and unknown fields. Only integrated values can drift.
const continuous = new Set((
  'elapsedHours observedHours time start end startedAt completedAt blockedAt resolvedAt ' +
  'initialMorale finalMorale mainWorkHours substituteWorkHours workHours exhaustedHours restHours idleHours ' +
  'permanentPrimaryOccupancyHours workFraction workRestRatio averageEfficiencyPercent efficiencyPercentHours ' +
  'occupiedHours hours fraction blockedHours blockedMaterialHours remainingBaseHours remainingBaseMinutes progress'
).split(' '))
const maps = new Set(['morale', 'moraleBefore', 'moraleAfter', 'efficiencyPercent'])
const workLoss = new Set(['product-switch-cancelled-work', 'product-switch-drone-loss', 'unused-drone-base-minutes'])

function floating(path, parent, a, b) {
  const key = path.at(-1), group = path.at(-2)
  if (path[0] !== 'report' || path[1] === 'inputs' || path.includes('assumptions')) return false
  if (continuous.has(key) || maps.has(group)) return true
  if (path[1] !== 'production') return false
  if (key === 'amount') return workLoss.has(parent.type)
  if (group === 'drones' && (key === 'generated' || key === 'overflow')) return true
  // Drone generation is continuous. The number available to spend is discrete
  // and uses the same rounding boundary as productionTimeline.nativeDroneCount.
  if ((group === 'drones' && key === 'stock') ||
      (key === 'drone' && ['balances', 'opening', 'closing'].includes(group))) {
    return Math.floor(a + 1e-8) === Math.floor(b + 1e-8)
  }
  return key === 'drone' && (group === 'inflows' || group === 'net' ||
    (group === 'delta' && a >= 0 && b >= 0))
}

export function closeNumber(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) &&
    Math.abs(a - b) <= tolerance.absolute + tolerance.relative * Math.max(Math.abs(a), Math.abs(b))
}

// Compare in-memory objects or corresponding batches from two long timelines.
export function compareResults(left, right, timelines) {
  const path = ['report']
  const location = () => '$' + path.map(k => typeof k === 'number' ? '[' + k + ']' :
    '.' + (fields.has(k) || continuous.has(k) || maps.has(k) ? k : describe(k))).join('')
  let difference = null, maxAbsError = 0, maxErrorPath = null, numericDifferences = 0, failures = 0
  const sections = new Map()
  function fail(a, b, reason) {
    failures++
    const name = fields.has(path[1]) ? path[1] : 'other'
    const section = name === 'production' && fields.has(path[2]) ? name + '.' + path[2] : name
    if (!sections.has(section)) {
      const first = { path: location(), left: describe(a), right: describe(b), reason }
      sections.set(section, first)
      difference ??= first
    }
  }
  function visit(a, b, parent) {
    if (a === b || Object.is(a, b)) return
    if (typeof a === 'number' && typeof b === 'number') {
      if (!Number.isFinite(a) || !Number.isFinite(b)) return fail(a, b, 'nonfinite')
      const delta = Math.abs(a - b)
      numericDifferences++
      if (delta > maxAbsError) {
        maxAbsError = delta
        maxErrorPath = location()
      }
      if (!floating(path, parent, a, b)) return fail(a, b, 'discrete')
      if (!closeNumber(a, b)) fail(a, b, 'tolerance')
      return
    }
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) {
      return fail(a, b, 'value')
    }
    if (Array.isArray(a)) {
      if (a.length !== b.length) fail(a, b, 'length')
      for (let i = 0; i < Math.min(a.length, b.length); i++) {
        if (a[i] === b[i]) continue
        path.push(i)
        visit(a[i], b[i], a)
        path.pop()
      }
      return
    }
    // Match own keys, irrespective of serialization order. Missing and null
    // remain distinct. In particular, do not silently discard input fields.
    for (const key of Object.keys(a)) {
      if (!Object.hasOwn(b, key)) {
        path.push(key)
        fail(a[key], undefined, 'missing')
        path.pop()
      } else if (a[key] !== b[key]) {
        path.push(key)
        visit(a[key], b[key], a)
        path.pop()
      }
    }
    for (const key of Object.keys(b)) {
      if (Object.hasOwn(a, key)) continue
      path.push(key)
      fail(undefined, b[key], 'extra')
      path.pop()
    }
  }
  visit(left, right)
  if (timelines) {
    path.push('segments')
    const [a, b] = timelines
    if (a.length !== b.length) fail(a.length, b.length, 'length')
    for (let i = 0; i < Math.max(a.length, b.length); i += 256) {
      const l = a.batch(i), r = b.batch(i)
      for (let j = 0; j < Math.min(l.length, r.length); j++) {
        path.push(i + j)
        visit(l[j], r[j], l)
        path.pop()
      }
    }
  }
  return {
    equal: !difference, exactValues: !difference && !numericDifferences, tolerance, numericDifferences,
    maxAbsError: Number.isFinite(maxAbsError) ? maxAbsError : 'Infinity', maxErrorPath,
    failures, difference, firstBySection: Object.fromEntries(sections),
  }
}

// Index byte ranges for the top-level segments array, ignoring quoted braces,
// escaped quotes and similarly named fields in nested user data. All actual
// decoding is left to JSON.parse, including the nested objects within each row.
// Keeping two decoded 60-day timelines alive at once can exhaust the JS heap.
export function splitReport(bytes) {
  let depth = 0, quoted = false, quoteStart, key, start, end
  const offsets = []
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i]
    if (quoted) {
      if (c === 92) i++ // escaped character
      else if (c === 34) {
        quoted = false
        if (depth === 1) key = bytes.toString('utf8', quoteStart, i)
      }
    } else if (c === 34) {
      quoted = true
      quoteStart = i + 1
    } else if (c === 91 || c === 123) {
      if (depth === 1 && c === 91 && key === 'segments') {
        if (start !== undefined) throw new Error('Duplicate segments array')
        start = i + 1
        offsets.push(start)
      }
      depth++
    } else if (c === 93 || c === 125) {
      if (depth === 2 && c === 93 && start !== undefined && end === undefined) {
        end = i
        if (offsets.length > 1 || bytes.toString('utf8', start, i).trim()) offsets.push(i + 1)
      }
      depth--
    } else if (c === 44 && depth === 2 && start !== undefined && end === undefined) {
      offsets.push(i + 1)
    }
  }
  if (end === undefined) throw new Error('Missing segments array')
  const report = JSON.parse(bytes.toString('utf8', 0, start) + bytes.toString('utf8', end))
  const length = offsets.length - 1
  function batch(i) {
    if (i >= length) return []
    const limit = Math.min(i + 256, length)
    const rows = JSON.parse('[' + bytes.toString('utf8', offsets[i], offsets[limit] - 1) + ']')
    if (rows.length !== limit - i) throw new Error('Invalid timeline row count')
    return rows
  }
  return { report, timeline: { length, batch } }
}

export function readReport(path) {
  const bytes = readFileSync(path)
  const { report, timeline } = splitReport(bytes)
  const summary = {
    hash: hash(bytes), bytes: bytes.length, ...counts(report), segments: timeline.length,
    productionSuccess: report.production?.success, diagnostics: report.diagnostics?.map(d => d.code),
  }
  return { report, timeline, summary }
}

export function compareReports(reference, candidate) {
  return {
    byteEqual: reference.summary.hash === candidate.summary.hash,
    ...compareResults(reference.report, candidate.report, [reference.timeline, candidate.timeline]),
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [left, right] = process.argv.slice(2)
  if (!left || !right) throw new Error('Usage: node compare-reports.mjs <reference.json> <candidate.json>')
  const result = compareReports(readReport(left), readReport(right))
  console.log(JSON.stringify(result))
  if (!result.equal) process.exitCode = 1
}
