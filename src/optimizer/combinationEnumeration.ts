import type { OperatorInventory } from '../domain/operatorInventory'
import type { inventoryOperatorRecords } from '../domain/operatorContext'
import type { MowerFacility, RosterWorkspace } from '../domain/roster'
import { resolveOperatorCharId as resolveId } from '../domain/operatorIdentifiers'
import { ATOMIC_UNITS, type AtomicMember, type AtomicUnit } from './riicAtomicUnits'
import { availableCoreVariants, availableOptionalMembers, facilityCapacity, physicalBackupOperatorIds, type CombinationPlacement, type CombinationVariant } from './combinationModel'
import { isProductionSingletonCandidate } from './productionSingletons'
import { isMowerRunOrderOperator } from '../domain/shiftRunPolicy'
import { createPresencePlacementPlanner, type PresencePlacementStats } from './presencePlacementPlanner'

function subsets<T>(items: readonly T[], maximum = items.length): T[][] {
  const result: T[][] = [[]]
  if (maximum <= 0 || items.length === 0) return result
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    const curLen = result.length
    for (let j = 0; j < curLen; j++) {
      const row = result[j]!
      if (row.length < maximum) {
        const copy = row.slice()
        copy.push(item)
        result.push(copy)
      }
    }
  }
  return result
}

interface AssignmentGroup { key: string; members: AtomicMember[]; distinct?: boolean }
export function combinationAssignmentGroups(atom: AtomicUnit, core: AtomicMember[], optional: AtomicMember[]): AssignmentGroup[] {
  const groups = new Map<string, AssignmentGroup>()
  const isAbyssal = atom.id === 'abyssal_hunters'
  let manuHunterIdx = 0
  const coreLen = core.length
  const totalLen = coreLen + optional.length
  for (let index = 0; index < totalLen; index++) {
    const member = index < coreLen ? core[index]! : optional[index - coreLen]!
    const hunters = isAbyssal && member.roomType === 'manufacture' && index < coreLen
    const separate = member.roomType === 'power'
    let key: string
    if (hunters) {
      let firstIdx = manuHunterIdx
      for (let k = 0; k < index; k++) {
        const prev = core[k]!
        if (prev.roomType === 'manufacture' && prev.name === member.name) {
          // Match core.filter(m => m.roomType === 'manufacture').findIndex(m => m.name === member.name)
          let c = 0
          for (let q = 0; q < k; q++) if (core[q]!.roomType === 'manufacture') c++
          firstIdx = c
          break
        }
      }
      key = `hunter:${firstIdx >> 1}`
      manuHunterIdx++
    } else if (separate) {
      key = `${member.roomType}:${member.name}`
    } else {
      key = member.roomType
    }
    let group = groups.get(key)
    if (group === undefined) {
      group = { key, members: [], distinct: hunters || separate }
      groups.set(key, group)
    }
    group.members.push(member)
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
  keyPrefixes: string[]
}

interface PreparedMember {
  member: AtomicMember
  id: string
  roomMask: number
  blockedByBackup: boolean
}

const supportKeyPartsCache = new WeakMap<readonly CombinationPlacement[], string[]>()

function getSupportKeyParts(support: readonly CombinationPlacement[]): string[] {
  let cached = supportKeyPartsCache.get(support)
  if (cached !== undefined) return cached
  const len = support.length
  cached = new Array<string>(len)
  for (let i = 0; i < len; i++) {
    const p = support[i]!
    cached[i] = `${p.roomId}.${p.slotIndex}=${p.operatorId}`
  }
  supportKeyPartsCache.set(support, cached)
  return cached
}

function sortStringsInPlace(arr: string[], len: number): void {
  if (len <= 1) return
  if (len === 2) {
    if (arr[0]! > arr[1]!) { const t = arr[0]!; arr[0] = arr[1]!; arr[1] = t }
    return
  }
  for (let i = 1; i < len; i++) {
    const v = arr[i]!
    let j = i - 1
    while (j >= 0 && arr[j]! > v) {
      arr[j + 1] = arr[j]!
      j--
    }
    arr[j + 1] = v
  }
}

function joinSortedKeyParts(arr: string[], len: number): string {
  if (len === 0) return ''
  if (len === 1) return arr[0]!
  if (len === 2) return `${arr[0]!}|${arr[1]!}`
  if (len === 3) return `${arr[0]!}|${arr[1]!}|${arr[2]!}`
  if (len === 4) return `${arr[0]!}|${arr[1]!}|${arr[2]!}|${arr[3]!}`
  let out = arr[0]!
  for (let i = 1; i < len; i++) out += '|' + arr[i]!
  return out
}

/** Enumerate logical optional subsets and legal footprints before globally reserving anyone. */
export function enumerateCombinationVariants(base: RosterWorkspace, inventory: OperatorInventory, lockedPositions?: ReadonlySet<string>, presenceStats?: PresencePlacementStats,
  records?: ReturnType<typeof inventoryOperatorRecords>): CombinationVariant[] {
  if (!inventory.valid) return []
  const rooms = Object.values(base.mainPlan.facilities)
  const roomCount = rooms.length
  const presencePlans = createPresencePlacementPlanner(base, inventory, lockedPositions, presenceStats, records)

  let powerCount = 0
  const manuProducts: Array<'gold' | 'exp'> = []
  let hasGoldManu = false
  let hasExpManu = false
  const maxCapByType = new Map<string, number>()
  const firstBuiltRoomByType = new Map<string, MowerFacility>()

  const ops = inventory.operators
  const owned = new Set<string>()
  for (let i = 0; i < ops.length; i++) owned.add(ops[i]!.name)

  const stationed = new Set<string>()
  const reservedBackups = new Set<string>()
  const precomputedRooms: PrecomputedRoom[] = new Array(roomCount)
  for (let r = 0; r < roomCount; r++) {
    const room = rooms[r]!
    const cap = facilityCapacity(room.type, room.level)
    if (room.level > 0) {
      if (room.type === 'power') powerCount++
      if (room.type === 'manufacture') {
        if (room.product === 'gold' && !hasGoldManu) { hasGoldManu = true; manuProducts.push('gold') }
        else if (room.product === 'exp' && !hasExpManu) { hasExpManu = true; manuProducts.push('exp') }
      }
      const prevCap = maxCapByType.get(room.type) ?? 0
      if (cap > prevCap) maxCapByType.set(room.type, cap)
      if (!firstBuiltRoomByType.has(room.type)) firstBuiltRoomByType.set(room.type, room)
    }
    const alreadyByOp = new Map<string, number>()
    const freeSlots: number[] = []
    const keyLen = Math.max(cap, room.slots.length)
    const posKeys = new Array<string>(keyLen)
    const keyPrefixes = new Array<string>(keyLen)
    for (let i = 0; i < keyLen; i++) {
      posKeys[i] = `${room.roomId}:${i}`
      keyPrefixes[i] = `${room.roomId}.${i}=`
    }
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
    precomputedRooms[r] = { room, roomIdx: r, alreadyByOp, freeSlots, posKeys, keyPrefixes }
  }

  const prepareMember = (member: AtomicMember): PreparedMember => {
    const id = resolveId(member.name)
    let roomMask = 0
    for (let r = 0; r < roomCount; r++) {
      if (matches(member, precomputedRooms[r]!.room)) roomMask |= 1 << r
    }
    return { member, id, roomMask, blockedByBackup: reservedBackups.has(id) }
  }

  const values: CombinationVariant[] = []
  const seen = new Set<string>()
  const occupiedMasks = new Int32Array(roomCount)
  const usedRoomIndices = new Int32Array(16)
  const searchIndices = new Int32Array(64)
  const placedRoomIds: MowerFacility['roomId'][] = []
  const placedSlotIdxs: number[] = []
  const placedOpIds: string[] = []
  const placedKeyParts: string[] = []
  const placedObjs: CombinationPlacement[] = []
  const sortPartsScratch: string[] = []
  const fillerCacheByType = new Map<string, AtomicMember[]>()

  const noProductList: Array<'gold' | 'exp' | undefined> = [undefined]
  const occupiedPositions = new Set<string>()

  for (let ai = 0; ai < ATOMIC_UNITS.length; ai++) {
    const atom = ATOMIC_UNITS[ai]!
    const isAbyssal = atom.id === 'abyssal_hunters'
    const products: Array<'gold' | 'exp' | undefined> = atom.preferredFacilityType === 'manufacture'
      ? manuProducts
      : noProductList
    const targetCapacity = maxCapByType.get(atom.preferredFacilityType) ?? 0
    const atomIdPrefix = `${atom.id}:`

    for (let pi = 0; pi < products.length; pi++) {
      const product = products[pi]
      if (atom.preferredProduct && atom.preferredProduct !== 'any' && atom.preferredProduct !== product) continue
      const coreVariants = availableCoreVariants(atom, inventory, powerCount, product)
      for (let cv = 0; cv < coreVariants.length; cv++) {
        const available = coreVariants[cv]!
        const coreLen = available.coreMembers.length
        const core: AtomicMember[] = new Array(coreLen)
        const coreIds: string[] = new Array(coreLen)
        const coreNameSet = new Set<string>()
        const preparedCore: PreparedMember[] = new Array(coreLen)
        let coreBlockedByBackup = false
        let localCount = 0
        for (let i = 0; i < coreLen; i++) {
          const rawM = available.coreMembers[i]!
          const m = !isAbyssal && rawM.roomType === 'manufacture' && !rawM.product && product ? { ...rawM, product } : rawM
          core[i] = m
          coreNameSet.add(m.name)
          const pm = prepareMember(m)
          preparedCore[i] = pm
          coreIds[i] = pm.id
          if (pm.blockedByBackup) coreBlockedByBackup = true
          if (m.roomType === atom.preferredFacilityType) localCount++
        }
        if (coreBlockedByBackup) continue

        const optional = availableOptionalMembers(atom, inventory, core, product)
        const optionalNameSet = new Set<string>()
        for (let i = 0; i < optional.length; i++) optionalNameSet.add(optional[i]!.name)
        if (available.thirdMemberWhitelist) {
          for (let i = 0; i < available.thirdMemberWhitelist.length; i++) {
            const name = available.thirdMemberWhitelist[i]!
            if (owned.has(name) && !coreNameSet.has(name) && !optionalNameSet.has(name)) {
              optional.push({ name, roomType: 'manufacture', ...(product ? { product } : {}) })
              optionalNameSet.add(name)
            }
          }
        }
        if (atom.allowProductionFillers) {
          const target = firstBuiltRoomByType.get(atom.preferredFacilityType)
          if (target) {
            let fillers = fillerCacheByType.get(atom.preferredFacilityType)
            if (fillers === undefined) {
              fillers = []
              for (let i = 0; i < ops.length; i++) {
                const operator = ops[i]!
                if (operator.name === '空' || isMowerRunOrderOperator(operator.charId)) continue
                if (isProductionSingletonCandidate(base, target.roomId, operator.skills)) {
                  fillers.push({ name: operator.name, roomType: atom.preferredFacilityType })
                }
              }
              fillerCacheByType.set(atom.preferredFacilityType, fillers)
            }
            for (let i = 0; i < fillers.length; i++) {
              const f = fillers[i]!
              if (!coreNameSet.has(f.name) && !optionalNameSet.has(f.name)) {
                optional.push(f)
                optionalNameSet.add(f.name)
              }
            }
          }
        }

        const preparedLocal: PreparedMember[] = []
        const preparedSupport: PreparedMember[] = []
        for (let i = 0; i < optional.length; i++) {
          const m = optional[i]!
          const pm = prepareMember(m)
          if (m.roomType === atom.preferredFacilityType) preparedLocal.push(pm)
          else preparedSupport.push(pm)
        }

        const localMaximum = isAbyssal ? 0 : Math.max(0, targetCapacity - localCount)
        const confPolicy = available.confPolicy ?? {}
        const localSubsets = subsets(preparedLocal, localMaximum)
        const supportSubsets = subsets(preparedSupport)
        const hasPresenceBoosts = Boolean(atom.presenceBoosts && atom.presenceBoosts.length > 0)

        for (let li = 0; li < localSubsets.length; li++) {
          const localMembers = localSubsets[li]!
          for (let si = 0; si < supportSubsets.length; si++) {
            const supporters = supportSubsets[si]!
            const enhLen = localMembers.length + supporters.length
            let blockedByBackup = false
            for (let i = 0; i < localMembers.length; i++) {
              if (localMembers[i]!.blockedByBackup) { blockedByBackup = true; break }
            }
            if (blockedByBackup) continue
            for (let i = 0; i < supporters.length; i++) {
              if (supporters[i]!.blockedByBackup) { blockedByBackup = true; break }
            }
            if (blockedByBackup) continue

            const enhancedIds: string[] = new Array(enhLen)
            for (let i = 0; i < localMembers.length; i++) enhancedIds[i] = localMembers[i]!.id
            for (let i = 0; i < supporters.length; i++) enhancedIds[localMembers.length + i] = supporters[i]!.id

            // Build prepared assignment groups directly using precomputed member room masks.
            const groupMap = new Map<string, { distinct: boolean; memberIds: string[]; roomMask: number }>()
            let manuHunterIdx = 0
            const totalMembers = coreLen + enhLen
            for (let index = 0; index < totalMembers; index++) {
              const pm = index < coreLen
                ? preparedCore[index]!
                : (index - coreLen < localMembers.length
                    ? localMembers[index - coreLen]!
                    : supporters[index - coreLen - localMembers.length]!)
              const member = pm.member
              const hunters = isAbyssal && member.roomType === 'manufacture' && index < coreLen
              const separate = member.roomType === 'power'
              let gKey: string
              if (hunters) {
                let firstIdx = manuHunterIdx
                for (let k = 0; k < index; k++) {
                  const prev = core[k]!
                  if (prev.roomType === 'manufacture' && prev.name === member.name) {
                    let c = 0
                    for (let q = 0; q < k; q++) if (core[q]!.roomType === 'manufacture') c++
                    firstIdx = c
                    break
                  }
                }
                gKey = `hunter:${firstIdx >> 1}`
                manuHunterIdx++
              } else if (separate) {
                gKey = `${member.roomType}:${member.name}`
              } else {
                gKey = member.roomType
              }
              let group = groupMap.get(gKey)
              if (group === undefined) {
                group = { distinct: hunters || separate, memberIds: [pm.id], roomMask: pm.roomMask }
                groupMap.set(gKey, group)
              } else {
                group.memberIds.push(pm.id)
                group.roomMask &= pm.roomMask
              }
            }

            let hasEmptyGroup = false
            const preparedGroups: { distinct: boolean; memberIds: string[]; candidateRooms: PrecomputedRoom[] }[] = []
            for (const g of groupMap.values()) {
              let mask = g.roomMask
              if (mask === 0) { hasEmptyGroup = true; break }
              const candidateRooms: PrecomputedRoom[] = []
              for (let r = 0; r < roomCount; r++) {
                if ((mask & (1 << r)) !== 0) candidateRooms.push(precomputedRooms[r]!)
              }
              preparedGroups.push({ distinct: g.distinct, memberIds: g.memberIds, candidateRooms })
            }
            if (hasEmptyGroup) continue

            let presenceSets: string[][] = [[]]
            if (hasPresenceBoosts) {
              const boosts = atom.presenceBoosts!
              for (let bi = 0; bi < boosts.length; bi++) {
                const boost = boosts[bi]!
                if (boost.whenMember) {
                  let hasWhen = coreNameSet.has(boost.whenMember)
                  if (!hasWhen) {
                    for (let i = 0; i < localMembers.length; i++) if (localMembers[i]!.member.name === boost.whenMember) { hasWhen = true; break }
                  }
                  if (!hasWhen) {
                    for (let i = 0; i < supporters.length; i++) if (supporters[i]!.member.name === boost.whenMember) { hasWhen = true; break }
                  }
                  if (!hasWhen) continue
                }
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
              const hasPresence = presence.length > 0
              const presenceIds = hasPresence ? presence.map(resolveId) : []
              const optionalOperatorIds = hasPresence ? [...enhancedIds, ...presenceIds] : enhancedIds
              placedRoomIds.length = 0
              placedSlotIdxs.length = 0
              placedOpIds.length = 0
              placedKeyParts.length = 0
              placedObjs.length = 0
              if (hasPresence) occupiedPositions.clear()

              const emitVariant = (support?: readonly CombinationPlacement[]) => {
                const pLen = placedKeyParts.length
                const sLen = support !== undefined ? support.length : 0
                const totalLen = pLen + sLen
                for (let i = 0; i < pLen; i++) sortPartsScratch[i] = placedKeyParts[i]!
                if (sLen > 0) {
                  const sParts = getSupportKeyParts(support!)
                  for (let i = 0; i < sLen; i++) sortPartsScratch[pLen + i] = sParts[i]!
                }
                sortStringsInPlace(sortPartsScratch, totalLen)
                const id = atomIdPrefix + joinSortedKeyParts(sortPartsScratch, totalLen)
                if (!seen.has(id)) {
                  seen.add(id)
                  let placements: CombinationPlacement[]
                  if (hasPresence) {
                    if (sLen > 0) {
                      placements = new Array<CombinationPlacement>(totalLen)
                      for (let i = 0; i < pLen; i++) placements[i] = placedObjs[i]!
                      for (let i = 0; i < sLen; i++) placements[pLen + i] = support![i]!
                    } else {
                      placements = placedObjs.slice()
                    }
                  } else {
                    placements = new Array<CombinationPlacement>(pLen)
                    for (let i = 0; i < pLen; i++) {
                      placements[i] = {
                        roomId: placedRoomIds[i]!,
                        slotIndex: placedSlotIdxs[i]!,
                        operatorId: placedOpIds[i]!,
                        role: 'main',
                      }
                    }
                  }
                  values.push({
                    id,
                    definitionId: atom.id,
                    name: atom.name,
                    coreOperatorIds: coreIds,
                    optionalOperatorIds,
                    placements,
                    policy: confPolicy,
                  })
                }
              }

              const gCount = preparedGroups.length
              const search = (groupIndex: number) => {
                if (groupIndex === gCount) {
                  if (!hasPresence) {
                    emitVariant()
                    return
                  }
                  const plans = presencePlans(presenceIds, occupiedPositions, placedObjs)
                  for (let k = 0; k < plans.length; k++) emitVariant(plans[k]!)
                  return
                }
                const group = preparedGroups[groupIndex]!
                const candidateRooms = group.candidateRooms
                const memberIds = group.memberIds
                const memberLen = memberIds.length
                const idxOffset = groupIndex << 3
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
                  for (let m = 0; m < memberLen; m++) {
                    const mid = memberIds[m]!
                    const already = pr.alreadyByOp.get(mid)
                    if (already !== undefined) {
                      if ((mask & (1 << already)) !== 0) { valid = false; break }
                      mask |= (1 << already)
                      searchIndices[idxOffset + m] = already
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
                      searchIndices[idxOffset + m] = chosen
                    }
                  }
                  if (!valid) continue

                  const prevMask = occupiedMasks[rIdx]!
                  occupiedMasks[rIdx] = mask
                  usedRoomIndices[groupIndex] = rIdx
                  const start = placedKeyParts.length
                  const roomId = pr.room.roomId
                  const keyPrefixes = pr.keyPrefixes
                  for (let m = 0; m < memberLen; m++) {
                    const slotIndex = searchIndices[idxOffset + m]!
                    const opId = memberIds[m]!
                    placedKeyParts.push(keyPrefixes[slotIndex]! + opId)
                    if (hasPresence) {
                      occupiedPositions.add(pr.posKeys[slotIndex]!)
                      placedObjs.push({ roomId, slotIndex, operatorId: opId, role: 'main' })
                    } else {
                      placedRoomIds.push(roomId)
                      placedSlotIdxs.push(slotIndex)
                      placedOpIds.push(opId)
                    }
                  }
                  search(groupIndex + 1)
                  if (hasPresence) {
                    for (let m = 0; m < memberLen; m++) occupiedPositions.delete(pr.posKeys[searchIndices[idxOffset + m]!]!)
                    placedObjs.length = start
                  } else {
                    placedRoomIds.length = start
                    placedSlotIdxs.length = start
                    placedOpIds.length = start
                  }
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
  }
  return values
}
