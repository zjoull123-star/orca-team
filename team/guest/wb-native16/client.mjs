import net from 'node:net'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
const args=process.argv.slice(2)
const tool=args[0]==='--team-native'?args.splice(0,2)[1]:'codex'
if(tool==='codex'&&args.at(-1)!=='app-server' && args[0]!=='exec'){
 const p=spawn(process.execPath,[fileURLToPath(new URL('native.mjs',import.meta.url)),...args],{stdio:'inherit'})
 p.on('exit',c=>process.exit(c??1))
}else{
 const deadline=Date.now()+12000
 function start(){
  const s=net.createConnection({path:'/state/.team-codex14.sock',allowHalfOpen:true})
  let connected=false,status=1
  s.once('connect',()=>{
   connected=true
   s.write(JSON.stringify({tool,args,cwd:process.cwd()})+'\n')
   process.stdin.pipe(s)
   let buf=Buffer.alloc(0)
   s.on('data',chunk=>{
    buf=Buffer.concat([buf,chunk])
    while(buf.length>=4){
     const n=buf.readUInt32BE()
     if(n>1048576){s.destroy();return}
     if(!n){if(buf.length===5)status=buf[4];return}
     if(buf.length<4+n)return
     if(!process.stdout.write(buf.subarray(4,n+4))){s.pause();process.stdout.once('drain',()=>s.resume())}
     buf=buf.subarray(4+n)
    }
   })
   s.on('end',()=>{process.stdin.unpipe(s);process.stdin.pause();s.end()})
  })
  s.on('error',()=>{})
  s.on('close',err=>{
   if(!connected&&Date.now()<deadline)return setTimeout(start,250)
   process.exitCode=connected&&!err?status:1
   if(!connected)console.error('Team command service unavailable')
   process.stdin.destroy()
  })
 }
 start()
}
