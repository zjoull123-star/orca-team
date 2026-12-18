import { digest, passwordMatchesAsync, secret, validName, validPassword } from '../account-credentials.mjs'
import { projectLabel } from '../projects.mjs'
import { requestTransaction, setPortalContext } from './pool.mjs'

const slugPattern = /^[a-z0-9_-]{1,64}$/
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const tokenPattern = /^[a-zA-Z0-9_-]{43}$/
const roles = new Set(['lead', 'writer', 'reader', 'revoked'])
const roleOf = (member) => member.portal_lead ? 'lead' : member.role

export function portalTransaction(pool, token, write, action) {
  if (!tokenPattern.test(token ?? '')) return null
  return requestTransaction(pool, write, async (client) => {
    const session = digest(token)
    const { rows: [identity] } = await client.query('SELECT * FROM team.portal_lookup_session($1)', [session])
    if (!identity) return null
    await setPortalContext(client, identity, session)
    return action(client, identity)
  })
}

export class PostgresPortal {
  constructor(pool) {
    this.pool = pool
  }

  async login(slug, name, password) {
    if (!slugPattern.test(slug ?? '') || !validName(name) || !validPassword(password)) return
    const identity = await requestTransaction(this.pool, false, async (client) =>
      (await client.query('SELECT * FROM team.portal_login($1,$2)', [slug, name])).rows[0])
    if (!await passwordMatchesAsync(password, identity?.password_hash) || !identity) return
    const token = secret()
    const issued = await requestTransaction(this.pool, true, async (client) => {
      await setPortalContext(client, identity)
      const { rows: [row] } = await client.query('SELECT team.portal_issue($1,$2,$3) AS issued',
        [identity.password_hash, identity.session_epoch, digest(token)])
      return row.issued
    })
    if (issued) return token
  }

  #authenticated(token, write, action) {
    return portalTransaction(this.pool, token, write, action)
  }

  listing(token, includePersonal = false) {
    return this.#authenticated(token, false, async (client, account) => {
      const { rows } = await client.query(`
        SELECT p.id,p.title,m.role,m.portal_lead
        FROM team.portal_projects p JOIN team.memberships m ON m.org=p.org AND m.space=p.id
        WHERE p.org=$1 AND m.actor=$2 AND m.role<>'revoked'
        ORDER BY p.title,p.id
      `, [account.org, account.actor])
      const projects = rows.map((p) => ({ ...p, role: roleOf(p) }))
      if (!includePersonal) {
        const pins = account.admin ? (await client.query('SELECT team.project_pins() AS pin')).rows : []
        return { account, projects, pins }
      }
      const { rows: [{ personal }] } = await client.query(`
        SELECT EXISTS (SELECT 1 FROM team.spaces WHERE org=$1 AND owner_id=$2 AND kind='personal') AS personal
      `, [account.org, account.actor])
      return { account, projects, personal }
    })
  }

  project(token, slug, id, boardPort, provisionProject = false, codeEnabled = false) {
    if (!uuid.test(id ?? '')) return null
    return this.#authenticated(token, false, async (client, account) => {
      if (slug !== account.slug) return null
      const { rows: [project] } = await client.query(`
        SELECT p.id,p.title,m.role,m.portal_lead,team.project_pin(p.id) AS pin,
          (SELECT generation FROM team.text_target(p.id)) AS generation
        FROM team.portal_projects p JOIN team.memberships m ON m.org=p.org AND m.space=p.id
        WHERE p.id=$1 AND p.org=$2 AND m.actor=$3 AND m.role<>'revoked'
      `, [id, account.org, account.actor])
      if (!project) return null
      if (boardPort === undefined) return { account, project, role: roleOf(project) }
      const { rows: members } = await client.query(`
        SELECT actor AS "user",name,role,revision AS version FROM team.portal_directory($1::uuid)
      `, [id])
      const { rows: tasks } = await client.query(`
        SELECT id,title,state,assignee,version,source_version,discussion,candidate,official${codeEnabled ? ',git_commit' : ''} FROM team.project_tasks WHERE org=$1 AND project=$2
        ORDER BY created_at,id
      `, [account.org, id])
      const { rows: versions } = await client.query(`SELECT id,name,version FROM team.artifact_versions
        WHERE org=$1 AND project=$2 ORDER BY catalog_position DESC`, [account.org, id])
      const { rows: threads } = await client.query(`SELECT id,title FROM team.public_threads
        WHERE org=$1 AND project=$2 ORDER BY created_at DESC`, [account.org, id])
      let canOpen = boardPort !== null && (await client.query('SELECT team.portal_project_can_open($1,$2) AS can_open',
        [id, String(boardPort)])).rows[0].can_open
      if (!canOpen && provisionProject && project.role === 'writer') {
        canOpen = (await client.query('SELECT team.portal_project_has_source($1) AS can_open', [id])).rows[0].can_open
      }
      return { account, project, role: roleOf(project), members, tasks, canOpen, versions, threads }
    })
  }

  openWorkbench(token, slug, id, port) {
    if (id !== null && !uuid.test(id ?? '')) return null
    return this.#authenticated(token, true, async (client, account) => {
      if (id !== null && slug !== account.slug) return null
      const ticket = secret()
      const { rows: [{ host }] } = await client.query('SELECT team.workbench_issue($1,$2,$3) AS host',
        [id, digest(ticket), String(port)])
      return host ? { account, host, ticket } : { account }
    })
  }

  reservePersonal(token, port) {
    return this.#authenticated(token, true, async (client, account) => {
      const { rows: [{ state }] } = await client.query('SELECT team.personal_reserve($1) AS state', [port])
      return state ? { account, state } : null
    })
  }

  reserveProject(token, slug, id, port) {
    if (!uuid.test(id ?? '')) return null
    return this.#authenticated(token, true, async (client, account) => {
      if (slug !== account.slug) return null
      const { rows: [{ status }] } = await client.query('SELECT team.project_reserve($1,$2) AS status', [id, port])
      const { rows: [{ blocked }] } = await client.query('SELECT team.project_waiting($1) AS blocked',[id])
      return { account, status, blocked }
    })
  }

  createProject(token, fields) {
    return this.#authenticated(token, true, async (client) => {
      const lead = fields.get('lead')
      const pin = fields.get('pin') || null
      const title = fields.size === (fields.has('pin') ? 4 : 3) && validName(lead) ? projectLabel(fields.get('title'), 100) : null
      const request = fields.get('requestId')
      const requestId = uuid.test(request ?? '') ? request : null
      const signature = digest(JSON.stringify(['project-create', title, lead, pin]))
      const { rows: [{ status }] } = await client.query('SELECT team.portal_create_project($1,$2,$3,$4,$5) AS status',
        [title, lead, requestId, signature, pin])
      return status
    })
  }

  linkTask(token, slug, project, task, fields) {
    if (fields.size !== 3 || ![project, task, fields.get('target')].every(id => uuid.test(id ?? '')) ||
        !/^[1-9][0-9]{0,17}$/.test(fields.get('revision') ?? '')) return 422
    return this.#authenticated(token, true, async (client, account) => {
      if (account.slug !== slug) return 404
      return (await client.query('SELECT team.task_link($1,$2,$3,$4,$5) AS status',
        [project, task, fields.get('revision'), fields.get('kind'), fields.get('target')])).rows[0].status
    })
  }

  changeTask(token, slug, project, task, fields) {
    if (!uuid.test(project ?? '') || (task && !uuid.test(task))) return 404
    return this.#authenticated(token, true, async (client, account) => {
      if (slug !== account.slug) return 404
      const revision = fields.get('version')
      const assignee = fields.get('assignee')
      const request = fields.get('requestId')
      const state = fields.get('state')
      const validAssignee = assignee === '' || uuid.test(assignee ?? '')
      const validShape = fields.size === (task ? 5 : 4) && (task || revision === null) && validAssignee
      const title = validShape ? projectLabel(fields.get('title'), 160) : null
      const version = /^[1-9][0-9]{0,17}$/.test(revision ?? '') ? revision : null
      const requestId = uuid.test(request ?? '') ? request : null
      const signature = digest(JSON.stringify(['task-change', project, task, revision, title, state, assignee]))
      const { rows: [{ status }] } = await client.query('SELECT team.portal_change_task($1,$2,$3,$4,$5,$6,$7,$8) AS status',
        [project, task, version, title, state, validAssignee && assignee ? assignee : null, requestId, signature])
      return status
    })
  }

  changeMember(token, slug, id, fields) {
    if (!uuid.test(id ?? '')) return 404
    return this.#authenticated(token, true, async (client, account) => {
      if (slug !== account.slug) return 404
      const target = fields.get('user')
      const name = fields.get('name')
      const revision = fields.get('version')
      const role = fields.get('role')
      const request = fields.get('requestId')
      const change = fields.size === 4 && name === null && uuid.test(target ?? '') && /^[1-9][0-9]{0,17}$/.test(revision ?? '')
      const add = fields.size === 3 && target === null && revision === null && validName(name) && role !== 'revoked'
      if ((!change && !add) || !roles.has(role) || !uuid.test(request ?? '')) return 422
      const signature = digest(JSON.stringify([id, target, name, revision, role]))
      const { rows: [changed] } = await client.query(
        'SELECT team.portal_change_member($1,$2,$3,$4,$5,$6,$7) AS status',
        [id, target, name, revision, role, request, signature])
      return changed.status
    })
  }

  members(token, recovery = false) {
    return this.#authenticated(token, false, async (client, account) => {
      if (!account.admin) return null
      const { rows: members } = await client.query(recovery ? 'SELECT * FROM team.member_roster()' : 'SELECT name,enabled FROM team.portal_directory(NULL::uuid)')
      return { account, members }
    })
  }

  disable(token, name, actor) {
    if (!validName(name) || actor !== undefined && !uuid.test(actor ?? '')) return 422
    return this.#authenticated(token, true, async (client, account) => {
      if (actor !== undefined) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,6112026))', [account.org])
        const roster = await client.query('SELECT 1 FROM team.member_roster() WHERE name=$1 AND actor=$2 AND enabled AND NOT admin', [name, actor])
        if (roster.rowCount !== 1) return 403
      }
      const { rows: [disabled] } = await client.query('SELECT team.portal_disable($1) AS status', [name])
      return disabled.status
    })
  }

  logout(token) {
    return this.#authenticated(token, true, async (client) => {
      const { rows: [signedOut] } = await client.query('SELECT team.portal_signout() AS signed_out')
      return signedOut.signed_out
    })
  }
}
