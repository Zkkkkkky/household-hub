import { memberKey } from '../habit-events.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { requireSession } from './sessions.mjs'

// This object is per web session, never per household. A restored identity can
// read its own conversations before the first delegated HA operation finishes.
export function trustedSession({ session, record, readMember, suspend, mismatch, count, now = Date.now }) {
  let identity
  let verifying
  let failedAt
  const reconnect = () => new HomeAssistantError('设备授权已失效，请在可信设备中重新连接 Home Assistant。', 424)

  function unavailable() {
    failedAt = now()
    identity = null
    count('haUnavailable')
    return new HomeAssistantError('设备服务暂不可用，正在重试。管家登录仍有效。', 503)
  }

  async function verify(token) {
    const user = await readMember(token)
    requireSession(session)
    if (memberKey(user.id) !== session.owner) {
      count('ownerChanged')
      await mismatch()
      throw new HomeAssistantError('家庭成员已变更，请重新验证。', 401)
    }
    identity = { token, until: now() + 30_000 }
    failedAt = undefined
  }

  async function authorize(getToken) {
    requireSession(session)
    if (record.status === 'reconnect') throw reconnect()
    if (failedAt !== undefined && now() - failedAt < 3_000) {
      throw new HomeAssistantError('设备服务暂不可用，正在重试。', 503)
    }
    let token
    try {
      token = await getToken()
    } catch (error) {
      requireSession(session)
      if (error.status !== 401) throw unavailable()
      count('haRejected')
      suspend()
      throw reconnect()
    }
    requireSession(session)
    if (record.status === 'reconnect') throw reconnect()
    if (identity?.token !== token || identity.until <= now()) {
      if (verifying?.token !== token) {
        const check = verify(token).finally(() => {
          if (verifying?.check === check) verifying = undefined
        })
        verifying = { token, check }
      }
      try {
        await verifying.check
      } catch (error) {
        requireSession(session)
        if (error.status === 401) session.accessExpiresAt = 0
        if (error.status === 403) throw error
        throw unavailable()
      }
    }
    requireSession(session)
    if (record.status === 'reconnect' || identity?.token !== token || session.accessToken !== token) {
      throw new HomeAssistantError('设备授权已变化，请刷新。', 409)
    }
    return token
  }

  return {
    expiresAt: record.expires_at, authorize, unavailable,
    state: () => record.status === 'reconnect' ? 'reconnect' :
      failedAt !== undefined ? 'unavailable' : identity ? 'verified' : 'pending',
  }
}
