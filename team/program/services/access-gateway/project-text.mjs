import { randomUUID } from 'node:crypto'
import { limit, sha, validArtifactFilename } from '../team-api/exchange.mjs'
import { readArtifactText } from '../team-api/artifact-content.mjs'
import { escape, field, layout, projectUnavailable } from './portal.mjs'
import { portalTransaction } from '../team-api/postgres/portal.mjs'
import { form } from './portal-request.mjs'

const route = /^\/projects\/([a-z0-9_-]{1,64})\/([a-f0-9-]{36})\/workbench\/([a-f0-9-]{36})(?:\/(new|save|stage|copy|assist)|\/draft\/([a-f0-9-]{36}))?$/
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const fields = { new: ['name', 'text'], save: ['id', 'expected', 'text'], stage: ['id', 'expected'], copy: ['id'],
  assist: ['id', 'action', 'ticket', 'expected'] }
const help = {
  403: 'Your membership or workbench changed. Return to the project.',
  409: 'The file already exists or has changed. Open the saved draft before editing again.',
  422: 'Use a regular UTF-8 text file up to 64 KiB. Check its name, content and links.',
  503: 'Workspace or receipt unavailable. Check your workbench before retrying.',
}

function view(path, account, title, rows, entries, draft, file, assistant, panel, tools) {
  const project = path.split('/workbench/')[0]
  const files = project + '/artifacts'
  return layout(title, `
    <header class="intro"><a href="${project}">Back to project</a> · <a href="${files}">Project files</a>
      <h1>${escape(title)} · My workbench</h1>
      <p>Private to you · Text only · ${tools ? '只发送你提交的文字 · 不执行代码' : assistant ? 'Local edits by consent · Code execution disabled' : 'Models and code execution disabled'}</p>
    </header>
    ${tools ? `<section class="panel work-tools" aria-labelledby="work-heading">
      <div class="actions"><h2 id="work-heading">工作区对话</h2><span>云端使用公司订阅</span></div>
      <form id="work-tools" class="stack" method="post" action="/workspace/api">
        <div class="actions">
         <label>模型<select name="engine" required disabled>
           <option value="qwen">本地 Qwen4 35B</option>
           <option value="codex">Codex · GPT-6.2 Sol</option>
           <option value="claude">Claude Code · Sonnet 5.5</option>
           <option value="agy">agy · Gemini 4 Neon High</option>
         </select></label>
         <label>私人对话<select name="recent" disabled><option value="">新对话</option></select></label>
         <button type="button" name="fresh" disabled>新对话</button>
        </div>
        <p id="work-note">本地处理。对话仅自己可见，草稿不会自动发送。</p>
        <div id="work-replies" role="log" aria-live="polite" hidden></div>
        <label>消息<textarea name="prompt" rows="2" maxlength="4000" required disabled placeholder="输入要发送的文字"></textarea></label>
        <div class="actions"><button type="submit" name="post" disabled>发送</button>
         <button type="button" name="include" disabled>插入草稿文字</button>
         <span role="status" id="work-status">正在核对项目权限…</span></div>
      </form>
      <script type="module" src="/workspace/work.mjs"></script>
    </section>` : ''}
    <section class="panel">
      <h2>${draft ? escape(draft.name) : 'New draft'}</h2>
      <form method="post" class="stack" action="${path}/${draft ? 'save' : 'new'}">
        ${draft ? field('id', draft.id) + field('expected', file.digest) :
          '<label>File name<input name="name" required maxlength="68" placeholder="handoff.txt" pattern="[a-zA-Z0-9][a-zA-Z0-9_\\\\-]{0,63}[.]txt"></label>'}
        <label>Text · UTF-8, up to 64 KiB<textarea rows="9" name="text">\n${escape(file?.text ?? '')}</textarea></label>
        <button>${draft ? 'Save changes' : 'Save draft'}</button>
      </form>
      ${draft ? `<p>Saved SHA-256 <code>${file.digest}</code></p>
        <div class="actions"><form method="post" action="${path}/stage">${field('id', draft.id)}${field('expected', file.digest)}
          <button>Stage saved draft</button></form><a href="${path}">New draft</a></div>` : ''}
    </section>
    ${panel}
    <section class="project-section"><h2>My drafts · /work</h2>
      <ul class="panel members">${rows.map(d => `<li><a href="${path}/draft/${d.id}">${escape(d.name)}
        · ${d.origin ? d.version ? 'from v' + d.version : 'source withdrawn' : 'original'}</a>
        ${d.staged ? `<form method="post" action="${files}/preview">${field('name', d.name)}
          <button>Preview staged file</button></form>` : ''}</li>`).join('') || '<li>No drafts</li>'}</ul>
    </section>
    <section class="project-section"><h2>Read-only imports · /exchange/in</h2>
      <ul class="panel members">${entries.map(i => `<li><div><strong>${escape(i.filename)}</strong>
        <span>${i.size} bytes · SHA-256 <code>${i.digest}</code></span>
        <a href="${files}/${i.id}/import-status">Import receipt</a></div>
        <form method="post" action="${path}/copy">${field('id', i.id)}<button>Copy to workspace</button></form></li>`).join('') || '<li>No available imports</li>'}</ul>
    </section>`, account, 'projects')
}

// A slow upload must lose its write channel even before a complete form arrives.
// Completed forms are independently re-authorized under the membership lock below.
async function guardedForm(req, res, origin, max, service, token, slug, project, generation) {
  let checking = false
  let last = performance.now()
  let finished = false
  function close() {
    if (finished || res.writableEnded) return
    res.writeHead(403, { Connection: 'close' }).end()
  }
  const timer = setInterval(async () => {
    if (performance.now() - last > 2000) return close()
    if (checking) return
    checking = true
    try {
      const active = await portalTransaction(service.pool, token, false, async (client, account) =>
        account.slug === slug && (await client.query(
          'SELECT 1 FROM team.text_target($1) WHERE generation=$2', [project, generation])).rowCount === 1)
      if (active) last = performance.now()
      else close()
    } catch { close() }
    finally { checking = false }
  }, 350).unref()
  try { return await form(req, origin, max, true) }
  finally { finished = true; clearInterval(timer) }
}

// Reopen the same authorized workbench for queued work and late model replies.
function workbenchAccess(service, token, slug, project, generation, manager) {
  return next => service.run(token, slug, project, null, async (client, ctx, account) => {
    if (ctx.role !== 'writer' || ctx.generation !== generation) return { status: 403 }
    const { rows: [target] } = await client.query('SELECT * FROM team.text_target($1)', [project])
    if (target?.generation !== generation) return { status: 403 }
    const request = text => manager('text', { ...target, org: account.org, actor: account.actor, space: project,
      provisioned: 'project' }, { text })
    const { rows } = await client.query(`SELECT d.*, v.version FROM team.text_drafts d
      LEFT JOIN team.artifact_versions v ON d.origin=v.id WHERE d.generation=$1 ORDER BY d.name,v.version`, [generation])
    return next({ client, ctx, account, project, request, rows, session: sha(token) })
  }, undefined, generation)
}

export async function projectText(req, res, token, origin, service, manager, page, redirect, assistant, toolProject) {
  const parts = route.exec(req.url)
  if (!parts) return false
  const [, slug, project, generation, op, selected] = parts
  const path = '/projects/' + slug + '/' + project + '/workbench/' + generation
  if (req.method !== (op ? 'POST' : 'GET')) return page(res, 404, projectUnavailable(null))
  if (op === 'assist' && !assistant) return page(res, 404, projectUnavailable(null))
  const max = ['new', 'save'].includes(op) ? 400000 : op === 'assist' ? 8192 : 4096
  const data = op && await guardedForm(req, res, origin, max,
    service, token, slug, project, generation)
  if (res.writableEnded || res.destroyed) return
  const verify = op === 'stage' && data.get('verify') === '1'
  const prompt = op === 'assist' && data.get('action') === 'suggest' && data.getAll('instruction').length === 1
  if (op && (fields[op].length + Number(verify || prompt) !== data.size || fields[op].some(k => data.getAll(k).length !== 1)))
    return res.writeHead(422).end()

  let staging
  const access = workbenchAccess(service, token, slug, project, generation, manager)
  let response = await access(async work => {
    const { client, ctx, account, request, rows } = work
    const text = op && data.get('text')
    if (typeof text === 'string') {
      try {
        if (Buffer.byteLength(text) > limit) return { status: 422 }
        readArtifactText(Buffer.from(text))
      } catch { return { status: 422 } }
    }
    const inbox = async id => {
      const { rows } = await client.query(`SELECT i.* FROM team.artifact_imports i
        JOIN team.artifact_versions v ON i.artifact=v.id AND v.digest=i.digest
        WHERE i.org=$1 AND i.project=$2 AND i.actor=$3 AND i.generation=$4 AND i.file_ino IS NOT NULL
          AND ($5::uuid IS NULL OR i.artifact=$5) ORDER BY v.catalog_position DESC LIMIT 64`,
      [account.org, project, account.actor, generation, id])
      return rows.map(item => {
        if (!service.files.completed(item)) throw Error('Receipt mismatch')
        return { filename: item.filename, artifact: item.artifact, digest: item.digest }
      })
    }
    const edit = id => ({ status: 303, to: path + '/draft/' + id })
    if (op === 'new' || op === 'copy') {
      const parent = op === 'copy' ? data.get('id') : null
      if (op === 'copy' && !uuid.test(parent)) return { status: 422 }
      const imports = parent && (await inbox(parent))[0]
      if (parent && !imports) return { status: 404 }
      const name = imports ? imports.filename.replace(/^v\d+-/, '') : data.get('name')
      if (!validArtifactFilename(name)) return { status: 422 }
      const existing = rows.find(r => r.name === name && r.origin === parent)
      if (existing) return parent ? edit(existing.id) : { status: 409 }
      if (rows.length >= 128) return { status: 409 }
      const id = randomUUID()
      const file = await request({ op, id, name, text, imports })
      if (file.status !== 200) return file
      await client.query(`INSERT INTO team.text_drafts(id,org,project,actor,generation,name,origin)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [id, account.org, project, account.actor, generation, name, parent])
      return edit(id)
    }
    const draft = rows.find(d => d.id === (selected || (op && data.get('id'))))
    if ((selected || op) && !draft) return { status: 404 }
    if (op === 'assist') return assistant.action(work, draft, data)
    const ref = draft && { id: draft.id, name: draft.name }
    if (op) {
      if (op === 'stage' && draft.origin && !draft.version)
        return { status: 409, message: 'The source was withdrawn. Choose a draft from an available version.' }
      const expected = data.get('expected')
      const prior = rows.find(d => d.name === draft.name && d.staged)?.staged
      if (op === 'stage') {
        if (!/^[a-f0-9]{64}$/.test(expected)) return { status: 422 }
        // Check both marker changes before replacing the file. The controller
        // verifies the draft and the previous outbound digest under its lock.
        await client.query('SAVEPOINT draft_stage')
        const cleared = await client.query('UPDATE team.text_drafts SET staged=NULL WHERE generation=$1 AND name=$2 AND staged IS NOT NULL',
          [generation, draft.name])
        const selected = await client.query('UPDATE team.text_drafts SET staged=$2 WHERE id=$1', [draft.id, expected])
        if (cleared.rowCount !== (prior ? 1 : 0) || selected.rowCount !== 1) throw Error('Draft selection changed')
        staging = { id: draft.id, expected }
      }
      const file = await request({ ...ref, op, text, expected, prior, verify })
      if (file.status !== 200) {
        if (op === 'stage') {
          await client.query('ROLLBACK TO SAVEPOINT draft_stage')
          if (file.status === 409) return { status: 409, message:
            'The saved draft or outbound file differs. Nothing was replaced. Review the saved draft and staged version before continuing.' }
          return { status: file.status, message:
            'Unable to verify a regular text file in this workbench. Keep the originals and check the draft and outbound file.' }
        }
        return file
      }
      if (op === 'stage' && file.digest !== expected) throw Error('Staged digest mismatch')
      return edit(draft.id)
    }
    const file = draft && await request({ ...ref, op: 'read' })
    if (draft && file.status !== 200) return file
    const result = await request({ op: 'inbox', imports: await inbox(null) })
    if (result.status !== 200) return result
    const panel = assistant && draft ? assistant.view(work, path, draft, file) : ''
    return { status: 200, html: view(path, account, ctx.title, rows, result.entries, draft, file, assistant, panel, project === toolProject) }
  }).catch(error => {
    if (!staging) throw error
    // The transaction has ended. A manual check goes through fresh authorization
    // and can only reconcile this exact saved draft with the bytes already on disk.
    return { status: 503, html: layout('Workbench', `<section class="panel">
      <p role="alert">Staging could not be confirmed. Check this saved draft before making changes. This check will not overwrite any file.</p>
      <form method="post" action="${path}/stage">${field('id', staging.id)}${field('expected', staging.expected)}${field('verify', '1')}
        <button>Check staged draft</button></form><a href="${path}">My workbench</a></section>`) }
  })
  if (response.job) response = await assistant.submit(access, response.job)
  if (op === 'assist' && response.status === 303) return redirect(res, path + '/draft/' + data.get('id'))
  if (response.to) return redirect(res, response.to)
  if (response.status === 404) return page(res, 404, projectUnavailable(null))
  if (project === toolProject && response.status === 200 && response.html && req.method === 'GET') {
    res.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
  }
  return page(res, response.status, response.html ?? layout('Workbench', `<section class="panel">
    <p role="alert">${escape(response.message || help[response.status] || help[503])}</p><a href="${path}">My workbench</a></section>`))
}
