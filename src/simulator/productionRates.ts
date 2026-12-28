import type { OperatorEfficiencyResult } from '../engine/operatorRules'

type Rates = Record<string, OperatorEfficiencyResult>
interface Facility { roomId: string }

/**
 * A constant interval uses one immutable set of evaluations at all offsets.
 * Keep manufacture percentages and trade factors separate: changing
 * minutes * percent / 100 into minutes * (percent / 100) changes endpoints.
 */
export class ProductionRates {
  private source?: Rates
  readonly manufacture: number[] = []
  readonly trade: number[] = []
  private manufactureMax = 0
  private tradeMax = 1

  constructor(
    private readonly factories: readonly Facility[],
    private readonly stations: readonly Facility[],
  ) {}

  /** Room lists are append-only in the production timeline. */
  prepare(evaluations: Rates): boolean {
    const { factories, stations, manufacture, trade } = this
    if (this.source === evaluations && manufacture.length === factories.length && trade.length === stations.length) return true
    this.source = undefined
    let manufactureMax = 0, tradeMax = 1 // A fixed-work order ignores efficiency.
    for (let i = 0; i < factories.length; i++) {
      const pct = evaluations[factories[i]!.roomId]?.efficiencyPercent
      if (pct === undefined || !Number.isFinite(pct) || pct < 0) return false
      manufacture[i] = pct
      if (pct > manufactureMax) manufactureMax = pct
    }
    for (let i = 0; i < stations.length; i++) {
      const pct = evaluations[stations[i]!.roomId]?.efficiencyPercent
      if (pct === undefined || !Number.isFinite(pct) || pct < 0) return false
      const factor = pct / 100
      trade[i] = factor
      if (factor > tradeMax) tradeMax = factor
    }
    this.source = evaluations
    this.manufactureMax = manufactureMax
    this.tradeMax = tradeMax
    return true
  }

  /** Both original work expressions are monotone for finite nonnegative rates. */
  beforeAnyCompletion(hours: number, minimumRemaining: number): boolean {
    const minutes = hours * 60
    return minutes * this.manufactureMax / 100 < minimumRemaining && minutes * this.tradeMax < minimumRemaining
  }
}
