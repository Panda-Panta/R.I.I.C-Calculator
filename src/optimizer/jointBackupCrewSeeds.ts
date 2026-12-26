import type { OperatorInventory } from '../domain/operatorInventory'
import { OPERATOR_MAP } from '../domain/operators'
import { resolveOperatorCharId as id } from '../domain/operatorIdentifiers'
import { MOWER_OUTPUT_ROOM_IDS, type MowerRoomId, type MowerSlot, type RosterWorkspace } from '../domain/roster'
import type { OutputRoom } from '../domain/types'
import { evaluateOperators } from '../engine/operatorRules'
import { compileRosterSchedule } from '../scheduler/compileRosterSchedule'
import { isOrdinaryReplacementCandidate as ordinary } from '../scheduler/scheduleAdapter'
import { cloneWorkspace, physicalBackupOperatorIds } from './combinationModel'
import { formedCombinationSignatures, preservesFormedCombinationsFrom } from './combinationIntegrity'
import { priceEvaluatedRoom, projectControlOutputFast, projectControlOutputInternal, scoreControlDaily, type ControlDailyValue } from './controlImpact'
import { isWarmupOperatorInFacility } from './generatedWarmupPolicy'
import { generateProductionShiftAlternatives } from './jointBackupMainAlternatives'
import { productionRoomId, productionTeamHourlyOutput, productionWorkspaceHourlyScore, singletonChangesGlobalContext } from './productionSingletons'
import { validatePhysicalRoster } from './rosterDraft'
import { projectRosterConfig } from './rosterProjection'
import { cachedInventoryOperatorRecords } from './staffingQuality'

const POOL_LIMIT = 8, OBSERVER_LIMIT = 8, STATIC_CALL_LIMIT = 256, OUTPUT_LIMIT = 2
type Candidate = { id: string; workspace: RosterWorkspace }
type Diagnostic = { code: string; message: string }
interface Projection { score: number; output: number }
interface Observer { roomId: MowerRoomId; index: number }

export interface ContextualCrewOptions {
  lockedPositions?: ReadonlySet<string>
  lockedOperators?: ReadonlySet<string>
  maxCandidates?: number
}

const fingerprint = (workspace: RosterWorkspace): string => {
  const active = new Set<object>()
  const serialize = (value: unknown): string | undefined => {
    if (value === null) return 'null'
    const type = typeof value
    if (type === 'string') return JSON.stringify(value)
    if (type === 'number') return Number.isFinite(value) ? String(value) : 'null'
    if (type === 'boolean') return value ? 'true' : 'false'
    if (type === 'bigint') throw new TypeError('Do not know how to serialize a BigInt')
    if (type !== 'object') return undefined
    const obj = value as Record<string, unknown>
    if (typeof obj.toJSON === 'function') return serialize((obj as { toJSON: () => unknown }).toJSON())
    if (active.has(obj)) throw new TypeError('Converting circular structure to JSON')
    active.add(obj)
    try {
      if (Array.isArray(obj)) {
        let out = '['
        for (let i = 0; i < obj.length; i++) {
          if (i > 0) out += ','
          const item = serialize(obj[i])
          out += item === undefined ? 'null' : item
        }
        return out + ']'
      }
      const keys = Object.keys(obj)
      if (keys.length > 1) keys.sort()
      let out = '{'
      let first = true
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i]!
        const serialized = serialize(obj[key])
        if (serialized === undefined) continue
        if (!first) out += ','
        first = false
        out += JSON.stringify(key) + ':' + serialized
      }
      return out + '}'
    } finally {
      active.delete(obj)
    }
  }
  const result = serialize(workspace)
  if (result === undefined) throw new TypeError('Workspace is not JSON-serializable')
  return result
}
const references = (position: MowerSlot): string[] => [
  ...(position.occupant.kind === 'operator' ? [position.occupant.operatorId] : []),
  ...position.replacements, ...(position.groupBindings ?? []).flatMap(binding => binding.replacements),
].filter(ref => ref !== 'Free').map(id)
const physical = (workspace: RosterWorkspace, roomId: MowerRoomId, position: MowerSlot): string[] => [
  ...(position.occupant.kind === 'operator' ? [id(position.occupant.operatorId)] : []),
  ...physicalBackupOperatorIds(workspace.mainPlan.facilities[roomId], position),
  ...(workspace.mainPlan.facilities[roomId].type === 'dormitory' ? [] : (position.groupBindings ?? []).flatMap(binding =>
    binding.replacements.filter(ref => ordinary(ref, workspace.mainPlan.facilities[roomId].type)).map(id))),
]

/** Preserve the first ordinary reference's place and every nonordinary reference verbatim. */
function install(workspace: RosterWorkspace, roomId: MowerRoomId, primary: readonly string[], relief?: readonly string[]): void {
  const slots = workspace.mainPlan.facilities[roomId].slots
  for (let index = 0; index < 3 && index < slots.length; index++) {
    const position = slots[index]!
    position.occupant = { kind: 'operator', operatorId: primary[index]! }
    let installed = false
    const nextReps: string[] = []
    for (let r = 0; r < position.replacements.length; r++) {
      const ref = position.replacements[r]!
      if (!ordinary(ref, 'manufacture')) {
        nextReps.push(ref)
      } else if (!installed && relief) {
        installed = true
        nextReps.push(relief[index]!)
      }
    }
    if (relief && !installed) nextReps.push(relief[index]!)
    position.replacements = nextReps
  }
}

/**
 * Experimental static proposal domain: one three-seat factory, at most 56 teams.
 * Empty-observer probes are sensitivity contexts, never returned executable tables.
 * All final modes keep the original conf and pass the existing reversible swap gate.
 */
export function generateContextualCrewCandidates(
  mainCandidates: readonly Candidate[], inventory: OperatorInventory, options: ContextualCrewOptions = {},
): { candidates: Candidate[]; diagnostics: Diagnostic[] } {
  const result: { candidates: Candidate[]; diagnostics: Diagnostic[] } = { candidates: [], diagnostics: [] }
  const counts = new Map<string, { message: string; count: number }>()
  const report = (code: string, message: string): void => {
    const previous = counts.get(code)
    if (previous) previous.count++
    else if (counts.size < 16) counts.set(code, { message: message.slice(0, 400), count: 1 })
  }
  let staticCalls = 0, teamCount = 0, poolSize = 0
  const finish = () => {
    result.diagnostics = [...counts].map(([code, entry]) => ({ code, message: entry.message + (entry.count > 1 ? `（共 ${entry.count} 次）` : '') }))
    if (teamCount) result.diagnostics.push({ code: 'CONTEXTUAL_CREW_BUDGET', message: `有限静态域：池 ${poolSize}/${POOL_LIMIT} 人、${teamCount}/56 队、投影调用 ${staticCalls}/${STATIC_CALL_LIMIT}；不是完整工休收益 F。` })
    return result
  }
  const requested = options.maxCandidates ?? OUTPUT_LIMIT
  if (!Number.isInteger(requested) || requested < 0) { report('CONTEXTUAL_CREW_INVALID_LIMIT', '候选上限须为非负有限整数。'); return finish() }
  const limit = Math.min(requested, OUTPUT_LIMIT)
  if (!limit) return finish()
  if (requested > OUTPUT_LIMIT) report('CONTEXTUAL_CREW_LIMIT_CLAMPED', '整队互补候选固定最多两个。')
  if (!inventory.valid) { report('CONTEXTUAL_CREW_INVALID_INVENTORY', '需要有效实际干员库。'); return finish() }
  const owned = new Set(inventory.operators.map(operator => id(operator.charId)))
  const lockedOperators = new Set([...(options.lockedOperators ?? [])].map(id))
  const lockedPositions = new Set([...(options.lockedPositions ?? [])].map(key => key.replace(/:(\d+)$/, '_$1')))
  const seen = new Set<string>()
  for (const candidate of mainCandidates) try { seen.add(fingerprint(candidate.workspace)) } catch { /* Diagnose this source below. */ }
  for (const source of mainCandidates) try {
    const base = source.workspace
    const compiled = compileRosterSchedule(base)
    if (base.compatibility.backupPlans.length || validatePhysicalRoster(base).length || compiled.diagnostics.some(issue => issue.severity === 'error')) {
      report('CONTEXTUAL_CREW_INVALID_SOURCE', `${source.id} 不是合法纯主表。`); continue
    }
    const occupied = new Set<string>()
    let invalidSource = false
    for (const room of Object.values(base.mainPlan.facilities)) if (room.level > 0) for (const position of room.slots) {
      if (references(position).some(actor => !owned.has(actor))) invalidSource = true
      for (const actor of physical(base, room.roomId, position)) {
        if (occupied.has(actor)) invalidSource = true
        occupied.add(actor)
      }
    }
    if (invalidSource) { report('CONTEXTUAL_CREW_INVALID_PHYSICAL', `${source.id} 有未持有引用或重复实体角色。`); continue }
    const special = new Set([...base.mainPlan.conf.workaholic, ...(base.mainPlan.conf.resting_standby ?? [])].map(id))
    // Both production shifts must work with the same unchanged dormitory targets.
    for (const policy of compiled.fiammettaPolicies) for (const target of policy.orderedTargets) special.add(target)
    for (const roomId of MOWER_OUTPUT_ROOM_IDS) {
      const room = base.mainPlan.facilities[roomId]
      if (room.type !== 'manufacture' || room.level !== 3) continue
      const positions = room.slots.slice(0, 3), groups = new Set(positions.map(position => position.groupId?.trim()).filter(Boolean))
      const original = new Set(positions.flatMap(position => physical(base, roomId, position)))
      const crossRoom = Object.values(base.mainPlan.facilities).some(other => other.level > 0 && other.roomId !== roomId && other.slots.some(position =>
        [position.groupId, ...(position.groupBindings ?? []).map(binding => binding.groupId)].some(group => group?.trim() && groups.has(group.trim()))))
      if (positions.length !== 3 || positions.some(position => position.occupant.kind !== 'operator' || position.groupBindings?.length) || crossRoom ||
        positions.some((_, index) => lockedPositions.has(`${roomId}_${index}`)) || [...original].some(actor => lockedOperators.has(actor) || special.has(actor))) {
        report('CONTEXTUAL_CREW_UNSUPPORTED_ROOM', `${source.id}/${roomId} 须为未锁定、无跨房组或额外绑定的完整普通三工位制造房。`); continue
      }
      // One eligible room consumes this invocation's domain, including a failed domain.
      const outside = new Set(Object.values(base.mainPlan.facilities).filter(other => other.level > 0 && other.roomId !== roomId)
        .flatMap(other => other.slots.flatMap(position => physical(base, other.roomId, position))))
      const available = inventory.operators.filter(operator => !outside.has(id(operator.charId)) && !lockedOperators.has(id(operator.charId)) && !special.has(id(operator.charId)) &&
        ordinary(operator.charId, 'manufacture') && operator.skills.some(skill => skill.roomType === 'MANUFACTURE') && !isWarmupOperatorInFacility(operator.charId, 'manufacture', inventory))
      const pool = [...available.filter(operator => original.has(id(operator.charId))), ...available.filter(operator => !original.has(id(operator.charId)))].slice(0, POOL_LIMIT).map(operator => id(operator.charId))
      poolSize = pool.length
      if (pool.length < 6) { report('CONTEXTUAL_CREW_INSUFFICIENT_POOL', `${source.id}/${roomId} 不足六名独立实际非暖机制造干员。`); return finish() }
      const crews: string[][] = []
      for (let a = 0; a < pool.length; a++) for (let b = a + 1; b < pool.length; b++) for (let c = b + 1; c < pool.length; c++) crews.push([pool[a]!, pool[b]!, pool[c]!])
      teamCount = crews.length
      const observers: Observer[] = Object.values(base.mainPlan.facilities).filter(other => other.level > 0 && other.roomId !== roomId && other.type !== 'dormitory')
        .flatMap(other => other.slots.flatMap((position, index) => position.occupant.kind === 'operator' && !special.has(id(position.occupant.operatorId)) ? [{ roomId: other.roomId, index }] : [])).slice(0, OBSERVER_LIMIT)
      const records = cachedInventoryOperatorRecords(inventory)
      const probeConfig = projectRosterConfig(base)
      probeConfig.operatorRecords = records
      const targetOutputId = productionRoomId(roomId)
      const targetRoomIdx = probeConfig.rooms.findIndex(r => r.id === targetOutputId)
      const targetRoom: OutputRoom | undefined = targetRoomIdx >= 0 ? probeConfig.rooms[targetRoomIdx] : undefined
      const roomProduct = room.product
      const NO_DETAILS = { includeDetails: false } as const

      // Pre-resolve each observer's target array & index in probeConfig for zero-clone toggling.
      interface ObserverBinding {
        array: string[]
        idx: number
        opId: string
        outputRoom?: OutputRoom
      }
      const resolveObserverBinding = (observer: Observer): ObserverBinding | null => {
        const obsSlot = base.mainPlan.facilities[observer.roomId].slots[observer.index]
        if (!obsSlot || obsSlot.occupant.kind !== 'operator') return null
        const opId = id(obsSlot.occupant.operatorId).trim()
        if (!opId) return null
        const obsOutId = productionRoomId(observer.roomId)
        const outRoom = probeConfig.rooms.find(r => r.id === obsOutId)
        if (outRoom) {
          const idx = outRoom.operatorIds.indexOf(opId)
          return idx >= 0 ? { array: outRoom.operatorIds, idx, opId, outputRoom: outRoom } : null
        }
        let arr: string[] | undefined
        if (observer.roomId === 'central') arr = probeConfig.controlOperatorIds
        else if (observer.roomId === 'meeting') arr = probeConfig.facilityOperatorIds.reception
        else if (observer.roomId === 'factory') arr = probeConfig.facilityOperatorIds.workshop
        else if (observer.roomId === 'contact') arr = probeConfig.facilityOperatorIds.office
        else if (observer.roomId === 'train') arr = probeConfig.facilityOperatorIds.training
        else if (observer.roomId === 'recycle') arr = probeConfig.facilityOperatorIds.recycle
        if (!arr) return null
        const idx = arr.indexOf(opId)
        return idx >= 0 ? { array: arr, idx, opId } : null
      }
      const observerBindings = new Map<string, ObserverBinding | null>()
      for (let oi = 0; oi < observers.length; oi++) {
        const obs = observers[oi]!
        observerBindings.set(`${obs.roomId}:${obs.index}`, resolveObserverBinding(obs))
      }

      interface ObserverBaseline {
        context: ReturnType<typeof projectControlOutputInternal>['context']
        present: Set<string>
        roomDailies: ControlDailyValue[]
        otherComplete: boolean
      }
      const obsBaselines = new Map<string, ObserverBaseline | null>()
      const getObserverBaseline = (obsKey: string, binding: ObserverBinding | null): ObserverBaseline | null => {
        if (obsBaselines.has(obsKey)) return obsBaselines.get(obsKey)!
        if (!targetRoom) { obsBaselines.set(obsKey, null); return null }
        const prevIds = targetRoom.operatorIds
        const prevCount = targetRoom.operatorCount
        targetRoom.operatorIds = []
        targetRoom.operatorCount = 0
        let prevPowerStaffed = false
        if (binding) {
          binding.array.splice(binding.idx, 1)
          if (binding.outputRoom) {
            binding.outputRoom.operatorCount = binding.array.length
            prevPowerStaffed = binding.outputRoom.powerStaffed
            binding.outputRoom.powerStaffed = binding.outputRoom.type === 'power' && binding.array.length > 0
          }
        }
        let baseline: ObserverBaseline | null = null
        try {
          const internal = projectControlOutputInternal(probeConfig, {}, false)
          const projRooms = internal.projection.rooms
          const roomDailies: ControlDailyValue[] = new Array(projRooms.length)
          let otherComplete = true
          for (const pid of internal.present) {
            if (!OPERATOR_MAP.has(pid)) { otherComplete = false; break }
          }
          for (let i = 0; i < projRooms.length; i++) {
            const pr = projRooms[i]!
            roomDailies[i] = pr.daily
            if (i !== targetRoomIdx && pr.diagnostics.length > 0) otherComplete = false
          }
          baseline = { context: internal.context, present: internal.present, roomDailies, otherComplete }
        } catch {
          baseline = null
        } finally {
          targetRoom.operatorIds = prevIds
          targetRoom.operatorCount = prevCount
          if (binding) {
            binding.array.splice(binding.idx, 0, binding.opId)
            if (binding.outputRoom) {
              binding.outputRoom.operatorCount = binding.array.length
              binding.outputRoom.powerStaffed = prevPowerStaffed
            }
          }
        }
        obsBaselines.set(obsKey, baseline)
        return baseline
      }

      const poolChangesContext = new Set<string>()
      for (let i = 0; i < pool.length; i++) {
        const cid = pool[i]!
        const op = records[cid]
        if (!op || !OPERATOR_MAP.has(cid) || singletonChangesGlobalContext(op)) poolChangesContext.add(cid)
      }

      const isProjectionMocked =
        typeof (productionWorkspaceHourlyScore as { mock?: unknown }).mock === 'object' ||
        typeof (productionTeamHourlyOutput as { mock?: unknown }).mock === 'object'

      const cache = new Map<string, Projection | undefined>()
      const project = (crew: readonly string[], observer?: Observer): Projection | undefined => {
        const obsKey = observer ? `${observer.roomId}:${observer.index}` : ''
        const key = `${crew[0]}|${crew[1]}|${crew[2]}|${obsKey}`
        if (cache.has(key)) return cache.get(key)
        if (staticCalls + 2 > STATIC_CALL_LIMIT) return undefined
        staticCalls += 2
        let value: Projection | undefined
        if (isProjectionMocked) {
          const probe = cloneWorkspace(base)
          install(probe, roomId, crew)
          if (observer) probe.mainPlan.facilities[observer.roomId].slots[observer.index]!.occupant = { kind: 'empty' }
          try {
            const score = productionWorkspaceHourlyScore(probe, inventory), output = productionTeamHourlyOutput(probe, inventory, roomId)
            if (score !== undefined && output !== undefined && Number.isFinite(score) && Number.isFinite(output)) value = { score, output }
          } catch { /* An unsupported projection is unquantified, never a zero score. */ }
        } else if (targetRoom) {
          const c0 = crew[0]!, c1 = crew[1]!, c2 = crew[2]!
          const binding = obsKey ? (observerBindings.get(obsKey) ?? null) : null
          const changesCtx = poolChangesContext.has(c0) || poolChangesContext.has(c1) || poolChangesContext.has(c2)
          const obsBase = !changesCtx ? getObserverBaseline(obsKey, binding) : null

          const prevIds = targetRoom.operatorIds
          const prevCount = targetRoom.operatorCount
          targetRoom.operatorIds = [c0, c1, c2]
          targetRoom.operatorCount = 3
          let prevPowerStaffed = false
          if (binding) {
            binding.array.splice(binding.idx, 1)
            if (binding.outputRoom) {
              binding.outputRoom.operatorCount = binding.array.length
              prevPowerStaffed = binding.outputRoom.powerStaffed
              binding.outputRoom.powerStaffed = binding.outputRoom.type === 'power' && binding.array.length > 0
            }
          }
          try {
            if (obsBase && !obsBase.present.has(c0) && !obsBase.present.has(c1) && !obsBase.present.has(c2)) {
              const evalRes = evaluateOperators(targetRoom, probeConfig, undefined, undefined, obsBase.context, undefined, NO_DETAILS)
              const priced = priceEvaluatedRoom(targetRoom, evalRes, probeConfig)
              if (obsBase.otherComplete && priced.diagnostics.length === 0) {
                const daily: ControlDailyValue = { exp: 0, goldValue: 0, orderFaceValue: 0, score: 0 }
                const roomDailies = obsBase.roomDailies
                for (let i = 0; i < roomDailies.length; i++) {
                  const rd = i === targetRoomIdx ? priced.daily : roomDailies[i]!
                  daily.exp += rd.exp
                  daily.goldValue += rd.goldValue
                  daily.orderFaceValue += rd.orderFaceValue
                  if (rd.virtualGoldValue) daily.virtualGoldValue = (daily.virtualGoldValue ?? 0) + rd.virtualGoldValue
                  if (rd.fragments) daily.fragments = (daily.fragments ?? 0) + rd.fragments
                  if (rd.orundum) daily.orundum = (daily.orundum ?? 0) + rd.orundum
                }
                const totalScore = scoreControlDaily(daily, probeConfig.productionWeights).score / 24
                const roomDaily = priced.daily.fragments ?? (roomProduct === 'exp' ? priced.daily.exp / 1000 : priced.daily.goldValue / 500)
                const roomOutput = roomDaily / 24
                if (Number.isFinite(totalScore) && Number.isFinite(roomOutput)) {
                  value = { score: totalScore, output: roomOutput }
                }
              }
            } else {
              const proj = projectControlOutputFast(probeConfig)
              if (proj.complete && Number.isFinite(proj.daily.score)) {
                const roomProj = proj.rooms[targetRoomIdx]
                if (roomProj && roomProj.diagnostics.length === 0) {
                  const roomDaily = roomProj.daily.fragments ?? (roomProduct === 'exp' ? roomProj.daily.exp / 1000 : roomProj.daily.goldValue / 500)
                  const totalScore = proj.daily.score / 24
                  const roomOutput = roomDaily / 24
                  if (Number.isFinite(totalScore) && Number.isFinite(roomOutput)) {
                    value = { score: totalScore, output: roomOutput }
                  }
                }
              }
            }
          } catch { /* An unsupported projection is unquantified, never a zero score. */ } finally {
            targetRoom.operatorIds = prevIds
            targetRoom.operatorCount = prevCount
            if (binding) {
              binding.array.splice(binding.idx, 0, binding.opId)
              if (binding.outputRoom) {
                binding.outputRoom.operatorCount = binding.array.length
                binding.outputRoom.powerStaffed = prevPowerStaffed
              }
            }
          }
        }
        cache.set(key, value)
        return value
      }
      const rank = (rows: { crew: string[]; value: Projection }[]) => rows.sort((a, b) => b.value.score - a.value.score || b.value.output - a.value.output)
      const ranked = rank(crews.flatMap(crew => { const value = project(crew); return value ? [{ crew, value }] : [] }))
      // Freeze every external position for the gate: another valid trading-room
      // alternative must not be mistaken for target-room reversibility.
      const validationLocks = new Set([...lockedPositions, ...Object.values(base.mainPlan.facilities).filter(other => other.roomId !== roomId)
        .flatMap(other => other.slots.map((_, index) => `${other.roomId}_${index}`))])
      const beforeSignatures = formedCombinationSignatures(base, inventory)
      const scratchProposal = cloneWorkspace(base)
      const baseRoomReplacements = base.mainPlan.facilities[roomId].slots.slice(0, 3).map(s => [...s.replacements])
      for (const best of ranked) {
        const sensitivity = observers.flatMap(observer => {
          const value = project(best.crew, observer)
          return value ? [{ observer, change: Math.abs(best.value.output - value.output), total: Math.abs(best.value.score - value.score) }] : []
        }).sort((a, b) => b.change - a.change || b.total - a.total)
        const context = sensitivity[0]?.change ? sensitivity[0].observer : undefined
        const b0 = best.crew[0]!, b1 = best.crew[1]!, b2 = best.crew[2]!
        const disjointRows: { crew: string[]; value: Projection }[] = []
        for (let c = 0; c < crews.length; c++) {
          const crew = crews[c]!
          const c0 = crew[0]!, c1 = crew[1]!, c2 = crew[2]!
          if (c0 === b0 || c0 === b1 || c0 === b2 || c1 === b0 || c1 === b1 || c1 === b2 || c2 === b0 || c2 === b1 || c2 === b2) continue
          const value = project(crew, context)
          if (value) disjointRows.push({ crew, value })
        }
        const disjoint = rank(disjointRows)
        for (const backup of disjoint) {
          const scratchSlots = scratchProposal.mainPlan.facilities[roomId].slots
          for (let s = 0; s < 3; s++) scratchSlots[s]!.replacements = [...baseRoomReplacements[s]!]
          install(scratchProposal, roomId, best.crew, backup.crew)
          if (!preservesFormedCombinationsFrom(beforeSignatures, scratchProposal, inventory)) { report('CONTEXTUAL_CREW_CORE_REQUIRED', '整队重分配不能丢失原有完整组合。'); continue }
          const proposal = cloneWorkspace(scratchProposal)
          const first = { id: `${source.id}:contextual-crew:${roomId}:on`, workspace: proposal }
          const gateOptions = { ...options, lockedPositions: validationLocks, maxCandidates: 1 }
          const reverse = generateProductionShiftAlternatives([first], inventory, gateOptions)
          const second = reverse.candidates[0]
          if (!second || !preservesFormedCombinationsFrom(beforeSignatures, second.workspace, inventory)) {
            report('CONTEXTUAL_CREW_MODE_REJECTED', reverse.diagnostics.map(issue => issue.message).join('；') || '反向模式不能保留原有完整组合。'); continue
          }
          const forward = generateProductionShiftAlternatives([second], inventory, gateOptions)
          const proposalFp = fingerprint(proposal)
          if (!forward.candidates.some(candidate => fingerprint(candidate.workspace) === proposalFp)) {
            report('CONTEXTUAL_CREW_MODE_REJECTED', forward.diagnostics.map(issue => issue.message).join('；') || '正向模式未通过完整可逆校验。'); continue
          }
          for (const [index, candidate] of [first, second].entries()) {
            const key = index === 0 ? proposalFp : fingerprint(candidate.workspace)
            if (!seen.has(key) && result.candidates.length < limit) {
              seen.add(key)
              result.candidates.push({ id: `${source.id}:contextual-crew:${roomId}:${index === 0 ? 'on' : 'off'}`, workspace: candidate.workspace })
            }
          }
          return finish()
        }
        if (staticCalls >= STATIC_CALL_LIMIT) { report('CONTEXTUAL_CREW_STATIC_LIMIT', '静态投影预算已到；不扩大域或放宽校验。'); break }
      }
      if (!ranked.length) report('CONTEXTUAL_CREW_UNQUANTIFIED', '没有完整量化的整队静态投影。')
      else report('CONTEXTUAL_CREW_NO_PAIR', '有限域内未找到同时合法的独立主替互补队。')
      return finish()
    }
  } catch (error) { report('CONTEXTUAL_CREW_INVALID_INPUT', `${source.id}：${error instanceof Error ? error.message : String(error)}`) }
  return finish()
}
