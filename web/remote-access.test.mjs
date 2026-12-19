import test from 'node:test'
import assert from 'node:assert/strict'
import { testAccountPanel } from './account-test-helpers.mjs'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { authenticator } from './auth/test-helpers.mjs'
import { createSessions, isCurrent } from './auth/sessions.mjs'
import { voiceUpgrade } from './network/voice-upgrade.mjs'
import { localSites, remoteSite } from './network/sites.mjs'
import { remoteSettings } from './network/remote-settings.mjs'
import { createRemotePolicy } from './remote-policy.mjs'

const standard = 'https://hub.example.com'
const alternateOrigin = standard + ':8443'
const tail = 'https://home.example.ts.net'
const tailHa = tail + ':8443'
const local = 'http://127.0.0.1:28765'
const secret = randomBytes(32).toString('hex')
const config = { HOUSEHOLD_REMOTE_ORIGIN: standard, HOUSEHOLD_REMOTE_SECRET: secret }
const privateSites = { HOUSEHOLD_PAGE_HTTPS_ORIGIN: tail, HOUSEHOLD_HA_HTTPS_ORIGIN: tailHa }
const linksPath = '/.well-known/assetlinks.json'
const appCert = 'ab'.repeat(32)
const appOrigin = 'android:apk-key-hash:' + Buffer.from(appCert, 'hex').toString('base64url')

test('staging private settings requires opt-in and cannot import DNS secrets or mix device grants', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homehub-config-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const file = join(dir, 'remote.env')
  const optIn = { ...privateSites, HOUSEHOLD_REMOTE_CONFIG: 'gateway' }
  const contents = 'HOUSEHOLD_REMOTE_ORIGIN=' + standard + '\nHOUSEHOLD_REMOTE_SECRET=' + secret + '\n'
  assert.throws(() => remoteSettings(optIn, file), /remote\.env/)
  await writeFile(file, contents + 'HOUSEHOLD_REMOTE_CONTROLS=\nHOUSEHOLD_REMOTE_MEDIA=\n')
  const sites = localSites(privateSites)
  assert.equal(remoteSite(remoteSettings(privateSites, file), sites), null)
  assert.equal(remoteSite(remoteSettings(config, file), sites).origin, standard)
  const settings = remoteSettings(optIn, file)
  assert.equal(remoteSite(settings, sites).origin, standard)
  assert.equal(settings.HOUSEHOLD_REMOTE_SECRET, secret)
  assert.equal(optIn.HOUSEHOLD_REMOTE_SECRET, undefined)
  assert.equal(createRemotePolicy(settings).tools.has('control_home_device'), false)
  for (const extra of [config, { HOUSEHOLD_REMOTE_MEDIA: 'voice' }, { HOUSEHOLD_REMOTE_CONTROLS: 'light.trial' },
    { HOUSEHOLD_REMOTE_VAULT: 'other' }, { HOUSEHOLD_REMOTE_CONFIG: 'typo' }]) {
    assert.throws(() => remoteSettings({ ...optIn, ...extra }, file), /HOUSEHOLD_REMOTE_CONFIG/)
  }
  for (const invalid of ['', 'HOUSEHOLD_REMOTE_ORIGIN=' + standard, contents + 'ALIYUN_ACCESS_KEY_SECRET=private']) {
    await writeFile(file, invalid)
    assert.throws(() => remoteSettings(optIn, file), /remote\.env/)
  }
})

test('remote transport is optional, dedicated and rejects incomplete or overlapping sites', () => {
  const sites = localSites(privateSites)
  assert.equal(remoteSite({}, sites), null)
  for (const address of [tail, tailHa, tail + ':10443', standard + '/', 'http://public.example.com', 'https://127.0.0.1', 'https://public.example.com/path', 'https://user@public.example.com']) {
    assert.throws(() => remoteSite({ ...config, HOUSEHOLD_REMOTE_ORIGIN: address }, sites))
  }
  assert.throws(() => remoteSite({ HOUSEHOLD_REMOTE_ORIGIN: standard }, sites))
  assert.throws(() => remoteSite(config, localSites({ HOUSEHOLD_PAGE_PORT: '18765' })))
  const listener = remoteSite(config, sites)
  const headers = { host: new URL(standard).host, 'x-household-gateway': secret, 'x-forwarded-proto': 'https' }
  assert.equal(listener.resolve({ headers, socket: { remoteAddress: '10.0.0.1' } }), null)
  assert.equal(sites.resolve({ headers }), undefined)
  assert.equal(sites.resolve({ headers: { ...headers, host: new URL(tail).host } }).setup, undefined)
})

test('the public port is canonical and independent of the fixed internal listeners', () => {
  const sites = localSites(privateSites)
  const configure = port => remoteSite({ ...config, HOUSEHOLD_REMOTE_ORIGIN: standard + ':' + port }, sites)
  for (const port of ['0', '22', '80', '443', '1023', '65536', '08443', '8443/', '8443?query',
    '8123', '8124', '8765', '8766', '18443', '18765', '19443']) {
    assert.throws(() => configure(port), 'disallowed port ' + port)
  }
  for (const port of [1024, 8443, 10443, 65535]) {
    const listener = configure(port)
    assert.equal(listener.origin, standard + ':' + port)
    assert.equal(listener.port, 18765)
  }
})

test('default remote policy excludes device control, media, HA, maintenance and privileged tools', () => {
  const policy = createRemotePolicy({})
  assert.equal(policy.voice, false)
  assert.equal(policy.vision, false)
  assert.equal(policy.canControl('light.kitchen'), false)
  for (const name of ['diagnose_home_device', 'control_home_device', 'run_home_scene_or_script', 'inspect_camera', 'read_code']) {
    assert.equal(policy.tools.has(name), false)
  }
  for (const path of ['/api/voice/transcribe', '/api/vision', '/api/robot-video/vacuum.a', '/api/remote/unlink']) {
    assert.equal(policy.allows('POST', path, new Map()), false)
  }
  assert.throws(() => createRemotePolicy({ HOUSEHOLD_REMOTE_CONTROLS: '*' }))
  assert.throws(() => createRemotePolicy({ HOUSEHOLD_REMOTE_CONTROLS: 'lock.front' }))
  const trial = createRemotePolicy({ HOUSEHOLD_REMOTE_MEDIA: 'camera.a,vacuum.a,voice' })
  assert.equal(trial.allows('GET', '/api/cameras/camera.a/stream/segment/1.3.m4s', new Map()), true)
  assert.equal(trial.allows('GET', '/api/cameras/camera.b/stream/segment/1.3.m4s', new Map()), false)
  assert.equal(trial.allows('POST', '/api/robot-video/vacuum.a', new Map()), true)
})

test('Android credential association requires a single valid certificate and a read-only public path', async t => {
  const warnings = t.mock.method(console, 'warn', () => {})
  const assets = new Map()
  for (const fingerprint of [undefined, '', 'invalid-sample', appCert + ',' + appCert, appCert]) {
    const policy = createRemotePolicy({ HOUSEHOLD_ANDROID_CERT_SHA256: fingerprint })
    const enabled = fingerprint === appCert
    assert.equal(policy.android?.origin, enabled ? appOrigin : undefined)
    for (const method of ['GET', 'HEAD', 'POST', 'PUT']) {
      assert.equal(policy.allows(method, linksPath, assets), enabled && ['GET', 'HEAD'].includes(method))
      assert.equal(policy.allows(method, linksPath + '/', assets), false)
      assert.equal(policy.allows(method, '/api/direct/tplink/ptz', assets), false)
      assert.equal(policy.allows(method, '/api/direct/haimababi/live.mjpeg', assets), false)
    }
  }
  assert.equal(warnings.mock.callCount(), 2)
  for (const call of warnings.mock.calls) assert.doesNotMatch(call.arguments.join(' '), /invalid-sample|abababab/)
  const caddy = await readFile(new URL('../gateway/Caddyfile', import.meta.url), 'utf8')
  const paths = caddy.match(/@asset\s*\{\s*method GET HEAD\s+path ([^\r\n]+)/)[1].split(/\s+/)
  assert.ok(paths.includes(linksPath))
  assert.ok(paths.includes('/camera-ptz.js'))
  assert.doesNotMatch(caddy, /\/api\/direct\/tplink/)
})

test('chat recognition and synthesis are POST-only and require an explicit remote voice grant', () => {
  const assets = new Map()
  for (const media of ['', 'camera.trial', 'voice', 'voice,camera.trial']) {
    const policy = createRemotePolicy({ HOUSEHOLD_REMOTE_MEDIA: media })
    for (const path of ['/api/voice/recognize', '/api/voice/synthesize']) {
      assert.equal(policy.allows('POST', path, assets), media.split(',').includes('voice'), path)
      for (const method of ['GET', 'HEAD', 'PUT']) assert.equal(policy.allows(method, path, assets), false)
      assert.equal(policy.allows('POST', path + '/other', assets), false)
    }
  }
})

test('remote polling does not prolong a session, use resets idle time only, expiry aborts work', async t => {
  const onEnd = t.mock.fn()
  const logins = createSessions({ onEnd })
  const site = { remote: true }
  const abort = t.mock.fn()
  const session = { site, isBound: () => true, remoteChat: { abort }, cameraPlayback: new AbortController() }
  const id = logins.add(session)
  const until = session.idleUntil
  const max = session.mustEndAt
  assert.equal(max - until, 7.5 * 3600_000)
  t.mock.method(Date, 'now', () => until - 1000)
  assert.equal(logins.sessionFor(id, site).idleUntil, until)
  assert.equal(logins.sessionFor(id, site, true).idleUntil, until + 1799_000)
  assert.equal(logins.latestLocal(), undefined)
  session.idleUntil = max + 500
  assert.equal(isCurrent(session, max), false)
  session.idleUntil = until - 1000
  assert.equal(logins.sessionFor(id, site, true), undefined)
  assert.ok(session.cameraPlayback.signal.aborted)
  assert.equal(onEnd.mock.callCount(), 1)
  assert.equal(abort.mock.callCount(), 1)
})

function exerciseVoice(remote) {
  const site = { remote: true, secure: true, origin: remote }
  const session = { voiceGrant: { protocol: 'one-time', expiresAt: Date.now() + 30_000, memory: null } }
  const args = { allowRemoteVoice: true, sessionFor: () => session, configured: true }
  const request = { url: '/api/voice/realtime', headers: { origin: remote, 'sec-websocket-protocol': 'one-time' } }
  const call = (req = request, options = args) => voiceUpgrade(req, site, options)
  assert.equal(call(request, { ...args, allowRemoteVoice: false }).rejected, '403 Forbidden')
  const otherPort = remote === standard ? alternateOrigin : standard
  for (const origin of [local, otherPort, standard + ':10443', tail, tailHa]) {
    assert.equal(call({ ...request, headers: { ...request.headers, origin } }).rejected, '403 Forbidden')
  }
  assert.equal(call({ ...request, url: request.url + '?personal=1' }).rejected, '403 Forbidden')
  assert.equal(call(request, { ...args, sessionFor: () => undefined }).rejected, '401 Unauthorized')
  assert.equal(call().member, null)
  assert.equal(call().rejected, '403 Forbidden')
}

test('unlink waits for a concurrent logout to stop robot video before revoking HA', async () => {
  const logins = createSessions({ onEnd() {} })
  const stop = Promise.withResolvers()
  const session = { site: { remote: true }, owner: 'a', credentialId: 'device', isBound: () => true, robotVideo: stop.promise }
  const id = logins.add(session)
  const cleanup = logins.endSession(id, session)
  let finished = false
  const unbound = logins.disconnect(session).then(() => { finished = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false)
  stop.resolve()
  await Promise.all([cleanup, unbound])
  assert.equal(finished, true)
})

function fakeHome(t) {
  const writes = [], revoked = [], refreshed = [], prompts = []
  const light = { entity_id: 'light.trial', state: 'off', attributes: {} }
  const entries = [light, { entity_id: 'switch.router', state: 'on' }, { entity_id: 'light.other', state: 'on' },
    { entity_id: 'camera.private', state: 'idle' }, { entity_id: 'script.local', state: 'off' }]
  const registry = {
    get_states: entries, get_config: {},
    'config/device_registry/list': [...entries, { entity_id: 'sensor.private' }].map(({ entity_id: id }) => ({ id, name: id })),
    'config/entity_registry/list': [...entries, { entity_id: 'sensor.private' }].map(({ entity_id }) => ({ device_id: entity_id, entity_id })),
    'config/area_registry/list': [],
  }
  const state = { writes, revoked, refreshed, prompts }
  class FakeSocket extends EventTarget {
    constructor(url) {
      super()
      assert.equal(url.href, 'ws://127.0.0.1:8123/api/websocket')
      this.emit({ type: 'auth_required' })
    }
    emit(value) {
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })))
    }
    send(text) {
      const { type, id, access_token } = JSON.parse(text)
      if (type === 'auth') {
        this.other = access_token === 'wrong-user'
        return this.emit({ type: 'auth_ok' })
      }
      const user = { id: this.other || state.switched ? 'member-b' : 'member-a', name: '测试成员', is_admin: true }
      this.emit({ id, type: 'result', success: true, result: type === 'auth/current_user' ? user : registry[type] })
    }
    close() {}
  }
  t.mock.method(globalThis, 'WebSocket', function (url) { return new FakeSocket(url) })
  t.mock.method(globalThis, 'fetch', async (url, { body, headers }) => {
    const { origin, pathname } = new URL(url)
    if (origin === 'http://127.0.0.1:19876') {
      prompts.push(JSON.parse(body))
      const delta = { choices: [{ index: 0, delta: { content: '收到。' }, finish_reason: 'stop' }] }
      return new Response('data: ' + JSON.stringify(delta) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    }
    assert.equal(origin, 'http://127.0.0.1:8123')
    if (pathname === '/auth/revoke') {
      revoked.push(body.get('token'))
      return new Response(null)
    }
    if (pathname === '/auth/token') {
      if (body.get('grant_type') === 'refresh_token') {
        refreshed.push(Object.fromEntries(body))
        return Response.json({ access_token: 'mobile-access', expires_in: 1800 })
      }
      const code = body.get('code')
      return Response.json({ access_token: code, refresh_token: 'grant-' + code, expires_in: 1800 })
    }
    assert.equal(headers.Authorization, 'Bearer mobile-access')
    if (pathname.startsWith('/api/services/')) {
      writes.push({ pathname, input: JSON.parse(body) })
      if (state.refuse) return new Response(null, { status: 401 })
      if (pathname === '/api/services/light/turn_on') light.state = 'on'
      return Response.json([])
    }
    assert.ok(pathname.startsWith('/api/states/'))
    return Response.json(entries.find(e => pathname.endsWith(e.entity_id)))
  })
  return state
}

// Bind real HTTP servers only on ephemeral loopback ports. No existing HA,
// dashboard instance, local plugin, model or household database is contacted.
async function dashboard(t, { remote = standard, invalid = false, startProxy, androidCert } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'homehub-login-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  t.mock.property(process, 'env', {
    SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE, TEMP: process.env.TEMP,
    ...privateSites, HOUSEHOLD_REMOTE_ORIGIN: remote, HOUSEHOLD_REMOTE_SECRET: invalid ? 'wrong-size' : secret,
    HOUSEHOLD_ANDROID_CERT_SHA256: androidCert,
    HOUSEHOLD_PAGE_PORT: '28765', HOUSEHOLD_STATE_DB: ':memory:',
    HOUSEHOLD_REMOTE_VAULT: join(dir, 'test.dpapi'), HOUSEHOLD_REMOTE_CONTROLS: 'light.trial,switch.router',
    HOUSEHOLD_SKILLS_DIR: join(dir, 'skills'), HOUSEHOLD_PLUGINS_DIR: join(dir, 'plugins'),
    HOUSEHOLD_AGENT_API_KEY: 'fake', HOUSEHOLD_AGENT_BASE_URL: 'http://127.0.0.1:19876',
  })
  const servers = new Map()
  const listen = http.Server.prototype.listen
  const intercept = t.mock.method(http.Server.prototype, 'listen', function (port, host) {
    assert.equal(host, '127.0.0.1')
    servers.set(port, this)
    return listen.call(this, 0, host)
  })
  const signals = ['SIGINT', 'SIGTERM'].map(name => [name, process.listeners(name)])
  t.after(() => {
    for (const server of servers.values()) { server.closeAllConnections(); server.close() }
    for (const [name, before] of signals) {
      for (const fn of process.listeners(name)) if (!before.includes(fn)) process.off(name, fn)
    }
  })
  await import('./server.mjs?remote-test=' + encodeURIComponent(remote) + '&invalid=' + invalid + '&tls=' + !!startProxy)
  intercept.mock.restore()
  assert.deepEqual([...servers.keys()], invalid ? [28765] : [28765, 18765])
  for (const server of servers.values()) if (!server.listening) await once(server, 'listening')

  const proxy = startProxy && await startProxy(servers.get(18765).address().port)
  function request(mobile, path, { cookie, body, method = body ? 'POST' : 'GET', overrides = {}, stream } = {}) {
    const origin = mobile ? remote : local
    const tls = mobile && proxy
    const headers = { host: new URL(origin).host, origin, cookie: cookie ?? '', 'content-type': 'application/json',
      ...(mobile && !tls && { 'x-household-gateway': secret, 'x-forwarded-proto': 'https' }), ...overrides }
    const target = tls || { port: servers.get(mobile ? 18765 : 28765).address().port }
    const transport = tls ? https : http
    return new Promise((resolve, reject) => {
      const req = transport.request({ host: '127.0.0.1', ...target, path, agent: false, headers, method }, async res => {
        if (stream) return resolve(res)
        let text = ''
        for await (const chunk of res) text += chunk
        const cookies = (res.headers['set-cookie'] || []).map(value => value.split(';')[0])
        resolve({ status: res.statusCode, headers: res.headers, cookies,
          data: text && res.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : text })
      })
      req.on('error', reject)
      req.end(body ? JSON.stringify(body) : undefined)
    })
  }
  return { home: request.bind(null, false), phone: request.bind(null, true) }
}

test('failed remote configuration leaves the local dashboard and its HA login running', async t => {
  const logged = t.mock.method(console, 'error', () => {})
  const { home } = await dashboard(t, { invalid: true })
  assert.equal(logged.mock.callCount(), 1)
  assert.doesNotMatch(logged.mock.calls[0].arguments[0], /wrong-size/)
  assert.deepEqual((await home('/api/health')).data, { service: 'household-dashboard', status: 'ok' })
  assert.deepEqual((await home('/api/session')).data, { authenticated: false })
  assert.equal((await home('/api/remote/bindings')).status, 404)
  assert.match((await home('/auth/login')).headers.location, /^http:\/\/127\.0\.0\.1:8123\/auth\/authorize\?/)
})

for (const remote of [standard, alternateOrigin]) {
  test(remote + ' voice checks the full origin, media scope, current session and one-use subprotocol', () => {
    exerciseVoice(remote)
  })
  test(remote + ' with separate listeners and OAuth grants, DPAPI, signed login, scoped control and unbinding', {
    skip: process.platform !== 'win32', timeout: 60_000,
  }, t => exerciseRemote(t, remote))
}

test('Caddy HTTPS forwards passkey pairing, login, scoped controls and revocation to the dashboard', {
  skip: process.platform !== 'win32' || !process.env.HOUSEHOLD_TEST_CADDY, timeout: 60_000,
}, async t => {
  const remote = process.env.HOUSEHOLD_TEST_REMOTE_ORIGIN || 'https://home.example.test'
  const { prepareTestProxy } = await import('../gateway/test-proxy.mjs')
  const startProxy = prepareTestProxy(t, process.env.HOUSEHOLD_TEST_CADDY, { ...config, HOUSEHOLD_REMOTE_ORIGIN: remote })
  await exerciseRemote(t, remote, startProxy)
})

async function exerciseRemote(t, remote, startProxy) {
  const panel = testAccountPanel(t)
  const ha = fakeHome(t)
  const androidCert = startProxy || remote === alternateOrigin ? appCert : undefined
  const { home, phone } = await dashboard(t, { remote, startProxy, androidCert })
  const session = '/api/session'
  const remoteApi = '/api/remote/'
  const noAuth = { authenticated: false, remote: true }
  const guest = await phone(session)
  assert.deepEqual(guest.data, noAuth)
  assert.ok(guest.headers['content-security-policy'].includes("connect-src 'self' " + remote.replace(/^https:/, 'wss:') + ';'))
  const otherPort = new URL(remote).port ? 'https://' + new URL(remote).hostname : remote + ':8443'
  // Caddy filters cross-origin POSTs before they can reach the dashboard.
  const deniedPost = startProxy ? 404 : 403
  if (startProxy) assert.equal(guest.headers['strict-transport-security'], 'max-age=86400')
  assert.equal((await home(linksPath)).status, 404)
  assert.equal((await phone(linksPath, { body: {} })).status, 404)
  assert.equal((await phone(linksPath + '?debug=1')).status, 404)
  assert.equal((await phone('/camera-ptz.js')).status, 200)
  assert.equal((await phone('/api/direct/tplink/ptz', { body: {} })).status, 404)
  assert.equal((await phone(remoteApi + 'login/options', { body: {}, overrides: { origin: appOrigin } })).status, deniedPost)
  for (const method of ['GET', 'HEAD']) {
    const result = await phone(linksPath, { method })
    assert.equal(result.status, androidCert ? 200 : 404)
    if (!androidCert) continue
    assert.equal(result.headers['content-type'], 'application/json')
    assert.equal(result.headers.location, undefined)
    assert.equal(result.headers['set-cookie'], undefined)
    assert.deepEqual(result.data, method === 'HEAD' ? '' : [{
      relation: ['delegate_permission/common.get_login_creds'],
      target: { namespace: 'android_app', package_name: 'cn.household.hub', sha256_cert_fingerprints: [Array(32).fill('AB').join(':')] },
    }])
  }
  for (const origin of [otherPort, tailHa]) {
    assert.equal((await phone(session, { overrides: { host: new URL(origin).host } })).status, 421)
    assert.equal((await phone(session, { overrides: { origin } })).status, 403)
    assert.equal((await phone(remoteApi + 'login/options', { body: {}, overrides: { origin } })).status, deniedPost)
  }
  const tailHeaders = { host: new URL(tail).host, origin: tail, 'x-forwarded-proto': 'https' }
  const oldLogin = await home('/auth/login', { overrides: tailHeaders })
  const authorization = new URL(oldLogin.headers.location)
  assert.equal(authorization.origin, tailHa)
  assert.equal(authorization.searchParams.get('client_id'), tail + '/')
  assert.equal((await home('/api/remote/bindings', { overrides: tailHeaders })).status, 403)
  // Only the proxy strips client-supplied proof and supplies its own.
  const forged = await phone(session, { overrides: { 'x-household-gateway': 'wrong' } })
  if (startProxy) assert.deepEqual(forged.data, noAuth)
  else assert.equal(forged.status, 421)
  assert.equal((await phone(session, { overrides: { host: new URL(local).host } })).status, 421)
  assert.equal((await home(session, { overrides: { host: new URL(remote).host } })).status, 421)
  assert.equal((await phone(remoteApi + 'login/options', { body: {}, overrides: { origin: local } })).status, deniedPost)
  for (const path of ['/api/health', '/auth/login', '/auth/callback', '/household-lan.cer', '/api/plugins', '/api/persona',
    '/api/skills', '/api/proactive', '/api/memories', '/api/remote/bindings', '/api/voice/preview']) {
    assert.equal((await phone(path)).status, 404, path)
  }
  assert.equal((await phone('/api/devices')).status, 401)
  assert.equal((await phone('/api/account')).status, 401)
  assert.equal((await phone('/account.js')).status, 200)
  assert.equal((await phone('/remote.js')).status, 200)
  const localStart = await home('/auth/login')
  const callback = (uri, code, cookie) => {
    const params = new URL(uri).searchParams
    assert.equal(params.get('code_challenge_method'), 'S256')
    assert.equal(params.get('client_id'), local + '/')
    return home('/auth/callback?state=' + params.get('state') + '&code=' + code, { cookie })
  }
  const login = await callback(localStart.headers.location, 'local', localStart.cookies[0])
  const cookie = login.cookies.find(c => c.startsWith('household_session='))
  const { remoteSetup, sessionStamp } = (await home(session, { cookie })).data
  assert.ok(remoteSetup && sessionStamp)
  assert.deepEqual((await phone(session, { cookie })).data, noAuth)
  const manage = (action, data) => home(remoteApi + action, { cookie, body: data && { sessionStamp, ...data } })
  async function pair(code) {
    const start = await manage('start', {})
    assert.equal(start.status, 200)
    return callback(start.data.url, code, cookie + '; ' + start.cookies[0])
  }
  assert.equal((await pair('wrong-user')).headers.location, '/?auth=remote-failed')
  assert.deepEqual(ha.revoked, ['grant-wrong-user'])
  assert.equal((await pair('separate')).headers.location, '/?auth=remote')
  const { pending, memberName } = (await manage('bindings')).data
  assert.equal(memberName, '测试成员')
  assert.equal(pending.link, remote + '/#pair=' + pending.pairingId)
  assert.doesNotMatch(JSON.stringify(pending), /grant-/)
  const device = authenticator(remote)
  async function sign(action, counter, origin = remote) {
    const base = remoteApi + action
    const body = action === 'register' ? { token: pending.pairingId } : {}
    const result = await phone(base + '/options', { body })
    assert.equal(result.status, 200)
    const { options, challengeId } = result.data
    assert.equal(action === 'register' ? options.rp.id : options.rpId, new URL(remote).hostname)
    const credential = device.response(options, { counter, client: { origin } })
    return phone(base + '/verify', { body: { challengeId, credential } })
  }
  const registered = await sign('register', 0, androidCert ? appOrigin : remote)
  assert.equal(registered.status, 200)
  assert.equal((await sign('login', 1)).status, 403)
  const { code } = registered.data
  assert.equal((await manage('bindings')).data.pending.code, code)
  assert.equal((await manage('confirm', { pairingId: pending.pairingId, code })).status, 200)
  assert.equal((await manage('bindings')).data.bindings[0].id, device.credentialId)
  // Keep the HTTP Origin and Host correct. Only the signed client data is
  // from the wrong port, so this exercises the WebAuthn verifier itself.
  assert.equal((await sign('login', 1, otherPort)).status, 403)
  if (!androidCert) assert.equal((await sign('login', 1, appOrigin)).status, 403)
  assert.equal(ha.refreshed.length, 0)
  async function signIn(counter) {
    const res = await sign('login', counter, androidCert && counter === 2 ? appOrigin : remote)
    assert.equal(res.status, 200)
    assert.match(res.headers['set-cookie'][0], /^__Host-remote-.*HttpOnly.*Secure/)
    const cookie = res.cookies[0]
    const data = (await phone(session, { cookie })).data
    assert.ok(data.remote && data.authenticated && data.sessionStamp)
    assert.ok(!data.daemon && !data.plugins && !data.remoteSetup && !data.visionConfigured)
    assert.equal(data.asrConfigured, false)
    assert.equal(data.ttsConfigured, false)
    return { cookie, stamp: data.sessionStamp }
  }
  const first = await signIn(2)
  assert.deepEqual(ha.refreshed[0], { grant_type: 'refresh_token', client_id: local + '/', refresh_token: 'grant-separate' })
  assert.equal((await home(session, first)).data.authenticated, false)
  const snapshot = (await phone('/api/devices', first)).data
  assert.deepEqual(snapshot.scripts, [])
  assert.doesNotMatch(JSON.stringify(snapshot), /camera\.private|sensor\.private/)
  assert.equal(snapshot.devices.find(d => d.id === 'light.other').entities[0].controls.length, 0)
  const post = (who, path, input) => phone('/api/' + path, {
    cookie: who.cookie, body: { sessionStamp: who.stamp, ...input },
  })
  for (const path of ['plugins/action', 'remote/start', 'remote/unlink', 'schedules', 'vision', 'proactive',
    'voice/recognize', 'voice/synthesize']) {
    assert.equal((await post(first, path, {})).status, 404, path)
  }
  const reply = await post(first, 'chat', { message: '你好' })
  assert.equal(reply.status, 200, JSON.stringify(reply.data))
  const tools = ha.prompts[0].tools.map(item => item.function)
  assert.ok(tools.some(item => item.name === 'control_home_device'))
  assert.equal(tools.find(item => item.name === 'recall_household_memory').parameters.properties.includePatrolEvents, undefined)
  assert.ok(!tools.some(item => /script|diagnose|schedule|butler|plugin|skill|water/.test(item.name)))
  const control = (id, action) => post(first, 'devices/control', { entityId: id, deviceId: id, action, params: {} })
  assert.equal((await control('light.other', 'turn_off')).status, 403)
  assert.equal((await control('light.trial', 'turn_on')).data.status, 'updated')
  assert.equal(ha.writes.length, 1)
  const pendingWrite = await control('switch.router', 'turn_off')
  assert.equal(pendingWrite.status, 202)
  assert.equal(ha.writes.length, 1)
  const decision = { id: pendingWrite.data.action.id, decision: 'approve' }
  const second = await signIn(3)
  assert.equal((await post(second, 'actions/decision', decision)).status, 404)
  assert.deepEqual((await home('/api/actions/pending', { cookie })).data.pending, [])
  assert.equal((await post(first, 'actions/decision', decision)).status, 200)
  assert.equal((await post(first, 'actions/decision', decision)).status, 404)
  assert.equal(ha.writes.length, 2)
  assert.equal((await post(second, 'logout', {})).status, 200)
  assert.deepEqual(ha.revoked, ['grant-wrong-user'])
  const stale = await signIn(4)
  ha.switched = true
  const command = { deviceId: 'light.trial', entityId: 'light.trial', action: 'turn_off', params: {} }
  assert.equal((await post(stale, 'devices/control', command)).status, 401)
  ha.switched = false
  assert.equal(ha.writes.length, 2, 'a new HA identity cannot inherit the previous login')
  const denied = await signIn(5)
  ha.refuse = true
  assert.equal((await post(denied, 'devices/control', command)).status, 401)
  assert.equal(ha.writes.length, 3, 'an HA rejection must not trigger a second service call')
  ha.refuse = false
  const account = { name: '测试成员', password: 'sample-private-pass' }
  assert.equal((await phone('/api/account', first)).data.canCreate, undefined)
  assert.equal((await post(first, 'account', { action: 'create', ...account })).status, 403)
  assert.equal((await home('/api/account', { cookie, body: { sessionStamp, action: 'create', ...account } })).status, 403)
  await panel({ op: 'create', ...account })
  const homeStamp = (await home(session, { cookie })).data.sessionStamp
  const locked = await signIn(6)
  assert.equal((await phone('/api/account', locked)).data.locked, true)
  assert.equal((await post(locked, 'account', { action: 'create', ...account, name: '新成员' })).status, 403)
  assert.equal((await phone('/api/chat/history', locked)).status, 423)
  assert.equal((await post(locked, 'chat', { message: '你好' })).status, 423)
  const unlocked = await post(locked, 'account', { action: 'login', ...account })
  assert.equal(unlocked.status, 200)
  assert.equal(unlocked.data.canCreate, undefined)
  assert.match(unlocked.headers['set-cookie'][0], /^__Host-remote-.*HttpOnly.*Secure/)
  const personal = { cookie: unlocked.cookies[0], stamp: unlocked.data.sessionStamp }
  assert.deepEqual((await phone(session, locked)).data, noAuth)
  assert.equal((await phone('/api/chat/history', personal)).data.turns.length, 2)
  assert.equal((await post(personal, 'account', {
    action: 'changePassword', oldPassword: account.password, password: 'another-test-password',
  })).status, 403)
  const stream = await phone('/api/events', { ...personal, stream: true })
  let events = ''
  stream.on('data', chunk => { events += chunk })
  const closed = once(stream, 'end')
  const unlink = await home(remoteApi + 'unlink', { cookie,
    body: { sessionStamp: homeStamp, id: device.credentialId } })
  assert.equal(unlink.status, 200)
  await closed
  assert.doesNotMatch(events, /daemon|skills|plugins/)
  assert.deepEqual(ha.revoked, ['grant-wrong-user', 'grant-separate'])
  assert.deepEqual((await phone(session, first)).data, noAuth)
  assert.deepEqual((await phone(session, personal)).data, noAuth)
  assert.equal((await sign('login', 7)).status, 403)
  assert.equal((await home(session, { cookie })).data.authenticated, true)
}
