import type { AppConfig } from '../domain/types'
import { operatorFor } from '../domain/operatorContext'
import type { OperatorRecord } from '../domain/operators'

interface OperatorSlot {
  record: OperatorRecord | undefined
  flags: number
  seen: number
  work: number
}

interface Facility {
  occupants: readonly string[]
  operators: OperatorSlot[]
  flags: number
}

/**
 * The simulator replaces each changed facility's occupant array and owns one
 * inventory for the run. Keep one compiled binding per facility, not a history
 * of schedules. An ID token is shared across rooms so a single visit stamp
 * detects transient duplicate occupants in exactly the original traversal order.
 */
export class ProjectedFacilityRoster {
  private readonly slots = new Map<string, OperatorSlot>()
  private readonly facilities: Facility[] = []
  private records: AppConfig['operatorRecords']
  private revision = 0
  private index = 0

  constructor(private readonly flagsFor: (record: OperatorRecord) => number) {}

  begin(config: AppConfig, index = 0): number {
    if (this.records !== config.operatorRecords) {
      this.facilities.length = 0
      this.slots.clear()
      this.records = config.operatorRecords
    }
    this.index = index
    return ++this.revision
  }

  bind(config: AppConfig, occupants: readonly string[], reusable: boolean): Facility {
    const index = this.index++
    const previous = this.facilities[index]
    if (reusable && previous?.occupants === occupants) return previous
    const operators: OperatorSlot[] = []
    let flags = 0
    for (const id of occupants) {
      let slot = this.slots.get(id)
      if (!slot) {
        const record = operatorFor(config, id)
        slot = {record, flags: record === undefined ? 0 : this.flagsFor(record), seen: 0, work: 0}
        this.slots.set(id, slot)
      }
      operators.push(slot)
      flags |= slot.flags
    }
    const result = {occupants, operators, flags}
    if (reusable) this.facilities[index] = result
    return result
  }
}
