import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ChatFault, PublicChat } from '../../packages/orca-adapter/public-chat.mjs'
import { localPublicChat } from './public-chat-local.mjs'
import { stagePi } from './public-provider.mjs'

export function piProbeReason(error) {
  const message = error?.message
  return error instanceof ChatFault && /^(pi-[a-z-]+|chat_unavailable|cli_refused|history_unverified|runtime_identity)$/.test(message) ?
    message : 'public-runtime-unavailable'
}

export async function preflightRealPi(broker, project, trace = () => {}) {
  const binding = Object.freeze({ ...project, run: randomUUID() })
  const chat = new PublicChat(broker)
  try {
    await chat.preflight(binding, AbortSignal.timeout(25_000))
    trace('empty-history-confirmed')
  } finally {
    const disposed=await broker.dispose(binding)
    trace('probe-disposed',{confirmed:disposed})
    if (!disposed) throw new ChatFault('pi-probe-cleanup-unconfirmed')
  }
}

async function standalone(configPath) {
  const { pi, model, server, image } = JSON.parse(await readFile(configPath, 'utf8'))
  const control = dirname(configPath)
  const artifacts = await stagePi(pi, control)
  // Pure dependency check: there is no key file, PG connection, project
  // content, model request, approval, or provider socket in this instance.
  const project = randomUUID()
  const identity = randomUUID()
  const generation = randomUUID()
  const org = 'local-pi-probe'
  const broker = localPublicChat({server, namespace:createHash('sha256').update(control).digest('hex'),
    runtimeImage:image, realProvider:{ ...artifacts, version:pi.version, control, organization:org,
      projects:new Map([[project,{model,identity,generation}]]) } })
  await broker.verifyAvailable()
  await preflightRealPi(broker, {org,project,identity,generation})
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await standalone(process.argv[2])
    console.log(JSON.stringify({compatible:true, network:'none', piRpcModelVerified:true,
      structuredEmptyChatVerified:true, promptSent:false, externalRequests:0}))
  } catch (error) {
    console.log(JSON.stringify({compatible:false,reason:piProbeReason(error),promptSent:false,externalRequests:0}))
    process.exitCode = 1
  }
}
