import {describe,it,expect} from 'vitest'
import oracle from './fixtures/mower-dorm-assignment-alpha-cases.json'
import {MowerOperatorState,type MowerOperatorOptions} from './mowerOperatorState'
import {MowerSchedulingData,MowerDormState} from './mowerSchedulingData'
import {mowerFindDormSlot,mowerSlotTakable,mowerAssignDormGroup,mowerAvailableFree,mowerActiveHighRestingCount,tryMowerPriorityDormAdmissions} from './mowerDormAssignment'
import {projectMowerArrangements} from './mowerObservations'
import {toMowerMicros} from './mowerTaskQueue'
describe('ordinary priority admissions on fixed Free beds',()=>{
 function fixture(){
  const names=['A','B','C'],replacements=['RA','RB','RC']
  const operators:Record<string,MowerOperatorState>={}
  names.forEach((name,index)=>{
   operators[name]=new MowerOperatorState({name,index,room:'work',currentIndex:index,currentRoom:'work',operatorType:'high',restingPriority:'high',replacement:[replacements[index]!],mood:[14,5,9][index]!,timeStampMicros:0})
   operators[replacements[index]!]=new MowerOperatorState({name:replacements[index]!,mood:24,timeStampMicros:0})
  })
  const dorms=['Full','Near','Protected','Far',''].map((name,index)=>{
   if(name)operators[name]=new MowerOperatorState({name,currentRoom:'dormitory_1',currentIndex:index,operatorType:name==='Protected'?'high':'low',restingPriority:'high',mood:[24,19,22,10][index]!,timeStampMicros:0})
   return new MowerDormState(['dormitory_1',index],name,toMowerMicros(index+1))
  })
  const data=new MowerSchedulingData({alpha:true,operators,plan:{work:names,dormitory_1:dorms.map(()=>'Free')},dorms,restingPriorityNames:['A'],nowMicros:0})
  return {data,names,plan:{work:replacements}}
 }
 it.each([true,false])('matches full allocation with a reserved empty bed = %s',reserved=>{
  const {data,names,plan}=fixture(),before=structuredClone(data.dorms)
  const slots=new Set(reserved?['dormitory_1\0'+'4']:[])
  expect(tryMowerPriorityDormAdmissions(data,names,plan,slots)).toBeUndefined()
  data.hasReferencedReplacement('RA')
  const result=tryMowerPriorityDormAdmissions(data,names,plan,slots)
  expect(result?.map(b=>[b.name,b.position[1]])).toEqual(reserved?[['A',0],['B',1],['C',3]]:[['A',4],['B',0],['C',1]])
  const projected=projectMowerArrangements(data,[plan])
  expect(result).toEqual(mowerAssignDormGroup(projected,names,undefined,undefined,plan,slots))
  expect(data.dorms).toEqual(before)
 })
 it('leaves moves, conditional quotas, stale beds and individual limits to the projected allocator',()=>{
  const {data,names,plan}=fixture()
  data.hasReferencedReplacement('RA')
  const direct=()=>tryMowerPriorityDormAdmissions(data,names,plan,new Set())
  expect(direct()).toBeDefined()
  plan.work[0]='Near'
  expect(direct()).toBeUndefined()
  plan.work[0]='RA'
  data.dorms[1]!.name='Other'
  expect(direct()).toBeUndefined()
  data.dorms[1]!.name='Near'
  data.operators.C!.restMoodLimit=true
  expect(direct()).toBeUndefined()
  data.operators.C!.restMoodLimit=false
  data.plan.dormitory_2=['Keeper']
  data.operators.Keeper=new MowerOperatorState({name:'Keeper',room:'dormitory_2',group:'G',replacement:['Free']})
  data.hasReferencedReplacement('Free')
  expect(direct()).toBeUndefined()
 })
})
describe('actual alpha default bed matrix',()=>{
 it('keeps trial beds private on rejection and rechecks standby eligibility for the next group',()=>{
  const workers=['A','B'].map((name,index)=>new MowerOperatorState({name,room:'work',index,operatorType:'high',restingPriority:'high',group:'G',mood:12,timeStampMicros:0}))
  const data=new MowerSchedulingData({alpha:true,operators:Object.fromEntries(workers.map(op=>[op.name,op])),plan:{work:['A','B'],dormitory_1:['Free']},dorms:[new MowerDormState(['dormitory_1',0])],nowMicros:0})
  const plan={dormitory_1:['Current']},names=['B','A']
  expect(mowerAssignDormGroup(data,names,undefined,undefined,plan)).toBeUndefined()
  expect(data.dorms[0]!.name).toBe('')
  expect(plan.dormitory_1).toEqual(['Current'])
  workers[1]!.restingPriority='standby'
  expect(mowerAssignDormGroup(data,names,undefined,undefined,plan)?.map(b=>b.name)).toEqual(['A'])
  expect(plan.dormitory_1).toEqual(['Current'])
  expect(names).toEqual(['B','A'])
 })
 for(const fixture of oracle.cases)it(fixture.id,()=>{
  const v=fixture.input
  const operators=Object.fromEntries(v.operators.map(o=>[o.name,new MowerOperatorState({name:o.name,room:o.room,index:o.index,group:o.group,replacement:o.replacement,operatorType:o.operator_type,restingPriority:o.resting_priority,mood:o.mood,lowerLimit:o.lower_limit,upperLimit:o.upper_limit,currentRoom:o.current_room,currentIndex:o.current_index,timeStampMicros:o.timeStampHours===null?undefined:toMowerMicros(o.timeStampHours),depletionRate:o.depletion_rate,workshop:o.workshop,workaholic:o.workaholic,exhaustRequire:o.exhaust_require,restInFull:o.rest_in_full,restMoodLimit:(o.name==='令'&&v.config.ling_xi===1)||(o.name==='夕'&&v.config.ling_xi===2)} as MowerOperatorOptions)]))
  const data=new MowerSchedulingData({plan:Object.fromEntries(Object.entries(v.plan).filter((entry):entry is [string,string[]]=>Array.isArray(entry[1]))),operators,dorms:v.dorms.map(b=>new MowerDormState([String(b.position[0]),Number(b.position[1])],b.name,b.completedAtHours===null?undefined:toMowerMicros(b.completedAtHours))),nowMicros:toMowerMicros(v.nowHours)})
  let output:Record<string,unknown>
  if(v.action==='find')output={index:mowerFindDormSlot(data,v.names[0]!,new Set(v.used),v.groupResting)??null}
  else if(v.action==='slot')output={takable:mowerSlotTakable(data,data.dorms[0]!,v.groupResting,v.names[0])}
  else if(v.action==='group'){const beds=mowerAssignDormGroup(data,v.names);output={assignedIndices:beds?.map(b=>data.dorms.indexOf(b))??null}}
  else output={availableHigh:mowerAvailableFree(data),availableLow:mowerAvailableFree(data,'low'),activeHigh:mowerActiveHighRestingCount(data)}
  output.dorms=data.dorms.map(b=>({name:b.name,timeMicros:b.timeMicros??null}));output.operators=Object.values(data.operators).map(o=>({name:o.name,mood:o.mood,depletionRate:o.depletionRate,timeStampMicros:o.timeStampMicros??null}))
  expect(output).toEqual(fixture.output)
 })
})
