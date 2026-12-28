// Shared group followers and fixed-primary swaps, Mower alpha ab0a4e5 (MIT).
import type {MowerSchedulingData} from './mowerSchedulingData'
import type {MowerOperatorState} from './mowerOperatorState'
import type {MowerTaskPlan} from './mowerTaskQueue'
import {alphaPosition} from './mowerDormPolicy'

const EMPTY_STRING_SET:ReadonlySet<string>=new Set()
export type MowerGroupTransitions=Record<string,boolean>
/** Native augmenting-path matching retains feasible earlier preferences. */
export function mowerMatchReplacements(options:Record<string,string[]>,allowPartial=false,preferred:Iterable<string>=[]):Record<string,string>|undefined{
 const owners=new Map<string,string>()
 const ownedNames=new Set<string>()
 const hasPreferred=Array.isArray(preferred)?preferred.length>0:true
 if(hasPreferred){
  const preferredNames=preferred instanceof Set?preferred:new Set(preferred)
  if(preferredNames.size){
   const filtered:Record<string,string[]>={}
   for(const name in options){
    const covers=options[name]!,kept:string[]=[]
    for(let i=0;i<covers.length;i++){const c=covers[i]!;if(preferredNames.has(c))kept.push(c)}
    filtered[name]=kept
   }
   const seed=mowerMatchReplacements(filtered,true)
   if(seed)for(const name in seed){owners.set(seed[name]!,name);ownedNames.add(name)}
  }
 }
 const reserve=(name:string,seen:Set<string>):boolean=>{
  const covers=options[name]!
  for(let i=0;i<covers.length;i++){const cover=covers[i]!;if(!owners.has(cover)){owners.set(cover,name);return true}}
  for(let i=0;i<covers.length;i++){const cover=covers[i]!;if(seen.has(cover))continue;seen.add(cover);if(reserve(owners.get(cover)!,seen)){owners.set(cover,name);return true}}
  return false
 }
 for(const name in options){
  if(ownedNames.has(name))continue
  if(reserve(name,new Set()))ownedNames.add(name)
  else if(!allowPartial)return undefined
 }
 const result:Record<string,string>={}
 for(const [cover,name] of owners)result[name]=cover
 return result
}
export function mowerArrangementGroupTransitions(data:MowerSchedulingData,plan:MowerTaskPlan):MowerGroupTransitions {
 const transitions:MowerGroupTransitions={}
 const ops=data.operators,dataPlan=data.plan
 for(const room in plan){
  const row=plan[room]!,planRow=dataPlan[room]
  if(!planRow)continue
  for(let index=0;index<row.length;index++){
   const name=row[index]!
   if(name===''||name==='Current'||name==='Free')continue
   const planName=planRow[index]
   if(!planName)continue
   const op=ops[planName]
   if(!op||!op.group||!data.isGroupShiftAnchor(op))continue
   if(op.shiftGroup){
    // Swapping into another group's post does not start this worker's
    // own recovery, even when both bindings use the same cover.
    if(name===op.name&&!data.groupIsResting(op.group))continue
    if(mowerWorkingReplacementBlocked(data,[op.name],plan))continue
   }
   if(name===op.name)transitions[op.group]=false
   else if(op.replacement.includes(name))transitions[op.group]??=true
  }
 }
 return transitions
}
export function mowerRestingBindingGroups(data:MowerSchedulingData,op:MowerOperatorState,transitions:MowerGroupTransitions={}):string[]{
 const bindings=op.groupBindings,out:string[]=[]
 for(let i=0;i<bindings.length;i++){
  const g=bindings[i]!.group
  if(g&&(transitions[g]??data.groupIsResting(g)))out.push(g)
 }
 return out
}
export function mowerSharedReplacements(op:MowerOperatorState,groups:string[]):string[]{
 if(!groups.length)return op.replacement.slice()
 const first=op.replacementsForGroup(groups[0]!)
 if(groups.length===1)return first.slice()
 const out:string[]=[]
 for(let i=0;i<first.length;i++){
  const name=first[i]!
  let all=true
  for(let j=1;j<groups.length;j++){if(!op.replacementsForGroup(groups[j]!).includes(name)){all=false;break}}
  if(all)out.push(name)
 }
 return out
}
export function mowerSameGroupPrimaryReplacement(data:MowerSchedulingData,op:MowerOperatorState,name:string,group=op.group):boolean {
 const cover=data.operators[name]
 return !!group&&op.name!==name&&op.isHigh()&&!!cover?.isHigh()&&(cover.multiGroup?cover.groupBindings.some(binding=>binding.group===group):cover.group===group)&&op.replacementsForGroup(group).includes(name)
}
export function commitMowerGroupShifts(data:MowerSchedulingData,transitions:MowerGroupTransitions):void {
 const groups=data._bindingGroups(),ops=groups?data._roleList('multi'):data.operatorList(),shiftState=data.groupShiftState
 let multiOps:MowerOperatorState[]|undefined
 if(groups){
  for(let i=0;i<groups.length;i++){
   const g=groups[i]!
   if(shiftState[g]===undefined)shiftState[g]=data.groupIsResting(g)
  }
 }else for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(op.multiGroup){
   (multiOps??=[]).push(op)
   const bindings=op.groupBindings
   for(let j=0;j<bindings.length;j++){
    const g=bindings[j]!.group
    if(g&&shiftState[g]===undefined)shiftState[g]=data.groupIsResting(g)
   }
  }else{
   const g=op.group
   if(g&&shiftState[g]===undefined)shiftState[g]=data.groupIsResting(g)
  }
 }
 for(const group in transitions){
  const resting=transitions[group]!
  if(shiftState[group]!==resting){delete data.groupRecoveryFullMembers[group];delete data.groupRecoveryReturnMicros[group]}
  shiftState[group]=resting
 }
 const shared=groups?ops:multiOps
 if(shared){
  for(let i=0;i<shared.length;i++){
   const op=shared[i]!
   if(op.independentRest){op.group='';op.replacement=op.replacementsForGroup('').slice();continue}
   if(op.shiftGroup)continue
   const resting=mowerRestingBindingGroups(data,op)
   if(resting.length){op.group=resting.includes(op.group)?op.group:resting[0]!;op.replacement=op.replacementsForGroup(op.group).slice()}
  }
 }
}
// A borrowed worker can itself be the owner of another borrowed worker's post.
// Look at the assignment's binding, even when the owner normally rests elsewhere.
export function mowerCoversWorkingPost(data:MowerSchedulingData,owner:MowerOperatorState,name:string):boolean {
 return owner.multiGroup
  ?owner.groupBindings.some(binding=>mowerSameGroupPrimaryReplacement(data,owner,name,binding.group))
  :mowerSameGroupPrimaryReplacement(data,owner,name)
}
/** A primary covering another group's working slot cannot leave until that slot is released. */
export function mowerWorkingReplacementBlocked(data:MowerSchedulingData,names:Iterable<string>,plan:MowerTaskPlan={}):boolean {
 const departing=names instanceof Set?names:new Set(names)
 if(!departing.size)return false
 const ops=data.operators,dataPlan=data.plan
 for(const room in plan){
  if(room.startsWith('dorm'))continue
  const row=plan[room]!
  for(let index=0;index<row.length;index++){
   const name=row[index]!
   if(!departing.has(name)||!ops[name]?.shiftGroup)continue
   const owner=ops[dataPlan[room]?.[index]??'']
   if(owner&&!departing.has(owner.name)&&mowerCoversWorkingPost(data,owner,name))return true
  }
 }
 for(const name of departing){
  const op=ops[name];if(!op||!op.currentRoom||op.isResting()||op.currentRoom===op.room&&op.currentIndex===op.index)continue
  const target=plan[op.currentRoom]?.[op.currentIndex]
  if(target&&target!=='Current'&&target!==name)continue
  const ownerName=dataPlan[op.currentRoom]?.[op.currentIndex]
  const owner=ownerName?ops[ownerName]:undefined
  if(owner&&!departing.has(owner.name)&&mowerCoversWorkingPost(data,owner,name))return true
 }
 return false
}
/** Mutates only the caller's plan, and only after every shared cover has a matching. */
export function normalizeMowerSharedArrangement(data:MowerSchedulingData,plan:MowerTaskPlan,transitions=mowerArrangementGroupTransitions(data,plan),explicitSlots:ReadonlySet<string>=EMPTY_STRING_SET):boolean {
 let shifting:string[]|undefined
 for(const group in transitions){
  if(!transitions[group])continue
  const members=data.shiftGroupMembersReadonly(group)
  if(members.length){
   if(!shifting)shifting=members.slice()
   else for(let i=0;i<members.length;i++)shifting.push(members[i]!)
  }
 }
 if(shifting&&mowerWorkingReplacementBlocked(data,shifting,plan))return false
 const ops=data._roleList('multi')
 let followers:MowerOperatorState[]|undefined
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(!op.multiGroup)continue
  if(explicitSlots.size&&explicitSlots.has(alphaPosition(op.room,op.index)))continue
  if(op.index<(plan[op.room]?.length??0)||op.groupBindings.some(binding=>binding.group in transitions)){
   (followers??=[]).push(op)
  }
 }
 if(!followers)return true
 const managed=new Set<string>()
 for(let i=0;i<followers.length;i++){const op=followers[i]!;managed.add(op.room+'\0'+op.index)}
 const reserved=new Set<string>(data.reservedProductReplacements)
 for(const name of data.excludedCandidates)reserved.add(name)
 for(const room in plan){
  const row=plan[room]!
  for(let index=0;index<row.length;index++){
   const name=row[index]!
   if(name!==''&&name!=='Current'&&name!=='Free'&&!managed.has(room+'\0'+index))reserved.add(name)
  }
 }
 const departing=new Set<string>()
 for(let i=0;i<followers.length;i++){
  const op=followers[i]!
  if(op.currentRoom===op.room&&op.currentIndex===op.index&&mowerRestingBindingGroups(data,op,transitions).length)departing.add(op.name)
 }
 const changes:Record<string,string>={},options:Record<string,string[]>={}
 for(let i=0;i<followers.length;i++){
  const op=followers[i]!
  const groups=mowerRestingBindingGroups(data,op,transitions),target=plan[op.room]?.[op.index],actual=data.currentOperator(op.room,op.index)
  const bindingTransition=op.groupBindings.some(binding=>!!binding.group&&binding.group in transitions)
  const personalRest=op.independentRest&&(op.isResting()||!!data.getDormByName(op.name))&&(bindingTransition||target!==op.name)
  if(!groups.length&&!personalRest){if(bindingTransition)changes[op.name]=op.name;continue}
  const candidates=mowerSharedReplacements(op,groups)
  if(!candidates.length)return false
  if(candidates.includes('Free')&&op.room.startsWith('dorm')){
   let desired=target&&target!==op.name&&target!=='Current'?target:actual&&actual.name!==op.name?actual.name:'Free'
   if((!target||target===op.name||target==='Current')&&actual){
    let movedElsewhere=false
    for(const room in plan){
     const row=plan[room]!
     for(let index=0;index<row.length;index++){
      if(row[index]===actual.name&&(room!==op.room||index!==op.index)){movedElsewhere=true;break}
     }
     if(movedElsewhere)break
    }
    if(movedElsewhere)desired='Free'
   }
   if(desired!==''&&desired!=='Current'&&desired!=='Free')options[op.name]=reserved.has(desired)?[]:[desired]
   else changes[op.name]=desired
   continue
  }
  const uniqueNames=new Set<string>()
  if(actual?.name&&candidates.includes(actual.name))uniqueNames.add(actual.name)
  if(target&&candidates.includes(target))uniqueNames.add(target)
  for(let j=0;j<candidates.length;j++)uniqueNames.add(candidates[j]!)
  const opts:string[]=[]
  for(const name of uniqueNames){
   const cover=data.operators[name];if(reserved.has(name)||!cover)continue
   const released=plan[cover.currentRoom]?.[cover.currentIndex]
   let inPlan=false
   if(!departing.has(name)){
    for(const room in plan){if(plan[room]!.includes(name)){inPlan=true;break}}
   }
   if(actual?.name===name||!cover.currentRoom||cover.isResting()&&!data.dormReplacementForSlot(name,cover.currentRoom,cover.currentIndex)||!!released&&released!=='Current'&&released!==name||(departing.has(name)||inPlan)&&groups.some(group=>mowerSameGroupPrimaryReplacement(data,op,name,group)))opts.push(name)
  }
  options[op.name]=opts
 }
 const matched=mowerMatchReplacements(options);if(!matched)return false
 Object.assign(changes,matched)
 for(const name in changes){
  const target=changes[name]!
  const op=data.operators[name]!,desired=data.currentOperator(op.room,op.index)?.name===target?'Current':target
  if(desired!=='Current'||plan[op.room])(plan[op.room]??=Array(data.plan[op.room]!.length).fill('Current'))[op.index]=desired
 }
 for(const room in plan)if(plan[room]!.every(name=>name==='Current'))delete plan[room]
 return true
}
