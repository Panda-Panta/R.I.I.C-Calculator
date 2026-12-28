import { operatorFor, type OperatorContext } from '../domain/operatorContext'
import type { OperatorRecord } from '../domain/operators'
import { dormRecoveryInputs } from '../engine/dormitoryRecovery'
import { eligibleSingleRecoveryTargets } from '../engine/singleRecoveryEligibility'

type Resident = ReturnType<typeof dormRecoveryInputs> & { op: OperatorRecord }

export interface DormRecoveryLineup {
  ids: readonly string[]
  operators: OperatorRecord[]
  roles?: readonly string[]
  providers: string[]
  tiredMask: number
  globalMask: number
  recipientBits: number
  providerBits: number
  wandering: string[]
  sui: string[]
}

/**
 * Room projections replace changed arrays. Build the static parts once per
 * lineup, sharing them between threshold detection, global counts and single
 * recovery. The active skill inventory belongs to this simulation.
 */
export function createDormRecoveryIndex(
  context: OperatorContext, wanderingIds: ReadonlySet<string>, suiIds: ReadonlySet<string>,
  privateProjection = false,
) {
  const residents = new Map<string, Resident>()
  const rooms: DormRecoveryLineup[] = []
  let previous: readonly string[][] | undefined
  const compile = (ids: readonly string[]): DormRecoveryLineup => {
    const providers: string[] = [], roles: string[] = [], operators: OperatorRecord[] = []
    const wandering: string[] = [], sui: string[] = []
    let globalMask = 0, tiredMask = 0, recipientBits = 0, providerBits = 0
    let canonical = privateProjection && ids.length <= 5
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!
      if (wanderingIds.has(id)) wandering.push(id)
      if (suiIds.has(id)) sui.push(id)
      let resident = residents.get(id)
      if (!resident) {
        const op = operatorFor(context, id)
        if (!op) { canonical = false; continue }
        resident = { op, ...dormRecoveryInputs(op) }
        residents.set(id, resident)
      }
      operators.push(resident.op)
      if (resident.op.charId !== id || ids.indexOf(id) !== i) canonical = false
      roles.push(resident.role)
      tiredMask |= resident.tiredMask
      globalMask |= resident.globalMask
      // The low bit of each three-bit morale band means "not yet full".
      const bit = 1 << (3 * i)
      if (resident.receivesSingle) recipientBits |= bit
      if (resident.single) { providers.push(id); providerBits |= bit }
    }
    return {
      ids, operators, roles: canonical ? roles : undefined, providers, tiredMask, globalMask,
      recipientBits, providerBits, wandering, sui,
    }
  }
  const sync = (dorms: readonly string[][], minimumRooms = 0) => {
    if (privateProjection && dorms === previous) return
    if (!privateProjection) residents.clear()
    // An external clock or recorder can shorten the projected list. Each
    // planned dorm still has a recovery entry, even when empty.
    const count = Math.max(dorms.length, minimumRooms)
    for (let i = 0; i < count; i++) {
      const ids = dorms[i] ?? []
      if (!privateProjection) rooms[i] = compile(ids.slice())
      else if (rooms[i]?.ids !== ids) rooms[i] = compile(ids)
    }
    rooms.length = count
    previous = dorms
  }
  return { rooms, sync }
}

/** Keep slot order for ties. The provider exclusion precedes the sole-recipient test. */
export function fillSingleRecoveryCandidates(
  lineup: DormRecoveryLineup, provider: string, moodMask: number,
  morale: Readonly<Record<string, number>>, out: string[],
): number {
  let count = 0
  if (lineup.roles) {
    const ids = lineup.ids
    let eligible = moodMask & lineup.recipientBits & ~(1 << (3 * ids.indexOf(provider)))
    if ((eligible & (eligible - 1)) !== 0) eligible &= ~lineup.providerBits
    for (let i = 0; eligible; i++, eligible >>>= 3) {
      if (eligible & 1) out[count++] = ids[i]!
    }
  } else {
    // Aliases, missing, duplicated or excess residents use the evaluator's
    // identifier folding and its exact candidate multiplicity.
    const candidates = eligibleSingleRecoveryTargets(lineup.operators, provider, id => morale[id] ?? 24)
    for (let i = 0; i < candidates.length; i++) out[count++] = candidates[i]!.charId
  }
  out.length = count
  return count
}
