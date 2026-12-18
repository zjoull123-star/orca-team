import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync, chmodSync } from 'node:fs'
import http from 'node:http'
import { once } from 'node:events'
import assert from 'node:assert/strict'

const model='qwen4-35b-a3b-uncensored-fp8'
const wordHash=s=>createHash('sha256').update(s).digest('hex')
export const privateInput={draft:'The sample package is ready for handoff on Friday.',
 instruction:'Rewrite this in English in at most six words, keeping the day.'}
export const publicInput={message:'Which color is listed in the attached text? Reply with just the color.',
 name:'release.txt',text:'The chosen color is cobalt.'}

async function forward(body) {
  return new Promise((resolve,reject)=>{
    const req=http.request({socketPath:`/run/user/${process.getuid()}/orca-team-35b/inference.sock`,agent:false,
      method:'POST',path:'/v1/chat/completions',headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)},
      signal:AbortSignal.timeout(32000)},async res=>{
      try {
        const parts=[]
        for await (const c of res) parts.push(c)
        if(res.statusCode!==200) throw Error('Local provider did not complete')
        resolve(JSON.parse(Buffer.concat(parts)))
      } catch(e) {reject(e)}
    })
    req.on('error',reject)
    req.end(body)
  })
}

export async function modelServer(root){
  const dir=root+'/engine'
  mkdirSync(dir,{mode:0o700})
  const socket=dir+'/inference.sock'
  let pending
  const monitor={socket,calls:[],closed:false,forwarded:0,controlled:0,denied:0,permitted:null,
    release(){pending?.();pending=null},close(){server.closeAllConnections();server.close()} }
  const server=http.createServer(async(req,res)=>{
    try {
      const chunks=[]
      for await (const c of req) chunks.push(c)
      const raw=Buffer.concat(chunks).toString()
      const body=JSON.parse(raw)
      assert.equal(req.url,'/v1/chat/completions')
      assert.equal(req.method,'POST')
      assert.equal(body.model,model)
      assert(!req.headers.authorization)
      assert.equal(body.messages.length,2)
      assert.equal(body.messages[0].role,'system')
      assert.equal(body.messages[1].role,'user')
      assert(!body.tools && !body.stream)
      assert(!raw.includes('LAB_PRIVATE_'))
      const input=JSON.parse(body.messages[1].content)
      const kind=Object.hasOwn(input,'draft')?'private':'public'
      const {mode,expected}=monitor.permitted??{}
      assert.deepEqual(input,expected)
      monitor.permitted=null
      const real=process.env.N4_REAL==='local' && mode==='primary'
      const sample=kind==='private'?privateInput:{message:publicInput.message,references:[{
        id:monitor.article,name:publicInput.name,version:1,text:publicInput.text}]}
      if(mode==='primary') assert.deepEqual(input,sample)
      const evidence={kind,real,mode,selection:input.references?.length,bytes:Buffer.byteLength(body.messages[1].content)}
      monitor.calls.push(evidence)
      let data
      if(real){
        monitor.forwarded++
        data=await forward(raw)
      } else {
        monitor.controlled++
        if(mode==='hold'){
          await new Promise(ok=>{pending=ok})
        }
        if(mode==='disconnect'){res.destroy();return}
        const content=mode==='oversize'?'z'.repeat(2049):kind==='private'?'Friday handoff is ready.':'Cobalt'
        data={id:'chatcmpl-'+randomUUID(),model,choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}
      }
      const reply=data.choices?.[0]?.message?.content??''
      Object.assign(evidence,{model:data.model,done:data.choices?.[0]?.finish_reason==='stop',
        bytesOut:Buffer.byteLength(reply),hash:wordHash(reply),receipt:!!data.id,
        tokens:data.usage?.total_tokens})
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(data))
    } catch(e) {
      monitor.denied++
      console.log('Model boundary refused',e.name,e.code,e.stack?.split('\n').find(l=>l.includes('/models.mjs:'))?.split('/models.mjs:').pop())
      res.writeHead(403).end()
    }
  })
  server.listen(socket)
  await once(server,'listening')
  chmodSync(socket,0o600)
  return monitor
}
