import { describe, expect, it } from 'vitest'
import { createTimelineIntervalLookup, visibleTimelineIntervals } from './timelineDisplay'
import type { TimelineInterval } from './timelineModel'

const interval = (index: number): TimelineInterval => ({
  id: String(index), start: index / 3600, end: (index + 1) / 3600, duration: 1 / 3600,
  operatorId: `op-${index % 2}`, operatorName: `干员 ${index % 2}`, avatarUrl: '',
  roomId: 'dormitory_1', roomName: '宿舍 1', roomType: 'dormitory', slotIndex: 0,
  slotKey: 'dormitory_1_0', isDormitory: true, status: 'resting',
})

const span = (start: number, end: number): TimelineInterval => ({
  ...interval(0), id: String(start), start, end, duration: end - start,
})

describe('visibleTimelineIntervals', () => {
  it('bounds dense chart nodes while retaining the raw timeline', () => {
    const raw = Array.from({ length: 3600 }, (_, index) => interval(index))
    const shown = visibleTimelineIntervals(raw, 0, 1, 900)
    expect(shown.length).toBeLessThan(1000)
    expect(shown.some(item => item.condensedCount && item.condensedCount > 1)).toBe(true)
    expect(shown[0]?.start).toBe(0)
    expect(shown[shown.length - 1]?.end).toBe(1)
    expect(raw).toHaveLength(3600)
    expect(raw[0]?.operatorName).toBe('干员 0')
  })

  it('keeps isolated and long intervals intact', () => {
    const first = interval(0)
    const long = { ...interval(1), start: 1, end: 2, duration: 1 }
    expect(visibleTimelineIntervals([first, long], 0, 2, 900)).toEqual([first, long])
  })

  it('preserves every display field and splits dense groups on span, gap and duration', () => {
    const first = {
      ...span(0, 0.25), avatarUrl: 'icon', startMorale: 5, endMorale: 7,
      efficiencyPercent: 130, isVipBed: true,
    }
    const second = span(0.2500005, 0.5)
    const atLimit = span(0.5, 1)
    const afterGap = span(1.000002, 1.25)
    const long = span(1.25, 2.25)
    const row = [span(-1, 0), first, second, atLimit, afterGap, long]
    for (const query of [visibleTimelineIntervals, createTimelineIntervalLookup()]) {
      // Two pixels span one hour here. A group ending exactly on the limit splits.
      const shown = query(row, 0, 4, 8)
      expect(shown).toStrictEqual([{
        ...first, id: '0_dense_2', end: 0.5, duration: 0.5,
        operatorId: '', operatorName: '密集切换（2 段）', avatarUrl: '', roomName: '多次切换',
        startMorale: undefined, endMorale: undefined, efficiencyPercent: undefined, condensedCount: 2,
      }, atLimit, afterGap, long])
      expect(shown[1]).toBe(atLimit)
      expect(shown[3]).toBe(long)
      expect(query(row, 0.25, 0.5, 900)[0]).toBe(second)
    }
  })
})

describe('createTimelineIntervalLookup', () => {
  it('keeps all crossing intervals, excludes exact edges and supports narrow and empty views', () => {
    const query = createTimelineIntervalLookup()
    const row = [span(-1, 0), span(0, 6), span(3, 6), span(5, 9), span(9, 12)]
    expect(query(row, 6, 9, 900)).toStrictEqual([row[3]])
    expect(query(row, 4.2, 4.20001, 900)).toStrictEqual([row[1], row[2]])
    expect(query(row, 12, 13, 900)).toEqual([])
    expect(query(row, 0, 0, 900)).toEqual([])
    expect(query([], 1, 5, 900)).toEqual([])
  })

  it('keeps source order and long nested spans when endpoints are out of order', () => {
    const query = createTimelineIntervalLookup()
    const row = [span(-1, 0), span(0, 20), span(1, 2), span(2, 3), span(9, 10), span(8, 9)]
    expect(query(row, 8, 12, 900)).toStrictEqual([row[1], row[4], row[5]])
    expect(query(row, 3, 4, 900)).toStrictEqual([row[1]])
  })

  it('skips old intervals on repeated pans without scanning the whole row on initial display', () => {
    let endReads = 0
    const row = Array.from({ length: 60 * 24 }, (_, hour) => ({
      ...span(hour, hour + 1),
      get end() { endReads++; return hour + 1 },
    }))
    const query = createTimelineIntervalLookup()
    expect(query(row, 0, 6, 900)).toHaveLength(6)
    expect(endReads).toBeLessThan(30)
    query(row, 24, 30, 900)
    endReads = 0
    const shown = query(row, 59 * 24, 59 * 24 + 6, 900)
    expect(endReads).toBeLessThan(30)
    expect(shown).toHaveLength(6)
    expect(shown[0]).toBe(row[59 * 24])
  })
})
