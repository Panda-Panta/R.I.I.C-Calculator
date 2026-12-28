import { describe, expect, it } from 'vitest'
import { createDefaultConfig, createRoom } from '../domain/defaults'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { compileOperatorInventory } from '../domain/operatorInventory'
import { inventoryOperatorRecords } from '../domain/operatorContext'
import { buildRiicGlobalContext, createFrameGlobalContext } from './globalContext'

function setup() {
  const config = createDefaultConfig()
  const factory = createRoom('F', 'manufacture')
  const trade = createRoom('T', 'trading')
  const power = createRoom('P', 'power')
  factory.operatorIds = [id('迷迭香')]
  trade.operatorIds = [id('黑键')]
  power.operatorIds = [id('Lancet-2')]
  config.rooms = [factory, trade, power]
  config.facilities = { central: 5, office: 3, reception: 1, training: 1, workshop: 1, dormitories: [3], recycle: 1 }
  config.controlOperatorIds = ['森蚺', '夕', '重岳'].map(id)
  config.facilityOperatorIds = {
    reception: [], workshop: [], training: [], office: [id('絮雨')],
    recycle: [id('年')], dormitories: [[id('爱丽丝')]],
  }
  config.dormitoryOccupantCount = 1
  const active = new Set([...config.rooms.flatMap(r => r.operatorIds), ...config.controlOperatorIds, id('年')])
  const morale = new Map([[id('年'), 1], [id('夕'), 13]])
  const project = createFrameGlobalContext()
  const read = (sameWork = false) => {
    const result = project(config, active, morale, sameWork)
    expect(result).toEqual(buildRiicGlobalContext(config, active, morale))
    return result
  }
  return { config, active, morale, read }
}

describe('projected facility rosters', () => {
  it('refreshes activity, morale thresholds and recycling on unchanged lists', () => {
    const { config, active, morale, read } = setup()
    const first = read()
    expect(first.thoughtChain.effective).toBe(35)
    expect(first.worldlyFireworks).toBe(15)
    expect(first.suiFacilities).toBe(2)

    morale.set(id('年'), 0)
    morale.set(id('夕'), 12)
    config.zeroMoraleOperatorIds = [id('絮雨'), id('爱丽丝')]
    const second = read()
    expect(second.worldlyFireworks).toBe(25)
    expect(second.suiFacilities).toBe(2)
    expect(second.thoughtChain.effective).toBe(5)
    expect(second.assignedOperators.map(o => o.charId)).toContain(id('爱丽丝'))
    expect(second.assignedOperators.map(o => o.charId)).not.toContain(id('年'))

    config.facilities.recycle = 0
    active.delete(id('迷迭香'))
    const third = read()
    expect(third.suiFacilities).toBe(1)
    expect(third.thoughtChain.effective).toBe(0)
    expect(first.thoughtChain.effective).toBe(35)
    expect(first.assignedOperators.map(o => o.charId)).toContain(id('年'))
  })

  it('keeps the first occurrence order and resting priority across a temporary overlap', () => {
    const { config, active, read } = setup()
    active.delete(id('迷迭香'))
    const before = read()
    expect(before.assignedOperators.map(o => o.charId)).not.toContain(id('迷迭香'))
    config.facilityOperatorIds.dormitories = [[id('迷迭香'), id('爱丽丝')]]
    config.dormitoryOccupantCount = 2
    const overlap = read()
    expect(overlap.assignedOperators.map(o => o.charId)).toContain(id('迷迭香'))
    expect(overlap.presentOperators.map(o => o.charId)).toEqual(before.presentOperators.map(o => o.charId))
    expect(overlap.thoughtChain.effective).toBe(37)
    config.facilityOperatorIds.dormitories = [[id('爱丽丝')]]
    config.dormitoryOccupantCount = 1
    expect(read()).toEqual(before)
  })

  it('rebinds changed facilities and inventory, and reads mutable caller extras on every frame', () => {
    const { config, read } = setup()
    expect(read().effectivePowerStations.eunectesBonus).toBe(2)
    config.operatorRecords = inventoryOperatorRecords(compileOperatorInventory([
      { operator: '森蚺', elitePhase: 0, level: 1 }, { operator: '絮雨', elitePhase: 0, level: 1 },
    ]))
    const low = read()
    expect(low.effectivePowerStations.eunectesBonus).toBe(0)
    expect(low.thoughtChain.effective).toBe(15)
    config.efficiencyResources.extraWorkplaceOperatorIds.push(id('伺夜'))
    const extra = read().presentOperators
    expect(extra[extra.length - 1]?.name).toBe('伺夜')
    config.efficiencyResources.extraWorkplaceOperatorIds[0] = id('乌尔比安')
    config.facilityOperatorIds.reception = [id('塞雷娅')]
    const updated = read()
    expect(updated.presentOperators[updated.presentOperators.length - 1]?.name).toBe('乌尔比安')
    expect(updated.presentOperators.map(o => o.name)).toContain('塞雷娅')
    config.operatorRecords = undefined
    expect(read().effectivePowerStations.eunectesBonus).toBe(2)
  })

  it('refreshes only the dorm span on successive bed moves, with exact resource details and assignment order', () => {
    const { config, read } = setup()
    config.facilities.recycle = 0
    config.facilities.dormitories = [3, 5]
    config.facilityOperatorIds.dormitories = [[id('爱丽丝')], []]
    config.facilityOperatorIds.reception = [id('塞雷娅')]
    const initial = read()
    const changeBeds = (...rooms: string[][]) => {
      config.facilityOperatorIds.dormitories = rooms.map(room => room.map(id))
      config.dormitoryOccupantCount = rooms.reduce((sum, room) => sum + room.length, 0)
      return read(true)
    }
    const first = changeBeds(['车尔尼', '年'], ['塑心', '电弧', '森西'])
    expect(first.effectivePowerStations).toBe(initial.effectivePowerStations)
    expect(first.suiFacilities).toBe(2)
    expect(first.eliteFacilities - initial.eliteFacilities).toBe(1)
    expect(first.dreamLayers).toBe(0)
    expect(first.monsterCuisine).toBe(5)
    expect(first.thoughtChain.effective).toBe(43)
    expect(first.silentResonance.effective).toBe(46)
    const second = changeBeds([], ['爱丽丝', '年', '令'])
    expect(second.effectivePowerStations).toBe(initial.effectivePowerStations)
    expect(second.dreamLayers).toBe(5)
    expect(second.suiFacilities).toBe(2)
    expect(second.thoughtChain.effective).toBe(41)
    expect(second.silentResonance.effective).toBe(41)
    expect(first.silentResonance.effective).toBe(46)
    expect(initial.thoughtChain.effective).toBe(35)
    // A transient duplicate needs full resting precedence and de-duplication.
    const overlap = changeBeds(['迷迭香'], ['迷迭香'])
    expect(overlap.presentOperators.filter(o => o.name === '迷迭香')).toHaveLength(1)
    expect(overlap.effectivePowerStations).not.toBe(initial.effectivePowerStations)
    expect(changeBeds(['爱丽丝'], [])).toEqual(initial)
  })

  it.each(['鸿雪', '乌有'])('tracks %s when dorm occupancy or Durin membership changes', operator => {
    const { config, active, read } = setup()
    config.facilities.recycle = 0
    config.rooms[1]!.operatorIds = [id('黑键'), id(operator)]
    active.add(id(operator))
    const initial = read()
    config.facilityOperatorIds.dormitories = [[id('杜林'), id('爱丽丝')]]
    config.dormitoryOccupantCount = 2
    const moved = read(true)
    if (operator === '鸿雪') expect(moved.durinGoldProductionLines - initial.durinGoldProductionLines).toBe(1)
    else expect(moved.worldlyFireworks - initial.worldlyFireworks).toBe(1)
  })
})
