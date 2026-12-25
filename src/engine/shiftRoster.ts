import type { AppConfig, RoomType } from '../domain/types'

export interface RosterParticipant {
  operatorId: string
  roomId: string
  roomType: RoomType | 'control'
  role: 'primary' | 'backup'
  replacesOperatorId: string | null
}

interface RosterSlot {
  roomId: string
  roomType: RoomType | 'control'
  primaryOperatorId: string
  backupOperatorId: string | null
  currentOperatorId: string | null
  currentRole: 'primary' | 'backup' | null
}

export interface RosterTransition {
  operatorId: string
  roomId: string
  role: 'primary' | 'backup'
  replacementOperatorId: string | null
}

export interface ShiftRoster {
  participants: RosterParticipant[]
  primaryOperatorIds: Set<string>
  activeOperatorIds: () => Set<string>
  inactiveOperatorIds: () => Set<string>
  hasVacancies: () => boolean
  currentConfig: () => AppConfig
  depart: (
    operatorIds: Iterable<string>,
    canEnter?: (operatorId: string) => boolean,
  ) => RosterTransition[]
  fillVacancies: (canEnter: (operatorId: string) => boolean) => void
  /** Monotonic counter incremented only when a slot changes occupant/role. */
  version: () => number
  /** Canonical slot occupancy signature ('0'=empty, '1'=primary, '2'=backup). */
  occupancyKey: () => string
  /** Exact 52-bit integer occupancy key when slotCount <= 26, or -1 otherwise. */
  occupancyIntKey: () => number
  /** Version-cached deduplicated active operator IDs in slot order (read-only). */
  activeOperatorList: () => readonly string[]
  /** Version-cached deduplicated inactive rotatable operator IDs (read-only). */
  inactiveOperatorList: () => readonly string[]
  readonly hasAnyBackup: boolean
  readonly controlSlotCount: number
  readonly roomSlotBounds: readonly (readonly [number, number])[]
  /** Per-slot state array (0=empty, 1=primary, 2=backup); read-only. */
  readonly slotStates: Uint8Array
}

const EMPTY_STRING_SET = new Set<string>()
const EMPTY_STRING_LIST: readonly string[] = []

interface OccupancySnapshot {
  activeList: readonly string[]
  activeSet: Set<string> | null
  inactiveList: readonly string[] | null
  inactiveSet: Set<string> | null
  config: AppConfig | null
}

function primarySlots(config: AppConfig): {
  slots: RosterSlot[]
  controlSlotCount: number
  roomSlotBounds: (readonly [number, number])[]
} {
  const slots: RosterSlot[] = []
  const controlIds = config.controlOperatorIds
  for (let i = 0; i < controlIds.length; i++) {
    const operatorId = controlIds[i]!
    slots.push({
      roomId: '控制中枢',
      roomType: 'control',
      primaryOperatorId: operatorId,
      backupOperatorId: null,
      currentOperatorId: operatorId,
      currentRole: 'primary',
    })
  }
  const controlSlotCount = slots.length
  const rooms = config.rooms
  const roomSlotBounds: (readonly [number, number])[] = new Array(rooms.length)
  for (let r = 0; r < rooms.length; r++) {
    const room = rooms[r]!
    const start = slots.length
    const opIds = room.operatorIds
    for (let j = 0; j < opIds.length; j++) {
      const operatorId = opIds[j]!
      slots.push({
        roomId: room.id,
        roomType: room.type,
        primaryOperatorId: operatorId,
        backupOperatorId: null,
        currentOperatorId: operatorId,
        currentRole: 'primary',
      })
    }
    roomSlotBounds[r] = [start, slots.length] as const
  }
  return { slots, controlSlotCount, roomSlotBounds }
}

/**
 * The scheduling seam for a one-step primary-to-backup handover.
 * Invalid or conflicting backups are ignored here and reported by layout validation.
 */
export function createShiftRoster(config: AppConfig): ShiftRoster {
  const { slots, controlSlotCount, roomSlotBounds } = primarySlots(config)
  const slotCount = slots.length
  const primaryOperatorIds = new Set<string>()
  for (let i = 0; i < slotCount; i++) primaryOperatorIds.add(slots[i]!.primaryOperatorId)

  const claimedBackups = new Set<string>()
  const rotatableSlotIndices: number[] = []
  const rotatableSet = new Set<string>()

  for (let i = 0; i < slotCount; i++) {
    const slot = slots[i]!
    const candidate = config.operatorBackups[slot.primaryOperatorId]
    if (!candidate || primaryOperatorIds.has(candidate) || claimedBackups.has(candidate)) continue
    slot.backupOperatorId = candidate
    claimedBackups.add(candidate)
    rotatableSlotIndices.push(i)
    rotatableSet.add(slot.primaryOperatorId)
    rotatableSet.add(candidate)
  }

  const hasAnyBackup = rotatableSlotIndices.length > 0
  const hasDuplicatePrimary = primaryOperatorIds.size !== slotCount

  const participants: RosterParticipant[] = []
  const rotatableOperatorIds: string[] = []
  const seenRotatable = new Set<string>()
  for (let i = 0; i < slotCount; i++) {
    const slot = slots[i]!
    participants.push({
      operatorId: slot.primaryOperatorId,
      roomId: slot.roomId,
      roomType: slot.roomType,
      role: 'primary',
      replacesOperatorId: null,
    })
    if (rotatableSet.has(slot.primaryOperatorId) && !seenRotatable.has(slot.primaryOperatorId)) {
      seenRotatable.add(slot.primaryOperatorId)
      rotatableOperatorIds.push(slot.primaryOperatorId)
    }
    if (slot.backupOperatorId) {
      participants.push({
        operatorId: slot.backupOperatorId,
        roomId: slot.roomId,
        roomType: slot.roomType,
        role: 'backup',
        replacesOperatorId: slot.primaryOperatorId,
      })
      if (!seenRotatable.has(slot.backupOperatorId)) {
        seenRotatable.add(slot.backupOperatorId)
        rotatableOperatorIds.push(slot.backupOperatorId)
      }
    }
  }

  // Per-slot state: 0=empty, 1=primary, 2=backup
  const slotStateNums = new Uint8Array(slotCount).fill(1)
  const useIntKey = slotCount <= 26
  let intKeyLo = 0
  let intKeyHi = 0
  if (useIntKey) {
    const loLimit = slotCount < 15 ? slotCount : 15
    for (let i = 0; i < loLimit; i++) intKeyLo |= (1 << (i * 2))
    for (let i = 15; i < slotCount; i++) intKeyHi |= (1 << ((i - 15) * 2))
  }
  const setSlotState = (i: number, state: number): void => {
    slotStateNums[i] = state
    if (useIntKey) {
      if (i < 15) {
        const shift = i * 2
        intKeyLo = (intKeyLo & ~(3 << shift)) | (state << shift)
      } else {
        const shift = (i - 15) * 2
        intKeyHi = (intKeyHi & ~(3 << shift)) | (state << shift)
      }
    }
  }

  let version = 0
  let vacancyCount = 0

  const snapshotsByIntKey = useIntKey ? new Map<number, OccupancySnapshot>() : null
  const snapshotsByStrKey = useIntKey ? null : new Map<string, OccupancySnapshot>()
  let cachedVersion = -1
  let cachedIntKey = -1
  let cachedStrKeyVersion = -1
  let cachedStrKey = ''
  let cachedSnapshot: OccupancySnapshot | null = null

  const getOccupancyIntKey = (): number => {
    if (!useIntKey) return -1
    if (cachedVersion !== version) {
      cachedIntKey = intKeyHi * 1073741824 + intKeyLo
      cachedSnapshot = snapshotsByIntKey!.get(cachedIntKey) ?? null
      cachedVersion = version
    }
    return cachedIntKey
  }

  const getOccupancyKey = (): string => {
    if (cachedStrKeyVersion !== version) {
      if (slotCount === 0) {
        cachedStrKey = ''
      } else {
        let s = ''
        for (let i = 0; i < slotCount; i++) {
          const st = slotStateNums[i]!
          s += st === 1 ? '1' : st === 2 ? '2' : '0'
        }
        cachedStrKey = s
      }
      cachedStrKeyVersion = version
    }
    return cachedStrKey
  }

  const getSnapshot = (): OccupancySnapshot => {
    if (useIntKey) {
      const ik = getOccupancyIntKey()
      if (cachedSnapshot !== null) return cachedSnapshot
      let activeList: string[]
      let activeSet: Set<string> | null = null
      if (!hasDuplicatePrimary) {
        activeList = []
        for (let i = 0; i < slotCount; i++) {
          const id = slots[i]!.currentOperatorId
          if (id !== null) activeList.push(id)
        }
      } else {
        activeSet = new Set<string>()
        activeList = []
        for (let i = 0; i < slotCount; i++) {
          const id = slots[i]!.currentOperatorId
          if (id !== null && !activeSet.has(id)) {
            activeSet.add(id)
            activeList.push(id)
          }
        }
      }
      const snap: OccupancySnapshot = {
        activeList,
        activeSet,
        inactiveList: hasAnyBackup ? null : EMPTY_STRING_LIST,
        inactiveSet: hasAnyBackup ? null : EMPTY_STRING_SET,
        config: null,
      }
      snapshotsByIntKey!.set(ik, snap)
      cachedSnapshot = snap
      return snap
    }
    const key = getOccupancyKey()
    if (cachedVersion === version && cachedSnapshot !== null) return cachedSnapshot
    cachedVersion = version
    const existing = snapshotsByStrKey!.get(key)
    if (existing !== undefined) {
      cachedSnapshot = existing
      return existing
    }
    let activeList: string[]
    let activeSet: Set<string> | null = null
    if (!hasDuplicatePrimary) {
      activeList = []
      for (let i = 0; i < slotCount; i++) {
        const id = slots[i]!.currentOperatorId
        if (id !== null) activeList.push(id)
      }
    } else {
      activeSet = new Set<string>()
      activeList = []
      for (let i = 0; i < slotCount; i++) {
        const id = slots[i]!.currentOperatorId
        if (id !== null && !activeSet.has(id)) {
          activeSet.add(id)
          activeList.push(id)
        }
      }
    }
    const snap: OccupancySnapshot = {
      activeList,
      activeSet,
      inactiveList: hasAnyBackup ? null : EMPTY_STRING_LIST,
      inactiveSet: hasAnyBackup ? null : EMPTY_STRING_SET,
      config: null,
    }
    snapshotsByStrKey!.set(key, snap)
    cachedSnapshot = snap
    return snap
  }

  const ensureActiveSet = (snap: OccupancySnapshot): Set<string> => {
    if (snap.activeSet === null) snap.activeSet = new Set<string>(snap.activeList)
    return snap.activeSet
  }

  const ensureInactiveList = (snap: OccupancySnapshot): readonly string[] => {
    if (snap.inactiveList !== null) return snap.inactiveList
    if (!hasDuplicatePrimary) {
      const inactiveList: string[] = []
      for (let k = 0; k < rotatableSlotIndices.length; k++) {
        const slot = slots[rotatableSlotIndices[k]!]!
        const cur = slot.currentOperatorId
        if (cur === slot.primaryOperatorId) {
          inactiveList.push(slot.backupOperatorId!)
        } else if (cur === slot.backupOperatorId) {
          inactiveList.push(slot.primaryOperatorId)
        } else {
          inactiveList.push(slot.primaryOperatorId, slot.backupOperatorId!)
        }
      }
      snap.inactiveList = inactiveList
      return inactiveList
    }
    const activeSet = ensureActiveSet(snap)
    const inactiveSet = new Set<string>()
    const inactiveList: string[] = []
    for (let i = 0; i < rotatableOperatorIds.length; i++) {
      const id = rotatableOperatorIds[i]!
      if (!activeSet.has(id)) {
        inactiveSet.add(id)
        inactiveList.push(id)
      }
    }
    snap.inactiveSet = inactiveSet
    snap.inactiveList = inactiveList
    return inactiveList
  }

  const ensureInactiveSet = (snap: OccupancySnapshot): Set<string> => {
    if (snap.inactiveSet === null) {
      snap.inactiveSet = new Set<string>(ensureInactiveList(snap))
    }
    return snap.inactiveSet
  }

  const rooms = config.rooms
  const roomCount = rooms.length
  const controlIdsCache = new Map<number, string[]>()
  const roomCloneCaches: Map<number, typeof rooms[number]>[] = Array.from(
    { length: roomCount },
    () => new Map<number, typeof rooms[number]>(),
  )

  const ensureConfig = (snap: OccupancySnapshot): AppConfig => {
    if (snap.config !== null) return snap.config
    let ctrlCode = 0
    for (let i = 0; i < controlSlotCount; i++) ctrlCode = ctrlCode * 3 + slotStateNums[i]!
    let controlOperatorIds = controlIdsCache.get(ctrlCode)
    if (controlOperatorIds === undefined) {
      controlOperatorIds = []
      for (let i = 0; i < controlSlotCount; i++) {
        const id = slots[i]!.currentOperatorId
        if (id !== null) controlOperatorIds.push(id)
      }
      controlIdsCache.set(ctrlCode, controlOperatorIds)
    }
    const nextRooms = new Array(roomCount)
    for (let r = 0; r < roomCount; r++) {
      const bounds = roomSlotBounds[r]!
      const start = bounds[0]
      const end = bounds[1]
      let rCode = 0
      for (let i = start; i < end; i++) rCode = rCode * 3 + slotStateNums[i]!
      const rCache = roomCloneCaches[r]!
      let roomClone = rCache.get(rCode)
      if (roomClone === undefined) {
        const opIds: string[] = []
        for (let i = start; i < end; i++) {
          const id = slots[i]!.currentOperatorId
          if (id !== null) opIds.push(id)
        }
        roomClone = { ...rooms[r]!, operatorIds: opIds }
        rCache.set(rCode, roomClone)
      }
      nextRooms[r] = roomClone
    }
    snap.config = {
      ...config,
      controlOperatorIds,
      rooms: nextRooms,
    }
    return snap.config
  }

  return {
    participants,
    primaryOperatorIds,
    hasAnyBackup,
    controlSlotCount,
    roomSlotBounds,
    slotStates: slotStateNums,
    version: () => version,
    occupancyKey: getOccupancyKey,
    occupancyIntKey: getOccupancyIntKey,
    activeOperatorIds: () => ensureActiveSet(getSnapshot()),
    activeOperatorList: () => getSnapshot().activeList,
    inactiveOperatorIds: () => {
      if (!hasAnyBackup) return EMPTY_STRING_SET
      return ensureInactiveSet(getSnapshot())
    },
    inactiveOperatorList: () => {
      if (!hasAnyBackup) return EMPTY_STRING_LIST
      return ensureInactiveList(getSnapshot())
    },
    hasVacancies: () => vacancyCount > 0,
    currentConfig: () => ensureConfig(getSnapshot()),
    depart(operatorIds, canEnter = () => true) {
      const leaving = operatorIds instanceof Set ? operatorIds : new Set(operatorIds)
      const transitions: RosterTransition[] = []
      if (leaving.size === 0) return transitions
      for (let i = 0; i < slotCount; i++) {
        const slot = slots[i]!
        const operatorId = slot.currentOperatorId
        if (operatorId === null || !leaving.has(operatorId) || slot.currentRole === null) continue
        const role = slot.currentRole
        const candidate = role === 'primary' ? slot.backupOperatorId : slot.primaryOperatorId
        const replacementOperatorId = candidate && canEnter(candidate) ? candidate : null
        slot.currentOperatorId = replacementOperatorId
        if (replacementOperatorId !== null) {
          if (replacementOperatorId === slot.primaryOperatorId) {
            slot.currentRole = 'primary'
            setSlotState(i, 1)
          } else {
            slot.currentRole = 'backup'
            setSlotState(i, 2)
          }
        } else {
          slot.currentRole = null
          setSlotState(i, 0)
          vacancyCount++
        }
        transitions.push({ operatorId, roomId: slot.roomId, role, replacementOperatorId })
      }
      if (transitions.length > 0) version++
      return transitions
    },
    fillVacancies(canEnter) {
      if (vacancyCount === 0 || !hasAnyBackup) return
      let mutated = false
      for (let k = 0; k < rotatableSlotIndices.length; k++) {
        const i = rotatableSlotIndices[k]!
        const slot = slots[i]!
        if (slot.currentOperatorId !== null) continue
        let candidate: string | null = null
        if (canEnter(slot.primaryOperatorId)) {
          candidate = slot.primaryOperatorId
        } else if (slot.backupOperatorId !== null && canEnter(slot.backupOperatorId)) {
          candidate = slot.backupOperatorId
        }
        if (candidate === null) continue
        slot.currentOperatorId = candidate
        if (candidate === slot.primaryOperatorId) {
          slot.currentRole = 'primary'
          setSlotState(i, 1)
        } else {
          slot.currentRole = 'backup'
          setSlotState(i, 2)
        }
        vacancyCount--
        mutated = true
      }
      if (mutated) version++
    },
  }
}
