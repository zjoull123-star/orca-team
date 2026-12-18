import { randomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { ArtifactCursors, artifactScanLimit, scanArtifactPage } from '../artifact-cursors.mjs'
import { ArtifactImportFiles } from '../artifact-import-files.mjs'
import { checkArtifactMetadata, readArtifactText, SensitiveArtifactError } from '../artifact-content.mjs'
import { digest } from '../account-credentials.mjs'
import { sha, snapshot, validArtifactFilename } from '../exchange.mjs'
import { portalTransaction } from './portal.mjs'
import { requestTransaction } from './pool.mjs'

const key = /^[a-f0-9]{64}$/
const versionActions = new Set(['view', 'reference', 'download', 'withdraw'])
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const result = (status, message = '') => ({ status, message })
const denied = () => result(403, 'Your current permissions do not allow this action.')
const missing = () => result(404, 'Project or version unavailable.')
const pending = () => result(202, 'Import completion is unconfirmed. Check its status before making another copy.')
const uncertain = () => result(503, 'The import cannot be verified. Check its status before making another copy.')
const changed = () => result(409, 'The original session, permissions or workbench changed. This request cannot resume.')
const occupied = () => result(409, 'A file already uses this name. The destination has been preserved.')

function textOf(version) {
  if (!version || !validArtifactFilename(version.name) || sha(version.bytes) !== version.digest) throw Error('Invalid snapshot')
  checkArtifactMetadata(version.name)
  return readArtifactText(version.bytes)
}

async function privateRoot(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || await realpath(path) !== path) throw Error('Invalid artifact root')
  const stat = await lstat(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077) throw Error('Artifact root must be private')
}

export async function postgresArtifacts(pool, { input, out }) {
  await Promise.all([privateRoot(input), privateRoot(out)])
  if (input === out || input.startsWith(out + '/') || out.startsWith(input + '/')) throw Error('Separate artifact roots required')
  const { rows: [{ ok }] } = await pool.query(`
    SELECT to_regclass('team.text_drafts') IS NOT NULL
      AND to_regprocedure('team.text_target(uuid)') IS NOT NULL
      AND count(*)=4 AND bool_and(c.relrowsecurity AND c.relforcerowsecurity
        AND c.relowner<>(SELECT oid FROM pg_roles WHERE rolname=current_user))
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid='team.artifact_versions'::regclass
        AND a.attname='catalog_position' AND NOT a.attisdropped)
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid='team.artifact_audit'::regclass
        AND a.attname='denial_minute' AND NOT a.attisdropped) AS ok
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='team' AND c.relname IN ('artifact_previews','artifact_versions','artifact_imports','artifact_audit')
  `)
  if (!ok) throw Error('PostgreSQL artifact schema is invalid')
  return new Artifacts(pool, input, out)
}

class Artifacts {
  constructor(pool, input, out) {
    this.pool = pool
    this.cursors = new ArtifactCursors()
    this.files = new ArtifactImportFiles(input, { workbenchPattern: key })
    this.out = out
  }

  async run(token, slug, id, action, operation, requestedVersion, textGeneration) {
    if (!uuid.test(id ?? '')) return missing()
    return await portalTransaction(this.pool, token, true, async (client, account) => {
      if (account.slug !== slug) return missing()
      if (textGeneration) {
        // Serialize a single member's file operations without stalling other workbenches or discussion reads.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('text:' || $1,6112026))", [textGeneration])
        await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1,6112026))', [account.org])
      } else await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,6112026))', [account.org])
      const { rows: [ctx] } = await client.query('SELECT * FROM team.artifact_context($1)', [id])
      const reply = ctx ? await operation(client, ctx, account) : missing()
      if (action && !reply.quiet) await client.query('SELECT team.artifact_log($1,$2,$3,$4)',
        [id, action, reply.status, reply.objectId ?? (uuid.test(requestedVersion ?? '') ? requestedVersion : null)])
      return reply
    }) ?? missing()
  }

  list(token, slug, project) {
    return this.search(token, slug, project, '', null, { action: 'list' })
  }

  async selectedVersions(client, org, project, ids) {
    if (!ids.length) return []
    return (await client.query(`
      SELECT v.id,v.name,v.version
      FROM unnest($3::uuid[]) WITH ORDINALITY chosen(id,position)
      JOIN team.artifact_versions v ON v.id=chosen.id
      WHERE v.org=$1 AND v.project=$2 AND v.revoked IS NULL
      ORDER BY chosen.position
    `, [org, project, ids])).rows
  }

  async search(token, slug, project, value, cursor, { action = 'search', attachment = false, selected = [], cursorScope = null } = {}) {
    const query = typeof value === 'string' ? value.trim() : null
    const session = digest(token)
    const response = await this.run(token, slug, project, action, async (client, ctx, account) => {
      if (attachment && ctx.role !== 'writer') return denied()
      const model = { account, project: { id: project, title: ctx.title }, member: { lead: ctx.lead },
        attachmentPicker: ctx.role === 'writer', canStage: !!ctx.generation, generation: ctx.generation }
      const empty = (status, message) => ({ status, message, board: { ...model, versions: [] }, query: query ?? '' })
      if (query === null || !/^[a-zA-Z0-9_.-]{0,68}$/.test(query))
        return empty(422, 'Enter up to 68 letters, digits, periods, hyphens or underscores.')
      const scope = JSON.stringify([session, account.org, project, query.toLowerCase(), attachment, cursorScope, ctx.member_version])
      const before = cursor === null ? null : this.cursors.get(cursor, scope)
      if (before === undefined) return empty(422, 'Search page expired or unavailable. Start a new search.')
      let pinned = []
      if (attachment) {
        if (selected.length > 8 || !selected.every(id => uuid.test(id)) || new Set(selected).size !== selected.length)
          return empty(422, 'Select up to eight distinct published versions.')
        pinned = await this.selectedVersions(client, account.org, project, selected)
        if (pinned.length !== selected.length) return empty(404, 'One or more selected versions are unavailable. Search again.')
      }
      const { rows } = await client.query(`
        WITH candidates AS MATERIALIZED (
          SELECT v.catalog_position::text AS position,v.id,v.name,v.version,octet_length(v.bytes) AS size,v.author
          FROM team.artifact_versions v WHERE v.org=$1 AND v.project=$2 AND v.revoked IS NULL
            ${before === null ? '' : 'AND v.catalog_position < $4::bigint'}
          ORDER BY v.catalog_position DESC LIMIT $3
        )
        SELECT c.position,c.id,c.name,c.version,c.size,coalesce(d.name,'Former member') AS author
        FROM candidates c LEFT JOIN team.portal_directory($2::uuid) d ON d.actor=c.author
        ORDER BY c.position::bigint DESC
      `, [account.org, project, artifactScanLimit + 1, ...(before === null ? [] : [before])])
      const { versions, ...window } = scanArtifactPage(rows, query)
      return { status: 200, query, pinned, continuation: { scope, window }, board: { ...model, versions } }
    })
    if (response.continuation) {
      const { scope, window } = response.continuation
      const { account } = response.board
      response.board.page = this.cursors.page(JSON.stringify([account.org, account.actor]), session, scope, window)
      delete response.continuation
    }
    return response
  }

  async preview(token, slug, project, name) {
    const initial = await this.run(token, slug, project, null, async (_client, ctx) =>
      ctx.generation ? ctx : denied())
    if (initial.status === 404) return initial
    let file
    let failure
    if (initial.generation) {
      try {
        const source = this.out + '/' + initial.workbench
        if (!(await lstat(source)).isDirectory()) throw Error('Invalid source directory')
        file = await snapshot(source, name)
      } catch (error) {
        failure = error.message === 'changed' || error.code === 'ENOENT' ?
          result(409, 'Source changed or is missing. Stage the file and preview again.') :
          result(422, error instanceof SensitiveArtifactError ? error.message : 'Choose a regular UTF-8 .txt file up to 64 KiB.')
      }
    }
    return this.run(token, slug, project, 'preview', async (client, ctx, account) => {
      if (!ctx.generation || ctx.generation !== initial.generation) return denied()
      if (!file) return failure
      const { rows: [saved] } = await client.query('SELECT * FROM team.artifact_prepare($1,$2,$3,$4,$5)',
        [project, ctx.generation, name, file.digest, Buffer.from(file.text)])
      if (saved.status === 409) {
        const current = saved.id && await this.versionRow(client, account.org, project, saved.id)
        return { ...result(409, saved.base === null ? 'Stage the selected draft again.' :
          !saved.id ? 'The latest version was withdrawn. Create a new draft with a different filename to publish your changes.' :
          'Source conflict. Import the latest available version, copy it and merge your changes before staging again.'),
          ...(saved.base === null ? {} : { compare: { version: saved.base, text: current?.text ?? null },
            review: { ...file, name, audience: [], base: 'outdated or unknown' } }) }
      }
      if (saved.status !== 200) return result(saved.status, 'Preview unavailable. Check permissions or wait for earlier previews to expire.')
      return { status: 200, objectId: saved.id, review: { ...saved, ...file, name } }
    })
  }

  publish(token, slug, project, form) {
    return this.run(token, slug, project, 'publish', async (client, ctx, account) => {
      if (ctx.role !== 'writer') return denied()
      const id = form.get('preview'), hash = form.get('digest'), base = form.get('base')
      if (!uuid.test(id ?? '')) return missing()
      if (!key.test(hash ?? '') || !/^(?:0|[1-9][0-9]{0,8})$/.test(base ?? ''))
        return result(422, 'Confirmation does not match the preview.')
      const { rows: [draft] } = await client.query(`
        SELECT name,bytes,base,digest,audience FROM team.artifact_previews WHERE org=$1 AND project=$2 AND id=$3
      `, [account.org, project, id])
      let text
      if (draft) {
        try {
          text = textOf(draft)
        } catch (error) {
          return result(422, error instanceof SensitiveArtifactError ? error.message : 'Stage a valid UTF-8 text file again.')
        }
      }
      const { rows: [change] } = await client.query('SELECT * FROM team.artifact_publish($1,$2,$3,$4)',
        [project, id, base, hash])
      if (change.status === 200) return { status: 200, quiet: true }
      if (change.status === 201) return { status: 201, objectId: id }
      if (change.status === 403) return denied()
      if (change.status === 404) return missing()
      if (change.status === 422) return result(422, 'Confirmation does not match the preview.')
      if (!draft || change.current_version === null)
        return result(409, 'Project membership changed. Preview again to confirm the current audience.')
      const current = change.current_id && await this.versionRow(client, account.org, project, change.current_id)
      return { ...result(409, !change.current_id ? 'The latest version was withdrawn. Use a new filename.' :
        'A newer version was published. Review the versions before previewing again.'),
        review: { id, name: draft.name, text, base: draft.base, digest: draft.digest, size: draft.bytes.length,
          audience: draft.audience }, compare: { version: change.current_version, text: current?.text ?? null } }
    })
  }

  async versionRow(client, org, project, id) {
    if (!uuid.test(id ?? '')) return
    const { rows: [row] } = await client.query(`
      SELECT id,name,version,digest,bytes,derived_from FROM team.artifact_versions WHERE org=$1 AND project=$2 AND id=$3
    `, [org, project, id])
    try {
      return { ...row, text: textOf(row) }
    } catch {
      return
    }
  }

  version(token, slug, project, id, action) {
    if (!versionActions.has(action)) return missing()
    return this.run(token, slug, project, action, async (client, ctx, account) => {
      if (!uuid.test(id ?? '')) return missing()
      if (action === 'withdraw') {
        const visible = await client.query(
          'SELECT 1 FROM team.artifact_versions WHERE org=$1 AND project=$2 AND id=$3', [account.org, project, id])
        if (!visible.rowCount) return missing()
        const { rows: [{ status }] } = await client.query('SELECT team.artifact_withdraw($1,$2) AS status', [project, id])
        return status === 200 ? { status, objectId: id } : status === 403 ? denied() : missing()
      }
      const row = await this.versionRow(client, account.org, project, id)
      if (!row) return missing()
      return { status: 200, objectId: id, version: row, details: {
        account, project: { id: project, title: ctx.title }, ...row, size: row.bytes.length, canStage: !!ctx.generation,
      } }
    }, id)
  }

  async operation(client, account, project, id) {
    return (await client.query(`
      SELECT * FROM team.artifact_imports WHERE org=$1 AND project=$2 AND actor=$3 AND artifact=$4
        AND generation=(SELECT generation FROM team.text_target($2))
    `, [account.org, project, account.actor, id])).rows[0]
  }

  sameContext(row, ctx, token) {
    return row.generation === ctx.generation && row.member_version === ctx.member_version &&
      row.session === digest(token) && row.workbench === ctx.workbench
  }

  async import(token, slug, project, id) {
    const intent = await this.run(token, slug, project, 'import', async (client, ctx, account) => {
      const version = await this.versionRow(client, account.org, project, id)
      if (!version) return missing()
      if (!ctx.generation) return denied()
      const prior = await this.operation(client, account, project, id)
      if (prior) return { id: prior.id, quiet: true }
      const operation = { id: randomUUID(), workbench: ctx.workbench, filename: 'v' + version.version + '-' + version.name }
      try {
        if (this.files.exists(operation)) return occupied()
      } catch {
        return uncertain()
      }
      const { rows: [{ saved }] } = await client.query('SELECT team.artifact_intent($1,$2,$3) AS saved',
        [project, id, operation.id])
      return saved ? { id: saved, quiet: true } : uncertain()
    }, id)
    if (!intent.id) return intent
    // Intent is durable. The second transaction fences permission and files.
    // SQL rollback cannot remove a durable link. The worker verifies the proof.
    const completed = await this.run(token, slug, project, 'import', async (client, ctx, account) => {
      const version = await this.versionRow(client, account.org, project, id)
      if (!version) return missing()
      if (!ctx.generation) return denied()
      const { rows: [operation] } = await client.query('SELECT * FROM team.artifact_claim($1,$2)', [project, intent.id])
      if (!operation || operation.generation !== ctx.generation || operation.workbench !== ctx.workbench || operation.digest !== version.digest)
        return uncertain()
      let proof
      try {
        if (operation.file_ino !== null) return this.files.completed(operation) ? { status: 200, quiet: true, receipt: operation } : uncertain()
        proof = this.files.proof(operation, { sync: true })
        if (!proof) {
          if (this.files.exists(operation)) return occupied()
          if (!this.sameContext(operation, ctx, token)) return changed()
          this.files.publish(operation, version.bytes)
          proof = this.files.proof(operation, { sync: true })
        }
      } catch {
        return uncertain()
      }
      if (!proof) return uncertain()
      const { rows: [{ saved }] } = await client.query('SELECT team.artifact_finish($1,$2,$3) AS saved',
        [operation.id, proof.dev, proof.ino])
      return saved ? { status: 201, quiet: true, receipt: { ...operation, file_dev: proof.dev, file_ino: proof.ino } } : uncertain()
    }, id)
    if (!completed.receipt) return completed
    // Only after COMMIT: unlink the verified gateway proof before opening the single-link inbox.
    // The existing worker owns retries and proof_cleaned if we crash or lose the acknowledgement.
    try {
      this.files.clearProof(completed.receipt)
      return this.files.completed(completed.receipt) ? { status: completed.status, quiet: true } : uncertain()
    } catch {
      return uncertain()
    }
  }

  importStatus(token, slug, project, id) {
    return this.run(token, slug, project, null, async (client, ctx, account) => {
      if (!await this.versionRow(client, account.org, project, id)) return missing()
      if (ctx.role !== 'writer') return denied()
      const operation = await this.operation(client, account, project, id)
      if (!operation) return result(404, 'No import receipt or saved request is available.')
      try {
        if (operation.file_ino === null)
          return !this.sameContext(operation, ctx, token) && !this.files.exists(operation) ? changed() : pending()
        return this.files.completed(operation) ? result(200, 'The import is complete.') : uncertain()
      } catch {
        return uncertain()
      }
    })
  }
}

export function startArtifactMaintenance(pool, files) {
  let active
  let stopping = false

  const sweep = () => pool.query('SELECT team.artifact_sweep_expired()')
  const reconcile = () => requestTransaction(pool, true, async (client) => {
    const { rows: claims } = await client.query('SELECT * FROM team.artifact_take_imports(16)')
    for (const claim of claims) {
      const key = [claim.org, claim.id]
      const { rows: [row] } = await client.query('SELECT * FROM team.artifact_work_read($1,$2)', key)
      if (!row) continue
      let proof
      let cleaned = false
      try {
        if (row.file_ino === null) proof = files.proof(row, { sync: true })
        else {
          files.clearProof(row)
          cleaned = true
        }
      } catch {
        // Filesystem uncertainty never authorizes a new background copy.
      }
      if (proof) {
        // A rejected receipt must leave this proof intact and let other rows progress.
        await client.query('SAVEPOINT artifact_receipt')
        try {
          await client.query('SELECT team.artifact_work_finish($1,$2,$3,$4)', [...key, proof.dev, proof.ino])
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT artifact_receipt')
        }
        await client.query('RELEASE SAVEPOINT artifact_receipt')
      }
      await client.query('SELECT team.artifact_work_retry($1,$2,$3)', [...key, cleaned])
    }
  })
  const timer = setInterval(() => {
    if (!stopping && !active) active = (async () => {
      await sweep().catch(() => {})
      if (!stopping) await reconcile().catch(() => {})
    })().finally(() => { active = null })
  }, 500).unref()
  return async () => {
    stopping = true
    clearInterval(timer)
    await active
    await pool.end()
  }
}
