import type {RuntimeState} from './rosterRuntime'
import type {MowerDormState,MowerSchedulingData} from './mowerSchedulingData'
import {mowerRoomReadIndexes} from './mowerObservations'

interface PhysicalSlot {
 key:string
 index:number
 names:string[]
 work:boolean
 bed:boolean
 order:number
}
interface PhysicalRoom {
 names:string[]
 slots:PhysicalSlot[]
 automaticReads?:number
 // null has no bed. undefined requires live group or autoFree eligibility.
 fixedBeds?:(MowerDormState|null|undefined)[]
}

/** Only the simulator owns these physical rosters. Observed operator
 * positions intentionally lag a move until the device reads that room. */
export class MowerPhysicalRooms {
 readonly byRoom:Record<string,PhysicalRoom|undefined>=Object.create(null)
 readonly byName:Record<string,PhysicalSlot|undefined>=Object.create(null)
 readonly occupants:RuntimeState['occupants']
 readonly beds:RuntimeState['bedOccupants']
 private order=0
 private size=0
 private readonly removed:PhysicalSlot[]=[]
 private changed=0
 private readonly dorms:MowerDormState[]
 private readonly groups:MowerDormState[]
 private readonly dormCount:number
 private readonly groupCount:number
 valid=false
 constructor(readonly data:MowerSchedulingData,state:RuntimeState,public epoch:number,work:ReadonlySet<string>) {
  this.occupants=state.occupants
  this.beds=state.bedOccupants
  this.dorms=data.dorms
  this.groups=data.groupDorms
  this.dormCount=data.dorms.length
  this.groupCount=data.groupDorms.length
  const plan=data.plan
  for(const room in plan){
   // The generic prefix scan can address more than one room on custom layouts.
   for(let sep=room.indexOf('_');sep>=0;sep=room.indexOf('_',sep+1))if(plan[room.slice(0,sep)])return
   const names=new Array<string>(plan[room]!.length).fill(''),slots:PhysicalSlot[]=[]
   for(let index=0;index<names.length;index++){
    const key=room+'_'+index
    slots.push({key,index,names,work:work.has(key),bed:false,order:0})
   }
   this.byRoom[room]={names,slots}
   if(room.startsWith('dorm')){
    const row=this.byRoom[room]!
    row.fixedBeds=new Array(names.length).fill(null)
    if(names.length<=30&&plan[room]!.every(name=>name==='Free'||data.operators[name])){
     const mask=mowerRoomReadIndexes(data,room,undefined,[],true)
     if(typeof mask==='number')row.automaticReads=mask
    }
   }
  }
  // A bed at a Free slot accepts every resident. Overlapping or
  // conditional beds keep the exact ordered lookup for each observation.
  for(const bed of this.dorms){
   const [room,index]=bed.position,beds=this.byRoom[room]?.fixedBeds
   if(beds)beds[index]=beds[index]===null&&plan[room]?.[index]==='Free'?bed:undefined
  }
  for(const bed of this.groups){
   const [room,index]=bed.position,beds=this.byRoom[room]?.fixedBeds
   if(beds)beds[index]=undefined
  }
  this.valid=this.load(this.occupants,false)&&this.load(this.beds,true)
 }
 /** Backup activation can replace the bed tables after constructing the roster. */
 sameDormTables():boolean {
  return this.dorms===this.data.dorms&&this.dormCount===this.dorms.length&&
   this.groups===this.data.groupDorms&&this.groupCount===this.groups.length
 }
 private load(map:Record<string,string>,bed:boolean):boolean {
  for(const key in map){
   const sep=key.lastIndexOf('_'),name=map[key]!
   const slot=this.byRoom[key.slice(0,sep)]?.slots[Number(key.slice(sep+1))]
   if(!slot||slot.key!==key||slot.names[slot.index]||!name||name==='Current'||name==='Free'||this.byName[name])return false
   slot.names[slot.index]=name
   slot.bed=bed
   slot.order=++this.order
   this.size++
   this.byName[name]=slot
  }
  return true
 }
 /** A preview can invalidate physical epochs without moving any resident.
  * Reuse rows only when both tables, including key order, are still exact. */
 recheck(epoch:number):boolean {
  if(!this.valid)return false
  let count=0
  for(let i=0;i<2;i++){
   const map=i===0?this.occupants:this.beds
   let previous=0
   for(const key in map){
    const slot=this.byName[map[key]!]
    if(!slot||slot.key!==key||slot.bed!==(i===1)||slot.order<=previous)return false
    previous=slot.order
    count++
   }
  }
  if(count!==this.size)return false
  this.epoch=epoch
  return true
 }
 private remove(slot:PhysicalSlot):void {
  if(slot.bed){delete this.beds[slot.key];this.changed|=2}
  else{
   delete this.occupants[slot.key]
   this.changed|=1
   if(slot.work)this.removed.push(slot)
  }
  this.byName[slot.names[slot.index]!]=undefined
  this.size--
  // Keep the removed name through the ordered work-position update.
  if(slot.bed||!slot.work)slot.names[slot.index]=''
 }
 /** Return changed map bits (1 for positions, 2 for beds), or decline before
  * touching either map when the row is not a unique, concrete selection. */
 confirm(s:RuntimeState,room:string,names:readonly string[],targetBed:readonly boolean[],checkBeds:boolean):number|undefined {
  const row=this.byRoom[room]
  if(!row)return
  const slots=row.slots
  if(names.length>slots.length)return
  for(let i=0;i<names.length;i++){
   const name=names[i]!
   if(!name||name==='Free'||name==='Current'||names.indexOf(name)!==i)return
  }
  if(!checkBeds)for(let i=0;i<slots.length;i++)if(row.names[i]&&slots[i]!.bed)return
  this.changed=0
  for(let i=0;i<slots.length;i++){
   const name=row.names[i]
   if(!name)continue
   const slot=slots[i]!
   if(name!==names[i]||slot.bed!==targetBed[i])this.remove(slot)
  }
  for(let i=0;i<names.length;i++){
   const slot=this.byName[names[i]!]
   if(slot&&slot!==slots[i])this.remove(slot)
  }
  // Key order of workPositionChanges follows the previous physical map,
  // including operators brought in from other rooms.
  const removed=this.removed
  if(removed.length){
   if(removed.length>1)removed.sort((a,b)=>a.order-b.order)
   const changes=s.workPositionChanges??={}
   for(let i=0;i<removed.length;i++){
    const slot=removed[i]!,name=slot.names[slot.index]!
    changes[name]=(changes[name]??0)+1
    slot.names[slot.index]=''
   }
   removed.length=0
  }
  for(let i=0;i<names.length;i++){
   if(row.names[i])continue
   const slot=slots[i]!,name=names[i]!
   slot.bed=targetBed[i]!
   if(slot.bed){this.beds[slot.key]=name;this.changed|=2}
   else{this.occupants[slot.key]=name;this.changed|=1}
   slot.order=++this.order
   this.size++
   row.names[i]=name
   this.byName[name]=slot
  }
  return this.changed
 }
}
