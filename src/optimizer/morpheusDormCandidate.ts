import { facilityCapacity } from '../domain/facilities'
import { inventoryOperatorRecords } from '../domain/operatorContext'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import type { OperatorInventory } from '../domain/operatorInventory'
import type { MowerFacility, MowerSlot, RosterWorkspace } from '../domain/roster'
import { minimumFreeDormBeds } from '../scheduler/smartDormitoryPolicy'
import { hasDormKeeper } from '../workbench/facilityState'
import { isSelfOnlyProductionFallback, productionWorkspaceHourlyScore, singletonTheory } from './productionSingletons'
import { projectRosterConfig } from './rosterProjection'

const iris = 'char_338_iris'
const morpheus = 'char_4152_morphs'

interface Position { room: MowerFacility; slot: MowerSlot; index: number }
const isFree = (slot: MowerSlot) => slot.occupant.kind === 'empty' || slot.occupant.kind === 'free'

function fixed(position: Position, locked: ReadonlySet<string>): boolean {
  const { slot, index, room } = position
  return locked.has(`${room.roomId}:${index}`) || !!slot.groupId || !!slot.groupBindings?.length ||
    slot.dormitoryResident !== undefined || !!Object.keys(slot.metadata ?? {}).length
}

function higherDorm(workspace: RosterWorkspace, beds: Position[], source: Position | undefined,
  records: ReturnType<typeof inventoryOperatorRecords>, reserved: Set<string>, lockedPositions: ReadonlySet<string>,
  lockedOperators: ReadonlySet<string>): RosterWorkspace | undefined {
  if (workspace.mainPlan.conf.disable_auto_dorm_keeper || lockedOperators.has(iris) || reserved.has(iris) ||
    (source && (fixed(source, lockedPositions) || source.slot.replacements.length))) return
  const spare = beds.filter(({ slot }) => isFree(slot)).length > minimumFreeDormBeds(workspace)
  const options = beds.filter(position => position.room.level > (source?.room.level ?? 0) &&
    !fixed(position, lockedPositions) && position.slot.replacements.length === 0)
  const targets = options.filter(({ slot }) => {
    if (isFree(slot)) return source !== undefined || spare
    if (slot.occupant.kind !== 'operator') return false
    const resident = id(slot.occupant.operatorId)
    if (lockedOperators.has(resident) || reserved.has(resident)) return false
    const skills = records[resident]?.skills.filter(skill => skill.roomType === 'DORMITORY')
    if (skills?.length !== 1 || !/^dorm_rec_all\[\d+\]$/.test(skills[0]!.buffId)) return false
    const rate = skills[0]!.description.match(/每小时恢复\+([\d.]+)/)
    return rate !== null && Number(rate[1]) <= 0.1
  }).sort((a, b) => b.room.level - a.room.level || Number(isFree(a.slot)) - Number(isFree(b.slot)))
  for (const target of targets) {
    const draft = structuredClone(workspace)
    if (source) {
      const oldDorm = draft.mainPlan.facilities[source.room.roomId]
      oldDorm.slots[source.index]!.occupant = { ...target.slot.occupant }
      if (!hasDormKeeper(oldDorm)) continue
    }
    draft.mainPlan.facilities[target.room.roomId].slots[target.index]!.occupant = { kind: 'operator', operatorId: iris }
    return draft
  }
}

/** Compare one dream-assisted proposal with the generator's original whole-base shift. */
export function proposeMorpheusDormKeeper(
  workspace: RosterWorkspace, inventory: OperatorInventory,
  lockedPositions: ReadonlySet<string>, lockedOperators: ReadonlySet<string>,
): RosterWorkspace | undefined {
  const promoted = inventory.operators.find(operator => operator.charId === morpheus)
  const provider = inventory.operators.find(operator => operator.charId === iris)
  if (!promoted?.skills.some(skill => skill.buffId === 'trade_ord_spd&limit&bd[002]') ||
    !provider?.skills.some(skill => skill.buffId === 'dorm_rec_bd_n1_n2[000]')) return
  const positions = Object.values(workspace.mainPlan.facilities).flatMap(room =>
    room.slots.slice(0, facilityCapacity(room.type, room.level)).map((slot, index) => ({ room, slot, index })))
  const occupied = (operator: string) => positions.find(({ slot }) =>
    slot.occupant.kind === 'operator' && id(slot.occupant.operatorId) === operator)
  const source = occupied(iris), post = occupied(morpheus)
  const reserved = new Set(positions.flatMap(({ slot }) => [
    ...slot.replacements, ...(slot.groupBindings ?? []).flatMap(binding => binding.replacements),
  ]).map(id))
  if ((source && source.room.type !== 'dormitory') || (post && post.room.type !== 'trading') ||
    (!source && (reserved.has(iris) || lockedOperators.has(iris))) ||
    (!post && (reserved.has(morpheus) || lockedOperators.has(morpheus)))) return

  const records = inventoryOperatorRecords(inventory)
  const moved = higherDorm(workspace, positions.filter(p => p.room.type === 'dormitory'), source, records, reserved, lockedPositions, lockedOperators)
  const tradeTargets = post ? [post] : positions.filter(position => {
    const { room, slot } = position
    if (room.type !== 'trading' || slot.occupant.kind !== 'operator' || fixed(position, lockedPositions)) return false
    const current = id(slot.occupant.operatorId)
    return !lockedOperators.has(current) && !reserved.has(current) && isSelfOnlyProductionFallback(records[current]?.skills ?? [], 'trading')
  })
  // An existing dream source can also rerank ordinary traders chosen before the dorm was staffed.
  const seatings = [...(moved ? [moved] : []), ...(!post && source ? [workspace] : [])]
  if (!seatings.length || !tradeTargets.length) return
  const skillBonus = (candidate: RosterWorkspace, target: Position) => {
    const config = projectRosterConfig(candidate)
    config.operatorRecords = records
    return singletonTheory(config, target.room.roomId, morpheus)
  }
  const before = post ? skillBonus(workspace, post) : 25
  if (before === undefined) return
  const initialScore = productionWorkspaceHourlyScore(workspace, inventory)
  let bestScore = initialScore ?? -Infinity, best: RosterWorkspace | undefined
  for (const seating of seatings) {
    for (const target of tradeTargets) {
      const candidate = post ? seating : structuredClone(seating)
      if (!post) candidate.mainPlan.facilities[target.room.roomId].slots[target.index]!.occupant = { kind: 'operator', operatorId: morpheus }
      // Shamare can clear a personal skill even when Iris supplies dream layers.
      if ((skillBonus(candidate, target) ?? 0) <= before) continue
      const score = productionWorkspaceHourlyScore(candidate, inventory)
      if (score !== undefined && score > bestScore) {
        bestScore = score
        best = candidate
      }
    }
  }
  return best
}
