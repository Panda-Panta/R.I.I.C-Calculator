import type {MowerSchedulingData} from './mowerSchedulingData'
import type {MowerTask,MowerBackupRefreshRule} from './mowerTaskQueue'

const DEFAULT_TRADING:[boolean,string[]]=[false,[]]
function hasOwnKeys(obj:Record<string,unknown>|undefined):boolean {
 if(!obj)return false
 for(const _ in obj)return true
 return false
}
function sameTradingRule(a:readonly [boolean,readonly string[]],b:readonly [boolean,readonly string[]]):boolean {
 if(a===b)return true
 if(a[0]!==b[0])return false
 const ar=a[1],br=b[1]
 if(ar===br)return true
 const len=ar.length
 if(len!==br.length)return false
 for(let i=0;i<len;i++)if(ar[i]!==br[i])return false
 return true
}

/** Disabled trading refreshes do not turn a restricted room list into a wildcard. */
export function mergeMowerBackupRefreshRule(current:MowerBackupRefreshRule,previous?:MowerBackupRefreshRule):MowerBackupRefreshRule {
 if(!previous)return {drained:current.drained,trading:[current.trading[0],current.trading[1].slice()]}
 const curEnabled=current.trading[0],prevEnabled=previous.trading[0]
 const enabled=curEnabled||prevEnabled
 const wildcard=(curEnabled&&!current.trading[1].length)||(prevEnabled&&!previous.trading[1].length)
 let rooms:string[]
 if(wildcard||!enabled){
  rooms=[]
 }else if(curEnabled&&!prevEnabled){
  rooms=current.trading[1].slice()
 }else if(!curEnabled&&prevEnabled){
  rooms=previous.trading[1].slice()
 }else{
  const out=current.trading[1].slice()
  const prevRooms=previous.trading[1]
  for(let i=0;i<prevRooms.length;i++){const r=prevRooms[i]!;if(!out.includes(r))out.push(r)}
  rooms=out
 }
 return {drained:current.drained||previous.drained,trading:[enabled,rooms]}
}

/** A coalesced task inherits unfinished refresh obligations without changing live operators. */
export function inheritMowerBackupRefreshRules(task:MowerTask,previous:readonly MowerTask[]):void {
 const len=previous.length
 if(!len)return
 let rules:Record<string,MowerBackupRefreshRule>|undefined
 for(let i=0;i<len;i++){
  const oldRules=previous[i]!.backupRefreshRules
  if(!oldRules)continue
  for(const name in oldRules){
   rules??=task.backupRefreshRules?{...task.backupRefreshRules}:{}
   rules[name]=mergeMowerBackupRefreshRule(oldRules[name]!,rules[name])
  }
 }
 if(rules)task.backupRefreshRules=rules
}

/** Capture only changed rules at the real activation boundary, never during preview. */
export function captureMowerBackupRefreshRules(task:MowerTask|undefined,before:MowerSchedulingData,after:MowerSchedulingData,oldDrained:readonly string[],newDrained:readonly string[]):void {
 if(!task||!hasOwnKeys(task.plan))return
 if(before===after&&oldDrained===newDrained)return
 const oldDLen=oldDrained.length,newDLen=newDrained.length
 const oldDSet=oldDLen>4?new Set(oldDrained):undefined
 const newDSet=newDLen>4?new Set(newDrained):undefined
 const beforeOps=before.operators,afterOps=after.operators
 const beforeList=before.operatorList(),afterList=after.operatorList()
 let rules:Record<string,MowerBackupRefreshRule>|undefined
 for(let i=0;i<beforeList.length;i++){
  const bOp=beforeList[i]!,name=bOp.name
  const oldD=oldDLen>0&&(oldDSet!==undefined?oldDSet.has(name):oldDrained.includes(name))
  const nextD=newDLen>0&&(newDSet!==undefined?newDSet.has(name):newDrained.includes(name))
  const oldT=bOp.refreshOrderRooms??DEFAULT_TRADING
  const nextT=afterOps[name]?.refreshOrderRooms??DEFAULT_TRADING
  if(oldD!==nextD||!sameTradingRule(oldT,nextT)){
   rules??=task.backupRefreshRules?{...task.backupRefreshRules}:{}
   rules[name]=mergeMowerBackupRefreshRule({drained:oldD,trading:oldT},rules[name])
  }
 }
 if(before!==after){
  for(let i=0;i<afterList.length;i++){
   const aOp=afterList[i]!,name=aOp.name
   if(beforeOps[name]!==undefined)continue
   const oldD=oldDLen>0&&(oldDSet!==undefined?oldDSet.has(name):oldDrained.includes(name))
   const nextD=newDLen>0&&(newDSet!==undefined?newDSet.has(name):newDrained.includes(name))
   const nextT=aOp.refreshOrderRooms??DEFAULT_TRADING
   if(oldD!==nextD||!sameTradingRule(DEFAULT_TRADING,nextT)){
    rules??=task.backupRefreshRules?{...task.backupRefreshRules}:{}
    rules[name]=mergeMowerBackupRefreshRule({drained:oldD,trading:DEFAULT_TRADING},rules[name])
   }
  }
 }
 if(rules)task.backupRefreshRules=rules
}
