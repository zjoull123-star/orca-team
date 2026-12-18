import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { openPortalPool } from './pool.mjs'
import { PostgresPortal } from './portal.mjs'

const { org, database, operator, actions } = JSON.parse(await readFile('/dev/stdin', 'utf8'))
const password = (await readFile('/operator-password', 'utf8')).replace(/\r?\n$/, '')
const pool = await openPortalPool({ socketDirectory: '/pg', dbPort: 55427, database })
const portal = new PostgresPortal(pool)
try {
  const token = await portal.login(org, operator, password)
  if (!token) throw Error('Operator login rejected')
  for (const action of actions) {
    let status
    if (action.kind === 'member' && ['writer', 'reader', 'revoked'].includes(action.role)) {
      status = await portal.changeMember(token, org, action.project, new URLSearchParams({
        user: action.actor, version: action.revision, role: action.role, requestId: randomUUID(),
      }))
    } else if (action.kind === 'account') {
      status = await portal.disable(token, action.name)
    }
    if (status !== 303) throw Error('Access reduction rejected')
  }
  process.stdout.write(JSON.stringify({ applied: actions.length }))
} finally {
  await pool.end()
}
