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
  const read = () => {
    const result = project(config, active, morale)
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
})
