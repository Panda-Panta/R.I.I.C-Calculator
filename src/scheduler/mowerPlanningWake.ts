import type {RuntimeRates,RuntimeState} from './rosterRuntime'
import type {MowerSchedulingData} from './mowerSchedulingData'
import {restingThresholdFor,type MowerOperatorState} from './mowerOperatorState'

export interface MowerPlanningWake {timeMicros:number;names:string[]}

// Public callers can edit their roster between queries. Only cache slot spelling globally.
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
function threshold(data:MowerSchedulingData,op:MowerOperatorState,groupExhaustCache?:Map<string,boolean>,indexing=false):number|undefined {
 const opRoom=op.room
 if(!opRoom||opRoom.startsWith('dorm')||opRoom.startsWith('factory')||opRoom.startsWith('train')||!indexing&&unavailable(data,op))return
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
  const timeMicros=deadline(s,data,mood,limit,rate)
  if(bestTime===undefined||timeMicros<bestTime){
   bestTime=timeMicros
   first=name
   ties=undefined
  }else if(timeMicros===bestTime){
   ties??=new Set([first!])
   ties.add(name)
  }
 }
 return wakeResult(data,bestTime,first,ties)
}

function unavailable(data:MowerSchedulingData,op:MowerOperatorState):boolean {
 return data.busyRestingNames.size>0&&data.busyRestingNames.has(op.name)||!op.currentRoom&&data.isStandby(op.name)
}

function deadline(s:RuntimeState,data:MowerSchedulingData,mood:number,limit:number,rate:number):number {
 // Round the absolute physical deadline, so integration substeps do not rebase
 // the alarm onto a differently rounded scheduler clock.
 return Math.max(data.nowMicros+1,Math.ceil((s.time+(mood-limit)/rate)*3_600_000_000))
}

function wakeResult(data:MowerSchedulingData,bestTime:number|undefined,first:string|undefined,ties:Set<string>|undefined):MowerPlanningWake|undefined {
 if(bestTime===undefined)return
 if(!ties)return {timeMicros:bestTime,names:[first!]}
 const names:string[]=[],opList=data.operatorList()
 for(let i=0;i<opList.length;i++){
  const name=opList[i]!.name
  if(ties.has(name))names.push(name)
 }
 return {timeMicros:bestTime,names}
}

interface MoodClockIndex {
 occupants:RuntimeState['occupants']
 occEpoch:number
 groups:readonly string[]
 operators:MowerOperatorState[]
 limits:number[]
}
const ownedClocks=new WeakMap<MowerSchedulingData,MoodClockIndex>()

/** The built-in clock owns both the physical slot revisions and operator
 * registrations. Group or binding changes invalidate the roster ordinals.
 * Policy and mood-limit changes install new scheduling data. */
function compileMoodClock(s:RuntimeState,data:MowerSchedulingData,occEpoch:number,groups:readonly string[]):MoodClockIndex {
 const occupants=s.occupants,operators:MowerOperatorState[]=[],limits:number[]=[]
 const groupExhaust=new Map<string,boolean>()
 for(const slot in occupants){
  if(!planningRoom(slot))continue
  const op=data.operators[occupants[slot]!]
  if(!op?.isHigh()||op.workaholic)continue
  const limit=threshold(data,op,groupExhaust,true)
  if(limit!==undefined){operators.push(op);limits.push(limit)}
 }
 const index={occupants,occEpoch,groups,operators,limits}
 ownedClocks.set(data,index)
 return index
}

/** @internal Closed idle intervals only. Do not retain work rates, morale,
 * current room, busy/standby status or a computed deadline in the index. */
export function nextOwnedMowerMoodPlanningWake(s:RuntimeState,data:MowerSchedulingData,work:Readonly<Record<string,number>>,occEpoch:number):MowerPlanningWake|undefined {
 // This list belongs to the current roster ordinals and is replaced on
 // registration or binding changes, even when the group names stay equal.
 const groups=data._bindingGroups()!
 let index=ownedClocks.get(data)
 if(!index||index.groups!==groups||index.occupants!==s.occupants||index.occEpoch!==occEpoch)index=compileMoodClock(s,data,occEpoch,groups)
 const {operators,limits}=index
 let bestTime:number|undefined,first:string|undefined,ties:Set<string>|undefined
 for(let i=0;i<operators.length;i++){
  const op=operators[i]!,name=op.name,limit=limits[i]!,mood=s.morale[name]
  if(mood===undefined||mood<=limit||op.isResting()||unavailable(data,op))continue
  const rate=work[name]??0
  if(!Number.isFinite(rate)||rate<=0)continue
  const timeMicros=deadline(s,data,mood,limit,rate)
  if(bestTime===undefined||timeMicros<bestTime){
   bestTime=timeMicros
   first=name
   ties=undefined
  }else if(timeMicros===bestTime){
   ties??=new Set([first!])
   ties.add(name)
  }
 }
 return wakeResult(data,bestTime,first,ties)
}
