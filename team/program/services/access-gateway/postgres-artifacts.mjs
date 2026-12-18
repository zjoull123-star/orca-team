import { form } from './portal-request.mjs'
import { artifactAttachmentPage, artifactImportPage, artifactsPage, artifactVersionPage, projectUnavailable } from './portal.mjs'

const route = /^\/projects\/([a-z0-9_-]{1,64})\/([a-f0-9-]{36})\/artifacts(?:\/(preview|publish|search|attachments(?:\/(?:search|select))?)|\/([a-f0-9-]{36})\/(view|reference|download|import|import-status|withdraw))?$/
const writeFields = { preview: ['name'], publish: ['preview', 'digest', 'base'] }

export async function artifactRoute(req, res, token, origin, service, page) {
  const match = route.exec(req.url)
  if (!match) return false
  const [, org, project, op, id, versionOp] = match
  const action = op ?? versionOp
  const path = '/projects/' + org + '/' + project + '/artifacts'
  const reading = ['view', 'reference', 'download'].includes(action)
  const write = action && !reading && action !== 'import-status' && action !== 'attachments'
  const unavailable = () => page(res, 404, projectUnavailable(null))
  if (req.method !== (write ? 'POST' : 'GET')) return unavailable()
  if (reading) {
    const response = await service.version(token, org, project, id, action)
    if (response.status !== 200) return unavailable()
    if (action === 'download') return res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': 'attachment; filename="' + response.version.name + '"' }).end(response.version.bytes)
    const reference = action === 'reference' ? path + '/' + id + '/view' : undefined
    return page(res, 200, artifactVersionPage(response.details, org, reference))
  }

  if (action === 'search' || action?.startsWith('attachments')) {
    const attachment = action !== 'search'
    const choosing = action === 'attachments/select'
    const opened = action === 'attachments'
    const fields = opened ? new URLSearchParams({ q: '' }) : await form(req, origin)
    const queries = fields.getAll('q')
    const cursors = fields.getAll('cursor')
    const selected = fields.getAll('selected')
    if (queries.length !== 1 || cursors.length > (choosing ? 0 : 1) ||
        fields.size !== queries.length + cursors.length + (attachment ? selected.length : 0))
      return res.writeHead(422).end()
    const response = await service.search(token, org, project, queries[0], cursors[0] ?? null, {
      action: !attachment ? 'search' : choosing ? 'attachment_select' : 'attachment_search',
      attachment, selected,
    })
    if (!response.board) return page(res, response.status, projectUnavailable(null))
    if (attachment) return page(res, response.status, artifactAttachmentPage(response.board, org, response))
    return page(res, response.status, artifactsPage(response.board, org, response))
  }

  let fields
  if (write) {
    fields = await form(req, origin)
    const expected = writeFields[action] ?? []
    if (fields.size !== expected.length || expected.some((name) => fields.getAll(name).length !== 1))
      return res.writeHead(422).end()
  }
  if (action === 'import' || action === 'import-status') {
    let response
    try {
      response = action === 'import' ? await service.import(token, org, project, id) :
        await service.importStatus(token, org, project, id)
    } catch {
      response = { status: 503, message: 'Import completion is unconfirmed. Check its status before making another copy.' }
    }
    if (response.status === 404 && !response.message.startsWith('No import')) return unavailable()
    if (action === 'import' && [200, 201].includes(response.status))
      return res.writeHead(303, { Location: path }).end()
    if ([202, 503].includes(response.status)) res.setHeader('Retry-After', '2')
    return page(res, response.status, artifactImportPage(response.message, path + '/' + id + '/import-status'))
  }

  let response
  if (action === 'preview') response = await service.preview(token, org, project, fields.get('name'))
  if (action === 'publish') response = await service.publish(token, org, project, fields)
  if (action === 'withdraw') response = await service.version(token, org, project, id, action)
  if (response?.status === 404) return unavailable()
  if (response?.status < 300 && action !== 'preview') return res.writeHead(303, { Location: path }).end()
  const listing = await service.list(token, org, project)
  return listing.board ? page(res, response?.status ?? 200, artifactsPage(listing.board, org, response)) : unavailable()
}
