import { describe, expect, it } from 'vitest'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { compileOperatorInventory, fullCatalogIdleInventory } from '../domain/operatorInventory'
import type { MowerSlot, RosterWorkspace } from '../domain/roster'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { createDefaultWorkspace } from '../workbench/defaults'
import { enumerateChargeOrders } from './chargeOrderSearch'

const inventory = compileOperatorInventory(fullCatalogIdleInventory())
const names = ['砾', id('阿罗玛'), '槐琥', id('歌蕾蒂娅'), '阿米娅']
const slot = (operatorId: string, replacements: string[] = []): MowerSlot =>
  ({ occupant: { kind: 'operator', operatorId }, groupId: null, replacements })
const fia = (workspace: RosterWorkspace) => workspace.mainPlan.facilities.dormitory_1.slots[0]!

function fixture(count = 3) {
  const userBase = createDefaultWorkspace(), workspace = structuredClone(userBase)
  const { room_1_1, dormitory_1, central } = workspace.mainPlan.facilities
  names.forEach((actor, index) => {
    if (index < 3) room_1_1.slots[index] = slot(id(actor))
    else central.slots[index - 3] = slot(id(actor))
  })
  dormitory_1.slots[0] = slot('菲亚梅塔', names.slice(0, count))
  workspace.mainPlan.conf.rest_in_full = [id('砾')]
  workspace.mainPlan.conf.custom_threshold = 0.52
  workspace.droneCapacity = 190
  const options = { userBase, lockedPositions: new Set<string>(), lockedOperators: new Set<string>() }
  return { workspace, options, enumerate: (owned = inventory) => enumerateChargeOrders(workspace, owned, options) }
}

describe('fixed main-plan Fiammetta priorities', () => {
  it.each([[2, 2], [3, 6], [4, 24]] as const)('enumerates every order of %i targets, with the original first', (size, total) => {
    const { workspace, enumerate } = fixture(size)
    const original = structuredClone(workspace), candidates = enumerate()
    expect(candidates).toHaveLength(total)
    expect(new Set(candidates.map(c => c.id)).size).toBe(total)
    expect(candidates[0]!.workspace).toEqual(original)
    const compiled = new Set<string>()
    for (const candidate of candidates) {
      const targets = fia(candidate.workspace).replacements
      expect([...targets].sort()).toEqual([...fia(original).replacements].sort())
      const schedule = compileRosterSchedule(candidate.workspace)
      expect(schedule.fiammettaPolicies[0]!.orderedTargets).toEqual(targets.map(id))
      compiled.add(schedule.fiammettaPolicies[0]!.orderedTargets.join('|'))
      const restored = structuredClone(candidate.workspace)
      fia(restored).replacements = fia(original).replacements
      expect(restored).toEqual(original)
    }
    expect(compiled.size).toBe(total)
    candidates[0]!.workspace.mainPlan.conf.rest_in_full.length = 0
    expect(candidates[1]!.workspace.mainPlan.conf).toEqual(original.mainPlan.conf)
    expect(workspace).toEqual(original)
  })

  it.each([0, 1, 5])('does not truncate or expand a list of %i targets', size => {
    expect(fixture(size).enumerate()).toEqual([])
  })

  it.each(['Free', 'Current', '不存在', '菲亚梅塔', '杜林', id('砾')])('rejects invalid or repeated target %s', actor => {
    const { workspace, enumerate } = fixture()
    fia(workspace).replacements[1] = actor
    expect(enumerate()).toEqual([])
  })

  it('checks ownership and the actual unlocked exchange skill', () => {
    const { enumerate } = fixture()
    for (const excluded of ['菲亚梅塔', '阿罗玛']) {
      expect(enumerate({ ...inventory, operators: inventory.operators.filter(op => op.name !== excluded) })).toEqual([])
    }
    expect(enumerate({ ...inventory, valid: false })).toEqual([])
    expect(enumerate({ ...inventory, operators: inventory.operators.map(op =>
      op.name === '菲亚梅塔' ? { ...op, skills: [] } : op) })).toEqual([])
  })

  it('protects original resident lists even if an upstream proposal moved Fiammetta', () => {
    const { workspace, options, enumerate } = fixture()
    const dorm = options.userBase.mainPlan.facilities.dormitory_1
    dorm.slots[0] = structuredClone(fia(workspace))
    expect(enumerate()).toEqual([])
    dorm.slots.reverse()
    expect(enumerate()).toEqual([])
  })

  it('rejects changed locked references in a separate slot, including extra group columns', () => {
    const { workspace, options, enumerate } = fixture()
    const original = options.userBase.mainPlan.facilities.central
    original.slots[0] = structuredClone(workspace.mainPlan.facilities.central.slots[0]!)
    original.slots[0]!.groupBindings = [{ groupId: 'other', replacements: ['杜林'] }]
    options.lockedOperators.add(id('杜林'))
    expect(enumerate()).toEqual([])
  })

  it('retains an unchanged unrelated user lock, but never propagates modifications to it', () => {
    const { workspace, options, enumerate } = fixture()
    const original = options.userBase.mainPlan.facilities.central
    original.slots[0] = structuredClone(workspace.mainPlan.facilities.central.slots[0]!)
    options.lockedPositions.add('central:0')
    expect(enumerate()).toHaveLength(6)
    original.slots[0]!.replacements = [id('杜林')]
    expect(enumerate()).toEqual([])
  })

  const blocked: Record<string, (input: ReturnType<typeof fixture>) => void> = {
    'a locked charging slot': ({ options }) => options.lockedPositions.add('dormitory_1:0'),
    'a locked Fiammetta': ({ options }) => options.lockedOperators.add('菲亚梅塔'),
    'a locked target': ({ options }) => options.lockedOperators.add(id('砾')),
    'a preexisting reference': ({ options }) => { fia(options.userBase).replacements = ['杜林'] },
    'a backup plan': ({ workspace }) => workspace.compatibility.backupPlans.push({}),
    'a removed original backup plan': ({ options }) => options.userBase.compatibility.backupPlans.push({}),
    'multiple tables': ({ workspace }) => { workspace.compatibility.otherPlans.plan2 = {} },
    'an unresolved occupant': ({ workspace }) => { workspace.mainPlan.facilities.central.slots[3]!.occupant = { kind: 'current' } },
    'an original Current': ({ options }) => { fia(options.userBase).occupant = { kind: 'current' } },
    'a duplicate primary': ({ workspace }) => { workspace.mainPlan.facilities.central.slots[3] = slot('砾') },
    'a duplicate Fiammetta': ({ workspace }) => { workspace.mainPlan.facilities.dormitory_2.slots[0] = slot(id('菲亚梅塔')) },
    'a duplicate in an unbuilt room': ({ workspace }) => {
      const other = workspace.mainPlan.facilities.dormitory_2
      other.level = 0
      other.slots[0] = slot(id('菲亚梅塔'))
    },
    'a permanent target': ({ workspace }) => { workspace.mainPlan.conf.workaholic = [id('砾')] },
    'an inactive charging room': ({ workspace }) => { workspace.mainPlan.facilities.dormitory_1.level = 0 },
    'a group binding': ({ workspace }) => { fia(workspace).groupBindings = [{ groupId: 'x', replacements: ['杜林'] }] },
    'the second bed': ({ workspace }) => {
      const beds = workspace.mainPlan.facilities.dormitory_1.slots
      ;[beds[0], beds[1]] = [beds[1]!, beds[0]!]
    },
    'a dormitory target': ({ workspace }) => {
      workspace.mainPlan.facilities.dormitory_2.slots[0] = slot('杜林')
      fia(workspace).replacements[0] = id('杜林')
    },
  }
  it.each(Object.entries(blocked))('skips %s', (_, change) => {
    const input = fixture()
    change(input)
    expect(input.enumerate()).toEqual([])
  })
})
