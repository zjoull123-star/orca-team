import http from 'node:http'
import {agentFor} from './drivers.mjs'
import {respond} from './cloud-response.mjs'
import net from 'node:net'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
const server=http.createServer({requestTimeout:30000,maxHeaderSize:16384},async(req,res)=>{
 if(req.method!=='POST'||req.url!=='/v1/responses')return res.writeHead(404).end()
 try{
  let body='',n=0;req.setEncoding('utf8')
  for await(const part of req){if((n+=Buffer.byteLength(part))>1048576)throw Error();body+=part}
  const request=JSON.parse(body)
  const engine=agentFor(request.model)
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
 const cfg=['model_catalog_json="/server/bin/team-models.json"','model_provider="team"','model="qwen4-35b-a3b-uncensored-fp8"','model_providers.team.name="GBOS Team"','model_providers.team.base_url="http://127.0.0.1:'+server.address().port+'/v1"','model_providers.team.wire_api="responses"','model_providers.team.requires_openai_auth=false','model_providers.team.supports_websockets=false','web_search="disabled"']
 const child=spawn(fileURLToPath(new URL('codex-native',import.meta.url)),[...cfg.flatMap(x=>['-c',x]),...process.argv.slice(2)],{stdio:'inherit'})
 for(const s of ['SIGTERM','SIGINT','SIGHUP'])process.on(s,()=>child.kill(s))
 child.on('exit',code=>process.exit(code??1))
})
