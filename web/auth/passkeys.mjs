import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from '@simplewebauthn/server'
import { decodeAttestationObject, decodeClientDataJSON } from '@simplewebauthn/server/helpers'
import { createVault } from './vault.mjs'
import { trustDigest } from './device-trust.mjs'

const pairingLifetime = 5 * 60_000
const loginLifetime = 2 * 60_000
const browserCodeLifetime = 60_000
const nonce = () => randomBytes(32).toString('base64url')
const valid = value => typeof value === 'string' && value.length > 0
const supportedAlgorithmIDs = [-7, -257, -8]

export class PasskeyError extends Error {
  constructor(status = 403, message = '通行密钥验证失败或请求已过期。') {
    super(message)
    this.status = status
  }
}

function verify(condition) {
  if (!condition) throw new PasskeyError()
}

function grantValid(grant) {
  return valid(grant?.owner) && valid(grant.refreshToken) && valid(grant.clientId)
}

function loginGrant({ owner, credentialId, refreshToken, clientId }) {
  return { owner, credentialId, refreshToken, clientId }
}

// Require the canonical unpadded base64url encoding of exactly 32 bytes.
// Buffer.from alone also accepts padding, whitespace and non-URL alphabets.
function validBrowserFields(input, names) {
  return input && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).length === names.length && names.every(name => {
      const value = input[name]
      return Object.hasOwn(input, name) && typeof value === 'string' && value.length === 43 &&
        Buffer.from(value, 'base64url').toString('base64url') === value
    })
}

function validateSnapshot(data, origin) {
  if (data?.version !== 1 || data.origin !== origin ||
    !Array.isArray(data.revocations) || !data.revocations.every(grantValid) ||
    !Array.isArray(data.credentials) || !data.credentials.every(key =>
      grantValid(key) && valid(key.credentialId) && valid(key.userHandle) && valid(key.publicKey) &&
      Number.isSafeInteger(key.createdAt) && Number.isSafeInteger(key.counter) && key.counter >= 0 &&
      ['singleDevice', 'multiDevice'].includes(key.deviceType)) ||
    new Set(data.credentials.map(key => key.credentialId)).size !== data.credentials.length ||
    new Set([...data.credentials, ...data.revocations].map(key => key.refreshToken)).size !==
      data.credentials.length + data.revocations.length) {
    throw new Error('远程委托文件与当前域名不匹配或数据损坏。')
  }
}

// The public WebAuthn responses must never be used to select an HA account.
// Every binding starts with a separate grant from an authenticated LAN session.
export async function createPasskeys({
  origin, android, browserLogin = false, revoke, disconnect, vault = createVault(), now = Date.now,
}) {
  const url = new URL(origin)
  const rpID = url.hostname
  if (url.protocol !== 'https:' || url.origin !== origin || isIP(rpID) || rpID.startsWith('[') ||
      typeof revoke !== 'function' || typeof disconnect !== 'function') {
    throw new Error('需要 HTTPS 域名、委托撤销与会话清理回调。')
  }
  // Only the remote listener supplies an Android association. The HTTPS RP,
  // vault binding and HTTP Origin checks stay tied to the original web site.
  const expectedOrigin = android ? [origin, android.origin] : origin
  const expected = { expectedOrigin, expectedRPID: rpID, requireUserVerification: true }
  const allowBrowserLogin = browserLogin === true && valid(android?.origin)
  const pairs = new Map()
  const logins = new Map()
  const browserCodes = new Map()
  const retiring = new Map()
  const unwritten = new Set()
  const disabling = new Set()
  let data = await vault.load() ?? { version: 1, origin, credentials: [], revocations: [] }
  validateSnapshot(data, origin)
  let closed = false
  let broken = false
  let tail = Promise.resolve()
  let waiting = 0

  function available() {
    if (closed || broken) throw new PasskeyError(503, '远程认证暂不可用。')
  }

  // Serialize all changes including WebAuthn counters and deletion. Bound the
  // public queue independently so a flood cannot keep a local logout out.
  function serial(operation, external = false) {
    if (external && waiting >= 8) return Promise.reject(new PasskeyError(429, '请稍后再试。'))
    if (external) waiting++
    const result = tail.then(operation).finally(() => { if (external) waiting-- })
    tail = result.catch(() => {})
    return result
  }

  async function save(next) {
    try {
      await vault.save(next)
      data = next
    } catch {
      broken = true
      throw new PasskeyError(503, '无法写入远程委托，请检查存储后重启。')
    }
  }

  function active(owner, credentialId) {
    return !closed && !broken && !disabling.has(credentialId) &&
      data.credentials.some(key => key.owner === owner && key.credentialId === credentialId)
  }

  function unique(credentialId) {
    return !data.credentials.some(item => item.credentialId === credentialId) &&
      !data.revocations.some(item => item.credentialId === credentialId)
  }

  // Unconfirmed grants already live in the encrypted revocation queue. The
  // ephemeral pairing, local session ID and challenges never go to disk. After
  // a crash all unfinished grants are automatically eligible for revocation.
  function retire(grant) {
    if (!retiring.has(grant)) {
      const job = (async () => {
        if (grant.credentialId) await disconnect({ owner: grant.owner, credentialId: grant.credentialId })
        await revoke({ ...grant })
        unwritten.delete(grant)
        await serial(async () => {
          if (data.revocations.includes(grant)) {
            const next = { ...data, revocations: data.revocations.filter(item => item !== grant) }
            if (broken) data = next
            else await save(next)
          }
        })
      })().catch(() => {
        // Keep the grant disabled and retry on the next sweep or restart.
        console.warn('远程委托清理未完成，将自动重试。')
      }).finally(() => retiring.delete(grant))
      retiring.set(grant, job)
    }
    return retiring.get(grant)
  }

  function expire() {
    for (const [id, login] of logins) if (login.expiresAt <= now()) logins.delete(id)
    for (const [code, ticket] of browserCodes) if (ticket.expiresAt <= now()) browserCodes.delete(code)
    for (const [id, pair] of pairs) if (pair.expiresAt <= now()) pairs.delete(id)
  }

  async function sweep() {
    const grants = await serial(() => {
      expire()
      const pending = new Set(Array.from(pairs.values(), pair => pair.grant))
      return [...unwritten, ...data.revocations.filter(item => !pending.has(item))]
    })
    await Promise.all(grants.map(retire))
  }

  function hasGrant(refreshToken) {
    return [...data.credentials, ...data.revocations, ...unwritten].some(item => item.refreshToken === refreshToken)
  }

  // OAuth may succeed after the original local session ended, or HA may fail
  // to confirm the account. Such grants must never become eligible for pairing.
  async function discard({ owner, refreshToken, clientId }) {
    const grant = { owner, refreshToken, clientId }
    verify(grantValid(grant))
    const inserted = await serial(async () => {
      if (hasGrant(refreshToken)) return false
      try {
        if (broken) unwritten.add(grant)
        else await save({ ...data, revocations: [...data.revocations, grant] })
      } catch {
        unwritten.add(grant)
      }
      return true
    })
    if (inserted) await retire(grant)
  }

  async function begin({ owner, sessionId, refreshToken, clientId }) {
    const grant = { owner, refreshToken, clientId }
    verify(grantValid(grant))
    let previous
    const result = await serial(async () => {
      verify(!hasGrant(refreshToken))
      try {
        available()
        verify(valid(sessionId))
        await save({ ...data, revocations: [...data.revocations, grant] })
      } catch (error) {
        // If even the journal is unavailable, retry in memory until shutdown.
        unwritten.add(grant)
        void retire(grant)
        throw error
      }
      previous = [...pairs.values()].find(item => item.grant.owner === owner)
      if (previous) pairs.delete(previous.pairingId)
      const pairingId = nonce()
      const expiresAt = now() + pairingLifetime
      pairs.set(pairingId, { pairingId, expiresAt, grant, sessionId, code: null })
      return { pairingId, expiresAt }
    })
    if (previous) await retire(previous.grant)
    return result
  }

  function belongs(pair, owner, sessionId) {
    return pair?.grant.owner === owner && pair?.sessionId === sessionId && pair?.expiresAt > now()
  }

  function status({ owner, sessionId }) {
    available()
    verify(valid(owner) && valid(sessionId))
    const pair = [...pairs.values()].find(item => belongs(item, owner, sessionId))
    return {
      pending: pair ? { pairingId: pair.pairingId, expiresAt: pair.expiresAt, code: pair.code, label: pair.label } : null,
      credentials: data.credentials.filter(key => key.owner === owner)
        .map(({ credentialId, createdAt, label }) => ({ credentialId, createdAt, label })),
    }
  }

  function registrationOptions(pairingId) {
    return serial(async () => {
      available()
      const pair = pairs.get(pairingId)
      verify(pair && pair.expiresAt > now() && !pair.challenge && !pair.code)
      const label = `家庭管家 · ${nonce().slice(0, 6)}`
      const options = await generateRegistrationOptions({
        rpID, rpName: '家庭管家', userName: label, userDisplayName: label,
        supportedAlgorithmIDs, timeout: pair.expiresAt - now(), attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
        excludeCredentials: data.credentials.filter(key => key.owner === pair.grant.owner)
          .map(key => ({ id: key.credentialId })),
      })
      pair.challenge = options.challenge
      pair.userHandle = options.user.id
      pair.label = label
      return options
    }, true)
  }

  function register(pairingId, response) {
    return serial(async () => {
      available()
      const pair = pairs.get(pairingId)
      verify(pair?.challenge && !pair.code)
      try {
        verify(pair.expiresAt > now())
        verify(!decodeClientDataJSON(response.response.clientDataJSON).crossOrigin)
        const attestation = decodeAttestationObject(Buffer.from(response.response.attestationObject, 'base64url'))
        verify(attestation.get('fmt') === 'none')
        const result = await verifyRegistrationResponse({
          ...expected, response, expectedChallenge: pair.challenge, supportedAlgorithmIDs, requireUserPresence: true,
        })
        verify(result.verified && pair.expiresAt > now())
        const { credential, credentialDeviceType } = result.registrationInfo
        verify(credential.id === response.id && valid(credential.id) && credential.id.length <= 1364)
        verify(unique(credential.id))
        pair.key = {
          credentialId: credential.id, userHandle: pair.userHandle, label: pair.label, counter: credential.counter,
          publicKey: Buffer.from(credential.publicKey).toString('base64url'), deviceType: credentialDeviceType,
        }
        pair.code = String(randomInt(1_000_000)).padStart(6, '0')
        return { code: pair.code }
      } catch {
        pairs.delete(pairingId)
        void retire(pair.grant)
        throw new PasskeyError()
      }
    }, true)
  }

  function confirm({ owner, sessionId, pairingId, code }) {
    return serial(async () => {
      available()
      const pair = pairs.get(pairingId)
      verify(belongs(pair, owner, sessionId) && pair.code)
      pairs.delete(pairingId)
      try {
        const { credentialId } = pair.key
        verify(code === pair.code && unique(credentialId))
        await save({
          ...data, revocations: data.revocations.filter(item => item !== pair.grant),
          credentials: [...data.credentials, { ...pair.grant, ...pair.key, createdAt: now() }],
        })
        return { credentialId }
      } catch (error) {
        void retire(pair.grant)
        throw error
      }
    })
  }

  async function cancel({ owner, sessionId, pairingId }) {
    const pair = await serial(() => {
      const match = [...pairs.values()].find(item => item.grant.owner === owner && item.sessionId === sessionId &&
        (pairingId === undefined || pairingId === item.pairingId))
      if (match) pairs.delete(match.pairingId)
      return match
    })
    if (pair) await retire(pair.grant)
  }

  function loginOptions(browser, input) {
    return serial(async () => {
      available()
      expire()
      if (browser) {
        verify(allowBrowserLogin && validBrowserFields(input, ['state', 'challenge']))
        // A second gesture after cancelling the browser prompt replaces the
        // old challenge. Never leave two redeemable codes for the same state.
        for (const ticket of browserCodes.values()) verify(ticket.state !== input.state)
        for (const [id, login] of logins) {
          if (login.handoff?.state === input.state) {
            verify(login.handoff.pkce === input.challenge)
            logins.delete(id)
          }
        }
      }
      if (logins.size + browserCodes.size >= 128) throw new PasskeyError(429, '请稍后再试。')
      // The server's WebAuthn challenge is independent of the app's PKCE challenge.
      const handoff = browser ? { state: input.state, pkce: input.challenge } : null
      const options = await generateAuthenticationOptions({ rpID, userVerification: 'required', timeout: loginLifetime })
      const challengeId = nonce()
      logins.set(challengeId, { challenge: options.challenge, expiresAt: now() + loginLifetime, handoff })
      return { challengeId, options }
    }, true)
  }

  function verifyLogin(challengeId, response, browser, webOnly = false) {
    return serial(async () => {
      available()
      const login = logins.get(challengeId)
      logins.delete(challengeId)
      verify(login && login.expiresAt > now() && Boolean(login.handoff) === browser)
      const key = data.credentials.find(item => item.credentialId === response?.id)
      verify(key && key.userHandle === response.response?.userHandle)
      let counter
      try {
        verify(!decodeClientDataJSON(response.response.clientDataJSON).crossOrigin)
        const result = await verifyAuthenticationResponse({
          ...expected, expectedOrigin: browser || webOnly ? origin : expectedOrigin, response, expectedChallenge: login.challenge,
          credential: { id: key.credentialId, publicKey: Buffer.from(key.publicKey, 'base64url'), counter: key.counter },
        })
        verify(result.verified && result.authenticationInfo.credentialDeviceType === key.deviceType)
        counter = result.authenticationInfo.newCounter
      } catch {
        throw new PasskeyError()
      }
      if (counter !== key.counter) {
        await save({ ...data, credentials: data.credentials.map(item => item === key ? { ...key, counter } : item) })
      }
      verify(login.expiresAt > now() && active(key.owner, key.credentialId))
      if (!browser) return loginGrant(key)

      // No browser session or copy of a refresh token. Resolve the current
      // grant only when the initiating app proves possession of its verifier.
      const code = nonce()
      browserCodes.set(code, {
        ...login.handoff, owner: key.owner, credentialId: key.credentialId, expiresAt: now() + browserCodeLifetime,
      })
      return { code, state: login.handoff.state }
    }, true)
  }

  function redeemBrowser(input) {
    return serial(() => {
      available()
      const ticket = browserCodes.get(input?.code)
      browserCodes.delete(input?.code)
      verify(allowBrowserLogin && ticket && ticket.expiresAt > now() &&
        validBrowserFields(input, ['state', 'code', 'verifier']) && ticket.state === input.state)
      const digest = createHash('sha256').update(input.verifier, 'ascii').digest()
      verify(timingSafeEqual(digest, Buffer.from(ticket.pkce, 'base64url')))
      verify(active(ticket.owner, ticket.credentialId))
      return loginGrant(data.credentials.find(key => key.credentialId === ticket.credentialId))
    }, true)
  }

  // Only a verified server-side device record supplies this reference.
  // Resolve the live grant on each restore, never copy it to a device table.
  function resumeDevice({ owner, binding }) {
    return serial(() => {
      available()
      const key = data.credentials.find(item => item.owner === owner && trustDigest(item.credentialId) === binding)
      verify(key && active(owner, key.credentialId))
      return loginGrant(key)
    }, true)
  }

  async function remove({ owner, credentialId }) {
    const grant = { owner, credentialId }
    await serial(async () => {
      available()
      const key = data.credentials.find(item => item.credentialId === credentialId && item.owner === owner)
      verify(key)
      grant.refreshToken = key.refreshToken
      grant.clientId = key.clientId
      disabling.add(credentialId)
      for (const [code, ticket] of browserCodes) if (ticket.credentialId === credentialId) browserCodes.delete(code)
      try {
        await save({
          ...data, credentials: data.credentials.filter(item => item !== key),
          revocations: [...data.revocations, grant],
        })
      } catch (error) {
        unwritten.add(grant)
        void retire(grant)
        throw error
      } finally {
        disabling.delete(credentialId)
      }
    })
    await retire(grant)
  }

  // Administrative maintenance must not expose the grant, authenticator
  // public key, user handle or signature counter to the browser.
  function bindings() {
    available()
    return data.credentials.map(({ owner, credentialId, createdAt, label }) =>
      ({ owner, credentialId, createdAt, label }))
  }

  async function removeOwner(owner) {
    const pending = [...pairs.values()].filter(p => p.grant.owner === owner)
    await Promise.all([
      ...pending.map(pair => cancel({ owner, sessionId: pair.sessionId })),
      ...bindings().filter(item => item.owner === owner).map(remove),
    ])
  }

  async function replaceGrant({ owner, credentialId }, { clientId, refreshToken }) {
    const old = await serial(async () => {
      available()
      const key = data.credentials.find(k => k.owner === owner && k.credentialId === credentialId)
      verify(key && valid(clientId) && valid(refreshToken) && !hasGrant(refreshToken))
      const previous = { owner, clientId: key.clientId, refreshToken: key.refreshToken }
      await save({
        ...data, revocations: [...data.revocations, previous],
        credentials: data.credentials.map(k => k === key ? { ...key, clientId, refreshToken } : k),
      })
      return previous
    })
    await retire(old)
  }

  const timer = setInterval(sweep, 30_000).unref()
  await sweep()
  async function close() {
    closed = true
    clearInterval(timer)
    await serial(() => { logins.clear(); browserCodes.clear(); pairs.clear() })
    await sweep()
  }
  return {
    begin, status, registrationOptions, register, confirm, cancel, discard,
    authenticationOptions: () => loginOptions(false),
    authenticate: (challengeId, response, webOnly) => verifyLogin(challengeId, response, false, webOnly),
    resumeDevice,
    browserOptions: input => loginOptions(true, input),
    authorizeBrowser: (challengeId, response) => verifyLogin(challengeId, response, true),
    redeemBrowser,
    active, remove, removeOwner, bindings, replaceGrant, sweep, close,
  }
}
