import { describe, expect, it } from 'vitest'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { compileOperatorInventory, fullCatalogIdleInventory } from '../domain/operatorInventory'
import { DEFAULT_PRODUCTION_WEIGHTS } from '../domain/productionWeights'
import type { MowerSlot } from '../domain/roster'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { validateScheduleInventory } from '../scheduler/inventoryValidation'
import { createDefaultWorkspace } from '../workbench/defaults'
import { formedCombinationSignatures, preservesFormedCombinations } from './combinationIntegrity'
import { applyGeneratedWarmupPolicy } from './generatedWarmupPolicy'
import { generateHighQualityProposals as generate } from './highQualityProposals'
import { validatePhysicalRoster } from './rosterDraft'

const slot = (name: string, groupId: string | null, ...relief: string[]): MowerSlot => ({
  occupant: { kind: 'operator', operatorId: id(name) }, groupId, replacements: relief.map(id),
})

function fixture() {
  const workspace = createDefaultWorkspace()
  const rooms = workspace.mainPlan.facilities
  for (const room of Object.values(rooms)) { room.level = 0; room.slots = [] }
  Object.assign(rooms.room_1_1, { level: 2, product: 'exp', slots: [
    slot('红云', 'capacity', '断罪者'), slot('稀音', 'capacity', 'Castle-3'),
  ] })
  Object.assign(rooms.room_1_2, { level: 2, product: 'gold', slots: [
    slot('砾', 'additive', '斑点'), slot('夜烟', 'additive', '白雪'),
  ] })
  Object.assign(rooms.room_1_3, { level: 3, slots: [slot('Lancet-2', null)] })
  rooms.dormitory_1.level = 5
  rooms.dormitory_1.slots = [slot('菲亚梅塔', null, '砾', '夜烟'), slot('杜林', null),
    ...Array.from({ length: 3 }, (): MowerSlot => ({ occupant: { kind: 'free' }, groupId: null, replacements: [] }))]
  workspace.mainPlan.conf.workaholic = [id('Lancet-2')]
  workspace.mainPlan.conf.custom_fiammetta_threshold = 0.43
  workspace.productionWeights = { ...DEFAULT_PRODUCTION_WEIGHTS }
  workspace.compatibility.unrecognizedFields.custom = { order: [1, 2] }
  const names = ['红云', '稀音', '断罪者', 'Castle-3', '砾', '夜烟', '斑点', '白雪', 'Lancet-2', '菲亚梅塔', '杜林', '桃金娘'].map(id)
  const inventory = compileOperatorInventory(fullCatalogIdleInventory().filter(entry => names.includes(entry.operator)))
  expect(applyGeneratedWarmupPolicy(workspace, inventory).valid).toBe(true)
  const userBase = structuredClone(workspace)
  for (const room of Object.values(userBase.mainPlan.facilities)) {
    room.slots = room.slots.map(() => ({ occupant: { kind: 'empty' }, groupId: null, replacements: [] }))
  }
  const options = { userBase, lockedOperators: new Set<string>(), lockedPositions: new Set<string>(),
    maxCandidates: 28, allowFreeCombinations: false }
  return { workspace, inventory, options }
}

describe('high-quality main plan neighborhood', () => {
  it('reaches a legal reversal only after generating a different charge list, without accepting either parent', () => {
    const input = fixture(), before = structuredClone(input)
    const { workspace, inventory, options } = input
    const { candidates } = generate(workspace, inventory, options)
    const changed = candidates.find(c => c.family === 'shift+recovery' && c.id.includes('room_1_2'))
    expect(changed?.workspace.mainPlan.facilities.room_1_2.slots[0]!.occupant).toEqual({ kind: 'operator', operatorId: id('斑点') })
    expect(changed?.workspace.mainPlan.facilities.dormitory_1.slots[0]!.replacements).not.toContain(id('砾'))
    expect(candidates.some(c => c.family === 'shift' && c.id.includes('room_1_2'))).toBe(false)
    expect(formedCombinationSignatures(workspace, inventory).size).toBeGreaterThan(0)
    for (const row of candidates) {
      const schedule = compileRosterSchedule(row.workspace)
      expect(schedule.diagnostics.filter(issue => issue.severity === 'error')).toEqual([])
      expect(validateScheduleInventory(schedule, inventory).valid).toBe(true)
      expect(validatePhysicalRoster(row.workspace)).toEqual([])
      expect(preservesFormedCombinations(workspace, row.workspace, inventory)).toBe(true)
      expect(row.workspace.productionWeights).toEqual(workspace.productionWeights)
      expect(row.workspace.mainPlan.conf).toEqual(workspace.mainPlan.conf)
      expect(row.workspace.compatibility).toEqual(workspace.compatibility)
    }
    expect(input).toEqual(before)
  })

  it('keeps deterministic unique states and spreads a small budget over distinct families', () => {
    const { workspace, inventory, options } = fixture()
    const all = generate(workspace, inventory, options).candidates
    expect(new Set(all.map(c => c.id)).size).toBe(all.length)
    expect(new Set([workspace, ...all.map(c => c.workspace)].map(w => JSON.stringify(w))).size).toBe(all.length + 1)
    const two = generate(workspace, inventory, { ...options, maxCandidates: 2 }).candidates
    expect(two).toEqual(all.slice(0, 2))
    expect(new Set(two.map(row => row.family)).size).toBe(2)
    expect(generate(workspace, inventory, { ...options, maxCandidates: 1 }).candidates).toEqual(all.slice(0, 1))
    expect(generate(workspace, inventory, { ...options, maxCandidates: 0 }).candidates).toEqual([])
    expect(generate(workspace, inventory, { ...options, maxCandidates: NaN }).diagnostics[0]?.code).toBe('HIGH_QUALITY_INVALID_LIMIT')
  })

  it('shares the proposal limit between contextual and free crews without re-emitting identical rosters', () => {
    const { workspace, inventory, options } = fixture()
    const room = workspace.mainPlan.facilities.room_1_2, original = options.userBase.mainPlan.facilities.room_1_2
    room.level = original.level = 3
    room.slots = [slot('克洛丝', null, '卡缇'), slot('砾', null, '夜烟'), slot('清流', null, '斑点')]
    original.slots.push({ occupant: { kind: 'empty' }, groupId: null, replacements: [] })
    workspace.mainPlan.facilities.dormitory_1.slots[0]!.replacements = [id('红云')]
    const names = new Set([...inventory.operators.map(actor => actor.charId), ...['克洛丝', '卡缇', '清流', '温蒂', '异客'].map(id)])
    const held = compileOperatorInventory(fullCatalogIdleInventory().filter(entry => names.has(entry.operator)))
    const restricted = generate(workspace, held, options).candidates
    expect(restricted.some(row => row.family === 'context')).toBe(true)
    expect(restricted.some(row => row.family.startsWith('crew'))).toBe(false)
    const allowed = generate(workspace, held, { ...options, allowFreeCombinations: true }).candidates
    expect(allowed.map(row => row.family)).toEqual(expect.arrayContaining(['context', 'crew', 'crew+recovery']))
    expect(new Set(allowed.map(row => JSON.stringify(row.workspace))).size).toBe(allowed.length)
    for (const row of allowed) expect(compileRosterSchedule(row.workspace).diagnostics.filter(issue => issue.severity === 'error')).toEqual([])
  })

  it('allows free rearrangements only for generated templates and keeps every user-supplied slot intact', () => {
    const { workspace, inventory, options } = fixture()
    expect(generate(workspace, inventory, options).candidates.some(row => row.family.startsWith('free'))).toBe(false)
    options.allowFreeCombinations = true
    const free = generate(workspace, inventory, options).candidates
    expect(free.some(row => row.family === 'free' && !preservesFormedCombinations(workspace, row.workspace, inventory))).toBe(true)
    expect(free.some(row => row.family === 'free+recovery')).toBe(true)
    const base = options.userBase.mainPlan.facilities
    base.room_1_1 = structuredClone(workspace.mainPlan.facilities.room_1_1)
    base.dormitory_1.slots[0] = structuredClone(workspace.mainPlan.facilities.dormitory_1.slots[0]!)
    const protectedRows = generate(workspace, inventory, options).candidates
    expect(protectedRows.length).toBeGreaterThan(0)
    for (const row of protectedRows) {
      expect(row.workspace.mainPlan.facilities.room_1_1).toEqual(base.room_1_1)
      expect(row.workspace.mainPlan.facilities.dormitory_1.slots[0]).toEqual(base.dormitory_1.slots[0])
    }
    base.dormitory_1.slots[0].replacements.reverse()
    expect(generate(workspace, inventory, options).candidates).toEqual([])
  })

  it('respects explicit locks on an ordinary relief, a position and a generated charge list', () => {
    const { workspace, inventory, options } = fixture()
    options.allowFreeCombinations = true
    options.lockedOperators.add('斑点')
    options.lockedOperators.add('菲亚梅塔')
    options.userBase.mainPlan.facilities.room_1_1.slots[0] = structuredClone(workspace.mainPlan.facilities.room_1_1.slots[0]!)
    options.lockedPositions.add('room_1_1_0')
    const { candidates } = generate(workspace, inventory, options)
    expect(candidates.length).toBeGreaterThan(0)
    for (const row of candidates) {
      for (const room of ['room_1_1', 'room_1_2', 'dormitory_1'] as const) {
        expect(row.workspace.mainPlan.facilities[room].slots[0]).toEqual(workspace.mainPlan.facilities[room].slots[0])
      }
    }
  })

  it('does not expand unowned references, conditional tables or an entirely locked roster', () => {
    const { workspace, inventory, options } = fixture()
    const missing = { ...inventory, operators: inventory.operators.filter(actor => actor.charId !== id('白雪')) }
    expect(generate(workspace, missing, options).candidates).toEqual([])
    expect(generate(workspace, inventory, { ...options, userBase: structuredClone(workspace) }).candidates).toEqual([])
    workspace.compatibility.backupPlans = [{ name: 'existing' }]
    expect(generate(workspace, inventory, options).candidates).toEqual([])
    expect(workspace.compatibility.backupPlans).toEqual([{ name: 'existing' }])
  })
})
