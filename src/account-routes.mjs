import {readFileSync} from 'node:fs'
const assets=new Map([
 ['/admin/subscriptions',['text/html','./accounts.html']],['/admin/subscriptions/ui.css',['text/css','./accounts.css']],
 ['/admin/subscriptions/ui.mjs',['text/javascript','./accounts-client.mjs']]
].map(([path,[type,f]])=>[path,[type,readFileSync(new URL(f,import.meta.url),'utf8')]]))
const policy={
 'cache-control':'private, no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff',
 'x-frame-options':'DENY','cross-origin-resource-policy':'same-origin','cross-origin-opener-policy':'same-origin',
 'permissions-policy':'camera=(),microphone=(),geolocation=(),payment=()',
 'content-security-policy':"default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"
}
export function accountRoutes({accounts,current,member,busy,portal}){
 return async function handle(req,res,ctx){
   const send=(code,data,type='application/json')=>{
     if(res.destroyed||res.headersSent)return
     res.writeHead(code,{...policy,'content-type':type+'; charset=utf-8'}).end(
       type==='application/json'?JSON.stringify(data):data)
   }
   const deny=(code=403)=>send(code,{error:code})
   try{
     const h=req.headers
     if(!current(ctx)||ctx.actor!==accounts.owner||ctx.state?.actor!==accounts.owner||
       ctx.state?.role!=='project'||h.host!==portal)return deny()
     const first=await member(ctx)
     if(!current(ctx)||first.profile.role!=='lead'||res.destroyed)return deny()
     if(req.method==='GET'&&assets.has(req.url)){
       const [type,body]=assets.get(req.url)
       if(!current(ctx))return deny()
       return send(200,body,type)
     }
     if(req.url!=='/admin/subscriptions/api'||req.method!=='POST'||
       h.origin!=='https://'+h.host||req.headersDistinct.origin?.length!==1||
       (h['sec-fetch-site']&&h['sec-fetch-site']!=='same-origin')||
       h['x-orca-accounts']!=='company-admin'||req.headersDistinct['x-orca-accounts']?.length!==1||
       h['content-type']!=='application/json'||req.headersDistinct['content-type']?.length!==1||
       h['content-encoding']||h['transfer-encoding'])return deny()
     if(!/^[1-9]\d{0,4}$/.test(h['content-length'])||Number(h['content-length'])>16384)return deny(413)
     const parts=[]
     let size=0
     for await(const part of req){if((size+=part.length)>16384)return deny(413);parts.push(part)}
     let payload
     try{payload=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(parts)))}catch{return deny(400)}
     if(!payload||Object.keys(payload).sort().join(',')!=='method,params'||!payload.params||
       typeof payload.params!=='object'||Array.isArray(payload.params))return deny(400)
     const authorized=async()=>{
       if(!current(ctx)||res.destroyed)return false
       const {scope,profile}=await member(ctx)
       return current(ctx)&&scope===first.scope&&profile.role==='lead'
     }
     if(!await authorized())return deny()
     const result=await accounts.call(ctx,payload.method,payload.params,busy)
     if(!await authorized()){accounts.retire(ctx.prior);return deny()}
     return send(200,result)
   }catch(err){
     return deny([400,403,404,409,413,422,428,429].includes(err?.status)?err.status:503)
   }
 }
}
