import { lstat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import pg from 'pg'

const identifier = /^[a-z][a-z0-9_]{0,62}$/

async function openLocalPool(principal, { socketDirectory, database, dbPort, password, maxConnections = 4 }, purpose, lockTimeout = 3500) {
  if (typeof socketDirectory !== 'string' || !isAbsolute(socketDirectory) || !identifier.test(database ?? '') ||
      ['postgres', 'template0', 'template1'].includes(database) || !Number.isInteger(dbPort) || dbPort < 1 || dbPort > 65535 ||
      !Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 16 ||
      (password !== undefined && (typeof password !== 'string' || !password)))
    throw Error('Explicit PostgreSQL socket, port and dedicated database required')
  const directory = await lstat(socketDirectory)
  if (!directory.isDirectory() || directory.mode & 0o077) throw Error('PostgreSQL socket directory must be private')

  const pool = new pg.Pool({
    host: socketDirectory, port: dbPort, database, user: principal, max: maxConnections,
    password: password ?? (() => { throw Error('Unexpected password request on the PostgreSQL socket') }),
    ssl: false, sslnegotiation: 'postgres', replication: 'false', client_encoding: 'UTF8',
    options: '-c search_path=pg_catalog', application_name: purpose ?? (
      principal === 'team_portal' ? 'orca-team-portal' : principal.replaceAll('_', '-').replace(/^team-/, 'orca-team-')),
    connectionTimeoutMillis: 2000, statement_timeout: 5000, lock_timeout: lockTimeout,
    idle_in_transaction_session_timeout: principal === 'team_portal' ? 10000 : 30000,
  })
  pool.on('error', () => {}) // pg removes failed idle clients. New requests can acquire fresh connections.
  return pool
}

export async function openPortalPool(options = {}, { pairing = false, discussions = false } = {}) {
  const purpose = pairing ? 'orca-team-workbench-pairing' : discussions ? 'orca-team-discussion-delivery' : undefined
  // SSE uses a dedicated pool. It may wait briefly for an ordinary writer to
  // commit, but a long lock must not occupy the delivery lanes or refresh auth.
  const pool = await openLocalPool('team_portal', options, purpose, discussions ? 25 : undefined)
  try {
    await requestTransaction(pool, false, async (client) => {
      const { rows: [check] } = await client.query(`
        SELECT current_user = 'team_portal' AND session_user = current_user AND inet_server_addr() IS NULL
          AND current_database() = $1 AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb
          AND NOT pg_has_role('team_identity','MEMBER') AND NOT pg_has_role('team_control','MEMBER')
          AND NOT pg_has_role('team_web','MEMBER')
          AND (SELECT count(*) = 14 AND bool_and(c.relrowsecurity AND c.relforcerowsecurity AND c.relowner <> r.oid)
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='team'
              AND c.relname IN ('org_users','sessions','memberships','runtimes','cleanup_jobs','portal_orgs',
                                'portal_projects','portal_accounts','portal_changes','portal_audit','project_tasks',
                                'spaces','grants','devices'))
          AND EXISTS (SELECT 1 FROM pg_roles identity_role WHERE rolname='team_identity'
            AND NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb)
          AND to_regprocedure('team.portal_lookup_session(text)') IS NOT NULL AS ok
        FROM pg_roles r WHERE rolname=current_user
      `, [options.database])
      if (!check?.ok) throw Error('PostgreSQL portal principal or schema is invalid')
    })
    return pool
  } catch (error) {
    await pool.end()
    throw error
  }
}

export async function openWorkbenchWorkerPool(options, password, { provisionKinds = 0 } = {}) {
  const pool = await openLocalPool('team_workbench_worker', { ...options, password, maxConnections: provisionKinds || 1 })
  try {
    await requestTransaction(pool, false, async (client) => {
      const { rows: [check] } = await client.query(`
        SELECT current_user='team_workbench_worker' AND session_user=current_user AND inet_server_addr() IS NULL
          AND current_database()=$1 AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb
          AND NOT pg_has_role('team_identity','MEMBER') AND NOT pg_has_role('team_control','MEMBER')
          AND NOT pg_has_role('team_portal','MEMBER') AND NOT pg_has_role('team_web','MEMBER')
          AND NOT has_any_column_privilege(current_user,'team.sessions','SELECT')
          AND NOT has_any_column_privilege(current_user,'team.portal_accounts','SELECT')
          AND NOT has_any_column_privilege(current_user,'team.org_users','SELECT')
          AND NOT has_any_column_privilege(current_user,'team.runtimes','UPDATE')
          AND (SELECT count(*)=2 AND bool_and(c.relrowsecurity AND c.relforcerowsecurity AND c.relowner<>r.oid)
               FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
               WHERE n.nspname='team' AND c.relname IN ('workbench_endpoints','workbench_offers'))
          AND (NOT $2 OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
               WHERE n.nspname='team' AND c.relname='personal_starts' AND c.relrowsecurity AND c.relforcerowsecurity
                 AND c.relowner<>r.oid)) AS ok
        FROM pg_roles r WHERE rolname=current_user
      `, [options.database, provisionKinds > 0])
      if (!check?.ok) throw Error('PostgreSQL workbench worker principal or schema is invalid')
    })
    return pool
  } catch (error) {
    await pool.end()
    throw error
  }
}

export async function openArtifactWorkerPool(options, password) {
  const pool = await openLocalPool('team_artifact_worker', { ...options, password, maxConnections: 1 })
  try {
    const { rows: [{ ok }] } = await pool.query(`
      SELECT session_user='team_artifact_worker' AND current_user=session_user AND inet_server_addr() IS NULL
        AND current_database()=$1 AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb
        AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member=r.oid)
        AND (SELECT count(*)=2 AND bool_and(NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls)
          FROM pg_roles WHERE rolname IN ('team_artifact_queue','team_artifact_processor'))
        AND NOT EXISTS (SELECT 1 FROM pg_tables t WHERE t.schemaname='team' AND (
          has_any_column_privilege(current_user,format('%I.%I',t.schemaname,t.tablename),'SELECT,INSERT,UPDATE,REFERENCES')
          OR has_table_privilege(current_user,format('%I.%I',t.schemaname,t.tablename),'DELETE,TRUNCATE,TRIGGER')))
        AND has_function_privilege(current_user,to_regprocedure('team.artifact_sweep_expired()'),'EXECUTE')
        AND has_function_privilege(current_user,to_regprocedure('team.artifact_take_imports(integer)'),'EXECUTE')
        AND has_function_privilege(current_user,to_regprocedure('team.artifact_work_read(uuid,uuid)'),'EXECUTE')
        AND has_function_privilege(current_user,to_regprocedure('team.artifact_work_finish(uuid,uuid,text,text)'),'EXECUTE')
        AND has_function_privilege(current_user,to_regprocedure('team.artifact_work_retry(uuid,uuid,boolean)'),'EXECUTE')
        AND NOT has_function_privilege(current_user,to_regprocedure('team.artifact_finish(uuid,text,text)'),'EXECUTE') AS ok
      FROM pg_roles r WHERE rolname=current_user
    `, [options.database])
    if (!ok) throw Error('PostgreSQL artifact worker principal or schema is invalid')
    return pool
  } catch (error) {
    await pool.end()
    throw error
  }
}

export async function openPublicAIWorkerPool(options, password) {
  const pool = await openLocalPool('team_public_ai_worker', { ...options, password, maxConnections: 1 })
  try {
    const { rows: [{ ok }] } = await pool.query(`
      SELECT session_user='team_public_ai_worker' AND current_user=session_user AND inet_server_addr() IS NULL
        AND current_database()=$1 AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb
        AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member=r.oid)
        AND NOT EXISTS (SELECT 1 FROM pg_tables t WHERE t.schemaname='team' AND (
          has_any_column_privilege(current_user,format('%I.%I',t.schemaname,t.tablename),'SELECT,INSERT,UPDATE,REFERENCES')
          OR has_table_privilege(current_user,format('%I.%I',t.schemaname,t.tablename),'DELETE,TRUNCATE,TRIGGER')))
        AND has_function_privilege(current_user,to_regprocedure('team.ai_worker_recover()'),'EXECUTE')
        AND has_function_privilege(current_user,to_regprocedure('team.ai_worker_next(uuid)'),'EXECUTE')
        AND has_function_privilege(current_user,to_regprocedure('team.ai_worker_gate(uuid,uuid,uuid,text,uuid)'),'EXECUTE')
        AND has_function_privilege(current_user,to_regprocedure('team.ai_worker_finish(uuid,uuid,uuid,boolean,boolean,text,text)'),'EXECUTE')
        AND has_function_privilege(current_user,to_regprocedure('team.ai_worker_review()'),'EXECUTE')
      AS ok FROM pg_roles r WHERE rolname=current_user
    `, [options.database])
    if (!ok) throw Error('Invalid PostgreSQL public AI worker principal or schema')
    return pool
  } catch (error) {
    await pool.end()
    throw error
  }
}

export async function requestTransaction(pool, write, operation, outcome) {
  const client = await pool.connect()
  let reusable = false
  let disconnected = false
  const markDisconnected = () => { disconnected = true }
  client.on('error', markDisconnected)
  try {
    await client.query(write ? 'BEGIN' : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    try {
      const result = await operation(client)
      const commit = await client.query('COMMIT')
      if (commit.command !== 'COMMIT') throw Error('PostgreSQL did not commit the request')
      reusable = true
      return result
    } catch (error) {
      if (!disconnected) {
        try {
          reusable = (await client.query('ROLLBACK')).command === 'ROLLBACK'
          if (outcome) outcome.rollbackConfirmed = reusable
        } catch {
          // Preserve the operation error and discard the broken connection.
        }
      }
      throw error
    }
  } finally {
    client.removeListener('error', markDisconnected)
    client.release(disconnected || !reusable)
  }
}

export function setPortalContext(client, { org, actor }, token = '') {
  return client.query(`
    SELECT set_config('orca_team.org',$1,true), set_config('orca_team.actor',$2,true),
           set_config('orca_team.session',$3,true)
  `, [org, actor, token])
}
