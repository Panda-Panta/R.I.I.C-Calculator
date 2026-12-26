import { describe, expect, it } from 'vitest'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { validateMowerRosterRules } from '../domain/mowerRosterRules'
import { simulateSchedule } from '../simulator/scheduleSimulation'
import { importMowerJson } from '../workbench/compat/mowerJson'
import { compileRosterSchedule } from './compileRosterSchedule'
import { mowerExhaustGroups, mowerOrdinaryCoordinationNeeded } from './mowerExhaustPolicy'
import { mowerGroupRecoveryWorkers } from './mowerGroupRecovery'
import { MowerOperatorState, restingThresholdFor } from './mowerOperatorState'
import { mowerGetRestingPlan, mowerResting } from './mowerOrdinaryPlanning'
import { mowerCoordinationRequestFulfilled, mowerRecallMoodAdmissible, planMowerReplacementHandoff } from './mowerReplacementCoordination'
import { syncMowerBackupGroupTasks } from './mowerBackupGroupTasks'
import { MowerDormState, MowerSchedulingData } from './mowerSchedulingData'
import { mowerArrangementGroupTransitions, commitMowerGroupShifts } from './mowerSharedGroups'
import { makeMowerSchedulingData } from './mowerSourceRuntime'
import { compiledScheduleToRuntimeConfig, createRosterRuntime } from './rosterRuntime'
import { MowerTaskQueue } from './mowerTaskQueue'

// Mower alpha 721c6c3 single_resting_group_tests.py: 讯使 covers 甲 but rests with 乙.
function roster() {
  return importMowerJson(JSON.stringify({ plan1: {
    meeting: { plans: [{ agent: '伊内丝', group: '甲', replacement: ['讯使'] }, { agent: '银灰', replacement: ['初雪'] }] },
    contact: { plans: [{ agent: '讯使', group: '甲', replacement: ['红'], group_bindings: [{ group: '乙', replacement: ['黑角'] }] }] },
    dormitory_1: { plans: Array.from({ length: 5 }, () => ({ agent: 'Free' })) },
  }}))
}

function fixture(cover = true, same = false) {
  const replacements = [same ? 'Y' : 'X']
  const data = new MowerSchedulingData({
    alpha: true, nowMicros: 0, policy: { groupRestingThresholds: { 甲: .2, 乙: .8 } },
    plan: { meeting: ['A'], contact: ['F'], dormitory_1: ['Free', 'Free'] },
    dorms: [0, 1].map(i => new MowerDormState(['dormitory_1', i])),
    operators: {
      A: new MowerOperatorState({ name: 'A', room: 'meeting', index: 0, currentRoom: 'meeting', currentIndex: 0, group: '甲', replacement: [cover ? 'F' : 'Z'], operatorType: 'high', mood: 24, timeStampMicros: 0 }),
      F: new MowerOperatorState({ name: 'F', room: 'contact', index: 0, currentRoom: 'contact', currentIndex: 0, group: '甲', replacement: replacements, groupBindings: [{ group: '甲', replacement: replacements }, { group: '乙', replacement: ['Y'] }], operatorType: 'high', mood: 24, timeStampMicros: 0 }),
      ...Object.fromEntries(['X','Y','Z'].map(name => [name, new MowerOperatorState({name, mood: 24, timeStampMicros: 0})])),
    },
  })
  return { data, a: data.operators.A!, f: data.operators.F! }
}

describe('one normal resting group outside a primary swap', () => {
  // Mower 721c6c3 single_resting_group_tests.py: nested working swaps.
  // 银灰 covers 伊内丝 and 讯使 covers 银灰. Only 甲 is leaving work.
  it.each([[true, true], [false, true], [true, false], [false, false]] as const)(
    'keeps nested swaps in the requested group, same cover=%s forced work=%s', (same, forced) => {
      const ws = roster()
      const [first, second] = ws.mainPlan.facilities.meeting.slots
      first!.replacements = [id('银灰')]
      second!.groupId = '甲'
      second!.replacements = [id('讯使')]
      second!.groupBindings = [{ groupId: '丙', replacements: [id('初雪')] }]
      if (same) ws.mainPlan.facilities.contact.slots[0]!.replacements = [id('黑角')]
      ws.compatibility.backupPlans = [{
        name: '换位', trigger: 'True',
        group_tasks: [forced ? { group: '乙', action: 'on', mode: 'forced' } : { group: '甲', action: 'off', mode: 'once' }],
      }]
      expect(validateMowerRosterRules(ws)).toEqual([])
      const schedule = compileRosterSchedule(ws, { operatorMorale: { [id('伊内丝')]: forced ? 1 : 19 } })
      const report = simulateSchedule(schedule, { schedulingModel: 'mower-alpha', sampleHours: 1 })
      expect(report.success, JSON.stringify(report.diagnostics)).toBe(true)
      expect(report.events.filter(e => e.type === 'shift-off').map(e => e.operators)).toEqual([[id('伊内丝')]])
    })
  it('reserves a runner from the second trade binding when 乙 goes off shift', () => {
    const ws = roster(), rooms = ws.mainPlan.facilities
    const trade = rooms.room_3_1
    trade.level = 1
    trade.type = 'trading'
    trade.product = 'money'
    trade.slots = rooms.contact.slots
    rooms.contact.slots = []
    const slot = trade.slots[0]!, runner = id('U-Official')
    slot.groupBindings![0]!.replacements.unshift(runner)
    expect(validateMowerRosterRules(ws)).toEqual([])
    const schedule = compileRosterSchedule(ws, { operatorMorale: { [id('讯使')]: 12 } })
    const report = simulateSchedule(schedule, { schedulingModel: 'mower-alpha', sampleHours: 1 })
    expect(report.success, JSON.stringify(report.diagnostics)).toBe(true)
    const worked = (name: string) => report.operators.find(op => op.operatorId === id(name))?.workHours ?? 0
    expect.soft(worked('U-Official')).toBe(0)
    expect.soft(worked('黑角')).toBeGreaterThan(0)
    expect.soft(schedule.runOrderPolicies).toEqual([{ roomId: trade.roomId, orderedOperatorIds: [runner] }])
    const config = compiledScheduleToRuntimeConfig(schedule)
    expect.soft(config.excludedCandidates).toContain(runner)
    expect(Object.keys(makeMowerSchedulingData(createRosterRuntime(config)).runOrderRooms)).toEqual([trade.roomId])
    const other = rooms.meeting.slots[1]!
    other.groupId = '丙'
    other.replacements = [runner]
    expect.soft(validateMowerRosterRules(ws).some(issue => issue.message.includes('丙 分组无法排班'))).toBe(true)
    slot.replacements.unshift(id('但书'))
    slot.groupBindings![0]!.replacements.push(id('但书'), id('佩佩'))
    expect(compileRosterSchedule(ws).runOrderPolicies[0]?.orderedOperatorIds).toEqual([id('但书'), runner, id('佩佩')])
  })
  it('counts a shared primary for their own recall and completed request', () => {
    const { data, a, f } = fixture()
    f.mood = 0
    expect(mowerRecallMoodAdmissible(data, new Set(), ['F'])).toBe(true)
    const members = data.shiftGroupMembers('甲')
    expect(mowerRecallMoodAdmissible(data, new Set(), members, ['A'])).toBe(false)
    f.mood = 24
    expect(planMowerReplacementHandoff(data, members, { requestNames: ['A'] })).toEqual({})
    a.setProjectedPosition('dormitory_1', 1)
    expect(mowerCoordinationRequestFulfilled(data, ['A'])).toBe(true)
    expect(mowerCoordinationRequestFulfilled(data, ['A', 'F'])).toBe(false)
    a.setProjectedPosition('meeting', 0)
    f.setProjectedPosition('dormitory_1', 0)
    expect(mowerCoordinationRequestFulfilled(data, ['F'])).toBe(true)
    expect(mowerCoordinationRequestFulfilled(data, ['A'])).toBe(false)
  })
  it('allows the imported roster and runs an ordinary departure and return for 乙', () => {
    const ws = roster()
    expect(validateMowerRosterRules(ws)).toEqual([])
    const schedule = compileRosterSchedule(ws, { operatorMorale: { [id('讯使')]: 12 } })
    const report = simulateSchedule(schedule, { schedulingModel: 'mower-alpha', sampleHours: 8 })
    expect(report.success, JSON.stringify(report.diagnostics)).toBe(true)
    for (const type of ['shift-off', 'shift-on']) {
      expect(report.events.filter(e => e.type === type).map(e => e.operators)).toContainEqual([id('讯使')])
    }
  })
  it('rejects a shared primary used only as a swap unless they have a personal rest column', () => {
    const ws = roster()
    const second = ws.mainPlan.facilities.meeting.slots[1]!
    second.groupId = '乙'
    second.replacements = [id('讯使')]
    expect(validateMowerRosterRules(ws).some(issue => issue.message.includes('至少需要一个正常下班组'))).toBe(true)
    ws.mainPlan.facilities.contact.slots[0]!.groupBindings!.push({ groupId: null, replacements: [id('砾')] })
    expect(validateMowerRosterRules(ws)).toEqual([])
  })
  it('addresses the unique normal group for explicit backup requests', () => {
    const { data } = fixture(), queue = new MowerTaskQueue()
    data.backupGroupTasks = [[{ group:'乙', mode:'once', action:'off' }]]
    data.planConditions = [true]
    syncMowerBackupGroupTasks(data,queue,new Set(),[])
    expect(queue.tasks.map(task=>task.metadata)).toEqual(['F'])
  })
  it('uses only the unique normal group for mood, exhaustion and full recovery', () => {
    const { data, f } = fixture()
    expect(data.isGroupShiftAnchor(f)).toBe(true)
    expect(data.group('甲')).toEqual(['A'])
    expect(data.group('乙')).toEqual(['F'])
    expect(restingThresholdFor(f, data.policy)).toBe(.8)
    f.mood = 18
    expect(mowerOrdinaryCoordinationNeeded(data,['F'])).toBe(true)
    expect(mowerResting(data,new MowerTaskQueue())).toEqual({contact:['Y']})
    f.exhaustRequire = true
    expect(mowerExhaustGroups(data)).toEqual(new Set(['乙']))
    expect(mowerOrdinaryCoordinationNeeded(data,['F'])).toBe(false)
    f.setProjectedPosition('dormitory_1', 0)
    f.restInFull = true
    expect(mowerGroupRecoveryWorkers(data,'甲')).toEqual([])
    expect(mowerGroupRecoveryWorkers(data,'乙')).toEqual([f])
  })
  it.each([false,true])('keeps a working swap out of the normal rest group, same cover=%s', same => {
    const { data, a, f } = fixture(true, same)
    a.mood = 0
    const direct = fixture(true, same), departure = {}
    expect(mowerGetRestingPlan(direct.data, direct.data.shiftGroupMembers('甲'), [], departure)).toBe(true)
    expect(mowerArrangementGroupTransitions(direct.data,departure)).toEqual({甲:true})
    const plan = mowerResting(data,new MowerTaskQueue())
    expect(plan).toEqual({ meeting:['F'], contact:[same ? 'Y' : 'X'] })
    const transitions = mowerArrangementGroupTransitions(data,plan)
    expect(transitions).toEqual({甲:true})
    commitMowerGroupShifts(data,transitions)
    expect(f.group).toBe('乙')
    expect(data.groupIsResting('乙')).toBe(false)
    f.setProjectedPosition('meeting',0)
    expect(mowerArrangementGroupTransitions(data,{meeting:['A'],contact:['F']})).toEqual({甲:false})
  })
  it('does not promote a follower with two possible normal groups', () => {
    const { data, f } = fixture(false)
    f.mood = 0
    expect(data.isGroupShiftAnchor(f)).toBe(false)
    expect(mowerResting(data,new MowerTaskQueue())).toEqual({})
  })
})
