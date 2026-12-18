import { randomUUID } from 'node:crypto'
import { taskStates } from '../team-api/projects.mjs'

const htmlChars = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export const escape = (value) => String(value).replace(/[&<>"']/g, (char) => htmlChars[char])

function spaceLabel(space) {
  if (space.kind === 'personal') return 'Personal workspace'
  if (space.space === 'project') return 'Shared project'
  const label = space.space.replace(/[-_]/g, ' ')
  return label[0].toUpperCase() + label.slice(1)
}

export function workspaceTitle(account, space) {
  return escape(spaceLabel(space)) + ' · ' + escape(account.name) + ' · Orca Team'
}

export function layout(title, body, account = null, active = '') {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(title)} · Orca Team</title>
<link rel="stylesheet" href="/portal.css">
</head>
<body>
<header class="top">
  <a class="brand" href="/"><span class="brand-mark" aria-hidden="true"></span>Orca Team</a>
  ${account ? `<nav aria-label="Portal">
    <a href="/"${active === 'spaces' ? ' aria-current="page"' : ''}>Workspaces</a>
    <a href="/projects"${active === 'projects' ? ' aria-current="page"' : ''}>Projects</a>
    ${account.admin ? `<a href="/members"${active === 'members' ? ' aria-current="page"' : ''}>Members</a>` : ''}
  </nav>
  <div class="account"><div><strong>${escape(account.name)}</strong><span>${account.admin ? 'Administrator' : 'Member'}</span></div>
    <form method="post" action="/logout"><input type="hidden" name="view" value="portal"><button class="secondary">Sign out</button></form>
  </div>` : ''}
</header>
<main id="content">${body}</main>
</body>
</html>`
}

export function loginPage(message = '', organization, invitations = false) {
  return layout('Sign in', `<section class="panel narrow">
    <h1>Sign in</h1>
    <p>Use your local Orca Team account to open your workspaces.</p>
    ${message ? `<p role="alert" class="notice">${escape(message)}</p>` : ''}
    <form class="stack" method="post" action="/sessions">
      <input type="hidden" name="view" value="portal">
      ${organization === undefined ? '' : `<label>Organization<input name="org" value="${escape(organization)}" maxlength="64" required></label>`}
      <label>Username<input name="user" autocomplete="username" required></label>
      <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
      <button>Sign in</button>
    </form>
    ${invitations ? '<a href="/accept-invite">Accept an invitation</a>' : ''}
  </section>`)
}

export function workspacesPage(account, spaces) {
  const cards = spaces.map((space) => {
    const personal = space.kind === 'personal'
    const writer = space.role === 'writer'
    const label = spaceLabel(space)
    return `<article class="panel workspace">
      <span class="space-icon ${personal ? 'personal' : 'project'}" aria-hidden="true"></span>
      <div><h2>${escape(label)}</h2>
      <p>${personal ? 'Private to you' : writer ? 'Your private workbench in this project' : 'Read-only project membership'}</p></div>
      ${writer ? `<form method="post" action="/open">
        <button name="space" value="${escape(space.space)}" aria-label="Open ${escape(label)}">Open workbench</button>
      </form>` : ''}
    </article>`
  }).join('')
  return layout('My workspaces', `
    <header class="intro"><h1>My workspaces</h1><p>Choose where you want to work.</p></header>
    ${cards ? `<section class="workspace-list" aria-label="Assigned workspaces">${cards}</section>` :
      '<p class="panel">You have no assigned workspaces.</p>'}`, account, 'spaces')
}

export function launchPage(account, space, issued, project) {
  return layout('Open workbench', `<section class="panel narrow">
    <h1>${escape(project?.title ?? spaceLabel(space))}</h1>
    <p>Open your private workbench as <strong>${escape(account.name)}</strong>.</p>
    <div class="actions"><form method="post" action="https://${escape(issued.host)}/redeem"><input name="ticket" type="hidden" value="${escape(issued.ticket)}"><button>Open workbench</button></form>${project ? `<a href="${projectPath(project.org, project.id)}">Back to project</a>` : '<a href="/">Back to workspaces</a>'}</div>
  </section>`, account, project ? 'projects' : '')
}

export function portalProblem(account, message, space = null, project = null) {
  return layout('Workbench unavailable', `<section class="panel narrow">
    <h1>${space ? escape(spaceLabel(space)) : 'Access unavailable'}</h1><p role="alert" class="notice">${escape(message)}</p>
    <div class="actions">${project ? `<form method="post" action="${projectPath(project.org, project.id)}/open"><button>Try again</button></form>` : space ? `<form method="post" action="/open"><button name="space" value="${escape(space.space)}">Try again</button></form>` : ''}
    <a href="/">Back to workspaces</a></div>
  </section>`, account)
}

export function artifactImportPage(message, statusPath) {
  return layout('Import status', `<section class="panel narrow">
    <h1>Import status</h1><p role="status" class="notice">${escape(message)}</p>
    <div class="actions"><a href="${escape(statusPath)}">Check import status</a>
    <a href="/">Back to workspaces</a></div>
  </section>`)
}

export function membersPage(account, members, disabled, description = 'Disabling a member closes their active workbench connections.',
  invitations = false) {
  const rows = members.map((member) => `<li>
    <div><strong>${escape(member.name)}</strong><span>${member.enabled ? 'Active' : 'Disabled'}</span></div>
    ${member.admin ? '' : member.enabled ? `<form method="post" action="/disable">
      ${member.actor ? field('actor', member.actor) : ''}
      <input type="hidden" name="user" value="${escape(member.name)}">
      <input type="hidden" name="view" value="portal">
      <button class="danger" aria-label="Disable ${escape(member.name)}">Disable</button>
    </form>` : member.actor ? `<details><summary>Reinvite</summary>
      <p>Keep old workspaces sealed. The returning member will need fresh project assignments.</p>
      <form method="post" action="/members/rejoin">${field('user', member.name)}${field('actor', member.actor)}
        <button class="secondary">Create rejoin code</button>
      </form></details>` : ''}
  </li>`).join('')
  return layout('Members', `
    <header class="intro"><h1>Members</h1><p>${escape(description)}</p></header>
    ${invitations ? '<p><a href="/invites">Invite a member</a></p>' : ''}
    ${disabled ? '<p role="status" class="notice">Account disabled.</p>' : ''}
    ${rows ? `<ul class="panel members" aria-label="Local members">${rows}</ul>` : '<p class="panel">No members.</p>'}`, account, 'members')
}

const projectRoles = { reader: 'Viewer', writer: 'Collaborator', lead: 'Project lead', revoked: 'Remove access' }
export const field = (name, value) => `<input type="hidden" name="${name}" value="${escape(value)}">`
const requestId = () => field('requestId', randomUUID())
const option = (value, title, selected) =>
  `<option value="${escape(value)}"${value === selected ? ' selected' : ''}>${escape(title)}</option>`
const notice = (message) => message ? `<p role="alert" class="notice">${escape(message)}</p>` : ''
const projectPath = (org, project) => '/projects/' + encodeURIComponent(org) + '/' + encodeURIComponent(project)

export function projectsPage({ account, projects, canCreate = account.admin, workspaces = false, personal, pins = [], recovery = false }, org, message = '') {
  const cards = projects.map((project) => `<li class="panel">
    <h2><a href="${projectPath(org, project.id)}">${escape(project.title)}</a></h2>
    <p>${projectRoles[project.role]}</p>
  </li>`).join('')
  const title = workspaces ? 'My workspaces' : 'Projects'
  return layout(title, `
    <header class="intro"><h1>${title}</h1>${workspaces ? '' : '<p>Boards you can access with your current membership.</p>'}</header>
    ${notice(message)}
    ${recovery ? '<p><a href="/account/password">Change my password</a></p>' : ''}
    ${workspaces && personal ? `<article class="panel workspace">
      <span class="space-icon personal" aria-hidden="true"></span>
      <div><h2>Personal workspace</h2><p>Private to you</p></div>
      <form method="post" action="/open"><button>Open personal workbench</button></form>
    </article>` : ''}
    ${workspaces ? '<h2>Projects</h2>' : ''}
    ${cards ? `<ul class="project-list">${cards}</ul>` : '<p class="panel">You have no project memberships.</p>'}
    ${canCreate ? `<section class="panel project-section">
      <h2>Create project</h2>
      <form class="project-form" method="post" action="/projects">
        ${requestId()}
        <label>Project name<input name="title" maxlength="100" required></label>
        <label>Lead username<input name="lead" maxlength="64" required></label>
        <label>Managed source<select name="pin">
          ${pins.map(({ pin }) => option(pin, pin, null)).join('')}
          <option value="">Board only · No source</option>
        </select></label>
        <button>Create project</button>
      </form>
    </section>` : ''}`, account, workspaces ? 'spaces' : 'projects')
}

export function projectPage({ account, project, role, members, tasks, canOpen, versions = [], threads = [], projectLinks = true, artifactLink = projectLinks, privateQwen = false, codeEnabled = false, workspaceModels = false, manageSubscriptions = false }, org, message = '') {
  const path = projectPath(org, project.id)
  const writable = role !== 'reader'
  const editMembers = role === 'lead'
  const assignees = members.filter((member) => member.role !== 'reader')
  const taskFields = ({ title = '', state = 'todo', assignee = null } = {}) => `
    <label>Task title<input name="title" value="${escape(title)}" maxlength="160" required></label>
    <label>Status<select name="state">${Object.entries(taskStates).map(([id, text]) => option(id, text, state)).join('')}</select></label>
    <label>Assignee<select name="assignee">
      ${option('', 'Unassigned', assignee ?? '')}
      ${assignees.map(({ user, name }) => option(user, name, assignee)).join('')}
    </select></label>`
  function links(task) {
    const endpoint = path + '/tasks/' + task.id + '/link'
    const selected = id => versions.find(v => v.id === id)
    const version = (title, id) => {
      const v = selected(id)
      return !id ? '' : v ? `<p>${title} · <a href="${path}/artifacts/${id}/view">${escape(v.name)} v${v.version}</a></p>` :
        `<p>${title} · Withdrawn</p>`
    }
    const candidate = selected(task.candidate)
    const topic = threads.find(t => t.id === task.discussion)
    const link = (kind, choices, title) => choices.length ? `
      <form class="stack" method="post" action="${endpoint}">
        ${field('revision', task.version)}${field('kind', kind)}
        <label>${title}<select name="target">${choices.map(c => option(c.id, c.title ?? c.name + ' v' + c.version, null)).join('')}</select></label>
        <button class="secondary">${title}</button>
      </form>` : ''
    return `${codeEnabled && project.pin && writable ? `<p><a href="${path}/tasks/${task.id}/code">Code delivery</a></p>` : ''}
      ${task.git_commit ? `<p>Merged <code>${escape(task.git_commit)}</code></p>` : ''}
      ${version('Source', task.source_version)}${version('Candidate', task.candidate)}${version('Official', task.official)}
      ${topic ? `<p><a href="${path}/threads/${topic.id}">${escape(topic.title)}</a></p>` : ''}
      ${writable && (versions.length || threads.length) ? `<details>
        <summary>Handoff links</summary>
        ${link('source', versions, 'Link source')}${link('discussion', threads, 'Link discussion')}
        ${link('candidate', versions, 'Propose delivery')}
        ${editMembers && candidate && candidate.id !== task.official ? link('official', [candidate], 'Set official version') : ''}
      </details>` : ''}`
  }
  const columns = Object.entries(taskStates).map(([state, title]) => {
    const cards = tasks.filter((task) => task.state === state).map((task) => `<article class="task">
      <h3>${escape(task.title)}</h3>${links(task)}
      <p>${escape(assignees.find(({ user }) => user === task.assignee)?.name ?? 'Unassigned')}</p>
      ${writable ? `<details>
        <summary>Edit task</summary>
        <form class="stack" method="post" action="${path}/tasks/${escape(task.id)}">
          ${requestId()}${field('version', task.version)}${taskFields(task)}
          <button>Save task</button>
        </form>
      </details>` : ''}
    </article>`).join('')
    return `<section class="board-column" aria-label="${title}"><h2>${title}</h2>${cards || '<p>No tasks</p>'}</section>`
  }).join('')
  const roleSelect = (role, removal = false) => `<label>${removal ? 'New role' : 'Role'}<select name="role">
    ${Object.entries(projectRoles).filter(([id]) => removal || id !== 'revoked')
      .map(([id, text]) => option(id, text, role)).join('')}
  </select></label>`
  const roster = members.map(({ name, user, role, version }) => `<li>
    <div><strong>${escape(name)}</strong><span>${projectRoles[role]}</span></div>
    ${editMembers ? `<form class="project-form" method="post" action="${path}/members">
      ${requestId()}${field('user', user)}${field('version', version)}
      ${roleSelect(role, true)}<button class="secondary">Save role</button>
    </form>` : ''}
  </li>`).join('')
  return layout(project.title, `
    <header class="intro"><a href="/projects">All projects</a>
      <h1>${escape(project.title)}</h1><p>Visible to project members · ${projectRoles[role]}</p>
      <p>${project.pin ? 'Source commit <code>' + escape(project.pin) + '</code>' : 'No managed source registered.'}
        · ${!writable ? 'Read only' : privateQwen ? (workspaceModels ? '工作区对话可选本地 Qwen、Codex、Claude Code 和 agy · Gemini' : 'Local Qwen available by consent in private drafts') : 'Project models disabled'}</p>
      ${artifactLink ? `<a href="${path}/artifacts">Project files</a>` : ''}
      ${projectLinks ? `<a href="${path}/threads">Project discussions</a>` : ''}
      ${manageSubscriptions && writable ? '<a href="/admin/subscriptions">公司管理后台 · 订阅账号</a>' : ''}
      ${canOpen ? `<form class="actions" method="post" action="${path}/open"><button>Open my project workbench</button></form>` : ''}
    </header>
    ${notice(message)}
    <section class="board" aria-label="Task board">${columns}</section>
    ${writable ? `<section class="panel project-section">
      <h2>Add task</h2>
      <form class="project-form" method="post" action="${path}/tasks">
        ${requestId()}${taskFields()}<button>Add task</button>
      </form>
    </section>` : ''}
    <section class="project-section" aria-label="Project members">
      <h2>Project members</h2><ul class="panel members">${roster}</ul>
      ${editMembers ? `<form class="panel project-form" method="post" action="${path}/members">
        ${requestId()}
        <label>Team username<input name="name" maxlength="64" required></label>
        ${roleSelect('reader')}<button>Add member</button>
      </form>` : ''}
    </section>`, account, 'projects')
}

export function projectUnavailable(account) {
  return layout('Project unavailable', `<section class="panel narrow">
    <h1>Project unavailable</h1><p role="alert" class="notice">This project or task is unavailable to your account.</p>
    <div class="actions"><a href="/projects">All projects</a></div>
  </section>`, account, 'projects')
}

export function artifactsPage({ account, project, member, versions, canStage, generation, attachmentPicker, page }, org, { review, compare, message, query } = {}) {
  const board = projectPath(org, project.id)
  const path = board + '/artifacts'
  const next = page?.nextCursor
  const items = versions.map((version) => {
    const target = path + '/' + escape(version.id)
    return `<li class="artifact-version">
      <div><strong>${escape(version.name)} · v${version.version}</strong><span>${escape(version.author)} · ${version.size} bytes</span></div>
      <div class="artifact-actions">
        <a href="${target}/view">Open version</a>
        <a href="${target}/download">Download</a>
        ${canStage ? `<form method="post" action="${target}/import"><button class="secondary">Copy to my workbench</button></form>` : ''}
        ${member.lead ? `<details><summary>Withdraw</summary>
          <p>Existing copies cannot be recalled. Withdrawing the latest version blocks new releases under this filename.</p>
          <form method="post" action="${target}/withdraw"><button class="danger">Withdraw version</button></form></details>` : ''}
      </div>
    </li>`
  }).join('')
  return layout(project.title + ' files', `
    <header class="intro"><a href="${board}">Back to project</a>
      <h1>${escape(project.title)} files</h1>
      ${generation ? `<a href="${board}/workbench/${generation}">My workbench</a>` : ''}
      <p>Withdrawal blocks future access. Existing downloads and private copies cannot be recalled.</p>
      ${attachmentPicker ? `<p><a href="${path}/attachments">Choose attachments</a></p>` : ''}
      <form method="post" action="${path}/search" class="project-form">
        <label>Search file names<input name="q" maxlength="68" value="${escape(query ?? '')}"></label>
        <button>Search</button>${query ? `<a href="${path}">Clear search</a>` : ''}
      </form>
    </header>
    ${notice(message || (page?.cursorLimited ? 'More results are available. Start a new search to try again.' : ''))}
    ${review ? `<section class="panel">
      <h2>Preview ${escape(review.name)}</h2>
      <p>${review.size} bytes · Base version ${review.base}</p>
      <p>SHA-256 <code>${escape(review.digest)}</code></p>
      ${review.audience.length ? `<p>Current audience · ${review.audience.map(({ name }) => escape(name)).join(', ')}</p>` : ''}
      <pre aria-label="Selected snapshot"><span>${escape(review.text)}</span></pre>
      ${compare ? `<h2>Current version ${compare.version}</h2>
        ${compare.text === null ? '<p>This version has been withdrawn.</p>' :
          `<pre aria-label="Current version"><span>${escape(compare.text)}</span></pre>`}` : ''}
      ${!compare && !message ? `<form method="post" action="${path}/publish">
        ${field('preview', review.id)}${field('digest', review.digest)}${field('base', review.base)}
        <button>Confirm publication</button>
      </form>` : ''}
    </section>` : ''}
    ${canStage ? `<section class="panel project-section">
      <h2>Preview a staged file</h2>
      <p>In your project workbench, put the selected .txt file in <code>/exchange/out</code>.</p>
      <form method="post" action="${path}/preview" class="project-form">
        <label>File name<input name="name" maxlength="68" required placeholder="notes.txt"></label>
        <button>Preview file</button>
      </form>
    </section>` : ''}
    <section class="project-section" aria-label="Published versions">
      <h2>Published versions</h2>
      ${items ? `<ul class="panel members">${items}</ul>` :
        message && !review ? '' : next || page?.cursorLimited ? '<p class="panel">No matching versions on this page.</p>' :
          query ? '<p class="panel">No matching published versions.</p>' : '<p class="panel">No published versions.</p>'}
      ${next ? `<form method="post" action="${path}/search" class="actions">
        ${field('q', query ?? '')}${field('cursor', next)}
        <button class="secondary">Next page</button>
      </form>` : ''}
      ${member.lead && items ? '<p>Withdrawing blocks future downloads and copies. Existing copies remain with their recipients.</p>' : ''}
    </section>`, account, 'projects')
}

export function artifactAttachmentPage({ account, project, versions, page }, org, { query = '', pinned = [], message } = {}) {
  const files = projectPath(org, project.id) + '/artifacts'
  const path = files + '/attachments'
  const retained = pinned.map(({ id }) => field('selected', id)).join('')
  const pinnedIds = new Set(pinned.map(({ id }) => id))
  const choices = [...pinned, ...versions.filter(({ id }) => !pinnedIds.has(id))]
  return layout(project.title + ' attachments', `
    <header class="intro"><a href="${files}">Back to project files</a>
      <h1>Choose attachments</h1>
      <form method="post" action="${path}/search" class="project-form">
        ${retained}<label>Search attachment file names<input name="q" maxlength="68" value="${escape(query)}"></label>
        <button>Find attachments</button>
      </form>
    </header>
    ${notice(message || (page?.cursorLimited ? 'More results are available. Start a new search to try again.' : ''))}
    ${pinned.length ? `<section aria-label="Selected attachments"><h2>Selected attachments</h2><ul>
      ${pinned.map(({ id, name, version }) => `<li><a href="${files}/${escape(id)}/view">${escape(name)} · v${version}</a></li>`).join('')}
    </ul></section>` : ''}
    ${choices.length ? `<form method="post" action="${path}/select" class="panel">
      ${field('q', query)}<fieldset><legend>Choose up to eight published versions</legend>
        ${choices.map(({ id, name, version }) => `<label><input type="checkbox" name="selected" value="${escape(id)}"
          ${pinnedIds.has(id) ? 'checked' : ''}> ${escape(name)} · v${version}</label>`).join('')}
      </fieldset><div class="actions"><button>Review selection</button>
      ${page?.nextCursor ? `<button class="secondary" formaction="${path}/search" name="cursor"
        value="${escape(page.nextCursor)}">More attachments</button>` : ''}</div>
    </form>` : message ? '' : '<p>No matching attachments on this page.</p>'}
    ${page?.nextCursor && !choices.length ? `<form method="post" action="${path}/search" class="actions">
      ${retained}${field('q', query)}${field('cursor', page.nextCursor)}
      <button class="secondary">More attachments</button>
    </form>` : ''}`, account, 'projects')
}

export function artifactVersionPage({ account, project, id, name, version, size, digest, text, canStage, derived_from }, org, reference) {
  const files = projectPath(org, project.id) + '/artifacts'
  const target = files + '/' + escape(id)
  return layout(name + ' · ' + project.title, `
    <header class="intro"><a href="${files}">Back to project files</a>
      <h1>${escape(name)} · v${version}</h1>
      <p>${escape(project.title)} · ${size} bytes</p>
      ${derived_from ? `<a href="${files}/${escape(derived_from)}/view">Derived from</a>` : ''}
    </header>
    <section class="panel">
      <p>SHA-256 <code>${escape(digest)}</code></p>
      ${reference ? `<p>Project members can open this link while the version is available.</p>
        <a href="${escape(reference)}">Version link</a>` :
        `<pre aria-label="Published snapshot"><span>${escape(text)}</span></pre>
        <div class="artifact-actions">
          <a href="${target}/reference">Get reference</a>
          <a href="${target}/download">Download</a>
          ${canStage ? `<form method="post" action="${target}/import"><button class="secondary">Copy to my workbench</button></form>` : ''}
        </div>`}
    </section>`, account, 'projects')
}

export function discussionsPage({ board: { account, project, member }, threads }, org, message) {
  const board = projectPath(org, project.id)
  const path = board + '/threads'
  const items = threads.map(({ id, title }) => `<li class="panel"><a href="${path}/${id}">${escape(title)}</a></li>`).join('')
  return layout(project.title + ' discussions', `
    <header class="intro"><a href="${board}">Back to project</a>
      <h1>Project discussions</h1><p>Visible to project members</p>
    </header>
    ${notice(message)}
    ${items ? `<ul class="project-list">${items}</ul>` : '<p class="panel">There are no discussions yet.</p>'}
    ${member.role === 'writer' ? `<section class="panel project-section">
      <h2>Start a discussion</h2>
      <form method="post" class="project-form" action="${path}">
        ${requestId()}<label>Title <input name="title" maxlength="160" required></label>
        <button>Create discussion</button>
      </form>
    </section>` : ''}`, account, 'projects')
}

export function discussionPage({ board: { account, project, member }, thread, messages, cursor },
  org, id, versions, error, draft, { aiLink = true, acceptNewRuns = aiLink, keepRequestId = false, focus } = {}) {
  const board = projectPath(org, project.id)
  const path = board + '/threads'
  const rows = messages.map(({ sequence, author, body, attachments, replyTo }) => `
    <li class="task" id="message-${sequence}" data-sequence="${sequence}">
      <strong>${replyTo === undefined ? escape(author) : `Project AI · confirmed by ${escape(author)} · reply to #${replyTo}`}</strong><p class="message-body">${escape(body)}</p>
      ${attachments.map(({ id, name, version }) =>
        `<a class="message-attachment" href="${board}/artifacts/${id}/view">${escape(name)} · v${version}</a>`).join('')}
    </li>`).join('')
  const choices = versions.map(({ id, name, version }) =>
    option(id, name + ' · v' + version, draft?.attachmentIds.includes(id) ? id : null)).join('')
  return layout(thread.title, `
    <header class="intro"><a href="${path}">Back to project discussions</a>
      <h1 id="discussion-title">${escape(thread.title)}</h1><p>Visible to project members</p>
      ${aiLink ? `<a href="${path}/${id}/ai">Project AI runs</a>` : ''}
      ${!acceptNewRuns ? '<p class="notice">New project AI runs are disabled. Discussion remains available.</p>' : ''}
      ${focus ? `<p>Showing discussion from message #${focus}. <a href="${path}/${id}">Full discussion</a></p>` : ''}
    </header>
    ${notice(error)}
    <p id="discussion-status" role="status"></p>
    <ol class="project-list" id="discussion-messages" aria-label="Messages" aria-live="polite"
      data-events="/v1/threads/${id}/events?after=${cursor}" data-cursor="${cursor}" data-files="${board}/artifacts">${rows}</ol>
    ${member.role === 'writer' ? `<form id="discussion-compose" method="post" class="panel stack" action="${path}/${id}">
      ${keepRequestId && draft?.requestId ? field('requestId', draft.requestId) : requestId()}<label>Message <textarea name="body" rows="4" maxlength="2048" required>${escape(draft?.body ?? '')}</textarea></label>
      <label>Published attachments <select name="attachmentId" multiple>${choices}</select></label>
      <div class="project-form" data-attachment-search="${path}/${id}/attachments">
        <label>Attachment file name<input maxlength="68" data-attachment-query></label>
        <button type="button" class="secondary" data-attachment-find>Find attachments</button>
        <button type="button" class="secondary" data-attachment-next hidden>More attachments</button>
      </div>
      <p aria-live="polite" data-attachment-status></p>
      <div><button>Post message</button></div>
    </form>` : ''}
    <script type="module" src="/discussion.js"></script>`, account, 'projects')
}
