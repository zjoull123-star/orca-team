// Only the model boundary and the outer test site's SSO are substituted.
import {workspaceTools} from '../../src/workspace.mjs'
import {createQueue} from '../../src/queue.mjs'
import {targets} from '../../src/cli.mjs'
import {createServer} from 'node:net'
import {readFileSync,readdirSync} from 'node:fs'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {listenPrivate} from '../lab/web03/edge/portal.mjs'
const release=Object.values(JSON.parse(readFileSync('lab/web03/dist/catalog.json')))[0]
export async function mock(native,root){
 const actor=randomUUID()
 const contexts=new Map(),sent=[]
 const current=ctx=>!!ctx&&ctx.actor===actor&&ctx.until>Date.now()&&!ctx.channel?.destroyed
 const member=async ctx=>{if(!current(ctx))throw Error();return {scope:actor,profile:{enabled:['qwen',...Object.keys(targets)]}}}
 const queue=createQueue({member,current,execute:async({engine,messages,model,effort},admit)=>{
   if(!await admit())return {reason:'revoked'}
   sent.push({engine,messages,model,effort})
   console.log('isolated reply',engine,messages.length,messages.at(-1).content.slice(0,48))
   return {kind:'answer',model:model??targets[engine],effort,text:'Test reply · '+engine+' · '+messages.at(-1).content}
 }})
 const bridge=workspaceTools({file:root+'/ops.sqlite',current,queue,member})
 const local=createServer(s=>{
   let data=''
   s.on('error',()=>{})
   s.setEncoding('utf8').on('data',part=>{
    data+=part;if(!data.endsWith('\n'))return
    const body=JSON.parse(data)
    if(body.model!=='qwen4-35b-a3b-uncensored-fp8')return s.destroy()
    const text='Test reply · local · '+body.input.findLast(m=>m.role==='user').content.at(-1).text.slice(-55)
    console.log('local reply',text)
    // A prediction can include earlier turns. Classify the active input only.
    sent.push({engine:'qwen',local:true,model:body.model,effort:body.reasoning?.effort??null,manual:/隔离样例 \d+$/.test(text)})
    const item={type:'message',role:'assistant',id:'msg_'+randomUUID(),status:'completed',content:[{type:'output_text',text,annotations:[]}]}
    const response={id:'resp_'+randomUUID(),model:body.model,created_at:Math.floor(Date.now()/1000)}
    const frames=[
     {type:'response.created',response:{...response,status:'in_progress',output:[]}},
     {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},
     {type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:text},
     {type:'response.output_item.done',output_index:0,item},
     {type:'response.completed',response:{...response,status:'completed',output:[item]}}
    ]
    s.end(frames.map((f,i)=>'event: '+f.type+'\ndata: '+JSON.stringify({...f,sequence_number:i})+'\n\n').join(''))
   })
 })
 let listener
 const start=async()=>{
  const dirs=readdirSync(native+'/links').filter(n=>/^[a-f0-9-]{36}$/.test(n))
  if(dirs.length!==1)throw Error('Only one private link expected')
  const link=native+'/links/'+dirs[0]
  // Keep the actual mounted /link socket paths short.
  const prior=process.umask(0o177)
  try{
    await listenPrivate(bridge.server,link+'/team-cli.sock')
    await listenPrivate(local,link+'/team-model.sock')
  }finally{process.umask(prior)}
 }
 return {
  sent,
  start:()=>listener??=start(),
  handle:async(req,res)=>{
   if(!req.headers.cookie?.includes('__Host-workbench='))return res.writeHead(403).end()
   const ctx={actor,peer:'a'.repeat(64),prior:'lab device '+req.headers['cf-connecting-ip'],until:Date.now()+3600000,release}
   res.on('finish',()=>console.log('workspace intent',res.statusCode))
   return bridge.handle(req,res,ctx)
  },
  close:async()=>{bridge.close();if(local.listening)local.close();await queue.close()}
 }
}
