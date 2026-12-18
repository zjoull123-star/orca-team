import type { DeviceEntry } from './device-entry'

export function findDirectDeviceLink(
  devices: readonly DeviceEntry[],
  invitation: string,
  device: string
) {
  if (invitation === device) {
    return null
  }
  const roots = devices.filter((row) => row.deviceId === invitation)
  const keys = devices.filter((row) => row.deviceId === device)
  const [root] = roots
  const [key] = keys
  if (
    roots.length !== 1 ||
    keys.length !== 1 ||
    [root, key].some(
      (row) =>
        row.scope !== 'runtime' ||
        row.parentDeviceId !== undefined ||
        row.ephemeral === true ||
        row.delegatedBrowser === true ||
        row.relayBinding !== undefined
    ) ||
    root.credentialKind !== undefined ||
    root.forkedFrom !== undefined ||
    key.credentialKind !== 'device-key' ||
    key.forkedFrom !== invitation ||
    !key.devicePublicKeyB64 ||
    !Number.isSafeInteger(key.credentialRevision ?? 0) ||
    (key.credentialRevision ?? 0) < 0 ||
    !Number.isSafeInteger(root.credentialRevision ?? 0) ||
    (root.credentialRevision ?? 0) < 0
  ) {
    return null
  }
  return { root, key, revision: key.credentialRevision ?? 0, publicKey: key.devicePublicKeyB64 }
}

type LinkSocket = {
  transport: { transport: string }
  transcriptHashB64: string | null
  device: { scope: string; parentDeviceId?: string; botShare?: unknown; teammateView?: unknown }
}

export function isDirectRuntimeLinkSocket(socket: LinkSocket): boolean {
  return (
    socket.transport.transport === 'direct' &&
    Boolean(socket.transcriptHashB64) &&
    socket.device.scope === 'runtime' &&
    socket.device.parentDeviceId === undefined &&
    !socket.device.botShare &&
    !socket.device.teammateView
  )
}

export class DeviceLinkIssuances {
  private readonly links = new Map<string, { invitation: string; revision: number }>()

  constructor(private readonly capacity = 1024) {}

  record(invitation: string, device: string, revision: number, created: boolean): void {
    if (!created && this.links.get(device)?.invitation !== invitation) {
      return
    }
    this.links.delete(device)
    this.links.set(device, { invitation, revision })
    if (this.links.size > this.capacity) {
      const oldest = this.links.keys().next()
      if (!oldest.done) this.links.delete(oldest.value)
    }
  }

  has(invitation: string, device: string, revision: number): boolean {
    const link = this.links.get(device)
    if (link?.invitation !== invitation || link.revision !== revision) {
      return false
    }
    this.record(invitation, device, revision, false)
    return true
  }

  forgetRemoved(deviceIds: ReadonlySet<string>): void {
    for (const [device, link] of this.links) {
      if (deviceIds.has(device) || deviceIds.has(link.invitation)) {
        this.links.delete(device)
      }
    }
  }
}

const STATUS_WITNESS_MS = 5_000
const MAX_WITNESSES = 1024
export const STATUS_REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/

export class AuthenticatedStatusWitnesses<Connection> {
  private readonly requests = new Map<string, { connection: Connection | null; expires: number }>()

  constructor(private readonly now = () => performance.now()) {}

  private prune(at: number): void {
    for (const [id, row] of this.requests) {
      if (row.expires <= at) {
        this.requests.delete(id)
      }
    }
  }

  record(id: string, connection: Connection | null): void {
    if (!STATUS_REQUEST_ID.test(id)) {
      return
    }
    const at = this.now()
    this.prune(at)
    const prior = this.requests.get(id)
    if (prior) {
      prior.connection = null
    } else if (this.requests.size < MAX_WITNESSES) {
      this.requests.set(id, { connection, expires: at + STATUS_WITNESS_MS })
    }
  }

  forgetConnection(connection: Connection): void {
    for (const row of this.requests.values()) {
      if (row.connection === connection) row.connection = null
    }
  }

  consume(id: string): Connection | null {
    this.prune(this.now())
    const row = this.requests.get(id)
    const connection = row?.connection ?? null
    if (row) {
      row.connection = null
    }
    return connection
  }
}
