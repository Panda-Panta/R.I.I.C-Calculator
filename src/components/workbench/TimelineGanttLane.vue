<script setup lang="ts">
import { computed, isReactive, onBeforeUnmount, onMounted, ref, type ObjectDirective } from 'vue'
import type { TimelineDisplayInterval } from '../../workbench/timeline/timelineDisplay'
import type { TimelineInterval } from '../../workbench/timeline/timelineModel'
import type { TimelineAxis } from '../../workbench/timeline/timelinePresentation'
import TimelineGanttStrip from './TimelineGanttStrip.vue'
import type { TimelineGanttScreen } from './TimelineGanttInteraction'

const props = defineProps<{
  intervals: readonly TimelineDisplayInterval[]
  operator?: boolean
  screen?: TimelineGanttScreen
  exportAxis?: TimelineAxis
}>()

const lane = ref<HTMLElement | null>(null)
const raster = ref(!!props.screen && typeof ResizeObserver !== 'undefined'
  && typeof CanvasRenderingContext2D !== 'undefined' && !!CanvasRenderingContext2D.prototype.roundRect)
const nearViewport = ref(!props.screen?.observe)
const vOperator: ObjectDirective<HTMLElement, string> = props.screen?.operator ?? {}
let stopObserving: (() => void) | undefined
onMounted(() => {
  if (lane.value) stopObserving = props.screen?.observe?.(lane.value, nearViewport)
})
onBeforeUnmount(() => stopObserving?.())

// Panning often changes only the clipping edges. Reuse the rendered lane until
// an interval enters, leaves or changes. Condensed ids identify the first
// interval and count within the same immutable row.
type Row = readonly TimelineDisplayInterval[]
const visible = computed<{ source: Row; items: Row } | null>((previous) => {
  if (!nearViewport.value) return null
  const source = props.intervals
  if (!props.screen) return { source, items: source }
  const items = props.screen.intervals(source)
  if (previous && previous.source === source && previous.items.length === items.length) {
    const immutable = !isReactive(source)
    if (items.every((item, i) => item === previous.items[i]
      || (immutable && !!item.condensedCount && item.id === previous.items[i]!.id),
    )) return previous
  }
  return { source, items }
})

function blockStyle(interval: TimelineDisplayInterval) {
  const axis = props.exportAxis
  if (axis) {
    return {
      left: axis.offsetPercent(interval.start) + '%',
      width: axis.widthPercent(interval.start, interval.end) + '%',
    }
  }
  return { '--block-start': interval.start, '--block-end': interval.end }
}

function formatHour(h: number | null | undefined): string {
  if (h === null || h === undefined || !Number.isFinite(h)) return '0.0h'
  return h.toFixed(1) + 'h'
}

function getStatusBadgeClass(status: TimelineInterval['status'], roomType: string): string {
  if (status === 'exhausted') return 'status-exhausted'
  if (status === 'resting') return 'status-resting'
  if (status === 'idle') return 'status-idle'
  return `type-${roomType}`
}
</script>

<template>
  <div ref="lane" class="track-content-lane" :class="{ 'screen-lane': screen }">
    <TimelineGanttStrip
      v-if="screen && raster && visible"
      :items="visible.items"
      :screen="screen"
      :operator="operator"
      @unavailable="raster = false"
    />
    <template v-else>
      <div
        v-for="interval in visible?.items"
        :key="interval.id"
        v-operator="interval.operatorId"
        class="gantt-block"
        :class="[
          getStatusBadgeClass(interval.status, interval.roomType),
          {
            'status-condensed': Boolean(interval.condensedCount),
          },
        ]"
        :style="blockStyle(interval)"
        @mouseenter="screen?.enter(interval, $event)"
        @mousemove="screen?.enter(interval, $event)"
        @mouseleave="screen?.leave()"
      >
        <div class="block-content">
          <template v-if="operator">
            <span class="block-status-icon">
              {{ interval.status === 'working' ? '💼' : interval.status === 'resting' ? '🛏️' : interval.status === 'exhausted' ? '⚠️' : '💤' }}
            </span>
            <span class="block-name">{{ interval.condensedCount ? interval.operatorName : interval.roomName }}</span>
          </template>
          <template v-else>
            <img
              v-if="interval.avatarUrl"
              :src="interval.avatarUrl"
              :alt="interval.operatorName"
              class="block-avatar"
              onerror="this.style.display='none'"
            />
            <span class="block-name">{{ interval.operatorName || '空置' }}</span>
          </template>
          <span v-if="interval.duration >= (screen ? 3 : 0.8)" class="block-duration">
            {{ formatHour(interval.duration) }}
          </span>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.track-content-lane {
  position: relative;
  flex: 1;
  height: 100%;
  overflow: hidden;
  z-index: 3;
}

.screen-lane {
  contain: strict;
}

/* Clip both ends against one shared window, even when a block spans the whole
   window. Exported lanes keep their independent percentage coordinates. */
.screen-lane .gantt-block {
  left: clamp(0%, calc((var(--block-start) - var(--window-start)) * var(--hour-width)), 100%);
  width: max(0%, calc((min(var(--block-end), var(--window-end)) - max(var(--block-start), var(--window-start))) * var(--hour-width)));
}

.screen-lane .gantt-block:not(.highlighted) {
  opacity: var(--inactive-opacity, 1);
}

/* Gantt Block */
.gantt-block {
  position: absolute;
  top: 4px;
  bottom: 4px;
  border-radius: 3px;
  padding: 0 6px;
  display: flex;
  align-items: center;
  cursor: pointer;
  transition: transform 0.1s;
  box-sizing: border-box;
  overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.15);
}

.gantt-block:hover {
  transform: translateY(-1px);
  z-index: 10;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.5);
}

.gantt-block.highlighted {
  border-color: #fff !important;
  box-shadow: 0 0 10px rgba(66, 214, 199, 0.7);
  z-index: 12;
}

.block-content {
  display: flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  overflow: hidden;
}

.block-avatar {
  width: 16px;
  height: 16px;
  border-radius: 2px;
  object-fit: cover;
}

.block-name {
  font-size: 11px;
  font-weight: 500;
  color: #ffffff;
  overflow: hidden;
  text-overflow: ellipsis;
}

.block-duration {
  font-size: 9px;
  opacity: 0.8;
  margin-left: 4px;
}

.block-status-icon {
  font-size: 10px;
}

/* Category Color Coding */
.type-manufacture {
  background: linear-gradient(90deg, #064e3b, #047857);
  border-color: #10b981;
}

.type-trading {
  background: linear-gradient(90deg, #78350f, #b45309);
  border-color: #f59e0b;
}

.type-power {
  background: linear-gradient(90deg, #0c4a6e, #0369a1);
  border-color: #0ea5e9;
}

.type-central {
  background: linear-gradient(90deg, #4c1d95, #6d28d9);
  border-color: #8b5cf6;
}

.status-resting {
  background: linear-gradient(90deg, #312e81, #4338ca);
  border-color: #6366f1;
}

.status-exhausted {
  background: repeating-linear-gradient(45deg, #7f1d1d, #7f1d1d 8px, #991b1b 8px, #991b1b 16px);
  border-color: #ef4444;
}

.status-idle {
  background: #1e293b;
  border-color: #475569;
  border-style: dashed;
}

.gantt-block.status-condensed {
  background: repeating-linear-gradient(45deg, #334155, #334155 5px, #64748b 5px, #64748b 10px);
  border-color: #cbd5e1;
}
</style>
