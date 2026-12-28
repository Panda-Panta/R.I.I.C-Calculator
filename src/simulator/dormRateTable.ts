interface DormRates {
  rateIds: readonly string[]
  rateVals: readonly number[]
}

/** The ordered room fold gives the last room precedence during transfers.
 * If all active values are nonzero and disjoint, a zero in the table can
 * only be a departed resident. Clear all changed rooms before inserting any
 * arrivals so a transfer between them works in either physical direction. */
export function createDormRateTable(privateInputs: boolean, overrides?: Record<string, number>) {
  let rates: Record<string, number> = Object.create(null)
  let count = -1
  let disjoint = false
  const writeRoom = ({ rateIds, rateVals }: DormRates) => {
    for (let i = 0; i < rateIds.length; i++) {
      const id = rateIds[i]!, value = rateVals[i]!
      if (disjoint && (value === 0 || (rates[id] ?? 0) !== 0)) disjoint = false
      rates[id] = value
    }
  }
  const refresh = (
    rooms: readonly DormRates[], length: number, touched: readonly number[], departed: readonly string[],
  ) => {
    const rebuild = length !== count
    if (rebuild) {
      rates = Object.create(null)
      count = length
      disjoint = privateInputs && !overrides
    } else {
      for (let i = 0; i < departed.length; i++) rates[departed[i]!] = 0
    }
    if (!rebuild && disjoint) {
      for (let i = 0; i < touched.length; i++) writeRoom(rooms[touched[i]!]!)
      if (disjoint) return rates
      // An untouched room may still own an ID. Restore original precedence.
    }
    for (let i = 0; i < length; i++) writeRoom(rooms[i]!)
    if (overrides) Object.assign(rates, overrides)
    return rates
  }
  return { refresh }
}
