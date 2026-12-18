import { z } from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import type { DeviceScope } from '../session-graph/runtime-session-contracts'

export const PAIRING_LIST_DEVICES_METHOD = 'pairing.listDevices'
export const PAIRING_VERIFY_DEVICE_LINK_METHOD = 'pairing.verifyDeviceLink'
export const PAIRING_REVOKE_DEVICE_METHOD = 'pairing.revokeDevice'

export const PairingRevokeDeviceParamsSchema = lazyZodSchema(() =>
  z.object({ deviceId: z.string().min(1).max(256) }).strict()
)

const linkId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const requestId = /^[A-Za-z0-9_-]{1,128}$/

export const PairingVerifyDeviceLinkParamsSchema = lazyZodSchema(() =>
  z
    .object({
      invitation: z.string().regex(linkId),
      device: z.string().regex(linkId),
      requestId: z.string().regex(linkId),
      statusRequestId: z.string().regex(requestId).optional()
    })
    .strict()
)

export type PairingVerifyDeviceLinkParams = {
  invitation: string
  device: string
  requestId: string
  statusRequestId?: string
}

export type PairingVerifyDeviceLinkResult = {
  v: 2
  requestId: string
  linked: boolean
  issuedHere: boolean
  authenticated: boolean
  revision: number | null
  rootRevision: number | null
  keyFingerprint: string | null
}

export type PairingDeviceSummary = {
  deviceId: string
  name: string
  scope: DeviceScope
  pairedAt: number
  lastSeenAt: number | null
}

export type PairingListDevicesResult = { devices: PairingDeviceSummary[] }
export type PairingRevokeDeviceResult = { status: 'revoked' | 'not_found' | 'cleanup_failed' }
