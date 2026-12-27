import type {RuntimeRates,RuntimeState} from './rosterRuntime'
import type {MowerSchedulingData} from './mowerSchedulingData'
import {restingThresholdFor,type MowerOperatorState} from './mowerOperatorState'

export interface MowerPlanningWake {timeMicros:number;names:string[]}

// Only the slot spelling is stable. Read the occupant, group and policy afresh at every wake.
const planningRooms=new Map<string,string>()
function planningRoom(slot:string):string {
 const cached=planningRooms.get(slot)
 if(cached!==undefined)return cached
 const room=slot.slice(0,slot.lastIndexOf('_'))
 const value=room.startsWith('dorm')||room==='factory'||room==='train'?'':room
 if(planningRooms.size>=256)planningRooms.clear()
 planningRooms.set(slot,value)
 return value
}

/** Only a downward threshold crossing creates a wake. A blocked worker already
 * below the threshold waits for existing resource/roster tasks, without polling. */
function threshold(data:MowerSchedulingData,op:MowerOperatorState,groupExhaustCache?:Map<string,boolean>):number|undefined {
 const opRoom=op.room
 if(!opRoom||opRoom.startsWith('dorm')||opRoom.startsWith('factory')||opRoom.startsWith('train')||data.busyRestingNames.size&&data.busyRestingNames.has(op.name)||!op.currentRoom&&data.isStandby(op.name))return
 if(op.exhaustRequire)return op.lowerLimit+2
 if(op.group){
  let hasExhaust=groupExhaustCache?.get(op.group)
  if(hasExhaust===undefined){
   const members=data.groupReadonly(op.group)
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
 let bestTime:number|undefined,first:string|undefined,ties:Set<string>|undefined
 for(const slot in occupants){
  const room=planningRoom(slot)
  if(!room)continue
  const name=occupants[slot]!
  const op=ops[name]
  if(!op||!op.isHigh()||op.workaholic||op.isResting())continue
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
  if(bestTime===undefined||timeMicros<bestTime){
   bestTime=timeMicros
   first=name
   ties=undefined
  }else if(timeMicros===bestTime){
   ties??=new Set([first!])
   ties.add(name)
  }
 }
 if(bestTime===undefined)return
 if(!ties)return {timeMicros:bestTime,names:[first!]}
 const names:string[]=[],opList=data.operatorList()
 for(let i=0;i<opList.length;i++){
  const name=opList[i]!.name
  if(ties.has(name))names.push(name)
 }
 return {timeMicros:bestTime,names}
}
