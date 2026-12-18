import {createHash} from 'node:crypto'
import {tests} from './pilots.mjs'
const digest=value=>createHash('sha256').update(value).digest('base64')
// Keep only an expiring fingerprint, consumed before handling each step.
export function afterLogin(clock=Date.now){
 const todo=new Map()
 function put(cookie,step,until){
   if(todo.size>=256)todo.delete(todo.keys().next().value)
   todo.set(digest(cookie),{step,until})
 }
 return {
   login(cookie){
     const value=cookie?.split(';')[0]
     if(value?.startsWith('__Host-session=')&&value.length>15)put(value,'home',clock()+60000)
   },
   take(cookie,step){
     if(!cookie)return
     const key=digest(cookie),v=todo.get(key)
     if(!v||v.step!==step)return
     todo.delete(key)
     if(v.until>clock())return ()=>put(cookie,'open',v.until)
   }
 }
}
export function autoSubmit(body,out,kind){
 const policy=out['content-security-policy']
 if(!policy?.includes("default-src 'none'")||/script-src/i.test(policy)||!body.includes('</body>'))return body
 const selector=kind==='redeem'?'form[action^="https://"][action$="/redeem"]':kind==='home'?'.space-icon.personal ~ form[method="post"][action="/open"]':'form[method="post"][action="/open"]'
 const js='(()=>{const f=document.querySelectorAll('+JSON.stringify(selector)+');if(f.length!==1)return;const b=f[0].querySelector('+JSON.stringify(kind==='home'?'button[value="personal"],button:not([name])':'button')+');if(!b)return;let sent=false;f[0].addEventListener("submit",e=>{if(sent)e.preventDefault();sent=true});const until=Date.now()+55000;const run=()=>{if(!sent&&Date.now()<until&&document.visibilityState==="visible")b.click()};const t=setTimeout(()=>{document.addEventListener("visibilitychange",run);run()},'+(kind==='wait'?2200:0)+');addEventListener("pagehide",()=>{clearTimeout(t);document.removeEventListener("visibilitychange",run);sent=false},{once:true})})()'
 out['content-security-policy']=policy+"; script-src 'sha256-"+digest(js)+"'"
 return body.replace('</body>',()=>'<script>'+js+'</script></body>')
}
export function landing(reply,res,out,reject,advance,waiting){
 let text=''
 reply.setEncoding('utf8')
 reply.on('data',part=>{text+=part;if(text.length>1048576)reply.destroy(Error('size'))})
 reply.on('error',()=>reject(502))
 reply.on('end',()=>{
   if(!reply.complete||reply.headers['content-encoding'])return reject(502)
   const a=text.match(/<div class="account"><div><strong>([a-z][a-z0-9_-]{2,63})<\/strong><span>(Administrator|Member)<\/span>/)
   const eligible=a&&(a[2]==='Administrator'?a[1]==='@OWNER@':tests.includes(a[1]))
   if(eligible&&out['content-type']?.startsWith('text/html')&&text.includes('<form method="post" action="/open">')){
     const updated=autoSubmit(text,out,waiting?'wait':'home')
     if(updated!==text){advance();console.info(waiting?'personal preparing':'personal landing')}
     text=updated
   }
   out['content-length']=Buffer.byteLength(text)
   res.writeHead(reply.statusCode,out).end(text)
 })
}
