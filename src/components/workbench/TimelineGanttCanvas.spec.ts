/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { markRaw, nextTick, shallowReactive } from 'vue'
import { mount } from '@vue/test-utils'
import type { TimelineDisplayInterval } from '../../workbench/timeline/timelineDisplay'
import { createTimelineBrush, projectTimelineBlocks, timelineBlockAt } from './TimelineGanttCanvas'
import type { TimelineGanttScreen } from './TimelineGanttInteraction'
import TimelineGanttStrip from './TimelineGanttStrip.vue'

function interval(id: string, start: number, end: number): TimelineDisplayInterval {
  return {
    id, start, end, duration: end - start, operatorId: id, operatorName: id, avatarUrl: '',
    roomId: 'room_1_1', roomName: '制造站', roomType: 'manufacture',
    slotIndex: 0, slotKey: 's1', isDormitory: false, status: 'working',
  }
}

const items = [interval('a', 0, 5), interval('b', 5, 10), interval('a', 10, 15)]

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Gantt lane coordinates', () => {
  it('clips both edges, including an interval spanning the current window', () => {
    const blocks = projectTimelineBlocks(items, 2, 12, 500)
    expect(blocks.map(b => [b.x, b.right])).toEqual([[0, 150], [150, 400], [400, 500]])
    expect(timelineBlockAt(blocks, 150, 16, 33, '')).toBe(items[1])
    expect(timelineBlockAt(blocks, 499, 16, 33, '')).toBe(items[2])
    expect(projectTimelineBlocks(items.slice(0, 1), 1, 2, 500)).toEqual([{ x: 0, right: 500, item: items[0] }])
    expect(projectTimelineBlocks(items, 0, 0, 20)).toEqual([])
  })

  it('picks the same pixel boundary that is painted and retains the lifted top edge', () => {
    const blocks = projectTimelineBlocks(items, 0, 15, 1000)
    expect(timelineBlockAt(blocks, 332, 12, 33, '')).toBe(items[0])
    expect(timelineBlockAt(blocks, 333, 12, 33, '')).toBe(items[1])
    expect(timelineBlockAt(blocks, 340, 3, 33, '', items[1])).toBe(items[1])
  })

  it('respects stacking and leaves empty pixels and rounded corners draggable', () => {
    const blocks = projectTimelineBlocks(items.slice(0, 2), 0, 15, 30)
    expect(timelineBlockAt(blocks, 12, 16, 33, '')).toBe(items[1])
    expect(timelineBlockAt(blocks, 12, 16, 33, 'a')).toBe(items[0])
    expect(timelineBlockAt(blocks, 0, 4, 33, '')).toBeNull()
    expect(timelineBlockAt(blocks, 9, 3, 33, '')).toBeNull()
    expect(timelineBlockAt(blocks, 28, 10, 33, '')).toBeNull()
  })
})

function setup() {
  const drawImage = vi.fn()
  const fillText = vi.fn()
  const disconnect = vi.fn()
  let resize!: (width: number) => void
  vi.stubGlobal('ResizeObserver', class {
    constructor(cb: ResizeObserverCallback) {
      resize = width => cb([{ contentRect: new DOMRect(0, 0, width, 33) } as ResizeObserverEntry], this)
    }
    observe() {}
    unobserve() {}
    disconnect = disconnect
  })
  vi.stubGlobal('devicePixelRatio', 2)
  const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>()
  const get = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
  get.mockImplementation(function (this: HTMLCanvasElement) {
    if (!contexts.has(this)) {
      contexts.set(this, {
        canvas: this, setTransform() {}, scale() {}, clearRect() {}, roundRect() {}, beginPath() {},
        fill() {}, stroke() {}, fillText, drawImage, setLineDash() {},
        createLinearGradient: () => ({ addColorStop() {} }),
        measureText: (text: string) => ({ width: text.length * 10 }),
      } as unknown as CanvasRenderingContext2D)
    }
    return contexts.get(this)!
  })
  const brush = createTimelineBrush()
  const paint = vi.spyOn(brush, 'paint')
  const screen = shallowReactive({
    start: 0, end: 10, revision: 0, active: '', enter: vi.fn(), leave: vi.fn(), brush,
  })
  const props = { items: markRaw(items.slice(0, 2)), screen: screen as unknown as TimelineGanttScreen }
  return { props, screen, get, paint, fillText, drawImage, disconnect, resize: (width: number) => resize(width) }
}

describe('Gantt strip', () => {
  it('reuses the same hover and updates the interval under a stationary pointer when panning', async () => {
    const { props, screen, resize, paint, disconnect } = setup()
    const wrapper = mount(TimelineGanttStrip, { props })
    const el = wrapper.get('canvas')
    resize(1000)
    await nextTick()
    expect(el.element.width).toBe(2000)
    expect(el.attributes('aria-label')).toContain('a 5.0h')
    await el.trigger('mousemove', { clientX: 410, clientY: 14 })
    expect(screen.enter.mock.calls[0]?.[0]).toBe(items[0])
    paint.mockClear()
    await el.trigger('mousemove', { clientX: 415, clientY: 14 })
    expect(paint).not.toHaveBeenCalled()
    expect(screen.enter).toHaveBeenCalledOnce()
    screen.start = 3
    screen.end = 13
    await nextTick()
    expect(screen.enter.mock.calls[1]?.[0]).toBe(items[1])
    await el.trigger('mouseleave')
    expect(screen.leave).toHaveBeenCalledOnce()
    screen.start = 0
    await nextTick()
    expect(screen.enter).toHaveBeenCalledTimes(2)
    wrapper.unmount()
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('paints matching operators last and routes drag gestures through gaps only', async () => {
    const { props, screen, resize, paint } = setup()
    const wrapper = mount(TimelineGanttStrip, { props })
    const el = wrapper.get('canvas')
    resize(1000)
    await nextTick()
    const down = vi.fn()
    const parent = document.createElement('div')
    parent.appendChild(el.element)
    parent.addEventListener('mousedown', down)
    await el.trigger('mousedown', { clientX: 60, clientY: 12 })
    expect(down).not.toHaveBeenCalled()
    await el.trigger('mousedown', { clientX: 60, clientY: 2 })
    expect(down).toHaveBeenCalledOnce()
    paint.mockClear()
    screen.active = 'a'
    await nextTick()
    expect(paint.mock.calls.map(([, block]) => block.item.operatorId)).toEqual(['b', 'a'])
    expect(el.classes()).toContain('linked')
    wrapper.unmount()
  })
  it('can re-enter the same retained block after filtering resets the global preview', async () => {
    const { props, screen, resize } = setup()
    const wrapper = mount(TimelineGanttStrip, { props })
    resize(100)
    await nextTick()
    const el = wrapper.get('canvas')
    await el.trigger('mousemove', { clientX: 25, clientY: 12 })
    screen.revision++
    await nextTick()
    await el.trigger('mousemove', { clientX: 26, clientY: 12 })
    expect(screen.enter).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })

  it('leaves room for the label until an avatar loads successfully', () => {
    const { screen, fillText } = setup()
    const ctx = document.createElement('canvas').getContext('2d')!
    const item = { ...interval('槐琥', 0, 2), avatarUrl: 'missing.webp' }
    screen.brush.paint(ctx, { item, x: 0, right: 40 }, 33, false, false, false, 1)
    expect(fillText).toHaveBeenCalledWith('槐琥', 7, 16.5)
  })

  it('signals when the 2D context is unavailable', () => {
    const { props, get } = setup()
    get.mockReturnValue(null)
    const wrapper = mount(TimelineGanttStrip, { props })
    expect(wrapper.emitted('unavailable')).toHaveLength(1)
    wrapper.unmount()
  })

  it('reuses small backgrounds only at matching scales', () => {
    const { screen, drawImage } = setup()
    const ctx = document.createElement('canvas').getContext('2d')!
    const block = { item: items[0]!, x: 2, right: 16 }
    for (const ratio of [1, 1, 2]) screen.brush.paint(ctx, block, 33, false, false, false, ratio)
    expect(drawImage).toHaveBeenCalledTimes(3)
    expect(drawImage.mock.calls[0]?.[0]).toBe(drawImage.mock.calls[1]?.[0])
    expect(drawImage.mock.calls[1]?.[0]).not.toBe(drawImage.mock.calls[2]?.[0])
  })
})
