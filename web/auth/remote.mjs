import { memberKey } from '../habit-events.mjs'
import { readCurrentMember } from '../home-assistant.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { body, send } from '../network/http.mjs'
import { cookie, sessionCookie, sessionLifetime } from './cookies.mjs'
import { requireSession, withHomeAssistant } from './sessions.mjs'
import { createComputerLogin } from './remote-computer-login.mjs'
import { markPhoneLogin } from './phone-login.mjs'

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

export function createRemoteAuth({ origin, keys, oauth, add, endSession, computers, accounts }) {
  const computer = createComputerLogin({ origin, keys, computers, accounts })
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

  async function verifiedSession(site, grant) {
    const next = {
      ...grant, site, mustEndAt: Date.now() + 60_000, idleUntil: Date.now() + 60_000,
      isBound: () => keys.active(grant.owner, grant.credentialId) &&
        (!next.computer || computers.active(next.computer)),
    }
    try {
      const identity = await verifyMember(next)
      accounts.rememberMember(next.owner, identity.name)
    } catch (error) {
      if (error.status === 401 && next.isBound()) await keys.remove(grant)
      throw error
    }
    return next
  }

  async function resumePhone(site, record) {
    const next = await verifiedSession(site, await keys.resumeDevice(record))
    next.assistant = record.assistant
    next.accountState = 'active'
    return next
  }

  async function signIn(request, response, site, grant, previousId, previous, options = {}) {
    const next = await verifiedSession(site, grant)
    if (options.restore) next.assistant = options.restore.record.assistant
    else if (!options.device) markPhoneLogin(request, next)
    if (previous) await endSession(previousId, previous)
    const id = add(next)
    response.setHeader('Set-Cookie', cookie(site, sessionCookie, id, sessionLifetime))
    try {
      computer.complete(request, response, next, options)
    } catch (error) {
      response.removeHeader('Set-Cookie')
      await endSession(id, next)
      throw error
    }
    return { ok: true }
  }

  async function mobile(request, response, site, action, id, session) {
    const input = await body(request, 64 * 1024)
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HomeAssistantError('验证请求无效。', 400)
    // Browser approval never creates or replaces a browser session. Only the
    // original App can redeem its one-use code with the matching PKCE verifier.
    if (Object.hasOwn(input, 'flow')) {
      const { flow, ...payload } = input
      if (flow === 'remembered' && action === 'login/verify' && !Object.keys(payload).length) {
        if (session) throw new HomeAssistantError('此浏览器已经登录，请刷新页面。', 409)
        const restore = await computer.restore(request)
        return signIn(request, response, site, restore.grant, id, session, { restore })
      }
      if (Object.hasOwn(payload, 'rememberComputer')) throw new HomeAssistantError('验证请求无效。', 400)
      if (flow === 'browser' && action === 'login/options') {
        return { ...await keys.browserOptions(payload), flow }
      }
      if (flow === 'browser' && action === 'login/verify' && Object.keys(payload).length === 2) {
        return keys.authorizeBrowser(payload.challengeId, payload.credential)
      }
      if (flow === 'redeem' && action === 'login/verify') {
        if (session) throw new HomeAssistantError('App 已有登录，请重新打开管家。', 409)
        return signIn(request, response, site, await keys.redeemBrowser(payload), id, session)
      }
      throw new HomeAssistantError('验证请求无效。', 400)
    }
    if (['code', 'verifier', 'state', 'challenge'].some(key => Object.hasOwn(input, key))) {
      throw new HomeAssistantError('验证请求无效。', 400)
    }
    switch (action) {
      case 'register/options': return { options: await keys.registrationOptions(input.token), challengeId: input.token }
      case 'register/verify': return keys.register(input.challengeId, input.credential)
      case 'login/options': return keys.authenticationOptions()
      case 'login/verify': {
        if (Object.hasOwn(input, 'rememberComputer') && typeof input.rememberComputer !== 'boolean') {
          throw new HomeAssistantError('信任选项无效。', 400)
        }
        const device = input.rememberComputer ? computer.requestTrust(request) : null
        const grant = await keys.authenticate(input.challengeId, input.credential, Boolean(device))
        return signIn(request, response, site, grant, id, session, { device })
      }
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

  return { route, enroll, keys, computer, resumePhone }
}
