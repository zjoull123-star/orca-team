import https from 'node:https'
import {readFileSync} from 'node:fs'
export default async function channel(x) {
 const cookie=(await x.a.context().cookies(x.site)).find(c=>c.name==='__Host-session')
 const started=performance.now()
 let code
 const closed=new Promise(resolve=>{
   const req=https.request(x.site+x.wa+'/save',{method:'POST',agent:false,ca:readFileSync(x.root+'/cert'),servername:'portal.team.test',
      headers:{'x-forwarded-proto':'https',Origin:x.site,Cookie:cookie.name+'='+cookie.value,
      'Content-Type':'application/x-www-form-urlencoded','Content-Length':'900'}},res=>{
        code=res.statusCode;res.resume()
      })
   req.on('error',()=>{})
   req.once('close',()=>resolve(performance.now()))
   req.write('text=')
 })
 await x.delay(500)
 const race=await Promise.race([closed,x.delay(10).then(()=>null)])
 x.assert.equal(race,null)
 x.channel=async since=>{
   const end=await Promise.race([closed,x.delay(5000).then(()=>null)])
   x.assert(end&&end>started&&end-since<5000)
   x.assert.equal(code,403)
   x.result('N1d in-flight upload',{code,elapsedMs:Math.round(end-since)})
 }
}
