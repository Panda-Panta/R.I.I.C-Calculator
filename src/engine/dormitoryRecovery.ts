import { eligibleSingleRecoveryTargets } from './singleRecoveryEligibility'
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

function hasBuff(op: OperatorRecord, buffId: string): boolean {
  const skills = op.skills
  for (let i = 0; i < skills.length; i++) {
    if (skills[i]!.buffId === buffId) return true
  }
  return false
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

  const operators: OperatorRecord[] = []
  const opIds: string[] = []
  const opSlotIndex: number[] = []
  const allVals: number[] = []
  const singleVals: number[] = []
  const selfVals: number[] = []
  const fatigueVals: number[] = []

  for (let i = 0; i < dormIds.length; i++) {
    const id = dormIds[i]!
    const op = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
    if (op !== undefined) {
      const charId = op.charId
      const existingSlot = opIds.indexOf(charId)
      operators.push(op)
      opIds.push(charId)
      opSlotIndex.push(existingSlot === -1 ? operators.length - 1 : existingSlot)
      allVals.push(0)
      singleVals.push(0)
      selfVals.push(0)
      fatigueVals.push(0)
    }
  }

  const opCount = operators.length
  if (opCount === 0) return { rates, details, unquantified }

  const operatorMorale = config.operatorMorale
  // Match runtime endpoint tolerance without moving directional skill thresholds (18/20).
  const mood = (id: string) => {
    const value = moraleValues.get(id) ?? operatorMorale[id] ?? 24
    return value <= 24 && value >= 24 - 1e-8 ? 24 : value
  }

  let global: RiicGlobalContext | undefined = preparedGlobal
  const getGlobal = (): RiicGlobalContext => (global ??= buildRiicGlobalContext(config, undefined, moraleValues))

  let centralAllMax = 0
  let centralEliteMax = 0
  const controlIds = config.controlOperatorIds
  const zeroIds = config.zeroMoraleOperatorIds
  const hasZeroIds = zeroIds.length > 0
  for (let i = 0; i < controlIds.length; i++) {
    const id = controlIds[i]!
    const provider = records !== undefined ? (records[id] ?? OPERATOR_MAP.get(id)) : OPERATOR_MAP.get(id)
    if (
      provider === undefined ||
      (moraleValues.get(id) ?? operatorMorale[id] ?? 24) <= 0 ||
      (hasZeroIds && zeroIds.includes(id))
    ) continue
    const skills = provider.skills
    for (let j = 0; j < skills.length; j++) {
      const skill = skills[j]!
      if (skill.roomType !== 'CONTROL') continue
      const kind = getControlDormSkillKind(skill)
      if (kind === 1) {
        if (0.05 > centralAllMax) centralAllMax = 0.05
        if (0.05 > centralEliteMax) centralEliteMax = 0.05
      } else if (kind === 2) {
        if (0.1 > centralEliteMax) centralEliteMax = 0.1
      } else if (kind === 3) {
        unquantified.push(`${provider.name}·${skill.name} (${skill.buffId})：中枢宿舍恢复未解析`)
      }
    }
  }

  const record = (
    slot: number,
    id: string,
    value: number,
    kind: 'all' | 'single' | 'self' | 'fatigue',
    provider: OperatorRecord,
    skill: OperatorSkill,
  ) => {
    if (conservative && value > 0) return
    if (kind === 'all') {
      if (value > allVals[slot]!) allVals[slot] = value
    } else if (kind === 'single') {
      if (value > singleVals[slot]!) singleVals[slot] = value
    } else if (kind === 'fatigue') {
      if (value > fatigueVals[slot]!) fatigueVals[slot] = value
    } else {
      selfVals[slot]! += value
    }
    if (includeDetails) {
      const entry = `${provider.name}·${skill.name}：${kind} ${value}/h`
      const list = details.get(id)
      if (list === undefined) details.set(id, [entry])
      else list.push(entry)
    }
  }

  for (let i = 0; i < opCount; i++) {
    const provider = operators[i]!
    const providerId = opIds[i]!
    const providerSlot = opSlotIndex[i]!
    const skills = provider.skills
    for (let j = 0; j < skills.length; j++) {
      const skill = skills[j]!
      if (skill.roomType !== 'DORMITORY') continue
      const parsed = getParsedDormSkill(skill)
      switch (parsed.kind) {
        case 'skip':
          continue
        case 'allAndSingle': {
          const targets: number[] = []
          for (let k = 0; k < opCount; k++) {
            if (mood(opIds[k]!) < 24) targets.push(k)
          }
          const tLen = targets.length
          if (tLen > 0) {
            const val = 0.8 / tLen
            const kind = tLen === 1 ? 'single' : 'all'
            for (let k = 0; k < tLen; k++) {
              const ti = targets[k]!
              if (tLen === 1 && opIds[ti] === providerId) continue
              record(opSlotIndex[ti]!, opIds[ti]!, val, kind, provider, skill)
            }
          }
          continue
        }
        case 'allAndTag': {
          for (let k = 0; k < opCount; k++) {
            const target = operators[k]!
            record(opSlotIndex[k]!, opIds[k]!, 0.15 + (isLaiosSquad(target) ? 0.15 : 0), 'all', provider, skill)
          }
          continue
        }
        case 'dynProfession': {
          const present = getGlobal().presentOperators
          let count = 0
          for (let k = 0; k < present.length && count < 4; k++) {
            if (isWanderingMedic(present[k]!)) count++
          }
          const dynamicAll = 0.06 * count
          for (let k = 0; k < opCount; k++) record(opSlotIndex[k]!, opIds[k]!, dynamicAll, 'all', provider, skill)
          continue
        }
        case 'dynPower': {
          // User confirmed in-game on 2026-09-12: virtual stations also count for Lumen.
          const dynamicAll = parsed.baseVal + 0.05 * getGlobal().effectivePowerStations.count
          for (let k = 0; k < opCount; k++) record(opSlotIndex[k]!, opIds[k]!, dynamicAll, 'all', provider, skill)
          continue
        }
        case 'dynHire': {
          const dynamicAll = parsed.baseVal + parsed.stepVal * Math.max(0, config.facilities.office - 1)
          for (let k = 0; k < opCount; k++) record(opSlotIndex[k]!, opIds[k]!, dynamicAll, 'all', provider, skill)
          continue
        }
        case 'dynUnfull': {
          let unfullCount = 0
          for (let k = 0; k < opCount; k++) {
            if (mood(opIds[k]!) < 24) unfullCount++
          }
          const dynamicAll = parsed.baseVal + 0.01 * unfullCount
          for (let k = 0; k < opCount; k++) record(opSlotIndex[k]!, opIds[k]!, dynamicAll, 'all', provider, skill)
          continue
        }
        case 'dynLv': {
          const dynamicAll = 0.15 + 0.02 * level
          for (let k = 0; k < opCount; k++) record(opSlotIndex[k]!, opIds[k]!, dynamicAll, 'all', provider, skill)
          continue
        }
        case 'dynBd': {
          const dynamicAll = 0.2 + 0.01 * Math.floor(getGlobal().silentResonance.effective / 5)
          for (let k = 0; k < opCount; k++) record(opSlotIndex[k]!, opIds[k]!, dynamicAll, 'all', provider, skill)
          continue
        }
        case 'dynGroup': {
          const present = getGlobal().presentOperators
          let count = 0
          for (let k = 0; k < present.length && count < 4; k++) {
            if (matchesRiicFaction(present[k]!, 'sui')) count++
          }
          const dynamicAll = 0.06 * count
          for (let k = 0; k < opCount; k++) record(opSlotIndex[k]!, opIds[k]!, dynamicAll, 'all', provider, skill)
          continue
        }
        case 'oneself2': {
          record(providerSlot, providerId, 0.7 + 0.05 * Math.max(0, opCount - 1), 'self', provider, skill)
          continue
        }
        case 'tired': {
          const threshold = parsed.threshold
          const hasAll = parsed.hasAll
          for (let k = 0; k < opCount; k++) {
            const tid = opIds[k]!
            const tslot = opSlotIndex[k]!
            if (hasAll) record(tslot, tid, 0.15, 'all', provider, skill)
            if (mood(tid) <= threshold) record(tslot, tid, 0.1, 'fatigue', provider, skill)
          }
          continue
        }
        case 'unquantifiedConditional': {
          unquantified.push(`${provider.name}·${skill.name} (${skill.buffId})：条件恢复尚未量化`)
          continue
        }
        case 'fixed': {
          if (parsed.selfValue !== null) {
            record(providerSlot, providerId, parsed.selfValue, 'self', provider, skill)
          }
          if (parsed.allValue !== null) {
            let morganActive = false
            if (provider.name === '推进之王') {
              for (let k = 0; k < opCount; k++) {
                if (hasBuff(operators[k]!, 'dorm_rec_toone[000]')) {
                  morganActive = true
                  break
                }
              }
            }
            for (let k = 0; k < opCount; k++) {
              const tid = opIds[k]!
              if (parsed.allExcludesSelf && tid === providerId) continue
              const morganExtra = morganActive && matchesRiicIdentity(operators[k]!, 'groupId', 'glasgow') ? 0.3 : 0
              record(opSlotIndex[k]!, tid, parsed.allValue + morganExtra, 'all', provider, skill)
            }
          }
          if (parsed.singleValue !== null) {
            // The simulator may explicitly model an ineligible/absent target. That local
            // assumption wastes this bonus rather than assigning it to another resident.
            if (suppressedSingleProviders?.has(providerId)) continue
            const candidates = eligibleSingleRecoveryTargets(operators, providerId, mood)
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
                let bestMood = mood(best.charId)
                for (let k = 1; k < candidates.length; k++) {
                  const c = candidates[k]!
                  const cm = mood(c.charId)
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
              let extra = false
              if (parsed.singleExtraKind === 'mhTag') {
                extra = hasRiicTag(target, 'monsterHunter') || hasRiicTag(target, 'bubbleHunter')
              } else if (parsed.singleExtraKind === 'named') {
                extra = target.name === parsed.singleNamedTarget
              } else if (parsed.singleExtraKind === 'sami') {
                extra = matchesRiicIdentity(target, 'nationId', 'sami')
              } else if (parsed.singleExtraKind === 'laterano') {
                extra = matchesRiicIdentity(target, 'nationId', 'laterano')
              }
              const tid = target.charId
              const tIdx = opIds.indexOf(tid)
              record(opSlotIndex[tIdx]!, tid, parsed.singleValue + (extra ? 0.45 : 0), 'single', provider, skill)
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
    const op = operators[i]!
    const id = opIds[i]!
    const slot = opSlotIndex[i]!
    const fixed = hasBuff(op, 'dorm_recExcludeOther[000]')
    let central = 0
    if (!fixed && !conservative && centralEliteMax > 0) {
      central = centralEliteMax > centralAllMax && matchesRiicIdentity(op, 'groupId', 'elite')
        ? centralEliteMax
        : centralAllMax
    }
    const rate = fixed
      ? 2
      : base + central + allVals[slot]! + singleVals[slot]! + selfVals[slot]! + fatigueVals[slot]!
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

  return { rates, details, unquantified }
}
