import { describe, it, expect } from 'vitest'
import { reactive } from 'vue'
import { createDefaultWorkspace } from './defaults'
import { validateRosterWorkspace } from './validate'
import { resolveOperatorCharId } from '../domain/operatorIdentifiers'
import { exportMowerJson, importMowerJson } from './compat/mowerJson'
import {compileBackupExpression} from '../scheduler/backupExpression'
import {createRosterRuntime} from '../scheduler/rosterRuntime'

describe('validateRosterWorkspace', () => {
  it.each(['mood_limits', 'operator_mood_limits'])('validates imported reactive backup %s without changing the plan', field => {
    const document = JSON.parse(exportMowerJson(createDefaultWorkspace()))
    document.backup_plans = [{name: '心情阈值', trigger: 'True', plan: {}, conf: {
      [field]: field === 'mood_limits' ? {lower_limit: 8, upper_limit: 24} : {芬: {lower_limit: 8, upper_limit: 24}},
    }}]
    const workspace = reactive(importMowerJson(JSON.stringify(document)))
    const before = JSON.stringify(workspace)
    const result = validateRosterWorkspace(workspace)
    expect(result.criticalErrors).toEqual([])
    expect(result.isValid).toBe(true)
    expect(JSON.stringify(workspace)).toBe(before)

    workspace.compatibility.backupPlans[0] = {...document.backup_plans[0], plan: {room_1_1: {plans: [{agent: 'Free'}]}}}
    const invalid = validateRosterWorkspace(workspace)
    expect(invalid.isValid).toBe(false)
    expect(invalid.criticalErrors.some(issue => issue.message.includes('Free 只能用于宿舍'))).toBe(true)
  })

  it.each(['但书','龙舌兰','可露希尔','佩佩','U-Official'])('allows an ideal trading candidate already stationed elsewhere (%s)', name => {
    const ws = createDefaultWorkspace()
    const operatorId = resolveOperatorCharId(name)
    ws.mainPlan.facilities.factory.slots[0] = { occupant: { kind: 'operator', operatorId }, groupId: null, replacements: [] }
    ws.mainPlan.facilities.room_3_1.slots[0] = { occupant: { kind: 'operator', operatorId: 'char_002_amiya' }, groupId: null, replacements: [operatorId] }
    expect(validateRosterWorkspace(ws).isValid).toBe(true)
    // Outside trading the same name is an ordinary physical backup, so still conflicts.
    ws.mainPlan.facilities.room_1_1.slots[0] = { occupant: { kind: 'operator', operatorId: 'char_102_texas' }, groupId: null, replacements: [operatorId] }
    const errors = validateRosterWorkspace(ws).criticalErrors
    expect(errors.filter(e => e.code === 'CONFLICTING_REPLACEMENT').map(e=>e.roomId)).toEqual(['room_1_1'])
    // Being virtual does not permit duplicate entries within one slot.
    ws.mainPlan.facilities.room_3_1.slots[0]!.replacements.push(operatorId)
    expect(validateRosterWorkspace(ws).criticalErrors.some(e=>e.code==='DUPLICATE_REPLACEMENT')).toBe(true)
  })
  it('passes validation for default workspace with exact balanced power (810/810)', () => {
    const ws = createDefaultWorkspace()
    const result = validateRosterWorkspace(ws)

    expect(result.isValid).toBe(true)
    expect(result.criticalErrors).toHaveLength(0)
    expect(result.warnings).toHaveLength(0)
    expect(result.power).toEqual({
      generation: 810,
      consumption: 810,
      margin: 0,
      sufficient: true,
    })
  })

  it('detects duplicate primary operators as critical error and blocks compile', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.room_1_1.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_002_amiya' },
      groupId: null,
      replacements: [],
    }
    ws.mainPlan.facilities.room_1_2.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_002_amiya' },
      groupId: null,
      replacements: [],
    }

    const res = validateRosterWorkspace(ws)
    expect(res.isValid).toBe(false)
    const dup = res.criticalErrors.find((e) => e.code === 'DUPLICATE_OPERATOR')
    expect(dup).toBeDefined()
    expect(dup?.severity).toBe('critical')
    expect(dup?.roomId).toBe('room_1_2')
    expect(dup?.message).toContain('阿米娅')
    expect(dup?.message).not.toContain('char_002_amiya')
  })

  it('detects conflicting replacements when replacement is already an active primary operator', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.room_1_1.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_102_texas' },
      groupId: null,
      replacements: [],
    }
    // room_1_2 assigns char_102_texas as replacement
    ws.mainPlan.facilities.room_1_2.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_002_amiya' },
      groupId: null,
      replacements: ['char_102_texas'],
    }

    const res = validateRosterWorkspace(ws)
    expect(res.isValid).toBe(false)
    const conflict = res.criticalErrors.find((e) => e.code === 'CONFLICTING_REPLACEMENT')
    expect(conflict).toBeDefined()
    expect(conflict?.severity).toBe('critical')
    expect(conflict?.roomId).toBe('room_1_2')
    expect(conflict?.message).toContain('德克萨斯')
    expect(conflict?.message).not.toContain('char_102_texas')
  })

  it('detects duplicate replacement within the same slot', () => {
    const ws = createDefaultWorkspace()
    // Same slot has duplicate replacements
    ws.mainPlan.facilities.room_1_1.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_002_amiya' },
      groupId: null,
      replacements: ['char_102_texas', 'char_102_texas'],
    }

    const res = validateRosterWorkspace(ws)
    expect(res.isValid).toBe(false)
    const dupRep = res.criticalErrors.find((e) => e.code === 'DUPLICATE_REPLACEMENT')
    expect(dupRep).toBeDefined()
    expect(dupRep?.severity).toBe('critical')
    expect(dupRep?.roomId).toBe('room_1_1')
    expect(dupRep?.message).toContain('德克萨斯')
    expect(dupRep?.message).not.toContain('char_102_texas')
  })

  it('allows the same replacement candidate to appear in multiple facilities', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.room_1_1.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_002_amiya' },
      groupId: null,
      replacements: ['char_103_angel'],
    }
    ws.mainPlan.facilities.room_1_2.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_102_texas' },
      groupId: null,
      replacements: ['char_103_angel'],
    }

    const res = validateRosterWorkspace(ws)
    const dupRep = res.criticalErrors.find((e) => e.code === 'DUPLICATE_REPLACEMENT')
    expect(dupRep).toBeUndefined()
  })

  it('allows Fiammetta in dormitory to reference active primary operators as replacements', () => {
    const ws = createDefaultWorkspace()
    // char_102_texas is primary in room_1_1
    ws.mainPlan.facilities.room_1_1.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_102_texas' },
      groupId: null,
      replacements: ['char_103_angel'],
    }
    // Fiammetta in dormitory_4 references active primary char_102_texas
    ws.mainPlan.facilities.dormitory_4.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_300_phenxi' },
      groupId: null,
      replacements: ['char_102_texas'],
    }

    const res = validateRosterWorkspace(ws)
    const conflict = res.criticalErrors.find((e) => e.code === 'CONFLICTING_REPLACEMENT')
    expect(conflict).toBeUndefined()
  })

  it('rejects Fiammetta outside dormitory referencing active primary operators as replacements', () => {
    const ws = createDefaultWorkspace()
    // char_102_texas is primary in room_1_1
    ws.mainPlan.facilities.room_1_1.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_102_texas' },
      groupId: null,
      replacements: ['char_103_angel'],
    }
    // Fiammetta outside dormitory (e.g. room_1_2) references active primary char_102_texas
    ws.mainPlan.facilities.room_1_2.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_300_phenxi' },
      groupId: null,
      replacements: ['char_102_texas'],
    }

    const res = validateRosterWorkspace(ws)
    const conflict = res.criticalErrors.find((e) => e.code === 'CONFLICTING_REPLACEMENT')
    expect(conflict).toBeDefined()
    expect(conflict?.message).toContain('德克萨斯')
    expect(conflict?.message).not.toContain('char_102_texas')
  })

  it('does not warn for normal dormitory keepers without replacements or Free rest pool placeholders', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.dormitory_1.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_4042_lumen' },
      groupId: null,
      replacements: [],
    }
    ws.mainPlan.facilities.dormitory_1.slots[1] = {
      occupant: { kind: 'free' },
      groupId: null,
      replacements: [],
    }

    const res = validateRosterWorkspace(ws)
    const dormIssues = res.warnings.filter((w) => w.roomId === 'dormitory_1')
    expect(dormIssues).toHaveLength(0)
  })

  it('does not warn when a Mower workaholic has no ordinary replacement', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.room_3_3.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_285_medic2' },
      groupId: null,
      replacements: [],
    }
    ws.mainPlan.conf.workaholic = ['char_285_medic2']

    const result = validateRosterWorkspace(ws)

    expect(result.warnings.some((item) => item.code === 'NO_REPLACEMENT')).toBe(false)
  })

  it.each([['dormitory_1', 0, false], ['dormitory_1', 1, true], ['dormitory_1', 2, false], ['room_1_1', 0, true]] as const)(
    'flags Mower-incompatible Fiammetta position %s.%i while preserving local editing', (roomId, slotIndex, invalid) => {
      const ws = createDefaultWorkspace()
      ws.mainPlan.facilities[roomId].slots[slotIndex]!.occupant = {kind: 'operator', operatorId: 'char_300_phenxi'}
      const result = validateRosterWorkspace(ws)
      expect(result.warnings.some(w => w.roomId === roomId && w.slotIndex === slotIndex && w.message.includes('2 号位'))).toBe(invalid)
      expect(result.criticalErrors).toEqual([])
    },
  )

  it('warns when Fiammetta in dormitory has no replacements', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.dormitory_4.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_300_phenxi' },
      groupId: null,
      replacements: [],
    }

    const res = validateRosterWorkspace(ws)
    const noRep = res.warnings.find((w) => w.code === 'NO_REPLACEMENT' && w.roomId === 'dormitory_4')
    expect(noRep).toBeDefined()
    expect(noRep?.message).toContain('菲亚梅塔')
    expect(noRep?.message).not.toContain('char_300_phenxi')
  })

  it('enforces exact slot capacity for all facility types', () => {
    const ws = createDefaultWorkspace()

    // Manufacture lv1 has capacity 1, but has 2 active operators
    ws.mainPlan.facilities.room_1_1.level = 1
    ws.mainPlan.facilities.room_1_1.slots = [
      { occupant: { kind: 'operator', operatorId: 'char_1' }, groupId: null, replacements: ['rep_1'] },
      { occupant: { kind: 'operator', operatorId: 'char_2' }, groupId: null, replacements: ['rep_2'] },
    ]

    // Power plant capacity 1, but has 2 operators
    ws.mainPlan.facilities.room_1_3.slots = [
      { occupant: { kind: 'operator', operatorId: 'char_3' }, groupId: null, replacements: ['rep_3'] },
      { occupant: { kind: 'operator', operatorId: 'char_4' }, groupId: null, replacements: ['rep_4'] },
    ]

    // Factory capacity 1, but has 2 operators
    ws.mainPlan.facilities.factory.slots = [
      { occupant: { kind: 'operator', operatorId: 'char_5' }, groupId: null, replacements: ['rep_5'] },
      { occupant: { kind: 'operator', operatorId: 'char_6' }, groupId: null, replacements: ['rep_6'] },
    ]

    // Central capacity 5, but has 6 operators
    ws.mainPlan.facilities.central.slots = Array.from({ length: 6 }, (_, i) => ({
      occupant: { kind: 'operator', operatorId: `central_op_${i}` },
      groupId: null,
      replacements: [`central_rep_${i}`],
    }))

    // Dormitory capacity 5, but has 6 operators
    ws.mainPlan.facilities.dormitory_1.slots = Array.from({ length: 6 }, (_, i) => ({
      occupant: { kind: 'operator', operatorId: `dorm_op_${i}` },
      groupId: null,
      replacements: [`dorm_rep_${i}`],
    }))

    // Meeting capacity 2, but has 3 operators
    ws.mainPlan.facilities.meeting.slots = Array.from({ length: 3 }, (_, i) => ({
      occupant: { kind: 'operator', operatorId: `meeting_op_${i}` },
      groupId: null,
      replacements: [`meeting_rep_${i}`],
    }))

    const res = validateRosterWorkspace(ws)
    expect(res.isValid).toBe(false)
    const overflowRoom11 = res.criticalErrors.find((e) => e.code === 'SLOT_OVERFLOW' && e.roomId === 'room_1_1')
    expect(overflowRoom11).toBeDefined()
    expect(res.criticalErrors.some((e) => e.code === 'SLOT_OVERFLOW' && e.roomId === 'room_1_3')).toBe(true)
    expect(res.criticalErrors.some((e) => e.code === 'SLOT_OVERFLOW' && e.roomId === 'factory')).toBe(true)
    expect(res.criticalErrors.some((e) => e.code === 'SLOT_OVERFLOW' && e.roomId === 'central')).toBe(true)
    expect(res.criticalErrors.some((e) => e.code === 'SLOT_OVERFLOW' && e.roomId === 'dormitory_1')).toBe(true)
    expect(res.criticalErrors.some((e) => e.code === 'SLOT_OVERFLOW' && e.roomId === 'meeting')).toBe(true)
  })

  it('detects invalid level, product, and facility types as critical errors', () => {
    const ws = createDefaultWorkspace()

    // Invalid level for manufacture (lv4)
    ws.mainPlan.facilities.room_1_1.level = 4

    // Invalid product for manufacture (money)
    ws.mainPlan.facilities.room_1_2.product = 'money'

    // Invalid product for trading (gold)
    ws.mainPlan.facilities.room_3_1.product = 'gold'

    // Invalid level for dorm (lv6)
    ws.mainPlan.facilities.dormitory_1.level = 6

    // Invalid type for output room
    ws.mainPlan.facilities.room_2_1.type = 'dormitory' as any

    const res = validateRosterWorkspace(ws)
    expect(res.isValid).toBe(false)
    const invalidErrors = res.criticalErrors.filter((e) => e.code === 'INVALID_CONFIG')
    expect(invalidErrors.length).toBeGreaterThanOrEqual(4)
    expect(invalidErrors.some((e) => e.roomId === 'room_1_1')).toBe(true)
    expect(invalidErrors.some((e) => e.roomId === 'room_1_2')).toBe(true)
    expect(invalidErrors.some((e) => e.roomId === 'room_3_1')).toBe(true)
    expect(invalidErrors.some((e) => e.roomId === 'dormitory_1')).toBe(true)
    expect(invalidErrors.some((e) => e.roomId === 'room_2_1')).toBe(true)
  })

  it('emits non-blocking warnings for placeholders and missing replacements (compilation allowed)', () => {
    const ws = createDefaultWorkspace()

    // Missing replacement on an operator slot
    ws.mainPlan.facilities.room_1_1.slots[0] = {
      occupant: { kind: 'operator', operatorId: 'char_002_amiya' },
      groupId: null,
      replacements: [],
    }

    // Current placeholders remain non-blocking until current occupants are supplied
    ws.mainPlan.facilities.room_1_1.slots[1] = {
      occupant: { kind: 'current' },
      groupId: null,
      replacements: [],
    }
    ws.mainPlan.facilities.room_1_1.slots[2] = {
      occupant: { kind: 'current' },
      groupId: null,
      replacements: [],
    }

    const res = validateRosterWorkspace(ws)
    expect(res.criticalErrors).toHaveLength(0)
    expect(res.isValid).toBe(true) // Warnings do NOT block compilation
    expect(res.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'NO_REPLACEMENT', severity: 'warning', roomId: 'room_1_1', slotIndex: 0 }),
        expect.objectContaining({ code: 'PLACEHOLDER_SLOT', severity: 'warning', roomId: 'room_1_1', slotIndex: 1 }),
        expect.objectContaining({ code: 'PLACEHOLDER_SLOT', severity: 'warning', roomId: 'room_1_1', slotIndex: 2 }),
      ]),
    )
  })

  it('calculates exact source-backed power values and flags power deficit as critical', () => {
    const ws = createDefaultWorkspace()
    // Turn all 9 output rooms into lv3 manufacture (0 power plants)
    for (const id of [
      'room_1_1', 'room_1_2', 'room_1_3',
      'room_2_1', 'room_2_2', 'room_2_3',
      'room_3_1', 'room_3_2', 'room_3_3',
    ] as const) {
      ws.mainPlan.facilities[id].type = 'manufacture'
      ws.mainPlan.facilities[id].level = 3
    }

    // 9 manufacture lv3 = 9 * 60 = 540
    // 4 dorm lv5 = 4 * 65 = 260
    // meeting lv3 = 60
    // contact lv3 = 60
    // train lv3 = 60
    // factory = 10 (fixed 10)
    // central = 0
    // Total consumption = 540 + 260 + 60 + 60 + 60 + 10 = 990
    // Total generation = 0

    const res = validateRosterWorkspace(ws)
    expect(res.isValid).toBe(false)
    expect(res.power.generation).toBe(0)
    expect(res.power.consumption).toBe(990)
    expect(res.power.margin).toBe(-990)
    expect(res.power.sufficient).toBe(false)

    const powerErr = res.criticalErrors.find((e) => e.code === 'POWER_DEFICIT')
    expect(powerErr).toBeDefined()
    expect(powerErr?.severity).toBe('critical')
  })

  it('leaves gaming facility out of power totals and emits non-blocking unsupported warning when configured', () => {
    const ws = createDefaultWorkspace()

    // Configure gaming_1 with an occupant and level
    ws.mainPlan.facilities.gaming_1.level = 1
    ws.mainPlan.facilities.gaming_1.slots = [
      { occupant: { kind: 'operator', operatorId: 'char_game' }, groupId: null, replacements: ['rep_game'] },
    ]

    const res = validateRosterWorkspace(ws)
    // Gaming is left out of power calculation (consumption remains 810, generation remains 810)
    expect(res.power.generation).toBe(810)
    expect(res.power.consumption).toBe(810)
    expect(res.power.sufficient).toBe(true)

    // Clear non-blocking warning emitted
    const gamingWarning = res.warnings.find((w) => w.code === 'UNSUPPORTED_GAMING')
    expect(gamingWarning).toBeDefined()
    expect(gamingWarning?.severity).toBe('warning')
    expect(gamingWarning?.roomId).toBe('gaming_1')
    expect(res.isValid).toBe(true) // Non-blocking
  })
})

describe('alpha shared group validation', () => {
  it('allows same-group working primaries as replacements but rejects self and foreign groups', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.dormitory_4.slots = Array.from({length: 5}, () => ({occupant: {kind: 'free' as const}, groupId: null, replacements: []}))
    ws.mainPlan.facilities.room_1_1.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_123_fang'}, groupId: 'A', replacements: ['char_240_wyvern']}
    ws.mainPlan.facilities.room_1_2.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_240_wyvern'}, groupId: 'A', replacements: ['char_123_fang']}
    expect(validateRosterWorkspace(ws).criticalErrors.filter(e => e.code === 'CONFLICTING_REPLACEMENT')).toEqual([])
    ws.mainPlan.facilities.room_1_1.slots[0]!.replacements = ['char_123_fang']
    expect(validateRosterWorkspace(ws).criticalErrors.some(e => e.code === 'CONFLICTING_REPLACEMENT')).toBe(true)
    ws.mainPlan.facilities.room_1_1.slots[0]!.replacements = ['char_240_wyvern']
    ws.mainPlan.facilities.room_1_2.slots[0]!.groupId = 'B'
    expect(validateRosterWorkspace(ws).criticalErrors.some(e => e.code === 'CONFLICTING_REPLACEMENT')).toBe(true)
  })

  it('rejects duplicate binding names, repeated empty columns and missing shared replacements', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.dormitory_4.slots = Array.from({length: 5}, () => ({occupant: {kind: 'free' as const}, groupId: null, replacements: []}))
    const slot = ws.mainPlan.facilities.room_1_1.slots[0] = {occupant: {kind: 'operator' as const, operatorId: 'char_123_fang'}, groupId: 'A', replacements: ['char_240_wyvern'], groupBindings: [{groupId: 'A', replacements: ['char_192_falco']}]}
    expect(validateRosterWorkspace(ws).criticalErrors.some(e => e.code === 'INVALID_CONFIG')).toBe(true)
    slot.groupBindings[0]!.groupId = ''
    expect(validateRosterWorkspace(ws).criticalErrors.some(e => e.message.includes('空组名最多一列'))).toBe(false)
    slot.groupBindings.push({groupId: '', replacements: ['char_192_falco']})
    expect(validateRosterWorkspace(ws).criticalErrors.some(e => e.message.includes('空组名最多一列'))).toBe(true)
    slot.groupBindings.pop()
    slot.groupBindings[0] = {groupId: 'B', replacements: []}
    expect(validateRosterWorkspace(ws).criticalErrors.some(e => e.code === 'INVALID_CONFIG')).toBe(true)
  })

  it.each([false, true])('accepts one personal empty column in either position and round-trips main and backup plans: %s', emptyFirst => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.dormitory_4.slots = Array.from({length: 5}, () => ({occupant: {kind: 'free' as const}, groupId: null, replacements: []}))
    const named = {groupId: 'A', replacements: ['char_240_wyvern']}, personal = {groupId: null, replacements: ['char_192_falco']}
    ws.mainPlan.facilities.room_1_1.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_123_fang'}, ...(emptyFirst ? personal : named), groupBindings: [emptyFirst ? named : personal]}
    ws.mainPlan.facilities.room_1_2.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_286_cast3'}, groupId: 'A', replacements: ['char_500_noirc']}
    expect(validateRosterWorkspace(ws).criticalErrors).toEqual([])
    const document = JSON.parse(exportMowerJson(ws))
    document.future={root:['keep']}
    document.plan1.room_1_1.futureRoom={keep:true}
    document.plan1.room_1_1.plans[0].futureSlot=['keep']
    document.plan1.room_1_1.plans[0].group_bindings[0].futureBinding={emptyFirst,keep:['binding']}
    document.backup_plans = [{name: 'personal', trigger: 'True', plan: {room_1_1: document.plan1.room_1_1},futureBackup:['keep']}]
    const original=structuredClone(document)
    const imported = importMowerJson(JSON.stringify(document))
    const before=structuredClone(imported)
    expect(validateRosterWorkspace(imported).criticalErrors).toEqual([])
    const output = JSON.parse(exportMowerJson(imported))
    expect(output.plan1.room_1_1).toEqual(document.plan1.room_1_1)
    const canonicalTrigger={left:'True',operator:'',right:''}
    expect(output.backup_plans).toEqual([{...document.backup_plans[0],trigger:canonicalTrigger}])
    expect(output).toEqual({...document,backup_plans:[{...document.backup_plans[0],trigger:canonicalTrigger}]})
    expect(imported.compatibility.backupPlans).toEqual(document.backup_plans)
    const state=createRosterRuntime({positions:[],beds:[]})
    expect(compileBackupExpression(document.backup_plans[0].trigger,new Set()).evaluate(state)).toBe(true)
    expect(compileBackupExpression(output.backup_plans[0].trigger,new Set()).evaluate(state)).toBe(true)
    const canonicalRoundtrip=JSON.parse(exportMowerJson(importMowerJson(JSON.stringify(output))))
    expect(canonicalRoundtrip).toEqual(output)
    expect(imported).toEqual(before)
    expect(document).toEqual(original)
    const entry = imported.mainPlan.facilities.room_1_1.slots[0]!
    entry.groupBindings!.push({...personal})
    expect(validateRosterWorkspace(imported).criticalErrors.some(e => e.message.includes('空组名最多一列'))).toBe(true)
  })

  it.each([false, true])('rejects a personal empty dorm binding in either position in main and backup plans: %s', emptyFirst => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.dormitory_4.slots = Array.from({length: 5}, () => ({occupant: {kind: 'free' as const}, groupId: null, replacements: []}))
    ws.mainPlan.facilities.room_1_2.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_286_cast3'}, groupId: 'A', replacements: ['char_500_noirc']}
    const named = {groupId: 'A', replacements: ['Free']}, personal = {groupId: null, replacements: ['char_192_falco']}
    ws.mainPlan.facilities.dormitory_1.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_123_fang'}, ...(emptyFirst ? personal : named), groupBindings: [emptyFirst ? named : personal]}
    const message = '宿舍多绑组不能配置个人空组名列；个人轮休仅适用于非宿舍工作主班。'
    expect(validateRosterWorkspace(ws).criticalErrors).toContainEqual(expect.objectContaining({code: 'INVALID_CONFIG', roomId: 'dormitory_1', message}))

    ws.mainPlan.facilities.dormitory_1.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_123_fang'}, ...named}
    expect(validateRosterWorkspace(ws).criticalErrors).toEqual([])
    const namedSource = {group: 'A', replacement: ['Free']}, personalSource = {group: '', replacement: ['翎羽']}
    ws.compatibility.backupPlans = [{name: '宿舍个人空列', trigger: 'True', plan: {dormitory_1: {plans: [{agent: '芬', ...(emptyFirst ? personalSource : namedSource), group_bindings: [emptyFirst ? namedSource : personalSource]}]}}}]
    expect(validateRosterWorkspace(ws).criticalErrors).toContainEqual(expect.objectContaining({code: 'INVALID_CONFIG', roomId: 'dormitory_1', message: `副表 宿舍个人空列：${message}`}))
  })

  it('requires fixed working anchors for every shared group and grouped Free dorm', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.dormitory_4.slots = Array.from({length: 5}, () => ({occupant: {kind: 'free' as const}, groupId: null, replacements: []}))
    ws.mainPlan.facilities.room_1_1.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_123_fang'}, groupId: 'A', replacements: ['char_240_wyvern'], groupBindings: [{groupId: 'B', replacements: ['char_240_wyvern']}]}
    expect(validateRosterWorkspace(ws).criticalErrors.filter(e => e.message.includes('缺少决定上下班')).length).toBe(2)
    ws.mainPlan.facilities.room_1_2.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_192_falco'}, groupId: 'A', replacements: ['char_500_noirc']}
    ws.mainPlan.facilities.room_2_1.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_286_cast3'}, groupId: 'B', replacements: ['char_500_noirc']}
    expect(validateRosterWorkspace(ws).criticalErrors.filter(e => e.message.includes('缺少决定上下班'))).toEqual([])
    ws.mainPlan.conf.resting_standby = ['char_286_cast3']
    expect(validateRosterWorkspace(ws).criticalErrors.some(e => e.message.startsWith('B 缺少决定上下班'))).toBe(true)
  })

  it('validates each additional column independently, including Free dorm restrictions', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.dormitory_4.slots = Array.from({length: 5}, () => ({occupant: {kind: 'free' as const}, groupId: null, replacements: []}))
    const slot = ws.mainPlan.facilities.dormitory_1.slots[0] = {occupant: {kind: 'operator' as const, operatorId: 'char_123_fang'}, groupId: 'A', replacements: ['Free'], groupBindings: [{groupId: 'B', replacements: ['Free']}]}
    ws.mainPlan.facilities.room_1_2.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_192_falco'}, groupId: 'A', replacements: ['char_500_noirc']}
    ws.mainPlan.facilities.room_2_1.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_286_cast3'}, groupId: 'B', replacements: ['char_500_noirc']}
    expect(validateRosterWorkspace(ws).criticalErrors).toEqual([])
    ws.compatibility.backupPlans = [{name: '具名宿舍多绑组', trigger: 'True', plan: {dormitory_1: JSON.parse(exportMowerJson(ws)).plan1.dormitory_1}}]
    expect(validateRosterWorkspace(ws).criticalErrors).toEqual([])
    ws.compatibility.backupPlans = []
    slot.groupBindings[0]!.replacements = ['char_240_wyvern', 'char_240_wyvern']
    expect(validateRosterWorkspace(ws).criticalErrors.some(e => e.code === 'DUPLICATE_REPLACEMENT')).toBe(true)
    slot.groupBindings[0] = {groupId: '', replacements: ['Free']}
    expect(validateRosterWorkspace(ws).criticalErrors.some(e => e.code === 'INVALID_CONFIG')).toBe(true)
    ws.mainPlan.facilities.room_1_1.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_240_wyvern'}, groupId: 'A', replacements: ['Free']}
    expect(validateRosterWorkspace(ws).criticalErrors.some(e => e.roomId === 'room_1_1' && e.code === 'INVALID_CONFIG')).toBe(true)
  })
})


describe('effective backup validation', () => {
  it('accepts group tasks targeting a primary or extra binding declared across the main and backup tables', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.dormitory_4.slots = Array.from({length: 5}, () => ({occupant: {kind: 'free'}, groupId: null, replacements: []}))
    ws.mainPlan.facilities.room_1_1.slots[0] = {
      occupant: {kind: 'operator', operatorId: 'char_123_fang'},
      groupId: '主班',
      replacements: ['char_240_wyvern'],
    }
    ws.compatibility.backupPlans = [
      {name: '绑组任务', trigger: 'False', group_tasks: [{group: '主班'}, {group: '副表额外绑组', action: 'off', mode: 'while_active'}]},
      {name: '声明额外绑组', trigger: 'False', plan: {room_1_1: {plans: [{
        agent: '芬', group: '主班', replacement: ['香草'],
        group_bindings: [{group: '副表额外绑组', replacement: ['翎羽']}],
      }]}}},
    ]
    expect(validateRosterWorkspace(ws).criticalErrors).toEqual([])
  })

  it.each([
    [null, '必须为列表'],
    [[{group: ' 主班 '}], '有效组名'],
    [[{group: '主班', action: null}], '上下班类型无效'],
    [[{group: '主班', action: 'on', mode: 'while_active'}], '上班任务仅支持执行一次'],
    [[{group: '主班'}, {group: '主班', mode: 'forced'}], '不能重复'],
    [[{group: '独立副表分组'}], '组名不存在'],
  ])('checks the native group task format before calculation: %j', (groupTasks, message) => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.room_1_1.slots[0] = {
      occupant: {kind: 'operator', operatorId: 'char_123_fang'},
      groupId: '主班',
      replacements: ['char_240_wyvern'],
    }
    ws.compatibility.unrecognizedFields.backup_groups = [{id: '独立副表分组', name: '独立副表分组', trigger: 'False'}]
    ws.compatibility.backupPlans = [{name: '无效任务', trigger: 'False', group_tasks: groupTasks}]
    expect(validateRosterWorkspace(ws).criticalErrors.some(issue => issue.message.includes('副表 无效任务') && issue.message.includes(message))).toBe(true)
  })

  it.each(['conditional', 'default'])('recognizes a sole unconditional backup in the always-active default group: %s', groupId => {
    const ws = createDefaultWorkspace()
    ws.compatibility.unrecognizedFields.backup_groups = [
      {id: 'conditional', name: '条件分组', trigger: 'False'},
      {id: 'always', name: '当前分组', trigger: 'True'},
    ]
    ws.mainPlan.facilities.dormitory_4.slots = Array.from({length: 5}, () => ({occupant: {kind: 'free' as const}, groupId: null, replacements: []}))
    ws.mainPlan.facilities.room_1_1.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_123_fang'}, groupId: 'group', replacements: ['char_240_wyvern']}
    ws.compatibility.backupPlans = [{name: 'standby', trigger: 'True', group_ids: [groupId], type: 'global', conf: {resting_standby: '芬'}}]
    const result = validateRosterWorkspace(ws)
    expect(result.criticalErrors.some(issue => issue.message.includes('缺少决定上下班'))).toBe(groupId === 'default')
    expect(result.warnings.some(issue => issue.message.includes('缺少决定上下班'))).toBe(groupId !== 'default')
    // Membership in all groups makes the sole unconditional overlay provable.
    ws.compatibility.backupPlans = [{name: 'standby', trigger: 'True', group_ids: ['default', 'conditional', 'always'], type: 'global', conf: {resting_standby: '芬'}}]
    expect(validateRosterWorkspace(ws).criticalErrors.some(issue => issue.message.includes('缺少决定上下班'))).toBe(true)
  })

  it.each([
    {group_ids: []},
    {group_ids: ['missing']},
    {group_ids: ['default', 'default']},
    {group_ids: 'default'},
    {type: 'unknown'},
    {type: ['global']},
  ])('rejects malformed group membership and type before simulation: %j', selection => {
    const ws = createDefaultWorkspace()
    ws.compatibility.backupPlans = [{name: 'invalid selection', trigger: 'True', ...selection}]
    expect(validateRosterWorkspace(ws).criticalErrors.some(issue => issue.message.includes('副表分组或类型无效'))).toBe(true)
  })

  it('rejects malformed backup group definitions before simulation', () => {
    const ws = createDefaultWorkspace()
    ws.compatibility.unrecognizedFields.backup_groups = [{id: 'same', name: 'A'}, {id: 'same', name: 'B'}]
    expect(validateRosterWorkspace(ws).criticalErrors.some(issue => issue.message.includes('标识不能重复'))).toBe(true)
  })

  it('checks Current product overlays and shared binding anchors before simulation', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.dormitory_4.slots = Array.from({length: 5}, () => ({occupant: {kind: 'free' as const}, groupId: null, replacements: []}))
    ws.mainPlan.facilities.room_1_1.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_123_fang'}, groupId: null, replacements: ['char_240_wyvern']}
    ws.compatibility.backupPlans = [{name: 'invalid product', trigger: 'True', plan: {room_1_1: {product: 'lmd', plans: [{agent: 'Current'}]}}}]
    expect(validateRosterWorkspace(ws).criticalErrors.some(e => e.message.includes('副表 invalid product'))).toBe(true)
    ws.compatibility.backupPlans = [{name: 'shared', trigger: 'True', plan: {room_1_1: {plans: [{agent: '芬', group: 'first', replacement: ['香草'], group_bindings: [{group: 'second', replacement: ['翎羽']}]}]}}}]
    expect(validateRosterWorkspace(ws).criticalErrors.filter(e => e.message.includes('缺少决定上下班')).length).toBe(2)
  })

  it('does not reject cooperating backups using an unreachable single-backup combination', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.dormitory_4.slots = Array.from({length: 5}, () => ({occupant: {kind: 'free' as const}, groupId: null, replacements: []}))
    ws.mainPlan.facilities.room_1_1.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_123_fang'}, groupId: null, replacements: ['char_240_wyvern']}
    ws.mainPlan.facilities.room_1_2.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_237_gravel'}, groupId: null, replacements: ['char_192_falco']}
    ws.compatibility.backupPlans = [
      {name: 'cover', trigger: 'True', plan: {room_1_1: {plans: [{agent: '芬', group: 'paired', replacement: ['砾']}]}}},
      {name: 'member', trigger: 'True', plan: {room_1_2: {plans: [{agent: '砾', group: 'paired', replacement: ['翎羽']}]}}},
    ]
    const result = validateRosterWorkspace(ws)
    expect(result.criticalErrors).toEqual([])
    expect(result.warnings.some(issue => issue.message.includes('单独生效'))).toBe(true)
    ws.compatibility.backupPlans[1] = {name: 'malformed', trigger: 'True', plan: []}
    expect(validateRosterWorkspace(ws).criticalErrors.some(issue => issue.message.includes('格式错误'))).toBe(true)
  })

  it('merges policy additions and removals before checking the effective group anchor', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.dormitory_4.slots = Array.from({length: 5}, () => ({occupant: {kind: 'free' as const}, groupId: null, replacements: []}))
    ws.mainPlan.facilities.room_1_1.slots[0] = {occupant: {kind: 'operator', operatorId: 'char_123_fang'}, groupId: 'group', replacements: ['char_240_wyvern']}
    ws.compatibility.backupPlans = [{name: 'standby', trigger: 'True', conf: {resting_standby: '芬'}}]
    expect(validateRosterWorkspace(ws).criticalErrors.some(e => e.message.includes('副表 standby') && e.message.includes('缺少决定上下班'))).toBe(true)
    ws.compatibility.backupPlans = [{name: 'removed standby', trigger: 'True', conf: {resting_standby: '芬', removed_operators: {resting_standby: '芬'}}}]
    expect(validateRosterWorkspace(ws).criticalErrors).toEqual([])
  })
})


describe('alpha group capacity checks', () => {
  it('rejects ordinary Free slots outside a dormitory', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.room_1_1.slots[0]!.occupant = {kind: 'free'}
    expect(validateRosterWorkspace(ws).criticalErrors.some(issue => issue.message === 'Free 只能安排在宿舍。')).toBe(true)
  })

  it('requires distinct group covers and enough effective beds after primary-to-primary swaps', () => {
    const ws = createDefaultWorkspace()
    ws.mainPlan.facilities.room_1_1.slots = [
      {occupant: {kind: 'operator', operatorId: 'char_123_fang'}, groupId: 'A', replacements: ['char_192_falco']},
      {occupant: {kind: 'operator', operatorId: 'char_240_wyvern'}, groupId: 'A', replacements: ['char_192_falco']},
    ]
    expect(validateRosterWorkspace(ws).criticalErrors.some(issue => issue.message.includes('替班名单不能覆盖'))).toBe(true)
    ws.mainPlan.facilities.room_1_1.slots[0]!.replacements = ['char_240_wyvern']
    ws.mainPlan.facilities.room_1_1.slots[1]!.replacements = ['char_123_fang']
    expect(validateRosterWorkspace(ws).criticalErrors).toEqual([])
    ws.mainPlan.facilities.room_1_1.slots[1]!.replacements = ['char_192_falco']
    expect(validateRosterWorkspace(ws).criticalErrors.some(issue => issue.message.includes('有效宿舍床位不足'))).toBe(true)
    ws.mainPlan.facilities.dormitory_1.slots[2]!.occupant = {kind: 'free'}
    expect(validateRosterWorkspace(ws).criticalErrors).toEqual([])
  })
})
