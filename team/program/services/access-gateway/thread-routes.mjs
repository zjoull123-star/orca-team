import { readFile } from 'node:fs/promises'
import { isSqliteBusy } from '../team-api/accounts.mjs'
import { Threads, isThreadId, threadIdPattern } from '../team-api/threads.mjs'
import { discussionPage, discussionsPage, projectUnavailable } from './portal.mjs'

const projectRoute = new RegExp('^/projects/([a-z0-9_-]{1,64})/([a-z0-9_-]{1,64})/threads(?:/(' + threadIdPattern + ')(/attachments)?)?$')
const apiRoute = new RegExp('^/v1/threads/(' + threadIdPattern + ')/(messages|events)$')
const json = (res, status, body) =>
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
const accountLimit = 8
const projectLimit = 128
const processLimit = 256
const liveWriteBytes = 128 * 1024
// No delivery is allowed without a fresh PostgreSQL authorization check.
const busyGraceMs = 750
const cursorValue = (value) => /^(0|[1-9][0-9]{0,15})$/.test(value) ? Number(value) : NaN

async function body(req, type, origin) {
  if (req.headers.origin !== origin || req.headers['content-type']?.split(';')[0] !== type)
    return { status: 403, message: 'Request origin or content type denied.' }
  let size = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 8192) {
      req.resume()
      return { status: 413, message: 'Request is too large.' }
    }
    chunks.push(chunk)
  }
  const data = Buffer.concat(chunks).toString('utf8')
  if (type === 'application/x-www-form-urlencoded') return { fields: new URLSearchParams(data) }
  try {
    const fields = JSON.parse(data)
    if (fields && typeof fields === 'object' && !Array.isArray(fields) &&
        Object.keys(fields).every((key) => ['requestId', 'body', 'attachmentIds'].includes(key))) return { fields }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  return { status: 422, message: 'Invalid message request.' }
}

export function threadRoutes(projects, artifacts, org, retry) {
  return scopedThreadRoutes(new Threads(projects), artifacts, { org, retry })
}

export async function scopedThreadRoutes(threads, artifacts, { org, retry, deliveryLimit, aiLink = false, acceptNewRuns = aiLink } = {}) {
  const postgres = typeof threads.deliver === 'function'
  const script = await readFile(new URL('./discussion.js', import.meta.url))
  const streams = new Set()
  const projectCounts = new Map()
  const accountCounts = new Map()
  const catchup = new Set()
  let continuation
  let delivering
  let deliveryContinuation
  let deliveryRequested = false
  let stopping = false

  function decrement(counts, key) {
    const remaining = counts.get(key) - 1
    if (remaining === 0) counts.delete(key)
    else counts.set(key, remaining)
  }

  function detach(stream) {
    if (!streams.delete(stream)) return
    catchup.delete(stream)
    decrement(projectCounts, stream.project)
    decrement(accountCounts, stream.accountKey)
  }

  function close(stream) {
    detach(stream)
    stream.res.destroy()
  }

  function scheduleCatchup(stream) {
    catchup.add(stream)
    continuation ??= setImmediate(() => {
      continuation = undefined
      const batch = [...catchup]
      catchup.clear()
      sweep(batch)
    })
  }

  function messageFrame(message) {
    return 'id: ' + message.sequence + '\ndata: ' + JSON.stringify(message) + '\n\n'
  }

  function deliverLiveBatch(stream, messages) {
    const frames = []
    let bytes = 0
    let cursor = stream.cursor
    for (const message of messages) {
      const frame = messageFrame(message)
      const length = Buffer.byteLength(frame)
      if (frames.length && bytes + length > liveWriteBytes) break
      frames.push(frame)
      bytes += length
      cursor = message.sequence
    }
    if (!frames.length) return
    // One bounded write can cross the socket's high-water mark. The entire
    // chunk is queued even when write returns false, so advance its last
    // sequence and leave further writes to a freshly authorized round.
    stream.res.write(frames.join(''))
    stream.cursor = cursor
  }

  function deliver(stream, snapshot) {
    if (postgres) deliverLiveBatch(stream, snapshot.messages)
    else {
      for (const message of snapshot.messages) {
        const ready = stream.res.write(messageFrame(message))
        stream.cursor = message.sequence
        if (!ready) break
      }
    }
    if (snapshot.messages.length) stream.ping = Date.now() + 15_000
    else if (stream.ping <= Date.now()) {
      stream.res.write(': heartbeat\n\n')
      stream.ping = Date.now() + 15_000
    }
    if (!postgres && snapshot.hasMore && !stream.res.writableNeedDrain) scheduleCatchup(stream)
  }

  function requestDelivery(id) {
    if (stopping || ![...streams].some(stream => stream.id === id)) return
    // Coalesce commits received during a round. A stream visited earlier
    // in that round may already be behind even if its own snapshot was at
    // the head when it was visited.
    deliveryRequested = true
    if (!delivering) deliveryContinuation ??= setTimeout(sweep, 0).unref()
  }

  function sweep(batch = [...streams]) {
    if (stopping || !batch.length) return
    if (postgres) return sweepPostgres(batch)
    let snapshots
    try {
      snapshots = threads.readSubscriptions(org, batch.map((stream) => ({
        ...stream, blocked: stream.res.writableNeedDrain,
      })))
    } catch (error) {
      const busy = isSqliteBusy(error)
      const now = performance.now()
      for (const stream of batch) if (!busy || now - stream.verifiedAt >= busyGraceMs) close(stream)
      return
    }
    for (const [i, stream] of batch.entries()) {
      const snapshot = snapshots[i]
      if (snapshot.status !== 200) close(stream)
      else {
        stream.verifiedAt = performance.now()
        if (!stream.res.writableNeedDrain) deliver(stream, snapshot)
      }
    }
  }

  function sweepPostgres(batch) {
    const now = performance.now()
    for (const stream of batch) if (now - stream.verifiedAt >= busyGraceMs) close(stream)
    if (delivering) return
    clearTimeout(deliveryContinuation)
    deliveryContinuation = undefined
    deliveryRequested = false
    const eligible = batch.filter(stream => streams.has(stream)).sort((a, b) => a.verifiedAt - b.verifiedAt)
    if (!eligible.length) return
    // Only identical authorization context and replay position can share a delivery transaction.
    // Keep the earliest verification deadline for each group by preserving eligible's order.
    const groups = new Map()
    for (const stream of eligible) {
      const { token, slug, project, id, membership, cursor } = stream
      const key = JSON.stringify([token, slug, project, id, membership.user, membership.version, membership.role, cursor])
      const group = groups.get(key)
      if (group) group.push(stream)
      else groups.set(key, [stream])
    }
    const queue = [...groups.values()]
    const pending = new Set()
    const isOpen = stream => streams.has(stream) && !stream.res.destroyed
    async function deliverGroup(group) {
      const active = group.filter(isOpen)
      if (!active.length) return
      const [stream] = active
      try {
        const reply = await threads.deliver(stream.token, stream.slug, stream.id, stream.cursor, {
          membership: stream.membership, blocked: active.every(item => item.res.writableNeedDrain),
        }, snapshot => {
          // Send within the authorization transaction. A socket can close or become blocked
          // while the database request is in flight, so check each one again at delivery.
          for (const item of active) {
            if (!isOpen(item)) continue
            item.verifiedAt = performance.now()
            if (!item.res.writableNeedDrain) deliver(item, snapshot)
            if (item.cursor < Number(snapshot.thread.head)) pending.add(item)
          }
        })
        if (reply.status === 503) return true
        if (reply.status !== 200) {
          for (const item of active) if (isOpen(item)) close(item)
        }
      } catch {
        for (const item of active) if (isOpen(item)) close(item)
      }
    }

    async function drain(groups, retry) {
      let next = 0
      async function take() {
        while (next < groups.length && !stopping) {
          const group = groups[next++]
          const busy = await deliverGroup(group)
          if (!busy || !retry || stopping) continue
          // A full round can use most of the verification budget. Give a
          // busy group one fresh check in its lane before deferring its
          // remaining retry. A busy result never refreshes authorization.
          if (await deliverGroup(group)) retry.push(group)
        }
      }
      await Promise.all(Array.from({ length: Math.min(deliveryLimit, groups.length) }, take))
    }

    delivering = (async () => {
      const retry = []
      await drain(queue, retry)
      await drain(retry)
    })()
      .finally(() => {
        delivering = undefined
        if (stopping) return
        // A catch-up round is useful only when a live socket can take more
        // data. Keep authorization order shared with the periodic sweep.
        if (deliveryRequested || [...pending].some(item => isOpen(item) && !item.res.writableNeedDrain))
          deliveryContinuation = setTimeout(sweep, 0).unref()
      })
  }

  function subscribe(res, token, id, cursor, snapshot) {
    if (stopping || res.destroyed) return
    const { account, member, project } = snapshot.board
    const slug = org ?? account.slug
    const projectKey = slug + '/' + project.id
    const accountKey = slug + '/' + member.user
    const accountCount = accountCounts.get(accountKey) ?? 0
    const projectCount = projectCounts.get(projectKey) ?? 0
    if (accountCount >= accountLimit || projectCount >= projectLimit || streams.size >= processLimit) {
      res.setHeader('Retry-After', '3')
      return json(res, 429, { message: 'Too many open discussion subscriptions.' })
    }
    const stream = { res, token, id, slug, project: projectKey, accountKey, membership: member, cursor,
      ping: Date.now() + 15_000, verifiedAt: performance.now() }
    streams.add(stream)
    accountCounts.set(accountKey, accountCount + 1)
    projectCounts.set(projectKey, projectCount + 1)
    res.on('close', () => detach(stream))
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
    res.write('retry: ' + (1000 + Math.floor(Math.random() * 1000)) + '\n\n')
    if (postgres) sweep()
    else deliver(stream, snapshot)
  }

  async function api(req, res, token, url, id, action, origin) {
    if (req.method === 'POST' && action === 'messages') {
      const request = await body(req, 'application/json', origin)
      if (!request.fields) return json(res, request.status, { message: request.message })
      const { status, ...result } = await threads.post(token, org, id, request.fields)
      if (postgres && status === 201) requestDelivery(id)
      return json(res, status, result)
    }
    if (req.method !== 'GET') return json(res, 405, { message: 'Method unavailable.' })
    const after = action === 'events' ? req.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0' :
      url.searchParams.get('after') ?? '0'
    const cursor = cursorValue(after)
    const snapshot = await threads.read(token, org, id, cursor, { blocked: postgres && action === 'events' })
    if (snapshot.status !== 200) return json(res, snapshot.status, { message: snapshot.message })
    if (action === 'events') return subscribe(res, token, id, cursor, snapshot)
    const { messages, hasMore } = snapshot
    return json(res, 200, { messages, cursor: snapshot.cursor, hasMore })
  }

  async function attachmentPage(req, res, token, slug, project, id, origin) {
    if (req.method !== 'POST') return json(res, 405, { message: 'Method unavailable.' })
    const { fields, status, message } = await body(req, 'application/x-www-form-urlencoded', origin)
    if (!fields) return json(res, status, { message })
    const query = fields.getAll('q')
    const cursor = fields.getAll('cursor')
    const search = access => {
      if (access.status !== 200) return access
      if (query.length !== 1 || cursor.length > 1 || fields.size !== query.length + cursor.length)
        return { status: 422, message: 'Invalid attachment search.' }
      return artifacts.search(token, slug, project, query[0], cursor[0] ?? null,
        { attachment: true, ...(postgres && { action: 'attachment_search', cursorScope: id }) })
    }
    let match
    try {
      match = postgres ? await search(await threads.attachmentAccess(token, slug, id, project)) :
        await retry(() => search(threads.attachmentAccess(token, slug, id, project)))
    } catch (error) {
      if (!isSqliteBusy(error)) throw error
      res.setHeader('Retry-After', '1')
      return json(res, 503, { message: 'The team database is busy. Try again shortly.' })
    }
    if (match.status !== 200) return json(res, match.status, { message: match.message })
    const { nextCursor, cursorLimited } = match.board.page
    const versions = match.board.versions.map(({ id, name, version }) => ({ id, name, version }))
    return json(res, 200, { versions, nextCursor, cursorLimited: !!cursorLimited })
  }

  async function page(req, res, token, slug, project, id, origin, profile, focus) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    const path = '/projects/' + slug + '/' + project + '/threads'
    const unavailable = () => res.writeHead(404).end(projectUnavailable(profile()))
    const render = async (status, message, draft) => {
      if (!id) {
        const snapshot = await threads.list(token, slug, project)
        return snapshot.status === 200 ? res.writeHead(status).end(discussionsPage(snapshot, slug, message)) : unavailable()
      }
      const snapshot = await threads.read(token, slug, id, focus === undefined ? 0 : focus - 1,
        { project, choices: draft?.attachmentIds ?? [] })
      if (snapshot.status !== 200 || (focus !== undefined && snapshot.messages[0]?.sequence !== focus)) return unavailable()
      const versions = postgres ? snapshot.versions : snapshot.board.member.role === 'writer' ?
        artifacts.attachmentOptions(token, slug, project, draft?.attachmentIds) : []
      res.setHeader('Content-Security-Policy',
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'")
      return res.writeHead(status).end(discussionPage(snapshot, slug, id, versions, message, draft, {
        aiLink: !postgres || aiLink, acceptNewRuns: !postgres || acceptNewRuns, keepRequestId: postgres, focus,
      }))
    }
    if (req.method === 'GET') return render(200)
    if (req.method !== 'POST') return res.writeHead(405).end()
    const { fields, status, message } = await body(req, 'application/x-www-form-urlencoded', origin)
    if (!fields) return render(status, message)
    const allowed = id ? ['requestId', 'body', 'attachmentId'] : ['requestId', 'title']
    if ([...fields.keys()].some((key) => !allowed.includes(key) ||
        (key !== 'attachmentId' && fields.getAll(key).length !== 1)))
      return render(422, 'Invalid discussion form.')
    const draft = { requestId: fields.get('requestId'), body: fields.get('body'), attachmentIds: fields.getAll('attachmentId') }
    const result = id ? await threads.post(token, slug, id, draft, project) :
      await threads.create(token, slug, project, fields.get('requestId'), fields.get('title'))
    if (result.status === 200 || result.status === 201)
      return res.writeHead(303, { Location: path + '/' + (id ?? result.id) }).end()
    if (result.status === 404) return unavailable()
    if (postgres && !isThreadId(draft.requestId)) delete draft.requestId
    return render(result.status, result.message, draft)
  }

  return {
    sweep,
    closeSession(token) {
      for (const stream of streams) if (stream.token === token) close(stream)
    },
    stop() {
      stopping = true
      clearImmediate(continuation)
      clearTimeout(deliveryContinuation)
      for (const stream of streams) close(stream)
      return delivering
    },
    handle(req, res, token, origin, profile = () => null) {
      if (req.method === 'GET' && req.url === '/discussion.js')
        return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script)
      const match = projectRoute.exec(req.url)
      if (match && (postgres || match[1] === org))
        return match[4] ? attachmentPage(req, res, token, match[1], match[2], match[3], origin) :
          page(req, res, token, match[1], match[2], match[3], origin, profile)
      if (req.method === 'GET' && req.url.startsWith('/projects/')) {
        const focused = /^([^?]+)\?message=([1-9][0-9]{0,15})$/.exec(req.url)
        const route = focused && projectRoute.exec(focused[1])
        const sequence = focused && Number(focused[2])
        if (route?.[3] && !route[4] && (postgres || route[1] === org) && Number.isSafeInteger(sequence))
          return page(req, res, token, route[1], route[2], route[3], origin, profile, sequence)
      }
      if (!req.url.startsWith('/v1/threads/')) return
      const url = new URL(origin + req.url)
      const route = apiRoute.exec(url.pathname)
      if (route) return api(req, res, token, url, route[1], route[2], origin)
      return json(res, 404, { message: 'Discussion unavailable.' })
    },
  }
}
