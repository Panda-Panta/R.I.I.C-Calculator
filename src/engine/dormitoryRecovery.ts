import { eligibleSingleRecoveryTargets, hasSingleRecoverySkill } from './singleRecoveryEligibility'
import { isWanderingMedic, isLaiosSquad } from './supportRecovery'
import { hasRiicTag } from '../domain/riicTags'
import { buildRiicGlobalContext, type RiicGlobalContext } from './globalContext'
import { matchesRiicFaction, matchesRiicIdentity } from '../domain/riicIdentity'
import { OPERATOR_MAP, type OperatorRecord, type OperatorSkill } from '../domain/operators'
import type { AppConfig } from '../domain/types'

export interface DormitoryRecoveryResult {
  rates: Map<string, number>
  details: Map<string, string[]>
  unquantified: string[]
}

const CONTROL_DORM_DESC_RE = /所有宿舍|宿舍内所有干员|宿舍内.*精英干员/
const CONTROL_DORM_BUFF_RE = /^control_dorm_rec(?:2)?\[/
const FIXED_DORM_BUFF_RE = /^dorm_rec_(?:all|single|oneself)(?:&oneself)?\[/
const CONDITIONAL_RECOVERY_RE = /心情.*恢复|每小时恢复/
const SELF_REC_RE = /自身心情每小时恢复([+-][\d.]+)/
const ALL_REC_RE = /(?:该宿舍内|宿舍内)(?:所有|除自身以外所有)干员的心情每小时恢复\+([\d.]+)/
const SINGLE_REC_RE = /某个干员(?:的心情)?每小时恢复\+([\d.]+)/
const RECOVERY_RE = /恢复/

const FIXED_DORM_BUFF_SET = new Set([
  'dorm_rec_bd_n1_n2[000]',
  'dorm_rec_bd_n1_n3[000]',
  'dorm_rec_all&unfull[000]',
  'dorm_rec_all&lv[000]',
  'dorm_rec_single_power[100]',
  'dorm_rec_single_power[000]',
  'dorm_rec_single_power[001]',
  'dorm_rec_single_P[000]',
  'dorm_rec_single_P[001]',
  'dorm_rec_single_P[002]',
  'dorm_rec_single&tag[000]',
])

const NAMED_SINGLE_TARGETS: Record<string, string> = {
  'dorm_rec_single_P[000]': '锡兰',
  'dorm_rec_single_P[001]': '嘉维尔',
  'dorm_rec_single_P[002]': '蓝毒',
}
const namedSingleRecipients = new Set(Object.values(NAMED_SINGLE_TARGETS))

// 0 = unrelated, 1 = all +0.05, 2 = elite +0.1, 3 = unquantified
type ControlDormKind = 0 | 1 | 2 | 3
const controlDormSkillCache = new WeakMap<OperatorSkill, ControlDormKind>()

function getControlDormSkillKind(skill: OperatorSkill): ControlDormKind {
  let cached = controlDormSkillCache.get(skill)
  if (cached !== undefined) return cached
  if (!CONTROL_DORM_DESC_RE.test(skill.description)) {
    cached = 0
  } else if (CONTROL_DORM_BUFF_RE.test(skill.buffId)) {
    cached = 1
  } else if (skill.buffId === 'control_dorm_rec_tag[001]') {
    cached = 2
  } else {
    cached = 3
  }
  controlDormSkillCache.set(skill, cached)
  return cached
}

type SingleExtraKind = 'none' | 'mhTag' | 'named' | 'sami' | 'laterano'

type ParsedDormSkill =
  | { kind: 'skip' }
  | { kind: 'allAndSingle' }
  | { kind: 'allAndTag' }
  | { kind: 'dynProfession' }
  | { kind: 'dynPower'; baseVal: number }
  | { kind: 'dynHire'; baseVal: number; stepVal: number }
  | { kind: 'dynUnfull'; baseVal: number }
  | { kind: 'dynLv' }
  | { kind: 'dynBd' }
  | { kind: 'dynGroup' }
  | { kind: 'oneself2' }
  | { kind: 'tired'; threshold: number; hasAll: boolean }
  | { kind: 'unquantifiedConditional' }
  | {
      kind: 'fixed'
      selfValue: number | null
      allValue: number | null
      allExcludesSelf: boolean
      singleValue: number | null
      singleExtraKind: SingleExtraKind
      singleNamedTarget: string | null
      unparsedRecovery: boolean
    }

const parsedDormSkillCache = new WeakMap<OperatorSkill, ParsedDormSkill>()

function getParsedDormSkill(skill: OperatorSkill): ParsedDormSkill {
  let cached = parsedDormSkillCache.get(skill)
  if (cached !== undefined) return cached

  const d = skill.description
  const b = skill.buffId

  if (b === 'dorm_recExcludeOther[000]' || b === 'dorm_exchangeAp[000]' || b === 'dorm_rec_toone[000]') {
    cached = { kind: 'skip' }
  } else if (b === 'dorm_rec_all&single[000]') {
    cached = { kind: 'allAndSingle' }
  } else if (b === 'dorm_rec_all&tag[000]') {
    cached = { kind: 'allAndTag' }
  } else if (b === 'dorm_rec_all&profession[000]') {
    cached = { kind: 'dynProfession' }
  } else if (b.startsWith('dorm_powToRecAll[')) {
    cached = { kind: 'dynPower', baseVal: b === 'dorm_powToRecAll[010]' ? 0.15 : 0.1 }
  } else if (b.startsWith('dorm_hireToRecAll[')) {
    cached = {
      kind: 'dynHire',
      baseVal: b === 'dorm_hireToRecAll[000]' ? 0.15 : 0.1,
      stepVal: b === 'dorm_hireToRecAll[021]' ? 0.1 : 0.05,
    }
  } else if (b === 'dorm_rec_all&unfull[001]' || b === 'dorm_rec_all&unfull[100]') {
    cached = { kind: 'dynUnfull', baseVal: b === 'dorm_rec_all&unfull[001]' ? 0.2 : 0.1 }
  } else if (b === 'dorm_rec_all&lv[100]') {
    cached = { kind: 'dynLv' }
  } else if (b === 'dorm_rec_all&bd[000]') {
    cached = { kind: 'dynBd' }
  } else if (b === 'dorm_rec_all&group[000]') {
    cached = { kind: 'dynGroup' }
  } else if (b.startsWith('dorm_rec_oneself2[')) {
    cached = { kind: 'oneself2' }
  } else if (b === 'dorm_rec_all&tired[000]' || b === 'dorm_rec_all&tired[100]') {
    cached = {
      kind: 'tired',
      threshold: b === 'dorm_rec_all&tired[000]' ? 18 : 20,
      hasAll: b === 'dorm_rec_all&tired[000]',
    }
  } else if (FIXED_DORM_BUFF_RE.test(b) || FIXED_DORM_BUFF_SET.has(b)) {
    const selfMatch = SELF_REC_RE.exec(d)
    const allMatch = ALL_REC_RE.exec(d)
    const singleMatch = SINGLE_REC_RE.exec(d)
    const selfValue = selfMatch ? Number(selfMatch[1]) : null
    const allValue = allMatch ? Number(allMatch[1]) : null
    const singleValue = singleMatch ? Number(singleMatch[1]) : null
    let singleExtraKind: SingleExtraKind = 'none'
    let singleNamedTarget: string | null = null
    if (singleValue !== null) {
      if (b === 'dorm_rec_single&tag[000]') {
        singleExtraKind = 'mhTag'
      } else if (NAMED_SINGLE_TARGETS[b] !== undefined) {
        singleExtraKind = 'named'
        singleNamedTarget = NAMED_SINGLE_TARGETS[b]!
      } else if (b === 'dorm_rec_single_power[000]') {
        singleExtraKind = 'sami'
      } else if (b === 'dorm_rec_single_power[001]') {
        singleExtraKind = 'laterano'
      }
    }
    cached = {
      kind: 'fixed',
      selfValue,
      allValue,
      allExcludesSelf: allValue !== null && d.includes('除自身以外所有'),
      singleValue,
      singleExtraKind,
      singleNamedTarget,
      unparsedRecovery: selfValue === null && allValue === null && singleValue === null && RECOVERY_RE.test(d),
    }
  } else if (CONDITIONAL_RECOVERY_RE.test(d)) {
    cached = { kind: 'unquantifiedConditional' }
  } else {
    cached = { kind: 'skip' }
  }

  parsedDormSkillCache.set(skill, cached)
  return cached
}

interface CompiledDormSkillEntry {
  skill: OperatorSkill
  parsed: ParsedDormSkill
}

interface DormOpMeta {
  hasDormSkill: boolean
  hasControlDorm: boolean
  controlAllMax: number
  controlEliteMax: number
  unquantifiedControlSkills: readonly OperatorSkill[] | null
  hasDormExcludeOther: boolean
  hasDormToOne: boolean
  isElite: boolean
  isLaios: boolean
  isGlasgow: boolean
  isMonsterOrBubbleHunter: boolean
  isSami: boolean
  isLaterano: boolean
  isSiege: boolean
  dormSkills: readonly CompiledDormSkillEntry[]
}

const EMPTY_DORM_SKILLS: readonly CompiledDormSkillEntry[] = []
const dormOpMetaCache = new WeakMap<OperatorRecord, DormOpMeta>()

function getDormOpMeta(op: OperatorRecord): DormOpMeta {
  let cached = dormOpMetaCache.get(op)
  if (cached !== undefined) return cached

  let hasControlDorm = false
  let controlAllMax = 0
  let controlEliteMax = 0
  let unquantifiedControlSkills: OperatorSkill[] | null = null
  let hasDormExcludeOther = false
  let hasDormToOne = false
  let dormSkills: CompiledDormSkillEntry[] | null = null

  const skills = op.skills
  for (let i = 0; i < skills.length; i++) {
    const skill = skills[i]!
    const buffId = skill.buffId
    if (buffId === 'dorm_recExcludeOther[000]') hasDormExcludeOther = true
    else if (buffId === 'dorm_rec_toone[000]') hasDormToOne = true

    if (skill.roomType === 'CONTROL') {
      const kind = getControlDormSkillKind(skill)
      if (kind === 1) {
        hasControlDorm = true
        if (0.05 > controlAllMax) controlAllMax = 0.05
        if (0.05 > controlEliteMax) controlEliteMax = 0.05
      } else if (kind === 2) {
        hasControlDorm = true
        if (0.1 > controlEliteMax) controlEliteMax = 0.1
      } else if (kind === 3) {
        hasControlDorm = true
        if (unquantifiedControlSkills === null) unquantifiedControlSkills = [skill]
        else unquantifiedControlSkills.push(skill)
      }
    } else if (skill.roomType === 'DORMITORY') {
      const parsed = getParsedDormSkill(skill)
      if (parsed.kind !== 'skip') {
        if (dormSkills === null) dormSkills = [{ skill, parsed }]
        else dormSkills.push({ skill, parsed })
      }
    }
  }

  cached = {
    hasDormSkill: skills.some(skill => skill.roomType === 'DORMITORY'),
    hasControlDorm,
    controlAllMax,
    controlEliteMax,
    unquantifiedControlSkills,
    hasDormExcludeOther,
    hasDormToOne,
    isElite: matchesRiicIdentity(op, 'groupId', 'elite'),
    isLaios: isLaiosSquad(op),
    isGlasgow: matchesRiicIdentity(op, 'groupId', 'glasgow'),
    isMonsterOrBubbleHunter: hasRiicTag(op, 'monsterHunter') || hasRiicTag(op, 'bubbleHunter'),
    isSami: matchesRiicIdentity(op, 'nationId', 'sami'),
    isLaterano: matchesRiicIdentity(op, 'nationId', 'laterano'),
    isSiege: op.name === '推进之王',
    dormSkills: dormSkills ?? EMPTY_DORM_SKILLS,
  }
  dormOpMetaCache.set(op, cached)
  return cached
}

/**
 * Only residents without dorm skills or special recipient rules are
 * interchangeable. Morale bands, resolved single targets, and all cross-room
 * factors must still match. Keep new target predicates in this check too.
 */
export function dormRecoveryRole(op: OperatorRecord): string {
  const meta = getDormOpMeta(op)
  return meta.hasDormSkill || meta.hasDormExcludeOther || meta.hasDormToOne ||
    meta.isElite || meta.isLaios || meta.isGlasgow || meta.isMonsterOrBubbleHunter ||
    meta.isSami || meta.isLaterano || meta.isSiege || namedSingleRecipients.has(op.name)
    ? op.charId : ''
}

export const DORM_POWER = 1
export const DORM_PROFESSION = 2
export const DORM_GROUP = 4
export const DORM_RESONANCE = 8
// Match the simulator's two bits for the 18 and 20 morale events.
export const DORM_TIRED_18 = 2
export const DORM_TIRED_20 = 4

/** Compile dependencies from the same unlocked skills that compute the room rate. */
export function dormRecoveryInputs(op: OperatorRecord) {
  const meta = getDormOpMeta(op)
  let tiredMask = 0, globalMask = 0
  for (const { parsed } of meta.dormSkills) {
    switch (parsed.kind) {
      case 'tired': tiredMask |= parsed.threshold === 18 ? DORM_TIRED_18 : DORM_TIRED_20; break
      case 'dynPower': globalMask |= DORM_POWER; break
      case 'dynProfession': globalMask |= DORM_PROFESSION; break
      case 'dynGroup': globalMask |= DORM_GROUP; break
      case 'dynBd': globalMask |= DORM_RESONANCE; break
    }
  }
  return {
    role: dormRecoveryRole(op), single: hasSingleRecoverySkill(op),
    receivesSingle: !meta.hasDormExcludeOther, tiredMask, globalMask,
  }
}

// Synchronous non-recursive scratch buffers to avoid per-call array allocations.
const scratchOperators: OperatorRecord[] = []
const scratchMetas: DormOpMeta[] = []
const scratchOpIds: string[] = []
const scratchOpSlotIndex: number[] = []
const scratchAllVals: number[] = []
const scratchSingleVals: number[] = []
const scratchSelfVals: number[] = []
const scratchFatigueVals: number[] = []
const scratchTargets: number[] = []

function readDormMood(
  id: string,
  moraleValues: ReadonlyMap<string, number>,
  hasMoraleValues: boolean,
  operatorMorale: Readonly<Record<string, number>>,
): number {
  const value = (hasMoraleValues ? moraleValues.get(id) : undefined) ?? operatorMorale[id] ?? 24
  return value <= 24 && value >= 24 - 1e-8 ? 24 : value
}

function recordDormDetail(
  details: Map<string, string[]>,
  id: string,
  value: number,
  kind: 'all' | 'single' | 'self' | 'fatigue',
  provider: OperatorRecord,
  skill: OperatorSkill,
): void {
  const entry = `${provider.name}·${skill.name}：${kind} ${value}/h`
  const list = details.get(id)
  if (list === undefined) details.set(id, [entry])
  else list.push(entry)
}

/** Actual-room rates; unspecified atmosphere is diagnosed. Valid policy targets are retained; invalid targets fall back to eligible residents. */
export function evaluateDormitoryRecovery(
  config: AppConfig,
  roomIndex: number,
  moraleValues: ReadonlyMap<string, number>,
  atmosphere?: number,
  targetByProvider?: ReadonlyMap<string, string>,
  conservative = false,
  suppressedSingleProviders?: ReadonlySet<string>,
  includeDetails = true,
  preparedGlobal?: RiicGlobalContext,
): DormitoryRecoveryResult {
  const rates = new Map<string, number>()
  const details = new Map<string, string[]>()
  const level = config.facilities.dormitories[roomIndex]
  if (!level) return { rates, details, unquantified: ['宿舍等级缺失'] }
  const unquantified: string[] = atmosphere === undefined
    ? ['宿舍氛围未指定；当前仅计等级基础，不代表满氛围']
    : []
  const dormIds = config.facilityOperatorIds.dormitories[roomIndex]
  if (dormIds === undefined || dormIds.length === 0) {
    return { rates, details, unquantified }
  }

  const base = 1.5 + level * 0.1 + Math.min(level * 1000, Math.max(0, atmosphere ?? 0)) * 0.0004
  const records = config.operatorRecords

  let opCount = 0
  for (let i = 0; i < dormIds.length; i++) {
    const id = dormIds[i]!
    const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
    if (op !== undefined) {
      const charId = op.charId
      let existingSlot = -1
      for (let k = 0; k < opCount; k++) {
        if (scratchOpIds[k] === charId) {
          existingSlot = k
          break
        }
      }
      scratchOperators[opCount] = op
      scratchMetas[opCount] = getDormOpMeta(op)
      scratchOpIds[opCount] = charId
      scratchOpSlotIndex[opCount] = existingSlot === -1 ? opCount : existingSlot
      scratchAllVals[opCount] = 0
      scratchSingleVals[opCount] = 0
      scratchSelfVals[opCount] = 0
      scratchFatigueVals[opCount] = 0
      opCount++
    }
  }
  scratchOperators.length = opCount

  if (opCount === 0) {
    scratchMetas.length = 0
    scratchOpIds.length = 0
    return { rates, details, unquantified }
  }

  const operatorMorale = config.operatorMorale
  const hasMoraleValues = moraleValues.size > 0

  let global: RiicGlobalContext | undefined = preparedGlobal

  let centralAllMax = 0
  let centralEliteMax = 0
  const controlIds = config.controlOperatorIds
  const zeroIds = config.zeroMoraleOperatorIds
  const hasZeroIds = zeroIds.length > 0
  for (let i = 0; i < controlIds.length; i++) {
    const id = controlIds[i]!
    const provider = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
    if (provider === undefined) continue
    const cMeta = getDormOpMeta(provider)
    if (!cMeta.hasControlDorm) continue
    if (conservative && cMeta.unquantifiedControlSkills === null) continue
    if (
      ((hasMoraleValues ? moraleValues.get(id) : undefined) ?? operatorMorale[id] ?? 24) <= 0 ||
      (hasZeroIds && zeroIds.includes(id))
    ) continue
    if (cMeta.controlAllMax > centralAllMax) centralAllMax = cMeta.controlAllMax
    if (cMeta.controlEliteMax > centralEliteMax) centralEliteMax = cMeta.controlEliteMax
    const uq = cMeta.unquantifiedControlSkills
    if (uq !== null) {
      for (let j = 0; j < uq.length; j++) {
        const skill = uq[j]!
        unquantified.push(`${provider.name}·${skill.name} (${skill.buffId})：中枢宿舍恢复未解析`)
      }
    }
  }

  const skipPositiveSkills = conservative && !includeDetails
  let lazyMoodFn: ((id: string) => number) | undefined

  for (let i = 0; i < opCount; i++) {
    const meta = scratchMetas[i]!
    const dormSkills = meta.dormSkills
    if (dormSkills.length === 0) continue
    const provider = scratchOperators[i]!
    const providerId = scratchOpIds[i]!
    const providerSlot = scratchOpSlotIndex[i]!
    for (let j = 0; j < dormSkills.length; j++) {
      const entry = dormSkills[j]!
      const skill = entry.skill
      const parsed = entry.parsed
      switch (parsed.kind) {
        case 'allAndSingle': {
          if (skipPositiveSkills) continue
          let tLen = 0
          for (let k = 0; k < opCount; k++) {
            if (readDormMood(scratchOpIds[k]!, moraleValues, hasMoraleValues, operatorMorale) < 24) {
              scratchTargets[tLen++] = k
            }
          }
          if (tLen > 0) {
            const val = 0.8 / tLen
            const isSingle = tLen === 1
            for (let k = 0; k < tLen; k++) {
              const ti = scratchTargets[k]!
              const tid = scratchOpIds[ti]!
              if (isSingle && tid === providerId) continue
              if (!conservative) {
                const tslot = scratchOpSlotIndex[ti]!
                if (isSingle) {
                  if (val > scratchSingleVals[tslot]!) scratchSingleVals[tslot] = val
                } else if (val > scratchAllVals[tslot]!) {
                  scratchAllVals[tslot] = val
                }
                if (includeDetails) recordDormDetail(details, tid, val, isSingle ? 'single' : 'all', provider, skill)
              }
            }
          }
          continue
        }
        case 'allAndTag': {
          if (skipPositiveSkills) continue
          if (!conservative) {
            for (let k = 0; k < opCount; k++) {
              const val = 0.15 + (scratchMetas[k]!.isLaios ? 0.15 : 0)
              const tslot = scratchOpSlotIndex[k]!
              if (val > scratchAllVals[tslot]!) scratchAllVals[tslot] = val
              if (includeDetails) recordDormDetail(details, scratchOpIds[k]!, val, 'all', provider, skill)
            }
          }
          continue
        }
        case 'dynProfession': {
          if (skipPositiveSkills) continue
          const present = (global ??= buildRiicGlobalContext(config, undefined, moraleValues)).presentOperators
          let count = 0
          for (let k = 0; k < present.length && count < 4; k++) {
            if (isWanderingMedic(present[k]!)) count++
          }
          const dynamicAll = 0.06 * count
          if (!conservative || dynamicAll <= 0) {
            for (let k = 0; k < opCount; k++) {
              const tslot = scratchOpSlotIndex[k]!
              if (dynamicAll > scratchAllVals[tslot]!) scratchAllVals[tslot] = dynamicAll
              if (includeDetails) recordDormDetail(details, scratchOpIds[k]!, dynamicAll, 'all', provider, skill)
            }
          }
          continue
        }
        case 'dynPower': {
          if (skipPositiveSkills) continue
          if (!conservative) {
            // User confirmed in-game on 2026-09-12: virtual stations also count for Lumen.
            const dynamicAll = parsed.baseVal + 0.05 * (global ??= buildRiicGlobalContext(config, undefined, moraleValues)).effectivePowerStations.count
            for (let k = 0; k < opCount; k++) {
              const tslot = scratchOpSlotIndex[k]!
              if (dynamicAll > scratchAllVals[tslot]!) scratchAllVals[tslot] = dynamicAll
              if (includeDetails) recordDormDetail(details, scratchOpIds[k]!, dynamicAll, 'all', provider, skill)
            }
          }
          continue
        }
        case 'dynHire': {
          if (skipPositiveSkills) continue
          if (!conservative) {
            const dynamicAll = parsed.baseVal + parsed.stepVal * Math.max(0, config.facilities.office - 1)
            for (let k = 0; k < opCount; k++) {
              const tslot = scratchOpSlotIndex[k]!
              if (dynamicAll > scratchAllVals[tslot]!) scratchAllVals[tslot] = dynamicAll
              if (includeDetails) recordDormDetail(details, scratchOpIds[k]!, dynamicAll, 'all', provider, skill)
            }
          }
          continue
        }
        case 'dynUnfull': {
          if (skipPositiveSkills) continue
          if (!conservative) {
            let unfullCount = 0
            for (let k = 0; k < opCount; k++) {
              if (readDormMood(scratchOpIds[k]!, moraleValues, hasMoraleValues, operatorMorale) < 24) unfullCount++
            }
            const dynamicAll = parsed.baseVal + 0.01 * unfullCount
            for (let k = 0; k < opCount; k++) {
              const tslot = scratchOpSlotIndex[k]!
              if (dynamicAll > scratchAllVals[tslot]!) scratchAllVals[tslot] = dynamicAll
              if (includeDetails) recordDormDetail(details, scratchOpIds[k]!, dynamicAll, 'all', provider, skill)
            }
          }
          continue
        }
        case 'dynLv': {
          if (skipPositiveSkills) continue
          if (!conservative) {
            const dynamicAll = 0.15 + 0.02 * level
            for (let k = 0; k < opCount; k++) {
              const tslot = scratchOpSlotIndex[k]!
              if (dynamicAll > scratchAllVals[tslot]!) scratchAllVals[tslot] = dynamicAll
              if (includeDetails) recordDormDetail(details, scratchOpIds[k]!, dynamicAll, 'all', provider, skill)
            }
          }
          continue
        }
        case 'dynBd': {
          if (skipPositiveSkills) continue
          if (!conservative) {
            const dynamicAll = 0.2 + 0.01 * Math.floor((global ??= buildRiicGlobalContext(config, undefined, moraleValues)).silentResonance.effective / 5)
            for (let k = 0; k < opCount; k++) {
              const tslot = scratchOpSlotIndex[k]!
              if (dynamicAll > scratchAllVals[tslot]!) scratchAllVals[tslot] = dynamicAll
              if (includeDetails) recordDormDetail(details, scratchOpIds[k]!, dynamicAll, 'all', provider, skill)
            }
          }
          continue
        }
        case 'dynGroup': {
          if (skipPositiveSkills) continue
          const present = (global ??= buildRiicGlobalContext(config, undefined, moraleValues)).presentOperators
          let count = 0
          for (let k = 0; k < present.length && count < 4; k++) {
            if (matchesRiicFaction(present[k]!, 'sui')) count++
          }
          const dynamicAll = 0.06 * count
          if (!conservative || dynamicAll <= 0) {
            for (let k = 0; k < opCount; k++) {
              const tslot = scratchOpSlotIndex[k]!
              if (dynamicAll > scratchAllVals[tslot]!) scratchAllVals[tslot] = dynamicAll
              if (includeDetails) recordDormDetail(details, scratchOpIds[k]!, dynamicAll, 'all', provider, skill)
            }
          }
          continue
        }
        case 'oneself2': {
          if (skipPositiveSkills) continue
          if (!conservative) {
            const val = 0.7 + 0.05 * Math.max(0, opCount - 1)
            scratchSelfVals[providerSlot]! += val
            if (includeDetails) recordDormDetail(details, providerId, val, 'self', provider, skill)
          }
          continue
        }
        case 'tired': {
          if (skipPositiveSkills) continue
          if (!conservative) {
            const threshold = parsed.threshold
            const hasAll = parsed.hasAll
            for (let k = 0; k < opCount; k++) {
              const tid = scratchOpIds[k]!
              const tslot = scratchOpSlotIndex[k]!
              if (hasAll) {
                if (0.15 > scratchAllVals[tslot]!) scratchAllVals[tslot] = 0.15
                if (includeDetails) recordDormDetail(details, tid, 0.15, 'all', provider, skill)
              }
              if (readDormMood(tid, moraleValues, hasMoraleValues, operatorMorale) <= threshold) {
                if (0.1 > scratchFatigueVals[tslot]!) scratchFatigueVals[tslot] = 0.1
                if (includeDetails) recordDormDetail(details, tid, 0.1, 'fatigue', provider, skill)
              }
            }
          }
          continue
        }
        case 'unquantifiedConditional': {
          unquantified.push(`${provider.name}·${skill.name} (${skill.buffId})：条件恢复尚未量化`)
          continue
        }
        case 'fixed': {
          if (parsed.selfValue !== null) {
            const val = parsed.selfValue
            if (!conservative || val <= 0) {
              scratchSelfVals[providerSlot]! += val
              if (includeDetails) recordDormDetail(details, providerId, val, 'self', provider, skill)
            }
          }
          if (parsed.allValue !== null && !skipPositiveSkills) {
            let morganActive = false
            if (meta.isSiege) {
              for (let k = 0; k < opCount; k++) {
                if (scratchMetas[k]!.hasDormToOne) {
                  morganActive = true
                  break
                }
              }
            }
            for (let k = 0; k < opCount; k++) {
              const tid = scratchOpIds[k]!
              if (parsed.allExcludesSelf && tid === providerId) continue
              const val = parsed.allValue + (morganActive && scratchMetas[k]!.isGlasgow ? 0.3 : 0)
              if (!conservative || val <= 0) {
                const tslot = scratchOpSlotIndex[k]!
                if (val > scratchAllVals[tslot]!) scratchAllVals[tslot] = val
                if (includeDetails) recordDormDetail(details, tid, val, 'all', provider, skill)
              }
            }
          }
          if (parsed.singleValue !== null) {
            // The simulator may explicitly model an ineligible/absent target. That local
            // assumption wastes this bonus rather than assigning it to another resident.
            if (suppressedSingleProviders?.has(providerId)) continue
            lazyMoodFn ??= (id: string) => readDormMood(id, moraleValues, hasMoraleValues, operatorMorale)
            const candidates = eligibleSingleRecoveryTargets(scratchOperators, providerId, lazyMoodFn)
            const requested = targetByProvider?.get(providerId)
            let target: OperatorRecord | undefined
            if (requested) {
              for (let k = 0; k < candidates.length; k++) {
                if (candidates[k]!.charId === requested) {
                  target = candidates[k]!
                  break
                }
              }
              if (target === undefined && candidates.length > 0) {
                let best = candidates[0]!
                let bestMood = readDormMood(best.charId, moraleValues, hasMoraleValues, operatorMorale)
                for (let k = 1; k < candidates.length; k++) {
                  const c = candidates[k]!
                  const cm = readDormMood(c.charId, moraleValues, hasMoraleValues, operatorMorale)
                  if (cm < bestMood) {
                    best = c
                    bestMood = cm
                  }
                }
                target = best
              }
            } else if (candidates.length === 1) {
              target = candidates[0]!
            }
            if (target !== undefined) {
              const tid = target.charId
              let tIdx = 0
              for (let k = 0; k < opCount; k++) {
                if (scratchOpIds[k] === tid) {
                  tIdx = k
                  break
                }
              }
              const tMeta = scratchMetas[tIdx]!
              let extra = false
              if (parsed.singleExtraKind === 'mhTag') {
                extra = tMeta.isMonsterOrBubbleHunter
              } else if (parsed.singleExtraKind === 'named') {
                extra = target.name === parsed.singleNamedTarget
              } else if (parsed.singleExtraKind === 'sami') {
                extra = tMeta.isSami
              } else if (parsed.singleExtraKind === 'laterano') {
                extra = tMeta.isLaterano
              }
              const val = parsed.singleValue + (extra ? 0.45 : 0)
              if (!conservative || val <= 0) {
                const tslot = scratchOpSlotIndex[tIdx]!
                if (val > scratchSingleVals[tslot]!) scratchSingleVals[tslot] = val
                if (includeDetails) recordDormDetail(details, tid, val, 'single', provider, skill)
              }
            } else if (candidates.length > 0) {
              unquantified.push(`${provider.name}·${skill.name} (${skill.buffId})：${requested ? '指定单体目标不满足条件' : '未指定单体恢复目标'}`)
            }
          }
          if (parsed.unparsedRecovery) {
            unquantified.push(`${provider.name}·${skill.name} (${skill.buffId})：恢复文案未解析`)
          }
          continue
        }
      }
    }
  }

  for (let i = 0; i < opCount; i++) {
    const id = scratchOpIds[i]!
    const slot = scratchOpSlotIndex[i]!
    const meta = scratchMetas[i]!
    const fixed = meta.hasDormExcludeOther
    let central = 0
    if (!fixed && !conservative && centralEliteMax > 0) {
      central = centralEliteMax > centralAllMax && meta.isElite
        ? centralEliteMax
        : centralAllMax
    }
    const rate = fixed
      ? 2
      : base + central + scratchAllVals[slot]! + scratchSingleVals[slot]! + scratchSelfVals[slot]! + scratchFatigueVals[slot]!
    rates.set(id, rate)
    if (includeDetails) {
      if (fixed) {
        details.set(id, ['自律：固定 2/h，排除等级、氛围及其他恢复'])
      } else {
        const existing = details.get(id)
        if (existing === undefined) {
          details.set(
            id,
            central > 0 ? [`等级与氛围基础 ${base}/h`, `中枢加成：+${central}/h`] : [`等级与氛围基础 ${base}/h`],
          )
        } else {
          existing.unshift(`等级与氛围基础 ${base}/h`)
          if (central > 0) existing.push(`中枢加成：+${central}/h`)
        }
      }
    }
  }

  scratchOperators.length = 0
  scratchMetas.length = 0
  scratchOpIds.length = 0
  return { rates, details, unquantified }
}
