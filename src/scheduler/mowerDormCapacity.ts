// Operators.dorm_capacity_allows, Mower alpha 94a49b4c (MIT).
import {alphaRestingTier} from './mowerDormPolicy'
import {mowerArrangementGroupTransitions,mowerMatchReplacements} from './mowerSharedGroups'
import {MowerDormState,type MowerSchedulingData} from './mowerSchedulingData'
import type {MowerOperatorState} from './mowerOperatorState'
import type {MowerTaskPlan} from './mowerTaskQueue'

const EMPTY_PLAN:MowerTaskPlan=Object.freeze({})
const EMPTY_STRING_SET:ReadonlySet<string>=new Set()
const EMPTY_TRANSITIONS:Readonly<Record<string,boolean>>=Object.freeze({})
const SLOT_STRINGS:readonly string[]=Array.from({length:32},(_,i)=>String(i))
const scratchBed=new MowerDormState(['',0],'',undefined,true)

interface FiammettaFreeCache {
 opsRef:readonly MowerOperatorState[]
 has:boolean
}
interface DormBedsIndex {
 dormsRef:readonly MowerDormState[]
 len:number
 byRoom:Record<string,(MowerDormState|undefined)[]|undefined>
}

const fiammettaFreeCache=new WeakMap<MowerSchedulingData,FiammettaFreeCache>()
const dormBedsCache=new WeakMap<MowerSchedulingData,DormBedsIndex>()

function hasOwnKeys(obj:Record<string,unknown>):boolean {
 for(const _ in obj)return true
 return false
}

function hasFiammettaFree(data:MowerSchedulingData):boolean {
 const ops=data.operatorList()
 const cached=fiammettaFreeCache.get(data)
 if(cached&&cached.opsRef===ops)return cached.has
 let has=false
 for(let i=0;i<ops.length;i++){
  const op=ops[i]!
  if(op.nativeName!=='菲亚梅塔')continue
  if(op.replacement.includes('Free')){has=true;break}
  const bindings=op.groupBindings
  for(let j=0;j<bindings.length;j++){if(bindings[j]!.replacement.includes('Free')){has=true;break}}
  if(has)break
 }
 fiammettaFreeCache.set(data,{opsRef:ops,has})
 return has
}

function findDormBed(data:MowerSchedulingData,room:string,index:number):MowerDormState|undefined {
 const dorms=data.dorms,len=dorms.length
 let cached=dormBedsCache.get(data)
 if(!cached||cached.dormsRef!==dorms||cached.len!==len){
  const byRoom:Record<string,(MowerDormState|undefined)[]|undefined>=Object.create(null)
  for(let i=0;i<len;i++){
   const bed=dorms[i]!
   const br=bed.position[0]
   let arr=byRoom[br]
   if(arr===undefined){arr=[];byRoom[br]=arr}
   arr[bed.position[1]]=bed
  }
  cached={dormsRef:dorms,len,byRoom}
  dormBedsCache.set(data,cached)
 }
 const bed=cached.byRoom[room]?.[index]
 if(bed!==undefined&&bed.position[0]===room&&bed.position[1]===index)return bed
 if(bed!==undefined){
  // Fallback only if a bed's position tuple was mutated in place after indexing.
  for(let i=len-1;i>=0;i--){
   const b=dorms[i]!
   if(b.position[0]===room&&b.position[1]===index)return b
  }
 }
 return undefined
}

function slotKey(index:number):string {
 return index<SLOT_STRINGS.length?SLOT_STRINGS[index]!:String(index)
}

/** The ungrouped case never needs a projected plan for a capacity check. */
export function mowerMayHaveConditionalBeds(data:MowerSchedulingData):boolean {
 return data.hasReferencedReplacement('Free')||hasFiammettaFree(data)
}
/** Grouped Free contributes recovery quota, independent of its physical position. */
export function mowerDormCapacityAllows(
 data:MowerSchedulingData,
 name:string,
 position:readonly [string,number],
 plan:MowerTaskPlan=EMPTY_PLAN,
 activeGroups:ReadonlySet<string>=EMPTY_STRING_SET,
 groupTransitions:Readonly<Record<string,boolean>>=EMPTY_TRANSITIONS,
):boolean {
 if(!data.alpha)return true
 if(alphaRestingTier(data,name)>3)return true
 if(!mowerMayHaveConditionalBeds(data))return true
 const dataPlan=data.plan,ops=data.operators
 let hasConditionalFree=false
 for(const room in dataPlan){
  if(room.charCodeAt(0)!==100||!room.startsWith('dorm'))continue
  const row=dataPlan[room]!
  for(let i=0;i<row.length;i++){
   const ownerName=row[i]!
   if(ownerName==='Free')continue
   const op=ops[ownerName]
   if(!op)continue
   if(op.replacement.includes('Free')){hasConditionalFree=true;break}
   const bindings=op.groupBindings
   for(let j=0;j<bindings.length;j++){if(bindings[j]!.replacement.includes('Free')){hasConditionalFree=true;break}}
   if(hasConditionalFree)break
  }
  if(hasConditionalFree)break
 }
 if(!hasConditionalFree)return true

 const hasPlan=plan!==EMPTY_PLAN&&hasOwnKeys(plan)
 const pending=data.pendingGroupTransitions
 const hasPending=hasOwnKeys(pending)
 const hasGroupTrans=groupTransitions!==EMPTY_TRANSITIONS&&hasOwnKeys(groupTransitions)
 const hasActiveGroups=activeGroups.size>0

 let active:ReadonlySet<string>=EMPTY_STRING_SET
 let inactive:ReadonlySet<string>=EMPTY_STRING_SET
 if(hasPending||hasGroupTrans||hasPlan||hasActiveGroups){
  const merged:Record<string,boolean>={}
  if(hasPending)for(const g in pending)merged[g]=pending[g]!
  if(hasGroupTrans)for(const g in groupTransitions)merged[g]=groupTransitions[g]!
  if(hasPlan){
   const arrTrans=mowerArrangementGroupTransitions(data,plan)
   for(const g in arrTrans)merged[g]=arrTrans[g]!
  }
  if(hasActiveGroups)for(const g of activeGroups)merged[g]=true
  let actSet:Set<string>|undefined,inactSet:Set<string>|undefined
  for(const g in merged){
   if(merged[g])(actSet??=new Set()).add(g)
   else (inactSet??=new Set()).add(g)
  }
  if(actSet)active=actSet
  if(inactSet)inactive=inactSet
 }

 let moving:Set<string>|undefined
 if(hasPlan){
  moving=new Set<string>()
  moving.add(name)
  for(const room in plan){
   const row=plan[room]!
   for(let i=0;i<row.length;i++){
    const member=row[i]!
    if(member!==''&&member!=='Current'&&member!=='Free')moving.add(member)
   }
  }
 }

 const posRoom=position[0],posIndex=position[1]
 const capacities:(Set<string>|undefined)[]=[]
 let hasConditionalCap=false
 const residents=new Set<string>()

 for(const room in dataPlan){
  if(room.charCodeAt(0)!==100||!room.startsWith('dorm'))continue
  const row=dataPlan[room]!
  const planRow=hasPlan?plan[room]:undefined
  for(let index=0;index<row.length;index++){
   const ownerName=row[index]!
   const actual=data.currentOperator(room,index)
   let bed=findDormBed(data,room,index)
   if(bed===undefined){
    scratchBed.position[0]=room
    scratchBed.position[1]=index
    scratchBed.name=actual?.name??''
    scratchBed.autoFree=true
    bed=scratchBed
   }
   if(!data.effectiveFreeSlot(bed,inactive,active))continue
   if(ownerName==='Free'){
    capacities.push(undefined)
   }else{
    hasConditionalCap=true
    const owner=ops[ownerName]
    const capSet=new Set<string>()
    if(owner){
     if(owner.multiGroup){
      const bindings=owner.groupBindings
      for(let b=0;b<bindings.length;b++){
       const g=bindings[b]!.group
       if(owner.replacementsForGroup(g).includes('Free')&&!inactive.has(g)&&(active.has(g)||data.groupIsResting(g)))capSet.add(g)
      }
     }else{
      const g=owner.group
      if(owner.replacementsForGroup(g).includes('Free')&&!inactive.has(g)&&(active.has(g)||data.groupIsResting(g)))capSet.add(g)
     }
    }
    capacities.push(capSet)
   }
   let resident=planRow?.[index]??'Current'
   if(resident==='Current'){
    resident=actual?.name??''
    if(resident&&(moving?moving.has(resident):resident===name))resident=''
   }
   if(room===posRoom&&index===posIndex)resident=name
   if(resident&&ops[resident]&&resident!==ownerName&&alphaRestingTier(data,resident)<=3)residents.add(resident)
  }
 }
 residents.add(name)
 if(!hasConditionalCap)return residents.size<=capacities.length

 const sortedResidents=Array.from(residents).sort()
 const capLen=capacities.length
 const preferred:string[]=[]
 for(let i=0;i<capLen;i++){
  if(capacities[i]!==undefined)preferred.push(slotKey(i))
 }
 const choices:Record<string,string[]>={}
 for(let r=0;r<sortedResidents.length;r++){
  const resident=sortedResidents[r]!
  const op=ops[resident]
  const eligibleHigh=!!op&&op.isHigh()&&!(op.room.charCodeAt(0)===100&&op.room.startsWith('dorm'))
  const allowed:string[]=[]
  for(let i=0;i<capLen;i++){
   const cap=capacities[i]
   if(cap===undefined){
    allowed.push(slotKey(i))
   }else if(eligibleHigh&&cap.size>0){
    if(op!.multiGroup){
     const bindings=op!.groupBindings
     for(let b=0;b<bindings.length;b++){
      if(cap.has(bindings[b]!.group)){allowed.push(slotKey(i));break}
     }
    }else if(cap.has(op!.group)){
     allowed.push(slotKey(i))
    }
   }
  }
  choices[resident]=allowed
 }
 return mowerMatchReplacements(choices,false,preferred)!==undefined
}
