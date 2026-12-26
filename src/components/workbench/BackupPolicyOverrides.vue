<script setup lang="ts">
import { computed } from 'vue'
import { NInputNumber, NSelect } from 'naive-ui'
import type { RosterWorkspace } from '../../domain/roster'
import { droneFacilities } from '../../workbench/droneTargets'
import { normalizeMowerFileDroneLimit } from '../../domain/droneCapacity'
import { normalizeMowerFreeRoom } from '../../scheduler/mowerBackupConfig'

const props = defineProps<{ workspace: RosterWorkspace; conf: Record<string, unknown> }>()
const emit = defineEmits<{ change: [key: string, value: string | number | boolean | null] }>()
const inherit = { label: '继承', value: 'inherit' }
const freeOptions = [inherit, { label: '开启', value: 'on' }, { label: '关闭', value: 'off' }]
const roomOptions = computed(() => [
  inherit,
  { label: '不指定专站', value: '' },
  ...droneFacilities(props.workspace)
    .filter(({ roomId }) => props.workspace.mainPlan.facilities[roomId].level > 0)
    .map(({ label, roomId }) => ({ label, value: roomId })),
])
const free = computed(() => {
  const value = props.conf.free_room
  if (value == null) return 'inherit'
  try { return normalizeMowerFreeRoom(value) ? 'on' : 'off' }
  catch { return null }
})
const room = computed(() => {
  const value = props.conf.drone_room
  if (value == null) return 'inherit'
  return roomOptions.value.some(option => option.value === value && option !== inherit) ? String(value) : null
})
const limit = computed(() => {
  if (props.conf.drone_count_limit == null) return null
  try { return normalizeMowerFileDroneLimit(props.conf.drone_count_limit) }
  catch { return null }
})
</script>

<template>
  <section aria-label="宿舍与无人机策略">
    <div class="policy-controls">
      <div>
        宿舍不养闲人
        <n-select
          aria-label="宿舍不养闲人" data-test="conf-free-room" :options="freeOptions"
          :value="free"
          @update:value="emit('change', 'free_room', $event === 'inherit' ? null : $event === 'on')"
        />
      </div>
      <div>
        无人机使用阈值（架）
        <n-input-number
          aria-label="无人机使用阈值" data-test="conf-drone-limit" clearable placeholder="继承"
          :min="20" :max="Number.MAX_SAFE_INTEGER" :precision="0" :value="limit"
          @update:value="emit('change', 'drone_count_limit', $event)"
        />
      </div>
      <div>
        无人机加速目标
        <n-select
          aria-label="无人机加速目标" data-test="conf-drone-room" :options="roomOptions" :value="room"
          @update:value="emit('change', 'drone_room', $event === 'inherit' ? null : $event)"
        />
      </div>
    </div>
    <p>继承主表或前一张已生效副表的设置。阈值至少 20 架，清空即继承。计算时关闭无人机优先于副表设置。理想跑单下，选“不指定专站”后不会向特定站派机。</p>
    <p v-if="free === null" role="alert">导入的宿舍不养闲人设置无效，请重新选择。</p>
    <p v-if="conf.drone_count_limit != null && limit === null" role="alert">导入的无人机阈值无效，请重新填写。</p>
    <p v-if="room === null" role="alert">当前目标不是已建造的制造站或贸易站，请重新选择。</p>
  </section>
</template>

<style scoped>
.policy-controls { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr)); gap: 10px; font-size: .85rem; line-height: 2; }
p { color: #94a3b8; font-size: .78rem; line-height: 1.6; margin: 8px 0 18px; }
[role="alert"] { color: #f87171; }
</style>
