import type { OperatorInventory } from '../domain/operatorInventory'
import type { inventoryOperatorRecords } from '../domain/operatorContext'
import type { MowerFacility, RosterWorkspace } from '../domain/roster'
import { resolveOperatorCharId as resolveId } from '../domain/operatorIdentifiers'
import { ATOMIC_UNITS, type AtomicMember, type AtomicUnit } from './riicAtomicUnits'
import { availableCoreVariants, availableOptionalMembers, facilityCapacity, physicalBackupOperatorIds, type CombinationPlacement, type CombinationVariant } from './combinationModel'
import { isProductionSingletonCandidate } from './productionSingletons'
import { isShiftRunOperator } from '../scheduler/scheduleAdapter'
import { createPresencePlacementPlanner, type PresencePlacementStats } from './presencePlacementPlanner'

function subsets<T>(items: readonly T[], maximum = items.length): T[][] {
  const result: T[][] = [[]]
  for (const item of items) {
    const next = result.filter(row => row.length < maximum).map(row => [...row, item])
    result.push(...next)
  }
  return result
}

interface AssignmentGroup { key: string; members: AtomicMember[]; distinct?: boolean }
export function combinationAssignmentGroups(atom: AtomicUnit, core: AtomicMember[], optional: AtomicMember[]): AssignmentGroup[] {
  const groups = new Map<string, AssignmentGroup>()
  for (const [index, member] of [...core, ...optional].entries()) {
    const hunters = atom.id === 'abyssal_hunters' && member.roomType === 'manufacture' && index < core.length
    const separate = member.roomType === 'power'
    const key = hunters ? `hunter:${Math.floor(core.filter(m => m.roomType === 'manufacture').findIndex(m => m.name === member.name) / 2)}` :
      separate ? `${member.roomType}:${member.name}` : member.roomType
    const group = groups.get(key) ?? { key, members: [], distinct: hunters || separate }
    group.members.push(member)
    groups.set(key, group)
  }
  return [...groups.values()]
}

function matches(member: AtomicMember, room: MowerFacility): boolean {
  const type = member.roomType === 'office' ? 'contact' : member.roomType
  return room.type === type && room.level > 0 && room.level >= (member.minLevel ?? 1) && (!member.product || room.product === member.product)
}

interface PrecomputedRoom {
  room: MowerFacility
  roomIdx: number
  alreadyByOp: Map<string, number>
  freeSlots: number[]
  posKeys: string[]
}

/** Enumerate logical optional subsets and legal footprints before globally reserving anyone. */
export function enumerateCombinationVariants(base: RosterWorkspace, inventory: OperatorInventory, lockedPositions?: ReadonlySet<string>, presenceStats?: PresencePlacementStats,
  records?: ReturnType<typeof inventoryOperatorRecords>): CombinationVariant[] {
  if (!inventory.valid) return []
  const rooms = Object.values(base.mainPlan.facilities)
  const presencePlans = createPresencePlacementPlanner(base, inventory, lockedPositions, presenceStats, records)
  const powerCount = rooms.filter(r => r.type === 'power' && r.level > 0).length
  const owned = new Set(inventory.operators.map(o => o.name))
  const stationed = new Set<string>()
  const reservedBackups = new Set<string>()
  const precomputedRooms: PrecomputedRoom[] = new Array(rooms.length)
  for (let r = 0; r < rooms.length; r++) {
    const room = rooms[r]!
    const cap = facilityCapacity(room.type, room.level)
    const alreadyByOp = new Map<string, number>()
    const freeSlots: number[] = []
    const keyLen = Math.max(cap, room.slots.length)
    const posKeys = new Array<string>(keyLen)
    for (let i = 0; i < keyLen; i++) posKeys[i] = `${room.roomId}:${i}`
    for (let i = 0; i < room.slots.length; i++) {
      const slot = room.slots[i]!
      if (slot.occupant.kind === 'operator') {
        const opId = resolveId(slot.occupant.operatorId)
        stationed.add(opId)
        if (!alreadyByOp.has(opId)) alreadyByOp.set(opId, i)
      }
      const backups = physicalBackupOperatorIds(room, slot)
      for (let b = 0; b < backups.length; b++) reservedBackups.add(backups[b]!)
    }
    for (let i = 0; i < cap; i++) {
      const slot = room.slots[i]
      if (slot?.occupant.kind !== 'operator' && slot?.occupant.kind !== 'current' && !slot?.replacements.length) {
        freeSlots.push(i)
      }
    }
    precomputedRooms[r] = { room, roomIdx: r, alreadyByOp, freeSlots, posKeys }
  }

  const values: CombinationVariant[] = []
  const seen = new Set<string>()
  const occupiedMasks = new Int32Array(rooms.length)
  const usedRoomIndices = new Int32Array(16)

  for (const atom of ATOMIC_UNITS) {
    const products: Array<'gold' | 'exp' | undefined> = atom.preferredFacilityType === 'manufacture'
      ? [...new Set(rooms.filter(r => r.type === 'manufacture' && r.level > 0 && (r.product === 'gold' || r.product === 'exp')).map(r => r.product as 'gold' | 'exp'))]
      : [undefined]
    for (const product of products) {
      if (atom.preferredProduct && atom.preferredProduct !== 'any' && atom.preferredProduct !== product) continue
      for (const available of availableCoreVariants(atom, inventory, powerCount, product)) {
        const core = available.coreMembers.map(m => atom.id !== 'abyssal_hunters' && m.roomType === 'manufacture' && !m.product && product ? { ...m, product } : m)
        const coreIds = core.map(m => resolveId(m.name))
        const optional = availableOptionalMembers(atom, inventory, core, product)
        for (const name of available.thirdMemberWhitelist ?? []) {
          if (owned.has(name) && !core.some(m => m.name === name) && !optional.some(m => m.name === name)) optional.push({ name, roomType: 'manufacture', ...(product ? { product } : {}) })
        }
        if (atom.allowProductionFillers) {
          const target = rooms.find(r => r.type === atom.preferredFacilityType && r.level > 0)
          if (target) for (const operator of inventory.operators) {
            if (operator.name === '空' || isShiftRunOperator(operator.charId) || core.some(m => m.name === operator.name) || optional.some(m => m.name === operator.name)) continue
            if (isProductionSingletonCandidate(base, target.roomId, operator.skills)) optional.push({ name: operator.name, roomType: atom.preferredFacilityType })
          }
        }
        const local = optional.filter(m => m.roomType === atom.preferredFacilityType)
        const support = optional.filter(m => m.roomType !== atom.preferredFacilityType)
        const targetCapacity = Math.max(0, ...rooms.filter(r => r.type === atom.preferredFacilityType && r.level > 0).map(r => facilityCapacity(r.type, r.level)))
        const localCount = core.filter(m => m.roomType === atom.preferredFacilityType).length
        const localMaximum = atom.id === 'abyssal_hunters' ? 0 : Math.max(0, targetCapacity - localCount)
        const confPolicy = available.confPolicy ?? {}
        for (const localMembers of subsets(local, localMaximum)) for (const supporters of subsets(support)) {
          const enhanced = [...localMembers, ...supporters]
          const enhancedIds = enhanced.map(m => resolveId(m.name))
          const assignments = combinationAssignmentGroups(atom, core, enhanced)
          // Precompute member IDs and matching candidate rooms once across all presence sets.
          let blockedByBackup = false
          let hasEmptyGroup = false
          const preparedGroups: { distinct: boolean; memberIds: string[]; candidateRooms: PrecomputedRoom[] }[] = new Array(assignments.length)
          for (let g = 0; g < assignments.length; g++) {
            const group = assignments[g]!
            const memberIds = new Array<string>(group.members.length)
            for (let m = 0; m < group.members.length; m++) {
              const mid = resolveId(group.members[m]!.name)
              if (reservedBackups.has(mid)) { blockedByBackup = true; break }
              memberIds[m] = mid
            }
            if (blockedByBackup) break
            const candidateRooms: PrecomputedRoom[] = []
            for (let r = 0; r < precomputedRooms.length; r++) {
              const pr = precomputedRooms[r]!
              let allMatch = true
              for (let m = 0; m < group.members.length; m++) {
                if (!matches(group.members[m]!, pr.room)) { allMatch = false; break }
              }
              if (allMatch) candidateRooms.push(pr)
            }
            if (candidateRooms.length === 0) { hasEmptyGroup = true; break }
            preparedGroups[g] = { distinct: Boolean(group.distinct), memberIds, candidateRooms }
          }
          if (blockedByBackup || hasEmptyGroup) continue

          let presenceSets: string[][] = [[]]
          if (atom.presenceBoosts && atom.presenceBoosts.length > 0) {
            for (const boost of atom.presenceBoosts) {
              if (boost.whenMember && !core.some(m => m.name === boost.whenMember) && !enhanced.some(m => m.name === boost.whenMember)) continue
              const already = new Set<string>(stationed)
              for (let i = 0; i < coreIds.length; i++) already.add(coreIds[i]!)
              for (let i = 0; i < enhancedIds.length; i++) already.add(enhancedIds[i]!)
              let presentCount = 0
              const pool: string[] = []
              for (let i = 0; i < boost.pool.length; i++) {
                const name = boost.pool[i]!
                const resolved = resolveId(name)
                if (already.has(resolved)) {
                  presentCount++
                } else if (owned.has(name) && !reservedBackups.has(resolved)) {
                  pool.push(name)
                }
              }
              presenceSets = subsets(pool, Math.max(0, boost.maximumUsefulCount - presentCount))
            }
          }

          for (let ps = 0; ps < presenceSets.length; ps++) {
            const presence = presenceSets[ps]!
            const presenceIds = presence.length > 0 ? presence.map(resolveId) : []
            const hasPresence = presenceIds.length > 0
            const placed: CombinationPlacement[] = []
            const placedKeyParts: string[] = []
            const occupiedPositions = hasPresence ? new Set<string>() : undefined
            const optionalOperatorIds = hasPresence ? [...enhancedIds, ...presenceIds] : enhancedIds

            const emitVariant = (support?: readonly CombinationPlacement[]) => {
              const pLen = placedKeyParts.length
              const sLen = support ? support.length : 0
              const totalLen = pLen + sLen
              const parts = new Array<string>(totalLen)
              for (let i = 0; i < pLen; i++) parts[i] = placedKeyParts[i]!
              if (support) {
                for (let i = 0; i < sLen; i++) {
                  const p = support[i]!
                  parts[pLen + i] = `${p.roomId}.${p.slotIndex}=${p.operatorId}`
                }
              }
              parts.sort()
              const id = `${atom.id}:${parts.join('|')}`
              if (!seen.has(id)) {
                seen.add(id)
                const placements = support && sLen > 0 ? [...placed, ...support] : [...placed]
                values.push({
                  id,
                  definitionId: atom.id,
                  name: atom.name,
                  coreOperatorIds: [...coreIds],
                  optionalOperatorIds: [...optionalOperatorIds],
                  placements,
                  policy: confPolicy,
                })
              }
            }

            const placePresence = () => {
              if (!hasPresence) {
                emitVariant()
                return
              }
              // Real physical placements, bounded to the baseline and recovery alternatives.
              for (const support of presencePlans(presenceIds, occupiedPositions!, placed)) {
                emitVariant(support)
              }
            }

            const search = (groupIndex: number) => {
              if (groupIndex === preparedGroups.length) { placePresence(); return }
              const group = preparedGroups[groupIndex]!
              const candidateRooms = group.candidateRooms
              const memberIds = group.memberIds
              const memberLen = memberIds.length
              for (let cr = 0; cr < candidateRooms.length; cr++) {
                const pr = candidateRooms[cr]!
                const rIdx = pr.roomIdx
                if (group.distinct) {
                  let conflict = false
                  for (let prev = 0; prev < groupIndex; prev++) {
                    if (usedRoomIndices[prev] === rIdx) { conflict = true; break }
                  }
                  if (conflict) continue
                }
                let mask = occupiedMasks[rIdx]!
                let valid = true
                const indices = new Array<number>(memberLen)
                for (let m = 0; m < memberLen; m++) {
                  const mid = memberIds[m]!
                  const already = pr.alreadyByOp.get(mid)
                  if (already !== undefined) {
                    if ((mask & (1 << already)) !== 0) { valid = false; break }
                    mask |= (1 << already)
                    indices[m] = already
                  } else {
                    if (stationed.has(mid)) { valid = false; break }
                    let chosen = -1
                    const free = pr.freeSlots
                    for (let fi = 0; fi < free.length; fi++) {
                      const cand = free[fi]!
                      if ((mask & (1 << cand)) === 0) { chosen = cand; break }
                    }
                    if (chosen < 0) { valid = false; break }
                    mask |= (1 << chosen)
                    indices[m] = chosen
                  }
                }
                if (!valid) continue

                const prevMask = occupiedMasks[rIdx]!
                occupiedMasks[rIdx] = mask
                usedRoomIndices[groupIndex] = rIdx
                const start = placed.length
                const roomId = pr.room.roomId
                for (let m = 0; m < memberLen; m++) {
                  const slotIndex = indices[m]!
                  const opId = memberIds[m]!
                  if (hasPresence) occupiedPositions!.add(pr.posKeys[slotIndex]!)
                  placed.push({ roomId, slotIndex, operatorId: opId, role: 'main' })
                  placedKeyParts.push(`${roomId}.${slotIndex}=${opId}`)
                }
                search(groupIndex + 1)
                if (hasPresence) {
                  for (let m = 0; m < memberLen; m++) occupiedPositions!.delete(pr.posKeys[indices[m]!]!)
                }
                placed.length = start
                placedKeyParts.length = start
                occupiedMasks[rIdx] = prevMask
              }
            }
            search(0)
          }
        }
      }
    }
  }
  return values
}
