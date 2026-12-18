import { randomUUID } from 'node:crypto'

const rowColumns = `
  SELECT m.id AS binding, m.user, m.org, m.space, m.kind, m.holder_type AS holderType, m.name,
         m.role, m.version, g.generation, g.host, g.runtime, g.container, g.state,
         g.account_epoch AS accountEpoch, g.member_version AS memberVersion, s.commit_hash AS repoCommit
    FROM memberships m JOIN generations g ON g.binding = m.id
    LEFT JOIN project_sources s ON s.org=m.org AND s.project=m.space AND m.kind='project'
`

export class Registry {
  constructor(accounts) {
    this.accounts = accounts
    this.db = accounts.db
    this.db.exec('PRAGMA foreign_keys = ON')
    accounts.transaction(() => {
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS memberships (
        id INTEGER PRIMARY KEY, user TEXT NOT NULL REFERENCES users(id), org TEXT NOT NULL,
        space TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('personal', 'project')),
        holder_type TEXT NOT NULL CHECK(holder_type = 'user'),
        name TEXT NOT NULL UNIQUE, role TEXT NOT NULL CHECK(role IN ('writer', 'reader', 'revoked')),
        version INTEGER NOT NULL DEFAULT 1, UNIQUE(org, space, holder_type, user)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS generations (
        generation TEXT PRIMARY KEY, binding INTEGER NOT NULL REFERENCES memberships(id),
        host TEXT NOT NULL UNIQUE, account_epoch INTEGER NOT NULL, member_version INTEGER NOT NULL,
        runtime TEXT, container TEXT, state TEXT NOT NULL CHECK(state IN ('starting', 'ready', 'retired'))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS project_sources (
        org TEXT NOT NULL, project TEXT NOT NULL, commit_hash TEXT NOT NULL,
        PRIMARY KEY(org, project), FOREIGN KEY(org, project) REFERENCES projects(org, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS project_bindings (
        generation TEXT PRIMARY KEY REFERENCES generations(generation),
        project_id TEXT NOT NULL, repo_id TEXT NOT NULL, path TEXT NOT NULL CHECK(path='/work/repo')
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS live_generation ON generations(binding) WHERE state <> 'retired';
      CREATE TRIGGER IF NOT EXISTS fence_account AFTER UPDATE OF epoch ON users
      WHEN NEW.epoch <> OLD.epoch BEGIN
        UPDATE generations SET state = 'retired' WHERE state <> 'retired'
          AND binding IN (SELECT id FROM memberships WHERE user = NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS fence_member AFTER UPDATE OF version ON memberships
      WHEN NEW.version <> OLD.version BEGIN
        UPDATE generations SET state = 'retired' WHERE binding = NEW.id AND state <> 'retired';
      END;
      CREATE TABLE IF NOT EXISTS cleanup_jobs (
        generation TEXT PRIMARY KEY REFERENCES generations(generation),
        attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS schedule_retirement AFTER UPDATE OF state ON generations
      WHEN NEW.state = 'retired' AND OLD.state <> 'retired' BEGIN
        INSERT INTO cleanup_jobs(generation) VALUES (NEW.generation);
      END;
      CREATE TABLE IF NOT EXISTS native_offers (
        generation TEXT PRIMARY KEY REFERENCES generations(generation), device TEXT,
        lease TEXT NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL
          CHECK(state IN ('minting', 'offered', 'cleanup')), retry_at INTEGER NOT NULL DEFAULT 0, checked INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS devices (
        generation TEXT NOT NULL REFERENCES generations(generation), device TEXT NOT NULL,
        PRIMARY KEY(generation, device)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sessions (
        hash TEXT PRIMARY KEY, user TEXT NOT NULL REFERENCES users(id),
        epoch INTEGER NOT NULL, expires INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS grants (
        hash TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(hash) ON DELETE CASCADE,
        generation TEXT NOT NULL REFERENCES generations(generation), kind TEXT NOT NULL CHECK(kind IN ('ticket', 'lease')),
        expires INTEGER NOT NULL
      ) STRICT;
      `)
      const columns = this.db.prepare('PRAGMA table_info(memberships)').all()
      if (!columns.some(({ name }) => name === 'workbench')) {
        this.db.exec(`
          ALTER TABLE memberships ADD COLUMN workbench INTEGER NOT NULL DEFAULT 1 CHECK(workbench IN (0, 1));
          ALTER TABLE memberships ADD COLUMN lead INTEGER NOT NULL DEFAULT 0
            CHECK(lead IN (0, 1) AND (lead=0 OR (kind='project' AND role='writer')));
          CREATE UNIQUE INDEX member_identity ON memberships(org, space, user);
          INSERT OR IGNORE INTO org_members SELECT org, user FROM memberships;
          INSERT OR IGNORE INTO org_members SELECT 'lab', id FROM users u
            WHERE NOT EXISTS (SELECT 1 FROM org_members m WHERE m.user=u.id);
        `)
      }
      if (!columns.some(({ name }) => name === 'revision')) {
        this.db.exec(`
          ALTER TABLE memberships ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
          UPDATE memberships SET revision=version;
        `)
      }
      this.db.exec(`
        CREATE VIEW IF NOT EXISTS last_project_leads AS
          SELECT org, space, user FROM (
            SELECT m.org, m.space, m.user, COUNT(*) OVER (PARTITION BY m.org,m.space) AS leads
            FROM memberships m JOIN users u ON u.id=m.user JOIN org_members o ON o.org=m.org AND o.user=m.user
            WHERE m.lead=1 AND u.enabled=1
          ) WHERE leads=1;
        CREATE TRIGGER IF NOT EXISTS preserve_lead_on_role_change
          BEFORE UPDATE OF lead,org,space,user ON memberships
          WHEN OLD.lead=1 AND (NEW.lead=0 OR NEW.org<>OLD.org OR NEW.space<>OLD.space OR NEW.user<>OLD.user)
            AND EXISTS (SELECT 1 FROM last_project_leads WHERE org=OLD.org AND space=OLD.space AND user=OLD.user)
          BEGIN SELECT RAISE(ABORT, 'last active project lead'); END;
        CREATE TRIGGER IF NOT EXISTS preserve_lead_on_membership_delete BEFORE DELETE ON memberships
          WHEN OLD.lead=1 AND EXISTS (SELECT 1 FROM last_project_leads WHERE org=OLD.org AND space=OLD.space AND user=OLD.user)
          BEGIN SELECT RAISE(ABORT, 'last active project lead'); END;
        CREATE TRIGGER IF NOT EXISTS preserve_lead_on_disable BEFORE UPDATE OF enabled ON users
          WHEN OLD.enabled=1 AND NEW.enabled=0 AND EXISTS (SELECT 1 FROM last_project_leads WHERE user=OLD.id)
          BEGIN SELECT RAISE(ABORT, 'last active project lead'); END;
        CREATE TRIGGER IF NOT EXISTS preserve_lead_on_org_exit BEFORE DELETE ON org_members
          WHEN EXISTS (SELECT 1 FROM last_project_leads WHERE org=OLD.org AND user=OLD.user)
          BEGIN SELECT RAISE(ABORT, 'last active project lead'); END;
        CREATE TRIGGER IF NOT EXISTS org_members_identity BEFORE UPDATE OF org,user ON org_members
          BEGIN SELECT RAISE(ABORT, 'organization membership identity is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS fence_org_exit AFTER DELETE ON org_members BEGIN
          UPDATE memberships SET lead=0, role='revoked', version=version+1, revision=revision+1
            WHERE org=OLD.org AND user=OLD.user AND role<>'revoked';
        END;
      `)

    })
  }
  register({ user, org, space, kind, name }) {
    return this.accounts.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM org_members WHERE org=? AND user=?').get(org, user)) return undefined
      this.db.prepare(`INSERT INTO memberships (user, org, space, kind, holder_type, name, role)
        VALUES (?, ?, ?, ?, 'user', ?, 'writer') ON CONFLICT DO NOTHING`).run(user, org, space, kind, name)
      const row = this.membership(user, space, org)
      if (row?.name !== name || row.kind !== kind || !row.workbench) return undefined
      return row.id
    })
  }
  binding(user, space, org = 'lab') {
    return this.db.prepare(`
      SELECT m.*, s.commit_hash AS repoCommit FROM memberships m JOIN org_members o ON o.org=m.org AND o.user=m.user
      LEFT JOIN project_sources s ON s.org=m.org AND s.project=m.space AND m.kind='project'
      WHERE m.user=? AND m.space=? AND m.org=? AND m.role='writer'
        AND (m.workbench=1 OR s.commit_hash IS NOT NULL)
    `).get(user, space, org)
  }
  listSpaces(user, org) {
    return this.db.prepare(`
      SELECT space, kind, role FROM memberships WHERE user=? AND org=? AND workbench=1 AND role IN ('writer','reader')
      ORDER BY kind, space
    `).all(user, org)
  }
  membership(user, space, org = 'lab') {
    return this.db.prepare('SELECT * FROM memberships WHERE user=? AND space=? AND org=?').get(user, space, org)
  }
  current(binding) {
    return this.db.prepare(rowColumns + " WHERE binding=? AND state<>'retired'").get(binding)
  }
  reserve(binding, user, epoch, version) {
    const generation = randomUUID()
    this.db.prepare(`
      INSERT INTO generations (generation,binding,host,account_epoch,member_version,state)
      SELECT ?,m.id,?,u.epoch,m.version,'starting' FROM memberships m JOIN users u ON m.user=u.id
      JOIN org_members o ON o.org=m.org AND o.user=m.user
      LEFT JOIN project_sources s ON s.org=m.org AND s.project=m.space AND m.kind='project'
      WHERE m.id=? AND u.id=? AND u.enabled=1 AND u.epoch=? AND m.version=? AND m.role='writer'
        AND (m.workbench=1 OR s.commit_hash IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM cleanup_jobs j JOIN generations g ON g.generation=j.generation
                        WHERE g.binding=m.id)
      ON CONFLICT DO NOTHING
    `).run(generation, 'w-' + generation + '.team.test:8443', binding, user, epoch, version)
    return this.db.prepare(rowColumns + `
      WHERE binding=? AND g.state<>'retired' AND m.user=? AND g.account_epoch=? AND g.member_version=?
    `).get(binding, user, epoch, version)
  }
  ready(generation, info) {
    return this.accounts.transaction(() => {
      const row = this.generation(generation)
      if (row?.state !== 'starting') return row
      if (row.repoCommit) {
        const binding = info.projectBinding
        if (!binding?.projectId || !binding.repoId || binding.path !== '/work/repo') throw Error('invalid native project binding')
        this.db.prepare('INSERT INTO project_bindings VALUES (?, ?, ?, ?)')
          .run(generation, binding.projectId, binding.repoId, binding.path)
      }
      this.db.prepare("UPDATE generations SET state='ready', runtime=?, container=? WHERE generation=? AND state='starting'")
        .run(info.runtime, info.container, generation)
      return this.generation(generation)
    })
  }
  generation(id) {
    return this.db.prepare(rowColumns + ' WHERE generation=?').get(id)
  }
  route(host) {
    return this.db.prepare(rowColumns + `
      JOIN users u ON u.id=m.user JOIN org_members o ON o.org=m.org AND o.user=m.user
      WHERE g.host=? AND g.state='ready' AND m.role='writer'
        AND (m.workbench=1 OR s.commit_hash IS NOT NULL)
        AND g.member_version=m.version AND g.account_epoch=u.epoch AND u.enabled=1
    `).get(host ?? '')
  }
  role(binding, role, lead = 0) {
    return this.db.prepare('UPDATE memberships SET role=?, lead=?, revision=revision+1, version=version+(role<>?) WHERE id=? AND (role<>? OR lead<>?)')
      .run(role, lead, role, binding, role, lead).changes
  }
  retire(generation) {
    this.db.prepare("UPDATE generations SET state='retired' WHERE generation=? AND state<>'retired'").run(generation)
  }
  jobs(now = Date.now()) {
    return this.db.prepare(rowColumns + ' JOIN cleanup_jobs j ON j.generation=g.generation WHERE j.retry_at<=?').all(now)
  }
  retry(generation, now = Date.now()) {
    this.db.prepare('UPDATE cleanup_jobs SET attempts=attempts+1, retry_at=? WHERE generation=?')
      .run(now + 2000, generation)
  }
  complete(generation) {
    // Removal order keeps a crash between writes safe to retry.
    for (const table of ['native_offers', 'devices', 'cleanup_jobs']) {
      this.db.prepare('DELETE FROM ' + table + ' WHERE generation=?').run(generation)
    }
  }
  offer(generation) {
    return this.db.prepare('SELECT * FROM native_offers WHERE generation=?').get(generation)
  }
  beginOffer(generation, lease) {
    this.db.prepare("INSERT INTO native_offers (generation,lease,expires,state) VALUES (?,?,0,'minting')").run(generation, lease)
  }
  publishOffer(generation, device, expires) {
    this.db.prepare("UPDATE native_offers SET device=?, expires=?, state='offered' WHERE generation=? AND state='minting'")
      .run(device, expires, generation)
    this.db.prepare('INSERT OR IGNORE INTO devices VALUES (?,?)').run(generation, device)
  }
  markOfferCleanup(generation, retryAt = 0) {
    this.db.prepare("UPDATE native_offers SET state='cleanup', retry_at=? WHERE generation=?").run(retryAt, generation)
  }
  removeOffer(generation, purged) {
    if (purged) this.db.prepare('DELETE FROM devices WHERE generation=? AND device=(SELECT device FROM native_offers WHERE generation=?)')
      .run(generation, generation)
    this.db.prepare('DELETE FROM native_offers WHERE generation=?').run(generation)
  }
  recoverOffers() {
    this.db.exec("UPDATE native_offers SET state='cleanup', retry_at=0 WHERE state='minting'")
  }
  checkedOffer(generation) {
    this.db.prepare('UPDATE native_offers SET checked=1 WHERE generation=?').run(generation)
  }
  dueOffers(now = Date.now()) {
    return this.db.prepare(`SELECT g.host, o.expires, o.state FROM native_offers o JOIN generations g ON g.generation=o.generation
      WHERE g.state='ready' AND ((o.state='offered' AND (o.expires<=? OR (o.checked=0 AND o.expires<=?))) OR (o.state='cleanup' AND o.retry_at<=?))`)
      .all(now, now + 50_000, now)
  }
}
