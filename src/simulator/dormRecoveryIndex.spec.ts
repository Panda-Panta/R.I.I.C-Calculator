import { expect, it } from 'vitest'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { inventoryOperatorRecords } from '../domain/operatorContext'
import { compileOperatorInventory } from '../domain/operatorInventory'
import { DORM_POWER, DORM_PROFESSION, DORM_TIRED_18, DORM_TIRED_20 } from '../engine/dormitoryRecovery'
import { eligibleSingleRecoveryTargets } from '../engine/singleRecoveryEligibility'
import { createDormRecoveryIndex, fillSingleRecoveryCandidates } from './dormRecoveryIndex'

const wandering = new Set(['纯烬艾雅法拉', '蜜莓'].map(id))
const sui = new Set(['夕', '令'].map(id))

it('matches the skill predicate for every full-bed combination, including ties and ineligible providers', () => {
  const index = createDormRecoveryIndex({}, wandering, sui, true)
  const ids = ['闪灵', '芬', '菲亚梅塔', '深靛', '香草'].map(id)
  index.sync([ids])
  const room = index.rooms[0]!
  expect(room.providers).toEqual(['闪灵', '深靛'].map(id))
  const candidates: string[] = []
  for (let bits = 0; bits < 32; bits++) {
    const morale: Record<string, number> = {}
    let bands = 0
    for (let i = 0; i < ids.length; i++) {
      const unfinished = bits & (1 << i)
      morale[ids[i]!] = unfinished ? 18 : 24 - 1e-8
      bands |= (unfinished ? 7 : 0) << (3 * i)
    }
    for (const provider of room.providers) {
      const expected = eligibleSingleRecoveryTargets(room.operators, provider, name => morale[name]!)
      expect(fillSingleRecoveryCandidates(room, provider, bands, morale, candidates)).toBe(expected.length)
      expect(candidates).toEqual(expected.map(op => op.charId))
    }
  }
})

it('rebuilds changed rooms and uses the skill stage of this simulation', () => {
  const first = ['刺玫', '撷英调香师', '纯烬艾雅法拉', '令'].map(id)
  const second = ['流明', '蜜莓', '夕'].map(id)
  const high = createDormRecoveryIndex({}, wandering, sui, true)
  high.sync([first, second])
  const previous = high.rooms[0]
  expect(previous).toMatchObject({
    tiredMask: DORM_TIRED_18 | DORM_TIRED_20, globalMask: DORM_PROFESSION,
    wandering: [id('纯烬艾雅法拉')], sui: [id('令')],
  })
  expect(high.rooms[1]).toMatchObject({globalMask: DORM_POWER, wandering: [id('蜜莓')], sui: [id('夕')]})
  high.sync([first, [id('芬')]])
  expect(high.rooms[0]).toBe(previous)
  expect(high.rooms[1]).toMatchObject({globalMask: 0, wandering: [], sui: []})
  high.sync([first])
  expect(high.rooms).toHaveLength(1)
  const operatorRecords = inventoryOperatorRecords(compileOperatorInventory(
    ['刺玫', '撷英调香师', '蜜莓'].map(operator => ({operator, elitePhase: 0, level: 1})),
  ))
  const low = createDormRecoveryIndex({operatorRecords}, wandering, sui, true)
  low.sync([first, second])
  expect(low.rooms[0]!.tiredMask).toBe(0)
  expect(low.rooms[1]!.providers).not.toContain(id('蜜莓'))
})

it('rereads open arrays and keeps the evaluator’s duplicate and unknown-resident behavior', () => {
  const index = createDormRecoveryIndex({}, wandering, sui)
  const dorms = [['闪灵', '芬'].map(id)]
  index.sync(dorms)
  const before = index.rooms[0]!
  dorms[0]!.push('unknown', id('芬'), id('深靛'))
  index.sync(dorms)
  expect(before.ids).toEqual(['闪灵', '芬'].map(id))
  const candidates: string[] = []
  fillSingleRecoveryCandidates(index.rooms[0]!, id('闪灵'), 0, {[id('芬')]: 5, [id('深靛')]: 5}, candidates)
  expect(candidates).toEqual([id('芬'), id('芬')])
})
