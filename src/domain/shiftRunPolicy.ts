import { OPERATOR_MAP } from './operators'
import { resolveOperatorCharId as id } from './operatorIdentifiers'
import type { MowerFacilityType, MowerSlot } from './roster'

// ArkMowers alpha 50e58583, utils/operators.py TRADE_ORDER_AGENTS.
const MOWER_RUN_ORDER_NAMES = ['但书', '龙舌兰', '佩佩', '可露希尔'] as const
export const TRADE_RUN_ORDER_NAMES = [...MOWER_RUN_ORDER_NAMES, 'U-Official'] as const
const nativeRunners = new Set<string>(MOWER_RUN_ORDER_NAMES)
const tradeRunners = new Set<string>(TRADE_RUN_ORDER_NAMES)

/** These operators cannot be the only ordinary relief in any Mower facility. */
export function isMowerRunOrderOperator(idOrName: string): boolean {
  return nativeRunners.has(OPERATOR_MAP.get(idOrName)?.name ?? idOrName)
}

/** Existing imported assignments stay editable. Automated moves cannot add
 * physical runner jobs. In trade lists a runner is a marker for orders. */
export function addsPhysicalMowerRunner(before: MowerSlot | undefined, after: MowerSlot, type: MowerFacilityType): boolean {
  const main = after.occupant
  if (main.kind === 'operator' && isMowerRunOrderOperator(main.operatorId) &&
      (before?.occupant.kind !== 'operator' || id(before.occupant.operatorId) !== id(main.operatorId))) return true
  if (type === 'trading') return false
  const addsRunner = (next: string[], prior?: string[]) => next.some(name =>
    isMowerRunOrderOperator(name) && !prior?.some(ref => id(ref) === id(name)))
  return addsRunner(after.replacements, before?.replacements) ||
    !!after.groupBindings?.some((binding, i) => addsRunner(binding.replacements, before?.groupBindings?.[i]?.replacements))
}

/** Trade replacement candidates; U-Official extends the pinned Mower list for this app. */
export function isTradeRunOrderOperator(idOrName: string): boolean {
  return tradeRunners.has(OPERATOR_MAP.get(idOrName)?.name ?? idOrName)
}
