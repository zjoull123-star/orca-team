import { readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { preflightRealPi, piProbeReason } from '../runtime-manager/public-pi-readiness.mjs'
import { ProjectQwen } from '../../packages/orca-adapter/project-qwen.mjs'
import { prepareRealProvider } from '../runtime-manager/public-provider.mjs'
import { localPublicChat } from '../runtime-manager/public-chat-local.mjs'
import { openPublicAIWorkerPool } from '../team-api/postgres/pool.mjs'
import { startPostgresPublicAIConsumer } from '../team-api/postgres/public-execution.mjs'

const [configPath, readyPath] = process.argv.slice(2)
const { database, dbPort, socketDirectory, server, fixture, namespace, realConfiguration, runtimeImage } =
  JSON.parse(await readFile(configPath, 'utf8'))
if (!/^[a-f0-9]{64}$/.test(namespace ?? '')) throw Error('A private installation scope is required')

const trace = (step, fields = {}) => {
  if (process.env.ORCA_TEAM_STARTUP_TRACE === '1')
    console.error(JSON.stringify({event:'public_startup',step,...fields}))
}
let broker
let stage='stage-materials'
try {
  if (realConfiguration?.kind === 'local-qwen') {
    if (fixture) throw Error('Select exactly one provider')
    broker = new ProjectQwen(realConfiguration, '/run/user/' + process.getuid() + '/orca-team-35b/inference.sock')
  } else {
    const realProvider = realConfiguration && await prepareRealProvider(realConfiguration, dirname(configPath))
    trace('materials-staged', {realProvider:!!realProvider})
    stage='image-and-node'
    broker = localPublicChat({ server, fixture, namespace, realProvider, runtimeImage, trace, observe(scope) {
      console.warn(JSON.stringify({event:'project_public_runtime_verified', ...scope}))
    } })
    await broker.verifyAvailable()
    trace('image-and-node-verified')
    stage='dependency-preflight'
    if (realProvider) {
      const [project, entry] = realProvider.projects.entries().next().value
      await preflightRealPi(broker, {org:realProvider.organization, project,
        identity:entry.identity, generation:entry.generation}, trace)
      trace('zero-send-dependency-preflight-complete',{attemptedSends:0})
    }
  }
} catch (error) {
  trace('worker-startup-refused',{stage,reason:piProbeReason(error)})
  console.warn(JSON.stringify({event:'project_public_worker_unavailable', reason:piProbeReason(error)}))
  process.exit(1)
}
const pool = await openPublicAIWorkerPool({ database, dbPort, socketDirectory }).catch(error=>{
  trace('consumer-pool-refused')
  throw error
})
trace('consumer-pool-open')
let worker
let stopping
let disconnected = false
function stop() {
  stopping ??= (async () => {
    try {
      await worker?.stop()
    } finally {
      await pool.end()
    }
  })()
  return stopping
}
try {
  worker = await startPostgresPublicAIConsumer(pool, broker, () => {
    disconnected = true
    unlink(readyPath).catch(() => {})
  })
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    stop().catch(() => { process.exitCode = 1 })
  })
  await writeFile(readyPath, 'ready\n', { flag: 'wx', mode: 0o600 })
  if (disconnected) {
    await unlink(readyPath).catch(() => {})
    throw Error('The public worker disconnected before readiness')
  }
  trace('consumer-ready')
} catch (error) {
  trace('consumer-start-refused')
  await stop()
  throw error
}
