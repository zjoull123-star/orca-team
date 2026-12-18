// Short admin and ordinary-member checks using the offline GBOS fixture.
export default async function check(x){
 const {browser,site,assert,result}=x
 const open=async(name,mobile)=>{
   const context=await browser.newContext({ignoreHTTPSErrors:true,locale:'zh-CN',
     viewport:mobile?{width:390,height:844}:{width:1250,height:945},isMobile:mobile,hasTouch:mobile,
     extraHTTPHeaders:{'x-forwarded-proto':'https','cf-connecting-ip':'192.0.2.'+(name==='bravo'?3:mobile?6:5),'x-test-member':name}})
   await context.route('**/*',r=>new URL(r.request().url()).origin===site?r.continue():r.abort())
   const p=await context.newPage()
   p.setDefaultTimeout(8500)
   p.on('pageerror',err=>console.log('admin page error',err.message.slice(0,120)))
   await p.goto(site)
   return p
 }
 for(const mobile of [false,true]){
   const p=x.admin=await open('alice',mobile)
   await p.locator('form[action="/admin/subscriptions"] button').click()
   const list=p.locator('#readings')
   const wait=async()=>p.locator('#readings[aria-busy="false"] meter').first().waitFor()
   await wait()
   const meter=list.locator('meter').first()
   assert.equal(await list.locator('meter').count(),7)
   assert.equal(await meter.getAttribute('value'),'24')
   assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
   assert.equal(await list.getByText(/Claude \/ GPT · /).count(),2)
   await p.locator('#remaining').click()
   assert.equal(await meter.getAttribute('value'),'76')
   const beforeRefresh=await meter.elementHandle()
   await p.locator('#refresh-stats').click()
   await p.waitForFunction(previous=>!previous.isConnected,beforeRefresh)
   await wait()
   assert.equal(await meter.getAttribute('value'),'76')
   assert.equal(await list.locator('meter').count(),7)
   if(!mobile)await p.locator('#used').click()
   await p.screenshot({path:'evidence/admin-'+(mobile?'phone':'desktop')+'.png',fullPage:true})
   await p.context().close()
 }
 const p=await open('bravo',true)
 assert.equal(await p.locator('form[action="/admin/subscriptions"]').count(),0)
 await p.locator('form[action="/team"] button').click()
 await p.goto(site+x.bridge.path)
 await p.locator('#work-tools select[name="engine"]:enabled').waitFor()
 const denied=await p.evaluate(async()=>{
   const read=await fetch('/admin/subscriptions/api',{method:'POST',headers:{'Content-Type':'application/json','X-Orca-Accounts':'company-admin'},
    body:JSON.stringify({method:'accounts.companyUsage',params:{engine:'codex'}})})
   return [read.status,(await fetch('/admin/subscriptions')).status]
 })
 assert.deepEqual(denied,[403,403])
 await p.context().close()
 result('subscription-statistics',{desktop:true,phoneWidth:390,windows:7,refresh:true,toggle:true,denied})
}
