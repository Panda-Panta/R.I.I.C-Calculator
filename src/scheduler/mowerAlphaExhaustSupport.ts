// Mower alpha b2d9ac8 exhaust_replacement.plan_exhaust_support (MIT).
import {mowerUrgentRecallBlocked} from './mowerUrgentRecovery'
import {mowerForcedWorkGroups} from './mowerBackupGroupTasks'
import {planMowerReplacementHandoff,mowerRecallCanSustain,mowerRecallMoodAdmissible,mowerCoordinationPrimaryReplacement} from './mowerReplacementCoordination'
import {mowerGroupRecoveryDeadline,mowerRecoveryReady} from './mowerGroupRecovery'
import type {MowerSchedulingData} from './mowerSchedulingData'
import type {MowerOperatorState} from './mowerOperatorState'
import {projectMowerArrangements} from './mowerObservations'
import {mowerGetRestingPlan,mowerTryReorder,type MowerRestingOptions} from './mowerOrdinaryPlanning'
import {alphaRebalanceClosingDorms,mowerMatchReplacements} from './mowerAlphaDorm'
import type {MowerTaskPlan} from './mowerTaskQueue'
import {mowerArrangementGroupTransitions,mowerRestingBindingGroups,mowerSharedReplacements,normalizeMowerSharedArrangement} from './mowerSharedGroups'

function hasOwnKeys(obj:Record<string,unknown>|undefined):boolean {
 if(!obj)return false
 for(const _ in obj)return true
 return false
}
function clonePlan(plan:MowerTaskPlan):MowerTaskPlan {
 const out:MowerTaskPlan={}
 for(const room in plan)out[room]=plan[room]!.slice()
 return out
}
function plansEqual(a:MowerTaskPlan,b:MowerTaskPlan):boolean {
 let countA=0
 for(const room in a){
  countA++
  const rowB=b[room]
  if(!rowB)return false
  const rowA=a[room]!
  if(rowA.length!==rowB.length)return false
  for(let i=0;i<rowA.length;i++)if(rowA[i]!==rowB[i])return false
 }
 let countB=0
 for(const _ in b)countB++
 return countA===countB
}
function hasClosingAutoFreeDorm(data:MowerSchedulingData,plan:MowerTaskPlan):boolean {
 const dorms=data.dorms
 let hasAutoFree=false
 for(let i=0;i<dorms.length;i++){if(dorms[i]!.autoFree){hasAutoFree=true;break}}
 if(!hasAutoFree)return false
 for(const room in plan){
  const row=plan[room]!,planRow=data.plan[room]
  if(!planRow)continue
  for(let index=0;index<row.length;index++){
   const name=row[index]!
   if(name===''||name==='Current'||name==='Free'||planRow[index]!==name)continue
   for(let i=0;i<dorms.length;i++){
    const b=dorms[i]!
    if(b.autoFree&&b.position[0]===room&&b.position[1]===index)return true
   }
  }
 }
 return false
}
function groupRecoveryRequiredNames(state:MowerSchedulingData,group:string):string[] {
 if(hasOwnKeys(state.pendingGroupTransitions))return mowerGroupRecoveryDeadline(projectMowerArrangements(state,[]),group).requiredNames
 const prevFull=state.groupRecoveryFullMembers[group]
 const savedFull=prevFull?prevFull.slice():undefined
 const savedRet=state.groupRecoveryReturnMicros[group]
 try {
  return mowerGroupRecoveryDeadline(state,group).requiredNames
 }finally{
  if(savedFull===undefined)delete state.groupRecoveryFullMembers[group]
  else state.groupRecoveryFullMembers[group]=savedFull
  if(savedRet===undefined)delete state.groupRecoveryReturnMicros[group]
  else state.groupRecoveryReturnMicros[group]=savedRet
 }
}

/** Search only dependencies encountered by failed admission, with fewest returned units first. */
export function planMowerAlphaExhaustSupport(original:MowerSchedulingData,candidates:string[],options:MowerRestingOptions={}):MowerTaskPlan|undefined {
 const working=mowerForcedWorkGroups(original)
 if(working.size)for(const name of options.requestNames??candidates){
  const op=original.operators[name]!
  if(op&&working.has(op.group)&&original.isGroupShiftAnchor(op))return
 }
 const pending:string[][]=[[]],visited=new Set([''])
 for(let cursor=0;cursor<pending.length;cursor++){
  const seeds=pending[cursor]!,dependencies=new Set<string>()
  const plan=planMowerAlphaExhaustAttempt(original,candidates,options,seeds,name=>dependencies.add(name))
  if(plan)return plan
  if(!options.urgentExhaust||mowerUrgentRecallBlocked(original,candidates,options.urgentRecoveryPendingSupporters))return
  for(const name of dependencies){
   if(seeds.includes(name))continue
   const next=[...seeds,name].sort(),key=JSON.stringify(next)
   if(!visited.has(key)){visited.add(key);pending.push(next)}
  }
 }
}
function planMowerAlphaExhaustAttempt(original:MowerSchedulingData,candidates:string[],options:MowerRestingOptions,seeds:string[],dependency:(name:string)=>void):MowerTaskPlan|undefined {
 const protectedNames=new Set<string>()
 for(const n of original.busyRestingNames)protectedNames.add(n)
 for(const n of original.reservedProductReplacements)protectedNames.add(n)
 if(options.reservedNames)for(const n of options.reservedNames)protectedNames.add(n)
 const required=new Set<string>(candidates),sources=options.requestNames?new Set(options.requestNames):required
 const transitions:Record<string,boolean>={}
 const origOpsMap=original.operators
 for(const name of sources){
  const op=origOpsMap[name]!
  if(op?.group&&original.isGroupShiftAnchor(op))transitions[op.group]=true
 }
 const replacements=(state:MowerSchedulingData,op:MowerOperatorState)=>op.multiGroup?mowerSharedReplacements(op,mowerRestingBindingGroups(state,op,required.has(op.name)?transitions:{})):op.replacement
 const covers=(state:MowerSchedulingData,op:MowerOperatorState)=>{
  if(!op.multiGroup)return state.replacementCandidates(op)
  const clone=op.clone()
  clone.replacement=replacements(state,op)
  return state.replacementCandidates(clone)
 }
 const coverNames=new Set<string>()
 for(let i=0;i<candidates.length;i++){
  const rep=replacements(original,origOpsMap[candidates[i]!]!)
  for(let j=0;j<rep.length;j++){const n=rep[j]!;if(n!=='Free')coverNames.add(n)}
 }
 let plan:MowerTaskPlan=planMowerReplacementHandoff(original,candidates,options)??{}
 let data:MowerSchedulingData=hasOwnKeys(plan)||hasOwnKeys(original.pendingGroupTransitions)?projectMowerArrangements(original,[plan]):original
 let lastOutcomePlan:MowerTaskPlan|undefined,lastOutcome:boolean|undefined
 const selected=new Set<string>(),working=(op:MowerOperatorState)=>!!op.currentRoom&&!op.isResting()
 const dependOn=(state:MowerSchedulingData,op:MowerOperatorState|undefined,group=op?.group)=>{
  if(!op)return
  if(group){
   if(group in transitions||!state.groupIsResting(group))return
   const gMembers=state.shiftGroupMembersReadonly(group),sOps=state.operators
   for(let i=0;i<gMembers.length;i++){
    const worker=sOps[gMembers[i]!]!
    if(state.isGroupShiftAnchor(worker)&&worker.isResting()){dependency(worker.name);break}
   }
  }else if(op.isHigh()&&op.isResting()&&!required.has(op.name))dependency(op.name)
 }
 const sharedDependencies=(state:MowerSchedulingData,trial:MowerTaskPlan)=>{
  if(!state.hasMultiGroup())return
  const changes=mowerArrangementGroupTransitions(state,trial)
  const ops=state.operatorList()
  for(let i=0;i<ops.length;i++){
   const op=ops[i]!
   if(!op.multiGroup)continue
   if(op.index>=(trial[op.room]?.length??0)&&!op.groupBindings.some(binding=>binding.group in changes))continue
   const groups=mowerRestingBindingGroups(state,op,changes)
   if(!mowerSharedReplacements(op,groups).length)for(let g=0;g<groups.length;g++)dependOn(state,op,groups[g])
  }
 }
 const replacementDependencies=(state:MowerSchedulingData,op:MowerOperatorState)=>{
  const sOps=state.operators,sPlan=state.plan
  const checkRaw=(raw:readonly string[],seen?:Set<string>)=>{
   for(let i=0;i<raw.length;i++){
    const name=raw[i]!
    if(seen){if(seen.has(name))continue;seen.add(name)}
    const cover=sOps[name];if(!cover?.currentRoom)continue
    const owner=sOps[sPlan[cover.currentRoom]?.[cover.currentIndex]??'']
    if(owner&&owner.name!==name&&(!owner.currentRoom||owner.isResting()))dependOn(state,owner)
   }
  }
  if(op.multiGroup){
   const groups=mowerRestingBindingGroups(state,op,transitions)
   for(let i=0;i<groups.length;i++)dependOn(state,op,groups[i])
   const seen=new Set<string>()
   for(let i=0;i<groups.length;i++)checkRaw(op.replacementsForGroup(groups[i]!),seen)
  }else{
   checkRaw(op.replacement)
  }
 }
 const autoFree=(op:MowerOperatorState)=>op.room.charCodeAt(0)===100&&op.room.startsWith('dorm')&&!!op.group&&op.nativeName!=='菲亚梅塔'&&replacements(data,op).includes('Free')
 const reservedSlots=options.reservedSlots,hasReservedSlots=!!reservedSlots?.size,isMasteryBusy=options.isMasteryBusy
 const eligible=(state:MowerSchedulingData,name:string,target:MowerOperatorState)=>{
  const op=state.operators[name]
  if(!op)return false
  const sameGroup=mowerCoordinationPrimaryReplacement(state,target,name,sources)
  return (!op.isHigh()||sameGroup)&&!protectedNames.has(name)&&!(hasReservedSlots&&reservedSlots!.has(op.currentRoom+'\0'+op.currentIndex))&&!selected.has(name)&&(!required.has(name)||sameGroup)&&!state.excludedCandidates.has(name)&&(op.currentRoom===target.room&&op.currentIndex===target.index||!state.dormReplacementForSlot(name,op.currentRoom,op.currentIndex))&&(target.room.startsWith('dorm')||!state.replacementExhausted(name,target))&&!isMasteryBusy?.(name)
 }
 const available=(state:MowerSchedulingData,name:string,target:MowerOperatorState)=>{const op=state.operators[name];return !!op&&eligible(state,name,target)&&(!op.currentRoom||op.isResting()||required.has(name)&&mowerCoordinationPrimaryReplacement(state,target,name,sources)&&op.currentRoom===op.room&&op.currentIndex===op.index)}
 const protectedRest=(state:MowerSchedulingData,name:string,groupCache?:Map<string,boolean>,nameCache?:Map<string,boolean>)=>{
  if(nameCache){const cached=nameCache.get(name);if(cached!==undefined)return cached}
  const op=state.operators[name]!
  let result=false
  if(op.isResting()){
   if(name in state.urgentRecoverySupporters)result=true
   else if(op.restInFull&&!mowerRecoveryReady(state,op,options.priorityScheduling))result=true
   else if(op.group){
    let groupBlocked=groupCache?.get(op.group)
    if(groupBlocked===undefined){
     const requiredNames=groupRecoveryRequiredNames(state,op.group)
     groupBlocked=false
     for(let i=0;i<requiredNames.length;i++){
      const member=requiredNames[i]!,memberOp=state.operators[member]!
      if((!options.urgentExhaust||memberOp.restInFull)&&!mowerRecoveryReady(state,memberOp,options.priorityScheduling)){groupBlocked=true;break}
     }
     groupCache?.set(op.group,groupBlocked)
    }
    result=groupBlocked
   }
  }
  nameCache?.set(name,result)
  return result
 }
 const recall=(state:MowerSchedulingData,previous:MowerTaskPlan,names:string[]):[MowerTaskPlan,MowerSchedulingData,boolean|undefined]|undefined=>{
  if(mowerUrgentRecallBlocked(original,candidates,options.urgentRecoveryPendingSupporters))return
  const members=new Set<string>(),sOps=state.operators,sPlan=state.plan
  for(let i=0;i<names.length;i++){
   const name=names[i]!,op=sOps[name]!
   if(op.independentRest&&mowerRestingBindingGroups(state,op).length)return
   if(op.group){const gMembers=state.shiftGroupMembersReadonly(op.group);for(let j=0;j<gMembers.length;j++)members.add(gMembers[j]!)}
   else members.add(name)
  }
  const trial=clonePlan(previous)
  for(const member of members){
   const worker=sOps[member]!
   if(worker.independentRest&&(!names.includes(member)||mowerRestingBindingGroups(state,worker).length))continue
   if(worker.currentRoom!==worker.room||worker.currentIndex!==worker.index)(trial[worker.room]??=Array(sPlan[worker.room]!.length).fill('Current'))[worker.index]=member
  }
  if(!normalizeMowerSharedArrangement(state,trial)){sharedDependencies(state,trial);return}
  const stateOps=state.operatorList()
  const actualReturns=()=>{
   const set=new Set<string>()
   for(let i=0;i<stateOps.length;i++){
    const worker=stateOps[i]!
    if(worker.isHigh()&&trial[worker.room]?.[worker.index]===worker.name&&(worker.currentRoom!==worker.room||worker.currentIndex!==worker.index))set.add(worker.name)
   }
   return set
  }
  const returning=actualReturns()
  const protectedGroupCache=new Map<string,boolean>(),protectedNameCache=new Map<string,boolean>()
  const blocked=(n:string)=>{
   const worker=sOps[n]!
   const followingRequest=worker.multiGroup&&(!worker.independentRest||!worker.currentRoom&&state.canStandby(worker))
    &&!options.requestNames?.includes(n)&&(!worker.shiftGroup||!transitions[worker.shiftGroup])&&worker.groupBindings.some(binding=>transitions[binding.group])
   return required.has(n)&&!followingRequest||protectedNames.has(n)||(hasReservedSlots&&reservedSlots!.has(worker.room+'\0'+worker.index))||!!isMasteryBusy?.(n)||protectedRest(state,n,protectedGroupCache,protectedNameCache)||working(worker)&&worker.currentRoom!==worker.room
  }
  for(const n of returning)if(blocked(n))return
  let recalled=returning
  if(hasClosingAutoFreeDorm(state,trial)){
   const shadow=projectMowerArrangements(state,[])
   alphaRebalanceClosingDorms(shadow,trial,returning)
   if(!normalizeMowerSharedArrangement(state,trial)){sharedDependencies(state,trial);return}
   recalled=actualReturns()
   for(const n of recalled)if(blocked(n))return
  }
  if(!options.urgentExhaust&&!mowerRecallMoodAdmissible(original,recalled,candidates,options.requestNames))return
  const projected=projectMowerArrangements(original,[trial])
  const projOps=projected.operators
  for(let i=0;i<stateOps.length;i++){
   const worker=stateOps[i]!
   if(worker.isHigh()&&worker.isResting()&&!projOps[worker.name]!.currentRoom&&!recalled.has(worker.name))return
  }
  let outcome:boolean|undefined
  if(!options.urgentExhaust){
   outcome=mowerCoordinationSupportOutcome(original,trial,candidates,options,projected)
   if(outcome===false)return
  }
  return [trial,projected,outcome]
 }
 if(seeds.length){
  const seeded=recall(data,plan,seeds)
  if(!seeded)return
  plan=seeded[0];data=seeded[1]
  if(!options.urgentExhaust){lastOutcomePlan=plan;lastOutcome=seeded[2]}
 }
 const fia=options.fiaTargets??[]
 const ordered=candidates.slice()
 if(ordered.length>1){
  const dOps=data.operators,now=data.nowMicros
  ordered.sort((a,b)=>{
   const x=dOps[a]!,y=dOps[b]!
   return Number(x.room.startsWith('dorm'))-Number(y.room.startsWith('dorm'))||Number(!fia.includes(a))-Number(!fia.includes(b))||Number(x.currentRoom==='factory'||x.currentRoom==='train')-Number(y.currentRoom==='factory'||y.currentRoom==='train')||(x.currentMood(now)-x.lowerLimit)-(y.currentMood(now)-y.lowerLimit)
  })
 }
 const freeMatching=(allowPartial=true)=>{
  selected.clear()
  const choices:Record<string,string[]>={},dOps=data.operators
  for(let i=0;i<ordered.length;i++){
   const n=ordered[i]!,op=dOps[n]!
   if(autoFree(op))continue
   const rawCovers=covers(data,op),avail:string[]=[]
   for(let j=0;j<rawCovers.length;j++){const cover=rawCovers[j]!;if(available(data,cover,op))avail.push(cover)}
   choices[n]=avail
  }
  const matching=mowerMatchReplacements(choices,allowPartial)
  if(matching)for(const k in matching)selected.add(matching[k]!)
  return matching
 }
 let matching=freeMatching()!
 for(let oi=0;oi<ordered.length;oi++){
  const name=ordered[oi]!,worker=data.operators[name]!
  if(autoFree(worker)||name in matching)continue
  const workerCovers=covers(data,worker),dOps=data.operators,dPlan=data.plan
  const occupied:{cover:string;owner:MowerOperatorState}[]=[]
  for(let j=0;j<workerCovers.length;j++){
   const cover=workerCovers[j]!,op=dOps[cover]
   if(!op||!eligible(data,cover,worker)||!working(op)||op.currentRoom==='train')continue
   const owner=dOps[dPlan[op.currentRoom]?.[op.currentIndex]??'']
   if(owner&&!required.has(owner.name)&&!protectedNames.has(owner.name)&&!working(owner)&&replacements(data,owner).includes(cover))occupied.push({cover,owner})
  }
  let resolved=false
  for(let j=0;j<occupied.length;j++){
   const owner=occupied[j]!.owner,ownerCovers=covers(data,owner)
   let alternate:string|undefined
   for(let k=0;k<ownerCovers.length;k++){
    const n=ownerCovers[k]!
    if(!coverNames.has(n)&&available(data,n,owner)){alternate=n;break}
   }
   if(!alternate)continue
   ;(plan[owner.room]??=Array(data.plan[owner.room]!.length).fill('Current'))[owner.index]=alternate
   data=projectMowerArrangements(original,[plan]);lastOutcomePlan=undefined;resolved=true;break
  }
  if(!resolved){
   for(let j=0;j<occupied.length;j++){
    const {cover,owner}=occupied[j]!
    const result=recall(data,plan,[owner.name])
    if(!result||!available(result[1],cover,worker))continue
    plan=result[0];data=result[1]
    if(!options.urgentExhaust){lastOutcomePlan=plan;lastOutcome=result[2]}else lastOutcomePlan=undefined
    resolved=true;break
   }
  }
  if(!resolved){replacementDependencies(data,worker);return}
  matching=freeMatching()!;if(!(name in matching)){replacementDependencies(data,worker);return}
 }
 if(!freeMatching(false)){for(let i=0;i<ordered.length;i++)replacementDependencies(data,data.operators[ordered[i]!]!);return}
 const canRest=(state:MowerSchedulingData)=>{
  if(plan===lastOutcomePlan)return lastOutcome===true
  return mowerCoordinationSupportOutcome(original,plan,candidates,options,state)===true
 }
 if(canRest(data))return plan
 const dOps=data.operators
 const beds=data.dorms.slice().sort((a,b)=>(dOps[b.name]?.mood??25)-(dOps[a.name]?.mood??25))
 for(let i=0;i<beds.length;i++){
  const bed=beds[i]!,op=data.operators[bed.name]
  if(op)dependOn(data,op)
  if(!op?.isHigh()||!op.isResting()||bed.timeMicros!==undefined&&bed.timeMicros<data.nowMicros||!data.effectiveFreeSlot(bed))continue
  const result=recall(data,plan,[op.name])
  if(!result||plansEqual(result[0],plan))continue
  plan=result[0];data=result[1]
  if(!options.urgentExhaust){lastOutcomePlan=plan;lastOutcome=result[2]}else lastOutcomePlan=undefined
  if(canRest(data))return plan
 }
}

/** Recheck the final support after backup convergence, before any physical arrangement. */
export function validateMowerCoordinationSupport(original:MowerSchedulingData,plan:MowerTaskPlan,candidates:readonly string[],options:MowerRestingOptions={}):boolean {
 return mowerCoordinationSupportOutcome(original,plan,candidates,options)===true
}
/** Incomplete admission may still need another recall; completed unsafe admission must try another candidate. */
function mowerCoordinationSupportOutcome(original:MowerSchedulingData,plan:MowerTaskPlan,candidates:readonly string[],options:MowerRestingOptions,preProjectedState?:MowerSchedulingData):boolean|undefined {
 const origOpsMap=original.operators
 for(let i=0;i<candidates.length;i++)if(!origOpsMap[candidates[i]!])return false
 const state=preProjectedState??projectMowerArrangements(original,[plan])
 const reuseStateAsTrial=state.alpha&&(state!==original||!state.hasMultiGroup())
 const trial=reuseStateAsTrial?state:projectMowerArrangements(state,[])
 let savedDormNames:string[]|undefined,savedDormTimes:(number|undefined)[]|undefined
 if(reuseStateAsTrial){
  const dorms=state.dorms,len=dorms.length
  savedDormNames=new Array<string>(len);savedDormTimes=new Array<number|undefined>(len)
  for(let i=0;i<len;i++){const b=dorms[i]!;savedDormNames[i]=b.name;savedDormTimes[i]=b.timeMicros}
 }
 const result:MowerTaskPlan={}
 try {
  mowerGetRestingPlan(trial,candidates.slice(),[],result,{...options,onBlocked:undefined,isDormReplacement:name=>{
   const before=origOpsMap[name],after=trial.operators[name]
   if(!after)return false
   const projected=trial.dormReplacementForSlot(name,after.currentRoom,after.currentIndex)
   return before&&(before.currentRoom!==after.currentRoom||before.currentIndex!==after.currentIndex)?projected:options.isDormReplacement?.(name)??projected
  }})
  if(!hasOwnKeys(result))return
  const reorder=mowerTryReorder(trial,result);if(reorder)Object.assign(result,reorder)
 }finally{
  if(reuseStateAsTrial){
   const dorms=state.dorms
   for(let i=0;i<dorms.length;i++){const b=dorms[i]!;b.name=savedDormNames![i]!;b.timeMicros=savedDormTimes![i]}
  }
 }
 const busy=original.busyRestingNames,resProd=original.reservedProductReplacements,optResNames=options.reservedNames
 const hasBusy=busy.size>0,hasResProd=resProd.size>0,hasOptResNames=!!optResNames?.size
 const reservedSlots=options.reservedSlots,hasReservedSlots=!!reservedSlots?.size
 if(hasBusy||hasResProd||hasOptResNames||hasReservedSlots){
  const checkProposal=(proposal:MowerTaskPlan):boolean=>{
   for(const room in proposal){
    const row=proposal[room]!
    for(let index=0;index<row.length;index++){
     const name=row[index]!
     if(name!=='Current'&&((hasReservedSlots&&reservedSlots!.has(room+'\0'+index))||(hasBusy&&busy.has(name))||(hasResProd&&resProd.has(name))||(hasOptResNames&&optResNames!.has(name))))return true
    }
   }
   return false
  }
  if(checkProposal(plan)||checkProposal(result))return false
 }
 const origOps=original.operatorList(),stateOps=state.operators
 let maybeRecalled=false
 for(let i=0;i<origOps.length;i++){
  const op=origOps[i]!
  if(!op.isHigh()||!op.isResting()||op.room.startsWith('dorm'))continue
  if(stateOps[op.name]?.currentRoom===op.room){maybeRecalled=true;break}
  const resRow=result[op.room]
  if(resRow&&resRow.includes(op.name)){maybeRecalled=true;break}
 }
 if(!maybeRecalled)return true
 const admitted=projectMowerArrangements(state,[result]),recalled=new Set<string>(),admittedOps=admitted.operators
 for(let i=0;i<origOps.length;i++){
  const op=origOps[i]!
  if(op.isHigh()&&op.isResting()&&!op.room.startsWith('dorm')&&admittedOps[op.name]?.currentRoom===op.room)recalled.add(op.name)
 }
 return !recalled.size||mowerRecallCanSustain(original,admitted,recalled,candidates,options)
}
