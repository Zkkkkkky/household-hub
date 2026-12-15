import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { pipeline } from 'node:stream/promises'
import { agentStatus, classifyControlTargets, resolveAgentConfig, sanitizeControlParams } from './agent.mjs'
import { WebSocketServer } from 'ws'
import { createOmniRealtime } from './aliyun-voice.mjs'
import { createOmniVision } from './aliyun-vision.mjs'
import { knownVoice, omniVoices, selectedVoice, serveVoicePreview } from './omni-voices.mjs'
import { executeDeviceControl, matchesReadback } from './dashboard-control.mjs'
import { createHomeAssistantDaemon } from './ha-daemon.mjs'
import { createHabitEvents, memberKey } from './habit-events.mjs'
import { confirmationText, reviewControl } from './proactive-butler.mjs'
import { callHomeAssistantService, haForm, haOrigin, HomeAssistantError, openCameraStream, readCurrentMember, readDeviceDiagnostics, readDevices, setTargetHumidity, setWaterDispenserPreset } from './home-assistant.mjs'
import { startLanAccess } from './lan-access.mjs'
import { createMemoryStore } from './memory-store.mjs'
import { createPersonaStore } from './persona.mjs'
import { createPluginHost } from './plugin-host.mjs'
import { createResidentButler } from './resident-butler.mjs'
import { streamRobotVideo } from './robot-video.mjs'
import { streamCompatibleCamera } from './camera-playback.mjs'
import { cameraFrames } from './camera-frames.mjs'
import { cameraRequest, cameraTool, inspectCamera } from './camera-inspection.mjs'
import { createScheduler } from './scheduler.mjs'
import { createSelfInspectTools } from './self-inspect.mjs'
import { createSkillRegistry } from './skill-loader.mjs'
import { createVoiceInput } from './voice.mjs'
import { createVoiceMemory } from './voice-memory.mjs'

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
const activeEntityControls = new Set()
const activeDecisions = new Set()
const sseClients = new Set()
const loginLifetime = 600
const sessionLifetime = 8 * 60 * 60
const loginCookie = 'household_oauth'
const sessionCookie = 'household_session'
const cameraPath = /^\/api\/cameras\/(camera\.[a-z0-9_]+)\/stream\/(live\.mjpeg|master_playlist\.m3u8|playlist\.m3u8|init\.mp4|segment\/\d+(?:\.\d+)?\.m4s)$/
const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/capabilities.js', ['capabilities.js', 'text/javascript; charset=utf-8']],
  ['/memory.js', ['memory.js', 'text/javascript; charset=utf-8']],
  ['/memory.css', ['memory.css', 'text/css; charset=utf-8']],
  ['/persona.js', ['persona.js', 'text/javascript; charset=utf-8']],
  ['/persona.css', ['persona.css', 'text/css; charset=utf-8']],
  ['/proactive.js', ['proactive.js', 'text/javascript; charset=utf-8']],
  ['/proactive.css', ['proactive.css', 'text/css; charset=utf-8']],
  ['/omni.js', ['omni.js', 'text/javascript; charset=utf-8']],
  ['/vision.js', ['vision.js', 'text/javascript; charset=utf-8']],
  ['/omni-picker.js', ['omni-picker.js', 'text/javascript; charset=utf-8']],
  ['/omni-audio.js', ['omni-audio.js', 'text/javascript; charset=utf-8']],
  ['/omni-capture.js', ['omni-capture.js', 'text/javascript; charset=utf-8']],
  ['/voice.js', ['voice.js', 'text/javascript; charset=utf-8']],
  ['/voice-capture.js', ['voice-capture.js', 'text/javascript; charset=utf-8']],
  ['/robot-video.js', ['robot-video.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
])

const memoryStore = createMemoryStore()
const personas = createPersonaStore(process.env.HOUSEHOLD_PERSONA_DIR?.trim() || (memoryStore.dbPath === ':memory:' ? null : undefined))
const habits = createHabitEvents(memoryStore.manager)
const memberAgents = new Map()
const voiceInput = createVoiceInput()
const omni = createOmniRealtime({ getPersona: personas.current })
const vision = createOmniVision({ getPersona: personas.current })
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
let scheduler

const skillRegistry = createSkillRegistry()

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
    for (const agent of memberAgents.values()) agent.notifyToolsChanged()
    broadcastEvent('plugins', pluginHost.status())
  },
  onCircuitBreak: ({ id, reason }) => {
    const record = memoryStore.recordPatrolEvent({
      source: 'plugin-host',
      kind: 'patrol',
      severity: 'warning',
      title: `插件 ${id} 已自动熔断停用`,
      summary: reason,
      evidence: { pluginId: id },
    })
    broadcastEvent('patrol', record)
  },
})

async function buildRuntimeSummary(current, sessionKey) {
  let agentInfo = { configured: false }
  try {
    const cfg = resolveAgentConfig()
    if (cfg) {
      agentInfo = {
        configured: true,
        runtime: 'pi',
        provider: cfg.provider,
        api: cfg.api,
        model: cfg.model,
        baseUrlHost: new URL(cfg.baseUrl).host,
      }
    }
  } catch {
    agentInfo = { configured: false, invalidConfig: true }
  }
  const plugins = await pluginHost.listPlugins().catch(() => [])
  return {
    checkedAt: new Date().toISOString(),
    nodeVersion: process.version,
    agent: agentInfo,
    vision: { configured: vision.configured, model: omni.model, modes: ['对话中按需查看单帧', '通话中手动持续共享'] },
    voice: {
      configured: voiceInput.configured(), recognition: 'SenseVoice INT8 (local)', playback: 'browser local Chinese voice',
      realtime: { configured: omni.configured, model: omni.model },
    },
    butler: current.status(),
    daemon: daemon.status(),
    scheduler: scheduler.status(),
    skills: skillRegistry.listSkills().map(({ id, name, source }) => ({ id, name, source })),
    plugins: plugins.map(({ id, name, kind, status, meta }) => ({
      id,
      name,
      kind,
      status,
      ...(meta?.disabledReason ? { disabledReason: meta.disabledReason } : {}),
    })),
    memoryStats: memoryStore.stats(sessionKey),
    activeTools: current.listActiveToolNames(),
  }
}

function makeButler(sessionKey, memberMemory = null, store = memoryStore) {
  const current = createResidentButler({
    getPersona: personas.current,
    cameraConfigured: vision.configured,
    memoryStore: store,
    sessionKey,
    memberMemory,
    getPluginTools: () => pluginHost.getAgentTools(),
    getProposalTools: () => [pluginHost.createProposalTool()],
    getSelfInspectTools: (recordTool) => createSelfInspectTools({
      getRuntimeSummary: () => buildRuntimeSummary(current, sessionKey),
      memoryStore,
      recordTool,
    }),
    getSkillTools: (recordTool) => skillRegistry.createSkillTools(recordTool),
    getSkillPromptSummary: () => skillRegistry.promptSummary(),
    getScheduleTools: (recordTool) => scheduler.createScheduleTools(recordTool),
  })
  return current
}

// Patrol, schedules and plugins retain a separate, household-only context.
butler = makeButler('household')

async function memberContext(session) {
  session.identifying ??= withHomeAssistant(session, readCurrentMember)
    .finally(() => { session.identifying = undefined })
  let identity
  try {
    identity = await session.identifying
  } catch (error) {
    if (error.status === 401) throw error
  }
  if (session.ended || session.mustEndAt <= Date.now()) throw new HomeAssistantError('请重新连接。', 401)
  if (!identity) {
    // Never fall back to a shared transcript when HA cannot identify the user.
    session.ephemeral ??= makeButler('guest', null, null)
    return { chat: session.ephemeral, memory: null }
  }
  const owner = memberKey(identity.id)
  if (session.owner && session.owner !== owner) {
    throw new HomeAssistantError('家庭成员已变更，请重新连接。', 401)
  }
  session.owner = owner
  session.ephemeral = null
  const memory = memoryStore.manager.forMember(owner, identity.isAdmin)
  if (!memberAgents.has(owner)) memberAgents.set(owner, makeButler(owner, memory))
  return { chat: memberAgents.get(owner), memory, isAdmin: identity.isAdmin }
}

daemon = createHomeAssistantDaemon({
  memoryStore,
  butler,
  onAlert: (record) => broadcastEvent('patrol', record),
  onStateChange: (eventData, { cachedSnapshot }) => {
    try { habits.onStateChange(eventData, cachedSnapshot) }
    catch { console.warn('本次家庭习惯学习未完成。') }
    return pluginHost.dispatchStateChange(eventData)
  },
  onPatrolTick: (snapshot) => {
    updateReports(snapshot)
    return pluginHost.dispatchPatrolTick(snapshot)
  },
})

scheduler = createScheduler({
  memoryStore,
  butler,
  daemon,
  onReminder: (record) => broadcastEvent('reminder', record),
  onPatrol: (record) => broadcastEvent('patrol', record),
  onPendingAction: (record) => broadcastEvent('pending_action', record),
  onScheduleChanged: (record) => broadcastEvent('schedule_updated', record),
})

void pluginHost.loadAllEnabled().catch(() => {})
daemon.start()
scheduler.start()
updateReports()
const reportTimer = setInterval(updateReports, 5 * 60_000)
reportTimer.unref()

function updateReports(snapshot) {
  try { memoryStore.reports.tick(snapshot) }
  catch { console.warn('家庭简报暂时无法更新。') }
}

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

function cookies(request, site) {
  const values = new Map((request.headers.cookie ?? '').split(';').map((part) => part.trim().split('=', 2)))
  return { get: name => values.get((site.cookiePrefix ?? '') + name) }
}

function cookie(site, name, value, maxAge) {
  return `${site.cookiePrefix ?? ''}${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${site.secure ? '; Secure' : ''}`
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

async function endSession(id, session) {
  sessions.delete(id)
  session.ended = true
  if (session.owner && ![...sessions.values()].some(other => other.owner === session.owner)) {
    memberAgents.delete(session.owner)
  }
  session.omni?.stop('登录已结束。', 4001)
  if (lastActiveSession?.id === id) lastActiveSession = null
  session.cameraPlayback?.abort()
  // Keep the user's access token valid until the robot camera has stopped.
  await session.robotVideo?.catch(() => {})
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

async function accessToken(session, minimumLifetime = 30_000) {
  if (session.accessExpiresAt > Date.now() + minimumLifetime) return session.accessToken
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

// Re-read this member's registry on each explicit start, never the daemon cache.
async function* visionFrames(session, entityId, signal, snapshot) {
  signal.throwIfAborted()
  snapshot ??= await getDevices(session, { signal })
  const token = await accessToken(session, 6 * 60_000)
  signal.throwIfAborted()
  yield* cameraFrames(token, snapshot, entityId, signal)
}

async function viewOnce(session, context, question, interrupted) {
  if (session.looking) throw new HomeAssistantError('管家正在看图，请稍后再试。', 409)
  if (session.ended) throw new HomeAssistantError('登录已结束，请重新连接。', 401)
  session.cameraPlayback ??= new AbortController()
  const signal = AbortSignal.any([
    interrupted, session.cameraPlayback.signal,
    AbortSignal.timeout(Math.max(0, session.mustEndAt - Date.now())),
  ])
  session.looking = true
  try {
    signal.throwIfAborted()
    const snapshot = await getDevices(session, { signal })
    return await inspectCamera(context, question, {
      snapshot, signal, ask: vision.ask,
      frames: entityId => visionFrames(session, entityId, signal, snapshot),
    })
  } catch (error) {
    if (signal.aborted && !interrupted.aborted) throw new HomeAssistantError('登录已结束，请重新连接。', 401)
    throw error
  } finally {
    session.looking = false
  }
}

async function viewFromChat(response, session, question) {
  const disconnected = new AbortController()
  response.once('close', () => disconnected.abort())
  if (response.destroyed) disconnected.abort()
  const { answer, label } = await viewOnce(session, session, question, disconnected.signal)
  return { answer, tools: [cameraTool.name], ...(label && { cameraLabel: label }) }
}

async function respondWithVision(request, response, session) {
  const input = await body(request)
  if (response.destroyed) return
  if (input?.sessionStamp !== session.sessionStamp || session.ended) {
    return send(response, 401, { error: '登录已切换，请刷新页面。' })
  }
  const { entityId } = input
  const message = typeof input.message === 'string' ? input.message.trim() : ''
  if (!message || message.length > 1000 || typeof entityId !== 'string' || !/^camera\.[a-z0-9_]{1,248}$/.test(entityId) ||
      Object.keys(input).some(key => !['message', 'entityId', 'sessionStamp'].includes(key))) {
    return send(response, 400, { error: '请选择摄像头并提供不超过 1,000 字的问题。' })
  }
  const { answer } = await viewFromChat(response, session, { message, entityId })
  if (!response.destroyed) send(response, 200, { answer })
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
  const playback = [session.cameraPlayback.signal, disconnected.signal]
  if (file === 'live.mjpeg') {
    if (url.search) return send(response, 400, { error: '无效的摄像头请求。' })
    const active = AbortSignal.any([...playback, AbortSignal.timeout(Math.max(0, session.mustEndAt - Date.now()))])
    const snapshot = await getDevices(session, { signal: active })
    return withHomeAssistant(session, token => streamCompatibleCamera(token, snapshot, entityId, response, active))
  }
  const signal = AbortSignal.any([...playback, AbortSignal.timeout(34_000)])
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

async function respondWithRobotVideo(response, session, vacuumId) {
  if (session.robotVideo) throw new HomeAssistantError('请先关闭当前的机器人视频。', 409)
  session.cameraPlayback ??= new AbortController()
  const disconnected = new AbortController()
  response.once('close', () => disconnected.abort())
  const signal = AbortSignal.any([
    disconnected.signal, session.cameraPlayback.signal,
    AbortSignal.timeout(Math.max(0, Math.min(300_000, session.mustEndAt - Date.now()))),
  ])
  // Keep the camera action outside the generic service and automatic retry paths.
  session.robotVideo = withControlLock(vacuumId, async () => {
    const token = await accessToken(session, 360_000)
    await streamRobotVideo(token, vacuumId, response, signal)
  })
  try {
    await session.robotVideo
  } finally {
    delete session.robotVideo
  }
}

async function withControlLock(lockKey, operation) {
  if (activeEntityControls.has(lockKey)) {
    throw new HomeAssistantError('这台设备正在执行控制操作，请稍候。', 409)
  }
  activeEntityControls.add(lockKey)
  try {
    return await operation()
  } finally {
    activeEntityControls.delete(lockKey)
  }
}

function controlRuntime(session, member) {
  return {
    setHumidity: (id, humidity, options) => withControlLock(id, () => {
      habits.noteCommand(id)
      return withHomeAssistant(session, (token) => setTargetHumidity(token, id, humidity, options))
    }),
    setWaterPreset: (deviceId, preset, options) => withControlLock(`water:${deviceId}`, () =>
      withHomeAssistant(session, (token) => setWaterDispenserPreset(token, deviceId, preset, options))),
    callService: (request, options) => withControlLock(request.entityId, () => {
      habits.noteCommand(request.entityId)
      return withHomeAssistant(session, (token) => callHomeAssistantService(token, request, options))
    }),
    createPendingAction: (input) => {
      const record = memoryStore.createPendingAction(input)
      broadcastEvent('pending_action', record)
      return record
    },
    recordAudit(entry) {
      const audit = memoryStore.recordActionAudit(entry)
      if (audit.outcomeStatus !== 'updated' || audit.source === 'schedule_approved' || member === null) return
      // Learning is optional. A failed observation must never cause a device retry.
      const record = memory => {
        if (!session.ended && session.mustEndAt > Date.now()) memory?.observe(audit)
      }
      try {
        if (member) record(member)
        else void memberContext(session).then(({ memory }) => record(memory)).catch(() => {})
      } catch { console.warn('本次个人习惯学习未完成。') }
    },
  }
}

async function handleDeviceControl(request, response, session) {
  const input = await body(request, 2048)
  const snapshot = await getDevices(session)
  const result = await executeDeviceControl(snapshot, input, controlRuntime(session))
  return send(response, result.status === 'pending_confirmation' ? 202 : 200, result)
}

async function handleProactive(request, response, session) {
  const post = request.method === 'POST'
  const input = post ? await body(request, 2048) : null
  if (post && input?.sessionStamp !== session.sessionStamp) {
    return send(response, 401, { error: '登录已切换，请刷新页面。' })
  }
  const { memory } = await memberContext(session)
  if (!memory) return send(response, 503, { error: '暂时无法确认家庭成员身份。' })
  const context = { session, memory, store: memoryStore }
  const getSnapshot = () => getDevices(session, { signal: AbortSignal.timeout(12_000) })
  if (post) {
    const controls = controlRuntime(session, null)
    const result = await memoryStore.proactive.respond({
      ...context, scheduler, getSnapshot,
      apply: (snapshot, command) => executeDeviceControl(snapshot, command, {
        ...controls, recordAudit: entry => controls.recordAudit({ ...entry, source: 'suggestion' }),
      }),
    }, input)
    return send(response, 200, result)
  }
  let snapshot = null
  try { snapshot = await getSnapshot() }
  catch (error) { if (error.status === 401) throw error }
  if (session.ended || session.mustEndAt <= Date.now()) return send(response, 401, { error: '请重新连接。' })
  return send(response, 200, memoryStore.proactive.list({ ...context, snapshot }))
}

function startLogin(response, site, destination) {
  if (pending.size >= 64) pending.delete(pending.keys().next().value)
  const state = nonce()
  const browserId = nonce()
  const verifier = nonce()
  pending.set(state, { site, browserId, verifier, destination, expiresAt: Date.now() + loginLifetime * 1000 })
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
      sessionStamp: nonce(),
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      accessExpiresAt: Date.now() + tokens.expires_in * 1000,
      mustEndAt: Date.now() + sessionLifetime * 1000,
    }
    sessions.set(id, session)
    lastActiveSession = { id, session }
    redirect(response, attempt.destination, [clearAttempt, cookie(site, sessionCookie, id, sessionLifetime)])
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

async function respondToChat(request, response, session, site, url) {
  const input = await body(request)
  if (input?.sessionStamp !== undefined && input.sessionStamp !== session.sessionStamp) {
    return send(response, 401, { error: '登录已切换，请刷新页面。' })
  }
  const message = typeof input?.message === 'string' ? input.message.trim() : ''
  if (!message || message.length > 2000) return send(response, 400, { error: '请输入 1 到 2,000 字的消息。' })
  if (input.thinking !== undefined && typeof input.thinking !== 'boolean') {
    return send(response, 400, { error: '思考模式必须为开启或关闭。' })
  }
  const mode = input.mode
  if (mode !== undefined && mode !== 'steer' && mode !== 'followUp') {
    return send(response, 400, { error: '无效的消息插入模式。' })
  }
  const question = !mode && cameraRequest(session, message)
  const secure = site.secure || site.origin === origin
  const samePage = !url.search && (!request.headers['sec-fetch-site'] || request.headers['sec-fetch-site'] === 'same-origin')
  const canInspect = secure && samePage && vision.configured && input.sessionStamp === session.sessionStamp
  // Clear requests can go straight to Qwen, even with no text model. For
  // ambiguous wording the resident can elect the same zero-argument tool.
  if (question?.intent === 'direct') {
    if (!secure || !samePage) return send(response, 403, { error: '请通过 HTTPS 或本机回环地址的家庭管家对话页看图。' })
    if (!vision.configured) return send(response, 503, { error: '请先配置阿里云百炼。' })
    if (!canInspect) return send(response, 401, { error: '登录已切换，请刷新页面。' })
    const result = await viewFromChat(response, session, question)
    if (!response.destroyed) send(response, 200, result)
    return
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
    const { chat, memory } = await memberContext(session)
    const controls = controlRuntime(session, memory)
    const result = await chat.send({
      message,
      thinking,
      mode,
      inspectCamera: canInspect && question ? () => viewFromChat(response, session, question) : undefined,
      onReasoning: stream ? (text) => writeEvent({ type: 'reasoning', text }) : undefined,
      getDevices: () => (snapshot ??= getDevices(session, { includeDiagnostics: true })),
      getDiagnostics: (device, options) => withHomeAssistant(session, (token) => readDeviceDiagnostics(token, device, options)),
      setHumidity: async (entityId, humidity, options) => {
        try {
          return await controls.setHumidity(entityId, humidity, options)
        } finally {
          snapshot = undefined
        }
      },
      setWaterDispenserPreset: async (device, preset, options) => {
        try {
          return await controls.setWaterPreset(device.id, preset, options)
        } finally {
          snapshot = undefined
        }
      },
      callService: async (serviceReq, options) => {
        try {
          return await controls.callService(serviceReq, options)
        } finally {
          snapshot = undefined
        }
      },
      createPendingAction: controls.createPendingAction,
      recordAudit: controls.recordAudit,
    })
    if (result.historyChanged) stopOutdatedCalls()
    if (result.queued) {
      return send(response, 202, result)
    }
    if (!memory && !result.tools?.includes(cameraTool.name)) result.memoryWarning = '暂时无法确认家庭成员身份，本次仅使用临时对话，未读取或写入记忆。'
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
  response.write(`event: ready\ndata: ${JSON.stringify({
    daemon: daemon.status(),
    plugins: pluginHost.status(),
    scheduler: scheduler.status(),
    skills: skillRegistry.status(),
  })}\n\n`)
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

async function handleScheduleCreate(request, response) {
  const input = await body(request)
  try {
    const schedule = scheduler.createSchedule({
      title: input?.title,
      taskType: input?.taskType || 'reminder',
      scheduleKind: input?.scheduleKind,
      scheduleExpr: input?.scheduleExpr,
      delayMinutes: input?.delayMinutes,
      timezone: input?.timezone,
      payload: input?.payload ?? { message: input?.message || input?.title },
    })
    return send(response, 200, { ok: true, schedule, schedules: memoryStore.listSchedules(50) })
  } catch (error) {
    return send(response, 400, { error: error.message || '创建定时任务失败。' })
  }
}

async function handleScheduleAction(request, response) {
  const input = await body(request)
  const id = Number(input?.id)
  const action = input?.action
  try {
    if (action === 'enable') scheduler.toggleSchedule(id, true)
    else if (action === 'disable') scheduler.toggleSchedule(id, false)
    else if (action === 'delete') scheduler.deleteSchedule(id)
    else if (action === 'run_now') await scheduler.runNow(id)
    else return send(response, 400, { error: '不支持的定时任务操作。' })
    return send(response, 200, { ok: true, schedules: memoryStore.listSchedules(50) })
  } catch (error) {
    return send(response, 400, { error: error.message || '定时任务操作失败。' })
  }
}

async function handlePendingActionDecision(request, response, session) {
  const input = await body(request)
  const id = typeof input?.id === 'string' ? input.id.trim() : ''
  const decision = input?.decision
  if (!id || (decision !== 'approve' && decision !== 'reject')) {
    return send(response, 400, { error: '请提供有效的待确认操作 ID 与审批结果。' })
  }
  memoryStore.expirePendingActions()
  const record = memoryStore.getPendingAction(id)
  if (!record) return send(response, 404, { error: '未找到对应的待确认操作。' })
  if (activeDecisions.has(id)) return send(response, 409, { error: '操作正在执行，请勿重复批准。' })
  if (record.status !== 'pending') {
    return send(response, 409, { error: `该操作当前状态为 ${record.status}，无法重复处理。` })
  }

  if (decision === 'reject') {
    const updated = memoryStore.decidePendingAction(id, { status: 'rejected', result: { cancelledByUser: true } })
    broadcastEvent('pending_action', updated)
    return send(response, 200, { ok: true, action: updated, pending: memoryStore.listPendingActions() })
  }

  activeDecisions.add(id)
  try {
    const snapshot = await getDevices(session)
    memoryStore.expirePendingActions()
    if (memoryStore.getPendingAction(id)?.status !== 'pending') return send(response, 409, { error: '该操作已过期。' })
    const updated = await executeApprovedActions(record, snapshot, controlRuntime(session))
    broadcastEvent('pending_action', updated)
    return send(response, 200, { ok: true, action: updated, pending: memoryStore.listPendingActions() })
  } finally {
    activeDecisions.delete(id)
  }
}

async function executeApprovedActions(record, snapshot, runtime) {
  const results = []
  const source = record.source === 'schedule' ? 'schedule_approved' : record.source === 'omni' ? 'omni_approved' : 'chat_approved'
  let failures = 0
  for (const item of record.actions) {
    const scheduledControl = record.source === 'schedule' && item.via === 'dashboard'
    try {
      if (record.source === 'dashboard' || scheduledControl) {
        const input = {
          deviceId: item.deviceId, entityId: item.entityId, action: item.service, params: item.data,
        }
        if (scheduledControl) {
          const { request, label } = reviewControl(snapshot, input, true)
          if (record.actions.length !== 1 || record.summary !== confirmationText(label) ||
              request.domain !== item.domain || request.deviceName !== item.deviceName || request.room !== item.room) {
            throw new HomeAssistantError('设备信息已变化，请重新核对定时规则。', 409)
          }
        }
        const controls = scheduledControl
          ? { ...runtime, recordAudit: entry => runtime.recordAudit({ ...entry, source }) } : runtime
        const outcome = await executeDeviceControl(snapshot, input, controls, { approved: true })
        results.push({ entityId: item.entityId, ...outcome })
        continue
      }
      const { entityId, domain, service, data = {} } = item
      const check = classifyControlTargets(snapshot, { entityId, domain, action: service })
      if (!entityId || check.status !== 'ready' || check.targets[0].domain !== domain ||
          check.targets[0].state === 'unavailable' || service !== service.trim()) {
        throw new HomeAssistantError('当前设备不支持这项操作。', 403)
      }
      const params = sanitizeControlParams(domain, service, data)
      if (Object.keys(data).some((key) => !Object.hasOwn(params, key))) {
        throw new HomeAssistantError('待确认的操作含不支持的参数。', 400)
      }
      const command = { domain, service, entityId, data: params }
      const outcome = await runtime.callService(command)
      const status = matchesReadback(command, outcome.observed) ? 'updated' : 'submitted'
      runtime.recordAudit({
        source,
        deviceName: item.deviceName,
        room: item.room,
        entityId: item.entityId,
        domain: item.domain,
        service: item.service,
        params: item.data ?? {},
        outcomeStatus: status,
        observed: outcome.observed,
      })
      results.push({ entityId: item.entityId, status, observed: outcome.observed })
    } catch (error) {
      failures += 1
      if (record.source !== 'dashboard' && !scheduledControl) runtime.recordAudit({
        source,
        deviceName: item.deviceName,
        room: item.room,
        entityId: item.entityId,
        domain: item.domain,
        service: item.service,
        params: item.data ?? {},
        outcomeStatus: 'failed',
      })
      results.push({ entityId: item.entityId, status: 'failed', error: error?.message || '执行失败' })
    }
  }
  const finalStatus = failures === record.actions.length ? 'failed' : 'executed'
  return memoryStore.decidePendingAction(record.id, { status: finalStatus, result: { results, failures } })
}

async function route(request, response, site) {
  response.setHeader('Cache-Control', 'no-store')
  response.setHeader('Referrer-Policy', 'no-referrer')
  response.setHeader('X-Content-Type-Options', 'nosniff')
  const wsOrigin = site ? site.origin.replace(/^http/, 'ws') : ''
  response.setHeader('Content-Security-Policy', `default-src 'self'; connect-src 'self' ${wsOrigin}; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`)
  if (!site) return send(response, 421, { error: '请通过家庭管家配置的访问地址打开页面。' })
  const method = request.method
  const url = new URL(request.url, site.origin)
  if (url.origin !== site.origin) return send(response, 400, { error: '无效的家庭管家请求。' })
  if (method === 'POST' && request.headers.origin !== site.origin) return send(response, 403, { error: '请求必须来自家庭管家页面。' })

  if (method === 'GET' || method === 'HEAD') {
    // Bootstrap trust only over the existing private HTTPS service or loopback.
    // Serve the parsed DER certificate, never files from the key directory.
    if (url.pathname === '/household-lan.cer' && lan?.publicCertificate && (site.secure || site.origin === origin)) {
      response.writeHead(200, {
        'Content-Type': 'application/x-x509-ca-cert',
        'Content-Disposition': 'attachment; filename="household-lan.cer"',
        'Content-Length': lan.publicCertificate.length,
      })
      response.end(method === 'HEAD' ? undefined : lan.publicCertificate)
      return
    }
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

  const browserCookies = cookies(request, site)
  const id = browserCookies.get(sessionCookie)
  const session = sessionFor(id, site)
  if (url.pathname === '/api/persona' && (method === 'GET' || method === 'POST')) {
    if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
    const editing = method === 'POST'
    const input = editing ? await body(request, 12 * 1024) : null
    if (editing && input?.sessionStamp !== session.sessionStamp) {
      return send(response, 401, { error: '登录已切换，请刷新页面。' })
    }
    const { memory, isAdmin } = await memberContext(session)
    if (!memory) return send(response, 503, { error: '暂时无法确认家庭成员身份。' })
    if (editing && !isAdmin) return send(response, 403, { error: '只有家庭管理员可以修改全家共用的人格。' })
    const profile = editing ? personas.update(input) : personas.view()
    return send(response, 200, { ...profile, sessionStamp: session.sessionStamp, isAdmin })
  }
  if (url.pathname === '/api/voice/preview' && (method === 'GET' || method === 'HEAD')) {
    if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
    const voice = selectedVoice(url.searchParams)
    if (!voice) return send(response, 404, { error: '未找到试听音色。' })
    return serveVoicePreview(request, response, voice)
  }
  if (method === 'GET') {
    if (url.pathname === '/api/health') return send(response, 200, { service: 'household-dashboard', status: 'ok' })
    if (url.pathname === '/auth/login') {
      const view = url.searchParams.get('view')
      const destination = ['capabilities', 'memory'].includes(view) ? '/#' + view : '/'
      return session ? redirect(response, destination) : startLogin(response, site, destination)
    }
    if (url.pathname === '/auth/callback') return finishLogin(response, url.searchParams, browserCookies, site)
    if (url.pathname === '/api/session') {
      if (!session) return send(response, 200, { authenticated: false })
      const { name, greeting } = personas.current()
      return send(response, 200, {
        authenticated: true,
        persona: { name, greeting },
        sessionStamp: session.sessionStamp,
        ...agentStatus(),
        voiceConfigured: voiceInput.configured(),
        omniConfigured: omni.configured && (site.secure || site.origin === origin),
        visionConfigured: vision.configured && (site.secure || site.origin === origin),
        omniVoices,
        omniDefaultVoice: knownVoice(omni.defaultVoice) ? omni.defaultVoice : null,
        butler: (memberAgents.get(session.owner) || session.ephemeral || butler).status(),
        daemon: daemon.status(),
        plugins: pluginHost.status(),
        scheduler: scheduler.status(),
        skills: skillRegistry.status(),
        pendingActionsCount: memoryStore.stats().pendingActionsCount,
      })
    }
    if (url.pathname === '/api/devices' && session) {
      const snapshot = await getDevices(session)
      updateReports(snapshot)
      return send(response, 200, snapshot)
    }
    if (url.pathname === '/api/proactive' && session && method === 'GET') return handleProactive(request, response, session)
    if (url.pathname === '/api/chat/history' && session) {
      const { chat, memory } = await memberContext(session)
      memoryStore.manager.expire()
      return send(response, 200, {
        sessionStamp: session.sessionStamp, turns: chat.history(24),
        voiceMemory: memory?.preferences().voiceMemory === true,
      })
    }
    if (url.pathname === '/api/memories' && session) {
      const { memory } = await memberContext(session)
      const data = memory ? memory.list(Object.fromEntries(url.searchParams)) : { memberAvailable: false, memories: [] }
      if (data.isAdmin) {
        const status = daemon.status()
        data.householdLearningConfigured = status.configured
        data.householdLearningReady = status.state === 'connected' && status.cachedDevices > 0
      }
      return send(response, 200, { ...data, sessionStamp: session.sessionStamp })
    }
    if (url.pathname === '/api/patrol' && session) {
      return send(response, 200, { events: memoryStore.listPatrolEvents({ limit: 30 }), daemon: daemon.status() })
    }
    if (url.pathname === '/api/plugins' && session) {
      return send(response, 200, { plugins: await pluginHost.listPlugins() })
    }
    if (url.pathname === '/api/capabilities' && session) {
      const registered = butler.listActiveTools()
      return send(response, 200, {
        checkedAt: new Date().toISOString(),
        tools: registered.filter(tool => tool.source !== 'cli'),
        skills: skillRegistry.listSkills(),
        // Only command adapters registered with the butler count, never host executables.
        cli: registered.filter(tool => tool.source === 'cli'),
      })
    }
    if (url.pathname === '/api/skills' && session) {
      return send(response, 200, { skills: skillRegistry.listSkills() })
    }
    if (url.pathname === '/api/schedules' && session) {
      return send(response, 200, { schedules: memoryStore.listSchedules(50), scheduler: scheduler.status() })
    }
    if (url.pathname === '/api/actions/pending' && session) {
      return send(response, 200, {
        pending: memoryStore.listPendingActions({ limit: 30 }),
        recentAudit: memoryStore.listActionAudit(15),
      })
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
  const robotVideo = /^\/api\/robot-video\/(vacuum\.[a-z0-9_]+)$/.exec(url.pathname)
  if (method === 'POST' && robotVideo) {
    if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
    if (url.search || (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) {
      return send(response, 403, { error: '请从机器人详情页打开实时画面。' })
    }
    return respondWithRobotVideo(response, session, robotVideo[1])
  }
  if (method === 'POST' && url.pathname === '/api/devices/control' && session) return handleDeviceControl(request, response, session)
  if (method === 'POST' && url.pathname === '/api/proactive' && session) return handleProactive(request, response, session)
  if (method === 'POST' && url.pathname === '/api/chat' && session) return respondToChat(request, response, session, site, url)
  if (method === 'POST' && url.pathname === '/api/vision') {
    if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
    if (!site.secure && site.origin !== origin) return send(response, 403, { error: '请通过 HTTPS 或本机回环地址看图。' })
    if (url.search || (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) {
      return send(response, 403, { error: '请从家庭管家对话页查看画面。' })
    }
    if (!vision.configured) return send(response, 503, { error: '请先配置阿里云百炼。' })
    return respondWithVision(request, response, session)
  }
  if (method === 'POST' && url.pathname === '/api/memories' && session) {
    const input = await body(request, 4 * 1024 * 1024)
    if (input?.sessionStamp !== session.sessionStamp) return send(response, 401, { error: '登录已切换，请刷新页面。' })
    const { memory, chat } = await memberContext(session)
    if (!memory) return send(response, 503, { error: '暂时无法确认家庭成员身份，请稍后再试。' })
    if (chat.status().busy) return send(response, 409, { error: '管家正在回答，请回答结束后再修改记忆。' })
    const result = memory.manage(input)
    if (input.action === 'settings' && (input.voiceMemory === false || input.autoRemember === false)) {
      for (const current of sessions.values()) {
        if (current.owner !== session.owner) continue
        delete current.voiceGrant
        if (current.omni?.personal) current.omni.stop('记忆授权已变更，请重新通话。')
      }
    }
    stopOutdatedCalls()
    return send(response, 200, result)
  }
  if (method === 'POST' && url.pathname === '/api/voice/memory-access') {
    if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
    if (!site.secure && site.origin !== origin) return send(response, 403, { error: '请通过 HTTPS 或本机回环地址通话。' })
    if (!omni.configured) return send(response, 503, { error: '实时语音未配置。' })
    const input = await body(request, 512)
    if (input?.sessionStamp !== session.sessionStamp) return send(response, 401, { error: '登录已切换，请刷新页面。' })
    const { memory } = await memberContext(session)
    if (!memory?.preferences().voiceMemory) return send(response, 403, { error: '请先在记忆中心允许本人通话。' })
    if (session.omni) return send(response, 409, { error: '已有通话正在进行。' })
    // Bind the requesting tab to this login even if cookies change before upgrade.
    const protocol = 'household-memory.' + nonce()
    session.voiceGrant = { memory, protocol, expiresAt: Math.min(Date.now() + 30_000, session.mustEndAt) }
    return send(response, 200, { ok: true, protocol })
  }
  if (method === 'POST' && url.pathname === '/api/voice/transcribe') {
    if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
    if (!site.secure && site.origin !== origin) return send(response, 403, { error: '请通过 HTTPS 或本机回环地址使用语音。' })
    return send(response, 200, await voiceInput.transcribe(request))
  }
  if (method === 'POST' && url.pathname === '/api/patrol/ack' && session) {
    const input = await body(request)
    return send(response, 200, { ok: memoryStore.acknowledgePatrolEvent(input?.id) })
  }
  if (method === 'POST' && url.pathname === '/api/plugins/action' && session) {
    return handlePluginAction(request, response)
  }
  if (method === 'POST' && url.pathname === '/api/schedules' && session) {
    return handleScheduleCreate(request, response)
  }
  if (method === 'POST' && url.pathname === '/api/schedules/action' && session) {
    return handleScheduleAction(request, response)
  }
  if (method === 'POST' && url.pathname === '/api/actions/decision' && session) {
    return handlePendingActionDecision(request, response, session)
  }
  if ([
    '/api/devices', '/api/devices/control', '/api/chat', '/api/chat/history', '/api/memories', '/api/patrol', '/api/proactive',
    '/api/patrol/ack', '/api/plugins', '/api/plugins/action', '/api/events',
    '/api/capabilities', '/api/skills', '/api/schedules', '/api/schedules/action',
    '/api/actions/pending', '/api/actions/decision',
  ].includes(url.pathname) && !session) {
    return send(response, 401, { error: '请先连接 Home Assistant。' })
  }
  return send(response, 404, { error: '这个页面不存在。' })
}

function errorResponse(error) {
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 500
  return { status, error: status === 500 ? '家庭管家暂时无法处理这个请求。' : error.message }
}

function handleDashboard(request, response, site) {
  route(request, response, site).catch((error) => {
    if (response.headersSent || response.destroyed) return
    const { status, error: message } = errorResponse(error)
    if (status === 401 && site) {
      const id = cookies(request, site).get(sessionCookie)
      const session = sessionFor(id, site)
      if (session) endSession(id, session).catch(() => {})
      response.setHeader('Set-Cookie', cookie(site, sessionCookie, '', 0))
    }
    send(response, status, { error: message })
  })
}

const server = createServer((request, response) => handleDashboard(request, response, requestSite(request)))

const calls = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 2560, perMessageDeflate: false })
server.on('upgrade', (request, socket, head) => handleUpgrade(request, socket, head, requestSite(request)))

function stopOutdatedCalls() {
  for (const session of sessions.values()) {
    const call = session.omni
    if (call?.memory && !call.memory.valid()) call.stop('通话引用的记忆已失效，请重新通话。')
  }
}

function handleUpgrade(request, socket, head, site) {
  const reject = status => socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  const [path, query] = request.url.split(/\?(.*)/s)
  if (path !== '/api/voice/realtime') return reject('404 Not Found')
  const params = new URLSearchParams(query)
  const personal = params.has('personal')
  if (personal) {
    if (params.getAll('personal').length !== 1 || params.get('personal') !== '1') return reject('404 Not Found')
    params.delete('personal')
  }
  const voice = query === undefined || (personal && !params.size) ? undefined : selectedVoice(params)
  if (voice === null) return reject('404 Not Found')
  if (!site || (!site.secure && site.origin !== origin) || request.headers.origin !== site.origin) {
    return reject('403 Forbidden')
  }
  const session = sessionFor(cookies(request, site).get(sessionCookie), site)
  if (!session) return reject('401 Unauthorized')
  if (!omni.configured) return reject('503 Service Unavailable')
  if (session.omni) return reject('409 Conflict')
  let member = null
  let memory
  try {
    if (personal) {
      const grant = session.voiceGrant
      if (!grant || grant.expiresAt <= Date.now() || request.headers['sec-websocket-protocol'] !== grant.protocol ||
          !grant.memory.preferences().voiceMemory) return reject('403 Forbidden')
      delete session.voiceGrant
      member = grant.memory
    }
    memory = createVoiceMemory({
      manager: memoryStore.manager, member,
      history: personal ? memoryStore.recentTurns(session.owner, 6) : [],
      active: () => !session.ended && session.mustEndAt > Date.now(),
    })
  } catch {
    return reject('503 Service Unavailable')
  }
  calls.handleUpgrade(request, socket, head, client => {
    const call = { personal, memory }
    const controls = controlRuntime(session, member)
    session.omni = call
    call.stop = omni.start(client, {
      voice,
      memory,
      cameraFrames: (entityId, signal) => visionFrames(session, entityId, signal),
      inspectCamera: vision.configured ? (transcript, signal) => {
        const question = cameraRequest(call, transcript)
        return question ? viewOnce(session, call, question, signal) : null
      } : undefined,
      getDevices: options => getDevices(session, options),
      controls: {
        callService: controls.callService,
        setHumidity: controls.setHumidity,
        setWaterDispenserPreset: (device, preset, options) => controls.setWaterPreset(device.id, preset, options),
        createPendingAction: input => controls.createPendingAction({ ...input, source: 'omni' }),
        recordAudit: entry => controls.recordAudit({ ...entry, source: 'omni' }),
      },
      expiresAt: session.mustEndAt,
      onClose() { if (session.omni === call) delete session.omni },
    })
  })
}

setInterval(() => {
  for (const [state, attempt] of pending) if (attempt.expiresAt < Date.now()) pending.delete(state)
  for (const id of sessions.keys()) sessionFor(id)
  stopOutdatedCalls()
}, 30_000).unref()

function stop() {
  clearInterval(reportTimer)
  lan?.close()
  server.close()
  daemon.stop()
  scheduler.stop()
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
const lan = startLanAccess(process.env.HOUSEHOLD_LAN_IPV4, port, handleDashboard, handleUpgrade, process.env.HOUSEHOLD_LAN_TLS_DIR)
