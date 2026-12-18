import { once } from 'node:events'
import { createServer } from 'node:https'
import { readFile } from 'node:fs/promises'
import { isPublicChatBroker } from '../../packages/orca-adapter/public-chat.mjs'
import { openArtifactWorkerPool, openPortalPool, openPublicAIWorkerPool, openWorkbenchWorkerPool } from '../team-api/postgres/pool.mjs'
import { postgresArtifacts, startArtifactMaintenance } from '../team-api/postgres/artifacts.mjs'
import { postgresPublicExecution, startPostgresPublicAIConsumer } from '../team-api/postgres/public-execution.mjs'
import { scopedPublicExecutionRoutes } from './public-execution-routes.mjs'
import { postgresThreads } from '../team-api/postgres/threads.mjs'
import { scopedThreadRoutes } from './thread-routes.mjs'
import { draftAssistant } from './draft-assistant.mjs'
import { projectCode } from './project-code.mjs'
import { projectText } from './project-text.mjs'
import { artifactRoute } from './postgres-artifacts.mjs'
import { PostgresPortal } from '../team-api/postgres/portal.mjs'
import { postgresInviteRoutes } from './postgres-invites.mjs'
import { cookie, form, setCookie } from './portal-request.mjs'
import { createPostgresWorkbench } from './postgres-workbench.mjs'
import { startWorkbenchProvisioner } from '../team-api/postgres/personal-provision.mjs'
import { startWorkbenchWorker } from '../team-api/postgres/workbench-worker.mjs'
import { launchPage, layout, loginPage, membersPage, portalProblem, projectPage, projectsPage, projectUnavailable } from './portal.mjs'

const projectPath = /^\/projects\/([a-z0-9_-]{1,64})\/([a-f0-9-]{36})(\/(?:members|open|tasks(?:\/([a-f0-9-]{36}))?))?$/
const signedOutCookie = setCookie('') + '; Max-Age=0'
const unavailable = 'The PostgreSQL portal is temporarily unavailable. Check the current state before retrying.'

function allowLogin(rates, req, name) {
  const now = Date.now()
  const ip = req.socket.remoteAddress
  const login = String(name ?? '').toLowerCase().slice(0, 64)
  for (const [key, limit] of [[ip, 60], [ip + '/' + login, 10]]) {
    let rate = rates.get(key)
    if (!rate || rate.until <= now) {
      rate = { until: now + 60000, count: 0 }
      rates.set(key, rate)
    }
    if (++rate.count > limit) return false
  }
  return true
}

export async function startPostgresGateway({ tls, postgres, port }) {
  const { defaultOrg, workbench, discussions, publicExecution } = postgres
  if (publicExecution !== undefined && (!publicExecution || typeof publicExecution !== 'object' ||
      Array.isArray(publicExecution) || !discussions ||
      publicExecution.consume !== undefined && typeof publicExecution.consume !== 'boolean' ||
      publicExecution.acceptNewRuns !== undefined && typeof publicExecution.acceptNewRuns !== 'boolean'))
    throw Error('PostgreSQL public AI requires enabled project discussions and explicit execution configuration')
  if (discussions !== undefined && typeof discussions !== 'boolean')
    throw Error('Explicit PostgreSQL discussion switch must be boolean')
  if (discussions && !postgres.artifacts) throw Error('PostgreSQL discussions require artifact exchange configuration')
  if (workbench !== undefined && (!workbench || typeof workbench.manager !== 'function' ||
      typeof workbench.socketFor !== 'function' || typeof workbench.webRoot !== 'string'))
    throw Error('Explicit PostgreSQL workbench runtime adapter and Web bundle required')
  const adapters = {}
  for (const kind of ['personal', 'project']) {
    const adapter = workbench?.[kind]
    if (adapter === undefined) continue
    if (!adapter || !['ensure', 'manager', 'socketFor'].every((name) => typeof adapter[name] === 'function'))
      throw Error('Explicit local ' + kind + ' runtime provisioner required')
    adapters[kind] = adapter
  }
  if (!/^[a-z0-9_-]{1,64}$/.test(defaultOrg ?? '')) throw Error('PostgreSQL portal requires a default organization slug')
  const styles = await readFile(new URL('./portal.css', import.meta.url))
  const pool = await openPortalPool(postgres)
  try {
    return await listen({ tls, pool, port, styles, defaultOrg, postgres, workbench, adapters })
  } catch (error) {
    await pool.end()
    throw error
  }
}

async function listen({ tls, pool, port, styles, defaultOrg, postgres, workbench, adapters }) {
  const store = new PostgresPortal(pool)
  const code = postgres.projectGit
  const recovery = postgres.accountRecovery === true
  const invitations = await postgresInviteRoutes(pool, recovery)
  const rates = new Map()
  let routes
  let stopWorker
  let pairPool
  let artifactService
  let assistant
  let stopArtifacts
  let stopProvisioner
  let discussionRoutes
  let publicAIRoutes
  let acceptNewRuns = false
  let publicAIConsumer
  let publicAIPool
  let discussionPool
  let discussionSweep
  const { personal, project: projectRuntime } = adapters
  const selectAdapter = (row) => {
    if (!row.provisioned) return workbench
    const adapter = adapters[row.provisioned]
    if (!adapter) throw Error('Runtime controller unavailable')
    return adapter
  }
  const manager = (action, row, options) => selectAdapter(row).manager(action, row, options)
  const portalHost = () => 'portal.team.test:' + server.address().port
  const portalOrigin = () => 'https://' + portalHost()
  const page = (res, status, html) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.writeHead(status).end(html)
  }
  const denied = (res) => page(res, 403, portalProblem(null, 'Your current account cannot perform this action.'))
  const redirect = (res, location, headers = {}) => res.writeHead(303, { Location: location, ...headers }).end()
  function preparing(res, account, action, title, section, blocked) {
    res.setHeader('Retry-After', '2')
    return page(res, 202, layout(title, `<section class="panel narrow">
      <h1>${title}</h1><p role="status">${({source:'Pinned source unavailable.', volume:'Work and state volumes are not ready.', address:'Instance address unavailable.'})[blocked] ?? 'Your workbench is being prepared.'}</p>
      <form method="post" action="${action}"><button>Check workbench</button></form>
    </section>`, account, section))
  }

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'strict-origin')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'")
    const target = routes?.authority(req)
    if (target) return routes.handle(req, res, target)
    if (req.headers.host !== portalHost() || req.socket.servername !== 'portal.team.test') return denied(res)
    if (routes) res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; form-action 'self' " +
      "https://*.team.test:" + server.address().port + "; frame-ancestors 'none'")
    const token = cookie(req)
    if (req.method === 'GET' && req.url === '/portal.css')
      return res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' }).end(styles)
    if (req.method === 'GET' && (req.url === '/' || req.url === '/projects')) {
      const workspaces = !!routes && req.url === '/'
      const model = await store.listing(token, workspaces)
      if (!model) return req.url === '/' ? page(res, 200, loginPage('', defaultOrg, !!invitations)) : denied(res)
      return page(res, 200, projectsPage({ ...model, recovery, personal: model.personal || !!personal, canCreate: req.url === '/projects' && model.account.admin, workspaces }, model.account.slug))
    }
    if (req.method === 'POST' && req.url === '/projects') {
      const fields = await form(req, portalOrigin())
      const status = await store.createProject(token, fields)
      if (status === 303) return redirect(res, '/projects')
      if (!status || status === 403) return denied(res)
      return page(res, status, portalProblem(null, status === 409 ?
        'This request was already used. Reload the projects page.' : 'Enter a project title and an active team username for its lead.'))
    }
    if (req.method === 'POST' && req.url === '/sessions') {
      const fields = await form(req, portalOrigin())
      if (!allowLogin(rates, req, fields.get('user'))) {
        res.setHeader('Retry-After', '60')
        return page(res, 429, loginPage('Too many attempts. Try again in a minute.', defaultOrg, !!invitations))
      }
      const sid = await store.login(fields.get('org') ?? defaultOrg, fields.get('user'), fields.get('password'))
      return sid ? redirect(res, '/', { 'Set-Cookie': setCookie(sid) }) :
        page(res, 403, loginPage('Sign-in failed. Check your organization, username and password.', defaultOrg, !!invitations))
    }
    if (invitations && await invitations(req, res, { token, origin: portalOrigin(), page, denied, redirect,
      limit: () => allowLogin(rates, req, '__invitation__') }) !== false) return
    if (req.method === 'POST' && req.url === '/logout') {
      await form(req, portalOrigin())
      await store.logout(token)
      discussionRoutes?.closeSession(token)
      return redirect(res, '/', { 'Set-Cookie': signedOutCookie })
    }

    if (routes && req.method === 'POST' && req.url === '/open') {
      if ((await form(req, portalOrigin())).size) return denied(res)
      const issued = await store.openWorkbench(token, null, null, server.address().port)
      if (!issued) return denied(res)
      if (issued.host) return page(res, 200, launchPage(issued.account, { kind: 'personal' }, issued))
      if (!personal) return page(res, 409, portalProblem(issued.account, 'Your personal workbench is not ready.'))
      const intent = await store.reservePersonal(token, server.address().port)
      if (!intent) return denied(res)
      return preparing(res, intent.account, '/open', 'Personal workspace', 'spaces')
    }

    const execution = publicAIRoutes?.handle(req, res, token, portalOrigin())
    if (execution) return execution
    const discussion = discussionRoutes?.handle(req, res, token, portalOrigin())
    if (discussion) return discussion
    if (await projectCode(req, res, token, portalOrigin(), artifactService, code, page, redirect) !== false) return
    if (projectRuntime && artifactService && await projectText(req, res, token, portalOrigin(), artifactService, manager, page, redirect, assistant, postgres.toolProject) !== false) return
    if (artifactService && await artifactRoute(req, res, token, portalOrigin(), artifactService, page) !== false) return
    const project = projectPath.exec(req.url)
    if (project && req.method === 'GET' && !project[3]) {
      const model = await store.project(token, project[1], project[2], routes ? server.address().port : null, !!projectRuntime, !!code)
      return model ? page(res, 200, projectPage({ ...model, codeEnabled: !!code, projectLinks: !!discussionRoutes, artifactLink: !!artifactService, privateQwen: !!assistant, workspaceModels: postgres.toolProject === model.project.id, manageSubscriptions: !!postgres.subscriptionOwner && model.account.actor === postgres.subscriptionOwner && model.role === 'lead' }, model.account.slug)) :
        page(res, 404, projectUnavailable(null))
    }
    if (project?.[3] === '/open' && req.method === 'POST' && routes) {
      if ((await form(req, portalOrigin())).size) return denied(res)
      const model = await store.project(token, project[1], project[2])
      if (!model || model.role === 'reader') return denied(res)
      // No generic pairing, WebSocket or provider access for project code.
      if (projectRuntime && artifactService && model.project.generation)
        return redirect(res, '/projects/' + project[1] + '/' + project[2] + '/workbench/' + model.project.generation)
      if (projectRuntime) {
        const intent = await store.reserveProject(token, project[1], project[2], server.address().port)
        if (!intent || intent.status === 404) return page(res, 404, projectUnavailable(null))
        if (intent.status === 403) return denied(res)
        if (intent.status === 202) return preparing(res, intent.account,
          '/projects/' + project[1] + '/' + project[2] + '/open', 'Project workbench', 'projects', intent.blocked)
      }
      return page(res, 409, portalProblem(model.account, 'This workbench is not ready for your current account.'))
    }
    const link = /^\/projects\/([a-z0-9_-]{1,64})\/([a-f0-9-]{36})\/tasks\/([a-f0-9-]{36})\/link$/.exec(req.url)
    if (link && req.method === 'POST') {
      const status = await store.linkTask(token, link[1], link[2], link[3], await form(req, portalOrigin()))
      if (status === 303) return redirect(res, '/projects/' + link[1] + '/' + link[2])
      return page(res, status ?? 403, portalProblem(null, 'Task, membership or target changed. Reload the board.'))
    }
    if (project?.[3]?.startsWith('/tasks') && req.method === 'POST') {
      const fields = await form(req, portalOrigin())
      const path = '/projects/' + project[1] + '/' + project[2]
      const status = await store.changeTask(token, project[1], project[2], project[4] ?? null, fields)
      if (status === 303) return redirect(res, path)
      if (!status || status === 404) return page(res, 404, projectUnavailable(null))
      if (status === 403) return denied(res)
      const message = status === 409 ? 'The task or request has changed. Reload the project.' :
        'Enter a valid task title and status and choose an active collaborator or lead in this project.'
      const model = await store.project(token, project[1], project[2], routes ? server.address().port : null, !!projectRuntime)
      return model ? page(res, status, projectPage({ ...model, codeEnabled: !!code, projectLinks: !!discussionRoutes, artifactLink: !!artifactService, privateQwen: !!assistant, workspaceModels: postgres.toolProject === model.project.id, manageSubscriptions: !!postgres.subscriptionOwner && model.account.actor === postgres.subscriptionOwner && model.role === 'lead' }, model.account.slug, message)) :
        page(res, 404, projectUnavailable(null))
    }
    if (project?.[3] === '/members' && req.method === 'POST') {
      const fields = await form(req, portalOrigin())
      const status = await store.changeMember(token, project[1], project[2], fields)
      if (status === 303) return redirect(res, '/projects/' + project[1] + '/' + project[2])
      if (status === 404 || status === null) return page(res, 404, projectUnavailable(null))
      if (status === 403) return denied(res)
      return page(res, status, portalProblem(null, status === 409 ?
        'Membership has changed or the project needs an active lead. Reload the project.' : 'Submit a valid member and role.'))
    }

    if (req.method === 'GET' && (req.url === '/members' || req.url === '/members?disabled=1')) {
      const model = await store.members(token, recovery)
      return model ? page(res, 200, membersPage(model.account, model.members, req.url.includes('?'),
        'Disabling a member revokes their sessions and workbench access in this organization.', !!invitations)) : denied(res)
    }
    if (req.method === 'POST' && req.url === '/disable') {
      const fields = await form(req, portalOrigin())
      const status = await store.disable(token, fields.get('user'), recovery ? fields.get('actor') : undefined)
      if (status === 303) return redirect(res, '/members?disabled=1')
      if (!status || status === 403) return denied(res)
      return page(res, status, portalProblem(null, status === 409 ?
        'Assign a second lead for this member’s projects before disabling the account.' : 'Choose an active member.'))
    }

    return page(res, 501, portalProblem(null, 'This route is unavailable in PostgreSQL mode.'))
  }

  const server = createServer(tls, (req, res) => {
    handle(req, res).catch((error) => {
      if (res.destroyed) return
      if (res.headersSent) return res.destroy()
      if (error.message === 'origin') return denied(res)
      if (error.message === 'size') return page(res, 413, portalProblem(null, 'The submitted form is too large.'))
      res.setHeader('Retry-After', '1')
      return page(res, 503, portalProblem(null, unavailable))
    })
  })
  server.on('upgrade', (req, socket, head) => {
    if (routes) return void routes.upgrade(req, socket, head).catch(() => socket.destroy())
    socket.end('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  })
  if (workbench) {
    const workerPool = await openWorkbenchWorkerPool(postgres, workbench.workerPassword)
    let provisionPool
    try {
      const provisionKinds = Object.keys(adapters).length
      if (provisionKinds)
        provisionPool = await openWorkbenchWorkerPool(postgres, workbench.workerPassword, { provisionKinds })
      const pairLimit = 2
      pairPool = await openPortalPool({ ...postgres, maxConnections: pairLimit }, { pairing: true })
      routes = await createPostgresWorkbench({ pool, pairPool, pairLimit, manager, socketFor: (row) => selectAdapter(row).socketFor(row),
        versionFor: row => selectAdapter(row).versionFor(row), webRoot: workbench.webRoot, portalOrigin, port: () => server.address().port })
      stopWorker = startWorkbenchWorker(workerPool, manager)
      if (provisionPool) stopProvisioner = startWorkbenchProvisioner(provisionPool, adapters)
    } catch (error) {
      await pairPool?.end()
      await provisionPool?.end()
      await workerPool.end()
      throw error
    }
  }
  try {
    if (postgres.artifacts !== undefined) {
      if (!postgres.artifacts) throw Error('Explicit artifact exchange roots required')
      artifactService = await postgresArtifacts(pool, postgres.artifacts)
      const artifactPool = await openArtifactWorkerPool(postgres, postgres.artifacts.workerPassword)
      stopArtifacts = startArtifactMaintenance(artifactPool, artifactService.files)
    }
    if (code !== undefined) {
      if (!projectRuntime || !artifactService || typeof code !== 'string' || !code.startsWith('/') || !code.endsWith('/git.sock'))
        throw Error('Code delivery requires a private Git broker and project workbenches')
      const { rows: [schema] } = await pool.query(`SELECT to_regclass('team.code_requests') IS NOT NULL AND
        to_regprocedure('team.code_receipt(uuid,uuid,text)') IS NOT NULL AS ready`)
      if (!schema.ready) throw Error('Code delivery needs the R2 repository schema')
    }
    if (postgres.memberQwen !== undefined) {
      if (!projectRuntime || !artifactService || typeof postgres.memberQwen !== 'string' ||
          !postgres.memberQwen.startsWith('/') || !postgres.memberQwen.endsWith('/inference.sock'))
        throw Error('Private Qwen needs an explicit local socket and project workbenches')
      assistant = draftAssistant(postgres.memberQwen)
    }
    if (postgres.publicExecution) {
      // A gateway with no local consumer or broker only admits work when explicitly
      // configured to enqueue for another worker.
      const { consume = true, broker } = postgres.publicExecution
      acceptNewRuns = postgres.publicExecution.acceptNewRuns ?? (consume || isPublicChatBroker(broker))
      const execution = await postgresPublicExecution(pool, { acceptNewRuns, intakeReady: postgres.publicExecution.intakeReady })
      publicAIRoutes = scopedPublicExecutionRoutes(execution, { canPublish: execution.canPublish, acceptNewRuns,
        offlineSubstitute: postgres.publicExecution.offlineSubstitute === true, realProvider: postgres.publicExecution.realProvider === true,
        localQwen: postgres.publicExecution.localQwen === true })
      if (consume) {
        publicAIPool = await openPublicAIWorkerPool(postgres, postgres.publicExecution.workerPassword)
        publicAIConsumer = await startPostgresPublicAIConsumer(publicAIPool, broker)
      }
    }
    if (postgres.discussions) {
      const deliveryLimit = 8
      discussionPool = await openPortalPool({ ...postgres, maxConnections: deliveryLimit }, { discussions: true })
      const threads = await postgresThreads(pool, discussionPool)
      discussionRoutes = await scopedThreadRoutes(threads, artifactService, { deliveryLimit, aiLink: !!publicAIRoutes, acceptNewRuns })
    }
    server.listen(port, '127.0.0.1')
    await once(server, 'listening')
    if (discussionRoutes) discussionSweep = setInterval(discussionRoutes.sweep, 200).unref()
  } catch (error) {
    clearInterval(discussionSweep)
    await assistant?.stop()
    await publicAIConsumer?.stop()
    await publicAIPool?.end()
    await discussionRoutes?.stop()
    await discussionPool?.end()
    const redemptions = routes?.stop()
    await stopArtifacts?.()
    await stopProvisioner?.()
    await stopWorker?.()
    await redemptions
    await pairPool?.end()
    throw error
  }
  const reapRates = setInterval(() => {
    for (const [key, rate] of rates) if (rate.until <= Date.now()) rates.delete(key)
  }, 60000).unref()
  let stopping
  return {
    origin: portalOrigin(),
    stop() {
      stopping ??= (async () => {
        clearInterval(reapRates)
        clearInterval(discussionSweep)
        const discussionDelivery = discussionRoutes?.stop()
        const stoppedAssistant = assistant?.stop()
        const stoppedExecution = publicAIConsumer?.stop()
        const closed = once(server, 'close')
        server.close()
        const redemptions = routes?.stop()
        server.closeAllConnections()
        await closed
        await stopArtifacts?.()
        await stopProvisioner?.()
        await stopWorker?.()
        await redemptions
        await pairPool?.end()
        await discussionDelivery
        await discussionPool?.end()
        await stoppedAssistant
        await stoppedExecution
        await publicAIPool?.end()
        await pool.end()
      })()
      return stopping
    },
  }
}
