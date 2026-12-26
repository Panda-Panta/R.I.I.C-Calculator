import {resolveOperatorCharId as resolve} from './operatorIdentifiers'
import {isMowerRunOrderOperator,isTradeRunOrderOperator} from './shiftRunPolicy'
import {OPERATOR_MAP} from './operators'
import type {MowerRoomId, MowerSlot, RosterWorkspace} from './roster'

export interface MowerRosterRuleIssue {
  code: 'INVALID_CONFIG' | 'CONFLICTING_REPLACEMENT' | 'DUPLICATE_REPLACEMENT'
  severity: 'critical'
  roomId: MowerRoomId
  slotIndex: number
  message: string
}

// operators.py init_and_validate: a charge reference must resolve to a scheduled high operator.
export function mowerChargeTargetIssue(candidate: string, canBePrimary: boolean): string | undefined {
  if (!canBePrimary || OPERATOR_MAP.get(candidate)?.name === '菲亚梅塔') {
    return `菲亚梅塔充能目标 ${OPERATOR_MAP.get(candidate)?.name ?? candidate} 必须是排班中的其他主班干员。`
  }
}

function matchGroup(options: Record<string, string[]>, preferred?: Set<string>, partial = false): Record<string, string> | undefined {
  const seed = preferred?.size ? matchGroup(Object.fromEntries(Object.entries(options).map(([name, candidates]) => [name, candidates.filter(candidate => preferred.has(candidate))])), undefined, true)! : {}
  const owners = new Map(Object.entries(seed).map(([name, cover]) => [cover, name]))
  const reserve = (name: string, seen: Set<string>): boolean => {
    for (const candidate of options[name]!) if (!owners.has(candidate)) { owners.set(candidate, name); return true }
    for (const candidate of options[name]!) { if (seen.has(candidate)) continue; seen.add(candidate); if (reserve(owners.get(candidate)!, seen)) { owners.set(candidate, name); return true } }
    return false
  }
  for (const name of Object.keys(options)) if (![...owners.values()].includes(name) && !reserve(name, new Set()) && !partial) return undefined
  return Object.fromEntries([...owners].map(([candidate, name]) => [name, candidate]))
}

// Mower Operators.init_and_validate: a primary swap is work, not a normal
// departure for the shared cover. The empty binding is always personal rest.
export function mowerNormalRestGroups(groups: string[], covers: (group: string) => boolean): string[] {
  return groups.filter(group => !group || !covers(group))
}

/** Shared static contracts for the editor and every effective runtime plan. */
export function validateMowerRosterRules(workspace: RosterWorkspace): MowerRosterRuleIssue[] {
  const issues: MowerRosterRuleIssue[] = []
  const conf = workspace.mainPlan.conf
  const names = (raw: unknown) => new Set((Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,，]/) : []).map(name => resolve(String(name).trim())))
  const workaholic = names(conf.workaholic), standby = names(conf.resting_standby), exhaust = names(conf.exhaust_require), restFull = names(conf.rest_in_full)
  const entries = Object.values(workspace.mainPlan.facilities).filter(f => f.level > 0).flatMap(f => f.slots.map((slot, slotIndex) => ({slot, slotIndex, roomId: f.roomId, dorm: f.type === 'dormitory', trading: f.type === 'trading'})))
  const bindings = (slot: MowerSlot) => [{groupId: slot.groupId, replacements: slot.replacements}, ...(slot.groupBindings ?? [])]
  const primaries = new Map(entries.flatMap(entry => entry.slot.occupant.kind === 'operator' ? [[resolve(entry.slot.occupant.operatorId), entry] as const] : []))
  // Only compilation can resolve Current for the main plan and each active overlay.
  const hasCurrent = entries.some(entry => entry.slot.occupant.kind === 'current')
  const groups = new Map<string, string[]>()
  const shiftGroups = new Map<string, string>()
  // The adapter reserves trade markers across all facilities. U-Official can
  // otherwise be an ordinary substitute outside trade.
  const reservedRunners = new Set<string>()
  for (const {trading,slot} of entries) if (trading) {
    for (const binding of bindings(slot)) {
      for (const ref of binding.replacements) if (isTradeRunOrderOperator(ref)) reservedRunners.add(resolve(ref))
    }
  }
  const add = (entry: typeof entries[number], message: string, code: MowerRosterRuleIssue['code'] = 'INVALID_CONFIG') => issues.push({code, severity: 'critical', roomId: entry.roomId, slotIndex: entry.slotIndex, message})
  const isStandby = (name: string) => standby.has(name) && !workaholic.has(name) && !exhaust.has(name) && !restFull.has(name) && !['年', '司霆惊蛰', '九色鹿'].includes(OPERATOR_MAP.get(name)?.name ?? name)
  for (const entry of entries) if (entry.slot.occupant.kind === 'free') {
    if (!entry.dorm) add(entry, 'Free 只能安排在宿舍。')
    if (entry.slot.groupId || entry.slot.groupBindings?.length) add(entry, 'Free 不能配置绑组。')
  }
  for (const [name, entry] of primaries) for (const binding of bindings(entry.slot)) if (binding.groupId) {const members = groups.get(binding.groupId) ?? []; if (!members.includes(name)) members.push(name); groups.set(binding.groupId, members)}
  for (const [name, entry] of primaries) {
    const {slot, dorm, trading} = entry, fiammetta = OPERATOR_MAP.get(name)?.name === '菲亚梅塔'
    const columns = bindings(slot)
    if (fiammetta && (slot.groupId || slot.groupBindings?.length)) add(entry, '菲亚梅塔不能参与绑组换班。')
    if (slot.groupBindings?.length) {
      const groupNames = columns.map(binding => binding.groupId?.trim() ?? '')
      if (new Set(groupNames).size !== groupNames.length) add(entry, '多绑组的组名不能重复，空组名最多一列。')
      if (dorm && groupNames.some(group => !group)) add(entry, '宿舍多绑组不能配置个人空组名列；个人轮休仅适用于非宿舍工作主班。')
      if (!dorm) {
        const normal = mowerNormalRestGroups(groupNames, group => (groups.get(group) ?? []).some(owner => {
          const other = primaries.get(owner)!
          return owner !== name && !other.dorm && bindings(other.slot).some(binding =>
            binding.groupId === group && binding.replacements.some(candidate => resolve(candidate) === name))
        }))
        if (!normal.length && !workaholic.has(name)) add(entry, '多绑组至少需要一个正常下班组，可使用个人空组名列。')
        if (normal.length === 1 && normal[0]) shiftGroups.set(name, normal[0])
      }
    }
    for (const binding of columns) {
      const seen = new Set<string>()
      const optional = !dorm && workaholic.has(name) && (!binding.groupId || (groups.get(binding.groupId) ?? []).every(member => workaholic.has(member)))
      if (slot.groupBindings?.length && !binding.replacements.length && !optional) add(entry, '多绑组的每一列均需配置替班。')
      for (const raw of binding.replacements) {
        const candidate = resolve(raw)
        if (seen.has(candidate)) add(entry, `替补列表中存在重复干员：${OPERATOR_MAP.get(candidate)?.name ?? candidate}。`, 'DUPLICATE_REPLACEMENT')
        seen.add(candidate)
        if (candidate === 'Free') {if (!dorm || !binding.groupId || fiammetta) add(entry, 'Free 替补仅用于非菲亚梅塔的宿舍绑组席位。'); continue}
        if (dorm && fiammetta) {
          const issue = mowerChargeTargetIssue(candidate, primaries.has(candidate) || hasCurrent)
          if (issue) add(entry, issue)
          continue
        }
        const cover = primaries.get(candidate)
        const sameGroup = candidate !== name && !!binding.groupId && cover && bindings(cover.slot).some(other => other.groupId === binding.groupId)
        if (cover && !sameGroup && !(candidate !== name && trading && isTradeRunOrderOperator(candidate))) add(entry, `替补干员 ${OPERATOR_MAP.get(candidate)?.name ?? candidate} 必须为同一非空组内的其他主力或未在岗的替补。`, 'CONFLICTING_REPLACEMENT')
      }
    }
  }
  for (const [group, members] of groups) {
    const workers = members.filter(name => !primaries.get(name)!.dorm)
    const needsAnchor = !workers.length || workers.some(name => !workaholic.has(name))
    const anchored = workers.some(name => (!primaries.get(name)!.slot.groupBindings?.length || shiftGroups.get(name) === group) && !workaholic.has(name) && !isStandby(name))
    if (needsAnchor && !anchored) add(primaries.get(members[0]!)!, `${group} 缺少决定上下班的工作主班。主班须在本组正常下班，且不能是宿管、零心情工作者或候补。`)
    const zeroMood = members.every(name => workaholic.has(name)) && members.every(name => !primaries.get(name)!.dorm)
    const options = Object.fromEntries(members.flatMap(name => {
      const entry = primaries.get(name)!, candidates = bindings(entry.slot).find(binding => binding.groupId === group)!.replacements.map(resolve)
        .filter(candidate => !reservedRunners.has(candidate) && !(entry.trading ? isTradeRunOrderOperator(candidate) : isMowerRunOrderOperator(candidate)))
      if (entry.dorm && candidates.includes('Free') || zeroMood && !candidates.length) return []
      return [[name, candidates]]
    }))
    const required = new Set(workers.filter(name => !workaholic.has(name) && !isStandby(name)))
    const effectiveBeds = entries.filter(entry => entry.dorm && (entry.slot.occupant.kind === 'free' || bindings(entry.slot).some(binding => binding.groupId === group && binding.replacements.includes('Free')))).length
    const assignments = [matchGroup(options), matchGroup(options, required)]
    if (assignments.every(matching => !matching)) add(primaries.get(members[0]!)!, `${group} 分组无法排班：替班名单不能覆盖所有成员。`)
    else if (!zeroMood && assignments.every(matching => !matching || [...required].filter(name => !Object.values(matching).includes(name)).length > effectiveBeds)) add(primaries.get(members[0]!)!, `${group} 分组无法排班：有效宿舍床位不足。`)

  }
  return issues
}
