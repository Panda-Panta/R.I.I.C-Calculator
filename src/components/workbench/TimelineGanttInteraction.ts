import { isReactive, onBeforeUnmount, ref, shallowReactive, type Ref } from 'vue'
import {
  createTimelineIntervalLookup,
  visibleTimelineIntervals,
  type TimelineDisplayInterval,
} from '../../workbench/timeline/timelineDisplay'
import type { TimelineInterval, TimelineMarkerEvent } from '../../workbench/timeline/timelineModel'
import { createTimelineBrush } from './TimelineGanttCanvas'
import { useTimelineGanttViewport } from './TimelineGanttViewport'

interface WindowControls {
  start: Ref<number>
  end: Ref<number>
  duration: Readonly<Ref<number>>
  total: Readonly<Ref<number>>
  panTo(start: number): void
  resize(duration: number): void
}

export interface TimelineGanttPreviewState {
  fraction: number | null
  readonly time: number | null
  interval: TimelineDisplayInterval | null
  event: TimelineMarkerEvent | null
  x: number
  y: number
}

function timelineLane(e: MouseEvent): HTMLElement | null {
  return e.target instanceof Element
    ? e.target.closest<HTMLElement>('.track-content-lane, .ruler-track')
    : null
}

export function useTimelineGanttInteraction(view: WindowControls) {
  // Only the small cursor and inspector components subscribe to pointer coordinates.
  const preview = shallowReactive<TimelineGanttPreviewState>({
    fraction: null,
    get time(): number | null {
      return this.fraction === null ? null : view.start.value + this.fraction * view.duration.value
    },
    interval: null,
    event: null,
    x: 0,
    y: 0,
  })
  let hoveredBlock: EventTarget | null = null
  const { observe, operator, highlight, tracksBodyRef } = useTimelineGanttViewport(el => {
    if (hoveredBlock === el) clearPreview()
  })

  const lookup = createTimelineIntervalLookup()
  const revision = ref(0)
  const screen = {
    get revision() { return revision.value },
    brush: createTimelineBrush(),
    get start() { return view.start.value },
    get end() { return view.end.value },
    get active() { return preview.interval?.operatorId ?? '' },
    observe,
    operator,
    intervals(row: readonly TimelineInterval[]) {
      // Worker snapshots use shallowRef. Mutable reactive callers cannot reuse an index.
      const query = isReactive(row) ? visibleTimelineIntervals : lookup
      return query(row, view.start.value, view.end.value, 900)
    },
    enter(interval: TimelineDisplayInterval, e: MouseEvent, target = e.currentTarget) {
      if (target && hoveredBlock === target && interval === preview.interval) return
      hoveredBlock = target
      highlight(interval.operatorId)
      preview.interval = interval
      preview.event = null
      preview.x = e.clientX + 12
      preview.y = e.clientY + 12
    },
    leave(target?: HTMLElement) {
      if (target && target !== hoveredBlock) return
      hoveredBlock = null
      preview.interval = null
      // An adjacent block can be entered in the same frame. Avoid resetting
      // opacity across the whole body between two highlighted operators.
      scheduleFrame()
    },
  }
  function enterEvent(event: TimelineMarkerEvent, e: MouseEvent) {
    if (preview.event === event) return
    hoveredBlock = null
    highlight('')
    preview.event = event
    preview.interval = null
    preview.x = e.clientX + 12
    preview.y = e.clientY + 12
  }

  const dragging = ref<'overview' | 'timeline' | null>(null)
  const overviewTrackRef = ref<HTMLElement | null>(null)
  let originX = 0
  let originTime = 0
  let hoursPerPixel = 0
  let frame: number | null = null
  let pendingDragX: number | null = null
  let pendingDuration: number | null = null
  let pendingCursor: { lane: HTMLElement; x: number; y: number } | null = null

  function clearPreview() {
    hoveredBlock = null
    highlight('')
    pendingCursor = null
    preview.fraction = null
    preview.interval = null
    preview.event = null
  }

  function renderFrame() {
    frame = null
    if (!preview.interval) highlight('')
    if (pendingDuration !== null) {
      view.resize(pendingDuration)
      pendingDuration = null
    }
    if (pendingDragX !== null) {
      view.panTo(originTime + (pendingDragX - originX) * hoursPerPixel)
      pendingDragX = null
    }
    if (pendingCursor) {
      const { lane, x, y } = pendingCursor
      pendingCursor = null
      if (preview.interval || preview.event) {
        preview.x = x + 12
        preview.y = y + 12
      }
      const rect = lane.getBoundingClientRect()
      if (rect.width <= 0) clearPreview()
      else preview.fraction = Math.max(0, Math.min(1, (x - rect.left) / rect.width))
    }
  }

  function scheduleFrame() {
    if (frame === null) frame = requestAnimationFrame(renderFrame)
  }

  function flushFrame() {
    if (frame !== null) cancelAnimationFrame(frame)
    renderFrame()
  }

  function handleMouseMove(e: MouseEvent) {
    const lane = timelineLane(e)
    if (!lane) {
      clearPreview()
      return
    }
    pendingCursor = { lane, x: e.clientX, y: e.clientY }
    scheduleFrame()
  }

  function resizeWindow(e: Event) {
    const duration = Number((e.target as HTMLInputElement).value)
    if (!Number.isFinite(duration)) return
    pendingDuration = duration
    if (e.type === 'change') flushFrame()
    else scheduleFrame()
  }

  function moveDrag(e: MouseEvent) {
    pendingDragX = e.clientX
    scheduleFrame()
  }

  function stopDrag() {
    dragging.value = null
    window.removeEventListener('mousemove', moveDrag)
    window.removeEventListener('mouseup', releaseDrag)
    window.removeEventListener('blur', releaseDrag)
  }

  function releaseDrag(e: Event) {
    if (e instanceof MouseEvent) {
      if (e.clientX !== originX || view.start.value !== originTime || pendingDragX !== null) pendingDragX = e.clientX
    } else {
      clearPreview()
    }
    flushFrame()
    stopDrag()
  }

  function startDrag(kind: 'overview' | 'timeline', e: MouseEvent, scale: number) {
    originX = e.clientX
    originTime = view.start.value
    hoursPerPixel = scale
    dragging.value = kind
    window.addEventListener('mousemove', moveDrag)
    window.addEventListener('mouseup', releaseDrag)
    window.addEventListener('blur', releaseDrag)
  }

  function dragOverview(e: MouseEvent, thumb: boolean) {
    if (e.button !== 0 || !overviewTrackRef.value) return
    const rect = overviewTrackRef.value.getBoundingClientRect()
    if (rect.width <= 0) return
    e.preventDefault()
    clearPreview()
    const scale = view.total.value / rect.width
    if (!thumb) view.panTo((e.clientX - rect.left) * scale - view.duration.value / 2)
    startDrag('overview', e, scale)
  }

  function dragTimeline(e: MouseEvent) {
    if (e.button !== 0 || !(e.target instanceof Element)) return
    if (e.target.closest('button, a, input, select, textarea, .event-marker, .gantt-block')) return
    const width = timelineLane(e)?.getBoundingClientRect().width
    if (!width || width <= 0) return
    startDrag('timeline', e, -view.duration.value / width)
  }

  function resetInteraction() {
    // A filter can leave the same lane mounted under a stationary pointer.
    revision.value++
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
    pendingDragX = null
    pendingDuration = null
    clearPreview()
    stopDrag()
  }
  onBeforeUnmount(resetInteraction)

  return {
    preview, screen, dragging, overviewTrackRef, tracksBodyRef,
    enterEvent, clearPreview, handleMouseMove, resizeWindow, dragOverview, dragTimeline, resetInteraction,
  }
}

export type TimelineGanttScreen = ReturnType<typeof useTimelineGanttInteraction>['screen']
