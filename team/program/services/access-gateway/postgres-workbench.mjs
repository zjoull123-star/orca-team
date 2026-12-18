import { createHash } from 'node:crypto'
import { closeSync, constants, createReadStream, fstatSync, openSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { request } from 'node:http'
import { extname, resolve } from 'node:path'
import { pairing } from '../../packages/orca-adapter/pair.mjs'
import { digest, secret } from '../team-api/account-credentials.mjs'
import { reportPairingFailure } from '../team-api/operational-events.mjs'
import { requestTransaction } from '../team-api/postgres/pool.mjs'
import { releasePairGuard, tryPairGuard } from '../team-api/postgres/workbench-pair-guard.mjs'
import { form } from './portal-request.mjs'

const leasePattern = /^[a-zA-Z0-9_-]{43}$/
const hostnamePattern = /^w-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.team\.test$/
const cookieName = '__Host-workbench='
const pairTimeoutMs = 8000
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.wasm': 'application/wasm', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2',
  '.woff': 'font/woff', '.ttf': 'font/ttf', '.png': 'image/png', '.webp': 'image/webp',
}

function leaseDigest(req) {
  const token = req.headers.cookie?.split(/; */).find((value) => value.startsWith(cookieName))?.slice(cookieName.length)
  return leasePattern.test(token ?? '') ? digest(token) : ''
}

function openSocket(path) {
  const fd = openSync(path, 0o10000000 | constants.O_NOFOLLOW)
  if (fstatSync(fd).isSocket()) return fd
  closeSync(fd)
  throw Error('Invalid workbench socket')
}

export async function createPostgresWorkbench({ pool, pairPool, pairLimit, manager, socketFor, versionFor, webRoot, portalOrigin, port }) {
  const root = await realpath(webRoot)
  if (!(await stat(resolve(root, 'web-index.html'))).isFile()) throw Error('Missing workbench Web bundle')
  await requestTransaction(pool, false, async (client) => {
    await client.query("SELECT generation FROM team.workbench_admit('','')")
    const { rows: [{ installed }] } = await client.query(`
      SELECT to_regclass('team.workbench_routes') IS NOT NULL
        AND (SELECT count(*)=2 AND bool_and(c.relrowsecurity AND c.relforcerowsecurity
            AND c.relowner<>(SELECT oid FROM pg_roles WHERE rolname=current_user))
          FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='team' AND c.relname IN ('project_sources','project_checkout_bindings'))
        AND has_function_privilege(current_user,to_regprocedure('team.workbench_exchange(text,text,text,text,boolean)'),'EXECUTE')
        AND to_regprocedure('team.workbench_pair_target(text,text)') IS NOT NULL
        AND to_regprocedure('team.workbench_pair_abandon(text,text)') IS NOT NULL
        AND has_column_privilege(current_user,'team.spaces','kind','SELECT') AS installed
    `)
    if (!installed) throw Error('PostgreSQL workbench and pairing schema are required')
  })
  const live = new Set()
  const peers = new Set()
  const pendingRedemptions = new Map()
  let activePairs = 0
  let closing = false
  const admit = async (hash, host) => {
    if (!hash) return
    const { rows: [row] } = await pool.query('SELECT w.*,team.workbench_managed_kind(w.org,w.generation) AS provisioned FROM team.workbench_admit($1,$2) w', [hash, host])
    // R2 project access is restricted to the session-bound text route.
    if (!row || row.provisioned !== 'personal') return
    // A stale or missing controller receipt is an admission denial on both paths.
    try {
      return { ...row, artifact: versionFor(row) }
    } catch {
      return
    }
  }

  function authority(req) {
    const hostname = req.socket.servername
    const host = hostname + ':' + port()
    return hostnamePattern.test(hostname ?? '') && req.headers.host === host ? host : null
  }

  async function abandon(client, hash, host) {
    await client.query('SELECT team.workbench_pair_abandon($1,$2)', [hash, host])
  }

  async function pair(hash, host, signal, inactive) {
    let client
    let generation
    let discard = false
    let published = false
    let uncertain = false
    let pairStage
    const lost = () => { discard = true }
    const target = async () => (await client.query(
      'SELECT w.*,team.workbench_managed_kind(w.org,w.generation) AS provisioned FROM team.workbench_pair_target($1,$2) w',
      [hash, host])).rows[0]
    try {
      if (inactive()) return
      client = await pairPool.connect()
      client.on('error', lost)
      if (inactive()) return
      const reserved = await target()
      if (!reserved || inactive()) return
      try {
        if (!await tryPairGuard(client, reserved.generation, true)) return
      } catch (error) {
        discard = true
        throw error
      }
      generation = reserved.generation
      const row = await target()
      if (!row || row.generation !== generation || inactive()) return
      let reply
      try {
        pairStage = 'native_call'
        reply = await manager('pair', row, { signal })
      } catch (error) {
        // A canceled transport does not prove that the controller did not
        // create an offer. Keep its durable fence until the worker can purge.
        uncertain = signal.aborted || error?.pairingPending === true
        throw error
      }
      if (discard || inactive()) return
      pairStage = 'offer_validation'
      const info = pairing(row, reply)
      pairStage = 'offer_recording'
      published = await requestTransaction(pool, true, async (tx) => {
        if (inactive()) return false
        const { rows: [{ saved }] } = await tx.query('SELECT team.workbench_pair_publish($1,$2,$3) AS saved',
          [hash, host, info.device])
        if (saved && inactive()) throw Error('Pairing reply is no longer available')
        return saved
      })
      if (published) return info.fragment
    } finally {
      if (pairStage && !published) reportPairingFailure(generation, inactive() ? 'interrupted' : pairStage)
      const cleanup = !published && !uncertain
      let marked = false
      if (client) {
        if (!discard) {
          try {
            if (cleanup) {
              await abandon(client, hash, host)
              marked = true
            }
            if (generation) discard = !await releasePairGuard(client, generation)
          } catch {
            discard = true
          }
        }
        client.removeListener('error', lost)
        client.release(discard)
      }
      // No controller action was started, or it settled before the dedicated
      // SQL session was lost. Target only this unpublished lease.
      if (cleanup && !marked) await abandon(pool, hash, host).catch(() => {})
    }
  }

  async function redeem(req, res, host) {
    const payload = await form(req, portalOrigin())
    const ticket = payload.get('ticket')
    if (payload.size !== 1 || !leasePattern.test(ticket ?? '')) return res.writeHead(403).end()
    if (closing || res.destroyed) return

    const lease = secret()
    const hash = digest(lease)
    const current = leaseDigest(req)
    const capacity = activePairs < pairLimit
    if (capacity) activePairs++
    const cancellation = new AbortController()
    const { signal } = cancellation
    const { promise: done, resolve: finish } = Promise.withResolvers()
    const cancel = () => cancellation.abort()
    pendingRedemptions.set(cancel, done)
    res.once('close', cancel)
    const deadline = performance.now() + pairTimeoutMs
    const closed = () => closing || res.destroyed || res.writableEnded
    const inactive = () => signal.aborted || closed() || performance.now() >= deadline
    const expire = () => {
      cancel()
      if (!closed()) res.writeHead(503, { 'Retry-After': '2' }).end('The pairing attempt expired. Open the workbench again.')
    }
    const timer = setTimeout(expire, pairTimeoutMs).unref()
    let exchangeCompleted = false
    try {
      const result = await requestTransaction(pool, true, async (client) => {
        if (inactive()) return
        const { rows: [{ state }] } = await client.query('SELECT team.workbench_exchange($1,$2,$3,$4,$5) AS state',
          [digest(ticket), host, hash, current, capacity])
        if (inactive()) throw Error('Pairing request ended before exchange')
        return state
      })
      exchangeCompleted = true
      if (result !== 'pair' && inactive()) return expire()
      if (result === 'denied') return res.writeHead(403).end()
      if (result === 'busy') return res.writeHead(409, { 'Retry-After': '2' }).end('Pairing is pending. Retry this page.')
      if (result === 'reuse') return res.writeHead(303, { Location: '/web-index.html' }).end()
      if (result === 'capacity') return res.writeHead(503, { 'Retry-After': '2' }).end('Pairing is busy. Retry this page.')
      if (result !== 'pair') return res.writeHead(503).end()
      const fragment = await pair(hash, host, signal, inactive)
      if (inactive()) return expire()
      const confirmed = fragment && await admit(hash, host)
      if (inactive()) return expire()
      if (!confirmed) return res.writeHead(403).end()
      res.writeHead(303, {
        Location: '/web-index.html' + fragment,
        'Set-Cookie': cookieName + lease + '; Path=/; Secure; HttpOnly; SameSite=Strict',
      }).end()
    } catch (error) {
      if (!exchangeCompleted && capacity) await abandon(pool, hash, host).catch(() => {})
      if (inactive()) return expire()
      throw error
    } finally {
      clearTimeout(timer)
      res.removeListener('close', cancel)
      if (capacity) activePairs--
      pendingRedemptions.delete(cancel)
      finish()
    }
  }

  function watch(hash, host, generation, drop) {
    if (closing || live.size >= 128) return null
    const entry = { hash, host, generation, verified: performance.now(), drop }
    live.add(entry)
    return entry
  }

  async function handle(req, res, host) {
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; " +
      "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; " +
      "worker-src 'self' blob:; connect-src 'self' wss://" + host + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    if (req.method === 'POST' && req.url === '/redeem') return redeem(req, res, host)
    if (req.method !== 'GET' || !/^\/(web-index\.html|(?:assets|cmaps|standard_fonts|wasm)\/[\w./-]+)$/.test(req.url))
      return res.writeHead(403).end()
    const hash = leaseDigest(req)
    if (!await admit(hash, host)) return res.writeHead(403).end()
    const path = await realpath(resolve(root, '.' + req.url)).catch(() => null)
    if (!path || !path.startsWith(root + '/') || !(await stat(path)).isFile()) return res.writeHead(404).end()
    const row = await admit(hash, host)
    if (!row) return res.writeHead(403).end()
    if (res.destroyed) return
    const entry = watch(hash, host, row.generation, () => res.destroy())
    if (!entry) return res.writeHead(503).end()
    const stream = createReadStream(path)
    res.once('close', () => {
      live.delete(entry)
      stream.destroy()
    })
    res.setHeader('X-Team-Artifact',row.artifact)
    res.setHeader('Cache-Control','private, no-store')
    res.setHeader('Content-Type', types[extname(path)] ?? 'application/octet-stream')
    stream.on('error', () => res.destroy()).pipe(res)
  }

  async function upgrade(req, peer, head) {
    if (closing || peers.size >= 128) return peer.destroy()
    peers.add(peer)
    peer.once('close', () => peers.delete(peer))
    peer.on('error', () => peer.destroy())
    const host = authority(req)
    const key = req.headers['sec-websocket-key']
    if (!host || req.headers.origin !== 'https://' + host || req.method !== 'GET' || req.url !== '/?orca-client=web' ||
        req.headers.upgrade?.toLowerCase() !== 'websocket' || req.headers['sec-websocket-version'] !== '13' ||
        !/^[a-zA-Z0-9+/]{22}==$/.test(key ?? '')) return peer.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    const hash = leaseDigest(req)
    const row = await admit(hash, host)
    if (!row) return peer.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    if (peer.destroyed) return
    let fd = null
    let channel
    let upstream
    const release = () => {
      if (fd !== null) closeSync(fd)
      fd = null
    }
    const drop = () => {
      live.delete(entry)
      release()
      peer.destroy()
      upstream?.destroy()
      channel?.destroy()
    }
    const entry = watch(hash, host, row.generation, drop)
    if (!entry) return peer.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
    peer.once('close', drop)
    try {
      fd = openSocket(socketFor(row))
      channel = request({
        socketPath: '/proc/self/fd/' + fd, path: req.url, agent: false,
        headers: { Host: host, Origin: req.headers.origin, Upgrade: 'websocket', Connection: 'Upgrade',
          'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
      })
      channel.setTimeout(2000, drop)
      channel.on('error', drop).on('response', drop)
      channel.on('upgrade', (reply, socket, rest) => {
        upstream = socket
        socket.setTimeout(0)
        socket.pause()
        socket.on('error', drop).on('close', drop)
        release()
        const expected = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
        void admit(hash, host).then((fresh) => {
          if (!live.has(entry) || fresh?.generation !== row.generation || reply.statusCode !== 101 ||
              reply.headers['sec-websocket-accept'] !== expected) return drop()
          entry.verified = performance.now()
          peer.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            'Sec-WebSocket-Accept: ' + expected + '\r\n\r\n')
          if (rest.length) peer.write(rest)
          if (head.length) socket.write(head)
          peer.pipe(socket).pipe(peer)
        }).catch(drop)
      })
      channel.end()
    } catch {
      drop()
    }
  }

  let verifying = false
  async function verifyLive() {
    // Expire even when a database query stalls. Only committed MVCC state
    // authorizes continuations, irrespective of the outbox worker's backlog.
    for (const entry of live) if (performance.now() - entry.verified >= 1000) entry.drop()
    if (verifying || !live.size) return
    verifying = true
    const entries = [...live]
    const started = performance.now()
    try {
      const { rows } = await pool.query(`
        SELECT i.ordinality FROM unnest($1::text[],$2::text[],$3::uuid[]) WITH ORDINALITY i(hash,host,generation,ordinality)
        WHERE EXISTS (SELECT 1 FROM team.workbench_admit(i.hash,i.host) w WHERE w.generation=i.generation)
      `, [entries.map(e => e.hash), entries.map(e => e.host), entries.map(e => e.generation)])
      const allowed = new Set(rows.map(r => Number(r.ordinality)))
      entries.forEach((entry, index) => {
        if (allowed.has(index + 1)) entry.verified = Math.max(entry.verified, started)
        else entry.drop()
      })
    } catch {
      for (const entry of entries) entry.drop()
    } finally {
      verifying = false
    }
  }

  const timer = setInterval(verifyLive, 150).unref()
  return {
    authority, handle, upgrade,
    stop() {
      closing = true
      clearInterval(timer)
      for (const peer of peers) peer.destroy()
      peers.clear()
      for (const entry of live) entry.drop()
      live.clear()
      for (const cancel of pendingRedemptions.keys()) cancel()
      return Promise.all(pendingRedemptions.values())
    },
  }
}
