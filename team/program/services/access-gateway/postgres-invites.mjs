import { digest, passwordHashAsync, passwordMatchesAsync, secret, validName, validPassword } from '../team-api/account-credentials.mjs'
import { requestTransaction } from '../team-api/postgres/pool.mjs'
import { portalTransaction } from '../team-api/postgres/portal.mjs'
import { escape, layout } from './portal.mjs'
import { form } from './portal-request.mjs'

const codePattern = /^[A-Za-z0-9_-]{43}$/

export async function postgresInviteRoutes(pool, recovery = false) {
  const { rows: [{ enabled }] } = await pool.query(`
    SELECT coalesce(has_function_privilege(current_user,to_regprocedure('team.portal_issue_invite(text,text)'),'EXECUTE'),false)
     AND coalesce(has_function_privilege(current_user,to_regprocedure('team.portal_accept_invite(text,text)'),'EXECUTE'),false) AS enabled
  `)
  if (recovery) {
    const { rows: [functions] } = await pool.query(`SELECT bool_and(coalesce(has_function_privilege(
      current_user,to_regprocedure(name),'EXECUTE'),false)) AS ready
      FROM unnest(ARRAY['team.issue_rejoin(uuid,text,text)','team.accept_rejoin(text,text)',
        'team.change_own_password(text,text)','team.member_roster()']) AS f(name)`)
    if (!enabled || !functions.ready) throw Error('Account recovery requires the R2 account schema')
  }
  if (!enabled) return null
  // A restored database can contain old invite rows. The in-memory key gives
  // those rows no redeemable code after the issuing portal has stopped.
  const issuanceKey = secret()
  const invitationDigest = (code) => digest(issuanceKey + code)
  return async function inviteRoute(req, res, { token, origin, limit, page, denied, redirect }) {
    if (recovery && req.url === '/account/password') {
      if (req.method !== 'POST' && req.method !== 'GET') return res.writeHead(405).end()
      const account = await portalTransaction(pool, token, false, (_client, who) => who)
      if (!account) return denied(res)
      if (req.method === 'GET') return page(res, 200, passwordPage(account))
      const fields = await form(req, origin, 4096, true)
      const current = fields.get('current')
      const password = fields.get('password')
      if (fields.size !== 3 || !validPassword(current) || !validPassword(password) ||
          password !== fields.get('repeat') || password === current)
        return page(res, 422, passwordPage(account, 'Choose a different password of at least 12 characters and repeat it exactly.'))
      if (!limit()) return page(res, 429, passwordPage(account, 'Too many attempts. Try again later.'))
      const login = await portalTransaction(pool, token, false, async (client, who) =>
        (await client.query('SELECT * FROM team.portal_login($1,$2)', [who.slug, who.name])).rows[0])
      if (!login || login.actor !== account.actor || !await passwordMatchesAsync(current, login.password_hash))
        return page(res, 403, passwordPage(account, 'Could not confirm your current password.'))
      const hash = await passwordHashAsync(password)
      const changed = await portalTransaction(pool, token, true, async (client, who) =>
        who.actor === account.actor && who.org === account.org && (await client.query(
          'SELECT team.change_own_password($1,$2) AS ok', [login.password_hash, hash])).rows[0].ok)
      if (!changed) return denied(res)
      return redirect(res, '/', { 'Set-Cookie': '__Host-session=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict' })
    }
    if (recovery && req.url === '/members/rejoin') {
      if (req.method !== 'POST') return res.writeHead(405).end()
      const fields = await form(req, origin, 4096, true)
      const user = fields.get('user')
      const target = fields.get('actor')
      if (fields.size !== 2 || !validName(user) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(target))
        return res.writeHead(422).end()
      const code = secret()
      const issued = await portalTransaction(pool, token, true, async (client, who) =>
        who.admin && (await client.query('SELECT team.issue_rejoin($1,$2,$3) AS ok',
          [target, user, digest(issuanceKey + ':rejoin:' + code)])).rows[0].ok)
      if (!issued) return denied(res)
      return page(res, 201, layout('Rejoin invitation', `<section class="panel stack narrow">
        <h1>Rejoin invitation for ${escape(user)}</h1>
        <p>Give this one-time code only to the verified returning member. It expires in 15 minutes, on replacement, sign-out or restart.</p>
        <code>${escape(code)}</code>
        <p>Use “Accept an invitation” after retirement finishes. A new account starts without previous workspaces or project roles.</p>
        <a href="/members">Back to members</a></section>`))
    }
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
      if (used || !recovery) return used
      return (await client.query('SELECT team.accept_rejoin($1,$2) AS accepted',
        [digest(issuanceKey + ':rejoin:' + code), hash])).rows[0].accepted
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

function passwordPage(account, message = '') {
  return layout('Change password', `<section class="panel stack narrow">
    <h1>Change your password</h1>
    <p>This signs you out on all devices and retires active workbenches. Save your work first. Current project roles are unchanged.</p>
    ${message ? `<p class="notice" role="alert">${escape(message)}</p>` : ''}
    <form class="stack" method="post" action="/account/password">
      <label>Current password<input type="password" name="current" autocomplete="current-password" required></label>
      <label>New password<input type="password" name="password" autocomplete="new-password" minlength="12" required></label>
      <label>Repeat new password<input type="password" name="repeat" autocomplete="new-password" minlength="12" required></label>
      <button>Change password and sign out</button>
    </form><a href="/projects">Cancel</a></section>`, account)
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
