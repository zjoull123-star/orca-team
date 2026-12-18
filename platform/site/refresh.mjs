import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {spawnSync} from 'node:child_process'
import {localPersonalRuntime} from './release/program/services/runtime-manager/personal-local.mjs'
import {reconcileWorkbenchOffer} from './release/program/services/team-api/postgres/workbench-worker.mjs'
import {openWorkbenchWorkerPool,requestTransaction} from './release/program/services/team-api/postgres/pool.mjs'
const art='0.1.0+97bdd03e3878'
const checked=ok=>{if(!ok)throw Error('Runtime preflight refused')}
const gen=JSON.parse(readFileSync('conf/directory-binding.json')).generation
const adapter=localPersonalRuntime({controlSocket:resolve('state/native/control/controller.sock'),links:resolve('state/native/links')})
const input=p=>readFileSync(p,'utf8').trim()
const rows=(pool,cmd,params=[])=>requestTransaction(pool,false,async c=>(await c.query(cmd,params)).rows)
let phase='worker'
async function check(){
 const pool=await openWorkbenchWorkerPool({socketDirectory:resolve('db'),database:'r2',dbPort:55428},undefined,{provisionKinds:1})
 try{
  phase='published workbench'
  const query="SELECT r.org,r.generation,r.host,r.actor,r.space,e.runtime,e.container,p.repo_commit FROM team.runtimes r JOIN team.workbench_endpoints e USING(org,generation) JOIN team.personal_starts p USING(org,generation) WHERE r.state='ready'"
  const all=await rows(pool,query),row=all[0]
  checked(all.length===1 && row.org===input('conf/org') && row.actor===input('conf/actor') && row.generation===gen && !row.repo_commit)
  const local=spawnSync('/usr/bin/python3',['-I','-B','checks/cid.py'],{encoding:'utf8',timeout:5000})
  checked(local.status===0 && local.stdout.trim()===row.container)
  phase='live mounted runtime'
  const proof=await adapter.observe(row)
  checked(proof.container===row.container && proof.generation===gen)
  if(proof.runtime===row.runtime){
   checked(adapter.versionFor(row)===art)
   console.log('Single R2 personal runtime and release match')
   return
  }
  // The old controller must be offline. Never carry old leases across process replacement.
  phase='same-device inventory and owned instance'
  const devices=await rows(pool,'SELECT device,bound FROM team.devices WHERE org=$1 AND generation=$2',[row.org,gen])
  checked(devices.every(d=>d.bound && proof.devices.includes(d.device)))
  const offers=await rows(pool,'SELECT generation,device IS NULL AS empty,expires<now() AS expired FROM team.workbench_offers')
  checked(!offers.length || (offers.length===1&&offers[0].generation===gen&&offers[0].empty&&offers[0].expired))
  const staged=spawnSync('/usr/bin/python3',['-I','-B','receipt.py'],{input:JSON.stringify({row,live:proof.runtime,devices:proof.devices}),timeout:18000})
  checked(staged.status===0)
  const fresh={...row,runtime:proof.runtime}
  checked(adapter.versionFor(fresh)===art)
  if(offers.length){
   phase='expired unissued offer'
   await reconcileWorkbenchOffer(pool,async (action,r,opts)=>{
     checked(action==='purge-offer'&&!opts.device&&r.generation===gen && r.org===row.org && r.container===row.container && r.runtime===row.runtime && r.host===row.host && r.overdue)
     return adapter.manager(action,fresh,opts)
   })
  }
  phase='discard stale grants and publish verified process'
  const current=await adapter.observe(fresh)
  checked(current.runtime===proof.runtime && current.generation===gen && current.container===row.container && JSON.stringify(current.devices)===JSON.stringify(proof.devices))
  await requestTransaction(pool,true,async c=>{
   const p=[row.org,gen,row.host,row.actor,row.space,null,row.container,row.runtime,proof.runtime]
   const result=await c.query('SELECT team.workbench_idle_transition($1,$2,$3,$4,$5,$6,$7,$8,$9) AS changed',p)
   checked(result.rows[0]?.changed===true)
  })
  checked((await rows(pool,query))[0].runtime===proof.runtime)
  console.log('Same container, volumes, generation, actor and device inventory confirmed, stale grants fenced, native process refreshed')
 }finally{await pool.end()}
}
check().catch(e=>{console.warn('R2 preflight refused at',phase, /^[0-9A-Z]{5}$/.test(e.code)?e.code:'');process.exitCode=1})
