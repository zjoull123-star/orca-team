// Only the private, no-network test container, no change to the gateway or WS policy.
import {RuntimeClient} from '../upstream/src/cli/runtime/client'
import assert from 'node:assert/strict'
async function run(){
 const root=process.env.ORCA_USER_DATA_PATH!
 assert(root.startsWith('/var/lib/orca-team/workbenches/')||root==='/state/orca')
 const client=new RuntimeClient(root,5000,null,null)
 const native=async(m:string,p:any={})=>(await client.call<any>(m,p)).result
 const list=async()=>(await native('bots.list')).bots
 const which=process.argv[2]
 const bot=(await list()).find((b:any)=>b.name===(which==='seed'?'Sail':'Beacon'))
 assert(bot&&bot.agent==='claude')
 if(which==='seed'){
  assert.equal(bot.permissionMode,'full-access')
  assert(!bot.chatSessionId)
  const result=await native('bots.chat.open',{botId:bot.id})
  assert(result.sessionId)
  console.log('created-resting')
 }else if(which==='close'){
  assert.equal(bot.permissionMode,'ask')
  const params={worktree:'id:folder:'+bot.folderWorkspaceId}
  const tabs=async()=>(await native('session.tabs.list',params)).tabs
  const tab=(await tabs()).find((t:any)=>t.sessionId===bot.chatSessionId)
  assert(tab)
  await native('session.tabs.close',{...params,tabId:tab.id,reason:'user'})
  assert(!(await tabs()).some((t:any)=>t.sessionId===bot.chatSessionId))
  console.log('closed')
 }
}
run().catch(e=>{console.error(e.name,e.code,e.message.slice(0,130));process.exitCode=1})
