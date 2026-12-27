import { expect, it } from 'vitest'
import { createDefaultWorkspace } from '../workbench/defaults'
import { workspaceUsesInventoryConditions } from './backupInventory'

it('detects inventory queries in expression trees without treating quoted mentions as calls', () => {
  const workspace = createDefaultWorkspace()
  expect(workspaceUsesInventoryConditions(workspace)).toBe(false)
  workspace.compatibility.backupPlans = [{ trigger: { left: "op_data.inventory_count('赤金')", operator: '<', right: 20 } }]
  expect(workspaceUsesInventoryConditions(workspace)).toBe(true)
  workspace.compatibility.backupPlans = [{ trigger: '"op_data.inventory_count()" == "text"' }]
  expect(workspaceUsesInventoryConditions(workspace)).toBe(false)
  workspace.compatibility.backupPlans = [{ trigger: "op_data.facility_product('room_1_1') == lmd" }]
  expect(workspaceUsesInventoryConditions(workspace)).toBe(false)
})

it('counts stock checks on named groups but ignores the built-in default group', () => {
  const workspace = createDefaultWorkspace()
  const trigger = "op_data.inventory_count('源石碎片') > 0"
  const fields = workspace.compatibility.unrecognizedFields
  fields.backup_groups = [{ id: 'default', trigger }, { id: 'a', trigger: 'False' }]
  expect(workspaceUsesInventoryConditions(workspace)).toBe(false)
  fields.backup_groups = [{ id: 'a', trigger }]
  expect(workspaceUsesInventoryConditions(workspace)).toBe(true)
})
