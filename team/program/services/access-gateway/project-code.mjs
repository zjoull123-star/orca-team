import { connect } from 'node:net'
import { readArtifactText } from '../team-api/artifact-content.mjs'
import { limit, sha } from '../team-api/exchange.mjs'
import { escape, field, layout, projectUnavailable } from './portal.mjs'
import { form } from './portal-request.mjs'

const route = /^\/projects\/([a-z0-9_-]{1,64})\/([a-f0-9-]{36})\/tasks\/([a-f0-9-]{36})\/code(?:\/([a-f0-9-]{36}))?$/
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const start = ['revision', 'generation', 'base', 'filename']
const decision = ['id', 'head', 'diff', 'note']
const inputs = new Map(Object.entries({
  read: start, preview: [...start, 'text'], push: ['id', 'head', 'diff'],
  approve: decision, reject: decision, withdraw: ['id', 'head', 'diff'], receipt: ['id'],
}))
const messages = {
  403: 'Your role or workbench does not allow this operation.',
  409: 'The task, permission, review or Git branch changed. Reopen the task before continuing.',
  422: 'Check the path, review note and file. Use a changed UTF-8 text file up to 64 KiB without sensitive content.',
  429: 'Too many pending previews. Wait for an existing preview to expire.',
  503: 'Git is unavailable or the receipt is uncertain. Check the recorded request before trying again.',
}
const refused = { status: 403 }
const stale = { status: 409 }
const missing = { status: 404 }
const invalid = { status: 422 }
const accepted = id => ({ status: 303, id })
const branch = r => 'tasks/' + r.task + '/' + r.author + '/' + r.id
const states = { pushing: 'Push pending', open: 'Awaiting review', merging: 'Merge pending',
  merged: 'Merged', rejected: 'Changes requested', abandoned: 'Closed' }

function checkText(value, size = limit) {
  if (typeof value !== 'string' || !value.isWellFormed() || Buffer.byteLength(value) > size) return false
  try { return readArtifactText(Buffer.from(value)) === value } catch { return false }
}

// One bounded, non-retried request. No cookie, credentials, user repo or remote URL.
function git(socket, payload) {
  return new Promise(resolve => {
    const channel = connect(socket)
    const timer = setTimeout(() => channel.destroy(), 8000)
    const pieces = []
    let size = 0
    channel.once('connect', () => channel.write(JSON.stringify({ ...payload, until: Date.now() + 6000 }) + '\n'))
    channel.on('data', chunk => {
      size += chunk.length
      if (size > 1_400_000) return channel.destroy()
      pieces.push(chunk)
    })
    channel.once('end', () => {
      try {
        const value = JSON.parse(Buffer.concat(pieces))
        if ([200, 403, 409, 422, 429, 503].includes(value.status)) resolve(value)
      } catch {}
    })
    channel.once('error', () => channel.destroy())
    channel.once('close', () => { clearTimeout(timer); resolve({ status: 503 }) })
  })
}

const hidden = values => Object.entries(values).map(([k, v]) => field(k, v)).join('')
const boardPath = path => path.split('/tasks/')[0]
const formFor = (path, action, fields, button, body = '', style = '') => `
  <form class="stack" method="post" action="${path}">
    ${field('action', action)}${hidden(fields)}${body}
    <div><button class="${style}">${button}</button></div>
  </form>`
function screen(x, body) {
  const { task, path, account, remote } = x
  return { status: 200, html: layout('Code delivery', `
    <header class="intro">
      <a href="${boardPath(path)}">Project board</a> · <a href="${path}">Code delivery</a>
      <h1>${escape(task.title)}</h1><p>Managed Git · main <code>${remote.tip}</code></p>
    </header>${body}`, account, 'projects') }
}
function overview(x, history) {
  const { path, task, ctx, remote, canEdit } = x
  const active = history.some(row => ['open', 'pushing', 'merging'].includes(row.state))
  const file = formFor(path, 'read', { base: remote.tip, generation: ctx.generation, revision: task.version },
    'Open file', `<label>Repository path<input name="filename" placeholder="src/example.ts" maxlength="220" required></label>`)
  return screen(x, `<section class="panel stack">
    <h2>Propose a change</h2>
    ${remote.pending ? '<p>Check the pending Git receipt before starting another write.</p>' :
      active ? '<p>Resolve the current request first.</p>' :
      !canEdit ? '<p>The assigned collaborator needs an open project workbench and an unfinished task to propose changes.</p>' :
      `<p>Edit one file from the current main branch or add a new text file. Private drafts and credentials stay out of Git.</p>${file}`}
    </section>
    <section class="project-section stack"><h2>Merge requests</h2>
    ${history.map(r => `<article class="panel">
      <a href="${path}/${r.id}">${escape(r.filename)} · ${states[r.state]}</a>
      <p>${escape(r.name)} · <code>${r.state === 'merged' ? r.result : r.head}</code></p>
    </article>`).join('') || '<p>No requests yet.</p>'}</section>`)
}
function editor(x, file, name) {
  return screen(x, `<section class="panel stack"><h2>${file.exists ? 'Edit' : 'Add'} ${escape(name)}</h2>
    ${formFor(x.path, 'preview', { base: x.remote.tip, revision: x.task.version, generation: x.ctx.generation, filename: name },
      'Preview Git diff', `<label>File contents · UTF-8, up to 64 KiB
      <textarea spellcheck="false" class="code-edit" rows="14" name="text">\n${escape(file.text)}</textarea></label>`)}
    <p>Preview is private. Only a confirmed push opens a merge request.</p></section>`)
}
function preview(x, result) {
  const { row, diff } = result
  return screen(x, `<section class="panel stack"><h2>Private preview · ${escape(row.filename)}</h2>
    <p>Task branch <code>${branch(row)}</code></p><p>Proposed commit <code>${row.head}</code></p>
    <pre>${escape(diff)}</pre>
    <p>The preview expires in 10 minutes. Pushing sends this change to the managed repository for lead review.</p>
    ${formFor(x.path, 'push', { id: row.id, head: row.head, diff: row.diff_hash }, 'Push branch and request review')}
    <a href="${x.path}">Cancel</a></section>`)
}
function detail(x, row, diff) {
  const { path, ctx, account, remote } = x
  const pending = row.state === 'pushing' || row.state === 'merging'
  const mine = row.author === account.actor
  const live = row.base === remote.tip && row.task_version === x.task.version && !remote.pending
  const approval = { id: row.id, head: row.head, diff: row.diff_hash }
  const review = row.state === 'open' && ctx.lead && !mine
  return screen(x, `<section class="panel stack">
    <h2>${states[row.state]} · ${escape(row.filename)}</h2>
    <p>${escape(row.name)} · <code>${branch(row)}</code></p>
    <p>Base <code>${row.base}</code></p><p>Branch commit <code>${row.head}</code></p>
    ${row.note ? `<p>Reviewed by ${escape(row.lead_name)} · ${escape(row.note)}</p>` : ''}
    ${row.state === 'merged' ? `<p>Merge commit <code>${row.result}</code></p>` : ''}
    ${diff ? `<pre>${escape(diff)}</pre>` : ''}
    ${pending ? `<p>Reconcile with Git. This checks the original operation without another push or merge.</p>
       ${formFor(path, 'receipt', { id: row.id }, 'Check Git receipt')}` : ''}
    ${row.state === 'open' && !live ? '<p role="alert">The task or main branch changed, or a write is pending. Resolve the previous change first.</p>' : ''}
    ${row.state === 'open' && mine ? formFor(path, 'withdraw', approval, 'Withdraw request', '', 'secondary') : ''}
    ${review ? `<form method="post" action="${path}" class="stack">
      ${hidden(approval)}
      <label>Review note<textarea name="note" maxlength="500" required></textarea></label>
      <div class="actions">
        ${live && diff ? '<button name="action" value="approve">Approve and merge</button>' : ''}
        <button class="secondary" name="action" value="reject">Request changes</button>
      </div>
    </form>` : ''}
    </section>`)
}

function safeRow(r) {
  const { id, task, author, generation, member_version, task_version, filename, base, head, diff_hash, state, reviewer, result } = r
  return { id, task, author, generation, member_version, task_version, filename, base, head, diff_hash, state, reviewer, result }
}

// A branch is never published twice. If the PG commit or Git reply is uncertain,
// the only follow-up is an explicitly requested comparison with the original refs.
async function finish(x, row, reconcile) {
  const { client, project, account, ctx } = x
  if (!['pushing', 'merging'].includes(row.state)) return stale
  if (reconcile) {
    if (!ctx.lead && (row.author !== account.actor || ctx.generation !== row.generation)) return refused
  } else {
    const check = await client.query('SELECT team.code_admit($1,$2) AS ok', [project, row.id])
    if (!check.rows[0].ok) return refused
  }
  const result = await x.call(reconcile ? 'receipt' : 'write', { row: safeRow(row) })
  if (result.status !== 200) return { status: result.status }
  const want = row.state === 'pushing' ? row.head : row.result
  if (result.object !== want && !(reconcile && result.object === null)) return stale
  const saved = await client.query('SELECT team.code_receipt($1,$2,$3) AS ok', [project, row.id, result.object])
  return saved.rows[0].ok ? accepted(row.id) : stale
}

async function handle(x, action, data, row) {
  const { project, task, client, account, ctx, canEdit, remote } = x
  if (action === 'write') return row ? finish(x, row, false) : refused
  if (action === 'receipt') return row ? finish(x, row, true) : missing
  if (action === 'read' || action === 'preview') {
    if (!canEdit || ctx.generation !== data.generation) return refused
    if (remote.pending || data.base !== remote.tip || data.revision !== task.version) return stale
    if (!checkText(data.filename, 220)) return invalid
    if (action === 'read') {
      const file = await x.call('read', { filename: data.filename })
      if (file.status !== 200) return file
      return checkText(file.text) ? editor(x, file, data.filename) : invalid
    }
    const text = data.text.replaceAll('\r\n', '\n')
    if (!checkText(text)) return invalid
    const result = await x.call('preview', { generation: ctx.generation, memberVersion: ctx.member_version,
      revision: task.version, filename: data.filename, text })
    if (result.status !== 200) return result
    return checkText(result.diff, 196608) && sha(result.diff) === result.row.diff_hash ? preview(x, result) : invalid
  }
  if (action === 'push') {
    if (!canEdit) return refused
    if (row) return row.author === account.actor && row.head === data.head && row.diff_hash === data.diff ? accepted(row.id) : stale
    if (remote.pending) return stale
    const result = await x.call('intent', { id: data.id })
    if (result.status !== 200) return result
    const r = result.row
    if (r.id !== data.id || r.head !== data.head || r.diff_hash !== data.diff || r.base !== remote.tip ||
        r.author !== account.actor || r.task !== task.id || r.task_version !== task.version ||
        r.generation !== ctx.generation || r.member_version !== ctx.member_version) return stale
    const created = await client.query('SELECT team.code_push_intent($1,$2,$3,$4,$5,$6,$7,$8,$9) AS ok',
      [project, task.id, r.id, task.version, ctx.generation, r.base, r.head, r.filename, r.diff_hash])
    return created.rows[0].ok ? { write: r.id } : stale
  }
  if (!row) return missing
  if (action === 'detail') {
    if (!['open','merged','rejected'].includes(row.state)) return detail(x, row)
    const result = await x.call('diff', { row: safeRow(row) })
    if (result.status !== 200) return result
    return checkText(result.diff, 196608) && sha(result.diff) === row.diff_hash ? detail(x, row, result.diff) : invalid
  }
  if (row.state !== 'open' || row.head !== data.head || row.diff_hash !== data.diff) return stale
  const mine = row.author === account.actor
  if (action === 'withdraw' ? !mine : mine || !ctx.lead) return refused
  const note = data.note?.trim() ?? ''
  if (action !== 'withdraw' && (!note || !checkText(note, 1024))) return invalid
  let result = null
  if (action === 'approve') {
    if (remote.pending || remote.tip !== row.base || row.task_version !== task.version) return stale
    const prepared = await x.call('prepare-merge', { row: safeRow(row) })
    if (prepared.status !== 200) return prepared
    result = prepared.result
  }
  const saved = await client.query('SELECT team.code_decide($1,$2,$3,$4,$5,$6,$7) AS ok',
    [project, row.id, row.head, row.diff_hash, action, note, result])
  if (!saved.rows[0].ok) return stale
  return action === 'approve' ? { write: row.id } : accepted(row.id)
}

export async function projectCode(req, res, token, origin, service, socket, page, redirect) {
  const match = route.exec(req.url)
  if (!match) return false
  if (!socket || !service) return page(res, 404, projectUnavailable(null))
  const [, slug, project, taskId, selected] = match
  if (![project, taskId, selected ?? project].every(v => uuid.test(v))) return page(res, 404, projectUnavailable(null))
  const path = '/projects/' + slug + '/' + project + '/tasks/' + taskId + '/code'
  let action = selected ? 'detail' : 'list'
  let data = {}
  if (req.method === 'POST' && !selected) {
    const values = await form(req, origin, 400000, true)
    action = values.get('action')
    const required = inputs.get(action)
    if (!required || values.size !== required.length + 1 || required.some(k => values.getAll(k).length !== 1))
      return res.writeHead(422).end()
    data = Object.fromEntries(values)
    if (required.includes('id') && !uuid.test(data.id)) return res.writeHead(422).end()
  } else if (req.method !== 'GET') return res.writeHead(405).end()

  // Both passes enter the normal organization lock and re-open the portal identity.
  const run = (step, id) => service.run(token, slug, project, null, async (client, ctx, account) => {
    if (ctx.role !== 'writer') return refused
    const { rows: [remote] } = await client.query('SELECT * FROM team.code_remote($1)', [project])
    if (!remote) return missing
    const { rows: [task] } = await client.query(`SELECT id,title,assignee,state,version FROM team.project_tasks
      WHERE org=$1 AND project=$2 AND id=$3`, [account.org, project, taskId])
    if (!task) return missing
    const call = (op, args) => git(socket, { ...args, ...remote, action: op,
      org: account.org, actor: account.actor, project, task: taskId })
    const canEdit = !!ctx.generation && task.assignee === account.actor && task.state !== 'done'
    const x = { account, project, path, ctx, client, task, remote, call, canEdit }
    let rows = []
    if (id || step === 'list') {
      const query = await client.query(`SELECT r.*,coalesce(a.name,'Former member') AS name,
          coalesce(b.name,'Former lead') AS lead_name FROM team.code_requests r
        LEFT JOIN team.portal_directory($2) a ON a.actor=r.author
        LEFT JOIN team.portal_directory($2) b ON b.actor=r.reviewer
        WHERE r.org=$1 AND r.project=$2 AND r.task=$3 AND ($4::uuid IS NULL OR r.id=$4)
        ORDER BY (r.state IN ('open','pushing','merging')) DESC,r.opened_at DESC LIMIT 50`,
      [account.org, project, taskId, id ?? null])
      rows = query.rows
    }
    return step === 'list' ? overview(x, rows) : handle(x, step, data, rows[0])
  })
  let result = await run(action, selected ?? data.id)
  if (result.write) result = await run('write', result.write)
  if (result.status === 303) return redirect(res, path + '/' + result.id)
  if (result.status === 404) return page(res, 404, projectUnavailable(null))
  return page(res, result.status, result.html ?? layout('Code delivery', `<section class="panel stack">
    <p role="alert">${escape(messages[result.status] || messages[503])}</p>
    <a href="${path}">Check merge requests</a><a href="${boardPath(path)}">Project board</a></section>`))
}
