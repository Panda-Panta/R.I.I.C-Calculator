import type { ScheduleSegment } from '../simulator/scheduleSimulation'

// A contiguous run retains its first snapshot. Each subsequent row contains
// [start, end, ...morale, ...efficiency] in the original property order.
// A change stores the full ordered mapping, preserving removals and reordered slots.
type Slots = Record<string, string>
type SlotChanges = Record<number, Slots>

export interface SegmentRun {
  kind: 'segment-run'
  index: number
  count: number
  first: ScheduleSegment
  work: SlotChanges
  beds: SlotChanges
  values: ArrayBuffer
}

const fields = ['start', 'end', 'occupants', 'bedOccupants', 'morale', 'efficiencyPercent']
export const maxRows = 128
const badRun = () => new Error('产出计算报告传输失败：时间段分块无效')

function plain(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function sameOrder(actual: string[], expected: string[]): boolean {
  if (actual.length !== expected.length) return false
  for (let i = 0; i < expected.length; i++) if (actual[i] !== expected[i]) return false
  return true
}

function sameKeys(value: object, keys: string[]): boolean {
  return sameOrder(Object.keys(value), keys)
}

function canonical(row: ScheduleSegment): boolean {
  return plain(row) && sameKeys(row, fields) && typeof row.start === 'number' && typeof row.end === 'number'
    && plain(row.occupants) && plain(row.bedOccupants) && plain(row.morale) && plain(row.efficiencyPercent)
}

export function layout(row: ScheduleSegment) {
  if (!canonical(row)) return
  const work = Object.keys(row.occupants), beds = Object.keys(row.bedOccupants)
  const morale = Object.keys(row.morale), efficiencies = Object.keys(row.efficiencyPercent)
  if (!work.every(k => typeof row.occupants[k] === 'string') || !beds.every(k => typeof row.bedOccupants[k] === 'string')
    || !morale.every(k => typeof row.morale[k] === 'number') || !efficiencies.every(k => typeof row.efficiencyPercent[k] === 'number')) return
  return { work, beds, morale, efficiencies, width: 2 + morale.length + efficiencies.length }
}

function sameSlots(a: Slots, b: Slots, keys: string[], priorValues?: string[]): boolean {
  if (!sameKeys(b, keys)) return false
  if (priorValues) return priorValues.length === keys.length && sameOrder(Object.values(b), priorValues)
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!
    if (a[key] !== b[key]) return false
  }
  return true
}

// For private worker data, Object.values follows the key order checked by
// packSegmentRun. Ordinary callers can have accessors and keep per-key reads.
function writeColumns(target: Float64Array, at: number, source: Record<string, number>, count: number): boolean {
  const columns = Object.values(source)
  if (columns.length !== count) return false
  for (let i = 0; i < count; i++) {
    const value = columns[i]
    if (typeof value !== 'number') return false
    target[at + i] = value
  }
  return true
}

/** Fall back to the general transport for singletons, sparse or extended data. */
export function packSegmentRun(
  rows: ScheduleSegment[], index: number, budget: number,
  changeCost: (offset: number, slots: Slots, budget: number) => number,
  workerOwned = false,
): SegmentRun | undefined {
  const first = rows[index]!
  const keys = layout(first)
  if (!keys) return
  const { morale, efficiencies, width } = keys
  const work: SlotChanges = {}, beds: SlotChanges = {}
  let workValues = workerOwned ? Object.values(first.occupants) : undefined
  let bedValues = workerOwned ? Object.values(first.bedOccupants) : undefined
  const limit = Math.min(rows.length, index + maxRows)
  let end = index + 1
  while (end < limit) {
    const row = rows[end]!, last = rows[end - 1]!
    budget -= width * Float64Array.BYTES_PER_ELEMENT
    if (budget < 0 || !canonical(row) || !sameKeys(row.morale, morale) || !sameKeys(row.efficiencyPercent, efficiencies)) break
    const workChanged = !sameSlots(last.occupants, row.occupants, keys.work, workValues)
    const bedsChanged = !sameSlots(last.bedOccupants, row.bedOccupants, keys.beds, bedValues)
    if (workChanged) {
      keys.work = Object.keys(row.occupants)
      if (!keys.work.every(k => typeof row.occupants[k] === 'string')) break
      if (workerOwned) workValues = Object.values(row.occupants)
      budget -= changeCost(end - index, row.occupants, budget)
    }
    if (bedsChanged) {
      keys.beds = Object.keys(row.bedOccupants)
      if (!keys.beds.every(k => typeof row.bedOccupants[k] === 'string')) break
      if (workerOwned) bedValues = Object.values(row.bedOccupants)
      budget -= changeCost(end - index, row.bedOccupants, budget)
    }
    if (budget < 0) break
    if (workChanged) work[end - index] = row.occupants
    if (bedsChanged) beds[end - index] = row.bedOccupants
    end++
  }
  if (end <= index + 1) return
  const values = new Float64Array((end - index - 1) * width)
  let at = 0
  for (let i = index + 1; i < end; i++) {
    const row = rows[i]!
    values[at++] = row.start
    values[at++] = row.end
    if (workerOwned) {
      if (!writeColumns(values, at, row.morale, morale.length)) return
      at += morale.length
      if (!writeColumns(values, at, row.efficiencyPercent, efficiencies.length)) return
      at += efficiencies.length
      continue
    }
    for (const k of morale) {
      const v = row.morale[k]
      if (typeof v !== 'number') return
      values[at++] = v
    }
    for (const k of efficiencies) {
      const v = row.efficiencyPercent[k]
      if (typeof v !== 'number') return
      values[at++] = v
    }
  }
  return { kind: 'segment-run', first, index, count: end - index, work, beds, values: values.buffer }
}

type ChargeSlots = (offset: string, entries: number, units: number) => void

function validChanges(changes: SlotChanges, count: number, charge?: ChargeSlots): boolean {
  if (!plain(changes)) return false
  for (const key of Object.keys(changes)) {
    const offset = Number(key), slots = changes[offset]
    if (!Number.isInteger(offset) || offset <= 0 || offset >= count || String(offset) !== key
      || !plain(slots)) return false
    if (!charge) {
      if (!Object.values(slots).every(v => typeof v === 'string')) return false
      continue
    }
    // Structured-cloned maps have ordinary properties. Count UTF-16 units
    // while checking the values, without making a second array of strings.
    const keys = Object.keys(slots)
    let units = 0
    for (const slot of keys) {
      const id = slots[slot]
      if (typeof id !== 'string') return false
      units += slot.length + id.length
    }
    charge(key, keys.length, units)
  }
  return true
}

// Every packed row has the same ordered numeric keys. Start with a fresh
// spread of the previous snapshot and only assign columns that changed.
// The first numeric row has no predecessor in the buffer, so write it in full.
function restoreColumns(next: Record<string, number>, keys: string[], values: Float64Array, at: number, width: number) {
  if (at < width) {
    for (let i = 0; i < keys.length; i++) next[keys[i]!] = values[at + i]!
    return
  }
  for (let i = 0; i < keys.length; i++, at++) {
    const value = values[at]!
    if (!Object.is(value, values[at - width])) next[keys[i]!] = value
  }
}

/** Check the complete block before acknowledging it, even for on-demand reports. */
export function validateSegmentRun(length: number, next: number, run: SegmentRun, charge?: ChargeSlots) {
  const { index, count, values, first } = run
  const keys = layout(first)
  if (!keys || index !== next || !Number.isSafeInteger(count) || count < 2 || count > maxRows
    || index + count > length || !(values instanceof ArrayBuffer)
    || values.byteLength !== (count - 1) * keys.width * Float64Array.BYTES_PER_ELEMENT) throw badRun()
  if (!validChanges(run.work, count, charge) || !validChanges(run.beds, count, charge)) throw badRun()
  return keys
}

/** Recreate independent snapshots, including -0, NaN and all time boundaries. */
export function appendSegmentRun(rows: unknown[], next: number, run: SegmentRun): void {
  const keys = validateSegmentRun(rows.length, next, run)
  const { index, count, values, first } = run
  let work = first.occupants, beds = first.bedOccupants
  let morale = first.morale, efficiencyPercent = first.efficiencyPercent
  const numbers = new Float64Array(values)
  let at = 0
  for (let i = 0; i < count; i++) {
    if (Object.prototype.hasOwnProperty.call(rows, index + i)) throw badRun()
    if (i === 0) {
      rows[index] = first
      continue
    }
    if (Object.prototype.hasOwnProperty.call(run.work, i)) work = run.work[i]!
    if (Object.prototype.hasOwnProperty.call(run.beds, i)) beds = run.beds[i]!
    const start = numbers[at++]!, end = numbers[at++]!
    morale = { ...morale }
    restoreColumns(morale, keys.morale, numbers, at, keys.width)
    at += keys.morale.length
    efficiencyPercent = { ...efficiencyPercent }
    restoreColumns(efficiencyPercent, keys.efficiencies, numbers, at, keys.width)
    at += keys.efficiencies.length
    rows[index + i] = { start, end, occupants: { ...work }, bedOccupants: { ...beds }, morale, efficiencyPercent }
  }
}
