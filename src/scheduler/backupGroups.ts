import type { RosterWorkspace } from '../domain/roster'

// Adapted from Mower alpha 721c6c3, ui/src/riic/vendor/scheduler/backupGroups.ts (MIT).
export interface BackupGroup { id: string; name: string; trigger: unknown; exclusive_with: string[] }
export type BackupGroupState = string | readonly string[]
export interface BackupSelection { groupId: BackupGroupState; conditions: boolean[] }
export const selectedGroupIds = (selection: BackupGroupState): readonly string[] => typeof selection === 'string' ? [selection] : selection
export const sameBackupGroups = (left: BackupGroupState, right: BackupGroupState): boolean => {
  if (left === right) return true
  const a = selectedGroupIds(left), b = selectedGroupIds(right)
  return a.length === b.length && a.every((id, index) => id === b[index])
}
export function normalizeBackupGroups(raw: unknown): BackupGroup[] {
  if (!Array.isArray(raw)) throw new Error('副表分组必须为列表')
  const ids = new Set<string>()
  for (const value of raw) {
    if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' || !value.name || ids.has(value.id)) throw new Error('副表分组名称或标识无效，标识不能重复')
    ids.add(value.id)
  }
  const legacy = raw.filter(value => value.id !== 'default' && !('exclusive_with' in value)).map(value => value.id)
  const legacyIds = new Set(legacy)
  const groups: BackupGroup[] = raw.map(value => {
    const excluded = ('exclusive_with' in value) ? value.exclusive_with : legacy.filter(id => value.id !== 'default' && id !== value.id)
    if (!Array.isArray(excluded) || new Set(excluded).size !== excluded.length || !excluded.every(id => typeof id === 'string' && ids.has(id) && id !== value.id) || excluded.length && (value.id === 'default' || excluded.includes('default'))) throw new Error('副表分组的互斥对象无效，不能重复、引用自身或默认分组')
    return { id: value.id, name: value.name, trigger: ('trigger' in value) ? value.trigger : (value.id === 'default' ? undefined : legacyIds.has(value.id) ? {} : {left:'True',operator:'',right:''}), exclusive_with: [...excluded] }
  })
  const exclusions = new Map(groups.map(group => [group.id, new Set(group.exclusive_with)]))
  for (const group of groups) for (const other of group.exclusive_with) exclusions.get(other)!.add(group.id)
  for (const group of groups) group.exclusive_with = [...exclusions.get(group.id)!]
  if (!ids.has('default')) groups.unshift({ id: 'default', name: '默认分组', trigger: undefined, exclusive_with: [] })
  return groups.sort((a, b) => Number(b.id === 'default') - Number(a.id === 'default'))
}
export function readBackupGroups(workspace: RosterWorkspace): BackupGroup[] {
  return normalizeBackupGroups(workspace.compatibility.unrecognizedFields.backup_groups ?? [])
}
export function readBackupMembership(raw: Record<string, unknown>, groups: readonly BackupGroup[]) {
  const groupIds = raw.group_ids ?? ['default']
  const backupType = raw.type ?? 'global'
  if (!Array.isArray(groupIds) || !groupIds.length || new Set(groupIds).size !== groupIds.length || !groupIds.every(id => typeof id === 'string' && groups.some(group => group.id === id)) || typeof backupType !== 'string' || !['global', 'exclusive'].includes(backupType)) throw new Error('副表分组或类型无效')
  return { groupIds: groupIds as string[], backupType: backupType as 'global' | 'exclusive' }
}
export function selectBackupPlans(
  plans: readonly { groupIds: readonly string[]; backupType: 'global' | 'exclusive' }[],
  eligibleGroups: readonly Pick<BackupGroup, 'id' | 'exclusive_with'>[], eligiblePlans: (index: number) => boolean,
  current: readonly boolean[],
): BackupSelection {
  const selected = new Set(['default'])
  // Group priority follows the source order. Only exclusive plans prefer an active incumbent.
  for (const group of eligibleGroups) {
    if (!group.exclusive_with.some(other => selected.has(other))) selected.add(group.id)
  }
  const conditions = plans.map((plan, index) => plan.groupIds.some(id => selected.has(id)) && eligiblePlans(index))
  const exclusive = plans.flatMap((plan, index) => conditions[index] && plan.backupType === 'exclusive' ? [index] : [])
  const occupied = new Set<string>()
  exclusive.sort((a, b) => Number(!!current[b]) - Number(!!current[a]))
  for (const index of exclusive) {
    const memberships = plans[index]!.groupIds.filter(id => selected.has(id))
    conditions[index] = !memberships.some(id => occupied.has(id))
    if (conditions[index]) memberships.forEach(id => occupied.add(id))
  }
  return { groupId: selected.size === 1 ? 'default' : [...selected], conditions }
}
