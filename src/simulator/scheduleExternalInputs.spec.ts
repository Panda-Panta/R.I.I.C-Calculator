import { expect, it } from 'vitest'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import type { MowerSlot } from '../domain/roster'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { createDefaultWorkspace } from '../workbench/defaults'
import { simulateSchedule, type ScheduleSimulationOptions, type ScheduleOrderClockFactory } from './scheduleSimulation'
import { SegmentTimelineIndex, type SegmentRecorder } from './segmentTimelineIndex'

function slot(operatorId?: string): MowerSlot {
  return { occupant: operatorId ? { kind: 'operator', operatorId } : { kind: 'free' }, groupId: null, replacements: [] }
}

function emptyWorkspace() {
  const workspace = createDefaultWorkspace()
  for (const f of Object.values(workspace.mainPlan.facilities)) f.slots = []
  workspace.mainPlan.facilities.dormitory_1.level = 1
  workspace.mainPlan.facilities.dormitory_2.level = 1
  return workspace
}

function recording(edit: SegmentRecorder['record']) {
  return new SegmentTimelineIndex({
    record(...args) {
      const [rows, start, end] = args
      edit(...args)
      rows.push({ start, end, occupants: {}, bedOccupants: {}, morale: {}, efficiencyPercent: {} })
    },
    finish() {},
  })
}

const sample: ScheduleSimulationOptions = {
  schedulingModel: 'mower-alpha', sampleHours: .5, maxStepHours: .2, warmupModel: 'hourly', recordSegments: true,
}

function recoverySchedule() {
  const workspace = emptyWorkspace()
  workspace.mainPlan.facilities.dormitory_1.slots = [slot('闪灵'), slot('芬')]
  workspace.mainPlan.facilities.dormitory_2.slots = [slot('香草')]
  return compileRosterSchedule(workspace, { operatorMorale: { [id('芬')]: 10, [id('香草')]: 23.8 } })
}

it.each(['clock', 'recorder'])('reads the dorm lineup edited by a %s when another dorm fills', mode => {
  const schedule = recoverySchedule()
  let changed = false
  const edit = (rooms: string[][]) => {
    if (!changed) rooms[0] = [id('芬')]
    changed = true
  }
  const clock: ScheduleOrderClockFactory = () => ({
    rates: {}, advance(_, frame) { edit(frame.config.facilityOperatorIds.dormitories) },
  })
  const index = recording((_rows, _start, _end, _work, _beds, _morale, _keys, _values, frame) => {
    edit(frame.config.facilityOperatorIds.dormitories)
  })
  const report = simulateSchedule(schedule, sample, undefined, mode === 'clock' ? clock : undefined,
    mode === 'recorder' ? index : undefined)
  expect(changed && report.success).toBe(true)
  expect(report.operators.find(op => op.operatorName === '芬')!.finalMorale).toBe(11.075)
})

it('treats a missing projected dorm as empty after an external clock edits the frame', () => {
  let changed = false
  const report = simulateSchedule(recoverySchedule(), sample, undefined, (_, state) => ({
    rates: {},
    advance(_, frame) {
      if (changed) return
      frame.config.facilityOperatorIds.dormitories = []
      state.occupants = { ...state.occupants }
      changed = true
    },
  }))
  expect(changed && report.success).toBe(true)
  expect(report.operators.find(op => op.operatorName === '芬')!.finalMorale).toBe(10.000000000763889)
})

it('reads live work slots again on derivative refresh after a writable recorder runs', () => {
  const workspace = emptyWorkspace()
  workspace.mainPlan.facilities.dormitory_1.slots = [slot('闪灵'), slot('芬')]
  workspace.mainPlan.facilities.room_1_1.slots = [slot('砾')]
  workspace.mainPlan.conf.workaholic = ['砾']
  const schedule = compileRosterSchedule(workspace, { operatorMorale: { [id('芬')]: 23.8 } })
  const index = recording((rows, _start, _end, work) => {
    if (!rows.length && work) delete work.room_1_1_0
  })
  const report = simulateSchedule(schedule, sample, undefined, undefined, index)
  expect(report.success).toBe(true)
  expect(report.operators.find(op => op.operatorName === '砾')!.finalMorale).toBe(23.927272727550505)
})

it('reconciles swapped physical residents even when the recorder kept both map identities', () => {
  const workspace = emptyWorkspace()
  const a = 'char_338_iris', b = 'char_4065_judge'
  workspace.mainPlan.facilities.dormitory_1.slots = [slot(a), slot()]
  workspace.mainPlan.facilities.dormitory_2.slots = [slot(b), slot()]
  const trace: unknown[] = []
  const index = recording((rows, start, _end, work) => {
    if (!work) return
    if (!rows.length) Object.assign(work, { dormitory_1_0: b, dormitory_2_0: a })
    trace.push([Math.round(start * 3_600_000_000), work.dormitory_1_0, work.dormitory_2_0])
  })
  const report = simulateSchedule(compileRosterSchedule(workspace), {
    schedulingModel: 'mower-default', sampleHours: .03, warmupHours: 0, warmupModel: 'hourly',
    recordSegments: true, maxEvents: 16,
  }, undefined, undefined, index)
  expect(report.success).toBe(true)
  expect(trace).toEqual([[0, b, a], [2, a, undefined], [500002, a, b]])
})
