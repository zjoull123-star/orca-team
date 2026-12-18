import { createServer } from 'node:https'
import { request } from 'node:http'
import { extname, resolve } from 'node:path'
import { closeSync, constants, createReadStream, fstatSync, openSync } from 'node:fs'
import { stat, realpath, readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { Artifacts } from '../team-api/artifacts.mjs'
import { Projects } from '../team-api/projects.mjs'
import { threadRoutes } from './thread-routes.mjs'
import { publicExecutionRoutes } from './public-execution-routes.mjs'
import { retrySqlite, sqliteRetryDeadline } from './sqlite-retry.mjs'
import { digest, isLastProjectLead, isSqliteBusy } from '../team-api/accounts.mjs'
import { cookie, form, setCookie } from './portal-request.mjs'
import { pairing } from '../../packages/orca-adapter/pair.mjs'
import { reportPairingFailure } from '../team-api/operational-events.mjs'

import { launchPage, loginPage, membersPage, portalProblem, projectPage, projectsPage, projectUnavailable, workspaceTitle, workspacesPage, artifactsPage, artifactVersionPage, artifactImportPage } from './portal.mjs'

const defaultPort = 8443
export const portal = 'portal.team.test:' + defaultPort
const portalOrg = 'lab'
const types = {
  '.html': 'text/html;charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mjs': 'text/javascript',
}
// O_PATH pins a Linux socket inode. Checking the descriptor prevents a runtime from
// replacing its own socket with a symbolic link to an endpoint in the gateway namespace.
function openSocket(path) {
  const fd = openSync(path, 0o10000000 | constants.O_NOFOLLOW)
  if (fstatSync(fd).isSocket()) return fd
  closeSync(fd)
  throw Error('invalid upstream socket')
}

const OFFER_LIFETIME = 60_000
const loginWindow = 60_000
const authorizationBusyGraceMs = 750

// Registry and native pairing use the default authority. Override port only for isolated portal tests.
export async function startGateway({ tls, postgres, access: sharedAccess, manager, webRoot, exchange, socketFor, publicExecution, observeUpgrade = () => {}, port = defaultPort }) {
  if (postgres !== undefined) {
    if (!postgres || [sharedAccess, manager, webRoot, exchange, socketFor, publicExecution].some((input) => input !== undefined))
      throw Error('PostgreSQL portal cannot share SQLite or runtime backends')
    const { startPostgresGateway } = await import('./postgres-gateway.mjs')
    return startPostgresGateway({ tls, postgres, port })
  }
  const access = sharedAccess.forkForGateway()
  try {
    return await runGateway({ tls, access, manager, webRoot, exchange, socketFor, publicExecution, observeUpgrade, port,
      closeStorage: access === sharedAccess ? () => {} : () => access.accounts.close() })
  } catch (error) {
    if (access !== sharedAccess) access.accounts.close()
    throw error
  }
}

async function runGateway({ tls, access, manager, webRoot, exchange, socketFor, publicExecution, observeUpgrade, port, closeStorage }) {
  const shutdown = new AbortController()
  const retry = (operation, options) => retrySqlite(operation, { ...options, signal: shutdown.signal })
  const registry = access.registry
  const projects = new Projects(access)
  const artifacts = new Artifacts(projects)
  const discussions = await threadRoutes(projects, artifacts, portalOrg, retry)
  const projectAI = await retry(() => publicExecutionRoutes(projects, portalOrg, artifacts, publicExecution))
  const host = (req) => req.headers.host === req.socket.servername + ':' + server.address().port ? req.headers.host : null
  const portalHost = () => 'portal.team.test:' + server.address().port
  const portalOrigin = () => 'https://' + portalHost()
  const readForm = (req) => form(req, portalOrigin())
  const portalStyles = await readFile(new URL('./portal.css', import.meta.url))
  await retry(() => registry.recoverOffers())
  const live = new Map()
  const pairingJobs = new Map()
  const starting = new Map()
  const draining = new Map()
  const rates = new Map()
  let nextCodeSweep = 0
  let nextImportSweep = 0
  let nextPreviewSweep = 0
  function close(row) {
    for (const entry of live.values()) if (entry.row.generation === row.generation) entry.drop()
  }
  function sweepLive() {
    discussions.sweep()
    for (const entry of live.values()) {
      try {
        if (!admits(entry.token, entry.row)) entry.drop()
        else entry.resume()
      } catch (error) {
        if (isSqliteBusy(error) && performance.now() - entry.verifiedAt < authorizationBusyGraceMs) entry.pause()
        else entry.drop()
      }
    }
  }
  function admits(token, row) {
    if (!access.valid(token, row)) return false
    const offer = registry.offer(row.generation)
    return !offer || offer.lease !== digest(token) ||
      (offer.state === 'offered' && offer.expires > Date.now())
  }
  function logsIn(req, name) {
    const ip = req.socket.remoteAddress
    const normalized = String(name || '').toLowerCase().slice(0, 64)
    const keys = [[ip, 60], [ip + '/' + normalized, 10]]
    for (const [key, max] of keys) {
      let item = rates.get(key)
      if (!item || item.until <= Date.now()) {
        item = { until: Date.now() + loginWindow, used: 0 }
        rates.set(key, item)
      }
      if (++item.used > max) return false
    }
    return true
  }
  async function ready(plan) {
    const { binding, subject } = plan
    if (starting.has(binding.id)) return starting.get(binding.id)
    const job = (async () => {
      const row = registry.reserve(binding.id, subject.user, subject.epoch, binding.version)
      if (!row) return null
      const info = await manager('ensure', row)
      if (info.missing) {
        await retry(() => registry.retire(row.generation))
        sweepLive()
        return null
      }
      if (info.generation !== row.generation || !info.runtime || !info.container)
        throw Error('activation identity mismatch')
      const activated = await retry(() => registry.ready(row.generation, info))
      return registry.route(activated.host)
    })()
    starting.set(binding.id, job)
    try {
      return await job
    } finally {
      starting.delete(binding.id)
    }
  }
  function cleanup(row) {
    if (draining.has(row.generation)) return draining.get(row.generation)
    const job = (async () => {
      await starting.get(row.binding)?.catch(() => {})
      await pairingJobs.get(row.generation)?.catch(() => {})
      const count = await manager('revoke', row)
      await retry(() => registry.complete(row.generation))
      return count
    })().catch(async (error) => {
      await retry(() => registry.retry(row.generation))
      throw error
    }).finally(() => draining.delete(row.generation))
    draining.set(row.generation, job)
    return job
  }
  async function checkOffer(row, offer, expired) {
    if (!expired) await retry(() => registry.checkedOffer(row.generation))
    if (offer.state === 'offered' && await manager('bound', row, { device: offer.device })) {
      await retry(() => {
        if (registry.offer(row.generation)?.device === offer.device) registry.removeOffer(row.generation, false)
      })
      return
    }
    if (!expired) return
    await retry(() => registry.markOfferCleanup(row.generation))
    await retry(() => access.discardHash(offer.lease))
    sweepLive()
    try {
      await manager('purge-offer', row, { device: offer.device })
      await retry(() => registry.removeOffer(row.generation, true))
    } catch {
      await retry(() => registry.markOfferCleanup(row.generation, Date.now() + 2000))
    }
  }
  async function openWorkbench(res, token, account, plan, project) {
    const row = await ready(plan).catch(() => null)
    if (!row) return res.writeHead(503, { 'Retry-After': '2' }).end(
      portalProblem(account, 'The workbench is starting or being replaced. Try again in a moment.', plan.binding, project),
    )
    const issued = access.issue(token, row)
    if (!issued) return res.writeHead(403).end()
    return res.end(launchPage(account, row, issued, project))
  }

  async function redeem(res, row, token, ticket) {
    if (!access.validTicket(ticket, row)) return res.writeHead(403).end()
    if (pairingJobs.has(row.generation)) return res.writeHead(409).end()
    const job = (async () => {
      const old = registry.offer(row.generation)
      const reused = admits(token, row) && old?.lease !== digest(token)
      if (old && !reused) {
        const expired = old.state === 'cleanup' || old.expires <= Date.now()
        await checkOffer(row, old, expired)
        if (registry.offer(row.generation)) return res.writeHead(409).end()
      }
      const lease = access.redeem(ticket, row)
      if (!lease) return res.writeHead(403).end()
      let delivered = false
      let began = false
      let pairStage
      try {
        let fragment = ''
        if (!reused) {
          await retry(() => {
            if (!access.valid(lease, row) || res.destroyed) throw Error('lease ended')
            registry.beginOffer(row.generation, digest(lease))
          })
          began = true
          pairStage = 'native_call'
          const reply = await manager('pair', row)
          pairStage = 'offer_validation'
          const info = pairing(row, reply)
          pairStage = 'offer_recording'
          await retry(() => access.accounts.transaction(() => {
            if (!access.valid(lease, row) || res.destroyed) throw Error('lease ended')
            registry.publishOffer(row.generation, info.device, Date.now() + OFFER_LIFETIME)
          }))
          pairStage = undefined
          fragment = info.fragment
        }
        if (res.destroyed) return
        res.on('close', () => {
          if (!res.writableFinished) {
            if (began) void retry(() => registry.markOfferCleanup(row.generation)).catch(() => {})
            void retry(() => access.discard(lease)).catch(() => {})
          }
        })
        res.writeHead(303, { 'Set-Cookie': setCookie(lease), Location: '/web-index.html' + fragment }).end()
        delivered = true
      } finally {
        if (!delivered) {
          if (pairStage) reportPairingFailure(row.generation, pairStage)
          if (began) await retry(() => registry.markOfferCleanup(row.generation))
          await retry(() => access.discard(lease))
        }
      }
    })()
    pairingJobs.set(row.generation, job)
    try {
      return await job
    } finally {
      pairingJobs.delete(row.generation)
    }
  }
  async function signOut(res, token, fromPortal) {
    const clear = { 'Set-Cookie': setCookie('') + '; Max-Age=0' }
    function complete(message, state) {
      if (res.destroyed) return
      return res.end(fromPortal ? loginPage(message) : JSON.stringify({ state, message }))
    }
    if (!fromPortal) res.setHeader('Content-Type', 'application/json')
    let intent
    try {
      intent = await retry(() => access.queueLogout(token))
    } catch {
      // A request whose intent could not be durably recorded remains retryable.
    }
    if (intent?.status === 'invalid') return res.writeHead(403, clear).end()
    if (intent?.status !== 'queued') {
      if (res.destroyed) return
      res.writeHead(503, { 'Retry-After': '1' })
      return complete('Sign-out could not be queued. Try again shortly.', 'persistence_failed')
    }
    discussions.closeSession(token)
    sweepLive()
    try {
      await retry(() => access.persistLogout(intent.hash), {
        onBusy() {
          if (!res.destroyed) res.writeHead(202, clear).flushHeaders()
        },
      })
    } catch {
      if (res.destroyed) return
      if (!res.headersSent) res.writeHead(202, clear)
      return complete('Sign-out is pending. This session is blocked and the server will keep retrying.', 'pending')
    }
    sweepLive()
    if (res.destroyed) return
    if (res.headersSent) return complete('Signed out.', 'signed_out')
    if (fromPortal) return res.writeHead(303, { ...clear, Location: '/' }).end()
    res.writeHead(202, clear)
    return complete('Signed out.', 'signed_out')
  }

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', host(req) === portalHost() ? 'strict-origin' : 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    const reject = () => res.writeHead(403).end()
    const token = cookie(req)
    const target = host(req)
    if (target === portalHost()) {
      const accounts = access.accounts
      const profile = () => {
        const subject = access.session(token)
        return subject && accounts.active(subject.user)
      }
      if (req.method === 'GET' && req.url === '/portal.css') {
        return res.writeHead(200, { 'Content-Type': types['.css'] }).end(portalStyles)
      }
      res.setHeader('Content-Type', 'text/html;charset=utf-8')
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; style-src 'self'; connect-src 'self'; form-action 'self' https://*.team.test:" + server.address().port + "; frame-ancestors 'none'",
      )
      if (req.method === 'GET' && req.url === '/') {
        const account = profile()
        return res.end(account ? workspacesPage(account, registry.listSpaces(account.id, portalOrg)) : loginPage())
      }
      if (req.method === 'GET' && (req.url === '/members' || req.url === '/members?disabled=1')) {
        const account = profile()
        const members = account && accounts.listMembers(account.id)
        if (!members) return res.writeHead(403).end(portalProblem(account, 'This area requires an administrator account.'))
        return res.end(membersPage(account, members, req.url.endsWith('?disabled=1')))
      }
      const execution = projectAI.handle(req, res, token, portalOrigin(), profile)
      if (execution) return execution
      const discussion = discussions.handle(req, res, token, portalOrigin(), profile)
      if (discussion) return discussion
      const artifactRoute = /^\/projects\/([a-z0-9_-]{1,64})\/([a-z0-9_-]{1,64})\/artifacts(?:\/(preview|publish|search)|\/([a-f0-9-]{36})\/(view|reference|download|import|import-status|withdraw))?$/.exec(req.url)
      if (artifactRoute) {
        const [, org, project, formAction, id, versionAction] = artifactRoute
        const path = '/projects/' + portalOrg + '/' + project + '/artifacts'
        const action = formAction ?? versionAction
        const unavailable = () => res.writeHead(404).end(projectUnavailable(profile()))
        const versionRead = ['view', 'reference', 'download'].includes(versionAction)
        if (org !== portalOrg || req.method !== (!action || versionRead || action === 'import-status' ? 'GET' : 'POST')) return unavailable()
        if (!action) {
          const board = await retry(() => artifacts.list(token, org, project))
          return board ? res.end(artifactsPage(board, org)) : unavailable()
        }
        if (versionRead) {
          const response = await retry(() => artifacts.version(token, org, project, id, action))
          if (response.status !== 200) return unavailable()
          if (action !== 'download') {
            const reference = action === 'reference' ? portalOrigin() + path + '/' + id + '/view' : undefined
            return res.end(artifactVersionPage(response.details, org, reference))
          }
          return res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8',
            'Content-Disposition': 'attachment; filename="' + response.version.name + '"' }).end(response.version.bytes)
        }
        if (action === 'import' || action === 'import-status') {
          if (action === 'import' && [...(await readForm(req)).keys()].length)
            return res.writeHead(422).end()
          const statusPath = path + '/' + id + '/import-status'
          let response
          try {
            response = action === 'import' ? await retry(() => artifacts.version(token, org, project, id, 'import')) :
              await retry(() => artifacts.importStatus(token, org, project, id))
          } catch {
            response = { status: 503, message: 'Import completion is unconfirmed. Check its status before making another copy.' }
          }
          if (action === 'import' && [200, 201].includes(response.status))
            return res.writeHead(303, { Location: path }).end()
          if (response.status === 503) res.setHeader('Retry-After', '1')
          return res.writeHead(response.status).end(artifactImportPage(response.message, statusPath))
        }
        const fields = await readForm(req)
        if (action === 'search') {
          const query = fields.getAll('q')
          const cursor = fields.getAll('cursor')
          const fieldCount = [...fields.keys()].length
          if (query.length !== 1 || cursor.length > 1 || fieldCount !== query.length + cursor.length)
            return res.writeHead(422).end()
          const match = await retry(() => artifacts.search(token, org, project, query[0], cursor[0] ?? null))
          return match.board ? res.writeHead(match.status).end(artifactsPage(match.board, org, match)) : unavailable()
        }
        const expected = { preview: ['name'], publish: ['preview', 'digest', 'base'] }[formAction] ?? []
        const actual = [...fields.keys()]
        if (actual.length !== expected.length || expected.some((key) => fields.getAll(key).length !== 1))
          return res.writeHead(422).end()
        let response
        if (action === 'preview') {
          const deadline = sqliteRetryDeadline()
          response = await artifacts.preview(token, org, project, fields.get('name'),
            (operation) => retry(operation, { deadline }))
        } else if (action === 'publish') {
          response = await retry(() => artifacts.publish(token, org, project, fields))
        } else {
          response = await retry(() => artifacts.version(token, org, project, id, action))
        }
        if (response.status === 404) return unavailable()
        if (response.status < 300 && action !== 'preview')
          return res.writeHead(303, { Location: path }).end()
        const board = response.board ?? await retry(() => artifacts.list(token, org, project))
        return board ? res.writeHead(response.status).end(artifactsPage(board, org, response)) : unavailable()
      }
      const projectRoute = /^\/projects\/([a-z0-9_-]{1,64})\/([a-z0-9_-]{1,64})(?:\/(members|tasks|open)(?:\/([a-f0-9-]{36}))?)?$/.exec(req.url)
      if (req.url === '/projects' || req.url.startsWith('/projects/')) {
        const [, org, id, action, taskId] = projectRoute ?? []
        const index = req.url === '/projects'
        const missing = () => res.writeHead(404).end(projectUnavailable(profile()))
        if (!index && (org !== portalOrg || (action !== 'tasks' && taskId))) return missing()
        if (req.method === 'GET') {
          if (index) {
            const list = projects.list(token, portalOrg)
            return list ? res.end(projectsPage(list, portalOrg)) : reject()
          }
          const board = !action && projects.view(token, org, id)
          return board ? res.end(projectPage(board, org)) : missing()
        }
        if (req.method !== 'POST' || (!index && !action)) return missing()
        const fields = await readForm(req)
        if (fields.has('org') || fields.has('project')) return res.writeHead(422).end()
        if (action === 'open') {
          if ([...fields.keys()].length) return res.writeHead(422).end()
          const board = projects.view(token, org, id)
          if (!board) return missing()
          const plan = access.plan(token, id, org)
          if (!plan || plan.binding.kind !== 'project')
            return res.writeHead(403).end(portalProblem(board.account, 'This workspace is unavailable for your current account.'))
          return openWorkbench(res, token, board.account, plan, { org, ...board.project })
        }
        const result = index ? projects.create(token, portalOrg, fields) :
          action === 'members' ? await retry(() => projects.change(token, org, id, action, taskId, fields)) :
          projects.change(token, org, id, action, taskId, fields)
        if (result.status === 303) {
          sweepLive()
          return res.writeHead(303, { Location: index ? '/projects' : '/projects/' + portalOrg + '/' + id }).end()
        }
        if (result.status === 404) return missing()
        if (action === 'members' && result.status === 403) {
          return res.writeHead(403).end(portalProblem(null, result.message))
        }
        const current = index ? projects.list(token, portalOrg) : projects.view(token, org, id)
        return res.writeHead(result.status).end(current ?
          index ? projectsPage(current, portalOrg, result.message) : projectPage(current, org, result.message) :
          portalProblem(profile(), result.message))
      }
      if (req.method !== 'POST') return reject()
      const body = await readForm(req)
      if (req.url === '/sessions') {
        const fromPortal = body.get('view') === 'portal'
        if (!logsIn(req, body.get('user'))) {
          return res.writeHead(429, { 'Retry-After': '60' }).end(fromPortal ? loginPage('Too many attempts. Try again in a minute.') : '')
        }
        const sid = access.login(body.get('user'), body.get('password'))
        if (!sid) return fromPortal ? res.writeHead(403).end(loginPage('Sign-in failed. Check your username and password.')) : reject()
        return res.writeHead(303, { 'Set-Cookie': setCookie(sid), Location: '/' }).end()
      }
      if (req.url === '/logout') return signOut(res, token, body.get('view') === 'portal')
      if (req.url === '/invites' || req.url === '/resets') {
        const subject = access.session(token)
        if (!subject) return reject()
        const purpose = req.url === '/invites' ? 'invite' : 'reset'
        const code = accounts.issue(subject.user, purpose, body.get('user'))
        if (!code) return reject()
        return res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code }))
      }
      if (req.url === '/accept-invite' || req.url === '/reset-password') {
        const purpose = req.url === '/accept-invite' ? 'invite' : 'reset'
        const consume = () => accounts.consume(purpose, body.get('code'), body.get('password'))
        const user = purpose === 'reset' ? await retry(consume) : consume()
        if (!user) return reject()
        if (purpose === 'reset') sweepLive()
        return res.writeHead(purpose === 'invite' ? 201 : 202).end()
      }
      if (req.url === '/disable') {
        let user
        try {
          user = await retry(() => {
            const subject = access.session(token)
            return subject && accounts.disable(subject.user, body.get('user'), () =>
              access.session(token)?.user === subject.user)
          })
        } catch (error) {
          if (!isLastProjectLead(error)) throw error
          return res.writeHead(409).end(portalProblem(profile(), 'Assign a second project lead before disabling this account.'))
        }
        if (!user) return reject()
        sweepLive()
        return body.get('view') === 'portal' ?
          res.writeHead(303, { Location: '/members?disabled=1' }).end() : res.writeHead(202).end()
      }
      if (req.url === '/renew') {
        if (!access.renew(token)) return reject()
        sweepLive()
        return res.writeHead(204).end()
      }
      if (req.url === '/open') {
        const account = profile()
        const plan = access.plan(token, body.get('space'), portalOrg)
        if (!account || (body.has('org') && body.get('org') !== portalOrg) || !plan || plan.binding.repoCommit)
          return res.writeHead(403).end(portalProblem(account, 'This workspace is unavailable for your current account.'))
        return openWorkbench(res, token, account, plan)
      }
      const subject = exchange && access.session(token)
      if (subject) {
        const result = await exchange.action(subject.user, req.url, body)
        return res
          .writeHead(result.status, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(result.body))
      }
      return reject()
    }
    const row = registry.route(target)
    if (!row) return reject()
    if (req.method === 'POST' && req.url === '/redeem')
      return redeem(res, row, token, (await readForm(req)).get('ticket'))
    if (req.method !== 'GET' || !admits(token, row)) return reject()
    const file = new URL(req.url, 'https://' + target)
    if (!/^\/(web-index\.html|(?:assets|cmaps|standard_fonts|wasm)\/[\w.\/-]+)$/.test(file.pathname))
      return reject()
    const path = await realpath(resolve(webRoot, '.' + file.pathname))
    if (!path.startsWith(webRoot + '/') || !(await stat(path)).isFile() || !admits(token, row))
      return reject()
    res.setHeader('Content-Type', types[extname(path)] ?? 'application/octet-stream')
    if (file.pathname === '/web-index.html') {
      const bundle = await readFile(path, 'utf8')
      const account = access.accounts.active(row.user)
      if (!account || !admits(token, row)) return reject()
      return res.end(bundle.replace('<title>Orca Web</title>', () => '<title>' + workspaceTitle(account, row) + '</title>'))
    }
    createReadStream(path)
      .on('error', () => res.destroy())
      .pipe(res)
  }

  const server = createServer(tls, (req, res) => {
    handle(req, res).catch((error) => {
      if (res.headersSent) return res.destroy()
      if (isSqliteBusy(error)) {
        const message = 'The team database is busy. This request could not be saved. Try again shortly.'
        res.setHeader('Content-Type', 'text/html;charset=utf-8')
        return res.writeHead(503, { 'Retry-After': '1' }).end(portalProblem(null, message))
      }
      return res.writeHead(403).end()
    })
  })
  function upgrade(req, peer, head) {
    const target = host(req)
    const row = registry.route(target)
    const token = cookie(req)
    const key = req.headers['sec-websocket-key']
    const invalid = !admits(token, row) ? 'lease' :
      req.headers.origin !== 'https://' + target ? 'origin' : null
    if (
      invalid ||
      req.method !== 'GET' ||
      req.url !== '/?orca-client=web' ||
      req.headers.upgrade?.toLowerCase() !== 'websocket' ||
      req.headers['sec-websocket-version'] !== '13' ||
      !/^[a-zA-Z0-9+/]{22}==$/.test(key)
    ) {
      observeUpgrade({ status: 403, reason: invalid ?? 'headers' }, target, req.headers.origin)
      return peer.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    }
    // Only a fixed path and an allowlist of handshake headers reach orcad.
    let fd = openSocket(socketFor(row))
    const release = () => {
      if (fd !== null) closeSync(fd)
      fd = null
    }
    const channel = request({
      socketPath: '/proc/self/fd/' + fd,
      path: req.url,
      agent: false,
      headers: {
        Host: target,
        Origin: req.headers.origin,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    })
    let upstream
    let accepted = false
    let relaying = false
    const pause = () => {
      if (!relaying) return
      peer.unpipe(upstream)
      upstream.unpipe(peer)
      peer.pause()
      upstream.pause()
      relaying = false
    }
    const resume = () => {
      entry.verifiedAt = performance.now()
      if (accepted && !relaying) {
        peer.pipe(upstream).pipe(peer)
        relaying = true
      }
    }
    const drop = () => {
      release()
      live.delete(peer)
      peer.destroy()
      upstream?.destroy()
      channel.destroy()
    }
    const entry = { row, token, drop, pause, resume, verifiedAt: performance.now() }
    live.set(peer, entry)
    peer.on('close', drop).on('error', drop)
    channel.on('error', drop).on('response', drop)
    channel.on('upgrade', (reply, socket, rest) => {
      release()
      upstream = socket
      socket.on('error', drop).on('close', drop)
      try {
        if (!live.has(peer) || !admits(token, row) || reply.statusCode !== 101) return drop()
      } catch {
        return drop()
      }
      observeUpgrade({ status: 101 }, target, req.headers.origin, {
        generation: row.generation,
        acceptDigest: digest(reply.headers['sec-websocket-accept']),
        leasePrefix: digest(token).slice(0, 16),
        peer,
        upstream,
      })
      peer.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' +
          reply.headers['sec-websocket-accept'] +
          '\r\n\r\n',
      )
      if (rest.length) peer.write(rest)
      if (head.length) socket.write(head)
      accepted = true
      resume()
    })
    channel.end()
  }
  server.on('upgrade', (req, peer, head) => {
    try {
      upgrade(req, peer, head)
    } catch {
      peer.destroy()
    }
  })
  function flushLogouts() {
    try {
      access.flushLogouts()
    } catch (error) {
      if (!isSqliteBusy(error)) throw error
    }
  }
  flushLogouts()
  const timer = setInterval(() => {
    if (nextPreviewSweep <= Date.now()) {
      nextPreviewSweep = Date.now() + 1000
      try {
        artifacts.sweepExpiredPreviews()
      } catch (error) {
        if (!isSqliteBusy(error)) console.warn('Artifact preview cleanup deferred')
      }
    }
    if (nextImportSweep <= Date.now()) {
      nextImportSweep = Date.now() + 1000
      try {
        artifacts.reconcileImports()
      } catch (error) {
        if (!isSqliteBusy(error)) console.warn('Artifact import reconciliation deferred')
      }
    }
    try {
      try {
        flushLogouts()
      } finally {
        sweepLive()
      }
    } catch {
      for (const entry of live.values()) entry.drop()
    }
    try {
      access.sweep()
      if (nextCodeSweep <= Date.now()) {
        access.accounts.sweepCodes()
        nextCodeSweep = Date.now() + 60_000
      }
      for (const [key, entry] of rates) if (entry.until <= Date.now()) rates.delete(key)
      for (const row of registry.jobs()) cleanup(row).catch(() => {})
      for (const { host, expires, state } of registry.dueOffers()) {
        const row = registry.route(host)
        if (!row || pairingJobs.has(row.generation)) continue
        const expired = state === 'cleanup' || expires <= Date.now()
        const job = checkOffer(row, registry.offer(row.generation), expired)
          .catch((error) => {
            if (expired && !isSqliteBusy(error)) registry.markOfferCleanup(row.generation, Date.now() + 2000)
          })
          .catch(() => {})
          .finally(() => pairingJobs.delete(row.generation))
        pairingJobs.set(row.generation, job)
      }
    } catch (error) {
      if (!isSqliteBusy(error)) for (const entry of live.values()) entry.drop()
    }
  }, 250).unref()
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  projectAI.start()
  return {
    origin: portalOrigin(),
    live,
    close,
    async downgrade(row) {
      if (row.kind !== 'project') throw Error('expected project workspace')
      await retry(() => {
        registry.role(row.binding, 'reader')
        sweepLive()
      })
      return cleanup(row)
    },
    async retire(row) {
      await retry(() => {
        registry.retire(row.generation)
        sweepLive()
      })
      return cleanup(row)
    },
    async stop() {
      if (!server.listening) return
      clearInterval(timer)
      shutdown.abort()
      discussions.stop()
      for (const entry of live.values()) entry.drop()
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await Promise.all([closed, projectAI.stop()])
      closeStorage()
    },
  }
}
