import { randomUUID } from 'node:crypto'
import { ArtifactCursors, artifactScanLimit, scanArtifactPage } from './artifact-cursors.mjs'
import { ArtifactImportFiles } from './artifact-import-files.mjs'
import { checkArtifactMetadata, readArtifactText, SensitiveArtifactError } from './artifact-content.mjs'
import { digest } from './accounts.mjs'
import { limit, sha, snapshot, validArtifactFilename } from './exchange.mjs'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const versionActions = new Set(['download', 'withdraw', 'import', 'view', 'reference'])
const auditWindow = 10_000
const unresolvedAuditWindow = 60_000
const coalescedReads = new Set(['search', 'view', 'reference'])
const ttl = 10 * 60_000
const previewCleanupBatch = 32
const result = (status, message = '') => ({ status, message })
const missing = () => result(404, 'Project or version unavailable.')
const denied = () => result(403, 'Your current role cannot perform this action.')
const text = (bytes) => Buffer.from(bytes).toString('utf8')
const pendingImport = () => ({ ...result(202, 'Import completion is unconfirmed. Check its status before making another copy.'), audit: false })
const unverifiedImport = () => ({ ...result(503, 'The import cannot be verified. Check its status before making another copy.'), audit: false })
const importContextChanged = () => result(409, 'The original session, permissions or workbench changed. This request cannot resume.')

export class Artifacts {
  #cursors
  #importCursor = 0

  constructor(projects, { out = '/project-out', input = '/project-in', now = Date.now } = {}) {
    this.projects = projects
    this.access = projects.access
    this.accounts = projects.accounts
    this.registry = projects.registry
    this.db = projects.db
    this.out = out
    this.importFiles = new ArtifactImportFiles(input)
    this.now = now
    this.#cursors = new ArtifactCursors(now)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS artifact_previews (
        id TEXT PRIMARY KEY, org TEXT NOT NULL, project TEXT NOT NULL, actor TEXT NOT NULL REFERENCES users(id),
        session_hash TEXT NOT NULL, member_version INTEGER NOT NULL, audience TEXT NOT NULL,
        name TEXT NOT NULL, base INTEGER NOT NULL, digest TEXT NOT NULL, bytes BLOB NOT NULL, expires INTEGER NOT NULL,
        FOREIGN KEY(org, project) REFERENCES projects(org, id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS previews_actor ON artifact_previews(actor, expires);
      CREATE INDEX IF NOT EXISTS previews_expiration ON artifact_previews(expires, id);
      CREATE TABLE IF NOT EXISTS artifact_versions (
        id TEXT PRIMARY KEY, org TEXT NOT NULL, project TEXT NOT NULL, author TEXT NOT NULL REFERENCES users(id),
        name TEXT NOT NULL, version INTEGER NOT NULL, digest TEXT NOT NULL, bytes BLOB NOT NULL,
        published INTEGER NOT NULL, revoked INTEGER,
        UNIQUE(org, project, name, version), FOREIGN KEY(org, project) REFERENCES projects(org, id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS visible_artifact_version
        ON artifact_versions(org, project, name COLLATE NOCASE, name, version DESC) WHERE revoked IS NULL;
      CREATE INDEX IF NOT EXISTS visible_artifact_stream
        ON artifact_versions(org, project) WHERE revoked IS NULL;
      CREATE TABLE IF NOT EXISTS artifact_audit (
        sequence INTEGER PRIMARY KEY, at INTEGER NOT NULL, org TEXT NOT NULL, project TEXT NOT NULL,
        actor TEXT, action TEXT NOT NULL, status INTEGER NOT NULL, object_id TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS artifact_imports (
        id TEXT PRIMARY KEY, org TEXT NOT NULL, project TEXT NOT NULL, actor TEXT NOT NULL REFERENCES users(id),
        binding INTEGER NOT NULL REFERENCES memberships(id), artifact TEXT NOT NULL REFERENCES artifact_versions(id),
        generation TEXT NOT NULL REFERENCES generations(generation), member_revision INTEGER NOT NULL,
        session_hash TEXT NOT NULL, workbench TEXT NOT NULL, filename TEXT NOT NULL, digest TEXT NOT NULL,
        size INTEGER NOT NULL CHECK(size BETWEEN 0 AND 65536), created INTEGER NOT NULL,
        receipt INTEGER UNIQUE REFERENCES artifact_audit(sequence), file_dev TEXT, file_ino TEXT,
        proof_cleaned INTEGER NOT NULL DEFAULT 0 CHECK(proof_cleaned IN (0,1)),
        UNIQUE(org,project,actor,binding,artifact),
        CHECK((receipt IS NULL AND file_dev IS NULL AND file_ino IS NULL AND proof_cleaned=0)
          OR (receipt IS NOT NULL AND file_dev IS NOT NULL AND file_ino IS NOT NULL))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS artifact_imports_reconciliation ON artifact_imports(proof_cleaned) WHERE proof_cleaned=0;
      CREATE TABLE IF NOT EXISTS artifact_unresolved_denials (
        org TEXT NOT NULL, project TEXT NOT NULL, actor_key TEXT NOT NULL, action TEXT NOT NULL,
        window_start INTEGER NOT NULL, receipt INTEGER NOT NULL UNIQUE REFERENCES artifact_audit(sequence) ON DELETE CASCADE,
        last_at INTEGER NOT NULL, attempts INTEGER NOT NULL CHECK(attempts > 0),
        PRIMARY KEY(org, project, actor_key, action, window_start)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS artifact_audit_repeated_access
        ON artifact_audit(org,project,actor,action,status,object_id,at);
      CREATE INDEX IF NOT EXISTS artifact_audit_search_outcomes
        ON artifact_audit(org,project,actor,sequence DESC,status) WHERE action='search';
      CREATE INDEX IF NOT EXISTS artifact_audit_version_outcomes
        ON artifact_audit(org,project,actor,action,object_id,sequence DESC,status,at)
        WHERE action IN ('view','reference');
      CREATE INDEX IF NOT EXISTS artifact_audit_ai_reference_outcomes
        ON artifact_audit(org,project,actor,object_id,sequence DESC,status,at)
        WHERE action='ai_reference';
      CREATE INDEX IF NOT EXISTS artifact_audit_catalog_changes
        ON artifact_audit(org,project,sequence)
        WHERE (action='publish' AND status=201) OR (action='withdraw' AND status=200);
    `)
  }

  #workbench(board, org, project) {
    const binding = this.registry.binding(board.account.id, project, org)
    if (!binding?.repoCommit || binding.kind !== 'project' || !uuid.test(binding.name)) return undefined
    const row = this.registry.current(binding.id)
    return row && this.registry.route(row.host)
  }

  #read(action) {
    this.db.exec('BEGIN')
    try {
      const value = action()
      this.db.exec('COMMIT')
      return value
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  #alreadyAudited(org, project, action, actor, response, objectId, now) {
    if (action === 'view' || action === 'reference' || action === 'ai_reference') {
      const actions = action === 'ai_reference' ? "action='ai_reference'" : "action IN ('view','reference')"
      const latest = this.db.prepare(`
        SELECT status, at FROM artifact_audit
        WHERE org=? AND project=? AND actor IS ? AND action=? AND object_id IS ?
          AND ${actions}
          AND sequence>COALESCE((
            SELECT max(sequence) FROM artifact_audit
            WHERE org=? AND project=? AND ((action='publish' AND status=201) OR (action='withdraw' AND status=200))
          ),0)
        ORDER BY sequence DESC LIMIT 1
      `).get(org, project, actor, action, objectId, org, project)
      return latest?.status === response.status && latest.at > now - auditWindow && latest.at <= now
    }

    const receipt = this.db.prepare(`
      SELECT 1 FROM artifact_audit
      WHERE org=? AND project=? AND actor IS ? AND action=? AND status=? AND object_id IS ?
        AND at>=? AND at<=?
        AND sequence>COALESCE((
          SELECT max(sequence) FROM artifact_audit
          WHERE org=? AND project=? AND ((action='publish' AND status=201) OR (action='withdraw' AND status=200))
        ),0)
      LIMIT 1
    `).get(org, project, actor, action, response.status, objectId,
      now - auditWindow + 1, now, org, project)
    if (!receipt || action !== 'search') return !!receipt

    // For searches, 404 is an authorization denial. Preserve the first
    // receipt whenever access changes, even if that status occurred recently.
    const latest = this.db.prepare(`
      SELECT status FROM artifact_audit WHERE org=? AND project=? AND actor IS ? AND action='search'
      ORDER BY sequence DESC LIMIT 1
    `).get(org, project, actor)
    return (latest.status === 404) === (response.status === 404)
  }

  #countUnresolvedDenial(org, project, action, actor, now) {
    // Group by stored scopes only. An unknown path must not create a new bucket.
    if (!this.db.prepare('SELECT 1 FROM projects WHERE org=? AND id=?').get(org, project)) {
      org = ''
      project = ''
    }
    const actorKey = actor ?? ''
    const window = Math.floor(now / unresolvedAuditWindow) * unresolvedAuditWindow
    const existing = this.db.prepare(`
      UPDATE artifact_unresolved_denials SET attempts=attempts+1,last_at=max(last_at,?)
      WHERE org=? AND project=? AND actor_key=? AND action=? AND window_start=?
    `).run(now, org, project, actorKey, action, window)
    if (existing.changes) return
    const { lastInsertRowid } = this.db.prepare(`
      INSERT INTO artifact_audit(at,org,project,actor,action,status,object_id) VALUES (?,?,?,?,?,404,NULL)
    `).run(now, org, project, actor, action)
    this.db.prepare('INSERT INTO artifact_unresolved_denials VALUES (?,?,?,?,?,?,?,1)')
      .run(org, project, actorKey, action, window, lastInsertRowid, now)
  }

  #audited(token, org, project, action, operation, requestedVersion) {
    const coalesce = coalescedReads.has(action)
    const run = () => {
      const board = this.projects.authorize(token, org, project)
      const response = board ? operation(board) : missing()
      let objectId = response.objectId ?? null
      const versionDenied = response.status === 404 && requestedVersion !== undefined
      if (versionDenied) objectId = this.#knownVersionId(org, project, requestedVersion)
      return {
        response, objectId, unresolved: versionDenied && objectId === null,
        actor: board?.account.id ?? this.access.session(token)?.user ?? null,
      }
    }
    // Reauthorize and read the current data even on the no-write path. If a
    // receipt is needed, take the write lock and repeat the read under that lock.
    if (coalesce) {
      const repeated = this.#read(() => {
        const { response, actor, objectId, unresolved } = run()
        if (!unresolved && this.#alreadyAudited(org, project, action, actor, response, objectId, this.now())) return response
      })
      if (repeated) return repeated
    }
    return this.accounts.transaction(() => {
      const { response, actor, objectId, unresolved } = run()
      if (response.audit === false) return response
      const now = this.now()
      if (unresolved) this.#countUnresolvedDenial(org, project, action, actor, now)
      else if (!coalesce || !this.#alreadyAudited(org, project, action, actor, response, objectId, now))
        this.#insertAudit(now, org, project, actor, action, response.status, objectId)
      return response
    })
  }

  #knownVersionId(org, project, id) {
    return id && this.db.prepare('SELECT 1 FROM artifact_versions WHERE org=? AND project=? AND id=?')
      .get(org, project, id) ? id : null
  }

  #insertAudit(now, org, project, actor, action, status, objectId) {
    return this.db.prepare('INSERT INTO artifact_audit(at,org,project,actor,action,status,object_id) VALUES (?,?,?,?,?,?,?)')
      .run(now, org, project, actor, action, status, objectId).lastInsertRowid
  }

  #audience(org, project) {
    return JSON.stringify(this.projects.members(org, project).map(({ user, name }) => ({ user, name })))
  }

  #latest(org, project, name) {
    return this.db.prepare(`
      SELECT * FROM artifact_versions WHERE org=? AND project=? AND name=? ORDER BY version DESC LIMIT 1
    `).get(org, project, name)
  }

  #version(org, project, id) {
    return this.db.prepare('SELECT * FROM artifact_versions WHERE org=? AND project=? AND id=? AND revoked IS NULL')
      .get(org, project, id)
  }

  // AI callers use the same write transaction for the scoped read, receipt and
  // execution decision. Heartbeats may check visibility without loading content.
  executionReference(subject, org, project, id, maxBytes, visibilityOnly = false) {
    const board = this.projects.authorizeSubject(subject, org, project)
    const validId = typeof id === 'string' && uuid.test(id) ? id : null
    const allowed = board?.member.role === 'writer' && validId
    if (visibilityOnly) return allowed && this.db.prepare(`
      SELECT length(bytes) AS size FROM artifact_versions
      WHERE org=? AND project=? AND id=? AND revoked IS NULL AND length(bytes)<=?
    `).get(org, project, id, maxBytes)
    if (!this.db.isTransaction) throw Error('Execution reference requires a transaction')
    const version = allowed && this.db.prepare(`
      SELECT name,version,digest,bytes,length(bytes) AS size FROM artifact_versions
      WHERE org=? AND project=? AND id=? AND revoked IS NULL AND length(bytes)<=?
    `).get(org, project, id, maxBytes)
    const available = version && sha(version.bytes) === version.digest
    const actor = board?.account.id ?? subject?.user ?? null
    const objectId = available ? id : this.#knownVersionId(org, project, validId)
    const response = available ? result(200) : missing()
    const now = this.now()
    const action = 'ai_reference'
    if (!objectId) this.#countUnresolvedDenial(org, project, action, actor, now)
    else if (!this.#alreadyAudited(org, project, action, actor, response, objectId, now))
      this.#insertAudit(now, org, project, actor, action, response.status, objectId)
    return available ? version : undefined
  }

  #listing(board, org, project, query, before) {
    // Row IDs are append-only publication positions. New publications are
    // above a continuation's boundary; withdrawn rows disappear immediately.
    const candidates = this.db.prepare(`
      SELECT CAST(v.rowid AS TEXT) AS position,v.id,v.name,v.version,v.digest,
        length(v.bytes) AS size,v.published,u.name AS author
      FROM artifact_versions v INDEXED BY visible_artifact_stream JOIN users u ON u.id=v.author
      WHERE v.org=? AND v.project=? AND v.revoked IS NULL ${before ? 'AND v.rowid<?' : ''}
      ORDER BY v.rowid DESC LIMIT ?
    `).all(org, project, ...(before ? [BigInt(before)] : []), artifactScanLimit + 1)
    const { versions, ...page } = scanArtifactPage(candidates, query)
    return { board: { ...board, versions, canStage: !!this.#workbench(board, org, project) }, ...page }
  }

  list(token, org, project) {
    const listing = this.#read(() => {
      const board = this.projects.authorize(token, org, project)
      return board && this.#listing(board, org, project, '')
    })
    if (!listing) return undefined
    return this.#listingPage(listing, token, org, project)
  }

  #listingPage(listing, token, org, project) {
    const session = digest(token)
    const key = JSON.stringify([session, org, project, '', false])
    return { ...listing.board, page: this.#cursors.page(listing.board.account.id, session, key, listing) }
  }

  attachmentOptions(token, org, project, draftIds = []) {
    return this.#read(() => {
      const board = this.projects.authorize(token, org, project)
      if (board?.member.role !== 'writer') return []
      const versions = this.#listing(board, org, project, '').board.versions
      const pinned = new Set(draftIds.slice(0, 8).filter((id) => uuid.test(id)))
      if (!pinned.size) return versions
      const selected = this.db.prepare(`
        SELECT v.id,v.name,v.version FROM json_each(?) a JOIN artifact_versions v ON v.id=a.value
        WHERE v.org=? AND v.project=? AND v.revoked IS NULL ORDER BY a.key
      `).all(JSON.stringify([...pinned]), org, project)
      return [...selected, ...versions.filter(({ id }) => !pinned.has(id))]
    })
  }

  search(token, org, project, name, cursor = null, { attachment = false } = {}) {
    const query = typeof name === 'string' ? name.trim() : null
    const session = digest(token)
    const key = JSON.stringify([session, org, project, query?.toLowerCase(), attachment])
    const { before, scanned, ...response } = this.#audited(token, org, project, 'search', (board) => {
      if (attachment && board.member.role !== 'writer') return denied()
      const empty = () => ({ ...board, versions: [], canStage: !!this.#workbench(board, org, project) })
      if (query === null || !/^[a-zA-Z0-9_.-]{0,68}$/.test(query))
        return { ...result(422, 'Enter up to 68 letters, digits, periods, hyphens or underscores.'), board: empty() }
      const continuation = cursor === null ? undefined : this.#cursors.get(cursor, key)
      if (cursor !== null && continuation === undefined)
        return { ...result(422, 'Search page expired or unavailable. Start a new search.'), board: empty(), query }
      return { status: 200, query, ...this.#listing(board, org, project, query, continuation) }
    })
    if (response.status === 200)
      response.board.page = this.#cursors.page(response.board.account.id, session, key, { before, scanned })
    return response
  }

  async preview(token, org, project, name, retry = (operation) => operation()) {
    const runtime = await retry(() => this.#read(() => {
      const board = this.projects.authorize(token, org, project)
      return board && this.#workbench(board, org, project)
    }))
    let file, fault
    if (runtime) {
      try {
        file = await snapshot(this.out + '/' + runtime.name, name)
      } catch (error) {
        if (error.message === 'changed' || error.code === 'ENOENT')
          fault = result(409, 'Source changed or is missing. Stage the file and preview again.')
        else fault = result(422, error instanceof SensitiveArtifactError ? error.message :
          'Choose one regular UTF-8 .txt file, up to 64 KiB.')
      }
    }
    const { listing, ...response } = await retry(() => this.#audited(token, org, project, 'preview', (board) => {
      const current = this.#workbench(board, org, project)
      if (!current || current.generation !== runtime?.generation) return denied()
      if (!file) return fault
      const now = this.now()
      if (this.db.prepare('SELECT count(*) AS total FROM artifact_previews WHERE actor=? AND expires>?')
        .get(board.account.id, now).total >= 32)
        return result(429, 'Too many open previews. Confirm one or wait for previews to expire.')
      const id = randomUUID()
      const base = this.#latest(org, project, name)?.version ?? 0
      const audience = this.#audience(org, project)
      this.db.prepare('INSERT INTO artifact_previews VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, org, project, board.account.id, digest(token), current.memberVersion, audience,
          name, base, file.digest, Buffer.from(file.text), now + ttl)
      return { status: 200, objectId: id, listing: this.#listing(board, org, project, ''),
        review: { id, name, base, ...file, audience: JSON.parse(audience) } }
    }))
    if (listing) response.board = this.#listingPage(listing, token, org, project)
    return response
  }

  sweepExpiredPreviews() {
    const cutoff = this.now()
    if (!this.db.prepare('SELECT 1 FROM artifact_previews WHERE expires<=? LIMIT 1').get(cutoff)) return 0
    // Re-evaluate the exact expiry predicate while holding the same write lock as publication.
    return this.accounts.transaction(() => this.db.prepare(`
      DELETE FROM artifact_previews WHERE id IN (
        SELECT id FROM artifact_previews WHERE expires<=? ORDER BY expires,id LIMIT ?
      )
    `).run(cutoff, previewCleanupBatch).changes)
  }

  publish(token, org, project, form) {
    return this.#audited(token, org, project, 'publish', (board) => {
      if (board.member.role !== 'writer') return denied()
      const id = form.get('preview')
      if (!uuid.test(id ?? '')) return missing()
      const prior = this.#version(org, project, id)
      if (prior?.author === board.account.id && form.get('digest') === prior.digest &&
          form.get('base') === String(prior.version - 1)) {
        return { status: 200, objectId: id, replay: true }
      }
      const draft = this.db.prepare(`
        SELECT * FROM artifact_previews WHERE org=? AND project=? AND id=? AND actor=? AND session_hash=? AND expires>?
      `).get(org, project, id, board.account.id, digest(token), this.now())
      if (!draft) return missing()
      const binding = this.registry.binding(board.account.id, project, org)
      if (binding?.version !== draft.member_version) return denied()
      if (!validArtifactFilename(draft.name) || draft.bytes.length > limit ||
        form.get('digest') !== draft.digest || form.get('base') !== String(draft.base) || sha(draft.bytes) !== draft.digest)
        return result(422, 'Confirmation does not match the preview.')
      if (this.#audience(org, project) !== draft.audience)
        return result(409, 'Project membership changed. Preview again to confirm who can access this file.')
      let approvedText
      try {
        checkArtifactMetadata(draft.name)
        approvedText = readArtifactText(draft.bytes)
      } catch (error) {
        // Persisted drafts may predate the current rules. Check their bytes before publishing or rendering a conflict.
        return result(422, error instanceof SensitiveArtifactError ? error.message : 'Stage a regular UTF-8 .txt file again.')
      }
      const latest = this.#latest(org, project, draft.name)
      if ((latest?.version ?? 0) !== draft.base) {
        return { ...result(409, 'A newer version was published. Compare it with your preview before creating a new preview.'),
          objectId: id, review: { id, name: draft.name, text: approvedText, size: draft.bytes.length,
            digest: draft.digest, base: draft.base, audience: JSON.parse(draft.audience) },
          compare: { version: latest.version, text: latest.revoked === null ? text(latest.bytes) : null } }
      }
      this.db.prepare('INSERT INTO artifact_versions VALUES (?,?,?,?,?,?,?,?,?,NULL)')
        .run(id, org, project, draft.actor, draft.name, draft.base + 1, draft.digest, draft.bytes, this.now())
      this.db.prepare('DELETE FROM artifact_previews WHERE id=?').run(id)
      return { status: 201, objectId: id }
    })
  }

  version(token, org, project, id, action) {
    if (!versionActions.has(action)) return missing()
    const requestedVersion = typeof id === 'string' && uuid.test(id) ? id : null
    if (action === 'import') return this.#import(token, org, project, requestedVersion)
    return this.#audited(token, org, project, action, (board) => {
      const version = requestedVersion && this.#version(org, project, requestedVersion)
      if (!version || sha(version.bytes) !== version.digest) return missing()
      switch (action) {
        case 'download':
          return { status: 200, objectId: id, version }
        case 'view':
        case 'reference':
          return { status: 200, objectId: id, details: {
            account: board.account, project: board.project, id, name: version.name, version: version.version,
            digest: version.digest, size: version.bytes.length,
            ...(action === 'view' ? { text: text(version.bytes), canStage: !!this.#workbench(board, org, project) } : {}),
          } }
        case 'withdraw':
          if (!board.member.lead) return denied()
          this.db.prepare('UPDATE artifact_versions SET revoked=? WHERE id=?').run(this.now(), id)
          return { status: 200, objectId: id }
        default:
          return missing()
      }
    }, requestedVersion)
  }

  #importOperation(board, org, project, artifact) {
    return this.db.prepare(`
      SELECT * FROM artifact_imports WHERE org=? AND project=? AND actor=? AND binding=? AND artifact=?
    `).get(org, project, board.account.id, board.member.id, artifact)
  }

  #importVersion(org, project, id) {
    const version = id && this.#version(org, project, id)
    if (version && validArtifactFilename(version.name) && Number.isSafeInteger(version.version) && version.version > 0 &&
      version.bytes.length <= limit && sha(version.bytes) === version.digest) return version
  }

  #sameImportContext(operation, board, runtime, token) {
    return operation.member_revision === board.member.version && operation.generation === runtime?.generation &&
      operation.session_hash === digest(token)
  }

  #import(token, org, project, id) {
    const intent = this.#audited(token, org, project, 'import', (board) => {
      const version = this.#importVersion(org, project, id)
      if (!version) return missing()
      const runtime = this.#workbench(board, org, project)
      if (!runtime) return { ...denied(), objectId: id }
      const prior = this.#importOperation(board, org, project, id)
      if (prior) return { operation: prior.id, audit: false }

      const operation = {
        id: randomUUID(), workbench: runtime.name, filename: 'v' + version.version + '-' + version.name,
      }
      try {
        if (this.importFiles.exists(operation))
          return { ...result(409, 'A file already uses this name. This request has no import receipt.'), objectId: id }
      } catch {
        return unverifiedImport()
      }
      this.db.prepare(`
        INSERT INTO artifact_imports
          (id,org,project,actor,binding,artifact,generation,member_revision,session_hash,workbench,filename,digest,size,created)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(operation.id, org, project, board.account.id, board.member.id, id, runtime.generation, board.member.version,
        digest(token), operation.workbench, operation.filename, version.digest, version.bytes.length, this.now())
      return { operation: operation.id, audit: false }
    }, id)
    if (!intent.operation) return intent

    // The intent is committed. A separate write lock fences permission and
    // publication. On rollback the private hard link can prove the effect on retry.
    return this.#audited(token, org, project, 'import', (board) => {
      const version = this.#importVersion(org, project, id)
      if (!version) return missing()
      const runtime = this.#workbench(board, org, project)
      if (!runtime) return { ...denied(), objectId: id }
      const operation = this.#importOperation(board, org, project, id)
      if (operation?.id !== intent.operation || operation.workbench !== runtime.name || operation.digest !== version.digest)
        return unverifiedImport()

      let proof
      try {
        if (operation.receipt !== null)
          return this.importFiles.completed(operation) ? { status: 200, replay: true, audit: false } : unverifiedImport()
        proof = this.importFiles.proof(operation, { sync: true })
        if (!proof) {
          if (this.importFiles.exists(operation))
            return { ...result(409, 'The destination already exists. This request has no verified import receipt.'), objectId: id }
          if (!this.#sameImportContext(operation, board, runtime, token))
            return { ...importContextChanged(), objectId: id }
          this.importFiles.publish(operation, version.bytes)
          proof = this.importFiles.proof(operation, { sync: true })
        }
      } catch {
        return unverifiedImport()
      }
      if (!proof) return unverifiedImport()
      this.#recordImport(operation, proof)
      return { status: 201, objectId: id, audit: false }
    }, id)
  }

  #recordImport(operation, proof) {
    const receipt = this.#insertAudit(this.now(), operation.org, operation.project, operation.actor, 'import', 201, operation.artifact)
    const update = this.db.prepare('UPDATE artifact_imports SET receipt=?, file_dev=?, file_ino=? WHERE id=? AND receipt IS NULL')
      .run(receipt, proof.dev, proof.ino, operation.id)
    if (update.changes !== 1) throw Error('Import receipt no longer pending')
  }

  importStatus(token, org, project, id) {
    return this.#read(() => {
      const board = this.projects.authorize(token, org, project)
      if (!board || !this.#importVersion(org, project, id)) return missing()
      if (board.member.role !== 'writer') return denied()
      const operation = this.#importOperation(board, org, project, id)
      if (!operation) return result(404, 'No import receipt or saved request is available.')
      try {
        if (operation.receipt === null) {
          const runtime = this.#workbench(board, org, project)
          if (!this.#sameImportContext(operation, board, runtime, token) && !this.importFiles.exists(operation))
            return importContextChanged()
          return pendingImport()
        }
        return this.importFiles.completed(operation) ? result(200, 'The import is complete.') : unverifiedImport()
      } catch {
        return unverifiedImport()
      }
    })
  }

  reconcileImports() {
    const batch = this.db.prepare(`
      SELECT rowid, * FROM artifact_imports WHERE proof_cleaned=0 AND rowid>? ORDER BY rowid LIMIT 16
    `).all(this.#importCursor)
    for (const row of batch) {
      this.#importCursor = row.rowid
      if (row.receipt === null) {
        let proof
        try {
          proof = this.importFiles.proof(row)
        } catch {
          continue
        }
        if (!proof) continue
      }
      this.accounts.transaction(() => {
        const operation = this.db.prepare('SELECT * FROM artifact_imports WHERE id=?').get(row.id)
        if (!operation || operation.proof_cleaned) return
        if (operation.receipt === null) {
          let proof
          try {
            proof = this.importFiles.proof(operation, { sync: true })
          } catch {
            return
          }
          if (proof) this.#recordImport(operation, proof)
          return
        }
        try {
          this.importFiles.clearProof(operation)
        } catch {
          return
        }
        this.db.prepare('UPDATE artifact_imports SET proof_cleaned=1 WHERE id=?').run(operation.id)
      })
    }
    if (batch.length < 16) this.#importCursor = 0
  }
}
