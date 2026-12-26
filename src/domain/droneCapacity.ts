import type { MowerRoomId, RosterWorkspace } from './roster'

export const DEFAULT_DRONE_CAPACITY = 250

export function isDroneCapacity(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Local preference wins; v7 preserved resources remain the fallback. */
export function resolveDroneCapacity(workspace: RosterWorkspace, fallback: number = DEFAULT_DRONE_CAPACITY): number {
  if (isDroneCapacity(workspace.droneCapacity)) return workspace.droneCapacity
  const legacy = workspace.compatibility.unrecognizedFields.efficiencyResources
  if (legacy && typeof legacy === 'object' && !Array.isArray(legacy)) {
    const capacity = (legacy as Record<string, unknown>).droneCapacity
    if (isDroneCapacity(capacity)) return capacity
  }
  return isDroneCapacity(fallback) ? fallback : DEFAULT_DRONE_CAPACITY
}

/** Mower's plan schema applies the minimum to file settings, not local simulation overrides. */
export function normalizeMowerFileDroneLimit(value: unknown): number {
  const limit = typeof value === 'boolean' || typeof value === 'string' && /^[+-]?\d+(?:\.0+)?$/.test(value.trim())
    ? Number(value) : value
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit)) throw new Error('高级设置中的无人机使用阈值必须为整数')
  return Math.max(20, limit)
}

export function normalizeMowerDroneRoom(room: unknown, workspace: RosterWorkspace): string | null {
  if (typeof room !== 'string') throw new Error('无人机房间必须为字符串')
  if (!room) return null
  const facility = workspace.mainPlan.facilities[room as MowerRoomId]
  if (!facility || !facility.level || facility.type !== 'manufacture' && facility.type !== 'trading') {
    throw new Error('无人机房间必须是已建造的制造站或贸易站')
  }
  return room
}
