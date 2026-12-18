import {accountDirectory} from '../src/account-directory.mjs'
import {mkdtempSync, mkdirSync, writeFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'
const dir=mkdtempSync(import.meta.dirname+'/roster-')
const installed=dir+'/programs'
for(const n of ['.local/bin','.npm-global/bin'])mkdirSync(installed+'/'+n,{recursive:true,mode:0o700})
for(const b of ['.local/bin/claude','.local/bin/agy','.npm-global/bin/codex'])writeFileSync(installed+'/'+b,'#!/bin/sh\nexit 1\n',{mode:0o700})
const org=randomUUID(),roster=[{actor:randomUUID()},{actor:randomUUID()}],owner=roster[0].actor
let held,reads=0
const options={org,owner,roster,directory:dir+'/profiles',installed,
 checkLimits:async(t)=>{
   assert(t.limitsOnly&&t.messages.length===0)
   reads++
   if(held){held.started.resolve();await held.finish.promise}
   return {
    status:'ok',provider:t.engine==='agy'?'antigravity':t.engine,weekly:{usedPercent:26},session:null,updatedAt:Date.now()}}}
let accounts=accountDirectory(options)
try{
 for(const [i,{actor}] of roster.entries()){
   const ctx={prior:randomUUID(),peer:'lab',actor,state:{actor,role:'project'}}
   const call=(name,p={},busy=false)=>accounts.call(ctx,'accounts.'+name,p,()=>busy)
   if(i){
    for(const action of ['list','antigravityList','selectCodex','companySelect','hostSignInStart','companyUsage']){
      await assert.rejects(()=>call(action),err=>err.status===403)
    }
    console.log('member: no account access, all existing engines usable')
    for(const e of ['codex','claude','agy','qwen'])assert.equal((await accounts.route(actor,e)).signed,true)
    continue
   }
   const a=await call('list')
   assert.equal(a.codex.accounts.length+a.claude.accounts.length,0)
   const g=await call('antigravityList',{runtime:'host'})
   console.log('snapshot',i,g.accounts.length,'Claude default needs sign-in',a.claude.systemDefaultNeedsSignIn)
   for(const e of ['codex','claude','agy']){
     const r=await accounts.route(actor,e)
     console.log(e,r.signed,r.hostDefault)
     assert.equal(r.signed,true);assert.equal(r.hostDefault,true)
     const selection=a.company[e].usageRevision
     assert.match(selection,/^[a-f0-9]{64}$/)
     const before=reads
     const both=await Promise.all([0,1].map(()=>call('companyUsage',{engine:e,selection},true)))
     assert.deepEqual(both.map(r=>r.remaining),[74,74])
     assert.equal(reads,before+1)
     await assert.rejects(()=>call('companySelect',{engine:e,mode:'off'},true))
     await call('companySelect',{engine:e,mode:'off'})
     for(const m of roster)assert.equal((await accounts.route(m.actor,e)).signed,false)
     await accounts.close()
     accounts=accountDirectory(options)
     assert.equal((await accounts.route(actor,e)).signed,false)
     await call('companySelect',{engine:e,mode:'default'})
     for(const m of roster)assert.equal((await accounts.route(m.actor,e)).signed,true)
     assert.notEqual(r.profile,(await accounts.route(actor,e)).profile)
     await assert.rejects(()=>call('companyUsage',{engine:e,selection}),err=>err.status===409)
   }
   // An in-flight read must never publish a previous account's windows.
   held={started:Promise.withResolvers(),finish:Promise.withResolvers()}
   const engine='codex',selection=(await call('list')).company.codex.usageRevision
   const stale=call('companyUsage',{engine,selection})
   await held.started.promise
   try{await call('companySelect',{engine,mode:'off'})}finally{held.finish.resolve()}
   await assert.rejects(stale,err=>err.status===409)
   held=null
   await call('companySelect',{engine,mode:'default'})
   console.log('coalesced quota reads and rejected stale in-flight result')
   await assert.rejects(()=>call('selectCodex',{accountId:randomUUID()}))
   await assert.rejects(()=>call('selectClaude',{accountId:randomUUID()}))
 }
}finally{await accounts.close()}
