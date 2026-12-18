const id='[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
const project='/projects/[a-z0-9_-]{1,64}/'+id
const thread=project+'/threads/'+id
const api='/v1/threads/'+id
const ai='(?:'+thread+'/ai|'+api+'/ai-runs)'
const compile=patterns=>new RegExp('^(?:'+patterns.join('|')+')$')
const get=compile([
 '/','/account/password','/portal[.]css','/discussion[.]js','/projects','/members(?:[?]disabled=1)?','/invites','/accept-invite',
 project,project+'/tasks/'+id+'/code(?:/'+id+')?',project+'/workbench/'+id+'(?:/draft/'+id+')?',project+'/artifacts(?:/attachments|/'+id+'/(?:view|reference|download|import-status))?',
 project+'/threads',thread+'(?:[?]message=[1-9][0-9]{0,15})?',api+'/(?:messages|events)(?:[?]after=[0-9]{1,16})?',ai+'(?:/'+id+')?'
])
const post=compile([
 '/sessions','/account/password','/members/rejoin','/logout','/projects','/disable','/invites','/accept-invite',
 project+'/workbench/'+id+'/(?:new|save|stage|copy|assist)',
 project+'/tasks/'+id+'/code',
 project+'/(?:members|tasks(?:/'+id+'(?:/link)?)?)',
 project+'/artifacts/(?:preview|publish|search|attachments/(?:search|select)|'+id+'/(?:import|withdraw))',
 project+'/threads',thread+'(?:/attachments)?',api+'/messages',ai+'(?:/'+id+'/(?:confirm|cancel))?'
])
export function allowed(method,path) {
 return method==='GET'?get.test(path):method==='POST'&&post.test(path)
}
