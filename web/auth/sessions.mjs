import { haForm, HomeAssistantError } from '../network/ha-client.mjs'
import { nonce, sessionLifetime } from './cookies.mjs'

const idleLimit = 30 * 60_000

export function revoke({ refreshToken }) {
  return haForm('/auth/revoke', { token: refreshToken })
}

export function isCurrent(session, now = Date.now()) {
  return !session.ended && session.mustEndAt > now &&
    (!session.phone || session.phone.active()) &&
    (!session.owner || !session.memberAllowed || session.memberAllowed(session.owner)) &&
    (!session.trusted || session.isBound()) &&
    (!session.site.remote || (session.idleUntil > now && session.isBound()))
}

export function requireSession(session) {
  if (!session || !isCurrent(session)) throw new HomeAssistantError('登录已结束，请重新连接。', 401)
}

export function createSessions({ onEnd }) {
  const sessions = new Map()
  const ending = new Map()
  const counters = { expired: 0, idle: 0, revoked: 0 }
  let latest
  let memberAllowed

  function add(session) {
    const id = nonce()
    session.sessionStamp = nonce()
    const now = Date.now()
    session.mustEndAt = Math.min(now + sessionLifetime * 1000, session.trusted?.expiresAt ?? Infinity)
    if (memberAllowed) session.memberAllowed = memberAllowed
    if (session.site.remote) {
      session.idleUntil = now + idleLimit
    }
    requireSession(session)
    if (!session.site.remote && !session.appSession) latest = { id, session }
    sessions.set(id, session)
    return id
  }

  function endSession(id, session) {
    if (sessions.get(id) !== session) return ending.get(session) ?? Promise.resolve()
    sessions.delete(id)
    const job = finish(id, session).finally(() => ending.delete(session))
    ending.set(session, job)
    return job
  }

  async function finish(id, session) {
    session.ended = true
    delete session.voiceGrant
    if (latest?.id === id) latest = undefined
    session.omni?.stop('登录已结束。', 4001)
    session.remoteChat?.abort()
    session.trustedChat?.abort()
    session.cameraPlayback?.abort()
    session.pendingActions?.clear()
    await Promise.all([onEnd(id, session), session.robotVideo?.catch(() => {})])
    if (!session.site.remote && !session.trusted) await revoke(session)
  }

  function sessionFor(id, site, active = false) {
    const session = sessions.get(id)
    if (!session || (site && session.site !== site)) return
    if (!isCurrent(session)) {
      counters[session.mustEndAt <= Date.now() ? 'expired' : session.idleUntil <= Date.now() ? 'idle' : 'revoked']++
      endSession(id, session).catch(() => {})
      return
    }
    if (site && !site.remote && !session.appSession) latest = { id, session }
    if (site?.remote && active) session.idleUntil = Date.now() + idleLimit
    return session
  }

  async function disconnectMatching(matches) {
    // Include a simultaneous logout: the HA grant must still work while
    // the robot's live view stop request is in flight.
    const stopping = [...ending].filter(([s]) => matches(s)).map(([, job]) => job)
    const live = [...sessions].filter(([, s]) => matches(s)).map(([id, s]) => endSession(id, s))
    await Promise.all([...stopping, ...live])
  }

  return {
    sessions, add, sessionFor, endSession,
    rotate(id, session) {
      requireSession(session)
      if (sessions.get(id) !== session) throw new HomeAssistantError('登录已发生变化，请刷新页面。', 409)
      const next = nonce()
      sessions.delete(id)
      sessions.set(next, session)
      if (latest?.id === id) latest = { id: next, session }
      return next
    },
    disconnect: ({ owner, credentialId }) => disconnectMatching(s =>
      s.site.remote && s.owner === owner && s.credentialId === credentialId),
    disconnectTrusted: ({ owner, credentialId }) => disconnectMatching(s =>
      s.trusted && s.owner === owner && s.credentialId === credentialId),
    disconnectOwner: owner => disconnectMatching(s => s.owner === owner),
    setMemberGuard(check) { memberAllowed = check },
    stats: () => ({ ...counters }),
    drain() { return Promise.allSettled([...ending.values()]) },
    latestLocal() { return latest && sessionFor(latest.id, latest.session.site) },
  }
}

async function tokenFor(session, minimumLifetime) {
  requireSession(session)
  if (session.accessExpiresAt > Date.now() + minimumLifetime) return session.accessToken
  session.refreshing ??= (async () => {
    const tokens = await haForm('/auth/token', {
      grant_type: 'refresh_token', client_id: session.clientId, refresh_token: session.refreshToken,
    })
    requireSession(session)
    if (!tokens.access_token || !(tokens.expires_in > 0)) throw new HomeAssistantError('需要重新授权。', 401)
    session.accessToken = tokens.access_token
    session.accessExpiresAt = Date.now() + tokens.expires_in * 1000
    return session.accessToken
  })().finally(() => { session.refreshing = undefined })
  return session.refreshing
}

export async function accessToken(session, minimumLifetime = 30_000) {
  requireSession(session)
  if (!session.trusted) return tokenFor(session, minimumLifetime)
  // No delegated capability can use a fresh token before confirming the HA
  // account still matches the member authenticated by the passkey.
  return session.trusted.authorize(() => tokenFor(session, minimumLifetime))
}

export async function withHomeAssistant(session, operation) {
  if (session.trusted) {
    const token = await accessToken(session)
    requireSession(session)
    try {
      const result = await operation(token)
      requireSession(session)
      return result
    } catch (error) {
      requireSession(session)
      if (error instanceof HomeAssistantError && error.status === 401) {
        // Never replay a possibly accepted device command. Invalidate this
        // access token, leaving the passkey login independent of HA.
        session.accessExpiresAt = 0
        throw session.trusted.unavailable()
      }
      throw error
    }
  }
  try {
    return await operation(await accessToken(session))
  } catch (error) {
    if (!(error instanceof HomeAssistantError) || error.status !== 401) throw error
    session.accessExpiresAt = 0
    return operation(await accessToken(session))
  }
}
