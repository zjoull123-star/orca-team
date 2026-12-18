// Isolated ARM64 public runtime for the pinned offline and real Pi modes.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { openProjectRelay } from './public-provider.mjs'
import { ChatFault, isExecutionId } from '../../packages/orca-adapter/public-chat.mjs'

const { image, platform, fixtureSha256: providerPin, orcaVersion } =
  JSON.parse(readFileSync(new URL('./offline-public-mode.json', import.meta.url), 'utf8'))
const identityLabel = 'orca-team.p3-13'
const expandedMemoryBytes = 1024 * 1024 * 1024
const worktree = '/work/repo'
const serveNodePin = '8f9c2a55879e9705cb285b6cdd649d95df642c6720f052cb30f300d2677da99f'
const serveNode = 'runtimes/node-' + serveNodePin + '/bin/node'
const serveEntry = '/server/orcad/out/cli/index.js'
const serveFlags = ['serve','--bind','127.0.0.1','--port','6768','--refuse-public','--no-pairing']

const environment = [
  'PATH=/server/bin:/usr/local/bin:/usr/bin:/bin', 'HOME=/state/home',
  'ORCA_USER_DATA_PATH=/state/orca', 'XDG_CONFIG_HOME=/state/home/.config',
  'XDG_DATA_HOME=/state/home/.local/share', 'XDG_CACHE_HOME=/state/home/.cache',
  'XDG_STATE_HOME=/state/home/.local/state', 'PI_CODING_AGENT_DIR=/state/home/.pi/agent',
  'SHELL=/bin/bash', 'TMPDIR=/tmp', 'ORCA_BACKGROUND_LAUNCH=1',
]
const startup = 'umask 077; mkdir -p "$HOME" "$ORCA_USER_DATA_PATH" /work/repo; cd /work/repo; ' +
  'git init -q -b main; exec orca-ide serve --bind 127.0.0.1 --port 6768 --refuse-public --no-pairing'
const invoke = 'const a=JSON.parse(require("node:fs").readFileSync(0,"utf8"));' +
  'const p=require("node:child_process").spawnSync("/server/bin/orca-ide",a,{stdio:["ignore","inherit","inherit"]});' +
  'process.exitCode=p.status??125;'
// The real Pi shares this container's fixed memory budget with Orca. Keep
// the argument vector on stdin but replace the shell instead of retaining
// a second Node process until the CLI exits.
const invokeReal = 'mapfile -d "" -t args; exec /server/bin/orca-ide "${args[@]}"'


function docker(args, { signal, input, timeout = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const proc = execFile('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', ...args], {
      env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' }, timeout, signal, maxBuffer: 512 * 1024,
    }, (error, stdout) => {
      if (error && (signal?.aborted || typeof error.code !== 'number' || error.killed)) reject(Error('Docker command interrupted'))
      else resolve({ exit: error?.code ?? 0, stdout })
    })
    proc.stdin.on('error', () => {})
    proc.stdin.end(input)
  })
}

function containerKey(binding, namespace) {
  return createHash('sha256').update(JSON.stringify([
    binding.org, binding.project, binding.identity, binding.generation, binding.run,
    ...(namespace === undefined ? [] : [namespace]),
  ])).digest('hex')
}

export function localPublicChat({ server, fixture, namespace, realProvider, runtimeImage = image, observe = () => {}, trace = () => {} }) {
  const binaryRoot = dirname(dirname(realpathSync(join(server, 'bin', 'orca-ide'))))
  const runtimeFile = fileURLToPath(new URL('./public-provider-runtime.mjs', import.meta.url))
  const wrapper = fileURLToPath(new URL('./public-provider-pi.sh', import.meta.url))
  const probeScript = fileURLToPath(new URL('./public-pi-rpc-probe.mjs', import.meta.url))
  if (Boolean(realProvider) === Boolean(fixture) || !/^sha256:[a-f0-9]{64}$/.test(runtimeImage))
    throw Error('Choose one pinned public runtime mode')
  const provider = realpathSync(realProvider ? realProvider.binary : fixture)
  const manifest = realProvider?.manifest ? realpathSync(realProvider.manifest) : undefined
  if ([binaryRoot, provider, runtimeFile, wrapper, probeScript, realProvider?.control ?? '', manifest ?? ''].some((path) => /[:,\n\r]/.test(path)))
    throw Error('Invalid public runtime mount')
  if (namespace !== undefined && !/^[a-f0-9]{64}$/.test(namespace)) throw Error('Invalid installation scope')
  if (!realProvider && createHash('sha256').update(readFileSync(provider)).digest('hex') !== providerPin)
    throw Error('The offline Pi fixture does not match the baseline')
  const relays = new Map()
  const preCreate = new Set()
  let bundledServeVerified = false
  const singleSlot = Boolean(realProvider &&
    [...realProvider.projects.values()].some(entry => entry.executionMemoryMiB === 1024))
  const namespaceLabel = 'orca-team.public.scope'
  const uid = realProvider ? process.getuid() : 1000
  const gid = realProvider ? process.getgid() : 1000
  if (!uid) throw Error('Public execution requires an unprivileged installation owner')
  const user = uid + ':' + gid
  const privateTmp = 'rw,nosuid,nodev,mode=0700,uid=' + uid + ',gid=' + gid + ',size=64m'
  function projectFor(binding) {
    const entry = realProvider?.projects.get(binding.project)
    return entry && binding.org === realProvider.organization &&
      binding.identity === entry.identity && binding.generation === entry.generation ? entry : undefined
  }
  function authorized(binding) {
    // Reserved UUID versions identify real profiles. Synthetic Pi must never
    // take these runs, including if a substitute is explicitly started later.
    return realProvider ? projectFor(binding) !== undefined : binding.identity?.[14] !== '5'
  }
  async function closeRelay(key) {
    const relay = relays.get(key)
    if (relay) {
      await relay.close()
      relays.delete(key)
    }
  }
  const name = (key) => 'orca-team-p313-' + key

  async function lookup(key) {
    const result = await docker(['container', 'ls', '-a', '--no-trunc',
      '--filter', 'name=^/' + name(key) + '$', '--format', '{{.ID}}|{{.Label "' + identityLabel + '"}}'])
    if (result.exit) throw Error('Lab runtime lookup failed')
    if (!result.stdout.trim()) return
    const fields = result.stdout.trim().split('|')
    if (fields.length !== 2 || fields[1] !== key || !/^[a-f0-9]{64}$/.test(fields[0]))
      throw Error('Lab runtime ownership mismatch')
    return fields[0]
  }

  async function observedIsolation(container, expectedMounts, runtimeEnvironment, expandedMemory) {
    const result = await docker(['inspect', '--type', 'container', container])
    if (result.exit) throw Error('Public runtime inspection failed')
    const [actual] = JSON.parse(result.stdout)
    const mounts = actual.Mounts.filter(mount => mount.Type === 'bind')
      .map(mount => [mount.Destination, mount.Source, mount.RW]).sort()
    const privateRoots = Object.keys(actual.HostConfig.Tmpfs ?? {}).sort()
    if (actual.Id !== container || actual.Image !== runtimeImage || !actual.State.Running ||
        actual.HostConfig.NetworkMode !== 'none' || !actual.HostConfig.ReadonlyRootfs ||
        actual.Config.User !== user || actual.Mounts.some(mount => !['bind', 'tmpfs'].includes(mount.Type)) ||
        !isDeepStrictEqual(privateRoots, ['/state', '/tmp', '/work']) ||
        !isDeepStrictEqual(mounts, expectedMounts.map(([path, destination]) => [destination, path, false]).sort()))
      throw Error('Public runtime isolation not verified')
    let resources
    if (expandedMemory) {
      const limits = actual.HostConfig
      if (limits.Memory !== expandedMemoryBytes || limits.MemorySwap !== expandedMemoryBytes ||
          limits.NanoCpus !== 2_000_000_000 || limits.PidsLimit !== 96)
        throw new ChatFault('chat_unavailable')
      const measured = await docker(['exec', container, '/bin/cat',
        '/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory.swap.max',
        '/sys/fs/cgroup/cpu.max', '/sys/fs/cgroup/pids.max'])
      const fields = measured.stdout.trim().split(/\s+/)
      const [memory, swap, quota, period, pids] = fields.map(Number)
      if (measured.exit || fields.length !== 5 || !fields.every(value => /^[0-9]+$/.test(value)) ||
          memory !== expandedMemoryBytes || swap !== 0 || period <= 0 || quota !== 2 * period || pids !== 96)
        throw new ChatFault('chat_unavailable')
      resources = { memoryBytes:memory, swapBytes:swap, cpus:quota / period, pids }
    }
    if (!realProvider) {
      const pin = await docker(['exec', container, 'env', '-i', ...environment, 'sha256sum', '/usr/bin/pi'])
      if (pin.exit || pin.stdout.trim().split(/\s+/, 1)[0] !== providerPin)
        throw Error('Public runtime provider not verified')
    }
    const profile = await docker(['exec', container, 'env', '-i', ...runtimeEnvironment, 'node', '-e',
      'const fs=require("node:fs");const p=[process.env.HOME,process.env.ORCA_USER_DATA_PATH];' +
      'process.stdout.write(JSON.stringify(p.map(x=>fs.realpathSync(x))))'])
    const profileRoots = profile.exit ? null : JSON.parse(profile.stdout)
    if (!isDeepStrictEqual(profileRoots, ['/state/home', '/state/orca']))
      throw Error('Public runtime profile not verified')
    return { binds: mounts.map(([destination]) => destination), privateRoots, profileRoots,
      network: actual.HostConfig.NetworkMode, ...(resources ? {resources} : {}) }
  }

  return {
    authorized, singleSlot,
    async verifyAvailable() {
      const inventory = await docker(['image', 'inspect', '--format', '{{.Id}} {{.Os}}/{{.Architecture}}', runtimeImage])
      if (inventory.exit || inventory.stdout.trim() !== runtimeImage + ' ' + platform)
        throw Error('The pinned public runtime image is unavailable')
      if (realProvider) {
        const executable = join(binaryRoot, serveNode)
        if (readFileSync(join(binaryRoot, 'orcad', '.runtime-node'), 'utf8').trim() !== serveNodePin ||
            realpathSync(executable) !== executable)
          throw Error('The pinned Orca serve runtime is unavailable')
        const hash = createHash('sha256')
        for await (const chunk of createReadStream(executable)) hash.update(chunk)
        if (hash.digest('hex') !== serveNodePin) throw Error('The pinned Orca serve runtime differs')
        bundledServeVerified = true
      }
    },
    async open(binding, signal, { probe = false } = {}) {
      if (![binding.run, binding.identity, binding.generation].every(isExecutionId))
        throw Error('Invalid lab execution binding')
      if (!authorized(binding) || (probe && !realProvider)) throw new ChatFault('chat_unavailable')
      signal.throwIfAborted()
      const key = containerKey(binding, namespace)
      const expandedMemory = !probe && projectFor(binding)?.executionMemoryMiB === 1024
      const memory = expandedMemory ? ['--memory=1024m', '--memory-swap=1024m'] : ['--memory=768m']
      let launchArgs = ['sh', '-ec', startup]
      let environmentForRun = environment
      let mounts = [[binaryRoot, '/server'], [provider, '/usr/bin/pi']]
      if (realProvider) {
        if (!bundledServeVerified) throw new ChatFault('chat_unavailable')
        preCreate.add(key)
        const project = projectFor(binding)
        mounts = [[binaryRoot, '/server'], [provider, '/provider-pi'], [wrapper, '/usr/bin/pi'],
          [runtimeFile, '/provider-runtime.mjs']]
        environmentForRun = [
          ...environment.filter(entry => !entry.startsWith('PATH=')),
          'PATH=/release/node/bin:/server/bin:/usr/local/bin:/usr/bin:/bin',
          'ORCA_TEAM_PROJECT_MODEL=' + project.model, 'ORCA_TEAM_LOCAL_PROVIDER=local-only',
        ]
        if (manifest) {
          mounts.push([manifest, '/provider-dist/package.json'])
          environmentForRun.push('PI_PACKAGE_DIR=/provider-dist')
        }
        if (probe) {
          const models = [...new Set([...realProvider.projects.values()].map(entry => entry.model))]
          mounts.push([probeScript, '/provider-pi-rpc-probe.mjs'])
          environmentForRun.push('ORCA_TEAM_PI_PROBE_MODELS=' + JSON.stringify(models))
        } else {
          const relay = await openProjectRelay(realProvider.control, project)
          relays.set(key, relay)
          signal.addEventListener('abort', () => relay.abort(), {once:true})
          mounts.push([relay.socket, '/provider-completion.sock'])
        }
        // Match the frozen server launcher without exporting a preload to
        // Orca's service tree, subsequent CLI invocations or the Pi process.
        launchArgs = ['ELECTRON_RUN_AS_NODE=1', '/server/' + serveNode,
          '--import=file:///provider-runtime.mjs', serveEntry, ...serveFlags]
        signal.throwIfAborted()
        preCreate.delete(key)
      }
      // Finish creation even on revocation so disposal can locate the admitted container.
      const started = await docker(['run', '--rm', '--pull=never', '-d', '--init', '--log-driver=none',
        '--name', name(key), '--label', identityLabel + '=' + key,
        ...(namespace ? ['--label', namespaceLabel + '=' + namespace] : []), '--network=none',
        '--read-only', '--user', user, '--cap-drop=ALL', '--security-opt=no-new-privileges',
        ...memory, '--cpus=2', '--pids-limit=96',
        '--tmpfs', '/tmp:rw,exec,nosuid,nodev,size=128m',
        '--tmpfs', '/state:' + privateTmp,
        '--tmpfs', '/work:' + privateTmp,
        ...mounts.flatMap(([source,dest]) => ['--mount', 'type=bind,src=' + source + ',dst=' + dest + ',readonly']),
        runtimeImage, 'env', '-i', ...environmentForRun, 'ORCA_INSTANCE_ID=' + binding.run, ...launchArgs])
      if (probe) trace('container-start-returned',{exit:started.exit,selectedPackagedServe:!!realProvider})
      if (started.exit) throw Error('Lab runtime did not start')
      const container = await lookup(key)
      if (probe) trace('container-readback',{identityMatched:container===started.stdout.trim()})
      if (!container || container !== started.stdout.trim()) throw Error('Lab runtime identity changed')
      const cli = async (args, signal) => {
        if (probe && args[0] === 'agent' && args[1] === 'send') throw new ChatFault('pi-probe-send-refused')
        const relay = realProvider && args[0] === 'agent' && args[1] === 'send' ? relays.get(key) : undefined
        relay?.arm(args[3])
        let result
        try {
          if (realProvider && args.some(arg => typeof arg !== 'string' || arg.includes('\0')))
            throw Error('Invalid public CLI arguments')
          const command = realProvider ? ['/bin/bash', '-c', invokeReal] : ['node', '-e', invoke]
          const input = realProvider ? args.join('\0') + '\0' : JSON.stringify(args)
          result = await docker(['exec', '-i', '-w', worktree, container,
            'env', '-i', ...environmentForRun, 'ORCA_INSTANCE_ID=' + binding.run, ...command], { input, signal })
        } catch (error) {
          relay?.disarm()
          throw error
        }
        if (relay && result.exit) relay.disarm()
        const envelope = JSON.parse(result.stdout)
        // agent wait uses nonzero status for documented ambiguous verdicts.
        if (result.exit && args[1] !== 'wait' && envelope?.ok !== false) throw Error('Lab CLI refused')
        return envelope
      }
      let statusAttempts=0
      let lastStatusMatched=false
      try {
        for (let attempt = 0; attempt < 20; attempt++) {
          signal.throwIfAborted()
          let envelope
          try {
            envelope = await cli(['status', '--environment', 'local', '--json'], signal)
          } catch {
            // The isolated daemon may still be starting.
          }
          const runtime = envelope?.result?.runtime
          statusAttempts++
          lastStatusMatched=envelope?.ok === true && runtime?.state === 'ready' && runtime.reachable === true &&
            runtime.appVersion === orcaVersion && isExecutionId(runtime.runtimeId) && envelope._meta?.runtimeId === runtime.runtimeId
          if (probe && attempt===0) trace('first-status',{ok:envelope?.ok===true,identityMatched:lastStatusMatched})
          if (lastStatusMatched) {
            if (probe) trace('serve-ready',{applicationIdentityMatched:true,artifactPreflightGatesServe:true})
            const repo = await cli(['repo', 'add', '--path', worktree, '--kind', 'git',
              '--environment', 'local', '--json'], signal)
            if (repo?.ok !== true || repo._meta?.runtimeId !== runtime.runtimeId)
              throw Error('Lab workspace unavailable')
            if (probe) trace('repo-registered')
            const isolation = await observedIsolation(container, mounts, environmentForRun, expandedMemory)
            if (probe) trace('private-mounts-verified')
            if (realProvider) {
              const version = await docker(['exec', container, 'env', '-i', ...environmentForRun,
                '/provider-pi', '--version'], { signal, timeout:4000 })
              if (version.exit || version.stdout.trim().replace(/^v/, '') !== realProvider.version)
                throw new ChatFault(probe ? 'pi-version-mismatch' : 'chat_unavailable')
              if (probe) trace('pi-version-verified')
            }
            if (probe) {
              const readOnly = await docker(['exec', '-w', worktree, container, 'env', '-i', ...environmentForRun,
                'node', '/provider-pi-rpc-probe.mjs'], { signal, timeout:11_000 })
              let result
              try { result = JSON.parse(readOnly.stdout) } catch {}
              if (readOnly.exit || result?.validated !== true)
                throw new ChatFault(/^pi-[a-z-]+$/.test(result?.reason ?? '') ? result.reason : 'pi-rpc-probe-failed')
              trace('pi-read-only-rpc-verified')
            }
            const listing = await cli(['repo', 'list', '--environment', 'local', '--json'], signal)
            const repos = listing?.result?.repos
            if (listing?.ok !== true || listing._meta?.runtimeId !== runtime.runtimeId ||
                !Array.isArray(repos) || repos.length !== 1 || repos[0].path !== worktree)
              throw Error('Public runtime worktree not verified')
            const registeredWorktree = 'path:' + repos[0].path
            const inventory = await cli(['agent', 'installed', '--worktree', registeredWorktree,
              '--environment', 'local', '--json'], signal)
            if (inventory?.ok !== true || inventory._meta?.runtimeId !== runtime.runtimeId ||
                !Array.isArray(inventory.result?.agents) || !inventory.result.agents.some(agent => agent.id === 'pi'))
              throw Error('Offline Pi not available in the verified worktree')
            // The current local mode admits only the measured fresh profile and the
            // pinned offline substitute. It has no index import or tool configuration.
            const scope = Object.freeze({ profile: 'isolated-project', worktree: registeredWorktree,
              input: 'message-and-selected-published-versions', index: 'disabled', tools: 'disabled' })
            observe({ ...isolation, worktree: repos[0].path, agent: 'pi', provider: probe ? 'pi-local-dependency-probe' : realProvider ? 'openai' : 'offline-protocol-substitute',
              index: scope.index, tools: scope.tools })
            return { id: runtime.runtimeId, binding, scope, cli }
          }
          await setTimeout(250, undefined, { signal })
        }
        throw Error('Lab runtime unavailable')
      } finally {
        if (probe) trace('last-status',{attempts:statusAttempts,identityMatched:lastStatusMatched})
      }
    },
    async dispose(binding) {
      const key = containerKey(binding, namespace)
      await closeRelay(key)
      const container = await lookup(key)
      if (container) await docker(['container', 'rm', '-f', container])
      return (await lookup(key)) === undefined
    },
    async reconcileStart(binding) {
      const key = containerKey(binding, namespace)
      await closeRelay(key)
      const notRequested = preCreate.delete(key)
      const container = await lookup(key)
      if (!container) return notRequested
      await docker(['container', 'rm', '-f', container])
      return (await lookup(key)) === undefined
    },
  }
}
