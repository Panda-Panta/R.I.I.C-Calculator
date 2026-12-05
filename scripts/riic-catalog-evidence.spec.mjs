import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { validateUnpackerSource } from '../.codex/skills/arknights-riic-mechanics/scripts/validate.mjs'
import { selectPrtsOperators, verifyPrtsOperator, mergeLogisticsEvidence, assertRecycleRulesCurrent,
  dreamSkillSynergy, summarizeUnpackerReceipt, unpackerEvidenceForSnapshot } from './riic-catalog-evidence.mjs'

const operator = {
  sourceId: 'char_fixture', name: '示例', slots: [[
    { buffId: 'example[000]', buffName: '初级', roomType: 'RECYCLE', description: '进驻回收站时，材料转化效率+20%', unlock: { phase: 'PHASE_0', level: 1 } },
    { buffId: 'example[010]', buffName: '高级', roomType: 'RECYCLE', description: '进驻回收站时，材料转化效率+30%', unlock: { phase: 'PHASE_2', level: 1 } },
  ]],
}
const table = '<table><tr><th>条件</th><th>图标</th><th>技能1</th><th>房间</th><th>描述</th></tr>' +
  '<tr><td>精英0</td><td></td><td>初级</td><td>回收站</td><td>进驻回收站时，材料转化效率+20%</td></tr>' +
  '<tr><td>精英2</td><td></td><td>高级</td><td>回收站</td><td>进驻回收站时，材料转化效率+30%</td></tr></table>'
const response = (html = table, extra = {}) => Buffer.from(JSON.stringify({ parse: { title: operator.name, revid: 123, text: { '*': html }, ...extra } }))

describe('offline RIIC evidence regeneration', () => {
  it('links the Dream producer and beneficiary independently of the Perception conversion slot', () => {
    const terms = {
      'cc.bd_a1_a2': { termName: '梦境', description: '可影响<$cc.bd_a1>感知信息相关变量\n可影响<$cc.bd_morpheus_1>去吧！卡尔顿们相关技能\n由以下干员的基建技能提供\n爱丽丝' },
      'cc.bd_a1': { termName: '感知信息', description: '由以下干员的基建技能提供\n爱丽丝、迷迭香、夕' },
      'cc.bd_morpheus_1': { termName: '去吧！卡尔顿们', description: '拥有该基建技能的干员\n莫菲丝' },
    }
    const description = '<$cc.bd_a1_a2>梦境'
    const grants = dreamSkillSynergy('爱丽丝', { buffId: 'dorm_rec_bd_n1_n2[000]', description }, terms)
    const uses = dreamSkillSynergy('莫菲丝', { buffName: '去吧！卡尔顿们', description }, terms)
    expect(grants.operators).toEqual(['莫菲丝'])
    expect(uses.operators).toEqual(['爱丽丝'])
    expect(uses.resources).toEqual([{ name: '梦境', providers: ['爱丽丝'], beneficiaries: ['莫菲丝'] }])
    expect(grants.resources).toEqual(uses.resources)
    expect(dreamSkillSynergy('爱丽丝', { buffId: 'dorm_rec_bd_n1[000]', description }, terms)).toBeUndefined()
    expect(dreamSkillSynergy('莫菲丝', { buffId: 'trade_ord_spd&limit&bd[001]', description: '效率+20%' }, terms)).toBeUndefined()
  })

  it('pins the portable Unpacker summary to the exact mirror and excludes local filesystem metadata', () => {
    const hash = '1'.repeat(64)
    const expected = { commit: 'abc', sourceVersion: 'VersionControl:80.0.0', counts: { operators: 441 }, sources: { 'building_data.json': { sha256: hash } } }
    const receipt = { provider: 'ArknightsUnpacker', mirror: { commit: 'abc', sourceVersion: expected.sourceVersion, sources: expected.sources },
      localGame: { dataVersion: '80.0.0', sourceVersion: expected.sourceVersion, activeIndex: { filename: 'private-index', sha256: hash } },
      tables: { building_data: { source: { sha256: hash, filename: 'private-bundle' }, normalized: { sha256: hash } } },
      tool: { version: '1', sourceFiles: ['private-source-list'] }, verification: { operators: 441 } }
    const bytes = Buffer.from(JSON.stringify(receipt))
    const summary = summarizeUnpackerReceipt(bytes, expected)
    expect(summary.status).toBe('verified')
    expect(summary.tables.building_data.mirrorSha256).toBe(hash)
    expect(JSON.stringify(summary)).not.toContain('private-')
    expect(() => summarizeUnpackerReceipt(bytes, { ...expected, commit: 'another' })).toThrow(/commit/)
    expect(() => summarizeUnpackerReceipt(bytes, { ...expected, counts: { operators: 440 } })).toThrow(/count/)
    expect(() => summarizeUnpackerReceipt(bytes, { ...expected, sources: { 'building_data.json': { sha256: '2'.repeat(64) } } })).toThrow(/hash/)
    expect(unpackerEvidenceForSnapshot(expected, null, bytes)).toEqual(summary)
    expect(unpackerEvidenceForSnapshot(expected, summary, null)).toBe(summary)
    for (const changed of [{ ...expected, commit: 'another' }, { ...expected, sourceVersion: 'v81' },
      { ...expected, counts: { operators: 442 } }, { ...expected, sources: { 'building_data.json': { sha256: '2'.repeat(64) } } }]) {
      const evidence = unpackerEvidenceForSnapshot(changed, summary, null)
      expect(evidence.status).toBe('unverified')
      expect(evidence).not.toHaveProperty('tables')
      expect(evidence).not.toHaveProperty('checkedAt')
    }
  })

  it('rejects mixed versions, table hashes and counts before rebuilding a skill package manifest', () => {
    const names = ['building_data', 'character_table', 'gamedata_const', 'item_table', 'data_version']
    const hash = 'a'.repeat(64), sourceVersion = 'VersionControl:80.0.0'
    const source = { commit: 'abc', sourceVersion, sources: Object.fromEntries(names.map(name =>
      [name + (name === 'data_version' ? '.txt' : '.json'), { sha256: hash }])) }
    const counts = { operators: 441, terms: 83 }
    const pc = { schemaVersion: 1, provider: 'ArknightsUnpacker', status: 'verified', receiptSha256: hash,
      mirror: { commit: source.commit }, localGame: { sourceVersion, dataVersion: '80.0.0' }, verification: counts,
      tables: Object.fromEntries(names.map(name => [name, { mirrorSha256: hash }])) }
    expect(() => validateUnpackerSource(pc, source, counts)).not.toThrow()
    expect(() => validateUnpackerSource(pc, { ...source, commit: 'def' }, counts)).toThrow(/commit/)
    expect(() => validateUnpackerSource({ ...pc, localGame: { ...pc.localGame, dataVersion: '79.0.0' } }, source, counts)).toThrow(/version/)
    expect(() => validateUnpackerSource(pc, { ...source, sourceVersion: 'VersionControl:81.0.0' }, counts)).toThrow(/version/)
    for (const name of names) {
      expect(() => validateUnpackerSource({ ...pc, tables: { ...pc.tables, [name]: { mirrorSha256: '0'.repeat(64) } } }, source, counts)).toThrow(/hash/)
    }
    expect(() => validateUnpackerSource(pc, source, { ...counts, terms: 84 })).toThrow(/count/)
    const unchecked = { schemaVersion: 1, provider: pc.provider, status: 'unverified', sourceVersion, mirror: pc.mirror }
    expect(() => validateUnpackerSource(unchecked, source, counts)).not.toThrow()
    expect(() => validateUnpackerSource({ ...unchecked, checkedAt: 'yesterday' }, source, counts)).toThrow(/earlier/)
  })

  it('rechecks previously covered operators even when there are no additions', () => {
    expect(selectPrtsOperators([operator], [], { prts: [{ characterId: operator.sourceId, name: operator.name }] })).toEqual([operator])
  })

  it('deduplicates prior coverage and additions by current character identity', () => {
    expect(selectPrtsOperators([operator], [operator], { prts: [{ characterId: operator.sourceId, name: '旧名' }] })).toEqual([operator])
    expect(selectPrtsOperators([operator], [], { prts: [{ name: operator.name }] })).toEqual([operator])
  })

  it('does not silently drop a tracked identity that is absent from current data', () => {
    expect(() => selectPrtsOperators([], [], { prts: [{ characterId: operator.sourceId, name: operator.name }] })).toThrow(/Missing previously checked/)
  })

  it('retains extension metadata while replacing core evidence with newly checked values', () => {
    const previous = { generatedAt: 'old', gameData: { commit: 'old' }, prts: [{ matched: 'old' }],
      prtsRecycle: { revision: 99 }, mowerRecycle: { commit: 'mower' }, recycleRules: { capacityByLevel: [5, 10, 10] },
      futureExtension: { origin: 'fixed' } }
    const fresh = { generatedAt: 'new', gameData: { commit: 'new' }, prts: [{ matched: true }] }
    const result = mergeLogisticsEvidence(previous, fresh)
    expect(result.prts).toEqual(fresh.prts)
    expect(result.gameData).toEqual(fresh.gameData)
    for (const key of ['prtsRecycle', 'mowerRecycle', 'recycleRules', 'futureExtension']) expect(result[key]).toEqual(previous[key])
    expect(previous.prts).toEqual([{ matched: 'old' }])
    expect(() => mergeLogisticsEvidence(previous, { gameData: {} })).toThrow(/fresh PRTS checks/)
  })

  it('binds evidence to actual input bytes and the current GameData comparison', () => {
    const bytes = response()
    const result = verifyPrtsOperator(operator, bytes, 'current-commit')
    expect(result.revision).toBe(123)
    expect(result.responseSha256).toBe(createHash('sha256').update(bytes).digest('hex'))
    expect(result.checkedGameDataCommit).toBe('current-commit')
    expect(result.checks.map(check => check.buffId)).toEqual(['example[000]', 'example[010]'])
    expect(result.checks.every(check => check.matched)).toBe(true)
  })

  it('fails when a previously covered page disagrees with current skill text', () => {
    expect(() => verifyPrtsOperator(operator, response(table.replace('效率+30%', '效率+25%')), 'new')).toThrow(/PRTS text/)
  })

  it('decodes GameData display tokens before comparing the wiki text', () => {
    const formatted = { ...operator, slots: [operator.slots[0].map(skill => ({ ...skill,
      description: skill.description.replace(/\+(\d+)%/, '<@cc.vup>+$1%</>'),
    }))] }
    expect(verifyPrtsOperator(formatted, response(), 'new').checks).toHaveLength(2)
  })

  it('compares visible tooltip labels while preserving original evidence bytes', () => {
    const tooltip = '<span class="mc-tooltips"><span>材料转化效率</span><span style="display: none" data-size="350">术语说明与成员名单</span></span>'
    const bytes = response(table.replaceAll('材料转化效率', tooltip))
    const result = verifyPrtsOperator(operator, bytes, 'current')
    expect(result.checks).toHaveLength(2)
    expect(result.responseSha256).toBe(createHash('sha256').update(bytes).digest('hex'))
    expect(() => verifyPrtsOperator(operator, response(table.replaceAll('材料转化效率', tooltip).replace('效率</span><span style="display: none"', '速率</span><span style="display: none"')), 'current')).toThrow(/PRTS text/)
  })

  it('matches each skill stage in its own row rather than another skill phase anywhere on the page', () => {
    const changed = { ...operator, slots: [[{ ...operator.slots[0][0], unlock: { phase: 'PHASE_2', level: 1 } }]] }
    expect(() => verifyPrtsOperator(changed, response(), 'new')).toThrow(/PRTS unlock/)
  })

  it('does not accept a matching stage from the wrong independent slot', () => {
    const changed = { ...operator, slots: [[], operator.slots[0]] }
    expect(() => verifyPrtsOperator(changed, response(), 'new')).toThrow(/PRTS skill row/)
  })

  it('checks stated unlock levels and shared table cells', () => {
    const leveled = { ...operator, slots: [[{ ...operator.slots[0][0], unlock: { phase: 'PHASE_0', level: 30 } }]] }
    expect(() => verifyPrtsOperator(leveled, response(), 'new')).toThrow(/PRTS unlock/)
    expect(verifyPrtsOperator(leveled, response(table.replace('精英0', '精英0 等级30')), 'new').checks).toHaveLength(1)
    const shared = table.replace('<td>精英0</td>', '<td rowspan="2">精英0</td>').replace('<td>精英2</td>', '')
    const bothInitial = { ...operator, slots: [operator.slots[0].map(skill => ({ ...skill, unlock: { phase: 'PHASE_0', level: 1 } }))] }
    expect(verifyPrtsOperator(bothInitial, response(shared), 'new').checks).toHaveLength(2)
  })

  it('requires a real revision and the requested operator page', () => {
    expect(() => verifyPrtsOperator(operator, response(table, { revid: 0 }), 'new')).toThrow(/PRTS revision/)
    expect(() => verifyPrtsOperator(operator, response(table, { title: '其他页面' }), 'new')).toThrow(/PRTS title/)
  })

  it('rejects retained recycle numbers that drift from the newly supplied GameData', () => {
    const building = { recycleRoomConsts: { recycleBaseCapacity: 5, recycleTimeRequirement: 172800,
      recycleBoostSpeed: .5, recycleSpeedUpUnlockLevel: 3, recycleBoostLimit: 345600 },
    recycleData: { basicSpeedBuff: .01, phases: [{ recycleCapacity: 0, recycleSpeed: 1 }] },
    rooms: { RECYCLE: { phases: [{ maxStationedNum: 1, electricity: 0 }] } } }
    const manifest = { recycleRules: { secondsPerMaterialAt100Percent: 172800, capacityByLevel: [5],
      operatorsByLevel: [1], electricityByLevel: [0], basePercentByLevel: [100], staffedBonusPercent: 1,
      boostPercent: 50, boostUnlockLevel: 3, boostLimitSeconds: 345600, implementationBoundary: 'Preserved scope' } }
    expect(() => assertRecycleRulesCurrent(manifest, building)).not.toThrow()
    building.recycleData.phases[0].recycleSpeed = 1.1
    expect(() => assertRecycleRulesCurrent(manifest, building)).toThrow(/recycleRules.basePercentByLevel/)
  })
})
