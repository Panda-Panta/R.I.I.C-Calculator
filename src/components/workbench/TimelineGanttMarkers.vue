<script setup lang="ts">
import { ref, watch } from 'vue'
import type { TimelineMarkerEvent } from '../../workbench/timeline/timelineModel'
import type { TimelineGanttMarker } from './TimelineGanttViewport'
import { createMarkerPainter } from './TimelineGanttMarkers'

const props = defineProps<{
  markers: readonly TimelineGanttMarker[]
  windowStart: number
  windowDuration: number
  revision?: number
}>()
const emit = defineEmits<{
  enter: [event: TimelineMarkerEvent, mouse: MouseEvent]
  leave: []
}>()

const canDraw = ref(typeof CanvasRenderingContext2D !== 'undefined' && typeof ResizeObserver !== 'undefined')
const canvas = ref<HTMLCanvasElement | null>(null)
let painter: ReturnType<typeof createMarkerPainter> = null
let size: DOMRectReadOnly | undefined
let hovered: TimelineGanttMarker | undefined
let pointer: { x: number; y: number; mouse: MouseEvent } | undefined

function updateHover() {
  const marker = pointer && painter?.hit(pointer.x, pointer.y)
  if (marker === hovered) return
  if (hovered) emit('leave')
  hovered = marker
  if (canvas.value) canvas.value.style.cursor = marker ? 'pointer' : ''
  if (marker && pointer) emit('enter', marker.event, pointer.mouse)
}

function move(mouse: MouseEvent) {
  const rect = canvas.value!.getBoundingClientRect()
  pointer = { mouse, x: mouse.clientX - rect.left, y: mouse.clientY - rect.top }
  updateHover()
}

function leave() {
  pointer = undefined
  updateHover()
}

function down(mouse: MouseEvent) {
  const rect = canvas.value!.getBoundingClientRect()
  if (painter?.hit(mouse.clientX - rect.left, mouse.clientY - rect.top)) mouse.stopPropagation()
}

watch(() => props.revision, leave)

function draw() {
  if (!painter || !size) return
  if (!painter.draw(props.markers, props.windowStart, props.windowDuration, size)) canDraw.value = false
  updateHover()
}

watch(canvas, (element, _, cleanup) => {
  if (!element) return
  painter = createMarkerPainter(element)
  if (!painter) {
    canDraw.value = false
    return
  }
  // Layout is independent of the time window. Avoid reading it on every pan.
  const observer = new ResizeObserver(([entry]) => {
    if (!entry) return
    size = entry.contentRect
    draw()
  })
  observer.observe(element)
  cleanup(() => {
    observer.disconnect()
    painter = null
    size = undefined
    leave()
  })
}, { flush: 'post' })

watch(() => [props.markers, props.windowStart, props.windowDuration], draw, { flush: 'post' })
</script>

<template>
  <canvas
    v-if="canDraw && markers.length >= 100"
    ref="canvas"
    class="event-markers-canvas"
    @mouseenter="move"
    @mousemove="move"
    @mouseleave="leave"
    @mousedown="down"
  />
  <div v-else v-memo="[markers]" class="event-markers">
    <div
      v-for="marker in markers"
      :key="marker.key"
      class="event-marker"
      :style="{ '--event-time': marker.event.time, backgroundColor: marker.color }"
      @mouseenter="emit('enter', marker.event, $event)"
      @mousemove="emit('enter', marker.event, $event)"
      @mouseleave="emit('leave')"
    >
      <span class="marker-icon">{{ marker.icon }}</span>
    </div>
  </div>
</template>

<style scoped>
.event-markers {
  display: contents;
}

.event-markers-canvas,
.event-marker {
  position: absolute;
  font-size: 10px;
  z-index: 5;
}

.event-markers-canvas {
  inset: 0;
  width: 100%;
  height: 100%;
}

.event-marker {
  left: calc((var(--event-time) - var(--window-start)) * var(--hour-width));
  top: 4px;
  transform: translateX(-50%);
  padding: 2px 5px;
  border-radius: 10px;
  cursor: pointer;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
}
</style>
