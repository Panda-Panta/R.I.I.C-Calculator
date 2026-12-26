import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import type { OperatorInventory } from '../domain/operatorInventory'
import type { MowerSlot, RosterWorkspace } from '../domain/roster'
import { formedCombinationSignatures, preservesFormedCombinationsFrom } from './combinationIntegrity'
import { generateContextualCrewCandidates } from './jointBackupCrewSeeds'
import { generateProductionShiftAlternatives } from './jointBackupMainAlternatives'
import { generateMainRosterCrewCandidates } from './mainRosterCrewCandidates'
import { generateMainRosterFreeCandidates } from './mainRosterFreeCandidates'
import { generateMainRosterRecoveryCandidates } from './mainRosterRecoveryCandidates'

interface Options {
  lockedPositions: ReadonlySet<string>
  lockedOperators: ReadonlySet<string>
  userBase: RosterWorkspace
  allowFreeCombinations: boolean
  maxCandidates: number
}
interface Candidate { id: string; workspace: RosterWorkspace }
interface Proposal extends Candidate { family: string }
interface Diagnostic { code: string; message: string }

function referencesLocked(slot: MowerSlot, locked: ReadonlySet<string>): boolean {
  const protectedActor = (actor: string) => locked.has(id(actor))
  return slot.occupant.kind === 'operator' && protectedActor(slot.occupant.operatorId) ||
    slot.replacements.some(protectedActor) || Boolean(slot.groupBindings?.some(binding => binding.replacements.some(protectedActor)))
}

// Only membership determines whether a reversal displaces a charge target.
// Order and dorm support still matter in the final simulation and cache key.
function chargeMembership(workspace: RosterWorkspace): string {
  for (const room of Object.values(workspace.mainPlan.facilities)) {
    if (room.type !== 'dormitory' || room.level <= 0) continue
    const fia = room.slots.find(slot => slot.occupant.kind === 'operator' && id(slot.occupant.operatorId) === id('菲亚梅塔'))
    if (fia) return JSON.stringify(fia.replacements.map(id).sort())
  }
  return ''
}

/** One bounded neighborhood of a verified main plan. Static projections only
 * generate alternatives. Every compound still needs its own complete simulation.
 */
export function generateHighQualityProposals(
  workspace: RosterWorkspace, inventory: OperatorInventory, options: Options,
): { candidates: Proposal[]; diagnostics: Diagnostic[] } {
  const candidates: Proposal[] = [], diagnostics: Diagnostic[] = []
  const reject = (code: string, message: string) => ({ candidates, diagnostics: [{ code, message }] })
  const { maxCandidates, userBase } = options
  if (!Number.isSafeInteger(maxCandidates) || maxCandidates < 0) return reject('HIGH_QUALITY_INVALID_LIMIT', '高优候选上限须为非负整数。')
  if (!maxCandidates) return { candidates, diagnostics }
  if (!inventory.valid) return reject('HIGH_QUALITY_INVALID_INVENTORY', '需要有效的实际持有库。')
  if (workspace.compatibility.backupPlans.length || userBase.compatibility.backupPlans.length) {
    return reject('HIGH_QUALITY_NOT_PURE_MAIN', '主表邻域不改写已有条件副表。')
  }

  // The shift/context generators know explicit locks but do not take userBase.
  // Also freeze partially configured positions, e.g. a user-supplied relief list.
  const lockedOperators = new Set([...options.lockedOperators].map(id))
  const lockedPositions = new Set([...options.lockedPositions].map(key => key.replace(/_(\d+)$/, ':$1')))
  const productionLocks = new Set(lockedPositions)
  for (const room of Object.values(userBase.mainPlan.facilities)) for (const [index, original] of room.slots.entries()) {
    const key = `${room.roomId}:${index}`, current = workspace.mainPlan.facilities[room.roomId]?.slots[index]
    if (original.occupant.kind === 'operator' || referencesLocked(original, lockedOperators)) lockedPositions.add(key)
    if (lockedPositions.has(key) && JSON.stringify(current) !== JSON.stringify(original)) {
      return reject('HIGH_QUALITY_LOCK_CHANGED', `${key} 与原锁定工位不符，停止扩展该主表。`)
    }
    if (lockedPositions.has(key) || original.occupant.kind !== 'empty' || original.replacements.length || original.groupId ||
      original.groupBindings?.length || Object.keys(original.metadata ?? {}).length || original.dormitoryResident ||
      current && referencesLocked(current, lockedOperators)) productionLocks.add(key)
  }
  const required = formedCombinationSignatures(userBase, inventory)
  if (!options.allowFreeCombinations) for (const signature of formedCombinationSignatures(workspace, inventory)) required.add(signature)
  const reported = new Set<string>()
  const collect = (result: { candidates: Candidate[]; diagnostics: Diagnostic[] }) => {
    for (const diagnostic of result.diagnostics) if (!reported.has(diagnostic.code)) {
      reported.add(diagnostic.code)
      diagnostics.push(diagnostic)
    }
    return result.candidates
  }
  const recoveryOptions = { ...options, lockedOperators, lockedPositions }
  const productionOptions = { ...options, lockedOperators, lockedPositions: productionLocks }
  const recovery = collect(generateMainRosterRecoveryCandidates(workspace, inventory,
    { ...recoveryOptions, maxCandidates: maxCandidates === 1 ? 1 : 8 }))
  if (maxCandidates === 1 && recovery[0] && preservesFormedCombinationsFrom(required, recovery[0].workspace, inventory)) {
    return { candidates: [{ ...recovery[0], family: 'recovery' }], diagnostics }
  }
  const seed = { id: 'seed', workspace }
  // A whole-room reversal can invalidate the generated charge targets. Give
  // the shift gate an alternative target set *before* it tries the reversal.
  const memberships = new Set([chargeMembership(workspace)])
  const distinct: Candidate[] = [], other: Candidate[] = []
  for (const row of recovery) {
    const key = chargeMembership(row.workspace)
    if (memberships.has(key)) other.push(row)
    else { memberships.add(key); distinct.push(row) }
  }
  const sources = [seed, ...[...distinct, ...other].slice(0, 4)]
  const shifts = collect(generateProductionShiftAlternatives(sources, inventory,
    { ...productionOptions, maxCandidates: Math.min(8, maxCandidates) }))
  // The contextual search consumes at most one eligible room over all sources.
  const context = collect(generateContextualCrewCandidates(sources, inventory,
    { ...productionOptions, maxCandidates: Math.min(2, maxCandidates) }))
  const freeOptions = { ...productionOptions, maxCandidates: Math.min(4, maxCandidates) }
  const crew = options.allowFreeCombinations ? collect(generateMainRosterCrewCandidates(workspace, inventory, freeOptions)) : []
  const free = options.allowFreeCombinations ? collect(generateMainRosterFreeCandidates(workspace, inventory, freeOptions)) : []
  // Recompute the charge group with the new workers and morale rates. Avoid
  // repeating the dorm-support ranking for every crew in the same round.
  const withCharge = (parent?: Candidate): Candidate[] => parent
    ? collect(generateMainRosterRecoveryCandidates(parent.workspace, inventory, { ...recoveryOptions, maxCandidates: 1, chargeOnly: true }))
      .map(child => ({ ...child, id: `${parent.id}+${child.id}` }))
    : []
  const direct = (candidate: Candidate) => candidate.id.startsWith('seed:')
  const families: [string, Candidate[]][] = [
    ['recovery', recovery], ['crew', crew], ['shift', shifts.filter(direct)], ['context', context.filter(direct)], ['free', free],
    ['shift+recovery', shifts.filter(row => !direct(row))], ['context+recovery', context.filter(row => !direct(row))],
    ['crew+recovery', withCharge(crew[0])], ['free+recovery', withCharge(free[0])],
  ]
  // Keep the order-sensitive full payload, including replacement priority.
  const seen = new Set([JSON.stringify(workspace)])
  for (let i = 0; families.some(([, rows]) => rows[i]); i++) for (const [family, rows] of families) {
    const row = rows[i]
    if (!row) continue
    const key = JSON.stringify(row.workspace)
    if (seen.has(key)) continue
    seen.add(key)
    if (!preservesFormedCombinationsFrom(required, row.workspace, inventory)) continue
    candidates.push({ ...row, family })
    if (candidates.length >= maxCandidates) return { candidates, diagnostics }
  }
  return { candidates, diagnostics }
}
