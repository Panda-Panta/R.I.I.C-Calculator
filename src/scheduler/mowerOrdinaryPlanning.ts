import type {MowerDependencyReturnAdmission} from './mowerTaskDerivation'
import {projectMowerArrangements} from './mowerObservations'
import {mowerExhaustGroups} from './mowerExhaustPolicy'
import {mowerForcedWorkGroups} from './mowerBackupGroupTasks'
import {mowerCoversWorkingPost,mowerWorkingReplacementBlocked,mowerSameGroupPrimaryReplacement,mowerRestingBindingGroups,mowerSharedReplacements,normalizeMowerSharedArrangement,mowerArrangementGroupTransitions,commitMowerGroupShifts} from './mowerSharedGroups'
// Port of default plan_solver/resting/_get_resting_plan_legacy/try_reorder.
// Source: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
import {MowerExitError} from './mowerNativeErrors'
import type {MowerTaskSchedulingOptions} from './mowerTaskScheduling'
import {type MowerOperatorState,restingThresholdFor} from './mowerOperatorState'
import {MowerDormState,type MowerSchedulingData} from './mowerSchedulingData'
import {mowerActiveHighRestingCount,mowerAvailableFree,mowerAssignDorm,mowerAssignDormGroup,mowerAverageMood,mowerStandbyCandidates,tryMowerPriorityDormAdmissions} from './mowerDormAssignment'
import {planMowerMetadata} from './mowerMetadata'
import {mowerDormCandidateMood,mowerDormCandidateMoodForOp} from './mowerDormMood'
import {alphaDormExcluded} from './mowerDormPolicy'
import {alphaPosition,alphaRestingTier,alphaSlotTakable,alphaFullDormFiller,mowerMatchReplacements,alphaPrioritizeRecovery} from './mowerAlphaDorm'
import {MowerTask,MOWER_TASK_TYPES as T,type MowerTaskPlan,type MowerTaskQueue,fromMowerMicros,toMowerMicros} from './mowerTaskQueue'
const EMPTY_STRING_SET:ReadonlySet<string>=new Set()
const NEAR_TASK_MICROS=toMowerMicros(15/3600)
export interface MowerRestingOptions {
 /** Mower request_names: the initiating workers before expanding their shift groups. */
 requestNames?:readonly string[]
 urgentExhaust?:boolean
 urgentRecoveryPendingSupporters?:ReadonlySet<string>
 dependencyReturn?:MowerDependencyReturnAdmission
 coordinationRates?:(data:MowerSchedulingData)=>import('./mowerReplacementCoordination').MowerCoordinationRates|undefined
 returning?:Set<string>;returningGroups?:Set<string>;tasks?:MowerTask[]
 fiaTargets?:string[];hasActiveMastery?:boolean;isMasteryBusy?:(name:string)=>boolean
 isDormReplacement?:(name:string)=>boolean;onBlocked?:(names:string[])=>void;onException?:(error:unknown)=>void
 reservedNames?:ReadonlySet<string>;reservedSlots?:ReadonlySet<string>;priorityScheduling?:MowerTaskSchedulingOptions
 dormAdmissions?:Map<string,string>
}
export function mowerGetRestingPlan(data:MowerSchedulingData,names:string[],existingReplacements:string[],plan:MowerTaskPlan,options:MowerRestingOptions={}):boolean {
 if(data.alpha)return alphaGetRestingPlan(data,names,existingReplacements,plan,options)
 const dormAgents=names.filter(name=>data.operators[name]!.room.startsWith('dorm'))
 const agents=names.filter(name=>!dormAgents.includes(name)),fia=options.fiaTargets??[]
 agents.sort((a,b)=>{
  const x=data.operators[a]!,y=data.operators[b]!
  return Number(!fia.includes(a))-Number(!fia.includes(b))||Number(['factory','train'].includes(x.currentRoom))-Number(['factory','train'].includes(y.currentRoom))||(x.currentMood(data.nowMicros)-x.lowerLimit)-(y.currentMood(data.nowMicros)-y.lowerLimit)
 })
 agents.push(...dormAgents)
 const replacements:string[]=[],next:MowerTaskPlan={}
 for(const name of agents){
  const op=data.operators[name]!
  if(!data.plan[op.room]||data.getDormByName(name))return false
  const candidate=data.replacementCandidates(op).find(candidate=>{
   const target=data.operators[candidate]!
   return !(target.currentRoom&&!target.isResting())&&!data.excludedCandidates.has(candidate)&&!options.isMasteryBusy?.(candidate)&&!existingReplacements.includes(candidate)&&!replacements.includes(candidate)&&!options.isDormReplacement?.(candidate)&&(op.room.startsWith('dorm')||target.currentRoom!==op.room)
  })
  if(candidate===undefined)return false
  if(data.adjustForRunOrders===false&&plan[op.room]&&![candidate,'Current'].includes(plan[op.room]![op.index]!))return false
  replacements.push(candidate);(next[op.room]??=Array(data.plan[op.room]!.length).fill('Current'))[op.index]=candidate
 }
 const resting=agents.filter(name=>!data.operators[name]!.workaholic&&!data.operators[name]!.room.startsWith('dorm'))
 // Selected replacements leave these physical beds in this same arrangement.
 // Reserve the complete incoming group before committing any changes.
 let departing:Set<string>|undefined
 if(data.adjustForRunOrders===false){
  departing=new Set()
  const selected=new Set([...existingReplacements,...replacements])
  for(const [room,row] of Object.entries({...plan,...next})){
   for(let index=0;index<row.length;index++){
    // A committed destination wins, exactly as in the merge below.
    const committed=plan[room]?.[index]
    const name=committed&&committed!=='Current'?committed:next[room]?.[index]??'Current'
    const target=data.operators[name]
    if(selected.has(name)&&target&&(target.currentRoom!==room||target.currentIndex!==index))departing.add(name)
   }
  }
 }
 if(mowerAssignDormGroup(data,resting,undefined,departing)===undefined)return false
 existingReplacements.push(...replacements)
 for(const [room,names] of Object.entries(next)){
  if(!plan[room]){plan[room]=names;continue}
  for(const [index,name] of names.entries())if(plan[room]![index]==='Current'&&name!=='Current')plan[room]![index]=name
 }
 return true
}
function clonePlan(plan:MowerTaskPlan):MowerTaskPlan {
 const out:MowerTaskPlan={}
 for(const room in plan)out[room]=plan[room]!.slice()
 return out
}
function hasOwnKeys(obj:Record<string,unknown>):boolean {
 for(const _ in obj)return true
 return false
}
function alphaGetRestingPlan(data:MowerSchedulingData,names:readonly string[],existing:string[],plan:MowerTaskPlan,options:MowerRestingOptions,requestGroup?:string):boolean{
 const reservedProduct=data.reservedProductReplacements,reservedNames=options.reservedNames
 const hasResProd=reservedProduct.size>0,hasResNames=!!reservedNames?.size
 if(hasResProd||hasResNames){
  for(let i=0;i<names.length;i++){const name=names[i]!;if((hasResProd&&reservedProduct.has(name))||(hasResNames&&reservedNames!.has(name)))return false}
 }
 if(mowerWorkingReplacementBlocked(data,names,plan))return false
 const planHasKeys=hasOwnKeys(plan)
 const transitions=planHasKeys?mowerArrangementGroupTransitions(data,plan):{}
 const dOps=data.operators,dPlan=data.plan
 const checkSlots=data.reservedProductBeds.size||options.reservedSlots?.size
 const forcedWork=mowerForcedWorkGroups(data)
 for(let i=0;i<names.length;i++){
  const op=dOps[names[i]!]!
  if(checkSlots){
   const slot=alphaPosition(op.room,op.index)
   if(data.reservedProductBeds.has(slot)||options.reservedSlots?.has(slot))return false
  }
  if(op.group&&data.isGroupShiftAnchor(op)){
   if(requestGroup!==undefined){
    if(op.group!==requestGroup)continue
   }else if(options.requestNames){
    if(!options.requestNames.some(name=>dOps[name]?.group===op.group&&data.isGroupShiftAnchor(dOps[name]!)))continue
   }else if(op.shiftGroup&&names.some(name=>{
    // Legacy callers may pass the already expanded members of a single group.
    const owner=dOps[name]!
    return owner.group!==op.shiftGroup&&mowerCoversWorkingPost(data,owner,op.name)
   }))continue
   if(forcedWork.has(op.group))return false
   transitions[op.group]=true
  }
 }
 let shared:MowerOperatorState[]|undefined
 if(data.hasMultiGroup()){
  const ops=data._roleList('multi')
  for(let i=0;i<ops.length;i++){const op=ops[i]!;if(op.multiGroup)(shared??=[]).push(op)}
 }
 const previousState=data.groupShiftState,previousFull=data.groupRecoveryFullMembers,previousReturn=data.groupRecoveryReturnMicros
 let previousBindings:{op:MowerOperatorState;group:string;replacement:string[]}[]|undefined
 let shiftedShared=false
 if(shared){
  for(let i=0;i<shared.length;i++){
   if(shared[i]!.groupBindings.some(binding=>binding.group in transitions)){shiftedShared=true;break}
  }
  if(shiftedShared){
   previousBindings=shared.map(op=>({op,group:op.group,replacement:op.replacement}))
  }
 }
 try {
  if(shiftedShared){
   // A hypothetical transition may drop a group's full-rest requirements and return time.
   data.groupShiftState={...previousState}
   data.groupRecoveryFullMembers={...previousFull}
   data.groupRecoveryReturnMicros={...previousReturn}
   commitMowerGroupShifts(data,transitions)
  }
  const fia=options.fiaTargets??[]
  const agents=names.slice()
  // Preserve both the admitted member and the cover already working their position.
  let alreadyResting:Set<string>|undefined
  for(const name of agents){
   const op=dOps[name]!
   if(!op.multiGroup&&op.isResting()&&data.getDormByName(name))(alreadyResting??=new Set()).add(name)
  }
  if(agents.length>1){
   const now=data.nowMicros
   agents.sort((a,b)=>{
    const x=dOps[a]!,y=dOps[b]!
    return Number(x.room.startsWith('dorm'))-Number(y.room.startsWith('dorm'))||Number(!fia.includes(a))-Number(!fia.includes(b))||Number(x.currentRoom==='factory'||x.currentRoom==='train')-Number(y.currentRoom==='factory'||y.currentRoom==='train')||(x.currentMood(now)-x.lowerLimit)-(y.currentMood(now)-y.lowerLimit)
   })
  }
  const choices:Record<string,string[]>={},next:MowerTaskPlan={}
  let nextHasKeys=false
  let supersededCovers:Set<string>|undefined
  if(shared){
   for(let i=0;i<shared.length;i++){
    const op=shared[i]!
    const previous=plan[op.room]?.[op.index]
    if(previous&&op.groupBindings.some(binding=>binding.group in transitions)&&!mowerSharedReplacements(op,mowerRestingBindingGroups(data,op,transitions)).includes(previous)){
     (supersededCovers??=new Set()).add(previous)
    }
   }
  }
  const excl=data.excludedCandidates,hasExcl=excl.size>0
  const isMasteryBusy=options.isMasteryBusy,isDormReplacement=options.isDormReplacement
  const existingLen=existing.length
  for(let i=0;i<agents.length;i++){
   const name=agents[i]!,op=dOps[name]!
   const opRoomPlan=dPlan[op.room]
   if(!opRoomPlan)return false
   if(alreadyResting?.has(name))continue
   const restBindingGroups=op.multiGroup?mowerRestingBindingGroups(data,op,transitions):undefined
   let candidates=op
   if(op.multiGroup){candidates=op.clone();candidates.replacement=mowerSharedReplacements(op,restBindingGroups!)}
   const isDormRoom=op.room.charCodeAt(0)===100&&op.room.startsWith('dorm')
   if(isDormRoom&&op.group&&candidates.replacement.includes('Free')){
    let resident:string|undefined
    if(op.multiGroup){
     const dorms=data.dorms
     for(let d=0;d<dorms.length;d++){const b=dorms[d]!;if(b.position[0]===op.room&&b.position[1]===op.index){resident=b.name;break}}
    }
    ;(next[op.room]??=Array(opRoomPlan.length).fill('Current'))[op.index]=resident&&resident!==op.name?resident:'Free'
    nextHasKeys=true
    continue
   }
   const planSlot=planHasKeys?plan[op.room]?.[op.index]:undefined
   const rawCandidates=data.replacementCandidates(candidates)
   const filtered:string[]=[]
   for(let j=0;j<rawCandidates.length;j++){
    const n=rawCandidates[j]!,target=dOps[n]
    if(!target||alreadyResting?.has(n))continue
    const inSlot=target.currentRoom===op.room&&target.currentIndex===op.index
    const sameGroup=op.multiGroup?restBindingGroups!.some(group=>mowerSameGroupPrimaryReplacement(data,op,n,group)):mowerSameGroupPrimaryReplacement(data,op,n)
    const departing=sameGroup&&agents.includes(n)&&target.currentRoom===target.room&&target.currentIndex===target.index
    if((!target.currentRoom||target.isResting()||inSlot||departing)&&(isDormRoom||inSlot||!data.replacementExhausted(n,candidates))&&!(hasExcl&&excl.has(n))&&!(hasResNames&&reservedNames!.has(n))&&!(hasResProd&&reservedProduct.has(n))&&!isMasteryBusy?.(n)&&(!(existingLen>0&&existing.includes(n))||supersededCovers?.has(n)||planSlot===n)&&(!isDormReplacement?.(n)||inSlot||departing)&&(isDormRoom||target.currentRoom!==op.room||sameGroup&&agents.includes(n)||inSlot))filtered.push(n)
   }
   choices[name]=filtered
  }
  let match=mowerMatchReplacements(choices);if(!match)return false
  const working:string[]=[]
  for(let i=0;i<agents.length;i++){
   const name=agents[i]!,op=dOps[name]!
   if(!op.workaholic&&!(op.room.charCodeAt(0)===100&&op.room.startsWith('dorm')))working.push(name)
  }
  let queuedAdmissions:Map<string,string>|undefined
  const tasks=options.tasks
  if(tasks&&tasks.length){
   let relevant:MowerTask[]|undefined
   for(let i=0;i<tasks.length;i++){const t=tasks[i]!;if(t.type===T.SHIFT_OFF||t.retainsExecution)(relevant??=[]).push(t)}
   if(relevant){
    if(relevant.length>1)relevant.sort((a,b)=>a.timeMicros-b.timeMicros)
    for(let i=0;i<relevant.length;i++){
     const taskPlan=relevant[i]!.plan
     for(const room in taskPlan){
      if(room.charCodeAt(0)!==100||!room.startsWith('dorm'))continue
      const row=taskPlan[room]!,planLen=dPlan[room]?.length??0
      const limit=row.length<planLen?row.length:planLen
      for(let index=0;index<limit;index++){
       const name=row[index]!
       if(!dOps[name])continue
       const position=alphaPosition(room,index)
       if(!queuedAdmissions)queuedAdmissions=new Map()
       if(!queuedAdmissions.has(position))queuedAdmissions.set(position,name)
      }
     }
    }
   }
  }
  let reservedSlots:ReadonlySet<string>=options.reservedSlots??EMPTY_STRING_SET
  if(queuedAdmissions&&queuedAdmissions.size){
   const merged=new Set<string>(options.reservedSlots)
   for(const pos of queuedAdmissions.keys())merged.add(pos)
   reservedSlots=merged
  }
  if(options.dormAdmissions&&options.dormAdmissions.size){
   queuedAdmissions??=new Map()
   for(const [position,name] of options.dormAdmissions)queuedAdmissions.set(position,name)
  }
  let reservedResting:Set<string>|undefined
  if(queuedAdmissions&&queuedAdmissions.size){
   reservedResting=new Set<string>()
   for(const name of queuedAdmissions.values())reservedResting.add(name)
  }
  let activeTransitionGroups:Set<string>|undefined
  for(const group in transitions){
   if(transitions[group])(activeTransitionGroups??=new Set()).add(group)
  }
  const hasQueued=!!queuedAdmissions?.size
  let projectedAdmissions:MowerDormState[]|undefined
  let firstMatch:Record<string,string>|undefined
  for(let attempt=0;attempt<2;attempt++){
   if(attempt){
    if(!working.length)break
    let anyWorkingChoice=false
    for(const k in choices){
     const arr=choices[k]!
     for(let j=0;j<arr.length;j++){if(working.includes(arr[j]!)){anyWorkingChoice=true;break}}
     if(anyWorkingChoice)break
    }
    if(!anyWorkingChoice)break
    match=mowerMatchReplacements(choices,false,working)
    if(!match)return false
    let sameAsFirst=true
    for(const k in match){if(match[k]!==firstMatch![k]){sameAsFirst=false;break}}
    if(sameAsFirst)break
   }else{
    firstMatch=match
   }
   const attemptPlan=nextHasKeys?clonePlan(next):{}
   for(const name in match){const op=dOps[name]!;(attemptPlan[op.room]??=Array(dPlan[op.room]!.length).fill('Current'))[op.index]=match[name]!}
   let combined:MowerTaskPlan
   if(!planHasKeys&&!shared&&!hasQueued){
    combined=attemptPlan
   }else{
    combined=planHasKeys?clonePlan(plan):{}
    for(const room in attemptPlan){
     const row=attemptPlan[room]!,target=combined[room]??=Array(dPlan[room]!.length).fill('Current')
     for(let index=0;index<row.length;index++){const name=row[index]!;if(name!=='Current')target[index]=name}
    }
   }
   if(shared||activeTransitionGroups){
    if(!normalizeMowerSharedArrangement(data,combined,transitions))return false
    if(shared)Object.assign(attemptPlan,combined)
   }
   const resting:string[]=[]
   if(working.length){
    for(let i=0;i<working.length;i++){
     const name=working[i]!
     if((reservedResting&&reservedResting.has(name))||data.getDormByName(name))continue
     let assigned=false
     for(const room in attemptPlan){if(attemptPlan[room]!.includes(name)){assigned=true;break}}
     if(!assigned)resting.push(name)
    }
   }
   if(!resting.length){
    projectedAdmissions=[]
    Object.assign(next,attemptPlan)
    break
   }
   // Selected covers leave in a projection so a failed first matching cannot move real beds.
   const allocation=(shared||combined===attemptPlan)&&hasQueued?clonePlan(combined):shared?clonePlan(combined):combined
   if(hasQueued){
    for(const [position,name] of queuedAdmissions!){
     const sep=position.indexOf('\0'),room=position.slice(0,sep),idx=Number(position.slice(sep+1))
     const row=allocation[room]??=Array(dPlan[room]!.length).fill('Current')
     if(row[idx]==='Current'||row[idx]==='Free')row[idx]=name
    }
   }
   if(!shared){
    let requiredCount=0,minReqTier=7,impossibleReq=false
    for(let i=0;i<resting.length;i++){
     const rName=resting[i]!,rOp=dOps[rName]!
     if(data.restMoodComplete(rName)||data.canStandby(rOp))continue
     const rt=alphaRestingTier(data,rName)
     if(rt===7){impossibleReq=true;break}
     requiredCount++
     if(rt<minReqTier)minReqTier=rt
    }
    if(impossibleReq)continue
    if(requiredCount>0){
     const dorms=data.dorms,hasResSlots=reservedSlots.size>0
     let maxPossibleBeds=0
     for(let i=0;i<dorms.length;i++){
      const b=dorms[i]!,br=b.position[0],bi=b.position[1]
      const nativeSlot=dPlan[br]?.[bi]
      if(nativeSlot!=='Free'&&!b.autoFree)continue
      if(hasResSlots&&reservedSlots.has(alphaPosition(br,bi)))continue
      if(b.autoFree||!b.name){if(++maxPossibleBeds>=requiredCount)break;continue}
      const resName=b.name,resOp=dOps[resName]
      if(!resOp||resOp.currentRoom!==br||resOp.currentIndex!==bi||data.currentOperator(br,bi)!==resOp){if(++maxPossibleBeds>=requiredCount)break;continue}
      const allocBedSlot=allocation[br]?.[bi]
      if(allocBedSlot&&allocBedSlot!=='Current'&&allocBedSlot!==resName){if(++maxPossibleBeds>=requiredCount)break;continue}
      let movedInAlloc=false
      for(const room in allocation){
       const row=allocation[room]!
       for(let k=0;k<row.length;k++){if(row[k]===resName){movedInAlloc=true;break}}
       if(movedInAlloc)break
      }
      if(movedInAlloc){if(++maxPossibleBeds>=requiredCount)break;continue}
      if(data.freeRoomExcluded(resName))continue
      const resTier=alphaRestingTier(data,resName)
      if(resTier<=3)continue
      if(resTier===7||(minReqTier>=resTier&&!alphaFullDormFiller(data,resName)))continue
      if(++maxPossibleBeds>=requiredCount)break
     }
     if(maxPossibleBeds<requiredCount)continue
    }
   }
   projectedAdmissions=shared||hasQueued?undefined:tryMowerPriorityDormAdmissions(data,resting,allocation,reservedSlots)
   if(!projectedAdmissions){
    const projected=projectMowerArrangements(data,[allocation])
    projectedAdmissions=mowerAssignDormGroup(projected,resting,activeTransitionGroups,undefined,allocation,reservedSlots)
   }
   if(projectedAdmissions!==undefined){Object.assign(next,attemptPlan);break}
  }
  if(projectedAdmissions===undefined)return false
  for(let i=0;i<projectedAdmissions.length;i++){
   const bed=projectedAdmissions[i]!,br=bed.position[0],bi=bed.position[1]
   for(let j=0;j<data.dorms.length;j++){
    const actual=data.dorms[j]!
    if(actual.position[0]===br&&actual.position[1]===bi){
     actual.name=bed.name;actual.timeMicros=bed.timeMicros
     if(options.dormAdmissions)options.dormAdmissions.set(alphaPosition(br,bi),bed.name)
     break
    }
   }
  }
  if(supersededCovers){
   const nextExisting=new Set<string>()
   for(let i=0;i<existing.length;i++){const n=existing[i]!;if(!supersededCovers.has(n))nextExisting.add(n)}
   for(const k in match)nextExisting.add(match[k]!)
   existing.length=0
   for(const n of nextExisting)existing.push(n)
  }else{
   for(const k in match){const v=match[k]!;if(!existing.includes(v))existing.push(v)}
  }
  for(const room in next){
   const row=next[room]!
   if(!plan[room]){plan[room]=row;continue}
   const target=plan[room]!,planRow=dPlan[room]
   for(let index=0;index<row.length;index++){
    const name=row[index]!
    if(name!=='Current'&&(target[index]==='Current'||dOps[planRow?.[index]??'']?.multiGroup))target[index]=name
   }
  }
  return true
 }finally{
  if(shiftedShared){
   data.groupShiftState=previousState
   data.groupRecoveryFullMembers=previousFull
   data.groupRecoveryReturnMicros=previousReturn
   for(let i=0;i<previousBindings!.length;i++){const b=previousBindings![i]!;b.op.group=b.group;b.op.replacement=b.replacement}
  }
 }
}
export function mowerResting(data:MowerSchedulingData,queue:MowerTaskQueue,options:MowerRestingOptions={}):MowerTaskPlan {
 return resting(data,queue,options,false)
}
function highRestingOperator(data:MowerSchedulingData,op:MowerOperatorState):boolean {
 return op.isHigh()&&!op.room.startsWith('dorm')&&!(op.group&&data.canStandby(op))&&(op.hasNormalShift||op.independentRest)
}
function ordinaryRestAllowed(op:MowerOperatorState,mastery:boolean):boolean {
 return !op.workaholic&&!op.isResting()&&!op.exhaustRequire&&op.currentRoom!=='factory'&&op.room!=='factory'&&!(mastery&&(op.room==='train'||op.currentRoom==='train'))
}
function atRestThreshold(op:MowerOperatorState,mood:number,policy:MowerSchedulingData['policy']):boolean {
 if(op.customMoodLimit?mood>=op.upperLimit:op.upperLimit-mood<2)return false
 const threshold=(op.upperLimit-op.lowerLimit)*restingThresholdFor(op,policy)+op.lowerLimit
 return mood<=(op.customMoodLimit?threshold:Math.floor(threshold))
}
/** Workers ahead of a request can close ordinary or workshop admissions even
 * when they are not themselves eligible. Keep that whole prefix and every tie.
 * Public callers and a pending metadata pass can still change the limits. */
function lastOrdinaryRequestGap(data:MowerSchedulingData,mastery:boolean,metadataPrepared:boolean):number|undefined {
 const indices=data._ordinaryRoster()?.rest,ops=data.operatorList()
 if(indices){
  let last:number|undefined
  for(let i=0;i<indices.length;i++){
   const op=ops[indices[i]!]!
   if(op.isResting()||op.currentRoom==='factory'||mastery&&(op.room==='train'||op.currentRoom==='train'))continue
   const mood=mowerDormCandidateMoodForOp(data,op)
   if(mood===undefined||!atRestThreshold(op,mood,data.policy))continue
   if(!metadataPrepared)return Infinity
   const gap=mood-op.lowerLimit
   if(last===undefined||gap>last)last=gap
  }
  return last
 }
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(!highRestingOperator(data,op)||!ordinaryRestAllowed(op,mastery))continue
  const mood=mowerDormCandidateMoodForOp(data,op)
  if(mood!==undefined&&atRestThreshold(op,mood,data.policy))return Infinity
 }
 return undefined
}
function resting(data:MowerSchedulingData,queue:MowerTaskQueue,options:MowerRestingOptions,metadataPrepared:boolean):MowerTaskPlan {
 if(data.policy.experimentalDormLogic)throw new Error('Experimental ordinary resting requires its source port')
 const lastGap=data.alpha?lastOrdinaryRequestGap(data,!!options.hasActiveMastery,metadataPrepared):Infinity
 if(lastGap===undefined){
  if(!metadataPrepared)planMowerMetadata(data,queue,options.dependencyReturn)
  return {}
 }
 return rankResting(data,queue,options,metadataPrepared,data.alpha?data._roleList('workers'):data.operatorList(),lastGap)
}
function rankResting(data:MowerSchedulingData,queue:MowerTaskQueue,options:MowerRestingOptions,metadataPrepared:boolean,ops:readonly MowerOperatorState[],lastGap:number):MowerTaskPlan {
 const now=data.nowMicros
 if(data.alpha){
  const hasActiveMastery=!!options.hasActiveMastery,policy=data.policy,owned=data._isPrivateRoster()
  const highOps:{op:MowerOperatorState;mood:number}[]=[]
  for(let i=0;i<ops.length;i++){
   const op=ops[i]!
   if(!highRestingOperator(data,op))continue
   const mood=owned?mowerDormCandidateMoodForOp(data,op):mowerDormCandidateMood(data,op.name)
   // Unknown observations always sorted last and never participated in capacity.
   if(mood!==undefined&&(lastGap===Infinity||!(mood-op.lowerLimit>lastGap)))highOps.push({op,mood})
  }
  // Keep the pre-metadata observation and use the post-metadata lower limit.
  if(!metadataPrepared)planMowerMetadata(data,queue,options.dependencyReturn)
  if(highOps.length>1)highOps.sort((a,b)=>(a.mood-a.op.lowerLimit)-(b.mood-b.op.lowerLimit))
  const planOptions:MowerRestingOptions={...options,dormAdmissions:new Map(),tasks:queue.tasks}
  let current=0,effective=0
  const dorms=data.dorms,gDorms=data.groupDorms,dPlan=data.plan,dOps=data.operators
  let autoFreeGroups:Set<string>|undefined
  for(let i=0;i<dorms.length;i++){
   const b=dorms[i]!
   if(data.effectiveFreeSlot(b)){
    effective++
    if(dOps[b.name]?.isHigh()&&alphaRestingTier(data,b.name)!==6)current++
   }
   if(b.autoFree){const g=dOps[dPlan[b.position[0]]?.[b.position[1]]??'']?.group;if(g)(autoFreeGroups??=new Set()).add(g)}
  }
  for(let i=0;i<gDorms.length;i++){
   const b=gDorms[i]!,g=dOps[dPlan[b.position[0]]?.[b.position[1]]??'']?.group
   if(g)(autoFreeGroups??=new Set()).add(g)
  }
  let idealVal=-1
  const atIdeal=(count:number):boolean=>{
   if(effective<=4)return count>=effective
   if(count<4)return false
   if(count>=effective)return true
   if(idealVal<0)idealVal=mowerAverageMood(data)>policy.restingThreshold*policy.rescueThreshold?4:effective
   return count>=idealVal
  }
  const ordinaryRequests:string[]=[],replacements:string[]=[],plan:MowerTaskPlan={},attempted=new Set<string>()
  const forcedWork=mowerForcedWorkGroups(data)
  let highDone=false,availHigh=-1
  // Only full-capacity requests need takeover candidates. Keep those beds in
  // original order and drop the list after a successful admission.
  let takeoverBeds:number[]|undefined
  const eligibleBeds=()=>{
   if(takeoverBeds)return takeoverBeds
   const beds:number[]=[]
   for(let j=0;j<dorms.length;j++){
    const b=dorms[j]!
    if(b.name&&data.effectiveFreeSlot(b)&&alphaRestingTier(data,b.name)>3)beds.push(j)
   }
   return takeoverBeds=beds
  }
  const hasStandbyCandidateFor=(op:MowerOperatorState):boolean=>{
   if(!op.group)return data.canStandby(op)&&mowerStandbyCandidates(data,[op.name]).size>0
   const members=data.groupReadonly(op.group)
   let anyStandby=false
   for(let j=0;j<members.length;j++){if(data.canStandby(dOps[members[j]!]!)){anyStandby=true;break}}
   return anyStandby&&mowerStandbyCandidates(data,members.slice()).size>0
  }
  const hasTakeoverException=(op:MowerOperatorState):boolean=>{
   if(op.group&&autoFreeGroups&&autoFreeGroups.has(op.group))return true
   if(hasStandbyCandidateFor(op))return true
   if(alphaRestingTier(data,op.name)<=2){
    const beds=eligibleBeds()
    for(let j=0;j<beds.length;j++)if(alphaSlotTakable(data,dorms[beds[j]!]!,op.name))return true
   }
   return false
  }
  let exhaustGroups:Set<string>|undefined
  const returningSet=options.returning,hasReturning=!!returningSet?.size
  const returningGroupsSet=options.returningGroups,hasReturningGroups=!!returningGroupsSet?.size
  let returningMemberGroups:Set<string>|undefined
  if(hasReturning){
   for(const n of returningSet!){
    const g=dOps[n]?.group
    if(g)(returningMemberGroups??=new Set()).add(g)
   }
  }
  const reservedProd=data.reservedProductReplacements,hasResProd=reservedProd.size>0
  for(let i=0;i<highOps.length;i++){
   const {op,mood}=highOps[i]!
   if(op.group&&forcedWork.has(op.group))continue
   if((hasResProd&&reservedProd.has(op.name))||(hasReturning&&returningSet!.has(op.name))||(hasReturningGroups&&returningGroupsSet!.has(op.group))||(returningMemberGroups&&op.group&&returningMemberGroups.has(op.group))||replacements.includes(op.name))continue
   if(alphaDormExcluded(data,op.name))continue
   const thresholdPassed=ordinaryRestAllowed(op,hasActiveMastery)&&atRestThreshold(op,mood,policy)
   if(!op.workshop){
    if(highDone){
     if(!thresholdPassed||data.isStandby(op.name)||(op.independentRest&&mowerRestingBindingGroups(data,op).length))continue
     if(op.group&&(attempted.has(op.group)||(exhaustGroups??=mowerExhaustGroups(data)).has(op.group)))continue
     if(!hasTakeoverException(op))continue
    }else if(atIdeal(current+replacements.length)&&(availHigh>=0?availHigh:(availHigh=mowerAvailableFree(data)))===0){
     if(!hasTakeoverException(op)){highDone=true;continue}
     if(!thresholdPassed||data.isStandby(op.name)||(op.independentRest&&mowerRestingBindingGroups(data,op).length))continue
    }else{
     if(!thresholdPassed||data.isStandby(op.name)||(op.independentRest&&mowerRestingBindingGroups(data,op).length))continue
    }
   }else{
    if(mowerAvailableFree(data,'low')===0)break
    if(!thresholdPassed||data.isStandby(op.name)||(op.independentRest&&mowerRestingBindingGroups(data,op).length))continue
   }
   if(op.group&&(exhaustGroups??=mowerExhaustGroups(data)).has(op.group))continue
   if(op.group){if(attempted.has(op.group))continue;attempted.add(op.group)}
   const membersRo=op.group?data.shiftGroupMembersReadonly(op.group):[op.name]
   if(!alphaGetRestingPlan(data,membersRo,replacements,plan,planOptions,op.group)){
    const members=membersRo.slice()
    options.onBlocked?.(members)
    let hasExhaustTask=false
    const qTasks=queue.tasks
    for(let ti=0;ti<qTasks.length;ti++){
     const t=qTasks[ti]!
     if(t.type!==T.EXHAUST_OFF)continue
     const parts=t.metadata.split(',')
     for(let m=0;m<members.length;m++){if(parts.includes(members[m]!)){hasExhaustTask=true;break}}
     if(hasExhaustTask)break
    }
    if(!hasExhaustTask){
     const task=new MowerTask({type:T.EXHAUST_OFF,metadata:op.name});task.ordinaryCoordination=true;task.coordinationRequestNames=[op.name];task.timeMicros=now;queue.tasks.push(task)
    }
   }else{availHigh=-1;takeoverBeds=undefined;ordinaryRequests.push(op.name)}
  }
  if(hasOwnKeys(plan)){const task=new MowerTask({plan,type:T.SHIFT_OFF});task.ordinaryCoordination=ordinaryRequests.length>0;task.coordinationRequestNames=ordinaryRequests;task.timeMicros=now;queue.tasks.push(task)}
  return plan
 }
 const planOptions:MowerRestingOptions={...options,dormAdmissions:new Map(),tasks:queue.tasks}
 const moods=new Map<string,number|undefined>()
 const highTotal:MowerOperatorState[]=[],lowTotal:MowerOperatorState[]=[]
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(op.room.startsWith('dorm'))continue
  if(op.isHigh()){
   if(op.group&&data.canStandby(op))continue
   moods.set(op.name,op.currentMood(now))
   highTotal.push(op)
  }else if(!op.currentRoom&&!op.room){
   if(op.group&&data.canStandby(op))continue
   moods.set(op.name,op.currentMood(now))
   lowTotal.push(op)
  }
 }
 const cmp=(a:MowerOperatorState,b:MowerOperatorState)=>{
  const ma=moods.get(a.name)!,mb=moods.get(b.name)!
  return (ma-a.lowerLimit)-(mb-b.lowerLimit)||(ma-mb)
 }
 if(highTotal.length>1)highTotal.sort(cmp)
 if(lowTotal.length>1)lowTotal.sort(cmp)
 if(!metadataPrepared)planMowerMetadata(data,queue,options.dependencyReturn)
 const current=mowerActiveHighRestingCount(data)
 let effective=0
 for(let i=0;i<data.dorms.length;i++)if(data.effectiveFreeSlot(data.dorms[i]!))effective++
 const ideal=mowerAverageMood(data)>data.policy.restingThreshold*data.policy.rescueThreshold?Math.min(4,effective):effective
 const ordinaryRequests:string[]=[],replacements:string[]=[],plan:MowerTaskPlan={},used=new Set<number>(),attempted=new Set<string>();let highDone=false
 const exhaustGroups=mowerExhaustGroups(data)
 const ordered=lowTotal.length?[...highTotal,...lowTotal]:highTotal
 for(let i=0;i<ordered.length;i++){
  const op=ordered[i]!
  const mood=moods.get(op.name)
  if(op.isHigh()&&!op.workshop){
   if(highDone){
    if(!mowerStandbyCandidates(data,op.group?data.group(op.group):[op.name]).size)continue
   }else if(current+replacements.length>=ideal){
    if(!mowerStandbyCandidates(data,op.group?data.group(op.group):[op.name]).size&&mowerAvailableFree(data)===0){highDone=true;continue}
   }
  }else if(mowerAvailableFree(data,'low')===0)break
  if(op.multiGroup&&(!op.independentRest||mowerRestingBindingGroups(data,op).length)||op.workaholic||op.isResting()||data.isStandby(op.name)||op.currentRoom==='factory'||op.room==='factory'||options.hasActiveMastery&&(op.room==='train'||op.currentRoom==='train'))continue
  if(op.restMoodLimit?mood!>=op.upperLimit:op.upperLimit-mood!<2)continue
  const threshold=(op.upperLimit-op.lowerLimit)*restingThresholdFor(op,data.policy)+op.lowerLimit
  if(op.exhaustRequire||mood!>Math.floor(threshold))continue
  if(!op.isHigh()){mowerAssignDorm(data,op.name,used);continue}
  if(op.group&&exhaustGroups.has(op.group))continue
  if(data.adjustForRunOrders===false&&op.group){if(attempted.has(op.group))continue;attempted.add(op.group)}
  const members=op.group?data.shiftGroupMembers(op.group):[op.name]
  if(!mowerGetRestingPlan(data,members.slice(),replacements,plan,planOptions)){
   options.onBlocked?.(members)
  }else ordinaryRequests.push(op.name)
 }
 if(hasOwnKeys(plan)){const task=new MowerTask({plan,type:T.SHIFT_OFF});task.ordinaryCoordination=ordinaryRequests.length>0;task.coordinationRequestNames=ordinaryRequests;task.timeMicros=now;queue.tasks.push(task)}
 return plan
}
export function mowerTryReorder(data:MowerSchedulingData,newPlan:MowerTaskPlan):MowerTaskPlan|undefined {
 if(data.alpha){
  const hasNewPlan=hasOwnKeys(newPlan)
  let active:Set<string>|undefined,inactive:Set<string>|undefined
  if(hasNewPlan){
   const assigned=new Set<string>()
   for(const room in newPlan){const row=newPlan[room]!;for(let i=0;i<row.length;i++)assigned.add(row[i]!)}
   for(let i=0;i<data.dorms.length;i++){const bed=data.dorms[i]!;if(assigned.has(bed.name))bed.reset()}
   const transitions=mowerArrangementGroupTransitions(data,newPlan)
   for(const group in transitions){
    if(transitions[group])(active??=new Set()).add(group)
    else (inactive??=new Set()).add(group)
   }
  }
  const dorms=data.dorms,dOps=data.operators
  let anyMoved=false
  for(let i=0;i<dorms.length;i++){
   const bed=dorms[i]!
   if(!bed.name||!data.effectiveFreeSlot(bed,inactive,active))continue
   const op=dOps[bed.name]!
   if(op.currentRoom!==bed.position[0]||op.currentIndex!==bed.position[1]){anyMoved=true;break}
  }
  const result:MowerTaskPlan={}
  if(anyMoved){
   const effectiveBeds:MowerDormState[]=[]
   const destinations=new Set<string>()
   for(let i=0;i<dorms.length;i++){
    const bed=dorms[i]!
    if(bed.name&&data.effectiveFreeSlot(bed,inactive,active)){
     effectiveBeds.push(bed)
     destinations.add(bed.position[0]+'\0'+bed.position[1])
    }
   }
   for(let i=0;i<effectiveBeds.length;i++){
    const bed=effectiveBeds[i]!,op=dOps[bed.name]!,[room,index]=bed.position
    if(op.currentRoom!==room||op.currentIndex!==index){
     (result[room]??=Array(data.plan[room]!.length).fill('Current'))[index]=bed.name
     if(data.dynamicDormPosition(op.currentRoom,op.currentIndex)&&!destinations.has(op.currentRoom+'\0'+op.currentIndex))(result[op.currentRoom]??=Array(data.plan[op.currentRoom]!.length).fill('Current'))[op.currentIndex]='Free'
    }
   }
  }
  if(!anyMoved&&!hasNewPlan)return result
  return alphaPrioritizeRecovery(data,result,newPlan)
 }
 if(data.policy.experimentalDormLogic)throw new Error('Experimental recovery prioritization requires its source port')
 const assigned=new Set(Object.values(newPlan).flat())
 for(const bed of data.dorms)if(assigned.has(bed.name))bed.reset()
 const dorms=data.dorms.map(b=>new MowerDormState([...b.position],b.name,b.timeMicros,b.autoFree))
 // The room picker converts full-mood non-residents to Free, so moving one by name cannot settle.
 for(const bed of dorms){const op=data.operators[bed.name];if(op&&op.mood>=op.upperLimit&&!op.room.startsWith('dorm'))bed.reset()}
 const vip=Object.keys(data.plan).filter(room=>room.startsWith('dorm')).length;if(!vip)return undefined
 const effective=dorms.map((bed,index)=>({bed,index})).filter(({bed})=>data.effectiveFreeSlot(bed)).map(({index})=>index)
 for(const [index,bed] of dorms.entries())if(!effective.includes(index))bed.reset()
 const ranking=(name:string)=>{
  const op=data.operators[name];return op?.isHigh()?op.restingPriority==='high'?'high':op.restingPriority==='standby'?'standby':'normal':'low'
 }
 const priority=data.restingPriorityNames,rank={high:priority.length,normal:priority.length+1,standby:priority.length+2,low:priority.length+3}
 const info=effective.map(index=>({name:dorms[index]!.name,time:dorms[index]!.timeMicros,index}))
 info.sort((a,b)=>{
  const p=(name:string)=>name&&priority.includes(name)?priority.indexOf(name):rank[ranking(name)]
  return p(a.name)-p(b.name)||a.index-b.index
 })
 effective.forEach((index,i)=>{dorms[index]!.name=info[i]!.name;dorms[index]!.timeMicros=info[i]!.time})
 const result:MowerTaskPlan={}
 for(const bed of dorms)if(bed.name){
  const op=data.operators[bed.name]!,[room,index]=bed.position
  if(op.currentRoom!==room||op.currentIndex!==index)(result[room]??=Array(5).fill('Current'))[index]=bed.name
 }
 return result
}
export function planMowerOrdinary(data:MowerSchedulingData,queue:MowerTaskQueue,options:MowerRestingOptions={}):MowerTaskPlan|undefined {
 let plan:MowerTaskPlan={}
 try {
  const tasks=queue.tasks
  for(let i=0;i<tasks.length;i++){const t=tasks[i]!;if(!t.executionFailure&&t.type===T.SHIFT_OFF)return undefined}
  let restoresBefore=0
  if(data.alpha){
   for(let i=0;i<tasks.length;i++)if(tasks[i]!.preferredReplacementRestore)restoresBefore++
  }
  planMowerMetadata(data,queue,options.dependencyReturn)
  let metadataPrepared=true
  if(data.alpha){
   let restoresAfter=0
   const afterTasks=queue.tasks
   for(let i=0;i<afterTasks.length;i++)if(afterTasks[i]!.preferredReplacementRestore)restoresAfter++
   if(restoresAfter>restoresBefore)metadataPrepared=false
  }
  plan=resting(data,queue,options,metadataPrepared)
 }catch(error){
  // Native plan_solver catches every Exception here except MowerExit, then reorders.
  if(error instanceof MowerExitError)throw error
  options.onException?.(error)
 }
 const reorder=mowerTryReorder(data,plan)
 if(reorder&&hasOwnKeys(reorder)){
  if(hasOwnKeys(plan)){
   for(const room in reorder){
    const names=reorder[room]!
    if(!plan[room])plan[room]=names
    else{const target=plan[room]!;for(let index=0;index<names.length;index++){const name=names[index]!;if(name!=='Current')target[index]=name}}
   }
  }else{const task=new MowerTask({plan:reorder});task.timeMicros=data.nowMicros;queue.tasks.push(task)}
 }
 return plan
}
export function mowerPlanningHasNearTask(data:MowerSchedulingData,queue:MowerTaskQueue,options:MowerTaskSchedulingOptions={}):boolean {
 const tasks=queue.tasks,len=tasks.length
 if(!len)return false
 const limit=toMowerMicros(fromMowerMicros(data.nowMicros+NEAR_TASK_MICROS))
 const ignoreRunOrders=(options.adjustForRunOrders??data.adjustForRunOrders)===false
 for(let i=0;i<len;i++){
  const task=tasks[i]!
  if(task.executionFailure)continue
  if(ignoreRunOrders&&(task.type===T.RUN_ORDER||task.type===T.REFRESH_TIME))continue
  if(task.timeMicros<limit)return true
 }
 return false
}
