import { parseProduct } from '../domain/mowerProducts'
import { getOperatorName, resolveOperatorCharId } from '../domain/operatorIdentifiers'
import { scoreProduction } from '../domain/productionScore'
import { mowerRoomToOutputRoomId, type RosterWorkspace } from '../domain/roster'
import { allSlotReplacements, isTradeRunOrderOperator } from '../domain/shiftRunPolicy'
import type { AppConfig, CalculationReport, ManufactureProduct, TradeResult } from '../domain/types'
import { virtualGoldEquivalent } from '../rules/orderValue'
import type { CompiledSlot } from '../scheduler/types'
import type { ProductionReport } from '../simulator/productionTimeline'
import type { ScheduleSimulationReport, SimulatedRoom } from '../simulator/scheduleSimulation'
import { receptionClueMetrics } from './mowerReportMetrics'
import { validateRosterWorkspace, type ValidationResult } from './validate'

const products = ['gold', 'exp', 'fragment'] as const
const baseMinutes = { gold: 72, exp: 180, fragment: 60 }
const unitValue = { gold: 500, exp: 1000, fragment: 0 }
const collectionPrefix = 'collect-manufacture:'

function recipe(value: unknown): ManufactureProduct {
  const product = parseProduct(value)
  return product === 'exp' || product === 'fragment' ? product : 'gold'
}

function quantities() {
  return { gold: 0, exp: 0, fragment: 0 }
}

function tradeTotals() {
  return { orders: 0, lmd: 0, goldConsumed: 0, virtualGold: 0, orundum: 0, fragmentsConsumed: 0, droneExtraOrders: 0 }
}

// A journal entry records the debit. Only the companion action with a room
// and amount attributes that drone expenditure to an individual facility.
function readJournal(report: ScheduleSimulationReport, production: ProductionReport) {
  const potential = production.assumptions.outputMode === 'potential'
  const warmup = report.assumptions.warmupHours
  const planned = new Map(report.inputs.schedule.rooms?.map(room => [room.roomId, room.product]))
  const orderType = potential ? 'order-completed' : 'order-collected'
  const factories = new Map(production.manufacturing.map(room => [room.roomId, {
    current: recipe(planned.get(room.roomId) ?? room.product), receipts: quantities(), minutes: quantities(),
  }]))
  const trades = new Map(production.trading.map(room => [room.roomId, tradeTotals()]))
  const tradeMinutes = new Map<string, number>()
  const accelerated = new Map<string, number>()
  let virtualGold = 0, orundum = 0, goldCost = 0
  for (const event of production.events ?? []) {
    const { type, roomId, order, time, amount } = event
    if (time > report.elapsedHours) continue
    if (type === 'product-switched' && roomId) {
      const factory = factories.get(roomId)
      if (factory) factory.current = recipe(event.toProduct)
    }
    // With no warmup the opening ledger precedes the first drone action.
    // Order accounting always uses the open lower bound of the sample.
    if (time < warmup || (time === warmup && (warmup > 0 || order))) continue
    if (roomId && amount !== undefined) {
      if (type === 'native-trade-drone' || type === 'trade-drone') {
        tradeMinutes.set(roomId, (tradeMinutes.get(roomId) ?? 0) + amount * 3)
      } else {
        const factory = factories.get(roomId)
        if (factory) {
          if (type === 'manufacture-drone' || type === 'native-manufacture-drone' || type === 'product-switch-drone') {
            factory.minutes[factory.current] += amount * 3
          } else if (type === 'unused-drone-base-minutes' || type === 'product-switch-drone-loss') {
            factory.minutes[factory.current] -= amount
          }
        }
      }
    }
    if (!potential && event.delta && type.startsWith(collectionPrefix)) {
      const factory = factories.get(type.slice(collectionPrefix.length))
      if (factory) {
        factory.receipts.gold += event.delta.gold ?? 0
        factory.receipts.exp += (event.delta.exp ?? 0) / 1000
        factory.receipts.fragment += event.delta.fragment ?? 0
      }
    }
    if (!order) continue
    if (roomId && type === 'order-completed' && tradeMinutes.has(roomId)) {
      if (order.baseMinutes > 0) accelerated.set(order.id, Math.min(1, tradeMinutes.get(roomId)! / order.baseMinutes))
      tradeMinutes.delete(roomId)
    }
    if (type !== orderType) continue
    const premium = virtualGoldEquivalent(order)
    virtualGold += premium
    orundum += order.orundumReward ?? 0
    goldCost += order.goldCost
    const trade = roomId && trades.get(roomId)
    if (trade) {
      trade.orders++
      trade.lmd += order.lmdReward
      trade.goldConsumed += order.goldCost
      trade.virtualGold += premium
      trade.fragmentsConsumed += order.fragmentCost ?? 0
      trade.orundum += order.orundumReward ?? 0
      trade.droneExtraOrders += accelerated.get(order.id) ?? 0
    }
  }
  return { factories, trades, virtualGold, orundum, goldCost, planned }
}

function moraleRows(report: ScheduleSimulationReport, baseConfig?: AppConfig): CalculationReport['morale'] {
  const main = new Map<string, CompiledSlot>()
  const backups = new Map<string, CompiledSlot>()
  for (const room of report.inputs.schedule.rooms ?? []) {
    for (const slot of room.slots) {
      if (slot.primaryOperatorId) main.set(slot.primaryOperatorId, slot)
      if (slot.role !== 'work') continue
      for (const id of allSlotReplacements(slot.orderedCandidates, slot.groupBindings)) {
        if (room.type === 'trading' && isTradeRunOrderOperator(id)) continue
        if (!backups.has(id)) backups.set(id, slot)
      }
    }
  }
  const firstOn = new Map<string, number>(), firstOff = new Map<string, number>()
  for (const event of report.events) {
    if (event.time <= report.assumptions.warmupHours || event.time > report.elapsedHours) continue
    const times = event.type === 'shift-on' ? firstOn : event.type === 'shift-off' ? firstOff : null
    if (!times) continue
    for (const name of event.operators) {
      const id = resolveOperatorCharId(name)
      // First leaving after the boundary implies the shift was already in progress.
      if (event.type === 'shift-off' && !firstOn.has(id)) firstOn.set(id, 0)
      if (!times.has(id)) times.set(id, event.time - report.assumptions.warmupHours)
    }
  }
  const groups = new Map(baseConfig?.operatorGroups?.map(group => [group.id, group.name]))
  const sampled = new Map<string, string>()
  for (const room of report.rooms) {
    for (const team of room.teams) {
      for (const id of team.operatorIds) if (!sampled.has(id)) sampled.set(id, room.roomId)
    }
  }
  return report.operators.map(op => {
    const id = op.operatorId
    const primary = main.get(id)
    const observedRoom = sampled.get(id)
    const backup = backups.get(id)
    const slot = primary ?? (observedRoom && observedRoom !== backup?.roomId ? undefined : backup)
    const group = primary?.groupId
    return {
      operatorId: id, operatorName: op.operatorName,
      roomId: mowerRoomToOutputRoomId(primary?.roomId ?? observedRoom ?? slot?.roomId ?? ''),
      role: primary || op.mainWorkHours > 0 ? 'primary' : 'backup',
      replacesOperatorId: primary || op.mainWorkHours > 0 ? null : slot?.primaryOperatorId ?? null,
      startedAt: Math.abs(op.workHours + op.exhaustedHours - report.observedHours) < 1e-8 ? 0 : firstOn.get(id) ?? null,
      leftAt: firstOff.get(id) ?? null,
      initial: op.initialMorale, ending: op.finalMorale,
      // Legacy fields have no "unknown" rate. Only show a supplied rate, and
      // keep exhaustion time and cause unset when the report only has totals.
      initialConsumptionPerHour: report.inputs.options.consumptionOverrides?.[id] ?? 0,
      exhaustedAt: null, leaveReason: null, groupName: group ? groups.get(group) ?? group : null,
      details: [
        `主班 ${op.mainWorkHours.toFixed(2)} 小时，替班 ${op.substituteWorkHours.toFixed(2)} 小时`,
        `休息 ${op.restHours.toFixed(2)} 小时，疲劳 ${op.exhaustedHours.toFixed(2)} 小时，空闲 ${op.idleHours.toFixed(2)} 小时`,
      ],
    }
  })
}

function roomDetails(room: SimulatedRoom, names: Map<string, string>, report: ScheduleSimulationReport) {
  const lookup = (id: string) => names.get(id) ?? getOperatorName(id)
  const shifts = room.teams.map(team =>
    `${team.operatorIds.map(lookup).join('、') || '空岗'} · ${team.hours.toFixed(2)} 小时（${(team.fraction * 100).toFixed(1)}%）`)
  const prefix = room.roomId + ': '
  return {
    roomId: mowerRoomToOutputRoomId(room.roomId),
    efficiency: room.averageEfficiencyPercent / 100,
    operatorNames: [...new Set(room.teams.flatMap(team => team.operatorIds))].map(lookup),
    buffDetails: [`采样平均效率 ${room.averageEfficiencyPercent.toFixed(1)}%`, ...shifts],
    unquantifiedSkills: report.diagnostics
      .filter(d => d.code === 'UNQUANTIFIED_EFFICIENCY' && d.message.startsWith(prefix))
      .map(d => d.message.slice(prefix.length)),
    shifts,
  }
}

/** Project a completed simulation into the workbench view without replaying
 * the roster. The desktop worker can keep the entire segment stream packed. */
export function simulationReportToCalculationReport(
  workspace: RosterWorkspace,
  report: ScheduleSimulationReport,
  baseConfig?: AppConfig,
  validation?: Pick<ValidationResult, 'power' | 'isValid'>,
): CalculationReport {
  const production = report.production
  if (!production?.success || !report.success || report.observedHours <= 0) {
    throw new Error('模拟未完成，无法评分')
  }
  const days = report.observedHours / 24
  const potential = production.assumptions.outputMode === 'potential'
  const { inflows, outflows, completed } = production.sample
  const journal = readJournal(report, production)
  const names = new Map(report.operators.map(op => [op.operatorId, op.operatorName]))
  const rooms = new Map(report.rooms.map(room => [room.roomId, roomDetails(room, names, report)]))
  const roomShiftDetails = Object.fromEntries([...rooms.values()].map(room => [room.roomId, room.shifts]))
  const manufacture: CalculationReport['manufacture'] = []
  let fragmentsCompleted = 0
  for (const room of production.manufacturing) {
    const current = recipe(room.product)
    const produced: Record<string, number> = room.sampleCompletedByProduct ?? { [current]: room.sampleCompletedItems }
    fragmentsCompleted += produced.fragment ?? 0
    const details = rooms.get(room.roomId)
    if (!details) continue
    const factory = journal.factories.get(room.roomId)!
    const items = potential ? produced : factory.receipts
    // A recipe switch can yield multiple products from the same station.
    const active = products.filter(p => (items[p] ?? 0) > 0 || factory.minutes[p] > 0)
    for (const product of active.length ? active : [current]) {
      const count = (items[product] ?? 0) / days
      manufacture.push({
        roomId: details.roomId, product, count, value: count * unitValue[product],
        efficiency: details.efficiency,
        operatorNames: [...details.operatorNames], buffDetails: [...details.buffDetails],
        unquantifiedSkills: [...details.unquantifiedSkills],
        droneExtra: Math.max(0, factory.minutes[product]) / baseMinutes[product] / days,
      })
    }
  }
  const trading: TradeResult[] = []
  for (const room of production.trading) {
    const details = rooms.get(room.roomId)
    if (!details) continue
    const values = journal.trades.get(room.roomId)!
    const virtualGold = values.virtualGold / days
    trading.push({
      roomId: details.roomId, strategy: journal.planned.get(room.roomId) === 'orundum' ? 'orundum' : 'gold',
      efficiency: details.efficiency, operatorNames: details.operatorNames,
      buffDetails: details.buffDetails, unquantifiedSkills: details.unquantifiedSkills,
      orders: values.orders / days, lmd: values.lmd / days,
      goldConsumed: values.goldConsumed / days, virtualGold, virtualGoldValue: virtualGold * 500,
      orundum: values.orundum / days, fragmentsConsumed: values.fragmentsConsumed / days,
      droneExtraOrders: values.droneExtraOrders / days,
    })
  }
  const output = potential
    ? { ...completed, virtualGold: journal.virtualGold, fragments: fragmentsCompleted, orundum: journal.orundum }
    : {
        exp: inflows.exp ?? 0, gold: inflows.gold ?? 0, orderLmd: inflows.lmd ?? 0,
        fragments: inflows.fragment ?? 0, orundum: inflows.orundum ?? 0, virtualGold: journal.virtualGold,
      }
  const scoreBreakdown = scoreProduction(output, report.observedHours, report.inputs.options.productionWeights)
  const exp = output.exp / days
  const goldCount = output.gold / days
  const orderLmd = output.orderLmd / days
  const goldConsumed = (potential && !outflows?.gold ? journal.goldCost : outflows?.gold ?? 0) / days
  const netGoldCount = goldCount - goldConsumed
  const virtualGoldCount = journal.virtualGold / days
  const clues = receptionClueMetrics(report)
  const layout = validation ?? validateRosterWorkspace(workspace)
  return {
    power: { ...layout.power }, layoutValid: layout.isValid,
    validationMessages: report.diagnostics.map(d => d.message),
    efficiencyNotes: [
      `按 ${report.observedHours.toFixed(2)} 小时实际采样折算日均${potential ? '完成量' : '领取量'}。`,
      '无人机加速按投入的基础工时折算，已包含在产出中。',
    ],
    manufacture, trading, roomShiftDetails, morale: moraleRows(report, baseConfig),
    drones: (inflows.drone ?? 0) / days,
    summary: {
      exp, goldCount, goldValue: goldCount * 500, virtualGoldCount, virtualGoldValue: virtualGoldCount * 500,
      orderLmd, fragments: output.fragments / days, orundum: output.orundum / days,
      goldConsumed, fragmentsConsumed: potential ? 0 : (outflows?.fragment ?? 0) / days,
      netGoldCount, netGoldValue: netGoldCount * 500, totalScore82: scoreBreakdown.total, scoreBreakdown,
      totalEquivalentLmd: orderLmd + exp + (netGoldCount + virtualGoldCount) * 500,
      ...(clues ? { clueCount: clues.clueCount, clueTotal: clues.clueTotal } : {}),
    },
  }
}
