import { getOperatorName, getRoomDisplayName, getOperatorAvatarUrl } from '../operatorHelpers'
import type { ScheduleSegment, ScheduleSimulationReport, SimulatedOperator } from '../../simulator/scheduleSimulation'
import type { RuntimeEvent } from '../../scheduler/rosterRuntime'

/** Worker-only read view. The returned chart owns only scalar values. */
export interface PackedTimelinePoint extends Pick<ScheduleSegment, 'start' | 'end' | 'occupants' | 'bedOccupants'> {
  numbers: Float64Array
  offset: number
  moods: Map<string, number>
  efficiencies: Map<string, number>
}
type TimelinePoint = ScheduleSegment | PackedTimelinePoint

function efficiencyAt(seg: TimelinePoint, room: string) {
  if ('morale' in seg || !('numbers' in seg)) return seg.efficiencyPercent?.[room]
  const column = seg.efficiencies.get(room)
  return column === undefined ? undefined : seg.numbers[seg.offset + column]
}

export interface TimelineInterval {
  id: string
  start: number
  end: number
  duration: number
  operatorId: string
  operatorName: string
  avatarUrl: string
  roomId: string
  roomName: string
  roomType: string
  slotIndex: number
  slotKey: string
  isDormitory: boolean
  isVipBed?: boolean
  startMorale?: number
  endMorale?: number
  efficiencyPercent?: number
  status: 'working' | 'resting' | 'idle' | 'exhausted'
}

export interface SlotTrack {
  slotKey: string
  slotIndex: number
  role: 'work' | 'dorm-keeper' | 'free-rest' | 'fiammetta'
  intervals: TimelineInterval[]
}

export interface FacilityTrack {
  roomId: string
  roomName: string
  roomType: string
  level: number
  averageEfficiency: number
  slots: SlotTrack[]
}

export interface OperatorTrack {
  operatorId: string
  operatorName: string
  avatarUrl: string
  workHours: number
  restHours: number
  idleHours: number
  exhaustedHours: number
  workFraction: number
  intervals: TimelineInterval[]
}

export interface TimelineMarkerEvent {
  time: number
  type: string
  label: string
  description: string
  operatorIds: string[]
  icon: string
  color: string
}

export interface TimelineDataset {
  totalHours: number
  warmupHours: number
  observedHours: number
  facilityTracks: FacilityTrack[]
  operatorTracks: OperatorTrack[]
  events: TimelineMarkerEvent[]
}

function resolveRoomType(roomId: string, rawType?: string): string {
  if (rawType) return rawType
  if (roomId === 'central') return 'central'
  if (roomId.startsWith('dormitory_') || roomId.startsWith('dorm_')) return 'dormitory'
  if (roomId === 'meeting') return 'meeting'
  if (roomId === 'factory') return 'workshop'
  if (roomId === 'contact') return 'office'
  if (roomId === 'train') return 'training'
  if (roomId === 'recycle') return 'recycle'
  return 'manufacture'
}

// Only reports with missing slot definitions need a discovery pass. Even a
// zero-length segment can introduce a key, including an unoccupied slot.
function inferMissingSlots(facilities: FacilityTrack[], segments: TimelinePoint[]) {
  const missing = facilities.filter(facility => !facility.slots.length)
  if (!missing.length) return

  const workKeys = new Set<string>()
  const bedKeys = new Set<string>()
  for (const segment of segments) {
    for (const key of Object.keys(segment.occupants)) workKeys.add(key)
    for (const key of Object.keys(segment.bedOccupants)) bedKeys.add(key)
  }
  const allKeys = new Set([...workKeys, ...bedKeys])
  for (const facility of missing) {
    const isDorm = facility.roomType === 'dormitory'
    const prefix = facility.roomId + '_'
    const keys = [...(isDorm ? allKeys : workKeys)].filter(key => key.startsWith(prefix)).sort()
    facility.slots = keys.map((slotKey, slotIndex) => ({
      slotKey, slotIndex, role: isDorm ? 'free-rest' : 'work', intervals: [],
    }))
  }
}

function intervalStatus(occupied: boolean, resting: boolean, morale?: number): TimelineInterval['status'] {
  if (!occupied) return 'idle'
  if (resting) return 'resting'
  return morale !== undefined && morale <= 0 ? 'exhausted' : 'working'
}

function extendInterval(interval: TimelineInterval, end: number, morale?: number) {
  interval.end = end
  interval.duration = end - interval.start
  if (morale !== undefined) interval.endMorale = morale
}

type FacilitySlot = { facility: FacilityTrack; slot: SlotTrack; work: Location; bed?: Location }

function appendFacilityIntervals(slots: FacilitySlot[], index: number, seg: TimelinePoint, start: number, end: number) {
  for (const { facility, slot, work, bed } of slots) {
    const isDorm = bed !== undefined
    const { slotKey, intervals } = slot
    const operator = work.index === index ? work.operator : bed?.index === index ? bed.operator : undefined
    const opId = operator?.track.operatorId ?? ''
    const morale = operator?.morale
    const status = intervalStatus(!!opId, isDorm, morale)
    const current = intervals[intervals.length - 1]
    if (current && current.operatorId === opId && current.status === status) {
      extendInterval(current, end, morale)
      continue
    }

    intervals.push({
      id: `${slotKey}_${start}`,
      start,
      end,
      duration: end - start,
      operatorId: opId,
      operatorName: operator?.name ?? '',
      avatarUrl: operator?.track.avatarUrl ?? '',
      roomId: facility.roomId,
      roomName: facility.roomName,
      roomType: facility.roomType,
      slotIndex: slot.slotIndex,
      slotKey,
      isDormitory: isDorm,
      startMorale: morale,
      endMorale: morale,
      efficiencyPercent: efficiencyAt(seg, facility.roomId),
      status,
    })
  }
}

type Location = Pick<TimelineInterval, 'slotKey' | 'roomId' | 'isDormitory' | 'roomType' | 'roomName'> & {
  index: number
  operator: OperatorState | undefined
}
type OperatorState = { track: OperatorTrack; name: string; location: Location | undefined; morale: number | undefined }

function appendOperatorInterval(
  state: OperatorState, seg: TimelinePoint, start: number, end: number,
) {
  const { track, location } = state
  const { operatorId, intervals } = track
  const roomId = location?.roomId ?? ''
  const morale = 'morale' in seg || !('numbers' in seg)
    ? seg.morale?.[operatorId]
    : seg.numbers[seg.offset + (seg.moods.get(operatorId) ?? NaN)]
  state.morale = morale
  const resting = location?.isDormitory || location?.roomType === 'dormitory'
  const status = intervalStatus(!!location?.slotKey, resting, morale)
  const current = intervals[intervals.length - 1]
  // A move within one room keeps the original slot and starting efficiency.
  if (current && current.roomId === roomId && current.status === status) {
    extendInterval(current, end, morale)
    return
  }

  intervals.push({
    id: `op_${operatorId}_${start}`,
    start,
    end,
    duration: end - start,
    operatorId,
    operatorName: track.operatorName,
    avatarUrl: track.avatarUrl,
    roomId,
    roomName: location?.roomName ?? '闲置待机',
    roomType: location?.roomType ?? '',
    slotIndex: 0,
    slotKey: location?.slotKey ?? '',
    isDormitory: location?.isDormitory ?? false,
    startMorale: morale,
    endMorale: morale,
    efficiencyPercent: roomId ? efficiencyAt(seg, roomId) : undefined,
    status,
  })
}

function buildIntervals(
  segments: TimelinePoint[], warmupHours: number, facilities: FacilityTrack[],
  operators: SimulatedOperator[],
): OperatorTrack[] {
  inferMissingSlots(facilities, segments)
  const states = new Map<string, OperatorState>()
  const workSlots = new Map<string, Location>()
  const beds = new Map<string, Location>()

  function ensureLocation(slots: Map<string, Location>, slotKey: string, isDormitory: boolean) {
    let location = slots.get(slotKey)
    if (!location) {
      const roomId = slotKey.replace(/_\d+$/, '')
      const roomType = resolveRoomType(roomId)
      location = {
        slotKey, roomId, roomType, roomName: getRoomDisplayName(roomId, roomType), isDormitory,
        index: -1, operator: undefined,
      }
      slots.set(slotKey, location)
    }
    return location
  }

  const facilitySlots = facilities.flatMap(facility => facility.slots.map(slot => ({
    facility, slot,
    work: ensureLocation(workSlots, slot.slotKey, false),
    bed: facility.roomType === 'dormitory' ? ensureLocation(beds, slot.slotKey, true) : undefined,
  })))

  function register(operatorId: string, op?: SimulatedOperator): OperatorState {
    const name = getOperatorName(operatorId)
    const track: OperatorTrack = {
      operatorId,
      operatorName: op?.operatorName || name,
      avatarUrl: getOperatorAvatarUrl(operatorId),
      workHours: op ? op.workHours : 0,
      restHours: op ? op.restHours : 0,
      idleHours: op ? op.idleHours : 0,
      exhaustedHours: op ? op.exhaustedHours : 0,
      workFraction: op ? op.workFraction : 0,
      intervals: [],
    }
    const state = { track, name, location: undefined, morale: undefined }
    states.set(operatorId, state)
    return state
  }

  function locate(occupants: Record<string, string>, isDormitory: boolean, index: number, valid: boolean) {
    const slots = isDormitory ? beds : workSlots
    for (const slotKey of Object.keys(occupants)) {
      const id = occupants[slotKey]
      if (!id) continue
      let state = states.get(id)
      if (!state) {
        // An unlisted operator was idle until first seen. Replay only that
        // operator's prefix so sparse morale readings are retained exactly.
        state = register(id)
        for (let i = 0; i < index; i++) {
          const prev = segments[i]!
          const start = Math.max(0, prev.start - warmupHours)
          const end = Math.max(0, prev.end - warmupHours)
          if (end <= start) continue
          appendOperatorInterval(state, prev, start, end)
        }
      }
      if (!valid) continue
      // The operator track takes the first location. Every facility slot keeps
      // its own occupant, including transient duplicates during arrangements.
      const location = ensureLocation(slots, slotKey, isDormitory)
      location.index = index
      location.operator = state
      state.location ??= location
    }
  }

  for (const op of operators) register(op.operatorId, op)
  for (let index = 0; index < segments.length; index++) {
    const seg = segments[index]!
    const start = Math.max(0, seg.start - warmupHours)
    const end = Math.max(0, seg.end - warmupHours)
    const valid = !(end <= start)
    // First occurrence wins, with regular occupants taking precedence over beds.
    locate(seg.occupants, false, index, valid)
    locate(seg.bedOccupants, true, index, valid)
    if (!valid) continue
    for (const state of states.values()) {
      appendOperatorInterval(state, seg, start, end)
      state.location = undefined
    }
    // Facility tracks use the current sample, including missing morale values.
    appendFacilityIntervals(facilitySlots, index, seg, start, end)
  }
  return Array.from(states.values(), state => state.track)
}

/**
 * Builds a structured, merged timeline dataset from a simulation report.
 * Merges contiguous raw segments with identical occupancy into coherent intervals.
 */
export function buildTimelineData(report: ScheduleSimulationReport, points?: TimelinePoint[]): TimelineDataset {
  const warmupHours = report.assumptions?.warmupHours ?? 0
  const observedHours = report.observedHours || (report.assumptions?.sampleHours ?? 24)
  const totalHours = observedHours

  const segments = points ?? report.segments ?? []
  const schedule = report.inputs?.schedule

  // Gather all rooms and their slot configurations
  const roomTracksMap = new Map<string, FacilityTrack>()

  if (schedule?.rooms) {
    for (const room of schedule.rooms) {
      if (room.type === 'gaming' || !room.roomId) continue
      const rType = resolveRoomType(room.roomId, room.type)
      const roomStats = report.rooms?.find(r => r.roomId === room.roomId)

      const facilityTrack: FacilityTrack = {
        roomId: room.roomId,
        roomName: getRoomDisplayName(room.roomId, rType),
        roomType: rType,
        level: room.level || 1,
        averageEfficiency: roomStats?.averageEfficiencyPercent ?? 100,
        slots: room.slots.map(slot => ({
          slotKey: `${room.roomId}_${slot.slotIndex}`,
          slotIndex: slot.slotIndex,
          role: slot.role,
          intervals: [],
        })),
      }
      roomTracksMap.set(room.roomId, facilityTrack)
    }
  }

  // If schedule wasn't attached, derive rooms from report.rooms or segments
  if (roomTracksMap.size === 0 && report.rooms) {
    for (const r of report.rooms) {
      const rType = resolveRoomType(r.roomId, r.roomType)
      roomTracksMap.set(r.roomId, {
        roomId: r.roomId,
        roomName: getRoomDisplayName(r.roomId, rType),
        roomType: rType,
        level: 3,
        averageEfficiency: r.averageEfficiencyPercent,
        slots: [],
      })
    }
  }

  const operatorTracks = buildIntervals(segments, warmupHours, [...roomTracksMap.values()], report.operators ?? [])

  // Format Discrete Marker Events
  const events: TimelineMarkerEvent[] = []
  const rawEvents = (report.events ?? []) as RuntimeEvent[]

  for (const e of rawEvents) {
    const timeRel = Math.max(0, e.time - warmupHours)
    if (timeRel < 0 || timeRel > totalHours) continue

    const opNames = (e.operators || []).map((id: string) => getOperatorName(id))

    if (e.type === 'fiammetta') {
      events.push({
        time: timeRel,
        type: 'fiammetta',
        label: '菲亚梅塔心情互换',
        description: `菲亚梅塔将自身充沛心情转移至 ${opNames.join('、') || '指定干员'}`,
        operatorIds: e.operators || [],
        icon: '🕊️',
        color: '#f59e0b',
      })
    } else if (e.type === 'backup-plan') {
      events.push({
        time: timeRel,
        type: 'backup-plan',
        label: `副表${e.active ? '启用' : '退出'}: ${e.backupName || ''}`,
        description: `副表【${e.backupName || ''}】在 ${e.timing || ''} 阶段切换为${e.active ? '激活' : '停用'}`,
        operatorIds: e.operators || [],
        icon: '🔄',
        color: '#8b5cf6',
      })
    } else if (e.type === 'backup-task') {
      events.push({
        time: timeRel,
        type: 'backup-task',
        label: `副表任务: ${e.backupName || ''}`,
        description: `副表【${e.backupName || ''}】在 ${e.timing || ''} 阶段执行任务：${opNames.join('、') || '指定干员'}`,
        operatorIds: e.operators || [],
        icon: '⚡',
        color: '#a855f7',
      })
    } else if (e.type === 'shift-on') {
      events.push({
        time: timeRel,
        type: 'shift-on',
        label: '进驻上岗',
        description: `${opNames.join('、')} 进驻设施`,
        operatorIds: e.operators || [],
        icon: '🟢',
        color: '#10b981',
      })
    } else if (e.type === 'shift-off') {
      events.push({
        time: timeRel,
        type: 'shift-off',
        label: '下班休息',
        description: `${opNames.join('、')} 心情耗尽/换班下岗`,
        operatorIds: e.operators || [],
        icon: '🟡',
        color: '#f59e0b',
      })
    }
  }

  // Sort tracks deterministically
  const facilityOrder = ['manufacture', 'trading', 'power', 'central', 'dormitory', 'meeting', 'office', 'training', 'workshop', 'recycle']
  const sortedFacilities = Array.from(roomTracksMap.values()).sort((a, b) => {
    const ai = facilityOrder.indexOf(a.roomType)
    const bi = facilityOrder.indexOf(b.roomType)
    if (ai !== bi) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi)
    return a.roomId.localeCompare(b.roomId)
  })

  const sortedOperators = operatorTracks.sort((a, b) => {
    // Sort by work fraction descending
    if (b.workFraction !== a.workFraction) return b.workFraction - a.workFraction
    return a.operatorName.localeCompare(b.operatorName, 'zh-CN')
  })

  return {
    totalHours,
    warmupHours,
    observedHours,
    facilityTracks: sortedFacilities,
    operatorTracks: sortedOperators,
    events,
  }
}
