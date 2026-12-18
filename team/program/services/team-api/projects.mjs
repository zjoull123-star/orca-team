import { randomUUID } from 'node:crypto'
import { digest, isLastProjectLead } from './accounts.mjs'

export const taskStates = Object.freeze({ todo: 'To do', doing: 'In progress', done: 'Done' })
const roles = new Map([
  ['lead', ['writer', 1]],
  ['writer', ['writer', 0]],
  ['reader', ['reader', 0]],
  ['revoked', ['revoked', 0]],
])
const roleOf = ({ role, lead }) => lead ? 'lead' : role
export const projectLabel = (value, limit) => {
  const text = value?.trim()
  return text && text.length <= limit && !/[\x00-\x1f\x7f]/.test(text) ? text : null
}
const requestPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const problem = (status, message) => ({ status, message })
const unavailable = () => problem(404, 'Project or task unavailable.')
const forbidden = () => problem(403, 'Your current role cannot perform this action.')
const conflict = () => problem(409, 'This record has changed. Review the current values and try again.')

export class Projects {
  constructor(access) {
    this.access = access
    this.accounts = access.accounts
    this.registry = access.registry
    this.db = this.accounts.db
    this.accounts.transaction(() => {
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        org TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, PRIMARY KEY (org, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS project_changes (
        org TEXT NOT NULL, actor TEXT NOT NULL, request TEXT NOT NULL, signature TEXT NOT NULL,
        PRIMARY KEY(org, actor, request), FOREIGN KEY(actor) REFERENCES users(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS project_tasks (
        org TEXT NOT NULL, project TEXT NOT NULL, id TEXT NOT NULL,
        title TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'todo' CHECK(state IN ('todo', 'doing', 'done')),
        author TEXT NOT NULL, assignee TEXT, version INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(org, project, id),
        FOREIGN KEY(org, project) REFERENCES projects(org, id),
        FOREIGN KEY(org, project, author) REFERENCES memberships(org, space, user),
        FOREIGN KEY(org, project, assignee) REFERENCES memberships(org, space, user)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS project_tasks_assignee ON project_tasks(assignee, org, project);
      CREATE TRIGGER IF NOT EXISTS clear_ineligible_project_assignee AFTER UPDATE OF role ON memberships
        WHEN OLD.role='writer' AND NEW.role<>'writer' AND NEW.kind='project' BEGIN
          UPDATE project_tasks SET assignee=NULL, version=version+1
            WHERE org=NEW.org AND project=NEW.space AND assignee=NEW.user;
        END;
      CREATE TRIGGER IF NOT EXISTS clear_disabled_project_assignee AFTER UPDATE OF enabled ON users
        WHEN OLD.enabled=1 AND NEW.enabled=0 BEGIN
          UPDATE project_tasks SET assignee=NULL, version=version+1 WHERE assignee=NEW.id;
        END;
      CREATE TRIGGER IF NOT EXISTS clear_org_project_assignee AFTER DELETE ON org_members BEGIN
        UPDATE project_tasks SET assignee=NULL, version=version+1 WHERE org=OLD.org AND assignee=OLD.user;
      END;
      `)
      if (this.db.prepare('PRAGMA foreign_key_list(project_changes)').all().some((key) => key.table === 'org_members')) {
        this.db.exec(`
          ALTER TABLE project_changes RENAME TO prior_project_changes;
          CREATE TABLE project_changes (
            org TEXT NOT NULL, actor TEXT NOT NULL REFERENCES users(id), request TEXT NOT NULL, signature TEXT NOT NULL,
            PRIMARY KEY(org, actor, request)
          ) STRICT;
          INSERT INTO project_changes SELECT * FROM prior_project_changes;
          DROP TABLE prior_project_changes;
        `)
      }
    })
  }

  #account(token, org) {
    return this.#subjectAccount(this.access.session(token), org)
  }

  #subjectAccount(subject, org) {
    return subject && this.db.prepare(`
      SELECT u.id, u.name, u.admin FROM org_members o JOIN users u ON u.id=o.user
      WHERE o.org=? AND o.user=? AND u.enabled=1
    `).get(org, subject.user)
  }

  #member(org, project, user) {
    return this.db.prepare(`
      SELECT m.id, m.user, u.name, m.role, m.lead, m.revision AS version
      FROM memberships m JOIN org_members o ON o.org=m.org AND o.user=m.user JOIN users u ON u.id=m.user
      WHERE m.org=? AND m.space=? AND m.user=? AND m.kind='project' AND m.role<>'revoked' AND u.enabled=1
    `).get(org, project, user)
  }

  #user(org, name) {
    return this.db.prepare(`
      SELECT u.id FROM org_members o JOIN users u ON u.id=o.user WHERE o.org=? AND u.name=? AND u.enabled=1
    `).get(org, name)
  }

  list(token, org) {
    return this.accounts.transaction(() => {
      const account = this.#account(token, org)
      if (!account) return null
      const projects = this.db.prepare(`
        SELECT p.id, p.title, m.role, m.lead FROM projects p JOIN memberships m ON m.org=p.org AND m.space=p.id
        WHERE p.org=? AND m.user=? AND m.kind='project' AND m.role<>'revoked' ORDER BY p.title, p.id
      `).all(org, account.id)
      return { account, projects: projects.map((project) => ({ ...project, role: roleOf(project) })) }
    })
  }

  authorize(token, org, id) {
    return this.authorizeSubject(this.access.session(token), org, id)
  }

  authorizeSubject(subject, org, id) {
    const account = this.#subjectAccount(subject, org)
    const member = account && this.#member(org, id, account.id)
    const project = member && this.db.prepare('SELECT id, title FROM projects WHERE org=? AND id=?').get(org, id)
    return project ? { account, project, member } : undefined
  }

  members(org, id) {
    return this.db.prepare(`
      SELECT m.user, u.name, m.role, m.lead, m.revision AS version
      FROM memberships m JOIN org_members o ON o.org=m.org AND o.user=m.user JOIN users u ON u.id=m.user
      WHERE m.org=? AND m.space=? AND m.kind='project' AND m.role<>'revoked' AND u.enabled=1 ORDER BY u.name
    `).all(org, id)
  }

  view(token, org, id) {
    return this.accounts.transaction(() => {
      const board = this.authorize(token, org, id)
      if (!board) return undefined
      const members = this.members(org, id)
      const tasks = this.db.prepare(`
        SELECT id, title, state, assignee, version FROM project_tasks WHERE org=? AND project=? ORDER BY rowid
      `).all(org, id)
      return { ...board, role: roleOf(board.member),
        canOpen: !!this.registry.binding(board.account.id, id, org),
        members: members.map((member) => ({ ...member, role: roleOf(member) })), tasks }
    })
  }

  #setMember(org, project, user, role, lead) {
    const previous = this.registry.membership(user, project, org)
    if (previous) this.registry.role(previous.id, role, lead)
    else this.db.prepare(`INSERT INTO memberships (org, space, user, kind, holder_type, name, role, lead, workbench)
      VALUES (?, ?, ?, 'project', 'user', ?, ?, ?, 0)`).run(org, project, user, randomUUID(), role, lead)
  }

  #once(org, actor, scope, body, action) {
    const request = body.get('requestId')
    if (!requestPattern.test(request ?? '')) return problem(422, 'Reload the page and submit the form again.')
    const signature = digest(JSON.stringify([scope, body.toString()]))
    const last = this.db.prepare('SELECT signature FROM project_changes WHERE org=? AND actor=? AND request=?')
      .get(org, actor, request)
    if (last) return last.signature === signature ? { status: 303 } : conflict()
    const result = action()
    if (result.status === 303) this.db.prepare('INSERT INTO project_changes VALUES (?, ?, ?, ?)').run(org, actor, request, signature)
    return result
  }

  // Trusted local provisioning can opt into an existing workbench key.
  // Portal requests always get a fresh server-generated project key.
  create(token, org, body, id = randomUUID()) {
    return this.accounts.transaction(() => {
      const account = this.#account(token, org)
      if (!account?.admin) return forbidden()
      return this.#once(org, account.id, 'create', body, () => {
        const title = projectLabel(body.get('title'), 100)
        const lead = this.#user(org, body.get('lead'))
        if (!title || !lead) return problem(422, 'Enter a project name and an active team username for the lead.')
        if (this.db.prepare("SELECT 1 FROM memberships WHERE org=? AND space=? AND kind='personal'").get(org, id))
          return conflict()
        const inserted = this.db.prepare('INSERT OR IGNORE INTO projects VALUES (?, ?, ?)').run(org, id, title)
        if (!inserted.changes) return conflict()
        this.#setMember(org, id, lead.id, 'writer', 1)
        return { status: 303 }
      })
    })
  }

  // Trusted local configuration. A project source is pinned before any copy is opened.
  configureRepository(org, project, commit) {
    if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('expected a pinned Git commit')
    return this.accounts.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM memberships WHERE org=? AND space=? AND workbench=1').get(org, project))
        throw Error('project already has legacy workbench bindings')
      const existing = this.db.prepare('SELECT commit_hash FROM project_sources WHERE org=? AND project=?').get(org, project)
      if (existing) {
        if (existing.commit_hash !== commit) throw Error('project source is already pinned')
        return
      }
      this.db.prepare('INSERT INTO project_sources VALUES (?, ?, ?)').run(org, project, commit)
    })
  }

  change(token, org, id, action, taskId, body) {
    try {
      return this.accounts.transaction(() => {
        const board = this.authorize(token, org, id)
        if (!board) return unavailable()
        if (action === 'members' && board.member.lead) {
          return this.#once(org, board.account.id, [id, action], body, () => this.#changeMember(org, id, body))
        }
        if (action === 'tasks' && board.member.role === 'writer') {
          return this.#once(org, board.account.id, [id, action, taskId], body, () =>
            this.#changeTask(org, id, board.account.id, taskId, body))
        }
        return forbidden()
      })
    } catch (error) {
      if (isLastProjectLead(error)) return problem(409, 'Keep at least one active project lead.')
      throw error
    }
  }

  #changeMember(org, project, body) {
    const requested = body.get('role')
    const role = roles.get(requested)
    const targetId = body.get('user')
    const target = targetId ? this.#member(org, project, targetId) : this.#user(org, body.get('name'))
    if (!role || !target || (!targetId && requested === 'revoked')) return problem(422, 'Choose an active team member and a valid role.')
    if (targetId && body.get('version') !== String(target.version)) return conflict()
    const user = targetId ? target.user : target.id
    if (!targetId && this.#member(org, project, user)) return conflict()
    this.#setMember(org, project, user, ...role)
    return { status: 303 }
  }

  #changeTask(org, project, author, id, body) {
    const task = id && this.db.prepare('SELECT version FROM project_tasks WHERE org=? AND project=? AND id=?')
      .get(org, project, id)
    if (id && !task) return unavailable()
    if (task && body.get('version') !== String(task.version)) return conflict()
    const state = body.get('state')
    const title = projectLabel(body.get('title'), 160)
    const assignee = body.get('assignee') || null
    if (!title || !Object.hasOwn(taskStates, state)) return problem(422, 'Enter a task title and select a valid status.')
    if (assignee && this.#member(org, project, assignee)?.role !== 'writer')
      return problem(422, 'Choose an active collaborator or lead in this project.')
    if (task) {
      this.db.prepare(`UPDATE project_tasks SET title=?, state=?, assignee=?, version=version+1
        WHERE org=? AND project=? AND id=?`).run(title, state, assignee, org, project, id)
    } else {
      this.db.prepare('INSERT INTO project_tasks (org, project, id, title, state, author, assignee) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(org, project, randomUUID(), title, state, author, assignee)
    }
    return { status: 303 }
  }
}
