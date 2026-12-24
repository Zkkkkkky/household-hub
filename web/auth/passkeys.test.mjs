import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { authenticator } from './test-helpers.mjs'
import { androidApp, androidFingerprint } from './android-app.mjs'
import { createPasskeys, PasskeyError } from './passkeys.mjs'
import { createVault } from './vault.mjs'

const origin = 'https://hub.example.com'
const home = { owner: 'member-one', sessionId: 'local-session' }
const second = { owner: 'member-two', sessionId: 'second-session' }
const grant = { ...home, clientId: 'https://lan.example.com:8766/', refreshToken: 'sample-1' }
const invalid = error => error instanceof PasskeyError && error.status === 403
const cert = 'fbff'.repeat(16)
const appOrigin = 'android:apk-key-hash:-__7__v_-__7__v_-__7__v_-__7__v_-__7__v_-_8'
const browserConfig = { android: androidApp(cert), browserLogin: true, origin: origin + ':8443' }
// RFC 7636 Appendix B, S256 over the ASCII representation of the verifier.
const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'
const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
const browserRequest = () => ({ state: randomBytes(32).toString('base64url'), challenge })

function store() {
  let snapshot = null
  return {
    load: async () => structuredClone(snapshot),
    save: async data => { snapshot = structuredClone(data) },
  }
}

async function setup(t, overrides = {}) {
  const vault = store()
  const events = []
  let time = Date.now()
  const config = {
    origin, vault, now: () => time,
    disconnect: async item => { events.push(['disconnect', item.credentialId]) },
    revoke: async item => { events.push(['revoke', item.refreshToken]) },
    ...overrides,
  }
  const service = await createPasskeys(config)
  t.after(() => service.close())
  const phone = authenticator(config.origin)
  async function pair() {
    const { pairingId } = await service.begin(grant)
    const options = await service.registrationOptions(pairingId)
    const { code } = await service.register(pairingId, phone.response(options))
    return { ...home, pairingId, code }
  }
  async function bind() {
    return service.confirm(await pair())
  }
  async function login(overrides) {
    const { challengeId, options } = await service.authenticationOptions()
    return service.authenticate(challengeId, phone.response(options, overrides))
  }
  async function authorize(input = browserRequest()) {
    const { challengeId, options } = await service.browserOptions(input)
    const ticket = await service.authorizeBrowser(challengeId, phone.response(options, { counter: 0 }))
    return { ...ticket, verifier }
  }
  return { service, config, events, phone, pair, bind, login, authorize, advance: ms => { time += ms } }
}

test('pairing has no HA or account data in public options and requires the original local session', async t => {
  const { service, config, phone, login } = await setup(t)
  const { pairingId, expiresAt } = await service.begin(grant)
  assert.equal(expiresAt - config.now(), 300_000)
  assert.equal(Buffer.from(pairingId, 'base64url').length, 32)
  const options = await service.registrationOptions(pairingId)
  assert.equal(options.authenticatorSelection.userVerification, 'required')
  assert.equal(options.authenticatorSelection.residentKey, 'required')
  assert.equal(options.rp.id, 'hub.example.com')
  assert.doesNotMatch(JSON.stringify(options), /member-one|local-session|sample-1|lan.example.com/)
  assert.doesNotMatch(JSON.stringify(await config.vault.load()), /local-session|pairingId|challenge/)
  await assert.rejects(service.registrationOptions(pairingId), invalid)
  const response = phone.response(options)
  const { code } = await service.register(pairingId, response)
  assert.match(code, /^\d{6}$/)
  const label = options.user.name
  assert.equal(label, options.user.displayName)
  assert.deepEqual(service.status(home).pending, { pairingId, expiresAt, code, label })
  assert.equal(service.status(second).pending, null)
  assert.equal(service.status({ ...home, sessionId: 'another' }).pending, null)
  await assert.rejects(login(), invalid)
  await assert.rejects(service.register(pairingId, response), invalid)
  await assert.rejects(service.confirm({ ...second, pairingId, code }), invalid)
  await assert.rejects(service.confirm({ ...home, pairingId, code, sessionId: 'another' }), invalid)
  const { credentialId } = await service.confirm({ ...home, pairingId, code })
  assert.equal(credentialId, phone.credentialId)
  await assert.rejects(service.confirm({ ...home, pairingId, code }), invalid)
  assert.deepEqual(service.status(home), { pending: null, credentials: [{ credentialId, createdAt: config.now(), label }] })
  assert.deepEqual(service.status(second).credentials, [])
  assert.deepEqual(await login(), { owner: home.owner, credentialId, refreshToken: grant.refreshToken, clientId: grant.clientId })
})

test('registration rejects unverified, mismatched, framed and out-of-origin data, revoking each HA grant', async t => {
  const { service, events, phone } = await setup(t)
  const variants = [
    { flags: 0x41 }, { flags: 0x44 }, { client: { origin: 'https://other.example.com' } },
    { rp: 'example.com' }, { client: { crossOrigin: true } }, { client: { challenge: 'stale' } },
  ]
  for (const [index, variant] of variants.entries()) {
    const { pairingId } = await service.begin({ ...grant, refreshToken: 'test-' + index })
    const options = await service.registrationOptions(pairingId)
    await assert.rejects(service.register(pairingId, phone.response(options, variant)), invalid)
    assert.equal(service.status(home).pending, null)
  }
  await service.sweep()
  assert.deepEqual(events, variants.map((_, i) => ['revoke', 'test-' + i]))
})

test('Android links and the exact base64url app origin share one validated SHA-256 signing fingerprint', () => {
  const canonical = Array(16).fill('FB:FF').join(':')
  assert.equal(androidFingerprint(), '')
  assert.equal(androidApp(''), null)
  for (const value of [cert, canonical, canonical.toLowerCase()]) {
    assert.equal(androidFingerprint(value), canonical)
    const app = androidApp(value)
    assert.equal(app.origin, appOrigin)
    assert.deepEqual(JSON.parse(app.assetLinks), [{
      relation: ['delegate_permission/common.get_login_creds'],
      target: { namespace: 'android_app', package_name: 'cn.household.hub', sha256_cert_fingerprints: [canonical] },
    }])
  }
  for (const value of [null, 42, [cert], ' ', cert + '\n', cert.slice(1), cert + '0', 'zz'.repeat(32),
    canonical.replace(':', ''), canonical + ':', cert + ',' + cert, appOrigin]) {
    assert.throws(() => androidApp(value), /SHA-256/)
  }
})

test('only the selected app can register and sign in, keeping the web RP, user verification and signature checks', async t => {
  const android = androidApp(cert)
  const { service, phone, login, config } = await setup(t, { android })
  const client = { origin: appOrigin }
  const other = { origin: androidApp('aa'.repeat(32)).origin }
  for (const [i, variant] of [
    { client: other }, { client: { ...client, crossOrigin: true } }, { client, rp: 'example.com' }, { client, flags: 0x41 },
  ].entries()) {
    const { pairingId } = await service.begin({ ...grant, refreshToken: 'invalid-app-' + i })
    const options = await service.registrationOptions(pairingId)
    await assert.rejects(service.register(pairingId, phone.response(options, variant)), invalid)
  }
  const { pairingId } = await service.begin(grant)
  const options = await service.registrationOptions(pairingId)
  assert.equal(options.rp.id, 'hub.example.com')
  const { code } = await service.register(pairingId, phone.response(options, { client }))
  await assert.rejects(login({ client }), invalid)
  await service.confirm({ ...home, pairingId, code })
  for (const variant of [
    { client: other }, { client: { origin: appOrigin + '=' } }, { client: { ...client, crossOrigin: true } },
    { client, flags: 1 }, { client, rp: 'example.com' }, { client, badSignature: true },
  ]) await assert.rejects(login(variant), invalid)
  assert.equal((await login({ client })).owner, home.owner)
  assert.equal((await login({ counter: 2 })).owner, home.owner)
  await service.close()
  const restored = await createPasskeys({ ...config, android: null })
  t.after(() => restored.close())
  const challenge = await restored.authenticationOptions()
  await assert.rejects(restored.authenticate(challenge.challengeId, phone.response(challenge.options, { client, counter: 3 })), invalid)
  const browser = await restored.authenticationOptions()
  assert.equal((await restored.authenticate(browser.challengeId, phone.response(browser.options, { counter: 3 }))).owner, home.owner)
})

test('a non-default port binds WebAuthn to the full origin but keeps the DNS-only RP ID', async t => {
  const { service, config, phone, bind, login } = await setup(t, { origin: origin + ':8443' })
  const { pairingId } = await service.begin({ ...grant, refreshToken: 'wrong-port' })
  const options = await service.registrationOptions(pairingId)
  assert.equal(options.rp.id, new URL(origin).hostname)
  await assert.rejects(service.register(pairingId, phone.response(options, { client: { origin } })), invalid)
  await bind()
  await assert.rejects(login({ client: { origin } }), invalid)
  assert.equal((await login()).owner, home.owner)
  await assert.rejects(createPasskeys({ ...config, origin }), /域名/)
})

test('browser login requires explicit opt-in, an Android association and canonical S256 parameters', async t => {
  for (const overrides of [{ android: browserConfig.android }, { browserLogin: true }, { ...browserConfig, browserLogin: '1' }]) {
    const { service } = await setup(t, overrides)
    await assert.rejects(service.browserOptions(browserRequest()), invalid)
    assert.ok((await service.authenticationOptions()).challengeId)
  }
  const { service } = await setup(t, browserConfig)
  for (const bad of [undefined, null, [], { ...browserRequest(), method: 'plain' }, { ...browserRequest(), verifier }]) {
    await assert.rejects(service.browserOptions(bad), invalid)
  }
  for (const bad of ['', 'A'.repeat(42), 'A'.repeat(42) + 'B', challenge + '=', challenge.replace('-', '+'), 123, [challenge]]) {
    await assert.rejects(service.browserOptions({ ...browserRequest(), state: bad }), invalid)
    await assert.rejects(service.browserOptions({ ...browserRequest(), challenge: bad }), invalid)
  }
})

test('only a fresh verified web assertion can issue a browser code, isolated from direct login', async t => {
  const { service, phone, bind, login, advance } = await setup(t, browserConfig)
  await bind()
  const direct = await service.authenticationOptions()
  await assert.rejects(service.authorizeBrowser(direct.challengeId, phone.response(direct.options)), invalid)
  const handoff = await service.browserOptions(browserRequest())
  await assert.rejects(service.authenticate(handoff.challengeId, phone.response(handoff.options)), invalid)
  await assert.rejects(service.authorizeBrowser(handoff.challengeId, phone.response(handoff.options)), invalid)
  for (const variant of [
    { client: { origin } }, { client: { origin: appOrigin } }, { client: { crossOrigin: true } },
    { client: { challenge } }, { flags: 1 }, { flags: 4 }, { badSignature: true },
  ]) {
    const { challengeId, options } = await service.browserOptions(browserRequest())
    assert.equal(options.rpId, 'hub.example.com')
    assert.equal(options.userVerification, 'required')
    assert.notEqual(options.challenge, challenge)
    await assert.rejects(service.authorizeBrowser(challengeId, phone.response(options, variant)), invalid)
  }
  const stale = await service.browserOptions(browserRequest())
  advance(120_000)
  await assert.rejects(service.authorizeBrowser(stale.challengeId, phone.response(stale.options)), invalid)
  assert.equal((await login({ client: { origin: appOrigin } })).owner, home.owner)
})

test('a browser code stays in memory, is bound to one state, and redeems once against the current grant', async t => {
  const { service, phone, bind, config, advance } = await setup(t, browserConfig)
  const { credentialId } = await bind()
  const request = browserRequest()
  const old = await service.browserOptions(request)
  await assert.rejects(service.browserOptions({ ...request, challenge: verifier }), invalid)
  const { challengeId, options } = await service.browserOptions(request)
  await assert.rejects(service.authorizeBrowser(old.challengeId, phone.response(old.options)), invalid)
  const assertion = phone.response(options)
  const result = await service.authorizeBrowser(challengeId, assertion)
  assert.deepEqual(result, { state: request.state, code: result.code })
  assert.equal(Buffer.from(result.code, 'base64url').length, 32)
  assert.equal(result.code.length, 43)
  await assert.rejects(service.authorizeBrowser(challengeId, assertion), invalid)
  await assert.rejects(service.browserOptions(request), invalid)
  const snapshot = JSON.stringify(await config.vault.load())
  for (const value of [result.code, request.state, challenge, verifier]) assert.ok(!snapshot.includes(value))
  const current = { clientId: grant.clientId, refreshToken: 'rotated' }
  await service.replaceGrant({ ...home, credentialId }, current)
  advance(59_999)
  const attempts = await Promise.allSettled([1, 2].map(() => service.redeemBrowser({ ...result, verifier })))
  assert.deepEqual(attempts.map(r => r.status), ['fulfilled', 'rejected'])
  assert.deepEqual(attempts[0].value, { owner: home.owner, credentialId, ...current })
  assert.ok(invalid(attempts[1].reason))
})

test('wrong state, wrong or plain verifier, malformed exchanges and expired browser codes fail closed', async t => {
  const { service, authorize, bind, advance } = await setup(t, browserConfig)
  await bind()
  for (const override of [
    { state: browserRequest().state }, { verifier: challenge }, { verifier: null },
    { verifier: verifier + '=' }, { method: 'plain' },
  ]) {
    const exchange = await authorize()
    await assert.rejects(service.redeemBrowser({ ...exchange, ...override }), invalid)
    await assert.rejects(service.redeemBrowser(exchange), invalid)
  }
  const plain = await authorize({ ...browserRequest(), challenge: verifier })
  await assert.rejects(service.redeemBrowser(plain), invalid)
  const expired = await authorize()
  advance(60_000)
  await assert.rejects(service.redeemBrowser(expired), invalid)
  await assert.rejects(service.redeemBrowser(null), invalid)
})

test('unlinking a key or restarting invalidates unredeemed codes even after the same key is re-enrolled', async t => {
  const { service, authorize, config, bind } = await setup(t, browserConfig)
  const { credentialId } = await bind()
  const revoked = await authorize()
  await service.remove({ ...home, credentialId })
  await bind()
  await assert.rejects(service.redeemBrowser(revoked), invalid)
  const pending = await authorize()
  await service.close()
  await assert.rejects(service.redeemBrowser(pending), { status: 503 })
  const restored = await createPasskeys(config)
  t.after(() => restored.close())
  await assert.rejects(restored.redeemBrowser(pending), invalid)
})

test('browser codes and login challenges share the public capacity limit and expire independently', async t => {
  const { service, authorize, bind, advance } = await setup(t, browserConfig)
  await bind()
  await authorize()
  for (let i = 0; i < 127; i++) await service.authenticationOptions()
  await assert.rejects(service.browserOptions(browserRequest()), { status: 429 })
  await assert.rejects(service.authenticationOptions(), { status: 429 })
  advance(60_000)
  assert.ok((await service.browserOptions(browserRequest())).challengeId)
})

test('signature, user presence, user handle, RP, origin, expiry and one-time challenges are enforced', async t => {
  const { service, phone, bind, login, advance } = await setup(t)
  await bind()
  for (const variant of [
    { flags: 1 }, { flags: 4 }, { flags: 13 }, { badSignature: true }, { rp: 'example.com' },
    { client: { crossOrigin: true } }, { client: { origin: 'https://bad.example.com' } },
    { client: { challenge: 'unknown' } },
  ]) await assert.rejects(login(variant), invalid)
  const wrong = await service.authenticationOptions()
  const malformed = phone.response(wrong.options)
  malformed.response.userHandle = 'unknown'
  await assert.rejects(service.authenticate(wrong.challengeId, malformed), invalid)
  await assert.rejects(service.authenticate(wrong.challengeId, phone.response(wrong.options)), invalid)
  const expired = await service.authenticationOptions()
  advance(120_000)
  await assert.rejects(service.authenticate(expired.challengeId, phone.response(expired.options)), invalid)
  const { challengeId, options } = await service.authenticationOptions()
  assert.equal(options.userVerification, 'required')
  assert.equal(options.allowCredentials, undefined)
  const attempts = await Promise.allSettled([1, 2].map(() => service.authenticate(challengeId, phone.response(options))))
  assert.deepEqual(attempts.map(item => item.status), ['fulfilled', 'rejected'])
  await assert.rejects(login(), invalid)
  assert.equal((await login({ counter: 2 })).owner, home.owner)
})

test('restart preserves signature counters, revokes unfinished grants and rejects a changed RP', async t => {
  const { service, phone, config, events, bind, login } = await setup(t)
  await bind()
  await login()
  await service.begin({ ...grant, ...second, refreshToken: 'unfinished' })
  await assert.rejects(createPasskeys({ ...config, origin: 'https://another.example.com' }), /域名/)
  const restored = await createPasskeys(config)
  t.after(() => restored.close())
  assert.deepEqual(events, [['revoke', 'unfinished']])
  assert.equal(restored.status(second).pending, null)
  const request = await restored.authenticationOptions()
  await assert.rejects(restored.authenticate(request.challengeId, phone.response(request.options)), invalid)
  const next = await restored.authenticationOptions()
  assert.equal((await restored.authenticate(next.challengeId, phone.response(next.options, { counter: 2 }))).owner, home.owner)
})

test('stale pairing cancellation, wrong code, session logout and expiry cannot leave grants enabled', async t => {
  const { service, pair, advance, events } = await setup(t)
  const original = await pair()
  const next = await service.begin({ ...grant, refreshToken: 'sample-2' })
  await service.cancel(original)
  assert.equal(service.status(home).pending.pairingId, next.pairingId)
  await service.cancel(home)
  assert.equal(service.status(home).pending, null)
  const invalidCode = await pair()
  await assert.rejects(service.confirm({ ...invalidCode, code: 'wrong' }), invalid)
  await assert.rejects(service.confirm(invalidCode), invalid)
  const later = await service.begin({ ...grant, refreshToken: 'sample-3' })
  advance(300_000)
  await assert.rejects(service.registrationOptions(later.pairingId), invalid)
  await service.sweep()
  assert.deepEqual(events.map(event => event[1]), ['sample-1', 'sample-2', 'sample-1', 'sample-3'])
})

test('cross-member revocation fails, owner revocation disables first, disconnects then retries failed HA cleanup', async t => {
  const events = []
  const { service, config, bind, login } = await setup(t, {
    disconnect: async ({ owner, credentialId }) => {
      assert.equal(service.active(owner, credentialId), false)
      events.push('stop')
    },
    revoke: async () => {
      events.push('revoke')
      if (events.length === 2) throw new Error('offline')
    },
  })
  const { credentialId } = await bind()
  await assert.rejects(service.remove({ ...second, credentialId }), invalid)
  assert.equal(service.active(home.owner, credentialId), true)
  await service.remove({ ...home, credentialId })
  assert.deepEqual(events, ['stop', 'revoke'])
  assert.equal((await config.vault.load()).revocations.length, 1)
  await assert.rejects(login(), invalid)
  await service.sweep()
  assert.deepEqual(events, ['stop', 'revoke', 'stop', 'revoke'])
  assert.equal((await config.vault.load()).revocations.length, 0)
})

test('bounded public queue and secret-safe failure if the vault cannot write', async t => {
  const { service, config, events } = await setup(t)
  const burst = await Promise.allSettled(Array.from({ length: 12 }, () => service.authenticationOptions()))
  assert.equal(burst.filter(result => result.reason?.status === 429).length, 4)
  config.vault.save = async () => { throw new Error('must not disclose sample-1') }
  await assert.rejects(service.begin(grant), error => error.status === 503 && !error.message.includes('sample-1'))
  await assert.rejects(service.authenticationOptions(), { status: 503 })
  assert.deepEqual(events, [['revoke', 'sample-1']])
})

test('a credential cannot be rebound to another member even with valid ceremony data', async t => {
  const { service, phone, bind, events } = await setup(t)
  const { credentialId } = await bind()
  const { pairingId } = await service.begin({ ...grant, ...second, refreshToken: 'another-grant' })
  const options = await service.registrationOptions(pairingId)
  await assert.rejects(service.register(pairingId, phone.response(options)), invalid)
  assert.equal(service.active(home.owner, credentialId), true)
  assert.equal(service.active(second.owner, credentialId), false)
  assert.deepEqual(events, [['revoke', 'another-grant']])
})

test('an orphaned OAuth grant is never offered for pairing and survives offline cleanup across restarts', async t => {
  const { service, bind, config } = await setup(t, { revoke: async () => { throw new Error('offline') } })
  const { credentialId } = await bind()
  const orphan = { ...grant, refreshToken: 'orphaned-grant' }
  await service.discard(orphan)
  await service.discard(grant)
  await service.discard(orphan)
  assert.equal(service.status(home).pending, null)
  assert.equal(service.active(home.owner, credentialId), true)
  assert.equal((await config.vault.load()).revocations.length, 1)
  const revoked = []
  const restored = await createPasskeys({ ...config, revoke: async item => revoked.push(item.refreshToken) })
  t.after(() => restored.close())
  assert.deepEqual(revoked, ['orphaned-grant'])
  assert.equal(restored.active(home.owner, credentialId), true)
  assert.equal((await config.vault.load()).revocations.length, 0)
})

test('unlink blocks access during a slow write and retries in memory if disk and HA both fail', async t => {
  let attempts = 0
  const { service, bind, config } = await setup(t, {
    revoke: async () => { if (++attempts === 1) throw new Error('offline') },
  })
  const { credentialId } = await bind()
  const writing = Promise.withResolvers()
  const disk = Promise.withResolvers()
  config.vault.save = async () => {
    writing.resolve()
    await disk.promise
    throw new Error('disk full')
  }
  const removing = service.remove({ ...home, credentialId })
  await writing.promise
  assert.equal(service.active(home.owner, credentialId), false)
  disk.resolve()
  await assert.rejects(removing, { status: 503 })
  assert.equal(service.active(home.owner, credentialId), false)
  await service.sweep()
  assert.equal(attempts, 2)
  await service.sweep()
  assert.equal(attempts, 2)
})

test('DPAPI protects and replaces the file, and corrupted data is never reset', { skip: process.platform !== 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'household-vault-'))
  const file = join(directory, 'store.bin')
  t.after(async () => {
    await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
    await rmdir(directory)
  })
  const vault = createVault(file)
  assert.equal(await vault.load(), null)
  await vault.save({ sample: '家庭' })
  assert.deepEqual(await vault.load(), { sample: '家庭' })
  await vault.save(grant)
  assert.deepEqual(await createVault(file).load(), grant)
  assert.deepEqual(await readdir(directory), ['store.bin'])
  const bytes = await readFile(file)
  assert.equal(bytes.includes(grant.refreshToken), false)
  bytes[bytes.length - 1] ^= 1
  await writeFile(file, bytes)
  await assert.rejects(vault.load(), /DPAPI/)
  assert.deepEqual(await readFile(file), bytes)
})
