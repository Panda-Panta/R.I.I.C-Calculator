import { expect, it } from 'vitest'
import { createRosterRuntime } from './rosterRuntime'
import { activeMoraleRatesCache, createActiveMoraleDerivatives, createIndexedMoraleScratch } from './rosterMorale'

function fixture() {
  const state = createRosterRuntime({
    positions: [
      {id: 'work', roomId: 'room_1_1', primary: 'A', candidates: ['B']},
      {id: 'fixed', roomId: 'dormitory_1', primary: 'C', candidates: [], dormitory: true},
      {id: 'recycle', roomId: 'recycle', primary: 'D', candidates: []},
    ],
    beds: [{id: 'bed', roomId: 'dormitory_1', vip: false}],
    fiammetta: {operatorId: 'Fia', orderedTargets: []},
    initialMorale: {A: 12, B: 0, C: 24, D: 18, Fia: 5},
  })
  const keys = Object.keys(state.morale)
  const values = keys.map(key => state.morale[key]!)
  const scratch = createIndexedMoraleScratch(keys, new Map(keys.map((key, i) => [key, i])), values)
  return {state, keys, scratch, work: {A: 1, B: 0, D: -0.2}, recovery: {A: 2, B: 3, C: 4, Fia: 5}}
}

it('keeps active order, zero rates and earlier split endpoints across overlapping bed and workplace transfers', () => {
  const {state, scratch, keys, work, recovery} = fixture()
  const compare = (generation: number) => {
    const reference = createActiveMoraleDerivatives(state, work, recovery, keys, true)
    const actual = scratch.fill(state, work, recovery, generation)
    const active = activeMoraleRatesCache.get(actual)!
    expect(active).toEqual(activeMoraleRatesCache.get(reference))
    expect(active.ids.map((_, i) => keys[scratch.advance[i]!])).toEqual(active.ids)
    for (const key of keys) expect(actual[key]).toBe(reference[key])
    const moving = active.ids.map((id, i) => state.morale[id] === (active.rates[i]! < 0 ? 0 : 24) ? -1 : i)
    expect([...scratch.moving.index.slice(0, scratch.moving.count)]).toEqual(moving.filter(i => i >= 0))
    return active
  }
  const first = compare(1)
  for (const name of ['A', 'B', 'Fia', 'C', 'A', 'unknown']) {
    state.bedOccupants.bed = name
    recovery.C += 0.25
    compare(1)
  }
  state.occupants.work = 'B'
  work.D = 1
  compare(2)
  state.bedOccupants.bed = 'B'
  compare(2)
  delete state.bedOccupants.bed
  compare(2)
  expect(first).toEqual({ids: ['A', 'C', 'D'], rates: [-1, 4, 0.2], unsnappedZeroIds: []})
})

it('checks a previously hidden non-finite work rate as soon as the bed is vacated and rereads mutable inputs', () => {
  const {state, scratch, work, recovery} = fixture()
  work.A = NaN
  state.bedOccupants.bed = 'A'
  expect(scratch.fill(state, work, recovery, 1).A).toBe(2)
  delete state.bedOccupants.bed
  expect(() => scratch.fill(state, work, recovery, 1)).toThrow('Non-finite morale rate: A')
  work.A = 2
  expect(scratch.fill(state, work, recovery).A).toBe(-2)
  work.A = 0
  expect(scratch.fill(state, work, recovery).A).toBe(0)
  work.A = Infinity
  expect(() => scratch.fill(state, work, recovery)).toThrow('Non-finite morale rate: A')
})
