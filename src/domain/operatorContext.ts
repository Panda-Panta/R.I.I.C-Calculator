import { OPERATOR_MAP, type OperatorRecord, type OperatorSkill } from './operators'
import type { OperatorInventory } from './operatorInventory'

export interface OperatorContext { operatorRecords?: Readonly<Record<string, OperatorRecord>> }

const skillBuffIdCache = new WeakMap<readonly OperatorSkill[], ReadonlySet<string>>()

function hasSkillInList(skills: readonly OperatorSkill[], buffId: string): boolean {
  const len = skills.length
  if (len <= 4) {
    for (let i = 0; i < len; i++) {
      if (skills[i]!.buffId === buffId) return true
    }
    return false
  }
  let set = skillBuffIdCache.get(skills)
  if (!set) {
    const built = new Set<string>()
    for (let i = 0; i < len; i++) built.add(skills[i]!.buffId)
    skillBuffIdCache.set(skills, built)
    set = built
  }
  return set.has(buffId)
}

/** Per-calculation snapshots: never mutate the shared maximum-skill catalog. */
export function inventoryOperatorRecords(inventory: OperatorInventory): Record<string, OperatorRecord> {
  const result: Record<string, OperatorRecord> = {}
  const list = inventory.operators
  for (let i = 0; i < list.length; i++) {
    const o = list[i]!
    result[o.charId] = { ...OPERATOR_MAP.get(o.charId)!, skills: o.skills }
  }
  return result
}

export function operatorFor(context: OperatorContext, id: string): OperatorRecord | undefined {
  const records = context.operatorRecords
  if (records !== undefined) {
    const rec = records[id]
    if (rec !== undefined) return rec
  }
  return OPERATOR_MAP.get(id)
}

export function hasOperatorSkill(context: OperatorContext, id: string, buffId: string): boolean {
  const op = operatorFor(context, id)
  return op !== undefined && hasSkillInList(op.skills, buffId)
}

export function runOrderSkillRank(context: OperatorContext, id: string, kind: 'proviso' | 'tequila'): 0 | 1 | 2 {
  const op = operatorFor(context, id)
  if (!op) return 0
  if (kind === 'proviso') {
    if (hasSkillInList(op.skills, 'trade_ord_against[010]')) return 2
    return hasSkillInList(op.skills, 'trade_ord_against[000]') ? 1 : 0
  }
  if (hasSkillInList(op.skills, 'trade_ord_long[010]')) return 2
  return hasSkillInList(op.skills, 'trade_ord_long[000]') ? 1 : 0
}
