import {mowerRestingBindingGroups,mowerSharedReplacements} from './mowerSharedGroups'
import { effectiveMowerDormOrder } from '../domain/mowerDormOrder'
import type { MowerSchedulingData } from './mowerSchedulingData'

interface DormOrderRanks {
  readonly highRank: readonly [number, number, number, number]
  readonly lowRank: readonly [number, number, number, number]
}

interface DormOrderRanksEntry {
  readonly snapshot: string[]
  readonly ranks: DormOrderRanks
}

interface DormOrderDataCache {
  len: number
  roomNames: string[]
  roomCodes: Int8Array
  slots: Int16Array
  hasNonStandardRoom: boolean
  lastRanks: DormOrderRanks | undefined
  lastMask: number
  lastResult: number[] | undefined
}

const DEFAULT_RANKS: DormOrderRanks = {
  highRank: [0, 1, 2, 3],
  lowRank: [4, 5, 6, 7],
}

const ranksByDormOrder = new WeakMap<readonly string[], DormOrderRanksEntry>()
// Projections have their own bed objects but share the physical plan. Only
// the checked position sequence, usable mask and ranks determine the order.
const orderCacheByPlan = new WeakMap<MowerSchedulingData['plan'], DormOrderDataCache>()

function dormRoomCode(room: string): number {
  if (room.length === 11 && room.charCodeAt(0) === 100 && room.startsWith('dormitory_')) {
    const code = room.charCodeAt(10) - 49
    if (code >= 0 && code <= 3) return code
  }
  return -1
}

function getDormOrderRanks(dormOrder: readonly string[]): DormOrderRanks {
  const len = dormOrder.length
  if (len === 0) return DEFAULT_RANKS
  const cached = ranksByDormOrder.get(dormOrder)
  if (cached && cached.snapshot.length === len) {
    let same = true
    for (let i = 0; i < len; i++) {
      if (cached.snapshot[i] !== dormOrder[i]) { same = false; break }
    }
    if (same) return cached.ranks
  }
  const order = effectiveMowerDormOrder(dormOrder)
  const baseLen = order.length
  for (let i = 0; i < baseLen; i++) {
    const room = order[i]!
    if (!room.endsWith('_low')) {
      const low = room + '_low'
      if (!order.includes(low)) order.push(low)
    }
  }
  const ranks: DormOrderRanks = {
    highRank: [
      order.indexOf('dormitory_1'),
      order.indexOf('dormitory_2'),
      order.indexOf('dormitory_3'),
      order.indexOf('dormitory_4'),
    ],
    lowRank: [
      order.indexOf('dormitory_1_low'),
      order.indexOf('dormitory_2_low'),
      order.indexOf('dormitory_3_low'),
      order.indexOf('dormitory_4_low'),
    ],
  }
  ranksByDormOrder.set(dormOrder, { snapshot: dormOrder.slice(), ranks })
  return ranks
}

/** Each room's first currently usable bed is its high-priority position. */
export function orderMowerAlphaDormIndices(data: MowerSchedulingData, activeGroups?: Set<string>): number[] {
  const dorms = data.dorms
  const len = dorms.length
  if (len === 0) return []
  const ranks = getDormOrderRanks(data.dormOrder)
  const plan = data.plan
  const ops = data.operators
  const hasActive = !!activeGroups && activeGroups.size > 0
  let activeTrans: Record<string, boolean> | undefined

  const existing = orderCacheByPlan.get(plan)
  const canUseMask = len <= 31
  let positionsMatch = canUseMask && !!existing && existing.len === len && !existing.hasNonStandardRoom
  let mask = 0
  let effectiveArr: Uint8Array | undefined
  if (!canUseMask) effectiveArr = new Uint8Array(len)

  for (let i = 0; i < len; i++) {
    const bed = dorms[i]!
    const pos = bed.position
    const room = pos[0]
    const slot = pos[1]
    if (positionsMatch) {
      if (existing!.slots[i] !== slot || existing!.roomNames[i] !== room) positionsMatch = false
    }
    let eff: boolean
    if (!bed.autoFree) {
      eff = plan[room]?.[slot] === 'Free'
    } else if (data.effectiveFreeSlot(bed)) {
      eff = true
    } else {
      const ownerName = plan[room]?.[slot]
      const owner = ownerName ? ops[ownerName] : undefined
      if (!owner) {
        eff = false
      } else if (!owner.multiGroup) {
        eff = hasActive && activeGroups!.has(owner.group)
      } else {
        if (activeTrans === undefined) {
          activeTrans = {}
          if (hasActive) for (const g of activeGroups!) activeTrans[g] = true
        }
        const groups = mowerRestingBindingGroups(data, owner, activeTrans)
        eff = groups.length > 0 && mowerSharedReplacements(owner, groups).includes('Free')
      }
    }
    if (eff) {
      if (canUseMask) mask |= (1 << i)
      else effectiveArr![i] = 1
    }
  }

  if (positionsMatch && existing!.lastRanks === ranks && existing!.lastMask === mask && existing!.lastResult !== undefined) {
    return existing!.lastResult.slice()
  }

  const roomNames = positionsMatch ? existing!.roomNames : new Array<string>(len)
  const roomCodes = positionsMatch ? existing!.roomCodes : new Int8Array(len)
  const slots = positionsMatch ? existing!.slots : new Int16Array(len)
  let hasNonStandardRoom = false
  let f0 = 0x7fffffff, f1 = 0x7fffffff, f2 = 0x7fffffff, f3 = 0x7fffffff
  let otherFirst: Map<string, number> | undefined

  for (let i = 0; i < len; i++) {
    const pos = dorms[i]!.position
    const room = pos[0]
    const slot = pos[1]
    let rc: number
    if (positionsMatch) {
      rc = roomCodes[i]!
    } else {
      roomNames[i] = room
      rc = dormRoomCode(room)
      roomCodes[i] = rc
      slots[i] = slot
    }
    const eff = canUseMask ? ((mask >>> i) & 1) !== 0 : effectiveArr![i] !== 0
    if (rc < 0) {
      hasNonStandardRoom = true
      if (eff) {
        otherFirst ??= new Map()
        const prev = otherFirst.get(room)
        if (prev === undefined || slot < prev) otherFirst.set(room, slot)
      }
    } else if (eff) {
      if (rc === 0) { if (slot < f0) f0 = slot }
      else if (rc === 1) { if (slot < f1) f1 = slot }
      else if (rc === 2) { if (slot < f2) f2 = slot }
      else { if (slot < f3) f3 = slot }
    }
  }

  const highRank = ranks.highRank
  const lowRank = ranks.lowRank
  const bedRanks = new Int32Array(len)
  const indices = new Array<number>(len)
  for (let i = 0; i < len; i++) {
    indices[i] = i
    const rc = roomCodes[i]!
    if (rc < 0) {
      bedRanks[i] = -1
    } else {
      const slot = slots[i]!
      const firstSlot = rc === 0 ? f0 : rc === 1 ? f1 : rc === 2 ? f2 : f3
      bedRanks[i] = firstSlot === slot ? highRank[rc]! : lowRank[rc]!
    }
  }

  if (canUseMask) {
    indices.sort((a, b) => ((mask >>> b) & 1) - ((mask >>> a) & 1) || bedRanks[a]! - bedRanks[b]! || slots[a]! - slots[b]!)
  } else {
    indices.sort((a, b) => effectiveArr![b]! - effectiveArr![a]! || bedRanks[a]! - bedRanks[b]! || slots[a]! - slots[b]!)
  }

  if (canUseMask && !hasNonStandardRoom) {
    if (existing && positionsMatch) {
      existing.lastRanks = ranks
      existing.lastMask = mask
      existing.lastResult = indices.slice()
    } else {
      orderCacheByPlan.set(plan, {
        len,
        roomNames,
        roomCodes,
        slots,
        hasNonStandardRoom: false,
        lastRanks: ranks,
        lastMask: mask,
        lastResult: indices.slice(),
      })
    }
  }

  return indices
}
