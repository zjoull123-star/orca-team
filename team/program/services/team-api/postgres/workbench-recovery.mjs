import { randomUUID } from 'node:crypto'
import { requestTransaction } from './pool.mjs'

export const recoverySignatures = {
  check: 'team.workbench_check_device_link(uuid,uuid,text,uuid,uuid,text,text,uuid,text,text,text,bigint)',
  pin: 'team.workbench_pin_device_link(uuid,uuid,text,uuid,uuid,text,text,uuid,text,text,text,bigint)',
  fence: 'team.workbench_fence_device_link(uuid,uuid,text,uuid,uuid,text,text,uuid,text,text,text,boolean,boolean)',
  refresh: 'team.workbench_refresh_runtime(uuid,uuid,text,uuid,uuid,text,text,uuid,uuid,text,text,text,bigint,text[],text[])',
  obsolete: 'team.workbench_refresh_runtime(uuid,uuid,text,uuid,uuid,text[],text[])',
}
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const binding = (row) => [row.org,row.generation,row.host,row.actor,row.space,row.repo_commit,row.container,row.runtime]
const linkData = (link) => [link.digest,link.invitation,link.device]

async function operation(pool, write, signature, args, expected) {
  const placeholders = args.map((_, index) => '$' + (index + 1)).join(',')
  return requestTransaction(pool,write,async client => {
    const { rows } = await client.query('SELECT ' + signature.split('(')[0] + '(' + placeholders + ') AS result',args)
    if (rows.length !== 1 || rows[0].result !== expected) throw Error('managed-device-link-refused')
  })
}

export function checkWorkbenchDeviceLink(pool,row,link) {
  return operation(pool,false,recoverySignatures.check,[...binding(row),...linkData(link),link.revision],true)
}

export function pinWorkbenchDeviceLink(pool,row,link) {
  return operation(pool,true,recoverySignatures.pin,[...binding(row),...linkData(link),link.revision],1)
}

export function fenceWorkbenchDeviceLink(pool,row,link,{root=false,retire=false}={}) {
  return operation(pool,true,recoverySignatures.fence,[...binding(row),...linkData(link),root,retire],1)
}

function verifyObservation(observed,row,runtime) {
  if (!uuid.test(runtime) || observed.runtime !== runtime || observed.generation !== row.generation ||
      observed.container !== row.container || !Array.isArray(observed.devices) ||
      !observed.devices.every((item,index,list) => typeof item === 'string' && uuid.test(item) &&
        (index === 0 || list[index-1] < item)))
    throw Error('managed-native-identity-mismatch')
}

export async function observeWorkbenchDevices(adapter,row,runtime,link,statusRequestId) {
  const derived = link.invitation !== link.device
  const query = derived ? {invitation:link.invitation,device:link.device,requestId:randomUUID(),
    ...(statusRequestId ? {statusRequestId} : {})} : undefined
  const observed = await adapter.observe(row,query)
  verifyObservation(observed,row,runtime)
  if (!observed.devices.includes(link.invitation) || !observed.devices.includes(link.device))
    throw Error('managed-native-device-missing')
  if (derived) {
    const proof = observed.link
    if (proof?.v !== 2 || proof.requestId !== query.requestId || proof.linked !== true ||
        !Number.isSafeInteger(proof.revision) || proof.revision < 0 ||
        !Number.isSafeInteger(proof.rootRevision) || proof.rootRevision < 0 ||
        typeof proof.keyFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(proof.keyFingerprint) ||
        typeof proof.issuedHere !== 'boolean' || proof.authenticated !== Boolean(statusRequestId))
      throw Error('managed-native-link-unconfirmed')
  }
  return observed
}

export function sameWorkbenchCredentials(prior,current) {
  return ['revision','rootRevision','keyFingerprint'].every(field => prior.link?.[field] === current.link?.[field])
}

export function sameWorkbenchDevices(first,second) {
  return first.length === second.length && first.every((id,index) => id === second[index])
}

export async function containWorkbenchMismatch({ fenceAndRetire, isolate }) {
  try {
    await fenceAndRetire()
    return {leaseFenced:true,retirementQueued:true,locallyIsolated:false}
  } catch {
    // The fence may have committed before the connection failed. An owned
    // local hold only narrows access and makes a later PG retirement safe.
    try {
      await isolate()
      return {leaseFenced:false,retirementQueued:false,locallyIsolated:true}
    } catch {
      return {leaseFenced:false,retirementQueued:false,locallyIsolated:false}
    }
  }
}

export async function refreshLocalWorkbenchRuntime(pool,adapter,row,prior,link,expected) {
  verifyObservation(prior,row,row.runtime)
  if (expected === row.runtime) throw Error('managed-runtime-did-not-change')
  const current = await observeWorkbenchDevices(adapter,{...row,runtime:expected},expected,link)
  if ((prior.link?.revision ?? null) !== link.revision || (current.link?.revision ?? null) !== link.revision ||
      !sameWorkbenchCredentials(prior,current) || !sameWorkbenchDevices(prior.devices,current.devices))
    throw Error('managed-device-link-changed')
  const values = [...binding(row),current.runtime,...linkData(link),link.revision,prior.devices,current.devices]
  await operation(pool,true,recoverySignatures.refresh,values,1)
  return current
}
