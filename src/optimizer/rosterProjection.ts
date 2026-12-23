import { DEFAULT_DRONE_CAPACITY, resolveDroneCapacity } from '../domain/droneCapacity'
import { resolveOperatorCharId as resolveId } from '../domain/operatorIdentifiers'
import { MOWER_OUTPUT_ROOM_IDS, type MowerFacility, type MowerSlot, type RosterWorkspace } from '../domain/roster'
import type { AppConfig, EfficiencyResources, ManufactureProduct, OutputRoom, RoomType, TradeStrategy } from '../domain/types'
import { isOrdinaryReplacementCandidate, isPassiveAuxiliarySlot } from '../scheduler/scheduleAdapter'
import { projectControlOutput } from './controlImpact'

const OUTPUT_ROOM_IDS = ['B101', 'B102', 'B103', 'B201', 'B202', 'B203', 'B301', 'B302', 'B303'] as const
const DEFAULT_OUTPUT_ROOM_TYPES: readonly RoomType[] = [
  'manufacture', 'manufacture', 'manufacture', 'manufacture',
  'trading', 'trading',
  'power', 'power', 'power',
]
const DORMITORY_ROOM_IDS = ['dormitory_1', 'dormitory_2', 'dormitory_3', 'dormitory_4'] as const

function clamp03(lvl: number | undefined): 0 | 1 | 2 | 3 {
  return (lvl !== undefined && lvl >= 0 && lvl <= 3 ? lvl : 0) as 0 | 1 | 2 | 3
}

function clamp05(lvl: number | undefined): 0 | 1 | 2 | 3 | 4 | 5 {
  return (lvl !== undefined && lvl >= 0 && lvl <= 5 ? lvl : 0) as 0 | 1 | 2 | 3 | 4 | 5
}

function extractMainOperatorIds(slots: readonly MowerSlot[] | undefined): string[] {
  if (!slots || slots.length === 0) return []
  const ids: string[] = []
  for (let i = 0; i < slots.length; i++) {
    const occ = slots[i]!.occupant
    if (occ.kind === 'operator' && typeof occ.operatorId === 'string') {
      const resolved = resolveId(occ.operatorId).trim()
      if (resolved.length > 0) ids.push(resolved)
    }
  }
  return ids
}

function extractBackupShiftOperatorIds(
  facility: MowerFacility | undefined,
  workaholicSet: ReadonlySet<string>,
): string[] {
  if (!facility || !facility.slots || facility.slots.length === 0) return []
  const slots = facility.slots
  const ids: string[] = []
  const isDorm = facility.type === 'dormitory'
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!
    const occ = slot.occupant
    if (isDorm || isPassiveAuxiliarySlot(facility.roomId, slot.groupId)) {
      if (occ.kind === 'operator' && typeof occ.operatorId === 'string') {
        const resolved = resolveId(occ.operatorId).trim()
        if (resolved.length > 0) ids.push(resolved)
      }
      continue
    }
    if (occ.kind !== 'operator' && slot.replacements.length === 0) continue
    const occId = occ.kind === 'operator' ? resolveId(occ.operatorId) : resolveId('')
    if (workaholicSet.has(occId)) {
      if (occ.kind === 'operator' && typeof occ.operatorId === 'string') {
        const trimmed = occId.trim()
        if (trimmed.length > 0) ids.push(trimmed)
      }
      continue
    }
    let backup: string | undefined
    const reps = slot.replacements
    for (let r = 0; r < reps.length; r++) {
      const cand = reps[r]!
      if (isOrdinaryReplacementCandidate(cand, facility.type)) { backup = cand; break }
    }
    if (backup !== undefined) {
      const resolved = resolveId(backup).trim()
      if (resolved.length > 0) ids.push(resolved)
    }
  }
  return ids
}

function buildEfficiencyResources(workspace: RosterWorkspace): EfficiencyResources {
  const rawEr = workspace.compatibility?.unrecognizedFields?.efficiencyResources
  let er: EfficiencyResources
  if (rawEr && typeof rawEr === 'object') {
    const rec = rawEr as Record<string, unknown>
    er = {
      manufacturePerceptionInformation: typeof rec.manufacturePerceptionInformation === 'number' ? rec.manufacturePerceptionInformation : 0,
      tradingPerceptionInformation: typeof rec.tradingPerceptionInformation === 'number' ? rec.tradingPerceptionInformation : 0,
      additionalGoldProductionLines: typeof rec.additionalGoldProductionLines === 'number' ? rec.additionalGoldProductionLines : 0,
      monsterCuisine: typeof rec.monsterCuisine === 'number' ? rec.monsterCuisine : 0,
      worldlyFireworks: typeof rec.worldlyFireworks === 'number' ? rec.worldlyFireworks : 0,
      suiFacilities: typeof rec.suiFacilities === 'number' ? rec.suiFacilities : 0,
      droneCapacity: typeof rec.droneCapacity === 'number' ? rec.droneCapacity : DEFAULT_DRONE_CAPACITY,
      extraWorkplaceOperatorIds: Array.isArray(rec.extraWorkplaceOperatorIds)
        ? rec.extraWorkplaceOperatorIds.filter((v): v is string => typeof v === 'string')
        : [],
      trainingOperatorIds: Array.isArray(rec.trainingOperatorIds)
        ? rec.trainingOperatorIds.filter((v): v is string => typeof v === 'string')
        : [],
    }
  } else {
    er = {
      manufacturePerceptionInformation: 0,
      tradingPerceptionInformation: 0,
      additionalGoldProductionLines: 0,
      monsterCuisine: 0,
      worldlyFireworks: 0,
      suiFacilities: 0,
      droneCapacity: DEFAULT_DRONE_CAPACITY,
      extraWorkplaceOperatorIds: [],
      trainingOperatorIds: [],
    }
  }
  er.droneCapacity = resolveDroneCapacity(workspace, er.droneCapacity)
  return er
}

function projectRosterConfigInternal(workspace: RosterWorkspace, backupShift: boolean): AppConfig {
  const mainPlan = workspace.mainPlan
  const facilities = mainPlan.facilities
  let workaholicSet: Set<string> | undefined
  if (backupShift) {
    workaholicSet = new Set<string>()
    const list = mainPlan.conf.workaholic
    for (let i = 0; i < list.length; i++) workaholicSet.add(resolveId(list[i]!))
  }
  const extract = (fac: MowerFacility | undefined): string[] =>
    backupShift ? extractBackupShiftOperatorIds(fac, workaholicSet!) : extractMainOperatorIds(fac?.slots)

  const rooms: OutputRoom[] = []
  for (let i = 0; i < MOWER_OUTPUT_ROOM_IDS.length; i++) {
    const roomId = MOWER_OUTPUT_ROOM_IDS[i]!
    const facility = facilities[roomId]
    if (!facility || facility.level === 0) continue
    const fType = facility.type
    const type: RoomType =
      fType === 'manufacture' || fType === 'trading' || fType === 'power'
        ? fType
        : DEFAULT_OUTPUT_ROOM_TYPES[i]!
    const fLevel = facility.level
    const level = (fLevel !== undefined && fLevel >= 1 && fLevel <= 3 ? fLevel : 3) as 1 | 2 | 3
    const product: ManufactureProduct =
      facility.product === 'gold' || facility.product === 'exp' || facility.product === 'fragment'
        ? facility.product
        : 'gold'
    const strategy: TradeStrategy = facility.product === 'orundum' ? 'orundum' : 'gold'
    const operatorIds = extract(facility)
    rooms.push({
      id: OUTPUT_ROOM_IDS[i]!,
      type,
      level,
      operatorCount: operatorIds.length,
      operatorIds,
      skillBonus: 0,
      product,
      strategy,
      quality: 'normal',
      specialOrder: 'none',
      powerStaffed: type === 'power' && operatorIds.length > 0,
    })
  }

  const dormLevels: (0 | 1 | 2 | 3 | 4 | 5)[] = [0, 0, 0, 0]
  const dormOperators: string[][] = [[], [], [], []]
  let dormOccupantCount = 0
  for (let i = 0; i < DORMITORY_ROOM_IDS.length; i++) {
    const dorm = facilities[DORMITORY_ROOM_IDS[i]!]
    const lvl = clamp05(dorm?.level)
    dormLevels[i] = lvl
    if (lvl > 0 && dorm?.slots) {
      const ids = extractMainOperatorIds(dorm.slots)
      dormOperators[i] = ids
      dormOccupantCount += ids.length
    }
  }

  const centralFac = facilities.central
  const centralLevel = (centralFac?.level ?? 0) as 0 | 1 | 2 | 3 | 4 | 5
  const controlOperatorIds = centralFac?.level ? extract(centralFac) : []

  const meetingFac = facilities.meeting
  const receptionLevel = clamp03(meetingFac?.level)
  const reception = receptionLevel ? extract(meetingFac) : []

  const factoryFac = facilities.factory
  const workshopLevel = clamp03(factoryFac?.level)
  const workshop = workshopLevel ? extract(factoryFac) : []

  const contactFac = facilities.contact
  const officeLevel = clamp03(contactFac?.level)
  const office = officeLevel ? extract(contactFac) : []

  const trainFac = facilities.train
  const trainingLevel = clamp03(trainFac?.level)
  const training = trainingLevel ? extract(trainFac) : []

  const recycleFac = facilities.recycle
  const unrecognized = workspace.compatibility?.unrecognizedFields
  const planName = mainPlan.name !== undefined && mainPlan.name !== null ? mainPlan.name : '243 标准方案'
  const hours = typeof unrecognized?.hours === 'number' ? unrecognized.hours : 24

  const config: AppConfig = {
    schemaVersion: 7,
    planName,
    hours,
    rooms,
    facilities: {
      reception: receptionLevel,
      office: officeLevel,
      training: trainingLevel,
      workshop: workshopLevel,
      dormitories: dormLevels,
      ...(centralLevel !== 5 ? { central: centralLevel } : {}),
      ...(recycleFac?.level ? { recycle: recycleFac.level as 1 | 2 | 3 } : {}),
    },
    dormitoryOccupantCount: dormOccupantCount,
    facilityOperatorIds: {
      dormitories: dormOperators,
      reception,
      workshop,
      office,
      training,
      ...(recycleFac?.level ? { recycle: extract(recycleFac) } : {}),
    },
    efficiencyResources: buildEfficiencyResources(workspace),
    controlOperatorIds,
    zeroMoraleOperatorIds: [],
    workaholicOperatorIds: [],
    operatorMorale: {},
    operatorBackups: {},
    operatorGroups: [],
    droneTarget: 'none',
  }
  if (workspace.productionWeights) config.productionWeights = { ...workspace.productionWeights }
  return config
}

export function projectRosterConfig(workspace: RosterWorkspace): AppConfig {
  return projectRosterConfigInternal(workspace, false)
}

/** Direct backup-shift projection equivalent to `projectRosterConfig(shiftSnapshot(workspace, 'backup'))` without cloning the workspace. */
export function projectBackupShiftConfig(workspace: RosterWorkspace): AppConfig {
  return projectRosterConfigInternal(workspace, true)
}

export function projectRosterOutput(workspace: RosterWorkspace) {
  return projectControlOutput(projectRosterConfig(workspace))
}
