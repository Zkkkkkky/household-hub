import { HomeAssistantError } from '../network/ha-client.mjs'
import { readCurrentMember } from '../home-assistant.mjs'
import { body, send } from '../network/http.mjs'
import { cookie, sessionCookie, sessionLifetime } from './cookies.mjs'
import { accessToken, requireSession } from './sessions.mjs'
import { trustedSession } from './trusted-session.mjs'
import { markPhoneLogin } from './phone-login.mjs'
import { trustDigest } from './device-trust.mjs'
import { phoneDenied } from './trusted-phones.mjs'

// Only a private, directly bound LAN listener can create these sessions.
// Android's user agent is a display preference, never an authorization.
export function createAppLogin({ accounts, appGrant, logins, readMember = readCurrentMember }) {
  function describe(site) {
    if (!site.lan || site.remote) return {}
    if (!site.secure) return { appLogin: 'https' }
    const { owner } = appGrant.binding()
    return { appLogin: !owner ? 'setup' : accounts.hasAccounts(owner) ? 'ready' : 'empty' }
  }

  async function login(request, response, site) {
    if (!site.lan || !site.secure || site.remote || request.headers.origin !== site.origin ||
        (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) {
      throw new HomeAssistantError('请通过家中的 HTTPS 看板登录。', 403)
    }
    const input = await body(request, 2048)
    if (!input || typeof input !== 'object' || Object.keys(input).some(k => !['name', 'password'].includes(k))) {
      throw new HomeAssistantError('请填写管家账号和密码。', 400)
    }
    const { owner, revision } = appGrant.binding()
    if (!owner || !accounts.hasAccounts(owner)) {
      throw new HomeAssistantError('请先在电脑控制后台的账号中心授权默认连接并创建管家账号。', 409)
    }
    // Check the password before unsealing any grant or contacting HA.
    const assistant = await accounts.authenticate({ owner }, { ...input, action: 'login' }, () => check(owner, revision))
    const session = await verifiedSession(site, owner, revision, assistant)
    markPhoneLogin(request, session)
    const id = logins.add(session)
    response.setHeader('Set-Cookie', cookie(site, sessionCookie, id, sessionLifetime))
    return send(response, 200, { ok: true })
  }

  function check(owner, revision) {
    if (!appGrant.active(owner, revision)) throw new HomeAssistantError('默认连接已更改，请重新登录。', 409)
  }

  function resumePhone(site, record) {
    const { owner, revision } = appGrant.binding()
    if (!site.lan || !site.secure || site.remote || !revision || owner !== record.owner ||
        trustDigest(revision) !== record.binding) throw phoneDenied()
    return verifiedSession(site, owner, revision, record.assistant)
  }

  async function verifiedSession(site, owner, revision, assistant) {
    const session = {
      ...await appGrant.credentials(owner, revision), owner, assistant, site,
      appSession: true, accountState: 'active', mustEndAt: Date.now() + sessionLifetime * 1000,
      isBound: () => appGrant.active(owner, revision) && accounts.resolve(session)?.protected === true,
    }
    const revokeBinding = () => appGrant.disconnect(revision)
    session.trusted = trustedSession({
      session, readMember, record: { status: 'active', expires_at: session.mustEndAt },
      suspend: revokeBinding, mismatch: revokeBinding, count() {},
    })
    try {
      await accessToken(session)
      requireSession(session)
    } catch {
      check(owner, revision)
      throw new HomeAssistantError('暂时连不上默认设备服务，请检查电脑端的连接后重试。', 503)
    }
    return session
  }

  return { describe, login, resumePhone }
}
