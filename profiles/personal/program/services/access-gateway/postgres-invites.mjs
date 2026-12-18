import { digest, passwordHashAsync, secret, validName, validPassword } from '../team-api/account-credentials.mjs'
import { requestTransaction } from '../team-api/postgres/pool.mjs'
import { portalTransaction } from '../team-api/postgres/portal.mjs'
import { escape, layout } from './portal.mjs'
import { form } from './portal-request.mjs'

const codePattern = /^[A-Za-z0-9_-]{43}$/

export async function postgresInviteRoutes(pool) {
  const { rows: [{ enabled }] } = await pool.query(`
    SELECT coalesce(has_function_privilege(current_user,to_regprocedure('team.portal_issue_invite(text,text)'),'EXECUTE'),false)
     AND coalesce(has_function_privilege(current_user,to_regprocedure('team.portal_accept_invite(text,text)'),'EXECUTE'),false) AS enabled
  `)
  if (!enabled) return null
  // A restored database can contain old invite rows. The in-memory key gives
  // those rows no redeemable code after the issuing portal has stopped.
  const issuanceKey = secret()
  const invitationDigest = (code) => digest(issuanceKey + code)
  return async function inviteRoute(req, res, { token, origin, limit, page, denied, redirect }) {
    if (req.url === '/invites') {
      const fields = req.method === 'POST' ? await form(req, origin) : null
      const result = await portalTransaction(pool, token, !!fields, async (client, account) => {
        if (!account.admin) return null
        if (!fields) return { account, status: 200 }
        const name = fields.get('user')
        if (fields.size !== 1 || !validName(name)) return { account, status: 422 }
        const code = secret()
        const { rows: [{ issued }] } = await client.query('SELECT team.portal_issue_invite($1,$2) AS issued',
          [name, invitationDigest(code)])
        return issued ? { account, status: 201, code } : { account, status: 409 }
      })
      if (!result) return denied(res)
      if (req.method !== 'GET' && req.method !== 'POST') return res.writeHead(405).end()
      return page(res, result.status, issuePage(result))
    }
    if (req.url !== '/accept-invite') return false
    if (req.method === 'GET') return page(res, 200, acceptPage())
    if (req.method !== 'POST') return res.writeHead(405).end()
    const fields = await form(req, origin)
    const code = fields.get('code')?.trim()
    const password = fields.get('password')
    if (fields.size !== 2 || !codePattern.test(code ?? '') || !validPassword(password))
      return page(res, 422, acceptPage('Enter an invitation code and a password of at least 12 characters.'))
    if (!limit()) {
      res.setHeader('Retry-After', '60')
      return page(res, 429, acceptPage('Too many attempts. Try again in a minute.'))
    }
    const hash = await passwordHashAsync(password)
    const accepted = await requestTransaction(pool, true, async (client) => {
      const { rows: [{ used }] } = await client.query('SELECT team.portal_accept_invite($1,$2) AS used',
        [invitationDigest(code), hash])
      return used
    })
    return accepted ? redirect(res, '/') : page(res, 403, acceptPage('Invitation unavailable. Ask an administrator for a new code.'))
  }
}

function issuePage({ account, status, code }) {
  const message = status === 422 ? 'Enter a valid local username.' :
    status === 409 ? 'This username already has an account or cannot be invited.' : ''
  return layout('Invite a member', `<section class="panel narrow">
    <h1>Invite a member</h1>
    ${message ? `<p class="notice" role="alert">${escape(message)}</p>` : ''}
    ${code ? `<p>Share this code privately. It can be used once and expires in 30 minutes or when the portal restarts.</p>
      <p><code id="invite-code">${escape(code)}</code></p>` : ''}
    <form class="stack" method="post" action="/invites">
      <label>Username<input name="user" required maxlength="64" autocomplete="off"></label>
      <button>Create invitation</button>
    </form>
    <a href="/members">Back to members</a>
  </section>`, account, 'members')
}

function acceptPage(message = '') {
  return layout('Accept an invitation', `<section class="panel narrow">
    <h1>Accept an invitation</h1>
    ${message ? `<p class="notice" role="alert">${escape(message)}</p>` : ''}
    <form class="stack" method="post" action="/accept-invite">
      <label>Invitation code<input name="code" required maxlength="43" autocomplete="off"></label>
      <label>New password<input type="password" name="password" required minlength="12" autocomplete="new-password"></label>
      <button>Create my account</button>
    </form>
    <a href="/">Back to sign in</a>
  </section>`)
}
