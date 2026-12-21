import type {RuntimeState,RuntimeRates,RuntimePosition,RuntimeBed} from './rosterRuntime'

/** Physical morale comparisons; native task ordering keeps its separate microsecond clock. */
export const MORALE_EPSILON = 1e-8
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
/** Index the current physical roster once for a whole rate sweep. */
export function moraleRateSnapshot(s:RuntimeState,rates:RuntimeRates):{derivatives:Record<string,number>;primary:Map<string,RuntimePosition>} {
 const positions = s.config.positions
 const bedsList = s.config.beds
 const occupied = new Map<string, RuntimePosition>()
 const beds = new Map<string, RuntimeBed>()
 const occupants = s.occupants
 const bedOccupants = s.bedOccupants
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
 const primary = getPrimaryMap(positions)
 const rateSnapshot = rates.snapshotRates?.()
 const derivatives: Record<string, number> = {}
 const morale = s.morale
 for (const id in morale) {
  const p = occupied.get(id)
  const bed = beds.get(id)
  derivatives[id] = p || bed ? placedMoraleDerivative(s, id, rates, p, bed, rateSnapshot) : 0
 }
 return { derivatives, primary }
}
export function currentMoraleDerivatives(s:RuntimeState,rates:RuntimeRates):Record<string,number>{return moraleRateSnapshot(s,rates).derivatives}

/** Physical morale and skill boundaries, independent of planner/task execution. */
export function nextRosterMoraleEventHours(s: RuntimeState, rates: RuntimeRates, next = Infinity, preparedDerivatives?:Readonly<Record<string,number>>): number {
  const primary = getPrimaryMap(s.config.positions)
  const derivatives = preparedDerivatives ?? moraleRateSnapshot(s, rates).derivatives
  const morale = s.morale
  const getThresholds = rates.thresholds
  const fia = s.config.fiammetta
  const fiaTargets = fia?.orderedTargets
  const fiaThreshold = fia ? (fia.threshold ?? 21.6) : 0
  for (const id in morale) {
    const rate = derivatives[id]!
    if (!rate) continue
    const m = morale[id]!
    let t = (0 - m) / rate
    if (t > MORALE_EPSILON && t < next) next = t
    t = (24 - m) / rate
    if (t > MORALE_EPSILON && t < next) next = t
    const p = primary.get(id)
    if (p) {
      t = (shiftThreshold(p, s, rates) - m) / rate
      if (t > MORALE_EPSILON && t < next) next = t
      t = (upper(p) - m) / rate
      if (t > MORALE_EPSILON && t < next) next = t
    }
    if (getThresholds) {
      const extra = getThresholds(id, s)
      for (let i = 0; i < extra.length; i++) {
        t = (extra[i]! - m) / rate
        if (t > MORALE_EPSILON && t < next) next = t
      }
    }
    if (fiaTargets && fiaTargets.includes(id)) {
      t = (fiaThreshold - m) / rate
      if (t > MORALE_EPSILON && t < next) next = t
    }
  }
  return next
}
