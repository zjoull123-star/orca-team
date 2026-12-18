import { existsSync } from 'node:fs'
import { chmod, readFile } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { startPostgresGateway } from './postgres-gateway.mjs'

const { database, organization, native, memberQwen, accountRecovery, projectGit, offlinePublicAI, realPublicAI, localPublicQwen } = JSON.parse(await readFile('/gateway.json', 'utf8'))
if (offlinePublicAI !== undefined && typeof offlinePublicAI !== 'boolean')
  throw Error('Invalid offline public Agent configuration')
if (memberQwen !== undefined && (typeof memberQwen !== 'boolean' || (memberQwen && !native)))
  throw Error('Invalid private Qwen configuration')
const tls = { cert: await readFile('/tls/tls-cert.pem'), key: await readFile('/tls/tls-key.pem') }
const port = 8443
let workbench
if (native) {
  const { localPersonalRuntime } = await import('../runtime-manager/personal-local.mjs')
  const controller = localPersonalRuntime({ controlSocket: '/native-control/controller.sock', links: '/native-links' })
  workbench = { ...controller, personal: controller, project: controller, webRoot: '/release/web' }
}
const gateway = await startPostgresGateway({
  tls, port,
  postgres: { database, dbPort: 55427, socketDirectory: '/pg', defaultOrg: organization, workbench,
    accountRecovery: accountRecovery === true,
    projectGit: projectGit === true ? '/project-git/git.sock' : undefined,
    memberQwen: memberQwen === true ? '/member-qwen/inference.sock' : undefined,
    discussions: true, publicExecution: { consume: false, acceptNewRuns: offlinePublicAI === true || realPublicAI === true,
      offlineSubstitute: offlinePublicAI === true, realProvider: realPublicAI === true, localQwen: localPublicQwen === true,
      intakeReady: realPublicAI === true ? () => existsSync('/public-ready/worker') : undefined },
    artifacts: { input: '/workspace/in', out: '/workspace/out' } },
})

// Keep the normal HTTPS protocol and origin checks intact. Only the owner of
// this local installation can connect from outside the isolated container.
const clients = new Set()
const front = createServer(client => {
  clients.add(client)
  const upstream = connect(port, '127.0.0.1')
  function close() {
    clients.delete(client)
    client.destroy()
    upstream.destroy()
  }
  client.once('close', close)
  client.once('error', close)
  upstream.once('error', close)
  client.pipe(upstream).pipe(client)
})
front.maxConnections = 128
const socketPath = '/https/portal.sock'
try {
  await new Promise((resolve, reject) => {
    front.once('error', reject)
    front.listen(socketPath, resolve)
  })
  await chmod(socketPath, 0o600)
} catch {
  front.close()
  await gateway.stop()
  throw Error('Private portal socket did not become ready')
}
async function stop() {
  front.close()
  for (const client of clients) client.destroy()
  await gateway.stop()
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
console.log('PG_OFFLINE_READY')
