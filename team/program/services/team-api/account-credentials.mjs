import { createHash, randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const derive = promisify(scrypt)
const options = { N: 32768, maxmem: 64 << 20 }
const absentHash = randomBytes(16).toString('hex') + ':' + '0'.repeat(128)

export const secret = () => randomBytes(32).toString('base64url')
export const digest = (value) => createHash('sha256').update(value ?? '').digest('hex')
export const validName = (value) => typeof value === 'string' && /^[a-z][a-z0-9_-]{2,63}$/.test(value)
export const validPassword = (value) => typeof value === 'string' && value.length >= 12 && Buffer.byteLength(value) <= 256

export function passwordHash(password) {
  if (!validPassword(password)) throw Error('invalid password')
  const salt = randomBytes(16).toString('hex')
  return salt + ':' + scryptSync(password, salt, 64, options).toString('hex')
}

export async function passwordHashAsync(password) {
  if (!validPassword(password)) throw Error('invalid password')
  const salt = randomBytes(16).toString('hex')
  return salt + ':' + (await derive(password, salt, 64, options)).toString('hex')
}

export function passwordMatches(password, hash) {
  const [salt, expected] = (hash ?? absentHash).split(':')
  return timingSafeEqual(Buffer.from(expected, 'hex'), scryptSync(password, salt, 64, options))
}

export async function passwordMatchesAsync(password, hash) {
  const [salt, expected] = (hash ?? absentHash).split(':')
  return timingSafeEqual(Buffer.from(expected, 'hex'), await derive(password, salt, 64, options))
}
