import type {MowerOperatorState} from './mowerOperatorState'
import type {MowerSchedulingData} from './mowerSchedulingData'

/**
 * Only the simulator owns a stable plan. A plan switch creates new data, and
 * changed bindings or registrations invalidate its roster ordinals. Projections
 * can share ordinal lists but must read their own operators, beds and clock.
 */
export interface MowerOrdinaryRoster {
 readonly rest:readonly number[]
 readonly idle:readonly number[]
 readonly preferred:readonly number[]
 readonly correction?:{
  readonly workers:readonly number[]
  readonly residents:readonly number[]
 }
}

export function compileMowerOrdinaryRoster(data:MowerSchedulingData,ops:readonly MowerOperatorState[]):MowerOrdinaryRoster {
 const rest:number[]=[],idle:number[]=[],preferred:number[]=[]
 const workers:number[]=[],residents:number[]=[],byGroup=new Map<string,number[]>()
 let simple=true
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(!op.workaholic&&(!op.isHigh()||op.restingPriority==='standby'))idle.push(i)
  if(op.multiGroup)simple=false
  if(!op.isHigh()){
   if(op.group)simple=false
   continue
  }
  if(!op.room||op.index<0||data.plan[op.room]?.[op.index]!==op.name)simple=false
  if(op.room.startsWith('dorm')){
   if(op.group)simple=false
   residents.push(i)
   continue
  }
  if(op.multiGroup||op.replacement.length>1)preferred.push(i)
  if(!op.workaholic&&!op.exhaustRequire&&op.room!=='factory'&&!(op.group&&data.canStandby(op))&&(op.hasNormalShift||op.independentRest))rest.push(i)
  // A partial group needs full correction. Make each ordinary group contiguous
  // so that checking the posts also checks that all members are on the same shift.
  if(op.workaholic||op.restingPriority==='standby')simple=false
  if(!op.group)workers.push(i)
  else{
   let group=byGroup.get(op.group)
   if(!group){group=[];byGroup.set(op.group,group)}
   group.push(i)
  }
 }
 if(simple){
  for(const room in data.plan){
   const row=data.plan[room]!
   for(let i=0;i<row.length;i++){
    const name=row[i]!
    if(name==='Free'&&room.startsWith('dorm'))continue
    const op=data.operators[name]
    if(!name||!op?.isHigh()||op.name!==name||op.room!==room||op.index!==i)return {rest,idle,preferred}
   }
  }
  for(const members of byGroup.values())for(const i of members)workers.push(i)
  return {rest,idle,preferred,correction:{workers,residents}}
 }
 return {rest,idle,preferred}
}
