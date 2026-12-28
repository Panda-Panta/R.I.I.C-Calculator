import {describe,it,expect} from 'vitest'
import oracle from './fixtures/mower-run-entry-alpha.json'
import {MowerTask,MowerTaskQueue,MOWER_TASK_TYPES as T} from './mowerTaskQueue'
import {prepareMowerRunEntry,nextMowerRunRecoveryMicros} from './mowerRunLifecycle'
describe('actual default Mower run force entry',()=>{
 for(const c of oracle.predicateCases)it(c.input.id,()=>{
  const q=new MowerTaskQueue()
  if(c.input.id!=='empty'){const t=new MowerTask();t.timeMicros=c.input.id==='exact-now'?0:c.input.id==='past-one-microsecond'?-1:3_600_000_000;q.tasks.push(t)}
  const old=q.tasks.length;prepareMowerRunEntry(q,0)
  expect(q.tasks.length-old).toBe(c.output.added);expect(q.tasks.map(t=>t.timeMicros)).toEqual(c.output.timesMicros)
 })
 it('retains source protected types and appends a fresh empty task after a 15 minute stale clear',()=>{
  const q=new MowerTaskQueue();const old=new MowerTask({type:T.SHIFT_ON,plan:{room:['A']}});old.timeMicros=-900_000_001
  const protectedTask=new MowerTask({time:1,type:T.SKILL_UPGRADE});q.tasks=[old,protectedTask]
  prepareMowerRunEntry(q,0);expect(q.tasks[0]).toBe(protectedTask);expect(q.tasks).not.toContain(old);expect(q.tasks[1]!.timeMicros).toBe(0)
 })
 it('does not create an entry task when any skill-upgrade task is retained',()=>{
  const q=new MowerTaskQueue();q.tasks=[new MowerTask({time:1,type:T.SKILL_UPGRADE})];prepareMowerRunEntry(q,0);expect(q.tasks).toHaveLength(1)
 })
})

describe('October 24 native stale-task preservation',()=>{
 it('preserves an unconfirmed group target and its original deadline while rebuilding stale ordinary work',()=>{
  const queue=new MowerTaskQueue(),pending=new MowerTask({type:T.SHIFT_OFF,time:0,plan:{room_1_1:['cover']}})
  pending.groupShiftExpected={'room_1_1\u00000':'cover'}
  const stale=new MowerTask({type:T.SELF_CORRECTION,time:0})
  queue.tasks=[pending,stale]
  prepareMowerRunEntry(queue,3_600_000_000,true)
  expect(queue.tasks).toContain(pending)
  expect(pending.timeMicros).toBe(0)
  expect(queue.tasks).not.toContain(stale)
  queue.tasks=[pending]
  expect(nextMowerRunRecoveryMicros(queue,0,true)).toBe(1)
 })
 it('preserves the original personal-limit task and deadline when ordinary stale work is rebuilt',()=>{
  const queue=new MowerTaskQueue(),release=new MowerTask({type:T.RELEASE_DORM,time:0,plan:{dormitory_1:['Free']},strictMoodLimit:true})
  const stale=new MowerTask({type:T.SELF_CORRECTION,time:0,plan:{room_1_1:['A']}})
  queue.tasks=[release,stale]
  prepareMowerRunEntry(queue,3_600_000_000,true)
  expect(queue.tasks).toContain(release)
  expect(release.timeMicros).toBe(0)
  expect(queue.tasks).not.toContain(stale)
 })
 it('does not repeatedly rebuild a queue solely because personal release is overdue',()=>{
  const queue=new MowerTaskQueue(),release=new MowerTask({type:T.RELEASE_DORM,time:0,plan:{dormitory_1:['Free']},strictMoodLimit:true})
  queue.tasks=[release]
  prepareMowerRunEntry(queue,3_600_000_000,true)
  expect(queue.tasks).toEqual([release])
 })
})

describe('entry scan and stale wake boundaries',()=>{
 it.each([false,true])('preserves stale skill work and respects which versions rebuild it (alpha=%s)',alpha=>{
  const q=new MowerTaskQueue(),skill=new MowerTask({type:T.SKILL_UPGRADE})
  q.tasks=[skill]
  prepareMowerRunEntry(q,900_000_001,alpha)
  expect(q.tasks[0]).toBe(skill)
  expect(q.tasks.map(t=>t.timeMicros)).toEqual(alpha?[0]:[0,900_000_001])
 })
 it('ignores failed skills and ideal orders when deciding whether an entry task is needed',()=>{
  const q=new MowerTaskQueue(),skill=new MowerTask({type:T.SKILL_UPGRADE})
  skill.executionFailure={reason:'unavailable',rooms:[],snapshot:{intent:'',observations:{}}}
  const order=new MowerTask({type:T.RUN_ORDER}),refresh=new MowerTask({type:T.REFRESH_TIME})
  const now=900_000_001
  q.tasks=[order,refresh,skill]
  expect(nextMowerRunRecoveryMicros(q,now,true,{adjustForRunOrders:false})).toBe(now+1)
  prepareMowerRunEntry(q,now,true,{adjustForRunOrders:false})
  expect(q.tasks.slice(0,3)).toEqual([order,refresh,skill])
  expect(q.tasks[3]?.timeMicros).toBe(now)
 })
 it('rebuilds one microsecond after the stale threshold and keeps later alpha work in order',()=>{
  const q=new MowerTaskQueue(),stale=new MowerTask({type:T.SHIFT_OFF})
  const clue=new MowerTask({time:1,type:T.CLUE}),held=new MowerTask({time:0,type:T.NOT_SPECIFIC})
  held.executionRetained=true
  const future=new MowerTask({time:2,type:T.RUN_ORDER})
  q.tasks=[clue,stale,held,future]
  const initial=q.tasks
  prepareMowerRunEntry(q,900_000_000,true)
  expect(q.tasks).toBe(initial)
  expect(nextMowerRunRecoveryMicros(q,1,true)).toBe(900_000_001)
  prepareMowerRunEntry(q,900_000_001,true)
  expect(q.tasks.slice(0,-1)).toEqual([clue,held,future])
  expect(q.tasks[q.tasks.length-1]?.timeMicros).toBe(900_000_001)
 })
 it('uses a peer wake when the first ordinary task is a protected alpha return',()=>{
  const q=new MowerTaskQueue(),held=new MowerTask({type:T.SHIFT_ON})
  held.groupShiftExpected={slot:'A'}
  const due=new MowerTask({type:T.SHIFT_OFF})
  due.timeMicros=1234
  q.tasks=[held,due]
  expect(nextMowerRunRecoveryMicros(q,1200,true)).toBe(1234)
  expect(nextMowerRunRecoveryMicros(q,1234,true)).toBe(900_001_235)
 })
})
