import type {BackupGroupState} from './backupGroups'
import type {MowerTaskFailureSnapshot} from './mowerTaskFailure'
import type {MowerReplacementCheckState} from './mowerReplacementCheck'
import type {MowerBackupGroupRequest} from './mowerBackupGroupTasks'
// Port of ArkMowers/arknights-mower scheduler_task.py and base_schedule.py handle_error.
// Source: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
export interface MowerTaskType {readonly key:string;readonly value:string;readonly displayValue:string;readonly priority:1|2}
const kind=(key:string,value:string,displayValue:string,priority:1|2=2):MowerTaskType=>Object.freeze({key,value,displayValue,priority})
export const MOWER_TASK_TYPES={
 RUN_ORDER:kind('RUN_ORDER','run_order','跑单',1),SWITCH_PRODUCT:kind('SWITCH_PRODUCT','switch_product','切换产物/订单'),
 FIAMMETTA:kind('FIAMMETTA','菲亚梅塔','肥鸭'),SHIFT_OFF:kind('SHIFT_OFF','shifit_off','下班'),SHIFT_ON:kind('SHIFT_ON','shifit_on','上班'),
 EXHAUST_OFF:kind('EXHAUST_OFF','exhaust_on','用尽下班'),SELF_CORRECTION:kind('SELF_CORRECTION','self_correction','纠错'),
 CLUE_PARTY:kind('CLUE_PARTY','Impart','趴体'),CLUE:kind('CLUE','clue','线索任务'),MAA_MALL:kind('MAA_MALL','maa_Mall','MAA信用购物'),
 NOT_SPECIFIC:kind('NOT_SPECIFIC','','空任务'),RECRUIT:kind('RECRUIT','recruit','公招'),SKLAND:kind('SKLAND','skland','森空岛签到'),
 RE_ORDER:kind('RE_ORDER','宿舍排序','宿舍排序'),RELEASE_DORM:kind('RELEASE_DORM','释放宿舍空位','释放宿舍空位'),FILL_DORM:kind('FILL_DORM','宿舍补位','宿舍补位'),
 REFRESH_TIME:kind('REFRESH_TIME','强制刷新任务时间','强制刷新任务时间'),SKILL_UPGRADE:kind('SKILL_UPGRADE','技能专精','技能专精'),
 SWAP_SUPPORT:kind('SWAP_SUPPORT','换协助位','换协助位'),DEPOT:kind('DEPOT','仓库扫描','仓库扫描'),WORKSHOP:kind('WORKSHOP','加工材料','加工材料'),FURNITURE:kind('FURNITURE','分解所有重复家具','分解所有重复家具'),
} as const
const MICROSECONDS_PER_HOUR=3_600_000_000
export const roundMowerMicros=(micros:number)=>{const base=Math.floor(micros),fraction=micros-base;return fraction===.5?(base%2===0?base:base+1):Math.round(micros)}
/** Python datetime/timedelta resolution. Do not use the morale epsilon for task ordering. */
export const toMowerMicros=(hours:number)=>{const value=roundMowerMicros(hours*MICROSECONDS_PER_HOUR);if(!Number.isSafeInteger(value))throw new Error('Invalid Mower task time: '+String(hours));return value}
export const fromMowerMicros=(micros:number)=>micros/MICROSECONDS_PER_HOUR
const TASK_TYPE_SET=new Set<MowerTaskType>(Object.values(MOWER_TASK_TYPES))
const TASK_TYPE_BY_DISPLAY=new Map<string,MowerTaskType>(Object.values(MOWER_TASK_TYPES).map(t=>[t.displayValue.toUpperCase(),t]))
function hasOwnKeys(obj:Record<string,unknown>|undefined):boolean {
 if(!obj)return false
 for(const _ in obj)return true
 return false
}
export function setMowerTaskType(value:MowerTaskType|string|null|undefined):MowerTaskType {
 if(value&&typeof value==='object'&&TASK_TYPE_SET.has(value))return value
 if(typeof value==='string')return TASK_TYPE_BY_DISPLAY.get(value.toUpperCase())??MOWER_TASK_TYPES.NOT_SPECIFIC
 return MOWER_TASK_TYPES.NOT_SPECIFIC
}
export type MowerTaskPlan=Record<string,string[]>
export interface MowerBackupRefreshRule {drained:boolean;trading:[boolean,string[]]}
export interface MowerTaskOptions {time?:number;type?:MowerTaskType|string|null;plan?:MowerTaskPlan;metadata?:string;adjusted?:boolean;strictMoodLimit?:boolean;moodLimit?:number}
export class MowerTask {
 timeMicros:number;type:MowerTaskType;plan:MowerTaskPlan;metadata:string;adjusted:boolean;strictMoodLimit:boolean;moodLimit:number|undefined
 observedOrderDueMicros?:number;wakeOnlyCompletion=false
 executionFailure?:{reason:string;rooms:string[];snapshot:MowerTaskFailureSnapshot}
 replacementCheck?:MowerReplacementCheckState
 executionRetained=false
 /** Only observation-derived corrections may be rebuilt before physical execution. */
 derivedCorrection=false
 initialStaffing=false
 correctionSkipDorm=false
 get retainsExecution():boolean{return !!this.executionFailure||this.executionRetained}
 // The preview clears transient fields with delete. Leave them absent until needed.
 declare previewReturnVeto?:{conditions:number[];names:string[]}
 groupShiftTransitions:Record<string,boolean>={}
 /** Explicit group arrangement targets remain until every real position is confirmed. */
 groupShiftExpected:Record<string,string>={}
 recoveryPositionVersions:Record<string,number>={}
 /** Once room execution begins, remaining rooms retain the confirmed shift intent. */
 arrangementStarted=false
 productShiftLocked=false
 ordinaryCoordination=false
 exhaustSupport=false
 coordinationRequestNames:string[]=[]
 urgentRecoveryRequestNames:string[]=[]
 urgentRecoverySupportNames:string[]=[]
 urgentRecoveryReservedNames:string[]=[]
 urgentRecoveryReservedSlots:string[]=[]
 preferredReplacementRestore=false
 coordinationDependencyWait=false
 /** A complete physical arrangement must finish before backup/return replanning. */
 backupShiftActive=false
 declare backupGroupRequest?:MowerBackupGroupRequest
 declare waitingForcedRest?:string[]
 /** Old rules remain available only while this physical backup arrangement is unfinished. */
 declare backupRefreshRules?:Record<string,MowerBackupRefreshRule>
 backupExplicitSlots:Set<string>=new Set()
 backupGroup?:BackupGroupState;backupShiftIntent?:MowerTaskPlan;backupShiftConditions?:boolean[];dormFillPlan:MowerTaskPlan={};simpleDormFill=false;arrangementRetryDueMicros?:number
 dormRecoveryRestore:string[]=[]
 arrangementRetryRoom?:string;arrangementRetryCount?:number
 dormMoodResidents:string[]=[];idleDormSearchNames:Record<string,string[]>={};idleDormShiftGroups?:Record<string,string[]>
 releaseTargets?:Record<string,[string,number]>;releaseStartMicros?:number
 moodLimitDeadlineMicros?:number;advanceSupportSwap=false
 productLockNames:Set<string>=new Set();productLockSlots:Set<string>=new Set()
 constructor(options:MowerTaskOptions={},now=0){this.timeMicros=toMowerMicros(options.time??now);this.type=setMowerTaskType(options.type);this.plan=options.plan??{};this.metadata=options.metadata??'';this.adjusted=options.adjusted??false;this.strictMoodLimit=options.strictMoodLimit??false;this.moodLimit=options.moodLimit}
 get time(){return fromMowerMicros(this.timeMicros)}
 set time(value:number){this.timeMicros=toMowerMicros(value)}
 releaseDormTargets():Record<string,[string,number]> {
  if(this.type!==MOWER_TASK_TYPES.RELEASE_DORM)return {}
  const targets=this.releaseTargets
  if(!targets){
   let foundRoom='',foundIndex=-1,freeCount=0
   const plan=this.plan
   for(const room in plan){
    const row=plan[room]!
    for(let index=0;index<row.length;index++){
     if(row[index]==='Free'){
      freeCount++
      if(freeCount>1)return {}
      foundRoom=room;foundIndex=index
     }
    }
   }
   if(freeCount!==1||!this.metadata||this.metadata.includes(','))return {}
   return {[this.metadata]:[foundRoom,foundIndex]}
  }
  const out:Record<string,[string,number]>={}
  for(const name in targets){
   const pos=targets[name]!
   if(this.plan[pos[0]]?.[pos[1]]==='Free')out[name]=pos
  }
  return out
 }
 removeReleaseDormOperator(name:string):void {
  const targets=this.releaseDormTargets(),position=targets[name];delete targets[name]
  if(position){const [room,index]=position;this.plan[room]![index]='Current';if(this.plan[room]!.every(n=>n==='Current'))delete this.plan[room]}
  this.releaseTargets=targets;this.metadata=Object.keys(targets).join(',')
 }
 equals(other:MowerTask):boolean {const keys=Object.keys(this.plan);return this.type===other.type&&Math.abs(this.timeMicros-other.timeMicros)<1_500_000&&keys.length===Object.keys(other.plan).length&&keys.every(k=>other.plan[k]?.length===this.plan[k]!.length&&this.plan[k]!.every((name,i)=>other.plan[k]![i]===name))}
}
/** Order countdown refreshes share the same ideal scheduling boundary as orders. */
export function isMowerRunOrderTask(task:MowerTask):boolean {return task.type===MOWER_TASK_TYPES.RUN_ORDER||task.type===MOWER_TASK_TYPES.REFRESH_TIME}
export interface MowerTaskQuery {time?:number;type?:MowerTaskType;comparison?:'<'|'='|'>';metadata?:string;ignoreRunOrders?:boolean}
export class MowerTaskQueue {
 tasks:MowerTask[]=[]
 /** The no-run-order default scheduling path uses stable time sorting, not type priority. */
 sort():void {
  const tasks=this.tasks,len=tasks.length
  if(len<=1)return
  let sorted=true
  for(let i=1;i<len;i++){
   const a=tasks[i-1]!,b=tasks[i]!
   const fa=a.executionFailure?1:0,fb=b.executionFailure?1:0
   if(fa>fb||(fa===fb&&a.timeMicros>b.timeMicros)){sorted=false;break}
  }
  if(!sorted)tasks.sort((a,b)=>(a.executionFailure?1:0)-(b.executionFailure?1:0)||a.timeMicros-b.timeMicros)
 }
 find(query?:MowerTaskQuery):MowerTask|undefined {
  const tasks=this.tasks,len=tasks.length
  if(!len)return undefined
  if(!query){
   for(let i=0;i<len;i++){const task=tasks[i]!;if(!task.executionFailure)return task}
   return undefined
  }
  const time=query.time===undefined?undefined:toMowerMicros(query.time)
  const comparison=query.comparison??'<'
  const ignoreRunOrders=!!query.ignoreRunOrders
  const type=query.type
  const metadata=query.metadata
  for(let i=0;i<len;i++){
   const task=tasks[i]!
   if(task.executionFailure)continue
   if(ignoreRunOrders&&(task.type===MOWER_TASK_TYPES.RUN_ORDER||task.type===MOWER_TASK_TYPES.REFRESH_TIME))continue
   if(type&&task.type!==type)continue
   if(comparison==='='){if(time===undefined||Math.abs(task.timeMicros-time)>=1_500_000)continue}
   else if(time!==undefined){if(comparison==='>'?!(task.timeMicros>time):!(task.timeMicros<time))continue}
   if(metadata&&!task.metadata.includes(metadata))continue
   return task
  }
  return undefined
 }
 /** infra_main removes every reference to the completed object, not every equal task. */
 consume(task:MowerTask):void {
  if(this.tasks.includes(task))this.tasks=this.tasks.filter(t=>t!==task)
  delete task.backupRefreshRules
 }
 /** plan_metadata rebuilds these types; active arrangements and experimental locks retain identity. */
 removeDerived(experimental=false):void {
  const tasks=this.tasks,len=tasks.length
  // Allocate only on the first removal. Prior readers keep the original array.
  let kept:MowerTask[]|undefined
  for(let i=0;i<len;i++){
   const t=tasks[i]!
   if(t.backupGroupRequest||t.retainsExecution||t.backupShiftActive||hasOwnKeys(t.groupShiftExpected)||(t.type!==MOWER_TASK_TYPES.SHIFT_ON&&t.type!==MOWER_TASK_TYPES.RELEASE_DORM)||(experimental&&t.productShiftLocked)){
    kept?.push(t)
   }else{
    kept??=tasks.slice(0,i)
   }
  }
  if(kept)this.tasks=kept
 }
 /** Default handle_error branch: any queued task strictly inside 2.5h suppresses a fallback. */
 ensureFallback(now:number,options:{adjustForRunOrders?:boolean}={}):MowerTask|undefined {
  if(this.find({time:now+2.5,ignoreRunOrders:options.adjustForRunOrders===false}))return undefined
  if(options.adjustForRunOrders===false&&this.tasks.some(task=>!isMowerRunOrderTask(task)&&task.timeMicros===toMowerMicros(now+2.5)))return undefined
  const task=new MowerTask({time:now+2.5});this.tasks.push(task);return task
 }
}

/** A private task keeps the same fields on retry. Public queues retain deletion semantics. */
export function clearMowerExecutionFailure(task:MowerTask,privateRoster:boolean):void {
 if(privateRoster)task.executionFailure=undefined
 else delete task.executionFailure
}
