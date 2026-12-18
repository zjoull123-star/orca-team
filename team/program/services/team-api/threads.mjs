import { randomUUID } from 'node:crypto'

export const threadIdPattern = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}'
const uuid = new RegExp('^' + threadIdPattern + '$')
export const isThreadId = (value) => typeof value === 'string' && uuid.test(value)
const problem = (status, message) => ({ status, message })
const missing = () => problem(404, 'Project, discussion or attachment unavailable.')
const forbidden = () => problem(403, 'Your current role cannot post to this project.')
const conflict = () => problem(409, 'This request ID has already been used with different content.')
const text = (value, limit, controls) => typeof value === 'string' && value.trim() &&
  Buffer.byteLength(value) <= limit && !controls.test(value) ? value.trim() : null

export const publicThreadTitle = (value) => text(value, 160, /[\x00-\x1f\x7f]/)
export const publicMessageBody = (value) => text(value, 2048, /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/)
export const validMessageAttachments = (ids) => Array.isArray(ids) && ids.length <= 8 &&
  ids.every(isThreadId) && new Set(ids).size === ids.length

// Call inside the transaction that authorized this publication.
export function appendPublicMessage(db, { org, project, thread, author, requestId, body, attachmentIds, replyTo }) {
  const { head: sequence } = db.prepare('UPDATE public_threads SET head=head+1 WHERE org=? AND id=? RETURNING head')
    .get(org, thread)
  db.prepare('INSERT INTO public_messages (org,project,thread,sequence,author,request_id,body,attachment_ids) VALUES (?,?,?,?,?,?,?,?)')
    .run(org, project, thread, sequence, author, requestId, body, attachmentIds)
  if (replyTo !== undefined) db.prepare('INSERT INTO public_message_replies VALUES (?,?,?,?)')
    .run(org, thread, sequence, replyTo)
  return sequence
}

export class Threads {
  constructor(projects) {
    this.projects = projects
    this.accounts = projects.accounts
    this.db = projects.db
    this.accounts.transaction(() => this.db.exec(`
      CREATE TABLE IF NOT EXISTS public_threads (
        org TEXT NOT NULL, project TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL,
        author TEXT NOT NULL REFERENCES users(id), request_id TEXT NOT NULL,
        head INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(org, id), UNIQUE(org, project, id), UNIQUE(org, project, author, request_id),
        FOREIGN KEY(org, project) REFERENCES projects(org, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS public_messages (
        org TEXT NOT NULL, project TEXT NOT NULL, thread TEXT NOT NULL, sequence INTEGER NOT NULL,
        author TEXT NOT NULL REFERENCES users(id), request_id TEXT NOT NULL,
        body TEXT NOT NULL, attachment_ids TEXT NOT NULL,
        PRIMARY KEY(org, thread, sequence), UNIQUE(org, thread, request_id),
        FOREIGN KEY(org, project, thread) REFERENCES public_threads(org, project, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS public_message_replies (
        org TEXT NOT NULL, thread TEXT NOT NULL, sequence INTEGER NOT NULL, source_sequence INTEGER NOT NULL,
        PRIMARY KEY(org, thread, sequence), UNIQUE(org, thread, source_sequence),
        FOREIGN KEY(org, thread, sequence) REFERENCES public_messages(org, thread, sequence),
        FOREIGN KEY(org, thread, source_sequence) REFERENCES public_messages(org, thread, sequence)
      ) STRICT;
    `))
  }

  create(token, org, project, requestId, value) {
    return this.accounts.transaction(() => {
      const board = this.projects.authorize(token, org, project)
      if (!board) return missing()
      if (board.member.role !== 'writer') return forbidden()
      const title = publicThreadTitle(value)
      if (!isThreadId(requestId) || !title) return problem(422, 'Enter a discussion title of up to 160 bytes.')
      const { id: author } = board.account
      const prior = this.db.prepare(`
        SELECT id,title FROM public_threads WHERE org=? AND project=? AND author=? AND request_id=?
      `).get(org, project, author, requestId)
      if (prior) return prior.title === title ? { status: 200, id: prior.id } : conflict()

      const id = randomUUID()
      this.db.prepare('INSERT INTO public_threads(org,project,id,title,author,request_id) VALUES (?,?,?,?,?,?)')
        .run(org, project, id, title, author, requestId)
      return { status: 201, id }
    })
  }

  list(token, org, project) {
    return this.accounts.transaction(() => {
      const board = this.projects.authorize(token, org, project)
      if (!board) return missing()
      const threads = this.db.prepare('SELECT id,title FROM public_threads WHERE org=? AND project=? ORDER BY rowid')
        .all(org, project)
      return { status: 200, board, threads }
    }, { deferred: true })
  }

  #target(token, org, id, project) {
    const thread = this.db.prepare('SELECT project,title,head FROM public_threads WHERE org=? AND id=?').get(org, id)
    if (!thread || (project !== undefined && thread.project !== project)) return
    const board = this.projects.authorize(token, org, thread.project)
    if (board) return { board, thread }
  }

  #attachments(org, project, ids) {
    return this.db.prepare(`
      SELECT v.id,v.name,v.version FROM json_each(?) a JOIN artifact_versions v ON v.id=a.value
      WHERE v.org=? AND v.project=? AND v.revoked IS NULL ORDER BY a.key
    `).all(ids, org, project)
  }

  post(token, org, id, { requestId, body: value, attachmentIds = [] }, project) {
    return this.accounts.transaction(() => {
      const target = this.#target(token, org, id, project)
      if (!target) return missing()
      const { board, thread } = target
      if (board.member.role !== 'writer') return forbidden()
      const body = publicMessageBody(value)
      if (!body || !isThreadId(requestId) || !validMessageAttachments(attachmentIds))
        return problem(422, 'Enter a message of up to 2048 bytes and select up to eight published versions.')
      const ids = JSON.stringify(attachmentIds)
      const author = board.account.id
      const prior = this.db.prepare(`
        SELECT sequence,author,body,attachment_ids FROM public_messages WHERE org=? AND thread=? AND request_id=?
      `).get(org, id, requestId)
      if (prior) {
        return prior.author === author && prior.body === body && prior.attachment_ids === ids ?
          { status: 200, sequence: prior.sequence, state: 'posted' } : conflict()
      }
      if (ids !== '[]' && this.#attachments(org, thread.project, ids).length !== attachmentIds.length) return missing()

      const sequence = appendPublicMessage(this.db, {
        org, project: thread.project, thread: id, author, requestId, body, attachmentIds: ids,
      })
      return { status: 201, sequence, state: 'posted' }
    })
  }

  attachmentAccess(token, org, id, project) {
    return this.accounts.transaction(() => {
      const target = this.#target(token, org, id, project)
      if (!target) return missing()
      return target.board.member.role === 'writer' ? { status: 200 } : forbidden()
    }, { deferred: true })
  }

  read(token, org, id, after, options) {
    return this.accounts.transaction(() => this.#read(token, org, id, after, options), { deferred: true })
  }

  readSubscriptions(org, streams) {
    return this.accounts.transaction(() => streams.map(({ token, id, cursor, membership, blocked }) =>
      this.#read(token, org, id, cursor, { membership, blocked })), { deferred: true })
  }

  #read(token, org, id, after, { project, membership, blocked } = {}) {
    const target = this.#target(token, org, id, project)
    if (!target) return missing()
    const { board, thread } = target
    if (membership && (membership.id !== board.member.id || membership.version !== board.member.version))
      return missing()
    if (!Number.isSafeInteger(after) || after < 0 || after > thread.head)
      return problem(422, 'Invalid message cursor.')
    const rows = blocked || after === thread.head ? [] : this.db.prepare(`
      SELECT m.sequence,u.name AS author,m.body,m.attachment_ids,r.source_sequence AS replyTo
      FROM public_messages m JOIN users u ON u.id=m.author
      LEFT JOIN public_message_replies r ON r.org=m.org AND r.thread=m.thread AND r.sequence=m.sequence
      WHERE m.org=? AND m.thread=? AND m.sequence>? ORDER BY m.sequence LIMIT 32
    `).all(org, id, after)
    const messages = rows.map(({ attachment_ids, replyTo, ...message }) => ({
      ...message, state: 'posted',
      ...(replyTo !== null && { replyTo }),
      attachments: attachment_ids === '[]' ? [] : this.#attachments(org, thread.project, attachment_ids),
    }))
    const cursor = messages.at(-1)?.sequence ?? after
    return { status: 200, board, thread, messages, cursor, hasMore: cursor < thread.head }
  }
}
