import {parseCodexDeviceAuthPrompt,agyLoginLink,stripAnsiEscapeSequences} from './provider-links.mjs'
export function challenge(provider,raw){
 const text=stripAnsiEscapeSequences(raw)
 if(provider==='astra'){
   const p=parseCodexDeviceAuthPrompt(text)
   if(!p)return
   const u=new URL(p.url)
   if(u.origin==='https://auth.openai.com'&&!u.username&&!u.password&&!u.hash&&/^\/(?:codex\/)?device\/?$/.test(u.pathname))return p
   return
 }
 for(const [,link] of text.matchAll(/(https:\/\/\S+)\s/g)){
   if(!URL.canParse(link))continue
   const u=new URL(link)
   if(u.username||u.password||u.hash||u.protocol!=='https:'||u.port)continue
   if(provider==='agy'&&agyLoginLink(link))return {url:link}
   if(provider==='claude'&&['claude.ai','claude.com'].includes(u.hostname)&&['/oauth/authorize','/cai/oauth/authorize'].includes(u.pathname)){
     const redirects=u.searchParams.getAll('redirect_uri')
     if(redirects.length&&!(redirects.length===1&&['https://console.anthropic.com/oauth/code/callback','https://platform.claude.com/oauth/code/callback','https://claude.ai/oauth/code/callback'].includes(redirects[0])))continue
     return {url:link}
   }
 }
}
