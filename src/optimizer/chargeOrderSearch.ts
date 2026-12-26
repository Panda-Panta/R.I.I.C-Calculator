import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import type { OperatorInventory } from '../domain/operatorInventory'
import { MOWER_ROOM_IDS, type MowerRoomId, type MowerSlot, type RosterWorkspace } from '../domain/roster'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { validatePhysicalRoster } from './rosterDraft'

interface Options {
  lockedPositions: ReadonlySet<string>
  lockedOperators: ReadonlySet<string>
  userBase: RosterWorkspace
}
interface Candidate { id: string; workspace: RosterWorkspace }

const FIA = id('菲亚梅塔')

function references(slot: MowerSlot | undefined): string[] {
  if (!slot) return []
  return [
    ...(slot.occupant.kind === 'operator' ? [slot.occupant.operatorId] : []),
    ...slot.replacements,
    ...(slot.groupBindings ?? []).flatMap(binding => binding.replacements),
  ].map(id)
}

// Check both sides: an earlier proposal may have dropped a locked reference
// or introduced a new one. Only a generated list can be reordered.
function canReorder(workspace: RosterWorkspace, options: Options, owned: Set<string>): boolean {
  const locked = new Set([...options.lockedOperators].map(id))
  for (const key of MOWER_ROOM_IDS) {
    const original = options.userBase.mainPlan.facilities[key]
    const room = workspace.mainPlan.facilities[key]
    for (let i = 0; i < Math.max(original?.slots.length ?? 0, room?.slots.length ?? 0); i++) {
      const before = original?.slots[i], after = room?.slots[i]
      const prior = references(before), current = references(after)
      if (before?.occupant.kind === 'current' || after?.occupant.kind === 'current' ||
          prior.includes(FIA) || prior.includes('Current') ||
          (room?.level === 0 && current.length > 0) ||
          current.some(actor => actor !== 'Free' && !owned.has(actor))) return false
      const generatedFia = after?.occupant.kind === 'operator' && id(after.occupant.operatorId) === FIA
      if (generatedFia && (prior.length || before?.groupId || before?.groupBindings?.length)) return false
      if (!generatedFia && current.includes(FIA)) return false
      const fixedKeeper = original?.type === 'dormitory' && before?.occupant.kind === 'operator' && before.dormitoryResident !== false
      if (fixedKeeper || options.lockedPositions.has(`${key}:${i}`) || [...prior, ...current].some(actor => locked.has(actor))) {
        if (generatedFia || original?.type !== room?.type || original?.level !== room?.level ||
            JSON.stringify(before) !== JSON.stringify(after)) return false
      }
    }
  }
  return true
}

/** Exhaust only the priority orders of a fixed, pre-screened main plan.
 * The caller must score the entire set (including the original first) before
 * drawing a conclusion about this one list. No target membership changes.
 */
export function enumerateChargeOrders(workspace: RosterWorkspace, inventory: OperatorInventory, options: Options): Candidate[] {
  if (!inventory.valid || [workspace, options.userBase].some(({ compatibility }) =>
    compatibility.backupPlans.length || Object.keys(compatibility.otherPlans).length)) return []
  const fia = inventory.operators.find(operator => operator.charId === FIA)
  if (!fia?.skills.some(skill => skill.roomType === 'DORMITORY' && skill.buffId.startsWith('dorm_exchangeAp['))) return []
  if (!canReorder(workspace, options, new Set(inventory.operators.map(operator => operator.charId))) ||
      validatePhysicalRoster(workspace).length) return []

  const schedule = compileRosterSchedule(workspace)
  if (schedule.fiammettaPolicies.length !== 1 ||
      schedule.diagnostics.some(issue => issue.severity === 'error' || issue.code === 'UNKNOWN_OPERATOR')) return []
  const { roomId, slotIndex, orderedTargets } = schedule.fiammettaPolicies[0]!
  const room = workspace.mainPlan.facilities[roomId as MowerRoomId]
  if (room.type !== 'dormitory' || slotIndex === 1 || orderedTargets.length < 2 || orderedTargets.length > 4 ||
      new Set(orderedTargets).size !== orderedTargets.length) return []
  const workers = new Set(schedule.rooms.filter(r => r.type !== 'dormitory' && r.type !== 'gaming')
    .flatMap(r => r.slots.map(slot => slot.primaryOperatorId)))
  if (orderedTargets.some(actor => !workers.has(actor) || schedule.policies.workaholic.includes(actor))) return []

  const candidates: Candidate[] = []
  function visit(order: string[], remaining: string[]): void {
    if (!remaining.length) {
      const draft = structuredClone(workspace)
      draft.mainPlan.facilities[room.roomId].slots[slotIndex]!.replacements = order
      candidates.push({ id: 'charge-order-' + order.map(id).join('-'), workspace: draft })
      return
    }
    remaining.forEach((actor, index) => visit([...order, actor], remaining.filter((_, i) => i !== index)))
  }
  // Preserve the actual user-facing spelling, not the compiler's normalized IDs.
  visit([], room.slots[slotIndex]!.replacements)
  return candidates
}
