import type { TimelineInterval } from './timelineModel'

export interface TimelineDisplayInterval extends TimelineInterval {
  condensedCount?: number
}

function hasOrderedEnds(intervals: readonly TimelineInterval[]): boolean {
  let previous = -Infinity
  for (const { end } of intervals) {
    if (!(end >= previous)) return false
    previous = end
  }
  return true
}

/** Reuse only for immutable report rows. Mutable callers use visibleTimelineIntervals. */
export function createTimelineIntervalLookup(): typeof visibleTimelineIntervals {
  const orderedEnds = new WeakMap<readonly TimelineInterval[], boolean>()
  return (intervals, windowStart, windowEnd, widthPixels) => {
    // Initial views and zooms at hour zero need no index or full-row scan.
    let from = 0
    if (intervals.length && intervals[0]!.end <= windowStart) {
      let ordered = orderedEnds.get(intervals)
      if (ordered === undefined) {
        ordered = hasOrderedEnds(intervals)
        orderedEnds.set(intervals, ordered)
      }
      if (ordered) {
        // Starts alone cannot rule out a long interval spanning the left edge.
        let high = intervals.length
        while (from < high) {
          const mid = Math.floor((from + high) / 2)
          if (intervals[mid]!.end <= windowStart) from = mid + 1
          else high = mid
        }
      }
    }
    return collectIntervals(intervals, from, windowStart, windowEnd, widthPixels)
  }
}

function displayGroup(first: TimelineInterval, last: TimelineInterval, count: number): TimelineDisplayInterval {
  if (count === 1) return first
  return {
    ...first,
    id: `${first.id}_dense_${count}`,
    end: last.end,
    duration: last.end - first.start,
    operatorId: '',
    operatorName: `密集切换（${count} 段）`,
    avatarUrl: '',
    roomName: '多次切换',
    startMorale: undefined,
    endMorale: undefined,
    efficiencyPercent: undefined,
    condensedCount: count,
  }
}

/** Keep every raw interval in the dataset, but bound chart nodes to visible pixels. */
export function visibleTimelineIntervals(
  intervals: readonly TimelineInterval[],
  windowStart: number,
  windowEnd: number,
  widthPixels: number,
): TimelineDisplayInterval[] {
  return collectIntervals(intervals, 0, windowStart, windowEnd, widthPixels)
}

function collectIntervals(
  intervals: readonly TimelineInterval[],
  from: number,
  windowStart: number,
  windowEnd: number,
  widthPixels: number,
): TimelineDisplayInterval[] {
  const result: TimelineDisplayInterval[] = []
  const minHours = (windowEnd - windowStart) * 2 / Math.max(1, widthPixels)
  let first!: TimelineInterval
  let last!: TimelineInterval
  let count = 0
  for (let i = from; i < intervals.length; i++) {
    const interval = intervals[i]!
    if (interval.end <= windowStart) continue
    if (interval.start >= windowEnd) break
    const standalone = interval.duration >= minHours
    if (count && (standalone || interval.start - last.end > 1e-6 || interval.end - first.start >= minHours)) {
      result.push(displayGroup(first, last, count))
      count = 0
    }
    if (standalone) {
      result.push(interval)
    } else {
      if (!count) first = interval
      last = interval
      count++
    }
  }
  if (count) result.push(displayGroup(first, last, count))
  return result
}
