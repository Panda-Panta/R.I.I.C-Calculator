import type { OperatorInventory, OwnedOperator } from '../domain/operatorInventory'
import type { MowerCompatibilityEnvelope, MowerFacility, MowerMainConf, MowerRoomId, MowerSlot, RosterWorkspace } from '../domain/roster'
import { resolveOperatorCharId as resolveId } from '../domain/operatorIdentifiers'
import type { AtomicMember, AtomicUnit, AtomicUnitConfPolicy } from './riicAtomicUnits'
import { isOrdinaryReplacementCandidate, isPassiveAuxiliarySlot } from '../scheduler/scheduleAdapter'
import { facilityCapacity } from '../domain/facilities'
export { facilityCapacity } from '../domain/facilities'

export type RosterRole = 'main' | 'backup'
export interface CombinationPlacement { roomId: MowerRoomId; slotIndex: number; operatorId: string; role: RosterRole }
export interface CombinationVariant {
  id: string
  definitionId: string
  name: string
  coreOperatorIds: string[]
  optionalOperatorIds: string[]
  placements: CombinationPlacement[]
  policy: AtomicUnitConfPolicy
}
export interface CombinationValue {
  variant: CombinationVariant
  status: 'evaluated' | 'unquantified' | 'infeasible'
  perCapita: number | null
  totalGain: number | null
  productionCount: number
  supportCount: number
  diagnostics: string[]
}
export interface CombinationPool { values: CombinationValue[]; diagnostics: string[]; enumeratedCount: number }
export interface CombinationAudit { valid: boolean; violations: string[]; diagnostics: string[] }

function cloneUnknownValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const len = value.length
    if (len === 0) return [] as unknown as T
    let allPrimitives = true
    for (let i = 0; i < len; i++) {
      const item = value[i]
      if (item !== null && typeof item === 'object') { allPrimitives = false; break }
    }
    return (allPrimitives ? [...value] : structuredClone(value)) as unknown as T
  }
  for (const _ in value) return structuredClone(value)
  return {} as T
}

/** Fast alias-free clone of a RosterWorkspace without V8 structuredClone overhead on standard shapes. */
export function cloneWorkspace(ws: RosterWorkspace): RosterWorkspace {
  const srcFacilities = ws.mainPlan.facilities
  const facilities = {} as Record<MowerRoomId, MowerFacility>
  for (const roomKey in srcFacilities) {
    const fac = srcFacilities[roomKey as MowerRoomId]
    const srcSlots = fac.slots
    const slots: MowerSlot[] = new Array(srcSlots.length)
    for (let i = 0; i < srcSlots.length; i++) {
      const s = srcSlots[i]!
      const occ = s.occupant
      const clonedSlot: MowerSlot = {
        ...s,
        occupant: occ.kind === 'operator' ? { kind: 'operator', operatorId: occ.operatorId } : { kind: occ.kind },
        replacements: s.replacements.length > 0 ? [...s.replacements] : [],
      }
      if (s.groupBindings !== undefined) {
        clonedSlot.groupBindings = s.groupBindings.map(b => ({
          ...b,
          replacements: [...b.replacements],
          ...(b.metadata !== undefined ? { metadata: cloneUnknownValue(b.metadata) } : {}),
        }))
      }
      if (s.metadata !== undefined) clonedSlot.metadata = cloneUnknownValue(s.metadata)
      slots[i] = clonedSlot
    }
    facilities[roomKey as MowerRoomId] = { ...fac, slots }
  }

  const srcConf = ws.mainPlan.conf
  const conf = {} as MowerMainConf
  for (const k in srcConf) {
    conf[k] = cloneUnknownValue(srcConf[k])
  }

  const srcCompat = ws.compatibility
  const compatibility = {} as Record<string, unknown>
  for (const k in srcCompat) {
    compatibility[k] = cloneUnknownValue((srcCompat as unknown as Record<string, unknown>)[k])
  }

  return {
    ...ws,
    ...(ws.productionWeights !== undefined ? { productionWeights: { ...ws.productionWeights } } : {}),
    mainPlan: {
      ...ws.mainPlan,
      facilities,
      conf,
    },
    compatibility: compatibility as unknown as MowerCompatibilityEnvelope,
  }
}

/** Dormitory lists are refresh references; trade runners also are not physical relief. */
export function physicalBackupOperatorIds(room: Pick<MowerFacility, 'type'>, slot: Pick<MowerSlot, 'replacements'>): string[] {
  if (room.type === 'dormitory' || slot.replacements.length === 0) return []
  const result: string[] = []
  for (let i = 0; i < slot.replacements.length; i++) {
    const ref = slot.replacements[i]!
    if (isOrdinaryReplacementCandidate(ref, room.type)) result.push(resolveId(ref))
  }
  return result
}

/** First physical relief operator ID in a slot without allocating an intermediate array. */
export function firstPhysicalBackupOperatorId(room: Pick<MowerFacility, 'type'>, slot: Pick<MowerSlot, 'replacements'>): string | undefined {
  if (room.type === 'dormitory' || slot.replacements.length === 0) return undefined
  for (let i = 0; i < slot.replacements.length; i++) {
    const ref = slot.replacements[i]!
    if (isOrdinaryReplacementCandidate(ref, room.type)) return resolveId(ref)
  }
  return undefined
}

export interface InventoryLookup {
  opsRef: readonly OwnedOperator[]
  len: number
  first?: string
  mid?: string
  last?: string
  names: ReadonlySet<string>
  byName: ReadonlyMap<string, OwnedOperator>
}

const inventoryLookupCache = new WeakMap<OperatorInventory, InventoryLookup>()
const NON_CORE_SKILL_CLASS_RE = /^(.+?)·[αβγ]$/

export function getInventoryLookup(inventory: OperatorInventory): InventoryLookup {
  const ops = inventory.operators
  const len = ops.length
  const first = len > 0 ? ops[0]!.name : undefined
  const mid = len > 2 ? ops[len >> 1]!.name : undefined
  const last = len > 0 ? ops[len - 1]!.name : undefined
  const cached = inventoryLookupCache.get(inventory)
  if (cached && cached.opsRef === ops && cached.len === len && cached.first === first && cached.mid === mid && cached.last === last) {
    return cached
  }
  const names = new Set<string>()
  const byName = new Map<string, OwnedOperator>()
  for (let i = 0; i < len; i++) {
    const op = ops[i]!
    names.add(op.name)
    byName.set(op.name, op)
  }
  const entry: InventoryLookup = { opsRef: ops, len, first, mid, last, names, byName }
  inventoryLookupCache.set(inventory, entry)
  return entry
}

/** Membership depends on ownership, never a maximum-stage snapshot or an optional headcount. */
export function availableCoreVariants(atom: AtomicUnit, inventory: OperatorInventory, powerCount: number, product?: 'gold' | 'exp') {
  if (!inventory.valid) return []
  const { names } = getInventoryLookup(inventory)
  const adapted = atom.adaptToPowerCount?.(powerCount, product)
  const thirdMemberWhitelist = adapted?.thirdMemberWhitelist ?? atom.thirdMemberWhitelist
  if (!atom.coreVariants) {
    const members = adapted?.coreMembers ?? atom.coreMembers
    for (let i = 0; i < members.length; i++) {
      if (!names.has(members[i]!.name)) return []
    }
    return [{
      coreMembers: [...members],
      thirdMemberWhitelist,
      confPolicy: { ...atom.confPolicy, ...adapted?.confPolicy },
    }]
  }
  const result: { coreMembers: AtomicMember[]; thirdMemberWhitelist: string[] | undefined; confPolicy: AtomicUnitConfPolicy }[] = []
  const variants = atom.coreVariants
  for (let i = 0; i < variants.length; i++) {
    const v = variants[i]!
    if (v.requiredPowerCount !== undefined && v.requiredPowerCount !== powerCount) continue
    let allOwned = true
    for (let j = 0; j < v.members.length; j++) {
      if (!names.has(v.members[j]!.name)) { allOwned = false; break }
    }
    if (!allOwned) continue
    result.push({
      coreMembers: [...v.members],
      thirdMemberWhitelist,
      confPolicy: { ...atom.confPolicy, ...adapted?.confPolicy },
    })
  }
  return result
}

export function availableOptionalMembers(atom: AtomicUnit, inventory: OperatorInventory, coreMembers: AtomicMember[], product?: 'gold' | 'exp'): AtomicMember[] {
  const core = new Set<string>()
  for (let i = 0; i < coreMembers.length; i++) core.add(coreMembers[i]!.name)
  const { byName: owned } = getInventoryLookup(inventory)
  const result: AtomicMember[] = []
  const resultNames = new Set<string>()
  const nonCore = atom.nonCoreMembers
  if (nonCore) {
    for (let i = 0; i < nonCore.length; i++) {
      const m = nonCore[i]!
      if (!core.has(m.name) && owned.has(m.name) && (!m.product || !product || m.product === product)) {
        result.push(m)
        resultNames.add(m.name)
      }
    }
  }
  const skillClasses = atom.nonCoreSkillClasses
  if (skillClasses && skillClasses.length > 0) {
    const singleClass = skillClasses.length === 1 ? skillClasses[0]! : undefined
    const classSet = singleClass === undefined ? new Set(skillClasses) : undefined
    const ops = inventory.operators
    for (let i = 0; i < ops.length; i++) {
      const operator = ops[i]!
      if (core.has(operator.name) || resultNames.has(operator.name)) continue
      const skills = operator.skills
      let matched = false
      for (let s = 0; s < skills.length; s++) {
        const skill = skills[s]!
        if (skill.roomType !== 'MANUFACTURE') continue
        const m = skill.name.match(NON_CORE_SKILL_CLASS_RE)
        if (m && (singleClass !== undefined ? m[1] === singleClass : classSet!.has(m[1]!))) {
          matched = true
          break
        }
      }
      if (matched) {
        result.push({ name: operator.name, roomType: 'manufacture', ...(product ? { product } : {}) })
        resultNames.add(operator.name)
      }
    }
  }
  return result
}

/** A relief snapshot replaces actual grouped positions; departing supporters cannot remain active. */
export function shiftSnapshot(workspace: RosterWorkspace, role: RosterRole, roomId?: MowerRoomId): RosterWorkspace {
  const result = cloneWorkspace(workspace)
  if (role === 'main') return result
  const groups = new Set<string>()
  if (roomId) {
    const slots = result.mainPlan.facilities[roomId].slots
    for (let i = 0; i < slots.length; i++) {
      const g = slots[i]!.groupId
      if (g) groups.add(g)
    }
  } else {
    for (const room of Object.values(result.mainPlan.facilities)) {
      for (let i = 0; i < room.slots.length; i++) {
        const g = room.slots[i]!.groupId
        if (g) groups.add(g)
      }
    }
  }
  const workaholicSet = new Set(result.mainPlan.conf.workaholic.map(resolveId))
  for (const room of Object.values(result.mainPlan.facilities)) {
    if (room.type === 'dormitory') continue
    const slots = room.slots
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i]!
      if (isPassiveAuxiliarySlot(room.roomId, slot.groupId)) continue
      if (roomId && room.roomId !== roomId && (!slot.groupId || !groups.has(slot.groupId))) continue
      if (slot.occupant.kind !== 'operator' && !slot.replacements.length) continue
      const occId = slot.occupant.kind === 'operator' ? resolveId(slot.occupant.operatorId) : resolveId('')
      if (workaholicSet.has(occId)) continue
      let backup: string | undefined
      for (let r = 0; r < slot.replacements.length; r++) {
        const cand = slot.replacements[r]!
        if (isOrdinaryReplacementCandidate(cand, room.type)) { backup = cand; break }
      }
      slot.occupant = backup ? { kind: 'operator', operatorId: resolveId(backup) } : { kind: 'empty' }
    }
  }
  return result
}

/** Transactional placement. A failed member leaves the original workspace untouched. */
export function applyCombinationVariant(base: RosterWorkspace, variant: CombinationVariant): RosterWorkspace | null {
  const placements = variant.placements
  const members = new Set<string>()
  const firstPlacementByPos = new Map<string, CombinationPlacement>()
  const usedMainPos = new Set<string>()
  const usedBackupPos = new Set<string>()
  const baseFacilities = base.mainPlan.facilities

  for (let i = 0; i < placements.length; i++) {
    const p = placements[i]!
    if (members.has(p.operatorId)) return null
    members.add(p.operatorId)
    const room = baseFacilities[p.roomId]
    if (!room || p.slotIndex >= facilityCapacity(room.type, room.level)) return null
    const posKey = `${p.roomId}:${p.slotIndex}`
    if (!firstPlacementByPos.has(posKey)) firstPlacementByPos.set(posKey, p)
    const slot = room.slots[p.slotIndex]
    if (p.role === 'main') {
      if (usedMainPos.has(posKey)) return null
      usedMainPos.add(posKey)
      if (slot && (slot.occupant.kind === 'current' || (slot.occupant.kind === 'operator' && resolveId(slot.occupant.operatorId) !== p.operatorId))) {
        return null
      }
    } else {
      if (usedBackupPos.has(posKey)) return null
      usedBackupPos.add(posKey)
      if (slot) {
        if (slot.occupant.kind === 'current') return null
        for (let r = 0; r < slot.replacements.length; r++) {
          if (resolveId(slot.replacements[r]!) !== p.operatorId) return null
        }
      }
    }
  }

  for (const roomKey in baseFacilities) {
    const room = baseFacilities[roomKey as MowerRoomId]
    const slots = room.slots
    const isDorm = room.type === 'dormitory'
    for (let index = 0; index < slots.length; index++) {
      const slot = slots[index]!
      let placement: CombinationPlacement | undefined
      let lookedUp = false
      if (slot.occupant.kind === 'operator') {
        const opId = resolveId(slot.occupant.operatorId)
        if (members.has(opId)) {
          placement = firstPlacementByPos.get(`${room.roomId}:${index}`)
          lookedUp = true
          if (!(placement?.role === 'main' && placement.operatorId === opId)) return null
        }
      }
      if (!isDorm && slot.replacements.length > 0) {
        for (let r = 0; r < slot.replacements.length; r++) {
          const ref = slot.replacements[r]!
          if (!isOrdinaryReplacementCandidate(ref, room.type)) continue
          const repId = resolveId(ref)
          if (members.has(repId)) {
            if (!lookedUp) {
              placement = firstPlacementByPos.get(`${room.roomId}:${index}`)
              lookedUp = true
            }
            if (!(placement?.role === 'backup' && placement.operatorId === repId)) return null
          }
        }
      }
    }
  }

  const result = cloneWorkspace(base)
  for (let i = 0; i < placements.length; i++) {
    const placement = placements[i]!
    const room = result.mainPlan.facilities[placement.roomId]
    while (room.slots.length <= placement.slotIndex) room.slots.push({ occupant: { kind: 'empty' }, groupId: null, replacements: [] })
    const slot = room.slots[placement.slotIndex]!
    if (placement.role === 'main') {
      if (slot.occupant.kind !== 'operator') slot.occupant = { kind: 'operator', operatorId: placement.operatorId }
    } else {
      if (!slot.replacements.length) slot.replacements = [placement.operatorId]
    }
  }
  return result
}
