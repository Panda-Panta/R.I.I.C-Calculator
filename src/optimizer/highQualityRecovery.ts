import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import type { OperatorInventory } from '../domain/operatorInventory'
import type { MowerRoomId, MowerSlot, RosterWorkspace } from '../domain/roster'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { compiledScheduleToRuntimeConfig } from '../scheduler/scheduleAdapter'
import { validatePhysicalRoster } from './rosterDraft'

interface Options {
  userBase: RosterWorkspace
  lockedPositions: ReadonlySet<string>
  lockedOperators: ReadonlySet<string>
}
export interface RecoveryHints { deferred: string[][]; fatigued: string[]; unverifiedPepe: boolean }
interface Candidate { id: string; workspace: RosterWorkspace }
interface Position { roomId: MowerRoomId; index: number }
const FIA = id('菲亚梅塔'), PEPE = id('佩佩')

function references(slot: MowerSlot): string[] {
  return [
    ...(slot.occupant.kind === 'operator' ? [slot.occupant.operatorId] : []),
    ...slot.replacements, ...(slot.groupBindings ?? []).flatMap(binding => binding.replacements),
  ].map(id)
}

/** The report lists positions in Mower order (auxiliaries first). Restore the
 * main plan's room and slot order, keeping grouped factory and training staff.
 * Use only the runtime positions eligible for ordinary group rest.
 */
function chargeLists(workers: string[], current: string[], hints: RecoveryHints): string[][] {
  const lists: string[][] = []
  const seen = new Set([current.map(id).join('|')])
  function add(actors: string[]) {
    const key = actors.join('|')
    if (actors.length && !seen.has(key) && lists.length < 4) {
      seen.add(key)
      lists.push(actors)
    }
  }
  for (const group of hints.deferred) {
    const members = new Set(group.map(id))
    const ordered = workers.filter(actor => members.has(actor))
    if (ordered.length === members.size) add(ordered)
  }
  const tired = [...new Set(hints.fatigued.map(id))].filter(actor => workers.includes(actor))
  if (tired.length) {
    const first = lists[0] ?? current.map(id).filter(actor => workers.includes(actor))
    const priority = tired.filter(actor => first.includes(actor))
    if (priority.length) add([...priority, ...first.filter(actor => !priority.includes(actor))])
    add(tired)
  }
  return lists
}

/** Proposals for an unqualified seed only. Every result still needs normal
 * admission and a complete simulation under the original production options.
 */
export function generateHighQualityRecovery(
  workspace: RosterWorkspace, inventory: OperatorInventory, options: Options, hints: RecoveryHints,
): Candidate[] {
  const { userBase } = options
  if (!inventory.valid || !(hints.deferred.length || hints.fatigued.length || hints.unverifiedPepe) ||
      [workspace, userBase].some(w => w.compatibility.backupPlans.length || Object.keys(w.compatibility.otherPlans).length) ||
      validatePhysicalRoster(workspace).length) return []
  const schedule = compileRosterSchedule(workspace)
  if (schedule.diagnostics.some(issue => issue.severity === 'error' || issue.code === 'UNKNOWN_OPERATOR')) return []
  const active = new Set(compiledScheduleToRuntimeConfig(schedule).positions
    .filter(p => !p.dormitory && !p.permanent).map(p => p.primary))
  const owned = new Map(inventory.operators.map(op => [op.charId, op]))
  const locked = new Set([...options.lockedOperators].map(id))
  const workers: string[] = [], runners: Position[] = []
  let fia: Position | undefined
  for (const room of Object.values(workspace.mainPlan.facilities)) {
    const { roomId } = room
    const original = userBase.mainPlan.facilities[roomId]
    if (!original || original.slots.length !== room.slots.length) return []
    for (const [index, slot] of room.slots.entries()) {
      const before = original.slots[index]!
      const prior = references(before), current = references(slot)
      if (before.occupant.kind === 'current' || slot.occupant.kind === 'current' ||
          current.some(actor => actor !== 'Free' && !owned.has(actor))) return []
      const fixed = before.occupant.kind === 'operator' || prior.includes(FIA) || prior.some(actor => locked.has(actor)) ||
        options.lockedPositions.has(`${roomId}:${index}`) || options.lockedPositions.has(`${roomId}_${index}`)
      if (fixed && (room.type !== original.type || room.level !== original.level ||
          JSON.stringify(slot) !== JSON.stringify(before))) return []
      if (!room.level || fixed || slot.occupant.kind !== 'operator') continue
      const actor = id(slot.occupant.operatorId)
      if (active.has(actor) && !locked.has(actor)) workers.push(actor)
      if (before.replacements.length || before.groupId || before.groupBindings?.length || before.dormitoryResident ||
          Object.keys(before.metadata ?? {}).length || current.some(ref => locked.has(ref)) || slot.groupBindings?.length) continue
      if (room.type === 'dormitory' && index !== 1 && actor === FIA && !slot.groupId &&
          owned.get(FIA)?.skills.some(skill => skill.roomType === 'DORMITORY' && skill.buffId.startsWith('dorm_exchangeAp['))) {
        fia = { roomId, index }
      }
      if (hints.unverifiedPepe && room.type === 'trading' && room.product === 'money' &&
          slot.replacements.some(ref => id(ref) === PEPE)) runners.push({ roomId, index })
    }
  }

  const at = (draft: RosterWorkspace, position: Position) => draft.mainPlan.facilities[position.roomId].slots[position.index]!
  const lists = fia ? chargeLists(workers, at(workspace, fia).replacements, hints) : []
  const candidates: Candidate[] = []
  function offer(removePepe: boolean, targets?: string[]) {
    const draft = structuredClone(workspace)
    if (removePepe) for (const position of runners) {
      const slot = at(draft, position)
      slot.replacements = slot.replacements.filter(ref => id(ref) !== PEPE)
    }
    if (targets && fia) at(draft, fia).replacements = [...targets]
    const suffix = targets ? '-charge-' + targets.join('-') : ''
    candidates.push({ id: 'relief' + (removePepe ? '-without-pepe' : '') + suffix, workspace: draft })
  }
  if (runners.length) {
    if (lists[0]) offer(true, lists[0])
    offer(true)
    if (lists[0]) offer(false, lists[0])
    if (lists[1]) offer(true, lists[1])
  } else {
    for (const targets of lists) offer(false, targets)
  }
  return candidates
}
