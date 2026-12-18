import { lstat, readFile, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { openWorkbenchWorkerPool, requestTransaction } from './pool.mjs'
import { localPersonalRuntime } from '../../runtime-manager/personal-local.mjs'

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
    const transition=async next=>requestTransaction(pool,true,async client=>{
      const {rows}=await client.query('SELECT team.workbench_idle_transition($1,$2,$3,$4,$5,$6,$7,$8,$9) AS changed',
        [...values,next])
      require(rows.length === 1 && rows[0].changed === true)
    })
    phase='native-idle-proof'
    require((await adapter.manager('idle-status',row))?.idle === true)
    phase='fence-old-grants'
    await transition(null)
    phase='wake-exact-workbench'
    const fresh=await adapter.manager('idle-wake',row)
    require(fresh?.generation===row.generation && fresh.container===row.container &&
            uuid.test(fresh.runtime) && fresh.runtime!==row.runtime)
    phase='refresh-endpoint'
    await transition(fresh.runtime)
    phase='release-start-hold'
    require((await adapter.manager('idle-release',{...row,runtime:fresh.runtime}))?.released === true)
    console.log(JSON.stringify({woke:true,endpointRefreshed:true,oldGrantsFenced:true,sameContainer:true}))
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
