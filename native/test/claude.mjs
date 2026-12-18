// Model-free client unit test. The real serialized CAS is exercised by test/negative.mjs.
import assert from 'node:assert/strict'
import {teamCall} from '../upstream/src/renderer/src/web/team-call.ts'
for (const mode of ['cancel','viewer','stale','saved-but-not-started']){
 const calls=[],notes=[]
 global.window={dispatchEvent:e=>notes.push(e.detail)}
 global.confirm=()=>mode!=='cancel'
 const b={id:'legacy',name:'总指挥',updatedAt:112,agent:'claude',permissionMode:'full-access',shareViewer:mode==='viewer'}
 const raw=async(m,p)=>{
   calls.push(m)
   if(m==='bots.list')return {ok:true,result:{bots:[b]}}
   if(m==='bots.update'){
     assert.equal(p.expectedUpdatedAt,b.updatedAt)
     assert.equal(p.botId,b.id)
     if(mode==='stale')return {ok:false}
     return {ok:true,result:{bot:{...b,...p.updates}}}
   }
   return {ok:false}
 }
 const result=await teamCall(raw,'bots.kickoff.retry',{botId:b.id})
 assert(!result.ok)
 const sequence=['bots.list','bots.update','bots.kickoff.retry']
 assert.deepEqual(calls,sequence.slice(0,mode==='stale'?2:mode==='saved-but-not-started'?3:1))
 if(mode==='saved-but-not-started')assert.match(notes.at(-1),/已保存，原操作未启动/)
 console.log('PASS client only',mode,calls.join(','))
}
