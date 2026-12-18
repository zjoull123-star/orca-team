export function pairing(row, response) {
  const result = response?.result
  const endpoint = 'wss://' + row.host
  if (
    response?.ok !== true ||
    !row.runtime ||
    response._meta?.runtimeId !== row.runtime ||
    result?.available !== true ||
    result.scope !== 'runtime' ||
    result.endpoint !== endpoint ||
    !result.deviceId ||
    !/^orca:\/\/pair\?code=[\w-]+$/.test(result.pairingUrl)
  )
    throw new Error('pair refused')
  const offer = JSON.parse(Buffer.from(new URL(result.pairingUrl).searchParams.get('code'), 'base64url'))
  if (
    offer.v !== 2 ||
    offer.scope !== 'runtime' ||
    offer.pairedDeviceId !== result.deviceId ||
    offer.endpoint !== endpoint ||
    !offer.deviceToken ||
    !offer.publicKeyB64
  )
    throw new Error('unexpected pairing payload')
  return { device: result.deviceId, fragment: '#pairing=' + encodeURIComponent(result.pairingUrl) }
}
