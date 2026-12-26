import type { MowerBackupGroupTask } from '../domain/mowerBackupGroupTasks'
import type { MowerSchedulingData } from './mowerSchedulingData'
import { mowerArrangementGroupTransitions } from './mowerSharedGroups'
import { fromMowerMicros, MowerTask, MOWER_TASK_TYPES as T, type MowerTaskQueue } from './mowerTaskQueue'
import { mowerUrgentPendingSupporters, mowerUrgentRecallBlocked } from './mowerUrgentRecovery'
import { MowerShiftPreviewError } from './mowerNativeErrors'

// Group requests follow Mower's backup_group_tasks.py (MIT, Copyright 2021 Nano).
export interface MowerBackupGroupRequest extends MowerBackupGroupTask {
  backup: number
}

export class MowerForcedRestBlocked extends MowerShiftPreviewError {
  constructor(readonly groups: string[]) {
    super(`副表要求整组强制下班，等待副表退出：${groups.join('、')}`)
  }
}

// Shared empty results are only queried by scheduler consumers.
const NO_GROUPS = new Set<string>()
const NO_REQUESTS: readonly MowerBackupGroupRequest[] = []

function activeRequests(data: MowerSchedulingData): readonly MowerBackupGroupRequest[] {
  let requests: MowerBackupGroupRequest[] | undefined
  let directions: Map<string, MowerBackupGroupTask['action']> | undefined
  for (let backup = 0; backup < data.backupGroupTasks.length; backup++) {
    if (!data.planConditions[backup]) continue
    for (const task of data.backupGroupTasks[backup]!) {
      const { group, action } = task
      directions ??= new Map()
      if (directions.has(group) && directions.get(group) !== action) {
        throw new Error(`生效副表对同一绑组安排了相反的上下班任务：${group}`)
      }
      directions.set(group, action)
      requests ??= []
      requests.push({ ...task, backup })
    }
  }
  return requests ?? NO_REQUESTS
}

function heldGroups(
  requests: readonly MowerBackupGroupRequest[], action: MowerBackupGroupTask['action'], forcedOnly: boolean,
): Set<string> {
  if (!requests.length) return NO_GROUPS
  let groups: Set<string> | undefined
  for (const task of requests) {
    if (task.action === action && (task.mode === 'forced' || !forcedOnly && task.mode === 'while_active')) {
      (groups ??= new Set()).add(task.group)
    }
  }
  return groups ?? NO_GROUPS
}

export function mowerHeldRestGroups(data: MowerSchedulingData, forcedOnly = false): Set<string> {
  return heldGroups(activeRequests(data), 'off', forcedOnly)
}

export function mowerForcedWorkGroups(data: MowerSchedulingData): Set<string> {
  return heldGroups(activeRequests(data), 'on', true)
}

export function mowerForcedWorkReturn(data: MowerSchedulingData, name: string, working = mowerForcedWorkGroups(data)): boolean {
  const op = data.operators[name]
  if (!op || op.room.startsWith('dorm')) return false
  for (const group of working) {
    if (data.shiftGroupMembersReadonly(group).includes(name)) {
      return !op.multiGroup || op.groupBindings.every(binding =>
        !binding.group || working.has(binding.group) || !data.groupIsResting(binding.group))
    }
  }
  return false
}

function groupTaskAnchor(data: MowerSchedulingData, group: string): string {
  // A shared member may cover this group while taking normal shifts with another group.
  for (const name of data.shiftGroupMembersReadonly(group)) {
    const op = data.operators[name]!
    if (op.group === group && data.isGroupShiftAnchor(op)) return name
  }
  throw new Error(`绑组任务找不到工作主班：${group}`)
}

export function validateMowerGroupTasks(data: MowerSchedulingData, requests = activeRequests(data)): void {
  for (const { group } of requests) groupTaskAnchor(data, group)
}

const requestKey = ({ backup, group, action, mode }: MowerBackupGroupRequest) => JSON.stringify([backup, group, action, mode])

/** Queue group requests independently from the room overlay, against physical occupancy. */
export function syncMowerBackupGroupTasks(
  data: MowerSchedulingData, queue: MowerTaskQueue, issued: Set<string>, parked: MowerTask[],
): void {
  const requests = activeRequests(data)
  validateMowerGroupTasks(data, requests)
  const working = heldGroups(requests, 'on', true)
  const active = new Set(requests.map(requestKey))
  const keep = (task: MowerTask) => !task.backupGroupRequest || active.has(requestKey(task.backupGroupRequest))
    || task.arrangementStarted || task.backupShiftActive || Object.keys(task.groupShiftExpected).length > 0
  queue.tasks = queue.tasks.filter(task => keep(task) && !(working.size && task.type === T.EXHAUST_OFF
    && !task.retainsExecution && !task.backupGroupRequest && !task.arrangementStarted && !Object.keys(task.plan).length
    && task.metadata.split(',').some(name => working.has(data.operators[name]?.group ?? ''))))
  parked.splice(0, parked.length, ...parked.filter(keep))
  for (const key of issued) if (!active.has(key)) issued.delete(key)

  for (const request of requests) {
    const { group, action, mode } = request
    const key = requestKey(request)
    if (mode === 'once' && issued.has(key)) continue
    if ([...queue.tasks, ...parked].some(task =>
      task.backupGroupRequest?.group === group && task.backupGroupRequest.action === action,
    )) continue
    if (data.groupIsResting(group) === (action === 'off')) {
      issued.add(key)
      continue
    }
    const members = data.shiftGroupMembers(group)
    if (action === 'off' && mowerUrgentRecallBlocked(data, members, mowerUrgentPendingSupporters(queue.tasks))) continue
    const task = new MowerTask({
      time: fromMowerMicros(data.nowMicros),
      type: action === 'off' ? T.EXHAUST_OFF : T.SHIFT_ON,
      metadata: action === 'off' ? groupTaskAnchor(data, group) : '',
    })
    task.backupGroupRequest = request
    if (action === 'on') for (const name of members) {
      const operator = data.operators[name]!
      if (!data.plan[operator.room]) continue
      const row = task.plan[operator.room] ??= Array(data.plan[operator.room]!.length).fill('Current')
      row[operator.index] = name
    }
    queue.tasks.push(task)
    issued.add(key)
  }
  filterMowerHeldReturns(data, queue, heldGroups(requests, 'off', false))
}

/** Drop only unstarted derived returns. Coordination and confirmed arrangements keep ownership. */
export function filterMowerHeldReturns(data: MowerSchedulingData, queue: MowerTaskQueue, held = mowerHeldRestGroups(data)): void {
  if (!held.size) return
  for (const task of [...queue.tasks]) {
    if (task.type !== T.SHIFT_ON || task.retainsExecution || task.backupGroupRequest || task.exhaustSupport
      || task.backupShiftActive || task.arrangementStarted || task.productShiftLocked || task.dormRecoveryRestore.length
      || Object.keys(task.groupShiftExpected).length) continue
    const blocked = Object.entries(mowerArrangementGroupTransitions(data, task.plan))
      .filter(([group, resting]) => !resting && held.has(group))
      .flatMap(([group]) => data.shiftGroupMembers(group))
    if (!blocked.length) continue
    const members = new Set(blocked)
    for (const [room, row] of Object.entries(task.plan)) {
      row.forEach((name, index) => {
        if (members.has(name) || room.startsWith('dorm') && members.has(data.currentOperator(room, index)?.name ?? '')) {
          row[index] = 'Current'
        }
      })
      if (row.every(name => name === 'Current')) delete task.plan[room]
    }
    if (!Object.keys(task.plan).length) queue.consume(task)
    else {
      delete task.backupShiftIntent
      delete task.backupShiftConditions
      task.groupShiftTransitions = {}
    }
  }
}

/** A forced rest keeps the occupied cover slots available to this group alone. */
export function mowerForcedGroupCovers(data: MowerSchedulingData, ownSlot?: string): { names: Set<string>; slots: Set<string> } {
  const names = new Set<string>()
  const slots = new Set<string>()
  for (const group of mowerHeldRestGroups(data, true)) {
    if (!data.groupIsResting(group)) continue
    for (const name of data.shiftGroupMembers(group)) {
      const operator = data.operators[name]!
      const slot = operator.room + '\0' + operator.index
      if (slot === ownSlot) continue
      const cover = data.currentOperator(operator.room, operator.index)
      if (!cover || cover.name === name) continue
      names.add(cover.name)
      slots.add(slot)
    }
  }
  return { names, slots }
}
