import { describe, expect, it } from 'vitest'
import { reactive, toRaw } from 'vue'
import { createDefaultWorkspace } from './defaults'
import { exportMowerJson, importMowerJson } from './compat/mowerJson'
import { addBackupGroup, backupGroupsForEditor, moveBackupGroup, removeBackupGroup, updateBackupGroup, normalizeBackupMembership, setBackupGroupExclusions } from './backupGroupHelpers'

describe('backup group editing preserves imported documents', () => {
  it('does not materialize defaults while reading an old plan', () => {
    const workspace = createDefaultWorkspace(), before = JSON.stringify(workspace)
    expect(backupGroupsForEditor(workspace)).toEqual([{ id: 'default', name: '默认分组', trigger: undefined, exclusive_with: [] }])
    expect(JSON.stringify(workspace)).toBe(before)
    removeBackupGroup(workspace, 'default')
    expect(JSON.stringify(workspace)).toBe(before)
  })

  it('keeps group and plan AST/extensions through renaming, ordering, deletion and JSON roundtrip', () => {
    const ast = { left: 'True', operator: 'and', right: 'False', extension: { untouched: [1, 2] } }
    const workspace = importMowerJson(JSON.stringify({ default: 'plan1', plan1: {}, backup_groups: [
      { id: 'a', name: 'A', trigger: ast, extra: { retained: true } },
      { id: 'b', name: 'B', trigger: 'True' },
    ], backup_plans: [
      { name: 'only A', group_ids: ['a'], trigger: ast, extra: 'keep' },
      { name: 'shared', group_ids: ['a', 'b'], type: 'exclusive', trigger: ast },
      { name: 'legacy', trigger: ast },
    ] }))
    updateBackupGroup(workspace, 'a', { name: '重命名' })
    moveBackupGroup(workspace, 'a', 1)
    expect(backupGroupsForEditor(workspace).map(group => group.id)).toEqual(['default', 'b', 'a'])
    const exported = JSON.parse(exportMowerJson(workspace))
    expect(exported.backup_groups[1]).toEqual({ id: 'a', name: '重命名', trigger: ast, extra: { retained: true } })
    removeBackupGroup(workspace, 'b')
    expect((workspace.compatibility.backupPlans[1] as { group_ids: string[] }).group_ids).toEqual(['a'])
    removeBackupGroup(workspace, 'a')
    const restored = importMowerJson(exportMowerJson(workspace))
    expect(restored.compatibility.backupPlans).toEqual([
      { name: 'only A', group_ids: ['default'], trigger: ast, extra: 'keep' },
      { name: 'shared', group_ids: ['default'], type: 'exclusive', trigger: ast },
      { name: 'legacy', trigger: ast },
    ])
  })

  it('keeps the default group protected and chooses unused IDs with inactive new conditions', () => {
    const workspace = createDefaultWorkspace()
    workspace.compatibility.unrecognizedFields.backup_groups = [{ id: 'group_1', name: 'Existing', trigger: 'True' }]
    expect(addBackupGroup(workspace)).toBe('group_2')
    expect(backupGroupsForEditor(workspace)[2]).toMatchObject({ id: 'group_2', trigger: 'False', exclusive_with: [] })
    expect(JSON.parse(exportMowerJson(workspace)).backup_groups[1]).toMatchObject({
      id: 'group_2', trigger: { left: 'False', operator: '', right: '' }, exclusive_with: [],
    })
    updateBackupGroup(workspace, 'default', { name: '兜底', trigger: 'False' })
    const before = JSON.stringify(workspace)
    moveBackupGroup(workspace, 'default', 1)
    removeBackupGroup(workspace, 'default')
    expect(JSON.stringify(workspace)).toBe(before)
    expect(backupGroupsForEditor(workspace)[0]).toEqual({ id: 'default', name: '兜底', trigger: undefined, exclusive_with: [] })
    expect(() => updateBackupGroup(workspace, 'group_1', { name: '  ' })).toThrow('分组名称不能为空')
  })

  it('edits both ends of an exclusion without enabling legacy groups or dropping their other exclusions', () => {
    const workspace = createDefaultWorkspace()
    const original = [
      { id: 'a', name: 'A', extension: 42 },
      { id: 'b', name: 'B', trigger: { left: 'True' } },
      { id: 'c', name: 'C', trigger: { left: 'False' } },
      { id: 'd', name: 'D', exclusive_with: ['a'], extra: [1] },
    ]
    workspace.compatibility.unrecognizedFields.backup_groups = structuredClone(original)
    expect(backupGroupsForEditor(workspace)[1]?.exclusive_with).toEqual(['b', 'c', 'd'])
    setBackupGroupExclusions(workspace, 'a', ['b', 'c', 'd'])
    expect(workspace.compatibility.unrecognizedFields.backup_groups).toEqual(original)
    setBackupGroupExclusions(workspace, 'a', ['c'])
    expect(JSON.parse(exportMowerJson(workspace)).backup_groups).toEqual([
      { ...original[0], trigger: {}, exclusive_with: ['c'] },
      { ...original[1], exclusive_with: ['c'] },
      original[2],
      { ...original[3], exclusive_with: [] },
    ])
    setBackupGroupExclusions(workspace, 'd', ['b'])
    expect(backupGroupsForEditor(workspace).map(group => group.exclusive_with)).toEqual([[], ['c'], ['c', 'd'], ['a', 'b'], ['b']])
    removeBackupGroup(workspace, 'b')
    expect(backupGroupsForEditor(workspace).map(group => group.exclusive_with)).toEqual([[], ['c'], ['a'], []])
    expect(JSON.parse(exportMowerJson(workspace)).backup_groups[2]).toEqual({ ...original[3], exclusive_with: [] })
  })

  it('does not replace malformed imported groups when attempting an edit', () => {
    const workspace = createDefaultWorkspace()
    workspace.compatibility.unrecognizedFields.backup_groups = { source: 'opaque' }
    expect(() => addBackupGroup(workspace)).toThrow('副表分组必须为列表')
    expect(workspace.compatibility.unrecognizedFields.backup_groups).toEqual({ source: 'opaque' })
  })

  it('keeps at least one membership and preserves explicit order', () => {
    expect(normalizeBackupMembership([])).toEqual(['default'])
    expect(normalizeBackupMembership(['b', 'a', 'b'])).toEqual(['b', 'a'])
  })

  it('keeps edited reactive documents cloneable for subsequent plan edits and worker requests', () => {
    const workspace = reactive(createDefaultWorkspace())
    const ast = { left: 'True', operator: 'and', right: 'False' }
    workspace.compatibility.unrecognizedFields.backup_groups = [{ id: 'a', name: 'A', trigger: ast, extra: { keep: true } }]
    workspace.compatibility.backupPlans = [{ name: 'plan', trigger: ast, group_ids: ['a'], extra: { keep: true } }]
    addBackupGroup(workspace)
    updateBackupGroup(workspace, 'a', { name: 'renamed' })
    moveBackupGroup(workspace, 'a', 1)
    expect(() => structuredClone(toRaw(workspace))).not.toThrow()
    removeBackupGroup(workspace, 'a')
    expect(() => structuredClone(toRaw(workspace))).not.toThrow()
    expect(structuredClone(toRaw(workspace.compatibility.backupPlans[0]))).toMatchObject({ group_ids: ['default'], trigger: ast, extra: { keep: true } })
  })
})
