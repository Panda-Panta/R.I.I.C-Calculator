import { describe, expect, it } from 'vitest'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { compileOperatorInventory, fullCatalogIdleInventory } from '../domain/operatorInventory'
import type { MowerSlot, RosterWorkspace } from '../domain/roster'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { compiledScheduleToRuntimeConfig } from '../scheduler/scheduleAdapter'
import { createDefaultWorkspace } from '../workbench/defaults'
import { generateHighQualityRecovery as generate } from './highQualityRecovery'
import { validatePhysicalRoster } from './rosterDraft'

const inventory = compileOperatorInventory(fullCatalogIdleInventory())
const slot = (actor: string, groupId: string | null, ...relief: string[]): MowerSlot =>
  ({ occupant: { kind: 'operator', operatorId: id(actor) }, groupId, replacements: relief.map(id) })
const members = ['多萝西', '娜斯提', '白面鸮', '赫默', '伊芙利特', '梅尔'].map(id)
const charge = (work: RosterWorkspace) => work.mainPlan.facilities.dormitory_1.slots[0]!
const trading = (work: RosterWorkspace) => work.mainPlan.facilities.room_3_1.slots[0]!

function fixture() {
  const userBase = createDefaultWorkspace()
  const workspace = structuredClone(userBase)
  const rooms = workspace.mainPlan.facilities
  const group = members.map((actor, i) => slot(actor, 'rhine', ['斑点', '清流', '红云', '温蒂', '梓兰', '红豆'][i]!))
  rooms.room_1_1.slots = group.slice(0, 3)
  rooms.factory.slots = group.slice(3, 4)
  rooms.train.slots = group.slice(4)
  rooms.room_1_2.slots[0] = slot('砾', null, '夜烟')
  rooms.room_1_2.slots[1] = slot('槐琥', null, '稀音')
  rooms.room_3_1.slots[0] = slot('能天使', null, '佩佩', '芬', '空爆')
  for (const room of [rooms.dormitory_1, rooms.dormitory_2]) {
    room.slots = Array.from({ length: 5 }, () => ({ occupant: { kind: 'free' }, groupId: null, replacements: [] }))
  }
  rooms.dormitory_1.slots[0] = slot('菲亚梅塔', null, '砾', '槐琥')
  workspace.mainPlan.conf.custom_fiammetta_threshold = 0.64
  workspace.droneCapacity = 180
  const options = { userBase, lockedPositions: new Set<string>(), lockedOperators: new Set<string>() }
  const runtime = compiledScheduleToRuntimeConfig(compileRosterSchedule(workspace))
  const deferred = runtime.positions.filter(p => p.group === 'rhine').map(p => p.primary)
  const hints = { deferred: [deferred], fatigued: ['梅尔'], unverifiedPepe: false }
  return { workspace, options, hints, run: (owned = inventory) => generate(workspace, owned, options, hints) }
}

describe('recovery proposals after a failed simulation', () => {
  it('starts with the whole deferred group in main-plan order, then tries fatigue priority', () => {
    const { workspace, hints, options, run } = fixture()
    const before = structuredClone({ workspace, options, hints })
    expect(hints.deferred[0]).toEqual([...members.slice(3), ...members.slice(0, 3)])
    const rows = run()
    expect(rows.map(r => charge(r.workspace).replacements)).toEqual([
      members, [id('梅尔'), ...members.slice(0, 5)], [id('梅尔')],
    ])
    for (const row of rows) {
      expect(validatePhysicalRoster(row.workspace)).toEqual([])
      expect(compileRosterSchedule(row.workspace).diagnostics.filter(d => d.severity === 'error')).toEqual([])
      const restored = structuredClone(row.workspace)
      charge(restored).replacements = [...charge(workspace).replacements]
      expect(restored).toEqual(workspace)
    }
    expect({ workspace, options, hints }).toEqual(before)
  })

  it('tries the combined change before both separate changes and preserves all other fields', () => {
    const { workspace, hints, run } = fixture()
    hints.unverifiedPepe = true
    const combined = structuredClone(workspace)
    trading(combined).replacements = ['芬', '空爆'].map(id)
    const runnerOnly = structuredClone(combined)
    charge(combined).replacements = members
    const chargeOnly = structuredClone(workspace)
    charge(chargeOnly).replacements = members
    const rows = run()
    expect(rows.slice(0, 3).map(c => c.workspace)).toEqual([combined, runnerOnly, chargeOnly])
    expect(rows.length).toBeLessThanOrEqual(4)
    expect(new Set(rows.map(c => c.id)).size).toBe(rows.length)
    expect(new Set(rows.map(c => JSON.stringify(c.workspace))).size).toBe(rows.length)
    expect(trading(workspace).replacements).toEqual(['佩佩', '芬', '空爆'].map(id))
  })

  it('does not emit the seed or duplicate and aliased hints', () => {
    const { hints, run } = fixture()
    hints.deferred = [['砾', '槐琥'], ['砾', id('砾')], ['砾']]
    hints.fatigued = ['砾', id('砾')]
    expect(run().map(c => charge(c.workspace).replacements)).toEqual([[id('砾')]])
  })

  it('supports an independent runner repair for a fixed user charge list', () => {
    const { workspace, options, hints, run } = fixture()
    options.userBase.mainPlan.facilities.dormitory_1.slots[0] = structuredClone(charge(workspace))
    hints.unverifiedPepe = true
    const expected = structuredClone(workspace)
    trading(expected).replacements.shift()
    expect(run().map(row => row.workspace)).toEqual([expected])
  })

  it('ignores stale, substitute-only, unowned, auxiliary and permanent targets', () => {
    const { workspace, hints, run } = fixture()
    hints.deferred = []
    hints.fatigued = ['不存在', '梓兰', '菲亚梅塔', '砾', '闪灵']
    workspace.mainPlan.conf.workaholic = [id('砾')]
    workspace.mainPlan.facilities.train.slots[0] = slot('闪灵', null)
    expect(run()).toEqual([])
    hints.fatigued.push('槐琥')
    expect(run().map(row => charge(row.workspace).replacements)).toEqual([[id('槐琥')]])
    expect(run({ ...inventory, operators: inventory.operators.filter(op => op.name !== '槐琥') })).toEqual([])
  })

  const blocks: Record<string, (data: ReturnType<typeof fixture>) => void> = {
    'user list': ({ workspace, options }) => { options.userBase.mainPlan.facilities.dormitory_1.slots[0] = structuredClone(charge(workspace)) },
    'slot lock': ({ options }) => options.lockedPositions.add('dormitory_1:0'),
    'locked reference': ({ options }) => options.lockedOperators.add('砾'),
    'locked Fiammetta': ({ options }) => options.lockedOperators.add('菲亚梅塔'),
    'locked deferred member': ({ options }) => options.lockedOperators.add('梅尔'),
    'original partial replacement': ({ options }) => { charge(options.userBase).replacements = ['梅尔'] },
    'altered original operator': ({ options }) => { options.userBase.mainPlan.facilities.central.slots[0] = slot('阿米娅', null) },
    'original backup': ({ options }) => options.userBase.compatibility.backupPlans.push({}),
    'current placeholder': ({ workspace }) => { workspace.mainPlan.facilities.central.slots[1]!.occupant = { kind: 'current' } },
    'no evidence': ({ hints }) => { hints.deferred = []; hints.fatigued = [] },
  }
  it.each(Object.entries(blocks))('does not change the charge policy with %s', (_, modify) => {
    const input = fixture()
    modify(input)
    expect(input.run()).toEqual([])
  })

  const runnerLocks: Record<string, (data: ReturnType<typeof fixture>) => void> = {
    'user replacements': ({ options }) => { trading(options.userBase).replacements = ['芬'] },
    'locked runner': ({ options }) => options.lockedOperators.add('佩佩'),
    'locked co-replacement': ({ options }) => options.lockedOperators.add('芬'),
    'locked main': ({ options }) => options.lockedOperators.add('能天使'),
    'locked position': ({ options }) => options.lockedPositions.add('room_3_1_0'),
    'user main': ({ options, workspace }) => { options.userBase.mainPlan.facilities.room_3_1.slots[0] = structuredClone(trading(workspace)) },
    'other facility': ({ workspace }) => {
      trading(workspace).replacements.shift()
      workspace.mainPlan.facilities.room_1_2.slots[0]!.replacements.push(id('佩佩'))
    },
  }
  it.each(Object.entries(runnerLocks))('keeps Pepe when there is a %s', (_, modify) => {
    const input = fixture()
    Object.assign(input.hints, { deferred: [], fatigued: [], unverifiedPepe: true })
    modify(input)
    expect(input.run()).toEqual([])
  })
})
