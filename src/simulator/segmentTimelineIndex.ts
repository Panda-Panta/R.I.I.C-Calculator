import type { ScheduleSegment, ScheduleSimulationReport } from './scheduleSimulation'
import type { ProductionFrame } from './productionTimeline'

/** The worker borrows the current values for this call. Key lists are immutable. */
export interface SegmentRecorder {
  /** Only the output rows may be written. Frame, roster, morale and all
   * nested inputs must stay read-only, including after record returns.
   * Unmarked recorders can modify inputs and require fresh projections. */
  readonly readsInputsOnly?: true
  /** This report receives numeric morale columns and immutable hourly
   * evaluations. Direct calls and continuous warmup have no such guarantee. */
  beginHourly?(rows: ScheduleSegment[]): void
  record(rows: ScheduleSegment[], start: number, end: number,
    work: Record<string, string> | undefined, beds: Record<string, string> | undefined,
    morale: Record<string, number>, keys: string[], values: number[] | undefined,
    frame: ProductionFrame, recycle: number): void
  finish(report: ScheduleSimulationReport, endpoints: number[]): void
}

/**
 * An interval starts with the first snapshot's location, status, efficiency and
 * morale. Extending it only reads the last time and morale. Keep both endpoints
 * even if all intermediate samples can be omitted from the timeline pass.
 * The simulation and report transfer always use the original, complete array.
 */
export class SegmentTimelineIndex {
  private source?: ScheduleSegment[]
  private endpoints: number[] = []
  private continuing = false
  private count = 0

  constructor(readonly recorder?: SegmentRecorder) {}

  /** Rust has already recorded all rows and selected their endpoints. */
  adopt(rows: ScheduleSegment[], endpoints: number[]) {
    this.source = rows
    this.count = rows.length
    this.endpoints = endpoints
    this.continuing = false
  }

  append(rows: ScheduleSegment[], sameState: boolean): void {
    if (this.source !== rows) {
      this.source = rows
      this.endpoints = []
      this.continuing = false
      this.count = 0
    }
    // Do not materialize a packed row if a later sample replaces its endpoint.
    const row = rows.length - 1
    if (sameState && this.continuing) this.endpoints[this.endpoints.length - 1] = row
    else this.endpoints.push(row)
    this.continuing = sameState
    this.count++
  }

  finish(report: ScheduleSimulationReport) {
    if (this.recorder && this.source === report.segments) this.recorder.finish(report, this.endpoints)
  }

  /** Use only for the freshly produced report, before publishing it to callers. */
  forTimeline(report: ScheduleSimulationReport): ScheduleSimulationReport {
    return this.source && this.source === report.segments && this.count === report.segments.length
      ? { ...report, segments: this.endpoints.map(index => report.segments[index]!) }
      : report
  }
}
