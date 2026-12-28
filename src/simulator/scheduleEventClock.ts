import { MORALE_EPSILON as EPS, capRosterDeadlines, type RuntimeState } from '../scheduler/rosterRuntime'
import type { ActiveMoraleRates } from '../scheduler/rosterMorale'

interface TemporalSession {
  readonly time: number
  readonly boundaries: readonly number[]
  readonly maxBoundary: number
}

/**
 * Per-simulation boundary state. Keep scheduler delays relative. Adding and
 * subtracting the current time can change a delay by one ulp. Only production
 * subdivisions use the absolute resume time of the original interval.
 */
export class ScheduleEventClock {
  private nextAction = NaN
  private readonly deadlines?: { snapshot?: RuntimeState['returnDeadlines']; at: number }
  private sessions?: readonly TemporalSession[]
  private nextBoundary = -Infinity
  private cursor = 0
  private readonly boundaries: number[] = []

  // Only one roster interval can be suspended. These arrays never escape.
  suspended = false
  end = 0
  private actionAt = 0
  private occupancy = -1
  private readonly fallbackIds: string[] = []
  ids: readonly string[] = this.fallbackIds
  readonly values: number[] = []

  constructor(private readonly external: boolean) {
    if (!external) this.deadlines = { at: Infinity }
  }

  delay(time: number, query: () => number): number {
    if (this.suspended) return this.actionAt - time
    const next = this.nextAction
    if (next !== next) return query()
    this.nextAction = NaN
    return next
  }

  /** Any scheduler decision can invalidate both forecasts. */
  interrupt(): void {
    this.suspended = false
    this.nextAction = NaN
  }

  capDeadlines(state: RuntimeState, cap: number): number {
    return capRosterDeadlines(state, cap, this.deadlines)
  }

  /** Compile the skill calendar once per change of temporal sessions. */
  capSkills(time: number, cap: number, sessions: readonly TemporalSession[]): number {
    if (this.sessions !== sessions) {
      this.sessions = sessions
      const all = this.boundaries
      all.length = 0
      for (let i = 0; i < sessions.length; ++i) {
        const entry = sessions[i]!
        if (entry.time + entry.maxBoundary <= time && !this.external) continue
        for (let j = 0; j < entry.boundaries.length; ++j) {
          const at = entry.time + entry.boundaries[j]!
          if (this.external || at - time > EPS) all.push(at)
        }
      }
      all.sort((a, b) => a - b)
      this.cursor = 0
      this.nextBoundary = all[0] ?? Infinity
    }
    // External prediction clocks can revisit a time.
    if (this.external) {
      this.cursor = 0
      this.nextBoundary = this.boundaries[0] ?? Infinity
    }
    while (this.nextBoundary - time <= EPS) this.nextBoundary = this.boundaries[++this.cursor] ?? Infinity
    const delay = this.nextBoundary - time
    return delay < cap ? delay : cap
  }

  /**
   * Capture the unsplit multiply and add in active order, even for saturated
   * operators. An external host may not have an indexed rate table.
   */
  suspend(state: RuntimeState, hours: number, delay: number, occupancy: number,
          rates: Record<string, number>, active: ActiveMoraleRates | undefined,
          getKeys: () => readonly string[]): void {
    const morale = state.morale, values = this.values
    if (active) {
      const ids = active.ids
      this.ids = ids
      for (let i = 0; i < ids.length; ++i) {
        const raw = morale[ids[i]!]! + active.rates[i]! * hours
        values[i] = raw <= EPS ? 0 : raw >= 24 - EPS ? 24 : raw
      }
      values.length = ids.length
    } else {
      const keys = getKeys(), ids = this.fallbackIds
      this.ids = ids
      let n = 0
      for (let i = 0; i < keys.length; ++i) {
        const id = keys[i]!, rate = rates[id] ?? 0
        if (rate === 0) continue
        const raw = morale[id]! + rate * hours
        ids[n] = id
        values[n++] = raw <= EPS ? 0 : raw >= 24 - EPS ? 24 : raw
      }
      ids.length = n
      values.length = n
    }
    this.end = state.time + hours
    this.actionAt = state.time + delay
    this.occupancy = occupancy
    this.nextAction = NaN
    this.suspended = true
  }

  /** Query once at the end of a step unless the next wake is already known. */
  nativeDue(time: number, occupancy: number, query: () => number): boolean {
    if (this.suspended && this.occupancy === occupancy && time < this.actionAt - EPS) return false
    const next = query()
    if (next === 0) return true
    if (!this.suspended) this.nextAction = next
    return false
  }
}
