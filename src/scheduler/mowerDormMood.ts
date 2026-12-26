// Shared observed-card estimates, Mower alpha b2d9ac8 (MIT).
import type {MowerOperatorState} from './mowerOperatorState'
import type {MowerSchedulingData} from './mowerSchedulingData'

const ONE_HOUR_MICROS=3_600_000_000

export function mowerDormCandidateMoodForOp(data:MowerSchedulingData,op:MowerOperatorState,name=op.name):number|undefined {
 const now=data.nowMicros,ts=op.timeStampMicros,m=op.mood
 const measured=!op.moodIsPrediction&&ts!==undefined&&ts<=now&&m>=0&&m<=24
 if(data.dormMoodEstimates.size){
  const estimate=data.dormMoodEstimates.get(name)
  if(estimate){
   const ev=estimate[0],ets=estimate[1],elapsed=now-ets
   if(Number.isFinite(ev)&&ev>=0&&ev<=24&&elapsed>=0&&elapsed<ONE_HOUR_MICROS&&(!measured||ets>ts!))return ev
  }
 }
 if(!measured)return undefined
 if(op.isResting())return m
 const pred=m-op.depletionRate*((now-ts!)/ONE_HOUR_MICROS)
 return pred>=0&&pred<=24?pred:m
}
export function mowerDormCandidateMood(data:MowerSchedulingData,name:string):number|undefined {
 const op=data.operators[name]
 if(op)return mowerDormCandidateMoodForOp(data,op,name)
 if(data.dormMoodEstimates.size){
  const estimate=data.dormMoodEstimates.get(name)
  if(estimate){
   const ev=estimate[0],elapsed=data.nowMicros-estimate[1]
   if(Number.isFinite(ev)&&ev>=0&&ev<=24&&elapsed>=0&&elapsed<ONE_HOUR_MICROS)return ev
  }
 }
 return undefined
}
export function mowerSchedulingMoodObservation(data:MowerSchedulingData,name:string):[number,number]|undefined {
 const op=data.operators[name],now=data.nowMicros
 let measured=false,ts=0
 if(op&&!op.moodIsPrediction&&op.timeStampMicros!==undefined&&op.timeStampMicros<=now&&op.mood>=0&&op.mood<=24){
  measured=true;ts=op.timeStampMicros
 }
 if(data.dormMoodEstimates.size){
  const estimate=data.dormMoodEstimates.get(name)
  if(estimate){
   const ev=estimate[0],ets=estimate[1],elapsed=now-ets
   if(Number.isFinite(ev)&&ev>=0&&ev<=24&&elapsed>=0&&elapsed<ONE_HOUR_MICROS&&(!measured||ets>ts))return [ev,ets]
  }
 }
 if(!measured)return undefined
 const m=op!.mood
 if(op!.isResting())return [m,ts]
 const pred=m-op!.depletionRate*((now-ts)/ONE_HOUR_MICROS)
 return [pred>=0&&pred<=24?pred:m,ts]
}
