import {describe,it,expect} from 'vitest'
import {createRosterRuntime,settleRoster,advanceRoster,nextRosterActionHours,type RuntimeConfig} from './rosterRuntime'
import {createClosedMowerClock,getMowerPhysicalMutationEpochs,getMowerSourceRuntime,makeMowerSchedulingData,mowerRunOrderContext,settleMowerSource} from './mowerSourceRuntime'
import {MowerOperatorState} from './mowerOperatorState'
import {mowerUpdateDetail} from './mowerObservations'
import {alphaRestingTier} from './mowerAlphaDorm'
import {MowerTask,MOWER_TASK_TYPES as T,toMowerMicros} from './mowerTaskQueue'
import {evaluateBackupExpression} from './backupPlans'
import {retainMowerFailedTask} from './mowerTaskFailure'
import {invalidateMowerReplacementChecks} from './mowerReplacementCheck'
import {completeMowerGroupConfirmation} from './mowerGroupConfirmation'
import {createDefaultWorkspace} from '../workbench/defaults'
import {compileRosterSchedule} from './compileRosterSchedule'
import {compiledScheduleToRuntimeConfig} from './scheduleAdapter'
import {resolveOperatorCharId} from '../domain/operatorIdentifiers'
const rates={workRate:()=>1,recoveryRate:()=>4}
function fixture():RuntimeConfig {
 const keepers=['K1','K2','K3','K4']
 return {positions:[{id:'room_1_1_0',roomId:'room_1_1',primary:'A',candidates:['R'],lowerLimit:0,upperLimit:24,shiftOffThreshold:15},...keepers.map((name,i)=>({id:'dormitory_1_'+i,roomId:'dormitory_1',primary:name,candidates:[],permanent:true,dormitory:true}))],beds:[{id:'dormitory_1_4',roomId:'dormitory_1',vip:true}],initialMorale:{A:16,R:24},idleOperators:[],mowerPolicy:{restingThreshold:.65,powerPlantCount:2,opeRestingPriority:[]},mowerSourcePlan:{room_1_1:[{agent:'A',group:'',replacement:['R']}],dormitory_1:[...keepers.map(name=>({agent:name,group:'',replacement:[]})),{agent:'Free',group:'',replacement:[]}]},mowerSourceRules:{workaholic:[],exhaustRequire:[],restInFull:[],lowPriority:[],refreshDrained:[],lingMode:0}}
}
describe('integrated Mower source scheduler',()=>{
 it.each([false,true])('keeps ordered replacement rows current across run-order and backup changes (private=%s)',privateRoster=>{
  const s=createRosterRuntime(fixture())
  getMowerPhysicalMutationEpochs(s).privateRoster=privateRoster
  const source=getMowerSourceRuntime(s),[initial]=mowerRunOrderContext(s,source)
  expect(Object.keys(initial.plan)).toEqual(['dormitory_1','room_1_1'])
  expect(initial.plan.room_1_1![0]!.replacement).toEqual(['R'])
  source.data.runOrderRooms.room_1_1={}
  s.config.mowerTaskScheduling={configuredDelayMinutes:8}
  if(!privateRoster)s.config.mowerSourcePlan!.room_1_1=[{agent:'A',group:'',replacement:['B']}]
  const [next]=mowerRunOrderContext(s,source)
  expect(next.runOrderRooms).toEqual(['room_1_1'])
  expect(next.configuredDelayMinutes).toBe(8)
  expect(next.plan.room_1_1![0]!.replacement).toEqual([privateRoster?'R':'B'])
  s.config.mowerSourcePlan={...s.config.mowerSourcePlan,room_1_1:[{agent:'A',group:'',replacement:['C']}]}
  expect(mowerRunOrderContext(s,source)[0].plan.room_1_1![0]!.replacement).toEqual(['C'])
  s.config=fixture()
  expect(mowerRunOrderContext(s,source)[0].plan.room_1_1![0]!.replacement).toEqual(['R'])
 })
 it.each([false,true])('reconciles a confirmed bed on the last retry and preserves the room return (deferred=%s)',deferred=>{
  const config=fixture(),room='dormitory_1'
  config.mowerAlpha=true
  config.mowerDeviceTiming={roomReturnMicros:500_000}
  config.mowerRunLoopClock={minimumClockStepMicros:1,notificationSleepMicros:1_000_000}
  config.initialMorale!.X=10
  config.idleOperators=['X']
  const s=createRosterRuntime(config)
  getMowerPhysicalMutationEpochs(s).privateRoster=true
  const source=getMowerSourceRuntime(s),data=source.data
  source.firstInit=source.initial=source.startupRunOrderCheckPending=false
  mowerUpdateDetail(data,'A',16,'room_1_1',0,true)
  const keepers=['K1','K2','K3','K4']
  for(const [i,name] of keepers.entries())mowerUpdateDetail(data,name,24,room,i,true)
  const task=new MowerTask({time:0,plan:{[room]:[...keepers,'X']}})
  if(deferred)task.arrangementRetryRoom=room
  source.queue.tasks=[task]
  const reads:number[]=[],last=deferred?1_000_000:1_500_000
  for(let micros=0;micros<=last;micros+=500_000){
   s.time=micros/3_600_000_000
   settleMowerSource(s,{...rates,recoveryRate:name=>{
    if(name==='X'){reads.push(data.nowMicros);if(data.nowMicros<last)throw Error('transient timer read')}
    return 4
   }})
   expect(source.execution?.wakeMicros).toBe(micros+500_000)
   expect(s.bedOccupants.dormitory_1_4).toBe('X')
   expect(Object.keys(task.plan)).toEqual(micros<last?[room]:[])
  }
  expect(reads).toEqual(deferred?[0,500_000,1_000_000]:[0,500_000,1_000_000,1_500_000])
  expect(task.arrangementRetryRoom).toBeUndefined()
  expect(data.getDormByName('X')?.[1].timeMicros).toBe(last+toMowerMicros(3.5))
 })
 it.each([false,true])('replays each device boundary at microsecond resolution on a private clock (alpha=%s)',alpha=>{
  function replay(closed:boolean){
   const config=fixture()
   config.mowerAlpha=alpha
   const s=createRosterRuntime(config)
   settleRoster(s,rates)
   const source=getMowerSourceRuntime(s)
   s.config.mowerDeviceTiming={roomReturnMicros:500_000}
   s.config.mowerRunLoopClock={minimumClockStepMicros:1,notificationSleepMicros:1_000_000}
   source.queue.tasks=[new MowerTask({time:s.time,type:T.SHIFT_OFF,plan:{room_1_1:['R'],dormitory_1:['K1','K2','K3','K4','A']}})]
   const clock=closed?createClosedMowerClock(s,rates):{
    settle:()=>settleRoster(s,rates),nextActionHours:()=>nextRosterActionHours(s,rates),
   }
   clock.settle()
   const observations=[]
   for(const micros of [499_999,1,200_000,300_000]){
    advanceRoster(s,micros/3_600_000_000,rates)
    const next=clock.nextActionHours()
    if(next===0)clock.settle()
    observations.push(structuredClone({next,now:source.data.nowMicros,wake:source.execution?.wakeMicros,events:s.events,
     bed:s.bedOccupants,work:s.occupants,morale:s.morale,trace:source.trace,queue:source.queue.tasks,transitions:source.data.pendingGroupTransitions,
     read:source.data.operators.A!.timeStampMicros,diagnostics:s.diagnostics,deadlines:s.returnDeadlines}))
   }
   return observations
  }
  const actual=replay(true)
  expect(actual).toStrictEqual(replay(false))
  expect(actual.map(o=>toMowerMicros(o.next))).toEqual([1,0,300_000,0])
  expect(actual[0]!.bed.dormitory_1_4).toBeUndefined()
  expect(actual[1]!.bed.dormitory_1_4).toBe('A')
  expect(actual[3]!.wake).toBeUndefined()
 })
 it('reconsiders new exhaust-support work after each native phase yields',()=>{
  const s=createRosterRuntime(fixture())
  settleRoster(s,rates)
  s.config.mowerRunLoopClock={minimumClockStepMicros:1,notificationSleepMicros:1_000_000}
  const source=getMowerSourceRuntime(s),clock=createClosedMowerClock(s,rates)
  const orphan=new MowerTask({time:1})
  orphan.exhaustSupport=true
  orphan.coordinationRequestNames=['A']
  const seen:boolean[]=[]
  function* steps(){
   yield {room:'',delayMicros:5}
   source.queue.tasks.push(orphan)
   yield {room:'',delayMicros:10}
   seen.push(source.queue.tasks.includes(orphan))
   yield {room:'',delayMicros:15}
  }
  source.phaseExecution={steps:steps(),wakeMicros:0,skipPlanning:true}
  clock.settle()
  for(const micros of [5,10]){
   expect(toMowerMicros(clock.nextActionHours())).toBe(micros)
   advanceRoster(s,clock.nextActionHours(),rates)
   expect(clock.nextActionHours()).toBe(0)
   clock.settle()
   expect(source.queue.tasks.includes(orphan)).toBe(micros===5)
  }
  expect(seen).toEqual([false])
  expect(toMowerMicros(clock.nextActionHours())).toBe(15)
 })
 it('keeps standby policy and independent state while retiring temporary promotion during a rebuild',()=>{
  const config=fixture();config.mowerAlpha=true;config.mowerSourceRules!.standby=['A']
  config.mowerSourcePlan!.room_1_1![0]!.group='g'
  config.mowerPolicy!.groupMoodGapExclusions=['other','saved']
  const state=createRosterRuntime(config),source=getMowerSourceRuntime(state)
  mowerUpdateDetail(source.data,'A',0,'dormitory_1',4,true)
  mowerUpdateDetail(source.data,'A',24,'dormitory_1',4,true)
  source.data.groupShiftState.g=true
  source.data.groupRecoveryFullMembers.g=['A']
  source.data.groupRecoveryReturnMicros.g=12345
  source.data.operators.A!.standbyLowPriority=true // Legacy snapshots may still contain the retired marker.
  const rebuilt=makeMowerSchedulingData(state,source),op=rebuilt.operators.A!
  expect(rebuilt.groupMoodGapExclusions).toEqual(['other','saved'])
  rebuilt.groupMoodGapExclusions.push('extra')
  expect(source.data.groupMoodGapExclusions).toEqual(['other','saved'])
  expect(config.mowerPolicy!.groupMoodGapExclusions).toEqual(['other','saved'])
  expect(rebuilt.groupRecoveryReturnMicros.g).toBe(12345)
  rebuilt.groupRecoveryReturnMicros.g=67890
  expect(source.data.groupRecoveryReturnMicros.g).toBe(12345)
  expect(op).not.toBe(source.data.operators.A)
  expect(op.mood).toBe(24)
  expect(op.standbyLowPriority).toBe(false)
  expect(alphaRestingTier(rebuilt,'A')).toBe(6)
  expect(rebuilt.canStandby(op)).toBe(true)
  expect(rebuilt.isGroupShiftAnchor(op)).toBe(false)
  mowerUpdateDetail(rebuilt,'A',12,'room_1_1',0,true)
  expect(op.standbyLowPriority).toBe(false)
  expect(alphaRestingTier(rebuilt,'A')).toBe(4)
 })
 it('wakes from retained tasks rather than ordinary morale threshold crossings',()=>{
  const s=createRosterRuntime(fixture());settleRoster(s,rates)
  expect(s.occupants.room_1_1_0).toBe('A');expect(s.bedOccupants.dormitory_1_4).toBe('R')
  expect(nextRosterActionHours(s,rates)).toBe(2.5)
  advanceRoster(s,.4,rates)
  expect(nextRosterActionHours(s,rates)).toBeCloseTo(2.1)
  advanceRoster(s,2.1,rates);settleRoster(s,rates)
  expect(s.occupants.room_1_1_0).toBe('R');expect(s.bedOccupants.dormitory_1_4).toBe('A')
  const source=getMowerSourceRuntime(s),bed=source.data.dorms[0]!
  expect(bed.timeMicros!/3_600_000_000).toBeCloseTo(5.125)
  expect(nextRosterActionHours(s,rates)).toBeCloseTo(2.625-8/60)
 })
 it('records a completed return so only an immediate repeat receives the stability delay',()=>{
  const s=createRosterRuntime(fixture());settleRoster(s,rates)
  advanceRoster(s,2.5,rates);settleRoster(s,rates)
  advanceRoster(s,nextRosterActionHours(s,rates),rates);settleRoster(s,rates)
  const data=getMowerSourceRuntime(s).data
  expect(s.occupants.room_1_1_0).toBe('A')
  expect(data.recentShiftOnByRestUnit.get('operator:A')).toBe(data.nowMicros)
 })
 it('evaluates backup moods from the source cache rather than physical simulation values',()=>{
  const c=fixture(),id='char_237_gravel';c.positions[0]!.primary=id;c.mowerSourcePlan!.room_1_1![0]!.agent=id;c.initialMorale={[id]:10,R:24}
  const s=createRosterRuntime(c),data=getMowerSourceRuntime(s).data,op=data.operators[id]!
  op.mood=10;op.timeStampMicros=0;op.depletionRate=1;op.currentRoom='room_1_1';op.currentIndex=0
  s.time=1;data.nowMicros=3_600_000_000;s.morale[id]=8
  expect(evaluateBackupExpression("op_data.operators['砾'].current_mood() < 8.5",s)).toBe(false)
  expect(evaluateBackupExpression("op_data.operators['砾'].current_mood() == 9",s)).toBe(true)
 })
 it('keeps a task one microsecond in the future pending until the actual source clock advances',()=>{
  const s=createRosterRuntime(fixture());settleRoster(s,rates);const source=getMowerSourceRuntime(s),task=new MowerTask({type:T.NOT_SPECIFIC});task.timeMicros=1;source.queue.tasks.push(task)
  settleRoster(s,rates);expect(source.queue.tasks).toContain(task);expect(nextRosterActionHours(s,rates)).toBe(1/3_600_000_000)
  advanceRoster(s,1/3_600_000_000,rates);settleRoster(s,rates);expect(source.queue.tasks).not.toContain(task)
 })
 it('does not execute a derived task removed during the BEGINNING phase',()=>{
  const s=createRosterRuntime(fixture());settleRoster(s,rates);const source=getMowerSourceRuntime(s),old=new MowerTask({type:T.SHIFT_ON,plan:{room_1_1:['R']}});source.queue.tasks.unshift(old)
  settleRoster(s,rates,0,phase=>{if(phase==='BEGINNING'&&source.queue.tasks.includes(old))source.queue.consume(old);return false})
  expect(s.occupants.room_1_1_0).toBe('A');expect(source.trace.some(t=>t.type==='SHIFT_ON'&&t.plan.room_1_1?.includes('R'))).toBe(false)
 })
 it.each([false,true])('ends a removed entry task on the existing clock even with a future queue head (unsorted=%s)',unsorted=>{
  const config=fixture();config.mowerRunLoopClock={minimumClockStepMicros:1,notificationSleepMicros:1_000_000}
  const s=createRosterRuntime(config);settleRoster(s,rates)
  const source=getMowerSourceRuntime(s),removed=new MowerTask({type:T.SHIFT_ON,plan:{room_1_1:['R']}}),next=new MowerTask({plan:{room_1_1:['Current']}})
  source.queue.tasks=[removed,next];delete source.runReturn
  settleRoster(s,rates,0,phase=>{if(phase==='BEGINNING'){source.queue.consume(removed);if(unsorted)source.queue.tasks=[new MowerTask({time:1}),next]}return false})
  expect(source.queue.tasks).not.toContain(removed);expect(source.queue.tasks).toContain(next)
  expect(next.timeMicros).toBe(0)
  expect(nextRosterActionHours(s,rates)).toBe(1/3_600_000_000)
  advanceRoster(s,1/3_600_000_000,rates);settleRoster(s,rates)
  expect(source.queue.tasks).not.toContain(next)
  expect(s.occupants.room_1_1_0).toBe('A')
 })
 it('preserves an old observation when a Current-only room task is an exact no-op',()=>{
  const s=createRosterRuntime(fixture());settleRoster(s,rates);const source=getMowerSourceRuntime(s),task=new MowerTask({time:1,plan:{room_1_1:['Current']}});source.queue.tasks.push(task)
  advanceRoster(s,1,rates);settleRoster(s,rates)
  expect(source.data.operators.A!.timeStampMicros).toBe(0);expect(source.data.operators.A!.mood).toBe(16)
 })
 it('checks BEGINNING once when task execution and ordinary planning belong to the same run',()=>{
  const s=createRosterRuntime(fixture());settleRoster(s,rates);const source=getMowerSourceRuntime(s),phases:string[]=[];source.queue.tasks.push(new MowerTask({time:1,plan:{room_1_1:['Current']}}))
  advanceRoster(s,1,rates);settleRoster(s,rates,0,phase=>{phases.push(phase);return false})
  expect(phases.filter(phase=>phase==='BEGINNING')).toEqual(['BEGINNING'])
 })
 it('checks AFTER_PLANNING after a blocked EXHAUST_OFF when the first retained task is SHIFT_ON',()=>{
  const s=createRosterRuntime(fixture());settleRoster(s,rates);const source=getMowerSourceRuntime(s),phases:string[]=[]
  source.data.operators.A!.replacement=[]
  source.queue.tasks=[new MowerTask({type:T.EXHAUST_OFF,metadata:'A'}),new MowerTask({time:1,type:T.SHIFT_ON,plan:{room_1_1:['A']}})]
  settleRoster(s,rates,0,phase=>{phases.push(phase);return false})
  expect(phases.filter(phase=>phase==='AFTER_PLANNING')).toEqual(['AFTER_PLANNING'])
 })
 it('advances the production clock between rooms without repeating the run entry or rebuilding metadata early',()=>{
  const c=fixture();c.mowerDeviceTiming={roomReturnMicros:500_000}
  const s=createRosterRuntime(c);settleRoster(s,rates)
  const source=getMowerSourceRuntime(s)
  expect(nextRosterActionHours(s,rates)).toBe(500_000/3_600_000_000)
  advanceRoster(s,500_000/3_600_000_000,rates);settleRoster(s,rates)
  const startedAt=s.time,phases:{phase:string;time:number}[]=[]
  source.queue.tasks=[new MowerTask({time:s.time,type:T.SHIFT_OFF,plan:{room_1_1:['R'],dormitory_1:['K1','K2','K3','K4','A']}})]
  settleRoster(s,rates,0,phase=>{phases.push({phase,time:s.time});return false})
  expect(s.occupants.room_1_1_0).toBe('R');expect(s.bedOccupants.dormitory_1_4).toBeUndefined()
  expect(source.execution).toBeDefined();expect(phases.map(p=>p.phase)).not.toContain('BEFORE_PLANNING')
  advanceRoster(s,500_000/3_600_000_000,rates);settleRoster(s,rates)
  expect(s.bedOccupants.dormitory_1_4).toBe('A')
  expect(source.data.operators.A!.timeStampMicros).toBe(1_000_000)
  expect(source.queue.tasks.some(t=>t.type===T.SHIFT_ON)).toBe(false)
  advanceRoster(s,500_000/3_600_000_000,rates);settleRoster(s,rates)
  expect(source.execution).toBeUndefined();expect(source.queue.tasks.some(t=>t.type===T.SHIFT_ON)).toBe(true)
  expect(phases.filter(p=>p.phase==='BEGINNING')).toEqual([{phase:'BEGINNING',time:startedAt}])
  // A protected complete shift does not expose its intermediate occupancy to backups.
  expect(phases.some(p=>p.phase==='BEFORE_DORM')).toBe(false)
  expect(phases.find(p=>p.phase==='BEFORE_PLANNING')?.time).toBeCloseTo(startedAt+1_000_000/3_600_000_000,12)
 })
 it('preserves the actual working departure observation while waiting for a dorm room',()=>{
  const c=fixture();c.mowerAlpha=true;c.mowerDeviceTiming={roomReturnMicros:500_000}
  const s=createRosterRuntime(c);settleRoster(s,rates)
  advanceRoster(s,nextRosterActionHours(s,rates),rates);settleRoster(s,rates)
  const source=getMowerSourceRuntime(s),op=source.data.operators.A!
  s.morale.A=5;op.mood=16;op.timeStampMicros=0;op.depletionRate=1
  source.queue.tasks=[new MowerTask({time:s.time,type:T.SHIFT_OFF,plan:{room_1_1:['R'],dormitory_1:['K1','K2','K3','K4','A']}})]
  settleRoster(s,rates)
  expect(s.occupants.room_1_1_0).toBe('R')
  expect(op.currentRoom).toBe('')
  expect(op.mood).toBe(5)
  expect(op.timeStampMicros).toBe(source.data.nowMicros)
  expect(op.moodIsPrediction).toBe(false)
  expect(op.depletionRate).toBe(0)
  expect(op.currentMood(source.data.nowMicros+3_600_000_000)).toBe(5)
 })
 it.each([undefined,0])('does not promote an unread working departure with timestamp %s',stamp=>{
  const c=fixture();c.mowerAlpha=true;c.mowerDeviceTiming={roomReturnMicros:500_000}
  const s=createRosterRuntime(c);settleRoster(s,rates)
  advanceRoster(s,nextRosterActionHours(s,rates),rates);settleRoster(s,rates)
  const source=getMowerSourceRuntime(s),op=source.data.operators.A!
  s.morale.A=5;op.mood=16;op.timeStampMicros=stamp;op.depletionRate=1
  // A Fiammetta restoration does not read the departing work-room operator.
  source.queue.tasks=[new MowerTask({time:s.time,type:T.FIAMMETTA,plan:{room_1_1:['R']}})]
  settleRoster(s,rates)
  expect(s.occupants.room_1_1_0).toBe('R')
  expect(op.currentRoom).toBe('')
  expect(op.mood).toBe(16)
  expect(op.timeStampMicros).toBeUndefined()
 })
 it('establishes recovery before an exact dorm no-op and preserves the final list',()=>{
  const c=fixture(),s=createRosterRuntime(c);settleRoster(s,rates)
  const source=getMowerSourceRuntime(s),data=source.data
  data.operators.K1!.singleRecoveryManager=true
  data.operators.R!.mood=10;s.morale.R=10
  const list=['K1','K2','K3','K4','R'],task=new MowerTask({plan:{dormitory_1:list}})
  source.queue.tasks=[task];settleRoster(s,rates)
  expect(list).toEqual(['K1','K2','K3','K4','R'])
  expect(data.operators.R!.dormRecoveryRoom).toBe('dormitory_1')
  expect(data.operators.R!.dormRecoveryIndex).toBe(4)
  expect(Object.values(s.bedOccupants)).toContain('R')
 })

 it('preserves strict run entry and advances only at a completed run boundary',()=>{
  const c=fixture();c.mowerRunLoopClock={minimumClockStepMicros:1,notificationSleepMicros:1_000_000}
  const s=createRosterRuntime(c);s.bedOccupants.dormitory_1_4='R'
  const source=getMowerSourceRuntime(s)
  const initial=source.queue.tasks[0]!,future=new MowerTask({time:1});source.queue.tasks.push(future)
  settleRoster(s,rates)
  expect(source.queue.tasks).not.toContain(initial)
  expect(source.queue.tasks.some(t=>t!==future&&t.timeMicros===0)).toBe(true)
  expect(s.time).toBe(0);expect(nextRosterActionHours(s,rates)).toBe(1/3_600_000_000)
  advanceRoster(s,1/3_600_000_000,rates);settleRoster(s,rates)
  expect(source.queue.tasks).toEqual([future])
  expect(nextRosterActionHours(s,rates)).toBe(1_000_000/3_600_000_000)
  advanceRoster(s,1_000_000/3_600_000_000,rates);settleRoster(s,rates)
  expect(source.queue.tasks).toEqual([future]);expect(future.timeMicros).toBe(3_600_000_000)
  expect(s.time*3_600_000_000).toBeCloseTo(1_000_001,5)
 })

 it('vacates a Current dorm bed when its operator is explicitly moved to another bed',()=>{
  const c=fixture();c.idleOperators=['X','Y'];c.mowerDeviceTiming={roomReturnMicros:500_000};c.mowerRunLoopClock={minimumClockStepMicros:1,notificationSleepMicros:1_000_000}
  c.positions=c.positions.filter(p=>p.id!=='dormitory_1_3')
  c.beds=[{id:'dormitory_1_3',roomId:'dormitory_1',vip:true},{id:'dormitory_1_4',roomId:'dormitory_1',vip:false}]
  c.mowerSourcePlan!.dormitory_1=[...['K1','K2','K3'].map(agent=>({agent,group:'',replacement:[]})),{agent:'Free',group:'',replacement:[]},{agent:'Free',group:'',replacement:[]}]
  const s=createRosterRuntime(c),source=getMowerSourceRuntime(s);source.initial=false
  s.occupants.room_1_1_0='R';s.bedOccupants.dormitory_1_4='A';s.morale.A=8
  for(const [index,name] of ['K1','K2','K3','','A'].entries())if(name){const op=source.data.operators[name]!;op.currentRoom='dormitory_1';op.currentIndex=index;op.mood=s.morale[name]??24;op.timeStampMicros=0}
  source.data.operators.R!.currentRoom='room_1_1';source.data.operators.R!.currentIndex=0;source.data.operators.K1!.singleRecoveryManager=true
  const task=new MowerTask({plan:{dormitory_1:['Current','Current','Current','A','Current']}});source.queue.tasks=[task]
  for(let attempt=0;attempt<20&&source.queue.tasks.includes(task);attempt++){
   settleRoster(s,rates)
   if(source.queue.tasks.includes(task))advanceRoster(s,Math.max(nextRosterActionHours(s,rates),1/3_600_000_000),rates)
  }
  expect(source.queue.tasks).not.toContain(task)
  expect(source.error).toBeFalsy()
  expect(s.bedOccupants.dormitory_1_3).toBe('A')
  expect(Object.values(s.bedOccupants).filter(name=>name==='A')).toHaveLength(1)
  expect(s.diagnostics.some(d=>d.code==='mower-task-exception')).toBe(false)
 })

})

 it('selects Fiammetta targets from cached mood without an extra candidate-room read',()=>{
  const config=fixture(),fia='char_300_phenxi';config.mowerAlpha=true
  config.positions[1]!.primary=fia;config.mowerSourcePlan!.dormitory_1![0]!.agent=fia
  config.initialMorale={A:24,R:24,[fia]:24};config.fiammetta={operatorId:fia,orderedTargets:['A'],fool:true,threshold:1}
  const state=createRosterRuntime(config);settleRoster(state,rates)
  const source=getMowerSourceRuntime(state),candidate=source.data.operators.A!
  // Start this cached-selection scenario after Fiammetta has recovered from her initial 16.
  expect(state.morale[fia]).toBe(16)
  state.morale[fia]=24;source.data.operators[fia]!.mood=24
  expect(candidate.mood).toBe(24);candidate.depletionRate=0;candidate.timeStampMicros=source.data.nowMicros
  state.morale.A=10;source.queue.tasks=[new MowerTask({time:state.time,type:T.FIAMMETTA})]
  settleRoster(state,rates)
  expect(state.events.find(event=>event.type==='fiammetta')).toBeUndefined()
  expect(state.morale.A).toBe(10);expect(state.morale[fia]).toBe(24)
  expect(candidate.mood).toBe(24)
  expect(source.queue.tasks.some(task=>task.type===T.FIAMMETTA)).toBe(false)
 })

 it('resets learned working depletion after Fiammetta charge-room restoration',()=>{
  const config=fixture(),fia='char_300_phenxi';config.mowerAlpha=true
  config.positions[1]!.primary=fia;config.mowerSourcePlan!.dormitory_1![0]!.agent=fia
  config.initialMorale={A:24,R:24,[fia]:24};config.fiammetta={operatorId:fia,orderedTargets:['A'],fool:true,threshold:21.6}
  const state=createRosterRuntime(config);settleRoster(state,rates)
  const source=getMowerSourceRuntime(state);source.data.operators.A!.depletionRate=.7;source.data.operators.A!.mood=10;state.morale.A=10
  source.queue.tasks=[new MowerTask({time:state.time,type:T.FIAMMETTA})]
  settleRoster(state,rates)
  expect(state.events.some(e=>e.type==='fiammetta')).toBe(true)
  expect(state.occupants.room_1_1_0).toBe('A')
  expect(source.data.operators.A!.depletionRate).toBe(0)
 })

 it.each([false,true])('refreshes alpha dorm timers after a confirmed arrangement (exact no-op=%s)',same=>{
  const config=fixture();config.mowerAlpha=true;config.idleOperators=['X']
  const state=createRosterRuntime(config);settleRoster(state,rates)
  const source=getMowerSourceRuntime(state),op=source.data.operators.R!,bed=source.data.getDormByName('R')![1]
  state.time=1;source.data.nowMicros=3_600_000_000
  state.morale.R=24;op.mood=24;op.timeStampMicros=0;op.depletionRate=.75;bed.timeMicros=5*3_600_000_000
  source.queue.tasks=[new MowerTask({time:1,type:T.NOT_SPECIFIC,plan:{dormitory_1:[same?'K1':'X','K2','K3','K4','R']}})]
  settleRoster(state,rates)
  expect(op.timeStampMicros).toBe(3_600_000_000)
  expect(bed.timeMicros).toBe(3_600_000_000)
  expect(op.mood).toBe(24)
 })

 it('keeps a Fiammetta restoration no-op free of additional room reads',()=>{
  const config=fixture(),fia='char_300_phenxi';config.mowerAlpha=true
  config.positions[1]!.primary=fia;config.mowerSourcePlan!.dormitory_1![0]!.agent=fia
  config.initialMorale={A:24,R:24,[fia]:24};config.fiammetta={operatorId:fia,orderedTargets:['A'],fool:true,threshold:21.6}
  const state=createRosterRuntime(config);settleRoster(state,rates)
  const source=getMowerSourceRuntime(state),bed=source.data.getDormByName('R')![1],op=source.data.operators.R!
  // The restoration is a no-op after the initial recovery, with no extra room read.
  expect(state.morale[fia]).toBe(16)
  state.morale[fia]=24;source.data.operators[fia]!.mood=24
  state.time=1;source.data.nowMicros=3_600_000_000;bed.timeMicros=5*3_600_000_000;op.timeStampMicros=0
  const fiaTimestamp=source.data.operators[fia]!.timeStampMicros
  source.queue.tasks=[new MowerTask({time:1,type:T.FIAMMETTA,plan:{dormitory_1:[fia,'K2','K3','K4','R']}})]
  settleRoster(state,rates)
  expect(bed.timeMicros).toBe(5*3_600_000_000)
  expect(op.timeStampMicros).toBe(0)
  expect(source.data.operators[fia]!.timeStampMicros).toBe(fiaTimestamp)
 })

 it.each([{alpha:false,named:false},{alpha:false,named:true},{alpha:true,named:true}])('retains a full-to-full Fiammetta charge without polling ($alpha, named=$named)',({alpha,named})=>{
  const config=fixture(),fia='char_300_phenxi';config.mowerAlpha=alpha
  config.positions[1]!.primary=fia;config.mowerSourcePlan!.dormitory_1![0]!.agent=fia
  config.idleOperators=['X'];config.initialMorale={A:24,R:24,X:24,[fia]:24}
  config.fiammetta={operatorId:fia,orderedTargets:['A'],fool:false,threshold:21.6}
  const state=createRosterRuntime(config),source=getMowerSourceRuntime(state);source.initial=false
  // Retained full-to-full attempts occur after recovery; first registration still starts at 16.
  expect(state.morale[fia]).toBe(16)
  state.morale[fia]=24
  for(const [slot,name] of Object.entries(state.occupants)){const op=source.data.operators[name]!;op.currentRoom=slot.slice(0,slot.lastIndexOf('_'));op.currentIndex=Number(slot.slice(slot.lastIndexOf('_')+1));op.mood=state.morale[name]!;op.timeStampMicros=0}
  source.queue.tasks=[new MowerTask({type:T.FIAMMETTA,...(named?{plan:{room_1_1:['Current'],dormitory_1:['A',fia]},metadata:'A'}:{})})]
  const before={...state.occupants}
  settleRoster(state,rates)
  const retained=source.queue.tasks.find(task=>task.type===T.FIAMMETTA)!
  expect(retained.executionFailure).toBeDefined();expect(retained.timeMicros).toBe(0)
  expect(retained.plan.room_1_1).toBeUndefined()
  expect(state.events.filter(e=>e.type==='fiammetta')).toHaveLength(0)
  expect(state.occupants).toEqual(before)
  const traceCount=source.trace.filter(t=>t.type==='FIAMMETTA').length
  const independent=new MowerTask({time:.01});source.queue.tasks.push(independent)
  state.time=.01;settleRoster(state,rates)
  expect(source.queue.tasks).not.toContain(independent)
  expect(source.queue.tasks.filter(task=>task.type===T.FIAMMETTA)).toEqual([retained])
  // The independent arrangement moved R into a Free bed and refreshed the observed state.
  expect(source.trace.filter(t=>t.type==='FIAMMETTA')).toHaveLength(traceCount+1)
  expect(source.data.operators.R!.currentRoom).toBe('dormitory_1')
  expect(retained.executionFailure).toBeDefined()
  for(let attempt=0;attempt<3;attempt++)settleRoster(state,rates)
  expect(source.trace.filter(t=>t.type==='FIAMMETTA')).toHaveLength(traceCount+1)
  expect(source.queue.tasks.filter(task=>task.type===T.FIAMMETTA)).toEqual([retained])
  expect(state.events.filter(e=>e.type==='fiammetta')).toHaveLength(0)
  expect(retained.timeMicros).toBe(0)
  expect(state.diagnostics.some(d=>d.message.includes('五分钟'))).toBe(false)
  const target=retained.plan.dormitory_1![0]!
  state.morale[target]=10
  const op=source.data.operators[target]!;op.mood=10;op.timeStampMicros=36_000_000;op.moodIsPrediction=false
  settleRoster(state,rates)
  expect(retained.executionFailure).toBeUndefined()
  expect(state.events.some(e=>e.type==='fiammetta'&&e.operators[1]===target)).toBe(true)
  expect(source.queue.tasks).not.toContain(retained)
  expect(state.occupants.dormitory_1_0).toBe(fia)
  expect(state.occupants.room_1_1_0).toBe('A')
 })


it('starts an exhausted shift before observed morale reaches zero',()=>{
 const config=fixture();config.mowerAlpha=true;config.initialMorale={...config.initialMorale,A:.18};config.mowerSourceRules!.exhaustRequire=['A']
 const state=createRosterRuntime(config),source=getMowerSourceRuntime(state)
 source.initial=false;source.firstInit=false
 for(const [slot,name] of Object.entries(state.occupants)){const op=source.data.operators[name]!;op.currentRoom=slot.slice(0,slot.lastIndexOf('_'));op.currentIndex=Number(slot.slice(slot.lastIndexOf('_')+1));op.mood=state.morale[name]??24;op.timeStampMicros=0}
 source.queue.tasks=[new MowerTask({type:T.EXHAUST_OFF,metadata:'A'})]
 for(let i=0;i<20&&!source.data.operators.A!.isResting();i++){
  settleRoster(state,rates)
  if(!source.data.operators.A!.isResting())advanceRoster(state,nextRosterActionHours(state,rates),rates)
 }
 expect(source.data.operators.A!.isResting()).toBe(true)
 expect(state.morale.A).toBeGreaterThan(0)
 expect(state.occupants.room_1_1_0).toBe('R')
})

it('checks a working ordinary cover at its personal lower limit and replaces only that slot',()=>{
 const config=fixture();config.mowerAlpha=true;config.idleOperators=['S']
 config.mowerSourcePlan!.room_1_1![0]!.replacement=['R','S'];config.positions[0]!.candidates=['R','S']
 config.mowerSourceRules!.restInFull=['A'];config.initialMorale={A:8,R:12,S:24}
 const state=createRosterRuntime(config),source=getMowerSourceRuntime(state),slowRecovery={workRate:()=>2,recoveryRate:()=>.1}
 source.initial=false;source.firstInit=false
 state.occupants.room_1_1_0='R';state.bedOccupants.dormitory_1_4='A'
 for(const [slot,name] of Object.entries({...state.occupants,...state.bedOccupants})){
  const op=source.data.operators[name]!
  op.currentRoom=slot.slice(0,slot.lastIndexOf('_'));op.currentIndex=Number(slot.slice(slot.lastIndexOf('_')+1));op.mood=state.morale[name]??24;op.timeStampMicros=0
 }
 source.data.operators.R!.lowerLimit=4;source.data.operators.S!.mood=24;source.data.operators.S!.timeStampMicros=0;source.queue.tasks=[]
 settleRoster(state,slowRecovery)
 const check=source.queue.tasks.find(task=>task.replacementCheck)!
 expect(check.time).toBe(4);expect(state.occupants.room_1_1_0).toBe('R')
 advanceRoster(state,4,slowRecovery);settleRoster(state,slowRecovery)
 expect(state.occupants.room_1_1_0).toBe('S')
 expect(source.data.operators.A!.isResting()).toBe(true);expect(state.morale.A).toBeLessThan(24)
 expect(source.queue.tasks).not.toContain(check)
 expect(state.diagnostics.some(d=>d.code==='mower-task-exception')).toBe(false)
})

function workingOrdinaryCoverClockFixture(minimumClockStepMicros=1){
 const config=fixture();config.mowerAlpha=true;config.idleOperators=['S']
 config.mowerSourcePlan!.room_1_1![0]!.replacement=['R','S'];config.positions[0]!.candidates=['R','S']
 config.mowerSourceRules!.restInFull=['A'];config.initialMorale={A:8,R:12,S:24}
 const state=createRosterRuntime(config),source=getMowerSourceRuntime(state),slowRecovery={workRate:()=>2,recoveryRate:()=>.1}
 source.initial=false;source.firstInit=false
 state.occupants.room_1_1_0='R';state.bedOccupants.dormitory_1_4='A'
 for(const [slot,name] of Object.entries({...state.occupants,...state.bedOccupants})){
  const op=source.data.operators[name]!
  op.currentRoom=slot.slice(0,slot.lastIndexOf('_'));op.currentIndex=Number(slot.slice(slot.lastIndexOf('_')+1));op.mood=state.morale[name]??24;op.timeStampMicros=0
 }
 source.data.operators.R!.lowerLimit=4;source.data.operators.S!.mood=24;source.data.operators.S!.timeStampMicros=0;source.queue.tasks=[]
 settleRoster(state,slowRecovery)
 const check=source.queue.tasks.find(task=>task.replacementCheck)!
 expect(check.time).toBe(4)
 state.config.mowerRunLoopClock={minimumClockStepMicros,notificationSleepMicros:1_000_000}
 return {state,source,slowRecovery,check}
}

it.each([{lateSeconds:0,step:1},{lateSeconds:6,step:1},{lateSeconds:0,step:7},{lateSeconds:6,step:7}])('executes a due cover check after the existing outer wake without rolling it back or postponing it ($lateSeconds seconds late, $step microseconds)',({lateSeconds,step})=>{
 const {state,source,slowRecovery,check}=workingOrdinaryCoverClockFixture(step)
 advanceRoster(state,4+lateSeconds/3600,slowRecovery)
 const now=toMowerMicros(state.time),deadline=check.timeMicros,wake=now+step
 source.runReturn={wakeMicros:wake,finishFallback:false}
 for(let query=0;query<3;query++){
  expect(nextRosterActionHours(state,slowRecovery)).toBe(step/3_600_000_000)
  expect(source.runReturn?.wakeMicros).toBe(wake)
  expect(check.timeMicros).toBe(deadline)
 }
 advanceRoster(state,step/3_600_000_000,slowRecovery)
 settleRoster(state,slowRecovery)
 expect(state.occupants.room_1_1_0).toBe('S')
 expect(source.queue.tasks).not.toContain(check)
 expect(source.data.operators.A!.isResting()).toBe(true)
 expect(state.morale.A).toBeLessThan(24)
 expect(state.diagnostics.some(d=>d.code==='mower-task-exception')).toBe(false)
})

it('rechecks a stale invalidated cover after a completed room operation without replacing it before its lower limit',()=>{
 const {state,source,slowRecovery,check}=workingOrdinaryCoverClockFixture()
 advanceRoster(state,1,slowRecovery)
 invalidateMowerReplacementChecks(getMowerSourceRuntime(state).data,source.queue)
 const originalTime=check.timeMicros
 expect(originalTime).toBe(toMowerMicros(1))
 advanceRoster(state,6/3600,slowRecovery)
 const now=toMowerMicros(state.time)
 source.runReturn={wakeMicros:now+1,finishFallback:false}
 expect(nextRosterActionHours(state,slowRecovery)).toBe(1/3_600_000_000)
 expect(check.timeMicros).toBe(originalTime)
 advanceRoster(state,1/3_600_000_000,slowRecovery);settleRoster(state,slowRecovery)
 expect(source.data.operators.R!.timeStampMicros).toBe(toMowerMicros(state.time))
 expect(state.occupants.room_1_1_0).toBe('R')
 expect(source.queue.tasks).toContain(check)
 expect(check.timeMicros).toBeGreaterThan(toMowerMicros(state.time))
 expect(check.replacementCheck!.readAfterMicros).toBeUndefined()
})
it('wakes an outer sleep at a future cover deadline and actually executes the check at that deadline',()=>{
 const {state,source,slowRecovery,check}=workingOrdinaryCoverClockFixture(7)
 advanceRoster(state,1,slowRecovery)
 source.runReturn={wakeMicros:toMowerMicros(6),finishFallback:false}
 const deadline=check.timeMicros
 expect(nextRosterActionHours(state,slowRecovery)).toBe(3)
 expect(source.runReturn.wakeMicros).toBe(deadline)
 expect(nextRosterActionHours(state,slowRecovery)).toBe(3)
 expect(check.timeMicros).toBe(deadline)
 advanceRoster(state,3,slowRecovery);settleRoster(state,slowRecovery)
 expect(source.queue.tasks).not.toContain(check)
 expect(source.queue.tasks.find(task=>task.type===T.SELF_CORRECTION)?.plan).toEqual({room_1_1:['S']})
 expect(nextRosterActionHours(state,slowRecovery)).toBe(7/3_600_000_000)
 advanceRoster(state,7/3_600_000_000,slowRecovery);settleRoster(state,slowRecovery)
 expect(state.occupants.room_1_1_0).toBe('S')
 expect(source.queue.tasks).not.toContain(check)
})

it('executes an overdue cover check immediately when no outer return is pending',()=>{
 const {state,source,slowRecovery,check}=workingOrdinaryCoverClockFixture(7)
 advanceRoster(state,4+6/3600,slowRecovery)
 delete source.runReturn
 expect(nextRosterActionHours(state,slowRecovery)).toBe(0)
 expect(source.runReturn).toBeUndefined()
 settleRoster(state,slowRecovery)
 expect(state.occupants.room_1_1_0).toBe('S')
 expect(source.queue.tasks).not.toContain(check)
})
it('enables fatigue-rate invalidation after initial reads when a configured provider really changes rooms',()=>{
 const config=fixture();config.mowerAlpha=true;config.idleOperators=['S']
 config.mowerSourcePlan!.room_1_1![0]!.replacement=['R','S'];config.positions[0]!.candidates=['R','S']
 config.mowerSourcePlan!.room_2_1=[{agent:'B',group:'',replacement:['S']}]
 config.positions.push({id:'room_2_1_0',roomId:'room_2_1',primary:'B',candidates:['S']})
 config.mowerSourceRules!.restInFull=['A'];config.mowerSourceRules!.refreshDrained=['B'];config.initialMorale={A:8,R:12,S:24,B:24}
 const state=createRosterRuntime(config),source=getMowerSourceRuntime(state)
 state.occupants.room_1_1_0='R';state.bedOccupants.dormitory_1_4='A'
 settleRoster(state,rates)
 expect(source.firstInit).toBe(false)
 const check=source.queue.tasks.find(task=>task.replacementCheck?.target.cover==='R')!
 expect(check.replacementCheck!.revision).toBe(0)
 source.queue.tasks.push(new MowerTask({type:T.NOT_SPECIFIC,plan:{room_2_1:['S']}}))
 settleRoster(state,rates)
 expect(check.replacementCheck!.revision).toBeGreaterThan(0)
 expect(state.diagnostics.some(d=>d.code==='mower-task-exception')).toBe(false)
})

it('retains an incomplete group after physical execution and confirms the original task only after all targets are observed',()=>{
 const config=fixture();config.mowerAlpha=true;config.mowerSourcePlan!.room_1_1![0]!.group='G';config.mowerDeviceTiming={roomReturnMicros:500_000}
 const state=createRosterRuntime(config),source=getMowerSourceRuntime(state)
 source.initial=false;source.firstInit=false
 for(const [slot,name] of Object.entries(state.occupants)){
  const op=source.data.operators[name]!
  op.currentRoom=slot.slice(0,slot.lastIndexOf('_'));op.currentIndex=Number(slot.slice(slot.lastIndexOf('_')+1));op.mood=state.morale[name]??24;op.timeStampMicros=0
 }
 const task=new MowerTask({type:T.SHIFT_OFF,plan:{room_1_1:['R'],dormitory_1:['K1','K2','K3','K4','A']}})
 source.data.groupShiftState.G=false;source.queue.tasks=[task]
 settleRoster(state,rates)
 expect(source.execution?.task).toBe(task);expect(state.occupants.room_1_1_0).toBe('R')
 expect(source.data.groupShiftState.G).toBe(false)
 // A later real position observation invalidates a room that was already executed.
 delete state.occupants.room_1_1_0;source.data.operators.R!.currentRoom='';source.data.operators.R!.currentIndex=-1
 for(let attempt=0;attempt<5&&source.execution;attempt++){
  advanceRoster(state,nextRosterActionHours(state,rates),rates);settleRoster(state,rates)
 }
 expect(task.executionFailure?.reason).toBe('换班实测驻员与目标不一致')
 expect(source.queue.tasks).toContain(task);expect(task.timeMicros).toBe(0)
 expect(task.plan).toEqual({room_1_1:['R']});expect(source.data.groupShiftState.G).toBe(false)
 state.occupants.room_1_1_0='R';source.data.operators.R!.currentRoom='room_1_1';source.data.operators.R!.currentIndex=0;source.data.operators.R!.timeStampMicros=source.data.nowMicros
 for(let attempt=0;attempt<8&&source.queue.tasks.includes(task);attempt++){
  settleRoster(state,rates)
  if(source.queue.tasks.includes(task))advanceRoster(state,nextRosterActionHours(state,rates),rates)
 }
 expect(source.queue.tasks).not.toContain(task);expect(task.groupShiftExpected).toEqual({})
 expect(source.data.groupShiftState.G).toBe(true)
})

function predecessorFixture(independent=false){
 const config=fixture();config.mowerAlpha=true;config.idleOperators=['S'];config.initialMorale={A:16,R:24,S:24,B:24};config.mowerDeviceTiming={roomReturnMicros:500_000}
 config.mowerSourcePlan!.room_1_1![0]!.group='G'
 if(independent){config.mowerSourcePlan!.room_2_1=[{agent:'B',group:'H',replacement:['S']}];config.positions.push({id:'room_2_1_0',roomId:'room_2_1',primary:'B',candidates:['S']})}
 const state=createRosterRuntime(config),source=getMowerSourceRuntime(state),data=source.data
 source.initial=false;source.firstInit=false;state.occupants.room_1_1_0='R'
 for(const [slot,name] of Object.entries(state.occupants)){const op=data.operators[name]!;op.currentRoom=slot.slice(0,slot.lastIndexOf('_'));op.currentIndex=Number(slot.slice(slot.lastIndexOf('_')+1));op.mood=state.morale[name]??24;op.timeStampMicros=0}
 Object.assign(data.operators.A!,{currentRoom:'',currentIndex:-1,mood:16,timeStampMicros:0})
 data.groupShiftState.G=false
 const pending=new MowerTask({type:T.SHIFT_OFF,plan:{dormitory_1:['Current','Current','Current','Current','A']}})
 pending.arrangementStarted=true;pending.groupShiftTransitions={G:true};pending.groupShiftExpected={['room_1_1\0'+'0']:'R',['dormitory_1\0'+'4']:'A'}
 source.queue.tasks=[pending];retainMowerFailedTask(state,data,pending,'unconfirmed group target',['dormitory_1'])
 return {state,source,data,pending}
}
it.each([T.SELF_CORRECTION,T.NOT_SPECIFIC])('parks overlapping %s work while a predecessor still owns its completed targets',type=>{
 const {state,source,pending}=predecessorFixture(),task=new MowerTask({type,plan:{room_1_1:['S']}});source.queue.tasks.push(task)
 settleRoster(state,rates)
 expect(state.occupants.room_1_1_0).toBe('R')
 expect(source.waitingGroupShifts?.some(wait=>wait.task===task&&wait.predecessors.includes(pending))).toBe(true)
 expect(source.queue.tasks).not.toContain(task);expect(task.timeMicros).toBe(0)
 const trace=source.trace.length;settleRoster(state,rates);expect(source.trace.length).toBe(trace)
 expect(state.diagnostics.some(d=>d.code==='mower-task-exception')).toBe(false)
})
it('executes independent work and resumes the same overlapping task only after actual predecessor confirmation',()=>{
 const {state,source,data,pending}=predecessorFixture(true),task=new MowerTask({type:T.NOT_SPECIFIC,plan:{room_1_1:['S']}}),independent=new MowerTask({type:T.NOT_SPECIFIC,plan:{room_2_1:['S']}})
 source.queue.tasks.push(task,independent);settleRoster(state,rates)
 expect(state.occupants.room_1_1_0).toBe('R');expect(state.occupants.room_2_1_0).toBe('S')
 expect(source.execution?.task).toBe(independent);expect(source.waitingGroupShifts?.some(wait=>wait.task===task)).toBe(true)
 // Complete the independent room boundary, then provide the predecessor's missing real observation.
 while(source.execution){advanceRoster(state,nextRosterActionHours(state,rates),rates);settleRoster(state,rates)}
 state.bedOccupants.dormitory_1_4='A';Object.assign(data.operators.A!,{currentRoom:'dormitory_1',currentIndex:4,mood:16,timeStampMicros:data.nowMicros})
 expect(completeMowerGroupConfirmation(data,pending).complete).toBe(true);source.queue.consume(pending)
 for(let n=0;n<8&&source.waitingGroupShifts?.some(wait=>wait.task===task);n++){settleRoster(state,rates);if(source.execution)advanceRoster(state,nextRosterActionHours(state,rates),rates)}
 expect(source.waitingGroupShifts?.some(wait=>wait.task===task)).toBe(false)
 expect(task.timeMicros).toBe(0);expect(state.occupants.room_1_1_0).toBe('S')
 expect(source.trace.some(entry=>entry.type==='NOT_SPECIFIC'&&entry.plan.room_1_1?.[0]==='S')).toBe(true)
})
it('keeps personal-cap release on its independent validation path while canceling a waiting dynamic target',()=>{
 const {state,source,data,pending}=predecessorFixture()
 state.bedOccupants.dormitory_1_4='A';state.morale.A=12
 Object.assign(data.operators.A!,{currentRoom:'dormitory_1',currentIndex:4,mood:12,timeStampMicros:0,upperLimit:12,restMoodLimit:true})
 retainMowerFailedTask(state,data,pending,'unconfirmed group target',['dormitory_1'])
 const release=new MowerTask({type:T.RELEASE_DORM,plan:{dormitory_1:['Current','Current','Current','Current','Free']},metadata:'A',strictMoodLimit:true,moodLimit:12});release.releaseTargets={A:['dormitory_1',4]}
 source.queue.tasks.push(release)
 for(let n=0;n<8&&source.queue.tasks.includes(release);n++){settleRoster(state,rates);if(source.queue.tasks.includes(release))advanceRoster(state,nextRosterActionHours(state,rates),rates)}
 expect(source.waitingGroupShifts?.some(wait=>wait.task===release)).toBeFalsy()
 expect(source.queue.tasks).not.toContain(release);expect(Object.values(state.bedOccupants)).not.toContain('A')
 expect(Object.values(pending.groupShiftExpected)).not.toContain('A');expect(pending.timeMicros).toBe(0)
})

describe.each([false,true])('native observed exhaustion deadlines, alpha=%s',alpha=>{
 it.each([
  {kind:'ordinary',lower:0,leadMinutes:30},
  {kind:'personal lower limit',lower:12,leadMinutes:30},
  {kind:'self full-rest',lower:0,leadMinutes:10},
  {kind:'group full-rest',lower:0,leadMinutes:10},
 ])('uses the configured lower limit and $leadMinutes minute lead for $kind',({kind,lower,leadMinutes})=>{
  const workspace=createDefaultWorkspace(),dusk=resolveOperatorCharId('夕'),peer=resolveOperatorCharId('芬')
  const cover=resolveOperatorCharId('砾'),peerCover=resolveOperatorCharId('克洛丝'),group=kind==='group full-rest'?'g':null
  for(const room of Object.values(workspace.mainPlan.facilities))room.slots=[]
  workspace.mainPlan.facilities.room_1_1.slots=[{occupant:{kind:'operator',operatorId:dusk},groupId:group,replacements:[cover]}]
  if(group)workspace.mainPlan.facilities.room_1_1.slots.push({occupant:{kind:'operator',operatorId:peer},groupId:group,replacements:[peerCover]})
  workspace.mainPlan.conf.ling_xi=lower?1:0
  workspace.mainPlan.conf.exhaust_require=[dusk]
  workspace.mainPlan.conf.rest_in_full=kind==='self full-rest'?[dusk]:group?[peer]:[]
  const config=compiledScheduleToRuntimeConfig(compileRosterSchedule(workspace,{operatorMorale:{[dusk]:lower+2,[peer]:24}}))
  config.mowerAlpha=alpha
  const state=createRosterRuntime(config),source=getMowerSourceRuntime(state),op=source.data.operators[dusk]!
  source.initial=false;source.firstInit=false
  for(const position of config.positions)Object.assign(source.data.operators[position.primary]!,{currentRoom:position.roomId,currentIndex:Number(position.id.slice(-1)),mood:state.morale[position.primary],timeStampMicros:0,depletionRate:1})
  source.queue.tasks=[new MowerTask({time:-1/3600})]
  settleMowerSource(state,rates)
  expect(op.lowerLimit).toBe(lower)
  const task=source.queue.tasks.find(task=>task.type===T.EXHAUST_OFF&&task.metadata===dusk)
  // Native first converts the observed zero timer to lowerLimit, then applies its lead.
  expect(task?.timeMicros).toBe(toMowerMicros(2-leadMinutes/60))
 })
})

it.each([false,true])('checks the grouped quota when actual Free selection resolves an unknown-mood priority replacement, alpha=%s',alpha=>{
 const priority=resolveOperatorCharId('阿罗玛'),idle=resolveOperatorCharId('砾')
 const config:RuntimeConfig={
  mowerAlpha:alpha,positions:[
   {id:'room_1_1_0',roomId:'room_1_1',primary:'H1',candidates:['R']},
   {id:'dormitory_1_0',roomId:'dormitory_1',primary:'Keeper',candidates:[],dormitory:true,group:'g'},
  ],beds:[{id:'dormitory_1_1',roomId:'dormitory_1',vip:true}],
  mowerSourcePlan:{room_1_1:[{agent:'H1',group:'h',replacement:['R',priority]}],dormitory_1:[{agent:'Keeper',group:'g',replacement:['Free']},{agent:'Free',group:'',replacement:[]}]},
  mowerSourceRules:{workaholic:[],exhaustRequire:[],restInFull:[],lowPriority:[],refreshDrained:[],lingMode:0,priorityReplacement:[priority]},
  mowerPolicy:{restingThreshold:.65,powerPlantCount:2,opeRestingPriority:[]},availableIdleOperators:[priority,idle],
  initialMorale:{H1:5,R:24,Keeper:24,[priority]:2,[idle]:24},
 }
 const state=createRosterRuntime(config),source=getMowerSourceRuntime(state),data=source.data
 source.initial=false;source.firstInit=false
 state.occupants={room_1_1_0:'R'};state.bedOccupants={dormitory_1_1:'H1'}
 Object.assign(data.operators.H1!,{currentRoom:'dormitory_1',currentIndex:1,mood:5,timeStampMicros:0})
 Object.assign(data.operators.R!,{currentRoom:'room_1_1',currentIndex:0,mood:24,timeStampMicros:0})
 Object.assign(data.operators.Keeper!,{currentRoom:'',currentIndex:-1,mood:24,timeStampMicros:0})
 expect(data.operators[priority]!.timeStampMicros).toBeUndefined()
 data.groupShiftState={g:true,h:true}
 const bed=data.dorms.find(bed=>bed.position[1]===1)!
 bed.name='H1';bed.timeMicros=toMowerMicros(5)
 const task=new MowerTask({plan:{dormitory_1:['Free','Current']}})
 task.groupShiftTransitions={g:true};source.queue.tasks=[task]
 settleRoster(state,rates)
 expect(state.bedOccupants.dormitory_1_1).toBe('H1')
 expect(state.bedOccupants.dormitory_1_0??state.occupants.dormitory_1_0).toBe(alpha?idle:'Keeper')
})

describe.each([false,true])('planning mood observations, alpha=%s',alpha=>{
 function planning(){
  const config=fixture()
  config.mowerAlpha=alpha
  config.mowerRunLoopClock={minimumClockStepMicros:1,notificationSleepMicros:1_000_000}
  config.positions=[
   {id:'central_0',roomId:'central',primary:'A',candidates:[]},
   {id:'meeting_0',roomId:'meeting',primary:'B',candidates:[]},
  ]
  config.beds=[]
  config.initialMorale={A:18,B:20}
  config.mowerSourcePlan={central:[{agent:'A',group:'',replacement:[]}],meeting:[{agent:'B',group:'',replacement:[]}]}
  const state=createRosterRuntime(config)
  state.time=6
  const source=getMowerSourceRuntime(state),data=source.data
  // Resume after initialization. Only the planning pass should read these rooms.
  source.firstInit=source.initial=source.startupRunOrderCheckPending=false
  // A task strictly before now prevents the outer clock adding a second wake.
  source.queue.tasks[0]!.time=state.time-1/3600
  const a=data.operators.A!,b=data.operators.B!
  mowerUpdateDetail(data,'A',18,'central',0,true)
  return {state,data,a,b}
 }
 it.each(['empty','old bucket','collision','negative index','fractional index','large index','fresh'])('checks the actual occupants of a requested room (%s)',kind=>{
  const {state,data,a,b}=planning()
  if(kind!=='empty'){
   a.currentRoom='meeting'
   if(kind==='old bucket'){
    data._invalidatePositionIndex()
    a.currentRoom='central'
   }else if(kind!=='fresh'){
    b.currentRoom='meeting'
    b.currentIndex=kind==='collision'?0:kind==='negative index'?-1:kind==='fractional index'?0.5:5
   }
  }
  settleMowerSource(state,rates)
  expect(b.timeStampMicros).toBe(kind==='fresh'?undefined:data.nowMicros)
  expect(b.mood).toBe(kind==='fresh'?24:20)
 })
 it.each([{nativeName:'歌蕾蒂娅',hours:.5},{nativeName:'见行者',hours:.5},{nativeName:'C',hours:2.5}])('uses the exact freshness boundary for $nativeName',({nativeName,hours})=>{
  for(const newerBy of [0,1]){
   const {state,data,b}=planning()
   data.operators.C=new MowerOperatorState({name:'C',alpha,nativeName,currentRoom:'meeting',currentIndex:0,timeStampMicros:data.nowMicros-toMowerMicros(hours)+newerBy})
   settleMowerSource(state,rates)
   expect(b.timeStampMicros).toBe(newerBy===0?data.nowMicros:undefined)
  }
 })
 it.each(['move','arrive without a slot','register','timestamp'])('rechecks the second room after a central timer read (%s)',kind=>{
  const {state,data,a,b}=planning()
  a.timeStampMicros=undefined
  const resident=data.operators.C=new MowerOperatorState({name:'C',alpha,currentRoom:'meeting',currentIndex:0,timeStampMicros:data.nowMicros})
  const reads:string[]=[]
  settleMowerSource(state,{...rates,workRate:(name,room)=>{
   reads.push(room)
   if(room==='central'&&name==='A'){
    if(kind==='move')resident.currentRoom='central'
    if(kind==='arrive without a slot')b.currentRoom='meeting'
    if(kind==='register')data.operators.D=new MowerOperatorState({name:'D',alpha,currentRoom:'meeting',currentIndex:-1})
    if(kind==='timestamp')resident.timeStampMicros=undefined
   }
   return 1
  }})
  expect(reads).toEqual(['central'])
  expect(b.timeStampMicros).toBe(data.nowMicros)
  expect(b.mood).toBe(20)
 })
 it.each([['歌蕾蒂娅',.5],['C',2.5]] as const)('expires a fresh cover in a stale primary room at the exact microsecond (%s)',(nativeName,hours)=>{
  const {state,data,b}=planning()
  data._usePrivateRoster()
  const cover=data.operators.C=new MowerOperatorState({name:'C',alpha,nativeName,currentRoom:'meeting',currentIndex:0,timeStampMicros:data.nowMicros-toMowerMicros(hours)+2})
  const start=data.nowMicros,source=getMowerSourceRuntime(state)
  for(const elapsed of [0,1,2]){
   state.time=(start+elapsed)/3_600_000_000
   source.runReturn=undefined
   source.queue.tasks=[new MowerTask({time:state.time-1/3600})]
   settleMowerSource(state,rates)
   expect(b.timeStampMicros).toBe(elapsed===2?start+2:undefined)
   expect(cover.currentRoom).toBe(elapsed===2?'':'meeting')
  }
 })
})

it.each([false,true])('keeps pending rest in registration order after unobserved moves and duplicates (alpha=%s)',alpha=>{
 const config=fixture(),names=['A','B','C','D','E']
 config.mowerAlpha=alpha
 config.positions=names.map((primary,index)=>({primary,id:'central_'+index,roomId:'central',candidates:[]}))
 config.mowerSourcePlan={central:names.map(agent=>({agent,group:'',replacement:[]}))}
 config.beds=[]
 const state=createRosterRuntime(config),source=getMowerSourceRuntime(state)
 source.firstInit=source.initial=source.startupRunOrderCheckPending=false
 source.runReturn={wakeMicros:500_000,finishFallback:false}
 for(const [index,name] of names.entries())mowerUpdateDetail(source.data,name,10,'central',index,true)
 state.occupants={other_1:'B',other_2:'B'}
 state.bedOccupants={dormitory_1_2:'D'}
 state.completedRest=undefined
 settleMowerSource(state,rates)
 expect(state.pendingRest).toEqual(['A','C','E'])
 expect(source.data.currentRoom('central')).toEqual(names)
})

it.each([false,true])('records the preceding Free card as a peer when selecting multiple cards (registered=%s)',registered=>{
 const config=fixture(),room='dormitory_1'
 const first=resolveOperatorCharId('芬'),second=resolveOperatorCharId('砾')
 config.mowerAlpha=true
 config.mowerDeviceTiming={roomReturnMicros:500_000}
 config.mowerTaskScheduling={adjustForRunOrders:false}
 config.positions=config.positions.filter(p=>!['dormitory_1_2','dormitory_1_3'].includes(p.id))
 for(const index of [2,3]){
  config.beds.push({id:room+'_'+index,roomId:room,vip:false})
  config.mowerSourcePlan![room]![index]={agent:'Free',group:'',replacement:[]}
 }
 if(registered)config.idleOperators=[first,second]
 else config.availableIdleOperators=[first,second]
 const s=createRosterRuntime(config),source=getMowerSourceRuntime(s),data=source.data
 source.firstInit=source.initial=source.startupRunOrderCheckPending=false
 s.occupants.room_1_1_0='R';s.bedOccupants={dormitory_1_2:'A'};s.morale.A=7
 mowerUpdateDetail(data,'R',24,'room_1_1',0,true)
 for(const [i,name] of ['K1','K2','A'].entries())mowerUpdateDetail(data,name,s.morale[name]! ,room,i,true)
 source.queue.tasks=[new MowerTask({plan:{[room]:['K1','K2','A','Free','Free']}})]
 const peers:string[][]=[]
 settleMowerSource(s,{...rates,recoveryRate:(name,_room,state)=>{
  if(name==='A'&&state.bedOccupants.dormitory_1_4===second)peers.push(Object.keys(data.operators[second]!.dormMoodPeers))
  return 2
 }})
 expect(data.currentRoom(room)).toEqual(['K1','K2','A',first,second])
 expect(peers).toEqual([[first]])
})

it.each([false,true])('reads both sides of a temporary single-target dorm order and refreshes the final timers (private=%s)',privateRoster=>{
 const config=fixture()
 config.mowerAlpha=true
 config.mowerSingleRecoverySkillNames=['K1']
 config.mowerDeviceTiming={roomReturnMicros:500_000}
 config.mowerTaskScheduling={adjustForRunOrders:false}
 config.positions=config.positions.filter(p=>p.id!=='dormitory_1_3')
 config.beds.unshift({id:'dormitory_1_3',roomId:'dormitory_1',vip:true})
 config.mowerSourcePlan!.dormitory_1![3]={agent:'Free',group:'',replacement:[]}
 config.idleOperators=['X','Y']
 config.initialMorale={A:8,R:24,X:12,Y:16}
 const s=createRosterRuntime(config)
 getMowerPhysicalMutationEpochs(s).privateRoster=privateRoster
 const source=getMowerSourceRuntime(s),data=source.data
 source.firstInit=source.initial=source.startupRunOrderCheckPending=false
 s.occupants.room_1_1_0='R'
 s.bedOccupants={dormitory_1_3:'X',dormitory_1_4:'A'}
 mowerUpdateDetail(data,'R',24,'room_1_1',0,true)
 for(const [i,name] of ['K1','K2','K3','X','A'].entries())mowerUpdateDetail(data,name,s.morale[name]!,'dormitory_1',i,true)
 const list=['K1','K2','K3','A','Y']
 const task=new MowerTask({plan:{dormitory_1:list}})
 source.queue.tasks=[task]
 const reads:string[]=[]
 settleMowerSource(s,{...rates,recoveryRate:(name,_room,state)=>{
  const beds=state.bedOccupants
  reads.push([name,beds.dormitory_1_3,beds.dormitory_1_4].join('/'))
  return beds.dormitory_1_4==='Y'?4:2
 }})
 expect(reads).toEqual(['X/X/A','A/X/A','A/A/','A/A/','A/A/Y','Y/A/Y'])
 expect(source.execution?.wakeMicros).toBe(500_000)
 expect(data.operators.X!.currentRoom).toBe('')
 expect(data.operators.A!.dormRecoveryIndex).toBe(3)
 expect(data.currentRoom('dormitory_1')).toEqual(['K1','K2','K3','A','Y'])
 expect(data.getDormByName('A')?.[1].timeMicros).toBe(toMowerMicros(4))
 expect(data.getDormByName('Y')?.[1].timeMicros).toBe(toMowerMicros(2))
})

it('retains the explicit Free timer when a Fiammetta task restores a dorm without Fiammetta',()=>{
 const config=fixture()
 config.mowerAlpha=true
 config.mowerDeviceTiming={roomReturnMicros:500_000}
 const s=createRosterRuntime(config),source=getMowerSourceRuntime(s),data=source.data
 source.firstInit=source.initial=source.startupRunOrderCheckPending=false
 s.bedOccupants.dormitory_1_4='R'
 for(const [i,name] of ['K1','K2','K3','K4','R'].entries())mowerUpdateDetail(data,name,24,'dormitory_1',i,true)
 s.morale.R=12
 source.queue.tasks=[new MowerTask({type:T.FIAMMETTA,metadata:'R',plan:{dormitory_1:['K2','K1','K3','K4','R']}})]
 settleMowerSource(s,rates)
 expect(data.operators.R!.mood).toBe(12)
 expect(data.getDormByName('R')?.[1].timeMicros).toBe(toMowerMicros(3))
})

it('rereads a fresh cover when a deferred release installs a predicted timestamp',()=>{
 const config=fixture()
 config.mowerAlpha=true
 config.idleOperators=['X']
 config.mowerRunLoopClock={minimumClockStepMicros:1,notificationSleepMicros:1_000_000}
 config.mowerPolicy!.freeRoom=false
 const s=createRosterRuntime(config)
 s.time=6
 getMowerPhysicalMutationEpochs(s).privateRoster=true
 const source=getMowerSourceRuntime(s),data=source.data,room='dormitory_1'
 source.firstInit=source.initial=source.startupRunOrderCheckPending=false
 s.bedOccupants.dormitory_1_4='A';s.occupants.dormitory_1_0='X';s.occupants.room_1_1_0='R'
 s.morale.A=24
 mowerUpdateDetail(data,'R',24,'room_1_1',0,true)
 for(const [i,name] of ['X','K2','K3','K4','A'].entries())mowerUpdateDetail(data,name,s.morale[name]!,room,i,true)
 const a=data.operators.A!,time=s.time-1/3600
 const release=new MowerTask({time,plan:{[room]:['Current','Current','Current','Current','Free']},type:T.RELEASE_DORM,metadata:'A'})
 const recall=new MowerTask({time:s.time+1,type:T.SHIFT_ON,metadata:'dorm0',plan:{room_1_1:['A']}})
 // The absent K1 needs a read, but X and all other observed residents are fresh.
 source.queue.tasks=[new MowerTask({time}),recall]
 settleMowerSource(s,rates)
 expect(a.moodIsPrediction).toBe(false)
 source.runReturn=undefined
 source.queue.tasks=[release,recall]
 settleMowerSource(s,rates,phase=>{
  if(phase==='BEFORE_DORM')source.queue.tasks.push(new MowerTask({time:s.time+1/60,type:T.RUN_ORDER,metadata:'room_1_1'}))
  return false
 })
 expect(release.timeMicros).toBe(data.nowMicros+61_000_000)
 expect(a.moodIsPrediction).toBe(true)
 expect(a.timeStampMicros).toBeUndefined()
 source.runReturn=undefined
 source.queue.tasks=[new MowerTask({time}),recall]
 settleMowerSource(s,rates)
 expect(a.moodIsPrediction).toBe(false)
 expect(a.timeStampMicros).toBe(data.nowMicros)
})

it('rereads externally invalidated mood beside an expired full Free bed',()=>{
 const config:RuntimeConfig={
  positions:[{id:'central_0',roomId:'central',primary:'A',candidates:[],upperLimit:24,lowerLimit:0,shiftOffThreshold:15}],
  beds:[{id:'dormitory_1_0',roomId:'dormitory_1',vip:true}],initialMorale:{A:22,I:24},idleOperators:['I'],
  mowerAlpha:true,mowerPolicy:{restingThreshold:.65,powerPlantCount:2,opeRestingPriority:[],freeRoom:false},
  mowerSourcePlan:{central:[{agent:'A',group:'',replacement:[]}],dormitory_1:[{agent:'Free',group:'',replacement:[]}]},
  mowerSourceRules:{workaholic:[],exhaustRequire:[],restInFull:[],lowPriority:[],refreshDrained:[],lingMode:0}
 }
 const s=createRosterRuntime(config)
 s.time=6
 const x=getMowerSourceRuntime(s),d=x.data, a=d.operators.A!
 x.firstInit=x.initial=x.startupRunOrderCheckPending=false
 s.bedOccupants.dormitory_1_0='I'
 mowerUpdateDetail(d,'A',22,'central',0,true)
 mowerUpdateDetail(d,'I',24,'dormitory_1',0,true)
 const bed=d.dorms[0]!
 bed.name='I';bed.timeMicros=d.nowMicros-1
 settleRoster(s,rates)
 s.time+=1/3600
 a.timeStampMicros=undefined
 s.morale.A=20
 x.queue.tasks.unshift(new MowerTask({time:s.time}))
 settleRoster(s,rates)
 expect([a.timeStampMicros,a.mood]).toEqual([d.nowMicros,20])
})
