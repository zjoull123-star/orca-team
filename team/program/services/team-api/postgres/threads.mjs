import { isThreadId, publicThreadTitle, publicMessageBody, validMessageAttachments } from '../threads.mjs'
import { portalTransaction } from './portal.mjs'

const problem = (status, message) => ({ status, message })
const missing = () => problem(404, 'Project, discussion or attachment unavailable.')
const forbidden = () => problem(403, 'Your current role cannot post to this project.')
const busy = () => problem(503, 'The team database is busy. Try again shortly.')
const conflict = () => problem(409, 'This request ID has already been used with different content.')
const invalidCursor = () => problem(422, 'Invalid message cursor.')
const liveBatchSize = 64

export async function postgresThreads(pool, deliveryPool) {
  const { rows: [{ installed, decision_table, reply_links }] } = await pool.query(`
    SELECT (SELECT count(*)=3 AND bool_and(c.relrowsecurity AND c.relforcerowsecurity
              AND c.relowner<>(SELECT oid FROM pg_roles WHERE rolname=current_user)
              AND NOT has_table_privilege(current_user,c.oid,'DELETE,TRUNCATE')
              AND NOT has_any_column_privilege(current_user,c.oid,'INSERT,UPDATE'))
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='team' AND c.relname IN ('public_threads','public_messages','public_message_attachments'))
      AND has_function_privilege(current_user,to_regprocedure('team.discussion_create(uuid,uuid,text)'),'EXECUTE')
      AND has_function_privilege(current_user,to_regprocedure('team.discussion_post(uuid,uuid,uuid,text,uuid[])'),'EXECUTE')
      AS installed, to_regclass('team.public_ai_decisions') IS NOT NULL AS decision_table,
      EXISTS (SELECT 1 FROM pg_class c WHERE c.oid=to_regclass('team.public_ai_decisions')
        AND c.relrowsecurity AND c.relforcerowsecurity
        AND c.relowner<>(SELECT oid FROM pg_roles WHERE rolname=current_user)
        AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
          AND has_column_privilege(current_user,c.oid,a.attnum,'SELECT') <>
            (a.attname IN ('org','project','thread','source_sequence','published_sequence')))
        AND NOT has_table_privilege(current_user,c.oid,'DELETE,TRUNCATE')
        AND NOT has_any_column_privilege(current_user,c.oid,'INSERT,UPDATE')) AS reply_links
  `)
  if (!installed || decision_table !== reply_links) throw Error('PostgreSQL discussion schema or role is invalid')
  return new PostgresThreads(pool, deliveryPool, reply_links)
}

class PostgresThreads {
  constructor(pool, deliveryPool, replyLinks) {
    this.pool = pool
    this.deliveryPool = deliveryPool
    this.replyLinks = replyLinks
  }

  async authorized(pool, token, slug, operation) {
    return await portalTransaction(pool, token, true, async (client, account) =>
      slug !== undefined && slug !== account.slug ? missing() : operation(client, account)) ?? missing()
  }

  async #board(client, account, project) {
    const { rows: [row] } = await client.query(`
      SELECT p.id,p.title,m.role,m.portal_revision AS version FROM team.portal_projects p
      JOIN team.memberships m ON m.org=p.org AND m.space=p.id
      WHERE p.org=$1 AND p.id=$2 AND m.actor=$3 AND m.role<>'revoked'
    `, [account.org, project, account.actor])
    if (!row) return
    return { account, project: { id: row.id, title: row.title },
      member: { user: account.actor, role: row.role, version: row.version } }
  }

  async #target(client, account, id, project) {
    if (!isThreadId(id) || project !== undefined && !isThreadId(project)) return
    const { rows: [thread] } = await client.query(`
      SELECT t.project,t.title,t.head FROM team.public_threads t
      WHERE t.org=$1 AND t.id=$2 AND ($3::uuid IS NULL OR t.project=$3)
    `, [account.org, id, project])
    if (!thread) return
    const board = await this.#board(client, account, thread.project)
    if (board) return { board, thread }
  }

  async #readLocked(client, account, operation) {
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,6112026))', [account.org])
    return operation()
  }

  list(token, slug, project) {
    if (!isThreadId(project)) return missing()
    return this.authorized(this.pool, token, slug, (client, account) =>
      this.#readLocked(client, account, async () => {
        const board = await this.#board(client, account, project)
        if (!board) return missing()
        const { rows: threads } = await client.query(
          'SELECT id,title FROM team.public_threads WHERE org=$1 AND project=$2 ORDER BY created_at,id',
          [account.org, project])
        return { status: 200, board, threads }
      }))
  }

  create(token, slug, project, requestId, value) {
    if (!isThreadId(project)) return missing()
    return this.authorized(this.pool, token, slug, async client => {
      const { rows: [reply] } = await client.query('SELECT * FROM team.discussion_create($1,$2,$3)',
        [project, isThreadId(requestId) ? requestId : null, publicThreadTitle(value)])
      if (reply.status === 422) return problem(422, 'Enter a discussion title of up to 160 bytes.')
      return reply.status === 200 || reply.status === 201 ? reply :
        reply.status === 409 ? conflict() : reply.status === 403 ? forbidden() : missing()
    })
  }

  post(token, slug, id, { requestId, body, attachmentIds = [] }, project) {
    if (!isThreadId(id) || project !== undefined && !isThreadId(project)) return missing()
    return this.authorized(this.pool, token, slug, async client => {
      const { rows: [{ status, sequence }] } = await client.query('SELECT * FROM team.discussion_post($1,$2,$3,$4,$5)',
        [id, project, isThreadId(requestId) ? requestId : null, publicMessageBody(body),
          validMessageAttachments(attachmentIds) ? attachmentIds : null])
      if (status === 200 || status === 201) return { status, sequence: Number(sequence), state: 'posted' }
      if (status === 422) return problem(422, 'Enter a message of up to 2048 bytes and select up to eight published versions.')
      return status === 409 ? conflict() : status === 403 ? forbidden() : missing()
    })
  }

  attachmentAccess(token, slug, id, project) {
    return this.authorized(this.pool, token, slug, (client, account) =>
      this.#readLocked(client, account, async () => {
        const target = await this.#target(client, account, id, project)
        return !target ? missing() : target.board.member.role !== 'writer' ? forbidden() : { status: 200 }
      }))
  }

  async #choices(client, org, project, chosen) {
    const { rows } = await client.query(`
      SELECT id,name,version FROM team.artifact_versions WHERE org=$1 AND project=$2 AND revoked IS NULL
        ORDER BY (id=ANY($3::uuid[])) DESC,catalog_position DESC LIMIT 32
    `, [org, project, validMessageAttachments(chosen) ? chosen : []])
    return rows
  }

  async #snapshot(client, account, id, after, { project, membership, blocked, choices, batchSize = 32 } = {}) {
    const target = await this.#target(client, account, id, project)
    if (!target) return missing()
    const { board, thread } = target
    if (membership && (membership.user !== board.member.user || membership.version !== board.member.version))
      return missing()
    const head = Number(thread.head)
    if (!Number.isSafeInteger(after) || after < 0 || after > head) return invalidCursor()
    const rows = blocked || after === head ? [] : (await client.query(`
      WITH batch AS MATERIALIZED (
        SELECT m.sequence,m.author_name AS author,m.body
        FROM team.public_messages m WHERE m.org=$1 AND m.project=$2 AND m.thread=$3 AND m.sequence>$4
        ORDER BY m.sequence LIMIT $5
      )
      SELECT m.sequence,m.author,m.body,coalesce(refs.items,'[]'::jsonb) AS attachments
        ${this.replyLinks ? ',d.source_sequence AS reply_to' : ''}
      FROM batch m LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('id',v.id,'name',v.name,'version',v.version) ORDER BY a.position) AS items
        FROM team.public_message_attachments a JOIN team.artifact_versions v
          ON v.org=a.org AND v.project=a.project AND v.id=a.version_id
        WHERE a.org=$1 AND a.project=$2 AND a.thread=$3 AND a.sequence=m.sequence AND v.revoked IS NULL
      ) refs ON true
      ${this.replyLinks ? `LEFT JOIN team.public_ai_decisions d ON d.org=$1 AND d.project=$2 AND d.thread=$3
          AND d.published_sequence=m.sequence` : ''}
      ORDER BY m.sequence
    `, [account.org, thread.project, id, after, batchSize])).rows
    const messages = rows.map(({ reply_to, ...message }) => ({
      ...message, sequence: Number(message.sequence), state: 'posted',
      ...(reply_to == null ? {} : { replyTo: Number(reply_to) }),
    }))
    const cursor = messages.at(-1)?.sequence ?? after
    const versions = choices && board.member.role === 'writer' ?
      await this.#choices(client, account.org, thread.project, choices) : []
    return { status: 200, board, thread, messages, cursor, versions, hasMore: cursor < head }
  }

  read(token, slug, id, after, options) {
    return this.authorized(this.pool, token, slug, (client, account) =>
      this.#readLocked(client, account, () => this.#snapshot(client, account, id, after, options)))
  }

  async deliver(token, slug, id, cursor, options, send) {
    try {
      return await this.authorized(this.deliveryPool, token, slug, (client, account) =>
        this.#readLocked(client, account, async () => {
          const snapshot = await this.#snapshot(client, account, id, cursor, { ...options, batchSize: liveBatchSize })
          // Only synchronous writes are allowed here. Authorization mutations and
          // artifact withdrawal use the exclusive form of this same key.
          if (snapshot.status === 200) send(snapshot)
          return snapshot
        }))
    } catch (error) {
      // The dedicated pool bounds this lock wait. No snapshot or successful
      // verification is delivered when PostgreSQL reports lock unavailability.
      if (error?.code === '55P03') return busy()
      throw error
    }
  }
}
