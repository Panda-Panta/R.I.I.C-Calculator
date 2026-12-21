import type { OperatorInventory } from '../domain/operatorInventory'
import type { MowerFacility, MowerFacilityType, RosterWorkspace } from '../domain/roster'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { ATOMIC_UNITS, type AtomicUnit } from './riicAtomicUnits'
import { firstPhysicalBackupOperatorId, getInventoryLookup, type RosterRole } from './combinationModel'
import { combinationAssignmentGroups } from './combinationEnumeration'

export interface FormedCombination { signature: string; definitionId: string; coreOperatorIds: string[]; role: RosterRole }

interface PreparedGroupMember {
  charId: string
  minLevel: number
  product?: 'gold' | 'exp'
}

interface PreparedGroup {
  distinct: boolean
  roomType: MowerFacilityType | undefined
  impossible: boolean
  members: PreparedGroupMember[]
}

interface PreparedCoreVariant {
  requiredNames: string[]
  coreIds: string[]
  signature: string
  groups: PreparedGroup[]
}

interface PreparedExternalRequirement {
  count: number
  poolIds: string[]
}

const UNDEFINED_PRODUCTS: readonly (undefined)[] = [undefined]
const preparedVariantsCache = new Map<string, PreparedCoreVariant[]>()
const preparedExternalRequirements: readonly (PreparedExternalRequirement[] | undefined)[] = ATOMIC_UNITS.map(atom =>
  atom.externalRequirements?.map(req => ({ count: req.count, poolIds: req.pool.map(id) })),
)

function getPreparedVariants(atom: AtomicUnit, powerCount: number, product?: 'gold' | 'exp'): PreparedCoreVariant[] {
  const cacheKey = `${atom.id}:${powerCount}:${product ?? ''}`
  const cached = preparedVariantsCache.get(cacheKey)
  if (cached !== undefined) return cached

  const adapted = atom.adaptToPowerCount?.(powerCount, product)
  const rawVariants = atom.coreVariants ?? [{ members: adapted?.coreMembers ?? atom.coreMembers }]
  const prepared: PreparedCoreVariant[] = []
  for (let i = 0; i < rawVariants.length; i++) {
    const v = rawVariants[i]!
    if (v.requiredPowerCount !== undefined && v.requiredPowerCount !== powerCount) continue
    const core = v.members.map(m =>
      atom.id !== 'abyssal_hunters' && m.roomType === 'manufacture' && !m.product && product ? { ...m, product } : m,
    )
    const groups = combinationAssignmentGroups(atom, core, [])
    const preparedGroups: PreparedGroup[] = new Array(groups.length)
    for (let g = 0; g < groups.length; g++) {
      const grp = groups[g]!
      const members: PreparedGroupMember[] = new Array(grp.members.length)
      let uniformType: MowerFacilityType | undefined
      let mixedTypes = false
      for (let m = 0; m < grp.members.length; m++) {
        const mem = grp.members[m]!
        const rt: MowerFacilityType = mem.roomType === 'office' ? 'contact' : mem.roomType
        if (m === 0) uniformType = rt
        else if (rt !== uniformType) mixedTypes = true
        members[m] = {
          charId: id(mem.name),
          minLevel: mem.minLevel ?? 1,
          product: mem.product,
        }
      }
      preparedGroups[g] = {
        distinct: Boolean(grp.distinct),
        roomType: mixedTypes ? undefined : uniformType,
        impossible: mixedTypes,
        members,
      }
    }
    const requiredNames = v.members.map(m => m.name)
    const coreIds = core.map(m => id(m.name))
    const signature = `${atom.id}:${product ?? ''}:${[...coreIds].sort().join('+')}`
    prepared.push({ requiredNames, coreIds, signature, groups: preparedGroups })
  }
  preparedVariantsCache.set(cacheKey, prepared)
  return prepared
}

interface WorkspaceScan {
  rooms: MowerFacility[]
  allRoomIndices: number[]
  roomsByType: Map<MowerFacilityType, number[]>
  powerCount: number
  manuProducts: ('gold' | 'exp')[]
  mainActorsByRoom: string[][]
  backupActorsByRoom: string[][]
  mainPresent: Set<string>
  backupPresent: Set<string>
}

function scanWorkspace(workspace: RosterWorkspace): WorkspaceScan {
  const facilities = Object.values(workspace.mainPlan.facilities)
  const rooms: MowerFacility[] = []
  const allRoomIndices: number[] = []
  const roomsByType = new Map<MowerFacilityType, number[]>()
  const manuProducts: ('gold' | 'exp')[] = []
  let hasGold = false
  let hasExp = false
  let powerCount = 0

  const workaholicList = workspace.mainPlan.conf.workaholic
  let permanent: Set<string> | undefined
  if (workaholicList.length > 0) {
    permanent = new Set<string>()
    for (let i = 0; i < workaholicList.length; i++) permanent.add(id(workaholicList[i]!))
  }

  const mainActorsByRoom: string[][] = []
  const backupActorsByRoom: string[][] = []
  const mainPresent = new Set<string>()
  const backupPresent = new Set<string>()

  for (let i = 0; i < facilities.length; i++) {
    const room = facilities[i]!
    if (room.level <= 0) continue
    const rIdx = rooms.length
    rooms.push(room)
    allRoomIndices.push(rIdx)
    let bucket = roomsByType.get(room.type)
    if (!bucket) {
      bucket = []
      roomsByType.set(room.type, bucket)
    }
    bucket.push(rIdx)
    if (room.type === 'power') {
      powerCount++
    } else if (room.type === 'manufacture') {
      if (room.product === 'gold' && !hasGold) { hasGold = true; manuProducts.push('gold') }
      else if (room.product === 'exp' && !hasExp) { hasExp = true; manuProducts.push('exp') }
    }

    const mainActors: string[] = []
    const backupActors: string[] = []
    const isDorm = room.type === 'dormitory'
    const slots = room.slots
    for (let s = 0; s < slots.length; s++) {
      const slot = slots[s]!
      const main = slot.occupant.kind === 'operator' ? id(slot.occupant.operatorId) : undefined
      if (main) {
        mainActors.push(main)
        mainPresent.add(main)
      }
      const backup = isDorm || (main && permanent !== undefined && permanent.has(main))
        ? main
        : firstPhysicalBackupOperatorId(room, slot)
      if (backup) {
        backupActors.push(backup)
        backupPresent.add(backup)
      }
    }
    mainActorsByRoom.push(mainActors)
    backupActorsByRoom.push(backupActors)
  }

  return {
    rooms,
    allRoomIndices,
    roomsByType,
    powerCount,
    manuProducts,
    mainActorsByRoom,
    backupActorsByRoom,
    mainPresent,
    backupPresent,
  }
}

function externalRequirementsSatisfied(
  reqs: readonly PreparedExternalRequirement[] | undefined,
  present: ReadonlySet<string>,
): boolean {
  if (!reqs) return true
  for (let i = 0; i < reqs.length; i++) {
    const req = reqs[i]!
    let count = 0
    for (let p = 0; p < req.poolIds.length; p++) {
      if (present.has(req.poolIds[p]!)) count++
    }
    if (count < req.count) return false
  }
  return true
}

function matchesGroups(
  groups: readonly PreparedGroup[],
  scan: WorkspaceScan,
  actorsByRoom: readonly (readonly string[])[],
): boolean {
  const { rooms, allRoomIndices, roomsByType } = scan
  const usedRooms: number[] = []
  const search = (index: number): boolean => {
    if (index === groups.length) return true
    const group = groups[index]!
    if (group.impossible) return false
    const candidates = group.roomType !== undefined ? roomsByType.get(group.roomType) : allRoomIndices
    if (!candidates || candidates.length === 0) return false
    const members = group.members
    for (let c = 0; c < candidates.length; c++) {
      const rIdx = candidates[c]!
      if (group.distinct && usedRooms.includes(rIdx)) continue
      const room = rooms[rIdx]!
      const occupants = actorsByRoom[rIdx]!
      if (occupants.length === 0 && members.length > 0) continue
      let allMatch = true
      for (let m = 0; m < members.length; m++) {
        const member = members[m]!
        if (
          room.level < member.minLevel ||
          (member.product !== undefined && room.product !== member.product) ||
          !occupants.includes(member.charId)
        ) {
          allMatch = false
          break
        }
      }
      if (!allMatch) continue
      usedRooms.push(rIdx)
      if (search(index + 1)) return true
      usedRooms.pop()
    }
    return false
  }
  return search(0)
}

function allPresent(coreIds: readonly string[], present: ReadonlySet<string>): boolean {
  for (let i = 0; i < coreIds.length; i++) {
    if (!present.has(coreIds[i]!)) return false
  }
  return true
}

function allNamesOwned(requiredNames: readonly string[], ownedNames: ReadonlySet<string>): boolean {
  for (let i = 0; i < requiredNames.length; i++) {
    if (!ownedNames.has(requiredNames[i]!)) return false
  }
  return true
}

/** Inspect actual actors and facility/product constraints; labels do not prove membership. */
export function formedCombinations(workspace: RosterWorkspace, inventory: OperatorInventory): FormedCombination[] {
  if (!inventory.valid) return []
  const { names: ownedNames } = getInventoryLookup(inventory)
  const scan = scanWorkspace(workspace)
  const result: FormedCombination[] = []

  for (let atomIdx = 0; atomIdx < ATOMIC_UNITS.length; atomIdx++) {
    const atom = ATOMIC_UNITS[atomIdx]!
    const products = atom.preferredFacilityType === 'manufacture' ? scan.manuProducts : UNDEFINED_PRODUCTS
    const extReqs = preparedExternalRequirements[atomIdx]
    for (let pIdx = 0; pIdx < products.length; pIdx++) {
      const product = products[pIdx]
      if (atom.preferredProduct && atom.preferredProduct !== 'any' && atom.preferredProduct !== product) continue
      const variants = getPreparedVariants(atom, scan.powerCount, product)
      for (let vIdx = 0; vIdx < variants.length; vIdx++) {
        const pv = variants[vIdx]!
        const mainPossible = allPresent(pv.coreIds, scan.mainPresent)
        const backupPossible = allPresent(pv.coreIds, scan.backupPresent)
        if (!mainPossible && !backupPossible) continue
        if (!allNamesOwned(pv.requiredNames, ownedNames)) continue

        if (mainPossible && externalRequirementsSatisfied(extReqs, scan.mainPresent) && matchesGroups(pv.groups, scan, scan.mainActorsByRoom)) {
          result.push({ definitionId: atom.id, role: 'main', coreOperatorIds: [...pv.coreIds], signature: pv.signature })
        }
        if (backupPossible && externalRequirementsSatisfied(extReqs, scan.backupPresent) && matchesGroups(pv.groups, scan, scan.backupActorsByRoom)) {
          result.push({ definitionId: atom.id, role: 'backup', coreOperatorIds: [...pv.coreIds], signature: pv.signature })
        }
      }
    }
  }
  return result
}

export function formedCombinationCoreIds(workspace: RosterWorkspace, inventory: OperatorInventory): Set<string> {
  const combos = formedCombinations(workspace, inventory)
  const ids = new Set<string>()
  for (let i = 0; i < combos.length; i++) {
    const coreIds = combos[i]!.coreOperatorIds
    for (let j = 0; j < coreIds.length; j++) ids.add(coreIds[j]!)
  }
  return ids
}

export function formedCombinationSignatures(workspace: RosterWorkspace, inventory: OperatorInventory): Set<string> {
  const combos = formedCombinations(workspace, inventory)
  const signatures = new Set<string>()
  for (let i = 0; i < combos.length; i++) signatures.add(combos[i]!.signature)
  return signatures
}

/** Check whether every signature in `beforeSignatures` remains formed in `after`. */
export function preservesFormedCombinationsFrom(
  beforeSignatures: ReadonlySet<string>,
  after: RosterWorkspace,
  inventory: OperatorInventory,
): boolean {
  if (beforeSignatures.size === 0) return true
  if (!inventory.valid) return false
  const { names: ownedNames } = getInventoryLookup(inventory)
  const scan = scanWorkspace(after)
  const matched = new Set<string>()

  for (let atomIdx = 0; atomIdx < ATOMIC_UNITS.length; atomIdx++) {
    const atom = ATOMIC_UNITS[atomIdx]!
    const products = atom.preferredFacilityType === 'manufacture' ? scan.manuProducts : UNDEFINED_PRODUCTS
    const extReqs = preparedExternalRequirements[atomIdx]
    for (let pIdx = 0; pIdx < products.length; pIdx++) {
      const product = products[pIdx]
      if (atom.preferredProduct && atom.preferredProduct !== 'any' && atom.preferredProduct !== product) continue
      const variants = getPreparedVariants(atom, scan.powerCount, product)
      for (let vIdx = 0; vIdx < variants.length; vIdx++) {
        const pv = variants[vIdx]!
        if (!beforeSignatures.has(pv.signature) || matched.has(pv.signature)) continue
        const mainPossible = allPresent(pv.coreIds, scan.mainPresent)
        const backupPossible = allPresent(pv.coreIds, scan.backupPresent)
        if (!mainPossible && !backupPossible) continue
        if (!allNamesOwned(pv.requiredNames, ownedNames)) continue

        if (
          (mainPossible && externalRequirementsSatisfied(extReqs, scan.mainPresent) && matchesGroups(pv.groups, scan, scan.mainActorsByRoom)) ||
          (backupPossible && externalRequirementsSatisfied(extReqs, scan.backupPresent) && matchesGroups(pv.groups, scan, scan.backupActorsByRoom))
        ) {
          matched.add(pv.signature)
          if (matched.size === beforeSignatures.size) return true
        }
      }
    }
  }
  return matched.size === beforeSignatures.size
}

/** Whole units may change main/relief roles. Individual changes must retain every formed core. */
export function preservesFormedCombinations(before: RosterWorkspace, after: RosterWorkspace, inventory: OperatorInventory): boolean {
  const beforeSignatures = formedCombinationSignatures(before, inventory)
  return preservesFormedCombinationsFrom(beforeSignatures, after, inventory)
}
