import { onBeforeUnmount, shallowRef, type ObjectDirective, type Ref } from 'vue'
import type { TimelineMarkerEvent } from '../../workbench/timeline/timelineModel'

/** Screen rows keep their full height. Only rows near the viewport need block nodes. */
export function useTimelineGanttViewport(onBlockRemoved: (el: HTMLElement) => void) {
  const rows = new WeakMap<Element, Ref<boolean>>()
  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
    for (const entry of entries) {
      const visible = rows.get(entry.target)
      if (visible) visible.value = entry.isIntersecting
    }
  }, { rootMargin: '136px 0px' }) // Four extra rows above and below for scrolling.
  onBeforeUnmount(() => observer?.disconnect())

  const observe = observer && ((element: HTMLElement, visible: Ref<boolean>) => {
    rows.set(element, visible)
    observer.observe(element)
    return () => {
      observer.unobserve(element)
      rows.delete(element)
    }
  })

  // Highlighting changes neither block content nor geometry. Keep a local index
  // of mounted blocks so crossing operators never rerenders a lane.
  const tracksBodyRef = shallowRef<HTMLElement | null>(null)
  const blocks = new Map<string, Set<HTMLElement>>()
  let active = ''

  function highlight(id: string) {
    if (id === active) return
    blocks.get(active)?.forEach(el => el.classList.remove('highlighted'))
    blocks.get(id)?.forEach(el => el.classList.add('highlighted'))
    if (Boolean(active) !== Boolean(id) && tracksBodyRef.value) {
      tracksBodyRef.value.style.setProperty('--inactive-opacity', id ? '0.35' : '1')
    }
    active = id
  }

  function register(el: HTMLElement, id: string) {
    if (!id) return
    let group = blocks.get(id)
    if (!group) {
      group = new Set()
      blocks.set(id, group)
    }
    group.add(el)
    if (id === active) el.classList.add('highlighted')
  }

  function unregister(el: HTMLElement, id: string) {
    const group = blocks.get(id)
    if (group?.delete(el) && !group.size) blocks.delete(id)
  }

  const operator: ObjectDirective<HTMLElement, string> = {
    mounted(el, { value }) {
      register(el, value)
    },
    updated(el, { value, oldValue }) {
      if (value !== oldValue) {
        if (oldValue) unregister(el, oldValue)
        el.classList.remove('highlighted')
        register(el, value)
      } else if (value && value === active) {
        // A status/class update can have replaced the element's class attribute.
        el.classList.add('highlighted')
      }
    },
    beforeUnmount(el, { value }) {
      unregister(el, value)
      onBlockRemoved(el)
    },
  }

  return { observe, tracksBodyRef, operator, highlight }
}

export interface TimelineGanttMarker {
  key: number
  event: TimelineMarkerEvent
  icon: string
  color: string
}

/** Stable source keys preserve simultaneous events. Retain input order for older unsorted reports. */
export function createTimelineMarkerLookup(events: readonly TimelineMarkerEvent[]) {
  let ordered = true
  let previousTime = -Infinity
  const markers = events.map((event, key) => {
    if (!(event.time >= previousTime)) ordered = false
    previousTime = event.time
    return { event, key, icon: event.icon, color: event.color }
  })

  function bound(time: number, afterEqual: boolean) {
    let low = 0
    let high = markers.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      const current = markers[mid]!.event.time
      if (current < time || (afterEqual && current === time)) low = mid + 1
      else high = mid
    }
    return low
  }

  return (start: number, end: number, previous?: TimelineGanttMarker[]) => {
    if (!ordered) return markers.filter(({ event }) => event.time >= start && event.time <= end)
    const first = bound(start, false)
    const past = bound(end, true)
    if (previous && previous.length === past - first && previous[0] === markers[first]) return previous
    return markers.slice(first, past)
  }
}
