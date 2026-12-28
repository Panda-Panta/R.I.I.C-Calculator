<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowRef, watch, watchEffect } from 'vue'
import type { TimelineDisplayInterval } from '../../workbench/timeline/timelineDisplay'
import type { TimelineGanttScreen } from './TimelineGanttInteraction'
import { projectTimelineBlocks, timelineBlockAt } from './TimelineGanttCanvas'

const props = defineProps<{
  items: readonly TimelineDisplayInterval[]
  screen: TimelineGanttScreen
  operator?: boolean
}>()
const emit = defineEmits<{ unavailable: [] }>()
const canvas = shallowRef<HTMLCanvasElement>()
const context = shallowRef<CanvasRenderingContext2D>()
const size = shallowRef({ width: 0, height: 0, ratio: 1 })
const focused = shallowRef<TimelineDisplayInterval | null>(null)
const blocks = computed(() => {
  const { start, end } = props.screen
  return projectTimelineBlocks(props.items, start, end, size.value.width)
})
const description = computed(() => props.items.map(i =>
  (props.operator && !i.condensedCount ? i.roomName : i.operatorName || '空置') + ' ' + i.duration.toFixed(1) + 'h',
).join('，'))
const active = computed(() => {
  const id = props.screen.active
  return id && props.items.some(item => item.operatorId === id) ? id : ''
})

let observer: ResizeObserver | undefined
onMounted(() => {
  const el = canvas.value!
  const ctx = el.getContext('2d')
  if (!ctx) return emit('unavailable')
  context.value = ctx
  observer = new ResizeObserver(entries => {
    const box = entries[0]?.contentRect
    if (box) size.value = { width: box.width, height: box.height, ratio: window.devicePixelRatio || 1 }
  })
  observer.observe(el)
})
onBeforeUnmount(() => {
  observer?.disconnect()
  if (focused.value) props.screen.leave(canvas.value)
})

watchEffect(() => {
  const ctx = context.value
  const { width, height, ratio } = size.value
  if (!ctx || width <= 0 || height < 10) return
  const el = ctx.canvas
  const w = Math.round(width * ratio)
  const h = Math.round(height * ratio)
  if (el.width !== w || el.height !== h) {
    el.width = w
    el.height = h
  } else ctx.clearRect(0, 0, width, height)
  ctx.setTransform(w / width, 0, 0, h / height, 0, 0)
  ctx.textBaseline = 'middle'
  const { paint } = props.screen.brush
  const selected = active.value
  const hovered = focused.value
  const front = []
  for (const block of blocks.value) {
    if ((selected && block.item.operatorId === selected) || block.item === hovered) front.push(block)
    else {
      if (selected) ctx.globalAlpha = 0.35
      paint(ctx, block, height, !!props.operator, false, false, ratio)
      ctx.globalAlpha = 1
    }
  }
  for (const block of front) paint(ctx, block, height, !!props.operator, !!selected, hovered === block.item, ratio)
}, { flush: 'post' })

function hit(e: MouseEvent) {
  return timelineBlockAt(blocks.value, e.offsetX, e.offsetY, size.value.height, active.value, focused.value)
}
let pointer: { mouse: MouseEvent; x: number; y: number } | undefined
function onMove(e: MouseEvent) {
  pointer = { mouse: e, x: e.offsetX, y: e.offsetY }
  updateHover()
}

function updateHover() {
  if (!pointer) return
  const item = timelineBlockAt(blocks.value, pointer.x, pointer.y, size.value.height, active.value, focused.value)
  if (item === focused.value) return
  if (item) props.screen.enter(item, pointer.mouse, canvas.value)
  else props.screen.leave(canvas.value)
  focused.value = item
}

// A horizontal wheel scroll can replace the interval under a stationary pointer.
watch(() => props.screen.revision, leave)
watch(blocks, updateHover, { flush: 'post' })

function leave() {
  pointer = undefined
  if (focused.value) props.screen.leave(canvas.value)
  focused.value = null
}
</script>

<template>
  <canvas
    ref="canvas"
    role="img"
    :aria-label="description"
    class="timeline-strip"
    :class="{ linked: active, pointing: focused }"
    @mouseenter="onMove"
    @mousemove="onMove"
    @mouseleave="leave"
    @mousedown="hit($event) && $event.stopPropagation()"
  />
</template>

<style scoped>
.timeline-strip {
  display: block;
  width: 100%;
  height: 100%;
  opacity: var(--inactive-opacity, 1);
}

.timeline-strip.linked {
  opacity: 1;
}

.timeline-strip.pointing {
  cursor: pointer;
}
</style>
