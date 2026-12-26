import { createDefaultWorkspace } from '../src/workbench/defaults'
import { OPERATORS } from '../src/domain/operators'
import type { OwnedOperatorInput } from '../src/domain/operatorInventory'
import type { SmartRosterOptions } from '../src/optimizer/smartRoster'

/** Reproducible synthetic inventories only. No paths to saved rosters or user settings. */
export function exampleRequest(index: number) {
  let state = (Math.imul(0x9e3779b1, index + 1) ^ 0x5e730fb) >>> 0
  const random = () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return state / 4294967296
  }
  const workspace = createDefaultWorkspace()
  const rooms = workspace.mainPlan.facilities
  const layout = ['243','252','342'][index % 3]!
  if (layout !== '243') {
    rooms.room_3_1.level = rooms.room_3_1.slots.length = 2
    rooms.room_3_2.level = rooms.room_3_2.slots.length = 1
    rooms.room_3_3 = { ...structuredClone(layout === '252' ? rooms.room_1_1 : rooms.room_3_1), level: 2, roomId: 'room_3_3' }
    rooms.room_3_3.slots.length = 2
    if (layout === '342') rooms.room_2_1.product = rooms.room_2_2.product = 'gold'
  }
  for (const room of Object.values(rooms)) {
    if (room.type === 'dormitory') room.level = layout === '243' ? 3 + Math.floor(3 * random()) : 1
  }
  const fraction = 0.47 + 0.52 * random(), untrained = 0.22 * random()
  const entries: OwnedOperatorInput[] = []
  for (const operator of OPERATORS) {
    const charger = operator.name === '菲亚梅塔'
    if (random() > fraction && !(charger && index % 4)) continue
    const basic = !charger && random() < untrained
    const rarity = operator.rarity
    entries.push({ operator: operator.name,
      elitePhase: basic || rarity <= 2 ? 0 : rarity === 3 ? 1 : 2,
      level: basic ? 1 : rarity < 3 ? 30 : rarity === 3 ? 55 : rarity === 4 ? 70 : rarity === 5 ? 80 : 90 })
  }
  const options: SmartRosterOptions = { seed: Math.floor(random() * 100000), simulationWarmupHours: 24, simulationSampleHours: 72,
    droneTarget: (['none', 'gold', 'exp', 'trading'] as const)[Math.floor(4 * random())],
    allowFreeCombinations: index % 2 === 0,
  }
  return { workspace, entries, options, layout }
}
