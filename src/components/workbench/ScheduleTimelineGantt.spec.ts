/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { toPng } from 'html-to-image'
import { markRaw, nextTick } from 'vue'
import ScheduleTimelineGantt from './ScheduleTimelineGantt.vue'
import type { ScheduleSimulationReport } from '../../simulator/scheduleSimulation'
import { buildTimelineData } from '../../workbench/timeline/timelineModel'

vi.mock('html-to-image', () => ({
  toPng: vi.fn().mockResolvedValue('data:image/png;base64,mockpng'),
  toBlob: vi.fn().mockResolvedValue(new Blob(['mock'])),
}))

function createSampleReport(): ScheduleSimulationReport {
  return {
    schemaVersion: 1,
    engine: 'mower-morale-v1',
    success: true,
    elapsedHours: 48,
    observedHours: 48,
    assumptions: {
      sampleHours: 48,
      warmupHours: 0,
      maxStepHours: 0.25,
      warmupModel: 'continuous',
      restingThreshold: 0.65,
      operationDurationHours: 0,
      dormAtmosphere: '',
      singleRecoveryTarget: '',
    },
    inputs: {
      schedule: {
        schemaVersion: 1,
        rooms: [
          {
            roomId: 'room_1_1',
            type: 'manufacture',
            level: 3,
            capacity: 2,
            slots: [
              {
                roomId: 'room_1_1',
                slotIndex: 0,
                occupant: { kind: 'operator', operatorId: 'char_102_texas' },
                primaryOperatorId: 'char_102_texas',
                orderedCandidates: ['char_198_blackd'],
                groupId: null,
                role: 'work',
              },
              {
                roomId: 'room_1_1',
                slotIndex: 1,
                occupant: { kind: 'operator', operatorId: 'char_002_amiya' },
                primaryOperatorId: 'char_002_amiya',
                orderedCandidates: [],
                groupId: null,
                role: 'work',
              },
            ],
          },
          {
            roomId: 'room_1_3',
            type: 'trading',
            level: 3,
            capacity: 1,
            slots: [
              {
                roomId: 'room_1_3',
                slotIndex: 0,
                occupant: { kind: 'operator', operatorId: 'char_108_silent' },
                primaryOperatorId: 'char_108_silent',
                orderedCandidates: [],
                groupId: null,
                role: 'work',
              },
            ],
          },
          {
            roomId: 'dormitory_1',
            type: 'dormitory',
            level: 5,
            capacity: 1,
            slots: [
              {
                roomId: 'dormitory_1',
                slotIndex: 0,
                occupant: { kind: 'free' },
                primaryOperatorId: null,
                orderedCandidates: [],
                groupId: null,
                role: 'free-rest',
              },
            ],
          },
        ],
        operators: {},
        restPools: [],
        policies: {} as any,
        fiammettaPolicies: [],
        runOrderPolicies: [],
        diagnostics: [],
        assumptions: {} as any,
      } as any,
      options: {},
    },
    operators: [
      { operatorId: 'char_102_texas', operatorName: '德克萨斯', mainWorkHours: 24, substituteWorkHours: 0, workHours: 24, exhaustedHours: 0, restHours: 24, idleHours: 0, workFraction: 0.5, workRestRatio: 1, initialMorale: 24, finalMorale: 24 },
      { operatorId: 'char_198_blackd', operatorName: '黑角', mainWorkHours: 0, substituteWorkHours: 24, workHours: 24, exhaustedHours: 0, restHours: 0, idleHours: 24, workFraction: 0.5, workRestRatio: null, initialMorale: 24, finalMorale: 12 },
    ],
    rooms: [
      { roomId: 'room_1_1', roomType: 'manufacture', averageEfficiencyPercent: 130, efficiencyPercentHours: 6240, occupiedHours: 48, teams: [] },
      { roomId: 'room_1_3', roomType: 'trading', averageEfficiencyPercent: 100, efficiencyPercentHours: 4800, occupiedHours: 48, teams: [] },
      { roomId: 'dormitory_1', roomType: 'dormitory', averageEfficiencyPercent: 100, efficiencyPercentHours: 4800, occupiedHours: 48, teams: [] },
    ],
    events: [
      { time: 24, type: 'shift-off', operators: ['char_102_texas'] },
      { time: 24, type: 'shift-on', operators: ['char_198_blackd'] },
    ],
    segments: [
      { start: 0, end: 24, occupants: { room_1_1_0: 'char_102_texas', room_1_1_1: 'char_002_amiya', room_1_3_0: 'char_108_silent' }, bedOccupants: {}, morale: { char_102_texas: 12, char_198_blackd: 24 }, efficiencyPercent: { room_1_1: 130, room_1_3: 100 } },
      { start: 24, end: 48, occupants: { room_1_1_0: 'char_198_blackd', room_1_1_1: 'char_002_amiya', room_1_3_0: 'char_108_silent' }, bedOccupants: { dormitory_1_0: 'char_102_texas' }, morale: { char_102_texas: 24, char_198_blackd: 12 }, efficiencyPercent: { room_1_1: 130, room_1_3: 100 } },
    ],
    diagnostics: [],
  }
}

function createLongReport(backupEventTimes: number[] = [80, 160]): ScheduleSimulationReport {
  const report = createSampleReport()
  report.observedHours = 336
  report.elapsedHours = 336
  report.assumptions.sampleHours = 336
  report.events = backupEventTimes.map((time, index): ScheduleSimulationReport['events'][number] => ({
    time,
    type: 'backup-plan',
    operators: [],
    active: true,
    backupName: `副表${index + 1}`,
    timing: 'AFTER_PLANNING',
  }))
  return report
}

function fakeAnimationFrames() {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
  return async () => {
    vi.advanceTimersToNextFrame()
    await nextTick()
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ScheduleTimelineGantt.vue', () => {
  it('reveals worker-prepared timeline data without rebuilding it on expansion', async () => {
    const report = createSampleReport()
    const timelineData = buildTimelineData(report)
    report.segments = []
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report, timelineData, initiallyCollapsed: true },
    })
    expect(wrapper.find('.gantt-container').exists()).toBe(false)
    await wrapper.find('[data-test="toggle-gantt-visibility"]').trigger('click')
    expect(wrapper.find('.gantt-container').exists()).toBe(true)
    expect(wrapper.text()).toContain('德克萨斯')
  })
  it('renders empty state when report is null', () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: null },
    })

    expect(wrapper.find('.gantt-empty-state').exists()).toBe(true)
    expect(wrapper.text()).toContain('暂无时间轴数据')
  })

  it('renders gantt container and tracks when report is present', () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createSampleReport() },
    })

    expect(wrapper.find('.gantt-empty-state').exists()).toBe(false)
    expect(wrapper.find('.gantt-container').exists()).toBe(true)
    expect(wrapper.findAll('.facility-group').length).toBeGreaterThan(0)
    expect(wrapper.text()).toContain('制造站')
    expect(wrapper.text()).toContain('德克萨斯')
  })

  it('switches between facility view and operator view', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createSampleReport() },
    })

    // Initially in facility view
    expect(wrapper.findAll('.facility-group').length).toBeGreaterThan(0)
    expect(wrapper.findAll('.operator-track-row').length).toBe(0)

    // Switch to operator view
    await wrapper.find('[data-test="view-mode-operator"]').trigger('click')
    expect(wrapper.findAll('.facility-group').length).toBe(0)
    expect(wrapper.findAll('.operator-track-row').length).toBeGreaterThan(0)

    // Switch back to facility view
    await wrapper.find('[data-test="view-mode-facility"]').trigger('click')
    expect(wrapper.findAll('.facility-group').length).toBeGreaterThan(0)
  })

  it('filters facilities by chip category', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createSampleReport() },
    })

    const chips = wrapper.findAll('.chip-btn')
    const tradeChip = chips.find((c) => c.text().includes('贸易站'))
    expect(tradeChip).toBeDefined()

    await tradeChip!.trigger('click')
    const groups = wrapper.findAll('.facility-group')
    expect(groups).toHaveLength(1)
    expect(groups[0]?.text()).toContain('贸易站')
  })

  it('filters tracks by search input', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createSampleReport() },
    })

    const searchInput = wrapper.find('.gantt-search-input')
    await searchInput.setValue('黑角')

    // Only facilities containing Black Horn should remain
    const groups = wrapper.findAll('.facility-group')
    expect(groups.every((g) => g.text().includes('黑角'))).toBe(true)
  })

  it('updates time zoom window on preset buttons', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createSampleReport() },
    })

    const zoomBtns = wrapper.findAll('.zoom-btn')
    const btn24 = zoomBtns.find((b) => b.text() === '24h')
    expect(btn24).toBeDefined()

    await btn24!.trigger('click')
    expect(wrapper.find('.time-window-info').text()).toContain('24.0h')
  })

  it('navigates timeline windows forward and backward', async () => {
    // Report has 48 hours total
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createSampleReport() },
    })

    // Switch to 24h window
    const btn24 = wrapper.findAll('.zoom-btn').find((b) => b.text() === '24h')
    await btn24!.trigger('click')

    // Initial window: T+0.0h to T+24.0h
    expect(wrapper.find('.time-window-info').text()).toContain('T+0.0h 至 T+24.0h')

    // Next window button
    const nextBtn = wrapper.find('[data-test="nav-next-window"]')
    expect(nextBtn.attributes('disabled')).toBeUndefined()
    await nextBtn.trigger('click')

    // Should now be T+24.0h to T+48.0h
    expect(wrapper.find('.time-window-info').text()).toContain('T+24.0h 至 T+48.0h')

    // Next window button should now be disabled (reached end of 48h)
    expect(nextBtn.attributes('disabled')).toBeDefined()

    // Previous window button
    const prevBtn = wrapper.find('[data-test="nav-prev-window"]')
    expect(prevBtn.attributes('disabled')).toBeUndefined()
    await prevBtn.trigger('click')

    // Back to T+0.0h to T+24.0h
    expect(wrapper.find('.time-window-info').text()).toContain('T+0.0h 至 T+24.0h')
    expect(prevBtn.attributes('disabled')).toBeDefined()
  })

  it('jumps to start and end with jump buttons', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createSampleReport() },
    })

    const btn24 = wrapper.findAll('.zoom-btn').find((b) => b.text() === '24h')
    await btn24!.trigger('click')

    // Jump to end
    const jumpEndBtn = wrapper.find('[data-test="nav-jump-end"]')
    await jumpEndBtn.trigger('click')
    expect(wrapper.find('.time-window-info').text()).toContain('T+24.0h 至 T+48.0h')

    // Jump to start
    const jumpStartBtn = wrapper.find('[data-test="nav-jump-start"]')
    await jumpStartBtn.trigger('click')
    expect(wrapper.find('.time-window-info').text()).toContain('T+0.0h 至 T+24.0h')
  })

  it('switches window via cycle dropdown selector', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createSampleReport() },
    })

    const btn24 = wrapper.findAll('.zoom-btn').find((b) => b.text() === '24h')
    await btn24!.trigger('click')

    const cycleSelect = wrapper.find('[data-test="cycle-select"]')
    expect(cycleSelect.exists()).toBe(true)

    // Select cycle 1 (second day, index 1)
    await cycleSelect.setValue('1')
    expect(wrapper.find('.time-window-info').text()).toContain('T+24.0h 至 T+48.0h')
  })

  it('controls window duration via range slider from 6h to total hours', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createSampleReport() },
    })

    const slider = wrapper.find('[data-test="window-size-slider"]')
    expect(slider.exists()).toBe(true)
    expect(slider.attributes('min')).toBe('6')
    expect(slider.attributes('max')).toBe('48')

    // Slide window to 12h
    await slider.setValue('12')
    expect(wrapper.find('.time-window-info').text()).toContain('共 12.0 小时')

    // Slide window to minimum 6h
    await slider.setValue('6')
    expect(wrapper.find('.time-window-info').text()).toContain('共 6.0 小时')
  })

  it('supports interactive dragging on overview track', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createSampleReport() },
    })

    // Set window to 12h so overview scrubber is rendered
    const slider = wrapper.find('[data-test="window-size-slider"]')
    await slider.setValue('12')

    const scrubber = wrapper.find('[data-test="gantt-overview-scrubber"]')
    expect(scrubber.exists()).toBe(true)
    expect(scrubber.text()).toContain('支持拖拽滑块实时滑动预览')
  })

  it('opens export modal for full sampling phase facility swimlane gantt chart and handles download', async () => {
    // jsdom cannot navigate to the generated download URL.
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createSampleReport() },
    })

    const exportBtn = wrapper.find('[data-test="export-gantt-btn"]')
    expect(exportBtn.exists()).toBe(true)

    await exportBtn.trigger('click')
    const modal = wrapper.find('[data-test="gantt-export-modal"]')
    expect(modal.exists()).toBe(true)
    expect(modal.text()).toContain('导出设施甘特图 (采样阶段完整长图)')
    expect(modal.text()).toContain('全周期共 48 小时')

    const scaleBtn = wrapper.find('[data-test="scale-btn-compact"]')
    expect(scaleBtn.exists()).toBe(true)
    await scaleBtn.trigger('click')

    const downloadBtn = wrapper.find('[data-test="download-gantt-btn"]')
    expect(downloadBtn.exists()).toBe(true)
    await downloadBtn.trigger('click')
  })

  it('renders backup plan event markers and allows jumping to backup events', async () => {
    const report = createSampleReport()
    report.events.push({
      time: 18.5,
      type: 'backup-plan' as any,
      operators: ['char_002_amiya'],
      active: true,
      backupName: '测试副表A',
      timing: 'AFTER_PLANNING',
    } as any)

    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report },
    })

    const jumpBtn = wrapper.find('[data-test="jump-backup-event-btn"]')
    expect(jumpBtn.exists()).toBe(true)
    expect(jumpBtn.text()).toContain('副表事件 (1次)')

    // Click jump to backup event
    await jumpBtn.trigger('click')
    expect(wrapper.find('.time-window-info').exists()).toBe(true)

    // Ruler marker exists
    const markers = wrapper.findAll('.event-marker')
    expect(markers.some(m => m.text().includes('🔄'))).toBe(true)
  })

  it('supports volume mode and adaptive scaling for 14-day (336h) long timelines', async () => {
    let downloadedName = ''
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloadedName = this.download
    })
    const report = createSampleReport()
    report.observedHours = 336
    report.elapsedHours = 336

    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report },
    })

    const exportBtn = wrapper.find('[data-test="export-gantt-btn"]')
    await exportBtn.trigger('click')

    const modal = wrapper.find('[data-test="gantt-export-modal"]')
    expect(modal.exists()).toBe(true)
    expect(modal.text()).toContain('全周期共 336 小时')
    await wrapper.get('[data-test="download-gantt-btn"]').trigger('click')
    await flushPromises()
    expect(toPng).toHaveBeenLastCalledWith(expect.any(HTMLElement), expect.objectContaining({ pixelRatio: 1 }))
    expect(downloadedName).toBe('基建排班甘特图_设施分道_采样全周期_0h-336h.png')

    // Long cycle scope selector exists (>72h)
    const scopeSelector = wrapper.find('[data-test="scope-mode-selector"]')
    expect(scopeSelector.exists()).toBe(true)

    // Switch to volume mode (分卷超清)
    const volumeBtn = wrapper.find('[data-test="scope-btn-volume"]')
    await volumeBtn.trigger('click')

    const volumeSelect = wrapper.find('[data-test="volume-select"]')
    expect(volumeSelect.exists()).toBe(true)

    // Change volume
    await volumeSelect.setValue('1')
    expect(modal.text()).toContain('第 2 卷')
    await wrapper.get('[data-test="download-gantt-btn"]').trigger('click')
    await flushPromises()
    expect(toPng).toHaveBeenLastCalledWith(expect.any(HTMLElement), expect.objectContaining({ pixelRatio: 2 }))
    expect(downloadedName).toBe('基建排班甘特图_设施分道_第2卷_T+72h-144h.png')
  })

  it('advances through nearby backup events and wraps after the last event', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createLongReport([80, 81, 160]), initialWindowHours: 24 },
    })
    try {
      const jump = wrapper.get('[data-test="jump-backup-event-btn"]')
      for (const expected of ['T+72.0h 至 T+96.0h', 'T+73.0h 至 T+97.0h', 'T+152.0h 至 T+176.0h', 'T+72.0h 至 T+96.0h']) {
        await jump.trigger('click')
        expect(wrapper.get('.time-window-info').text()).toContain(expected)
      }
    } finally {
      wrapper.unmount()
    }
  })

  it('starts backup navigation from the viewport after manual navigation', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createLongReport(), initialWindowHours: 24 },
    })
    try {
      const jump = wrapper.get('[data-test="jump-backup-event-btn"]')
      await jump.trigger('click')
      await wrapper.get('[data-test="nav-jump-start"]').trigger('click')
      await jump.trigger('click')
      expect(wrapper.get('.time-window-info').text()).toContain('T+72.0h 至 T+96.0h')

      await jump.trigger('click')
      await wrapper.get('[data-test="cycle-select"]').setValue('4')
      await jump.trigger('click')
      expect(wrapper.get('.time-window-info').text()).toContain('T+152.0h 至 T+176.0h')
    } finally {
      wrapper.unmount()
    }
  })

  it('starts backup navigation from the viewport after zooming', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createLongReport(), initialWindowHours: 24 },
    })
    try {
      const jump = wrapper.get('[data-test="jump-backup-event-btn"]')
      await jump.trigger('click')
      await wrapper.get('[data-test="window-size-slider"]').setValue('6')
      await jump.trigger('click')
      expect(wrapper.get('.time-window-info').text()).toContain('T+78.0h 至 T+84.0h')
    } finally {
      wrapper.unmount()
    }
  })

  it('clears the backup cursor when a report is replaced without changing its duration', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createLongReport(), initialWindowHours: 24 },
    })
    try {
      await wrapper.get('[data-test="jump-backup-event-btn"]').trigger('click')
      await wrapper.setProps({ report: createLongReport([90, 170]) })
      await wrapper.get('[data-test="jump-backup-event-btn"]').trigger('click')
      expect(wrapper.get('.time-window-info').text()).toContain('T+82.0h 至 T+106.0h')
    } finally {
      wrapper.unmount()
    }
  })

  it('clears the backup cursor when worker-prepared timeline data is replaced', async () => {
    const report = createLongReport()
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report, timelineData: buildTimelineData(report), initialWindowHours: 24 },
    })
    try {
      await wrapper.get('[data-test="jump-backup-event-btn"]').trigger('click')
      await wrapper.setProps({ timelineData: buildTimelineData(createLongReport([90, 170])) })
      await wrapper.get('[data-test="jump-backup-event-btn"]').trigger('click')
      expect(wrapper.get('.time-window-info').text()).toContain('T+82.0h 至 T+106.0h')
    } finally {
      wrapper.unmount()
    }
  })

  it.each(['facility', 'operator'] as const)('aligns the %s lane cursor with the ruler and excludes the label column', async mode => {
    const frame = fakeAnimationFrames()
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createLongReport(), initialWindowHours: 24 },
    })
    try {
      if (mode === 'operator') await wrapper.get('[data-test="view-mode-operator"]').trigger('click')
      const body = wrapper.get('.gantt-tracks-body')
      const lane = wrapper.get('.track-content-lane')
      const ruler = wrapper.get('.ruler-track')
      vi.spyOn(body.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 900, 280))
      vi.spyOn(lane.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(290, 0, 710, 34))
      vi.spyOn(ruler.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(290, 0, 710, 38))
      for (const [clientX, time] of [[290, '0.00'], [645, '12.00'], [1000, '24.00']] as const) {
        await lane.trigger('mousemove', { clientX })
        await frame()
        expect(wrapper.get('.cursor-info').text()).toContain(`T+${time}h`)
        const laneCursor = wrapper.get('.scrubber-line').attributes('style')
        await ruler.trigger('mousemove', { clientX })
        await frame()
        expect(wrapper.get('.cursor-info').text()).toContain(`T+${time}h`)
        expect(wrapper.get('.scrubber-line').attributes('style')).toBe(laneCursor)
      }
      await wrapper.get('.track-label-col').trigger('mousemove', { clientX: 200 })
      expect(wrapper.find('.cursor-info').exists()).toBe(false)
      expect(wrapper.find('.scrubber-line').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('uses the scrolled lane rectangle and current zoom window for cursor time', async () => {
    const frame = fakeAnimationFrames()
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createLongReport(), initialWindowHours: 24 },
    })
    try {
      const lane = wrapper.get('.track-content-lane')
      vi.spyOn(wrapper.get('.gantt-tracks-body').element, 'getBoundingClientRect').mockReturnValue(new DOMRect(-260, 0, 900, 280))
      vi.spyOn(lane.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(-70, 0, 710, 34))
      await wrapper.get('[data-test="window-size-slider"]').setValue('6')
      await wrapper.get('[data-test="nav-next-window"]').trigger('click')
      await lane.trigger('mousemove', { clientX: 285 })
      await frame()
      expect(wrapper.get('.cursor-info').text()).toContain('T+9.00h')
      expect(wrapper.get('.scrubber-line').attributes('style')).toContain('left: 50%')
    } finally {
      wrapper.unmount()
    }
  })

  it('pans by the real lane width when dragging a zoomed timeline', async () => {
    const frame = fakeAnimationFrames()
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createLongReport(), initialWindowHours: 24 },
    })
    try {
      const body = wrapper.get('.gantt-tracks-body')
      const lane = wrapper.get('.track-content-lane')
      vi.spyOn(body.element, 'clientWidth', 'get').mockReturnValue(900)
      vi.spyOn(lane.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(290, 0, 710, 34))
      await wrapper.get('[data-test="nav-next-window"]').trigger('click')
      await lane.trigger('mousedown', { button: 0, clientX: 645 })
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 290 }))
      await frame()
      expect(wrapper.get('.time-window-info').text()).toContain('T+36.0h 至 T+60.0h')
    } finally {
      window.dispatchEvent(new MouseEvent('mouseup'))
      wrapper.unmount()
    }
  })

  it('coalesces pointer moves without redrawing blocks or resurrecting a departed cursor', async () => {
    const frame = fakeAnimationFrames()
    const report = createSampleReport()
    const timelineData = buildTimelineData(report)
    const interval = timelineData.facilityTracks[0]!.slots[0]!.intervals[0]!
    const label = interval.operatorName
    const readLabel = vi.fn(() => label)
    Object.defineProperty(interval, 'operatorName', { get: readLabel })
    const wrapper = mount(ScheduleTimelineGantt, { props: { report, timelineData } })
    try {
      const lane = wrapper.get('.track-content-lane')
      const measure = vi.spyOn(lane.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 480, 34))
      const block = lane.get('.gantt-block')
      await block.trigger('mouseenter', { clientX: 120, clientY: 30 })
      expect(wrapper.get('.gantt-tooltip').text()).toContain(label)
      expect(wrapper.findAll('.gantt-block.highlighted')).toHaveLength(2)
      readLabel.mockClear()
      for (const clientX of [140, 170, 220]) await block.trigger('mousemove', { clientX })
      await frame()
      expect(measure).toHaveBeenCalledTimes(1)
      expect(wrapper.get('.cursor-info').text()).toContain('T+12.00h')
      expect(readLabel).not.toHaveBeenCalled()
      await block.trigger('mousemove', { clientX: 230 })
      await wrapper.get('.gantt-tracks-body').trigger('mouseleave')
      await frame()
      expect(wrapper.find('.cursor-info').exists()).toBe(false)
      expect(wrapper.find('.highlighted').exists()).toBe(false)
      expect(wrapper.find('.gantt-tooltip').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('updates the overview live and flushes release coordinates before the next frame', async () => {
    const frame = fakeAnimationFrames()
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createLongReport(), initialWindowHours: 24 },
    })
    try {
      const track = wrapper.get('.overview-track')
      vi.spyOn(track.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 672, 20))
      await wrapper.get('.overview-window-viewport').trigger('mousedown', { clientX: 120 })
      for (const clientX of [150, 170, 210]) window.dispatchEvent(new MouseEvent('mousemove', { clientX }))
      await frame()
      expect(wrapper.get('.time-window-info').text()).toContain('T+45.0h 至 T+69.0h')
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 240 }))
      window.dispatchEvent(new MouseEvent('mouseup', { clientX: 270 }))
      await nextTick()
      expect(wrapper.get('.time-window-info').text()).toContain('T+75.0h 至 T+99.0h')
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: 320 }))
      await frame()
      expect(wrapper.get('.time-window-info').text()).toContain('T+75.0h 至 T+99.0h')
      expect(track.classes()).not.toContain('is-dragging')
    } finally {
      wrapper.unmount()
    }
  })

  it('keeps the visible block when panning inside it and uses an independent export axis', async () => {
    const report = createSampleReport()
    const timelineData = markRaw(buildTimelineData(report))
    const interval = timelineData.facilityTracks[0]!.slots[0]!.intervals[0]!
    const readLabel = vi.fn(() => '德克萨斯')
    Object.defineProperty(interval, 'operatorName', { get: readLabel })
    const wrapper = mount(ScheduleTimelineGantt, { props: { report, timelineData } })
    try {
      await wrapper.get('[data-test="window-size-slider"]').setValue('6')
      const block = wrapper.get<HTMLElement>('.gantt-block').element
      readLabel.mockClear()
      await wrapper.get('[data-test="nav-step-forward"]').trigger('click')
      expect(wrapper.get('.gantt-block').element).toBe(block)
      expect(readLabel).not.toHaveBeenCalled()
      const axis = wrapper.get<HTMLElement>('.gantt-scroll-wrapper').element.style
      expect(axis.getPropertyValue('--window-start')).toBe('3')
      expect(axis.getPropertyValue('--window-end')).toBe('9')
      expect(block.style.getPropertyValue('--block-start')).toBe('0')
      expect(block.style.getPropertyValue('--block-end')).toBe('24')
      await wrapper.get('[data-test="export-gantt-btn"]').trigger('click')
      const exported = wrapper.get<HTMLElement>('.export-tracks-body .gantt-block').element
      expect(exported.style.left).toBe('0%')
      expect(exported.style.width).toBe('50%')
    } finally {
      wrapper.unmount()
    }
  })

  it('keeps simultaneous markers and their tooltips attached to the same events while panning', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createLongReport([1, 20, 20, 25]), initialWindowHours: 24 },
    })
    try {
      const initial = wrapper.findAll('.event-marker')
      expect(initial).toHaveLength(3)
      await wrapper.get('[data-test="nav-step-forward"]').trigger('click')
      const moved = wrapper.findAll('.event-marker')
      expect(moved).toHaveLength(3)
      expect(moved[0]!.element).toBe(initial[1]!.element)
      expect(moved[1]!.element).toBe(initial[2]!.element)
      await moved[1]!.trigger('mouseenter', { clientX: 145, clientY: 30 })
      expect(wrapper.get('.event-tooltip').text()).toContain('副表3')
      expect(wrapper.get('.event-tooltip').text()).toContain('T+20.00h')
      await moved[1]!.trigger('mouseleave')
      expect(wrapper.find('.event-tooltip').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('includes the last hour when the simulated end is just below an integer', async () => {
    const report = createLongReport([335.5])
    report.observedHours = 335.9999999626769
    const wrapper = mount(ScheduleTimelineGantt, { props: { report, initialWindowHours: 24 } })
    try {
      const slider = wrapper.get<HTMLInputElement>('[data-test="window-size-slider"]')
      expect(slider.attributes('max')).toBe('336')
      await slider.setValue('336')
      expect(wrapper.get('.time-window-info').text()).toContain('T+336.0h')
      expect(wrapper.find('.event-marker').exists()).toBe(true)
      expect(report.observedHours).toBe(335.9999999626769)
      await wrapper.setProps({ report: { ...report, observedHours: 17.75 } })
      expect(slider.attributes('max')).toBe('17.75')
    } finally {
      wrapper.unmount()
    }
  })

  it('clears an event tooltip after keyboard navigation removes its marker', async () => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createLongReport([6, 42]), initialWindowHours: 24 },
    })
    try {
      await wrapper.get('.event-marker').trigger('mouseenter')
      expect(wrapper.get('.event-tooltip').text()).toContain('T+6.00h')
      await wrapper.get('[data-test="nav-next-window"]').trigger('click')
      expect(wrapper.find('.event-tooltip').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('lets horizontal scrolling continue outside the time range at the end', async () => {
    const wrapper = mount(ScheduleTimelineGantt, { props: { report: createSampleReport() } })
    try {
      const tracks = wrapper.get('.gantt-tracks-body').element
      const scroll = () => tracks.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: 200 }))
      expect(scroll()).toBe(true)
      await wrapper.get('[data-test="window-size-slider"]').setValue('24')
      expect(scroll()).toBe(false)
      await nextTick()
      expect(wrapper.get('.time-window-info').text()).toContain('T+12.0h 至 T+36.0h')
    } finally {
      wrapper.unmount()
    }
  })

  it('coalesces duration input, clamps the right edge and commits the final slider value', async () => {
    const frame = fakeAnimationFrames()
    const report = createLongReport()
    report.observedHours = report.elapsedHours = report.assumptions.sampleHours = 1440
    const wrapper = mount(ScheduleTimelineGantt, { props: { report, initialWindowHours: 24 } })
    try {
      const slider = wrapper.get<HTMLInputElement>('[data-test="window-size-slider"]')
      await wrapper.get('[data-test="nav-jump-end"]').trigger('click')
      for (const value of ['48', '72', '168']) {
        slider.element.value = value
        await slider.trigger('input')
      }
      expect(wrapper.get('.time-window-info').text()).toContain('T+1416.0h 至 T+1440.0h')
      await frame()
      expect(wrapper.get('.time-window-info').text()).toContain('T+1272.0h 至 T+1440.0h')
      slider.element.value = '300'
      await slider.trigger('input')
      slider.element.value = '1440'
      await slider.trigger('change')
      expect(wrapper.get('.time-window-info').text()).toContain('T+0.0h 至 T+1440.0h')
      await frame()
      expect(wrapper.find('.overview-track').exists()).toBe(false)
    } finally {
      wrapper.unmount()
    }
  })

  it('stops active drags on blur, report replacement and unmount', async () => {
    const frame = fakeAnimationFrames()
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createLongReport(), initialWindowHours: 24 },
    })
    const track = wrapper.get('.overview-track')
    vi.spyOn(track.element, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 0, 672, 20))
    const move = () => window.dispatchEvent(new MouseEvent('mousemove', { clientX: 500 }))
    try {
      await track.trigger('mousedown', { clientX: 400 })
      expect(wrapper.get('.time-window-info').text()).toContain('T+138.0h 至 T+162.0h')
      move()
      window.dispatchEvent(new Event('blur'))
      await nextTick()
      expect(wrapper.get('.time-window-info').text()).toContain('T+188.0h 至 T+212.0h')
      expect(track.classes()).not.toContain('is-dragging')
      await track.trigger('mousedown', { clientX: 200 })
      move()
      await wrapper.setProps({ report: createSampleReport() })
      await frame()
      expect(wrapper.get('.time-window-info').text()).toContain('T+0.0h 至 T+24.0h')
      expect(track.classes()).not.toContain('is-dragging')
      await track.trigger('mousedown', { clientX: 200 })
      move()
      expect(vi.getTimerCount()).toBe(1)
    } finally {
      wrapper.unmount()
    }
    expect(vi.getTimerCount()).toBe(0)
    move()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('mounts viewport rows on demand, clears hidden hovers, and keeps every export row', async () => {
    type Entry = { target: Element; isIntersecting: boolean }
    let update!: (entries: Entry[]) => void
    const observed = new Set<Element>()
    const disconnect = vi.fn()
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: typeof update) { update = callback }
      observe(el: Element) { observed.add(el) }
      unobserve(el: Element) { observed.delete(el) }
      disconnect = disconnect
    })
    const report = createSampleReport()
    const timelineData = markRaw(buildTimelineData(report))
    const first = timelineData.facilityTracks[0]!.slots[0]!.intervals[0]!
    const readBadge = vi.fn(() => 'manufacture')
    Object.defineProperty(first, 'roomType', { get: readBadge })
    const wrapper = mount(ScheduleTimelineGantt, { props: { report, timelineData } })
    try {
      const lanes = wrapper.findAll('.track-content-lane')
      const target = lanes[0]!.element
      expect(observed.size).toBe(lanes.length)
      expect(wrapper.find('.gantt-block').exists()).toBe(false)
      update([{ target, isIntersecting: true }])
      await nextTick()
      expect(lanes[0]!.findAll('.gantt-block')).toHaveLength(2)
      expect(lanes[1]!.find('.gantt-block').exists()).toBe(false)
      readBadge.mockClear()
      await lanes[0]!.get('.gantt-block').trigger('mouseenter')
      expect(wrapper.find('.gantt-tooltip').exists()).toBe(true)
      expect(wrapper.find('.highlighted').exists()).toBe(true)
      expect(readBadge).not.toHaveBeenCalled()
      update([{ target, isIntersecting: false }])
      await nextTick()
      expect(wrapper.find('.gantt-tooltip').exists()).toBe(false)
      expect(lanes[0]!.find('.gantt-block').exists()).toBe(false)
      await wrapper.get('[data-test="window-size-slider"]').setValue('24')
      await wrapper.get('[data-test="nav-next-window"]').trigger('click')
      expect(readBadge).not.toHaveBeenCalled()
      update([{ target, isIntersecting: true }])
      await nextTick()
      expect(lanes[0]!.findAll('.gantt-block')).toHaveLength(1)
      const replacement = timelineData.facilityTracks[0]!.slots[0]!.intervals[1]!
      expect(lanes[0]!.get('.block-name').text()).toBe(replacement.operatorName)
      await wrapper.get('[data-test="export-gantt-btn"]').trigger('click')
      const exported = wrapper.findAll('.export-tracks-body .track-content-lane')
      expect(exported).toHaveLength(lanes.length)
      expect(exported.every(lane => lane.find('.gantt-block').exists())).toBe(true)
      expect(observed.size).toBe(lanes.length)
    } finally {
      wrapper.unmount()
      vi.unstubAllGlobals()
    }
    expect(observed.size).toBe(0)
    expect(disconnect).toHaveBeenCalledOnce()
  })

  it.each([[0, 24, 24, 48], [24, 0, 48, 24]])('includes both ends in marker windows starting with %d', async (...times) => {
    const wrapper = mount(ScheduleTimelineGantt, {
      props: { report: createLongReport(times), initialWindowHours: 24 },
    })
    try {
      expect(wrapper.findAll('.event-marker')).toHaveLength(3)
      await wrapper.get('[data-test="nav-next-window"]').trigger('click')
      const markers = wrapper.findAll('.event-marker')
      expect(markers).toHaveLength(3)
      const expected = times.map((time, i) => ({ time, i })).filter(({ time }) => time >= 24)
      for (const [index, marker] of markers.entries()) {
        await marker.trigger('mouseenter')
        expect(wrapper.get('.event-tooltip').text()).toContain('副表' + (expected[index]!.i + 1))
        await marker.trigger('mouseleave')
      }
    } finally {
      wrapper.unmount()
    }
  })

  it('clamps the selected export volume when increasing days per volume', async () => {
    const wrapper = mount(ScheduleTimelineGantt, { props: { report: createLongReport() } })
    try {
      await wrapper.get('[data-test="export-gantt-btn"]').trigger('click')
      await wrapper.get('[data-test="scope-btn-volume"]').trigger('click')
      await wrapper.get('[data-test="volume-days-select"]').setValue('2')
      await wrapper.get('[data-test="volume-select"]').setValue('6')
      expect(wrapper.get('.banner-time-badge').text()).toContain('T+288.0h 至 T+336.0h')

      await wrapper.get('[data-test="volume-days-select"]').setValue('7')
      expect(wrapper.get<HTMLSelectElement>('[data-test="volume-select"]').element.value).toBe('1')
      expect(wrapper.get('.banner-time-badge').text()).toContain('第 2 / 2 卷')
      expect(wrapper.get('.banner-time-badge').text()).toContain('T+168.0h 至 T+336.0h')
    } finally {
      wrapper.unmount()
    }
  })

  it('clamps the selected export volume when a shorter report replaces the current one', async () => {
    const wrapper = mount(ScheduleTimelineGantt, { props: { report: createLongReport() } })
    try {
      await wrapper.get('[data-test="export-gantt-btn"]').trigger('click')
      await wrapper.get('[data-test="scope-btn-volume"]').trigger('click')
      await wrapper.get('[data-test="volume-days-select"]').setValue('2')
      await wrapper.get('[data-test="volume-select"]').setValue('6')
      const shorterReport = createLongReport()
      shorterReport.observedHours = 96
      shorterReport.elapsedHours = 96
      shorterReport.assumptions.sampleHours = 96
      await wrapper.setProps({ report: shorterReport })
      expect(wrapper.get<HTMLSelectElement>('[data-test="volume-select"]').element.value).toBe('1')
      expect(wrapper.get('.banner-time-badge').text()).toContain('第 2 / 2 卷')
      expect(wrapper.get('.banner-time-badge').text()).toContain('T+48.0h 至 T+96.0h')
    } finally {
      wrapper.unmount()
    }
  })
})
