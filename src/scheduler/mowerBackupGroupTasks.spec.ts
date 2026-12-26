import { describe, expect, it } from 'vitest'
import { readMowerBackupGroupTasks, type MowerBackupGroupTask } from '../domain/mowerBackupGroupTasks'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { simulateSchedule } from '../simulator/scheduleSimulation'
import { importMowerJson } from '../workbench/compat/mowerJson'
import { compileRosterSchedule } from './compileRosterSchedule'
import { mowerForcedGroupCovers, mowerForcedWorkGroups, mowerHeldRestGroups, syncMowerBackupGroupTasks } from './mowerBackupGroupTasks'
import { mowerCorrectionPlan, mowerOffDutyFullRecoveryMembers, prepareMowerCorrectionRecovery } from './mowerCorrection'
import { mowerOrdinaryCoordinationNeeded } from './mowerExhaustPolicy'
import { mowerUnfinishedReturnMembers } from './mowerGroupRecovery'
import { planMowerMetadata } from './mowerMetadata'
import { MowerOperatorState } from './mowerOperatorState'
import { runMowerReplacementCheck } from './mowerReplacementCheck'
import { MowerDormState, MowerSchedulingData } from './mowerSchedulingData'
import { MowerTask, MowerTaskQueue, MOWER_TASK_TYPES as T, toMowerMicros } from './mowerTaskQueue'
import { scheduleMowerTasks } from './mowerTaskScheduling'

function restingGroup(task: MowerBackupGroupTask) {
  const data = new MowerSchedulingData({
    alpha: true,
    nowMicros: 0,
    plan: { central: ['A'], contact: ['B'], dormitory_1: ['Free', 'Free'] },
    dorms: [
      new MowerDormState(['dormitory_1', 0], 'A', toMowerMicros(2)),
      new MowerDormState(['dormitory_1', 1], 'B', toMowerMicros(2)),
    ],
    operators: {
      A: new MowerOperatorState({
        name: 'A', room: 'central', index: 0, group: 'g', replacement: ['C'], operatorType: 'high',
        currentRoom: 'dormitory_1', currentIndex: 0, mood: 18, timeStampMicros: 0,
      }),
      B: new MowerOperatorState({
        name: 'B', room: 'contact', index: 0, group: 'g', replacement: ['D'], operatorType: 'high',
        currentRoom: 'dormitory_1', currentIndex: 1, mood: 18, timeStampMicros: 0,
      }),
      C: new MowerOperatorState({ name: 'C', currentRoom: 'central', currentIndex: 0, operatorType: 'low' }),
      D: new MowerOperatorState({ name: 'D', currentRoom: 'contact', currentIndex: 0, operatorType: 'low' }),
    },
    planConditions: [true],
    backupGroupTasks: [[task]],
    groupShiftState: { g: true },
  })
  return { data, queue: new MowerTaskQueue(), issued: new Set<string>() }
}

describe('Mower backup group tasks', () => {
  it('allows forced work but rejects on + while_active', () => {
    const forced = [{ group: 'g', action: 'on', mode: 'forced' }]
    expect(readMowerBackupGroupTasks(forced)).toEqual(forced)
    expect(() => readMowerBackupGroupTasks([{ group: 'g', action: 'on', mode: 'while_active' }])).toThrow('上班任务')
  })

  it.each([true, false])('only accepts a normal shift anchor of the requested group, available=%s', available => {
    const data = new MowerSchedulingData({
      alpha: true, nowMicros: 0, dorms: [], plan: { central: ['A', 'B'] },
      operators: {
        A: new MowerOperatorState({
          name: 'A', room: 'central', index: 0, operatorType: 'high', group: 'g',
          currentRoom: 'central', currentIndex: 0,
          groupBindings: ['g', 'other'].map(group => ({ group, replacement: ['C'] })),
        }),
        B: new MowerOperatorState({
          name: 'B', room: 'central', index: 1, operatorType: 'high', group: 'g',
          currentRoom: 'central', currentIndex: 1, replacement: ['A'], workaholic: !available,
        }),
        C: new MowerOperatorState({ name: 'C', operatorType: 'low' }),
      },
      planConditions: [true], backupGroupTasks: [[{ group: 'g', action: 'off', mode: 'once' }]],
    })
    expect(data.operators.A!.shiftGroup).toBe('other')
    const queue = new MowerTaskQueue()
    const sync = () => syncMowerBackupGroupTasks(data, queue, new Set(), [])
    if (available) {
      sync()
      expect(queue.tasks[0]?.metadata).toBe('B')
    } else {
      expect(sync).toThrow('绑组任务找不到工作主班：g')
      expect(queue.tasks).toHaveLength(0)
    }
  })

  it('rejects opposite instructions before querying or changing the queue, only while both are active', () => {
    const { data, queue, issued } = restingGroup({ group: 'g', action: 'on', mode: 'forced' })
    data.backupGroupTasks = [...data.backupGroupTasks, [{ group: 'g', action: 'off', mode: 'once' }]]
    data.planConditions = [true, true]
    const exhaustion = new MowerTask({ type: T.EXHAUST_OFF, metadata: 'A' })
    queue.tasks.push(exhaustion)
    for (const read of [mowerForcedWorkGroups, mowerHeldRestGroups]) {
      expect(() => read(data)).toThrow('相反的上下班任务：g')
    }
    expect(() => syncMowerBackupGroupTasks(data, queue, issued, [])).toThrow('相反的上下班任务：g')
    expect(queue.tasks).toEqual([exhaustion])
    expect(issued.size).toBe(0)
    data.planConditions[1] = false
    expect(mowerForcedWorkGroups(data)).toEqual(new Set(['g']))
  })

  it('skips recovery for the forced group while preserving another resting group of a shared worker', () => {
    const { data, queue, issued } = restingGroup({ group: 'g', action: 'on', mode: 'forced' })
    data.operators.A!.restInFull = data.operators.B!.restInFull = true
    data.operators.B!.groupBindings = ['g', 'other'].map(group => ({ group, replacement: ['D'] }))
    data.operators.B!.group = 'other'
    data.groupShiftState.other = true
    syncMowerBackupGroupTasks(data, queue, issued, [])
    const task = queue.tasks[0]!
    expect(mowerUnfinishedReturnMembers(data, task)).toEqual(new Set(['B']))
    data.groupShiftState.other = false
    expect(mowerUnfinishedReturnMembers(data, task)).toEqual(new Set())
    data.planConditions[0] = false
    expect(mowerUnfinishedReturnMembers(data, task)).toEqual(new Set(['A', 'B']))
  })

  it('keeps personal bed recovery but releases group gap recovery for forced work', () => {
    const { data } = restingGroup({ group: 'g', action: 'on', mode: 'forced' })
    data.operators.A!.restInFull = true
    data.groupRecoveryFullMembers.g = ['A', 'B']
    expect(mowerOffDutyFullRecoveryMembers(data)).toEqual(new Set(['A']))
    data.planConditions[0] = false
    expect(mowerOffDutyFullRecoveryMembers(data)).toEqual(new Set(['A', 'B']))
  })

  it.each([true, false])('applies group recovery in both new and saved correction plans, forced=%s', forced => {
    const { data } = restingGroup({ group: 'g', action: 'on', mode: 'forced' })
    data.planConditions[0] = forced
    data.groupRecoveryFullMembers.g = ['A', 'B']
    for (const op of [data.operators.A!, data.operators.B!]) op.setProjectedPosition('', -1)
    for (const bed of data.dorms) { bed.name = ''; bed.timeMicros = undefined }
    const saved = new MowerTask({ type: T.SELF_CORRECTION, plan: { central: ['A'], contact: ['B'] } })
    saved.derivedCorrection = true
    prepareMowerCorrectionRecovery(data, saved, [])
    for (const plan of [saved.plan, mowerCorrectionPlan(data)]) {
      if (forced) expect(plan).toMatchObject({ central: ['A'], contact: ['B'] })
      else expect(plan.dormitory_1?.slice().sort()).toEqual(['A', 'B'])
    }
  })

  it('revalidates ordinary coordination after entering and leaving forced work', () => {
    const { data } = restingGroup({ group: 'g', action: 'on', mode: 'forced' })
    data.operators.A!.setProjectedPosition('central', 0)
    data.operators.C!.setProjectedPosition('', -1)
    data.operators.A!.mood = 4
    data.groupShiftState.g = false
    expect(mowerOrdinaryCoordinationNeeded(data, ['A'])).toBe(false)
    data.planConditions[0] = false
    expect(mowerOrdinaryCoordinationNeeded(data, ['A'])).toBe(true)
  })

  it('cancels only unstarted ordinary exhaustion when forced work begins', () => {
    const { data, queue, issued } = restingGroup({ group: 'g', action: 'on', mode: 'forced' })
    const exhaustion = () => new MowerTask({ type: T.EXHAUST_OFF, metadata: 'C,A' })
    const started = exhaustion(), retained = exhaustion(), planned = exhaustion(), unrelated = exhaustion()
    started.arrangementStarted = true
    retained.executionRetained = true
    planned.plan = { central: ['C'] }
    unrelated.metadata = 'C'
    const kept = [started, retained, planned, unrelated]
    queue.tasks = [exhaustion(), ...kept]
    syncMowerBackupGroupTasks(data, queue, issued, [])
    expect(queue.tasks.filter(task => task.type === T.EXHAUST_OFF)).toEqual(kept)
    expect(queue.tasks.find(task => task.type === T.SHIFT_ON)?.plan).toEqual({ central: ['A'], contact: ['B'] })
  })

  it.each(['once', 'forced'] as const)('simulates an imported %s return with a low-morale primary', mode => {
    const raw = {
      plan1: {
        central: { plans: [{ agent: '芬', group: '轮班', replacement: ['香草'] }] },
        dormitory_1: { plans: Array.from({ length: 5 }, () => ({ agent: 'Free' })) },
      },
      backup_plans: [{ name: '整组上班', trigger: 'True', group_tasks: [{ group: '轮班', action: 'on', mode }] }],
    }
    const name = id('芬')
    const schedule = compileRosterSchedule(importMowerJson(JSON.stringify(raw)), { operatorMorale: { [name]: 4 } })
    const report = simulateSchedule(schedule, { schedulingModel: 'mower-alpha', sampleHours: 2 })
    expect(report.success, JSON.stringify(report.diagnostics)).toBe(true)
    expect(report.events.filter(event => event.type === 'shift-off').map(event => event.operators))
      .toEqual(mode === 'forced' ? [] : [[name]])
  })

  it.each([
    ['once', true],
    ['while_active', false],
    ['forced', false],
  ] as const)('executes an imported group departure in %s mode through simulation', (mode, returns) => {
    const raw = {
      plan1: {
        central: { plans: [
          { agent: '芬', group: '轮班', replacement: ['香草'] },
          { agent: '克洛丝', group: '轮班', replacement: ['芙蓉'] },
        ] },
        dormitory_1: { plans: Array.from({ length: 5 }, () => ({ agent: 'Free' })) },
      },
      backup_plans: [{ name: '整组休息', trigger: 'True', group_tasks: [{ group: '轮班', mode }] }],
    }
    const names = [id('芬'), id('克洛丝')]
    const schedule = compileRosterSchedule(importMowerJson(JSON.stringify(raw)), {
      operatorMorale: Object.fromEntries(names.map(name => [name, 18])),
    })
    const report = simulateSchedule(schedule, { schedulingModel: 'mower-alpha', sampleHours: 4 })
    expect(report.success, JSON.stringify(report.diagnostics)).toBe(true)
    expect(report.events.filter(event => event.type === 'shift-off').map(event => event.operators)).toEqual([names])
    expect(report.events.filter(event => event.type === 'shift-on').map(event => event.operators)).toEqual(returns ? [names] : [])
  })

  it('issues a single return task and retains it through metadata rebuilding', () => {
    const { data, queue, issued } = restingGroup({ group: 'g', action: 'on', mode: 'once' })
    syncMowerBackupGroupTasks(data, queue, issued, [])
    const request = queue.tasks[0]!
    expect(request.plan).toEqual({ central: ['A'], contact: ['B'] })
    planMowerMetadata(data, queue)
    syncMowerBackupGroupTasks(data, queue, issued, [])
    expect(queue.tasks.filter(task => task.backupGroupRequest)).toEqual([request])

    const parked = [request]
    queue.tasks = []
    data.planConditions = [false]
    syncMowerBackupGroupTasks(data, queue, issued, parked)
    expect(parked).toEqual([])
    data.planConditions = [true]
    syncMowerBackupGroupTasks(data, queue, issued, [])
    expect(queue.tasks.filter(task => task.backupGroupRequest)).toHaveLength(1)
  })

  it('reserves the current covers during forced rest and restores normal returns on exit', () => {
    const { data, queue, issued } = restingGroup({ group: 'g', action: 'off', mode: 'forced' })
    expect(mowerForcedGroupCovers(data).names).toEqual(new Set(['C', 'D']))
    planMowerMetadata(data, queue)
    expect(queue.tasks.filter(task => task.type === T.SHIFT_ON)).toEqual([])
    data.planConditions = [false]
    syncMowerBackupGroupTasks(data, queue, issued, [])
    expect(mowerForcedGroupCovers(data).names.size).toBe(0)
    planMowerMetadata(data, queue)
    expect(queue.tasks.find(task => task.type === T.SHIFT_ON)?.plan).toMatchObject({ central: ['A'], contact: ['B'] })
  })

  it.each([false, true])('keeps forced rest while replacing its own exhausted cover, real reservation=%s', reserved => {
    const { data, queue } = restingGroup({ group: 'g', action: 'off', mode: 'forced' })
    data.operators.A!.replacement = ['C', 'E']
    data.operators.E = new MowerOperatorState({ name: 'E', operatorType: 'low', mood: 24, timeStampMicros: 0 })
    const task = new MowerTask()
    task.replacementCheck = { target: { room: 'central', index: 0, owner: 'A', cover: 'C' }, revision: 0 }
    if (reserved) {
      const pending = new MowerTask({ type: T.SELF_CORRECTION, plan: { central: ['E'] } })
      pending.executionRetained = true
      queue.tasks.push(pending)
    }
    const done = runMowerReplacementCheck(data, queue, task, { readRoom: () => ({ agent: 'C', mood: 0 }) })
    expect(done).toBe(!reserved)
    if (reserved) expect(task.executionFailure?.reason).toContain('其他任务预约')
    else expect(queue.tasks[0]?.plan).toEqual({ central: ['E'] })
    expect(data.groupIsResting('g')).toBe(true)
  })

  it('keeps a deferred group request isolated so deactivation cancels its complete arrangement', () => {
    const { data, queue, issued } = restingGroup({ group: 'g', action: 'off', mode: 'while_active' })
    const ordinary = new MowerTask({ type: T.SHIFT_OFF, plan: { central: ['C'], dormitory_1: ['A'] } })
    const requested = new MowerTask({ type: T.SHIFT_OFF, plan: { contact: ['D'], dormitory_2: ['B'] } })
    requested.backupGroupRequest = { backup: 0, group: 'g', action: 'off', mode: 'while_active' }
    const order = new MowerTask({ type: T.RUN_ORDER, time: .001, metadata: 'room_1_1' })
    queue.tasks = [ordinary, requested, order]
    scheduleMowerTasks(queue.tasks, 0, { alpha: true })
    expect(ordinary.plan).toEqual({ central: ['C'], dormitory_1: ['A'] })
    data.planConditions = [false]
    syncMowerBackupGroupTasks(data, queue, issued, [])
    expect(queue.tasks).not.toContain(requested)
    expect(queue.tasks.flatMap(task => Object.keys(task.plan))).not.toContain('dormitory_2')
  })
})
