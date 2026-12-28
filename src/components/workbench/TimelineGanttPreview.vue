<script setup lang="ts">
import { computed, shallowRef, watchEffect } from 'vue'
import type { TimelineGanttPreviewState } from './TimelineGanttInteraction'

const props = defineProps<{
  part: 'info' | 'ruler' | 'grid' | 'tooltip'
  preview: TimelineGanttPreviewState
}>()

const cursorTime = computed(() => props.preview.time)
const cursorXPercent = computed(() => props.preview.fraction === null ? null : props.preview.fraction * 100)
const hoveredInterval = computed(() => props.preview.interval)
const hoveredEvent = computed(() => props.preview.event)

// Pointer coordinates move independently of the hovered block's data.
const tooltip = shallowRef<HTMLElement>()
watchEffect(() => {
  const tip = tooltip.value
  if (!tip) return
  const { x, y } = props.preview
  const width = window.innerWidth
  const height = window.innerHeight
  const left = x + 280 <= width
  const below = y + 194 <= height
  tip.style.left = left ? x + 'px' : ''
  tip.style.right = left ? '' : x >= 304 ? width - x + 24 + 'px' : '4px'
  tip.style.top = below ? y + 'px' : ''
  tip.style.bottom = below ? '' : Math.max(4, height - y + 24) + 'px'
}, { flush: 'post' })
</script>

<template>
  <span v-if="part === 'info' && cursorTime !== null" class="cursor-info">
    🎯 光标定位：<strong>T+{{ cursorTime.toFixed(2) }}h</strong>（第 {{ Math.floor(cursorTime / 24) + 1 }} 天 {{ String(Math.floor(cursorTime % 24)).padStart(2, '0') }}:{{ String(Math.floor((cursorTime % 1) * 60)).padStart(2, '0') }}）
  </span>
  <div
    v-else-if="part === 'ruler' && cursorXPercent !== null"
    class="scrubber-cursor"
    :style="{ left: `${cursorXPercent}%` }"
  >
    <span class="scrubber-badge">T+{{ cursorTime?.toFixed(1) }}h</span>
  </div>
  <div
    v-else-if="part === 'grid' && cursorXPercent !== null"
    class="scrubber-line"
    :style="{ left: `${cursorXPercent}%` }"
  />
  <template v-else-if="part === 'tooltip'">
    <!-- Floating Inspector Tooltip -->
    <div
      v-if="hoveredInterval"
      class="gantt-tooltip"
      ref="tooltip"
    >
      <div class="tooltip-header">
        <img
          v-if="hoveredInterval.avatarUrl"
          :src="hoveredInterval.avatarUrl"
          :alt="hoveredInterval.operatorName"
          class="tooltip-avatar"
        />
        <div class="tooltip-title-box">
          <span class="tooltip-title">{{ hoveredInterval.operatorName || '空置槽位' }}</span>
          <span class="tooltip-subtitle">{{ hoveredInterval.roomName }} · 槽位 {{ hoveredInterval.slotIndex + 1 }}</span>
        </div>
        <span class="tooltip-status-tag" :class="hoveredInterval.status">
          {{ hoveredInterval.condensedCount ? `${hoveredInterval.condensedCount} 段合并显示` : hoveredInterval.status === 'working' ? '在岗作业' : hoveredInterval.status === 'resting' ? '宿舍恢复' : hoveredInterval.status === 'exhausted' ? '疲劳工作' : '待机闲置' }}
        </span>
      </div>
      <div class="tooltip-body">
        <div class="tooltip-row">
          <span class="row-label">时间区间：</span>
          <span class="row-val">T+{{ hoveredInterval.start.toFixed(2) }}h ~ T+{{ hoveredInterval.end.toFixed(2) }}h</span>
        </div>
        <div class="tooltip-row">
          <span class="row-label">持续时长：</span>
          <span class="row-val highlight">{{ hoveredInterval.duration.toFixed(2) }} 小时</span>
        </div>
        <div v-if="hoveredInterval.startMorale !== undefined" class="tooltip-row">
          <span class="row-label">心情演化：</span>
          <span class="row-val">
            {{ hoveredInterval.startMorale.toFixed(1) }} → {{ hoveredInterval.endMorale?.toFixed(1) }} / 24
          </span>
        </div>
        <div v-if="hoveredInterval.efficiencyPercent !== undefined" class="tooltip-row">
          <span class="row-label">设施效率：</span>
          <span class="row-val eff-val">+{{ hoveredInterval.efficiencyPercent.toFixed(1) }}%</span>
        </div>
      </div>
    </div>

    <!-- Event Tooltip -->
    <div
      v-if="hoveredEvent"
      class="gantt-tooltip event-tooltip"
      ref="tooltip"
    >
      <div class="tooltip-header">
        <span class="event-icon">{{ hoveredEvent.icon }}</span>
        <span class="tooltip-title">{{ hoveredEvent.label }}</span>
        <span class="tooltip-time">T+{{ hoveredEvent.time.toFixed(2) }}h</span>
      </div>
      <div class="tooltip-body">
        <p class="event-desc">{{ hoveredEvent.description }}</p>
      </div>
    </div>
  </template>
</template>

<style scoped>
.cursor-info strong {
  color: #42d6c7;
}

/* Scrubber / Crosshair */
.scrubber-cursor,
.scrubber-line,
.gantt-tooltip {
  will-change: transform;
}

.scrubber-cursor {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: #42d6c7;
  pointer-events: none;
  z-index: 20;
}

.scrubber-badge {
  position: absolute;
  top: 2px;
  left: 3px;
  background: #42d6c7;
  color: #0b1e1b;
  font-size: 9px;
  font-weight: 700;
  padding: 1px 4px;
  border-radius: 2px;
  white-space: nowrap;
}

.scrubber-line {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 1px;
  background: rgba(66, 214, 199, 0.6);
  box-shadow: 0 0 6px rgba(66, 214, 199, 0.4);
}

/* Floating Tooltip */
.gantt-tooltip {
  position: fixed;
  z-index: 1000;
  background: #1a222c;
  border: 1px solid rgba(66, 214, 199, 0.5);
  box-shadow: 0 4px 20px rgba(0, 0, 0, 0.6);
  border-radius: 4px;
  padding: 10px 12px;
  pointer-events: none;
  font-size: 11px;
  color: #e9f2f4;
  min-width: 200px;
  max-width: min(280px, calc(100vw - 8px));
}

.tooltip-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  padding-bottom: 6px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}

.tooltip-avatar {
  width: 28px;
  height: 28px;
  border-radius: 3px;
  object-fit: cover;
}

.tooltip-title-box {
  display: flex;
  flex-direction: column;
}

.tooltip-title {
  font-size: 13px;
  font-weight: 600;
  color: #fff;
}

.tooltip-subtitle {
  font-size: 10px;
  color: #8da5ac;
}

.tooltip-status-tag {
  margin-left: auto;
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 2px;
  font-weight: 600;
}

.tooltip-status-tag.working { background: rgba(16, 185, 129, 0.2); color: #34d399; }
.tooltip-status-tag.resting { background: rgba(99, 102, 241, 0.2); color: #818cf8; }
.tooltip-status-tag.exhausted { background: rgba(239, 68, 68, 0.2); color: #f87171; }
.tooltip-status-tag.idle { background: rgba(255, 255, 255, 0.1); color: #94a3b8; }

.tooltip-body {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.tooltip-row {
  display: flex;
  justify-content: space-between;
}

.row-label {
  color: #8da5ac;
}

.row-val {
  color: #e9f2f4;
  font-family: Consolas, monospace;
}

.row-val.highlight {
  color: #f0bd5b;
  font-weight: 600;
}

.row-val.eff-val {
  color: #42d6c7;
  font-weight: 600;
}

.event-tooltip .event-desc {
  margin: 0;
  line-height: 1.5;
  color: #cbd5e1;
}

.tooltip-time {
  margin-left: auto;
  color: #f0bd5b;
  font-family: Consolas, monospace;
}
</style>
