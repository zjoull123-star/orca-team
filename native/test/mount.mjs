import {randomUUID} from 'node:crypto'
import {readFileSync,existsSync} from 'node:fs'
export default async x=>{
 const {a,b,login,assert,query,root,result,adapter,delay}=x
 await a.waitForURL('**/desktop/web-index.html**',{timeout:30000})
 await a.getByText('main',{exact:true}).first().waitFor({timeout:20000})
 const [row]=await query("SELECT r.generation,e.runtime,e.container FROM team.runtimes r JOIN team.workbench_endpoints e USING(org,generation) WHERE r.state='ready'")
 const version=adapter.versionFor(row)
 assert(!existsSync(root+'/registry'))
 assert.equal(version,readFileSync('lab/program/orca/orcad/.version','utf8').trim())
 assert.throws(()=>adapter.versionFor({...row,container:'0'.repeat(64)}))
 assert.throws(()=>adapter.versionFor({...row,runtime:randomUUID()}))
 await login(b)
 await b.waitForURL('**/mobile/web-index.html**',{timeout:18000})
 await b.getByText('main',{exact:true}).first().waitFor({timeout:14000})
 // Rendering starts before binding settlement. Use the same PG commit barrier as flow.desktop.
 let grants
 for(let i=0;i<30;i++){
   grants=await query('SELECT count(DISTINCT generation)::int AS writers,count(DISTINCT device)::int AS devices FROM team.devices WHERE bound')
   if(grants[0].devices===2)break
   await delay(300)
 }
 assert.equal(grants[0].writers,1)
 assert.equal(grants[0].devices,2)
 const release=JSON.parse(readFileSync('lab/web03/dist/catalog.json','utf8'))[version]
 for(const p of [a,b])assert.equal(new URL(p.url()).pathname.split('/')[2],release)
 result('control volume',{version,release,devices:2,writers:1,wrongContainer:'denied',wrongRuntime:'denied',siblingRegistry:false})
}
