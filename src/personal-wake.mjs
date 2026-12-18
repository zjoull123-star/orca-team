// The personal portal owns one immutable binding. Never take a wake target
// from a browser. The controller alone verifies idle exit and starts Orcad.
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const signature = 'team.workbench_idle_transition(uuid,uuid,text,uuid,uuid,text,text,uuid,uuid)'
const check = ok => { if (!ok) throw Error('Personal workbench readiness unconfirmed') }

export function createPersonalWake({adapter, postgres, connection, binding, version, report = () => {}}) {
  const {openWorkbenchWorkerPool, requestTransaction} = postgres
  const {org, actor, space, generation, host} = binding
  check([org, actor, space, generation].every(id => uuid.test(id)) && !binding.repo_commit &&
        !binding.private_generation && host === 'w-' + generation + '.team.test:8443')
  let pending

  async function ensureReady() {
    let pool
    let phase = 'lookup'
    const start = Date.now()
    try {
      pool = await openWorkbenchWorkerPool(connection, undefined, {provisionKinds: 1})
      const read = (sql, args) => requestTransaction(pool, false, async client => (await client.query(sql, args)).rows)
      const lookup = async () => {
        const rows = await read(`SELECT r.org,r.generation,r.host,r.actor,r.space,e.runtime,e.container,p.repo_commit
          FROM team.runtimes r JOIN team.workbench_endpoints e USING(org,generation)
          JOIN team.personal_starts p USING(org,generation)
          WHERE r.generation=$1 AND r.state='ready'`, [generation])
        const row = rows[0]
        check(rows.length === 1 && row.org === org && row.actor === actor && row.space === space &&
              row.generation === generation && row.host === host && row.repo_commit === null &&
              /^[0-9a-f]{64}$/.test(row.container) && uuid.test(row.runtime) && adapter.versionFor(row) === version)
        return row
      }
      const row = await lookup()
      const sameInstance = result => result?.generation === generation && result.container === row.container
      phase = 'observe'
      let live
      try {
        live = await adapter.observe(row)
      } catch {
        // A failed observation is never sufficient to start a process. Require
        // the original container's clean exit, idle receipt and mounted volumes.
        phase = 'idle-proof'
        check((await adapter.manager('idle-status', row))?.idle === true)
        phase = 'worker-grant'
        const [grant] = await read(`SELECT
          has_function_privilege(current_user,to_regprocedure($1),'EXECUTE')
          AND NOT has_function_privilege('team_portal',to_regprocedure($1),'EXECUTE')
          AND NOT EXISTS (SELECT 1 FROM pg_proc p,LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
                          WHERE p.oid=to_regprocedure($1) AND a.grantee=0 AND a.privilege_type='EXECUTE') AS dedicated`, [signature])
        check(grant?.dedicated === true)

        // Same two managed transitions as workbench-wake.mjs. Neither the
        // worker nor the portal directly mutates an endpoint or a grant.
        const transition = runtime => requestTransaction(pool, true, async client => {
          const {rows} = await client.query('SELECT team.workbench_idle_transition($1,$2,$3,$4,$5,$6,$7,$8,$9) AS changed',
            [org, generation, host, actor, space, null, row.container, row.runtime, runtime])
          check(rows.length === 1 && rows[0].changed === true)
        })
        phase = 'fence'
        await transition(null)
        phase = 'wake'
        const fresh = await adapter.manager('idle-wake', row)
        check(sameInstance(fresh) && uuid.test(fresh.runtime) && fresh.runtime !== row.runtime &&
              adapter.versionFor(fresh) === version)
        phase = 'publish'
        await transition(fresh.runtime)
        const published = await lookup()
        check(sameInstance(published) && published.runtime === fresh.runtime)
        // Leave the controller's start hold intact on ambiguous publication.
        phase = 'release'
        check((await adapter.manager('idle-release', published))?.released === true)
        phase = 'confirm'
        live = await adapter.observe(published)
        check(sameInstance(live) && live.runtime === published.runtime)
        report('awake', Date.now() - start)
        return
      }
      check(sameInstance(live) && live.runtime === row.runtime)
    } catch (error) {
      report(phase, Date.now() - start)
      throw error
    } finally {
      if (pool) await pool.end()
    }
  }

  return {
    ready() {
      // Only readiness is shared. Each browser must obtain its own new ticket.
      pending ??= ensureReady().finally(() => { pending = undefined })
      return pending
    },
    drain() { return pending?.catch(() => {}) }
  }
}

// Runs after the site's Access and session filters, before forwarding /open.
// A logout, expiry or disconnect while starting must never issue a ticket.
export async function personalOpen({req, res, portal, ctx, owner, current, wake, denied, retry, forward}) {
  const h = req.headers
  const valid = () => ctx.member?.actor === owner && ctx.state?.role === 'portal' &&
    ctx.state.actor === owner && ctx.state.peer === ctx.peer && ctx.state.until > Date.now() &&
    ctx.until > Date.now() && current()
  if (req.method !== 'POST' || req.url !== '/open' || h.host !== portal ||
      req.headersDistinct.origin?.length !== 1 || h.origin !== 'https://' + portal ||
      req.headersDistinct['content-type']?.length !== 1 || h['content-type'] !== 'application/x-www-form-urlencoded' ||
      (h['content-length'] ?? '0') !== '0' || h['transfer-encoding'] || h['content-encoding'] || !valid()) return denied()
  const closed = () => req.aborted || res.destroyed || res.writableEnded
  if (closed()) return
  try {
    await wake.ready()
  } catch {
    if (!closed()) return valid() ? retry() : denied()
    return
  }
  if (!closed()) return valid() ? forward() : denied()
}
