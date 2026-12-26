import type { RosterWorkspace } from '../domain/roster'
import { readBackupGroups, type BackupGroup } from '../scheduler/backupGroups'

type GroupDocument = Pick<BackupGroup, 'id' | 'name'> & Partial<BackupGroup> & Record<string, unknown>
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** Reading a legacy plan must not materialize its implicit default group. */
export function backupGroupsForEditor(workspace: RosterWorkspace): BackupGroup[] {
  return readBackupGroups(workspace)
}

function groupDocuments(workspace: RosterWorkspace) {
  const groups = readBackupGroups(workspace)
  const documents = (workspace.compatibility.unrecognizedFields.backup_groups ?? []) as GroupDocument[]
  return { groups, documents }
}

export function addBackupGroup(workspace: RosterWorkspace): string {
  const { documents } = groupDocuments(workspace)
  const ids = new Set(documents.map(group => group.id))
  let index = 1
  while (ids.has(`group_${index}`)) index++
  const id = `group_${index}`
  documents.push({ id, name: `分组 ${index}`, trigger: 'False', exclusive_with: [] })
  workspace.compatibility.unrecognizedFields.backup_groups ??= documents
  return id
}

/** Patch only the explicitly edited field; preserve imported AST and extensions. */
export function updateBackupGroup(workspace: RosterWorkspace, id: string, patch: { name?: string; trigger?: string }): void {
  const { documents } = groupDocuments(workspace)
  const index = documents.findIndex(group => group.id === id)
  if (index < 0 && id !== 'default') return
  const name = patch.name?.trim()
  if (name !== undefined && !name) throw new Error('分组名称不能为空')
  const changes: Record<string, unknown> = {}
  if (name !== undefined) changes.name = name
  if (id !== 'default' && patch.trigger !== undefined) changes.trigger = patch.trigger
  if (!Object.keys(changes).length) return
  if (index < 0) documents.unshift({ id: 'default', name: name!, trigger: undefined })
  else Object.assign(documents[index]!, changes)
  workspace.compatibility.unrecognizedFields.backup_groups ??= documents
}

/** Only materialize changed endpoints. A legacy group loses its implicit links when exclusive_with is added. */
export function setBackupGroupExclusions(workspace: RosterWorkspace, id: string, excluded: readonly string[]): void {
  const { groups, documents } = groupDocuments(workspace)
  const byId = new Map(groups.filter(group => group.id !== 'default').map(group => [group.id, group]))
  const source = byId.get(id)
  if (!source || excluded.some(key => key === id || !byId.has(key))) return
  const next = new Set(excluded)
  const previous = new Set(source.exclusive_with)
  if (previous.size === next.size && source.exclusive_with.every(key => next.has(key))) return
  for (const document of documents) {
    const key = document.id
    if (key !== id && previous.has(key) === next.has(key)) continue
    // Without a trigger, explicit groups default to True whereas legacy groups default to False.
    if (!('exclusive_with' in document) && !('trigger' in document)) document.trigger = {}
    const links = byId.get(key)!.exclusive_with
    document.exclusive_with = key === id ? [...next]
      : next.has(key) ? [...links, id] : links.filter(other => other !== id)
  }
}

export function moveBackupGroup(workspace: RosterWorkspace, id: string, direction: -1 | 1): void {
  if (id === 'default') return
  const { documents } = groupDocuments(workspace)
  const custom = documents.filter(group => group.id !== 'default')
  const index = custom.findIndex(group => group.id === id)
  const target = custom[index + direction]
  if (index < 0 || !target) return
  const from = documents.findIndex(group => group.id === id), to = documents.findIndex(group => group.id === target.id)
  documents.splice(to, 0, documents.splice(from, 1)[0]!)
}

/** Only plans referring to the removed group change; remaining memberships keep their order. */
export function removeBackupGroup(workspace: RosterWorkspace, id: string): void {
  if (id === 'default') return
  const { documents } = groupDocuments(workspace)
  if (!documents.some(group => group.id === id)) return
  documents.splice(documents.findIndex(group => group.id === id), 1)
  for (const document of documents) {
    if (document.exclusive_with?.includes(id)) document.exclusive_with = document.exclusive_with.filter(key => key !== id)
  }
  for (const plan of workspace.compatibility.backupPlans) {
    if (!isRecord(plan) || !Array.isArray(plan.group_ids) || !plan.group_ids.includes(id)) continue
    const remaining = plan.group_ids.filter(groupId => groupId !== id)
    plan.group_ids = remaining.length ? remaining : ['default']
  }
}

export function backupPlanMembership(groupIds: readonly string[] | undefined): string[] {
  return groupIds ? [...groupIds] : ['default']
}

export function normalizeBackupMembership(groupIds: readonly string[]): string[] {
  return groupIds.length ? [...new Set(groupIds)] : ['default']
}
