import type {RuntimeState,RuntimeRates,RuntimePosition,RuntimeBed} from './rosterRuntime'

/** Physical morale comparisons; native task ordering keeps its separate microsecond clock. */
export const MORALE_EPSILON = 1e-8
export const rosterMoraleEpoch = new WeakMap<RuntimeState, number>()
export const lower = (p: RuntimePosition) => p.shiftOffThreshold ?? (p.exhaustRequired ? 0 : (p.lowerLimit ?? 0))
export const upper = (p: RuntimePosition) => p.shiftOffThreshold !== undefined ? (p.upperLimit ?? 24) : p.restToFull ? 24 : (p.upperLimit ?? 24)
export function shiftThreshold(p: RuntimePosition, s: RuntimeState, rates?: RuntimeRates): number {
  if (!p.exhaustRequired || !s.config.mowerPolicy?.taskBuffers || !rates) return s.config.mowerPolicy && !p.exhaustRequired ? Math.min(lower(p),upper(p)-2) : lower(p)
  // base_schedule.py:1467–1497; first refresh at lower+2, fallback lower+.25 minus 30 minutes.
  return (p.lowerLimit ?? 0) + Math.min(2, .25 + rates.workRate(p.primary,p.roomId,s) * .5)
}

const primaryMapCache = new WeakMap<RuntimePosition[], { len: number; map: Map<string, RuntimePosition> }>()
function getPrimaryMap(positions: RuntimePosition[]): Map<string, RuntimePosition> {
  const len = positions.length
  const cached = primaryMapCache.get(positions)
  if (cached && cached.len === len) return cached.map
  const map = new Map<string, RuntimePosition>()
  for (let i = 0; i < len; i++) {
    const p = positions[i]!
    if (!map.has(p.primary)) map.set(p.primary, p)
  }
  primaryMapCache.set(positions, { len, map })
  return map
}

// Switching a backup changes the slot's planned role without moving its resident.
// Keep reading that actual dorm resident from either physical occupancy map.
const positionOccupant=(s:RuntimeState,p:RuntimePosition)=>s.occupants[p.id]??(p.dormitory?s.bedOccupants[p.id]:undefined)
const bedOccupant=(s:RuntimeState,bed:RuntimeBed)=>s.bedOccupants[bed.id]??s.occupants[bed.id]
function placedMoraleDerivative(s:RuntimeState,id:string,rates:RuntimeRates,p?:RuntimePosition,bed?:RuntimeBed,snapshot?:ReturnType<NonNullable<RuntimeRates['snapshotRates']>>):number {
  if (id === s.config.fiammetta?.operatorId && (p?.dormitory || bed)) return 2
  let rate: number
  if (bed) {
    rate = snapshot ? (snapshot.recovery[id] ?? 0) : rates.recoveryRate(id, bed.roomId, s)
  } else if (p) {
    rate = p.dormitory
      ? (snapshot ? (snapshot.recovery[id] ?? 0) : rates.recoveryRate(id, p.roomId, s))
      : -(snapshot ? (snapshot.work[id] ?? 0) : rates.workRate(id, p.roomId, s))
  } else {
    rate = 0
  }
  if (!Number.isFinite(rate)) throw new Error(`Non-finite morale rate: ${id}`)
  return rate
}
export function moraleDerivative(s: RuntimeState, id: string, rates: RuntimeRates): number {
  const p = s.config.positions.find(p => positionOccupant(s,p) === id)
  const bed = s.config.beds.find(b => bedOccupant(s,b) === id)
  return placedMoraleDerivative(s,id,rates,p,bed)
}
export interface ActiveMoraleRates {
  ids: string[]
  rates: number[]
  unsnappedZeroIds: string[]
  primariesFor?: RuntimePosition[]
  primariesLen?: number
  primaries?: (RuntimePosition | undefined)[]
  cachedHasPolicy?: boolean
  cachedHasTaskBuffers?: boolean
  upperLimits?: Float64Array
  shiftThresholds?: Float64Array
  dynamicExhaustFlags?: Uint8Array
  fiaFor?: string[]
  fiaLen?: number
  fiaFlags?: Uint8Array
}
export const activeMoraleRatesCache = new WeakMap<Readonly<Record<string, number>>, ActiveMoraleRates>()

const fiaTargetSetCache = new WeakMap<string[], { len: number; set: Set<string> }>()
function getFiaTargetSet(targets: string[]): Set<string> {
  const len = targets.length
  const cached = fiaTargetSetCache.get(targets)
  if (cached && cached.len === len) return cached.set
  const set = new Set(targets)
  fiaTargetSetCache.set(targets, { len, set })
  return set
}

const monotonicThresholdsCache = new WeakMap<number[], boolean>()
function isStrictlyIncreasing(arr: number[]): boolean {
  let cached = monotonicThresholdsCache.get(arr)
  if (cached !== undefined) return cached
  cached = true
  for (let i = 1; i < arr.length; i++) {
    if (!(arr[i]! > arr[i - 1]!)) { cached = false; break }
  }
  monotonicThresholdsCache.set(arr, cached)
  return cached
}

const placedRatesScratch = new Map<string, number>()
const seenOperatorsScratch = new Set<string>()

/**
 * Stable dense keys let us remember the last key index at each physical slot.
 * Recreate when keys change. Split intervals may retain the old active order,
 * so only the lookup object and numeric advance indices are reused.
 */
export function createIndexedMoraleScratch(keys: readonly string[], indices: ReadonlyMap<string, number>, values: readonly number[]) {
  const byId: Record<string, number> = Object.create(null)
  const previous: string[] = [], slots: number[] = []
  const seen = new Uint8Array(keys.length), advance = new Int32Array(keys.length)
  const moving = { index: new Int32Array(keys.length), count: 0 }
  const applied = new Float64Array(keys.length).fill(NaN)
  const workRates: number[] = []
  let cachedConfig: RuntimeState['config'] | undefined, cachedWorkGeneration: number | undefined
  const fill = (
    s: RuntimeState, work: Readonly<Record<string, number>>, recovery: Readonly<Record<string, number>>,
    // Only the closed simulator tracks changes to both workers and their rates.
    workGeneration?: number,
  ) => {
    const { positions, beds, fiammetta } = s.config
    const count = beds.length + positions.length
    const reuseWork = workGeneration !== undefined && workGeneration === cachedWorkGeneration && s.config === cachedConfig
    if (!reuseWork) workRates.length = 0
    cachedWorkGeneration = undefined
    const ids: string[] = [], rates: number[] = []
    moving.count = 0
    seen.fill(0)
    // Beds win during transfers. Clear a departed operator only if it hasn't
    // already appeared in an earlier slot, including a slot with rate zero.
    const len = Math.max(count, previous.length)
    for (let i = 0; i < len; i++) {
      const p = i < beds.length || i >= count ? undefined : positions[i - beds.length]!
      const worker = p && !p.dormitory
      const id = reuseWork && worker ? previous[i]! :
        i >= count ? '' : (p ? positionOccupant(s, p) : bedOccupant(s, beds[i]!)) ?? ''
      let idx = slots[i]!
      if (previous[i] !== id) {
        const old = previous[i]
        if (old && idx >= 0 && !seen[idx]) {
          (byId as Partial<Record<string, number>>)[old] = undefined
          applied[idx] = NaN
        }
        idx = id ? indices.get(id) ?? -1 : -1
        slots[i] = idx
        previous[i] = id
      }
      if (idx < 0 || seen[idx] || values[idx] === undefined) continue
      seen[idx] = 1
      // A transfer can temporarily hide a work slot behind a bed. Populate
      // that slot only when it wins, including after the bed is vacated.
      const rate = worker ? (workRates[i] ??= -(work[id] ?? 0)) :
        id === fiammetta?.operatorId ? 2 : (recovery[id] ?? 0)
      if (!Number.isFinite(rate)) throw new Error(`Non-finite morale rate: ${id}`)
      if (workGeneration === undefined || applied[idx] !== rate) {
        byId[id] = rate === 0 ? 0 : rate
        applied[idx] = rate
      }
      if (rate === 0) continue
      // Keep every active rate for event queries and saved endpoints. Ordinary
      // integration need not revisit an exact endpoint with an outward rate.
      if (rate < 0 ? values[idx] !== 0 : values[idx] !== 24) moving.index[moving.count++] = ids.length
      advance[ids.length] = idx
      ids.push(id)
      rates.push(rate)
    }
    previous.length = slots.length = count
    cachedConfig = s.config
    cachedWorkGeneration = workGeneration
    activeMoraleRatesCache.set(byId, { ids, rates, unsnappedZeroIds: [] })
    return byId
  }
  return { keys, advance, fill, moving }
}

/** Fast internal derivative table for simulation hot loops with known work/recovery snapshots. */
export function createActiveMoraleDerivatives(
  s: RuntimeState,
  work: Readonly<Record<string, number>>,
  recovery: Readonly<Record<string, number>>,
  moraleKeys?: readonly string[],
  skipUnsnappedScan = false,
  // A simulation may own a lookup table valid only until the next fill.
  scratch?: { byId: Record<string, number>; placed: string[] },
): Record<string, number> {
  const positions = s.config.positions
  const bedsList = s.config.beds
  const occupants = s.occupants
  const bedOccupants = s.bedOccupants
  const fiaId = s.config.fiammetta?.operatorId
  const morale = s.morale
  const derivatives: Record<string, number> = scratch?.byId ?? Object.create(null)
  if (scratch) {
    // Clear every previous placement, including zero-rate workers, without
    // deleting dictionary slots. A split interval can still own the old IDs.
    const slots: Partial<Record<string, number>> = scratch.byId
    for (let i = 0; i < scratch.placed.length; i++) slots[scratch.placed[i]!] = undefined
    scratch.placed.length = 0
  }
  const activeIds: string[] = []
  const activeRates: number[] = []
  const unsnappedZeroIds: string[] = []
  let hasMissingSeen = false
  for (let i = 0; i < bedsList.length; i++) {
    const bed = bedsList[i]!
    const id = bedOccupants[bed.id] ?? occupants[bed.id]
    if (!id || derivatives[id] !== undefined || (hasMissingSeen && seenOperatorsScratch.has(id))) continue
    const m = morale[id]
    if (m === undefined) {
      if (!hasMissingSeen) { seenOperatorsScratch.clear(); hasMissingSeen = true }
      seenOperatorsScratch.add(id)
      continue
    }
    const rate = id === fiaId ? 2 : (recovery[id] ?? 0)
    scratch?.placed.push(id)
    if (rate !== 0) {
      if (!Number.isFinite(rate)) {
        if (hasMissingSeen) seenOperatorsScratch.clear()
        throw new Error(`Non-finite morale rate: ${id}`)
      }
      derivatives[id] = rate
      activeIds.push(id)
      activeRates.push(rate)
    } else {
      derivatives[id] = 0
      if (!skipUnsnappedScan && !(m === 0 || m === 24 || (m > MORALE_EPSILON && m < 24 - MORALE_EPSILON))) {
        unsnappedZeroIds.push(id)
      }
    }
  }
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i]!
    const id = occupants[p.id] ?? (p.dormitory ? bedOccupants[p.id] : undefined)
    if (!id || derivatives[id] !== undefined || (hasMissingSeen && seenOperatorsScratch.has(id))) continue
    const m = morale[id]
    if (m === undefined) {
      if (!hasMissingSeen) { seenOperatorsScratch.clear(); hasMissingSeen = true }
      seenOperatorsScratch.add(id)
      continue
    }
    const rate = p.dormitory ? (id === fiaId ? 2 : (recovery[id] ?? 0)) : -(work[id] ?? 0)
    scratch?.placed.push(id)
    if (rate !== 0) {
      if (!Number.isFinite(rate)) {
        if (hasMissingSeen) seenOperatorsScratch.clear()
        throw new Error(`Non-finite morale rate: ${id}`)
      }
      derivatives[id] = rate
      activeIds.push(id)
      activeRates.push(rate)
    } else {
      derivatives[id] = 0
      if (!skipUnsnappedScan && !(m === 0 || m === 24 || (m > MORALE_EPSILON && m < 24 - MORALE_EPSILON))) {
        unsnappedZeroIds.push(id)
      }
    }
  }
  if (!skipUnsnappedScan) {
    if (moraleKeys !== undefined) {
      for (let i = 0; i < moraleKeys.length; i++) {
        const id = moraleKeys[i]!
        if (derivatives[id] !== undefined || (hasMissingSeen && seenOperatorsScratch.has(id))) continue
        const m = morale[id]!
        if (!(m === 0 || m === 24 || (m > MORALE_EPSILON && m < 24 - MORALE_EPSILON))) {
          unsnappedZeroIds.push(id)
        }
      }
    } else {
      for (const id in morale) {
        if (derivatives[id] !== undefined || (hasMissingSeen && seenOperatorsScratch.has(id))) continue
        const m = morale[id]!
        if (!(m === 0 || m === 24 || (m > MORALE_EPSILON && m < 24 - MORALE_EPSILON))) {
          unsnappedZeroIds.push(id)
        }
      }
    }
  }
  if (hasMissingSeen) seenOperatorsScratch.clear()
  activeMoraleRatesCache.set(derivatives, { ids: activeIds, rates: activeRates, unsnappedZeroIds })
  return derivatives
}

/** Index the current physical roster once for a whole rate sweep. */
export function moraleRateSnapshot(s:RuntimeState,rates:RuntimeRates):{derivatives:Record<string,number>;primary:Map<string,RuntimePosition>} {
 const positions = s.config.positions
 const bedsList = s.config.beds
 const occupants = s.occupants
 const bedOccupants = s.bedOccupants
 const primary = getPrimaryMap(positions)
 const rateSnapshot = rates.snapshotRates?.()
 const derivatives: Record<string, number> = {}
 const activeIds: string[] = []
 const activeRates: number[] = []
 const unsnappedZeroIds: string[] = []
 const morale = s.morale
 if (rateSnapshot !== undefined) {
  const work = rateSnapshot.work
  const recovery = rateSnapshot.recovery
  const fiaId = s.config.fiammetta?.operatorId
  placedRatesScratch.clear()
  for (let i = 0; i < bedsList.length; i++) {
   const bed = bedsList[i]!
   const id = bedOccupants[bed.id] ?? occupants[bed.id]
   if (id && !placedRatesScratch.has(id)) {
    placedRatesScratch.set(id, id === fiaId ? 2 : (recovery[id] ?? 0))
   }
  }
  for (let i = 0; i < positions.length; i++) {
   const p = positions[i]!
   const id = occupants[p.id] ?? (p.dormitory ? bedOccupants[p.id] : undefined)
   if (id && !placedRatesScratch.has(id)) {
    placedRatesScratch.set(id, p.dormitory ? (id === fiaId ? 2 : (recovery[id] ?? 0)) : -(work[id] ?? 0))
   }
  }
  for (const id in morale) {
   const rate = placedRatesScratch.get(id) ?? 0
   if (rate !== 0) {
    if (!Number.isFinite(rate)) {
     placedRatesScratch.clear()
     throw new Error(`Non-finite morale rate: ${id}`)
    }
    derivatives[id] = rate
    activeIds.push(id)
    activeRates.push(rate)
   } else {
    derivatives[id] = 0
    const m = morale[id]!
    if (!(m === 0 || m === 24 || (m > MORALE_EPSILON && m < 24 - MORALE_EPSILON))) {
     unsnappedZeroIds.push(id)
    }
   }
  }
  placedRatesScratch.clear()
  activeMoraleRatesCache.set(derivatives, { ids: activeIds, rates: activeRates, unsnappedZeroIds })
  return { derivatives, primary }
 }
 const occupied = new Map<string, RuntimePosition>()
 const beds = new Map<string, RuntimeBed>()
 for (let i = 0; i < positions.length; i++) {
  const p = positions[i]!
  const id = occupants[p.id] ?? (p.dormitory ? bedOccupants[p.id] : undefined)
  if (id && !occupied.has(id)) occupied.set(id, p)
 }
 for (let i = 0; i < bedsList.length; i++) {
  const bed = bedsList[i]!
  const id = bedOccupants[bed.id] ?? occupants[bed.id]
  if (id && !beds.has(id)) beds.set(id, bed)
 }
 for (const id in morale) {
  const p = occupied.get(id)
  const bed = beds.get(id)
  const rate = p || bed ? placedMoraleDerivative(s, id, rates, p, bed, undefined) : 0
  derivatives[id] = rate
  if (rate !== 0) {
   activeIds.push(id)
   activeRates.push(rate)
  } else {
   const m = morale[id]!
   if (!(m === 0 || m === 24 || (m > MORALE_EPSILON && m < 24 - MORALE_EPSILON))) {
    unsnappedZeroIds.push(id)
   }
  }
 }
 activeMoraleRatesCache.set(derivatives, { ids: activeIds, rates: activeRates, unsnappedZeroIds })
 return { derivatives, primary }
}
export function currentMoraleDerivatives(s:RuntimeState,rates:RuntimeRates):Record<string,number>{return moraleRateSnapshot(s,rates).derivatives}

function checkOperatorMorale(
  id: string,
  m: number,
  rate: number,
  p: RuntimePosition | undefined,
  isFiaTarget: boolean,
  next: number,
  s: RuntimeState,
  rates: RuntimeRates,
  occupants: Record<string, string>,
  hasPolicy: boolean,
  hasTaskBuffers: boolean,
  getThresholds: RuntimeRates['thresholds'],
  staticThresholds: number[] | undefined,
  staticMonotonic: boolean,
  fiaThreshold: number,
  rateSnapshot: ReturnType<NonNullable<RuntimeRates['snapshotRates']>> | undefined,
): number {
  if (rate < 0) {
    let hitBelow = -Infinity
    if (staticThresholds !== undefined) {
      if (staticMonotonic) {
        for (let i = staticThresholds.length - 1; i >= 0; i--) {
          const th = staticThresholds[i]!
          if (m > th) {
            const t = (th - m) / rate
            if (t > MORALE_EPSILON) {
              if (t < next) next = t
              hitBelow = th
              break
            }
          }
        }
      } else {
        for (let i = 0; i < staticThresholds.length; i++) {
          const th = staticThresholds[i]!
          if (m > th && th > hitBelow) {
            const t = (th - m) / rate
            if (t > MORALE_EPSILON) {
              if (t < next) next = t
              hitBelow = th
            }
          }
        }
      }
    } else if (getThresholds !== undefined) {
      const extra = getThresholds(id, s)
      for (let i = 0; i < extra.length; i++) {
        const th = extra[i]!
        if (m > th && th > hitBelow) {
          const t = (th - m) / rate
          if (t > MORALE_EPSILON) {
            if (t < next) next = t
            hitBelow = th
          }
        }
      }
    }
    if (p !== undefined) {
      const u = p.shiftOffThreshold !== undefined ? (p.upperLimit ?? 24) : p.restToFull ? 24 : (p.upperLimit ?? 24)
      if (m > u && u > hitBelow) {
        const t = (u - m) / rate
        if (t > MORALE_EPSILON) {
          if (t < next) next = t
          hitBelow = u
        }
      }
      if (p.exhaustRequired && hasTaskBuffers) {
        const base = p.lowerLimit ?? 0
        if (base + 2 > hitBelow) {
          const wr = !p.dormitory && occupants[p.id] === id
            ? -rate
            : rateSnapshot ? (rateSnapshot.work[id] ?? 0) : rates.workRate(p.primary, p.roomId, s)
          const st = base + Math.min(2, .25 + wr * .5)
          if (m > st && st > hitBelow) {
            const t = (st - m) / rate
            if (t > MORALE_EPSILON) {
              if (t < next) next = t
              hitBelow = st
            }
          }
        }
      } else {
        const l = p.shiftOffThreshold ?? (p.exhaustRequired ? 0 : (p.lowerLimit ?? 0))
        const st = hasPolicy && !p.exhaustRequired ? (l < u - 2 ? l : u - 2) : l
        if (m > st && st > hitBelow) {
          const t = (st - m) / rate
          if (t > MORALE_EPSILON) {
            if (t < next) next = t
            hitBelow = st
          }
        }
      }
    }
    if (isFiaTarget && m > fiaThreshold && fiaThreshold > hitBelow) {
      const t = (fiaThreshold - m) / rate
      if (t > MORALE_EPSILON) {
        if (t < next) next = t
        hitBelow = fiaThreshold
      }
    }
    if (m > 0 && 0 > hitBelow) {
      const t = (0 - m) / rate
      if (t > MORALE_EPSILON && t < next) next = t
    }
  } else {
    let hitAbove = Infinity
    if (staticThresholds !== undefined) {
      if (staticMonotonic) {
        for (let i = 0; i < staticThresholds.length; i++) {
          const th = staticThresholds[i]!
          if (m < th) {
            const t = (th - m) / rate
            if (t > MORALE_EPSILON) {
              if (t < next) next = t
              hitAbove = th
              break
            }
          }
        }
      } else {
        for (let i = 0; i < staticThresholds.length; i++) {
          const th = staticThresholds[i]!
          if (m < th && th < hitAbove) {
            const t = (th - m) / rate
            if (t > MORALE_EPSILON) {
              if (t < next) next = t
              hitAbove = th
            }
          }
        }
      }
    } else if (getThresholds !== undefined) {
      const extra = getThresholds(id, s)
      for (let i = 0; i < extra.length; i++) {
        const th = extra[i]!
        if (m < th && th < hitAbove) {
          const t = (th - m) / rate
          if (t > MORALE_EPSILON) {
            if (t < next) next = t
            hitAbove = th
          }
        }
      }
    }
    if (p !== undefined) {
      const u = p.shiftOffThreshold !== undefined ? (p.upperLimit ?? 24) : p.restToFull ? 24 : (p.upperLimit ?? 24)
      if (p.exhaustRequired && hasTaskBuffers) {
        const base = p.lowerLimit ?? 0
        if (m < base + 2) {
          const wr = rateSnapshot ? (rateSnapshot.work[id] ?? 0) : rates.workRate(p.primary, p.roomId, s)
          const st = base + Math.min(2, .25 + wr * .5)
          if (m < st && st < hitAbove) {
            const t = (st - m) / rate
            if (t > MORALE_EPSILON) {
              if (t < next) next = t
              hitAbove = st
            }
          }
        }
      } else {
        const l = p.shiftOffThreshold ?? (p.exhaustRequired ? 0 : (p.lowerLimit ?? 0))
        const st = hasPolicy && !p.exhaustRequired ? (l < u - 2 ? l : u - 2) : l
        if (m < st && st < hitAbove) {
          const t = (st - m) / rate
          if (t > MORALE_EPSILON) {
            if (t < next) next = t
            hitAbove = st
          }
        }
      }
      if (m < u && u < hitAbove) {
        const t = (u - m) / rate
        if (t > MORALE_EPSILON) {
          if (t < next) next = t
          hitAbove = u
        }
      }
    }
    if (isFiaTarget && m < fiaThreshold && fiaThreshold < hitAbove) {
      const t = (fiaThreshold - m) / rate
      if (t > MORALE_EPSILON) {
        if (t < next) next = t
        hitAbove = fiaThreshold
      }
    }
    if (m < 24 && 24 < hitAbove) {
      const t = (24 - m) / rate
      if (t > MORALE_EPSILON && t < next) next = t
    }
  }
  return next
}

/** Physical morale and skill boundaries, independent of planner/task execution. */
export function nextRosterMoraleEventHours(s: RuntimeState, rates: RuntimeRates, next = Infinity, preparedDerivatives?:Readonly<Record<string,number>>): number {
  const positions = s.config.positions
  const morale = s.morale
  const occupants = s.occupants
  const policy = s.config.mowerPolicy
  const hasPolicy = Boolean(policy)
  const hasTaskBuffers = Boolean(policy?.taskBuffers)
  const getThresholds = rates.thresholds
  const staticThresholds = getThresholds && getThresholds.length === 0 ? getThresholds('', s) : undefined
  const staticMonotonic = staticThresholds !== undefined && isStrictlyIncreasing(staticThresholds)
  const fia = s.config.fiammetta
  const fiaTargets = fia?.orderedTargets
  const fiaLen = fiaTargets ? fiaTargets.length : 0
  const fiaTarget0 = fiaLen > 0 ? fiaTargets![0]! : ''
  const fiaTarget1 = fiaLen === 2 ? fiaTargets![1]! : ''
  const fiaSet = fiaLen > 2 ? getFiaTargetSet(fiaTargets!) : undefined
  const fiaThreshold = fia ? (fia.threshold ?? 21.6) : 0
  const isFia = (id: string): boolean =>
    fiaLen === 0 ? false : fiaLen === 1 ? id === fiaTarget0 : fiaLen === 2 ? (id === fiaTarget0 || id === fiaTarget1) : fiaSet!.has(id)

  if (preparedDerivatives) {
    const active = activeMoraleRatesCache.get(preparedDerivatives)
    if (active) {
      const ids = active.ids
      const rts = active.rates
      const len = ids.length
      let primaries = active.primaries
      let upperLimits = active.upperLimits
      let shiftThresholds = active.shiftThresholds
      let dynamicExhaustFlags = active.dynamicExhaustFlags
      if (
        primaries === undefined ||
        upperLimits === undefined ||
        shiftThresholds === undefined ||
        dynamicExhaustFlags === undefined ||
        active.primariesFor !== positions ||
        active.primariesLen !== positions.length ||
        active.cachedHasPolicy !== hasPolicy ||
        active.cachedHasTaskBuffers !== hasTaskBuffers
      ) {
        const primary = getPrimaryMap(positions)
        primaries = new Array<RuntimePosition | undefined>(len)
        upperLimits = new Float64Array(len)
        shiftThresholds = new Float64Array(len)
        dynamicExhaustFlags = new Uint8Array(len)
        for (let i = 0; i < len; i++) {
          const p = primary.get(ids[i]!)
          primaries[i] = p
          if (p === undefined) {
            upperLimits[i] = NaN
          } else {
            const u = p.shiftOffThreshold !== undefined ? (p.upperLimit ?? 24) : p.restToFull ? 24 : (p.upperLimit ?? 24)
            upperLimits[i] = u
            if (p.exhaustRequired && hasTaskBuffers) {
              dynamicExhaustFlags[i] = 1
              shiftThresholds[i] = p.lowerLimit ?? 0
            } else {
              const l = p.shiftOffThreshold ?? (p.exhaustRequired ? 0 : (p.lowerLimit ?? 0))
              shiftThresholds[i] = hasPolicy && !p.exhaustRequired ? (l < u - 2 ? l : u - 2) : l
            }
          }
        }
        active.primaries = primaries
        active.primariesFor = positions
        active.primariesLen = positions.length
        active.cachedHasPolicy = hasPolicy
        active.cachedHasTaskBuffers = hasTaskBuffers
        active.upperLimits = upperLimits
        active.shiftThresholds = shiftThresholds
        active.dynamicExhaustFlags = dynamicExhaustFlags
      }
      let fiaFlags = active.fiaFlags
      if (fiaLen > 0 && (fiaFlags === undefined || active.fiaFor !== fiaTargets || active.fiaLen !== fiaLen)) {
        fiaFlags = new Uint8Array(len)
        for (let i = 0; i < len; i++) if (isFia(ids[i]!)) fiaFlags[i] = 1
        active.fiaFlags = fiaFlags
        active.fiaFor = fiaTargets
        active.fiaLen = fiaLen
      }
      if (staticThresholds !== undefined && staticMonotonic) {
        const stLen = staticThresholds.length
        let hasFiniteNext = Number.isFinite(next)
        for (let i = 0; i < len; i++) {
          const id = ids[i]!
          const m = morale[id]!
          const rate = rts[i]!
          const u = upperLimits[i]!
          if (rate < 0) {
            let hitBelow = -Infinity
            let reachLo = hasFiniteNext ? m + rate * next - 1e-12 : -Infinity
            for (let j = stLen - 1; j >= 0; j--) {
              const th = staticThresholds[j]!
              if (m > th) {
                if (th < reachLo) break
                const t = (th - m) / rate
                if (t > MORALE_EPSILON) {
                  if (t < next) { next = t; hasFiniteNext = true; reachLo = m + rate * next - 1e-12 }
                  hitBelow = th
                  break
                }
              }
            }
            if (u === u) {
              if (m > u && u > hitBelow && u >= reachLo) {
                const t = (u - m) / rate
                if (t > MORALE_EPSILON) {
                  if (t < next) { next = t; hasFiniteNext = true; reachLo = m + rate * next - 1e-12 }
                  hitBelow = u
                }
              }
              if (dynamicExhaustFlags[i] === 1) {
                const base = shiftThresholds[i]!
                if (base + 2 > hitBelow && base + 2 >= reachLo) {
                  const p = primaries[i]!
                  const wr = !p.dormitory && occupants[p.id] === id
                    ? -rate
                    : rates.workRate(p.primary, p.roomId, s)
                  const st = base + Math.min(2, .25 + wr * .5)
                  if (m > st && st > hitBelow && st >= reachLo) {
                    const t = (st - m) / rate
                    if (t > MORALE_EPSILON) {
                      if (t < next) { next = t; hasFiniteNext = true; reachLo = m + rate * next - 1e-12 }
                      hitBelow = st
                    }
                  }
                }
              } else {
                const st = shiftThresholds[i]!
                if (m > st && st > hitBelow && st >= reachLo) {
                  const t = (st - m) / rate
                  if (t > MORALE_EPSILON) {
                    if (t < next) { next = t; hasFiniteNext = true; reachLo = m + rate * next - 1e-12 }
                    hitBelow = st
                  }
                }
              }
            }
            if (fiaLen > 0 && fiaFlags![i] === 1 && m > fiaThreshold && fiaThreshold > hitBelow && fiaThreshold >= reachLo) {
              const t = (fiaThreshold - m) / rate
              if (t > MORALE_EPSILON) {
                if (t < next) { next = t; hasFiniteNext = true; reachLo = m + rate * next - 1e-12 }
                hitBelow = fiaThreshold
              }
            }
            if (m > 0 && 0 > hitBelow && 0 >= reachLo) {
              const t = (0 - m) / rate
              if (t > MORALE_EPSILON && t < next) { next = t; hasFiniteNext = true }
            }
          } else {
            let hitAbove = Infinity
            let reachHi = hasFiniteNext ? m + rate * next + 1e-12 : Infinity
            for (let j = 0; j < stLen; j++) {
              const th = staticThresholds[j]!
              if (m < th) {
                if (th > reachHi) break
                const t = (th - m) / rate
                if (t > MORALE_EPSILON) {
                  if (t < next) { next = t; hasFiniteNext = true; reachHi = m + rate * next + 1e-12 }
                  hitAbove = th
                  break
                }
              }
            }
            if (u === u) {
              if (dynamicExhaustFlags[i] === 1) {
                const base = shiftThresholds[i]!
                if (m < base + 2) {
                  const p = primaries[i]!
                  const wr = rates.workRate(p.primary, p.roomId, s)
                  const st = base + Math.min(2, .25 + wr * .5)
                  if (m < st && st < hitAbove && st <= reachHi) {
                    const t = (st - m) / rate
                    if (t > MORALE_EPSILON) {
                      if (t < next) { next = t; hasFiniteNext = true; reachHi = m + rate * next + 1e-12 }
                      hitAbove = st
                    }
                  }
                }
              } else {
                const st = shiftThresholds[i]!
                if (m < st && st < hitAbove && st <= reachHi) {
                  const t = (st - m) / rate
                  if (t > MORALE_EPSILON) {
                    if (t < next) { next = t; hasFiniteNext = true; reachHi = m + rate * next + 1e-12 }
                    hitAbove = st
                  }
                }
              }
              if (m < u && u < hitAbove && u <= reachHi) {
                const t = (u - m) / rate
                if (t > MORALE_EPSILON) {
                  if (t < next) { next = t; hasFiniteNext = true; reachHi = m + rate * next + 1e-12 }
                  hitAbove = u
                }
              }
            }
            if (fiaLen > 0 && fiaFlags![i] === 1 && m < fiaThreshold && fiaThreshold < hitAbove && fiaThreshold <= reachHi) {
              const t = (fiaThreshold - m) / rate
              if (t > MORALE_EPSILON) {
                if (t < next) { next = t; hasFiniteNext = true; reachHi = m + rate * next + 1e-12 }
                hitAbove = fiaThreshold
              }
            }
            if (m < 24 && 24 < hitAbove && 24 <= reachHi) {
              const t = (24 - m) / rate
              if (t > MORALE_EPSILON && t < next) { next = t; hasFiniteNext = true }
            }
          }
        }
        return next
      }
      if (staticThresholds === undefined) {
        let hasFiniteNext = Number.isFinite(next)
        for (let i = 0; i < len; i++) {
          const id = ids[i]!
          const m = morale[id]!
          const rate = rts[i]!
          const u = upperLimits[i]!
          const extra = getThresholds !== undefined ? getThresholds(id, s) : undefined
          if (rate < 0) {
            let hitBelow = -Infinity
            let reachLo = hasFiniteNext ? m + rate * next - 1e-12 : -Infinity
            if (extra !== undefined && extra.length > 0) {
              for (let j = 0; j < extra.length; j++) {
                const th = extra[j]!
                if (m > th && th > hitBelow && th >= reachLo) {
                  const t = (th - m) / rate
                  if (t > MORALE_EPSILON) {
                    if (t < next) { next = t; hasFiniteNext = true; reachLo = m + rate * next - 1e-12 }
                    hitBelow = th
                  }
                }
              }
            }
            if (u === u) {
              if (m > u && u > hitBelow && u >= reachLo) {
                const t = (u - m) / rate
                if (t > MORALE_EPSILON) {
                  if (t < next) { next = t; hasFiniteNext = true; reachLo = m + rate * next - 1e-12 }
                  hitBelow = u
                }
              }
              if (dynamicExhaustFlags[i] === 1) {
                const base = shiftThresholds[i]!
                if (base + 2 > hitBelow && base + 2 >= reachLo) {
                  const p = primaries[i]!
                  const wr = !p.dormitory && occupants[p.id] === id
                    ? -rate
                    : rates.workRate(p.primary, p.roomId, s)
                  const st = base + Math.min(2, .25 + wr * .5)
                  if (m > st && st > hitBelow && st >= reachLo) {
                    const t = (st - m) / rate
                    if (t > MORALE_EPSILON) {
                      if (t < next) { next = t; hasFiniteNext = true; reachLo = m + rate * next - 1e-12 }
                      hitBelow = st
                    }
                  }
                }
              } else {
                const st = shiftThresholds[i]!
                if (m > st && st > hitBelow && st >= reachLo) {
                  const t = (st - m) / rate
                  if (t > MORALE_EPSILON) {
                    if (t < next) { next = t; hasFiniteNext = true; reachLo = m + rate * next - 1e-12 }
                    hitBelow = st
                  }
                }
              }
            }
            if (fiaLen > 0 && fiaFlags![i] === 1 && m > fiaThreshold && fiaThreshold > hitBelow && fiaThreshold >= reachLo) {
              const t = (fiaThreshold - m) / rate
              if (t > MORALE_EPSILON) {
                if (t < next) { next = t; hasFiniteNext = true; reachLo = m + rate * next - 1e-12 }
                hitBelow = fiaThreshold
              }
            }
            if (m > 0 && 0 > hitBelow && 0 >= reachLo) {
              const t = (0 - m) / rate
              if (t > MORALE_EPSILON && t < next) { next = t; hasFiniteNext = true }
            }
          } else {
            let hitAbove = Infinity
            let reachHi = hasFiniteNext ? m + rate * next + 1e-12 : Infinity
            if (extra !== undefined && extra.length > 0) {
              for (let j = 0; j < extra.length; j++) {
                const th = extra[j]!
                if (m < th && th < hitAbove && th <= reachHi) {
                  const t = (th - m) / rate
                  if (t > MORALE_EPSILON) {
                    if (t < next) { next = t; hasFiniteNext = true; reachHi = m + rate * next + 1e-12 }
                    hitAbove = th
                  }
                }
              }
            }
            if (u === u) {
              if (dynamicExhaustFlags[i] === 1) {
                const base = shiftThresholds[i]!
                if (m < base + 2) {
                  const p = primaries[i]!
                  const wr = rates.workRate(p.primary, p.roomId, s)
                  const st = base + Math.min(2, .25 + wr * .5)
                  if (m < st && st < hitAbove && st <= reachHi) {
                    const t = (st - m) / rate
                    if (t > MORALE_EPSILON) {
                      if (t < next) { next = t; hasFiniteNext = true; reachHi = m + rate * next + 1e-12 }
                      hitAbove = st
                    }
                  }
                }
              } else {
                const st = shiftThresholds[i]!
                if (m < st && st < hitAbove && st <= reachHi) {
                  const t = (st - m) / rate
                  if (t > MORALE_EPSILON) {
                    if (t < next) { next = t; hasFiniteNext = true; reachHi = m + rate * next + 1e-12 }
                    hitAbove = st
                  }
                }
              }
              if (m < u && u < hitAbove && u <= reachHi) {
                const t = (u - m) / rate
                if (t > MORALE_EPSILON) {
                  if (t < next) { next = t; hasFiniteNext = true; reachHi = m + rate * next + 1e-12 }
                  hitAbove = u
                }
              }
            }
            if (fiaLen > 0 && fiaFlags![i] === 1 && m < fiaThreshold && fiaThreshold < hitAbove && fiaThreshold <= reachHi) {
              const t = (fiaThreshold - m) / rate
              if (t > MORALE_EPSILON) {
                if (t < next) { next = t; hasFiniteNext = true; reachHi = m + rate * next + 1e-12 }
                hitAbove = fiaThreshold
              }
            }
            if (m < 24 && 24 < hitAbove && 24 <= reachHi) {
              const t = (24 - m) / rate
              if (t > MORALE_EPSILON && t < next) { next = t; hasFiniteNext = true }
            }
          }
        }
        return next
      }
      for (let i = 0; i < len; i++) {
        const id = ids[i]!
        next = checkOperatorMorale(
          id, morale[id]!, rts[i]!, primaries[i], fiaLen > 0 && fiaFlags![i] === 1, next,
          s, rates, occupants, hasPolicy, hasTaskBuffers, getThresholds, staticThresholds, staticMonotonic, fiaThreshold, undefined,
        )
      }
      return next
    }
    const primary = getPrimaryMap(positions)
    for (const id in morale) {
      const rate = preparedDerivatives[id]!
      if (!rate) continue
      next = checkOperatorMorale(
        id, morale[id]!, rate, primary.get(id), isFia(id), next,
        s, rates, occupants, hasPolicy, hasTaskBuffers, getThresholds, staticThresholds, staticMonotonic, fiaThreshold, undefined,
      )
    }
    return next
  }

  // No prepared derivatives: compute active rates only for physically placed operators.
  const primary = getPrimaryMap(positions)
  const bedsList = s.config.beds
  const bedOccupants = s.bedOccupants
  const rateSnapshot = rates.snapshotRates?.()
  if (rateSnapshot !== undefined && (!getThresholds || staticThresholds !== undefined)) {
    const work = rateSnapshot.work
    const recovery = rateSnapshot.recovery
    const fiaId = fia?.operatorId
    seenOperatorsScratch.clear()
    for (let i = 0; i < bedsList.length; i++) {
      const bed = bedsList[i]!
      const id = bedOccupants[bed.id] ?? occupants[bed.id]
      if (!id || seenOperatorsScratch.has(id)) continue
      seenOperatorsScratch.add(id)
      const m = morale[id]
      if (m === undefined) continue
      const rate = id === fiaId ? 2 : (recovery[id] ?? 0)
      if (!Number.isFinite(rate)) {
        seenOperatorsScratch.clear()
        throw new Error(`Non-finite morale rate: ${id}`)
      }
      if (rate) {
        next = checkOperatorMorale(
          id, m, rate, primary.get(id), isFia(id), next,
          s, rates, occupants, hasPolicy, hasTaskBuffers, getThresholds, staticThresholds, staticMonotonic, fiaThreshold, rateSnapshot,
        )
      }
    }
    for (let i = 0; i < positions.length; i++) {
      const p = positions[i]!
      const id = occupants[p.id] ?? (p.dormitory ? bedOccupants[p.id] : undefined)
      if (!id || seenOperatorsScratch.has(id)) continue
      seenOperatorsScratch.add(id)
      const m = morale[id]
      if (m === undefined) continue
      const rate = p.dormitory ? (id === fiaId ? 2 : (recovery[id] ?? 0)) : -(work[id] ?? 0)
      if (!Number.isFinite(rate)) {
        seenOperatorsScratch.clear()
        throw new Error(`Non-finite morale rate: ${id}`)
      }
      if (rate) {
        next = checkOperatorMorale(
          id, m, rate, primary.get(id), isFia(id), next,
          s, rates, occupants, hasPolicy, hasTaskBuffers, getThresholds, staticThresholds, staticMonotonic, fiaThreshold, rateSnapshot,
        )
      }
    }
    seenOperatorsScratch.clear()
    return next
  }

  const occupied = new Map<string, RuntimePosition>()
  const beds = new Map<string, RuntimeBed>()
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i]!
    const id = occupants[p.id] ?? (p.dormitory ? bedOccupants[p.id] : undefined)
    if (id && !occupied.has(id)) occupied.set(id, p)
  }
  for (let i = 0; i < bedsList.length; i++) {
    const bed = bedsList[i]!
    const id = bedOccupants[bed.id] ?? occupants[bed.id]
    if (id && !beds.has(id)) beds.set(id, bed)
  }
  for (const [id, bed] of beds) {
    const m = morale[id]
    if (m === undefined) continue
    const rate = placedMoraleDerivative(s, id, rates, occupied.get(id), bed, rateSnapshot)
    if (rate) {
      next = checkOperatorMorale(
        id, m, rate, primary.get(id), isFia(id), next,
        s, rates, occupants, hasPolicy, hasTaskBuffers, getThresholds, staticThresholds, staticMonotonic, fiaThreshold, rateSnapshot,
      )
    }
  }
  for (const [id, p] of occupied) {
    if (beds.has(id)) continue
    const m = morale[id]
    if (m === undefined) continue
    const rate = placedMoraleDerivative(s, id, rates, p, undefined, rateSnapshot)
    if (rate) {
      next = checkOperatorMorale(
        id, m, rate, primary.get(id), isFia(id), next,
        s, rates, occupants, hasPolicy, hasTaskBuffers, getThresholds, staticThresholds, staticMonotonic, fiaThreshold, rateSnapshot,
      )
    }
  }
  return next
}
