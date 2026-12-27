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
const maxRows = 128
const badRun = () => new Error('产出计算报告传输失败：时间段分块无效')

function plain(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function sameKeys(value: object, keys: string[]): boolean {
  const actual = Object.keys(value)
  if (actual.length !== keys.length) return false
  for (let i = 0; i < keys.length; i++) if (actual[i] !== keys[i]) return false
  return true
}

function canonical(row: ScheduleSegment): boolean {
  return plain(row) && sameKeys(row, fields) && typeof row.start === 'number' && typeof row.end === 'number'
    && plain(row.occupants) && plain(row.bedOccupants) && plain(row.morale) && plain(row.efficiencyPercent)
}

function layout(row: ScheduleSegment) {
  if (!canonical(row)) return
  const work = Object.keys(row.occupants), beds = Object.keys(row.bedOccupants)
  const morale = Object.keys(row.morale), efficiencies = Object.keys(row.efficiencyPercent)
  if (!work.every(k => typeof row.occupants[k] === 'string') || !beds.every(k => typeof row.bedOccupants[k] === 'string')
    || !morale.every(k => typeof row.morale[k] === 'number') || !efficiencies.every(k => typeof row.efficiencyPercent[k] === 'number')) return
  return { work, beds, morale, efficiencies, width: 2 + morale.length + efficiencies.length }
}

function sameSlots(a: Slots, b: Slots, keys: string[]): boolean {
  if (!sameKeys(b, keys)) return false
  for (const k of keys) if (a[k] !== b[k]) return false
  return true
}

/** Fall back to the general transport for singletons, sparse or extended data. */
export function packSegmentRun(rows: ScheduleSegment[], index: number, budget: number, changeCost: (offset: number, slots: Slots, budget: number) => number): SegmentRun | undefined {
  const first = rows[index]!
  const keys = layout(first)
  if (!keys) return
  const { morale, efficiencies, width } = keys
  const work: SlotChanges = {}, beds: SlotChanges = {}
  const limit = Math.min(rows.length, index + maxRows)
  let end = index + 1
  while (end < limit) {
    const row = rows[end]!, last = rows[end - 1]!
    budget -= width * Float64Array.BYTES_PER_ELEMENT
    if (budget < 0 || !canonical(row) || !sameKeys(row.morale, morale) || !sameKeys(row.efficiencyPercent, efficiencies)) break
    const workChanged = !sameSlots(last.occupants, row.occupants, keys.work)
    const bedsChanged = !sameSlots(last.bedOccupants, row.bedOccupants, keys.beds)
    if (workChanged) {
      keys.work = Object.keys(row.occupants)
      if (!keys.work.every(k => typeof row.occupants[k] === 'string')) break
      budget -= changeCost(end - index, row.occupants, budget)
    }
    if (bedsChanged) {
      keys.beds = Object.keys(row.bedOccupants)
      if (!keys.beds.every(k => typeof row.bedOccupants[k] === 'string')) break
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

function validChanges(changes: SlotChanges, count: number): boolean {
  if (!plain(changes)) return false
  for (const key of Object.keys(changes)) {
    const offset = Number(key), slots = changes[offset]
    if (!Number.isInteger(offset) || offset <= 0 || offset >= count || String(offset) !== key
      || !plain(slots) || !Object.values(slots).every(v => typeof v === 'string')) return false
  }
  return true
}

/** Recreate independent snapshots, including -0, NaN and all time boundaries. */
export function appendSegmentRun(rows: unknown[], next: number, run: SegmentRun): void {
  const { index, count, values, first } = run
  const keys = layout(first)
  if (!keys || index !== next || !Number.isSafeInteger(count) || count < 2 || count > maxRows
    || index + count > rows.length || !(values instanceof ArrayBuffer)
    || values.byteLength !== (count - 1) * keys.width * Float64Array.BYTES_PER_ELEMENT) throw badRun()
  if (!validChanges(run.work, count) || !validChanges(run.beds, count)) throw badRun()
  let work = first.occupants, beds = first.bedOccupants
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
    const morale = { ...first.morale }, efficiencyPercent = { ...first.efficiencyPercent }
    for (const k of keys.morale) morale[k] = numbers[at++]!
    for (const k of keys.efficiencies) efficiencyPercent[k] = numbers[at++]!
    rows[index + i] = { start, end, occupants: { ...work }, bedOccupants: { ...beds }, morale, efficiencyPercent }
  }
}
