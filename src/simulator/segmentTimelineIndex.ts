import type { ScheduleSegment, ScheduleSimulationReport } from './scheduleSimulation'

/**
 * An interval starts with the first snapshot's location, status, efficiency and
 * morale. Extending it only reads the last time and morale. Keep both endpoints
 * even if all intermediate samples can be omitted from the timeline pass.
 * The simulation and report transfer always use the original, complete array.
 */
export class SegmentTimelineIndex {
  private source?: ScheduleSegment[]
  private endpoints: ScheduleSegment[] = []
  private continuing = false
  private count = 0

  append(rows: ScheduleSegment[], sameState: boolean): void {
    if (this.source !== rows) {
      this.source = rows
      this.endpoints = []
      this.continuing = false
      this.count = 0
    }
    const row = rows[rows.length - 1]!
    if (sameState && this.continuing) this.endpoints[this.endpoints.length - 1] = row
    else this.endpoints.push(row)
    this.continuing = sameState
    this.count++
  }

  /** Use only for the freshly produced report, before publishing it to callers. */
  forTimeline(report: ScheduleSimulationReport): ScheduleSimulationReport {
    return this.source && this.source === report.segments && this.count === report.segments.length
      ? { ...report, segments: this.endpoints }
      : report
  }
}
