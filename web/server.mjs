import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { agentStatus } from './agent.mjs'
import { createHomeAssistantDaemon } from './ha-daemon.mjs'
import { haForm, haOrigin, HomeAssistantError, openCameraStream, readDeviceDiagnostics, readDevices, setTargetHumidity, setWaterDispenserPreset } from './home-assistant.mjs'
import { createMemoryStore } from './memory-store.mjs'
import { createPluginHost } from './plugin-host.mjs'
import { createResidentButler } from './resident-butler.mjs'

const host = '127.0.0.1'
const port = Number(process.env.HOUSEHOLD_PAGE_PORT ?? '8765')
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error('HOUSEHOLD_PAGE_PORT 必须是 1024 到 65535 之间的端口')
}
const origin = `http://${host}:${port}`
const sites = new Map([[`${host}:${port}`, { origin, authorizeOrigin: haOrigin, secure: false }]])
const externalOrigin = process.env.HOUSEHOLD_PAGE_HTTPS_ORIGIN
const externalHaOrigin = process.env.HOUSEHOLD_HA_HTTPS_ORIGIN
if (externalOrigin || externalHaOrigin) {
  const page = httpsOrigin('HOUSEHOLD_PAGE_HTTPS_ORIGIN', externalOrigin)
  const ha = httpsOrigin('HOUSEHOLD_HA_HTTPS_ORIGIN', externalHaOrigin)
  if (page.origin === ha.origin) throw new Error('家庭管家与 Home Assistant 的 HTTPS 地址需要使用不同的来源')
  sites.set(page.host, { origin: page.origin, authorizeOrigin: ha.origin, secure: true })
}
const pending = new Map()
const sessions = new Map()
const activeHumidityChanges = new Set()
const sseClients = new Set()
const loginLifetime = 600
const sessionLifetime = 8 * 60 * 60
const loginCookie = 'household_oauth'
const sessionCookie = 'household_session'
const cameraPath = /^\/api\/cameras\/(camera\.[a-z0-9_]+)\/stream\/(master_playlist\.m3u8|playlist\.m3u8|init\.mp4|segment\/\d+(?:\.\d+)?\.m4s)$/
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
])

const memoryStore = createMemoryStore()
let lastActiveSession = null

function broadcastEvent(eventName, payload) {
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
  for (const client of sseClients) {
    if (client.destroyed) {
      sseClients.delete(client)
      continue
    }
    try {
      client.write(frame)
    } catch {
      sseClients.delete(client)
    }
  }
}

let butler
let daemon

const pluginHost = createPluginHost({
  capabilitiesProvider: () => ({
    readDevices: async ({ signal } = {}) => {
      if (daemon?.status().configured) return daemon.getSnapshot({ signal })
      if (lastActiveSession && sessions.has(lastActiveSession.id)) {
        return getDevices(lastActiveSession.session, { includeDiagnostics: true, signal })
      }
      return { updatedAt: new Date().toISOString(), devices: [] }
    },
    readDiagnostics: async (device, { signal } = {}) => {
      if (daemon?.status().configured) return daemon.getDiagnostics(device, { signal })
      if (lastActiveSession && sessions.has(lastActiveSession.id)) {
        return withHomeAssistant(lastActiveSession.session, (token) => readDeviceDiagnostics(token, device, { signal }))
      }
      return { homeAssistantLog: { status: 'unavailable', entries: [] }, vendorErrors: [] }
    },
    readMemory: () => memoryStore.listMemories(20),
    emitAlert: (alert) => daemon.emitAlert({ ...alert, runDiagnosis: false }),
  }),
  onToolsChanged: () => {
    butler?.notifyToolsChanged()
    broadcastEvent('plugins', pluginHost.status())
  },
  onCircuitBreak: ({ id, reason }) => {
    const record = memoryStore.recordPatrolEvent({
      source: 'plugin-host',
      severity: 'warning',
      title: `插件 ${id} 已自动熔断停用`,
      summary: reason,
      evidence: { pluginId: id },
    })
    broadcastEvent('patrol', record)
  },
})

butler = createResidentButler({
  memoryStore,
  getPluginTools: () => pluginHost.getAgentTools(),
  getProposalTools: () => [pluginHost.createProposalTool()],
})

daemon = createHomeAssistantDaemon({
  memoryStore,
  butler,
  onAlert: (record) => broadcastEvent('patrol', record),
  onStateChange: (eventData) => pluginHost.dispatchStateChange(eventData),
  onPatrolTick: (snapshot) => pluginHost.dispatchPatrolTick(snapshot),
})

void pluginHost.loadAllEnabled().catch(() => {})
daemon.start()

function httpsOrigin(name, value) {
  const url = value && URL.canParse(value) ? new URL(value) : null
  if (url?.protocol !== 'https:' || (value !== url.origin && value !== `${url.origin}/`)) {
    throw new Error(`${name} 必须是完整的 HTTPS 来源，只包含协议、主机和可选端口`)
  }
  return url
}

function requestSite(request) {
  const site = sites.get(request.headers.host)
  if (site?.secure && request.headers['x-forwarded-proto'] !== 'https') return null
  return site
}

function nonce() {
  return randomBytes(32).toString('base64url')
}

function cookies(request) {
  return new Map((request.headers.cookie ?? '').split(';').map((part) => part.trim().split('=', 2)))
}

function cookie(site, name, value, maxAge) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${site.secure ? '; Secure' : ''}`
}

function send(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(data))
}

function redirect(response, location, setCookies = []) {
  if (setCookies.length) response.setHeader('Set-Cookie', setCookies)
  response.writeHead(303, { Location: location })
  response.end()
}

async function revoke(session) {
  await haForm('/auth/revoke', { token: session.refreshToken })
}

function endSession(id, session) {
  sessions.delete(id)
  if (lastActiveSession?.id === id) lastActiveSession = null
  session.cameraPlayback?.abort()
  return revoke(session)
}

function sessionFor(id, site) {
  const session = sessions.get(id)
  if (!session || (site && session.site !== site)) return
  if (session.mustEndAt > Date.now()) {
    lastActiveSession = { id, session }
    return session
  }
  endSession(id, session).catch(() => {})
}

async function accessToken(session) {
  if (session.accessExpiresAt > Date.now() + 30_000) return session.accessToken
  session.refreshing ??= (async () => {
    const tokens = await haForm('/auth/token', {
      grant_type: 'refresh_token', client_id: `${session.site.origin}/`, refresh_token: session.refreshToken,
    })
    session.accessToken = tokens.access_token
    session.accessExpiresAt = Date.now() + tokens.expires_in * 1000
    return session.accessToken
  })().finally(() => { session.refreshing = undefined })
  return session.refreshing
}

async function withHomeAssistant(session, operation) {
  try {
    return await operation(await accessToken(session))
  } catch (error) {
    if (!(error instanceof HomeAssistantError) || error.status !== 401) throw error
    session.accessExpiresAt = 0
    return operation(await accessToken(session))
  }
}

function getDevices(session, options) {
  return withHomeAssistant(session, (token) => readDevices(token, options))
}

async function openDashboardCamera(session, entityId, signal) {
  const snapshot = await getDevices(session, { signal })
  const available = snapshot.devices.some((device) => device.entities.some((entity) => (
    entity.id === entityId && !['off', 'unknown', 'unavailable'].includes(entity.state)
  )))
  if (!available) throw new HomeAssistantError('摄像头暂时不可用。', 404)
  return withHomeAssistant(session, (token) => openCameraStream(token, entityId, { signal }))
}

async function respondWithCamera(request, response, session, url, entityId, file) {
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
  const fetchSite = request.headers['sec-fetch-site']
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return send(response, 403, { error: '实时画面只能从家庭管家打开。' })
  }
  session.cameraPlayback ??= new AbortController()
  session.cameraStreams ??= new Map()
  const disconnected = new AbortController()
  response.once('close', () => disconnected.abort())
  const signal = AbortSignal.any([session.cameraPlayback.signal, disconnected.signal, AbortSignal.timeout(25_000)])
  if (file === 'master_playlist.m3u8') {
    const opening = openDashboardCamera(session, entityId, signal).catch((error) => {
      if (session.cameraStreams.get(entityId) === opening) session.cameraStreams.delete(entityId)
      throw error
    })
    session.cameraStreams.set(entityId, opening)
  }
  const path = await session.cameraStreams.get(entityId)
  if (!path) return send(response, 404, { error: '请先打开实时画面。' })
  const source = new URL(`${path}${file}`, haOrigin)
  if (file === 'playlist.m3u8') {
    for (const key of ['_HLS_msn', '_HLS_part']) {
      const value = url.searchParams.get(key)
      if (/^\d{1,15}$/.test(value ?? '')) source.searchParams.set(key, value)
    }
  }

  let upstream
  try {
    upstream = await fetch(source, { redirect: 'error', signal })
  } catch {
    throw new HomeAssistantError('Home Assistant 的视频连接已中断。')
  }
  const type = file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl'
    : file === 'init.mp4' ? 'video/mp4' : 'video/iso.segment'
  if (!upstream.ok || !upstream.body) {
    upstream.body?.cancel().catch(() => {})
    return send(response, upstream.status >= 400 ? upstream.status : 502, { error: '暂时无法读取实时画面。' })
  }
  response.writeHead(200, { 'Content-Type': type })
  await pipeline(upstream.body, response)
}

async function setHumidity(session, entityId, humidity, options) {
  if (activeHumidityChanges.has(entityId)) {
    throw new HomeAssistantError('这台设备正在调整目标湿度。', 409)
  }
  activeHumidityChanges.add(entityId)
  try {
    return await withHomeAssistant(session, (token) => setTargetHumidity(token, entityId, humidity, options))
  } finally {
    activeHumidityChanges.delete(entityId)
  }
}

function startLogin(response, site) {
  if (pending.size >= 64) pending.delete(pending.keys().next().value)
  const state = nonce()
  const browserId = nonce()
  const verifier = nonce()
  pending.set(state, { site, browserId, verifier, expiresAt: Date.now() + loginLifetime * 1000 })
  const authorize = new URL('/auth/authorize', site.authorizeOrigin)
  authorize.search = new URLSearchParams({
    client_id: `${site.origin}/`,
    redirect_uri: `${site.origin}/auth/callback`,
    state,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  })
  redirect(response, authorize.href, [cookie(site, loginCookie, browserId, loginLifetime)])
}

async function finishLogin(response, query, browserCookies, site) {
  const state = query.get('state')
  const attempt = pending.get(state)
  const clearAttempt = cookie(site, loginCookie, '', 0)
  if (!attempt || attempt.site !== site || attempt.expiresAt < Date.now() || attempt.browserId !== browserCookies.get(loginCookie)) {
    redirect(response, '/?auth=failed', [clearAttempt])
    return
  }
  pending.delete(state)
  const code = query.get('code')
  if (!code) {
    redirect(response, '/?auth=denied', [clearAttempt])
    return
  }

  try {
    const tokens = await haForm('/auth/token', {
      grant_type: 'authorization_code', client_id: `${site.origin}/`, code, code_verifier: attempt.verifier,
    })
    if (!tokens.access_token || !tokens.refresh_token || !Number.isFinite(tokens.expires_in)) {
      throw new Error('Home Assistant 返回了不完整的授权信息')
    }
    const id = nonce()
    const previousId = browserCookies.get(sessionCookie)
    const previous = sessionFor(previousId, site)
    if (previous) endSession(previousId, previous).catch(() => {})
    const session = {
      site,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      accessExpiresAt: Date.now() + tokens.expires_in * 1000,
      mustEndAt: Date.now() + sessionLifetime * 1000,
    }
    sessions.set(id, session)
    lastActiveSession = { id, session }
    redirect(response, '/', [clearAttempt, cookie(site, sessionCookie, id, sessionLifetime)])
  } catch {
    redirect(response, '/?auth=failed', [clearAttempt])
  }
}

async function body(request, maxBytes = 8192) {
  const type = request.headers['content-type']?.split(';')[0].trim()
  if (type !== 'application/json') throw new HomeAssistantError('请求必须使用 JSON。', 415)
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxBytes) throw new HomeAssistantError('消息太长，请缩短后再试。', 413)
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new HomeAssistantError('无法读取这条消息。', 400)
  }
}

async function respondToChat(request, response, session) {
  const input = await body(request)
  const message = typeof input?.message === 'string' ? input.message.trim() : ''
  if (!message || message.length > 2000) return send(response, 400, { error: '请输入 1 到 2,000 字的消息。' })
  if (input.thinking !== undefined && typeof input.thinking !== 'boolean') {
    return send(response, 400, { error: '思考模式必须为开启或关闭。' })
  }
  const mode = input.mode
  if (mode !== undefined && mode !== 'steer' && mode !== 'followUp') {
    return send(response, 400, { error: '无效的消息插入模式。' })
  }
  const thinking = input.thinking === true
  const stream = !mode && thinking && request.headers.accept?.split(',').some((part) => part.trim() === 'application/x-ndjson')
  const writeEvent = (event) => {
    if (response.destroyed) return
    if (!response.headersSent) {
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' })
    }
    response.write(`${JSON.stringify(event)}\n`)
  }
  try {
    let snapshot
    const result = await butler.send({
      message,
      thinking,
      mode,
      onReasoning: stream ? (text) => writeEvent({ type: 'reasoning', text }) : undefined,
      getDevices: () => (snapshot ??= getDevices(session, { includeDiagnostics: true })),
      getDiagnostics: (device, options) => withHomeAssistant(session, (token) => readDeviceDiagnostics(token, device, options)),
      setHumidity: async (entityId, humidity, options) => {
        try {
          return await setHumidity(session, entityId, humidity, options)
        } finally {
          snapshot = undefined
        }
      },
      setWaterDispenserPreset: async (device, preset, options) => {
        try {
          return await withHomeAssistant(session, (token) => setWaterDispenserPreset(token, device.id, preset, options))
        } finally {
          snapshot = undefined
        }
      },
    })
    if (result.queued) {
      return send(response, 202, result)
    }
    if (stream) writeEvent({ type: 'result', ...result })
    else if (!response.destroyed) send(response, 200, result)
  } catch (error) {
    if (!response.headersSent) throw error
    writeEvent({ type: 'error', ...errorResponse(error) })
  } finally {
    if (stream && response.headersSent && !response.destroyed) response.end()
  }
}

function respondWithEvents(request, response) {
  response.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store',
    Connection: 'keep-alive',
  })
  response.write(`event: ready\ndata: ${JSON.stringify({ daemon: daemon.status(), plugins: pluginHost.status() })}\n\n`)
  sseClients.add(response)
  const heartbeat = setInterval(() => {
    if (response.destroyed) return
    response.write(': keepalive\n\n')
  }, 25_000)
  heartbeat.unref()
  const cleanup = () => {
    clearInterval(heartbeat)
    sseClients.delete(response)
  }
  request.once('close', cleanup)
  response.once('close', cleanup)
}

async function handlePluginAction(request, response) {
  const input = await body(request)
  const id = typeof input?.id === 'string' ? input.id.trim() : ''
  const action = input?.action
  try {
    if (action === 'approve') await pluginHost.approveDraft(id)
    else if (action === 'disable') await pluginHost.disablePlugin(id)
    else if (action === 'enable') await pluginHost.enablePlugin(id)
    else if (action === 'delete') await pluginHost.deletePlugin(id)
    else return send(response, 400, { error: '不支持的插件操作。' })
    const plugins = await pluginHost.listPlugins()
    return send(response, 200, { ok: true, plugins })
  } catch (error) {
    return send(response, 400, { error: error.message || '插件操作失败。' })
  }
}

async function route(request, response, site) {
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('Referrer-Policy', 'no-referrer')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  response.setHeader('Content-Security-Policy', "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
  if (!site) return send(response, 421, { error: '请通过家庭管家配置的访问地址打开页面。' })
  const method = request.method
  const url = new URL(request.url, site.origin)
  if (url.origin !== site.origin) return send(response, 400, { error: '无效的家庭管家请求。' })
  if (method === 'POST' && request.headers.origin !== site.origin) return send(response, 403, { error: '请求必须来自家庭管家页面。' })

  if (method === 'GET' || method === 'HEAD') {
    if (url.pathname === '/vendor/hls.js') {
      let content
      try {
        content = await readFile(new URL(import.meta.resolve('hls.js/dist/hls.light.min.mjs')))
      } catch (error) {
        if (!['ERR_MODULE_NOT_FOUND', 'ENOENT'].includes(error.code)) throw error
        return send(response, 503, { error: '请先安装家庭管家的播放器依赖。' })
      }
      response.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' })
      response.end(method === 'HEAD' ? undefined : content)
      return
    }
    const asset = assets.get(url.pathname)
    if (asset) {
      const [name, contentType] = asset
      const content = await readFile(new URL(`./public/${name}`, import.meta.url))
      response.writeHead(200, { 'Content-Type': contentType })
      response.end(method === 'HEAD' ? undefined : content)
      return
    }
  }

  const browserCookies = cookies(request)
  const id = browserCookies.get(sessionCookie)
  const session = sessionFor(id, site)
  if (method === 'GET') {
    if (url.pathname === '/api/health') return send(response, 200, { service: 'household-dashboard', status: 'ok' })
    if (url.pathname === '/auth/login') return session ? redirect(response, '/') : startLogin(response, site)
    if (url.pathname === '/auth/callback') return finishLogin(response, url.searchParams, browserCookies, site)
    if (url.pathname === '/api/session') {
      return send(response, 200, {
        authenticated: Boolean(session),
        ...agentStatus(),
        butler: butler.status(),
        daemon: daemon.status(),
        plugins: pluginHost.status(),
      })
    }
    if (url.pathname === '/api/devices' && session) return send(response, 200, await getDevices(session))
    if (url.pathname === '/api/chat/history' && session) {
      return send(response, 200, { turns: butler.history(24), memories: memoryStore.listMemories(20) })
    }
    if (url.pathname === '/api/patrol' && session) {
      return send(response, 200, { events: memoryStore.listPatrolEvents({ limit: 30 }), daemon: daemon.status() })
    }
    if (url.pathname === '/api/plugins' && session) {
      return send(response, 200, { plugins: await pluginHost.listPlugins() })
    }
    if (url.pathname === '/api/events' && session) {
      return respondWithEvents(request, response)
    }
    const camera = cameraPath.exec(url.pathname)
    if (camera) {
      if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
      return respondWithCamera(request, response, session, url, camera[1], camera[2])
    }
  }
  if (method === 'POST' && url.pathname === '/api/logout') {
    response.setHeader('Set-Cookie', cookie(site, sessionCookie, '', 0))
    if (session) await endSession(id, session)
    return send(response, 200, { ok: true })
  }
  if (method === 'POST' && url.pathname === '/api/chat' && session) return respondToChat(request, response, session)
  if (method === 'POST' && url.pathname === '/api/patrol/ack' && session) {
    const input = await body(request)
    return send(response, 200, { ok: memoryStore.acknowledgePatrolEvent(input?.id) })
  }
  if (method === 'POST' && url.pathname === '/api/plugins/action' && session) {
    return handlePluginAction(request, response)
  }
  if ([
    '/api/devices', '/api/chat', '/api/chat/history', '/api/patrol',
    '/api/patrol/ack', '/api/plugins', '/api/plugins/action', '/api/events',
  ].includes(url.pathname) && !session) {
    return send(response, 401, { error: '请先连接 Home Assistant。' })
  }
  return send(response, 404, { error: '这个页面不存在。' })
}

function errorResponse(error) {
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500
  return { status, error: status === 500 ? '家庭管家暂时无法处理这个请求。' : error.message }
}

const server = createServer((request, response) => {
  const site = requestSite(request)
  route(request, response, site).catch((error) => {
    if (response.headersSent || response.destroyed) return
    const { status, error: message } = errorResponse(error)
    if (status === 401 && site) {
      const id = cookies(request).get(sessionCookie)
      const session = sessionFor(id, site)
      if (session) endSession(id, session).catch(() => {})
      response.setHeader('Set-Cookie', cookie(site, sessionCookie, '', 0))
    }
    send(response, status, { error: message })
  })
})

setInterval(() => {
  for (const [state, attempt] of pending) if (attempt.expiresAt < Date.now()) pending.delete(state)
  for (const id of sessions.keys()) sessionFor(id)
}, 30_000).unref()

function stop() {
  server.close()
  daemon.stop()
  for (const client of sseClients) client.end()
  sseClients.clear()
  Promise.allSettled([
    pluginHost.disposeAll(),
    ...[...sessions].map(([id, session]) => endSession(id, session)),
  ]).then(() => {
    memoryStore.close()
    process.exit(0)
  })
}
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
server.listen(port, host, () => console.log(`家庭管家 ${origin}/`))
