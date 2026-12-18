// Independent from the organization authorization lock. The gateway holds a
// session claim across native I/O; cleanup tries the same key transactionally.
const generationKey = 'hashtextextended($1::text,6112027)'

export async function tryPairGuard(client, generation, session = false) {
  const fn = session ? 'pg_try_advisory_lock' : 'pg_try_advisory_xact_lock'
  const { rows: [{ claimed }] } = await client.query(`SELECT ${fn}(${generationKey}) AS claimed`, [generation])
  return claimed
}

export async function releasePairGuard(client, generation) {
  const { rows: [{ released }] } = await client.query(
    `SELECT pg_advisory_unlock(${generationKey}) AS released`, [generation])
  return released
}
