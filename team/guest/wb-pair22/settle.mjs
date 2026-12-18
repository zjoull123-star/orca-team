import { lstat, readFile, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { openWorkbenchWorkerPool, requestTransaction } from '/srv/orca-team/release/candidate/program/services/team-api/postgres/pool.mjs'
import { localPersonalRuntime } from '/srv/orca-team/release/candidate/program/services/runtime-manager/personal-local.mjs'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const signature='team.workbench_idle_transition(uuid,uuid,text,uuid,uuid,text,text,uuid,uuid)'
const require = (condition) => {
  if (!condition) throw Error('idle workbench identity or managed transition refused')
}
let phase='invocation'

async function requirePath(file, kind) {
  const info=await lstat(file)
  const matches={directory:()=>info.isDirectory(),socket:()=>info.isSocket(),file:()=>info.isFile()}
  require(await realpath(file) === file && info.uid === process.getuid() && !(info.mode & 0o077) && matches[kind]())
}
async function main() {
  const [installed, portal, generation] = process.argv.slice(2)
  require(process.getuid() !== 0 && process.argv.length === 5 && uuid.test(generation))
  phase='owned-local-paths'
  const control=dirname(dirname(portal))
  const socketDirectory=join(control,'socket')
  const nativeRoot=join(installed,'volumes/workspace/state/native')
  const controller=join(nativeRoot,'control/controller.sock')
  const receipt=join(installed,'restore.json')
  require(portal===join(control,'https/portal.sock'))
  await Promise.all([[installed,'directory'],[control,'directory'],[socketDirectory,'directory'],[portal,'socket'],
    [dirname(controller),'directory'],[controller,'socket'],[receipt,'file']].map(([file,type])=>requirePath(file,type)))
  const {database}=JSON.parse(await readFile(receipt,'utf8'))
  const adapter=localPersonalRuntime({controlSocket:controller,links:join(nativeRoot,'links')})
  phase='worker-principal'
  const pool=await openWorkbenchWorkerPool({socketDirectory,database,dbPort:55427},undefined,{provisionKinds:1})
  try {
    const row=await requestTransaction(pool,false,async client=>{
      phase='worker-execute-grant'
      const {rows:[{dedicated}]}=await client.query(`SELECT
        has_function_privilege(current_user,to_regprocedure($1),'EXECUTE')
        AND NOT has_function_privilege('team_portal',to_regprocedure($1),'EXECUTE')
        AND NOT EXISTS (SELECT 1 FROM pg_proc p,LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
                        WHERE p.oid=to_regprocedure($1) AND a.grantee=0 AND a.privilege_type='EXECUTE') AS dedicated`,[signature])
      require(dedicated === true)
      phase='published-runtime'
      // The worker can read the published endpoint's container. The first
      // transition rechecks the matching runtime container under team_identity
      // before fencing grants or starting the stopped workbench.
      const {rows}=await client.query(`SELECT r.org,r.generation,r.host,r.actor,r.space,e.runtime,e.container,p.repo_commit
        FROM team.runtimes r JOIN team.workbench_endpoints e USING(org,generation)
        JOIN team.personal_starts p USING(org,generation)
        WHERE r.generation=$1 AND r.state='ready'`,[generation])
      require(rows.length === 1 && uuid.test(rows[0].runtime) && /^[0-9a-f]{64}$/.test(rows[0].container))
      return rows[0]
    })
    const values=[row.org,row.generation,row.host,row.actor,row.space,row.repo_commit,row.container,row.runtime]
    require(row.repo_commit===null)
    const dir=join(nativeRoot,'registry',generation)
    await requirePath(dir,'directory')
    const file=join(dir,'ready')
    await requirePath(file,'file')
    const ready=JSON.parse(await readFile(file,'utf8'))
    require(ready.generation===generation&&ready.container===row.container&&ready.runtime===row.runtime)
    const bind=JSON.parse(await readFile(join(dir,'binding'),'utf8'))
    require(['org','generation','host','space','actor'].every(k=>bind[k]===row[k])&&!bind.repo_commit)
    phase='native-observation'
    const now=await adapter.observe(row)
    require(now.generation===generation&&now.container===row.container&&uuid.test(now.runtime))
    const {execFileSync}=await import('node:child_process')
    const inspect=()=>{
      const reply=JSON.parse(execFileSync('/usr/bin/docker',['--host','unix:///var/run/docker.sock','exec','-w','/work',row.container,'orca-ide','pair','devices','--environment','local','--json'],{timeout:6000,stdio:['ignore','pipe','ignore']}))
      require(reply.ok&&reply._meta.runtimeId===now.runtime)
      const all=reply.result.devices
      require(all.every(d=>d.lastSeenAt&&uuid.test(d.deviceId)))
      require(JSON.stringify(all.map(d=>d.deviceId).sort())===JSON.stringify(now.devices))
    }
    inspect()
    if(now.runtime!==row.runtime){
      await requestTransaction(pool,true,async client=>{
        phase='pair-lock'
        const {rows:[{claimed}]}=await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1::text,6112027)) AS claimed',[generation])
        require(claimed===true)
        phase='device-proof'
        const devices=await client.query('SELECT device,bound FROM team.devices WHERE org=$1 AND generation=$2',[row.org,generation])
        require(devices.rows.every(d=>d.bound&&now.devices.includes(d.device)))
        phase='expired-unassigned'
        const removed=await client.query("DELETE FROM team.workbench_offers WHERE org=$1 AND generation=$2 AND device IS NULL AND expires<clock_timestamp()-interval '60 seconds'",[row.org,generation])
        require(removed.rowCount<=1)
        phase='publish'
        const {rows}=await client.query('SELECT team.workbench_idle_transition($1,$2,$3,$4,$5,$6,$7,$8,$9) AS changed',[...values,now.runtime])
        require(rows.length===1&&rows[0].changed===true)
        inspect()
      })
      phase='receipt'
      const {rename,open}=await import('node:fs/promises')
      const tmp=file+'.refresh-'+crypto.randomUUID()
      const fd=await open(tmp,'wx',0o600)
      try{await fd.writeFile(JSON.stringify({...ready,runtime:now.runtime}));await fd.sync()}finally{await fd.close()}
      await rename(tmp,file)
      const parent=await open(dir,'r')
      try{await parent.sync()}finally{await parent.close()}
    }
    phase='readback'
    inspect()
    console.log(JSON.stringify({ok:true,changed:now.runtime!==row.runtime}))
  } finally {
    await pool.end()
  }
}
main().catch(error=>{
  const categories={ '42501':'postgres-permission-denied','42883':'postgres-function-missing',
    '57014':'postgres-timeout','55P03':'postgres-lock-unavailable',
    ENOENT:'missing-private-path', EACCES:'private-path-permission-denied', ECONNREFUSED:'private-socket-refused' }
  console.log(JSON.stringify({woke:false,phase,status:'refused-or-unconfirmed',
    category:Object.hasOwn(categories,error?.code) ? categories[error.code] : 'refused-or-unconfirmed'}))
  process.exitCode=1
})
