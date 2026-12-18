import { readFile } from 'node:fs/promises'
import { createMetrics } from './system.mjs'
import { createDeviceState } from './devices/state.mjs'
import { handleCameraSettings } from './camera-settings.mjs'
import { createTrustedAccess } from './auth/bindings.mjs'
import { watchWindowsStop } from './windows-stop.mjs'
import { pipeline } from 'node:stream/promises'
import { agentStatus, classifyControlTargets, resolveAgentConfig, sanitizeControlParams } from './agent.mjs'
import { WebSocketServer } from 'ws'
import { createVoiceCall } from './aliyun-voice.mjs'
import { createOmniVision } from './aliyun-vision.mjs'
import { omniVoices, selectedVoice, serveVoicePreview } from './omni-voices.mjs'
import { executeDeviceControl, matchesReadback, prepareDeviceControl } from './dashboard-control.mjs'
import { createHomeAssistantDaemon } from './ha-daemon.mjs'
import { createHabitEvents, memberKey } from './habit-events.mjs'
import { confirmationText, reviewControl } from './proactive-butler.mjs'
import { createProvider } from './devices/provider.mjs'
import { createDirectService } from './devices/direct.mjs'
import { createTplinkCamera } from './devices/tplink-camera.mjs'
import { createChildActivity } from './child-activity.mjs'
import { haOrigin, HomeAssistantError, openCameraStream, readCurrentMember, readDeviceDiagnostics, readDevices } from './home-assistant.mjs'
import { listenDashboard, localSites, remoteSite, startLocal } from './network/sites.mjs'
import { remoteSettings } from './network/remote-settings.mjs'
import { body, errorResponse, redirect, requestUrl, send } from './network/http.mjs'
import { voiceUpgrade } from './network/voice-upgrade.mjs'
import { createEventStreams } from './network/streams.mjs'
import { cookie, cookies, nonce, sessionCookie } from './auth/cookies.mjs'
import { createOAuth } from './auth/oauth.mjs'
import { createRemoteAuth, verifyMember } from './auth/remote.mjs'
import { accessToken, createSessions, isCurrent, requireSession, revoke, withHomeAssistant } from './auth/sessions.mjs'
import { cameraPath, createRemotePolicy, remoteApprovals, robotPath } from './remote-policy.mjs'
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
import { createPushToTalkInput } from './voice-asr.mjs'
import { createSpeechOutput } from './voice-tts.mjs'
import { createChatVoice } from './chat-voice.mjs'
import { createVoiceMemory } from './voice-memory.mjs'

const runtimeMode = process.env.HOUSEHOLD_RUNTIME_MODE || 'compat'
if (!['compat', 'hybrid'].includes(runtimeMode)) throw new Error('当前支持 compat 或 hybrid 运行模式。')
// The control panel checks imports and model settings before retiring a healthy
// dashboard. Exit before opening the database or starting any services.
if (process.argv[2] === '--check-dashboard-startup') {
  resolveAgentConfig()
  process.exit(0)
}
const metrics = createMetrics()
const local = localSites(process.env)
const { origin } = local
const activeDecisions = new Set()
const streams = createEventStreams()
const broadcastEvent = streams.emit
const logins = createSessions({ onEnd })
const { sessions, sessionFor, endSession } = logins
const tplinkCamera = runtimeMode === 'hybrid' ? createTplinkCamera() : null
const oauth = createOAuth({
  ...logins,
  enroll: (...args) => remote.auth.enroll(...args),
  discard: grant => remote.auth.keys.discard(grant),
})
let remote
const assets = new Map([
  ['/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ['/sw.js', ['sw.js', 'text/javascript; charset=utf-8']],
  ['/offline.html', ['offline.html', 'text/html; charset=utf-8']],
  ['/offline.css', ['offline.css', 'text/css; charset=utf-8']],
  ['/icon-192.png', ['icon-192.png', 'image/png']],
  ['/icon-512.png', ['icon-512.png', 'image/png']],
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/remote.js', ['remote.js', 'text/javascript; charset=utf-8']],
  ['/remote.css', ['remote.css', 'text/css; charset=utf-8']],
  ['/trusted.js', ['trusted.js', 'text/javascript; charset=utf-8']],
  ['/trusted.css', ['trusted.css', 'text/css; charset=utf-8']],
  ['/system.js', ['system.js', 'text/javascript; charset=utf-8']],
  ['/device-view.js', ['device-view.js', 'text/javascript; charset=utf-8']],
  ['/catalog.js', ['catalog.js', 'text/javascript; charset=utf-8']],
  ['/catalog.css', ['catalog.css', 'text/css; charset=utf-8']],
  ['/camera-settings.js', ['camera-settings.js', 'text/javascript; charset=utf-8']],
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
  ['/child-activity.js', ['child-activity.js', 'text/javascript; charset=utf-8']],
  ['/omni-picker.js', ['omni-picker.js', 'text/javascript; charset=utf-8']],
  ['/omni-audio.js', ['omni-audio.js', 'text/javascript; charset=utf-8']],
  ['/omni-capture.js', ['omni-capture.js', 'text/javascript; charset=utf-8']],
  ['/voice.js', ['voice.js', 'text/javascript; charset=utf-8']],
  ['/chat-speech.js', ['chat-speech.js', 'text/javascript; charset=utf-8']],
  ['/voice-capture.js', ['voice-capture.js', 'text/javascript; charset=utf-8']],
  ['/robot-video.js', ['robot-video.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
])

const memoryStore = createMemoryStore()
const { catalog, commands } = memoryStore
const trusted = await createTrustedAccess({ local, logins, oauth,
  dbPath: memoryStore.dbPath, env: process.env, remoteKeys: () => remote?.auth.keys })
const deviceState = createDeviceState({
  project: catalog.project,
  emit: streams.emit, restrict: snapshot => remote.policy.restrict(snapshot),
  onInvalidate(session, reason) {
    session.cameraPlayback?.abort()
    delete session.cameraPlayback
    session.cameraStreams?.clear()
    delete session.voiceGrant
    if (reason !== 'offline') chatVoice.clear(session)
    if (reason !== 'offline') session.omni?.stop('设备授权已变化，请重新拨打。')
  },
  mode: process.env.HOUSEHOLD_DEVICE_SYNC || (runtimeMode === 'hybrid' ? 'events' : 'poll'),
})
const direct = createDirectService({
  catalog, commands, history: memoryStore.indexDeviceHistory, recordAudit: memoryStore.recordActionAudit,
  onChange() {
    for (const session of sessions.values()) deviceState.invalidate(session)
  },
})
const provider = createProvider({
  commands, catalog, readFresh: getDevices, invalidate: deviceState.invalidate, remotePolicy: () => remote.policy,
  noteCommand: id => habits.noteCommand(id),
  isApproved(session, approval) {
    const { store } = approvals(session)
    store.expirePendingActions()
    return store.getPendingAction(approval.id)?.status === 'pending' && Date.parse(approval.expiresAt) > Date.now()
  },
})
const personas = createPersonaStore(process.env.HOUSEHOLD_PERSONA_DIR?.trim() || (memoryStore.dbPath === ':memory:' ? null : undefined))
const habits = createHabitEvents(memoryStore.manager)
const memberAgents = new Map()
const voiceInput = createVoiceInput()
const voiceCall = createVoiceCall({ getPersona: personas.current })
const pushInput = createPushToTalkInput()
const speechOutput = createSpeechOutput()
const chatVoice = createChatVoice({ input: pushInput, output: speechOutput, defaultVoice: voiceCall.defaultVoice })
const voiceStatus = {
  configured: pushInput.configured, recognition: pushInput.model,
  ttsConfigured: speechOutput.configured, playback: speechOutput.model,
}
const vision = createOmniVision({ getPersona: personas.current })
const childActivity = createChildActivity({ camera: tplinkCamera, vision, emit: streams.emit })

function canUseVoice(site) {
  return (!site.remote || remote.policy.voice) && (site.secure || site.origin === origin)
}

function onEnd(id, session) {
  chatVoice.clear(session)
  childActivity.cancel(session)
  tplinkCamera?.cancel(session)
  direct.cancel(session)
  deviceState.close(session)
  streams.close(session)
  session.ephemeral?.abort()
  if (session.site.remote || !session.owner) return
  if (![...sessions.values()].some(other => !other.site.remote && other.owner === session.owner)) {
    memberAgents.get(session.owner)?.abort()
    memberAgents.delete(session.owner)
  }
  return Promise.all([
    trusted.cancel(id, session),
    remote && session.site.setup && remote.auth.keys.cancel({ owner: session.owner, sessionId: id }),
  ])
}

let butler
let daemon
let scheduler

const skillRegistry = createSkillRegistry()

const pluginHost = createPluginHost({
  capabilitiesProvider: () => ({
    readDevices: async ({ signal } = {}) => {
      if (daemon?.status().configured) return daemon.getSnapshot({ signal })
      const current = logins.latestLocal()
      if (current) {
        return getDevices(current, { includeDiagnostics: true, signal })
      }
      return { updatedAt: new Date().toISOString(), devices: [] }
    },
    readDiagnostics: async (device, { signal } = {}) => {
      if (daemon?.status().configured) return daemon.getDiagnostics(device, { signal })
      const current = logins.latestLocal()
      if (current) {
        return withHomeAssistant(current, (token) => readDeviceDiagnostics(token, device, { signal }))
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
    vision: { configured: vision.configured, model: vision.model, modes: ['对话中按需查看单帧'] },
    voice: {
      ...voiceStatus,
      input: '按住录音，松开后识别为文字',
      chat: '与打字共用对话模型、历史、记忆和工具',
      output: '默认文字，勾选语音回复后朗读新回复',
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

async function adminContext(session) {
  return session.trusted ? verifyMember(session) : memberContext(session)
}

// A restored login can use its own records while HA is offline. Check the
// current HA role separately before showing or changing shared settings.
async function settingsContext(session) {
  const context = await memberContext(session)
  if (!session.trusted) return context
  try {
    const identity = await verifyMember(session)
    if (identity.isAdmin) return { ...context, isAdmin: true, memory: memoryStore.manager.forMember(session.owner, true) }
  } catch (error) {
    requireSession(session)
    if (error.status === 401) throw error
  }
  return context
}

async function memberContext(session) {
  if (session.trusted) {
    requireSession(session)
    const memory = memoryStore.manager.forMember(session.owner, false)
    session.trustedChat ??= makeButler(session.owner, memory)
    return { chat: session.trustedChat, memory, isAdmin: false }
  }
  if (session.site.remote) {
    await verifyMember(session)
    const memory = memoryStore.manager.forMember(session.owner, false)
    session.remoteChat ??= createResidentButler({
      getPersona: personas.current, sessionKey: session.owner, memoryStore, memberMemory: memory,
      cameraConfigured: remote.policy.vision && vision.configured, allowedTools: remote.policy.tools, allowPatrol: false,
    })
    return { chat: session.remoteChat, memory, isAdmin: false }
  }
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
  requireSession(session)
  session.ephemeral = null
  const memory = memoryStore.manager.forMember(owner, identity.isAdmin)
  if (!memberAgents.has(owner)) memberAgents.set(owner, makeButler(owner, memory))
  return { chat: memberAgents.get(owner), memory, isAdmin: identity.isAdmin }
}

daemon = createHomeAssistantDaemon({
  memoryStore,
  project: catalog.project,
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
  mayScheduleAction: commands.canIssueApproval,
  onPendingAction(record, task) {
    commands.scheduledApproval(task, record)
    for (const session of sessions.values()) {
      if (!session.site.remote && commands.ownsApproval(commandScope(session), record)) {
        broadcastEvent('pending_action', record, session)
      }
    }
  },
  onScheduleChanged: () => broadcastEvent('schedule_updated', { changed: true }),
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

async function getDevices(session, options) {
  const start = performance.now()
  const scope = session.site.remote
  try {
    const snapshot = await withHomeAssistant(session, token => readDevices(token,
      { ...options, project: catalog.project, visibleOnly: true, includeDiagnostics: !scope && Boolean(options?.includeDiagnostics) }))
    requireSession(session)
    metrics.record('ha_fresh', performance.now() - start)
    return scope ? remote.policy.restrict(snapshot) : snapshot
  } catch (error) {
    metrics.record('ha_fresh', performance.now() - start, error.status === 504 ? 'timeout' : 'error')
    throw error
  }
}

// Re-read this member's registry on each explicit start, never the daemon cache.
async function* visionFrames(session, entityId, signal, snapshot) {
  signal.throwIfAborted()
  if (session.site.remote && !remote.policy.canView(entityId)) throw new HomeAssistantError('未开放该画面。', 403)
  snapshot ??= await getDevices(session, { signal })
  const token = await accessToken(session, 6 * 60_000)
  signal.throwIfAborted()
  yield* cameraFrames(token, snapshot, entityId, signal)
}

async function viewOnce(session, context, question, interrupted) {
  if (session.looking) throw new HomeAssistantError('管家正在看图，请稍后再试。', 409)
  if (session.ended) throw new HomeAssistantError('登录已结束，请重新连接。', 401)
  if (question.childActivity) {
    session.looking = true
    try { return await childActivity.inspect(session, question.message, interrupted) }
    finally { session.looking = false }
  }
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
    return withHomeAssistant(session, token => streamCompatibleCamera(token, snapshot, entityId, response, active, { local: !session.site.remote }))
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
  await verifyMember(session)
  if (session.site.remote) {
    const snapshot = await getDevices(session)
    requireSession(session)
    if (!snapshot.devices.some(device => device.robotVideo?.vacuumId === vacuumId &&
        device.entities.some(item => item.id === vacuumId && item.state !== 'unavailable'))) {
      throw new HomeAssistantError('当前成员无法查看此画面。', 403)
    }
  }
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

function withControlLock(lockKey, operation) {
  return commands.serial(lockKey, operation, true)
}

function approvals(session) {
  const notify = record => broadcastEvent('pending_action', record, session)
  if (session.site.remote) return { store: remoteApprovals(session, remote.policy, notify), notify }
  const scope = () => commandScope(session)
  const owns = record => commands.ownsApproval(scope(), record)
  const store = {
    ...memoryStore,
    listPendingActions: () => memoryStore.listPendingActions({ limit: 100 }).filter(owns).slice(0, 30),
    getPendingAction(id) {
      const record = memoryStore.getPendingAction(id)
      return owns(record) ? record : null
    },
    createPendingAction(input) {
      if (!session.owner) throw new HomeAssistantError('暂时无法核对审批成员。', 403)
      const record = memoryStore.createPendingAction(input)
      commands.saveApproval(scope(), record)
      return record
    },
  }
  return { store, notify }
}

function controlRuntime(session, member, approval = null) {
  const { store, notify } = approvals(session)
  return {
    ...provider(session, approval),
    createPendingAction: input => {
      requireSession(session)
      const record = store.createPendingAction(input)
      if (!session.site.remote) notify(record)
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
  if (!input || typeof input !== 'object' || Array.isArray(input)) return send(response, 400, { error: '无效的设备操作。' })
  if ((session.site.remote || input.sessionStamp !== undefined) && input.sessionStamp !== session.sessionStamp) {
    return send(response, 403, { error: '请刷新设备列表。' })
  }
  const { sessionStamp, operationId, ...command } = input
  await verifyMember(session)
  const snapshot = await getDevices(session)
  prepareDeviceControl(snapshot, command)
  requireSession(session)
  const scope = session.site.remote ? [session.owner, session.site.origin, session.sessionStamp] : commandScope(session)
  const result = await commands.submit(scope, command, operationId,
    () => executeDeviceControl(snapshot, command, controlRuntime(session)))
  requireSession(session)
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
      ...context, scheduler: { createSchedule: (input, now) => createMemberSchedule(session, input, now) }, getSnapshot,
      apply: (snapshot, command) => executeDeviceControl(snapshot, command, {
        ...controls, recordAudit: entry => controls.recordAudit({ ...entry, source: 'suggestion' }),
      }),
    }, input)
    return send(response, 200, result)
  }
  let snapshot = null
  try { snapshot = await deviceState.read(session, { signal: AbortSignal.timeout(12_000) }) }
  catch (error) { if (error.status === 401) throw error }
  if (session.ended || session.mustEndAt <= Date.now()) return send(response, 401, { error: '请重新连接。' })
  return send(response, 200, memoryStore.proactive.list({ ...context, snapshot }))
}

async function respondToChat(request, response, session, site, url) {
  const input = await body(request)
  if ((site.remote || input?.sessionStamp !== undefined) && input?.sessionStamp !== session.sessionStamp) {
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
  const question = !mode && (childActivity.question(session, session, message) ?? cameraRequest(session, message))
  const secure = site.secure || site.origin === origin
  const samePage = !url.search && (!request.headers['sec-fetch-site'] || request.headers['sec-fetch-site'] === 'same-origin')
  const canInspect = (!site.remote || remote.policy.vision) && secure && samePage && vision.configured && input.sessionStamp === session.sessionStamp
  const speak = input.speak === true && !mode && samePage && canUseVoice(site) &&
    speechOutput.configured && input.sessionStamp === session.sessionStamp
  const finalReply = result => speak && isCurrent(session) ? chatVoice.prepareReply(session, result) : result
  // Clear requests can go straight to Qwen, even with no text model. For
  // ambiguous wording the resident can elect the same zero-argument tool.
  if (question?.intent === 'direct') {
    if (site.remote && !remote.policy.vision) return send(response, 403, { error: '远程画面未开启。' })
    if (!secure || !samePage) return send(response, 403, { error: '请通过 HTTPS 或本机回环地址的家庭管家对话页看图。' })
    if (!vision.configured) return send(response, 503, { error: '请先配置阿里云百炼。' })
    if (!canInspect) return send(response, 401, { error: '登录已切换，请刷新页面。' })
    const result = await viewFromChat(response, session, question)
    if (!response.destroyed) send(response, 200, finalReply(result))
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
      getDiagnostics: site.remote ? undefined : (device, options) => withHomeAssistant(session, (token) => readDeviceDiagnostics(token, device, options)),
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
    if (response.destroyed) return
    const reply = finalReply(result)
    if (stream) writeEvent({ type: 'result', ...reply })
    else send(response, 200, reply)
  } catch (error) {
    if (!response.headersSent) throw error
    writeEvent({ type: 'error', ...errorResponse(error) })
  } finally {
    if (stream && response.headersSent && !response.destroyed) response.end()
  }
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

function commandScope(session) { return [session.owner, session.site.origin] }

function createMemberSchedule(session, input, now) {
  requireSession(session)
  if (input.taskType === 'action_confirm') {
    const actions = input.payload?.actions
    if (!session.owner || !Array.isArray(actions) || actions.length !== 1 || actions[0]?.via !== 'dashboard') {
      throw new HomeAssistantError('请从已核对的设备建议中创建定时控制。', 400)
    }
  }
  const schedule = scheduler.createSchedule(input, now)
  if (schedule.taskType === 'action_confirm') commands.saveSchedule(commandScope(session), schedule)
  return schedule
}

function visibleSchedules(session) {
  return memoryStore.listSchedules(200).flatMap(task => {
    const access = commands.scheduleState(commandScope(session), task)
    if (access === 'other') return []
    if (access === 'unbound') return [{ id: task.id, title: '旧定时控制 · 需重新创建', taskType: task.taskType,
      enabled: false, rebindRequired: true, lastError: '原有任务缺少可验证的创建人，已停止下发。请从本人的管家建议重新建立，旧任务可由家庭管理员删除。' }]
    return [task]
  }).slice(0, 50)
}

async function handleScheduleCreate(request, response, session) {
  const input = await body(request)
  try {
    if (input?.taskType === 'action_confirm') await verifyMember(session)
    const schedule = createMemberSchedule(session, {
      title: input?.title,
      taskType: input?.taskType || 'reminder',
      scheduleKind: input?.scheduleKind,
      scheduleExpr: input?.scheduleExpr,
      delayMinutes: input?.delayMinutes,
      timezone: input?.timezone,
      payload: input?.payload ?? { message: input?.message || input?.title },
    })
    return send(response, 200, { ok: true, schedule, schedules: visibleSchedules(session) })
  } catch (error) {
    return send(response, 400, { error: error.message || '创建定时任务失败。' })
  }
}

async function handleScheduleAction(request, response, session) {
  const input = await body(request)
  const id = Number(input?.id)
  const action = input?.action
  const task = memoryStore.getSchedule(id)
  if (task?.taskType === 'action_confirm') {
    const identity = await verifyMember(session)
    const access = commands.scheduleState(commandScope(session), task)
    if (access !== 'own' && !(access === 'unbound' && identity.isAdmin && action === 'delete')) {
      return send(response, 403, { error: '请由原成员在原入口管理此定时操作。' })
    }
  }
  try {
    if (action === 'enable') scheduler.toggleSchedule(id, true)
    else if (action === 'disable') scheduler.toggleSchedule(id, false)
    else if (action === 'delete') scheduler.deleteSchedule(id)
    else if (action === 'run_now') await scheduler.runNow(id)
    else return send(response, 400, { error: '不支持的定时任务操作。' })
    return send(response, 200, { ok: true, schedules: visibleSchedules(session) })
  } catch (error) {
    return send(response, 400, { error: error.message || '定时任务操作失败。' })
  }
}

async function handlePendingActionDecision(request, response, session) {
  const input = await body(request)
  if ((session.site.remote || input?.sessionStamp !== undefined) && input?.sessionStamp !== session.sessionStamp) {
    return send(response, 403, { error: '请刷新并重新确认。' })
  }
  await verifyMember(session)
  const { store, notify } = approvals(session)
  const id = typeof input?.id === 'string' ? input.id.trim() : ''
  const decision = input?.decision
  if (!id || (decision !== 'approve' && decision !== 'reject')) {
    return send(response, 400, { error: '请提供有效的待确认操作 ID 与审批结果。' })
  }
  store.expirePendingActions()
  const record = store.getPendingAction(id)
  if (!record) return send(response, 404, { error: '未找到对应的待确认操作。' })
  if (activeDecisions.has(id)) return send(response, 409, { error: '操作正在执行，请勿重复批准。' })
  if (record.status !== 'pending') {
    return send(response, 409, { error: `该操作当前状态为 ${record.status}，无法重复处理。` })
  }

  if (decision === 'reject') {
    const updated = store.decidePendingAction(id, { status: 'rejected', result: { cancelledByUser: true } })
    notify(updated)
    return send(response, 200, { ok: true, action: updated, pending: store.listPendingActions() })
  }

  activeDecisions.add(id)
  try {
    const snapshot = await getDevices(session)
    store.expirePendingActions()
    if (store.getPendingAction(id)?.status !== 'pending') return send(response, 409, { error: '该操作已过期。' })
    const updated = await executeApprovedActions(record, snapshot, controlRuntime(session, undefined, record), store)
    notify(updated)
    return send(response, 200, { ok: true, action: updated, pending: store.listPendingActions() })
  } finally {
    activeDecisions.delete(id)
  }
}

async function executeApprovedActions(record, snapshot, runtime, store) {
  const results = []
  const source = record.source === 'schedule' ? 'schedule_approved' : record.source === 'omni' ? 'omni_approved' : 'chat_approved'
  let failures = 0
  for (const item of record.actions) {
    const scheduledControl = record.source === 'schedule' && item.via === 'dashboard'
    try {
      if (record.source === 'schedule' && !scheduledControl) throw new HomeAssistantError('请重新创建定时控制。', 409)
      if (record.source === 'dashboard' || scheduledControl) {
        const input = {
          deviceId: item.deviceId, entityId: item.entityId, action: item.service, params: item.data,
        }
        if (!scheduledControl) {
          const { request } = prepareDeviceControl(snapshot, input)
          if (request.domain !== item.domain || request.deviceName !== item.deviceName || request.room !== item.room) {
            throw new HomeAssistantError('设备信息已变化，请重新确认。', 409)
          }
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
          check.targets[0].state === 'unavailable' || service !== service.trim() ||
          (item.deviceName && item.deviceName !== check.targets[0].deviceName) ||
          (item.room && item.room !== check.targets[0].room)) {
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
  return store.decidePendingAction(record.id, { status: finalStatus, result: { results, failures } })
}

async function route(request, response, site) {
  const url = requestUrl(request, response, site)
  const method = request.method
  if (site.remote && !remote.policy.allows(method, url.pathname, assets)) {
    return send(response, 404, { error: '这个页面不存在。' })
  }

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
  const session = sessionFor(id, site, method === 'POST')
  const stamp = request.headers['x-dashboard-session']
  if (stamp && session && stamp !== session.sessionStamp) {
    return send(response, 401, { error: '登录已切换，请重新打开管家。' })
  }
  if (url.pathname.startsWith('/api/trusted/')) return trusted.route(request, response, site, url, id, session)
  const catalogAvailable = runtimeMode === 'hybrid' && !site.remote && (site.secure || site.origin === origin)
  if (catalogAvailable && url.pathname === '/api/direct/tplink/activity') {
    return childActivity.route(request, response, session, url)
  }
  if (catalogAvailable && url.pathname.startsWith('/api/direct/tplink/')) {
    return tplinkCamera.route(request, response, session, url)
  }
  if (catalogAvailable && ['/api/catalog', '/api/direct'].includes(url.pathname)) {
    return direct.route(request, response, session, url)
  }
  if (url.pathname === '/api/camera-settings' && ['GET', 'POST'].includes(method)) {
    return handleCameraSettings(request, response, session, { site, origin, memberContext: adminContext })
  }
  if (url.pathname === '/api/system/status' && method === 'GET' && !site.remote) {
    requireSession(session)
    if (!(await adminContext(session)).isAdmin) return send(response, 403, { error: '只有家庭管理员可以查看运行状态。' })
    requireSession(session)
    return send(response, 200, {
      ...metrics.summary(), mode: runtimeMode, login: trusted.stats(), devices: deviceState.status(session), rules: memoryStore.controlInventory(),
      patrol: daemon.status(), controls: commands.status(),
      voice: voiceStatus,
      media: { calls: [...sessions.values()].filter(s => s.omni).length, holdSeconds: 0 },
    })
  }
  if (url.pathname === '/api/system/timings' && method === 'POST' && !site.remote) {
    requireSession(session)
    return metrics.receive(request, response, session)
  }
  if (remote && url.pathname.startsWith('/api/remote/')) return remote.auth.route(request, response, site, url, id, session)
  if (url.pathname === '/api/persona' && (method === 'GET' || method === 'POST')) {
    if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
    const editing = method === 'POST'
    const input = editing ? await body(request, 12 * 1024) : null
    if (editing && input?.sessionStamp !== session.sessionStamp) {
      return send(response, 401, { error: '登录已切换，请刷新页面。' })
    }
    const { memory, isAdmin } = await settingsContext(session)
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
      return redirect(response, session ? destination : oauth.begin(response, site, { destination }))
    }
    if (url.pathname === '/auth/callback') return oauth.finishLogin(response, url.searchParams, browserCookies, site)
    if (url.pathname === '/api/session') {
      const access = site.remote ? { remote: true } : remote && site.setup ? { remoteSetup: true } : {}
      Object.assign(access, trusted.describe(site, id, session))
      if (!session) return send(response, 200, { authenticated: false, ...access })
      const { name, greeting } = personas.current()
      return send(response, 200, {
        authenticated: true,
        dashboardVersion: 3,
        ...(catalogAvailable && { catalog: true }),
        ...(catalogAvailable && tplinkCamera.describe(session)),
        ...(catalogAvailable && { childActivity: childActivity.describe(session) }),
        ...access,
        persona: { name, greeting },
        sessionStamp: session.sessionStamp,
        ...agentStatus(),
        voiceConfigured: (!site.remote || remote.policy.voice) && voiceInput.configured(),
        asrConfigured: canUseVoice(site) && pushInput.configured,
        ttsConfigured: canUseVoice(site) && speechOutput.configured,
        omniConfigured: canUseVoice(site) && voiceCall.configured,
        callModel: voiceCall.model,
        visionConfigured: (!site.remote || remote.policy.vision) && vision.configured && (site.secure || site.origin === origin),
        omniVoices,
        omniDefaultVoice: voiceCall.defaultVoice,
        ...(site.remote ? { pendingActionsCount: approvals(session).store.listPendingActions().length } : {
          butler: (memberAgents.get(session.owner) || session.ephemeral || butler).status(),
          daemon: daemon.status(),
          plugins: pluginHost.status(),
          scheduler: scheduler.status(),
          skills: skillRegistry.status(),
          pendingActionsCount: approvals(session).store.listPendingActions().length,
        }),
      })
    }
    if (url.pathname === '/api/devices' && session) {
      const snapshot = await deviceState.read(session, { force: url.searchParams.get('refresh') === '1' })
      if (!site.remote) updateReports(snapshot)
      return send(response, 200, { ...snapshot, sessionStamp: session.sessionStamp })
    }
    if (url.pathname === '/api/proactive' && session && method === 'GET') return handleProactive(request, response, session)
    if (url.pathname === '/api/chat/history' && session) {
      const cursors = url.searchParams.getAll('before')
      const before = cursors.length ? Number(cursors[0]) : undefined
      if (cursors.length && (cursors.length !== 1 || !Number.isSafeInteger(before) || before <= 0 || String(before) !== cursors[0])) {
        return send(response, 400, { error: '无效的聊天记录位置。' })
      }
      const { chat, memory } = await memberContext(session)
      const state = memory?.contextState()
      return send(response, 200, {
        sessionStamp: session.sessionStamp, memberAvailable: Boolean(memory), revision: state?.revision || '',
        ...(memory ? chat.historyPage(before) : { turns: [], hasMore: false }),
        voiceMemory: memory?.preferences().voiceMemory === true,
      })
    }
    if (url.pathname === '/api/memories' && session) {
      const { memory } = await settingsContext(session)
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
      if (!session.owner) await memberContext(session)
      return send(response, 200, { schedules: visibleSchedules(session), scheduler: scheduler.status() })
    }
    if (url.pathname === '/api/actions/pending' && session) {
      if (site.remote) return send(response, 200, { pending: approvals(session).store.listPendingActions() })
      if (!session.owner) await memberContext(session)
      return send(response, 200, {
        pending: approvals(session).store.listPendingActions(),
        recentAudit: memoryStore.listActionAudit(15),
      })
    }
    if (url.pathname === '/api/events' && session) {
      streams.subscribe(response, session, site.remote ? {} : {
        daemon: daemon.status(), plugins: pluginHost.status(), scheduler: scheduler.status(), skills: skillRegistry.status(),
      })
      deviceState.watch(session, response)
      return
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
  const robotVideo = robotPath.exec(url.pathname)
  if (method === 'POST' && robotVideo) {
    if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
    if (url.search || (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) {
      return send(response, 403, { error: '请从机器人详情页打开实时画面。' })
    }
    if (site.remote && request.headers['x-dashboard-session'] !== session.sessionStamp) {
      return send(response, 403, { error: '请刷新并重新打开机器人视频。' })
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
    const { memory, chat } = await settingsContext(session)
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
  if (method === 'POST' && (url.pathname === '/api/voice/recognize' || url.pathname === '/api/voice/synthesize')) {
    if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
    if (!canUseVoice(site) || url.search || (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) {
      return send(response, 403, { error: '请通过 HTTPS 或本机回环地址的管家对话页使用语音。' })
    }
    const recognize = url.pathname === '/api/voice/recognize'
    const input = recognize ? null : await body(request, 512)
    const ownerStamp = recognize ? stamp : input?.sessionStamp
    if (ownerStamp !== session.sessionStamp) return send(response, 401, { error: '登录已切换，请刷新页面。' })
    await verifyMember(session)
    return recognize ? chatVoice.recognize(session, request, response) : chatVoice.synthesize(session, input, response)
  }
  if (method === 'POST' && (url.pathname === '/api/voice/memory-access' || url.pathname === '/api/voice/access')) {
    if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
    if (!site.secure && site.origin !== origin) return send(response, 403, { error: '请通过 HTTPS 或本机回环地址通话。' })
    if (!voiceCall.configured) return send(response, 503, { error: '请配置文字管家和百炼语音服务。' })
    const input = await body(request, 512)
    if (input?.sessionStamp !== session.sessionStamp) return send(response, 401, { error: '登录已切换，请刷新页面。' })
    const personal = url.pathname === '/api/voice/memory-access'
    let memory = null
    if (personal && session.trusted) await verifyMember(session)
    if (personal) memory = (await memberContext(session)).memory
    else await verifyMember(session)
    if (personal && !memory?.preferences().voiceMemory) return send(response, 403, { error: '请先在记忆中心允许本人通话。' })
    if (session.omni) return send(response, 409, { error: '已有通话正在进行。' })
    // Bind the requesting tab to this login even if cookies change before upgrade.
    const protocol = (personal ? 'household-memory.' : 'household-voice.') + nonce()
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
    return handleScheduleCreate(request, response, session)
  }
  if (method === 'POST' && url.pathname === '/api/schedules/action' && session) {
    return handleScheduleAction(request, response, session)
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

function handleDashboard(request, response, site) {
  metrics.track(request, response, site)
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

const calls = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 2560, perMessageDeflate: false })

function stopOutdatedCalls() {
  for (const session of sessions.values()) {
    const call = session.omni
    if (call?.memory && !call.memory.valid()) call.stop('通话引用的记忆已失效，请重新通话。')
  }
}

function handleUpgrade(request, socket, head, site) {
  const reject = status => socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  let access
  try {
    access = voiceUpgrade(request, site, { origin, sessionFor, configured: voiceCall.configured, allowRemoteVoice: remote?.policy.voice })
  } catch {
    return reject('503 Service Unavailable')
  }
  if (access.rejected) return reject(access.rejected)
  const { personal, session, member, voice } = access
  let memory
  try {
    memory = createVoiceMemory({
      manager: memoryStore.manager, member,
      history: personal ? memoryStore.recentTurns(session.owner, 6) : [],
      active: () => isCurrent(session),
    })
  } catch {
    return reject('503 Service Unavailable')
  }
  calls.handleUpgrade(request, socket, head, client => {
    const call = { personal, memory }
    const controls = controlRuntime(session, member)
    session.omni = call
    const canView = (!site.remote || remote.policy.vision) && vision.configured
    call.stop = voiceCall.start(client, {
      recordTiming: metrics.record,
      voice,
      memory,
      toolPolicy: site.remote ? remote.policy.tools : undefined,
      cameraFrames: canView ? (entityId, signal) => visionFrames(session, entityId, signal) : undefined,
      askFrame: canView ? vision.ask : undefined,
      cameraQuestion: text => childActivity.question(session, call, text) ?? cameraRequest(call, text),
      inspectCamera: canView ? (question, signal) => viewOnce(session, call, question, signal) : undefined,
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
  oauth.expire()
  for (const id of sessions.keys()) sessionFor(id)
  stopOutdatedCalls()
}, 30_000).unref()

let stopping = false
function stop() {
  if (stopping) return
  stopping = true
  clearInterval(reportTimer)
  deviceState.close()
  lan.close()
  remote?.server.close()
  daemon.stop()
  scheduler.stop()
  childActivity.close()
  tplinkCamera?.close()
  streams.close()
  butler.abort()
  for (const agent of memberAgents.values()) agent.abort()
  Promise.allSettled([
    direct.close(),
    commands.stop(),
    pluginHost.disposeAll(),
    ...[...sessions].map(([id, session]) => endSession(id, session)),
  ]).then(async () => {
    await logins.drain()
    await trusted.close()
    await remote?.auth.keys.close()
    memoryStore.close()
    process.exit(0)
  })
}
watchWindowsStop(stop)
process.once('SIGTERM', stop)
process.once('SIGINT', stop)
const lan = startLocal(local, handleDashboard, handleUpgrade, process.env)
try {
  const settings = remoteSettings(process.env)
  const config = remoteSite(settings, local)
  if (config) {
    const policy = createRemotePolicy(settings)
    const { createPasskeys } = await import('./auth/passkeys.mjs')
    const { createVault } = await import('./auth/vault.mjs')
    const keys = await createPasskeys({
      origin: config.origin, revoke, disconnect: logins.disconnect,
      vault: createVault(settings.HOUSEHOLD_REMOTE_VAULT || undefined),
    })
    const auth = createRemoteAuth({ origin: config.origin, keys, oauth, ...logins })
    const server = listenDashboard(config, handleDashboard, handleUpgrade)
    remote = { auth, policy, server }
    await trusted.reconcileRemote()
    server.on('error', () => {
      remote = undefined
      void keys.close()
      console.error('远程入口未启动，请检查回环端口 18765。')
    })
    server.listen(config.port, local.host, () => console.log('家庭管家远程入口仅监听回环端口 18765。'))
  }
} catch {
  console.error('远程入口未启动，请检查域名、网关密钥、权限配置、依赖与 Windows 委托文件。')
}
