import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

const statusId = /^[A-Za-z0-9_-]{1,128}$/
let step = 'invocation'
let bindingEvidence
let refreshCommitted = false
let leaseFenced = false
let retirementQueued = false
let locallyIsolated = false
const emit = value => process.stdout.write(JSON.stringify(value) + '\n')
class Refusal extends Error {
  constructor(category) { super(category); this.category = category }
}
function require(value, category = 'constraint-refused') {
  if (!value) throw new Refusal(category)
}

function classify(error) {
  if (error instanceof Refusal) return error.category
  if (error?.message === 'managed-device-link-refused') return 'managed-device-link-refused'
  if (error instanceof SyntaxError) return 'invalid-private-control'
  if (['managed-native-identity-mismatch','managed-native-device-missing','managed-native-link-unconfirmed',
       'managed-runtime-did-not-change','managed-device-link-changed'].includes(error?.message)) return error.message
  return {
    ENOENT: 'missing-file-or-socket', EACCES: 'permission-denied', EPERM: 'permission-denied',
    ENOTDIR: 'invalid-path', ECONNREFUSED: 'socket-refused', ERR_MODULE_NOT_FOUND: 'dependency-missing',
    '42501': 'postgres-permission-denied', '42883': 'postgres-missing-function',
    '42P01': 'postgres-missing-relation', '42703': 'postgres-missing-column',
    '28P01': 'postgres-authentication', '28000': 'postgres-authorization',
    '57014': 'postgres-timeout', '55P03': 'postgres-lock-unavailable',
  }[error?.code] ?? 'operation-error'
}

async function checkOwner(path, kind) {
  const stat = await lstat(path)
  require(stat.uid === process.getuid() && (kind === 'directory' ?
    stat.isDirectory() : stat.isSocket()) && !(stat.mode & 0o077), 'unowned-private-path')
}

export async function verifyRecoveryPermissions(client) {
  const { recoverySignatures:{obsolete,...expected} } = await import('./workbench-recovery.mjs')
  const { rows: [privileges] } = await client.query(`
    WITH procedures AS (
      SELECT signature, to_regprocedure(signature) AS proc FROM unnest($1::text[] || ARRAY[$2::text]) AS signature
    ), access AS (
      SELECT signature, proc,
        has_function_privilege(current_user,proc,'EXECUTE') AS worker,
        has_function_privilege('team_portal',proc,'EXECUTE') AS portal,
        EXISTS (SELECT 1 FROM pg_proc p, LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
                WHERE p.oid=proc AND acl.grantee=0 AND acl.privilege_type='EXECUTE') AS public_execute
      FROM procedures
    ), relations AS (
      SELECT 'team.workbench_endpoints'::regclass AS relid,false AS worker_cleanup
      UNION ALL SELECT 'team.devices'::regclass,true
    )
    SELECT (SELECT bool_and(CASE WHEN signature=$2
        THEN proc IS NULL OR (worker IS FALSE AND portal IS FALSE AND NOT public_execute)
        ELSE proc IS NOT NULL AND worker IS TRUE AND portal IS FALSE AND NOT public_execute END)
      FROM access) AS dedicated,
      NOT EXISTS (
        SELECT 1 FROM relations
        WHERE has_any_column_privilege(current_user,relid,'INSERT')
          OR has_table_privilege(current_user,relid,'TRUNCATE,TRIGGER')
          OR has_table_privilege(current_user,relid,'DELETE WITH GRANT OPTION')
          OR (NOT worker_cleanup AND has_table_privilege(current_user,relid,'DELETE'))
          OR has_any_column_privilege('team_portal',relid,'INSERT,UPDATE')
          OR has_table_privilege('team_portal',relid,'DELETE,TRUNCATE,TRIGGER')
          OR EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=relid AND a.attnum>0 AND NOT a.attisdropped
            AND (has_column_privilege(current_user,relid,a.attnum,'UPDATE WITH GRANT OPTION')
              OR ((NOT worker_cleanup OR a.attname NOT IN ('bound','expires'))
                  AND has_column_privilege(current_user,relid,a.attnum,'UPDATE'))))
      ) AS no_excess_writes
  `, [Object.values(expected),obsolete])
  require(privileges?.dedicated === true && privileges.no_excess_writes === true, 'migration-or-role-contract-refused')
}

export async function readPairingSelection(requestTransaction,pool,generation,invitation,authenticated,verifyPermissions,
  { restrictionOnly=false }={}) {
  return requestTransaction(pool,false,async client => {
    if (verifyPermissions) {
      step = 'migration-permissions'
      await verifyRecoveryPermissions(client)
    }
    step = 'registered-endpoint'
    const { rows, fields } = await client.query(`
      SELECT r.org,r.generation,r.host,r.actor,r.space,e.runtime,e.container,p.repo_commit,
        (o.generation IS NULL) AS no_offer, o.device AS offer_device,
        a.authenticated_device AS linked_device, a.link_revision AS link_revision,
        (a.link_revoked_at IS NOT NULL) AS link_revoked,
        (SELECT d.bound FROM team.devices d
         WHERE d.org=r.org AND d.generation=r.generation AND d.device=$2) AS invitation_bound,
        (SELECT d.bound FROM team.devices d
         WHERE d.org=r.org AND d.generation=r.generation AND d.device=$3) AS authenticated_bound,
        ARRAY(SELECT d.device FROM team.devices d WHERE d.org=r.org AND d.generation=r.generation
              AND d.bound ORDER BY d.device) AS devices
      FROM team.runtimes r JOIN team.workbench_endpoints e USING(org,generation)
      JOIN team.personal_starts p USING(org,generation)
      LEFT JOIN team.workbench_offers o USING(org,generation)
      LEFT JOIN team.devices a ON a.org=r.org AND a.generation=r.generation AND a.device=$2
      WHERE r.generation=$1 AND ($4::boolean OR r.state='ready')
    `, [generation,invitation,authenticated,restrictionOnly])
    require(rows.length === 1 && uuid.test(rows[0].runtime) && /^[0-9a-f]{64}$/.test(rows[0].container))
    step = 'binding-snapshot'
    const row = rows[0]
    const oids = new Map(fields.map(field => [field.name,field.dataTypeID]))
    require(oids.get('no_offer') === 16 && oids.get('invitation_bound') === 16 &&
      oids.get('authenticated_bound') === 16 && oids.get('devices') === 1009 &&
      oids.get('link_revoked') === 16 && typeof row.link_revoked === 'boolean' &&
      oids.get('link_revision') === 20 && (row.link_revision === null ||
        typeof row.link_revision === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(row.link_revision) &&
        Number.isSafeInteger(Number(row.link_revision))) &&
      typeof row.no_offer === 'boolean' &&
      [row.invitation_bound,row.authenticated_bound].every(value => value === null || typeof value === 'boolean') &&
      Array.isArray(row.devices) && row.devices.every(device => typeof device === 'string' && uuid.test(device)) &&
      new Set(row.devices).size === row.devices.length, 'invalid-binding-snapshot-types')
    return row
  })
}

export function summarizePairing(row, invitation, authenticated) {
  return {sameId:invitation === authenticated, noOffer:row.no_offer, boundCount:row.devices.length,
    invitationExists:row.invitation_bound !== null, invitationBound:row.invitation_bound === true,
    invitationInBoundSet:row.devices.includes(invitation),
    authenticatedExists:row.authenticated_bound !== null, authenticatedBound:row.authenticated_bound === true,
    authenticatedInBoundSet:row.devices.includes(authenticated)}
}

export function requireAuthenticatedBinding(evidence) {
  require(evidence.authenticatedBound === true && evidence.authenticatedInBoundSet === true,
    'authenticated-device-not-bound')
  require(evidence.sameId === true, 'direct-native-relation-unverified')
}

// A browser handshake can complete before the normal worker removes its own
// published offer. Only that same reservation can justify another read.
export async function observeSettledPairing(readSelection, invitation, authenticated, {
  now = () => performance.now(), sleep = delay,
} = {}) {
  const deadline = now() + 5000
  let first
  let reads = 0
  const binding = ['org', 'generation', 'host', 'actor', 'space', 'runtime', 'container', 'repo_commit']
  while (now() < deadline) {
    const current = await readSelection(reads === 0)
    reads += 1
    first ??= current
    step = 'pairing-offer'
    bindingEvidence = summarizePairing(current,invitation,authenticated)
    require(binding.every(key => current[key] === first[key]), 'registration-changed-before-stop')
    require(now() < deadline, 'pairing-not-settled')
    if (current.no_offer === true) {
      step = 'bound-device'
      require(bindingEvidence.invitationBound && bindingEvidence.invitationInBoundSet,
        'invitation-device-not-bound')
      return { current, reads }
    }
    require(current.no_offer === false && current.offer_device === invitation, 'pairing-offer-mismatch')
    await sleep(Math.max(0, Math.min(200, deadline - now())))
  }
  step = 'pairing-offer'
  throw new Refusal('pairing-not-settled')
}

async function main() {
  const [installed, portal, generation, invitation, authenticated] = process.argv.slice(2)
  require(process.getuid() !== 0 && process.argv.length === 7 &&
    uuid.test(generation) && uuid.test(invitation) && uuid.test(authenticated), 'invalid-owner-or-selection')
  step = 'private-paths'
  require(installed === await realpath(installed), 'noncanonical-installation')
  await checkOwner(installed, 'directory')
  require(portal === join(dirname(dirname(portal)), 'https/portal.sock') && portal === await realpath(portal))
  const control = dirname(dirname(portal))
  const socketDirectory = join(control, 'socket')
  const root = join(installed, 'volumes/workspace/state/native')
  const controllerDirectory = join(root, 'control')
  const controlSocket = join(controllerDirectory, 'controller.sock')
  await checkOwner(control, 'directory')
  await checkOwner(socketDirectory, 'directory')
  await checkOwner(portal, 'socket')
  require(controlSocket === await realpath(controlSocket), 'noncanonical-controller')
  await checkOwner(controllerDirectory, 'directory')
  await checkOwner(controlSocket, 'socket')
  const receiptPath = join(installed, 'restore.json')
  const receiptStat = await lstat(receiptPath)
  require(receiptStat.isFile() && receiptStat.uid === process.getuid(), 'unowned-installation-receipt')
  const receipt = JSON.parse(await readFile(receiptPath, 'utf8'))
  step = 'load-dependencies'
  const { openWorkbenchWorkerPool, requestTransaction } = await import('./pool.mjs')
  const { checkWorkbenchDeviceLink,pinWorkbenchDeviceLink,fenceWorkbenchDeviceLink,observeWorkbenchDevices,
    refreshLocalWorkbenchRuntime,containWorkbenchMismatch,sameWorkbenchCredentials,sameWorkbenchDevices } =
      await import('./workbench-recovery.mjs')

  const { localPersonalRuntime } = await import('../../runtime-manager/personal-local.mjs')
  step = 'worker-principal'
  const pool = await openWorkbenchWorkerPool({socketDirectory, database:receipt.database, dbPort:55427},
    undefined, {provisionKinds:1})
  const input = createInterface({input:process.stdin, crlfDelay:Infinity})
  try {
    const pipe = input[Symbol.asyncIterator]()
    const read = async (deadlineMs) => {
      let alarm
      try {
        const pending = pipe.next()
        const line = deadlineMs === undefined ? await pending : await Promise.race([
          pending, new Promise(resolve => { alarm = setTimeout(() => resolve({done:true}),deadlineMs) }),
        ])
        require(!line.done && line.value.length <= 512,'missing-private-control')
        return line.value
      } finally {
        clearTimeout(alarm)
      }
    }
    step = 'private-control'
    const entry = JSON.parse(await read())
    require(entry && Object.keys(entry).every(key => ['lease','statusRequestId','operation'].includes(key)) &&
      typeof entry.lease === 'string' && /^[A-Za-z0-9_-]{43}$/.test(entry.lease), 'invalid-private-control')
    const link = {invitation,device:authenticated,digest:createHash('sha256').update(entry.lease).digest('hex'),revision:null}
    entry.lease = undefined
    const adapter = localPersonalRuntime({controlSocket, links:join(root,'links')})
    const selection = verify => readPairingSelection(requestTransaction,pool,generation,invitation,authenticated,verify)
    if (['revoke-invitation','revoke-authenticated','retire-link'].includes(entry.operation)) {
      step = 'managed-device-revoke'
      require(invitation !== authenticated && entry.statusRequestId === undefined, 'invalid-private-control')
      const row = await readPairingSelection(requestTransaction,pool,generation,invitation,authenticated,true,
        {restrictionOnly:true})
      require(row.linked_device === authenticated, 'revocation-binding-unconfirmed')
      const retire = entry.operation === 'retire-link'
      const root = entry.operation !== 'revoke-authenticated'
      await fenceWorkbenchDeviceLink(pool,row,link,{root,retire})
      leaseFenced = true
      if (retire) {
        emit({phase:'retired-lease-fenced',leaseFenced:true,retirementQueued:true})
        return
      }
      // Preserve the fence even when local cleanup is uncertain; an operator may
      // repeat the same fenced cleanup without ever restoring the original lease.
      step = 'managed-native-revoke'
      const target = entry.operation === 'revoke-invitation' ? invitation : authenticated
      const result = await adapter.revokeLink(row,{invitation,device:authenticated,requestId:randomUUID()},target)
      require(result?.revoked === true, 'native-device-cleanup-unconfirmed')
      emit({phase:'revoked',leaseFenced:true,nativeRemovalConfirmed:true})
      return
    }
    require(entry.operation === undefined, 'invalid-private-control')
    const derived = invitation !== authenticated
    require(derived ? typeof entry.statusRequestId === 'string' && statusId.test(entry.statusRequestId) :
      entry.statusRequestId === undefined, 'invalid-private-control')
    const { current: old, reads } = await observeSettledPairing(selection,invitation,authenticated)
    step = 'native-observation-before-stop'
    const prior = await observeWorkbenchDevices(adapter,old,old.runtime,link,entry.statusRequestId)
    require(sameWorkbenchDevices([...new Set([...old.devices,authenticated])].sort(),prior.devices),
      'native-device-set-unexpected')
    bindingEvidence = {...bindingEvidence,nativeInvitationPresent:true,nativeAuthenticatedPresent:true,
      nativeDeviceCount:prior.devices.length}
    step = 'authenticated-device'
    if (derived) {
      require(!bindingEvidence.authenticatedExists && !old.link_revoked, 'authenticated-root-conflict')
      link.revision = prior.link.revision
      require(old.linked_device === authenticated && old.link_revision === String(link.revision) ||
        old.linked_device === null && prior.link.issuedHere === true, 'native-issuance-unconfirmed')
      step = 'pin-device-link'
      await pinWorkbenchDeviceLink(pool,old,link)
    } else {
      requireAuthenticatedBinding(bindingEvidence)
    }
    const contain = async row => {
      const result = await containWorkbenchMismatch({
        fenceAndRetire: () => fenceWorkbenchDeviceLink(pool,row,link,{root:true,retire:true}),
        isolate: async () => {
          const receipt = await adapter.isolateLink(row,{invitation,device:authenticated,requestId:randomUUID()})
          require(receipt?.isolated === true, 'local-isolation-unconfirmed')
        },
      })
      leaseFenced = result.leaseFenced
      retirementQueued = result.retirementQueued
      locallyIsolated = result.locallyIsolated
    }
    step = 'confirm-device-link'
    try {
      await checkWorkbenchDeviceLink(pool,old,link)
      if (derived) {
        emit({phase:'recheck',binding:bindingEvidence})
        const recheck = await read()
        require(statusId.test(recheck) && recheck !== entry.statusRequestId,'invalid-status-recheck')
        const repeat = await observeWorkbenchDevices(adapter,old,old.runtime,link,recheck)
        require(sameWorkbenchCredentials(prior,repeat) && sameWorkbenchDevices(prior.devices,repeat.devices),
          'native-link-recheck-mismatch')
        await checkWorkbenchDeviceLink(pool,old,link)
      }
    } catch (error) {
      if (derived) await contain(old)
      throw error
    }
    emit({phase:'observed',binding:bindingEvidence,migration:true,portalDenied:true,directUpdateDenied:true,
      boundDeviceConfirmed:true,noOffer:true,deviceCount:prior.devices.length,pairingReads:reads,effectiveBinding:true})
    step = 'expected-runtime'
    const expected = await pipe.next()
    if (expected.done) {
      emit({phase:'cancelled'})
      return
    }
    let current
    try {
      require(uuid.test(expected.value) && expected.value !== old.runtime)
      step = 'refresh-transaction'
      current = await refreshLocalWorkbenchRuntime(pool,adapter,old,prior,link,expected.value)
    } catch (error) {
      // A rejected or ambiguous commit is never replayed. Containment may
      // retire the still-old registration or fall back to the owned local hold.
      if (derived) await contain(old)
      throw error
    }
    refreshCommitted = true
    emit({phase:'refreshed',sameDevices:JSON.stringify(current.devices) === JSON.stringify(prior.devices)})
    if (derived) {
      step = 'reopened-page-authentication'
      const reopened = {...old,runtime:expected.value}
      try {
        const id = await read(18_000)
        require(statusId.test(id),'invalid-status-recheck')
        const latest = await observeWorkbenchDevices(adapter,reopened,expected.value,link,id)
        require(sameWorkbenchCredentials(prior,latest) && sameWorkbenchDevices(latest.devices,prior.devices),
          'native-link-recheck-mismatch')
        await checkWorkbenchDeviceLink(pool,reopened,link)
        emit({phase:'reopened-page-verified',effectiveBinding:true})
      } catch (error) {
        await contain(reopened)
        throw error
      }
    }
  } finally {
    input.close()
    process.stdin.pause()
    await pool.end()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    emit({phase:refreshCommitted ? 'reopened-page-unconfirmed' : 'stopped', refreshCommitted,leaseFenced,retirementQueued,locallyIsolated,
      outcome:'refused-or-unconfirmed', step, category:classify(error),
      ...(bindingEvidence ? {binding:bindingEvidence} : {})})
    process.exitCode = 1
  })
}
