import { isExecutionId } from '../../packages/orca-adapter/public-chat.mjs'
import { isSqliteBusy } from '../team-api/accounts.mjs'
import { retrySqlite } from './sqlite-retry.mjs'
import { PublicExecution } from '../team-api/public-execution.mjs'
import { threadIdPattern } from '../team-api/threads.mjs'
import { publicExecutionPage } from './public-execution-page.mjs'
import { projectUnavailable } from './portal.mjs'

const suffix = '(?:/(' + threadIdPattern + ')(?:/(confirm|cancel))?)?$'
const apiPath = new RegExp('^/v1/threads/(' + threadIdPattern + ')/ai-runs' + suffix)
const pagePath = new RegExp('^/projects/([a-z0-9_-]{1,64})/([a-z0-9_-]{1,64})/threads/(' + threadIdPattern + ')/ai' + suffix)
const json = (res, status, result) =>
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))

async function fieldsFor(req, origin, type) {
  if (req.headers.origin !== origin || req.headers['content-type']?.split(';')[0] !== type)
    return { status: 403, message: 'Request origin or content type denied.' }
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 1024) {
      req.resume()
      return { status: 413, message: 'Request is too large.' }
    }
    chunks.push(chunk)
  }
  const data = Buffer.concat(chunks).toString('utf8')
  try {
    if (type === 'application/json') {
      const fields = JSON.parse(data)
      if (fields && typeof fields === 'object' && !Array.isArray(fields)) return { fields }
    } else {
      const entries = [...new URLSearchParams(data)]
      const versions = entries.filter(([key]) => key === 'version').map(([, value]) => value)
      const other = entries.filter(([key]) => key !== 'version')
      const fields = Object.fromEntries(other)
      if (other.length === Object.keys(fields).length && !Object.hasOwn(fields, 'versions')) {
        if (versions.length) fields.versions = versions
        return { fields }
      }
    }
  } catch {
    return { status: 422, message: 'Invalid project AI request.' }
  }
  return { status: 422, message: 'Invalid project AI request.' }
}

async function submit(req, token, origin, execution, org, thread, { project, id, action, form } = {}) {
  const parsed = await fieldsFor(req, origin, form ? 'application/x-www-form-urlencoded' : 'application/json')
  if (!parsed.fields) return parsed
  const { fields } = parsed
  if (!id) {
    const sequence = form && /^[1-9][0-9]{0,15}$/.test(fields.sequence) ? Number(fields.sequence) : fields.sequence
    const count = Object.hasOwn(fields, 'versions') ? 2 : 1
    if (Number.isSafeInteger(sequence) && sequence >= 1 && Object.keys(fields).length === count &&
        (count === 1 || execution.canSelectVersions))
      return execution.enqueue(token, org, thread, sequence, project, fields.versions)
    return { status: 422, message: 'Select a public message by sequence.' }
  }
  const { requestId, candidateDigest } = fields
  if (!isExecutionId(requestId) || (action === 'confirm' ?
    typeof candidateDigest !== 'string' || !/^[a-f0-9]{64}$/.test(candidateDigest) || Object.keys(fields).length !== 2 :
    Object.keys(fields).length !== 1)) return { status: 422, message: 'Invalid decision.' }
  return execution.decide(token, org, thread, id, action, requestId, candidateDigest, project)
}

export function publicExecutionRoutes(projects, org, artifacts, options) {
  const execution = new PublicExecution(projects, { ...options, artifacts, persist: retrySqlite })
  let sweep
  const routes = scopedPublicExecutionRoutes(execution, { org })
  return {
    ...routes,
    start() {
      if (options?.consume === false) return
      sweep = setInterval(() => {
        try {
          execution.sweep()
        } catch {
          // A failed database check admits no new runs. The next tick rechecks active authorization.
        }
      }, 100).unref()
    },
    async stop() {
      clearInterval(sweep)
      await execution.stop()
    },
  }
}

export function scopedPublicExecutionRoutes(execution, {
  org, canPublish = true, acceptNewRuns = true, offlineSubstitute = false, realProvider = false, localQwen = false,
} = {}) {
  async function withAvailability(res, operation) {
    try {
      return await operation()
    } catch (error) {
      if (!isSqliteBusy(error)) throw error
      return res.writeHead(503, { 'Retry-After': '1', 'Content-Type': 'text/plain;charset=utf-8' })
        .end('Project AI is temporarily unavailable. Refresh before retrying.')
    }
  }

  async function api(req, res, token, origin, thread, id, action) {
    res.setHeader('Cache-Control', 'no-store')
    let response
    if (req.method === 'GET' && !action) response = await execution.status(token, org, thread, id)
    else if (req.method === 'POST' && (!id || action))
      response = await submit(req, token, origin, execution, org, thread, { id, action })
    else response = { status: 405, message: 'Method unavailable.' }
    const { status, ...result } = response
    return json(res, status, result)
  }

  async function page(req, res, token, origin, profile, slug, project, thread, id, action) {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    const path = '/projects/' + slug + '/' + project + '/threads/' + thread + '/ai'
    let problem
    if (req.method === 'POST' && (!id || action)) {
      problem = await submit(req, token, origin, execution, slug, thread, { project, id, action, form: true })
      if (problem.run) return res.writeHead(303, { Location: path + '/' + problem.run.id }).end()
      if (problem.status === 403) return res.writeHead(403).end(problem.message)
    } else if (req.method !== 'GET' || action) return res.writeHead(405).end()
    const model = await execution.dashboard(token, slug, project, thread, id)
    if (model.status !== 200) return res.writeHead(404).end(projectUnavailable(profile()))
    const message = problem?.status === 409 && action && ['posted', 'cancelled'].includes(model.run?.state) ?
      'A decision is already recorded for this run. The saved outcome is shown below.' : problem?.message
    return res.writeHead(problem?.status ?? 200).end(publicExecutionPage(model, path, message, {
      canPublish, acceptNewRuns, offlineSubstitute, realProvider, localQwen,
    }))
  }

  return {
    handle(req, res, token, origin, profile = () => null) {
      const route = apiPath.exec(req.url)
      if (route) {
        if (!canPublish && route[3] === 'confirm') return json(res, 404, { message: 'Route unavailable.' })
        return withAvailability(res, () => api(req, res, token, origin, ...route.slice(1)))
      }
      const portal = pagePath.exec(req.url)
      if (portal && (org === undefined || portal[1] === org)) {
        if (!canPublish && portal[5] === 'confirm') return res.writeHead(404).end()
        return withAvailability(res, () => page(req, res, token, origin, profile, ...portal.slice(1)))
      }
    },
  }
}
