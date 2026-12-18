import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createTrustedAccess, householdSite } from './auth/bindings.mjs'
import { createOAuth } from './auth/oauth.mjs'
import { accessToken, createSessions, isCurrent, withHomeAssistant } from './auth/sessions.mjs'
import { authenticator } from './auth/test-helpers.mjs'
import { createVault } from './auth/vault.mjs'
import { memberKey } from './habit-events.mjs'
import { HomeAssistantError } from './network/ha-client.mjs'
import { localSites } from './network/sites.mjs'

const origin = 'https://home.example.test:8766'
const env = {
  HOUSEHOLD_TRUSTED_DEVICE_DAYS: '30',
  HOUSEHOLD_PAGE_HTTPS_ORIGIN: origin,
  HOUSEHOLD_HA_HTTPS_ORIGIN: 'https://ha.example.test',
}
const local = localSites(env)
const site = householdSite(local)
const denied = error => error.status === 403
const reply = () => ({
  headers: {},
  setHeader(name, value) { this.headers[name] = value },
  writeHead(status, fields) { this.status = status; Object.assign(this.headers, fields) },
  end(data) { this.data = data && JSON.parse(data) },
  get session() { return this.headers['Set-Cookie'].split(';')[0].split('=')[1] },
})

async function harness(t, realVault = false) {
  const directory = await mkdtemp(join(tmpdir(), 'household-trusted-'))
  const dbPath = join(directory, 'test.sqlite')
  const phone = authenticator(origin)
  const state = {
    directory, dbPath, phone, now: Date.now(), user: 'alice', revoked: [], remoteRemoved: [], refreshes: 0,
  }
  let snapshot = null
  const vault = realVault ? undefined : {
    load: async () => structuredClone(snapshot),
    save: async data => { snapshot = structuredClone(data) },
  }
  function account(token) {
    const id = token.split('/')[0]
    return { id, name: '同名成员', isAdmin: id === 'admin' }
  }
  class FakeHA extends EventTarget {
    constructor() {
      super()
      queueMicrotask(() => this.emit({ type: 'auth_required' }))
    }
    emit(data) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })) }
    close() {}
    send(frame) {
      const msg = JSON.parse(frame)
      if (msg.type === 'auth') {
        this.user = account(msg.access_token)
        return this.emit({ type: 'auth_ok' })
      }
      assert.equal(msg.type, 'auth/current_user')
      this.emit({ id: msg.id, type: 'result', success: true, result: { id: this.user.id, is_admin: this.user.isAdmin } })
    }
  }
  t.mock.method(globalThis, 'WebSocket', function () { return new FakeHA() })
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    if (url.endsWith('/auth/revoke')) {
      if (state.offline) throw new Error('simulated outage')
      state.revoked.push(body.get('token'))
      return new Response(null)
    }
    assert.ok(url.endsWith('/auth/token'))
    if (body.get('grant_type') === 'refresh_token') {
      state.refreshes++
      if (state.offline) throw new Error('simulated outage')
      if (state.rejected) return new Response(null, { status: 400 })
      return Response.json({ access_token: state.user + '/delegated', expires_in: 600 })
    }
    const code = body.get('code')
    return Response.json({ access_token: code, refresh_token: code + '-refresh', expires_in: 600 })
  })

  async function boot(settings = env) {
    if (state.app) await stop()
    const logins = createSessions({ onEnd: (id, session) => state.app.cancel(id, session) })
    const oauth = createOAuth(logins)
    const app = await createTrustedAccess({
      dbPath, logins, oauth, local, env: settings, vault, now: () => state.now,
      readMember: async token => account(token),
      remoteKeys: () => state.remoteOff ? null : ({ removeOwner: async owner => state.remoteRemoved.push(owner) }),
    })
    Object.assign(state, { app, logins, oauth })
  }
  async function stop() {
    await Promise.allSettled([...state.logins.sessions].map(([id, session]) => state.logins.endSession(id, session)))
    await state.logins.drain()
    await state.app.close()
    state.app = null
  }
  t.after(async () => {
    if (state.app) await stop()
    await rm(directory, { recursive: true, force: true })
  })
  async function post(path, id, data = {}, via = site) {
    const session = state.logins.sessionFor(id, via, true)
    const req = Readable.from([Buffer.from(JSON.stringify({ sessionStamp: session?.sessionStamp, ...data }))])
    req.headers = { origin: via.origin, 'content-type': 'application/json' }
    req.method = 'POST'
    const res = reply()
    await state.app.route(req, res, via, new URL('/api/trusted/' + path, via.origin), id, session)
    return res
  }

  async function oauthLogin(code, id, action = 'start') {
    const req = id ? await post(action, id) : reply()
    const url = new URL(id ? req.data.url : state.oauth.begin(req, site))
    const cookies = new Map([['household_oauth', req.headers['Set-Cookie'][0].split(';')[0].split('=')[1]], ['household_session', id]])
    const result = reply()
    await state.oauth.finishLogin(result, new URLSearchParams({ state: url.searchParams.get('state'), code }), cookies, site)
    return result
  }
  async function login(code = 'alice/temporary') {
    const res = await oauthLogin(code)
    assert.equal(res.headers.Location, '/')
    return res.headers['Set-Cookie'][1].split(';')[0].split('=')[1]
  }
  async function bind() {
    const id = await login()
    assert.equal((await oauthLogin('alice/independent', id)).headers.Location, '/?auth=trusted')
    const { pending } = (await post('list', id)).data
    const { options, challengeId } = (await post('register/options', id, { token: pending.id })).data
    const credential = phone.response(options)
    assert.equal((await post('register/verify', id, { credential, challengeId })).data.ok, true)
    return id
  }
  async function restore(counter = 1) {
    const { options, challengeId } = (await post('login/options')).data
    const input = { challengeId, credential: phone.response(options, { counter }) }
    const response = await post('login/verify', undefined, input)
    const id = response.session
    const session = state.logins.sessionFor(id, site)
    return { response, id, session, input }
  }
  Object.assign(state, { boot, post, oauthLogin, login, bind, restore, vault })
  await boot()
  return state
}

test('household login rejects HTTP, IP and remote; disabled defaults expose no extra login payload', async t => {
  for (const value of ['https://127.0.0.1', 'http://home.example.test', 'https://[::1]']) {
    const site = { origin: value, secure: true }
    assert.equal(householdSite({ sites: new Map([['a', site]]) }), undefined)
  }
  const f = await harness(t)
  const remote = { ...site, remote: true }
  assert.deepEqual(f.app.describe(remote), {})
  assert.equal((await f.post('login/options', null, {}, remote)).status, 404)
  await f.boot({})
  assert.equal(f.app.stats().mode, 'disabled')
  assert.deepEqual(f.app.describe(site), {})
  assert.equal((await f.post('login/options')).status, 404)
})

test('second OAuth authorization must match the same session and member, unrelated bindings stay private', async t => {
  const f = await harness(t)
  const id = await f.login()
  assert.equal((await f.oauthLogin('bob/wrong', id)).headers.Location, '/?auth=trusted-failed')
  assert.deepEqual(f.revoked, ['bob/wrong-refresh'])
  assert.equal((await f.post('list', id)).data.pending, null)
  await assert.rejects(f.post('start', id, { sessionStamp: 'old' }), denied)
  const valid = await f.bind()
  const bob = await f.login('bob/temporary')
  const alice = (await f.post('list', valid)).data
  const other = (await f.post('list', bob)).data
  assert.notEqual(alice.memberId, other.memberId)
  assert.equal(other.bindings.length, 0)
  await assert.rejects(f.post('unlink', bob, { ref: alice.bindings[0].ref }), denied)
  await assert.rejects(f.post('admin', bob), denied)
  assert.doesNotMatch(JSON.stringify(alice), /member:|refresh|credentialId|userHandle|publicKey/)
})

test('passkey restores offline after restart, preserves owner, short logout never revokes delegated HA access', async t => {
  const f = await harness(t)
  const first = await f.bind()
  const { memberId } = (await f.post('list', first)).data
  await f.boot()
  assert.ok(f.revoked.includes('alice/temporary-refresh'))
  assert.equal(f.logins.sessionFor(first, site), undefined)
  f.offline = true
  const { response, session, id, input } = await f.restore()
  assert.equal(f.refreshes, 0)
  assert.match(response.headers['Set-Cookie'], /HttpOnly; SameSite=Lax; Max-Age=28800; Secure/)
  assert.equal(session.memberId, memberId)
  assert.equal(session.owner, memberKey('alice'))
  assert.equal(isCurrent(session, session.mustEndAt), false)
  await assert.rejects(f.post('login/verify', undefined, input), denied)
  assert.equal((await f.post('list', id)).data.memberId, memberId)
  await assert.rejects(accessToken(session), { status: 503 })
  assert.ok(isCurrent(session))
  assert.equal(f.app.describe(site, id, session).trusted.deviceAuth, 'unavailable')
  f.offline = false
  f.now += 3500
  assert.equal(await accessToken(session), 'alice/delegated')
  assert.equal(f.app.describe(site, id, session).trusted.deviceAuth, 'verified')
  await f.logins.endSession(id, session)
  assert.ok(!f.revoked.includes('alice/independent-refresh'))
  assert.ok((await f.restore(2)).session)
  assert.doesNotMatch(JSON.stringify(f.app.stats()), /credential|member:|refresh|alice/)
})

test('HA denial suspends delegation only, separate repair grant keeps the same identity and no device operation is replayed', async t => {
  const f = await harness(t)
  await f.bind()
  const { id, session } = await f.restore()
  const invalidated = t.mock.fn()
  session.invalidateDevices = invalidated
  let submitted = 0
  await assert.rejects(withHomeAssistant(session, () => {
    submitted++
    throw new HomeAssistantError('stale access', 401)
  }), { status: 503 })
  assert.equal(submitted, 1)
  f.rejected = true
  f.now += 3500
  await assert.rejects(accessToken(session), { status: 424 })
  assert.ok(isCurrent(session))
  assert.equal(session.trusted.state(), 'reconnect')
  assert.equal(invalidated.mock.callCount(), 1)
  assert.equal((await f.post('list', id)).data.bindings[0].reconnect, true)
  await assert.rejects(accessToken(session), { status: 424 })
  assert.equal(f.refreshes, 2)
  assert.equal((await f.oauthLogin('bob/repair', id, 'repair')).headers.Location, '/?auth=trusted-failed')
  assert.ok(isCurrent(session))
  f.rejected = false
  assert.equal((await f.oauthLogin('alice/repair', id, 'repair')).headers.Location, '/?auth=trusted')
  assert.ok(!isCurrent(session))
  assert.ok(f.revoked.includes('alice/independent-refresh'))
  const next = (await f.restore(2)).session
  assert.equal(next.memberId, session.memberId)
  assert.equal(next.refreshToken, 'alice/repair-refresh')
  await accessToken(next)
})

test('30 signed returns spanning day changes, expired short sessions and three restarts never re-enter HA OAuth', async t => {
  const f = await harness(t)
  const id = await f.bind()
  const normal = f.logins.sessionFor(id, site)
  await f.logins.endSession(id, normal)
  t.mock.method(Date, 'now', () => f.now)
  for (let index = 1; index <= 30; index++) {
    if (index % 10 === 0) await f.boot()
    const current = await f.restore(index)
    assert.equal(current.session.memberId, normal.memberId)
    assert.equal(current.response.headers.Location, undefined)
    assert.equal(await accessToken(current.session), 'alice/delegated')
    f.now += 120_000
    assert.equal(f.logins.sessionFor(current.id, site), current.session)
    f.now += 8 * 3_600_000
    assert.equal(f.logins.sessionFor(current.id, site), undefined)
  }
  assert.equal(f.refreshes, 30)
  assert.deepEqual(f.revoked, ['alice/temporary-refresh'])
})

test('expired and unlinked credentials fail before HA, offline revocation retries even after feature rollback', async t => {
  const f = await harness(t)
  await f.bind()
  const { id, session } = await f.restore()
  const { bindings } = (await f.post('list', id)).data
  f.offline = true
  assert.ok((await f.post('unlink', id, { ref: bindings[0].ref })).data.signedOut)
  assert.ok(!isCurrent(session))
  assert.equal((await f.vault.load()).revocations.length, 1)
  await assert.rejects(f.restore(2), denied)
  f.offline = false
  await f.boot({})
  assert.ok(f.revoked.includes('alice/independent-refresh'))
  assert.equal((await f.vault.load()).revocations.length, 0)
  await f.boot()
  await assert.rejects(f.restore(3), denied)
})

test('binding lifetime remains absolute across a restart, including a valid signature and unexpired HA grant', async t => {
  const f = await harness(t)
  await f.bind()
  const { session } = await f.restore()
  f.now += 30 * 86_400_000
  assert.ok(!isCurrent(session))
  await assert.rejects(f.restore(2), denied)
  await f.boot()
  assert.ok(f.revoked.includes('alice/independent-refresh'))
  await assert.rejects(f.restore(3), denied)
})

test('an unexpected HA identity terminates every session using that credential and discards a late result', async t => {
  const f = await harness(t)
  await f.bind()
  const first = await f.restore()
  const second = await f.restore(2)
  const wait = Promise.withResolvers()
  const started = Promise.withResolvers()
  const late = withHomeAssistant(first.session, async () => { started.resolve(); return wait.promise })
  await started.promise
  f.user = 'bob'
  await assert.rejects(accessToken(second.session), { status: 401 })
  assert.ok(!isCurrent(first.session))
  wait.resolve('secret')
  await assert.rejects(late, { status: 401 })
  await assert.rejects(f.restore(3), denied)
})

test('admin disable ends local and public sessions, denies new login and cannot resurrect removed credentials', async t => {
  const f = await harness(t)
  const localId = await f.bind()
  const trusted = await f.restore()
  const member = trusted.session.memberId
  const admin = await f.login('admin/temporary')
  const remote = { site: { remote: true }, owner: memberKey('alice'), isBound: () => true }
  f.logins.add(remote)
  await f.post('disable', admin, { id: member })
  assert.ok(!isCurrent(trusted.session))
  assert.ok(!isCurrent(remote))
  assert.equal(f.logins.sessions.get(localId), undefined)
  assert.deepEqual(f.remoteRemoved, [memberKey('alice')])
  assert.equal((await f.oauthLogin('alice/again')).headers.Location, '/?auth=failed')
  await f.boot()
  const admin2 = await f.login('admin/again')
  await f.post('enable', admin2, { id: member })
  await assert.rejects(f.restore(2), denied)
  const active = await f.login('alice/again')
  assert.equal((await f.post('list', active)).data.memberId, member)
})

test('Windows DPAPI survives restart, isolates the remote vault and never stores the delegation in SQLite', {
  skip: process.platform !== 'win32',
}, async t => {
  const f = await harness(t, true)
  await f.bind()
  await f.boot()
  const file = join(f.directory, 'trusted-access.dpapi')
  const secret = 'alice/independent-refresh'
  for (const name of [file, f.dbPath]) assert.equal((await readFile(name)).includes(secret), false)
  await assert.rejects(createVault(file).load(), /DPAPI/)
  assert.ok((await f.restore()).session)
})

test('an offline public gateway cannot resurrect a credential after member reactivation', async t => {
  const f = await harness(t)
  const id = await f.bind()
  const memberId = f.logins.sessionFor(id, site).memberId
  const admin = await f.login('admin/first')
  f.remoteOff = true
  await f.post('disable', admin, { id: memberId })
  await f.post('enable', admin, { id: memberId })
  assert.deepEqual(f.remoteRemoved, [])
  await f.boot({})
  f.remoteOff = false
  await f.app.reconcileRemote()
  await f.app.reconcileRemote()
  assert.deepEqual(f.remoteRemoved, [memberKey('alice')])
})
