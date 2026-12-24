import { operatorFor, type OperatorContext } from '../domain/operatorContext'
import type { OperatorSkill } from '../domain/operators'

/** Continuous/hourly are explicit modelling choices: tooltips do not establish sub-hour ticks. */
export interface TimeContext { workHoursByOperator: ReadonlyMap<string, number>; warmupModel?: 'continuous' | 'hourly' }

const CURVES = new Map<string, readonly [number, number, number]>([
  ['manu_prod_spd_addition[100]', [0, 2, 20]],
  ['manu_prod_spd_addition[030]', [20, 1, 25]],
  ['manu_prod_spd_addition[031]', [20, 1, 25]],
  ['manu_prod_spd_addition[040]', [15, 2, 25]],
  ['manu_prod_spd_addition[041]', [15, 2, 25]],
  ['power_rec_spd&addition[000]', [10, 1, 15]],
  ['power_rec_spd&addition[001]', [15, 1, 20]],
  ['meet_spd_hast[000]', [20, 2, 30]],
])
const DELAYED_BONUSES = new Map<string, readonly [number, number]>([
  ['manu_prod_cost_min[001]', [12, 10]],
])

const EMPTY_CONTEXT: OperatorContext = {}
const EMPTY_BOUNDARIES: number[] = []
const boundariesCache = new WeakMap<readonly OperatorSkill[], number[]>()

/** A known productivity increase with continuous work, not a description heuristic. */
export function isWarmupSkill(buffId: string): boolean {
  const curve = CURVES.get(buffId)
  if (curve !== undefined && curve[1] > 0 && curve[2] > curve[0]) return true
  const delayed = DELAYED_BONUSES.get(buffId)
  return delayed !== undefined && delayed[0] > 0 && delayed[1] > 0
}

export function temporalSkillBonus(buffId: string, operatorId: string, context?: TimeContext): number | null {
  if (!context) return null
  const value = context.workHoursByOperator.get(operatorId)
  if (value === undefined || !Number.isFinite(value) || value < 0) return null
  const delayed = DELAYED_BONUSES.get(buffId)
  if (delayed !== undefined) return value >= delayed[0] ? delayed[1] : 0
  const curve = CURVES.get(buffId)
  if (curve === undefined) return null
  const [initial, slope, cap] = curve
  const hours = context.warmupModel === 'hourly' ? Math.floor(value) : value
  return Math.min(cap, initial + slope * hours)
}

export function getTemporalSkillBoundaries(operatorId: string, context: OperatorContext = EMPTY_CONTEXT): number[] {
  const op = operatorFor(context, operatorId)
  if (op === undefined) return EMPTY_BOUNDARIES
  const skills = op.skills
  const cached = boundariesCache.get(skills)
  if (cached !== undefined) return cached
  let events: Set<number> | null = null
  for (let i = 0; i < skills.length; i++) {
    const buffId = skills[i]!.buffId
    const delayed = DELAYED_BONUSES.get(buffId)
    if (delayed !== undefined) {
      if (events === null) events = new Set<number>()
      events.add(delayed[0])
    }
    const curve = CURVES.get(buffId)
    if (curve !== undefined) {
      const maxHour = (curve[2] - curve[0]) / curve[1]
      if (maxHour >= 1) {
        if (events === null) events = new Set<number>()
        for (let hour = 1; hour <= maxHour; hour++) events.add(hour)
      }
    }
  }
  const result = events !== null ? [...events].sort((a, b) => a - b) : EMPTY_BOUNDARIES
  boundariesCache.set(skills, result)
  return result
}
