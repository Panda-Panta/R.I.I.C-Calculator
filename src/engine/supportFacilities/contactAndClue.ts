import { operatorFor } from '../../domain/operatorContext'
import type { AppConfig } from '../../domain/types'
import { isSupportOperatorWorking, supportSkillConditionMatches, SUPPORT_OPERATOR_IDS } from './conditions'

const CLEMENTIA = SUPPORT_OPERATOR_IDS.clementia
const CONTACT_BONUSES: Readonly<Record<string, number>> = {
  'hire_spd_cost[113]': 20,
  'hire_spd_cost[122]': 30,
  'hire_spd_cost[240]': 30,
  'hire_spd_cost[250]': 45,
}
const CLUE_BONUSES: Readonly<Record<string, number>> = {
  'meet_spd&cost[110]': 20,
  'meet_spd&cost_char[000]': 15,
}

export function contactSkillOperator(config: AppConfig) {
  if (!config.facilities.office) return undefined
  const id = config.facilityOperatorIds.office.find(id =>
    id === SUPPORT_OPERATOR_IDS.toledo || id === SUPPORT_OPERATOR_IDS.renatu)
  return id ? operatorFor(config, id) : undefined
}

function contactBonus(config: AppConfig): number {
  const operator = contactSkillOperator(config)
  if (!operator || !isSupportOperatorWorking(config, operator.charId)) return 0
  return operator.skills
    .filter(skill => skill.roomType === 'HIRE')
    .reduce((bonus, skill) => {
      const value = CONTACT_BONUSES[skill.buffId]
      if (value === undefined) throw new Error(`Unquantified contact skill: ${operator.charId}/${skill.buffId}`)
      return bonus + value
    }, 0)
}

export function missingClueSkillNames(config: AppConfig): string[] {
  if (!config.facilities.reception) return []
  return config.facilityOperatorIds.reception.flatMap(id => {
    const operator = operatorFor(config, id)
    if (!operator || !isSupportOperatorWorking(config, id)) return []
    // The secret squad's control-room partner affects only speed. Exchange
    // and coworker-dependent preferences do not belong in this group.
    return operator.skills
      .filter(skill => skill.roomType === 'MEETING' &&
        (skill.buffId.startsWith('meet_spd_notOwned[') || skill.buffId === 'meet_spd_notOwned_P[000]'))
      .map(skill => `${operator.name}·${skill.name}`)
  })
}

function clueBonus(config: AppConfig): number {
  if (!config.facilities.reception || !config.facilityOperatorIds.reception.includes(CLEMENTIA) ||
      !isSupportOperatorWorking(config, CLEMENTIA)) return 0
  const peers = config.facilityOperatorIds.reception.filter(id => isSupportOperatorWorking(config, id))
  return (operatorFor(config, CLEMENTIA)?.skills ?? [])
    .filter(skill => skill.roomType === 'MEETING')
    .reduce((bonus, skill) => {
      const value = CLUE_BONUSES[skill.buffId]
      if (value === undefined) throw new Error(`Unquantified clue skill: ${CLEMENTIA}/${skill.buffId}`)
      return bonus + (supportSkillConditionMatches(skill, CLEMENTIA, peers) ? value : 0)
    }, 0)
}

/** Numeric additions for the new office/reception skills, in percentage points. */
export function evaluateNewContactAndClueSkills(config: AppConfig): { contactBonus: number; clueBonus: number } {
  return { contactBonus: contactBonus(config), clueBonus: clueBonus(config) }
}
