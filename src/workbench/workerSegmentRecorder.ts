import type { ProductionFrame } from '../simulator/productionTimeline'
import type { PackedTimelinePoint } from './timeline/timelineModel'
import type { ScheduleSegment, ScheduleSimulationReport } from '../simulator/scheduleSimulation'
import type { SegmentRecorder } from '../simulator/segmentTimelineIndex'
import { segmentRunSpace, slotChangeCost } from './calculationResultTransport'
import { appendSegmentRun, layout, maxRows, type SegmentRun } from './segmentRun'

type Slots = Record<string, string>
export type RecordedRun = Omit<SegmentRun, 'kind' | 'values'> & {
  keys: NonNullable<ReturnType<typeof layout>>
  numbers: Float64Array
  changes: number[]
}

type Block = RecordedRun & { kind: 'segment-run'; remaining: number }

// Preserve the exact column order, including the explicit recycle override.
// Reuse is local to the last successfully appended row in this same block.
function appendNumbers(block: Block, start: number, end: number, values: number[], frame: ProductionFrame, recycle: number,
  work: Slots | undefined, beds: Slots | undefined, hourly: boolean, sameEfficiency: boolean) {
  const { numbers, keys } = block
  // A wide morale table or frequent moves can reach the wire budget before
  // the row limit. Start a new block while this row is still available.
  let remaining = block.remaining - keys.width * Float64Array.BYTES_PER_ELEMENT
  if (work) remaining -= slotChangeCost(block.count, work, remaining)
  if (beds) remaining -= slotChangeCost(block.count, beds, remaining)
  if (remaining < 0) return false
  block.remaining = remaining
  let at = (block.count - 1) * keys.width
  numbers[at++] = start
  numbers[at++] = end
  if (hourly) {
    numbers.set(values, at)
    at += values.length
    if (sameEfficiency && block.count > 1) {
      const previous = at - keys.width
      numbers.copyWithin(at, previous, previous + keys.efficiencies.length)
      return true
    }
  } else {
    for (let i = 0; i < values.length; i++) {
      const value = values[i]
      if (typeof value !== 'number') return false
      numbers[at++] = value
    }
  }
  let i = 0, seenRecycle = false
  for (const id in frame.evaluations) {
    if (keys.efficiencies[i++] !== id) return false
    const value = frame.evaluations[id]!.efficiencyPercent
    if (typeof value !== 'number') return false
    if (id === 'recycle') seenRecycle = true
    numbers[at++] = id === 'recycle' && frame.config.facilities.recycle ? recycle : value
  }
  if (!seenRecycle && frame.config.facilities.recycle) {
    if (keys.efficiencies[i++] !== 'recycle') return false
    numbers[at++] = recycle
  }
  return i === keys.efficiencies.length
}

function runFor(block: Block): SegmentRun {
  const { kind, first, index, count, work, beds } = block
  const values = block.numbers.slice(0, (count - 1) * block.keys.width).buffer
  return { kind, first, index, count, work, beds, values }
}

/** Private to a single worker job, from simulation until the last ACK. */
export class WorkerSegmentRecorder implements SegmentRecorder {
  readonly readsInputsOnly = true as const
  private rows?: ScheduleSegment[]
  private endpoints: number[] = []
  private deferred?: ScheduleSimulationReport
  private blocks = new Map<number, Block>()
  private block?: Block
  private work: Slots = {}
  private beds: Slots = {}
  private moraleKeys?: string[]
  private hourlyRows?: ScheduleSegment[]
  private lastEvaluations?: ProductionFrame['evaluations']
  private lastRecycle?: number

  beginHourly(rows: ScheduleSegment[]) {
    this.hourlyRows = rows
  }

  record(rows: ScheduleSegment[], start: number, end: number, work: Slots | undefined, beds: Slots | undefined,
    source: Record<string, number>, keys: string[], values: number[] | undefined, frame: ProductionFrame, recycle: number) {
    if (rows !== this.rows) {
      this.rows = rows
      this.blocks = new Map()
      this.deferred = undefined
      this.block = undefined
      this.lastEvaluations = undefined
    }
    if (work) this.work = { ...work }
    if (beds) this.beds = { ...beds }
    const block = this.block
    const hourly = this.hourlyRows === rows
    const override = hourly && frame.config.facilities.recycle ? recycle : undefined
    const sameEfficiency = hourly && frame.evaluations === this.lastEvaluations && Object.is(override, this.lastRecycle)
    if (block && block.count < maxRows && values && this.moraleKeys === keys && values.length === keys.length
      && (!work || Object.values(this.work).every(x => typeof x === 'string'))
      && (!beds || Object.values(this.beds).every(x => typeof x === 'string'))
      && appendNumbers(block, start, end, values, frame, recycle, work && this.work, beds && this.beds, hourly, sameEfficiency)) {
      if (hourly) {
        this.lastEvaluations = frame.evaluations
        this.lastRecycle = override
      }
      if (work || beds) block.changes.push(block.count)
      if (work) block.work[block.count] = this.work
      if (beds) block.beds[block.count] = this.beds
      block.count++
      rows.length++
      return
    }
    // A changed layout can end a block early. Keep spare capacity only for
    // the current block, even when layouts alternate on every sample.
    if (block && block.count < maxRows) block.numbers = block.numbers.slice(0, (block.count - 1) * block.keys.width)
    const morale = { ...source }
    if (values) for (let i = 0; i < keys.length; i++) morale[keys[i]!] = values[i]!
    const efficiencyPercent: Record<string, number> = {}
    for (const id in frame.evaluations) efficiencyPercent[id] = frame.evaluations[id]!.efficiencyPercent
    if (frame.config.facilities.recycle) efficiencyPercent.recycle = recycle
    // Several block headers can travel in a single structured clone, which
    // preserves shared references. The receiver publishes each first row as-is.
    const first = { start, end, occupants: { ...this.work }, bedOccupants: { ...this.beds }, morale, efficiencyPercent }
    const schema = layout(first)
    if (!schema || schema.morale.length !== keys.length || !schema.morale.every((key, i) => keys[i] === key)) {
      this.block = undefined
      rows.push(first)
      return
    }
    this.moraleKeys = keys
    const numbers = new Float64Array((maxRows - 1) * schema.width)
    this.block = { kind: 'segment-run', first, index: rows.length, count: 1, work: {}, beds: {}, keys: schema, numbers, remaining: segmentRunSpace(first), changes: [] }
    this.blocks.set(rows.length, this.block)
    rows.length++
  }

  // A desktop response is already columnar. Keep the same lazy report and
  // sender as local recording, including repacking for smaller chunk budgets.
  adoptRuns(report: ScheduleSimulationReport, runs: RecordedRun[], endpoints: number[]) {
    const rows = report.segments
    this.rows = rows
    this.block = undefined
    this.blocks = new Map()
    for (const run of runs) {
      this.blocks.set(run.index, { ...run, kind: 'segment-run', remaining: 0 })
      rows.length += run.count
    }
    this.finish(report, endpoints)
  }

  // A single deferred array per private report. Public reads, JSON, small
  // messages and structured clones all get ordinary independent snapshots.
  finish(report: ScheduleSimulationReport, endpoints: number[]) {
    const rows = report.segments, blocks = this.blocks
    this.hourlyRows = undefined
    this.lastEvaluations = undefined
    this.deferred = report
    this.endpoints = endpoints
    const publish = (value: ScheduleSegment[]) => {
      Object.defineProperty(report, 'segments', { configurable: true, enumerable: true, writable: true, value })
      if (this.deferred === report) this.deferred = undefined
    }
    Object.defineProperty(report, 'segments', {
      configurable: true, enumerable: true, set: publish,
      get() {
        for (const block of blocks.values()) {
          if (block.count === 1) rows[block.index] = block.first
          else appendSegmentRun(rows, block.index, runFor(block))
        }
        publish(rows)
        return rows
      },
    })
  }

  // Compute the chart directly from the ordered columns. No endpoint maps
  // escape to the UI. Resolve slot changes even on intermediate samples.
  timeline(report: ScheduleSimulationReport) {
    if (report !== this.deferred) return
    const points: (PackedTimelinePoint | ScheduleSegment)[] = []
    const rows = this.rows!
    for (let i = 0; i < rows.length;) {
      const block = this.blocks.get(i)
      if (!block) {
        if (this.endpoints[points.length] === i) points.push(rows[i]!)
        i++
        continue
      }
      const { numbers, keys, first, changes } = block
      const limit = i + block.count
      if (this.endpoints[points.length] === i) points.push(first)
      let endpoint = this.endpoints[points.length]
      if (endpoint !== undefined && endpoint < limit) {
        const moods = new Map<string, number>(), efficiencies = new Map<string, number>()
        for (let j = 0; j < keys.morale.length; j++) moods.set(keys.morale[j]!, j + 2)
        for (let j = 0; j < keys.efficiencies.length; j++) efficiencies.set(keys.efficiencies[j]!, j + 2 + keys.morale.length)
        // Endpoints and changes are both in row order. A skipped sample can
        // still change the room or bed seen by a later endpoint.
        let occupants = first.occupants, bedOccupants = first.bedOccupants, change = 0
        while (endpoint !== undefined && endpoint > i && endpoint < limit) {
          const row = endpoint - i
          while (change < changes.length && changes[change]! <= row) {
            const at = changes[change++]!
            occupants = block.work[at] ?? occupants
            bedOccupants = block.beds[at] ?? bedOccupants
          }
          const offset = (row - 1) * keys.width
          points.push({ start: numbers[offset]!, end: numbers[offset + 1]!, occupants, bedOccupants, numbers, offset, moods, efficiencies })
          endpoint = this.endpoints[points.length]
        }
      }
      i = limit
    }
    return points
  }

  forTransfer(report: ScheduleSimulationReport | null | undefined, budget: number) {
    // Even an empty segment with these six fields costs more than 512 bytes.
    // Let the existing small-result test decide all shorter cases.
    if (!report || report !== this.deferred || this.rows!.length * 512 <= budget) return
    return { report, length: this.rows!.length, records: this.records() }
  }

  private *records() {
    const rows = this.rows!
    for (let i = 0; i < rows.length;) {
      const block = this.blocks.get(i)
      if (block && block.count > 1) {
        // Only this copy is transferred. The report remains readable.
        yield runFor(block)
        i += block.count
      } else {
        yield { kind: 'value' as const, key: String(i), value: block?.first ?? rows[i]! }
        i++
      }
    }
  }
}
