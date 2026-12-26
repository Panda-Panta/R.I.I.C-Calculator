/**
 * @vitest-environment jsdom
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { NInputNumber, NSelect } from 'naive-ui'
import BackupPlanEditor from './BackupPlanEditor.vue'
import { useRosterWorkbenchStore } from '../../workbench/store'

describe('BackupPlanEditor.vue', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('renders empty list placeholder when no backup plans exist', () => {
    const store = useRosterWorkbenchStore()
    store.workspace.compatibility.backupPlans = []
    const wrapper = mount(BackupPlanEditor)

    expect(wrapper.text()).toContain('副表调度管理')
    expect(wrapper.text()).toContain('暂无副表配置')
    expect(wrapper.find('[data-test="add-backup-plan-btn"]').exists()).toBe(true)
  })

  it('renders existing backup plans list and displays badges and humanized condition', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.compatibility.backupPlans = [
      {
        name: '莱茵强制休息',
        trigger_timing: 'BEFORE_PLANNING',
        trigger: {
          left: "op_data.operators['薇薇安娜'].is_resting()",
          operator: 'and',
          right: "op_data.operators['阿罗玛'].is_working()",
        },
        task: {
          dormitory_2: ['Current', 'Current', 'Current', 'Current', '夕'],
        },
        conf: { ling_xi: 1 },
      },
      {
        name: '远牙动态低优',
        trigger_timing: 'END',
        trigger: "op_data.operators['远牙'].current_mood() > 12",
        task: {},
        conf: { ling_xi: 1 },
      },
    ]

    const wrapper = mount(BackupPlanEditor)

    expect(wrapper.find('[data-test="backup-plan-card-0"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="backup-plan-card-1"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('莱茵强制休息')
    expect(wrapper.text()).toContain('远牙动态低优')
    expect(wrapper.text()).toContain('薇薇安娜休息中')
    expect(wrapper.find('[data-test="plan-timing-select"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('按条件收敛应用副表')
  })

  it('supports adding a new backup plan', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.compatibility.backupPlans = []
    const wrapper = mount(BackupPlanEditor)

    await wrapper.find('[data-test="add-backup-plan-btn"]').trigger('click')

    expect(store.workspace.compatibility.backupPlans).toHaveLength(1)
    expect(wrapper.find('[data-test="backup-plan-card-0"]').exists()).toBe(true)
  })

  it('supports moving a backup plan up and down', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.compatibility.backupPlans = [
      { name: 'Plan A', trigger_timing: 'BEFORE_PLANNING', trigger: 'True' },
      { name: 'Plan B', trigger_timing: 'BEFORE_PLANNING', trigger: 'True' },
    ]
    const wrapper = mount(BackupPlanEditor)

    // Move down Plan A (index 0)
    await wrapper.find('[data-test="move-down-plan-0"]').trigger('click')

    const plans = store.workspace.compatibility.backupPlans as Array<{ name: string }>
    expect(plans[0]?.name).toBe('Plan B')
    expect(plans[1]?.name).toBe('Plan A')

    // Move up Plan A (now index 1)
    await wrapper.find('[data-test="move-up-plan-1"]').trigger('click')
    expect(plans[0]?.name).toBe('Plan A')
  })

  it('supports duplicating a backup plan', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.compatibility.backupPlans = [
      { name: 'Plan A', trigger_timing: 'BEFORE_PLANNING', trigger: 'True' },
    ]
    const wrapper = mount(BackupPlanEditor)

    await wrapper.find('[data-test="dup-plan-0"]').trigger('click')

    const plans = store.workspace.compatibility.backupPlans as Array<{ name: string }>
    expect(plans).toHaveLength(2)
    expect(plans[1]?.name).toBe('Plan A (副本)')
  })

  it('supports deleting a backup plan', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.compatibility.backupPlans = [
      { name: 'Plan A', trigger_timing: 'BEFORE_PLANNING', trigger: 'True' },
      { name: 'Plan B', trigger_timing: 'BEFORE_PLANNING', trigger: 'True' },
    ]
    const wrapper = mount(BackupPlanEditor)

    await wrapper.find('[data-test="del-plan-0"]').trigger('click')

    const plans = store.workspace.compatibility.backupPlans as Array<{ name: string }>
    expect(plans).toHaveLength(1)
    expect(plans[0]?.name).toBe('Plan B')
  })

  it('filters backup plans by search query', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.compatibility.backupPlans = [
      { name: '莱茵强制休息', trigger_timing: 'BEFORE_PLANNING', trigger: 'True' },
      { name: '感知下班', trigger_timing: 'BEFORE_PLANNING', trigger: 'True' },
    ]
    const wrapper = mount(BackupPlanEditor)

    const searchInput = wrapper.find('[data-test="backup-plan-search"] input')
    await searchInput.setValue('感知')

    expect(wrapper.text()).toContain('感知下班')
    expect(wrapper.text()).not.toContain('莱茵强制休息')
  })

  it('shows live condition syntax validation and humanized preview', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.compatibility.backupPlans = [
      {
        name: '测试副表',
        trigger_timing: 'BEFORE_PLANNING',
        trigger: "op_data.operators['令'].is_resting() == True",
      },
    ]
    const wrapper = mount(BackupPlanEditor)

    // Check valid status
    const status = wrapper.find('[data-test="trigger-validation-status"]')
    expect(status.text()).toContain('语法有效')

    const preview = wrapper.find('[data-test="trigger-humanized-preview"]')
    expect(preview.text()).toContain('令')

    // Change to invalid expression
    const input = wrapper.find('[data-test="trigger-expression-input"] textarea')
    await input.setValue("op_data.operators['令'].is_resting( == True")

    expect(wrapper.find('[data-test="trigger-validation-status"]').text()).toContain('语法错误')
  })

  it('allows adding and configuring facility task', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.compatibility.backupPlans = [
      {
        name: '测试副表',
        trigger_timing: 'BEFORE_PLANNING',
        trigger: 'True',
        task: {},
      },
    ]
    const wrapper = mount(BackupPlanEditor)

    // Switch to task tab
    const exposed = wrapper.vm as unknown as { activeDetailTab: string; handleAddFacilityTask: () => void; selectedFacilityToAdd: string }
    exposed.activeDetailTab = 'task'
    exposed.selectedFacilityToAdd = 'dormitory_3'
    exposed.handleAddFacilityTask()
    await wrapper.vm.$nextTick()

    const plan = store.workspace.compatibility.backupPlans[0] as { task: Record<string, string[]> }
    expect(plan.task.dormitory_3).toBeDefined()
    expect(plan.task.dormitory_3).toHaveLength(5)
    expect(plan.task.dormitory_3?.[0]).toBe('Current')
  })

  it('edits native group tasks without replacing the room tasks or extension fields', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.mainPlan.facilities.room_1_1.slots[0]!.groupId = '主表绑组'
    const trigger = { left: 'True', operator: 'and', right: 'False' }
    const plan = {
      name: '整组休息',
      trigger,
      trigger_timing: 'BEFORE_PLANNING',
      task: { dormitory_1: ['Free'] },
      group_tasks: [{ group: '主表绑组', mode: 'forced', extension: { keep: [1] } }],
    }
    store.workspace.compatibility.backupPlans = [
      plan,
      { name: '额外绑组', trigger: 'False', plan: { room_1_1: { plans: [
        { agent: '芬', group_bindings: [{ group: '副表额外绑组', replacement: ['香草'] }] },
      ] } } },
    ]
    const before = JSON.stringify(store.workspace)
    const wrapper = mount(BackupPlanEditor)
    const exposed = wrapper.vm as unknown as { activeDetailTab: string }
    exposed.activeDetailTab = 'task'
    await wrapper.vm.$nextTick()
    expect(JSON.stringify(store.workspace)).toBe(before)

    const select = (id: string) => wrapper.findAllComponents(NSelect).find(item => item.attributes('data-test') === id)!
    expect(select('backup-group-task-action-0').props('value')).toBe('off')
    expect(select('add-backup-group-task').props('options')).toEqual([{ label: '副表额外绑组', value: '副表额外绑组' }])
    select('add-backup-group-task').vm.$emit('update:value', '副表额外绑组')
    await wrapper.vm.$nextTick()
    select('backup-group-task-mode-1').vm.$emit('update:value', 'while_active')
    await wrapper.vm.$nextTick()
    select('backup-group-task-action-0').vm.$emit('update:value', 'on')
    await wrapper.vm.$nextTick()
    expect(select('backup-group-task-mode-0').props('options')?.map(option => option.value)).toEqual(['once', 'forced'])
    select('backup-group-task-mode-0').vm.$emit('update:value', 'while_active')
    await wrapper.vm.$nextTick()
    expect(store.workspace.compatibility.backupPlans[0]).toEqual({
      ...plan,
      group_tasks: [
        { group: '主表绑组', action: 'on', mode: 'forced', extension: { keep: [1] } },
        { group: '副表额外绑组', action: 'off', mode: 'while_active' },
      ],
    })
    select('backup-group-task-action-1').vm.$emit('update:value', 'on')
    await wrapper.vm.$nextTick()
    expect(select('backup-group-task-mode-1').props('value')).toBe('once')
    select('backup-group-task-mode-1').vm.$emit('update:value', 'forced')
    await wrapper.vm.$nextTick()
    await wrapper.find('[data-test="remove-backup-group-task-0"]').trigger('click')
    expect(store.workspace.compatibility.backupPlans[0]).toEqual({
      ...plan,
      group_tasks: [{ group: '副表额外绑组', action: 'on', mode: 'forced' }],
    })
    wrapper.unmount()
  })

  it('keeps scalar overrides distinct from inheritance and restricts drone targets to built production rooms', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.mainPlan.facilities.room_1_2.level = 0
    const plan = { name: '副表', trigger: { left: 'True' }, conf: { extra: { keep: 1 } }, future: 42 }
    store.workspace.compatibility.backupPlans = [structuredClone(plan)]
    const wrapper = mount(BackupPlanEditor)
    const exposed = wrapper.vm as unknown as { activeDetailTab: string }
    exposed.activeDetailTab = 'conf'
    await wrapper.vm.$nextTick()
    expect(store.workspace.compatibility.backupPlans[0]).toEqual(plan)
    const select = (id: string) => wrapper.findAllComponents(NSelect).find(item => item.attributes('data-test') === id)!
    const free = select('conf-free-room'), room = select('conf-drone-room')
    const limit = wrapper.getComponent(NInputNumber)
    expect(free.props('value')).toBe('inherit')
    expect(room.props('options')?.map(option => option.value)).toEqual(['inherit', '', 'room_1_1', 'room_2_1', 'room_2_2', 'room_3_1', 'room_3_2'])
    expect(limit.props('min')).toBe(20)
    expect(limit.props('precision')).toBe(0)
    room.vm.$emit('update:value', '')
    await wrapper.vm.$nextTick()
    expect(wrapper.get('[data-test="backup-plan-card-0"]').text()).toContain('包含策略覆盖')
    free.vm.$emit('update:value', 'off')
    limit.vm.$emit('update:value', 20)
    await wrapper.vm.$nextTick()
    const expected = (free_room: boolean | null, drone_room: string | null, drone_count_limit: number | null) => ({
      ...plan, conf: { ...plan.conf, free_room, drone_room, drone_count_limit },
    })
    expect(store.workspace.compatibility.backupPlans[0]).toEqual(expected(false, '', 20))
    room.vm.$emit('update:value', 'room_3_1')
    free.vm.$emit('update:value', 'on')
    await wrapper.vm.$nextTick()
    expect(store.workspace.compatibility.backupPlans[0]).toEqual(expected(true, 'room_3_1', 20))
    room.vm.$emit('update:value', 'inherit')
    free.vm.$emit('update:value', 'inherit')
    limit.vm.$emit('update:value', null)
    await wrapper.vm.$nextTick()
    expect(store.workspace.compatibility.backupPlans[0]).toEqual(expected(null, null, null))
    expect(wrapper.get('[data-test="backup-plan-card-0"]').text()).not.toContain('包含策略覆盖')
    wrapper.unmount()
  })

  it('flags imported invalid overrides instead of presenting them as active settings', async () => {
    const store = useRosterWorkbenchStore()
    const plan = { name: '副表', trigger: 'True', conf: { free_room: 'invalid', drone_count_limit: 20.5, drone_room: 'room_1_3' } }
    store.workspace.compatibility.backupPlans = [structuredClone(plan)]
    const wrapper = mount(BackupPlanEditor)
    const exposed = wrapper.vm as unknown as { activeDetailTab: string }
    exposed.activeDetailTab = 'conf'
    await wrapper.vm.$nextTick()
    const alerts = wrapper.findAll('[role="alert"]').map(node => node.text()).join('')
    expect(alerts).toContain('不养闲人')
    expect(alerts).toContain('无人机阈值')
    expect(alerts).toContain('制造站或贸易站')
    expect(store.workspace.compatibility.backupPlans[0]).toEqual(plan)
    wrapper.unmount()
  })

  it('supports conf policy overrides management', async () => {
    const store = useRosterWorkbenchStore()
    store.workspace.compatibility.backupPlans = [
      {
        name: '测试副表',
        trigger_timing: 'BEFORE_PLANNING',
        trigger: 'True',
        conf: {
          ling_xi: 1,
          exhaust_require: '令,夕',
        },
      },
    ]
    const wrapper = mount(BackupPlanEditor)

    const exposed = wrapper.vm as unknown as {
      activeDetailTab: string
      addConfOperator: (key: string, op: string) => void
      removeConfOperator: (key: string, idx: number) => void
      getConfOperatorList: (key: string) => string[]
    }
    exposed.activeDetailTab = 'conf'

    expect(exposed.getConfOperatorList('exhaust_require')).toContain('令')
    expect(exposed.getConfOperatorList('exhaust_require')).toContain('夕')

    exposed.addConfOperator('exhaust_require', '薇薇安娜')
    expect(exposed.getConfOperatorList('exhaust_require')).toContain('薇薇安娜')

    exposed.removeConfOperator('exhaust_require', 0)
    expect(exposed.getConfOperatorList('exhaust_require')).not.toContain('令')
  })

  it('edits multiple group memberships and exclusive type without rewriting AST or extensions', async () => {
    const store = useRosterWorkbenchStore()
    const ast = { left: 'True', operator: 'and', right: 'False' }
    store.workspace.compatibility.unrecognizedFields.backup_groups = [{ id: 'rest', name: '恢复组', trigger: ast, extra: 3 }]
    store.workspace.compatibility.backupPlans = [{ name: '旧副表', trigger: ast, extension: { keep: [1] } }]
    const before = JSON.stringify(store.workspace)
    const wrapper = mount(BackupPlanEditor)
    expect(JSON.stringify(store.workspace)).toBe(before)
    const groupSelect = wrapper.findAllComponents(NSelect).find(select => select.attributes('data-test') === 'plan-group-select')!
    expect(wrapper.get('.membership-help').text()).toContain('同时占用')
    const typeSelect = wrapper.findAllComponents(NSelect).find(select => select.attributes('data-test') === 'plan-type-select')!
    groupSelect.vm.$emit('update:value', ['default', 'rest'])
    await wrapper.vm.$nextTick()
    typeSelect.vm.$emit('update:value', 'exclusive')
    await wrapper.vm.$nextTick()
    expect(store.workspace.compatibility.backupPlans[0]).toEqual({ name: '旧副表', trigger: ast, extension: { keep: [1] }, group_ids: ['default', 'rest'], type: 'exclusive' })
    expect(store.workspace.compatibility.unrecognizedFields.backup_groups).toEqual([{ id: 'rest', name: '恢复组', trigger: ast, extra: 3 }])
    groupSelect.vm.$emit('update:value', [])
    await wrapper.vm.$nextTick()
    expect((store.workspace.compatibility.backupPlans[0] as { group_ids: string[] }).group_ids).toEqual(['default'])
    wrapper.unmount()
  })
})
