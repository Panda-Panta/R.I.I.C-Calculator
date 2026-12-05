import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { fullCatalogIdleInventory } from '../../domain/operatorInventory'
import { resolveOperatorCharId } from '../../domain/operatorIdentifiers'
import { runScheduleSimulationBridge } from '../scheduleSimulationBridge'
import { validateRosterWorkspace } from '../validate'
import { exportMowerJson, importMowerJson } from './mowerJson'
import { decodeRosterFrom16QrChunks, encodeRosterTo16QrChunks } from './mowerQrCodec'

function rosterWithNewOperators() {
  const plan = JSON.parse(readFileSync(new URL('./fixtures/mower-252-3gold.json', import.meta.url), 'utf8'))
  plan.plan1.room_1_2.plans[0] = { agent: '莫菲丝', group: '', replacement: ['海蒂'] }
  plan.plan1.room_1_2.plans[1] = { agent: '芬', group: '', replacement: [] }
  plan.plan1.contact.plans[0] = { agent: '初旬', group: '', replacement: ['斥罪'] }
  plan.plan1.meeting.plans[0] = { agent: '罗兰', group: '', replacement: ['提丰'] }
  return plan
}

describe('v080 operators in native Mower rosters', () => {
  it.each([14, 16] as const)('retains the new mains and substitutes across %i QR chunks', count => {
    const input = rosterWithNewOperators()
    input.plan1.meeting.plans[0] = { agent: '提丰', group: '', replacement: ['罗兰'] }
    const exported = exportMowerJson(importMowerJson(JSON.stringify(input)))
    const workspace = importMowerJson(decodeRosterFrom16QrChunks(encodeRosterTo16QrChunks(exported, count)))
    expect(validateRosterWorkspace(workspace).criticalErrors).toEqual([])
    const { plan1 } = JSON.parse(exportMowerJson(workspace))
    for (const room of ['room_1_2', 'contact', 'meeting']) expect(plan1[room].plans).toEqual(input.plan1[room].plans)
  })

  it('passes owned stages and cross-room trade speed through the normal schedule calculation', () => {
    const workspace = importMowerJson(JSON.stringify(rosterWithNewOperators()))
    const oldWorkspace = structuredClone(workspace)
    const morphs = resolveOperatorCharId('莫菲丝')
    const run = (phase: 0 | 2) => {
      const operatorInventory = fullCatalogIdleInventory().map(entry =>
        entry.operator === morphs ? { ...entry, elitePhase: phase, level: 1 } : entry)
      const result = runScheduleSimulationBridge(workspace, {
        operatorInventory, warmupHours: 0, sampleHours: 1,
        production: { outputMode: 'potential', runOrderMode: 'ideal', droneTarget: 'none', seed: 42 },
      })
      expect(result.error).toBeUndefined()
      expect(result.report?.production?.success).toBe(true)
      for (const name of ['莫菲丝', '初旬', '罗兰']) {
        expect(result.report?.operators.find(operator => operator.operatorName === name)?.mainWorkHours, name).toBe(1)
      }
      return result.report!
    }
    const initial = run(0)
    const promoted = run(2)
    const tradeEfficiency = (report: typeof initial) =>
      report.rooms.find(room => room.roomId === 'room_1_2')!.averageEfficiencyPercent
    const dorm = workspace.mainPlan.facilities.dormitory_3
    expect(tradeEfficiency(promoted) - tradeEfficiency(initial)).toBeCloseTo(5 + 3 * dorm.level)
    expect(workspace).toEqual(oldWorkspace)
  })
})
