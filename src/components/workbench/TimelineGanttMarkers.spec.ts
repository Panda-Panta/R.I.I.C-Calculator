/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import ScheduleTimelineGantt from './ScheduleTimelineGantt.vue'
import TimelineGanttMarkers from './TimelineGanttMarkers.vue'
import type { TimelineGanttMarker } from './TimelineGanttViewport'

function makeMarker(key: number, time: number, icon = '⚡', color = '#a855f7'): TimelineGanttMarker {
  return {
    key, icon, color,
    event: { time, type: 'backup-task', label: String(key), description: '', operatorIds: [], icon, color },
  }
}

const markers = [
  ...Array.from({ length: 100 }, (_, key) => makeMarker(key, 8)),
  makeMarker(100, 2),
  makeMarker(101, 2, '🔄', '#8b5cf6'),
]
const props = { markers, windowStart: 0, windowDuration: 10 }

function mockCanvas() {
  const drawImage = vi.fn()
  const fillText = vi.fn()
  const disconnect = vi.fn()
  let resize!: (width: number) => void
  vi.stubGlobal('ResizeObserver', class {
    constructor(fn: ResizeObserverCallback) {
      resize = width => fn([{ contentRect: new DOMRect(0, 0, width, 38) } as ResizeObserverEntry], this)
    }
    observe() {}
    unobserve() {}
    disconnect = disconnect
  })
  vi.stubGlobal('CanvasRenderingContext2D', class {})
  vi.stubGlobal('devicePixelRatio', 2)
  const context = {
    clearRect() {}, scale() {}, roundRect() {}, fill() {}, drawImage, fillText,
    measureText: () => ({ width: 10, fontBoundingBoxAscent: 9, fontBoundingBoxDescent: 3 }),
  }
  const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
  getContext.mockReturnValue(context as unknown as CanvasRenderingContext2D)
  return { drawImage, fillText, disconnect, getContext, resize: (width: number) => resize(width) }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('timeline ruler markers', () => {
  it('retains the DOM for sparse events and when drawing is unavailable', async () => {
    const { getContext } = mockCanvas()
    getContext.mockReturnValue(null)
    const wrapper = mount(TimelineGanttMarkers, { props: { ...props, markers: markers.slice(-2) } })
    expect(getContext).not.toHaveBeenCalled()
    await wrapper.setProps({ markers })
    expect(wrapper.findAll('.event-marker')).toHaveLength(markers.length)
    await wrapper.findAll('.event-marker')[101]!.trigger('mouseenter')
    expect(wrapper.emitted('enter')?.[0]?.[0]).toEqual(markers[101]!.event)
    wrapper.unmount()
  })

  it('paints the full source sequence, reusing icon tiles across zoom and layout changes', async () => {
    const { resize, fillText, drawImage, disconnect } = mockCanvas()
    const wrapper = mount(TimelineGanttMarkers, { props })
    await nextTick()
    resize(1000)
    expect(wrapper.get('canvas').element.width).toBe(2000)
    expect(drawImage).toHaveBeenCalledTimes(markers.length)
    expect(fillText.mock.calls.map(([icon]) => icon)).toEqual(['⚡', '🔄'])
    const images = drawImage.mock.calls.map(([image]) => image)
    expect(images[0]).toBe(images[100])
    expect(images[0]).not.toBe(images[101])
    expect(drawImage.mock.calls[0]![1]).toBeGreaterThan(drawImage.mock.calls[100]![1])
    await wrapper.setProps({ windowStart: 1, windowDuration: 8 })
    resize(600)
    expect(drawImage).toHaveBeenCalledTimes(markers.length * 3)
    expect(fillText).toHaveBeenCalledTimes(2)
    expect(wrapper.get('canvas').element.width).toBe(1200)
    wrapper.unmount()
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it('hits the topmost event and passes blank space, shadows and rounded corners to the ruler', async () => {
    const { resize } = mockCanvas()
    const wrapper = mount(TimelineGanttMarkers, { props, attachTo: document.body })
    await nextTick()
    resize(1000)
    const canvas = wrapper.get('canvas')
    const down = vi.fn()
    canvas.element.parentElement!.addEventListener('mousedown', down)
    await canvas.trigger('mousemove', { clientX: 200, clientY: 12 })
    await canvas.trigger('mousemove', { clientX: 201, clientY: 12 })
    expect(wrapper.emitted('enter')).toHaveLength(1)
    expect(wrapper.emitted('enter')?.[0]).toEqual([markers[101]!.event, expect.any(MouseEvent)])
    await canvas.trigger('mousedown', { clientX: 200, clientY: 12 })
    expect(down).not.toHaveBeenCalled()
    for (const [clientX, clientY] of [[191, 5], [200, 21], [450, 12]]) {
      await canvas.trigger('mousedown', { clientX, clientY })
    }
    expect(down).toHaveBeenCalledTimes(3)
    await wrapper.setProps({ windowStart: 1 })
    expect(wrapper.emitted('leave')).toHaveLength(1)
    await canvas.trigger('mousemove', { clientX: 700, clientY: 12 })
    expect(wrapper.emitted('enter')?.[1]?.[0]).toEqual(markers[99]!.event)
    await canvas.trigger('mouseleave')
    expect(wrapper.emitted('leave')).toHaveLength(2)
    wrapper.unmount()
  })

  it('connects the dense ruler to the Gantt tooltip, drag handler and toggle, keeping export separate', async () => {
    const { resize } = mockCanvas()
    const wrapper = mount(ScheduleTimelineGantt, {
      props: {
        report: null, initialWindowHours: 24,
        timelineData: {
          totalHours: 24, observedHours: 24, warmupHours: 0, events: markers.map(m => m.event),
          operatorTracks: [],
          facilityTracks: [{
            roomId: 'central', roomName: '中枢', roomType: 'central', level: 5, averageEfficiency: 0, slots: [],
          }],
        },
      },
    })
    try {
      await nextTick()
      resize(1200)
      const ruler = wrapper.get('.ruler-track')
      vi.spyOn(ruler.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1200, 38))
      const canvas = ruler.get('canvas')
      await canvas.trigger('mousemove', { clientX: 100, clientY: 12 })
      expect(wrapper.get('.event-tooltip .tooltip-title').text()).toBe('101')
      await canvas.trigger('mousedown', { clientX: 100, clientY: 12 })
      expect(wrapper.find('.gantt-tracks-body.is-dragging').exists()).toBe(false)
      await canvas.trigger('mousedown', { clientX: 300, clientY: 12 })
      expect(wrapper.find('.gantt-tracks-body.is-dragging').exists()).toBe(true)
      const toggle = wrapper.get('.event-toggle-label input')
      await toggle.setValue(false)
      expect(wrapper.find('.event-tooltip').exists()).toBe(false)
      expect(ruler.find('canvas').exists()).toBe(false)
      await toggle.setValue(true)
      expect(ruler.find('canvas').exists()).toBe(true)
      await wrapper.get('[data-test="export-gantt-btn"]').trigger('click')
      expect(wrapper.get('.export-canvas').find('canvas').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })
})
