// Shared identity, priority and takeover rules; actual room I/O stays in the adapter.
// October 3 alpha b2d9ac85fe070e805aadf0d5f44fc095c1e95253 (Mower, MIT).
import {mowerDormCandidateMood,mowerDormCandidateMoodForOp} from './mowerDormMood'
import type {MowerSchedulingData} from './mowerSchedulingData'

export const alphaPosition=(room:string,index:number)=>room+'\0'+index
const isDormRoom=(room:string)=>room.length>0&&room.charCodeAt(0)===100&&room.startsWith('dorm')
/** Personal-cap candidates release recovery priority unless the post or policy retains them. */
export function alphaFullDynamicCandidate(data:MowerSchedulingData,name:string):boolean{
 const op=data.operators[name]
 if(!op||(op.operatorType==='high'&&isDormRoom(op.room))||data.isFreeRoomExcludedName(name))return false
 const mood=mowerDormCandidateMoodForOp(data,op,name)
 return mood!==undefined&&mood>=op.upperLimit
}
export function alphaFullDormFiller(data:MowerSchedulingData,name:string):boolean{
 const op=data.operators[name]
 if(!op||!op.isResting()||op.workaholic||op.moodIsPrediction||op.timeStampMicros===undefined||op.timeStampMicros>data.nowMicros||!(op.mood>=op.upperLimit&&op.mood>=0&&op.mood<=24))return false
 if(op.operatorType==='high'&&isDormRoom(op.room))return false
 if(data.isFreeBlacklisted(name)||data.isFreeRoomExcludedName(name))return false
 if(data.dormMoodEstimates.size){
  const mood=mowerDormCandidateMoodForOp(data,op,name)
  if(mood===undefined||mood<op.upperLimit)return false
 }
 return true
}
/** Selection and group cancellation only need the exclusion test, even
 * when no binding reserves any of the recovery capacity. */
export function alphaDormExcluded(data:MowerSchedulingData,name:string,op=data.operators[name]):boolean {
 return data.isFreeBlacklisted(name)||!!op?.workaholic
}
export function alphaRestingTier(data:MowerSchedulingData,name:string,referencedReplacements?:ReadonlySet<string>,op=data.operators[name]):number{
 if(alphaDormExcluded(data,name,op))return 7
 if(op&&!(op.operatorType==='high'&&isDormRoom(op.room))&&!data.isFreeRoomExcludedName(name)){
  const mood=mowerDormCandidateMoodForOp(data,op,name)
  if(mood!==undefined&&mood>=op.upperLimit)return 6
 }
 if(data.isRestingPriority(name))return 0
 if(data.isStandbyListed(name))return 4
 const replacement=data.isPriorityReplacement(name)?3:5
 if(op){
  if(op.room==='train'&&op.index===0||op.currentRoom==='train'&&op.currentIndex===0)return replacement
  if(op.operatorType==='high')return op.restingPriority==='high'?1:op.restingPriority==='low'?2:4
  if(op.restingFromTrain)return replacement
 }
 return (referencedReplacements?referencedReplacements.has(name):data.hasReferencedReplacement(name))?replacement:6
}
export function alphaRestingKey(data:MowerSchedulingData,name:string):[number,number]{
 const op=data.operators[name]
 return [alphaRestingTier(data,name),((op?mowerDormCandidateMoodForOp(data,op,name):mowerDormCandidateMood(data,name))??24)-(op?.upperLimit??24)]
}
export const compareAlphaKeys=(a:readonly number[],b:readonly number[])=>a[0]!-b[0]!||a[1]!-b[1]!

export function alphaBedTakeoverAllowed(data:MowerSchedulingData,requester:string,resident:string):boolean{
 const requesterTier=alphaRestingTier(data,requester)
 if(requesterTier===7||(requesterTier===6&&alphaFullDynamicCandidate(data,requester)))return false
 const residentTier=alphaRestingTier(data,resident)
 if(residentTier<=3)return false
 const incoming=data.operators[requester]
 if(alphaFullDormFiller(data,resident)){
  if(!incoming)return false
  const mood=mowerDormCandidateMoodForOp(data,incoming,requester)
  return mood!==undefined&&mood<incoming.upperLimit
 }
 if(!(requesterTier<residentTier&&residentTier<7))return false
 if(requesterTier<=3)return true
 if(!incoming)return false
 const mood=mowerDormCandidateMoodForOp(data,incoming,requester)
 return mood!==undefined&&mood<=incoming.upperLimit*.8
}
