import { mkdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createConnection, createServer } from 'node:net'
import { isMainThread } from 'node:worker_threads'
import { isDeepStrictEqual } from 'node:util'

// Only the pinned serve command can initialize its private profile and bridge.
// Inherited preloads in a worker thread must never initialize either again.
if (isMainThread) await initializeServe()

async function initializeServe() {
  const expected = ['/server/orcad/out/cli/index.js', 'serve', '--bind', '127.0.0.1',
    '--port', '6768', '--refuse-public', '--no-pairing']
  if (!isDeepStrictEqual(process.argv.slice(1), expected) || process.env.ELECTRON_RUN_AS_NODE !== '1' ||
      process.env.ORCA_APP_EXECUTABLE !== undefined || process.env.ORCA_SERVE_RUNTIME !== undefined)
    throw Error('Unexpected private Orca serve invocation')

  const dir = process.env.PI_CODING_AGENT_DIR
  const orcaDir = process.env.ORCA_USER_DATA_PATH
  const model = process.env.ORCA_TEAM_PROJECT_MODEL
  const probeModels = process.env.ORCA_TEAM_PI_PROBE_MODELS
  const models = probeModels ? JSON.parse(probeModels) : [model]
  if (dir !== '/state/home/.pi/agent' || orcaDir !== '/state/orca' || !Array.isArray(models) || !models.includes(model) ||
      models.length > 64 || !models.every(id => /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/.test(id)))
    throw Error('Invalid private Pi runtime configuration')
  process.umask(0o077)
  mkdirSync(dir,{recursive:true})
  mkdirSync(orcaDir,{recursive:true})
  mkdirSync('/work/repo',{recursive:true})
  writeFileSync(dir + '/models.json', JSON.stringify({ providers: {'orca-team-project': {
    api: 'openai-completions', baseUrl: 'http://127.0.0.1:6769/v1', apiKey: 'ORCA_TEAM_LOCAL_PROVIDER',
    models: models.map(id => ({id, name:id, reasoning:false, input:['text'],
      cost:{input:0, output:0, cacheRead:0, cacheWrite:0}, contextWindow:32768, maxTokens:2048})),
  }}}), {flag:'wx'})
  writeFileSync(dir + '/settings.json', JSON.stringify({defaultProvider:'orca-team-project', defaultModel:model,
    enabledModels:models.map(id => 'orca-team-project/' + id), retry:{enabled:false}, quietStartup:true}), {flag:'wx'})
  process.chdir('/work/repo')
  if (spawnSync('git',['init','-q','-b','main','/work/repo']).status !== 0)
    throw Error('Private Pi worktree initialization failed')

  // Dependency probes retain the same native serve path without a model bridge.
  if (probeModels) return

  const bridge = createServer(client => {
    const relay = createConnection('/provider-completion.sock')
    client.unref()
    relay.unref()
    client.on('error', () => relay.destroy())
    relay.on('error', () => client.destroy())
    client.on('close', () => relay.destroy())
    relay.on('close', () => client.destroy())
    client.pipe(relay).pipe(client)
  })
  await new Promise((resolve, reject) => {
    const failed = () => reject(Error('Private Pi bridge failed to listen'))
    bridge.once('error', failed)
    bridge.listen(6769, '127.0.0.1', () => {
      bridge.off('error', failed)
      bridge.on('error', () => process.exit(1))
      bridge.unref()
      resolve()
    })
  })
}
