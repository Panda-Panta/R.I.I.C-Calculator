// Port of Operator observation/prediction and replacement_candidates, Mower alpha.
// Source: c6bdbb292fe7fcd84c6dfb66154a12a1a9bc5b88 (MIT, Copyright 2021 Nano).
import {toMowerMicros,fromMowerMicros} from './mowerTaskQueue'
export interface MowerGroupBinding {group:string;replacement:string[]}
export interface MowerOperatorOwner {
 _invalidatePositionIndex():void
 _onOperatorPositionChanged(op:MowerOperatorState,oldRoom:string,oldIndex:number,newRoom:string,newIndex:number):void
 _invalidateGroupCache():void
 _invalidateReplacementCache():void
 _invalidateAllOperatorCaches():void
}
export const OPERATOR_OWNER=Symbol('MowerOperatorState.owner')
export const EMPTY_DORM_MOOD_PEERS:Record<string,unknown>=Object.freeze({})
const EMPTY_RECOVERY_FIXED:MowerRecoveryManager[]=Object.freeze([]) as unknown as MowerRecoveryManager[]
const EMPTY_GROUP_BINDINGS:MowerGroupBinding[]=Object.freeze([]) as unknown as MowerGroupBinding[]
const EMPTY_REFRESH_ORDER_ROOMS:[boolean,string[]]=Object.freeze([false,Object.freeze([])]) as unknown as [boolean,string[]]
export let mowerOperatorConstructEpoch=0
const OP_FAST_CLONE=Symbol('MowerOperatorState.clone')
let opCloneSource:MowerOperatorState|undefined
let opCloneOwner:MowerOperatorOwner|undefined
let opCloneAlphaOverride:boolean|undefined
export interface MowerOperatorOptions {
 groupBindings?:MowerGroupBinding[]
 alpha?:boolean;temporaryDormFill?:boolean;dormMoodFallback?:string;restMoodReleaseLimit?:number;moodIsPrediction?:boolean
 dormMoodPeers?:Record<string,unknown>
 name:string;nativeName?:string;room?:string;index?:number;group?:string;replacement?:string[];operatorType?:'high'|'low';restingPriority?:'high'|'low'|'standby'
 currentRoom?:string;currentIndex?:number;mood?:number;timeStampMicros?:number;depletionRate?:number;exhaustTimeMicros?:number
 dormRecoveryObservation?:[string,number,number,number];dormPositionVersion?:number;dormRecoveryRoom?:string;dormRecoveryIndex?:number;dormRecoveryFixed?:MowerRecoveryManager[];
 /** An unlocked single-target recovery skill, including workers outside fixed manager slots. */
 singleRecoveryManager?:boolean;restingFromTrain?:boolean;idleRestCheck?:[number,number,number|undefined]
 lowerLimit?:number;upperLimit?:number;workaholic?:boolean;exhaustRequire?:boolean;restInFull?:boolean;restMoodLimit?:boolean;customMoodLimit?:boolean;standbyLowPriority?:boolean;workshop?:boolean
}
export type MowerRecoveryManager=[name:string,index:number,positionVersion:number]
export class MowerOperatorState {
 /** @internal */ [OPERATOR_OWNER]:MowerOperatorOwner|undefined
 private _currentRoom:string
 private _currentIndex:number
 private _nativeName:string
 private _group:string
 private _replacement:string[]
 private _groupBindings:MowerGroupBinding[]
 shiftGroup:string|undefined
 temporaryDormFill:boolean
 dormMoodFallback:string
 restMoodReleaseLimit:number|undefined
 moodIsPrediction:boolean
 customMoodLimit:boolean
 dormMoodPeers:Record<string,unknown>
 alpha:boolean
 name:string
 room:string
 index:number
 operatorType:'high'|'low'
 restingPriority:'high'|'low'|'standby'
 dormRecoveryObservation:[string,number,number,number]|undefined
 mood:number
 dormPositionVersion:number
 dormRecoveryRoom:string
 dormRecoveryIndex:number
 dormRecoveryFixed:MowerRecoveryManager[]
 singleRecoveryManager:boolean
 restingFromTrain:boolean
 idleRestCheck:[number,number,number|undefined]|undefined
 timeStampMicros:number|undefined
 depletionRate:number
 exhaustTimeMicros:number|undefined
 refreshOrderRooms:[boolean,string[]]
 lowerLimit:number
 upperLimit:number
 workaholic:boolean
 exhaustRequire:boolean
 restInFull:boolean
 restMoodLimit:boolean
 standbyLowPriority:boolean
 workshop:boolean
 constructor(o:MowerOperatorOptions){
  if((o as unknown)===OP_FAST_CLONE){
   const src=opCloneSource!
   const owner=opCloneOwner
   const alphaOverride=opCloneAlphaOverride
   opCloneSource=undefined
   opCloneOwner=undefined
   opCloneAlphaOverride=undefined
   const srcAlpha=src.alpha
   const cr=src._currentRoom
   const srcFallback=src.dormMoodFallback
   const keepFallback=!srcAlpha||cr===srcFallback
   this[OPERATOR_OWNER]=owner
   this._currentRoom=cr
   this._currentIndex=src._currentIndex
   this._nativeName=src._nativeName
   this._group=src._group
   this._replacement=src._replacement
   this._groupBindings=src._groupBindings
   this.shiftGroup=src.shiftGroup
   this.temporaryDormFill=src.temporaryDormFill&&(!srcAlpha||(cr.charCodeAt(0)===100&&cr.startsWith('dorm')))
   this.dormMoodFallback=keepFallback?srcFallback:''
   this.restMoodReleaseLimit=srcAlpha&&cr?undefined:src.restMoodReleaseLimit
   this.moodIsPrediction=src.moodIsPrediction
   this.customMoodLimit=src.customMoodLimit
   this.dormMoodPeers=keepFallback?src.dormMoodPeers:EMPTY_DORM_MOOD_PEERS
   this.alpha=alphaOverride!==undefined?alphaOverride:srcAlpha
   this.name=src.name
   this.room=src.room
   this.index=src.index
   this.operatorType=src.operatorType
   this.restingPriority=src.restingPriority
   this.dormRecoveryObservation=src.dormRecoveryObservation
   this.mood=src.mood
   this.dormPositionVersion=src.dormPositionVersion
   this.dormRecoveryRoom=src.dormRecoveryRoom
   this.dormRecoveryIndex=src.dormRecoveryIndex
   this.dormRecoveryFixed=src.dormRecoveryFixed
   this.singleRecoveryManager=src.singleRecoveryManager
   this.restingFromTrain=src.restingFromTrain
   this.idleRestCheck=src.idleRestCheck
   this.timeStampMicros=src.timeStampMicros
   this.depletionRate=src.depletionRate
   this.exhaustTimeMicros=src.exhaustTimeMicros
   this.refreshOrderRooms=EMPTY_REFRESH_ORDER_ROOMS
   this.lowerLimit=src.lowerLimit
   this.upperLimit=src.upperLimit
   this.workaholic=src.workaholic
   this.exhaustRequire=src.exhaustRequire
   this.restInFull=src.restInFull
   this.restMoodLimit=src.restMoodLimit
   this.standbyLowPriority=src.standbyLowPriority
   this.workshop=src.workshop
   if(this._groupBindings.length>1&&this.independentRest){this._group='';this._replacement=this.replacementsForGroup('')}
   return
  }
  mowerOperatorConstructEpoch++
  const alpha=o.alpha??false
  const cr=o.currentRoom??''
  const ci=o.currentIndex??-1
  const rawFallback=o.dormMoodFallback??''
  const keepFallback=!alpha||cr===rawFallback
  const rawTempFill=o.temporaryDormFill??false
  this[OPERATOR_OWNER]=undefined
  this._currentRoom=cr
  this._currentIndex=ci
  this._nativeName=o.nativeName??o.name
  this._group=o.group??''
  this._replacement=o.replacement??[]
  this._groupBindings=o.groupBindings?.length?o.groupBindings.map(binding=>({group:binding.group,replacement:binding.replacement.slice()})):EMPTY_GROUP_BINDINGS
  this.temporaryDormFill=rawTempFill&&(!alpha||(cr.charCodeAt(0)===100&&cr.startsWith('dorm')))
  this.dormMoodFallback=keepFallback?rawFallback:''
  this.restMoodReleaseLimit=alpha&&cr?undefined:o.restMoodReleaseLimit
  this.moodIsPrediction=o.moodIsPrediction??false
  this.customMoodLimit=o.customMoodLimit??false
  this.dormMoodPeers=keepFallback&&o.dormMoodPeers?{...o.dormMoodPeers}:EMPTY_DORM_MOOD_PEERS
  this.alpha=alpha
  this.name=o.name
  this.room=o.room??''
  this.index=o.index??-1
  this.operatorType=o.operatorType??'low'
  this.restingPriority=o.restingPriority??'low'
  this.dormRecoveryObservation=o.dormRecoveryObservation?[o.dormRecoveryObservation[0],o.dormRecoveryObservation[1],o.dormRecoveryObservation[2],o.dormRecoveryObservation[3]]:undefined
  this.mood=o.mood??24
  this.dormPositionVersion=o.dormPositionVersion??(ci!==-1?2:1)
  this.dormRecoveryRoom=o.dormRecoveryRoom??''
  this.dormRecoveryIndex=o.dormRecoveryIndex??-1
  this.dormRecoveryFixed=o.dormRecoveryFixed?.length?o.dormRecoveryFixed.map(m=>[m[0],m[1],m[2]] as MowerRecoveryManager):EMPTY_RECOVERY_FIXED
  this.singleRecoveryManager=o.singleRecoveryManager??false
  this.restingFromTrain=o.restingFromTrain??false
  this.idleRestCheck=o.idleRestCheck
  this.timeStampMicros=o.timeStampMicros
  this.depletionRate=o.depletionRate??0
  this.exhaustTimeMicros=o.exhaustTimeMicros
  this.refreshOrderRooms=EMPTY_REFRESH_ORDER_ROOMS
  this.lowerLimit=o.lowerLimit??0
  this.upperLimit=o.upperLimit??24
  this.workaholic=o.workaholic??false
  this.exhaustRequire=o.exhaustRequire??false
  this.restInFull=o.restInFull??false
  this.restMoodLimit=o.restMoodLimit??false
  this.standbyLowPriority=o.standbyLowPriority??false
  this.workshop=o.workshop??false
  if(this._groupBindings.length>1&&this.independentRest){this._group='';this._replacement=this.replacementsForGroup('').slice()}
 }
 get currentRoom():string{return this._currentRoom}
 set currentRoom(value:string){
  if(this._currentRoom!==value){
   const oldRoom=this._currentRoom
   const idx=this._currentIndex
   this.dormPositionVersion++
   this.idleRestCheck=undefined
   this.clearDormRecovery()
   this._currentRoom=value
   if(this.alpha){
    if(value!==this.dormMoodFallback){this.dormMoodFallback='';this.dormMoodPeers=EMPTY_DORM_MOOD_PEERS}
    if(this.temporaryDormFill&&(!value||value.charCodeAt(0)!==100||!value.startsWith('dorm')))this.temporaryDormFill=false
    if(value)this.restMoodReleaseLimit=undefined
   }
   this[OPERATOR_OWNER]?._onOperatorPositionChanged(this,oldRoom,idx,value,idx)
  }
 }
 get currentIndex():number{return this._currentIndex}
 set currentIndex(value:number){
  if(this._currentIndex!==value){
   const oldIndex=this._currentIndex
   this.dormPositionVersion++
   this.clearDormRecovery()
   this._currentIndex=value
   this[OPERATOR_OWNER]?._onOperatorPositionChanged(this,this._currentRoom,oldIndex,this._currentRoom,value)
  }
 }
 get nativeName():string{return this._nativeName}
 set nativeName(value:string){
  if(this._nativeName!==value){
   this._nativeName=value
   this[OPERATOR_OWNER]?._invalidateReplacementCache()
  }
 }
 get group():string{return this._group}
 set group(value:string){
  if(this._group!==value){
   this._group=value
   this[OPERATOR_OWNER]?._invalidateGroupCache()
  }
 }
 get replacement():string[]{return this._replacement}
 set replacement(value:string[]){
  this._replacement=value
  this[OPERATOR_OWNER]?._invalidateReplacementCache()
 }
 get groupBindings():MowerGroupBinding[]{return this._groupBindings}
 set groupBindings(value:MowerGroupBinding[]){
  this._groupBindings=value
  this[OPERATOR_OWNER]?._invalidateAllOperatorCaches()
 }
 get multiGroup(){return this._groupBindings.length>1}
 get hasNormalShift(){return !this.multiGroup||!!this.shiftGroup}
 get independentRest(){return this._groupBindings.length>1&&!this.room.startsWith('dorm')&&this._groupBindings.some(binding=>!binding.group)}
 replacementsForGroup(group:string):string[]{return this._groupBindings.length>1?this._groupBindings.find(binding=>binding.group===group)?.replacement??[]:this._replacement}
 setProjectedPosition(room:string,index:number):void{
  const oldRoom=this._currentRoom
  const oldIndex=this._currentIndex
  const roomChanged=oldRoom!==room
  const indexChanged=oldIndex!==index
  if(!roomChanged&&!indexChanged)return
  this._currentRoom=room
  if(indexChanged){
   this.dormPositionVersion++
   this.clearDormRecovery()
   this._currentIndex=index
  }
  this[OPERATOR_OWNER]?._onOperatorPositionChanged(this,oldRoom,oldIndex,room,index)
 }
 clone():MowerOperatorState{
  opCloneSource=this
  opCloneOwner=undefined
  opCloneAlphaOverride=undefined
  return new MowerOperatorState(OP_FAST_CLONE as unknown as MowerOperatorOptions)
 }
 clearDormRecovery(){
  this.dormRecoveryObservation=undefined
  this.dormRecoveryRoom=''
  this.dormRecoveryIndex=-1
  if(this.dormRecoveryFixed.length)this.dormRecoveryFixed=EMPTY_RECOVERY_FIXED
 }
 isHigh(){return this.operatorType==='high'}
 isResting(){const r=this._currentRoom;return r.charCodeAt(0)===100&&r.startsWith('dorm')}
 /** Source returns the saved observation if an extrapolation is outside 0..24. */
 currentMood(nowMicros:number):number {const prediction=this.timeStampMicros===undefined?this.mood:this.mood-this.depletionRate*fromMowerMicros(nowMicros-this.timeStampMicros);return prediction>=0&&prediction<=24?prediction:this.mood}
 predictExhaust(nowMicros:number):number {
  if(this.workaholic||this.exhaustRequire||this.room==='factory'||this.room==='train')return nowMicros+toMowerMicros(24)
  const remaining=this.mood-this.lowerLimit
  if(this.timeStampMicros!==undefined&&this.depletionRate>0){const predicted=this.timeStampMicros+toMowerMicros(remaining/this.depletionRate-.5);return this.exhaustTimeMicros===undefined?predicted:Math.min(predicted,this.exhaustTimeMicros)}
  return remaining<=0?nowMicros:nowMicros+toMowerMicros(24)
 }
 needToRefresh(nowMicros:number,hours=2,room=''):boolean {if(this._nativeName==='歌蕾蒂娅'||this._nativeName==='见行者')hours=.5;return this.timeStampMicros===undefined||this.timeStampMicros+toMowerMicros(hours)<nowMicros||room.charCodeAt(0)===100&&room.startsWith('dorm')&&!(this.room.charCodeAt(0)===100&&this.room.startsWith('dorm'))}
}
/** @internal Fast clone directly bound to an owner and alpha flag without extra writes. */
export function cloneOperatorForOwner(src:MowerOperatorState,owner:MowerOperatorOwner,alpha:boolean):MowerOperatorState{
 opCloneSource=src
 opCloneOwner=owner
 opCloneAlphaOverride=alpha
 return new MowerOperatorState(OP_FAST_CLONE as unknown as MowerOperatorOptions)
}
/** Ordinary dorm release shares this saved full-mood evidence with task planning. */
export function hasObservedFullMood(op:MowerOperatorState|undefined):boolean {return !!op&&op.timeStampMicros!==undefined&&op.mood>=0&&op.mood<=24&&op.mood>=op.upperLimit}
export function hasRestingMood(op:MowerOperatorState|undefined,nowMicros:number):boolean {if(!op||op.timeStampMicros===undefined||op.mood<0||op.mood>24)return false;const m=op.currentMood(nowMicros);return m>=0&&m<=24}
export const restingMood=(op:MowerOperatorState|undefined,nowMicros:number)=>{if(!op||op.timeStampMicros===undefined||op.mood<0||op.mood>24)return 24;const m=op.currentMood(nowMicros);return m>=0&&m<=24?m:24}
export interface MowerMoodPolicy {restingThreshold:number;groupRestingThresholds?:Record<string,number>;rescueThreshold:number;experimentalDormLogic?:boolean;alpha?:boolean}
/** Independent multi-group rest uses the global ratio, regardless of the first binding. */
export function restingThresholdFor(
 op:{group?:string;multiGroup?:boolean;shiftGroup?:string},
 policy:Pick<MowerMoodPolicy,'restingThreshold'|'groupRestingThresholds'>,
):number {
 const {groupRestingThresholds:thresholds,restingThreshold}=policy
 return op.group&&(!op.multiGroup||op.shiftGroup===op.group)&&thresholds&&Object.prototype.hasOwnProperty.call(thresholds,op.group)
  ?thresholds[op.group]!:restingThreshold
}
export const rescueMoodThreshold=(op:MowerOperatorState,policy:MowerMoodPolicy)=>op.lowerLimit+(op.upperLimit-op.lowerLimit)*restingThresholdFor(op,policy)*policy.rescueThreshold
export interface MowerReplacementObservations {mood:(name:string)=>number|undefined;exhausted:(name:string,owner:MowerOperatorState)=>boolean;complete:(name:string)=>boolean}
export function mowerReplacementCandidates(op:MowerOperatorState,operators:Record<string,MowerOperatorState>,policy:MowerMoodPolicy,nowMicros:number,observations?:MowerReplacementObservations):string[] {
 const complete=(name:string)=>{if(observations)return observations.complete(name);const candidate=operators[name];return !!candidate&&candidate.restMoodLimit&&hasRestingMood(candidate,nowMicros)&&restingMood(candidate,nowMicros)>=candidate.upperLimit}
 const candidates=op.replacement.filter(name=>name!=='Free'&&!(op.room.startsWith('dorm')&&complete(name)))
 const known=(candidate:MowerOperatorState|undefined):candidate is MowerOperatorState=>!!candidate&&candidate.timeStampMicros!==undefined&&candidate.mood>=0&&candidate.mood<=24
 if(!op.room.startsWith('dorm')&&op.nativeName!=='菲亚梅塔'){
  if(policy.alpha)return candidates.sort((a,b)=>Number(observations?observations.exhausted(a,op):known(operators[a])&&operators[a]!.currentMood(nowMicros)<=operators[a]!.lowerLimit)-Number(observations?observations.exhausted(b,op):known(operators[b])&&operators[b]!.currentMood(nowMicros)<=operators[b]!.lowerLimit))
  const rank=(name:string):[number,number]=>{const candidate=operators[name];if(!known(candidate))return [0,0];const mood=candidate.currentMood(nowMicros),below=mood<rescueMoodThreshold(candidate,policy);return [Number(below),below&&policy.experimentalDormLogic?-mood:0]}
  return candidates.sort((a,b)=>{const ra=rank(a),rb=rank(b);return ra[0]-rb[0]||ra[1]-rb[1]})
 }
 if(!op.room.startsWith('dorm')||!op.group||op.nativeName==='菲亚梅塔')return candidates
 const rank=(name:string):[number,number]=>{const candidate=operators[name],mood=observations?.mood(name);return observations?mood===undefined?[1,0]:[0,mood]:known(candidate)?[0,candidate.currentMood(nowMicros)]:[1,0]}
 return candidates.sort((a,b)=>{const ra=rank(a),rb=rank(b);return ra[0]-rb[0]||ra[1]-rb[1]})
}
