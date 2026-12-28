import { readMowerProductSwitchSettings, MOWER_MANUFACTURING_FORMULAS, manufacturingProductId, planMowerProductSwitchDrones } from './mowerProductSwitching'
import { hasOperatorSkill, runOrderSkillRank } from '../domain/operatorContext'
import { resolveDroneCapacity } from '../domain/droneCapacity'
import { MOWER_INVENTORY_ITEMS } from '../domain/simulationInventory'
import { parseProduct, serializeProduct } from '../domain/mowerProducts'
import type {AppConfig} from '../domain/types'
import {OPERATOR_MAP} from '../domain/operators'
import {evaluateManufacturingCapacity,type OperatorEfficiencyResult} from '../engine/operatorRules'
import type {RiicGlobalContext} from '../engine/globalContext'
import {evaluateTradeOrderCapacity} from '../engine/orderCapacity'
import type {CompiledSchedule} from '../scheduler/types'
import type {RuntimeState} from '../scheduler/rosterRuntime'
import {getOrderDistribution,selectBaseOrderView,type SpecialCapture,type OrderMode} from '../rules/orderRules'
import {startOrder,advanceOrder,finishOrder,type ActiveOrder} from './orderTimeline'
import {createLedger,type ResourceAmounts,type ResourceKind} from './resourceLedger'
import {createDroneState,spendDrones} from './droneTimeline'
import {MANUFACTURING_FORMULAS,startManufacturing,authorizeManufacturingBatch,advanceManufacturing,collectManufacturing,nextManufacturingEvent,updateManufacturingCapacity,type ManufacturingFormulaId,type ManufacturingState} from './manufacturingTimeline'
import { evaluateRecycleEfficiency } from '../engine/supportFacilitySkills'
import { createRecycleTimeline, type RecycleProduction } from './recycleTimeline'
import { ProductionRates } from './productionRates'

// All simulations expose the same getters. Their values stay local to the
// owning timeline, including during a synchronous nested simulation.
type ProductionObservations = {
 inventory:()=>NonNullable<RuntimeState['mowerInventoryCounts']>
 products:()=>NonNullable<RuntimeState['mowerFacilityProducts']>
 types:()=>NonNullable<RuntimeState['mowerFacilityTypes']>
}
const observations=Symbol('productionObservations')
type ObservedState=RuntimeState&{[observations]:ProductionObservations}
const observationFields={
 mowerInventoryCounts:{configurable:true,enumerable:true,get(this:ObservedState){return this[observations].inventory()}},
 mowerFacilityProducts:{configurable:true,enumerable:true,get(this:ObservedState){return this[observations].products()}},
 mowerFacilityTypes:{configurable:true,enumerable:true,get(this:ObservedState){return this[observations].types()}},
}

/** Reject legacy persisted/API options as well as typed callers. */
export function assertRunOrderMode(mode: unknown): void {
 if(mode==='natural')throw new Error('自然跑单已全面禁用，当前仅支持理想跑单')
 if(mode!==undefined&&mode!=='ideal')throw new Error('当前仅支持理想跑单')
}

export interface ProductionOptions {
 outputMode?:'settled'|'potential'
 inventoryMode?:'unlimited'|'finite'
 seed?:number;initialResources?:ResourceAmounts;collectionIntervalHours?:number
 runOrderMode?:'ideal'
 droneTarget?:'gold'|'exp'|'none'|'trading';droneTradingRoomId?:string;droneRoomId?:string;droneReserve?:number
 fragmentFormulaByRoom?:Record<string,'fragment-orirock'|'fragment-device'>
}
export interface ProductionFrame {desiredProducts?:Record<string,string>;time:number;config:AppConfig;active:Set<string>;morale:Map<string,number>;evaluations:Record<string,OperatorEfficiencyResult>;staticEvaluationKey?:number;globalContext?:RiicGlobalContext}
export interface ProductionEvent {time:number;type:string;roomId?:string;orderId?:string;amount?:number;operatorIds?:string[];delta?:ResourceAmounts;order?:CompletedOrder;fromProduct?:string;toProduct?:string}
type CompletedOrder=ReturnType<typeof finishOrder>
interface ManufactureRoom {completedByProduct:Record<string,number>;pendingSwitch?:{target:string;accelerated:boolean;readyAt?:number};roomId:string;state:ManufacturingState;blockedHours:number;blockedMaterialHours:number;collectedItems:number;capRoomRef?:AppConfig['rooms'][number];capRecordsRef?:AppConfig['operatorRecords'];capActiveBits:number;capHasTotter:boolean;capTotterLow:number;capHasUrsu:boolean;capUrsuDrink:number;capBonus:number}
interface TradeRoom {product:string;roomId:string;active:ActiveOrder|null;pending:CompletedOrder[];completedOrders:number;collectedOrders:number;blockedHours:number;limit:number|null;disabled:boolean;rng:number;capRoomRef?:AppConfig['rooms'][number];capRecordsRef?:AppConfig['operatorRecords'];capActiveBits:number;capCtrlKey:number;capHasJaye:boolean;capEvalRef?:OperatorEfficiencyResult;capResult?:ReturnType<typeof evaluateTradeOrderCapacity>}
export interface ProductionReport {
 recycle?: RecycleProduction
 success:boolean;ledger:ReturnType<typeof createLedger>;sample:{completed:{exp:number;gold:number;orderLmd:number};opening:ResourceAmounts;closing:ResourceAmounts;inflows:ResourceAmounts;outflows:ResourceAmounts;net:ResourceAmounts}
 materialsConsumed:ResourceAmounts
 drones:ReturnType<typeof createDroneState>
 manufacturing:{roomId:string;product:string;completedItems:number;sampleCompletedItems:number;sampleCompletedByProduct?:Record<string,number>;pendingItems:number;remainingBaseMinutes:number;blockedHours:number;blockedMaterialHours:number}[]
 trading:{roomId:string;completedOrders:number;collectedOrders:number;pendingOrders:CompletedOrder[];remainingBaseMinutes:number|null;blockedHours:number}[]
 events:ProductionEvent[];assumptions:{outputMode:'settled'|'potential';inventoryMode:'unlimited'|'finite';seed:number;runOrderMode:'ideal';droneTarget:'gold'|'exp'|'none'|'trading';droneRoomId?:string;droneReserve:number;collectionIntervalHours:number;orderSnapshotPolicy:string}
}
const EPS=1e-8
const resources:ResourceKind[]=['gold','lmd','exp','fragment','orundum','drone','orirock','device']
const resourceSet=new Set<string>(resources)
const difference=(a:ResourceAmounts,b:ResourceAmounts):ResourceAmounts=>{
 const out:ResourceAmounts={}
 for(let i=0;i<resources.length;i++){const k=resources[i]!;out[k]=(a[k]??0)-(b[k]??0)}
 return out
}
function findRoom(rooms:AppConfig['rooms'],roomId:string):AppConfig['rooms'][number] {
 for(let i=0;i<rooms.length;i++){const r=rooms[i]!;if(r.id===roomId)return r}
 return rooms[0]!
}
function capture(frame:ProductionFrame,room:AppConfig['rooms'][number]):SpecialCapture {
 const ids=room.operatorIds,active=frame.active,cfg=frame.config
 let proviso:0|1|2=0,tequila:0|1|2=0,uOfficial=false,closure=false,pepe=false
 const checkTequila=room.level===3
 for(let i=0;i<ids.length;i++){
  const id=ids[i]!
  if(!active.has(id))continue
  const p=runOrderSkillRank(cfg,id,'proviso')
  if(p>proviso)proviso=p
  if(checkTequila){const t=runOrderSkillRank(cfg,id,'tequila');if(t>tequila)tequila=t}
  if(!uOfficial&&hasOperatorSkill(cfg,id,'trade_ord_spd&wt[000]'))uOfficial=true
  if(!closure&&hasOperatorSkill(cfg,id,'trade_ord_closure[000]'))closure=true
  if(!pepe&&hasOperatorSkill(cfg,id,'trade_ord_pepe[000]'))pepe=true
 }
 // Preserve the configured level restriction even when low-level quality produces four-gold orders.
 return {proviso,tequila,uOfficial,closure,pepe}
}
/** Shares the roster clock. Only this controller owns inventories and immutable order snapshots. */
export function createProductionTimeline(schedule:CompiledSchedule,state:RuntimeState,options:ProductionOptions,warmupHours:number,diagnostic:(code:string,message:string)=>void,nativeScheduler=false,fastScreening=false,ownedConstantFrames=false){
 assertRunOrderMode(options.runOrderMode)
 const advanced=schedule.sourceWorkspace.compatibility.unrecognizedFields.advanced_settings as Record<string,unknown>|undefined
 const switchSettings=readMowerProductSwitchSettings(advanced?.product_switching)
 const switchErrors=new Set<string>()
 const outputMode=options.outputMode??'settled',potential=outputMode==='potential',inventoryMode=options.inventoryMode??'unlimited',unlimitedMaterials=potential||inventoryMode==='unlimited'
 if(!['unlimited','finite'].includes(inventoryMode))throw new Error('Invalid inventory mode')
 if(!['settled','potential'].includes(outputMode))throw new Error('Invalid output mode')
 const seed=options.seed??1,target=options.droneTarget??'gold',reserve=options.droneReserve??0,interval=potential?0:options.collectionIntervalHours??schedule.assumptions.collectionIntervalHours
 if(!Number.isSafeInteger(seed)||seed<0||seed>0xffffffff||!['gold','exp','none','trading'].includes(target))throw new Error('Invalid production strategy/seed')
 const droneCapacity=resolveDroneCapacity(schedule.sourceWorkspace)
 if(![reserve,interval].every(x=>Number.isFinite(x)&&x>=0)||!Number.isInteger(reserve)||(droneCapacity>0?reserve>=droneCapacity:reserve>0))throw new Error('Invalid production timing/reserve')
 const initial={gold:schedule.assumptions.initialGold,fragment:schedule.assumptions.initialFragments,drone:schedule.assumptions.initialDrones,...options.initialResources,...(potential?{gold:0,fragment:0,lmd:0,exp:0,orundum:0,orirock:0,device:0}:{})}
 for(const k of Object.keys(initial))if(!resources.includes(k as ResourceKind))throw new Error(`Unknown initial resource ${k}`)
 const ledger=createLedger(initial),materialsConsumed:ResourceAmounts={}
 let drones=createDroneState(initial.drone??0,droneCapacity),serial=0,nativeMutationVersion=0,valid=true,nextCollection=interval||Infinity
 let pendingFastDroneGenerated=0
 const events:ProductionEvent[]=[],manufactures=new Map<string,ManufactureRoom>(),trades=new Map<string,TradeRoom>()
 const manufactureList:ManufactureRoom[]=[],tradeList:TradeRoom[]=[]
 let observedFacilityTypes:Record<string,string>={}
 let lastObservedRooms:AppConfig['rooms']|undefined
 // Capture the original main plan once; a speculative backup must not change its own predicate.
 const baseProducts=Object.fromEntries(Object.values(schedule.sourceWorkspace.mainPlan.facilities).map(room=>{
  const raw=schedule.sourceWorkspace.compatibility.facilityMetadata?.[room.roomId]?.rawProduct
  return [room.roomId,typeof raw==='string'&&parseProduct(raw)===room.product?raw:serializeProduct(room.type,room.product)??null]
 }))
 let cachedActualProducts:Record<string,string>={}
 let actualProductsDirty=true
 let cachedFacilityProducts:Record<string,string|null>|undefined
 const markProductsDirty=()=>{actualProductsDirty=true;cachedFacilityProducts=undefined}
 const actualProducts=()=>{
  if(actualProductsDirty){
   const next:Record<string,string>={}
   for(let i=0;i<manufactureList.length;i++){const m=manufactureList[i]!;next[m.roomId]=manufacturingProductId(m.state.formula.id)}
   for(let i=0;i<tradeList.length;i++){const t=tradeList[i]!;next[t.roomId]=t.product}
   cachedActualProducts=next
   actualProductsDirty=false
  }
  return cachedActualProducts
 }
 const getFacilityProducts=():Record<string,string|null>=>{
  if(cachedFacilityProducts===undefined||actualProductsDirty){
   cachedFacilityProducts={...baseProducts,...actualProducts()}
  }
  return cachedFacilityProducts
 }
 const values:ProductionObservations={
  inventory:()=>Object.fromEntries(MOWER_INVENTORY_ITEMS.map(item=>[item.name,ledger.balances[item.resource]??0])),
  products:getFacilityProducts,types:()=>observedFacilityTypes,
 }
 Object.defineProperty(state,observations,{configurable:true,value:values})
 Object.defineProperties(state,observationFields)
 let recycle: ReturnType<typeof createRecycleTimeline> | undefined
 let synchronizedInitialized=false,lastSyncedStaticKey=-1,lastSyncedRecycleLevel=0
 let lastSyncedRooms:AppConfig['rooms']|undefined
 // The advance pass already visits every physical timer in facility order.
 // Record the only facilities that can change state during static settlement.
 // Native I/O or a changed roster invalidates the lists. A staffing change
 // can alter rates but cannot reduce remaining base work. Only a new timer
 // or drone action can shorten that bound between natural advances.
 const waitingFactories:ManufactureRoom[]=[],dueStations:TradeRoom[]=[]
 const constantRates=ownedConstantFrames?new ProductionRates(manufactureList,tradeList):undefined
 let runningMinimum=0,advanceMutation=-1
 let maxRoomSkillBonus=0,maxObservedEff=500
 let opening:ResourceAmounts|undefined=warmupHours===0?{...ledger.balances}:undefined,openingIn:ResourceAmounts={},openingOut:ResourceAmounts={}
 let completedOrderLmd=0
 const unsupported=(code:string,message:string)=>{valid=false;diagnostic(code,message)}
 const record=(type:string,extra:Omit<ProductionEvent,'type'|'time'>={},time=state.time)=>{
  if(fastScreening&&type!=='order-completed'&&type!=='order-collected')return
  events.push({time,type,...extra})
 }
 const flushFastDroneGenerated=()=>{
  if(pendingFastDroneGenerated>0){
   const n=pendingFastDroneGenerated
   pendingFastDroneGenerated=0
   const id=`${++serial}:drone-generated`
   ledger.entries.push({reason:id,delta:{drone:n}})
   ledger.appliedReasons.push(id)
  }
 }
 // Append-only, local ownership: avoid cloning the complete ledger for every manufactured item.
 const transact=(delta:ResourceAmounts,reason:string,time=state.time)=>{
  if(pendingFastDroneGenerated>0)flushFastDroneGenerated()
  for(const key in delta){const n=delta[key as ResourceKind]!;if(!resourceSet.has(key)||!Number.isFinite(n))throw new Error('Invalid production transaction')}
  for(const key in delta){const n=delta[key as ResourceKind]!;if((ledger.balances[key as ResourceKind]??0)+n<0)return false}
  for(const key in delta){const k=key as ResourceKind,n=delta[k]!;ledger.balances[k]=(ledger.balances[k]??0)+n;const totals=n>=0?ledger.inflows:ledger.outflows;totals[k]=(totals[k]??0)+Math.abs(n)}
  const id=`${++serial}:${reason}`;ledger.entries.push({reason:id,delta:{...delta}});ledger.appliedReasons.push(id)
  if(!fastScreening)events.push({time,type:reason,delta})
  return true
 }
 const transactSingle=(k:ResourceKind,n:number,reason:string,time=state.time)=>{
  if(!Number.isFinite(n))throw new Error('Invalid production transaction')
  if(fastScreening&&k==='drone'&&n>0&&reason==='drone-generated'){
   ledger.balances.drone=(ledger.balances.drone??0)+n
   ledger.inflows.drone=(ledger.inflows.drone??0)+n
   pendingFastDroneGenerated+=n
   return true
  }
  if(pendingFastDroneGenerated>0)flushFastDroneGenerated()
  const bal=(ledger.balances[k]??0)+n
  if(bal<0)return false
  ledger.balances[k]=bal
  const totals=n>=0?ledger.inflows:ledger.outflows
  totals[k]=(totals[k]??0)+(n>=0?n:-n)
  const id=`${++serial}:${reason}`
  const delta:ResourceAmounts=k==='drone'?{drone:n}:{[k]:n}
  ledger.entries.push({reason:id,delta})
  ledger.appliedReasons.push(id)
  if(!fastScreening)events.push({time,type:reason,delta})
  return true
 }
 const completedTotals=()=>{
  let exp=0,gold=0
  for(let i=0;i<manufactureList.length;i++){const m=manufactureList[i]!;exp+=(m.completedByProduct.exp??0)*1000;gold+=m.completedByProduct.gold??0}
  return {exp,gold,orderLmd:completedOrderLmd}
 }
 let openingCompleted={exp:0,gold:0,orderLmd:0}
 let openingManufactured=new Map<string,Record<string,number>>()
 const completedSample=()=>{const total=completedTotals();return {exp:total.exp-openingCompleted.exp,gold:total.gold-openingCompleted.gold,orderLmd:total.orderLmd-openingCompleted.orderLmd}}
 const markObservation=()=>{if(!opening&&state.time>=warmupHours-EPS){if(pendingFastDroneGenerated>0)flushFastDroneGenerated();opening={...ledger.balances};openingIn={...ledger.inflows};openingOut={...ledger.outflows};openingCompleted=completedTotals();openingManufactured=new Map([...manufactures].map(([id,m])=>[id,{...m.completedByProduct}]));recycle?.markObservation()}}
 const cost=(m:ManufacturingState):ResourceAmounts=>Object.fromEntries(m.formula.costs.map(c=>[c.id==='4001'?'lmd':c.id==='30012'?'orirock':'device',-c.count]))
 const advanceManufacture=(m:ManufactureRoom,work:number)=>{
  const progress=advanceManufacturing(m.state,work)
  m.completedByProduct[m.state.formula.product]=(m.completedByProduct[m.state.formula.product]??0)+progress.completedItems
  m.state=progress.state
  if(!m.state.awaitingPayment&&m.state.remainingBaseMinutes<runningMinimum)runningMinimum=m.state.remainingBaseMinutes
  return progress
 }
 const fund=(m:ManufactureRoom)=>{
  if(m.pendingSwitch&&m.state.awaitingPayment)return
  if(!m.state.awaitingPayment||m.state.storedWeight+m.state.formula.storageWeight>m.state.capacityWeight+EPS)return
  if(m.state.formula.costs.length){
   const delta=cost(m.state)
   if(!unlimitedMaterials&&!transact(delta,`manufacture-start:${m.roomId}`))return
   for(const [key,value] of Object.entries(delta)){const k=key as ResourceKind;materialsConsumed[k]=(materialsConsumed[k]??0)-value}
  }
  m.state=authorizeManufacturingBatch(m.state,true).state
  if(m.state.remainingBaseMinutes<runningMinimum)runningMinimum=m.state.remainingBaseMinutes
 }
 const collect=(roomId?:string,includeTrade=true,includeManufacture=true,orderLimit=Infinity)=>{
  if(includeManufacture)for(let i=0;i<manufactureList.length;i++){const m=manufactureList[i]!;if((roomId===undefined||roomId===m.roomId)&&m.state.pendingItems){const n=m.state.pendingItems*(m.state.formula.product==='exp'?1000:1);transactSingle(m.state.formula.product,n,`collect-manufacture:${m.roomId}`);m.collectedItems+=m.state.pendingItems;m.state=collectManufacturing(m.state).state}}
  if(includeTrade)for(let i=0;i<tradeList.length;i++){const t=tradeList[i]!;if(roomId===undefined||roomId===t.roomId){let count=0;while(t.pending.length&&count++<orderLimit){const o=t.pending[0]!,delta={gold:unlimitedMaterials?0:-o.goldCost,fragment:unlimitedMaterials?0:-o.fragmentCost,lmd:o.lmdReward,orundum:o.orundumReward};if(!transact(delta,`collect-order:${o.id}`))break;materialsConsumed.gold=(materialsConsumed.gold??0)+o.goldCost;materialsConsumed.fragment=(materialsConsumed.fragment??0)+o.fragmentCost;t.pending.shift();t.collectedOrders++;record('order-collected',{roomId:t.roomId,orderId:o.id,order:o})}}}
 }
 const rng=(t:TradeRoom)=>{t.rng=(Math.imul(1664525,t.rng)+1013904223)>>>0;return t.rng/4294967296}
 // A full efficiency change can be confined to one facility or the dorms.
 // Internal frames replace active sets and room assignments on change.
 let lastCapacityFrame:ProductionFrame|undefined,lastControlKey=0
 const refreshStorage=(m:ManufactureRoom)=>{
  if(!m.state.awaitingPayment)return
  const blocked=m.state.storedWeight+m.state.formula.storageWeight>m.state.capacityWeight+EPS
  if(m.state.blockedByStorage!==blocked)m.state=updateManufacturingCapacity(m.state,m.state.capacityWeight)
 }
 const synchronize=(frame:ProductionFrame)=>{
  const rooms=frame.config.rooms
  const recycleLevel=frame.config.facilities.recycle??0
  const staticKey=frame.staticEvaluationKey
  if(
   synchronizedInitialized&&
   staticKey!==undefined&&
   staticKey===lastSyncedStaticKey&&
   rooms===lastSyncedRooms&&
   recycleLevel===lastSyncedRecycleLevel&&
   !switchSettings.enable
  ){
   for(let i=0;i<manufactureList.length;i++)refreshStorage(manufactureList[i]!)
   return
  }
  if(rooms!==lastObservedRooms){
   lastObservedRooms=rooms
   const types:Record<string,string>={}
   for(let i=0;i<rooms.length;i++){const room=rooms[i]!;types[room.id]=room.type==='trading'?'trade':room.type}
   observedFacilityTypes=types
  }
  if(recycleLevel&&!recycle)recycle=createRecycleTimeline(recycleLevel)
  const cfg=frame.config,active=frame.active,records=cfg.operatorRecords
  const ctrlIds=cfg.controlOperatorIds
  const sameActivity=lastCapacityFrame?.active===active
  let ctrlTradeKey=cfg.jayeElite0?4:0
  if(sameActivity&&lastCapacityFrame!.config.controlOperatorIds===ctrlIds&&lastCapacityFrame!.config.operatorRecords===records){
   ctrlTradeKey|=lastControlKey&3
  }else for(let i=0;i<ctrlIds.length;i++){
   const id=ctrlIds[i]!
   if(!active.has(id))continue
   if(id==='char_206_gnosis')ctrlTradeKey|=1
   else if(id==='char_1035_wisdel')ctrlTradeKey|=2
   else{
    const name=(records?records[id]??OPERATOR_MAP.get(id):OPERATOR_MAP.get(id))?.name
    if(name==='灵知')ctrlTradeKey|=1
    else if(name==='维什戴尔')ctrlTradeKey|=2
   }
  }
  const hasMoraleMap=frame.morale.size>0
  const opMorale=cfg.operatorMorale
  for(let i=0;i<rooms.length;i++){
   const room=rooms[i]!
   if(room.skillBonus>maxRoomSkillBonus)maxRoomSkillBonus=room.skillBonus
   if(room.type==='manufacture'){
    let m=manufactures.get(room.id)
    if(!m){const formula:ManufacturingFormulaId=room.product==='exp'?'exp-medium':room.product==='fragment'?(options.fragmentFormulaByRoom?.[room.id]??(schedule.sourceWorkspace.compatibility.facilityMetadata?.[room.id]?.rawProduct==='orirock_device'?'fragment-device':'fragment-orirock')):'gold'
     if(room.level<MANUFACTURING_FORMULAS[formula].requiredRoomLevel){unsupported('MANUFACTURE_FORMULA_LEVEL',`${room.id}：所选配方不满足设施等级，未计产出`);continue}
     m={completedByProduct:{},roomId:room.id,state:startManufacturing({formula,capacityWeight:0,paymentAuthorized:false}),blockedHours:0,blockedMaterialHours:0,collectedItems:0,capActiveBits:-1,capHasTotter:false,capTotterLow:-1,capHasUrsu:false,capUrsuDrink:-1,capBonus:0};manufactures.set(room.id,m);manufactureList.push(m);markProductsDirty()}
    const sameRoom=m.capRoomRef===room&&m.capRecordsRef===records
    if(sameActivity&&sameRoom&&!m.capHasTotter&&!m.capHasUrsu){
     refreshStorage(m)
     continue
    }
    const opIds=room.operatorIds
    let activeBits=0
    for(let j=0;j<opIds.length;j++){if(active.has(opIds[j]!))activeBits|=1<<j}
    if(!sameRoom){
     let hasTotter=false,hasUrsu=false
     for(let j=0;j<opIds.length;j++){
      const id=opIds[j]!
      if(id==='char_4062_totter'||hasOperatorSkill(cfg,id,'manu_prod_spd_addition&cost[000]'))hasTotter=true
      if(hasOperatorSkill(cfg,id,'manu_prod_bd[000]'))hasUrsu=true
     }
     m.capHasTotter=hasTotter;m.capHasUrsu=hasUrsu
    }
    let totterLow=0
    if(m.capHasTotter){
     for(let j=0;j<opIds.length;j++){
      const id=opIds[j]!
      if((activeBits&(1<<j))!==0&&((hasMoraleMap?frame.morale.get(id):undefined)??opMorale[id]??24)<12)totterLow|=1<<j
     }
    }
    const ursuDrink=m.capHasUrsu?(frame.globalContext?frame.globalContext.ursuSpecialDrink:-1):0
    let bonus:number
    if(sameRoom&&m.capActiveBits===activeBits&&(!m.capHasTotter||m.capTotterLow===totterLow)&&(!m.capHasUrsu||(ursuDrink>=0&&m.capUrsuDrink===ursuDrink))){
     bonus=m.capBonus
    }else{
     bonus=evaluateManufacturingCapacity(room,cfg,active,frame.morale,frame.globalContext)
     m.capRoomRef=room;m.capRecordsRef=records;m.capActiveBits=activeBits;m.capTotterLow=totterLow;m.capUrsuDrink=ursuDrink;m.capBonus=bonus
    }
    const nextCapacity=Math.max(0,[24,36,54][room.level-1]!+bonus)
    const nextBlocked=m.state.awaitingPayment?m.state.storedWeight+m.state.formula.storageWeight>nextCapacity+EPS:m.state.blockedByStorage
    if(m.state.capacityWeight!==nextCapacity||m.state.blockedByStorage!==nextBlocked){
     m.state=updateManufacturingCapacity(m.state,nextCapacity)
    }
   }else if(room.type==='trading'){
    let t=trades.get(room.id)
    if(!t){let hash=seed;for(const c of room.id)hash=Math.imul(hash^c.charCodeAt(0),16777619)>>>0;t={product:room.strategy==='orundum'?'orundum':'lmd',roomId:room.id,active:null,pending:[],completedOrders:0,collectedOrders:0,blockedHours:0,limit:0,disabled:false,rng:hash,capActiveBits:-1,capCtrlKey:-1,capHasJaye:false};trades.set(room.id,t);tradeList.push(t);markProductsDirty()}
    const sameRoom=t.capRoomRef===room&&t.capRecordsRef===records
    const evaluation=frame.evaluations[room.id]!
    const opIds=room.operatorIds
    let activeBits=0
    if(sameActivity&&sameRoom)activeBits=t.capActiveBits
    else for(let j=0;j<opIds.length;j++){if(active.has(opIds[j]!))activeBits|=1<<j}
    if(!sameRoom){
     let hasJaye=false
     for(let j=0;j<opIds.length;j++){
      if(hasOperatorSkill(cfg,opIds[j]!,'trade_ord_limit_diff[000]')){hasJaye=true;break}
     }
     t.capHasJaye=hasJaye
    }
    let capacity:ReturnType<typeof evaluateTradeOrderCapacity>
    if(sameRoom&&t.capResult!==undefined&&t.capActiveBits===activeBits&&t.capCtrlKey===ctrlTradeKey&&(!t.capHasJaye||t.capEvalRef===evaluation)){
     capacity=t.capResult
    }else{
     capacity=evaluateTradeOrderCapacity(room,cfg,active,evaluation)
     t.capRoomRef=room;t.capRecordsRef=records;t.capActiveBits=activeBits;t.capCtrlKey=ctrlTradeKey;t.capEvalRef=evaluation;t.capResult=capacity
    }
    t.limit=capacity.limit
    if(capacity.limit===null)unsupported('UNQUANTIFIED_ORDER_CAPACITY',`${room.id}：${capacity.unquantified.join('；')}，停止新单获取`)
   }
  }
  if(ownedConstantFrames){lastCapacityFrame=frame;lastControlKey=ctrlTradeKey}
  if(staticKey!==undefined){
   synchronizedInitialized=true;lastSyncedStaticKey=staticKey;lastSyncedRooms=rooms;lastSyncedRecycleLevel=recycleLevel
  }else{
   synchronizedInitialized=false;lastSyncedStaticKey=-1
  }
 }
 const switchProduct=(m:ManufactureRoom,target:string,direct=false)=>{
  const formula=MOWER_MANUFACTURING_FORMULAS[target]!
  const fromProduct=manufacturingProductId(m.state.formula.id)
  if(direct&&!m.state.awaitingPayment)record('product-switch-cancelled-work',{roomId:m.roomId,amount:m.state.formula.baseMinutes-m.state.remainingBaseMinutes,fromProduct,toProduct:target})
  // Collect completed old products before replacing the formula; partial work has no output.
  collect(m.roomId,false,true)
  const previous=m.state
  m.state={...startManufacturing({formula,capacityWeight:previous.capacityWeight,paymentAuthorized:false}),lifetimeItems:previous.lifetimeItems,lifetimeBatches:previous.lifetimeBatches}
  delete m.pendingSwitch
  markProductsDirty()
  record('product-switched',{roomId:m.roomId,fromProduct,toProduct:target})
 }
 const synchronizeProducts=(frame:ProductionFrame)=>{
  if(!switchSettings.enable||!frame.desiredProducts)return
  const reject=(room:string,target:string,reason:string)=>{const key=room+':'+target+':'+reason;if(!switchErrors.has(key)){switchErrors.add(key);unsupported('PRODUCT_SWITCH_UNSUPPORTED',`${room}：${reason}`)}}
  for(const m of manufactures.values()){
   const target=frame.desiredProducts[m.roomId]??manufacturingProductId(m.state.formula.id)
   if(target===manufacturingProductId(m.state.formula.id)){delete m.pendingSwitch;continue}
   const formula=MOWER_MANUFACTURING_FORMULAS[target],room=frame.config.rooms.find(r=>r.id===m.roomId)!
   if(!formula||room.level<MANUFACTURING_FORMULAS[formula].requiredRoomLevel){reject(m.roomId,target,'切换目标配方未知或设施等级不足');delete m.pendingSwitch;continue}
   if(m.pendingSwitch?.target!==target)m.pendingSwitch={target,accelerated:false}
   if(m.state.awaitingPayment){
    // An unfunded idle facility has no current unit to finish.
    if(m.pendingSwitch.readyAt===undefined)m.pendingSwitch.readyAt=state.time+(m.pendingSwitch.accelerated&&switchSettings.grandet_mode?switchSettings.waiting_seconds/3600:0)
    if(state.time>=m.pendingSwitch.readyAt-EPS)switchProduct(m,target)
   }
  }
  const pending=[...manufactures.values()].filter(m=>m.pendingSwitch&&!m.pendingSwitch.accelerated&&!m.state.awaitingPayment)
  const plans=pending.map(m=>({m,...planMowerProductSwitchDrones(m.state.remainingBaseMinutes*60,switchSettings,manufacturingProductId(m.state.formula.id),m.pendingSwitch!.target)}))
  const required=plans.reduce((sum,p)=>sum+p.drones,0),insufficient=required>Math.floor(drones.stock+EPS)
  for(const plan of plans){
   const {m}=plan,pendingSwitch=m.pendingSwitch!
   if(insufficient&&!plan.naturalOnly){if(switchSettings.direct_when_drones_insufficient)switchProduct(m,pendingSwitch.target,true);continue}
   pendingSwitch.accelerated=true
   if(plan.drones){
    drones=spendDrones(drones,plan.drones).state;transact({drone:-plan.drones},'product-switch-drone')
    const result=advanceManufacture(m,plan.drones*3)
    record('product-switch-drone',{roomId:m.roomId,amount:plan.drones})
    if(result.unusedBaseMinutes>EPS)record('product-switch-drone-loss',{roomId:m.roomId,amount:result.unusedBaseMinutes})
   }
   if(m.state.awaitingPayment){pendingSwitch.readyAt=state.time+(switchSettings.grandet_mode?switchSettings.waiting_seconds/3600:0);if(state.time>=pendingSwitch.readyAt-EPS)switchProduct(m,pendingSwitch.target)}
  }
  for(const t of trades.values()){
   const target=frame.desiredProducts[t.roomId]??t.product
   if(target===t.product)continue
   const room=frame.config.rooms.find(r=>r.id===t.roomId)!
   if(!['lmd','orundum'].includes(target)||room.level<3){reject(t.roomId,target,'贸易订单类型切换需要三级设施及有效订单类型');continue}
   const previous=t.product;t.product=target;markProductsDirty()
   record('product-switched',{roomId:t.roomId,fromProduct:previous,toProduct:target})
  }
 }
 const roomLevelById=new Map<string,number>()
 for(let i=0;i<schedule.rooms.length;i++){const r=schedule.rooms[i]!;roomLevelById.set(r.roomId,r.level)}
 let cachedPoliciesRef:typeof schedule.runOrderPolicies|undefined
 const policyByRoom=new Map<string,typeof schedule.runOrderPolicies[number]>()
 const getRunOrderPolicy=(roomId:string)=>{
  const policies=state.config.runOrderPolicies??schedule.runOrderPolicies
  if(policies!==cachedPoliciesRef){
   cachedPoliciesRef=policies
   policyByRoom.clear()
   for(let i=0;i<policies.length;i++){
    const p=policies[i]!
    if(!policyByRoom.has(p.roomId))policyByRoom.set(p.roomId,p)
   }
  }
  return policyByRoom.get(roomId)
 }
 const finish=(frame:ProductionFrame,stations=tradeList)=>{
  for(let i=0;i<stations.length;i++){const t=stations[i]!;if(t.active&&t.active.remainingBaseMinutes<=EPS){
   const a=t.active,c=capture(frame,findRoom(frame.config.rooms,t.roomId))
   if(a.base.mode==='gold'){
    const policy=getRunOrderPolicy(t.roomId)
    if(policy){
     const level=roomLevelById.get(t.roomId)??schedule.rooms.find(r=>r.roomId===t.roomId)!.level
     const ordered=policy.orderedOperatorIds
     let runners:string[]|undefined
     for(let j=0;j<ordered.length;j++){
      const id=ordered[j]!,name=OPERATOR_MAP.get(id)?.name
      if(name==='但书'||(level===3&&name==='龙舌兰')||name==='U-Official'){
       if(!runners)runners=[id]
       else if(!runners.includes(id))runners.push(id)
       if(!c.uOfficial&&hasOperatorSkill(frame.config,id,'trade_ord_spd&wt[000]'))c.uOfficial=true
       const pr=runOrderSkillRank(frame.config,id,'proviso')
       if(pr>(c.proviso??0))c.proviso=pr
       const tr=runOrderSkillRank(frame.config,id,'tequila')
       if(tr>(c.tequila??0))c.tequila=tr
      }
     }
     if(runners&&!fastScreening)events.push({time:state.time,type:'run-order-ideal',roomId:t.roomId,orderId:a.id,operatorIds:runners})
    }
   }
   // Workload-changing modes are explicit acquisition-start snapshots; later staffing cannot reroll them.
   c.pepe=a.base.mode==='pepe';c.closure=a.base.mode==='closure'
   const snapshot=finishOrder({...a,remainingBaseMinutes:0},c,state.time)
   t.pending.push(snapshot);t.completedOrders++;t.active=null;completedOrderLmd+=snapshot.lmdReward
   record('order-completed',{roomId:t.roomId,orderId:a.id,order:snapshot})
  }}
 }
 const openWork=(frame:ProductionFrame,factories=manufactureList,stations=tradeList)=>{
  for(let i=0;i<factories.length;i++)fund(factories[i]!)
  for(let i=0;i<stations.length;i++){const t=stations[i]!;if(!t.active&&!t.disabled&&t.limit!==null&&t.pending.length<t.limit){
   const room=findRoom(frame.config.rooms,t.roomId),c=capture(frame,room)
   if(t.product!=='orundum'){
    const policy=getRunOrderPolicy(t.roomId)
    if(policy){
     const ordered=policy.orderedOperatorIds
     for(let j=0;j<ordered.length;j++){
      const id=ordered[j]!
      if(!c.pepe&&hasOperatorSkill(frame.config,id,'trade_ord_pepe[000]'))c.pepe=true
      if(!c.closure&&hasOperatorSkill(frame.config,id,'trade_ord_closure[000]'))c.closure=true
     }
    }
   }
   const orderMode:OrderMode=t.product==='orundum'?'orundum':c.pepe?'pepe':c.closure?'closure':'gold'
   if(orderMode==='pepe'&&target==='trading')diagnostic('PEPE_DRONE_UNVERIFIED',`${t.roomId}：佩佩订单无人机加速未核实；保留无人机库存，不计加速`)
   try{
    // Validate the distribution before drawing. startOrder owns the snapshot.
    const distribution=getOrderDistribution(room.level,frame.evaluations[t.roomId]!.quality,orderMode)
    const base=selectBaseOrderView(distribution,rng(t))
    t.active=startOrder({id:`${t.roomId}:${t.completedOrders+1}`,startedAt:state.time,base})
    if(t.active.remainingBaseMinutes<runningMinimum)runningMinimum=t.active.remainingBaseMinutes
    record('order-started',{roomId:t.roomId,orderId:t.active.id})
   }
   catch(error){t.disabled=true;unsupported('ORDER_DISTRIBUTION_UNSUPPORTED',`${t.roomId}：${String(error)}`)}
  }}
 }
 let lastPowerRooms:AppConfig['rooms']|undefined
 let cachedPowerRoomIds:string[]=[]
 let lastChargeEvals:ProductionFrame['evaluations']|undefined
 let cachedChargeRate=0
 const chargeRate=(f:ProductionFrame)=>{
  const rooms=f.config.rooms
  if(rooms!==lastPowerRooms){
   lastPowerRooms=rooms
   const ids:string[]=[]
   for(let i=0;i<rooms.length;i++){const r=rooms[i]!;if(r.type==='power')ids.push(r.id)}
   cachedPowerRoomIds=ids
   lastChargeEvals=undefined
  }
  const evals=f.evaluations
  if(evals===lastChargeEvals)return cachedChargeRate
  let bonus=0
  for(let i=0;i<cachedPowerRoomIds.length;i++){
   bonus+=(evals[cachedPowerRoomIds[i]!]!.efficiencyPercent-100)/100
  }
  lastChargeEvals=evals
  cachedChargeRate=Math.max(0,1+bonus)/6
  return cachedChargeRate
 }
 let lastRecycleConfig:AppConfig|undefined,lastRecycleActive:Set<string>|undefined,cachedRecycleEff=0
 const getRecycleEff=(frame:ProductionFrame):number=>{
  if(frame.config===lastRecycleConfig&&frame.active===lastRecycleActive)return cachedRecycleEff
  lastRecycleConfig=frame.config;lastRecycleActive=frame.active
  cachedRecycleEff=evaluateRecycleEfficiency(frame.config,{activeIds:frame.active}).efficiencyPercent
  return cachedRecycleEff
 }
 let nextDailyClear=24
  const spendSurplus=()=>{
   if(nativeScheduler)return
   const isDailyClear=state.time>=nextDailyClear-EPS
   const isCapacityReached=drones.stock>=drones.capacity-EPS
   if(target==='none'||(!isCapacityReached&&!isDailyClear))return
   let budget=Math.max(0,Math.floor(drones.stock+EPS)-reserve)
   if(budget<=0)return
   if(target==='trading'){
    const targetTrade=(options.droneRoomId||options.droneTradingRoomId)?trades.get((options.droneRoomId||options.droneTradingRoomId)!):[...trades.values()][0]
    if(targetTrade?.active&&targetTrade.active.base.mode!=='pepe'&&targetTrade.active.remainingBaseMinutes>EPS){
     while(budget>0&&targetTrade.active&&targetTrade.active.remainingBaseMinutes>EPS){
      const remaining=targetTrade.active.remainingBaseMinutes
      const n=Math.min(budget,Math.ceil((remaining-EPS)/3))
      if(n<=0)break
      const spent=spendDrones(drones,n);drones=spent.state;transactSingle('drone',-n,'trade-drone');budget-=n
      targetTrade.active=advanceOrder(targetTrade.active,{elapsedMinutes:0,efficiency:1,droneBaseMinutes:spent.baseMinutes}).order
      runningMinimum=0
      record('trade-drone',{roomId:targetTrade.roomId,amount:n})
     }
    }
    return
   }
   for(const m of manufactures.values()){
    if(options.droneRoomId ? m.roomId!==options.droneRoomId : m.state.formula.product!==target)continue
    // Whole drones supply base work; excess crosses a paid, capacity-checked batch boundary.
    while(budget>0){
     fund(m);let remaining=nextManufacturingEvent(m.state);if(remaining===null)break
     if(remaining<=EPS){advanceManufacture(m,remaining+EPS);if(interval===0)collect(m.roomId);fund(m);remaining=nextManufacturingEvent(m.state);if(remaining===null)break}
     const n=Math.min(budget,Math.max(1,Math.ceil((remaining-EPS)/3)))
     if(n<=0)break
     const spent=spendDrones(drones,n);drones=spent.state;transactSingle('drone',-n,'manufacture-drone');budget-=n
     let remainingWork=spent.baseMinutes
     while(remainingWork>EPS){
      const progress=advanceManufacture(m,remainingWork);remainingWork=progress.unusedBaseMinutes
      if(interval===0)collect(m.roomId)
      fund(m)
      if(!progress.consumedBaseMinutes||nextManufacturingEvent(m.state)===null)break
     }
     if(remainingWork>EPS)record('unused-drone-base-minutes',{roomId:m.roomId,amount:remainingWork})
     record('manufacture-drone',{roomId:m.roomId,amount:n})
    }
    if(!budget)break
   }
  }
  const hasPendingTradeWork=(stations:TradeRoom[]):boolean=>{
   for(let i=0;i<stations.length;i++){
    const t=stations[i]!
    if((t.active&&t.active.remainingBaseMinutes<=EPS)||(!t.active&&!t.disabled&&t.limit!==null&&t.pending.length<t.limit)){
     return true
    }
   }
   return false
  }
  const settleStatic=(frame?:ProductionFrame):boolean=>{
   const indexed=advanceMutation===nativeMutationVersion
   const stations=indexed?dueStations:tradeList
   const factories=indexed?waitingFactories:manufactureList
   const tradeWork=stations.length>0&&hasPendingTradeWork(stations)
   if(tradeWork&&!frame)return false
   for(let i=0;i<factories.length;i++){
    const m=factories[i]!
    refreshStorage(m)
    if(!tradeWork)fund(m)
   }
   if(tradeWork){
    // All completions precede funding and all starts, including ties.
    advanceMutation=-1
    finish(frame!,stations)
    openWork(frame!,factories,stations)
   }
   if(state.time>=nextDailyClear-EPS)nextDailyClear=(Math.floor((state.time+EPS)/24)+1)*24
   if(!opening&&state.time>=warmupHours-EPS)markObservation()
   return true
  }
  const settle=(getFrame:()=>ProductionFrame,isStaticUnchanged?:(staticKey:number,rooms:AppConfig['rooms']|undefined,recycleLevel:number)=>boolean)=>{
   let frame:ProductionFrame
   if(nativeScheduler&&!switchSettings.enable&&synchronizedInitialized){
    if(isStaticUnchanged?.(lastSyncedStaticKey,lastSyncedRooms,lastSyncedRecycleLevel)&&settleStatic())return
    frame=getFrame()
    if(
     frame.staticEvaluationKey!==undefined&&
     frame.staticEvaluationKey===lastSyncedStaticKey&&
     frame.config.rooms===lastSyncedRooms&&
     (frame.config.facilities.recycle??0)===lastSyncedRecycleLevel&&settleStatic(frame)
    )return
   }else{
    frame=getFrame()
   }
   advanceMutation=-1
   synchronize(frame);synchronizeProducts(frame);finish(frame)
   let collectedAny=false
   if(!nativeScheduler&&(interval===0||state.time>=nextCollection-EPS)){
    const beforeCollect=serial
    collect();const collected=recycle?.collect()??0;if(collected)record('recycle-collected',{roomId:'recycle',amount:collected})
    if(interval>0)nextCollection=(Math.floor((state.time+EPS)/interval)+1)*interval
    collectedAny=serial!==beforeCollect
   }
   if(switchSettings.enable||collectedAny){frame=getFrame();synchronize(frame);synchronizeProducts(frame)}
   openWork(frame)
   while(true){
    const beforeSpending=serial
    spendSurplus()
    if(serial===beforeSpending)break
    const updated=getFrame()
    finish(updated);collect(undefined,!nativeScheduler);openWork(updated)
   }
   if(state.time>=nextDailyClear-EPS){
    nextDailyClear=(Math.floor((state.time+EPS)/24)+1)*24
   }
   markObservation()
  }
  const nextStep=(maximum:number,getFrame:(offset:number)=>ProductionFrame)=>{
   let dt=Math.min(maximum,nativeScheduler?Infinity:nextCollection-state.time)
   if(switchSettings.enable)for(let i=0;i<manufactureList.length;i++){const m=manufactureList[i]!;if(m.pendingSwitch){
    if(m.pendingSwitch.readyAt!==undefined)dt=Math.min(dt,Math.max(0,m.pendingSwitch.readyAt-state.time))
    else if(!m.pendingSwitch.accelerated)dt=Math.min(dt,1/60)
   }}
   if(!constantRates&&nativeScheduler&&!switchSettings.enable&&!recycle&&synchronizedInitialized&&dt>0){
    const effUpper=Math.max(20,(maxRoomSkillBonus+1000)/100,maxObservedEff*2/100)
    const maxWork=dt*60*effUpper
    if(runningMinimum>maxWork)return dt
    if(advanceMutation!==nativeMutationVersion){
     let mayFinish=false
     for(let i=0;i<manufactureList.length;i++){
      const ms=manufactureList[i]!.state
      if(!ms.awaitingPayment&&!ms.blockedByStorage&&ms.remainingBaseMinutes<=maxWork){mayFinish=true;break}
     }
     if(!mayFinish){
      for(let i=0;i<tradeList.length;i++){
       const active=tradeList[i]!.active
       if(active&&active.remainingBaseMinutes<=maxWork){mayFinish=true;break}
      }
     }
     if(!mayFinish)return dt
    }
   }
   const zero=getFrame(0)
   if(recycle)dt=Math.min(dt,recycle.nextEventHours(getRecycleEff(zero)))
   // Capped charging is an event; smaller numerical steps must not change spending policy.
   if(!nativeScheduler&&target!=='none'){
    const targetTrade=(options.droneRoomId||options.droneTradingRoomId)?trades.get((options.droneRoomId||options.droneTradingRoomId)!):tradeList[0]
    const rate=chargeRate(zero)
    let canSpend=false
    if(target==='trading')canSpend=targetTrade?.active!==null&&targetTrade?.active!==undefined
    else{
     for(let i=0;i<manufactureList.length;i++){
      const m=manufactureList[i]!
      if((options.droneRoomId?m.roomId===options.droneRoomId:m.state.formula.product===target)&&!(m.state.awaitingPayment||m.state.blockedByStorage)){canSpend=true;break}
     }
    }
    if(canSpend&&rate>0&&drones.stock<drones.capacity-EPS)dt=Math.min(dt,(drones.capacity-drones.stock)/rate/60)
    if(nextDailyClear>state.time+EPS)dt=Math.min(dt,nextDailyClear-state.time)
   }
   if(dt>0){
    // The built-in hourly scheduler uses the same evaluations for the whole
    // interval. Check all other deadlines before using the work bound.
    const rates=constantRates?.prepare(zero.evaluations)?constantRates:undefined
    if(rates&&rates.beforeAnyCompletion(dt,runningMinimum))return dt
    const dtInitial=dt
    const half=rates?zero:getFrame(dtInitial/2)
    const zeroEvals=zero.evaluations,halfEvals=half.evaluations,sameEvals=zeroEvals===halfEvals
    let variableManufactures:ManufactureRoom[]|undefined
    let variableTrades:TradeRoom[]|undefined
    for(let i=0;i<manufactureList.length;i++){
     const m=manufactureList[i]!
     const ms=m.state
     if(ms.awaitingPayment||ms.blockedByStorage)continue
     const n=ms.remainingBaseMinutes
     const halfEval=halfEvals[m.roomId]!
     if(sameEvals||halfEval===zeroEvals[m.roomId]){
      const eff=rates?rates.manufacture[i]!:halfEval.efficiencyPercent
      if(n<=0){(variableManufactures??=[]).push(m)}
      else if(eff>0&&dt*60*eff/100>=n){
       let exact=n/(60*eff/100)
       if(exact*60*eff/100<n)exact=Math.min(dt,exact*(1+2*Number.EPSILON))
       if(exact<dt)dt=exact
      }
     }else{(variableManufactures??=[]).push(m)}
    }
    for(let i=0;i<tradeList.length;i++){
     const t=tradeList[i]!
     if(!t.active)continue
     const distance=Math.max(0,t.active.remainingBaseMinutes)
     const halfEval=halfEvals[t.roomId]!
     if(!t.active.base.efficiencyAffected||sameEvals||halfEval===zeroEvals[t.roomId]){
      const factor=t.active.base.efficiencyAffected?(rates?rates.trade[i]!:halfEval.efficiencyPercent/100):1
      if(distance<=0){(variableTrades??=[]).push(t)}
      else if(factor>0&&dt*60*factor>=distance){
       let exact=distance/(60*factor)
       if(exact*60*factor<distance)exact=Math.min(dt,exact*(1+2*Number.EPSILON))
       if(exact<dt)dt=exact
      }
     }else{(variableTrades??=[]).push(t)}
    }
    if(variableManufactures||variableTrades){
     let fallbackManufactures:ManufactureRoom[]|undefined
     let fallbackTrades:TradeRoom[]|undefined
     const solveQuadratic=(roomId:string,distance:number,eff0:number,effHalf:number):number|null=>{
      if(distance<=0)return null
      if(dt===dtInitial&&dt*60*effHalf/100<distance)return -1
      if(effHalf<eff0||(eff0<=0&&effHalf<=eff0))return null
      const slope=(effHalf-eff0)/dtInitial
      const target=distance*100/60
      const h=slope===0?target/eff0:(2*target)/(eff0+Math.sqrt(eff0*eff0+4*slope*target))
      if(!Number.isFinite(h)||h<=0)return null
      const roomCrosses=(x:number)=>x*60*getFrame(x/2).evaluations[roomId]!.efficiencyPercent/100>=distance
      const tol=Math.max(Number.EPSILON*dt*8,1e-14)
      if(h<=dt+tol){
       let hi=Math.min(dt,h)
       let ok=roomCrosses(hi)
       if(!ok&&hi<dt){
        hi=Math.min(dt,h+Math.max(Number.EPSILON*h*8,1e-14))
        ok=roomCrosses(hi)
       }
       if(ok){
        const lo=Math.max(0,hi-Math.max(hi*1e-12,1e-13))
        if(!roomCrosses(lo))return hi
       }
       return hi===dt&&!ok?-1:null
      }
      return roomCrosses(dt)?null:-1
     }
     if(variableManufactures){
      for(let i=0;i<variableManufactures.length;i++){
       const m=variableManufactures[i]!,n=nextManufacturingEvent(m.state)
       if(n===null)continue
       const solved=solveQuadratic(m.roomId,n,zero.evaluations[m.roomId]!.efficiencyPercent,half.evaluations[m.roomId]!.efficiencyPercent)
       if(solved===null){(fallbackManufactures??=[]).push(m)}
       else if(solved>=0&&solved<dt){dt=solved}
      }
     }
     if(variableTrades){
      for(let i=0;i<variableTrades.length;i++){
       const t=variableTrades[i]!
       if(!t.active)continue
       const distance=Math.max(0,t.active.remainingBaseMinutes)
       if(!t.active.base.efficiencyAffected){(fallbackTrades??=[]).push(t);continue}
       const solved=solveQuadratic(t.roomId,distance,zero.evaluations[t.roomId]!.efficiencyPercent,half.evaluations[t.roomId]!.efficiencyPercent)
       if(solved===null){(fallbackTrades??=[]).push(t)}
       else if(solved>=0&&solved<dt){dt=solved}
      }
     }
     if(fallbackManufactures||fallbackTrades){
      const crosses=(h:number)=>{
       const f=getFrame(h/2)
       if(fallbackManufactures){
        for(let i=0;i<fallbackManufactures.length;i++){
         const m=fallbackManufactures[i]!,n=nextManufacturingEvent(m.state)
         if(n!==null&&h*60*f.evaluations[m.roomId]!.efficiencyPercent/100>=n)return true
        }
       }
       if(fallbackTrades){
        for(let i=0;i<fallbackTrades.length;i++){
         const t=fallbackTrades[i]!
         if(t.active){
          const factor=t.active.base.efficiencyAffected?f.evaluations[t.roomId]!.efficiencyPercent/100:1
          if(h*60*factor>=Math.max(0,t.active.remainingBaseMinutes))return true
         }
        }
       }
       return false
      }
      if(crosses(dt)){let lo=0,hi=dt;for(let n=0;n<48;n++){const mid=(lo+hi)/2;if(crosses(mid))hi=mid;else lo=mid}dt=hi}
     }
    }
   }
   return dt
  }
  const advance=(hours:number,frame:ProductionFrame)=>{
   advanceMutation=-1
   runningMinimum=0
   if(waitingFactories.length)waitingFactories.length=0
   if(dueStations.length)dueStations.length=0
   let minimum=Infinity
   if(recycle)recycle.advance(hours,getRecycleEff(frame))
   const minutes=hours*60
   const evals=frame.evaluations
   const rates=constantRates?.prepare(evals)?constantRates:undefined
   const rate=chargeRate(frame)
   if(!Number.isFinite(minutes)||!Number.isFinite(rate)||minutes<0||rate<0)throw new Error('Invalid drone generation')
   const generated=minutes*rate
   const prevStock=drones.stock
   const accepted=Math.min(generated,drones.capacity-prevStock)
   const nextStock=prevStock+accepted
   drones.stock=nextStock
   drones.generated+=generated
   drones.overflow+=generated-accepted
   const deltaStock=nextStock-prevStock
   if(deltaStock>0)transactSingle('drone',deltaStock,'drone-generated',state.time+hours)
   for(let i=0;i<manufactureList.length;i++){
    const m=manufactureList[i]!
    const ms=m.state
    if(ms.blockedByStorage||ms.awaitingPayment){
     if(ms.blockedByStorage)m.blockedHours+=hours
     else m.blockedMaterialHours+=hours
     if(ms.awaitingPayment)waitingFactories.push(m)
     continue
    }
    const effPct=rates?rates.manufacture[i]!:evals[m.roomId]!.efficiencyPercent
    if(effPct>maxObservedEff)maxObservedEff=effPct
    const work=minutes*effPct/100
    const remaining=ms.remainingBaseMinutes-work
    if(work>=0&&remaining>EPS){
     ms.remainingBaseMinutes=remaining
     if(remaining<minimum)minimum=remaining
    }else{
     advanceManufacture(m,work)
     waitingFactories.push(m)
    }
   }
   for(let i=0;i<tradeList.length;i++){
    const t=tradeList[i]!
    const active=t.active
    if(active){
     let eff:number
     if(rates)eff=rates.trade[i]!
     else{
      const effPct=evals[t.roomId]!.efficiencyPercent
      if(effPct>maxObservedEff)maxObservedEff=effPct
      eff=effPct/100
      if(!Number.isFinite(eff)||eff<0)throw new Error('Invalid order progress')
     }
     const natural=minutes*(active.base.efficiencyAffected?eff:1)
     const rem=active.remainingBaseMinutes-natural
     active.remainingBaseMinutes=rem>0?rem:0
     if(active.remainingBaseMinutes<minimum)minimum=active.remainingBaseMinutes
     if(active.remainingBaseMinutes<=EPS)dueStations.push(t)
    }else if(!t.disabled){
     t.blockedHours+=hours
     dueStations.push(t)
    }
   }
   runningMinimum=minimum
   advanceMutation=nativeMutationVersion
  }
  const report=():ProductionReport=>{
   if(pendingFastDroneGenerated>0)flushFastDroneGenerated()
   return {success:valid,ledger,sample:{completed:completedSample(),opening:opening??{...ledger.balances},closing:{...ledger.balances},inflows:difference(ledger.inflows,openingIn),outflows:difference(ledger.outflows,openingOut),net:difference(ledger.balances,opening??ledger.balances)},materialsConsumed:{...materialsConsumed},drones:{...drones},events,
   ...(recycle?{recycle:recycle.report()}:{}),
   assumptions:{outputMode,inventoryMode,seed,runOrderMode:'ideal',droneTarget:target,droneRoomId:options.droneRoomId,droneReserve:reserve,collectionIntervalHours:interval,orderSnapshotPolicy:'acquisition-start-v1: base draw and Pepe/Closure workload at start; U-Official/Proviso/Tequila conversion at completion; payment at collection; simultaneous facilities use schedule order'},
   manufacturing:[...manufactures.values()].map(m=>{
    const opening=openingManufactured.get(m.roomId)??{}
    // Keep each completed item under the recipe that actually produced it.
    const sampleCompletedByProduct=Object.fromEntries(Object.entries(m.completedByProduct).map(([product,count])=>[product,count-(opening[product]??0)]))
    return {roomId:m.roomId,product:m.state.formula.product,completedItems:m.state.lifetimeItems,sampleCompletedItems:Object.values(sampleCompletedByProduct).reduce((sum,count)=>sum+count,0),sampleCompletedByProduct,pendingItems:m.state.pendingItems,remainingBaseMinutes:m.state.remainingBaseMinutes,blockedHours:m.blockedHours,blockedMaterialHours:m.blockedMaterialHours}
   }),
   trading:[...trades.values()].map(t=>({roomId:t.roomId,completedOrders:t.completedOrders,collectedOrders:t.collectedOrders,pendingOrders:t.pending,remainingBaseMinutes:t.active?.remainingBaseMinutes??null,blockedHours:t.blockedHours}))}
  }
  if(switchSettings.enable)diagnostic('PRODUCT_SWITCH_SIMULATION_MODEL','切产物按当前份基础工作量、共享无人机库存及配置的损耗和等待规则推进；旧产物先收取，已有贸易订单保留。确认缓冲按暂停开工建模，未模拟设备识别、页面操作及换班前批量切换的驻场等待。')
  if(switchSettings.enable&&switchSettings.direct_when_drones_insufficient)diagnostic('PRODUCT_SWITCH_CANCEL_COST_MODEL','直接取消当前制造份时不计完成产物，保留已发生的开工扣料；游戏取消时的材料返还规则未实测。')
  if(potential)diagnostic('POTENTIAL_OUTPUT_MODEL','直观产出模式：忽略材料库存不足，设施容量与收取按 Mower 排班执行，完成即计产出；账本为测算辅助，不代表实际到账。无人机仍按所选策略及实际生成量使用。')
  diagnostic('IDEAL_RUN_ORDER_ASSUMPTIONS','理想跑单按已解锁的佩佩/可露希尔候选决定新单模式，在普通订单完成时应用 U-Official/但书/龙舌兰效果；保留 Mower 任务读取、排序与唤醒，不临时换人、不等待、不消耗跑单干员心情或无人机。常规排班和无人机目标策略仍执行。')
  diagnostic('DRONE_ALLOCATION_POLICY',nativeScheduler?`无人机由 Mower 的任务阶段使用：每 ${schedule.assumptions.droneIntervalHours ?? 3} 小时待办检查、${schedule.assumptions.droneCountLimit ?? 100} 架判断门槛；按所选设施加速，不额外消耗跑单无人机。`:`无人机采用满仓及每日彻底清空加速${options.droneRoomId&&target!=='none'?`设施(${options.droneRoomId})`:target==='gold'?'赤金':target==='exp'?'作战记录':target==='trading'?`贸易站(${options.droneTradingRoomId??'默认'})`:'关闭'}、保留 ${reserve} 架策略，以保证计算稳定。`)

  // Concrete facilities are the only owner of production timers and drone stock.
  // Native scheduling adapters read these at the observation clock, never from a
  // projected daily total or a previous task deadline.
  const nativeManufactureDroneMaximum=(room:string)=>{
   const m=manufactures.get(room)
   if(!m||nextManufacturingEvent(m.state)===null)return 0
   const batches=m.pendingSwitch?1:Math.max(0,Math.floor((m.state.capacityWeight-m.state.storedWeight+EPS)/m.state.formula.storageWeight))
   const baseMinutes=batches?m.state.remainingBaseMinutes+(batches-1)*m.state.formula.baseMinutes:0
   return Math.min(Math.floor(drones.stock+EPS),Math.ceil(Math.max(0,baseMinutes-EPS)/3))
  }
  const nativeSpendManufacturingDrones=(room:string,count:number)=>{
   const m=manufactures.get(room)
   if(!m)throw new Error('Native manufacture facility is unavailable: '+room)
   if(!Number.isInteger(count)||count<0||count>nativeManufactureDroneMaximum(room))throw new Error('Native manufacture drone selection exceeds available work')
   if(count===0)return
   nativeMutationVersion++
   const spent=spendDrones(drones,count);drones=spent.state
   transactSingle('drone',-count,'native-manufacture-drone')
   let work=spent.baseMinutes
   while(work>EPS){
    fund(m)
    const progress=advanceManufacture(m,work);work=progress.unusedBaseMinutes
    fund(m)
    if(!progress.consumedBaseMinutes||nextManufacturingEvent(m.state)===null)break
   }
   if(work>EPS)record('unused-drone-base-minutes',{roomId:room,amount:work})
   record('native-manufacture-drone',{roomId:room,amount:count})
  }
  const nativeRemainingSeconds=(room:string,frame:ProductionFrame)=>{
   const trade=trades.get(room)
   if(!trade)throw new Error('Native trade facility is unavailable: '+room)
   const active=trade.active
   if(!active)return 0
   const efficiency=active.base.efficiencyAffected?frame.evaluations[room]!.efficiencyPercent/100:1
   if(efficiency<=0)throw new Error('Native trade timer is unavailable: '+room)
   return Math.max(0,active.remainingBaseMinutes/efficiency*60)
  }
  const nativeSpendTradeDrones=(room:string,count:number,frame:ProductionFrame)=>{
   const trade=trades.get(room)
   if(!trade?.active)throw new Error('Native drone request requires a current trade order: '+room)
   if(trade.active.base.mode==='pepe')throw new Error('Pepe drone interaction is unverified')
   nativeMutationVersion++
   const spent=spendDrones(drones,count)
   drones=spent.state
   transactSingle('drone',-count,'native-trade-drone')
   trade.active=advanceOrder(trade.active,{elapsedMinutes:0,efficiency:1,droneBaseMinutes:spent.baseMinutes}).order
   runningMinimum=0
   record('native-trade-drone',{roomId:room,amount:count})
   finish(frame);openWork(frame)
  }
  const nativeAcceptOrder=(room:string,frame:ProductionFrame)=>{nativeMutationVersion++;finish(frame);const trade=trades.get(room);if(!trade)throw new Error('Native trade facility is unavailable: '+room);const before=trade.collectedOrders;collect(room,true,false,1);openWork(frame);return trade.collectedOrders>before}
  return {settle,nextStep,advance,report,actualProducts,
   getNativeMutationVersion:()=>nativeMutationVersion,
   nativePendingRecycleItems:()=>recycle?.report().pendingItems??0,
   nativeCollectRecycleItems:()=>{nativeMutationVersion++;const collected=recycle?.collect()??0;if(collected)record('recycle-collected',{roomId:'recycle',amount:collected})},
   nativeHasTrade:(room:string)=>trades.has(room),nativeHasManufacture:(room:string)=>manufactures.has(room),nativeManufactureDroneMaximum,nativeSpendManufacturingDrones,
   nativePendingTradeOrders:(room?:string)=>{let n=0;for(let i=0;i<tradeList.length;i++){const t=tradeList[i]!;if(room===undefined||t.roomId===room)n+=t.pending.length}return n},
   nativePendingManufacturingItems:()=>{let n=0;for(let i=0;i<manufactureList.length;i++)n+=manufactureList[i]!.state.pendingItems;return n},
   nativeCollectTradeOrders:(frame:ProductionFrame)=>{nativeMutationVersion++;finish(frame);collect(undefined,true,false);openWork(frame)},
   nativeCollectManufacturingItems:(frame:ProductionFrame)=>{nativeMutationVersion++;finish(frame);collect(undefined,false,true);openWork(frame)},
   nativeRemainingSeconds,nativeTradeDroneAvailable:(room:string)=>trades.get(room)?.active?.base.mode!=='pepe',nativeTradeRequiredDrones:(room:string)=>{const active=trades.get(room)?.active;return active&&active.base.mode!=='pepe'?Math.ceil(Math.max(0,active.remainingBaseMinutes-EPS)/3):0},nativeSpendTradeDrones,nativeAcceptOrder,nativeDroneCount:()=>Math.floor(drones.stock+EPS)}

}
