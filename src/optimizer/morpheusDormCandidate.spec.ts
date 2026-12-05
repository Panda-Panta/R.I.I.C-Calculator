import { describe, expect, it } from 'vitest'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { compileOperatorInventory, fullCatalogIdleInventory, type OwnedOperatorInput } from '../domain/operatorInventory'
import type { MowerSlot } from '../domain/roster'
import { createDefaultWorkspace } from '../workbench/defaults'
import { proposeMorpheusDormKeeper } from './morpheusDormCandidate'
import { runSmartRoster } from './smartRoster'

const iris = id('爱丽丝'), morpheus = id('莫菲丝')
const free = (): MowerSlot => ({ occupant: { kind: 'free' }, groupId: null, replacements: [] })
const worker = (name: string, backups: string[] = []): MowerSlot => ({
  occupant: { kind: 'operator', operatorId: id(name) }, groupId: null, replacements: backups.map(id),
})
const entries = fullCatalogIdleInventory().filter(e =>
  ['莫菲丝', '爱丽丝', '能天使', '空弦', '雷蛇', '格雷伊', '杜林', '月见夜', '梓兰', '夜莺', '闪灵', '巫恋', '古米'].map(id).includes(e.operator))
const owned = (players: OwnedOperatorInput[] = entries) => compileOperatorInventory(players)
const unlocked = new Set<string>()
function layout() {
  const w = createDefaultWorkspace()
  for (const room of Object.values(w.mainPlan.facilities)) { room.level = 0; room.slots = [] }
  Object.assign(w.mainPlan.facilities.room_3_1, { level: 1, slots: [worker('莫菲丝', ['月见夜'])] })
  Object.assign(w.mainPlan.facilities.room_3_3, { level: 3, slots: [worker('雷蛇', ['格雷伊'])] })
  Object.assign(w.mainPlan.facilities.dormitory_1, { level: 5, slots: Array.from({ length: 5 }, free) })
  return w
}
const propose = (w: ReturnType<typeof layout>, inventory = owned(), seats = unlocked, operators = unlocked) =>
  proposeMorpheusDormKeeper(w, inventory, seats, operators)

describe('dream-assisted auto staffing', () => {
  it('compares an extra bed with the untouched strong dorm keeper and preserves trade backups', () => {
    const w = layout(), dorm = w.mainPlan.facilities.dormitory_1
    dorm.slots[0] = worker('杜林')
    const next = propose(w)!, beds = next.mainPlan.facilities.dormitory_1.slots
    expect(beds[0]).toEqual(dorm.slots[0])
    expect(beds[1]).toEqual(worker('爱丽丝'))
    expect(next.mainPlan.facilities.room_3_1).toEqual(w.mainPlan.facilities.room_3_1)
    expect(dorm.slots[1]).toEqual(free())
    dorm.slots[1] = worker('闪灵'); dorm.slots[2] = worker('古米')
    expect(propose(w)).toBeUndefined() // two remaining recovery beds
    dorm.slots[2] = worker('夜莺')
    const lowNightingale = owned(entries.map(e => e.operator === id('夜莺') ? { ...e, elitePhase: 0, level: 1 } : e))
    const swapped = propose(w, lowNightingale)!.mainPlan.facilities.dormitory_1.slots
    expect(swapped.slice(0, 3)).toEqual([worker('杜林'), worker('闪灵'), worker('爱丽丝')])
    expect(swapped.slice(3)).toEqual([free(), free()])
  })

  it('moves an unbound Iris uphill while preserving a keeper in both dorms, locks and dynamic beds', () => {
    const w = layout(), high = w.mainPlan.facilities.dormitory_1, low = w.mainPlan.facilities.dormitory_2
    high.slots[0] = worker('杜林')
    high.slots[1]!.dormitoryResident = false
    Object.assign(low, { level: 1, slots: [worker('爱丽丝'), worker('闪灵'), free(), free(), free()] })
    const seats = new Set(['dormitory_1:2'])
    const next = propose(w, owned(), seats)!
    expect(next.mainPlan.facilities.dormitory_1.slots.map(slot => slot.occupant))
      .toEqual([worker('杜林'), free(), free(), worker('爱丽丝'), free()].map(slot => slot.occupant))
    expect(next.mainPlan.facilities.dormitory_2.slots.slice(0, 2)).toEqual([free(), worker('闪灵')])
    expect(propose(w, owned(), new Set(['dormitory_2:0']))).toBeUndefined()
    expect(propose(w, owned(), unlocked, new Set([iris]))).toBeUndefined()
    low.slots[1] = free()
    expect(propose(w)).toBeUndefined() // moving the last identifiable keeper would erase the exported room
  })

  it('requires the unlocked skills, a real local efficiency gain and available staff', () => {
    const w = layout(), post = w.mainPlan.facilities.room_3_1
    expect(propose(w, owned(entries.filter(e => e.operator !== iris)))).toBeUndefined()
    for (const phase of [0, 1] as const) {
      expect(propose(w, owned(entries.map(e => e.operator === morpheus ? { ...e, elitePhase: phase, level: 1 } : e)))).toBeUndefined()
    }
    w.mainPlan.conf.disable_auto_dorm_keeper = true
    expect(propose(w)).toBeUndefined()
    w.mainPlan.conf.disable_auto_dorm_keeper = false
    post.slots[0]!.groupBindings = [{ groupId: '晚班', replacements: ['爱丽丝'] }]
    expect(propose(w)).toBeUndefined()
    delete post.slots[0]!.groupBindings
    post.slots[0]!.replacements.push(iris)
    expect(propose(w)).toBeUndefined()
    post.slots[0]!.replacements.pop()
    post.level = 2; post.slots.push(worker('巫恋'))
    expect(propose(w)).toBeUndefined()
    post.slots.pop(); post.level = 1
    w.mainPlan.facilities.room_3_3.slots = [worker('爱丽丝')]
    expect(propose(w)).toBeUndefined()
  })

  it('leaves locked or bound traders and Morpheus on backup intact', () => {
    const w = layout(), station = w.mainPlan.facilities.room_3_1
    station.slots = [worker('能天使', ['月见夜'])]
    w.mainPlan.facilities.dormitory_1.slots[0] = worker('爱丽丝')
    expect(propose(w, owned(), new Set(['room_3_1:0']))).toBeUndefined()
    expect(propose(w, owned(), unlocked, new Set([id('能天使')]))).toBeUndefined()
    station.slots[0]!.groupId = '一组'
    expect(propose(w)).toBeUndefined()
    station.slots[0]!.groupId = null
    station.slots[0]!.replacements.push(morpheus)
    expect(propose(w)).toBeUndefined()
  })

  it('reranks the ordinary trade seat after the empty dorm is automatically staffed, then simulates both complete rosters', () => {
    const w = layout(), empty = (): MowerSlot => ({ ...free(), occupant: { kind: 'empty' } })
    w.mainPlan.facilities.room_3_1.slots = [empty()]
    w.mainPlan.facilities.dormitory_1.slots = Array.from({ length: 5 }, empty)
    const pool = entries.filter(e => !['夜莺', '闪灵', '巫恋', '古米'].map(id).includes(e.operator))
    const result = runSmartRoster(w, pool, { seed: 42, simulationWarmupHours: 24, simulationSampleHours: 72, droneTarget: 'none' })
    expect(result.status).toBe('draft')
    const verified = result.phases.simulation!.candidates.map(candidate => ({
      main: candidate.workspace.mainPlan.facilities.room_3_1.slots[0]!.occupant, score: candidate.simScore,
    }))
    expect(verified.find(c => c.main.kind === 'operator' && c.main.operatorId === id('能天使'))?.score).toBeCloseTo(2733.333333)
    expect(verified.find(c => c.main.kind === 'operator' && c.main.operatorId === morpheus)?.score).toBeCloseTo(2800)
    expect(result.workspace!.mainPlan.facilities.room_3_1.slots[0]).toEqual(worker('莫菲丝', ['月见夜']))
    expect(result.workspace!.mainPlan.facilities.room_3_3).toEqual(w.mainPlan.facilities.room_3_3)
  })
})
