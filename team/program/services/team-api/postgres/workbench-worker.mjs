import { requestTransaction } from './pool.mjs'
import { tryPairGuard } from './workbench-pair-guard.mjs'

class BindingSettlementMismatch extends Error {}

export async function reconcileWorkbenchOffer(pool, manager, report = result => {
  console.warn(JSON.stringify({event:'workbench_binding_settlement', ...result}))
}) {
  let writes
  const outcome = {}
  try {
    await requestTransaction(pool, true, async client => {
      const { rows: [row] } = await client.query(`
        SELECT o.*,o.expires<=clock_timestamp() AS overdue,r.host,e.runtime,e.container,
          (CASE WHEN p.generation IS NOT NULL THEN CASE WHEN p.repo_commit IS NULL THEN 'personal' ELSE 'project' END END) AS provisioned
        FROM team.workbench_offers o JOIN team.workbench_endpoints e USING(org,generation)
        JOIN team.runtimes r USING(org,generation)
        LEFT JOIN team.personal_starts p USING(org,generation)
        WHERE o.retry_at<=clock_timestamp() AND r.state='ready'
        ORDER BY o.retry_at,o.generation LIMIT 1 FOR UPDATE OF o SKIP LOCKED
      `)
      if (!row) return
      const key = [row.org, row.generation, row.lease]
      if (!await tryPairGuard(client, row.generation)) {
        await client.query(`UPDATE team.workbench_offers SET retry_at=clock_timestamp()+interval '500 milliseconds'
          WHERE org=$1 AND generation=$2 AND lease=$3`, key)
        return
      }
      let bound = false
      try {
        if (row.device) bound = await manager('bound', row, { device: row.device }) === true
        if (!bound && row.overdue) {
          const result = await manager('purge-offer', row, { device: row.device })
          if (result?.generation !== row.generation || result?.pending !== 0)
            throw Error('Pending device cleanup not verified')
          // The native handshake may have bound the device just before purge.
          bound = result.bound === true && !!row.device
        }
      } catch {
        await client.query(`UPDATE team.workbench_offers SET retry_at=clock_timestamp()+interval '2 seconds'
          WHERE org=$1 AND generation=$2 AND lease=$3`, key)
        return
      }
      if (!bound && !row.overdue) {
        await client.query(`UPDATE team.workbench_offers SET retry_at=least(expires,clock_timestamp()+interval '2 seconds')
          WHERE org=$1 AND generation=$2 AND lease=$3`, key)
        return
      }
      if (!bound) {
        await client.query('DELETE FROM team.workbench_offers WHERE org=$1 AND generation=$2 AND lease=$3', key)
        await client.query('DELETE FROM team.devices WHERE org=$1 AND generation=$2 AND device=$3',
          [row.org, row.generation, row.device])
        await client.query('DELETE FROM team.grants WHERE org=$1 AND generation=$2 AND digest=$3', key)
        return
      }

      writes = {offerRows:null, deviceRows:null}
      const keys = [...key, row.device]
      const removed = await client.query(`
        DELETE FROM team.workbench_offers WHERE org=$1 AND generation=$2 AND lease=$3 AND device=$4
        RETURNING device
      `, keys)
      writes.offerRows = removed.rowCount
      if (removed.rowCount !== 1 || removed.rows[0]?.device !== row.device)
        throw new BindingSettlementMismatch('offer-write-mismatch')

      const marked = await client.query(`
        UPDATE team.devices SET bound=true,expires=NULL WHERE org=$1 AND generation=$2 AND device=$3
        RETURNING device,bound,expires IS NULL AS expiry_cleared
      `, [row.org, row.generation, row.device])
      writes.deviceRows = marked.rowCount
      const [checked] = marked.rows
      if (marked.rowCount !== 1 || checked?.device !== row.device ||
          checked.bound !== true || checked.expiry_cleared !== true)
        throw new BindingSettlementMismatch('device-write-mismatch')
    }, outcome)
  } catch (error) {
    if (writes) report({category:error instanceof BindingSettlementMismatch ? error.message : 'transaction-unconfirmed',
      ...writes, commitConfirmed:false, rollbackConfirmed:outcome.rollbackConfirmed===true})
    throw error
  }
  if (writes) report({category:'binding-settled', ...writes, commitConfirmed:true, rollbackConfirmed:false})
}

// The manager is trusted. It verifies the immutable generation, runtime ID,
// and container handle, serializes native actions for that generation across
// processes, bounds their duration, and verifies devices before stopping it.
export function startWorkbenchWorker(pool, manager) {
  let active
  let stopping = false

  const consume = (locked) => requestTransaction(pool, true, async (client) => {
    const { rows: [row] } = await client.query(`
      SELECT j.org,j.generation,j.attempts,r.host,r.actor,r.space,e.runtime,e.container,p.repo_commit,
        (CASE WHEN p.generation IS NOT NULL THEN CASE WHEN p.repo_commit IS NULL THEN 'personal' ELSE 'project' END END) AS provisioned
      FROM team.cleanup_jobs j JOIN team.runtimes r USING(org,generation)
      LEFT JOIN team.workbench_endpoints e USING(org,generation)
      LEFT JOIN team.personal_starts p USING(org,generation)
      WHERE j.completed_at IS NULL AND j.retry_at<=clock_timestamp() AND r.state='retired'
        AND (e.generation IS NOT NULL OR p.generation IS NOT NULL)
        AND NOT (j.generation=ANY($1::uuid[]))
      ORDER BY j.retry_at,j.org,j.generation LIMIT 1 FOR UPDATE OF j SKIP LOCKED
    `, [locked])
    if (!row) return false
    if (!await tryPairGuard(client, row.generation)) return row.generation
    const key = [row.org, row.generation]
    if (row.provisioned) {
      const claim = await client.query(`SELECT 1 FROM team.personal_starts WHERE org=$1 AND generation=$2
        FOR UPDATE SKIP LOCKED`, key)
      if (!claim.rowCount) return row.generation
    }
    try {
      const result = await manager('revoke', row)
      if (result?.generation !== row.generation || result?.devices !== 0 || result?.stopped !== true)
        throw Error('Generation cleanup not verified')
    } catch {
      await client.query(`UPDATE team.cleanup_jobs SET attempts=least(attempts,30)+1,
        retry_at=clock_timestamp()+make_interval(secs => least(60, power(2, least(attempts,6))::int))
        WHERE org=$1 AND generation=$2`, key)
      return true
    }
    await client.query('DELETE FROM team.workbench_offers WHERE org=$1 AND generation=$2', key)
    await client.query('DELETE FROM team.devices WHERE org=$1 AND generation=$2', key)
    await client.query('DELETE FROM team.grants WHERE org=$1 AND generation=$2', key)
    await client.query('UPDATE team.cleanup_jobs SET completed_at=clock_timestamp() WHERE org=$1 AND generation=$2', key)
    return true
  })

  function tick() {
    if (stopping || active) return
    active = (async () => {
      const locked = []
      for (let count = 0; count < 8 && !stopping; count++) {
        const result = await consume(locked)
        if (!result) break
        if (typeof result === 'string') locked.push(result)
      }
      if (!stopping) await reconcileWorkbenchOffer(pool, manager)
    })().catch(() => {
      // An interrupted/unconfirmed acknowledgement rolls back. The next pass
      // claims the same row and repeats the generation-scoped operation.
    }).finally(() => { active = null })
  }

  const timer = setInterval(tick, 200).unref()
  tick()
  return async () => {
    stopping = true
    clearInterval(timer)
    await active
    await pool.end()
  }
}
