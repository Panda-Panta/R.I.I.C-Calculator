import {describe,expect,it} from 'vitest'
import {mowerRegisteredDormPeers} from './mowerAlphaCandidates'
import {mowerCorrectionPlan,type MowerCorrectionMeta} from './mowerCorrection'
import {MowerOperatorState} from './mowerOperatorState'
import {mowerResting,planMowerOrdinary} from './mowerOrdinaryPlanning'
import {MowerDormState,MowerSchedulingData} from './mowerSchedulingData'
import {MowerTaskQueue,toMowerMicros} from './mowerTaskQueue'

const hour=toMowerMicros(1)
function fixture(owned:boolean){
 const operators:Record<string,MowerOperatorState>={}
 const posts=['A','B','C','D']
 posts.forEach((name,index)=>{
  operators[name]=new MowerOperatorState({name,room:'work',index,currentRoom:'work',currentIndex:index,operatorType:'high',
   group:index%2?'side':'main',replacement:['R'+name],mood:22,timeStampMicros:0})
  operators['R'+name]=new MowerOperatorState({name:'R'+name,mood:12,timeStampMicros:0})
 })
 operators.K=new MowerOperatorState({name:'K',room:'dormitory_1',index:0,currentRoom:'dormitory_1',currentIndex:0,operatorType:'high',timeStampMicros:0})
 const data=new MowerSchedulingData({alpha:true,operators,plan:{work:posts,dormitory_1:['K','Free','Free','Free','Free']},
  dorms:posts.map((_,i)=>new MowerDormState(['dormitory_1',i+1])),nowMicros:0})
 if(owned)data._usePrivateRoster()
 return data
}
function cover(data:MowerSchedulingData,name:string){
 const op=data.operators[name]!,replacement=data.operators['R'+name]!,bed=data.dorms[op.index]!
 replacement.setProjectedPosition('work',op.index)
 op.setProjectedPosition(...bed.position)
 bed.name=name
 bed.timeMicros=hour*2
 op.depletionRate=-2
}
function correction(data:MowerSchedulingData,explicit?:Set<string>){
 const meta:MowerCorrectionMeta={dormSuppressed:false,empty:false,usedPending:false}
 const plan=mowerCorrectionPlan(data,true,explicit,[],undefined,meta)
 return {plan,meta}
}

describe('ordinary correction with interleaved shift groups',()=>{
 it('checks a covered group, prediction crossing and a strict refresh boundary',()=>{
  const data=fixture(true)
  cover(data,'A');cover(data,'C')
  expect(correction(data)).toEqual({plan:{},meta:{empty:true,usedPending:false,dormSuppressed:false,validUntilMicros:hour-1}})
  data.operators.B!.nativeName='歌蕾蒂娅'
  data.nowMicros=hour/2
  expect(correction(data).meta.validUntilMicros).toBe(hour/2)
  data.nowMicros++
  expect(correction(data).plan.work?.[1]).toBe('B')
 })
 it('preserves the full correction and validity window for every subset on break',()=>{
  for(let mask=0;mask<16;mask++){
   const indexed=fixture(true),open=fixture(false)
   for(const data of [indexed,open]){
    for(const [i,name] of data.plan.work!.entries())if(mask&(1<<i))cover(data,name)
   }
   for(const now of [0,hour-1,hour,hour+1]){
    indexed.nowMicros=open.nowMicros=now
    expect(correction(indexed)).toEqual(correction(open))
   }
  }
 })
 it('rechecks exclusions, grouped replacements, collisions, explicit positions and recovery waits',()=>{
  const indexed=fixture(true),open=fixture(false)
  const compare=(change:(data:MowerSchedulingData)=>void,explicit?:Set<string>)=>{
   change(indexed);change(open)
   expect(correction(indexed,explicit)).toEqual(correction(open,explicit))
  }
  compare(data=>{cover(data,'A');cover(data,'C')})
  compare(data=>data.excludedCandidates.add('RA'))
  compare(data=>{data.excludedCandidates.clear();data.operators.C!.group='side'})
  compare(data=>{data.operators.C!.group='main';data.operators.RB!.setProjectedPosition('work',0)})
  compare(data=>data.operators.RB!.setProjectedPosition('',-1),new Set(['work\0'+'0']))
  compare(data=>data.waitingRecoveryNames.add('A'))
  compare(data=>{data.waitingRecoveryNames.clear();data.groupRecoveryFullMembers.main=['C']})
 })
})

describe('ordinary roster invalidation',()=>{
 it('keeps workshop checks and tied requests before the last eligible worker',()=>{
  const run=(owned:boolean,available:number,workshopMood:number)=>{
   const data=fixture(owned),queue=new MowerTaskQueue()
   data.dorms.length=available
   data.operators.A!.mood=workshopMood
   data.operators.A!.workshop=true
   data.operators.B!.mood=16
   data.operators.C!.mood=16
   data.policy.groupRestingThresholds={main:8/24,side:16/24}
   const blocked:string[][]=[]
   const plan=planMowerOrdinary(data,queue,{onBlocked:names=>blocked.push(names)})
   return {plan,blocked,beds:data.dorms.map(b=>b.name),tasks:queue.tasks.map(t=>[t.type,t.metadata,t.plan,t.coordinationRequestNames])}
  }
  for(const available of [1,2,4])for(const mood of [8,8.000001,16,16.000001,20]){
   const result=run(true,available,mood)
   expect(result).toEqual(run(false,available,mood))
   // A is above its own threshold but can still stop the later side group.
   if(available===1&&mood>8&&mood<=16)expect(result.blocked).toEqual([])
   if(available===1&&mood>16)expect(result.blocked).toEqual([['B','D']])
   if(available===4)expect(result.plan?.work).toContain('RB')
  }
 })
 it('keeps projected group and replacement changes local even before first ordinary use',()=>{
  const data=fixture(true)
  data._roleList('workers')
  const clone=data.cloneForProjection()
  clone.operators.A!.replacement=['RB','RA']
  expect(clone._ordinaryRoster()?.preferred).toEqual([0])
  expect(data._ordinaryRoster()?.preferred).toEqual([])
  clone.operators.A!.groupBindings=[{group:'main',replacement:['RA']},{group:'side',replacement:['RB']}]
  expect(clone._ordinaryRoster()?.correction).toBeUndefined()
  expect(data._ordinaryRoster()?.correction).toBeDefined()
  data.operators.F=new MowerOperatorState({name:'F',mood:2,timeStampMicros:0})
  expect(mowerRegisteredDormPeers(data)[0]).toBe('F')
  expect(mowerRegisteredDormPeers(clone)).not.toContain('F')
 })
 it('uses live limits, estimates and priorities without reordering tied requests',()=>{
  const indexed=fixture(true),open=fixture(false)
  for(const data of [indexed,open]){
   expect(mowerResting(data,new MowerTaskQueue())).toEqual({})
   data.operators.A!.mood=16
   data.operators.B!.mood=16
   data.policy.groupRestingThresholds={main:16/24,side:16/24}
   data.dormMoodEstimates.set('C',[15,1])
   data.nowMicros=1
  }
  const result=mowerResting(indexed,new MowerTaskQueue())
  expect(result).toEqual(mowerResting(open,new MowerTaskQueue()))
  expect(result.work).toContain('RA')
 })
 it('keeps publicly editable slots, roles and replacement arrays live',()=>{
  const data=fixture(false)
  expect(correction(data).plan).toEqual({})
  data.plan.work![1]='RC'
  expect(correction(data).plan.work?.[1]).toBe('RC')
  data.plan.work![1]='B'
  cover(data,'A');cover(data,'C')
  expect(correction(data).plan).toEqual({})
  data.operators.A!.replacement[0]='RB'
  expect(correction(data).plan.work?.[0]).toBe('RB')
  expect(mowerRegisteredDormPeers(data)).toContain('RD')
  data.operators.RD!.workaholic=true
  expect(mowerRegisteredDormPeers(data)).not.toContain('RD')
 })
})
