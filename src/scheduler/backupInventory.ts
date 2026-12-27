import type { RosterWorkspace } from '../domain/roster'
import { compileBackupExpression } from './backupExpression'

/** Invalid expressions remain the compiler's error. Quoted text is not an inventory query. */
function readsInventory(plan: unknown): boolean {
  if (!plan || typeof plan !== 'object') return false
  try { return compileBackupExpression((plan as Record<string, unknown>).trigger, new Set()).usesInventory }
  catch { return false }
}

export function workspaceUsesInventoryConditions(workspace: RosterWorkspace): boolean {
  const { backupPlans, unrecognizedFields } = workspace.compatibility
  if (backupPlans.some(readsInventory)) return true
  const groups = unrecognizedFields?.backup_groups
  return Array.isArray(groups) && groups.some(group => group?.id !== 'default' && readsInventory(group))
}
