import { memberKey } from '../habit-events.mjs'
import { readCurrentMember } from '../home-assistant.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { body, send } from '../network/http.mjs'
import { cookie, sessionCookie, sessionLifetime } from './cookies.mjs'
import { requireSession, withHomeAssistant } from './sessions.mjs'

export async function verifyMember(session) {
  requireSession(session)
  const identity = await withHomeAssistant(session, readCurrentMember)
  requireSession(session)
  const owner = memberKey(identity.id)
  if (session.owner && session.owner !== owner) throw new HomeAssistantError('家庭成员已变更，请重新连接。', 401)
  session.owner = owner
  requireSession(session)
  return session.appSession ? { ...identity, isAdmin: false } : identity
}

export function createRemoteAuth({ origin, keys, oauth, add, endSession }) {
  async function enroll(id, session, grant, token) {
    try {
      const identity = await readCurrentMember(token)
      requireSession(session)
      if (memberKey(identity.id) !== session.owner) throw new HomeAssistantError('授权账号不一致。', 403)
    } catch (error) {
      await keys.discard({ ...grant, owner: session.owner })
      throw error
    }
    const local = { owner: session.owner, sessionId: id }
    const { pairingId } = await keys.begin({ ...local, ...grant })
    // Local logout may race the encrypted write.
    if (session.ended) await keys.cancel({ ...local, pairingId })
    requireSession(session)
  }

  async function signIn(response, site, input, previousId, previous) {
    const grant = await keys.authenticate(input.challengeId, input.credential)
    const next = {
      ...grant, site, mustEndAt: Date.now() + 60_000, idleUntil: Date.now() + 60_000,
      isBound: () => keys.active(grant.owner, grant.credentialId),
    }
    try {
      await verifyMember(next)
    } catch (error) {
      if (error.status === 401 && next.isBound()) await keys.remove(grant)
      throw error
    }
    if (previous) await endSession(previousId, previous)
    const id = add(next)
    response.setHeader('Set-Cookie', cookie(site, sessionCookie, id, sessionLifetime))
    return { ok: true }
  }

  async function mobile(request, response, site, action, id, session) {
    const input = await body(request, 64 * 1024)
    if (!input || typeof input !== 'object') throw new HomeAssistantError('验证请求无效。', 400)
    switch (action) {
      case 'register/options': return { options: await keys.registrationOptions(input.token), challengeId: input.token }
      case 'register/verify': return keys.register(input.challengeId, input.credential)
      case 'login/options': return keys.authenticationOptions()
      case 'login/verify': return signIn(response, site, input, id, session)
      default: throw new HomeAssistantError('页面不存在。', 404)
    }
  }

  async function local(request, response, site, action, id, session) {
    if (!site.setup) throw new HomeAssistantError('请在本机或家庭 HTTPS 页面绑定。', 403)
    const identity = await verifyMember(session)
    const owner = session.owner
    const local = { owner, sessionId: id }
    if (action === 'bindings' && request.method === 'GET') {
      const { pending, credentials } = await keys.status(local)
      return {
        origin, memberName: identity.name,
        bindings: credentials.map(({ credentialId, createdAt, label }) => ({ id: credentialId, createdAt, label })),
        pending: pending && { ...pending, link: `${origin}/#pair=${pending.pairingId}` },
      }
    }
    if (request.method !== 'POST') throw new HomeAssistantError('无效请求。', 405)
    const input = await body(request)
    requireSession(session)
    if (input?.sessionStamp !== session.sessionStamp) throw new HomeAssistantError('请刷新当前登录。', 403)
    switch (action) {
      case 'start': return { url: oauth.begin(response, site, { pairing: { id, owner } }) }
      case 'confirm':
        await keys.confirm({ ...local, pairingId: input.pairingId, code: input.code })
        break
      case 'cancel':
        if (!input.pairingId) throw new HomeAssistantError('请核对配对请求。', 400)
        await keys.cancel({ ...local, pairingId: input.pairingId })
        break
      case 'unlink':
        await keys.remove({ owner, credentialId: input.id })
        break
      default: throw new HomeAssistantError('页面不存在。', 404)
    }
    return { ok: true }
  }

  async function route(request, response, site, url, id, session) {
    if (url.search) throw new HomeAssistantError('无效的认证请求。', 400)
    const action = url.pathname.slice('/api/remote/'.length)
    const result = await (site.remote ? mobile : local)(request, response, site, action, id, session)
    send(response, 200, result)
  }

  return { route, enroll, keys }
}
