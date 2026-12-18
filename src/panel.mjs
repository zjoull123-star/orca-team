import {readFileSync} from 'node:fs'
import {randomBytes,createHmac,timingSafeEqual} from 'node:crypto'
import {createStore} from './history.mjs'
import {createQueue} from './queue.mjs'
const assets=new Map([['/workspace/work.mjs',['text/javascript','./work.mjs']]])
const policy={
 'cache-control':'private, no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff',
 'x-frame-options':'DENY','cross-origin-resource-policy':'same-origin','cross-origin-opener-policy':'same-origin',
 'permissions-policy':'camera=(),microphone=(),geolocation=(),payment=()',
 'content-security-policy':"default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"
}
const from=p=>readFileSync(new URL(p,import.meta.url),'utf8')
function reply(res,status,body,mime='application/json'){
 if(res.destroyed||res.headersSent)return
 res.writeHead(status,{...policy,'content-type':mime+'; charset=utf-8'}).end(
   mime==='application/json'?JSON.stringify(body):body)
}
export function createPanel({origin,service,current,accounts,file}){
 const {member,execute}=service
 const key=randomBytes(32)
 const files=new Map([...assets].map(([url,[mime,name]])=>[url,[mime,from(name)]]))
 const store=createStore(file)
 function valid(ctx){
  return /^[a-f0-9]{64}$/.test(ctx?.peer)&&Number.isSafeInteger(ctx.until)&&ctx.until>Date.now()&&current(ctx)
 }
 function sign(ctx,end,scope){
  return end+'.'+createHmac('sha256',key).update(JSON.stringify([scope,ctx.peer,ctx.epoch,ctx.token,end])).digest('base64url')
 }
 function verify(ctx,token,scope){
  if(!/^\d{13}\.[\w-]{43}$/.test(token||''))return false
  const end=Number(token.slice(0,13))
  return end>Date.now()&&timingSafeEqual(Buffer.from(sign(ctx,end,scope)),Buffer.from(token))
 }
 const queue=createQueue({member,execute,current:valid,accounts})
 async function handle(req,res,ctx){
  const deny=(n=403)=>reply(res,n,{error:n})
  try{
   if(!valid(ctx)||req.headers.host!==new URL(origin).host)return deny()
   if(req.method==='GET'){
     if(files.has(req.url)){
       const [mime,body]=files.get(req.url)
       return reply(res,200,body,mime)
     }
     if(req.url!=='/workspace/work.json')return deny(404)
     if(req.headers['x-gbos-cli']!=='workspace'||req.headersDistinct['x-gbos-cli']?.length!==1||
        (req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin'))return deny()
     const {scope,profile}=await member(ctx)
     if(!valid(ctx))return deny()
     const token=sign(ctx,Math.min(ctx.until,Date.now()+2*3600*1000),scope)
     return reply(res,200,{token,enabled:profile.enabled})
   }
   const h=req.headers
   if(req.url!=='/workspace/api'||req.method!=='POST'||h.origin!==origin||req.headersDistinct.origin?.length!==1||
      req.headersDistinct['x-gbos-cli']?.length!==1||
      h['sec-fetch-site']&&h['sec-fetch-site']!=='same-origin')return deny()
   if(req.headersDistinct['content-type']?.length!==1||h['content-type']!=='application/json'||h['content-encoding'])return deny(415)
   if(Number(h['content-length'])>27000)return deny(413)
   const parts=[]
   let length=0
   for await(const part of req){if((length+=part.length)>27000)return deny(413);parts.push(part)}
   let body
   try{body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)))}catch{return deny(400)}
   const {scope,profile}=await member(ctx)
   if(!valid(ctx)||!verify(ctx,h['x-gbos-cli'],scope)||res.destroyed)return deny()
   if(!['send','load','list'].includes(body?.action))return deny(404)
   let selected
   if(body.action==='send'){
     if(!profile.enabled.includes(body.engine))return deny()
     selected=await accounts.route(ctx.actor,body.engine)
     if(!selected.signed)return deny(428)
     if(!valid(ctx)||res.destroyed)return deny()
   }
   const {job,...data}=store.handle(scope,body,queue.busy(ctx.actor),selected?.profile)
   if(job)queue.submit(ctx,scope,data.id,data.rev,job)
   queue.display(ctx.actor,scope,data)
   return reply(res,job?202:200,data)
  }catch(err){return deny([400,403,404,409,422,429].includes(err?.status)?err.status:503)}
 }
 return {queue,handle,revoke:queue.revoke,close:async()=>{await queue.close();store.close()}}
}
