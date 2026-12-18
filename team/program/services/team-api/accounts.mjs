import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { digest, passwordHash, passwordMatches, secret, validName, validPassword } from './account-credentials.mjs'
import { LogoutQueue } from './logout-queue.mjs'

export { digest, secret } from './account-credentials.mjs'
export const isSqliteBusy = (error) => error?.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(error.errcode & 0xff)
export const isLastProjectLead = (error) => error.message === 'last active project lead'

export class Accounts {
  #logoutQueue

  get logoutQueue() {
    return this.#logoutQueue ??= new LogoutQueue(this.db.location())
  }

  constructor(file, now = Date.now) {
    this.now = now
    this.db = new DatabaseSync(file)
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, password TEXT NOT NULL,
        admin INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, epoch INTEGER NOT NULL DEFAULT 1, session_epoch INTEGER NOT NULL DEFAULT 1
      ) STRICT;
      CREATE TABLE IF NOT EXISTS org_members (
        org TEXT NOT NULL, user TEXT NOT NULL REFERENCES users(id), PRIMARY KEY (org, user)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS codes (
        hash TEXT PRIMARY KEY, purpose TEXT NOT NULL, target TEXT NOT NULL,
        epoch INTEGER, expires INTEGER NOT NULL, UNIQUE (purpose, target)
      ) STRICT;
    `)
    if (!this.db.prepare('PRAGMA table_info(users)').all().some(({ name }) => name === 'session_epoch')) {
      this.transaction(() => {
        if (!this.db.prepare('PRAGMA table_info(users)').all().some(({ name }) => name === 'session_epoch')) {
          this.db.exec('ALTER TABLE users ADD COLUMN session_epoch INTEGER NOT NULL DEFAULT 1')
          this.db.exec('UPDATE users SET session_epoch = epoch')
        }
      })
    }
  }
  transaction(action, { deferred = false } = {}) {
    this.db.exec(deferred ? 'BEGIN DEFERRED' : 'BEGIN IMMEDIATE')
    try {
      const result = action()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  #create(name, password, admin) {
    const id = randomUUID()
    this.db.prepare('INSERT INTO users (id, name, password, admin) VALUES (?, ?, ?, ?)').run(
      id, name, passwordHash(password), admin,
    )
    this.db.prepare("INSERT INTO org_members VALUES ('lab', ?)").run(id)
    return id
  }
  bootstrap(name, password) {
    if (!validName(name)) throw Error('invalid login name')
    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM users LIMIT 1').get()) throw Error('already initialized')
      return this.#create(name, password, 1)
    })
  }
  active(id) {
    return this.db.prepare('SELECT id, name, admin, epoch, session_epoch AS sessionEpoch FROM users WHERE id = ? AND enabled = 1').get(id)
  }
  listMembers(actor) {
    if (!this.active(actor)?.admin) return null
    return this.db.prepare('SELECT name, enabled FROM users WHERE admin=0 ORDER BY name').all()
  }
  check(name, password) {
    if (!validName(name) || !validPassword(password)) return null
    const row = this.db.prepare('SELECT * FROM users WHERE name = ?').get(name)
    if (!passwordMatches(password, row?.password) || !row?.enabled) return null
    const current = this.active(row.id)
    return current?.epoch === row.epoch ? current : null
  }
  issue(actor, purpose, name) {
    return this.transaction(() => {
      if (!this.active(actor)?.admin || !validName(name)) return null
      const row = this.db.prepare('SELECT id, enabled, epoch FROM users WHERE name = ?').get(name)
      if (purpose !== 'invite' && purpose !== 'reset') return null
      if (purpose === 'invite' ? row : !row?.enabled) return null
      this.sweepCodes()
      const code = secret()
      this.db.prepare(`
        INSERT OR REPLACE INTO codes (hash, purpose, target, epoch, expires) VALUES (?, ?, ?, ?, ?)
      `).run(digest(code), purpose, row?.id ?? name, row?.epoch ?? null, this.now() + 30 * 60_000)
      return code
    })
  }
  consume(purpose, code, password) {
    if (!validPassword(password)) return null
    return this.transaction(() => {
      this.sweepCodes()
      const key = digest(code)
      const entry = this.db.prepare('SELECT * FROM codes WHERE hash = ? AND purpose = ? AND expires > ?')
        .get(key, purpose, this.now())
      if (!entry) return null
      let user
      if (purpose === 'invite') {
        user = this.#create(entry.target, password, 0)
      } else {
        const current = this.active(entry.target)
        if (current?.epoch !== entry.epoch) return null
        user = current.id
        this.db.prepare('UPDATE users SET password = ?, epoch = epoch + 1, session_epoch = session_epoch + 1 WHERE id = ?').run(
          passwordHash(password), user,
        )
      }
      this.db.prepare('DELETE FROM codes WHERE hash = ?').run(key)
      return user
    })
  }
  enroll(org, user) {
    return this.db.prepare('INSERT OR IGNORE INTO org_members VALUES (?, ?)').run(org, user).changes
  }
  removeOrgMember(org, user) {
    return this.db.prepare('DELETE FROM org_members WHERE org=? AND user=?').run(org, user).changes
  }
  disable(actor, name, stillAuthorized = () => true) {
    return this.transaction(() => {
      if (!stillAuthorized() || !this.active(actor)?.admin || !validName(name)) return null
      const row = this.db.prepare('SELECT id, admin FROM users WHERE name = ? AND enabled = 1').get(name)
      if (!row || row.admin) return null
      this.db.prepare('UPDATE users SET enabled = 0, epoch = epoch + 1, session_epoch = session_epoch + 1 WHERE id = ?').run(row.id)
      this.db.prepare("DELETE FROM codes WHERE purpose = 'reset' AND target = ?").run(row.id)
      return row.id
    })
  }
  logout(id) {
    this.db.prepare('UPDATE users SET session_epoch = session_epoch + 1 WHERE id = ?').run(id)
  }
  sweepCodes() {
    this.db.prepare('DELETE FROM codes WHERE expires <= ?').run(this.now())
  }
  close() {
    this.#logoutQueue?.close()
    this.db.close()
  }
}
