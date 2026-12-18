import { requestTransaction } from './pool.mjs'

// The committed intent, not a browser connection or an in-memory job, owns
// the start. A lost claim can repeat ensure for the same generation.
export function startWorkbenchProvisioner(pool, adapters) {
  const kinds = Object.keys(adapters)
  const active = new Map()
  let stopping = false
  async function next(kind) {
    return requestTransaction(pool, true, async (client) => {
      const { rows: [row] } = await client.query(`
        SELECT r.org,r.actor,r.space,r.generation,r.host,p.repo_commit
        FROM team.personal_starts p JOIN team.runtimes r USING(org,generation)
        WHERE r.state='starting' AND p.retry_at<=clock_timestamp()
          AND (p.repo_commit IS NOT NULL)=$1
        ORDER BY p.retry_at,p.generation LIMIT 1 FOR UPDATE OF p SKIP LOCKED
      `, [kind === 'project'])
      if (!row) return
      // The job row fences another worker and generation cleanup during
      // ensure. Reservation and publish take the organization lock in SQL;
      // an in-flight start must leave authorization and revocation available.
      const { rows: [current] } = await client.query(
        "SELECT state FROM team.runtimes WHERE org=$1 AND generation=$2", [row.org, row.generation])
      if (current?.state !== 'starting') return
      try {
        const binding = await adapters[kind].ensure(row)
        if (binding?.generation !== row.generation || typeof binding.runtime !== 'string' ||
            !binding.runtime || !/^[a-f0-9]{64}$/.test(binding.container ?? ''))
          throw Error('Runtime identity could not be verified')
        const identity = [row.org, row.generation, binding.runtime, binding.container]
        if (kind === 'project') {
          const checkout = binding.checkout
          if (checkout?.commit !== row.repo_commit || checkout?.path !== '/work/repo' ||
              !checkout.projectId || !checkout.repoId) throw Error('Project checkout could not be verified')
          await client.query('SELECT team.project_publish($1,$2,$3,$4,$5,$6,$7,$8)',
            [...identity, row.repo_commit, checkout.projectId, checkout.repoId, checkout.path])
        } else {
          await client.query('SELECT team.personal_publish($1,$2,$3,$4)', identity)
        }
        await client.query(`UPDATE team.personal_starts p SET blocked=NULL
          WHERE p.org=$1 AND p.generation=$2 AND p.blocked IS NOT NULL AND EXISTS (
            SELECT FROM team.runtimes r WHERE r.org=p.org AND r.generation=p.generation AND r.state='ready')`,
        [row.org, row.generation])
      } catch (error) {
        // If a database statement aborted the transaction, this update also
        // fails and the original intent stays due. Docker ensure is idempotent.
        await client.query(`UPDATE team.personal_starts SET attempts=least(attempts,30)+1,blocked=$3,
          retry_at=clock_timestamp()+make_interval(secs => least(60, power(2, least(attempts,6))::int))
          WHERE org=$1 AND generation=$2`, [row.org, row.generation, error.blocked ?? null])
      }
    })
  }

  const timer = setInterval(() => {
    if (stopping) return
    for (const kind of kinds) {
      if (!active.has(kind))
        active.set(kind, next(kind).catch(() => {}).finally(() => active.delete(kind)))
    }
  }, 200).unref()
  return async () => {
    stopping = true
    clearInterval(timer)
    await Promise.all(active.values())
    await pool.end()
  }
}
