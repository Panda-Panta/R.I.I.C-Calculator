import {it,expect} from 'vitest'
import oracle from './fixtures/mower-alpha-correct-dorm.json'
import {MowerOperatorState} from './mowerOperatorState'
import {MowerSchedulingData,MowerDormState} from './mowerSchedulingData'
import {mowerCorrectDorm,mowerSettledIdleBed} from './mowerObservations'
import {mowerCorrectionPlan,type MowerCorrectionMeta} from './mowerCorrection'
import {toMowerMicros} from './mowerTaskQueue'

for(const c of oracle.cases)it('uses native completed bed correction: '+c.kind,()=>{
 const now=toMowerMicros(4),op=new MowerOperatorState({name:'A',room:'room_1_1',currentRoom:'dormitory_1',currentIndex:2,mood:c.input.mood,upperLimit:c.input.limit,timeStampMicros:c.input.observed?now-toMowerMicros(.5):undefined,depletionRate:1})
 const data=new MowerSchedulingData({alpha:true,plan:{dormitory_1:Array(5).fill('Free')},operators:{A:op},dorms:[new MowerDormState(['dormitory_1',2],'A',now-toMowerMicros(1))],nowMicros:now})
 mowerCorrectDorm(data)
 expect({mood:op.mood,stampSeconds:op.timeStampMicros===undefined?null:(op.timeStampMicros-now)/1_000_000,prediction:op.moodIsPrediction,depletion:op.depletionRate}).toEqual(c.output)
})

function settledDorm(privateRoster=true){
 const bed=new MowerDormState(['dormitory_1',0],'A',99)
 const op=new MowerOperatorState({name:'A',currentRoom:'dormitory_1',currentIndex:0,mood:24,timeStampMicros:99,depletionRate:0})
 const data=new MowerSchedulingData({alpha:true,plan:{dormitory_1:['Free','Free']},operators:{A:op},dorms:[bed],nowMicros:100})
 if(privateRoster)data._usePrivateRoster()
 const deadline=()=>{
  const meta:MowerCorrectionMeta={dormSuppressed:false,empty:false,usedPending:false}
  expect(mowerCorrectionPlan(data,true,undefined,undefined,undefined,meta)).toEqual({})
  return meta.validUntilMicros
 }
 return {data,bed,op,deadline}
}

it('keeps the expired deadline for an externally mutable roster',()=>{
 const {data,bed,deadline}=settledDorm(false)
 expect(mowerSettledIdleBed(data,bed)).toBe(false)
 expect(deadline()).toBe(-Infinity)
})

it('reuses a settled idle bed only strictly after its timer, preserving the next timer',()=>{
 const {data,bed,op,deadline}=settledDorm()
 bed.timeMicros=100
 expect(deadline()).toBe(-Infinity)
 data.nowMicros++
 expect(deadline()).toBe(Infinity)
 expect(mowerSettledIdleBed(data,bed)).toBe(true)
 mowerCorrectDorm(data)
 expect([op.mood,op.timeStampMicros,op.moodIsPrediction,op.depletionRate]).toEqual([24,99,false,0])
 data.operators.B=new MowerOperatorState({name:'B',currentRoom:'dormitory_1',currentIndex:1,mood:20,timeStampMicros:99})
 data.dorms.push(new MowerDormState(['dormitory_1',1],'B',120))
 expect(deadline()).toBe(120)
 data.nowMicros=121
 expect(deadline()).toBe(-Infinity)
})

it('rejects changed, unobserved, assigned and displaced occupants of an expired bed',()=>{
 const {data,bed,op,deadline}=settledDorm()
 op.depletionRate=-0
 expect(deadline()).toBe(-Infinity)
 mowerCorrectDorm(data)
 expect(Object.is(op.depletionRate,0)).toBe(true)
 op.timeStampMicros=undefined
 expect(deadline()).toBe(-Infinity)
 op.timeStampMicros=99
 op.mood=23
 expect(deadline()).toBe(-Infinity)
 mowerCorrectDorm(data)
 expect([op.mood,op.moodIsPrediction]).toEqual([24,true])
 op.room='room_1_1'
 expect(mowerSettledIdleBed(data,bed)).toBe(false)
 op.room=''
 op.currentIndex=1
 expect(mowerSettledIdleBed(data,bed)).toBe(false)
 mowerCorrectDorm(data)
 expect(bed.name).toBe('')
})
