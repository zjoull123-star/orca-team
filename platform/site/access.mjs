// One existing application. Discovery trusts the configured org, never a token-supplied URL.
import {createHash, createPublicKey, verify} from 'node:crypto'
import {strict as assert} from 'node:assert'
export const portal='gbos.example.invalid'
const tenant='team-access.example.invalid'
const issuer='https://'+tenant
const sha=s=>createHash('sha256').update(s).digest('hex')
const epoch=()=>Math.floor(Date.now()/1000)
function checked(condition){if(!condition)throw Error('Access check failed')}
export function signed(raw,keys){
 checked(typeof raw==='string' && raw.length<=18000 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(raw))
 const [header,payload,signature]=raw.split('.')
 const h=JSON.parse(Buffer.from(header,'base64url'))
 checked(h.alg==='RS256' && !h.crit && h.b64===undefined && typeof h.kid==='string' && keys.has(h.kid))
 checked(verify('RSA-SHA256',Buffer.from(header+'.'+payload),keys.get(h.kid),Buffer.from(signature,'base64url')))
 return JSON.parse(Buffer.from(payload,'base64url'))
}
export async function publicKeys(){
 const r=await fetch(issuer+'/cdn-cgi/access/certs',{redirect:'error',signal:AbortSignal.timeout(9000)})
 checked(r.ok)
 const {keys}=await r.json()
 const result=new Map()
 for(const jwk of keys){
  checked(jwk.use==='sig' && jwk.kty==='RSA' && jwk.alg==='RS256' && typeof jwk.kid==='string' && !result.has(jwk.kid))
  const key=createPublicKey({key:jwk,format:'jwk'})
  checked(key.asymmetricKeyDetails.modulusLength>=2048)
  result.set(jwk.kid,key)
 }
 checked(result.size>0)
 return result
}
export async function discover(keys){
 const response=await fetch('https://'+portal+'/',{method:'HEAD',redirect:'manual',headers:{'cf-access-metadata-request':'true'},signal:AbortSignal.timeout(9000)})
 const m=signed(response.headers.get('cf-access-metadata'),keys)
 checked(m.type==='match' && m.hostname===portal && m.auth_domain===tenant && m.app_hostname===portal)
 checked(typeof m.aud==='string' && /^[a-f0-9]{64}$/.test(m.aud))
 checked(Number.isSafeInteger(m.iat) && m.iat>epoch()-86400 && m.iat<=epoch()+60)
 return m.aud
}
export function ownerClaims(p,audience,identity){
 const now=epoch()
 checked(typeof p==='object' && p!==null && p.iss===issuer && p.type==='app')
 checked(Array.isArray(p.aud) && p.aud.includes(audience))
 checked(Number.isSafeInteger(p.exp) && p.exp>now && Number.isSafeInteger(p.iat) && p.iat<=now+60 && p.iat<p.exp)
 checked(p.nbf===undefined||(Number.isSafeInteger(p.nbf)&&p.nbf<=now))
 checked(typeof p.sub==='string' && p.sub.length>0 && typeof p.email==='string' && sha(p.email.trim().toLowerCase())===identity)
 return {until:p.exp*1000,peer:sha(issuer+'|'+p.sub)}
}
export async function access(audience,identity) {
 assert.match(audience,/^[a-f0-9]{64}$/)
 assert.match(identity,/^[a-f0-9]{64}$/)
 let keys=await publicKeys(),last=Date.now()
 checked(await discover(keys)===audience)
 const refresh=setInterval(async()=>{
  try{const fresh=await publicKeys();checked(await discover(fresh)===audience);keys=fresh;last=Date.now()}
  catch{console.warn('Cannot refresh Access metadata')}
 },15*60*1000)
 refresh.unref()
 return function validate(req){
  if(Date.now()-last>6*3600*1000)return null
  try{
   const h=req.headersDistinct['cf-access-jwt-assertion']
   checked(h?.length===1)
   return ownerClaims(signed(h[0],keys),audience,identity)
  }catch{return null}
 }
}
if(import.meta.main){
 const keys=await publicKeys()
 const aud=await discover(keys)
 console.log('Validated GBOS Access metadata with',keys.size,'signing keys. Application fingerprint',sha(aud).slice(0,12))
}
