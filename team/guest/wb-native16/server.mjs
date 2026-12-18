import './forward.mjs'
import net from 'node:net'
import fs from 'node:fs'
import {spawn} from 'node:child_process'
process.umask(0o077)
const path='/state/.team-codex14.sock'
try{const st=fs.lstatSync(path);if(!st.isSocket()||st.uid!==process.getuid())throw Error();fs.unlinkSync(path)}catch(e){if(e.code!=='ENOENT')throw e}
const server=net.createServer({allowHalfOpen:true},s=>{
 s.on('error',()=>s.destroy())
 s.setTimeout(8000,()=>s.destroy())
 let buf=Buffer.alloc(0)
 function header(data){
  buf=Buffer.concat([buf,data])
  const i=buf.indexOf(10)
  if(i<0&&buf.length<=32768)return
  s.off('data',header);s.pause();s.setTimeout(0)
  try{
   if(i<0||i>32768)throw Error()
   const {tool='codex',args,cwd}=JSON.parse(buf.subarray(0,i))
   if(!Array.isArray(args)||!args.every(v=>typeof v==='string')||!['codex','agy','claude'].includes(tool))throw Error()
   if(tool==='codex'&&!(args.at(-1)==='app-server'||args[0]==='exec'))throw Error()
   const version=args.length===1&&['--version','-v','-V'].includes(args[0])
   if(tool!=='codex'&&args.some(x=>/^--(dangerously-skip-permissions|allow-dangerously-skip-permissions|login|hub|cloud_code_endpoint|permission-mode=bypassPermissions)(=|$)/.test(x)||x==='bypassPermissions'))throw Error()
   if(tool==='agy'&&!version&&!['acp','models'].includes(args[0]))throw Error()
   if(tool==='claude'&&!version&&!(args.includes('--output-format')&&args[args.indexOf('--output-format')+1]==='stream-json'&&args.includes('--input-format')&&args[args.indexOf('--input-format')+1]==='stream-json'))throw Error()
   const dir=fs.realpathSync(cwd)
   const cwdSafe=dir.startsWith('/work/')?dir:'/work'
   const native=tool!=='codex'||fs.existsSync('/run-selection/astra')
   const command=tool==='codex'?'/runner/codex-native':'/runner/'+tool
   const flags=tool==='codex'?['-c','model="gpt-6.3-astra"','-c','model_reasoning_effort="high"']:[]
   const child=spawn(native?command:process.execPath,native?[...flags,...args]:['/runner/native.mjs',...args],{cwd:cwdSafe,stdio:['pipe','pipe','ignore'],detached:true})
   const kill=()=>{if(child.pid)try{process.kill(-child.pid,'SIGKILL')}catch{}}
   s.once('close',kill)
   child.on('error',()=>s.destroy())
   child.stdin.on('error',()=>{})
   child.stdin.write(buf.subarray(i+1));buf=null
   s.pipe(child.stdin);child.stdout.on('data',v=>{
    const b=Buffer.alloc(4);b.writeUInt32BE(v.length)
    if(!s.write(Buffer.concat([b,v]))){child.stdout.pause();s.once('drain',()=>child.stdout.resume())}
   })
   child.once('close',code=>{s.off('close',kill);kill();s.end(Buffer.from([0,0,0,0,code??1]))})
  }catch{s.destroy()}
 }
 s.on('data',header)
 s.on('end',()=>{if(buf)s.destroy()})
})
server.maxConnections=6
server.listen(path)
