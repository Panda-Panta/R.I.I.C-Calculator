import { operatorFor } from '../domain/operatorContext'
import { matchesRiicFaction as isFaction, isRiicAlter as isAlter } from '../domain/riicIdentity'
import { hasRiicTag } from '../domain/riicTags'
import { OPERATOR_MAP, type OperatorRecord, type OperatorSkill } from '../domain/operators'
import type { AppConfig, OperatorMoraleResult, OutputRoom, RoomType } from '../domain/types'
import { evaluateOperators } from './operatorRules'
import { createOperatorGroupSchedule } from './operatorGroups'
import { createShiftRoster } from './shiftRoster'
import { buildRiicGlobalContext, deriveWorldlyFireworks } from './globalContext'
import { isSupportOperatorWorking, recyclingOccupants, supportSkillConditionMatches, SUPPORT_OPERATOR_IDS } from './supportFacilities/conditions'

interface Assignment {
  operator: OperatorRecord
  roomId: string
  roomType: RoomType | 'control' | 'office' | 'reception' | 'recycle'
  room?: OutputRoom
  peers: OperatorRecord[]
}

interface RateSnapshot {
  rates: Record<string, number>
  details: Record<string, string[]>
}

export interface CurrentMoraleRates {
  /** Explicit gaps in legacy numeric rate rules; callers must surface these. */
  unquantified: string[]
  rates: Record<string, number>
  details: Record<string, string[]>
}

export interface MoraleSimulation {
  averageEfficiencyPercent: Record<string, number>
  averagePowerBonusPercent: number
  operators: OperatorMoraleResult[]
  roomShiftDetails: Record<string, string[]>
}

const MLYNAR_EXTENDED_SKILLS = new Set([
  '左膀右臂', 'S.W.E.E.P.', '零食网络', '清理协议', '替身', '必要责任', '护卫',
  '小小的领袖', '独善其身', '笑靥如春', '金盏花诗会', '捍卫之道', '博识生手',
  '点滴关照', '总工程师',
])

const CUSTOM_MOOD_SKILLS = new Set([
  '德才兼备', '异格者', '彩虹小队', '幕后指挥', '学生会会长', '坚毅随和',
  '潮汐守望', '公事公办', '巴别塔之帜', '孤光共照', '知我为我',
  '演技的怪物', '互为半身', '生活的重压', '万里传书', '跋山涉水', '春雷响，万物长', '团队精神', '杯莫停',
  '“未完的故事”', '羁绊相生', '成效优先', '英雄的骄傲·β',
])

const SUPPORT_OPERATOR_ID_SET = new Set<string>(Object.values(SUPPORT_OPERATOR_IDS))
const MLYNAR_OTHER_FACILITY_TYPES = new Set<Assignment['roomType']>(['power', 'manufacture', 'trading', 'office', 'reception'])
const MLYNAR_BONUS_TYPES = new Set<Assignment['roomType']>(['power', 'office', 'reception'])

const RELEVANT_ROOM_TYPES: Record<Assignment['roomType'], string> = {
  office: 'HIRE',
  reception: 'MEETING',
  control: 'CONTROL',
  manufacture: 'MANUFACTURE',
  trading: 'TRADING',
  power: 'POWER',
  recycle: 'RECYCLE',
}

const CONSUME_RE = /心情每小时消耗([+-])([\d.]+)/
const RECOVER_RE = /心情每小时恢复\+([\d.]+)/
const SCOPE_OTHERS_RE = /除自身以外|其余干员/
const SCOPE_ROOM_RE = /当前制造站内所有干员|贸易站内(?:全体)?干员|全体心情|控制中枢内所有干员/
const SAME_ROOM_RE = /当与(.+?)在同一个(?:制造站|贸易站)时/
const CONTROL_TOGETHER_RE = /当与(.+?)进驻控制中枢一起工作时/

type MoodScope = 'room' | 'others' | 'self'

interface ParsedMoraleSkill {
  isCustomMood: boolean
  mentionsDorm: boolean
  requiresExpRecipe: boolean
  isTexasPartner: boolean
  isMeetSpdCostChar: boolean
  sameRoomPartnerName: string | null
  controlTogetherPartnerName: string | null
  consumptionDelta: number | null
  moodScope: MoodScope
}

const parsedMoraleSkillCache = new WeakMap<OperatorSkill, ParsedMoraleSkill>()

interface CompiledMoraleSkill {
  skill: OperatorSkill
  roomTypeCode: number
  parsed: ParsedMoraleSkill
}

const EMPTY_COMPILED_MORALE_SKILLS: readonly CompiledMoraleSkill[] = []
const compiledMoraleSkillsCache = new WeakMap<OperatorRecord, readonly CompiledMoraleSkill[]>()

function skillRoomTypeToCode(roomType: string): number {
  switch (roomType) {
    case 'CONTROL': return 0
    case 'MANUFACTURE': return 1
    case 'TRADING': return 2
    case 'POWER': return 3
    case 'HIRE': return 4
    case 'MEETING': return 5
    case 'RECYCLE': return 6
    default: return -1
  }
}

function getParsedMoraleSkill(skill: OperatorSkill): ParsedMoraleSkill {
  let cached = parsedMoraleSkillCache.get(skill)
  if (cached !== undefined) return cached

  const desc = skill.description
  const buffId = skill.buffId

  let delta: number | null = null
  const consume = CONSUME_RE.exec(desc)
  if (consume) {
    delta = (consume[1] === '+' ? 1 : -1) * Number(consume[2])
  } else {
    const recover = RECOVER_RE.exec(desc)
    if (recover) delta = -Number(recover[1])
  }

  const scope: MoodScope = SCOPE_OTHERS_RE.test(desc)
    ? 'others'
    : SCOPE_ROOM_RE.test(desc)
      ? 'room'
      : 'self'

  const sameRoom = SAME_ROOM_RE.exec(desc)
  const controlTogether = CONTROL_TOGETHER_RE.exec(desc)

  cached = {
    isCustomMood: CUSTOM_MOOD_SKILLS.has(skill.name),
    mentionsDorm: desc.includes('宿舍'),
    requiresExpRecipe: desc.includes('生产作战记录类配方时'),
    isTexasPartner: buffId === 'trade_ord_limit&cost_P[000]' || buffId === 'trade_ord_limit&cost_P[001]',
    isMeetSpdCostChar: buffId === 'meet_spd&cost_char[000]',
    sameRoomPartnerName: sameRoom ? sameRoom[1]! : null,
    controlTogetherPartnerName: controlTogether ? controlTogether[1]! : null,
    consumptionDelta: delta,
    moodScope: scope,
  }
  parsedMoraleSkillCache.set(skill, cached)
  return cached
}

function getCompiledMoraleSkills(op: OperatorRecord): readonly CompiledMoraleSkill[] {
  let cached = compiledMoraleSkillsCache.get(op)
  if (cached !== undefined) return cached
  const skills = op.skills
  let list: CompiledMoraleSkill[] | null = null
  for (let i = 0; i < skills.length; i++) {
    const skill = skills[i]!
    const roomTypeCode = skillRoomTypeToCode(skill.roomType)
    if (roomTypeCode < 0) continue
    const parsed = getParsedMoraleSkill(skill)
    if (parsed.isCustomMood || parsed.mentionsDorm || parsed.consumptionDelta === null) continue
    const entry: CompiledMoraleSkill = { skill, roomTypeCode, parsed }
    if (list === null) list = [entry]
    else list.push(entry)
  }
  cached = list ?? EMPTY_COMPILED_MORALE_SKILLS
  compiledMoraleSkillsCache.set(op, cached)
  return cached
}

function hasControlSkillOp(op: OperatorRecord, buffId: string): boolean {
  const skills = op.skills
  for (let i = 0; i < skills.length; i++) {
    const s = skills[i]!
    if (s.roomType === 'CONTROL' && s.buffId === buffId) return true
  }
  return false
}

function hasBuff(op: OperatorRecord, buffId: string): boolean {
  const skills = op.skills
  for (let i = 0; i < skills.length; i++) {
    if (skills[i]!.buffId === buffId) return true
  }
  return false
}

function dormitoryRecoveryPerHour(config: AppConfig) {
  let sum = 0
  let count = 0
  const dorms = config.facilities.dormitories
  for (let i = 0; i < dorms.length; i++) {
    const level = dorms[i]!
    if (level > 0) {
      sum += 1.5 + level * 0.5
      count++
    }
  }
  return count ? sum / count : 0
}

function leavesAtZeroMorale(operatorId: string, config: AppConfig) {
  return operatorId !== 'char_285_medic2' && !(config.workaholicOperatorIds ?? []).includes(operatorId)
}

function hasControlSkill(a: Assignment | undefined, buffId: string): boolean {
  if (a === undefined) return false
  const skills = a.operator.skills
  for (let i = 0; i < skills.length; i++) {
    const s = skills[i]!
    if (s.roomType === 'CONTROL' && s.buffId === buffId) return true
  }
  return false
}

function selected(config: AppConfig, ids: readonly string[]): OperatorRecord[] {
  const result: OperatorRecord[] = []
  const records = config.operatorRecords
  if (records !== undefined) {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!
      const op = records[id] ?? OPERATOR_MAP.get(id)
      if (op !== undefined) result.push(op)
    }
  } else {
    for (let i = 0; i < ids.length; i++) {
      const op = OPERATOR_MAP.get(ids[i]!)
      if (op !== undefined) result.push(op)
    }
  }
  return result
}

function assignments(config: AppConfig): Assignment[] {
  const result: Assignment[] = []
  const controlIds = config.controlOperatorIds
  if (controlIds.length > 0) {
    const controlPeers = selected(config, controlIds)
    for (let i = 0; i < controlPeers.length; i++) {
      result.push({ operator: controlPeers[i]!, roomId: '控制中枢', roomType: 'control', peers: controlPeers })
    }
  }
  const rooms = config.rooms
  for (let i = 0; i < rooms.length; i++) {
    const room = rooms[i]!
    const opIds = room.operatorIds
    if (opIds.length === 0) continue
    const peers = selected(config, opIds)
    for (let j = 0; j < peers.length; j++) {
      result.push({ operator: peers[j]!, roomId: room.id, roomType: room.type, room, peers })
    }
  }
  const facilities = config.facilities
  const facOps = config.facilityOperatorIds
  if (facilities.office) {
    const ids = facOps.office
    if (ids !== undefined && ids.length > 0) {
      const peers = selected(config, ids)
      for (let j = 0; j < peers.length; j++) result.push({ operator: peers[j]!, roomId: 'office', roomType: 'office', peers })
    }
  }
  if (facilities.reception) {
    const ids = facOps.reception
    if (ids !== undefined && ids.length > 0) {
      const peers = selected(config, ids)
      for (let j = 0; j < peers.length; j++) result.push({ operator: peers[j]!, roomId: 'reception', roomType: 'reception', peers })
    }
  }
  if (facilities.recycle) {
    const ids = facOps.recycle
    if (ids !== undefined && ids.length > 0) {
      const peers = selected(config, ids)
      for (let j = 0; j < peers.length; j++) result.push({ operator: peers[j]!, roomId: 'recycle', roomType: 'recycle', peers })
    }
  }
  return result
}

function conditionMatchesParsed(
  skill: OperatorSkill,
  parsed: ParsedMoraleSkill,
  assignment: Assignment,
  activeIds: Set<string>,
  config: AppConfig,
): boolean {
  if (parsed.isMeetSpdCostChar) {
    const activePeerIds: string[] = []
    const peers = assignment.peers
    for (let i = 0; i < peers.length; i++) {
      const id = peers[i]!.charId
      if (activeIds.has(id) && isSupportOperatorWorking(config, id, activeIds)) {
        activePeerIds.push(id)
      }
    }
    if (!supportSkillConditionMatches(skill, assignment.operator.charId, activePeerIds)) return false
  }
  if (parsed.requiresExpRecipe && assignment.room?.product !== 'exp') return false
  if (parsed.isTexasPartner) {
    const peers = assignment.peers
    for (let i = 0; i < peers.length; i++) {
      if (peers[i]!.name === '德克萨斯') return true
    }
    return false
  }
  if (parsed.sameRoomPartnerName !== null) {
    const targetName = parsed.sameRoomPartnerName
    const peers = assignment.peers
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i]!
      if (peer.name === targetName && activeIds.has(peer.charId)) return true
    }
    return false
  }
  if (parsed.controlTogetherPartnerName !== null) {
    const targetName = parsed.controlTogetherPartnerName
    const peers = assignment.peers
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i]!
      if (peer.name === targetName && activeIds.has(peer.charId)) return true
    }
    return false
  }
  return true
}

function computeRates(
  config: AppConfig,
  all: Assignment[],
  activeIds: Set<string>,
  getMorale: () => Map<string, number>,
  includeDetails: boolean,
): RateSnapshot {
  const rates: Record<string, number> = {}
  const details: Record<string, string[]> = {}

  const active: Assignment[] = []
  const activeControl: Assignment[] = []

  // Control center special operators (at most 5 in control, single switch avoids Map + 22 lookups)
  let amiyaInControl: Assignment | undefined
  let lingInControl: Assignment | undefined
  let chenInControl: Assignment | undefined
  let kroos2InControl: Assignment | undefined
  let lava2InControl: Assignment | undefined
  let hbisc2InControl: Assignment | undefined
  let ashInControl: Assignment | undefined
  let blitzInControl: Assignment | undefined
  let rfrostInControl: Assignment | undefined
  let tachakInControl: Assignment | undefined
  let gnosisInControl: Assignment | undefined
  let pocaInControl: Assignment | undefined
  let hmauInControl: Assignment | undefined
  let varkisInControl: Assignment | undefined
  let theresaInControl: Assignment | undefined
  let chongyueInControl: Assignment | undefined
  let sakikoInControl: Assignment | undefined
  let mutsumiInControl: Assignment | undefined
  let dolrisInControl: Assignment | undefined
  let amorisInControl: Assignment | undefined
  let tmorisInControl: Assignment | undefined
  let gladiiaInControl: Assignment | undefined
  let mlynarInControl: Assignment | undefined
  let wisdelInControl: Assignment | undefined

  let waaiFuRooms: Set<string> | null = null
  let chimes: Assignment | undefined
  let shu: Assignment | undefined

  for (let i = 0; i < all.length; i++) {
    const assignment = all[i]!
    const charId = assignment.operator.charId
    if (!activeIds.has(charId)) continue
    active.push(assignment)
    const rt = assignment.roomType
    if (rt === 'control') {
      activeControl.push(assignment)
      if (amiyaInControl === undefined && assignment.operator.name === '阿米娅') amiyaInControl = assignment
      switch (charId) {
        case 'char_2023_ling': if (lingInControl === undefined) lingInControl = assignment; break
        case 'char_010_chen': if (chenInControl === undefined) chenInControl = assignment; break
        case 'char_1021_kroos2': if (kroos2InControl === undefined) kroos2InControl = assignment; break
        case 'char_1011_lava2': if (lava2InControl === undefined) lava2InControl = assignment; break
        case 'char_1024_hbisc2': if (hbisc2InControl === undefined) hbisc2InControl = assignment; break
        case 'char_456_ash': if (ashInControl === undefined) ashInControl = assignment; break
        case 'char_457_blitz': if (blitzInControl === undefined) blitzInControl = assignment; break
        case 'char_458_rfrost': if (rfrostInControl === undefined) rfrostInControl = assignment; break
        case 'char_459_tachak': if (tachakInControl === undefined) tachakInControl = assignment; break
        case 'char_206_gnosis': if (gnosisInControl === undefined) gnosisInControl = assignment; break
        case 'char_197_poca': if (pocaInControl === undefined) pocaInControl = assignment; break
        case 'char_226_hmau': if (hmauInControl === undefined) hmauInControl = assignment; break
        case 'char_4166_varkis': if (varkisInControl === undefined) varkisInControl = assignment; break
        case 'char_4134_cetsyr': if (theresaInControl === undefined) theresaInControl = assignment; break
        case 'char_2024_chyue': if (chongyueInControl === undefined) chongyueInControl = assignment; break
        case 'char_4182_oblvns': if (sakikoInControl === undefined) sakikoInControl = assignment; break
        case 'char_4183_mortis': if (mutsumiInControl === undefined) mutsumiInControl = assignment; break
        case 'char_4184_dolris': if (dolrisInControl === undefined) dolrisInControl = assignment; break
        case 'char_4185_amoris': if (amorisInControl === undefined) amorisInControl = assignment; break
        case 'char_4186_tmoris': if (tmorisInControl === undefined) tmorisInControl = assignment; break
        case 'char_474_glady': if (gladiiaInControl === undefined) gladiiaInControl = assignment; break
        case 'char_4064_mlynar': if (mlynarInControl === undefined) mlynarInControl = assignment; break
        case 'char_1035_wisdel': if (wisdelInControl === undefined) wisdelInControl = assignment; break
      }
    } else if (rt === 'manufacture') {
      if (charId === 'char_243_waaifu') {
        if (waaiFuRooms === null) waaiFuRooms = new Set<string>()
        waaiFuRooms.add(assignment.roomId)
      } else if (shu === undefined && charId === 'char_2025_shu') {
        shu = assignment
      }
    } else if (rt === 'trading') {
      if (chimes === undefined && charId === 'char_4083_chimes') {
        chimes = assignment
      }
    }
  }

  const activeControlCount = activeControl.length

  const lingResetsSuiConsumption = lingInControl !== undefined && hasBuff(lingInControl.operator, 'control_facCostReset[000]')
  let resetConsumptionIds: Set<string> | null = null
  if (lingResetsSuiConsumption) {
    resetConsumptionIds = new Set<string>()
    for (let i = 0; i < activeControlCount; i++) {
      const op = activeControl[i]!.operator
      if (isFaction(op, 'sui')) resetConsumptionIds.add(op.charId)
    }
  }

  let cachedEnthusiasm: number | null = null
  const getEnthusiasm = (): number => {
    if (cachedEnthusiasm !== null) return cachedEnthusiasm
    let val = 0
    if (tmorisInControl !== undefined) val += 10
    if (mutsumiInControl !== undefined) val += 20
    if (amorisInControl !== undefined) val += 10
    if (dolrisInControl !== undefined) {
      let builtDormCount = 0
      const dorms = config.facilities.dormitories
      for (let i = 0; i < dorms.length; i++) {
        if (dorms[i]! > 0) builtDormCount++
      }
      val += Math.max(0, Math.min(builtDormCount * 5, config.dormitoryOccupantCount))
    }
    cachedEnthusiasm = val
    return val
  }

  let cachedFireworks: number | null = null
  const getFireworks = (): number => {
    if (cachedFireworks !== null) return cachedFireworks
    cachedFireworks = deriveWorldlyFireworks(config, activeIds, getMorale())
    return cachedFireworks
  }

  const add = (id: string, delta: number, detail?: string) => {
    if (resetConsumptionIds !== null && resetConsumptionIds.has(id)) return
    if (delta !== 0) {
      rates[id] = (rates[id] ?? 0) + delta
    } else if (rates[id] === undefined) {
      rates[id] = 0
    }
    if (includeDetails && detail !== undefined) {
      const targetDetails = details[id]
      if (targetDetails === undefined) {
        details[id] = [detail]
      } else if (!targetDetails.includes(detail)) {
        targetDetails.push(detail)
      }
    }
  }
  const addAll = (targets: readonly Assignment[], delta: number, detail?: string) => {
    for (let i = 0; i < targets.length; i++) add(targets[i]!.operator.charId, delta, detail)
  }

  const controlBaseReduction = activeControlCount * 0.05
  const controlBaseRate = 1 - controlBaseReduction
  const controlBaseLabel = includeDetails ? `控制中枢 ${activeControlCount} 人：-${controlBaseReduction.toFixed(2)}/h` : ''

  for (let i = 0; i < active.length; i++) {
    const assignment = active[i]!
    let rate = controlBaseRate
    let roomCount = 0
    let roomReduction = 0
    if (assignment.roomType === 'manufacture' || assignment.roomType === 'trading') {
      roomCount = assignment.room?.operatorIds.length ?? 0
      roomReduction = roomCount >= 3 ? 0.1 : roomCount >= 2 ? 0.05 : 0
      if (roomReduction) rate -= roomReduction
    }
    const id = assignment.operator.charId
    rates[id] = rate
    if (includeDetails) {
      const baseDetails = ['基础消耗 1/h', controlBaseLabel]
      if (roomReduction) {
        baseDetails.push(`${roomCount} 人进驻减免：-${roomReduction.toFixed(2)}/h`)
      }
      if (resetConsumptionIds !== null && resetConsumptionIds.has(id)) {
        baseDetails.push('令·杯莫停：同中枢岁干员仅保留基础消耗与中枢人数减免')
      }
      details[id] = baseDetails
    }
  }

  for (let i = 0; i < active.length; i++) {
    const source = active[i]!
    const targetRoomType = RELEVANT_ROOM_TYPES[source.roomType]
    const skills = source.operator.skills
    for (let j = 0; j < skills.length; j++) {
      const skill = skills[j]!
      if (skill.roomType !== targetRoomType) continue
      const parsed = getParsedMoraleSkill(skill)
      if (parsed.isCustomMood || parsed.mentionsDorm) continue
      const delta = parsed.consumptionDelta
      if (delta === null) continue
      if (!conditionMatchesParsed(skill, parsed, source, activeIds, config)) continue
      const scope = parsed.moodScope
      if (delta > 0 && scope === 'self' && waaiFuRooms !== null && waaiFuRooms.has(source.roomId)) {
        if (includeDetails) {
          add(source.operator.charId, 0, `槐琥·团队精神：消除 ${source.operator.name}·${skill.name} 的自身消耗`)
        }
        continue
      }
      const detail = includeDetails
        ? `${source.operator.name}·${skill.name}：${delta > 0 ? '+' : ''}${delta}/h`
        : undefined
      if (scope === 'self') {
        add(source.operator.charId, delta, detail)
      } else {
        const peers = source.peers
        const sourceId = source.operator.charId
        for (let k = 0; k < peers.length; k++) {
          const peerId = peers[k]!.charId
          if (!activeIds.has(peerId)) continue
          if (scope === 'others' && peerId === sourceId) continue
          add(peerId, delta, detail)
        }
      }
    }
  }

  if (activeControlCount > 0) {
    const applyCountRecovery = (
      source: Assignment | undefined,
      buffId: string,
      predicate: (operator: OperatorRecord) => boolean,
      amount: number,
      label: string,
    ) => {
      if (!hasControlSkill(source, buffId)) return
      let count = 0
      for (let i = 0; i < activeControlCount; i++) {
        if (predicate(activeControl[i]!.operator)) count++
      }
      if (count) {
        addAll(
          activeControl,
          -count * amount,
          includeDetails ? `${label}：${count} 人，-${(count * amount).toFixed(2)}/h` : undefined,
        )
      }
    }

    if (chenInControl !== undefined) {
      applyCountRecovery(chenInControl, 'control_mp_cost&faction[000]', (operator) => isFaction(operator, 'lgd'), 0.05, '陈·德才兼备')
    }
    if (kroos2InControl !== undefined) {
      applyCountRecovery(kroos2InControl, 'control_mp_cost&faction[900]', isAlter, 0.05, includeDetails ? `${kroos2InControl.operator.name}·异格者` : '')
    }
    if (lava2InControl !== undefined) {
      applyCountRecovery(lava2InControl, 'control_mp_cost&faction[900]', isAlter, 0.05, includeDetails ? `${lava2InControl.operator.name}·异格者` : '')
    }
    if (hbisc2InControl !== undefined) {
      applyCountRecovery(hbisc2InControl, 'control_mp_cost&faction[900]', isAlter, 0.05, includeDetails ? `${hbisc2InControl.operator.name}·异格者` : '')
    }
    if (ashInControl !== undefined) {
      applyCountRecovery(ashInControl, 'control_mp_cost&faction[990]', (operator) => isFaction(operator, 'rainbow'), 0.05, includeDetails ? `${ashInControl.operator.name}·彩虹小队` : '')
    }
    if (blitzInControl !== undefined) {
      applyCountRecovery(blitzInControl, 'control_mp_cost&faction[990]', (operator) => isFaction(operator, 'rainbow'), 0.05, includeDetails ? `${blitzInControl.operator.name}·彩虹小队` : '')
    }
    if (rfrostInControl !== undefined) {
      applyCountRecovery(rfrostInControl, 'control_mp_cost&faction[990]', (operator) => isFaction(operator, 'rainbow'), 0.05, includeDetails ? `${rfrostInControl.operator.name}·彩虹小队` : '')
    }
    if (tachakInControl !== undefined) {
      applyCountRecovery(tachakInControl, 'control_mp_cost&faction[990]', (operator) => isFaction(operator, 'rainbow'), 0.05, includeDetails ? `${tachakInControl.operator.name}·彩虹小队` : '')
    }
    if (gnosisInControl !== undefined) {
      applyCountRecovery(gnosisInControl, 'control_mp_cost&faction[030]', (operator) => isFaction(operator, 'kjerag', 'karlan'), 0.05, '灵知·幕后指挥')
    }
    if (pocaInControl !== undefined) {
      applyCountRecovery(pocaInControl, 'control_mp_cost&faction[020]', (operator) => isFaction(operator, 'student'), 0.05, '早露·学生会会长')
    }

    if (hmauInControl !== undefined && hasControlSkill(hmauInControl, 'control_mp_cost&faction2[000]')) {
      const leeOperators: Assignment[] = []
      for (let i = 0; i < activeControlCount; i++) {
        const item = activeControl[i]!
        if (isFaction(item.operator, 'lee')) leeOperators.push(item)
      }
      if (leeOperators.length) {
        addAll(
          activeControl,
          -leeOperators.length * 0.05,
          includeDetails ? `吽·坚毅随和：全员 -${(leeOperators.length * 0.05).toFixed(2)}/h` : undefined,
        )
        const leeDetail = includeDetails ? `吽·坚毅随和：鲤氏派系额外 -${(leeOperators.length * 0.2).toFixed(2)}/h` : undefined
        const leeDelta = -leeOperators.length * 0.2
        for (let i = 0; i < leeOperators.length; i++) {
          add(leeOperators[i]!.operator.charId, leeDelta, leeDetail)
        }
      }
    }

    if (varkisInControl !== undefined) {
      for (let i = 0; i < activeControlCount; i++) {
        const item = activeControl[i]!
        if (item.operator.charId !== varkisInControl.operator.charId && isFaction(item.operator, 'sargon')) {
          add(varkisInControl.operator.charId, 0.02, includeDetails ? '摆渡人·英雄的骄傲·β：与萨尔贡干员同驻，+0.02/h' : undefined)
          break
        }
      }
    }

    if (theresaInControl !== undefined && amiyaInControl !== undefined && hasBuff(theresaInControl.operator, 'control_mp_cost_double[001]')) {
      add(theresaInControl.operator.charId, -0.1, includeDetails ? '魔王·“未完的故事”：与阿米娅同驻，-0.1/h' : undefined)
      add(amiyaInControl.operator.charId, -0.1, includeDetails ? '魔王·“未完的故事”：与魔王同驻，-0.1/h' : undefined)
    }

    if (chongyueInControl !== undefined) {
      add(chongyueInControl.operator.charId, 0.5, includeDetails ? '重岳·知我为我：+0.5/h' : undefined)
    }

    if (sakikoInControl !== undefined) {
      const enthusiasm = getEnthusiasm()
      if (enthusiasm >= 40) {
        add(sakikoInControl.operator.charId, 0.05, includeDetails ? `丰川祥子·生活的重压：热情值 ${enthusiasm}，+0.05/h` : undefined)
      }
    }
    if (mutsumiInControl !== undefined) {
      if (sakikoInControl !== undefined && hasBuff(mutsumiInControl.operator, 'control_mp_cost_reset[000]')) {
        if (includeDetails) {
          add(mutsumiInControl.operator.charId, 0, '若叶睦·互为半身：与丰川祥子同驻，消除自身技能消耗')
        }
      } else {
        const enthusiasm = getEnthusiasm()
        const delta = Math.floor(enthusiasm / 8) * 0.01
        if (delta) {
          add(mutsumiInControl.operator.charId, delta, includeDetails ? `若叶睦·演技的怪物：热情值 ${enthusiasm}，+${delta.toFixed(2)}/h` : undefined)
        }
      }
    }
    if (sakikoInControl !== undefined) {
      if (dolrisInControl !== undefined && hasBuff(dolrisInControl.operator, 'control_dorm_rec2[000]')) {
        add(sakikoInControl.operator.charId, -0.1, includeDetails ? '三角初华·羁绊相生：丰川祥子 -0.1/h' : undefined)
      }
      if (amorisInControl !== undefined && hasBuff(amorisInControl.operator, 'control_mp&meet_spd[000]')) {
        add(sakikoInControl.operator.charId, 0.05, includeDetails ? '祐天寺若麦·成效优先：丰川祥子 +0.05/h' : undefined)
      }
    }

    if (gladiiaInControl !== undefined) {
      // cc.g.abyssal: physical presence, not productive/positive-morale workers.
      const morale = getMorale()
      const dormIds = new Set<string>()
      const dorms = config.facilityOperatorIds.dormitories
      for (let i = 0; i < dorms.length; i++) {
        const dorm = dorms[i]!
        for (let j = 0; j < dorm.length; j++) dormIds.add(dorm[j]!)
      }
      const seenPresent = new Set<string>()
      let outside = 0
      let restingCount = 0
      let full = 0
      const zeroMoraleSet = config.zeroMoraleOperatorIds.length > 0 ? new Set(config.zeroMoraleOperatorIds) : null
      const visitIds = (ids: readonly string[]) => {
        for (let i = 0; i < ids.length; i++) {
          const id = ids[i]!
          if (seenPresent.has(id)) continue
          seenPresent.add(id)
          const op = operatorFor(config, id)
          if (op === undefined || !isFaction(op, 'abyssal')) continue
          if (dormIds.has(op.charId)) {
            restingCount++
            const m = morale.get(op.charId) ?? (zeroMoraleSet !== null && zeroMoraleSet.has(op.charId) ? 0 : config.operatorMorale[op.charId] ?? 24)
            if (m >= 24 - 1e-8) full++
          } else {
            outside++
          }
        }
      }
      for (let i = 0; i < config.rooms.length; i++) visitIds(config.rooms[i]!.operatorIds)
      visitIds(config.controlOperatorIds)
      for (let i = 0; i < dorms.length; i++) visitIds(dorms[i]!)
      visitIds(config.facilityOperatorIds.reception)
      visitIds(config.facilityOperatorIds.workshop)
      visitIds(config.facilityOperatorIds.office)
      visitIds(config.facilityOperatorIds.training)
      visitIds(recyclingOccupants(config))
      visitIds(config.efficiencyResources.extraWorkplaceOperatorIds)

      const delta = 0.5 * (outside - restingCount - full)
      add(
        gladiiaInControl.operator.charId,
        delta,
        includeDetails ? `歌蕾蒂娅·潮汐守望：宿舍外 ${outside}，宿舍内 ${restingCount}（满心情 ${full}），${delta >= 0 ? '+' : ''}${delta}/h` : undefined,
      )
    }
  }

  if (chimes !== undefined) {
    const isE2 = hasBuff(chimes.operator, 'trade_cost&bd2[001]')
    const rate = isE2 ? 0.02 : 0.01
    const fireworks = getFireworks()
    const delta = -0.1 - Math.floor(fireworks / 10) * rate
    const detail = includeDetails
      ? `铎铃·${isE2 ? '万里传书' : '跋山涉水'}：人间烟火 ${fireworks}，${delta.toFixed(2)}/h`
      : undefined
    for (let i = 0; i < active.length; i++) {
      if (active[i]!.roomId === chimes.roomId) add(active[i]!.operator.charId, delta, detail)
    }
  }

  if (shu !== undefined) {
    const delta = -0.1
    const detail = includeDetails ? `黍·春雷响，万物长：${delta.toFixed(2)}/h` : undefined
    for (let i = 0; i < active.length; i++) {
      if (active[i]!.roomId === shu.roomId) add(active[i]!.operator.charId, delta, detail)
    }
  }

  if (activeControlCount > 0) {
    const mlynarActive = mlynarInControl !== undefined && hasBuff(mlynarInControl.operator, 'control_mp_lonely[000]')
    let mlynarExpansion = 0
    if (mlynarActive) {
      let extendedCount = 0
      for (let i = 0; i < activeControlCount; i++) {
        const skills = activeControl[i]!.operator.skills
        for (let j = 0; j < skills.length; j++) {
          const s = skills[j]!
          if (s.roomType === 'CONTROL' && MLYNAR_EXTENDED_SKILLS.has(s.name)) extendedCount++
        }
      }
      mlynarExpansion = extendedCount * 0.05
    }

    let otherFacilityRecovery = 0
    let otherFacilityLabel = ''
    if (wisdelInControl !== undefined && hasBuff(wisdelInControl.operator, 'control_mp_expand_double[000]')) {
      const value = theresaInControl !== undefined ? 0.2 : 0.1
      if (value > otherFacilityRecovery) {
        otherFacilityRecovery = value
        if (includeDetails) {
          otherFacilityLabel = `维什戴尔·巴别塔之帜${value === 0.2 ? '（魔王联动）' : ''}`
        }
      }
    }
    if (chongyueInControl !== undefined && hasBuff(chongyueInControl.operator, 'control_mp_bd_cost_expand[000]')) {
      const fireworks = getFireworks()
      const value = 0.05 + Math.floor(fireworks / 20) * 0.05
      if (value > otherFacilityRecovery) {
        otherFacilityRecovery = value
        if (includeDetails) {
          otherFacilityLabel = `重岳·孤光共照（人间烟火 ${fireworks}）`
        }
      }
    }
    if (mlynarActive || otherFacilityRecovery > 0) {
      // cc.c.room2 explicitly lists these five facilities; recycling is outside its scope.
      for (let i = 0; i < active.length; i++) {
        const target = active[i]!
        if (!MLYNAR_OTHER_FACILITY_TYPES.has(target.roomType)) continue
        const mlynarRecovery = mlynarActive ? mlynarExpansion + (MLYNAR_BONUS_TYPES.has(target.roomType) ? 0.1 : 0) : 0
        const recovery = Math.max(mlynarRecovery, otherFacilityRecovery)
        if (includeDetails && mlynarActive && target.roomType === 'power') {
          add(target.operator.charId, 0, '玛恩纳候选效果：发电站 -0.1/h，与扩展合计后参与同类最高')
        }
        if (recovery) {
          add(
            target.operator.charId,
            -recovery,
            includeDetails
              ? `公事公办/孤光共照/巴别塔之帜：同类最高 -${recovery.toFixed(2)}/h（${mlynarRecovery >= otherFacilityRecovery ? '玛恩纳' : otherFacilityLabel}）`
              : undefined,
          )
        }
      }
    }
  }

  return { rates, details }
}

// Reusable flat scratch buffers for details-free rate computation (synchronous, non-reentrant).
const sOps: (OperatorRecord | undefined)[] = []
const sOpIds: string[] = []
const sRoomType: number[] = [] // 0=control, 1=manufacture, 2=trading, 3=power, 4=office, 5=reception, 6=recycle
const sGroupStart: number[] = []
const sGroupEnd: number[] = []
const sRoom: (OutputRoom | undefined)[] = []
const sRate: number[] = []
const sReset: number[] = []
const sHasWaaiFu: number[] = []

const NO_DETAILS_OPT = { includeDetails: false } as const

function computeRatesFast(
  config: AppConfig,
  externalActiveIds?: Set<string>,
  externalMorale?: Map<string, number>,
  externalFireworks?: number,
): Record<string, number> {
  const records = config.operatorRecords
  const operatorMorale = config.operatorMorale
  const zeroIds = config.zeroMoraleOperatorIds
  const zeroLen = zeroIds.length
  const zeroMoraleSet = externalActiveIds === undefined && zeroLen > 4 ? new Set<string>(zeroIds) : null

  let count = 0
  let activeControlCount = 0

  let amiyaIdx = -1
  let lingIdx = -1
  let chenIdx = -1
  let kroos2Idx = -1
  let lava2Idx = -1
  let hbisc2Idx = -1
  let ashIdx = -1
  let blitzIdx = -1
  let rfrostIdx = -1
  let tachakIdx = -1
  let gnosisIdx = -1
  let pocaIdx = -1
  let hmauIdx = -1
  let varkisIdx = -1
  let theresaIdx = -1
  let chongyueIdx = -1
  let sakikoIdx = -1
  let mutsumiIdx = -1
  let dolrisIdx = -1
  let amorisIdx = -1
  let tmorisIdx = -1
  let gladiiaIdx = -1
  let mlynarIdx = -1
  let wisdelIdx = -1
  let chimesIdx = -1
  let shuIdx = -1

  // Pass 1a: control center (always indices 0 .. activeControlCount - 1)
  const controlIds = config.controlOperatorIds
  if (controlIds.length > 0) {
    for (let i = 0; i < controlIds.length; i++) {
      const rawId = controlIds[i]!
      const op = records !== undefined ? (records[rawId] ?? OPERATOR_MAP.get(rawId)) : OPERATOR_MAP.get(rawId)
      if (op === undefined) continue
      const id = op.charId
      let isActive: boolean
      if (externalActiveIds !== undefined) {
        isActive = externalActiveIds.has(id)
      } else {
        const isZero = zeroLen > 0 && SUPPORT_OPERATOR_ID_SET.has(id) &&
          (zeroMoraleSet !== null ? zeroMoraleSet.has(id) : zeroIds.includes(id))
        if (isZero) {
          isActive = false
        } else {
          const m = operatorMorale[id]
          isActive = m === undefined || m > 0
        }
      }
      if (!isActive) continue
      const idx = count++
      sOps[idx] = op
      sOpIds[idx] = id
      sRoomType[idx] = 0
      sGroupStart[idx] = 0
      sRoom[idx] = undefined
      sHasWaaiFu[idx] = 0
      if (amiyaIdx === -1 && op.name === '阿米娅') amiyaIdx = idx
      switch (id) {
        case 'char_2023_ling': if (lingIdx === -1) lingIdx = idx; break
        case 'char_010_chen': if (chenIdx === -1) chenIdx = idx; break
        case 'char_1021_kroos2': if (kroos2Idx === -1) kroos2Idx = idx; break
        case 'char_1011_lava2': if (lava2Idx === -1) lava2Idx = idx; break
        case 'char_1024_hbisc2': if (hbisc2Idx === -1) hbisc2Idx = idx; break
        case 'char_456_ash': if (ashIdx === -1) ashIdx = idx; break
        case 'char_457_blitz': if (blitzIdx === -1) blitzIdx = idx; break
        case 'char_458_rfrost': if (rfrostIdx === -1) rfrostIdx = idx; break
        case 'char_459_tachak': if (tachakIdx === -1) tachakIdx = idx; break
        case 'char_206_gnosis': if (gnosisIdx === -1) gnosisIdx = idx; break
        case 'char_197_poca': if (pocaIdx === -1) pocaIdx = idx; break
        case 'char_226_hmau': if (hmauIdx === -1) hmauIdx = idx; break
        case 'char_4166_varkis': if (varkisIdx === -1) varkisIdx = idx; break
        case 'char_4134_cetsyr': if (theresaIdx === -1) theresaIdx = idx; break
        case 'char_2024_chyue': if (chongyueIdx === -1) chongyueIdx = idx; break
        case 'char_4182_oblvns': if (sakikoIdx === -1) sakikoIdx = idx; break
        case 'char_4183_mortis': if (mutsumiIdx === -1) mutsumiIdx = idx; break
        case 'char_4184_dolris': if (dolrisIdx === -1) dolrisIdx = idx; break
        case 'char_4185_amoris': if (amorisIdx === -1) amorisIdx = idx; break
        case 'char_4186_tmoris': if (tmorisIdx === -1) tmorisIdx = idx; break
        case 'char_474_glady': if (gladiiaIdx === -1) gladiiaIdx = idx; break
        case 'char_4064_mlynar': if (mlynarIdx === -1) mlynarIdx = idx; break
        case 'char_1035_wisdel': if (wisdelIdx === -1) wisdelIdx = idx; break
      }
    }
    activeControlCount = count
    for (let i = 0; i < activeControlCount; i++) sGroupEnd[i] = activeControlCount
  }

  const controlBaseRate = 1 - activeControlCount * 0.05
  for (let i = 0; i < activeControlCount; i++) sRate[i] = controlBaseRate

  // Pass 1b: output rooms (manufacture=1, trading=2, power=3)
  const rooms = config.rooms
  for (let r = 0; r < rooms.length; r++) {
    const room = rooms[r]!
    const opIds = room.operatorIds
    const opLen = opIds.length
    if (opLen === 0) continue
    const rt = room.type === 'manufacture' ? 1 : room.type === 'trading' ? 2 : 3
    const baseRate = rt !== 3
      ? controlBaseRate - (opLen >= 3 ? 0.1 : opLen >= 2 ? 0.05 : 0)
      : controlBaseRate
    const groupStart = count
    let roomHasWaaiFu = 0
    for (let j = 0; j < opLen; j++) {
      const rawId = opIds[j]!
      const op = records !== undefined ? (records[rawId] ?? OPERATOR_MAP.get(rawId)) : OPERATOR_MAP.get(rawId)
      if (op === undefined) continue
      const id = op.charId
      let isActive: boolean
      if (externalActiveIds !== undefined) {
        isActive = externalActiveIds.has(id)
      } else {
        const isZero = zeroLen > 0 && SUPPORT_OPERATOR_ID_SET.has(id) &&
          (zeroMoraleSet !== null ? zeroMoraleSet.has(id) : zeroIds.includes(id))
        if (isZero) {
          isActive = false
        } else {
          const m = operatorMorale[id]
          isActive = m === undefined || m > 0
        }
      }
      if (!isActive) continue
      const idx = count++
      sOps[idx] = op
      sOpIds[idx] = id
      sRoomType[idx] = rt
      sGroupStart[idx] = groupStart
      sRoom[idx] = room
      sRate[idx] = baseRate
      if (rt === 1) {
        if (id === 'char_243_waaifu') roomHasWaaiFu = 1
        else if (shuIdx === -1 && id === 'char_2025_shu') shuIdx = idx
      } else if (rt === 2) {
        if (chimesIdx === -1 && id === 'char_4083_chimes') chimesIdx = idx
      }
    }
    for (let k = groupStart; k < count; k++) {
      sGroupEnd[k] = count
      sHasWaaiFu[k] = roomHasWaaiFu
    }
  }

  // Pass 1c: office (4), reception (5), recycle (6)
  const facilities = config.facilities
  const facOps = config.facilityOperatorIds
  if (facilities.office) {
    const ids = facOps.office
    if (ids !== undefined && ids.length > 0) {
      const groupStart = count
      for (let j = 0; j < ids.length; j++) {
        const rawId = ids[j]!
        const op = records !== undefined ? (records[rawId] ?? OPERATOR_MAP.get(rawId)) : OPERATOR_MAP.get(rawId)
        if (op === undefined) continue
        const id = op.charId
        let isActive: boolean
        if (externalActiveIds !== undefined) {
          isActive = externalActiveIds.has(id)
        } else {
          const isZero = zeroLen > 0 && SUPPORT_OPERATOR_ID_SET.has(id) &&
            (zeroMoraleSet !== null ? zeroMoraleSet.has(id) : zeroIds.includes(id))
          if (isZero) {
            isActive = false
          } else {
            const m = operatorMorale[id]
            isActive = m === undefined || m > 0
          }
        }
        if (!isActive) continue
        const idx = count++
        sOps[idx] = op
        sOpIds[idx] = id
        sRoomType[idx] = 4
        sGroupStart[idx] = groupStart
        sRoom[idx] = undefined
        sRate[idx] = controlBaseRate
        sHasWaaiFu[idx] = 0
      }
      for (let k = groupStart; k < count; k++) sGroupEnd[k] = count
    }
  }
  if (facilities.reception) {
    const ids = facOps.reception
    if (ids !== undefined && ids.length > 0) {
      const groupStart = count
      for (let j = 0; j < ids.length; j++) {
        const rawId = ids[j]!
        const op = records !== undefined ? (records[rawId] ?? OPERATOR_MAP.get(rawId)) : OPERATOR_MAP.get(rawId)
        if (op === undefined) continue
        const id = op.charId
        let isActive: boolean
        if (externalActiveIds !== undefined) {
          isActive = externalActiveIds.has(id)
        } else {
          const isZero = zeroLen > 0 && SUPPORT_OPERATOR_ID_SET.has(id) &&
            (zeroMoraleSet !== null ? zeroMoraleSet.has(id) : zeroIds.includes(id))
          if (isZero) {
            isActive = false
          } else {
            const m = operatorMorale[id]
            isActive = m === undefined || m > 0
          }
        }
        if (!isActive) continue
        const idx = count++
        sOps[idx] = op
        sOpIds[idx] = id
        sRoomType[idx] = 5
        sGroupStart[idx] = groupStart
        sRoom[idx] = undefined
        sRate[idx] = controlBaseRate
        sHasWaaiFu[idx] = 0
      }
      for (let k = groupStart; k < count; k++) sGroupEnd[k] = count
    }
  }
  if (facilities.recycle) {
    const ids = facOps.recycle
    if (ids !== undefined && ids.length > 0) {
      const groupStart = count
      for (let j = 0; j < ids.length; j++) {
        const rawId = ids[j]!
        const op = records !== undefined ? (records[rawId] ?? OPERATOR_MAP.get(rawId)) : OPERATOR_MAP.get(rawId)
        if (op === undefined) continue
        const id = op.charId
        let isActive: boolean
        if (externalActiveIds !== undefined) {
          isActive = externalActiveIds.has(id)
        } else {
          const isZero = zeroLen > 0 &&
            (zeroMoraleSet !== null ? zeroMoraleSet.has(id) : zeroIds.includes(id))
          if (isZero) {
            isActive = false
          } else {
            const m = operatorMorale[id]
            isActive = m === undefined || m > 0
          }
        }
        if (!isActive) continue
        const idx = count++
        sOps[idx] = op
        sOpIds[idx] = id
        sRoomType[idx] = 6
        sGroupStart[idx] = groupStart
        sRoom[idx] = undefined
        sRate[idx] = controlBaseRate
        sHasWaaiFu[idx] = 0
      }
      for (let k = groupStart; k < count; k++) sGroupEnd[k] = count
    }
  }

  if (count === 0) return {}

  const hasLingReset = lingIdx !== -1 && hasBuff(sOps[lingIdx]!, 'control_facCostReset[000]')
  if (hasLingReset) {
    for (let i = 0; i < activeControlCount; i++) {
      sReset[i] = isFaction(sOps[i]!, 'sui') ? 1 : 0
    }
  }

  let lazyActiveIds: Set<string> | undefined = externalActiveIds
  const getActiveIds = (): Set<string> => {
    if (lazyActiveIds === undefined) {
      lazyActiveIds = new Set<string>()
      for (let i = 0; i < count; i++) lazyActiveIds.add(sOpIds[i]!)
    }
    return lazyActiveIds
  }

  let lazyMorale: Map<string, number> | undefined = externalMorale
  const getMorale = (): Map<string, number> => {
    if (lazyMorale !== undefined) return lazyMorale
    lazyMorale = new Map<string, number>()
    const visit = (ids: readonly string[] | undefined, isRecycle: boolean) => {
      if (ids === undefined) return
      for (let i = 0; i < ids.length; i++) {
        const rawId = ids[i]!
        const op = records !== undefined ? (records[rawId] ?? OPERATOR_MAP.get(rawId)) : OPERATOR_MAP.get(rawId)
        if (op === undefined) continue
        const id = op.charId
        const isZero = zeroLen > 0 &&
          (isRecycle || SUPPORT_OPERATOR_ID_SET.has(id)) &&
          (zeroMoraleSet !== null ? zeroMoraleSet.has(id) : zeroIds.includes(id))
        const initial = isZero ? 0 : (operatorMorale[id] ?? 24)
        lazyMorale!.set(id, initial <= 0 ? 0 : initial >= 24 ? 24 : initial)
      }
    }
    visit(controlIds, false)
    for (let r = 0; r < rooms.length; r++) visit(rooms[r]!.operatorIds, false)
    if (facilities.office) visit(facOps.office, false)
    if (facilities.reception) visit(facOps.reception, false)
    if (facilities.recycle) visit(facOps.recycle, true)
    return lazyMorale
  }

  let cachedEnthusiasm: number | null = null
  const getEnthusiasm = (): number => {
    if (cachedEnthusiasm !== null) return cachedEnthusiasm
    let val = 0
    if (tmorisIdx !== -1) val += 10
    if (mutsumiIdx !== -1) val += 20
    if (amorisIdx !== -1) val += 10
    if (dolrisIdx !== -1) {
      let builtDormCount = 0
      const dorms = facilities.dormitories
      for (let i = 0; i < dorms.length; i++) {
        if (dorms[i]! > 0) builtDormCount++
      }
      val += Math.max(0, Math.min(builtDormCount * 5, config.dormitoryOccupantCount))
    }
    cachedEnthusiasm = val
    return val
  }

  let cachedFireworks: number | null = externalFireworks !== undefined ? externalFireworks : null
  const getFireworks = (): number => {
    if (cachedFireworks !== null) return cachedFireworks
    cachedFireworks = deriveWorldlyFireworks(config, getActiveIds(), getMorale())
    return cachedFireworks
  }

  // Pass 2: generic morale skills
  for (let i = 0; i < count; i++) {
    const op = sOps[i]!
    const compiled = getCompiledMoraleSkills(op)
    const cLen = compiled.length
    if (cLen === 0) continue
    const rt = sRoomType[i]!
    const gStart = sGroupStart[i]!
    const gEnd = sGroupEnd[i]!
    const sourceId = sOpIds[i]!
    for (let j = 0; j < cLen; j++) {
      const cs = compiled[j]!
      if (cs.roomTypeCode !== rt) continue
      const parsed = cs.parsed
      if (parsed.isMeetSpdCostChar) {
        const aIds = getActiveIds()
        const activePeerIds: string[] = []
        for (let k = gStart; k < gEnd; k++) {
          const pid = sOpIds[k]!
          if (isSupportOperatorWorking(config, pid, aIds)) activePeerIds.push(pid)
        }
        if (!supportSkillConditionMatches(cs.skill, sourceId, activePeerIds)) continue
      }
      if (parsed.requiresExpRecipe && sRoom[i]?.product !== 'exp') continue
      if (parsed.isTexasPartner) {
        const rOpIds = sRoom[i]?.operatorIds
        let hasTexas = false
        if (rOpIds !== undefined) {
          for (let k = 0; k < rOpIds.length; k++) {
            const rid = rOpIds[k]!
            const peer = records !== undefined ? (records[rid] ?? OPERATOR_MAP.get(rid)) : OPERATOR_MAP.get(rid)
            if (peer !== undefined && peer.name === '德克萨斯') {
              hasTexas = true
              break
            }
          }
        }
        if (!hasTexas) continue
      } else if (parsed.sameRoomPartnerName !== null) {
        const targetName = parsed.sameRoomPartnerName
        let found = false
        for (let k = gStart; k < gEnd; k++) {
          if (sOps[k]!.name === targetName) { found = true; break }
        }
        if (!found) continue
      } else if (parsed.controlTogetherPartnerName !== null) {
        const targetName = parsed.controlTogetherPartnerName
        let found = false
        for (let k = gStart; k < gEnd; k++) {
          if (sOps[k]!.name === targetName) { found = true; break }
        }
        if (!found) continue
      }
      const delta = parsed.consumptionDelta!
      const scope = parsed.moodScope
      if (delta > 0 && scope === 'self' && sHasWaaiFu[i] === 1) continue
      if (scope === 'self') {
        if (!hasLingReset || i >= activeControlCount || sReset[i] === 0) {
          sRate[i]! += delta
        }
      } else {
        for (let k = gStart; k < gEnd; k++) {
          if (scope === 'others' && sOpIds[k] === sourceId) continue
          if (!hasLingReset || k >= activeControlCount || sReset[k] === 0) {
            sRate[k]! += delta
          }
        }
      }
    }
  }

  // Pass 3: control center custom morale rules
  if (activeControlCount > 0) {
    const applyControlDelta = (delta: number) => {
      if (!hasLingReset) {
        for (let i = 0; i < activeControlCount; i++) sRate[i]! += delta
      } else {
        for (let i = 0; i < activeControlCount; i++) {
          if (sReset[i] === 0) sRate[i]! += delta
        }
      }
    }

    if (chenIdx !== -1 && hasControlSkillOp(sOps[chenIdx]!, 'control_mp_cost&faction[000]')) {
      let c = 0
      for (let i = 0; i < activeControlCount; i++) if (isFaction(sOps[i]!, 'lgd')) c++
      if (c > 0) applyControlDelta(-c * 0.05)
    }
    if (kroos2Idx !== -1 || lava2Idx !== -1 || hbisc2Idx !== -1) {
      let alterCount = -1
      const applyAlter = (idx: number) => {
        if (idx === -1 || !hasControlSkillOp(sOps[idx]!, 'control_mp_cost&faction[900]')) return
        if (alterCount === -1) {
          alterCount = 0
          for (let i = 0; i < activeControlCount; i++) if (isAlter(sOps[i]!)) alterCount++
        }
        if (alterCount > 0) applyControlDelta(-alterCount * 0.05)
      }
      applyAlter(kroos2Idx)
      applyAlter(lava2Idx)
      applyAlter(hbisc2Idx)
    }
    if (ashIdx !== -1 || blitzIdx !== -1 || rfrostIdx !== -1 || tachakIdx !== -1) {
      let r6Count = -1
      const applyR6 = (idx: number) => {
        if (idx === -1 || !hasControlSkillOp(sOps[idx]!, 'control_mp_cost&faction[990]')) return
        if (r6Count === -1) {
          r6Count = 0
          for (let i = 0; i < activeControlCount; i++) if (isFaction(sOps[i]!, 'rainbow')) r6Count++
        }
        if (r6Count > 0) applyControlDelta(-r6Count * 0.05)
      }
      applyR6(ashIdx)
      applyR6(blitzIdx)
      applyR6(rfrostIdx)
      applyR6(tachakIdx)
    }
    if (gnosisIdx !== -1 && hasControlSkillOp(sOps[gnosisIdx]!, 'control_mp_cost&faction[030]')) {
      let c = 0
      for (let i = 0; i < activeControlCount; i++) if (isFaction(sOps[i]!, 'kjerag', 'karlan')) c++
      if (c > 0) applyControlDelta(-c * 0.05)
    }
    if (pocaIdx !== -1 && hasControlSkillOp(sOps[pocaIdx]!, 'control_mp_cost&faction[020]')) {
      let c = 0
      for (let i = 0; i < activeControlCount; i++) if (isFaction(sOps[i]!, 'student')) c++
      if (c > 0) applyControlDelta(-c * 0.05)
    }
    if (hmauIdx !== -1 && hasControlSkillOp(sOps[hmauIdx]!, 'control_mp_cost&faction2[000]')) {
      let leeCount = 0
      let leeMask = 0
      for (let i = 0; i < activeControlCount; i++) {
        if (isFaction(sOps[i]!, 'lee')) {
          leeCount++
          leeMask |= 1 << i
        }
      }
      if (leeCount > 0) {
        applyControlDelta(-leeCount * 0.05)
        const leeDelta = -leeCount * 0.2
        for (let i = 0; i < activeControlCount; i++) {
          if ((leeMask & (1 << i)) !== 0 && (!hasLingReset || sReset[i] === 0)) {
            sRate[i]! += leeDelta
          }
        }
      }
    }
    if (varkisIdx !== -1) {
      const varkisId = sOpIds[varkisIdx]!
      for (let i = 0; i < activeControlCount; i++) {
        if (sOpIds[i] !== varkisId && isFaction(sOps[i]!, 'sargon')) {
          if (!hasLingReset || sReset[varkisIdx] === 0) sRate[varkisIdx]! += 0.02
          break
        }
      }
    }
    if (theresaIdx !== -1 && amiyaIdx !== -1 && hasBuff(sOps[theresaIdx]!, 'control_mp_cost_double[001]')) {
      if (!hasLingReset || sReset[theresaIdx] === 0) sRate[theresaIdx]! += -0.1
      if (!hasLingReset || sReset[amiyaIdx] === 0) sRate[amiyaIdx]! += -0.1
    }
    if (chongyueIdx !== -1) {
      if (!hasLingReset || sReset[chongyueIdx] === 0) sRate[chongyueIdx]! += 0.5
    }
    if (sakikoIdx !== -1) {
      const enthusiasm = getEnthusiasm()
      if (enthusiasm >= 40 && (!hasLingReset || sReset[sakikoIdx] === 0)) {
        sRate[sakikoIdx]! += 0.05
      }
    }
    if (mutsumiIdx !== -1) {
      if (!(sakikoIdx !== -1 && hasBuff(sOps[mutsumiIdx]!, 'control_mp_cost_reset[000]'))) {
        const enthusiasm = getEnthusiasm()
        const delta = Math.floor(enthusiasm / 8) * 0.01
        if (delta && (!hasLingReset || sReset[mutsumiIdx] === 0)) {
          sRate[mutsumiIdx]! += delta
        }
      }
    }
    if (sakikoIdx !== -1) {
      if (dolrisIdx !== -1 && hasBuff(sOps[dolrisIdx]!, 'control_dorm_rec2[000]')) {
        if (!hasLingReset || sReset[sakikoIdx] === 0) sRate[sakikoIdx]! += -0.1
      }
      if (amorisIdx !== -1 && hasBuff(sOps[amorisIdx]!, 'control_mp&meet_spd[000]')) {
        if (!hasLingReset || sReset[sakikoIdx] === 0) sRate[sakikoIdx]! += 0.05
      }
    }
    if (gladiiaIdx !== -1) {
      const morale = getMorale()
      const dormIds = new Set<string>()
      const dorms = facOps.dormitories
      for (let i = 0; i < dorms.length; i++) {
        const dorm = dorms[i]!
        for (let j = 0; j < dorm.length; j++) dormIds.add(dorm[j]!)
      }
      const seenPresent = new Set<string>()
      let outside = 0
      let restingCount = 0
      let full = 0
      const gZeroSet = zeroLen > 0 ? (zeroMoraleSet ?? new Set(zeroIds)) : null
      const visitIds = (ids: readonly string[]) => {
        for (let i = 0; i < ids.length; i++) {
          const id = ids[i]!
          if (seenPresent.has(id)) continue
          seenPresent.add(id)
          const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
          if (op === undefined || !isFaction(op, 'abyssal')) continue
          if (dormIds.has(op.charId)) {
            restingCount++
            const m = morale.get(op.charId) ?? (gZeroSet !== null && gZeroSet.has(op.charId) ? 0 : operatorMorale[op.charId] ?? 24)
            if (m >= 24 - 1e-8) full++
          } else {
            outside++
          }
        }
      }
      for (let i = 0; i < rooms.length; i++) visitIds(rooms[i]!.operatorIds)
      visitIds(controlIds)
      for (let i = 0; i < dorms.length; i++) visitIds(dorms[i]!)
      visitIds(facOps.reception)
      visitIds(facOps.workshop)
      visitIds(facOps.office)
      visitIds(facOps.training)
      visitIds(recyclingOccupants(config))
      visitIds(config.efficiencyResources.extraWorkplaceOperatorIds)

      const delta = 0.5 * (outside - restingCount - full)
      if (!hasLingReset || sReset[gladiiaIdx] === 0) sRate[gladiiaIdx]! += delta
    }
  }

  // Pass 4: Chimes & Shu
  if (chimesIdx !== -1) {
    const isE2 = hasBuff(sOps[chimesIdx]!, 'trade_cost&bd2[001]')
    const rate = isE2 ? 0.02 : 0.01
    const fireworks = getFireworks()
    const delta = -0.1 - Math.floor(fireworks / 10) * rate
    const gStart = sGroupStart[chimesIdx]!
    const gEnd = sGroupEnd[chimesIdx]!
    for (let k = gStart; k < gEnd; k++) sRate[k]! += delta
  }
  if (shuIdx !== -1) {
    const gStart = sGroupStart[shuIdx]!
    const gEnd = sGroupEnd[shuIdx]!
    for (let k = gStart; k < gEnd; k++) sRate[k]! += -0.1
  }

  // Pass 5: Mlynar / Wisdel / Chongyue global facility recovery
  if (activeControlCount > 0) {
    const mlynarActive = mlynarIdx !== -1 && hasBuff(sOps[mlynarIdx]!, 'control_mp_lonely[000]')
    let mlynarExpansion = 0
    if (mlynarActive) {
      let extendedCount = 0
      for (let i = 0; i < activeControlCount; i++) {
        const skills = sOps[i]!.skills
        for (let j = 0; j < skills.length; j++) {
          const s = skills[j]!
          if (s.roomType === 'CONTROL' && MLYNAR_EXTENDED_SKILLS.has(s.name)) extendedCount++
        }
      }
      mlynarExpansion = extendedCount * 0.05
    }
    let otherFacilityRecovery = 0
    if (wisdelIdx !== -1 && hasBuff(sOps[wisdelIdx]!, 'control_mp_expand_double[000]')) {
      const value = theresaIdx !== -1 ? 0.2 : 0.1
      if (value > otherFacilityRecovery) otherFacilityRecovery = value
    }
    if (chongyueIdx !== -1 && hasBuff(sOps[chongyueIdx]!, 'control_mp_bd_cost_expand[000]')) {
      const fireworks = getFireworks()
      const value = 0.05 + Math.floor(fireworks / 20) * 0.05
      if (value > otherFacilityRecovery) otherFacilityRecovery = value
    }
    if (mlynarActive || otherFacilityRecovery > 0) {
      for (let i = activeControlCount; i < count; i++) {
        const rt = sRoomType[i]!
        // rt 1..5: manufacture, trading, power, office, reception (excludes control=0 and recycle=6)
        if (rt < 1 || rt > 5) continue
        const mlynarRecovery = mlynarActive ? mlynarExpansion + (rt >= 3 ? 0.1 : 0) : 0
        const recovery = mlynarRecovery >= otherFacilityRecovery ? mlynarRecovery : otherFacilityRecovery
        if (recovery) sRate[i]! -= recovery
      }
    }
  }

  const rates: Record<string, number> = {}
  for (let i = 0; i < count; i++) {
    rates[sOpIds[i]!] = sRate[i]!
    sOps[i] = undefined
    sRoom[i] = undefined
  }
  return rates
}

/** Evaluate the currently occupied roster only. Dynamic schedulers use this
 * adapter after each atomic roster change instead of invoking legacy rotation. */
export function currentMoraleRates(
  config: AppConfig,
  options?: { includeDetails?: boolean },
): CurrentMoraleRates {
  const includeDetails = options?.includeDetails ?? true
  if (!includeDetails) {
    return {
      unquantified: [],
      rates: computeRatesFast(config),
      details: {},
    }
  }
  const all = assignments(config)
  const zeroIds = config.zeroMoraleOperatorIds
  const zeroLen = zeroIds.length
  const zeroMoraleSet = zeroLen > 4 ? new Set(zeroIds) : null
  const activeIds = new Set<string>()
  const operatorMorale = config.operatorMorale
  let morale: Map<string, number> | null = null

  const getMoraleFor = (id: string, roomType: Assignment['roomType']): number => {
    // Preserve the frozen legacy adapter; new support providers also accept its explicit zero flag.
    const isZero = zeroLen > 0 &&
      (roomType === 'recycle' || SUPPORT_OPERATOR_ID_SET.has(id)) &&
      (zeroMoraleSet !== null ? zeroMoraleSet.has(id) : zeroIds.includes(id))
    const initial = isZero ? 0 : (operatorMorale[id] ?? 24)
    return initial <= 0 ? 0 : initial >= 24 ? 24 : initial
  }

  for (let i = 0; i < all.length; i++) {
    const a = all[i]!
    const id = a.operator.charId
    if (getMoraleFor(id, a.roomType) > 0) activeIds.add(id)
    else activeIds.delete(id)
  }

  const getMorale = (): Map<string, number> => {
    if (morale !== null) return morale
    morale = new Map<string, number>()
    for (let i = 0; i < all.length; i++) {
      const a = all[i]!
      const id = a.operator.charId
      morale.set(id, getMoraleFor(id, a.roomType))
    }
    return morale
  }

  const snapshot = computeRates(config, all, activeIds, getMorale, includeDetails)
  return {
    unquantified: [],
    rates: snapshot.rates,
    details: snapshot.details,
  }
}

const TOTTER_BOUNDARIES = [20, 16, 12, 8, 4] as const
const SUI_BOUNDARIES = [12] as const
const BOUNDARY_OPERATORS: readonly (readonly [string, readonly number[]])[] = [
  ['char_4062_totter', TOTTER_BOUNDARIES],
  ['char_2023_ling', SUI_BOUNDARIES],
  ['char_2015_dusk', SUI_BOUNDARIES],
]

/** Skills whose evaluation reads config.rooms or globalContext.presentOperators directly. */
const CROSS_ROOM_EVAL_BUFFS = new Set([
  'manu_prod_spd&bd[000]',
  'manu_formula_spd&cost_bd[100]',
  'manu_token_prod_spd[010]',
  'manu_token_prod_spd[000]',
  'manu_formula_spd_P[000]',
  'manu_formula_spd&cost_bd[000]',
  'trade_ord_par&per[001]',
  'trade_ord_spd_ext[001]',
  'trade_ord_spd_ext[000]',
  'trade_ord_spd_ext[020]',
  'trade_ord_spd_ext[021]',
  'trade_ord_spd&limit_tag[000]',
  'power_rec_spd_P2[999]',
  'power_rec_rhine[000]',
  'power_rec_spd_ext&faction[000]',
  'power_rec_spd_ext&tag[000]',
])

interface ActiveBoundaryOp {
  idx: number
  id: string
  boundaries: readonly number[]
}

function nextBoundaryDurationArr(
  moraleArr: Float64Array,
  boundaryOps: readonly ActiveBoundaryOp[],
  rates: Record<string, number>,
): number {
  let duration = Number.POSITIVE_INFINITY
  for (let i = 0; i < boundaryOps.length; i++) {
    const op = boundaryOps[i]!
    const rate = rates[op.id]
    if (rate === undefined) continue
    const value = moraleArr[op.idx]!
    const boundaries = op.boundaries
    for (let j = 0; j < boundaries.length; j++) {
      const boundary = boundaries[j]!
      if (rate > 0 && value > boundary + 1e-7) {
        const d = (value - boundary) / rate
        if (d < duration) duration = d
      }
      if (rate < 0 && value < boundary - 1e-7) {
        const d = (boundary - value) / -rate
        if (d < duration) duration = d
      }
    }
  }
  return duration
}

function nudgeBoundaryCrossingsArr(
  moraleArr: Float64Array,
  boundaryOps: readonly ActiveBoundaryOp[],
  rates: Record<string, number>,
): boolean {
  let changed = false
  for (let i = 0; i < boundaryOps.length; i++) {
    const op = boundaryOps[i]!
    const rate = rates[op.id]
    if (rate === undefined || rate === 0) continue
    const value = moraleArr[op.idx]!
    const boundaries = op.boundaries
    for (let j = 0; j < boundaries.length; j++) {
      const boundary = boundaries[j]!
      if (Math.abs(value - boundary) <= 1e-8) {
        moraleArr[op.idx] = boundary + (rate > 0 ? -1e-7 : 1e-7)
        changed = true
      }
    }
  }
  return changed
}

const WORK_PLATFORM_ID_SET = new Set([
  'char_285_medic2',
  'char_286_cast3',
  'char_376_therex',
  'char_4000_jnight',
  'char_4093_frston',
  'char_4136_phonor',
  'char_4188_confes',
  'char_4227_gallus',
])

const GLOBAL_SCALAR_OP_IDS = new Set([
  'char_391_rosmon',
  'char_4046_ebnhlz',
  'char_4055_bgsnow',
  'char_478_kirara',
  'char_455_nothin',
  'char_1027_greyy2',
  'char_285_medic2',
])

interface OccSlotCache {
  activeIndices: Int32Array
  inactiveIndices: Int32Array
  controlOccKey: string
  roomOccInts: Uint16Array
  lastZeroMask: number
  lastActiveEntry: ActiveStateEntry | null
  activeByZeroMask: Map<number, ActiveStateEntry> | null
  activeByZeroExtra: Map<string, ActiveStateEntry> | null
}

interface ActiveStateEntry {
  set: Set<string>
  moraleIndices: Int32Array
  detailsRecorded: boolean
  controlStateKey: string | null
  roomZeroParts: Uint8Array | null
  ratesArr: (RateCacheEntry | undefined)[] | null
  ratesMap: Map<number, RateCacheEntry> | null
  baseEffArr: (BaseGlobalEffCache | undefined)[] | null
  baseEffMap: Map<number, BaseGlobalEffCache> | null
  effArr: (EfficiencyCacheEntry | undefined)[] | null
  effMap: Map<number, EfficiencyCacheEntry> | null
}

interface RateCacheEntry {
  rates: Record<string, number>
  moraleRates: Float64Array
}

interface EfficiencyCacheEntry {
  roomEffs: Float64Array
  powerSum: number
}

interface GlobalContextCacheEntry {
  globalContext: ReturnType<typeof buildRiicGlobalContext>
  ctrlSigId: number
  manuSigId: number
  tradeSigId: number
}

interface BaseGlobalEffCache {
  gcEntry: GlobalContextCacheEntry
  baseRoomEffs: Float64Array
  basePowerSum: number
}

interface SimEvalContext {
  roomCount: number
  roomHasCrossRoomDep: Uint8Array
  anyRoomHasCrossRoomDep: boolean
  globalRelevantRooms: Int32Array
  fireworksRelevantRooms: Int32Array
  roomHasTotter: Uint8Array
  perRoomEffCaches: Map<number, number>[]
  globalContextCache: Map<string, GlobalContextCacheEntry>
  fireworksCache: Map<string, number>
  sigIds: Map<string, number>
  idToIndex: Map<string, number>
  moraleArr: Float64Array
  alwaysPresentIds: Set<string>
  morale: Map<string, number>
  dynamicMoraleIndices: Int32Array
  dynamicMoraleIds: string[]
}

function internSigId(sigIds: Map<string, number>, sig: string): number {
  let id = sigIds.get(sig)
  if (id === undefined) {
    id = sigIds.size
    sigIds.set(sig, id)
  }
  return id
}

function buildRateEntry(
  rates: Record<string, number>,
  moraleIndices: Int32Array,
  pIds: readonly string[],
): RateCacheEntry {
  const len = moraleIndices.length
  const moraleRates = new Float64Array(len)
  for (let i = 0; i < len; i++) {
    moraleRates[i] = rates[pIds[moraleIndices[i]!]!] ?? 1
  }
  return { rates, moraleRates }
}

function computeListZeroMask(
  ids: readonly string[],
  idToIndex: Map<string, number>,
  moraleArr: Float64Array,
  alwaysPresentIds: Set<string>,
): number {
  let mask = 0
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i]!
    const idx = idToIndex.get(id)
    if (idx !== undefined && moraleArr[idx]! <= 0 && !alwaysPresentIds.has(id)) {
      mask |= (1 << i)
    }
  }
  return mask
}

function buildOccSlotCache(
  roster: ReturnType<typeof createShiftRoster>,
  idToIndex: Map<string, number>,
  roomCount: number,
): OccSlotCache {
  const activeList = roster.activeOperatorList()
  const activeIndices = new Int32Array(activeList.length)
  for (let i = 0; i < activeList.length; i++) activeIndices[i] = idToIndex.get(activeList[i]!)!
  const inactiveList = roster.inactiveOperatorList()
  const inactiveIndices = new Int32Array(inactiveList.length)
  for (let i = 0; i < inactiveList.length; i++) inactiveIndices[i] = idToIndex.get(inactiveList[i]!)!
  const slotStates = roster.slotStates
  const controlSlotCount = roster.controlSlotCount
  let ctrlCode = 0
  let controlOccKey: string
  if (controlSlotCount <= 10) {
    for (let i = 0; i < controlSlotCount; i++) ctrlCode = ctrlCode * 3 + slotStates[i]!
    controlOccKey = String(ctrlCode)
  } else {
    let s = ''
    for (let i = 0; i < controlSlotCount; i++) s += slotStates[i]!
    controlOccKey = s
  }
  const roomSlotBounds = roster.roomSlotBounds
  const roomOccInts = new Uint16Array(roomCount)
  for (let r = 0; r < roomCount; r++) {
    const b = roomSlotBounds[r]!
    let code = 0
    for (let j = b[0]; j < b[1]; j++) {
      code = code * 3 + slotStates[j]!
    }
    roomOccInts[r] = code
  }
  return {
    activeIndices,
    inactiveIndices,
    controlOccKey,
    roomOccInts,
    lastZeroMask: -1,
    lastActiveEntry: null,
    activeByZeroMask: null,
    activeByZeroExtra: null,
  }
}

function createActiveStateEntry(
  roster: ReturnType<typeof createShiftRoster>,
  aIdx: Int32Array,
  moraleArr: Float64Array,
  alwaysPresentIds: Set<string>,
  idToIndex: Map<string, number>,
  useSmallRateArr: boolean,
  hasTotter: boolean,
): ActiveStateEntry {
  const set = new Set<string>(alwaysPresentIds)
  const activeList = roster.activeOperatorList()
  for (let i = 0; i < aIdx.length; i++) {
    if (moraleArr[aIdx[i]!]! > 0) set.add(activeList[i]!)
  }
  const moraleIndicesList: number[] = []
  for (const id of set) {
    const idx = idToIndex.get(id)
    if (idx !== undefined) moraleIndicesList.push(idx)
  }
  return {
    set,
    moraleIndices: new Int32Array(moraleIndicesList),
    detailsRecorded: false,
    controlStateKey: null,
    roomZeroParts: null,
    ratesArr: useSmallRateArr ? [undefined, undefined, undefined, undefined] : null,
    ratesMap: useSmallRateArr ? null : new Map<number, RateCacheEntry>(),
    baseEffArr: useSmallRateArr ? [undefined, undefined, undefined, undefined] : null,
    baseEffMap: useSmallRateArr ? null : new Map<number, BaseGlobalEffCache>(),
    effArr: useSmallRateArr && !hasTotter ? [undefined, undefined, undefined, undefined] : null,
    effMap: useSmallRateArr && !hasTotter ? null : new Map<number, EfficiencyCacheEntry>(),
  }
}

function syncDynamicMorale(ctx: SimEvalContext): void {
  const indices = ctx.dynamicMoraleIndices
  const ids = ctx.dynamicMoraleIds
  const moraleArr = ctx.moraleArr
  const morale = ctx.morale
  for (let i = 0; i < indices.length; i++) {
    morale.set(ids[i]!, moraleArr[indices[i]!]!)
  }
}

function ensureActiveRoomMasks(
  ctx: SimEvalContext,
  runtimeConfig: AppConfig,
  occ: OccSlotCache,
  activeEntry: ActiveStateEntry,
  zeroMask: number,
  zeroExtra: string,
): void {
  if (activeEntry.controlStateKey !== null) return
  const roomCount = ctx.roomCount
  if (zeroMask === 0 && zeroExtra === '') {
    activeEntry.controlStateKey = occ.controlOccKey
    activeEntry.roomZeroParts = new Uint8Array(roomCount)
  } else {
    const cZero = computeListZeroMask(runtimeConfig.controlOperatorIds, ctx.idToIndex, ctx.moraleArr, ctx.alwaysPresentIds)
    activeEntry.controlStateKey = cZero === 0 ? occ.controlOccKey : `${occ.controlOccKey}|${cZero}`
    const rz = new Uint8Array(roomCount)
    const rooms = runtimeConfig.rooms
    for (let i = 0; i < roomCount; i++) {
      rz[i] = computeListZeroMask(rooms[i]!.operatorIds, ctx.idToIndex, ctx.moraleArr, ctx.alwaysPresentIds)
    }
    activeEntry.roomZeroParts = rz
  }
}

function buildRelevantRoomsKey(
  controlStateKey: string,
  rBits: number,
  relevantRooms: Int32Array,
  roomOccInts: Uint16Array,
  roomZeroParts: Uint8Array,
): string {
  let key = `${controlStateKey}:${rBits}`
  for (let i = 0; i < relevantRooms.length; i++) {
    const ri = relevantRooms[i]!
    key += `,${((roomZeroParts[ri]! & 7) << 5) | roomOccInts[ri]!}`
  }
  return key
}

function resolveCachedFireworks(
  ctx: SimEvalContext,
  runtimeConfig: AppConfig,
  occ: OccSlotCache,
  activeEntry: ActiveStateEntry,
  zeroMask: number,
  zeroExtra: string,
  rBits: number,
): number {
  ensureActiveRoomMasks(ctx, runtimeConfig, occ, activeEntry, zeroMask, zeroExtra)
  const key = buildRelevantRoomsKey(
    activeEntry.controlStateKey!,
    rBits,
    ctx.fireworksRelevantRooms,
    occ.roomOccInts,
    activeEntry.roomZeroParts!,
  )
  let fw = ctx.fireworksCache.get(key)
  if (fw === undefined) {
    fw = deriveWorldlyFireworks(runtimeConfig, activeEntry.set, ctx.morale)
    ctx.fireworksCache.set(key, fw)
  }
  return fw
}

function resolveEffCacheMiss(
  ctx: SimEvalContext,
  roster: ReturnType<typeof createShiftRoster>,
  occ: OccSlotCache,
  activeEntry: ActiveStateEntry,
  zeroMask: number,
  zeroExtra: string,
  rBits: number,
  totterBand: number,
  useSmallRateArr: boolean,
  hasTotter: boolean,
  dynamicSynced: boolean,
): EfficiencyCacheEntry {
  const runtimeConfig = roster.currentConfig()
  const rooms = runtimeConfig.rooms
  const roomCount = ctx.roomCount

  ensureActiveRoomMasks(ctx, runtimeConfig, occ, activeEntry, zeroMask, zeroExtra)
  const controlStateKey = activeEntry.controlStateKey!
  const roomZeroParts = activeEntry.roomZeroParts!

  let baseEntry = useSmallRateArr
    ? activeEntry.baseEffArr![rBits]
    : activeEntry.baseEffMap!.get(rBits)

  if (baseEntry === undefined) {
    let gcEntry: GlobalContextCacheEntry | undefined
    let gcKey = ''
    if (!ctx.anyRoomHasCrossRoomDep) {
      gcKey = buildRelevantRoomsKey(controlStateKey, rBits, ctx.globalRelevantRooms, occ.roomOccInts, roomZeroParts)
      gcEntry = ctx.globalContextCache.get(gcKey)
    }
    if (gcEntry === undefined) {
      if (!dynamicSynced && ctx.dynamicMoraleIndices.length > 0) {
        syncDynamicMorale(ctx)
        dynamicSynced = true
      }
      const globalContext = buildRiicGlobalContext(runtimeConfig, activeEntry.set, ctx.morale)
      const ctrlSigId = internSigId(ctx.sigIds, `C|${controlStateKey}`)
      const manuSigId = internSigId(
        ctx.sigIds,
        `M|${controlStateKey}|${globalContext.centralManufactureBonus},${globalContext.thoughtChain.effective},${globalContext.effectivePowerStations.count},${globalContext.worldlyFireworks},${globalContext.woodCatnip},${globalContext.ursuSpecialDrink}`,
      )
      const tradeSigId = internSigId(
        ctx.sigIds,
        `T|${controlStateKey}|${globalContext.silentResonance.effective},${globalContext.goldProductionLines.effective},${globalContext.durinGoldProductionLines},${globalContext.worldlyFireworks},${globalContext.suiFacilities},${globalContext.eliteFacilities},${globalContext.woodCatnip}`,
      )
      gcEntry = { globalContext, ctrlSigId, manuSigId, tradeSigId }
      if (!ctx.anyRoomHasCrossRoomDep) ctx.globalContextCache.set(gcKey, gcEntry)
    }

    const globalContext = gcEntry.globalContext
    const ctrlSigId = gcEntry.ctrlSigId
    const manuSigId = gcEntry.manuSigId
    const tradeSigId = gcEntry.tradeSigId
    const baseRoomEffs = new Float64Array(roomCount)
    let basePowerSum = 0
    for (let i = 0; i < roomCount; i++) {
      if (ctx.roomHasTotter[i] === 1) continue
      const room = rooms[i]!
      let eff: number
      if (ctx.roomHasCrossRoomDep[i] === 0) {
        const sigId = room.type === 'manufacture'
          ? manuSigId
          : room.type === 'trading'
            ? tradeSigId
            : ctrlSigId
        const perRoomKey = (sigId * 256) + ((roomZeroParts[i]! & 7) << 5) + occ.roomOccInts[i]!
        const roomCache = ctx.perRoomEffCaches[i]!
        const cachedEff = roomCache.get(perRoomKey)
        if (cachedEff !== undefined) {
          eff = cachedEff
        } else {
          eff = evaluateOperators(room, runtimeConfig, activeEntry.set, ctx.morale, globalContext, undefined, NO_DETAILS_OPT).efficiencyPercent
          roomCache.set(perRoomKey, eff)
        }
      } else {
        if (!dynamicSynced && ctx.dynamicMoraleIndices.length > 0) {
          syncDynamicMorale(ctx)
          dynamicSynced = true
        }
        eff = evaluateOperators(room, runtimeConfig, activeEntry.set, ctx.morale, globalContext, undefined, NO_DETAILS_OPT).efficiencyPercent
      }
      baseRoomEffs[i] = eff
      if (room.type === 'power') {
        basePowerSum = basePowerSum + eff - 100
      }
    }
    baseEntry = {
      gcEntry,
      baseRoomEffs,
      basePowerSum,
    }
    if (useSmallRateArr) activeEntry.baseEffArr![rBits] = baseEntry
    else activeEntry.baseEffMap!.set(rBits, baseEntry)
  }

  if (!hasTotter) {
    return { roomEffs: baseEntry.baseRoomEffs, powerSum: baseEntry.basePowerSum }
  }

  const gcEntry = baseEntry.gcEntry
  const roomEffs = new Float64Array(baseEntry.baseRoomEffs)
  let totterInPower = false
  for (let i = 0; i < roomCount; i++) {
    if (ctx.roomHasTotter[i] === 0) continue
    const room = rooms[i]!
    let eff: number
    if (ctx.roomHasCrossRoomDep[i] === 0) {
      const sigId = room.type === 'manufacture'
        ? gcEntry.manuSigId
        : room.type === 'trading'
          ? gcEntry.tradeSigId
          : gcEntry.ctrlSigId
      const perRoomKey = ((sigId * 16 + totterBand) * 256) + ((roomZeroParts[i]! & 7) << 5) + occ.roomOccInts[i]!
      const roomCache = ctx.perRoomEffCaches[i]!
      const cachedEff = roomCache.get(perRoomKey)
      if (cachedEff !== undefined) {
        eff = cachedEff
      } else {
        if (!dynamicSynced) {
          syncDynamicMorale(ctx)
          dynamicSynced = true
        }
        eff = evaluateOperators(room, runtimeConfig, activeEntry.set, ctx.morale, gcEntry.globalContext, undefined, NO_DETAILS_OPT).efficiencyPercent
        roomCache.set(perRoomKey, eff)
      }
    } else {
      if (!dynamicSynced) {
        syncDynamicMorale(ctx)
        dynamicSynced = true
      }
      eff = evaluateOperators(room, runtimeConfig, activeEntry.set, ctx.morale, gcEntry.globalContext, undefined, NO_DETAILS_OPT).efficiencyPercent
    }
    roomEffs[i] = eff
    if (room.type === 'power') totterInPower = true
  }
  let powerSum = baseEntry.basePowerSum
  if (totterInPower) {
    powerSum = 0
    for (let i = 0; i < roomCount; i++) {
      if (rooms[i]!.type === 'power') powerSum = powerSum + roomEffs[i]! - 100
    }
  }
  return { roomEffs, powerSum }
}

export function simulateMorale(
  config: AppConfig,
  options: { warmupHours?: number; sampleHours?: number } = {},
): MoraleSimulation {
  const warmupHours = Math.max(0, options.warmupHours ?? 0)
  const sampleHours = Math.max(1, options.sampleHours ?? config.hours)
  const totalHours = warmupHours + sampleHours
  const roster = createShiftRoster(config)
  const zeroMoraleSet = config.zeroMoraleOperatorIds.length > 0 ? new Set(config.zeroMoraleOperatorIds) : null
  const morale = new Map<string, number>()
  const participants = roster.participants
  for (let i = 0; i < participants.length; i++) {
    const id = participants[i]!.operatorId
    const configured = config.operatorMorale[id]
    const initial = zeroMoraleSet !== null && zeroMoraleSet.has(id)
      ? 0
      : Math.max(0, Math.min(24,
          typeof configured === 'number' && Number.isFinite(configured) ? configured : 24,
        ))
    morale.set(id, initial)
  }
  const initialMorale = new Map(morale)

  const pIds = [...morale.keys()]
  const pCount = pIds.length
  const idToIndex = new Map<string, number>()
  const moraleArr = new Float64Array(pCount)
  const workaholicSet = (config.workaholicOperatorIds?.length ?? 0) > 0
    ? new Set(config.workaholicOperatorIds)
    : null
  const leavesAtZeroArr = new Uint8Array(pCount)
  for (let i = 0; i < pCount; i++) {
    const id = pIds[i]!
    idToIndex.set(id, i)
    moraleArr[i] = morale.get(id)!
    leavesAtZeroArr[i] = id !== 'char_285_medic2' && (workaholicSet === null || !workaholicSet.has(id)) ? 1 : 0
  }

  const groupSchedule = createOperatorGroupSchedule(config.operatorGroups, roster.primaryOperatorIds)
  const hasGroups = groupSchedule.groups.length > 0
  // Flat per-participant tracking arrays (-1 = null; leaveReason: 0=none, 1=morale-exhausted, 2=group-sync)
  const exhaustedAtArr = new Float64Array(pCount).fill(-1)
  const leftAtArr = new Float64Array(pCount).fill(-1)
  const leaveReasonArr = new Uint8Array(pCount)
  const startedAtArr = new Float64Array(pCount).fill(-1)
  for (let i = 0; i < participants.length; i++) {
    const p = participants[i]!
    if (p.role === 'primary') {
      const idx = idToIndex.get(p.operatorId)
      if (idx !== undefined) startedAtArr[idx] = 0
    }
  }
  const firstRates = new Map<string, number>()
  const firstDetails = new Map<string, string[]>()
  const configRooms = config.rooms
  const roomCount = configRooms.length
  const roomShiftDetails: Record<string, string[]> = {}
  for (let i = 0; i < roomCount; i++) roomShiftDetails[configRooms[i]!.id] = []
  const efficiencyTotalsArr = new Float64Array(roomCount)
  let powerBonusTotal = 0
  let elapsed = 0
  const recoveryPerHour = dormitoryRecoveryPerHour(config)

  const alwaysPresentIds = new Set<string>()
  const addAlwaysPresent = (ids: readonly string[] | undefined) => {
    if (ids === undefined) return
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!
      if (zeroMoraleSet === null || !zeroMoraleSet.has(id)) alwaysPresentIds.add(id)
    }
  }
  const facOps = config.facilityOperatorIds
  for (let i = 0; i < facOps.dormitories.length; i++) addAlwaysPresent(facOps.dormitories[i])
  addAlwaysPresent(facOps.reception)
  addAlwaysPresent(facOps.workshop)
  addAlwaysPresent(facOps.office)
  addAlwaysPresent(facOps.training)
  const recycleIds = recyclingOccupants(config)
  addAlwaysPresent(recycleIds)
  addAlwaysPresent(config.efficiencyResources.extraWorkplaceOperatorIds)

  // Pre-detect morale-threshold operators & overlap dependencies present in `morale`.
  const activeBoundaryOps: ActiveBoundaryOp[] = []
  for (let i = 0; i < BOUNDARY_OPERATORS.length; i++) {
    const [id, boundaries] = BOUNDARY_OPERATORS[i]!
    const idx = idToIndex.get(id)
    if (idx !== undefined) activeBoundaryOps.push({ idx, id, boundaries })
  }
  const hasBoundaryOps = activeBoundaryOps.length > 0
  const totterIdx = idToIndex.get('char_4062_totter') ?? -1
  const hasTotter = totterIdx !== -1
  const lingIdx = idToIndex.get('char_2023_ling') ?? -1
  const hasLing = lingIdx !== -1
  const duskIdx = idToIndex.get('char_2015_dusk') ?? -1
  const hasDusk = duskIdx !== -1
  const hasGladiia = idToIndex.has('char_474_glady')
  const hasFireworksRateConsumer = idToIndex.has('char_4083_chimes') || idToIndex.has('char_2024_chyue')

  // Edge case: abyssal operators in dormitories that are ALSO in roster participants (dynamic morale)
  const gladiiaDormAbyssalIndices: number[] = []
  if (hasGladiia) {
    const seen = new Set<number>()
    for (let i = 0; i < facOps.dormitories.length; i++) {
      const dorm = facOps.dormitories[i]!
      for (let j = 0; j < dorm.length; j++) {
        const id = dorm[j]!
        const idx = idToIndex.get(id)
        if (idx === undefined || seen.has(idx)) continue
        const op = operatorFor(config, id)
        if (op !== undefined && isFaction(op, 'abyssal')) {
          seen.add(idx)
          gladiiaDormAbyssalIndices.push(idx)
        }
      }
    }
  }
  // Edge case: recycle occupants that are ALSO in roster participants
  const recycleOverlapIndices: number[] = []
  for (let i = 0; i < recycleIds.length; i++) {
    const idx = idToIndex.get(recycleIds[i]!)
    if (idx !== undefined && !recycleOverlapIndices.includes(idx)) recycleOverlapIndices.push(idx)
  }
  const hasExtraRateDeps = gladiiaDormAbyssalIndices.length > 0 || recycleOverlapIndices.length > 0
  const hasRateMoraleDeps = hasLing || hasDusk || hasExtraRateDeps
  const useSmallRateArr = !hasExtraRateDeps

  // Only these indices are ever read from `morale` Map by computeRatesFast / buildRiicGlobalContext / evaluateOperators.
  const dynamicMoraleIndexSet = new Set<number>()
  if (hasTotter) dynamicMoraleIndexSet.add(totterIdx)
  if (hasLing) dynamicMoraleIndexSet.add(lingIdx)
  if (hasDusk) dynamicMoraleIndexSet.add(duskIdx)
  for (let i = 0; i < gladiiaDormAbyssalIndices.length; i++) dynamicMoraleIndexSet.add(gladiiaDormAbyssalIndices[i]!)
  for (let i = 0; i < recycleOverlapIndices.length; i++) dynamicMoraleIndexSet.add(recycleOverlapIndices[i]!)
  const dynamicMoraleIndices = new Int32Array(dynamicMoraleIndexSet)
  const dynamicMoraleIds = Array.from(dynamicMoraleIndices, (idx) => pIds[idx]!)
  const dynamicMoraleCount = dynamicMoraleIndices.length

  // Pre-detect per-room cross-room efficiency dependencies, global-context relevance, fireworks relevance, and Totter candidacy
  const roomHasCrossRoomDep = new Uint8Array(roomCount)
  const roomHasTotter = new Uint8Array(roomCount)
  const roomIsGlobalRelevant = new Uint8Array(roomCount)
  const roomIsFireworksRelevant = new Uint8Array(roomCount)
  const roomSlotBounds = roster.roomSlotBounds
  for (let r = 0; r < roomCount; r++) {
    const b = roomSlotBounds[r]!
    if (b[1] - b[0] > 3) roomHasCrossRoomDep[r] = 1
  }
  const controlCandidateSet = new Set<string>()
  for (let i = 0; i < participants.length; i++) {
    if (participants[i]!.roomType === 'control') controlCandidateSet.add(participants[i]!.operatorId)
  }
  const roomIndexById = new Map<string, number>()
  for (let i = 0; i < roomCount; i++) roomIndexById.set(configRooms[i]!.id, i)
  for (let i = 0; i < participants.length; i++) {
    const p = participants[i]!
    const ri = roomIndexById.get(p.roomId)
    if (ri === undefined) continue
    const id = p.operatorId
    if (id === 'char_4062_totter') roomHasTotter[ri] = 1
    if (alwaysPresentIds.has(id) || controlCandidateSet.has(id)) {
      roomIsGlobalRelevant[ri] = 1
      roomIsFireworksRelevant[ri] = 1
    }
    const op = operatorFor(config, id)
    if (op === undefined) continue
    if (
      GLOBAL_SCALAR_OP_IDS.has(id) ||
      WORK_PLATFORM_ID_SET.has(id) ||
      isFaction(op, 'sui') ||
      isFaction(op, 'elite') ||
      hasRiicTag(op, 'durin') ||
      hasRiicTag(op, 'workPlatform')
    ) {
      roomIsGlobalRelevant[ri] = 1
    }
    if (isFaction(op, 'sui') || id === 'char_455_nothin') {
      roomIsFireworksRelevant[ri] = 1
    }
    if (roomHasCrossRoomDep[ri] === 1) continue
    if (p.roomType === 'manufacture') {
      if (op.name === '野鬃' || (hasGladiia && isFaction(op, 'abyssal'))) {
        roomHasCrossRoomDep[ri] = 1
        continue
      }
    }
    const skills = op.skills
    for (let j = 0; j < skills.length; j++) {
      if (CROSS_ROOM_EVAL_BUFFS.has(skills[j]!.buffId)) {
        roomHasCrossRoomDep[ri] = 1
        break
      }
    }
  }
  let anyRoomHasCrossRoomDep = false
  const globalRelevantList: number[] = []
  const fireworksRelevantList: number[] = []
  for (let r = 0; r < roomCount; r++) {
    if (roomHasCrossRoomDep[r] === 1) anyRoomHasCrossRoomDep = true
    if (roomIsGlobalRelevant[r] === 1) globalRelevantList.push(r)
    if (roomIsFireworksRelevant[r] === 1) fireworksRelevantList.push(r)
  }

  const getMorale = () => morale
  const canEnterFull = (id: string): boolean => {
    const idx = idToIndex.get(id)
    return idx !== undefined && moraleArr[idx]! >= 24 - 1e-8
  }
  const applyDepartures = (triggerIds: Set<string>, time: number) => {
    let departures: Set<string>
    if (hasGroups) {
      departures = new Set<string>()
      for (const id of groupSchedule.expandDepartures(triggerIds)) {
        const idx = idToIndex.get(id)
        if (idx !== undefined ? leavesAtZeroArr[idx] === 1 : leavesAtZeroMorale(id, config)) {
          departures.add(id)
        }
      }
    } else {
      departures = triggerIds
    }
    const transitions = roster.depart(departures, canEnterFull)
    for (let i = 0; i < transitions.length; i++) {
      const transition = transitions[i]!
      const opIdx = idToIndex.get(transition.operatorId)
      const isTrigger = triggerIds.has(transition.operatorId)
      if (opIdx !== undefined) {
        if (isTrigger) exhaustedAtArr[opIdx] = time
        leftAtArr[opIdx] = time
        leaveReasonArr[opIdx] = isTrigger ? 1 : 2
      }
      if (transition.replacementOperatorId) {
        if (time >= warmupHours) {
          const detailsList = roomShiftDetails[transition.roomId]
          if (detailsList !== undefined && detailsList.length < 12) {
            const replacementName = OPERATOR_MAP.get(transition.replacementOperatorId)?.name ?? transition.replacementOperatorId
            const operatorName = OPERATOR_MAP.get(transition.operatorId)?.name ?? transition.operatorId
            detailsList.push(
              `${operatorName} → ${replacementName}：统计期第 ${(time - warmupHours).toFixed(1)} 小时交接`,
            )
          }
        }
        const repIdx = idToIndex.get(transition.replacementOperatorId)
        if (repIdx !== undefined && moraleArr[repIdx]! > 0) {
          startedAtArr[repIdx] = time
        }
      }
    }
  }

  // Per-occupancyKey slot index cache & evaluation context
  const useIntOccKey = roster.occupancyIntKey() >= 0
  const occCacheByIntKey = useIntOccKey ? new Map<number, OccSlotCache>() : null
  const occCacheByStrKey = useIntOccKey ? null : new Map<string, OccSlotCache>()
  const evalCtx: SimEvalContext = {
    roomCount,
    roomHasCrossRoomDep,
    anyRoomHasCrossRoomDep,
    globalRelevantRooms: new Int32Array(globalRelevantList),
    fireworksRelevantRooms: new Int32Array(fireworksRelevantList),
    roomHasTotter,
    perRoomEffCaches: Array.from({ length: roomCount }, () => new Map<number, number>()),
    globalContextCache: new Map<string, GlobalContextCacheEntry>(),
    fireworksCache: new Map<string, number>(),
    sigIds: new Map<string, number>(),
    idToIndex,
    moraleArr,
    alwaysPresentIds,
    morale,
    dynamicMoraleIndices,
    dynamicMoraleIds,
  }
  const useSmallEffArr = useSmallRateArr && !hasTotter
  let lastOccVersion = -1
  let lastOcc: OccSlotCache | null = null

  // Initial zero-morale departures at t = 0
  while (true) {
    const activeList = roster.activeOperatorList()
    let zeroIds: Set<string> | null = null
    for (let i = 0; i < activeList.length; i++) {
      const id = activeList[i]!
      const idx = idToIndex.get(id)!
      if (leavesAtZeroArr[idx] === 1 && moraleArr[idx]! <= 1e-9) {
        if (zeroIds === null) zeroIds = new Set<string>()
        zeroIds.add(id)
      }
    }
    if (zeroIds === null) break
    applyDepartures(zeroIds, 0)
  }

  while (elapsed < totalHours - 1e-9) {
    if (roster.hasVacancies()) roster.fillVacancies(canEnterFull)

    const v = roster.version()
    let occ: OccSlotCache
    if (v === lastOccVersion && lastOcc !== null) {
      occ = lastOcc
    } else {
      let cached: OccSlotCache | undefined
      if (useIntOccKey) {
        const ik = roster.occupancyIntKey()
        cached = occCacheByIntKey!.get(ik)
        if (cached === undefined) {
          cached = buildOccSlotCache(roster, idToIndex, roomCount)
          occCacheByIntKey!.set(ik, cached)
        }
      } else {
        const sk = roster.occupancyKey()
        cached = occCacheByStrKey!.get(sk)
        if (cached === undefined) {
          cached = buildOccSlotCache(roster, idToIndex, roomCount)
          occCacheByStrKey!.set(sk, cached)
        }
      }
      lastOccVersion = v
      lastOcc = cached
      occ = cached
    }

    const aIdx = occ.activeIndices
    const aLen = aIdx.length

    // Fast active zero-morale signature
    let zeroMask = 0
    let zeroExtra = ''
    for (let i = 0; i < aLen; i++) {
      if (moraleArr[aIdx[i]!]! <= 0) {
        if (i < 31) zeroMask |= (1 << i)
        else zeroExtra += ',' + i
      }
    }

    let activeEntry: ActiveStateEntry | undefined
    if (zeroExtra === '' && zeroMask === occ.lastZeroMask && occ.lastActiveEntry !== null) {
      activeEntry = occ.lastActiveEntry
    } else if (zeroExtra === '') {
      activeEntry = occ.activeByZeroMask?.get(zeroMask)
      if (activeEntry === undefined) {
        activeEntry = createActiveStateEntry(roster, aIdx, moraleArr, alwaysPresentIds, idToIndex, useSmallRateArr, hasTotter)
        if (occ.activeByZeroMask === null) occ.activeByZeroMask = new Map<number, ActiveStateEntry>()
        occ.activeByZeroMask.set(zeroMask, activeEntry)
      }
      occ.lastZeroMask = zeroMask
      occ.lastActiveEntry = activeEntry
    } else {
      const zKey = `${zeroMask}${zeroExtra}`
      activeEntry = occ.activeByZeroExtra?.get(zKey)
      if (activeEntry === undefined) {
        activeEntry = createActiveStateEntry(roster, aIdx, moraleArr, alwaysPresentIds, idToIndex, useSmallRateArr, hasTotter)
        if (occ.activeByZeroExtra === null) occ.activeByZeroExtra = new Map<string, ActiveStateEntry>()
        occ.activeByZeroExtra.set(zKey, activeEntry)
      }
    }

    let rBits = 0
    if (hasRateMoraleDeps) {
      if (hasLing && moraleArr[lingIdx]! > 12) rBits |= 1
      if (hasDusk && moraleArr[duskIdx]! <= 12) rBits |= 2
      if (hasExtraRateDeps) {
        let shift = 2
        for (let i = 0; i < gladiiaDormAbyssalIndices.length; i++) {
          if (moraleArr[gladiiaDormAbyssalIndices[i]!]! >= 24 - 1e-8) rBits |= (1 << shift)
          shift++
        }
        for (let i = 0; i < recycleOverlapIndices.length; i++) {
          if (moraleArr[recycleOverlapIndices[i]!]! > 0) rBits |= (1 << shift)
          shift++
        }
      }
    }

    let rateEntry: RateCacheEntry | undefined = useSmallRateArr
      ? activeEntry.ratesArr![rBits]
      : activeEntry.ratesMap!.get(rBits)
    let dynamicSyncedThisStep = false

    if (!activeEntry.detailsRecorded) {
      let needsDetails = false
      for (const id of activeEntry.set) {
        if (!firstRates.has(id)) {
          needsDetails = true
          break
        }
      }
      if (needsDetails) {
        for (let i = 0; i < pCount; i++) morale.set(pIds[i]!, moraleArr[i]!)
        dynamicSyncedThisStep = true
        const runtimeConfig = roster.currentConfig()
        const all = assignments(runtimeConfig)
        const snapshot = computeRates(runtimeConfig, all, activeEntry.set, getMorale, true)
        for (const id of activeEntry.set) {
          if (firstRates.has(id)) continue
          firstRates.set(id, snapshot.rates[id] ?? 0)
          firstDetails.set(id, [...(snapshot.details[id] ?? [])])
        }
        rateEntry = buildRateEntry(snapshot.rates, activeEntry.moraleIndices, pIds)
        if (useSmallRateArr) activeEntry.ratesArr![rBits] = rateEntry
        else activeEntry.ratesMap!.set(rBits, rateEntry)
      }
      activeEntry.detailsRecorded = true
    }

    if (rateEntry === undefined) {
      if (!dynamicSyncedThisStep && dynamicMoraleCount > 0) {
        syncDynamicMorale(evalCtx)
        dynamicSyncedThisStep = true
      }
      const runtimeConfig = roster.currentConfig()
      const fw = hasFireworksRateConsumer
        ? resolveCachedFireworks(evalCtx, runtimeConfig, occ, activeEntry, zeroMask, zeroExtra, rBits)
        : undefined
      const computed = computeRatesFast(runtimeConfig, activeEntry.set, morale, fw)
      rateEntry = buildRateEntry(computed, activeEntry.moraleIndices, pIds)
      if (useSmallRateArr) activeEntry.ratesArr![rBits] = rateEntry
      else activeEntry.ratesMap!.set(rBits, rateEntry)
    }

    if (hasBoundaryOps && nudgeBoundaryCrossingsArr(moraleArr, activeBoundaryOps, rateEntry.rates)) {
      rBits = 0
      if (hasRateMoraleDeps) {
        if (hasLing && moraleArr[lingIdx]! > 12) rBits |= 1
        if (hasDusk && moraleArr[duskIdx]! <= 12) rBits |= 2
        if (hasExtraRateDeps) {
          let shift = 2
          for (let i = 0; i < gladiiaDormAbyssalIndices.length; i++) {
            if (moraleArr[gladiiaDormAbyssalIndices[i]!]! >= 24 - 1e-8) rBits |= (1 << shift)
            shift++
          }
          for (let i = 0; i < recycleOverlapIndices.length; i++) {
            if (moraleArr[recycleOverlapIndices[i]!]! > 0) rBits |= (1 << shift)
            shift++
          }
        }
      }
      dynamicSyncedThisStep = false
      const cachedAfterNudge = useSmallRateArr
        ? activeEntry.ratesArr![rBits]
        : activeEntry.ratesMap!.get(rBits)
      if (cachedAfterNudge !== undefined) {
        rateEntry = cachedAfterNudge
      } else {
        syncDynamicMorale(evalCtx)
        dynamicSyncedThisStep = true
        const runtimeConfig = roster.currentConfig()
        const fw = hasFireworksRateConsumer
          ? resolveCachedFireworks(evalCtx, runtimeConfig, occ, activeEntry, zeroMask, zeroExtra, rBits)
          : undefined
        const computed = computeRatesFast(runtimeConfig, activeEntry.set, morale, fw)
        rateEntry = buildRateEntry(computed, activeEntry.moraleIndices, pIds)
        if (useSmallRateArr) activeEntry.ratesArr![rBits] = rateEntry
        else activeEntry.ratesMap!.set(rBits, rateEntry)
      }
    }

    let duration = totalHours - elapsed
    if (hasBoundaryOps) {
      const bd = nextBoundaryDurationArr(moraleArr, activeBoundaryOps, rateEntry.rates)
      if (bd < duration) duration = bd
    }
    const mIndices = activeEntry.moraleIndices
    const mLen = mIndices.length
    const mRates = rateEntry.moraleRates
    for (let i = 0; i < mLen; i++) {
      const rate = mRates[i]!
      if (rate > 0) {
        const d = moraleArr[mIndices[i]!]! / rate
        if (d < duration) duration = d
      }
    }
    if (roster.hasVacancies() && recoveryPerHour > 0) {
      const inact = occ.inactiveIndices
      for (let i = 0; i < inact.length; i++) {
        const remaining = 24 - moraleArr[inact[i]!]!
        if (remaining > 1e-8) {
          const d = remaining / recoveryPerHour
          if (d < duration) duration = d
        }
      }
    }
    if (!Number.isFinite(duration)) duration = totalHours - elapsed
    if (duration <= 1e-9) {
      let zeroIds: Set<string> | null = null
      for (let i = 0; i < aLen; i++) {
        const idx = aIdx[i]!
        if (leavesAtZeroArr[idx] === 1 && moraleArr[idx]! <= 1e-9) {
          if (zeroIds === null) zeroIds = new Set<string>()
          zeroIds.add(pIds[idx]!)
        }
      }
      if (zeroIds !== null) applyDepartures(zeroIds, elapsed)
      else break
      continue
    }

    const measuredDuration = Math.max(
      0,
      Math.min(elapsed + duration, totalHours) - Math.max(elapsed, warmupHours),
    )
    if (measuredDuration > 0) {
      let totterBand = 0
      let effIdx = rBits
      if (hasTotter) {
        const m = moraleArr[totterIdx]!
        const gap = m >= 24 ? 0 : 24 - m
        totterBand = (Math.floor(gap / 4) << 1) | (gap > 12 ? 1 : 0)
        effIdx = (rBits << 4) | totterBand
      }
      let effEntry = useSmallEffArr
        ? activeEntry.effArr![effIdx]
        : activeEntry.effMap!.get(effIdx)

      if (effEntry === undefined) {
        effEntry = resolveEffCacheMiss(
          evalCtx,
          roster,
          occ,
          activeEntry,
          zeroMask,
          zeroExtra,
          rBits,
          totterBand,
          useSmallRateArr,
          hasTotter,
          dynamicSyncedThisStep,
        )
        if (useSmallEffArr) activeEntry.effArr![effIdx] = effEntry
        else activeEntry.effMap!.set(effIdx, effEntry)
      }
      const roomEffs = effEntry.roomEffs
      for (let i = 0; i < roomCount; i++) {
        efficiencyTotalsArr[i]! += roomEffs[i]! * measuredDuration
      }
      powerBonusTotal += effEntry.powerSum * measuredDuration
    }

    for (let i = 0; i < mLen; i++) {
      const idx = mIndices[i]!
      const next = moraleArr[idx]! - mRates[i]! * duration
      moraleArr[idx] = next <= 0 ? 0 : next >= 24 ? 24 : next
    }
    const inact = occ.inactiveIndices
    const inactLen = inact.length
    if (inactLen > 0) {
      const rec = recoveryPerHour * duration
      for (let i = 0; i < inactLen; i++) {
        const idx = inact[i]!
        const next = moraleArr[idx]! + rec
        moraleArr[idx] = next >= 24 ? 24 : next
      }
    }
    elapsed += duration
    let zeroIds: Set<string> | null = null
    for (let i = 0; i < aLen; i++) {
      const idx = aIdx[i]!
      if (leavesAtZeroArr[idx] === 1 && moraleArr[idx]! <= 1e-8) {
        if (zeroIds === null) zeroIds = new Set<string>()
        zeroIds.add(pIds[idx]!)
      }
    }
    if (zeroIds !== null) applyDepartures(zeroIds, elapsed)
  }

  const averageEfficiencyPercent: Record<string, number> = {}
  for (let i = 0; i < roomCount; i++) {
    averageEfficiencyPercent[configRooms[i]!.id] = efficiencyTotalsArr[i]! / sampleHours
  }

  return {
    averageEfficiencyPercent,
    averagePowerBonusPercent: powerBonusTotal / sampleHours,
    roomShiftDetails,
    operators: participants.map((participant) => {
      const id = participant.operatorId
      const idx = idToIndex.get(id)
      const group = participant.role === 'primary' ? groupSchedule.groupByOperator.get(id) : undefined
      const details = [...(firstDetails.get(id) ?? [])]
      if (participant.role === 'backup' && participant.replacesOperatorId) {
        const primaryName = OPERATOR_MAP.get(participant.replacesOperatorId)?.name ?? participant.replacesOperatorId
        details.unshift(`替补关系：接替 ${primaryName} 离开后的 ${participant.roomId} 工位`)
      }
      if (group) details.unshift(`组合「${group.name}」：预测起点同步进驻，任一成员耗尽时全组离开`)
      const ex = idx !== undefined ? exhaustedAtArr[idx]! : -1
      const lf = idx !== undefined ? leftAtArr[idx]! : -1
      const lr = idx !== undefined ? leaveReasonArr[idx]! : 0
      const st = idx !== undefined ? startedAtArr[idx]! : -1
      return {
        operatorId: id,
        operatorName: OPERATOR_MAP.get(id)?.name ?? id,
        roomId: participant.roomId,
        role: participant.role,
        replacesOperatorId: participant.replacesOperatorId,
        startedAt: st >= 0 ? st : null,
        initial: initialMorale.get(id) ?? 24,
        ending: idx !== undefined ? moraleArr[idx]! : 0,
        initialConsumptionPerHour: firstRates.get(id) ?? 0,
        exhaustedAt: ex >= 0 ? ex : null,
        leftAt: lf >= 0 ? lf : null,
        leaveReason: lr === 1 ? 'morale-exhausted' : lr === 2 ? 'group-sync' : null,
        groupName: group?.name ?? null,
        details,
      }
    }),
  }
}
