import http from 'node:http'
import {agentFor,localModels,subscriptionModels} from './drivers.mjs'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {respond} from './cloud-response.mjs'
import net from 'node:net'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
const args=process.argv.slice(2)
if(args.length===1&&args[0]==='--team-models'){
 const rows=await subscriptionModels('codex').catch(()=>[])
 await new Promise(done=>process.stdout.write(JSON.stringify(rows)+'\n',done))
 process.exit(rows.length?0:1)
}
const optionsOnly=args.some(a=>['--help','--version','-h','-V'].includes(a))
const listed=optionsOnly?[]:await subscriptionModels('codex').catch(()=>[])
// Keep the installed native app-server, its local model, and the existing
// read-only server mount. The file is private to this process and contains
// only public labels and model capabilities, never a login or chat.
let path=fileURLToPath(new URL('team-models.json',import.meta.url))
if(listed.length){
 const local=localModels[0]
 const cloud=listed.map((m,i)=>({...local,slug:m.modelId,display_name:'Codex · '+m.name,
    description:'公司订阅 · 云端文字对话，仅发送明确输入的文字和本模型的近期对话。',
    priority:i+2,default_reasoning_level:m.defaultEffort,
    supported_reasoning_levels:m.efforts.map(effort=>({effort,description:effort})),
    supports_reasoning_effort_updates:!!m.efforts.length,
    base_instructions:'This is a text-only assistant. No tools or file access. Answer only the user’s explicit message.'}))
 const dir=mkdtempSync(join(tmpdir(),'orca-codex-models-'))
 process.on('exit',()=>rmSync(dir,{recursive:true,force:true}))
 path=join(dir,'catalog.json')
 writeFileSync(path,JSON.stringify({models:[...localModels,...cloud]}),{mode:0o600,flag:'wx'})
}
const server=http.createServer({requestTimeout:30000,maxHeaderSize:16384},async(req,res)=>{
 if(req.method!=='POST'||req.url!=='/v1/responses')return res.writeHead(404).end()
 try{
  let body='',n=0;req.setEncoding('utf8')
  for await(const part of req){if((n+=Buffer.byteLength(part))>1048576)throw Error();body+=part}
  const request=JSON.parse(body)
  const engine=agentFor(request.model,listed)
  if(!engine)return res.writeHead(400).end()
  if(engine!=='qwen')return await respond(res,request,engine)
  const socket=net.connect('/link/team-model.sock')
  const fail=()=>{socket.destroy();if(!res.headersSent)res.writeHead(503);res.end()}
  res.on('close',()=>socket.destroy())
  const timer=setTimeout(fail,102000);socket.once('close',()=>clearTimeout(timer));socket.on('error',fail)
  socket.on('connect',()=>socket.write(JSON.stringify(JSON.parse(body))+'\n'))
  let out=''
  socket.setEncoding('utf8').on('data',s=>{out+=s;if(out.length>4194304)fail()})
  socket.on('end',()=>{if(!out.startsWith('data:')&&!out.startsWith('event:'))return fail()
   res.writeHead(200,{'content-type':'text/event-stream'});res.end(out)})
 }catch{res.writeHead(400).end()}
})
server.maxConnections=5
server.listen(0,'127.0.0.1',()=>{
 const cfg=['model_catalog_json='+JSON.stringify(path),'model_provider="team"','model="qwen4-35b-a3b-uncensored-fp8"','model_providers.team.name="GBOS Team"','model_providers.team.base_url="http://127.0.0.1:'+server.address().port+'/v1"','model_providers.team.wire_api="responses"','model_providers.team.requires_openai_auth=false','model_providers.team.supports_websockets=false','web_search="disabled"']
 const child=spawn(fileURLToPath(new URL('codex-native',import.meta.url)),[...cfg.flatMap(x=>['-c',x]),...process.argv.slice(2)],{stdio:'inherit'})
 for(const s of ['SIGTERM','SIGINT','SIGHUP'])process.on(s,()=>child.kill(s))
 child.on('exit',code=>process.exit(code??1))
})
