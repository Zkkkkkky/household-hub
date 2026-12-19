import { createHash } from 'node:crypto'
import { haForm } from '../network/ha-client.mjs'
import { redirect } from '../network/http.mjs'
import { cookie, loginCookie, loginLifetime, nonce, sessionCookie, sessionLifetime } from './cookies.mjs'
import { revoke } from './sessions.mjs'

// Enrollment gets a separate HA grant. Local sign-out must never leave a
// browser login token in the vault or revoke an already-paired phone.
export function createOAuth({ add, sessionFor, endSession, enroll, discard, authorizeApp }) {
  const pending = new Map()
  let household

  function begin(response, site, { destination = '/', pairing, appFlow } = {}) {
    if (pending.size >= 64) pending.delete(pending.keys().next().value)
    const state = nonce()
    const browserId = nonce()
    const verifier = nonce()
    pending.set(state, { site, browserId, verifier, destination, pairing, appFlow, expiresAt: Date.now() + loginLifetime * 1000 })
    const authorize = new URL('/auth/authorize', site.authorizeOrigin)
    authorize.search = new URLSearchParams({
      client_id: `${site.origin}/`,
      redirect_uri: `${site.origin}/auth/callback`,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })
    response.setHeader('Set-Cookie', [cookie(site, loginCookie, browserId, loginLifetime)])
    return authorize.href
  }

  async function finishLogin(response, query, browserCookies, site) {
    const state = query.get('state')
    const attempt = pending.get(state)
    const clear = [cookie(site, loginCookie, '', 0)]
    if (!attempt || attempt.site !== site || attempt.expiresAt <= Date.now() || attempt.browserId !== browserCookies.get(loginCookie)) {
      return redirect(response, '/?auth=failed', clear)
    }
    pending.delete(state)
    const code = query.get('code')
    const app = Boolean(attempt.appFlow)
    const trusted = attempt.pairing?.household === true
    const failure = app ? '/auth/app/failed' : trusted ? '/?auth=trusted-failed' : attempt.pairing ? '/?auth=remote-failed' : '/?auth=failed'
    if (!code) return redirect(response, app || attempt.pairing ? failure : '/?auth=denied', clear)
    const clientId = `${site.origin}/`
    const previousId = browserCookies.get(sessionCookie)
    let grant
    try {
      const tokens = await haForm('/auth/token', {
        grant_type: 'authorization_code', client_id: clientId, code, code_verifier: attempt.verifier,
      })
      if (tokens.refresh_token) grant = { refreshToken: tokens.refresh_token, clientId }
      if (!tokens.access_token || !grant || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0) throw new Error()
      const previous = sessionFor(previousId, site)
      if (app) {
        if (previous?.refreshToken === grant.refreshToken) {
          grant = null
          throw new Error()
        }
        await authorizeApp(attempt.appFlow, grant, tokens.access_token)
        grant = null
        return redirect(response, '/auth/app/complete', clear)
      }
      if (attempt.pairing) {
        if (previous?.refreshToken === grant.refreshToken) {
          grant = null
          throw new Error()
        }
        if (!(trusted ? household?.accepts(site) : site.setup) || !previous ||
            previousId !== attempt.pairing.id || previous.owner !== attempt.pairing.owner) throw new Error()
        if (trusted) {
          await household.enroll(previousId, previous, grant, tokens.access_token, attempt.pairing.repair)
          grant = null
          return redirect(response, '/?auth=trusted', clear)
        }
        const delegation = grant
        grant = null
        await enroll(previousId, previous, delegation, tokens.access_token)
        return redirect(response, '/?auth=remote', clear)
      }
      const next = { site, ...grant, accessToken: tokens.access_token, accessExpiresAt: Date.now() + tokens.expires_in * 1000 }
      await household?.identify(next)
      if (previous) endSession(previousId, previous).catch(() => {})
      const id = add(next)
      grant = null
      redirect(response, attempt.destination, [...clear, cookie(site, sessionCookie, id, sessionLifetime)])
    } catch {
      if (grant && trusted) await household.discard({ ...grant, owner: attempt.pairing.owner })
      else if (grant && attempt.pairing) await discard({ ...grant, owner: attempt.pairing.owner })
      else if (grant) await revoke(grant).catch(() => {})
      redirect(response, failure, clear)
    }
  }

  function expire() {
    for (const [state, attempt] of pending) if (attempt.expiresAt <= Date.now()) pending.delete(state)
  }
  return { begin, finishLogin, expire, setHousehold(binding) { household = binding } }
}
