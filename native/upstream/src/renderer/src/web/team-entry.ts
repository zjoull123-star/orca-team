import {
  requireActiveEnvironmentOrNull,
  getClientForEnvironment,
  closeActiveRuntimeClients,
  subscribeWebRuntimeStatus
} from './runtime/client/web-runtime-session'
import { initWebDeviceKeySupport } from './runtime/security/web-device-key-support'
import {
  readPairingInputFromLocation,
  clearPairingInputFromAddressBar,
  decideWebPairingStartup,
  parseWebPairingInput
} from './pairing/web-pairing'
import {
  createStoredWebRuntimeEnvironment,
  readStoredWebRuntimeEnvironment,
  saveStoredWebRuntimeEnvironment,
  getPreferredWebRuntimeConnection
} from './pairing/web-runtime-environment'

import { reconcile } from './team-call'
let left = false
window.addEventListener(
  'pagehide',
  () => {
    left = true
    closeActiveRuntimeClients()
  },
  { once: true }
)
window.addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload()
})
const bar = document.createElement('header')
bar.id = 'team-status'
const label = document.createElement('span')
label.textContent = '正在连接…'
const button = (text: string, fn: () => void) => {
  const b = document.createElement('button')
  b.textContent = text
  b.onclick = fn
  return b
}
const retry = button('重连', () => location.reload())
const PORTAL = document.querySelector<HTMLMetaElement>('meta[name=team-portal]')!.content
const portal = button('门户', () => location.assign(PORTAL))
const path = location.pathname
const mobile = path.includes('/mobile/')
const swap = button(mobile ? '桌面版' : '手机版', () =>
  location.assign(
    path.replace(mobile ? '/mobile/' : '/desktop/', mobile ? '/desktop/' : '/mobile/')
  )
)
// The personal workbench only links out. It cannot access subscription records.
const manage = button(mobile ? '管理' : '管理后台', () => {
  window.open(new URL('/admin/subscriptions',PORTAL).href,'_blank','noopener,noreferrer')
})
manage.title='公司管理后台 · 订阅账号'
bar.append(label, retry, swap, manage, portal)
document.body.prepend(bar)
const notice = document.createElement('output')
notice.style.cssText =
  'position:fixed;z-index:99999;bottom:24px;left:5%;max-width:90%;background:#153654;padding:12px;border-radius:8px;color:white'
let timer: number
window.addEventListener('team-notice', (e) => {
  notice.textContent = (e as CustomEvent).detail
  document.body.append(notice)
  clearTimeout(timer)
  timer = window.setTimeout(() => notice.remove(), 7000)
})
export { bar, label, portal, retry, phase }
function requireLocalEndpoint(endpoint: string) {
  const url = new URL(endpoint)
  if (
    url.origin !== 'wss://' + location.host ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.hash ||
    !['', '?orca-client=web'].includes(url.search)
  )
    throw Error()
}
let phase = 'LINK'
async function verifyLaunch(input: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  const proof = Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')
  const r = await fetch('/web-index.html', {
    cache: 'no-store',
    credentials: 'same-origin',
    redirect: 'error'
  })
  await r.text()
  if (left || r.status !== 200 || r.headers.get('x-team-offer') !== proof) throw Error()
}
async function confirmChange() {
  const root = document.getElementById('root')!
  const box = document.createElement('section')
  box.style.cssText =
    'margin:24px auto;max-width:440px;padding:22px;background:white;border-radius:16px;line-height:1.6'
  const title = document.createElement('h2')
  title.textContent = '确认重新配对'
  const info = document.createElement('p')
  info.textContent =
    '此工作台的服务器身份或地址已变化。仅在你刚从团队门户打开工作台，并确认此次变更时继续。将替换本浏览器中此工作台的旧配对。'
  const ok = document.createElement('button')
  ok.textContent = '确认重新配对'
  ok.style.cssText =
    'padding:14px;background:#164793;color:white;border:0;border-radius:10px;font-size:16px'
  const cancel = document.createElement('button')
  cancel.textContent = '取消并返回门户'
  cancel.style.cssText = 'padding:14px;background:white;color:#164793;border:0;font-size:16px'
  label.textContent = '等待确认'
  retry.hidden = true
  box.append(title, info, ok, cancel)
  root.replaceChildren(box)
  const accepted = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 55000)
    ok.onclick = (e) => {
      if (e.isTrusted) {
        clearTimeout(timer)
        resolve(true)
      }
    }
    cancel.onclick = () => {
      clearTimeout(timer)
      resolve(false)
      location.assign(PORTAL)
    }
  })
  box.remove()
  retry.hidden = false
  if (!accepted || left) throw Error()
  label.textContent = '正在连接工作台…'
}
// WebSockets are closed by the gateway on revocation. Drop rendered data too.
// Network errors leave the original reconnect path intact.
function watchAdmission() {
  let pending = false
  const check = async () => {
    if (left || pending) return
    pending = true
    try {
      const r = await fetch('/web-index.html', { cache: 'no-store', redirect: 'error' })
      if (left) return
      const release = document.querySelector<HTMLMetaElement>('meta[name="team-release"]')?.content
      if (
        [401, 403, 409].includes(r.status) ||
        (r.ok && release !== r.headers.get('x-team-release'))
      ) {
        left = true
        closeActiveRuntimeClients()
        const msg = document.createElement('p')
        msg.textContent = '授权或工作台版本已变化，请从门户重新打开。'
        document.body.replaceChildren(msg, portal)
      }
    } catch {
    } finally {
      pending = false
    }
  }
  const off = subscribeWebRuntimeStatus((s) => {
    if (s.verification === 'blocked' || s.transport === 'disconnected') void check()
  })
  window.addEventListener('online', check)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void check()
  })
  window.addEventListener('pagehide', off, { once: true })
}
export async function connect() {
  const initialPairingInput = readPairingInputFromLocation(location)
  const supplied = !!(location.search || location.hash)
  clearPairingInputFromAddressBar()
  if (location.protocol !== 'https:' || (supplied && !initialPairingInput)) throw Error()
  phase = 'KEY'
  await initWebDeviceKeySupport()
  phase = 'STORAGE'
  const storedEnvironment = readStoredWebRuntimeEnvironment()
  let decision = decideWebPairingStartup({ initialPairingInput, storedEnvironment })
  phase =
    decision.kind === 'confirm-replace-saved-server'
      ? 'IDENTITY'
      : initialPairingInput
        ? 'OFFER'
        : 'SAVED'
  if (decision.kind === 'confirm-replace-saved-server') {
    const input = decision.initialPairingInput
    const offer = parseWebPairingInput(input)
    if (!storedEnvironment || offer?.scope !== 'runtime' || !offer.pairedDeviceId) throw Error()
    requireLocalEndpoint(offer.endpoint)
    phase = 'EXPIRED'
    await verifyLaunch(input)
    await confirmChange()
    await verifyLaunch(input)
    if (
      left ||
      JSON.stringify(readStoredWebRuntimeEnvironment()) !== JSON.stringify(storedEnvironment)
    )
      throw Error()
    decision = { kind: 'auto-save-runtime-offer', offer }
  }
  if (decision.kind === 'auto-save-runtime-offer') {
    requireLocalEndpoint(decision.offer.endpoint)
    if (!initialPairingInput || !decision.offer.pairedDeviceId) throw Error()
    await verifyLaunch(initialPairingInput)
    phase = 'SAVE'
    saveStoredWebRuntimeEnvironment(
      createStoredWebRuntimeEnvironment({
        name: 'Orca Team',
        offer: decision.offer,
        previousEnvironment: storedEnvironment
      })
    )
  } else if (initialPairingInput || decision.kind !== 'use-stored-environment') throw Error()
  phase = 'DEVICE'
  const env = requireActiveEnvironmentOrNull()
  if (!env) throw Error()
  requireLocalEndpoint(getPreferredWebRuntimeConnection(env).endpoint)
  phase = 'CHANNEL'
  const remote = getClientForEnvironment(env)
  if (!(await remote.call('status.get')).ok) throw Error()
  phase = 'VIEW'
  watchAdmission()
  void reconcile(remote.call.bind(remote))
  return remote
}

// Retain the existing server-side history scopes. Never create or impersonate a bot here.
const archive = button('旧记录', async () => {
  const dialog = document.createElement('dialog')
  dialog.style.cssText =
    'width:min(92vw,560px);max-height:78dvh;margin:auto;padding:20px;background:#fcfcfd;color:#182235;border-radius:16px;overflow:auto'
  const title = document.createElement('h3')
  title.textContent = '兼容文字历史 · 宿主文字服务 · 只读'
  const body = document.createElement('div')
  body.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere'
  const close = button('关闭', () => dialog.close())
  dialog.append(close, title, body)
  document.body.append(dialog)
  dialog.onclose = () => dialog.remove()
  dialog.showModal()
  const read = async (space: string, id?: string) => {
    const r = await fetch('/team/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ space, id, action: id ? 'load' : 'list' }),
      redirect: 'error'
    })
    if (!r.ok) throw Error()
    return r.json()
  }
  const fail = () => {
    body.textContent = '无法读取旧记录，请重新打开。'
  }
  const list = async (space: string) => {
    const rows = await read(space)
    body.textContent = rows.length ? '' : '没有文字记录。'
    for (const row of rows) {
      const b = button(row.title + ' · ' + row.engine, async () => {
        try {
          const r = await read(space, row.id)
          body.textContent = r.messages
            .map((m: any) => (m.role === 'user' ? '我' : '文字服务') + ' · ' + m.content)
            .join('\n\n')
        } catch {
          fail()
        }
      })
      b.style.cssText = 'display:block;padding:10px;text-align:left'
      body.append(b)
    }
  }
  try {
    const env = requireActiveEnvironmentOrNull()
    if (!env) throw Error()
    const scopes = document.createElement('select')
    scopes.style.cssText = 'margin:12px 0;padding:6px'
    scopes.add(new Option('大厅', 'lobby'))
    const w = await getClientForEnvironment(env).call('worktree.ps')
    for (const t of (w as any).result?.worktrees ?? [])
      scopes.add(
        new Option(t.displayName || t.branch || t.worktreeId, encodeURIComponent(t.worktreeId))
      )
    scopes.onchange = () => void list(scopes.value).catch(fail)
    dialog.insertBefore(scopes, body)
    await list('lobby')
  } catch {
    fail()
  }
})
bar.insertBefore(archive, portal)
