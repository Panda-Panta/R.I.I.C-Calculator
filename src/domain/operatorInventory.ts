import { OPERATORS, type OperatorRecord, type OperatorSkill } from './operators'

export interface OwnedOperatorInput { operator: string; elitePhase: number; level: number }
export interface InventoryDiagnostic { code: string; message: string; line: number }
export interface OwnedOperator {
  charId: string; name: string; elitePhase: number; level: number
  skills: OperatorSkill[]; matchesMaximumSkills: boolean
}
export interface OperatorInventory {
  valid: boolean; operators: OwnedOperator[]; diagnostics: InventoryDiagnostic[]
}
const byReference = new Map(OPERATORS.flatMap(o => [[o.charId, o], [o.name, o]] as const))
// Supplied v076 character_table.json phases[].maxLevel, indexed by displayed rarity.
const levelCaps: Record<number, readonly number[]> = {1:[30],2:[30],3:[40,55],4:[45,60,70],5:[50,70,80],6:[50,80,90]}

/** No imported library means the full operator catalog is available as idle cards. */
export function fullCatalogIdleInventory(): OwnedOperatorInput[] {
  return OPERATORS.map(operator => {
    const caps=levelCaps[operator.rarity]!
    return {operator:operator.charId,elitePhase:caps.length-1,level:caps[caps.length-1]!}
  })
}

export function selectUnlockedSkills(operator: OperatorRecord, elitePhase: number, level: number): OperatorSkill[] {
  const cap = levelCaps[operator.rarity]?.[elitePhase]
  if (!Number.isInteger(elitePhase) || !Number.isInteger(level) || cap === undefined || level < 1 || level > cap) {
    throw new Error(`${operator.name}：无效精英阶段或等级`)
  }
  const slots = operator.skillSlots
  if (!slots) throw new Error(`${operator.name}：缺少完整技能槽数据`)
  const result: OperatorSkill[] = []
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]!
    let selected: OperatorSkill | undefined
    for (let j = 0; j < slot.length; j++) {
      const s = slot[j]!
      if (s.unlockPhase < elitePhase || (s.unlockPhase === elitePhase && s.unlockLevel <= level)) {
        if (
          selected === undefined ||
          s.unlockPhase > selected.unlockPhase ||
          (s.unlockPhase === selected.unlockPhase && s.unlockLevel >= selected.unlockLevel)
        ) {
          selected = s
        }
      }
    }
    if (selected !== undefined) result.push({ ...selected })
  }
  return result
}

function skillsEqual(a: readonly OperatorSkill[], b: readonly OperatorSkill[]): boolean {
  const len = a.length
  if (len !== b.length) return false
  for (let i = 0; i < len; i++) {
    const sa = a[i]!
    const sb = b[i]!
    if (
      sa.buffId !== sb.buffId ||
      sa.name !== sb.name ||
      sa.roomType !== sb.roomType ||
      sa.skillIcon !== sb.skillIcon ||
      sa.description !== sb.description ||
      sa.unlockPhase !== sb.unlockPhase ||
      sa.unlockLevel !== sb.unlockLevel
    ) {
      return false
    }
  }
  return true
}

/** A missing row means unowned. No stage defaults or promotion assumptions are applied. */
export function compileOperatorInventory(entries: readonly OwnedOperatorInput[]): OperatorInventory {
  const operators: OwnedOperator[] = [], diagnostics: InventoryDiagnostic[] = [], seen = new Set<string>()
  if (!Array.isArray(entries)) return {valid:false,operators,diagnostics:[{code:'INVALID_INVENTORY',line:0,message:'干员库必须为数组'}]}
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    const line = index + 1
    const rawOp = entry?.operator
    const operator = typeof rawOp === 'string'
      ? (byReference.get(rawOp) ?? byReference.get(rawOp.trim()))
      : undefined
    if (!operator) { diagnostics.push({code:'UNKNOWN_OPERATOR',line,message:`第 ${line} 行：未知干员`}); continue }
    if (seen.has(operator.charId)) { diagnostics.push({code:'DUPLICATE_OPERATOR',line,message:`第 ${line} 行：${operator.name} 重复录入`}); continue }
    seen.add(operator.charId)
    const elitePhase = entry!.elitePhase
    const level = entry!.level
    const cap = levelCaps[operator.rarity]?.[elitePhase]
    if (!Number.isInteger(elitePhase) || !Number.isInteger(level) || cap === undefined || level < 1 || level > cap) {
      diagnostics.push({code:'INVALID_STAGE',line,message:`第 ${line} 行：${operator.name}：无效精英阶段或等级`})
      continue
    }
    const slots = operator.skillSlots
    if (!slots) {
      diagnostics.push({code:'INVALID_STAGE',line,message:`第 ${line} 行：${operator.name}：缺少完整技能槽数据`})
      continue
    }
    const skills: OperatorSkill[] = []
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i]!
      let selected: OperatorSkill | undefined
      for (let j = 0; j < slot.length; j++) {
        const s = slot[j]!
        if (s.unlockPhase < elitePhase || (s.unlockPhase === elitePhase && s.unlockLevel <= level)) {
          if (
            selected === undefined ||
            s.unlockPhase > selected.unlockPhase ||
            (s.unlockPhase === selected.unlockPhase && s.unlockLevel >= selected.unlockLevel)
          ) {
            selected = s
          }
        }
      }
      if (selected !== undefined) skills.push({ ...selected })
    }
    operators.push({
      charId: operator.charId,
      name: operator.name,
      elitePhase,
      level,
      skills,
      matchesMaximumSkills: skillsEqual(skills, operator.skills),
    })
  }
  return {valid:diagnostics.length===0,operators,diagnostics}
}

/** Text interchange: official name or ID, elite phase (0/1/2), level. */
export function parseOperatorInventory(text: string): OperatorInventory & {entries: OwnedOperatorInput[]} {
  const entries: OwnedOperatorInput[] = [], sourceLines: number[] = [], diagnostics: InventoryDiagnostic[] = []
  text.split(/\r?\n/).forEach((line,index) => {
    if (!line.trim()) return
    const fields = line.split(/[,，\t]/).map(s => s.trim())
    if (fields.length!==3 || !/^\d+$/.test(fields[1]!) || !/^\d+$/.test(fields[2]!)) {
      diagnostics.push({code:'INVALID_ROW',line:index+1,message:`第 ${index+1} 行：请填写“干员代号,精英阶段,等级”`}); return
    }
    entries.push({operator:fields[0]!,elitePhase:Number(fields[1]),level:Number(fields[2])});sourceLines.push(index+1)
  })
  const compiled = compileOperatorInventory(entries)
  diagnostics.push(...compiled.diagnostics.map(d => ({...d,line:sourceLines[d.line-1]!,message:d.message.replace(`第 ${d.line} 行`, `第 ${sourceLines[d.line-1]} 行`)})))
  diagnostics.sort((a,b)=>a.line-b.line)
  return {entries,operators:compiled.operators,diagnostics,valid:diagnostics.length===0}
}
