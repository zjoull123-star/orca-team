// Native Codex CLI. Models, tools and files are upstream Codex's own. Team adds
// two providers in front of the user's own config:
//  - `company` (default): the company's ChatGPT account selected in the admin
//    console, through the loopback relay to the host (personal-start.sh). The
//    host adds the credential; here the key is a placeholder.
//  - `qwen` profile: the host's local Qwen model, `codex --profile qwen` or
//    `profile = "qwen"` in config.toml, forwarded to /link/team-model.sock.
// Arguments the user passes later (e.g. -c model_provider=openai) still win.
import http from 'node:http'
import net from 'node:net'
import {spawn} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
const catalog=fileURLToPath(new URL('team-models.json',import.meta.url))
const qwen=JSON.parse(readFileSync(catalog,'utf8')).models.map(m=>m.slug)
const server=http.createServer({requestTimeout:30000,maxHeaderSize:16384},async(req,res)=>{
 if(req.method!=='POST'||req.url!=='/v1/responses')return res.writeHead(404).end()
 try{
  let body='',n=0;req.setEncoding('utf8')
  for await(const part of req){if((n+=Buffer.byteLength(part))>33554432)throw Error();body+=part}
  if(!qwen.includes(JSON.parse(body).model))return res.writeHead(400).end()
  const socket=net.connect('/link/team-model.sock')
  const fail=()=>{socket.destroy();if(!res.headersSent)res.writeHead(503);res.end()}
  res.on('close',()=>socket.destroy())
  const timer=setTimeout(fail,102000);socket.once('close',()=>clearTimeout(timer));socket.on('error',fail)
  socket.on('connect',()=>socket.write(JSON.stringify(JSON.parse(body))+'\n'))
  let out=''
  socket.setEncoding('utf8').on('data',s=>{out+=s;if(out.length>4194304)fail()})
  socket.on('end',()=>{if(!out.startsWith('data:')&&!out.startsWith('event:'))return fail()
   res.writeHead(200,{'content-type':'text/event-stream'});res.end(out)})
 }catch{if(!res.headersSent)res.writeHead(400);res.end()}
})
server.maxConnections=5
server.listen(0,'127.0.0.1',()=>{
 const cfg=['model_providers.team.name="GBOS Team"',
  'model_providers.team.base_url="http://127.0.0.1:'+server.address().port+'/v1"',
  'model_providers.team.wire_api="responses"','model_providers.team.requires_openai_auth=false',
  'model_providers.team.supports_websockets=false',
  'profiles.qwen.model_provider="team"','profiles.qwen.model='+JSON.stringify(qwen[0]),
  'profiles.qwen.model_catalog_json='+JSON.stringify(catalog),
  'model_provider="company"','model_providers.company.name="OpenAI"',
  'model_providers.company.base_url="http://127.0.0.1:'+(process.env.ORCA_PROVIDER_PORT||6790)+'/openai"',
  'model_providers.company.wire_api="responses"','model_providers.company.env_key="ORCA_COMPANY_TOKEN"',
  'model_providers.company.supports_websockets=false']
 const child=spawn(fileURLToPath(new URL('codex-native',import.meta.url)),[...cfg.flatMap(x=>['-c',x]),...process.argv.slice(2)],
  {stdio:'inherit',env:{...process.env,ORCA_COMPANY_TOKEN:'orca-company-placeholder'}})
 for(const s of ['SIGTERM','SIGINT','SIGHUP'])process.on(s,()=>child.kill(s))
 child.on('exit',code=>process.exit(code??1))
})
