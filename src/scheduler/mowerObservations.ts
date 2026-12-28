import {mowerArrangementGroupTransitions,commitMowerGroupShifts} from './mowerSharedGroups'
// Port of default update_detail, refresh_dorm_time, correct_dorm and project_arrangements.
// Source: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
import {hasRestingMood,EMPTY_DORM_MOOD_PEERS,MowerOperatorState} from './mowerOperatorState'
import {MowerSchedulingData,type MowerDormState} from './mowerSchedulingData'
import {toMowerMicros,fromMowerMicros,roundMowerMicros,MOWER_TASK_TYPES as T,type MowerTask,type MowerTaskPlan} from './mowerTaskQueue'
const EMPTY_STRING_SET:ReadonlySet<string>=new Set()
// Reusable scratch buffers for projectMowerArrangements (non-reentrant).
const _timerNames:string[]=[]
const _timerPos:([string,number])[]=[]
const _timerTime:(number|undefined)[]=[]
/** A confirmed ordinary departure preserves a saved observation at the personal limit.
 * Source: Mower b9ec78a822099285a2e509630fce98f27afa6580 (MIT). */
export function mowerHasMeasuredDormDeparture(data:MowerSchedulingData,op:MowerOperatorState,room:string,observed:readonly string[],task?:MowerTask,confirmedPlan?:readonly string[]):boolean {
 const planned=confirmedPlan??task?.plan[room]
 return !!task?.plan[room]&&room.startsWith('dorm')&&!!planned&&planned.length===observed.length&&planned.every((name,index)=>name===observed[index])&&
  !observed.includes(op.name)&&hasRestingMood(op,data.nowMicros)&&!op.moodIsPrediction&&(op.mood>=op.upperLimit||task.strictMoodLimit&&op.restMoodLimit&&task.metadata===op.name&&(task.moodLimit===undefined||task.moodLimit===op.upperLimit))
}
/** Actual get_agent_from_room input expansion; FIA reads only explicitly passed indexes. */
export function mowerRoomReadIndexes(data:MowerSchedulingData,room:string,task?:MowerTask,requested?:readonly number[]):number[]
export function mowerRoomReadIndexes(data:MowerSchedulingData,room:string,task:MowerTask|undefined,requested:readonly number[],compact:true,automaticReads?:number):number|number[]
export function mowerRoomReadIndexes(data:MowerSchedulingData,room:string,task?:MowerTask,requested:readonly number[]=[],compact=false,automaticReads?:number):number|number[] {
 const row=data.plan[room]
 // Device observations only test membership. Keep ordered, unbounded lists for other callers.
 const indexes=compact&&(row?.length??5)<=30?undefined:[...requested]
 let mask=0
 if(!indexes)for(let i=0;i<requested.length;i++){
  const index=requested[i]!
  if(index>=0&&index<30&&Number.isInteger(index))mask|=1<<index
 }
 if(!indexes&&automaticReads!==undefined)return task?.type===T.FIAMMETTA?mask:mask|automaticReads
 if(row&&room.startsWith('dorm')&&task?.type!==T.FIAMMETTA)for(let index=0;index<row.length;index++){
  const name=row[index]!
  if(name==='Free'||data.operators[name]?.nativeName==='菲亚梅塔'){
   if(indexes)indexes.push(index)
   else mask|=1<<index
  }
 }
 return indexes?[...new Set(indexes)]:mask
}
export function shouldMowerReadMood(data:MowerSchedulingData,name:string,room:string,index:number,indexes:number[]|boolean,task?:MowerTask,firstTask?:MowerTask):boolean {
 const op=data.operators[name]!
 const requested=typeof indexes==='boolean'?indexes:indexes.includes(index)
 if(room.startsWith('dorm')&&task?.type===T.FIAMMETTA)return (op.nativeName==='菲亚梅塔'||task.metadata===name)&&requested
 return op.needToRefresh(data.nowMicros,2,room)||firstTask?.type===T.SHIFT_ON||requested
}
/** The native SQLite decorator discards the inner return when update_time is false. */
export function mowerUpdateDetail(data:MowerSchedulingData,name:string,mood:number,room:string,index:number,updateTime=false,trueExhaustRooms:ReadonlySet<string>=EMPTY_STRING_SET,onRoomChanged?:(op:MowerOperatorState,startedWorking:boolean)=>void,fixedBed?:MowerDormState|null):number|undefined {
 const op=data.operators[name]!
 data.syncOperatorRegistration(op)
 const alpha=data.alpha
 const oldRoom=op.currentRoom,oldIndex=op.currentIndex
 const roomChanged=oldRoom!==room,indexChanged=oldIndex!==index
 if(alpha&&(updateTime||roomChanged||indexChanged)&&data.dormMoodEstimates.size>0)data.dormMoodEstimates.delete(name)
 const wasResting=oldRoom.charCodeAt(0)===100&&oldRoom.startsWith('dorm')
 // A compiled slot describes the destination only. Always resolve a
 // different origin before changing the operator's room or index.
 const previousBed=wasResting?(!roomChanged&&!indexChanged&&fixedBed!==undefined?fixedBed:data.getDormByName(name)?.[1]):undefined
 // Clearing an automatic bed can change its own eligibility. Without a
 // move or that reset, bed selection depends only on unchanged positions
 // and group bindings; an ordinary read needs one lookup, even for keepers.
 const sameBed=!roomChanged&&!indexChanged&&(!previousBed?.autoFree||previousBed.name!==name||data.plan[room]?.[index]==='Free')
 const retained=alpha&&previousBed?.name===name&&previousBed.position[0]===room&&previousBed.position[1]===index?previousBed.timeMicros:undefined
 const isDorm=room.charCodeAt(0)===100&&room.startsWith('dorm')
 const returned=alpha&&(oldRoom!==op.room||oldIndex!==op.index)&&room===op.room&&index===op.index
 const working=!!oldRoom&&!wasResting
 if(updateTime){
  // Integration round-off below the simulator morale tolerance is not an observed decline.
  if(op.timeStampMicros!==undefined&&op.mood-mood>1e-8){
   const elapsed=data.nowMicros-op.timeStampMicros
   if(elapsed>toMowerMicros(29/60))op.depletionRate=(op.mood-mood)/fromMowerMicros(elapsed)
  }
  op.timeStampMicros=data.nowMicros
  if(alpha){op.moodIsPrediction=false;op.idleRestCheck=undefined}
 }
 if(wasResting){
  if(!isDorm)op.depletionRate=0
  if(previousBed?.name===name&&(!alpha||!sameBed))previousBed.reset()
 }
 if(trueExhaustRooms.size===0||!trueExhaustRooms.has(room))op.exhaustTimeMicros=undefined
 if(roomChanged){op.currentRoom=room;onRoomChanged?.(op,!working&&!!room&&!isDorm)}
 op.currentIndex=index;op.mood=mood
 if(alpha){
  if(returned&&!isDorm){
   const grfm=data.groupRecoveryFullMembers
   for(const group in grfm){
    const names=grfm[group]!
    if(names.includes(name))grfm[group]=names.filter(member=>member!==name)
   }
  }
  if(updateTime){
   const peers=op.dormMoodPeers
   if(room===op.dormMoodFallback&&mood>=0&&mood<=24&&peers!==EMPTY_DORM_MOOD_PEERS){
    for(const peerName in peers){
     const peer=data.operators[peerName]
     if(peer&&!peer.currentRoom&&peer.timeStampMicros===peers[peerName]&&mood>=peer.upperLimit)peer.idleRestCheck=[peer.upperLimit,peer.mood,peer.timeStampMicros]
    }
   }
   if(peers!==EMPTY_DORM_MOOD_PEERS)op.dormMoodPeers=EMPTY_DORM_MOOD_PEERS
  }
  if(updateTime&&mood>=0&&mood<op.upperLimit)op.dormMoodFallback=''
 }
 if(room==='train'&&index===0)op.restingFromTrain=true
 else if(room&&!isDorm||mood>=24)op.restingFromTrain=false
 if(mood>=24)op.clearDormRecovery()
 if(isDorm){
  const bed=sameBed?previousBed:fixedBed!==undefined?fixedBed:data.getDormByName(name)?.[1]
  if(bed){bed.name=name;if(alpha)bed.timeMicros=retained;if(bed.timeMicros===undefined)return updateTime?index:undefined}
 }
 if(op.nativeName==='菲亚梅塔'&&(op.timeStampMicros===undefined||op.timeStampMicros<data.nowMicros))return updateTime?index:undefined
 return undefined
}
export function invalidateMowerDormTime(data:MowerSchedulingData,room:string):void {
 const dorms=data.dorms
 for(let i=0;i<dorms.length;i++)if(dorms[i]!.position[0]===room)dorms[i]!.timeMicros=undefined
 const groupDorms=data.groupDorms
 for(let i=0;i<groupDorms.length;i++)if(groupDorms[i]!.position[0]===room)groupDorms[i]!.timeMicros=undefined
 const pos=data._getValidPosIndex()
 if(!pos.hasCollision){
  const bucket=pos.byRoom[room]
  if(bucket!==undefined&&bucket.epoch===pos.epoch){
   const first=bucket.first
   for(let i=0;i<first.length;i++){const op=first[i];if(op!==undefined)op.dormRecoveryObservation=undefined}
  }
  return
 }
 const ops=data.operatorList()
 for(let i=0;i<ops.length;i++)if(ops[i]!.currentRoom===room)ops[i]!.dormRecoveryObservation=undefined
}
export function mowerRefreshDormTime(data:MowerSchedulingData,room:string,index:number,name:string,timeMicros:number,trueExhaustRooms:ReadonlySet<string>=EMPTY_STRING_SET,fixedBed?:MowerDormState|null):void {
 const op=data.operators[name];if(!op)return
 const exactDorm=room.startsWith('dorm')&&op.currentRoom===room&&op.currentIndex===index
 if(data.alpha&&exactDorm&&op.timeStampMicros!==undefined&&!op.moodIsPrediction&&op.mood>=0&&op.mood<=24&&Number.isFinite(timeMicros))op.dormRecoveryObservation=[room,index,op.timeStampMicros,timeMicros]
 let bed:MowerDormState|undefined
 // Use the registered slot only when this timer belongs to the observed
 // resident. The position index still evaluates live regular and group rules.
 if(exactDorm&&data._isPrivateRoster())bed=fixedBed===undefined?data.getDormByName(name)?.[1]:fixedBed??undefined
 else{
  const dorms=data.dorms
  for(let i=0;i<dorms.length;i++){const b=dorms[i]!;if(b.position[0]===room&&b.position[1]===index&&data._recoveryRegularOrGroupDorm(b,name)){bed=b;break}}
  if(!bed){
   const groupDorms=data.groupDorms
   for(let i=0;i<groupDorms.length;i++){const b=groupDorms[i]!;if(b.position[0]===room&&b.position[1]===index&&data._recoveryGroupDormBed(b,name)){bed=b;break}}
  }
 }
 if(bed){
  if(data.alpha&&bed.name===name&&bed.timeMicros!==undefined)return
  bed.name=name
  bed.timeMicros=op.mood!==24&&op.timeStampMicros!==undefined?op.timeStampMicros+roundMowerMicros((op.upperLimit-op.mood)*(timeMicros-op.timeStampMicros)/(24-op.mood)):timeMicros
 }
 if(trueExhaustRooms.size>0&&trueExhaustRooms.has(room))op.exhaustTimeMicros=Math.max(data.nowMicros,op.mood>0&&op.lowerLimit>0?data.nowMicros+roundMowerMicros((timeMicros-data.nowMicros)*(op.mood-op.lowerLimit)/op.mood):timeMicros)
}
/** An expired Free bed of a fully rested idle filler changes neither observation
 * nor correction (including the sign of zero). Never extend across a deadline. */
export function mowerSettledIdleBed(data:MowerSchedulingData,bed:MowerDormState):boolean {
 // An external host may invalidate a mood reading between turns. Only the
 // built-in simulator can carry observation and correction deadlines forward.
 if(!data._isPrivateRoster()||!data.alpha||data.dormMoodEstimates.size||data.groupDorms.length||bed.timeMicros===undefined||!(bed.timeMicros<data.nowMicros))return false
 const op=data.operators[bed.name]
 return !!op&&op.operatorType==='low'&&!op.room&&!op.group&&!op.multiGroup&&
  op.currentRoom===bed.position[0]&&op.currentIndex===bed.position[1]&&data.plan[op.currentRoom]?.[op.currentIndex]==='Free'&&
  op.timeStampMicros!==undefined&&op.mood>=op.upperLimit&&Object.is(op.depletionRate,0)
}
export function mowerCorrectDorm(data:MowerSchedulingData):void {
 const ops=data.operators,alpha=data.alpha,nowMicros=data.nowMicros
 const dorms=data.dorms
 for(let i=0;i<dorms.length;i++){
  const bed=dorms[i]!,name=bed.name
  if(!name)continue
  const op=ops[name]
  if(!op)continue
  if(!data._recoveryRegularOrGroupDorm(bed,name)||op.currentRoom!==bed.position[0]||op.currentIndex!==bed.position[1])bed.reset()
  else if(bed.timeMicros!==undefined&&bed.timeMicros<nowMicros){if(alpha&&op.timeStampMicros!==undefined&&op.mood>=op.upperLimit){op.depletionRate=0;continue}op.mood=op.upperLimit;op.timeStampMicros=bed.timeMicros;op.depletionRate=0;if(alpha)op.moodIsPrediction=true}
 }
 const groupDorms=data.groupDorms
 for(let i=0;i<groupDorms.length;i++){
  const bed=groupDorms[i]!,name=bed.name
  if(!name)continue
  const op=ops[name]
  if(!op)continue
  if(!data._recoveryGroupDormBed(bed,name)||op.currentRoom!==bed.position[0]||op.currentIndex!==bed.position[1])bed.reset()
  else if(bed.timeMicros!==undefined&&bed.timeMicros<nowMicros){if(alpha&&op.timeStampMicros!==undefined&&op.mood>=op.upperLimit){op.depletionRate=0;continue}op.mood=op.upperLimit;op.timeStampMicros=bed.timeMicros;op.depletionRate=0;if(alpha)op.moodIsPrediction=true}
 }
}
export function projectMowerArrangements(data:MowerSchedulingData,plans:MowerTaskPlan[]):MowerSchedulingData {
 const projected=data.cloneForProjection()
 if(!plans.length)return projected
 const alpha=data.alpha
 const opMap=projected.operators
 const dorms=projected.dorms
 const dormsLen=dorms.length
 const groupDorms=projected.groupDorms
 const gdLen=groupDorms.length
 for(let p=0;p<plans.length;p++){
  const plan=plans[p]!
  const groupTransitions=mowerArrangementGroupTransitions(projected,plan)
  let timerCount=0
  for(let i=0;i<dormsLen;i++){
   const b=dorms[i]!
   if(b.name){_timerNames[timerCount]=b.name;_timerPos[timerCount]=b.position;_timerTime[timerCount]=b.timeMicros;timerCount++}
  }
  for(let i=0;i<gdLen;i++){
   const b=groupDorms[i]!
   if(b.name){_timerNames[timerCount]=b.name;_timerPos[timerCount]=b.position;_timerTime[timerCount]=b.timeMicros;timerCount++}
  }
  const pos=projected._getValidPosIndex()
  if(!pos.hasCollision&&!Object.prototype.hasOwnProperty.call(plan,'')){
   const byRoom=pos.byRoom,epoch=pos.epoch
   for(const room in plan){
    if(!Object.prototype.hasOwnProperty.call(plan,room))continue
    const bucket=byRoom[room]
    if(bucket===undefined||bucket.epoch!==epoch)continue
    const row=plan[room]!
    const first=bucket.first
    const limit=row.length<first.length?row.length:first.length
    for(let idx=0;idx<limit;idx++){
     if(row[idx]!=='Current'){
      const op=first[idx]
      if(op!==undefined){
       if(alpha){op.setProjectedPosition('',-1);if(op.temporaryDormFill)op.temporaryDormFill=false}
       else{op.currentRoom='';op.currentIndex=-1}
      }
     }
    }
   }
  }else{
   const ops=projected.operatorList()
   for(let i=0;i<ops.length;i++){
    const op=ops[i]!
    const idx=op.currentIndex
    if(idx<0)continue
    const room=op.currentRoom
    if(Object.prototype.hasOwnProperty.call(plan,room)){
     const row=plan[room]!
     if(idx<row.length&&row[idx]!=='Current'){
      if(alpha){op.setProjectedPosition('',-1);if(op.temporaryDormFill)op.temporaryDormFill=false}
      else{op.currentRoom='';op.currentIndex=-1}
     }
    }
   }
  }
  for(const room in plan){
   if(!Object.prototype.hasOwnProperty.call(plan,room))continue
   const names=plan[room]!
   const isDorm=room.charCodeAt(0)===100&&room.startsWith('dorm')
   for(let index=0;index<names.length;index++){
    const name=names[index]!
    if(name==='Current'||name==='Free'||name==='')continue
    const op=opMap[name]
    if(op){
     if(alpha){
      op.setProjectedPosition(room,index)
      op.restMoodReleaseLimit=undefined
      if(!isDorm&&op.temporaryDormFill)op.temporaryDormFill=false
     }else{
      op.currentRoom=room
      op.currentIndex=index
     }
    }
   }
  }
  if(alpha){
   commitMowerGroupShifts(projected,groupTransitions)
  }
  const dormPos=projected._getValidPosIndex()
  const dormByRoom=dormPos.byRoom,dormEpoch=dormPos.epoch
  let lastRoom='',lastFirst:(MowerOperatorState|undefined)[]|undefined=undefined
  for(let i=0;i<dormsLen;i++){
   const bed=dorms[i]!
   const br=bed.position[0],bi=bed.position[1]
   if(br!==lastRoom){
    lastRoom=br
    const b=dormByRoom[br]
    lastFirst=b!==undefined&&b.epoch===dormEpoch?b.first:undefined
   }
   const op=lastFirst!==undefined?lastFirst[bi]:undefined
   if(op!==undefined&&projected._recoveryRegularDorm(bed,op.name)){
    const opName=op.name
    bed.name=opName
    let time:number|undefined=undefined
    for(let t=timerCount-1;t>=0;t--){
     if(_timerNames[t]===opName){
      const tp=_timerPos[t]!
      if(!alpha||(tp[0]===br&&tp[1]===bi))time=_timerTime[t]
      break
     }
    }
    bed.timeMicros=time
   }else bed.reset()
  }
  if(gdLen>0){
   lastRoom='';lastFirst=undefined
   for(let i=0;i<gdLen;i++){
    const bed=groupDorms[i]!
    const br=bed.position[0],bi=bed.position[1]
    if(br!==lastRoom){
     lastRoom=br
     const b=dormByRoom[br]
     lastFirst=b!==undefined&&b.epoch===dormEpoch?b.first:undefined
    }
    const op=lastFirst!==undefined?lastFirst[bi]:undefined
    if(op!==undefined&&projected._recoveryGroupDormBed(bed,op.name)){
     const opName=op.name
     bed.name=opName
     let time:number|undefined=undefined
     for(let t=timerCount-1;t>=0;t--){
      if(_timerNames[t]===opName){
       const tp=_timerPos[t]!
       if(!alpha||(tp[0]===br&&tp[1]===bi))time=_timerTime[t]
       break
      }
     }
     bed.timeMicros=time
    }else bed.reset()
   }
  }
 }
 return projected
}
