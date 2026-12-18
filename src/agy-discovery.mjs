// Only model IDs and public display names may leave the account process.
// The original Orca parser groups the raw CLI variants in the workbench.
export const validAgyId=id=>typeof id==='string'&&id.length<=128&&
 /^(?:gemini|claude|gpt)-[a-z0-9]+(?:[._:-][a-z0-9]+)*$/.test(id)
export const agyLevel=id=>id.match(/[-:](none|minimal|low|medium|high|xhigh|max)$/)?.[1]??null

export function publicAgyModels(output){
 const found=new Map()
 for(const line of output.split(/\r?\n/)){
  if(!line.trim())continue
  const [modelId,raw,...extra]=line.split('\t')
  const name=raw?.trim()
  if(extra.length||!validAgyId(modelId)||!name||name.length>100||
     !/^[A-Za-z0-9][A-Za-z0-9 +./():_-]*$/.test(name))continue
  if(found.has(modelId)||found.size>=128)throw Error('Unexpected agy model listing')
  found.set(modelId,{modelId,name})
 }
 if(!found.size)throw Error('No supported agy models')
 return [...found.values()]
}

// This socket belongs to the one registered personal workbench. Its read
// operation cannot supply an actor, credentials, arguments or a prompt.
export function createModelCatalog(engine,accounts,discover,now=Date.now){
 let cached,pending
 async function get(){
  const account=await accounts.route(accounts.owner,engine)
  if(!account.signed){cached=pending=undefined;return []}
  const profile=account.profile
  if(pending&&pending.profile!==profile)pending=undefined
  if(cached&&cached.profile!==profile)cached=undefined
  if(cached?.profile===profile&&cached.until>now())return cached.rows
  if(pending?.profile===profile)return pending.result
  const flight={profile}
  pending=flight
  flight.result=(async()=>{
   let rows=[]
   try{
    const launch=await accounts.route(accounts.owner,engine,true)
    if(!launch.signed||launch.profile!==profile||pending!==flight)return []
    rows=await discover(launch,engine)
    if(!Array.isArray(rows)||!rows.length)throw Error()
    const fresh=await accounts.route(accounts.owner,engine)
    if(!fresh.signed||fresh.profile!==profile||pending!==flight)return []
   }catch{rows=[]}
   if(pending===flight)cached={profile,rows,until:now()+(rows.length?120000:8000)}
   return rows
  })().finally(()=>{if(pending===flight)pending=undefined})
  return flight.result
 }
 async function lookup(profile,model){
  const rows=await get()
  if(cached?.profile===profile&&cached.rows===rows)return rows.find(r=>r.modelId===model)
 }
 return {get,lookup}
}
