import { MOWER_INVENTORY_ITEMS, normalizeSimulationInventory } from '../domain/simulationInventory'
import { workspaceUsesInventoryConditions } from '../scheduler/backupInventory'
import { compileBackupExpression } from '../scheduler/backupExpression'
import type { CompiledSchedule } from '../scheduler/types'
import type { ProductionOptions } from './productionTimeline'

/** Inventory conditions always observe a finite ledger, including headless callers. */
export function resolveInventoryProduction(schedule: CompiledSchedule, options?: ProductionOptions): ProductionOptions | undefined {
  const workspace = schedule.sourceWorkspace
  if (options?.inventoryMode !== 'finite' && !workspaceUsesInventoryConditions(workspace)) {
    if (options) return options
    // A product query alone also needs a production clock in a roster-only run.
    for (const plan of workspace.compatibility.backupPlans) {
      if (!plan || typeof plan !== 'object') continue
      try {
        if (compileBackupExpression((plan as Record<string, unknown>).trigger, new Set()).usesFacilityProduct) return {}
      } catch { /* The backup compiler reports invalid conditions with their plan name. */ }
    }
    return undefined
  }
  const supplied = options?.initialResources ?? {}
  const inventory = normalizeSimulationInventory(Object.fromEntries(
    MOWER_INVENTORY_ITEMS.filter(item => Object.prototype.hasOwnProperty.call(supplied, item.resource)).map(item => [item.resource, supplied[item.resource]]),
  ))!
  return { ...options, outputMode: 'settled', inventoryMode: 'finite', initialResources: { ...supplied, ...inventory } }
}
