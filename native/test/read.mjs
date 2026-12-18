export async function prepare(p){
 if(!await p.evaluate(()=>!!window.probe)){
   await p.route('**/probe.js',r=>r.fulfill({path:'lab/probe.js',contentType:'text/javascript'}))
   await p.addScriptTag({url:'/probe.js'})
 }
 return (method,params)=>p.evaluate(([m,v])=>window.probe(m,v),[method,params])
}
