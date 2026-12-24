import { existsSync } from 'node:fs'
import { isIP } from 'node:net'
import { dirname, join } from 'node:path'
import { memberKey } from '../habit-events.mjs'
import { readCurrentMember } from '../home-assistant.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { body, send } from '../network/http.mjs'
import { cookie, sessionCookie, sessionLifetime } from './cookies.mjs'
import { bindingRef, openMembers } from './members.mjs'
import { verifyMember } from './remote.mjs'
import { requireSession, revoke } from './sessions.mjs'
import { trustedSession } from './trusted-session.mjs'
import { createVault } from './vault.mjs'

export function householdSite(local) {
  return [...local.sites.values()].find(site => {
    const url = new URL(site.origin)
    return site.secure && !site.remote && url.protocol === 'https:' && url.hostname.includes('.') &&
      !isIP(url.hostname) && !url.hostname.startsWith('[') && !url.hostname.endsWith('.')
  })
}

function check(condition, message = '请核对当前登录和绑定状态。') {
  if (!condition) throw new HomeAssistantError(message, 403)
}

export async function createTrustedAccess({
  local, logins, oauth, dbPath, env = process.env, remoteKeys = () => null,
  vault, readMember = readCurrentMember, revokeGrant = revoke, now = Date.now,
}) {
  const home = householdSite(local)
  const days = Number(env.HOUSEHOLD_TRUSTED_DEVICE_DAYS ?? 0)
  const validDays = Number.isInteger(days) && days > 0 && days <= 365
  const file = join(dirname(dbPath), 'trusted-access.dpapi')
  const supported = vault || (process.platform === 'win32' && dbPath !== ':memory:')
  const requested = Boolean(validDays && home && supported)
  const members = openMembers(dbPath, requested)
  let keys
  let broken = false
  let closed = false
  let timer
  const counters = {
    noCookie: 0, unknownOrRestart: 0, otherOrigin: 0, valid: 0, resumed: 0, enrolled: 0,
    haRejected: 0, haUnavailable: 0, ownerChanged: 0, unlinked: 0, bindingExpired: 0, denied: 0,
  }
  const count = key => { counters[key]++ }
  const accepts = site => requested && !closed && !broken && Boolean(keys) && site === home && !site.remote
  const allowed = owner => !members || members.allowed(owner)
  if (members) logins.setMemberGuard(allowed)

  function describe(site, id, session) {
    const current = id && logins.sessions.get(id)
    count(session ? 'valid' : !id ? 'noCookie' : current && current.site !== site ? 'otherOrigin' : 'unknownOrRestart')
    if (!accepts(site)) return {}
    return { trusted: {
      days, restored: Boolean(session?.trusted),
      ...(session?.trusted && { expiresAt: session.trusted.expiresAt, deviceAuth: session.trusted.state() }),
    } }
  }

  function stats() {
    return {
      mode: broken ? 'unavailable' : accepts(home) ? 'enabled' : !days ? 'disabled' :
        !validDays ? 'invalidDays' : !home ? 'domainRequired' : 'platformUnsupported',
      ...logins.stats(), ...counters,
    }
  }

  async function identify(session) {
    if (!members || (!requested && !members.disabled().length)) return
    const identity = await readMember(session.accessToken)
    session.owner = memberKey(identity.id)
    session.memberId = members.link(session.owner)
  }

  function disableGrant(entry, status) {
    members.update(entry.ref, status)
    for (const session of logins.sessions.values()) {
      if (session.trusted && session.credentialId === entry.credentialId && session.owner === entry.owner) {
        session.permissionVersion = (session.permissionVersion ?? 0) + 1
        session.invalidateDevices?.()
        session.cancelDirect?.()
        session.accessExpiresAt = 0
        delete session.voiceGrant
        session.omni?.stop('设备授权已变化，请重新通话。')
        session.cameraPlayback?.abort()
      }
    }
  }

  const removing = new Map()
  function remove(entry) {
    if (!removing.has(entry.ref)) {
      if (members.get(entry.owner, entry.ref)) disableGrant(entry, 'revoked')
      const job = logins.disconnectTrusted(entry).then(() => keys.remove(entry))
        .finally(() => removing.delete(entry.ref))
      removing.set(entry.ref, job)
    }
    return removing.get(entry.ref)
  }

  // Vault and SQLite have independent commit boundaries. Require both records,
  // never restore an orphan left by a crash or a partial backup.
  async function sweep() {
    if (!keys || closed || broken) return
    for (const entry of keys.bindings()) {
      const ref = bindingRef(entry.credentialId)
      const item = members.get(entry.owner, ref)
      if (item && item.expires_at > now() && allowed(entry.owner)) continue
      if (item?.expires_at <= now()) count('bindingExpired')
      if (keys.active(entry.owner, entry.credentialId)) await remove({ ...entry, ref })
    }
  }

  function storageFailure() {
    broken = true
    console.warn('可信设备绑定暂不可用，请检查本机的加密库、家庭域名与成员数据库。')
    for (const [id, session] of logins.sessions) {
      if (session.trusted) void logins.endSession(id, session).catch(() => {})
    }
  }

  if (home && supported && members && (requested || vault || existsSync(file))) {
    try {
      const { createPasskeys } = await import('./passkeys.mjs')
      keys = await createPasskeys({
        origin: home.origin, vault: vault || createVault(file, { household: true }),
        now, revoke: revokeGrant, disconnect: logins.disconnectTrusted,
      })
      await sweep()
      timer = setInterval(() => sweep().catch(storageFailure), 30_000).unref()
    } catch {
      storageFailure()
    }
  }

  async function enroll(id, session, grant, token, repair) {
    const identity = await readMember(token)
    requireSession(session)
    const { owner, credentialId } = session
    check(accepts(session.site) && memberKey(identity.id) === owner && grant.clientId === home.origin + '/')
    if (repair) {
      check(session.trusted && credentialId === repair)
      const ref = bindingRef(credentialId)
      const record = members.get(owner, ref)
      check(record?.status === 'reconnect')
      await keys.replaceGrant({ owner, credentialId }, grant)
      // No live session may keep using the old delegated refresh token.
      await logins.disconnectTrusted({ owner, credentialId })
      if (record.status === 'reconnect') members.update(ref, 'active')
      return
    }
    members.link(owner)
    await keys.begin({ owner, sessionId: id, ...grant })
    if (!logins.sessionFor(id, session.site)) await keys.cancel({ owner, sessionId: id })
    requireSession(session)
  }

  if (members) oauth.setHousehold({ accepts, identify, enroll, discard: grant => keys.discard(grant) })

  async function login(response, input) {
    const grant = await keys.authenticate(input.challengeId, input.credential)
    const { owner, credentialId } = grant
    const ref = bindingRef(credentialId)
    const record = members.get(owner, ref)
    const entry = { owner, credentialId, ref }
    const isBound = () => accepts(home) && keys.active(owner, credentialId) && allowed(owner) &&
      record && record.status !== 'revoked' && record.expires_at > now()
    check(isBound() && grant.clientId === home.origin + '/', '绑定已失效，请重新连接 Home Assistant。')
    const session = { ...grant, site: home, memberId: record.member_id, isBound }
    session.trusted = trustedSession({
      session, record, readMember, now, count,
      suspend: () => disableGrant(entry, 'reconnect'),
      mismatch: () => remove(entry),
    })
    const id = logins.add(session)
    response.setHeader('Set-Cookie', cookie(home, sessionCookie, id,
      Math.min(sessionLifetime, Math.ceil((session.mustEndAt - Date.now()) / 1000))))
    count('resumed')
    return { ok: true }
  }

  async function register(session, localSession, input) {
    const { owner } = localSession
    const pairingId = keys.status(localSession).pending?.pairingId
    check(pairingId && pairingId === input.challengeId)
    const { code } = await keys.register(pairingId, input.credential)
    requireSession(session)
    const { credentialId } = await keys.confirm({ ...localSession, pairingId, code })
    try {
      requireSession(session)
      members.register(owner, credentialId, now(), days)
      count('enrolled')
      return { ok: true }
    } catch (error) {
      await keys.remove({ owner, credentialId })
      throw error
    }
  }

  function list(session, localSession, admin) {
    const { owner } = session
    const bindings = []
    for (const item of keys.bindings()) {
      if (owner !== item.owner && !admin) continue
      const ref = bindingRef(item.credentialId)
      const record = members.get(item.owner, ref)
      if (!record || record.expires_at <= now()) continue
      bindings.push({
        ref, memberId: record.member_id, label: item.label, expiresAt: record.expires_at,
        current: session.credentialId === item.credentialId, reconnect: record.status === 'reconnect',
      })
    }
    const pending = keys.status(localSession).pending
    return {
      memberId: members.link(owner), bindings,
      pending: pending && { id: pending.pairingId, expiresAt: pending.expiresAt },
      ...(admin && { members: members.entries() }),
    }
  }

  async function action(response, id, session, path, input) {
    if (path === 'login/options' || path === 'login/verify') {
      check(!session, '请先退出本次登录。')
      return path === 'login/options' ? keys.authenticationOptions() : login(response, input)
    }
    requireSession(session)
    check(session.sessionStamp === input.sessionStamp && session.site === home)
    // An offline passkey can inspect/revoke itself. Only a fresh HA verification
    // can authorize a new delegation or changes to another member.
    let admin = false
    if (!session.trusted || ['admin', 'disable', 'enable', 'start'].includes(path)) {
      const identity = await verifyMember(session)
      admin = identity.isAdmin === true
    }
    requireSession(session)
    const { owner } = session
    const localSession = { owner, sessionId: id }
    const pairing = { id, owner, household: true }
    switch (path) {
      case 'list': return list(session, localSession, false)
      case 'admin':
        check(admin, '仅家庭管理员可管理所有成员。')
        return list(session, localSession, true)
      case 'repair':
        check(session.trusted?.state() === 'reconnect')
        pairing.repair = session.credentialId
        return { url: oauth.begin(response, home, { pairing }) }
      case 'start': return { url: oauth.begin(response, home, { pairing }) }
      case 'register/options': {
        const pending = keys.status(localSession).pending
        check(pending && pending.pairingId === input.token)
        return { options: await keys.registrationOptions(input.token), challengeId: input.token }
      }
      case 'register/verify': return register(session, localSession, input)
      case 'cancel':
        check(input.id && input.id === keys.status(localSession).pending?.pairingId)
        await keys.cancel({ ...localSession, pairingId: input.id })
        return { ok: true }
      case 'unlink': {
        const entry = keys.bindings().find(item => bindingRef(item.credentialId) === input.ref)
        check(entry)
        if (entry.owner !== owner) check((await verifyMember(session)).isAdmin)
        requireSession(session)
        await remove({ ...entry, ref: input.ref })
        count('unlinked')
        return { ok: true, signedOut: Boolean(session.ended) }
      }
      case 'disable':
      case 'enable': {
        check(admin && input.id && input.id !== members.memberId(owner), '不允许修改本人或未获准的成员。')
        const target = members.setEnabled(input.id, path === 'enable')
        if (path === 'disable') await Promise.all([
          logins.disconnectOwner(target), keys.removeOwner(target), reconcileRemote(),
        ])
        return { ok: true }
      }
      default: throw new HomeAssistantError('页面不存在。', 404)
    }
  }

  async function route(request, response, site, url, id, session) {
    if (!accepts(site) || request.method !== 'POST' || url.search || request.headers.origin !== site.origin ||
        (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) {
      return send(response, 404, { error: '页面不存在。' })
    }
    const input = await body(request, 64 * 1024)
    check(input && typeof input === 'object' && !Array.isArray(input))
    try {
      const result = await action(response, id, session, url.pathname.slice('/api/trusted/'.length), input)
      send(response, 200, result)
    } catch (error) {
      if (error.status === 403) count('denied')
      throw error
    }
  }

  // Remote access may be off at the moment of suspension. Its older credentials
  // must still be retired before that listener can come back, even if the
  // household administrator has since re-enabled this member.
  async function reconcileRemote() {
    const remote = remoteKeys()
    if (!members || !remote) return
    for (const owner of new Set([...members.pendingRemote(), ...members.disabled()])) {
      await remote.removeOwner(owner)
      members.remoteRemoved(owner)
    }
  }

  return {
    route, describe, stats, allowed,
    taskBindingActive(owner, ref) {
      const record = members?.get(owner, ref)
      return Boolean(accepts(home) && record?.status === 'active' && record.expires_at > now() &&
        keys.bindings().some(entry => entry.owner === owner && bindingRef(entry.credentialId) === ref))
    },
    async cancel(id, session) {
      if (keys && session.site === home && session.owner) await keys.cancel({ owner: session.owner, sessionId: id })
    },
    reconcileRemote,
    async close() {
      closed = true
      clearInterval(timer)
      await keys?.close()
      members?.close()
    },
  }
}
