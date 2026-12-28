import { describe, expect, it, vi } from 'vitest'
import { MORALE_EPSILON as EPS, type RuntimeState } from '../scheduler/rosterRuntime'
import { ScheduleEventClock } from './scheduleEventClock'

describe('schedule event boundaries', () => {
  it('consumes a delay once without rounding it through a large absolute time', () => {
    const clock = new ScheduleEventClock(false)
    const tick = 1 / 3_600_000_000
    const query = vi.fn().mockReturnValueOnce(tick).mockReturnValueOnce(0.125).mockReturnValue(0)
    expect(1440 + tick - 1440).not.toBe(tick)
    expect(clock.nativeDue(1440, 2, query)).toBe(false)
    expect(clock.delay(1440, query)).toBe(tick)
    expect(query).toHaveBeenCalledOnce()
    expect(clock.delay(1440, query)).toBe(0.125)
    expect(clock.nativeDue(1440, 2, query)).toBe(true)
  })

  it('keeps the unsplit endpoint across earlier production events', () => {
    const clock = new ScheduleEventClock(false)
    const state = { time: 3, morale: { a: 17.15, b: 23.99, c: 1 } } as unknown as RuntimeState
    const active = { ids: ['a', 'b', 'c'], rates: [-0.77, 1.2, -4], unsnappedZeroIds: [] }
    const query = vi.fn(() => 0)
    clock.suspend(state, 0.25, 0.5, 12, {}, active, () => { throw new Error('indexed') })
    expect(clock.end).toBe(3.25)
    expect(clock.ids).toBe(active.ids)
    for (const time of [3.02, 3.1, 3.16]) {
      state.morale.a = state.morale.a! - 0.002
      expect(clock.nativeDue(time, 12, query)).toBe(false)
      expect(clock.delay(time, query)).toBe(3.5 - time)
    }
    expect(query).not.toHaveBeenCalled()
    expect(clock.values).toEqual([17.15 - 0.77 * 0.25, 24, 0])
    expect(clock.nativeDue(3.18, 13, query)).toBe(true)
    clock.interrupt()
    expect(clock.suspended).toBe(false)
    expect(clock.delay(3.18, () => 0.01)).toBe(0.01)
  })

  it('replaces the endpoint buffer when a host switches to a sparse roster', () => {
    const clock = new ScheduleEventClock(true)
    const state = { time: 10, morale: { a: 1, b: 4, c: 24 } } as unknown as RuntimeState
    clock.suspend(state, 1, 3, 0, { a: -1, b: 1, c: 1 }, undefined, () => ['c', 'b', 'a'])
    expect(clock.ids).toEqual(['c', 'b', 'a'])
    expect(clock.values).toEqual([24, 5, 0])
    clock.interrupt()
    clock.suspend(state, 0.25, 3, 0, { a: 0, b: 2 }, undefined, () => ['a', 'b', 'c'])
    expect(clock.ids).toEqual(['b'])
    expect(clock.values).toEqual([4.5])
    expect(clock.nativeDue(13 - EPS / 2, 0, () => 0)).toBe(true)
  })

  it('merges simultaneous skill boundaries and replaces the calendar on reassignment', () => {
    const clock = new ScheduleEventClock(false)
    const rows = [
      { time: -1, boundaries: [1, 3, 5], maxBoundary: 5 },
      { time: 1, boundaries: [1, 2, 6], maxBoundary: 6 },
    ]
    expect(clock.capSkills(0, 9, rows)).toBe(2)
    expect(clock.capSkills(1, 0.5, rows)).toBe(0.5)
    expect(clock.capSkills(2 - EPS / 2, 5, rows)).toBe(3 - (2 - EPS / 2))
    expect(clock.capSkills(3, 9, rows)).toBe(1)
    expect(clock.capSkills(3, 9, rows.slice(1))).toBe(4)
    expect(clock.capSkills(4, 9, [])).toBe(9)
  })

  it('observes host time rewinds and in-place deadline changes', () => {
    const clock = new ScheduleEventClock(true)
    const rows = [{ time: 0, boundaries: [1, 2], maxBoundary: 2 }]
    expect(clock.capSkills(1.5, 2, rows)).toBe(0.5)
    expect(clock.capSkills(0, 2, rows)).toBe(1)
    const deadlines = { a: 8 }
    const state = { time: 3, returnDeadlines: deadlines } as unknown as RuntimeState
    expect(clock.capDeadlines(state, 10)).toBe(5)
    deadlines.a = 3.25
    expect(clock.capDeadlines(state, 10)).toBe(0.25)
  })
})
