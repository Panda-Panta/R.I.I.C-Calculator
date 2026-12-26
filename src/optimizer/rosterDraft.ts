import { mainPlanOnly } from './mainPlanOnly'
import {OPERATOR_MAP} from '../domain/operators'
import {compileOperatorInventory,type OwnedOperator,type OwnedOperatorInput,type OperatorInventory} from '../domain/operatorInventory'
import {compileRosterSchedule} from '../scheduler/compileRosterSchedule'
import {isOrdinaryReplacementCandidate} from '../scheduler/scheduleAdapter'
import {MOWER_ROOM_IDS,MOWER_OUTPUT_ROOM_IDS,type MowerFacilityType,type MowerProduct,type MowerRoomId,type RosterWorkspace} from '../domain/roster'
import { resolveOperatorCharId as resolveId } from '../domain/operatorIdentifiers'
import {validateRosterWorkspace} from '../workbench/validate'
import {admitCombinationCandidates} from './inventoryAdmission'
import type {CandidateAvailability,CandidateRoom} from './combinationCandidates'
import {rankStaffingCandidates} from './staffingQuality'
import { facilityCapacity as capacity } from '../domain/facilities'
import { isWarmupOperatorInFacility } from './generatedWarmupPolicy'
import { cloneWorkspace } from './combinationModel'

export const CANDIDATE_FACILITY_TYPES:Record<CandidateRoom,MowerFacilityType>={MANUFACTURE:'manufacture',TRADING:'trading',POWER:'power',CONTROL:'central',DORMITORY:'dormitory',HIRE:'contact',TRAINING:'train',MEETING:'meeting'}
export interface LayoutAssignment {
 candidateId:string;roomKey:string;facility:MowerFacilityType;operatorIds:string[]
 occupancy:'exact'|'contains';product?:MowerProduct;minimumLevel:number;role:'target'|'support'
}
export interface LayoutContract {
 candidateId:string;assignments:LayoutAssignment[];temporal:boolean
 uncheckedConditions:{kind:string;text:string}[]
}
export interface DraftDiagnostic {code:string;message:string}
export interface DraftPlacement {candidateId:string;roomKey:string;roomId:MowerRoomId;operatorIds:string[]}
export interface RosterDraftResult {
 status:'blocked'|'draft';workspace:RosterWorkspace|null;placements:DraftPlacement[]
 diagnostics:DraftDiagnostic[];statesVisited:number
 uncheckedConditions:LayoutContract['uncheckedConditions']
 restResources:{freeBeds:number;minimumFreeBedsForNewGroup:number;missingReplacementIds:string[]}
}
const TEMPORAL_TEMPLATES=new Set(['trade-run-kafka-bibeak','trade-run-tequila-shamare','dorm-fiammetta-exchange'])
/** Structural fields only: never infer a product or an executable predicate from prose/IDs. */
export function compileCandidateLayout(candidate:CandidateAvailability):LayoutContract {
 let product:MowerProduct|undefined
 if(candidate.facility==='MANUFACTURE'){
  const products:Record<string,MowerProduct|undefined>={gold:'gold',exp:'exp',originium:'fragment',all:undefined}
  if(!(candidate.product in products))throw new Error(`Unsupported manufacture product: ${candidate.product}`)
  product=products[candidate.product]
 }else if(candidate.facility==='TRADING'){
  if(candidate.product!=='gold')throw new Error(`Unsupported trade product: ${candidate.product}`)
  product='money'
 }
 const assignments=[candidate.targetAssignment,...candidate.supportAssignments].map(a=>({
  candidateId:candidate.id,roomKey:a.roomKey,facility:CANDIDATE_FACILITY_TYPES[a.facility],
  operatorIds:a.operators.map(o=>o.charId),role:a.role,
  occupancy:(a.role==='target'&&['MANUFACTURE','TRADING','POWER'].includes(a.facility)?'exact':'contains') as 'exact'|'contains',
  product:a.role==='target'?product:undefined,
  minimumLevel:a.role==='target'&&product==='fragment'?3:1,
 }))
 const uncheckedConditions=['facility','roster','morale','resources','conflicts','moraleCaveats'].flatMap(kind=>
  (candidate.constraints[kind as 'facility'|'roster'|'morale'|'resources'|'conflicts'|'moraleCaveats']??[]).map(text=>({kind,text:`${candidate.name}：${text}`})))
 return {candidateId:candidate.id,assignments,temporal:TEMPORAL_TEMPLATES.has(candidate.id),uncheckedConditions}
}
const KNOWN_ROOM_ID_SET = new Set<string>(MOWER_ROOM_IDS)
const FIXED_ROOM_TYPES: Partial<Record<MowerRoomId, MowerFacilityType>> = {
  central: 'central', meeting: 'meeting', factory: 'factory', contact: 'contact', train: 'train', recycle: 'recycle',
  dormitory_1: 'dormitory', dormitory_2: 'dormitory', dormitory_3: 'dormitory', dormitory_4: 'dormitory',
  gaming_1: 'gaming', gaming_2: 'gaming', gaming_3: 'gaming',
}

export function validatePhysicalRoster(workspace:RosterWorkspace):DraftDiagnostic[]{
 const diagnostics:DraftDiagnostic[]=[]
 const facilities=workspace.mainPlan.facilities
 for(let i=0;i<MOWER_ROOM_IDS.length;i++){
  const roomId=MOWER_ROOM_IDS[i]!
  const room=facilities[roomId]
  if(!room)continue
  if(!Array.isArray(room.slots)){diagnostics.push({code:'INVALID_ROOM',message:`设施工位数据无效：${roomId}`});continue}
  if(room.roomId!==roomId)diagnostics.push({code:'ROOM_ID_MISMATCH',message:`${roomId}：设施标识与记录位置不一致`})
  const expected=FIXED_ROOM_TYPES[roomId]
  if(expected&&room.type!==expected)diagnostics.push({code:'FIXED_ROOM_TYPE',message:`${roomId}：固定功能房类型不能改为${room.type}`})
 }
 for(const key in facilities){
  if(!KNOWN_ROOM_ID_SET.has(key)){diagnostics.push({code:'UNKNOWN_ROOM',message:'存在未定义的额外设施记录'});break}
 }
 if(diagnostics.length)return diagnostics
 const critical=validateRosterWorkspace(workspace).criticalErrors
 for(let i=0;i<critical.length;i++){const d=critical[i]!;diagnostics.push({code:d.code,message:d.message})}
 let manuCount=0,tradeCount=0,powerCount=0
 for(let i=0;i<MOWER_OUTPUT_ROOM_IDS.length;i++){
  const room=facilities[MOWER_OUTPUT_ROOM_IDS[i]!]
  if(!room||room.level===0)continue
  if(room.type==='manufacture')manuCount++
  else if(room.type==='trading')tradeCount++
  else if(room.type==='power')powerCount++
 }
 if(manuCount>5||tradeCount>5||powerCount>3)diagnostics.push({code:'FACILITY_COUNT',message:'实体制造/贸易/发电站最多分别为5/5/3间；虚拟设施不增加工位'})
 const assigned=new Set<string>()
 for(const roomKey in facilities){
  const room=facilities[roomKey as MowerRoomId]
  if(!Number.isInteger(room.level))diagnostics.push({code:'INVALID_LEVEL',message:`${room.roomId}：设施等级须为整数`})
  if(room.level===0)continue
  if(room.type==='manufacture'){
   if(!room.product)diagnostics.push({code:'PRODUCT_REQUIRED',message:`${room.roomId}：请明确制造配方`})
   if(room.product==='fragment'&&room.level<3)diagnostics.push({code:'RECIPE_LEVEL',message:`${room.roomId}：当前源石碎片配方要求3级制造站`})
  }
  if(room.type==='trading'&&!room.product)diagnostics.push({code:'PRODUCT_REQUIRED',message:`${room.roomId}：请明确贸易策略`})
  const cap=capacity(room.type,room.level)
  const slots=room.slots
  for(let index=0;index<slots.length;index++){
   const occ=slots[index]!.occupant
   if(occ.kind==='current')diagnostics.push({code:'CURRENT_UNRESOLVED',message:`${room.roomId}：先明确Current实际干员，再生成草案`})
   if(occ.kind!=='empty'&&index>=cap)diagnostics.push({code:'SLOT_INDEX',message:`${room.roomId}：占位超出当前等级工位范围`})
   if(occ.kind==='operator'){
    const id=resolveId(occ.operatorId)
    if(assigned.has(id))diagnostics.push({code:'DUPLICATE_OPERATOR',message:`${OPERATOR_MAP.get(id)?.name??id}：主班重复占位`})
    assigned.add(id)
   }
  }
 }
 return diagnostics
}
interface SearchState {occupants:Record<string,string[]>;exact:Record<string,string[]>;placements:DraftPlacement[]}
function sameMembers(a:string[],b:string[]){return a.length===b.length&&a.every(id=>b.includes(id))}

/** Bounded physical placement plus ordinary backup matching. It does not rank efficiency. */
export function generateRosterDraft(base:RosterWorkspace,entries:readonly OwnedOperatorInput[],candidateIds:readonly string[],options:{maxStates?:number}={}):RosterDraftResult {
 base = mainPlanOnly(base)
 const result:RosterDraftResult={status:'blocked',workspace:null,placements:[],diagnostics:[],statesVisited:0,uncheckedConditions:[],restResources:{freeBeds:0,minimumFreeBedsForNewGroup:0,missingReplacementIds:[]}}
 const maxStates=options.maxStates??2000
 if(!Number.isSafeInteger(maxStates)||maxStates<1||maxStates>100000){result.diagnostics.push({code:'INVALID_BUDGET',message:'布局搜索预算须为1–100000的整数'});return result}
 if(!candidateIds.length){result.diagnostics.push({code:'NO_SELECTION',message:'请先选择需要组合的模板'});return result}
 const inventory=compileOperatorInventory(entries)
 if(!inventory.valid){result.diagnostics.push(...inventory.diagnostics);return result}
 result.diagnostics.push(...validatePhysicalRoster(base))
 if(result.diagnostics.length)return result
 const baselineSchedule=compileRosterSchedule(base)
 result.diagnostics.push(...baselineSchedule.diagnostics.filter(d=>d.severity==='error'||d.code==='UNKNOWN_OPERATOR'))
 const admitted=new Map(admitCombinationCandidates(inventory).map(a=>[a.candidate.id,a]))
 const contracts:LayoutContract[]=[]
 for(const candidateId of new Set(candidateIds)){
  const candidate=admitted.get(candidateId)
  if(!candidate){result.diagnostics.push({code:'UNKNOWN_CANDIDATE',message:`未知组合：${candidateId}`});continue}
  if(candidate.status!=='needs-context'){result.diagnostics.push({code:'CANDIDATE_NOT_ADMITTED',message:`${candidate.candidate.name}：成员或目录技能未齐备`});continue}
  const contract=compileCandidateLayout(candidate.candidate)
  if(contract.temporal)result.diagnostics.push({code:'TEMPORAL_TEMPLATE',message:`${candidate.candidate.name}：需要明确临时换入或心情交换目标，不能自动编译为常驻主班`})
  contracts.push(contract)
 }
 result.uncheckedConditions=contracts.flatMap(c=>c.uncheckedConditions)
 if(result.diagnostics.length)return result
 const tasks=contracts.flatMap(c=>c.assignments)
 const initial:SearchState={occupants:{},exact:{},placements:[]}
 const fillable:Record<string,boolean[]>={}
 const baseFacilities=base.mainPlan.facilities
 for(const roomKey in baseFacilities){
  const room=baseFacilities[roomKey as MowerRoomId]
  const cap=capacity(room.type,room.level)
  const occArr=new Array<string>(cap)
  const fillArr=new Array<boolean>(cap)
  const slots=room.slots
  for(let i=0;i<cap;i++){
   const s=slots[i]
   const o=s?.occupant
   occArr[i]=o?.kind==='operator'?resolveId(o.operatorId):''
   let hasMeta=false
   if(s?.metadata){for(const _ in s.metadata){hasMeta=true;break}}
   fillArr[i]=!s||(s.occupant.kind==='empty'&&!s.replacements.length&&!s.groupId&&!hasMeta)
  }
  initial.occupants[room.roomId]=occArr
  fillable[room.roomId]=fillArr
 }
 let budgetExhausted=false
 const failures=new Set<string>()
 function search(index:number,state:SearchState):SearchState|null{
  if(index===tasks.length)return state
  const task=tasks[index]!
  const taskOps=task.operatorIds
  for(let ri=0;ri<MOWER_ROOM_IDS.length;ri++){
   const roomId=MOWER_ROOM_IDS[ri]!
   const room=baseFacilities[roomId]
   if(room.type!==task.facility)continue
   if(result.statesVisited>=maxStates){budgetExhausted=true;return null}
   result.statesVisited++
   if(room.level<task.minimumLevel||(task.product&&room.product!==task.product)){failures.add('设施等级或配方不匹配');continue}
   // roomKey separation is a retained template choice, not a universal game rule.
   let sameCandidateOtherKey=false
   for(let pi=0;pi<state.placements.length;pi++){
    const p=state.placements[pi]!
    if(p.candidateId===task.candidateId&&p.roomKey!==task.roomKey&&p.roomId===roomId){sameCandidateOtherKey=true;break}
   }
   if(sameCandidateOtherKey){failures.add('模板要求不同房间');continue}
   let opInOtherRoom=false
   for(const other in state.occupants){
    if(other===roomId)continue
    const ids=state.occupants[other]!
    for(let oi=0;oi<taskOps.length;oi++){
     if(ids.includes(taskOps[oi]!)){opInOtherRoom=true;break}
    }
    if(opInOtherRoom)break
   }
   if(opInOtherRoom){failures.add('同一干员需要占用不同房间');continue}
   const curOcc=state.occupants[roomId]!
   const occupants=curOcc.slice()
   const members:string[]=[]
   for(let i=0;i<occupants.length;i++){if(occupants[i])members.push(occupants[i]!)}
   const combined=members.slice()
   for(let i=0;i<taskOps.length;i++){const id=taskOps[i]!;if(!combined.includes(id))combined.push(id)}
   if((task.occupancy==='exact'&&!sameMembers(combined,taskOps))||(state.exact[roomId]&&!sameMembers(combined,state.exact[roomId]!))){failures.add('目标编组人数或成员冲突');continue}
   const missing:string[]=[]
   for(let i=0;i<taskOps.length;i++){const id=taskOps[i]!;if(!members.includes(id))missing.push(id)}
   const fillRoom=fillable[roomId]!
   const empty:number[]=[]
   for(let i=0;i<occupants.length;i++){if(!occupants[i]&&fillRoom[i])empty.push(i)}
   if(missing.length>empty.length){failures.add('工位不足或已被原班/Free保留');continue}
   for(let i=0;i<missing.length;i++)occupants[empty[i]!]=missing[i]!
   const next:SearchState={occupants:{...state.occupants,[roomId]:occupants},exact:task.occupancy==='exact'?{...state.exact,[roomId]:taskOps}:state.exact,placements:[...state.placements,{candidateId:task.candidateId,roomKey:task.roomKey,roomId,operatorIds:[...taskOps]}]}
   const found=search(index+1,next)
   if(found)return found
   if(budgetExhausted)return null
  }
  return null
 }
 const solved=search(0,initial)
 if(!solved){result.diagnostics.push({code:budgetExhausted?'SEARCH_BUDGET':'NO_PLACEMENT',message:budgetExhausted?'布局搜索预算用尽，未证明无解':'当前固定布局没有找到符合所选模板的摆放；'+[...failures].join('；')});return result}
 const draft=cloneWorkspace(base)
 draft.name=base.name+' · 组合草案'
 const added:{roomId:MowerRoomId;slotIndex:number;operatorId:string}[]=[]
 for(let ri=0;ri<MOWER_ROOM_IDS.length;ri++){
  const roomId=MOWER_ROOM_IDS[ri]!
  const room=draft.mainPlan.facilities[roomId]
  const solvedOcc=solved.occupants[roomId]!
  const initOcc=initial.occupants[roomId]!
  for(let index=0;index<solvedOcc.length;index++){
   const operatorId=solvedOcc[index]!
   if(!operatorId||initOcc[index])continue
   while(room.slots.length<=index)room.slots.push({occupant:{kind:'empty'},groupId:null,replacements:[]})
   room.slots[index]!.occupant={kind:'operator',operatorId}
   added.push({roomId,slotIndex:index,operatorId})
   const present=draft.compatibility.importedPresentRooms
   if(present&&!present.includes(roomId))present.push(roomId)
  }
 }
 // New output teams shift atomically. Existing groups and occupied slots stay untouched.
 const existingGroups=new Set<string>()
 for(const roomKey in baseFacilities){
  const slots=baseFacilities[roomKey as MowerRoomId].slots
  for(let i=0;i<slots.length;i++){const g=slots[i]!.groupId;if(g)existingGroups.add(g)}
 }
 for(let ri=0;ri<MOWER_OUTPUT_ROOM_IDS.length;ri++){
  const roomId=MOWER_OUTPUT_ROOM_IDS[ri]!
  const slots=added.filter(s=>s.roomId===roomId)
  if(slots.length<2||initial.occupants[roomId]!.some(Boolean))continue
  let group=`组合_${roomId}`;while(existingGroups.has(group))group+='_' ;existingGroups.add(group)
  for(const slot of slots)draft.mainPlan.facilities[roomId].slots[slot.slotIndex]!.groupId=group
 }
 result.restResources=assignBackups(draft,inventory,added)
 result.placements=solved.placements
 const validation=validateRosterWorkspace(draft)
 if(!validation.isValid){result.diagnostics.push(...validation.criticalErrors.map(d=>({code:d.code,message:d.message})));return result}
 const compiled=compileRosterSchedule(draft)
 const invalid=compiled.diagnostics.filter(d=>d.severity==='error'||d.code==='UNKNOWN_OPERATOR')
 if(invalid.length){result.diagnostics.push(...invalid);return result}
 if(result.restResources.missingReplacementIds.length||result.restResources.freeBeds<result.restResources.minimumFreeBedsForNewGroup)result.diagnostics.push({code:'REST_RESOURCES_INCOMPLETE',message:'新增主班存在候补或Free床位不足；仅物理可放置，须补足并模拟工休'})
 result.diagnostics.push({code:'CONDITIONAL_DRAFT',message:'这是固定布局草案；普通候补按主替混班和跨站条件筛选，静态筛选不代表长期工休已验证'})
 result.status='draft';result.workspace=draft
 return result
}

const ROOM_SKILL_TYPES = new Map<string, string>(Object.entries(CANDIDATE_FACILITY_TYPES).map(([game, type]) => [type, game]))
ROOM_SKILL_TYPES.set('factory', 'WORKSHOP')
ROOM_SKILL_TYPES.set('recycle', 'RECYCLE')

interface SkillRoomIndex {
  opsRef: readonly OwnedOperator[]
  len: number
  firstOp?: OwnedOperator
  firstSkills?: readonly unknown[]
  firstSkillLen: number
  midOp?: OwnedOperator
  lastOp?: OwnedOperator
  byRoomType: Map<string, OwnedOperator[]>
}

const skillRoomIndexCache = new WeakMap<OperatorInventory, SkillRoomIndex>()

/** Pre-index owned operators by skill roomType for fast candidate filtering. */
export function operatorsForSkillRoom(inventory: OperatorInventory, skillRoomType: string): readonly OwnedOperator[] {
  const ops = inventory.operators
  const len = ops.length
  const firstOp = len > 0 ? ops[0] : undefined
  const midOp = len > 2 ? ops[len >> 1] : undefined
  const lastOp = len > 0 ? ops[len - 1] : undefined
  let cached = skillRoomIndexCache.get(inventory)
  if (
    !cached ||
    cached.opsRef !== ops ||
    cached.len !== len ||
    cached.firstOp !== firstOp ||
    cached.firstSkills !== firstOp?.skills ||
    cached.firstSkillLen !== (firstOp?.skills.length ?? 0) ||
    cached.midOp !== midOp ||
    cached.lastOp !== lastOp
  ) {
    const byRoomType = new Map<string, OwnedOperator[]>()
    for (let i = 0; i < len; i++) {
      const op = ops[i]!
      const skills = op.skills
      for (let s = 0; s < skills.length; s++) {
        const rt = skills[s]!.roomType
        let list = byRoomType.get(rt)
        if (!list) {
          list = []
          byRoomType.set(rt, list)
        }
        if (list[list.length - 1] !== op) list.push(op)
      }
    }
    cached = {
      opsRef: ops,
      len,
      firstOp,
      firstSkills: firstOp?.skills,
      firstSkillLen: firstOp?.skills.length ?? 0,
      midOp,
      lastOp,
      byRoomType,
    }
    skillRoomIndexCache.set(inventory, cached)
  }
  return cached.byRoomType.get(skillRoomType) ?? []
}

function buildReservedCounts(draft: RosterWorkspace): Map<string, number> {
  const counts = new Map<string, number>()
  const facilities = draft.mainPlan.facilities
  for (const roomKey in facilities) {
    const slots = facilities[roomKey as MowerRoomId].slots
    for (let i = 0; i < slots.length; i++) {
      const slot = slots[i]!
      if (slot.occupant.kind === 'operator') {
        const opId = resolveId(slot.occupant.operatorId)
        counts.set(opId, (counts.get(opId) ?? 0) + 1)
      }
      for (let r = 0; r < slot.replacements.length; r++) {
        const repId = resolveId(slot.replacements[r]!)
        counts.set(repId, (counts.get(repId) ?? 0) + 1)
      }
    }
  }
  return counts
}

function adjustReservedCount(counts: Map<string, number>, opId: string, delta: number): void {
  const next = (counts.get(opId) ?? 0) + delta
  if (next <= 0) counts.delete(opId)
  else counts.set(opId, next)
}

function countFreeDormBeds(facilities: RosterWorkspace['mainPlan']['facilities']): number {
  let freeBeds = 0
  for (const roomKey in facilities) {
    const r = facilities[roomKey as MowerRoomId]
    if (r.type !== 'dormitory') continue
    const slots = r.slots
    for (let i = 0; i < slots.length; i++) {
      if (slots[i]!.occupant.kind === 'free') freeBeds++
    }
  }
  return freeBeds
}

export function assignBackups(draft:RosterWorkspace,inventory:OperatorInventory,added:{roomId:MowerRoomId;slotIndex:number;operatorId:string}[],options:{excludedOperatorIds?:readonly string[];requireWarmupExhaustion?:boolean}={}):RosterDraftResult['restResources']{
 const facilities = draft.mainPlan.facilities
 if (added.length === 0) {
  return { freeBeds: countFreeDormBeds(facilities), minimumFreeBedsForNewGroup: 0, missingReplacementIds: [] }
 }
 const reserved = new Set<string>()
 for (const roomKey in facilities) {
  const slots = facilities[roomKey as MowerRoomId].slots
  for (let i = 0; i < slots.length; i++) {
   const slot = slots[i]!
   if (slot.occupant.kind === 'operator') reserved.add(resolveId(slot.occupant.operatorId))
   for (let r = 0; r < slot.replacements.length; r++) reserved.add(resolveId(slot.replacements[r]!))
  }
 }
 const excluded = new Set<string>()
 if (options.excludedOperatorIds) {
  for (let i = 0; i < options.excludedOperatorIds.length; i++) {
   const opId = resolveId(options.excludedOperatorIds[i]!)
   excluded.add(opId)
   reserved.add(opId)
  }
 }
 const workaholic = draft.mainPlan.conf.workaholic
 const permanent = workaholic.length > 0 ? new Set<string>() : undefined
 if (permanent) {
  for (let i = 0; i < workaholic.length; i++) permanent.add(resolveId(workaholic[i]!))
 }
 const seen = new Set<string>()
 const ordinaryPositions: {roomId:MowerRoomId;slotIndex:number;operatorId:string}[] = []
 const positions: {roomId:MowerRoomId;slotIndex:number;operatorId:string}[] = []
 for (let i = 0; i < added.length; i++) {
  const p = added[i]!
  const room = facilities[p.roomId], slot = room.slots[p.slotIndex]
  if (room.type === 'dormitory' || slot?.occupant.kind !== 'operator') continue
  if (permanent && permanent.has(resolveId(slot.occupant.operatorId))) continue
  const key = `${p.roomId}:${p.slotIndex}`
  if (seen.has(key)) continue
  seen.add(key)
  ordinaryPositions.push(p)
  let hasOrdinary = false
  const reps = slot.replacements
  for (let r = 0; r < reps.length; r++) {
   if (isOrdinaryReplacementCandidate(reps[r]!, room.type)) { hasOrdinary = true; break }
  }
  // Filling gaps must not discard an existing ordered list or consume a backup for a permanent worker.
  if (!hasOrdinary) positions.push(p)
 }
 if (positions.length > 0) {
  const candidatesByRoomType = new Map<MowerFacilityType, string[]>()
  const getCandidateIds = (roomType: MowerFacilityType): string[] => {
   let cached = candidatesByRoomType.get(roomType)
   if (cached !== undefined) return cached
   const isRecycle = roomType === 'recycle'
   const skillType = ROOM_SKILL_TYPES.get(roomType)
   const sourceOps = isRecycle ? inventory.operators : (skillType ? operatorsForSkillRoom(inventory, skillType) : [])
   cached = []
   for (let i = 0; i < sourceOps.length; i++) {
    const o = sourceOps[i]!
    if (reserved.has(o.charId) || o.name === '菲亚梅塔') continue
    if (!isOrdinaryReplacementCandidate(o.charId, roomType)) continue
    if (options.requireWarmupExhaustion && isWarmupOperatorInFacility(o.charId, roomType, inventory)) continue
    cached.push(o.charId)
   }
   candidatesByRoomType.set(roomType, cached)
   return cached
  }
  // Same-room grouped slots with identical non-resting predecessor counts share identical assignment contexts & rankings.
  const sameGroupRankCache = new Map<string, string[]>()
  const pools = new Array<string[]>(positions.length)
  for (let pi = 0; pi < positions.length; pi++) {
   const p = positions[pi]!
   const room = facilities[p.roomId]
   const isRecycle = room.type === 'recycle'
   let cacheKey: string | undefined
   const g = room.slots[p.slotIndex]!.groupId?.trim()
   if (g) {
    let nonRestingPredecessors = 0
    for (let s = 0; s < p.slotIndex; s++) {
     const slot = room.slots[s]!
     let isSameEmptyGroupMember = slot.groupId?.trim() === g &&
      !(slot.occupant.kind === 'operator' && permanent !== undefined && permanent.has(resolveId(slot.occupant.operatorId)))
     if (isSameEmptyGroupMember) {
      const sReps = slot.replacements
      for (let r = 0; r < sReps.length; r++) {
       if (isOrdinaryReplacementCandidate(sReps[r]!, room.type)) { isSameEmptyGroupMember = false; break }
      }
     }
     if (!isSameEmptyGroupMember) nonRestingPredecessors++
    }
    cacheKey = `${p.roomId}|${g}|${nonRestingPredecessors}`
    const hit = sameGroupRankCache.get(cacheKey)
    if (hit !== undefined) { pools[pi] = hit; continue }
   }
   const candidateIds = getCandidateIds(room.type)
   // Any ordinary relief worker supplies the recycling staff bonus; a second RECYCLE skill is not required.
   const ranked = rankStaffingCandidates(draft, inventory, p, candidateIds, 'backup', { completingReliefTeam: true, allowNeutral: isRecycle })
   if (cacheKey !== undefined) sameGroupRankCache.set(cacheKey, ranked)
   pools[pi] = ranked
  }
  // Bipartite augmentation avoids consuming a scarce multi-facility backup greedily.
  const owner = new Map<string, number>()
  const seenMatch = new Set<string>()
  function match(index: number): boolean {
   const pool = pools[index]!
   for (let i = 0; i < pool.length; i++) {
    const id = pool[i]!
    if (seenMatch.has(id)) continue
    seenMatch.add(id)
    const previous = owner.get(id)
    if (previous === undefined || match(previous)) { owner.set(id, index); return true }
   }
   return false
  }
  for (let i = 0; i < positions.length; i++) {
   seenMatch.clear()
   match(i)
  }
  const matched = new Array<string | undefined>(positions.length)
  for (const [id, index] of owner) {
   matched[index] = id
   reserved.add(id)
  }
  for (let i = 0; i < positions.length; i++) {
   const id = matched[i]
   if (id) {
    const p = positions[i]!
    const room = facilities[p.roomId], slot = room.slots[p.slotIndex]!
    if (slot.replacements.length === 0) {
     slot.replacements = [id]
    } else {
     const nextReps: string[] = []
     for (let r = 0; r < slot.replacements.length; r++) {
      const ref = slot.replacements[r]!
      if (!isOrdinaryReplacementCandidate(ref, room.type)) nextReps.push(ref)
     }
     nextReps.push(id)
     slot.replacements = nextReps
    }
   }
  }
  // Re-evaluate the complete relief teams after matching: a candidate can suppress its new peers.
  // A single non-trading position was just assigned its exact top-ranked candidate with no peer changes.
  if (!(positions.length === 1 && facilities[positions[0]!.roomId].type !== 'trading')) {
   improveBackups(draft, inventory, positions, excluded.size > 0 ? [...excluded] : [], options)
  }
 }
 const groupSizes = new Map<string, number>()
 let maxGroupSize = 0
 const missingReplacementIds: string[] = []
 for (let i = 0; i < ordinaryPositions.length; i++) {
  const p = ordinaryPositions[i]!
  const room = facilities[p.roomId]
  const slot = room.slots[p.slotIndex]!
  const group = slot.groupId ?? `${p.roomId}:${p.slotIndex}`
  const nextCount = (groupSizes.get(group) ?? 0) + 1
  groupSizes.set(group, nextCount)
  if (nextCount > maxGroupSize) maxGroupSize = nextCount
  let hasOrdinary = false
  const reps = slot.replacements
  for (let r = 0; r < reps.length; r++) {
   if (isOrdinaryReplacementCandidate(reps[r]!, room.type)) { hasOrdinary = true; break }
  }
  if (!hasOrdinary) missingReplacementIds.push(p.operatorId)
 }
 return {
  freeBeds: countFreeDormBeds(facilities),
  minimumFreeBedsForNewGroup: maxGroupSize,
  missingReplacementIds,
 }
}

/** Coordinate improvement over actual relief teams, preserving special candidates and locked positions. */
export function improveBackups(draft:RosterWorkspace,inventory:OperatorInventory,positions:{roomId:MowerRoomId;slotIndex:number}[],excludedOperatorIds:readonly string[]=[],options:{requireWarmupExhaustion?:boolean}={}):void {
 if (positions.length === 0) return
 const facilities = draft.mainPlan.facilities
 // Quick check: skip Set & reservedCounts scan if no position can be improved
 let hasEligiblePos = false
 for (let pi = 0; pi < positions.length; pi++) {
  const p = positions[pi]!
  const room = facilities[p.roomId]
  if (room.type === 'dormitory' || room.type === 'manufacture' || room.type === 'power') continue
  if (room.slots[p.slotIndex]!.occupant.kind === 'operator') { hasEligiblePos = true; break }
 }
 if (!hasEligiblePos) return
 const excluded = new Set<string>()
 for (let i = 0; i < excludedOperatorIds.length; i++) excluded.add(resolveId(excludedOperatorIds[i]!))
 const reservedCounts = buildReservedCounts(draft)
 const basePoolByRoomType = new Map<MowerFacilityType, string[]>()
 const requireWarmup = Boolean(options.requireWarmupExhaustion)
 const getBasePool = (roomType: MowerFacilityType): string[] => {
  let cached = basePoolByRoomType.get(roomType)
  if (cached !== undefined) return cached
  const skillType = ROOM_SKILL_TYPES.get(roomType)
  const isRecycle = roomType === 'recycle'
  const sourceOps = isRecycle ? inventory.operators : (skillType ? operatorsForSkillRoom(inventory, skillType) : [])
  cached = []
  for (let i = 0; i < sourceOps.length; i++) {
   const o = sourceOps[i]!
   if (excluded.has(o.charId) || o.name === '菲亚梅塔') continue
   if (!isOrdinaryReplacementCandidate(o.charId, roomType)) continue
   if (requireWarmup && isWarmupOperatorInFacility(o.charId, roomType, inventory)) continue
   cached.push(o.charId)
  }
  basePoolByRoomType.set(roomType, cached)
  return cached
 }
 let lastChangedPi = -1
 for (let pass = 0; pass < 2; pass++) {
  let changed = false
  for (let pi = 0; pi < positions.length; pi++) {
   // In pass 1, once we return to the exact position that made the last change without any
   // intervening modification, every remaining position would re-evaluate an identical state.
   if (pass > 0 && !changed && pi >= lastChangedPi) break
   const p = positions[pi]!
   const room = facilities[p.roomId], slot = room.slots[p.slotIndex]!
   if (room.type === 'dormitory' || slot.occupant.kind !== 'operator') continue
   // Self-contained singletons without colleague synergies (manufacture, power) cannot improve from unassigned pool
   if (room.type === 'manufacture' || room.type === 'power') continue
   const reps = slot.replacements
   let index = -1
   for (let r = 0; r < reps.length; r++) {
    if (isOrdinaryReplacementCandidate(reps[r]!, room.type)) { index = r; break }
   }
   if (index < 0) continue
   const current = resolveId(reps[index]!)
   if (excluded.has(current)) continue
   const isRecycle = room.type === 'recycle'
   const basePool = getBasePool(room.type)
   const candidateIds: string[] = [current]
   for (let i = 0; i < basePool.length; i++) {
    const opId = basePool[i]!
    if (!reservedCounts.has(opId)) candidateIds.push(opId)
   }
   const best = rankStaffingCandidates(draft, inventory, p, candidateIds, 'backup', { allowNeutral: isRecycle })[0]
   if (best && best !== current) {
    reps[index] = best
    adjustReservedCount(reservedCounts, current, -1)
    adjustReservedCount(reservedCounts, best, 1)
    changed = true
    lastChangedPi = pi
   } else if (!best && room.type === 'trading') {
    reps.splice(index, 1)
    adjustReservedCount(reservedCounts, current, -1)
    changed = true
    lastChangedPi = pi
   }
  }
  if (!changed) break
 }
}
