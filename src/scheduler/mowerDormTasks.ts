import {commitMowerGroupShifts,mowerArrangementGroupTransitions,mowerRestingBindingGroups,normalizeMowerSharedArrangement} from './mowerSharedGroups'
// Port of generate_plan_by_drom and merge_release_dorm, default Mower alpha.
// Source: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
import {MOWER_TASK_TYPES as T,MowerTask,toMowerMicros,isMowerRunOrderTask,type MowerTaskPlan} from './mowerTaskQueue'
import type {MowerDormState,MowerSchedulingData} from './mowerSchedulingData'
import type {MowerTaskSchedulingOptions} from './mowerTaskScheduling'
import {projectMowerArrangements} from './mowerObservations'
import {alphaPosition,alphaRebalanceClosingDorms} from './mowerAlphaDorm'
export interface MowerDormBatch {timeMicros:number;dorms:MowerDormState[];restInFull:boolean|null}
export type MowerReturnTargets=Record<string,[string,number]>
export function mergeMowerReleaseDorm(tasks:MowerTask[],intervalMinutes:number):void {
 for(let idx=2;idx<=tasks.length;idx++){
  const index=tasks.length-idx,task=tasks[index]!;if(task.type!==T.RELEASE_DORM||task.strictMoodLimit)continue
  let lastNotRelease:MowerTask|undefined
  for(let previous=idx+1;previous<=tasks.length;previous++){const other=tasks[tasks.length-previous]!;if(other.type!==T.RELEASE_DORM&&other.timeMicros>task.timeMicros-toMowerMicros(1/60))lastNotRelease=other}
  if(lastNotRelease)continue
  const next=tasks[index+1]!;if(task.timeMicros+toMowerMicros(intervalMinutes/60)>next.timeMicros){task.timeMicros=next.timeMicros+toMowerMicros(1/3600);tasks[index]=next;tasks[index+1]=task}
 }
}
export function generateMowerDormTasks(batches:MowerDormBatch[],data:MowerSchedulingData,existingTargets:MowerReturnTargets={},pending:MowerTask[]=[]):MowerTask[] {
 if(data.alpha)return generateAlphaDormTasks(batches,data,existingTargets,pending)
 if(!batches.length)return []
 if(data.policy.experimentalDormLogic)throw new Error('Experimental deferred arrangements require their source port')
 const ordered=[...batches].sort((a,b)=>a.timeMicros-b.timeMicros),result:MowerTask[]=[],planned=new Set<string>(),now=data.nowMicros
 for(const batch of ordered){
  let time=batch.timeMicros,exhaustExists=false;const plan:MowerTaskPlan={}
  for(const bed of batch.dorms){
   if(!bed.name||!data.operators[bed.name]||planned.has(bed.name))continue
   const op=data.operators[bed.name]!;if(op.exhaustRequire)exhaustExists=true
   if(!op.isHigh()){
    if(batch.restInFull===null&&data.skipIdleDormRelease(op.name))continue
    if(!data.plan[op.currentRoom]||op.currentIndex<0||op.currentIndex>=data.plan[op.currentRoom]!.length)continue
    ;(plan[op.currentRoom]??=Array(data.plan[op.currentRoom]!.length).fill('Current'))[op.currentIndex]='Free'
   }else{
    const agents=op.group?data.group(op.group):[op.name]
    for(const agent of agents){
     const member=data.operators[agent]!;let room=member.room,index=member.index
     const old=existingTargets[agent]
     if(old){const [oldRoom,oldIndex]=old;const slots=data.plan[oldRoom];if(slots&&oldIndex<slots.length&&(!plan[oldRoom]||['Current',agent].includes(plan[oldRoom]![oldIndex]!))){const native=slots[oldIndex];if(native===agent||!batch.dorms.some(d=>d.name===native)){room=oldRoom;index=oldIndex}}}
     const slots=plan[room]??=Array(data.plan[room]!.length).fill('Current')
     if(!['Current',agent].includes(slots[index]!)){room=member.room;index=member.index;plan[room]??=Array(data.plan[room]!.length).fill('Current')}
     plan[room]![index]=agent;planned.add(agent)
    }
   }
  }
  if(!Object.keys(plan).length)continue
  // rebalance_closing_dorm_slots is an identity operation in the default branch.
  if(batch.restInFull){time=exhaustExists?Math.max(time,now):Math.max(time-toMowerMicros(8/60),now);const task=new MowerTask({plan,type:T.SHIFT_ON});task.timeMicros=time;result.push(task)}
  else{
   if(batch.restInFull===null&&!data.freeRoom)continue
   const kind=batch.restInFull===null?T.RELEASE_DORM:T.SHIFT_ON;let added=false
   for(let index=result.length-1;index>=0;index--){const other=result[index]!;if(other.timeMicros<time)break;if(other.type===kind){const task=new MowerTask({plan,type:kind});task.timeMicros=Math.max(other.timeMicros,now-toMowerMicros(1/3600));result.splice(index,0,task);added=true;break}}
   if(!added){const task=new MowerTask({plan,type:kind});task.timeMicros=Math.max(batch.restInFull===null?time:time-toMowerMicros(8/60),now-toMowerMicros(1/3600));result.push(task)}
  }
 }
 mergeMowerReleaseDorm(result,data.mergeIntervalMinutes);return result
}

function hasOwnKeys(obj:Record<string,unknown>|undefined):boolean {
 if(!obj)return false
 for(const _ in obj)return true
 return false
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
export function mowerArrangementResources(plan:MowerTaskPlan):{names:Set<string>;slots:Set<string>} {
 const names=new Set<string>(),slots=new Set<string>()
 for(const room in plan){
  const row=plan[room]!
  for(let index=0;index<row.length;index++){
   const name=row[index]!
   if(name!=='Current'){
    slots.add(alphaPosition(room,index))
    if(name!=='Free'&&name!=='')names.add(name)
   }
  }
 }
 return {names,slots}
}
export function mowerAfterPendingArrangements(plan:MowerTaskPlan,pending:MowerTask[]):number {
 if(!pending.length)return -Infinity
 const resources=mowerArrangementResources(plan)
 let max=-Infinity
 for(let i=0;i<pending.length;i++){
  const task=pending[i]!,tPlan=task.plan
  let overlaps=false
  for(const room in tPlan){
   const row=tPlan[room]!
   for(let index=0;index<row.length;index++){
    const name=row[index]!
    if(name!=='Current'){
     if(resources.slots.has(alphaPosition(room,index))||(name!=='Free'&&name!==''&&resources.names.has(name))){overlaps=true;break}
    }
   }
   if(overlaps)break
  }
  if(overlaps){const next=task.timeMicros+1_000_000;if(next>max)max=next}
 }
 return max
}
function generateAlphaDormTasks(batches:MowerDormBatch[],data:MowerSchedulingData,existing:MowerReturnTargets,pending:MowerTask[]):MowerTask[] {
 if(!batches.length)return []
 const ordered=batches.length>1?batches.slice().sort((a,b)=>a.timeMicros-b.timeMicros):batches
 let shadow:MowerSchedulingData=data,cloned=false
 const resetBedIndices=new Set<number>()
 let hasResetAutoFree=false
 let deferredTransitions:Record<string,boolean>|undefined
 const ensureShadow=()=>{
  if(cloned)return
  shadow=projectMowerArrangements(data,[])
  cloned=true
  if(resetBedIndices.size){
   for(const idx of resetBedIndices)shadow.dorms[idx]!.reset()
   resetBedIndices.clear()
  }
  if(deferredTransitions){
   commitMowerGroupShifts(shadow,deferredTransitions)
   deferredTransitions=undefined
  }
 }
 if(hasOwnKeys(data.pendingGroupTransitions))ensureShadow()
 let hasMultiOrIndep:boolean|undefined
 const dataHasMultiOrIndep=()=>{
  if(hasMultiOrIndep===undefined){
   hasMultiOrIndep=false
   const list=shadow.operatorList()
   for(let i=0;i<list.length;i++){const op=list[i]!;if(op.multiGroup||op.independentRest){hasMultiOrIndep=true;break}}
  }
  return hasMultiOrIndep
 }
 const hasExisting=hasOwnKeys(existing)
 const hasAutoFree=data.dorms.some(bed=>bed.autoFree)
 let lastNonNullIndex=-1
 for(let i=ordered.length-1;i>=0;i--){if(ordered[i]!.restInFull!==null){lastNonNullIndex=i;break}}
 const result:MowerTask[]=[],planned=new Set<string>(),now=data.nowMicros
 const add=(plan:MowerTaskPlan,type:typeof T.SHIFT_ON,time:number,metadata='')=>{const task=new MowerTask({plan,type,metadata});task.timeMicros=time;result.push(task)}
 for(let batchIdx=0;batchIdx<ordered.length;batchIdx++){
  const batch=ordered[batchIdx]!
  const plan:MowerTaskPlan={}
  let nativeReturn=!cloned&&!hasAutoFree
  const batchDorms=batch.dorms
  for(let dIdx=0;dIdx<batchDorms.length;dIdx++){
   const bed=batchDorms[dIdx]!
   // A return can be postponed by backup dependencies after personal recovery completes.
   const op=shadow.operators[bed.name];if(!bed.name||!op||batch.restInFull!==null&&planned.has(op.name))continue
   if(!op.isHigh()||batch.restInFull===null){
    nativeReturn=false
    if(batch.restInFull===null&&shadow.skipIdleDormRelease(op.name))continue
    if(!shadow.plan[op.currentRoom]||op.currentIndex<0||op.currentIndex>=shadow.plan[op.currentRoom]!.length)continue
    let projectedIdx=-1
    const sDorms=shadow.dorms
    for(let k=0;k<sDorms.length;k++){
     if((cloned||!resetBedIndices.has(k))&&sDorms[k]!.name===op.name){projectedIdx=k;break}
    }
    const projected=projectedIdx>=0?sDorms[projectedIdx]!:undefined
    // A projected return can close a temporary bed before the physical return succeeds.
    let position=projected?.position
    if(!position&&batch.restInFull===null){
     const origDorms=data.dorms
     for(let k=origDorms.length-1;k>=0;k--)if(origDorms[k]!.name===op.name){position=origDorms[k]!.position;break}
    }
    if(!position)continue
    const [room,index]=position
    if(projected){
     if(cloned)projected.reset()
     else{resetBedIndices.add(projectedIdx);if(projected.autoFree)hasResetAutoFree=true}
    }
    const row=Array(shadow.plan[room]!.length).fill('Current');row[index]='Free'
    if(batch.restInFull===null){
     if(shadow.freeRoom){const releasePlan={[room]:row};add(releasePlan,T.RELEASE_DORM,Math.max(batch.timeMicros,now-1_000_000,mowerAfterPendingArrangements(releasePlan,pending)),op.name);if(!op.isHigh())planned.add(op.name)}
     continue
    }
    ;(plan[room]??=Array(row.length).fill('Current'))[index]='Free'
   }else{
    const members=op.group?shadow.shiftGroupMembersReadonly(op.group):[op.name]
    for(let m=0;m<members.length;m++){
     const name=members[m]!
     const member=shadow.operators[name]!
     if(member.independentRest&&(name!==op.name||mowerRestingBindingGroups(shadow,member).length))continue
     let room=member.room,index=member.index
     const old=hasExisting?existing[name]:undefined
     if(old){
      const [r,i]=old,native=shadow.plan[r]?.[i]
      if(native!==undefined&&(!plan[r]||plan[r]![i]==='Current'||plan[r]![i]===name)){
       let nativeInBatch=false
       if(native!==name){for(let b=0;b<batchDorms.length;b++)if(batchDorms[b]!.name===native){nativeInBatch=true;break}}
       if(native===name||!nativeInBatch){room=r;index=i}
      }
     }
     const row=plan[room]??=Array(shadow.plan[room]!.length).fill('Current')
     if(row[index]!=='Current'&&row[index]!==name){room=member.room;index=member.index;plan[room]??=Array(shadow.plan[room]!.length).fill('Current')}
     if(shadow.plan[room]?.[index]!==name||member.name!==name)nativeReturn=false
     plan[room]![index]=name;planned.add(name)
    }
   }
  }
  if(!hasOwnKeys(plan))continue
  // A return to each primary's own position can only end shifts. Without
  // shared workers or temporary beds those transitions have no consumers.
  if(batch.restInFull!==null&&(!nativeReturn||dataHasMultiOrIndep())){
   const transitions=mowerArrangementGroupTransitions(shadow,plan)
   if(!cloned&&hasResetAutoFree&&dataHasMultiOrIndep())ensureShadow()
   if(!normalizeMowerSharedArrangement(shadow,plan,transitions))continue
   if(dataHasMultiOrIndep()){
    const opList=shadow.operatorList()
    for(let i=0;i<opList.length;i++){const op=opList[i]!;if(op.multiGroup&&mowerRestingBindingGroups(shadow,op,transitions).length)planned.delete(op.name)}
   }
   const closingAutoFree=hasClosingAutoFreeDorm(shadow,plan)
   if(closingAutoFree){
    ensureShadow()
    commitMowerGroupShifts(shadow,transitions)
    alphaRebalanceClosingDorms(shadow,plan,planned).forEach(n=>planned.add(n))
   }else if(batchIdx<lastNonNullIndex){
    if(dataHasMultiOrIndep()){
     ensureShadow()
     commitMowerGroupShifts(shadow,transitions)
    }else if(hasOwnKeys(transitions)){
     if(cloned)commitMowerGroupShifts(shadow,transitions)
     else{
      const dt=deferredTransitions??={}
      for(const g in transitions)dt[g]=transitions[g]!
     }
    }
   }
  }
  const earliest=mowerAfterPendingArrangements(plan,pending)
  if(batch.restInFull){add(plan,T.SHIFT_ON,Math.max(batch.timeMicros,now,earliest));continue}
  if(batch.restInFull===null&&!shadow.freeRoom)continue
  const type=batch.restInFull===null?T.RELEASE_DORM:T.SHIFT_ON
  let inserted=false
  for(let index=result.length-1;index>=0;index--){const next=result[index]!;if(next.timeMicros<batch.timeMicros)break;if(next.type===type){const task=new MowerTask({plan,type});task.timeMicros=Math.max(next.timeMicros,now-1_000_000,earliest);result.splice(index,0,task);inserted=true;break}}
  if(!inserted)add(plan,type,Math.max(batch.timeMicros-(batch.restInFull===null?0:toMowerMicros(8/60)),now-1_000_000,earliest))
 }
 if(result.length>1)result.sort((a,b)=>a.timeMicros-b.timeMicros)
 return result
}

function sortByTimeMicros(tasks:MowerTask[]):void {
 const len=tasks.length
 if(len<=1)return
 let sorted=true
 for(let i=1;i<len;i++){if(tasks[i-1]!.timeMicros>tasks[i]!.timeMicros){sorted=false;break}}
 if(!sorted)tasks.sort((a,b)=>a.timeMicros-b.timeMicros)
}
/** Merge only ordinary releases, keeping each resident's original identity and bed. */
export function mergeMowerAlphaReleases(tasks:MowerTask[],intervalMinutes:number,options:MowerTaskSchedulingOptions={}):void {
 if(tasks.length<=1)return
 let hasRelease=false,hasOrder=false,finite=true
 const splitOrders=options.adjustForRunOrders===false
 for(let i=0;i<tasks.length;i++){
  const t=tasks[i]!
  if(!Number.isFinite(t.timeMicros))finite=false
  if(t.type===T.RELEASE_DORM)hasRelease=true
  if(splitOrders&&isMowerRunOrderTask(t))hasOrder=true
 }
 if(!hasRelease&&!hasOrder){sortByTimeMicros(tasks);return}
 // With no releases, the two stable sorts and order partition reduce to a
 // single time ordering with ordinary tasks first on exact ties.
 if(!hasRelease&&finite){
  tasks.sort((a,b)=>a.timeMicros-b.timeMicros||Number(isMowerRunOrderTask(a))-Number(isMowerRunOrderTask(b)))
  return
 }
 const orders=hasOrder?tasks.filter(isMowerRunOrderTask):[]
 const mergeable=orders.length?tasks.filter(t=>!isMowerRunOrderTask(t)):tasks
 sortByTimeMicros(mergeable)
 if(!hasRelease){
  tasks.splice(0,tasks.length,...mergeable,...orders)
  sortByTimeMicros(tasks)
  return
 }
 const intervalMicros=toMowerMicros(intervalMinutes/60)
 const chunks:MowerTask[][]=[],rooms=new Map<string,MowerTask>();let latest:number|undefined
 const flush=()=>{if(!rooms.size)return;const chunk=[...rooms].sort(([a],[b])=>a.localeCompare(b)).map(([,task])=>task);for(let i=0;i<chunk.length;i++){const task=chunk[i]!;task.releaseStartMicros??=task.timeMicros;task.timeMicros=latest!}chunks.push(chunk);rooms.clear()}
 for(let i=mergeable.length-1;i>=0;i--){
  const task=mergeable[i]!
  let ordinary=false,room=''
  let targets:Record<string,[string,number]>|undefined
  let entries:[string,[string,number]][]|undefined
  if(task.type===T.RELEASE_DORM&&!task.strictMoodLimit&&!task.productShiftLocked){
   let roomCount=0,freeCount=0,validNames=true
   const plan=task.plan
   for(const r in plan){
    roomCount++
    if(roomCount>1)break
    room=r
    const row=plan[r]!
    for(let j=0;j<row.length;j++){
     const n=row[j]!
     if(n==='Free')freeCount++
     else if(n!=='Current'){validNames=false;break}
    }
   }
   if(roomCount===1&&validNames&&freeCount>0){
    targets=task.releaseDormTargets()
    entries=Object.entries(targets)
    ordinary=entries.length===freeCount
   }
  }
  if(!ordinary){flush();chunks.push([task]);latest=undefined;continue}
  const start=task.releaseStartMicros??task.timeMicros
  let batch=rooms.get(room),existing=batch?.releaseDormTargets()
  if(rooms.size){
   let conflict=latest!==start&&latest!-start>=intervalMicros
   if(!conflict&&existing){
    for(let e=0;e<entries!.length;e++){
     const [name,position]=entries![e]!
     if(existing[name]){conflict=true;break}
     for(const exName in existing){
      const p=existing[exName]!
      if(p[0]===position[0]&&p[1]===position[1]){conflict=true;break}
     }
     if(conflict)break
    }
   }
   if(conflict){flush();latest=undefined;batch=undefined;existing=undefined}
  }
  if(!rooms.size)latest=task.timeMicros
  if(!batch){rooms.set(room,task);continue}
  const srcRow=task.plan[room]!,dstRow=batch.plan[room]!
  for(let j=0;j<srcRow.length;j++){if(srcRow[j]==='Free')dstRow[j]='Free'}
  batch.releaseTargets={...targets!,...existing};batch.metadata=Object.keys(batch.releaseTargets).join(',');batch.releaseStartMicros=Math.min(start,batch.releaseStartMicros??batch.timeMicros)
 }
 flush()
 tasks.length=0
 for(let i=chunks.length-1;i>=0;i--){const c=chunks[i]!;for(let j=0;j<c.length;j++)tasks.push(c[j]!)}
 for(let i=0;i<orders.length;i++)tasks.push(orders[i]!)
 if(orders.length)sortByTimeMicros(tasks)
}
