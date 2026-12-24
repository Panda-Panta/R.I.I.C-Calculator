import type {RuntimeRates,RuntimeState} from './rosterRuntime'
import type {MowerSchedulingData} from './mowerSchedulingData'
import {restingThresholdFor,type MowerOperatorState} from './mowerOperatorState'

export interface MowerPlanningWake {timeMicros:number;names:string[]}

/** Only a downward threshold crossing creates a wake. A blocked worker already
 * below the threshold waits for existing resource/roster tasks, without polling. */
function threshold(data:MowerSchedulingData,op:MowerOperatorState,groupExhaustCache?:Map<string,boolean>):number|undefined {
 const opRoom=op.room
 if(!op.isHigh()||op.workaholic||op.isResting()||!opRoom||opRoom.startsWith('dorm')||opRoom.startsWith('factory')||opRoom.startsWith('train')||data.busyRestingNames.has(op.name)||data.isStandby(op.name))return
 if(op.exhaustRequire)return op.lowerLimit+2
 if(op.group){
  let hasExhaust=groupExhaustCache?.get(op.group)
  if(hasExhaust===undefined){
   const members=data.group(op.group)
   hasExhaust=false
   for(let i=0;i<members.length;i++)if(data.operators[members[i]!]!.exhaustRequire){hasExhaust=true;break}
   groupExhaustCache?.set(op.group,hasExhaust)
  }
  if(hasExhaust)return
 }
 const limit=op.lowerLimit+(op.upperLimit-op.lowerLimit)*restingThresholdFor(op,data.policy)
 return data.alpha&&op.customMoodLimit?limit:Math.min(Math.floor(limit),op.upperLimit-2)
}

/** Ideal production orders do not supply or suppress the roster's mood clock. */
export function nextMowerMoodPlanningWake(s:RuntimeState,data:MowerSchedulingData,rates:RuntimeRates):MowerPlanningWake|undefined {
 const occupants=s.occupants,ops=data.operators,morale=s.morale
 let rateSnapshot:ReturnType<NonNullable<RuntimeRates['snapshotRates']>>|undefined
 let snapshotLoaded=false
 let groupExhaustCache:Map<string,boolean>|undefined
 let result:MowerPlanningWake|undefined
 for(const slot in occupants){
  const name=occupants[slot]!
  const op=ops[name]
  if(!op||!op.isHigh()||op.workaholic||op.isResting())continue
  const sep=slot.lastIndexOf('_')
  const room=slot.slice(0,sep)
  if(!room||room.startsWith('dorm')||room==='factory'||room==='train')continue
  const mood=morale[name]
  if(mood===undefined)continue
  if(op.group&&!groupExhaustCache)groupExhaustCache=new Map()
  const limit=threshold(data,op,groupExhaustCache)
  if(limit===undefined||mood<=limit)continue
  if(!snapshotLoaded){snapshotLoaded=true;rateSnapshot=rates.snapshotRates?.()}
  const rate=rateSnapshot?(rateSnapshot.work[name]??0):rates.workRate(name,room,s)
  if(!Number.isFinite(rate)||rate<=0)continue
  // Round the absolute physical deadline, so integration substeps do not rebase
  // the alarm onto a differently rounded scheduler clock.
  const timeMicros=Math.max(data.nowMicros+1,Math.ceil((s.time+(mood-limit)/rate)*3_600_000_000))
  if(!result||timeMicros<result.timeMicros)result={timeMicros,names:[name]}
  else if(timeMicros===result.timeMicros)result.names.push(name)
 }
 if(result&&result.names.length>1){
  const nameSet=new Set(result.names)
  const ordered:string[]=[]
  const opList=data.operatorList()
  for(let i=0;i<opList.length;i++){
   const name=opList[i]!.name
   if(nameSet.has(name))ordered.push(name)
  }
  result.names=ordered
 }
 return result
}
