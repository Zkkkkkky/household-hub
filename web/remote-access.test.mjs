import test from 'node:test'
import assert from 'node:assert/strict'
import { testAccountPanel } from './account-test-helpers.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { registerHooks } from 'node:module'
import { deviceNameKey } from './devices/names.mjs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { authenticator, phoneHeaders, phoneKey } from './auth/test-helpers.mjs'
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
const sessionName = '__Host-remote-household_session'
const computerName = '__Host-remote-computer'
const desktop = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
  'sec-fetch-site': 'same-origin',
}

// Set-Cookie order can change when both the short session and the persistent
// computer credential rotate. Never combine attributes into a Cookie header.
function issued(response, name) {
  const lines = (response.headers['set-cookie'] || []).filter(line => line.startsWith(name + '='))
  assert.equal(lines.length, 1, name)
  const [line] = lines
  assert.match(line, /; Path=\/(?:;|$)/i)
  assert.match(line, /; HttpOnly(?:;|$)/i)
  assert.match(line, /; Secure(?:;|$)/i)
  assert.match(line, /; SameSite=(?:Strict|Lax)(?:;|$)/i)
  assert.match(line, /; Max-Age=[1-9]\d*(?:;|$)/i)
  assert.doesNotMatch(line, /; Domain=/i)
  const pair = line.split(';')[0]
  assert.notEqual(pair, name + '=')
  assert.ok(!JSON.stringify(response.data).includes(pair.slice(name.length + 1)))
  return pair
}

function noComputer(response) {
  assert.ok(!response.cookies.some(pair => pair.startsWith(computerName + '=') && pair !== computerName + '='))
  assert.equal(response.data.trustedComputerUntil, undefined)
}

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
    assert.equal(policy.allows('POST', path), false)
  }
  assert.throws(() => createRemotePolicy({ HOUSEHOLD_REMOTE_CONTROLS: '*' }))
  assert.throws(() => createRemotePolicy({ HOUSEHOLD_REMOTE_CONTROLS: 'lock.front' }))
  const trial = createRemotePolicy({ HOUSEHOLD_REMOTE_MEDIA: 'camera.a,vacuum.a,voice' })
  assert.equal(trial.allows('GET', '/api/cameras/camera.a/stream/segment/1.3.m4s'), true)
  assert.equal(trial.allows('GET', '/api/cameras/camera.b/stream/segment/1.3.m4s'), false)
  assert.equal(trial.allows('POST', '/api/robot-video/vacuum.a'), true)
})

test('Android credential association requires a single valid certificate and a read-only public path', async t => {
  const warnings = t.mock.method(console, 'warn', () => {})
  for (const fingerprint of [undefined, '', 'invalid-sample', appCert + ',' + appCert, appCert]) {
    const policy = createRemotePolicy({ HOUSEHOLD_ANDROID_CERT_SHA256: fingerprint })
    const enabled = fingerprint === appCert
    assert.equal(policy.android?.origin, enabled ? appOrigin : undefined)
    for (const method of ['GET', 'HEAD', 'POST', 'PUT']) {
      assert.equal(policy.allows(method, linksPath), enabled && ['GET', 'HEAD'].includes(method))
      assert.equal(policy.allows(method, linksPath + '/'), false)
      assert.equal(policy.allows(method, '/api/direct/tplink/ptz'), false)
      assert.equal(policy.allows(method, '/api/direct/haimababi/live.mjpeg'), false)
    }
  }
  assert.equal(warnings.mock.callCount(), 2)
  for (const call of warnings.mock.calls) assert.doesNotMatch(call.arguments.join(' '), /invalid-sample|abababab/)
  const caddy = await readFile(new URL('../gateway/Caddyfile', import.meta.url), 'utf8')
  const paths = caddy.match(/@asset\s*\{\s*method GET HEAD\s+path ([^\r\n]+)/)[1].split(/\s+/)
  assert.ok(paths.includes(linksPath))
  assert.ok(paths.includes('/camera-ptz.js'))
  assert.deepEqual(caddy.match(/\/api\/direct\/tplink\/[\w/.]+/g), [
    '/api/direct/tplink/1/live.mjpeg', '/api/direct/tplink/2/live.mjpeg',
  ])
  assert.deepEqual(caddy.match(/\/api\/direct\/kudouding\/[\w/.]+/g), ['/api/direct/kudouding/live.mjpeg'])
})

test('public direct previews admit only exact GET routes without adding any agent or PTZ capability', () => {
  const policy = createRemotePolicy({})
  for (const suffix of ['1/live.mjpeg', '2/live.mjpeg', 'ptz', 'activity', '3/live.mjpeg', '1/live.mjpeg?x=1']) {
    for (const method of ['GET', 'HEAD', 'POST']) {
      assert.equal(policy.allows(method, '/api/direct/tplink/' + suffix),
        method === 'GET' && ['1/live.mjpeg', '2/live.mjpeg'].includes(suffix))
    }
  }
  for (const suffix of ['live.mjpeg', 'live.mjpeg?', 'live.mjpeg?x=1', '1/live.mjpeg', 'original.mp4', 'ptz', 'activity']) {
    for (const method of ['GET', 'HEAD', 'POST']) {
      assert.equal(policy.allows(method, '/api/direct/kudouding/' + suffix),
        method === 'GET' && suffix === 'live.mjpeg')
    }
  }
  assert.equal(policy.vision, false)
  assert.equal(policy.tools.has('inspect_camera'), false)
})

test('browser-assisted App login requires a valid association and explicit opt-in', () => {
  for (const [cert, value, enabled] of [[appCert, undefined, false], [appCert, '0', false], [appCert, 'true', false],
    [undefined, '1', false], [appCert, '1', true]]) {
    assert.equal(createRemotePolicy({
      HOUSEHOLD_ANDROID_CERT_SHA256: cert, HOUSEHOLD_ANDROID_BROWSER_LOGIN: value,
    }).browserLogin, enabled)
  }
})

test('chat recognition and synthesis are POST-only and require an explicit remote voice grant', () => {
  for (const media of ['', 'camera.trial', 'voice', 'voice,camera.trial']) {
    const policy = createRemotePolicy({ HOUSEHOLD_REMOTE_MEDIA: media })
    for (const path of ['/api/voice/recognize', '/api/voice/synthesize']) {
      assert.equal(policy.allows('POST', path), media.split(',').includes('voice'), path)
      for (const method of ['GET', 'HEAD', 'PUT']) assert.equal(policy.allows(method, path), false)
      assert.equal(policy.allows('POST', path + '/other'), false)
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
    HOUSEHOLD_ANDROID_BROWSER_LOGIN: '1',
    HOUSEHOLD_PAGE_PORT: '28765', HOUSEHOLD_STATE_DB: ':memory:',
    HOUSEHOLD_RUNTIME_MODE: 'hybrid', HOUSEHOLD_DEVICE_SYNC: 'poll',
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
  // Keep both real account/preview checks and the real shared decoder pipeline.
  // Replace only the device providers. Never open a paired household camera.
  const dual = new URL('./devices/tplink-camera.mjs', import.meta.url).href
  const fixture = 'data:text/javascript,' + encodeURIComponent(`
    import { createTplinkCamera as dual } from '${dual}'
    import { PassThrough } from 'node:stream'
    export const createHaimababiProvider = () => ({ version: () => null })
    const paired = () => ({
      version: () => 'paired-test',
      async stream() {
        const stdout = new PassThrough()
        const packet = Buffer.from([255,216,255,217])
        const send = () => {
          stdout.write('--frame\\r\\nContent-Type: image/jpeg\\r\\nContent-Length: 4\\r\\n\\r\\n')
          stdout.write(packet)
          stdout.write('\\r\\n')
        }
        const timer = setInterval(send, 30)
        return Object.assign(stdout, { stdout, kill() { clearInterval(timer); stdout.end() } })
      },
    })
    export const createKudoudingProvider = paired
    export const createTplinkCamera = options => dual({ ...options, provider: paired() })
  `)
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.includes('/server.mjs?remote-test=') && ['./devices/tplink-camera.mjs',
      './devices/providers/kudouding.mjs', './devices/providers/haimababi.mjs'].includes(specifier)) {
      return { shortCircuit: true, url: fixture }
    }
    return next(specifier, context)
  } })
  try {
    await import('./server.mjs?remote-test=' + encodeURIComponent(remote) + '&invalid=' + invalid + '&tls=' + !!startProxy)
  } finally { hooks.deregister() }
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
  const cameraId = deviceNameKey('tplink', 'paired-test')
  const nurseryId = deviceNameKey('kudouding', 'paired-test')
  const lightId = deviceNameKey('ha', 'light.trial')
  const panel = testAccountPanel(t, () => ({ devices: [
    { id: cameraId, originalName: '摄像头', room: '测试', capabilities: ['visible', 'preview'], defaults: [], directCamera: true },
    { id: nurseryId, originalName: '酷豆丁', room: '测试', capabilities: ['visible', 'preview'], defaults: [], directCamera: true },
    { id: lightId, originalName: '灯', room: '测试', capabilities: ['visible', 'control'], defaults: ['visible', 'control'] },
  ] }))
  const ha = fakeHome(t)
  const androidCert = startProxy || remote === alternateOrigin ? appCert : undefined
  const { home, phone } = await dashboard(t, { remote, startProxy, androidCert })
  const session = '/api/session'
  const remoteApi = '/api/remote/'
  const noAuth = { authenticated: false, remote: true }
  const guest = await phone(session)
  assert.deepEqual(guest.data, noAuth)
  const appHeaders = { 'user-agent': 'Mobile HouseholdAndroid/1 HouseholdBrowserLogin/1' }
  assert.deepEqual((await phone(session, { overrides: appHeaders })).data,
    androidCert ? { ...noAuth, androidBrowserLogin: true } : noAuth)
  assert.equal((await home('/api/health')).headers['x-household-android-browser-login'], androidCert ? '1' : '0')
  assert.equal((await home(session, { overrides: appHeaders })).data.androidBrowserLogin, undefined)
  assert.equal((await phone(remoteApi + 'login/options', { body: { flow: 'browser', state: 'fake' } })).status, 403)
  assert.equal((await phone(remoteApi + 'login/verify', { body: { flow: 'invalid' } })).status, 400)
  assert.equal((await phone(remoteApi + 'login/options', { body: { verifier: 'bad' } })).status, 400)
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
  async function sign(action, counter, origin = remote, rememberComputer = false, headers) {
    const base = remoteApi + action
    const body = action === 'register' ? { token: pending.pairingId } : {}
    const overrides = headers ?? (origin === appOrigin && !rememberComputer ? appHeaders : desktop)
    const result = await phone(base + '/options', { body, overrides })
    assert.equal(result.status, 200)
    const { options, challengeId } = result.data
    assert.equal(action === 'register' ? options.rp.id : options.rpId, new URL(remote).hostname)
    const credential = device.response(options, { counter, client: { origin } })
    return phone(base + '/verify', { overrides, body: { challengeId, credential, ...(rememberComputer && { rememberComputer }) } })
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
  // Native Android signatures cannot opt into browser trust, even with a desktop user agent.
  if (androidCert) assert.equal((await sign('login', 1, appOrigin, true)).status, 403)
  else assert.equal((await sign('login', 1, appOrigin)).status, 403)
  assert.equal(ha.refreshed.length, 0)
  async function signIn(counter) {
    const res = await sign('login', counter, androidCert && counter === 2 ? appOrigin : remote)
    assert.equal(res.status, 200)
    noComputer(res)
    const cookie = issued(res, sessionName)
    const data = (await phone(session, { cookie })).data
    assert.equal(data.trustedComputerUntil, undefined)
    assert.ok(data.remote && data.authenticated && data.sessionStamp)
    assert.equal(data.transfers, undefined)
    assert.equal(data.agentChoices, undefined)
    assert.ok(!data.daemon && !data.plugins && !data.remoteSetup && !data.visionConfigured)
    assert.equal(data.asrConfigured, false)
    assert.equal(data.ttsConfigured, false)
    return { cookie, stamp: data.sessionStamp }
  }
  const first = await signIn(2)
  for (const path of ['/api/transfers', '/transfers.js']) assert.equal((await phone(path, first)).status, 404)
  assert.deepEqual(ha.refreshed[0], { grant_type: 'refresh_token', client_id: local + '/', refresh_token: 'grant-separate' })
  assert.equal((await home(session, first)).data.authenticated, false)
  const snapshot = (await phone('/api/devices', first)).data
  assert.deepEqual(snapshot.scripts, [])
  assert.doesNotMatch(JSON.stringify(snapshot), /camera\.private|sensor\.private/)
  assert.equal(snapshot.devices.find(d => d.id === 'light.other').entities[0].controls.length, 0)
  const post = (who, path, input) => phone('/api/' + path, {
    cookie: who.cookie, body: { sessionStamp: who.stamp, ...input },
  })
  for (const path of ['plugins/action', 'remote/start', 'remote/unlink', 'schedules', 'task-push', 'task-feed', 'vision', 'proactive',
    'voice/recognize', 'voice/synthesize', 'transfers', 'chat/model']) {
    assert.equal((await post(first, path, {})).status, 404, path)
  }
  const reply = await post(first, 'chat', { message: '你好' })
  assert.equal(reply.status, 200, JSON.stringify(reply.data))
  const tools = ha.prompts[0].tools.map(item => item.function)
  assert.ok(tools.some(item => item.name === 'control_home_device'))
  assert.equal(tools.find(item => item.name === 'recall_household_memory').parameters.properties.includePatrolEvents, undefined)
  assert.ok(!tools.some(item => /script|diagnose|schedule|butler|plugin|skill|water|transfer/.test(item.name)))
  const control = (id, action) => post(first, 'devices/control', { entityId: id, deviceId: id, action, params: {} })
  assert.equal((await control('light.other', 'turn_off')).status, 403)
  assert.equal((await control('light.trial', 'turn_on')).data.status, 'updated')
  assert.equal(ha.writes.length, 1)
  const pendingWrite = await control('switch.router', 'turn_off')
  assert.equal(pendingWrite.status, 202)
  assert.equal(ha.writes.length, 1)
  const decision = { id: pendingWrite.data.action.id, decision: 'approve' }
  async function signInViaBrowser(counter) {
    const state = randomBytes(32).toString('base64url')
    const verifier = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const verifyPath = remoteApi + 'login/verify'
    const options = await phone(remoteApi + 'login/options', { body: { flow: 'browser', state, challenge } })
    assert.equal(options.status, 200)
    assert.equal(options.data.flow, 'browser')
    assert.notEqual(options.data.options.challenge, challenge)
    const credential = device.response(options.data.options, { counter, client: { origin: remote } })
    const approval = { flow: 'browser', credential, challengeId: options.data.challengeId }
    assert.equal((await phone(verifyPath, {
      cookie: first.cookie, overrides: desktop, body: { ...approval, rememberComputer: true },
    })).status, 400)
    const approved = await phone(verifyPath, { cookie: first.cookie, body: approval })
    assert.equal(approved.status, 200)
    assert.deepEqual(Object.keys(approved.data).sort(), ['code', 'state'])
    assert.equal(approved.data.state, state)
    assert.equal(approved.headers['set-cookie'], undefined)
    assert.equal((await phone(session, first)).data.sessionStamp, first.stamp)
    const body = { flow: 'redeem', state, code: approved.data.code, verifier }
    assert.equal((await phone(verifyPath, { body: { ...body, rememberComputer: true }, overrides: appHeaders })).status, 400)
    assert.equal((await phone(verifyPath, { cookie: first.cookie, body })).status, 409)
    const result = await phone(verifyPath, { body, overrides: appHeaders })
    assert.equal(result.status, 200)
    assert.deepEqual(result.data, { ok: true })
    noComputer(result)
    const cookie = issued(result, sessionName)
    assert.notEqual(cookie, first.cookie)
    assert.equal((await phone(verifyPath, { body })).status, 403)
    const data = (await phone(session, { cookie })).data
    assert.equal(data.trustedComputerUntil, undefined)
    assert.ok(data.remote && data.authenticated && data.sessionStamp && !data.remoteSetup)
    assert.notEqual(data.sessionStamp, first.stamp)
    assert.equal((await phone(session, first)).data.sessionStamp, first.stamp)
    return { cookie, stamp: data.sessionStamp }
  }
  const second = androidCert ? await signInViaBrowser(3) : await signIn(3)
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
  noComputer(unlocked)
  const personal = { cookie: issued(unlocked, sessionName), stamp: unlocked.data.sessionStamp }
  const lens = channel => '/api/direct/tplink/' + channel + '/live.mjpeg'
  const nursery = '/api/direct/kudouding/live.mjpeg'
  const preview = () => ({ ...personal, overrides: { 'x-dashboard-session': personal.stamp, 'sec-fetch-site': 'same-origin' } })
  assert.equal((await phone(lens(1), { overrides: preview().overrides })).status, 401)
  assert.equal((await phone(nursery, { overrides: preview().overrides })).status, 401)
  assert.equal((await phone(lens(1), preview())).status, 403)
  assert.equal((await phone(nursery, preview())).status, 403)
  assert.equal((await phone(session, personal)).data.tplinkCamera, undefined)
  const { owner, version } = (await panel()).accounts[0]
  const save = (revision, changes) => panel({ op: 'saveDeviceAccess', owner, version, scope: 'remote', revision, changes })
  await save(0, { [cameraId]: ['visible', 'preview'], [lightId]: [] })
  const permitted = (await phone(session, personal)).data
  assert.equal(permitted.tplinkCamera, true)
  assert.equal(permitted.tplinkPtz, false)
  assert.equal(permitted.tplinkVision, false)
  assert.equal(permitted.childActivity, undefined)
  assert.equal(permitted.catalog, undefined)
  assert.equal((await phone(lens(1), preview())).status, 401)
  personal.stamp = permitted.sessionStamp
  assert.equal((await phone(lens(1) + '?raw=1', preview())).status, startProxy ? 404 : 403)
  assert.equal((await phone('/api/direct/tplink/ptz', preview())).status, 404)
  assert.equal((await phone('/api/direct/tplink/activity', preview())).status, 404)
  assert.equal(permitted.kudoudingCamera, undefined)
  assert.equal((await phone(nursery, preview())).status, 403, 'dual preview does not grant another camera')
  await save(1, { [nurseryId]: ['visible', 'preview'] })
  const both = (await phone(session, personal)).data
  assert.equal(both.kudoudingCamera, true)
  assert.equal(both.kudoudingPtz, false)
  assert.equal(both.kudoudingVision, false)
  assert.equal(both.tplinkCamera, true)
  assert.equal((await phone(nursery, preview())).status, 401, 'previous stamp cannot open the new preview')
  personal.stamp = both.sessionStamp
  assert.equal((await phone(nursery + '?raw=1', preview())).status, startProxy ? 404 : 403)
  assert.equal((await phone('/api/direct/kudouding/original.mp4', preview())).status, 404)
  assert.equal((await phone('/api/direct/kudouding/ptz', preview())).status, 404)
  assert.equal((await phone('/api/direct/kudouding/ptz', { ...preview(), body: { action: 'up' } })).status, 404)
  assert.equal((await phone('/api/devices', personal)).data.devices.some(d => d.id === 'light.trial'), false)
  const other = (await phone(session, first)).data
  assert.equal(other.tplinkCamera, undefined)
  assert.equal(other.kudoudingCamera, undefined)
  const viewers = await Promise.all([lens(1), lens(2), nursery].map(path => phone(path, { ...preview(), stream: true })))
  const ended = viewers.map(viewer => {
    assert.equal(viewer.statusCode, 200)
    assert.match(viewer.headers['content-type'], /^multipart\/x-mixed-replace/)
    assert.equal(viewer.headers['cache-control'], 'no-store')
    viewer.resume()
    return once(viewer, 'end')
  })
  await save(2, { [cameraId]: [], [nurseryId]: [], [lightId]: ['visible'] })
  await Promise.all(ended)
  const revoked = (await phone(session, personal)).data
  assert.equal(revoked.tplinkCamera, undefined)
  assert.equal(revoked.kudoudingCamera, undefined)
  personal.stamp = revoked.sessionStamp
  assert.equal((await phone(lens(2), preview())).status, 403)
  assert.equal((await phone(nursery, preview())).status, 403)
  const visible = (await phone('/api/devices', personal)).data.devices.find(d => d.id === 'light.trial')
  assert.equal(visible.controlBlocked, true)
  assert.equal(visible.entities[0].controls.length, 0)
  const before = ha.writes.length
  const blocked = await post(personal, 'devices/control', command)
  assert.ok(blocked.status >= 400 && blocked.status < 500)
  assert.equal(ha.writes.length, before)
  assert.deepEqual((await phone(session, locked)).data, noAuth)
  assert.equal((await phone('/api/chat/history', personal)).data.turns.length, 2)
  assert.equal((await post(personal, 'account', {
    action: 'changePassword', oldPassword: account.password, password: 'another-test-password',
  })).status, 403)
  let counter = 7
  await t.test('computer trust requires account unlock, rotates on resume and ends on revocation, lock or logout', async () => {
    await exerciseTrustedComputer({ home, phone, panel, deniedPost, login: () => sign('login', counter++, remote, true) })
    assert.equal((await phone(session, personal)).data.sessionStamp, personal.stamp)
  })
  await t.test('trusted Android access restores only the unlocked member and ends camera playback on PC revocation', async () => {
    const get = async cookie => (await phone(session, { cookie, overrides: phoneHeaders })).data
    const options = '/api/phone/options', verify = '/api/phone/verify'
    const list = async () => (await panel({ op: 'listPhones' })).phones
    const start = publicKey => phone(options, { overrides: phoneHeaders, body: { action: 'resume', publicKey } })
    assert.equal((await phone('/phone.js')).status, 200)
    assert.equal((await get()).phoneLogin, true)
    assert.equal((await get(personal.cookie)).phoneEnroll, undefined)
    async function enroll() {
      const key = phoneKey()
      const login = await sign('login', counter++, androidCert ? appOrigin : remote, false, phoneHeaders)
      const locked = issued(login, sessionName)
      const profile = await get(locked)
      assert.equal(profile.phoneEnroll, undefined)
      const unlocked = await phone('/api/account', { cookie: locked, overrides: phoneHeaders,
        body: { action: 'login', sessionStamp: profile.sessionStamp, ...account } })
      const cookie = issued(unlocked, sessionName)
      const data = await get(cookie)
      assert.equal(data.phoneEnroll, true)
      const { sessionStamp } = data
      const overrides = { ...phoneHeaders, 'x-dashboard-session': sessionStamp }
      const body = { action: 'enroll', publicKey: key.publicKey, sessionStamp, device: '模拟安卓手机' }
      const prompt = await phone(options, { cookie, overrides, body })
      assert.equal(prompt.status, 200)
      const answer = { sessionStamp, ...key.answer(prompt.data.challenge) }
      const confirmed = await phone(verify, { cookie, overrides, body: answer })
      assert.equal(confirmed.status, 200)
      assert.equal((await get(cookie)).phoneEnroll, undefined)
      const [record] = await list()
      assert.equal(record.name, account.name)
      assert.equal(record.scope, 'remote')
      assert.equal(confirmed.data.trustedPhoneId, record.id.slice(0, 8))
      assert.equal((await get(cookie)).trustedPhoneId, confirmed.data.trustedPhoneId)
      assert.ok(!JSON.stringify(record).includes(key.publicKey))
      return { key, cookie, record, sessionStamp }
    }
    const main = await enroll()
    const prompt = await start(main.key.publicKey)
    const body = main.key.answer(prompt.data.challenge)
    const recovered = await phone(verify, { overrides: phoneHeaders, body })
    assert.equal(recovered.status, 200)
    noComputer(recovered)
    const cookie = issued(recovered, sessionName)
    assert.equal((await phone(verify, { overrides: phoneHeaders, body })).status, 410)
    assert.equal((await get(main.cookie)).authenticated, false)
    assert.equal((await phone('/api/account', { cookie })).data.name, account.name)
    assert.equal((await get(cookie)).kudoudingCamera, undefined)
    const { revision } = await panel({ op: 'deviceAccess', owner, version, scope: 'remote' })
    await save(revision, { [nurseryId]: ['visible', 'preview'] })
    const resumed = await get(cookie)
    assert.equal(resumed.kudoudingCamera, true)
    assert.equal(resumed.kudoudingVision, false)
    const viewer = await phone(nursery, { cookie, stream: true,
      overrides: { ...phoneHeaders, 'x-dashboard-session': resumed.sessionStamp } })
    assert.equal(viewer.statusCode, 200)
    const ended = once(viewer, 'end')
    viewer.resume()
    await panel({ op: 'revokePhone', id: main.record.id })
    await ended
    assert.equal((await get(cookie)).authenticated, false)
    assert.equal((await start(main.key.publicKey)).status, 403)
    assert.deepEqual(await list(), [])
    const next = await enroll()
    assert.equal((await phone('/api/logout', { cookie: next.cookie, body: {}, overrides: phoneHeaders })).status, 200)
    assert.equal((await start(next.key.publicKey)).status, 403)
    assert.deepEqual(await list(), [])
    await enroll()
    personal.stamp = (await get(personal.cookie)).sessionStamp
  })
  const stream = await phone('/api/events', { ...personal, stream: true })
  let events = ''
  stream.on('data', chunk => { events += chunk })
  const closed = once(stream, 'end')
  const unlink = await home(remoteApi + 'unlink', { cookie,
    body: { sessionStamp: homeStamp, id: device.credentialId } })
  assert.equal(unlink.status, 200)
  assert.deepEqual((await panel({ op: 'listPhones' })).phones, [])
  await closed
  assert.doesNotMatch(events, /daemon|skills|plugins/)
  assert.deepEqual(ha.revoked, ['grant-wrong-user', 'grant-separate'])
  assert.deepEqual((await phone(session, first)).data, noAuth)
  assert.deepEqual((await phone(session, personal)).data, noAuth)
  assert.equal((await sign('login', counter)).status, 403)
  assert.equal((await home(session, { cookie })).data.authenticated, true)
}

async function exerciseTrustedComputer({ home, phone, panel, login, deniedPost }) {
  // Use a second assistant account so resuming the parent or first account
  // could never accidentally satisfy the identity check.
  const account = { name: '电脑用户', password: 'computer-test-password' }
  const list = async () => (await panel({ op: 'listComputers' })).computers
  const get = (path, cookie) => phone(path, { cookie, overrides: desktop })
  const status = async cookie => (await get('/api/session', cookie)).data
  const resume = (cookie, overrides = {}) => phone('/api/remote/login/verify', {
    cookie, overrides: { ...desktop, ...overrides }, body: { flow: 'remembered' },
  })
  const joinCookies = (session, computer) => session + '; ' + computer
  assert.deepEqual(await list(), [], 'normal passkey and Android logins do not trust a computer')
  await panel({ op: 'create', ...account })
  async function remember({ checkFailure = false } = {}) {
    const passkey = await login()
    assert.equal(passkey.status, 200)
    noComputer(passkey)
    const cookie = issued(passkey, sessionName)
    const locked = await status(cookie)
    assert.equal(locked.authenticated, true)
    assert.equal(locked.trustedComputerUntil, undefined)
    assert.equal((await get('/api/account', cookie)).data.locked, true)
    assert.deepEqual(await list(), [])
    const unlock = password => phone('/api/account', {
      cookie, overrides: desktop, body: { action: 'login', sessionStamp: locked.sessionStamp, name: account.name, password },
    })
    if (checkFailure) {
      const failed = await unlock('incorrect-password')
      assert.equal(failed.status, 403)
      noComputer(failed)
      assert.deepEqual(await list(), [])
    }
    const result = await unlock(account.password)
    assert.equal(result.status, 200)
    const session = issued(result, sessionName)
    assert.notEqual(session, cookie)
    const computer = issued(result, computerName)
    const both = joinCookies(session, computer)
    const active = await status(both)
    assert.equal(active.authenticated, true)
    assert.ok(Number.isSafeInteger(active.trustedComputerUntil) && active.trustedComputerUntil > Date.now())
    const records = await list()
    assert.equal(records.length, 1)
    const [record] = records
    assert.deepEqual(Object.keys(record).sort(), ['createdAt', 'device', 'expiresAt', 'id', 'lastUsedAt', 'name'])
    assert.equal(record.name, account.name)
    assert.equal(active.trustedComputerId, record.id.slice(0, 8))
    assert.ok(record.device && record.id)
    assert.ok(Number.isSafeInteger(record.createdAt) && record.createdAt <= Date.now())
    assert.equal(record.createdAt, record.lastUsedAt)
    assert.equal(record.expiresAt, active.trustedComputerUntil)
    assert.ok(!JSON.stringify(record).includes(computer.split('=')[1]))
    return { computer, both, record, stamp: active.sessionStamp }
  }

  const first = await remember({ checkFailure: true })
  const pending = await status(first.computer)
  assert.deepEqual(pending, { authenticated: false, remote: true, remoteResume: true })
  assert.equal((await home('/api/session', { cookie: first.computer })).data.remoteResume, undefined)
  assert.equal((await get('/api/devices', first.computer)).status, 401)
  assert.equal((await resume(first.both)).status, 409)
  assert.equal((await resume(first.computer, { origin: local })).status, deniedPost)
  assert.equal((await resume(first.computer, { 'sec-ch-ua-mobile': '?1' })).status, 403)
  const resumed = await resume(first.computer)
  assert.equal(resumed.status, 200)
  const replacement = issued(resumed, computerName)
  const session = issued(resumed, sessionName)
  assert.notEqual(replacement, first.computer)
  const both = joinCookies(session, replacement)
  const current = await status(both)
  assert.equal(current.authenticated, true)
  assert.notEqual(current.sessionStamp, first.stamp)
  assert.equal(current.trustedComputerUntil, first.record.expiresAt)
  assert.equal(current.trustedComputerId, first.record.id.slice(0, 8))
  const accountView = (await get('/api/account', both)).data
  assert.equal(accountView.name, account.name)
  assert.equal(accountView.locked, false)
  assert.equal((await status(first.both)).authenticated, false)
  assert.equal((await status(first.computer)).remoteResume, undefined)
  assert.equal((await resume(first.computer)).status, 403)
  assert.equal((await status(replacement)).remoteResume, true)
  const records = await list()
  assert.equal(records.length, 1)
  assert.equal(records[0].id, first.record.id)
  assert.equal(records[0].expiresAt, first.record.expiresAt)
  assert.ok(records[0].lastUsedAt >= first.record.lastUsedAt)
  await panel({ op: 'revokeComputer', id: first.record.id })
  assert.deepEqual(await list(), [])
  assert.equal((await status(both)).authenticated, false)
  assert.equal((await status(replacement)).remoteResume, undefined)
  assert.equal((await resume(replacement)).status, 403)

  for (const path of ['/api/account', '/api/logout']) {
    const active = await remember()
    const body = { sessionStamp: active.stamp }
    if (path === '/api/account') body.action = 'lock'
    const end = await phone(path, { cookie: active.both, overrides: desktop, body })
    assert.equal(end.status, 200)
    if (body.action === 'lock') assert.equal(end.data.locked, true)
    for (const name of [sessionName, computerName]) {
      const line = end.headers['set-cookie'].find(value => value.startsWith(name + '=;'))
      assert.match(line, /; Max-Age=0(?:;|$)/i)
    }
    assert.deepEqual(await list(), [])
    assert.equal((await status(active.both)).authenticated, false)
    assert.equal((await status(active.computer)).remoteResume, undefined)
    assert.equal((await resume(active.computer)).status, 403)
  }
}
