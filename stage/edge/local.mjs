import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {extname} from 'node:path'
import {history} from './history.mjs'
import {proofHeaders} from './proof.mjs'
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png','.webp':'image/webp','.woff':'font/woff','.woff2':'font/woff2','.ttf':'font/ttf','.wasm':'application/wasm','.json':'application/json'}
const sha=b=>createHash('sha256').update(b).digest('hex')
const base=new URL('../dist/',import.meta.url)
const releases=new Map()
for (const [artifact,id] of Object.entries(JSON.parse(readFileSync(new URL('catalog.json',base))))){
 if(!/^0[.]1[.]0[+][a-f0-9]{12}$/.test(artifact)||!(/^[0-9a-f]{64}$/.test(id)))throw Error('Bad artifact')
 const manifest=readFileSync(new URL(id+'/manifest.json',base))
 const spec=JSON.parse(manifest)
 if(sha(manifest)!==id||artifact!==spec.artifact||spec.desktopVersion!=='1.4.310')throw Error('Release mismatch')
 const files=new Map()
 for(const [path,hash] of Object.entries(spec.files)){
   if(path.includes('..')||!(/^(?:choose.js|(?:desktop|mobile)\/[\w./-]+)$/.test(path)))throw Error('Invalid asset')
   const data=readFileSync(new URL(id+'/'+path,base))
   if(sha(data)!==hash)throw Error('Asset mismatch')
   files.set('/r2/'+id+'/'+path,{type:mime[extname(path)]??'application/octet-stream',data})
 }
 for(const required of ['desktop/web-index.html','mobile/web-index.html','choose.js'])
   if(!files.has('/r2/'+id+'/'+required))throw Error('Incomplete release')
 releases.set(artifact,{id,files})
}
function admission(request,servername,headers,signal){
 return new Promise((resolve,reject)=>{
  const upstream=request({servername,headers,method:'GET',path:'/web-index.html',signal},reply=>{
   const policy=reply.headers['content-security-policy']
   reply.on('error',reject)
   reply.on('end',()=>reply.complete&&reply.statusCode===200&&policy&&reply.headers['content-type']?.startsWith('text/html')?resolve({policy,artifact:reply.headers['x-team-artifact']}):reject(Error('Denied')))
   reply.resume()
  })
  upstream.on('error',reject)
  upstream.setTimeout(8000,()=>upstream.destroy(Error('Timeout')))
  upstream.end()
 })
}
export async function local(req,res,request,servername,headers,chat,map,portal){
 const controller=new AbortController()
 const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(chat?95000:15000)])
 res.once('close',()=>controller.abort())
 const check=()=>admission(request,servername,headers,signal)
 const send=(status,type,body,extra={})=>{
  if(!res.destroyed)res.writeHead(status,{'content-type':type,'cache-control':'private, no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff',...extra}).end(body)
 }
 const fail=status=>send(status,'application/json','{}')
 try{
  const {policy,artifact}=await check()
  const release=releases.get(artifact)
  if(!release)return fail(409)
  const {id,files}=release
  if(!chat){
    const csp=policy.replaceAll('wss://'+headers.host,'wss://'+req.headers.host)
    const extra={'content-security-policy':csp,'x-team-release':id}
    if(req.url==='/web-index.html'){
      return send(200,mime['.html'],'<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><script src="/r2/'+id+'/choose.js"></script>',{...extra,...proofHeaders(req.headers.host,headers.cookie)})
    }
    // Expo emits absolute content-addressed font and image URLs.
    const absolute=/^\/assets\/([0-9a-f]{16})[.](js|png|webp|woff2)$/.exec(req.url)
    const file=files.get(absolute?'/r2/'+id+'/mobile'+req.url:req.url)
    if(absolute && file && !sha(file.data).startsWith(absolute[1]))return fail(409)
    if(!file)return fail(404)
    const data=file.type===mime['.html']?file.data.toString().replace('@TEAM_PORTAL@','https://'+portal+'/').replace('</head>','<meta name="team-release" content="'+id+'"></head>'):file.data
    return send(200,file.type,data,extra)
  }
  // Compatibility is an explicit read-only archive. No bot binding, model, login or action proxy.
  if(req.headers['content-type']!=='application/json'||req.headers['content-encoding'])return fail(415)
  const chunks=[]
  let size=0
  for await(const chunk of req){if((size+=chunk.length)>8192)return fail(413);chunks.push(chunk)}
  const input=JSON.parse(Buffer.concat(chunks).toString())
  if(!['list','load'].includes(input?.action))return fail(403)
  const result=history(servername,input)
  if((await check()).artifact!==artifact)return fail(403)
  return send(200,'application/json',JSON.stringify(result.data))
 }catch{return fail(403)}
}

export async function admitsRelease(request,servername,headers,id){
 const {artifact}=await admission(request,servername,headers,AbortSignal.timeout(5000))
 return releases.get(artifact)?.id===id
}
