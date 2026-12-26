import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { facilityCapacity } from '../domain/facilities'
import { addsPhysicalMowerRunner, isTradeRunOrderOperator } from '../domain/shiftRunPolicy'
import type { OperatorInventory } from '../domain/operatorInventory'
import type { RosterWorkspace } from '../domain/roster'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { validateScheduleInventory } from '../scheduler/inventoryValidation'
import { formedCombinationSignatures, preservesFormedCombinationsFrom } from './combinationIntegrity'
import { recoveryGroupCapacityIssues } from './recoveryGroupCapacity'
import { validatePhysicalRoster } from './rosterDraft'
import type { CandidateSimulationJob } from './candidateSimulation'

interface Constraints {
  userBase: RosterWorkspace
  lockedPositions: ReadonlySet<string>
  lockedOperators: ReadonlySet<string>
  inventory: OperatorInventory
  allowFreeCombinations: boolean
}

const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** Initial generation assigns ideal runners using actual inventory and order quality.
 * Freeze that assignment for the search, preserving the original ordinary relief
 * list, its ordering, group bindings and all non-runner fields byte for byte. */
export function highQualityLockBase(userBase: RosterWorkspace, anchor: RosterWorkspace) {
  const result = structuredClone(userBase)
  const regular = (names: string[]) => names.filter(name => !isTradeRunOrderOperator(name))
  for (const room of Object.values(result.mainPlan.facilities)) {
    const generated = anchor.mainPlan.facilities[room.roomId]
    // Imported plans may omit trailing seats. Synthesis fills them up to the
    // physical capacity, but its generated occupants must remain searchable.
    const capacity = facilityCapacity(room.type, room.level)
    if (generated?.slots.length === capacity) {
      while (room.slots.length < capacity) room.slots.push({ occupant: { kind: 'empty' }, groupId: null, replacements: [] })
    }
    if (room.type !== 'trading' || room.product !== 'money' || room.level === 0) continue
    for (const [index, slot] of room.slots.entries()) {
      if (slot.occupant.kind !== 'operator' && !slot.replacements.length) continue
      const actual = generated?.slots[index]
      if (actual && equal(regular(slot.replacements), regular(actual.replacements))) {
        slot.replacements = [...actual.replacements]
      }
    }
  }
  return result
}

/** Check the actual job after both generated policies and any original backups have been attached. */
export function createHighQualityAdmission(anchor: RosterWorkspace, constraints: Constraints) {
  const { userBase, inventory, lockedPositions } = constraints
  const locked = new Set([...constraints.lockedOperators].map(id))
  const required = formedCombinationSignatures(userBase, inventory)
  if (!constraints.allowFreeCombinations) {
    for (const signature of formedCombinationSignatures(anchor, inventory)) required.add(signature)
  }
  return (job: CandidateSimulationJob): boolean => {
    const { workspace } = job
    if (!equal(workspace.productionWeights, anchor.productionWeights) || workspace.droneCapacity !== anchor.droneCapacity ||
        !preservesFormedCombinationsFrom(required, workspace, inventory)) return false
    // Only generated warm-up and group recovery entries may be added. Preserve original policy order.
    const config = workspace.mainPlan.conf
    for (const [key, value] of Object.entries(anchor.mainPlan.conf)) {
      if ((key === 'exhaust_require' || key === 'rest_in_full') && Array.isArray(value)) {
        if (!equal(config[key].slice(0, value.length), value)) return false
      } else if (!equal(config[key], value)) return false
    }
    for (const room of Object.values(userBase.mainPlan.facilities)) {
      const after = workspace.mainPlan.facilities[room.roomId]
      if (after?.type !== room.type || after.level !== room.level || after.product !== room.product ||
          after.slots.length !== room.slots.length) return false
      for (const [index, slot] of room.slots.entries()) {
        const actual = after.slots[index]
        if (!actual || addsPhysicalMowerRunner(slot, actual, room.type)) return false
        if (lockedPositions.has(`${room.roomId}:${index}`) || slot.occupant.kind === 'operator' ||
            actual.occupant.kind === 'operator' && locked.has(id(actual.occupant.operatorId))) {
          if (!equal(slot, actual)) return false
        }
        if (slot.replacements.length && !equal(slot.replacements, actual.replacements) ||
            slot.groupBindings?.length && !equal(slot.groupBindings, actual.groupBindings) ||
            slot.groupId && slot.groupId !== actual.groupId) return false
      }
    }
    if (validatePhysicalRoster(workspace).length || recoveryGroupCapacityIssues(workspace).length) return false
    const schedule = compileRosterSchedule(workspace)
    return !schedule.diagnostics.some(d => d.severity === 'error') && validateScheduleInventory(schedule, inventory).valid
  }
}
