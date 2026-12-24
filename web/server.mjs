import { serveAsset } from './network/assets.mjs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMetrics } from './system.mjs'
import { createDeviceState } from './devices/state.mjs'
import { scopeDevices } from './devices/device-scope.mjs'
import { createLanStatus, withLanStatus } from './devices/lan-status.mjs'
import { createPs5Wake } from './devices/ps5-wake.mjs'
import { createGameCenter } from './devices/game-center.mjs'
import { createGameMonitor } from './devices/game-monitor.mjs'
import { createPsnDirect } from './devices/psn-direct.mjs'
import { readLanSettings } from './lan-settings.mjs'
import { handleCameraSettings } from './camera-settings.mjs'
import { createTrustedAccess } from './auth/bindings.mjs'
import { createPhoneLogin } from './auth/phone-login.mjs'
import { ANDROID_LINKS_PATH } from './auth/android-app.mjs'
import { watchWindowsStop } from './windows-stop.mjs'
import { pipeline } from 'node:stream/promises'
import { agentStatus, classifyControlTargets, gameTool, lanTool, ps5Tool, standbyTool, transferTool, resolveAgentConfig, sanitizeControlParams } from './agent.mjs'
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
import { createPhilipsWater, isWaterId, readInventory, waterAccess, withoutHAWater, withWater } from './devices/philips-water.mjs'
import { waterStore } from './devices/philips-cloud.mjs'
import { createTplinkCamera } from './devices/tplink-camera.mjs'
import { createHaimababiCamera } from './devices/haimababi-camera.mjs'
import { createHaimababiProvider } from './devices/providers/haimababi.mjs'
import { createKudoudingProvider } from './devices/providers/kudouding.mjs'
import { createKudoudingCamera } from './devices/kudouding-camera.mjs'
import { kudoudingBinding, withoutBackupVideo } from './devices/kudouding-binding.mjs'
import { cameraOptions } from './camera-options.mjs'
import { createChildActivity } from './child-activity.mjs'
import { createCameraTools } from './cameras/agent-tools.mjs'
import { applyCameraGroups, readCameraGroups } from './cameras/source-groups.mjs'
import { haOrigin, HomeAssistantError, openCameraStream, readCurrentMember, readDeviceDiagnostics, readDevices } from './home-assistant.mjs'
import { listenDashboard, localSites, remoteSite, startLocal } from './network/sites.mjs'
import { remoteSettings } from './network/remote-settings.mjs'
import { body, errorResponse, redirect, requestUrl, send } from './network/http.mjs'
import { voiceUpgrade } from './network/voice-upgrade.mjs'
import { createEventStreams } from './network/streams.mjs'
import { cookie, cookies, nonce, sessionCookie } from './auth/cookies.mjs'
import { createOAuth } from './auth/oauth.mjs'
import { createAppLogin } from './auth/app-login.mjs'
import { createRemoteAuth, verifyMember } from './auth/remote.mjs'
import { accessToken, createSessions, isCurrent, requireSession, revoke, withHomeAssistant } from './auth/sessions.mjs'
import { cameraPath, createRemotePolicy, dualPreviewPath, kudoudingPreviewPath, remoteApprovals, robotPath } from './remote-policy.mjs'
import { createMemoryStore } from './memory-store.mjs'
import { createPersonaStore } from './persona.mjs'
import { createPluginHost } from './plugin-host.mjs'
import { createResidentButler } from './resident-butler.mjs'
import { createModelProfiles } from './model-profiles.mjs'
import { streamRobotVideo } from './robot-video.mjs'
import { streamCompatibleCamera } from './camera-playback.mjs'
import { cameraFrames } from './camera-frames.mjs'
import { createScheduler } from './scheduler.mjs'
import { createScheduleRoutes } from './tasks/routes.mjs'
import { taskSettings } from './task-settings.mjs'
import { createTaskService } from './tasks/service.mjs'
import { createTransferService } from './transfers/service.mjs'
import { runScheduledAgent } from './tasks/agent.mjs'
import { createSelfInspectTools } from './self-inspect.mjs'
import { createSkillRegistry } from './skill-loader.mjs'
import { createVoiceInput } from './voice.mjs'
import { createPushToTalkInput } from './voice-asr.mjs'
import { createSpeechOutput } from './voice-tts.mjs'
import { createChatVoice } from './chat-voice.mjs'
import { createVoiceMemory } from './voice-memory.mjs'

const runtimeMode = process.env.HOUSEHOLD_RUNTIME_MODE || 'compat'
const lanConfig = readLanSettings()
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
const streams = createEventStreams({ allowBroadcast: session => !accessFor(session).restricted })
const broadcastEvent = streams.emit
const logins = createSessions({ onEnd })
const { sessions, sessionFor, endSession } = logins
const cameras = cameraOptions()
const cameraAgentEnabled = ['read', 'ptz'].includes(cameras.agentCamera)
const oauth = createOAuth({
  ...logins,
  authorizeApp: async (flow, grant, token) => appGrant.install(flow, grant, await readCurrentMember(token), accounts),
  enroll: (...args) => remote.auth.enroll(...args),
  discard: grant => remote.auth.keys.discard(grant),
})
let remote
const memoryStore = createMemoryStore()
const transfers = createTransferService({
  memoryStore, changed: owner => notifyOwner(owner, 'transfer_changed'),
})
const { catalog, commands, accounts, appGrant, deviceAccess, remoteComputers, trustedPhones } = memoryStore
function accessFor(session) {
  const scope = session?.site?.remote ? 'remote' : 'home'
  // Before any assistant accounts have been provisioned, legacy local HA logins
  // can use the dashboard without a separate member lookup (including offline).
  const legacy = scope === 'home' && session && !session.owner && !deviceAccess.requiresIdentity()
  return deviceAccess.forOwner(legacy ? 'legacy' : session && accounts.resolve(session)?.owner, scope)
}
const tplinkCamera = runtimeMode === 'hybrid' ? createTplinkCamera({ ptz: cameras.ptz, accessFor }) : null
const ps5 = lanConfig.ps5 ? createPs5Wake() : null
const monitor = createGameMonitor({
  ps5, enabled: lanConfig.ps5 && lanConfig.gameMonitor, samples: memoryStore.gameSamples,
})
const gameCenter = ps5 && createGameCenter({ monitor, psn: lanConfig.gamePsn ? createPsnDirect() : null })
const lanStatus = createLanStatus({
  config: lanConfig, ps5, gameCenter, accessFor, member: session => accounts.resolve(session)?.owner,
  lookupName: identity => catalog.names.lookup('lan', identity),
  async dispatchPower(session, deviceId, { operationId, source = 'chat', action }, run) {
    const stamp = session.sessionStamp
    // The remote entrance keeps its existing extra membership check. Local
    // operations rely on the bound, unlocked dashboard session and pairing.
    if (session.site.remote) await verifyMember(session)
    checkAccountStamp(session, stamp)
    const scope = [session.owner, accounts.resolve(session)?.owner, session.site.origin, stamp]
    return commands.submit(scope, { deviceId, action }, operationId, async () => {
      const result = await run()
      memoryStore.recordActionAudit({ source, deviceName: 'PS5', room: '游戏与网络', entityId: 'lan_ps5_0',
        domain: 'household_ps5', service: action, outcomeStatus: result.status })
      return result
    }, 'ps5-' + action + '-v1')
  },
})
const haimababiProvider = runtimeMode === 'hybrid' ? createHaimababiProvider() : null
const haimababi = haimababiProvider && createHaimababiCamera({
  provider: haimababiProvider, accessFor, memberAllowed: session => Boolean(accounts.resolve(session)),
})
const kudoudingProvider = runtimeMode === 'hybrid' ? createKudoudingProvider() : null
const kudouding = kudoudingProvider && createKudoudingCamera({
  provider: kudoudingProvider, accessFor, ptz: cameras.kudoudingPtz, memberAllowed: session => Boolean(accounts.resolve(session)),
})
const cameraRuntime = fileURLToPath(new URL('../runtime/', import.meta.url))
const appLogin = createAppLogin({ accounts, appGrant, logins })
const phoneLogin = createPhoneLogin({
  store: trustedPhones, accounts, appGrant, logins, homeSession: appLogin.resumePhone,
  remoteSession: (site, record) => remote.auth.resumePhone(site, record),
  onEnroll: session => personalTasks.bindPhone(session),
})
const trusted = await createTrustedAccess({ local, logins, oauth,
  dbPath: memoryStore.dbPath, env: process.env, remoteKeys: () => remote?.auth.keys })
const water = process.platform === 'win32' && memoryStore.dbPath !== ':memory:' ? createPhilipsWater({
  store: waterStore(dirname(memoryStore.dbPath)), accessFor,
  lookupName: catalog.names.lookup,
  onChange() {
    for (const session of sessions.values()) {
      if (waterAccess(session) && water.visible?.(session) !== false) streams.emit('water_changed', {}, session)
    }
  },
  onFilterLow(percent) {
    void daemon.emitAlert({ source: 'philips-water', alertKey: 'philips:filter_life',
      title: '净水器滤芯剩余寿命偏低', severity: 'warning', cooldownMs: 86_400_000,
      summary: '五合一滤芯剩余寿命为 ' + percent + '%，请准备更换滤芯。' }).catch(() => {})
  },
}) : null
const projectHA = (snapshot, raw) => catalog.names.project(water ? withoutHAWater(snapshot) : catalog.project(snapshot, raw))
function projectMemberDevices(snapshot, raw, session) {
  const visible = projectHA(snapshot, raw)
  const version = kudoudingProvider?.version()
  const binding = kudoudingBinding(cameraRuntime, version)
  const memberView = binding && !session.site.remote
    ? withoutBackupVideo(visible, binding, catalog.names.lookup('kudouding', version)) : visible
  return scopeDevices(memberView, accessFor(session))
}
const deviceState = createDeviceState({
  project: projectMemberDevices,
  projectionVersion: session => [catalog.names.externalVersion(), kudoudingProvider?.version(), accessFor(session).revision].join(':'),
  emit: streams.emit, restrict: snapshot => remote.policy.restrict(snapshot),
  onInvalidate(session, reason) {
    session.cameraPlayback?.abort()
    delete session.cameraPlayback
    session.cameraStreams?.clear()
    delete session.voiceGrant
    if (reason !== 'offline') {
      chatVoice.clear(session)
      cameraTools.cancel(session)
      haimababi?.cancel(session)
      kudouding?.cancel(session)
    }
    if (reason !== 'offline') session.omni?.stop('设备授权已变化，请重新拨打。')
  },
  mode: process.env.HOUSEHOLD_DEVICE_SYNC || (runtimeMode === 'hybrid' ? 'events' : 'poll'),
})
const direct = createDirectService({
  catalog, commands, water, lanStatus, history: memoryStore.indexDeviceHistory, recordAudit: memoryStore.recordActionAudit,
  onChange() {
    for (const session of sessions.values()) deviceState.invalidate(session)
  },
})
const provider = createProvider({
  commands, catalog, water, accessFor, readFresh: getHADevices, invalidate: deviceState.invalidate, remotePolicy: () => remote.policy,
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
const models = createModelProfiles()
const modelOverrides = new WeakMap()
const voiceInput = createVoiceInput()
const voiceCall = createVoiceCall({ getPersona: personas.current })
const voiceFor = session => modelOverrides.get(session)?.voice ?? voiceCall
const modelFor = session => models.resolve(modelOverrides.get(session)?.selection)
const pushInput = createPushToTalkInput()
const speechOutput = createSpeechOutput()
const chatVoice = createChatVoice({ input: pushInput, output: speechOutput, defaultVoice: voiceCall.defaultVoice })
const voiceStatus = {
  configured: pushInput.configured, recognition: pushInput.model,
  ttsConfigured: speechOutput.configured, playback: speechOutput.model,
}
const vision = createOmniVision({ getPersona: personas.current })
const childActivity = createChildActivity({ camera: tplinkCamera, vision, accessFor, emit: streams.emit })
const cameraTools = createCameraTools({
  camera: tplinkCamera, haimababi, kudouding, vision, accessFor, options: cameras, getDevices: getHADevices, frames: visionFrames,
  lookupName: catalog.names.lookup,
  canViewRemote: id => remote.policy?.canView(id),
})

function canUseCameraAgent(site) {
  return cameraAgentEnabled && (!site.remote || remote.policy.vision) && (site.secure || site.origin === origin)
}

function canUseVoice(site) {
  return (!site.remote || remote.policy.voice) && (site.secure || site.origin === origin)
}

function modelChoices(session) {
  const site = session.site
  return !site.remote && (site.setup || site.secure) && accounts.resolve(session) ? models.metadata : null
}

function modelStatus(session) {
  const call = voiceFor(session)
  return {
    ...agentStatus(modelFor(session)), agentOverride: modelOverrides.has(session),
    omniConfigured: canUseVoice(session.site) && call.configured, callModel: call.model,
  }
}

async function changeModel(request, response, session, url) {
  requireSession(session)
  if (url.search || session.site.remote || !(session.site.setup || session.site.secure) ||
      (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) {
    throw new HomeAssistantError('请在本机或家庭 HTTPS 看板切换模型。', 403)
  }
  const input = await body(request, 1024)
  if (input?.sessionStamp !== session.sessionStamp) throw new HomeAssistantError('登录已变化，请刷新页面。', 409)
  const identity = await identifyMember(session)
  checkAccountStamp(session, input.sessionStamp)
  if (identity.unavailable || !modelChoices(session)) throw new HomeAssistantError('请先登录管家账号。', 403)
  if (session.omni || memberAgents.get(session)?.status().busy || session.ephemeral?.status().busy) {
    throw new HomeAssistantError('请等本次回答或通话结束后再切换模型。', 409)
  }
  const selection = models.select(input)
  if (selection) {
    const voice = createVoiceCall({ getPersona: personas.current, agentConfig: models.resolve(selection) })
    modelOverrides.set(session, { selection, voice })
  } else modelOverrides.delete(session)
  // A grant or a private observation issued for one model cannot be replayed
  // after switching. Ordinary member history is rebuilt on the next turn.
  delete session.voiceGrant
  cameraTools.forget(session)
  const status = modelStatus(session)
  streams.emit('model-changed', { ...status, sessionStamp: session.sessionStamp }, session)
  return send(response, 200, status)
}

async function verifyVoiceAccess(session) {
  // Keep the normal identity check. If HA cannot be reached, the bound local
  // login can still talk to the directly connected appliance. Every HA device
  // action continues to check its own delegation.
  try { await verifyMember(session) }
  catch (error) {
    requireSession(session)
    if (!session.trusted || !waterAccess(session) || ![502, 503, 504].includes(error.status) ||
        session.trusted.state() === 'reconnect' || water?.cached()?.controlBlocked !== false) throw error
  }
}

function onEnd(id, session) {
  if (session.appSession || session.phone) streams.emit('account-changed', {}, session)
  chatVoice.clear(session)
  cameraTools.cancel(session)
  childActivity.cancel(session)
  tplinkCamera?.cancel(session)
  haimababi?.cancel(session)
  kudouding?.cancel(session)
  direct.cancel(session)
  water?.cancel(session)
  deviceState.close(session)
  streams.close(session)
  session.ephemeral?.abort()
  memberAgents.get(session)?.abort()
  memberAgents.delete(session)
  if (session.site.remote || session.appSession || !session.owner) return
  return Promise.all([
    trusted.cancel(id, session),
    remote && session.site.setup && remote.auth.keys.cancel({ owner: session.owner, sessionId: id }),
  ])
}

let butler
let daemon
let scheduler
let personalTasks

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

async function buildRuntimeSummary(current, sessionKey, session) {
  let agentInfo = { configured: false }
  try {
    const cfg = modelFor(session)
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
    vision: { configured: vision.configured, model: vision.model, modes: [
      ...(cameraAgentEnabled && vision.configured ? ['主 Agent 按需选择和对照已授权的摄像头'] : []),
      ...(cameraTools.catalog.some(tool => tool.name === 'control_ptz') ? ['允许控制已授权的直连云台'] : []),
      ...(cameraAgentEnabled && agentInfo.configured && vision.configured && cameras.visionMinutes
        ? ['本机或家庭 HTTPS 可追问近期观察，文字摘要最多保留 ' + cameras.visionMinutes + ' 分钟'] : []),
    ] },
    voice: {
      ...voiceStatus,
      input: '按住录音，松开后识别为文字',
      chat: '与打字共用对话模型、历史、记忆和工具',
      output: '默认文字，勾选语音回复后朗读新回复',
    },
    butler: current.status(),
    daemon: daemon.status(),
    scheduler: scheduler.status(sessionKey),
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

function makeButler(sessionKey, memberMemory = null, store = memoryStore, session) {
  const stamp = session?.sessionStamp
  const scoped = Boolean(session && accessFor(session).restricted)
  const current = createResidentButler({
    readLanStatus: lanStatus.reader(session),
    transferStatus: transfers.reader(session),
    getPersona: personas.current,
    toolCatalog: cameraTools.catalog,
    memoryStore: store,
    sessionKey,
    memberMemory,
    allowPatrol: !scoped,
    getPluginTools: () => scoped ? [] : pluginHost.getAgentTools(),
    getProposalTools: () => scoped ? [] : [pluginHost.createProposalTool()],
    getSelfInspectTools: (recordTool) => scoped ? [] : createSelfInspectTools({
      getRuntimeSummary: () => buildRuntimeSummary(current, sessionKey, session),
      memoryStore,
      recordTool,
    }),
    getSkillTools: (recordTool) => skillRegistry.createSkillTools(recordTool),
    getSkillPromptSummary: () => skillRegistry.promptSummary(),
    getScheduleTools: record => (!session && sessionKey !== 'household') ||
      (session && !personalTasks.privateSite(session.site)) ? [] : scheduler.createScheduleTools(record, () => {
        checkAccountStamp(session, stamp)
        const grant = personalTasks.grantFor(session)
        if (grant.owner !== sessionKey) throw new HomeAssistantError('请先重新登录管家账号。', 403)
        return grant
      }),
  })
  return current
}

// Patrol, schedules and plugins retain a separate, household-only context.
butler = makeButler('household')

async function adminContext(session) {
  return session.trusted ? verifyMember(session) : identifyMember(session)
}

// A restored login can use its own records while HA is offline. Check the
// current HA role separately before showing or changing shared settings.
async function settingsContext(session) {
  const stamp = session.sessionStamp
  const context = await memberContext(session)
  if (!session.trusted || session.appSession) return context
  try {
    const identity = await verifyMember(session)
    checkAccountStamp(session, stamp)
    if (identity.isAdmin) return { ...context, isAdmin: true, memory: memoryStore.manager.forMember(context.owner, true) }
  } catch (error) {
    checkAccountStamp(session, stamp)
    if (error.status === 401) throw error
  }
  return context
}

function checkAccountStamp(session, stamp) {
  requireSession(session)
  if (stamp !== session.sessionStamp) throw new HomeAssistantError('管家账号已切换，请刷新页面。', 409)
}

async function identifyMember(session) {
  requireSession(session)
  if (session.trusted) {
    registerAssistantMember(session)
    return { isAdmin: false }
  }
  if (session.site.remote) {
    const identity = await verifyMember(session)
    registerAssistantMember(session, identity.name)
    return { isAdmin: false }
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
  if (!identity) return { isAdmin: false, unavailable: true }
  const owner = memberKey(identity.id)
  if (session.owner && session.owner !== owner) {
    throw new HomeAssistantError('家庭成员已变更，请重新连接。', 401)
  }
  session.owner = owner
  requireSession(session)
  registerAssistantMember(session, identity.name)
  return identity
}

function registerAssistantMember(session, name) {
  accounts.rememberMember(session.owner, name)
  session.accountState ??= assistantState(session)
}

function assistantState(session) {
  const account = accounts.resolve(session)
  if (account) return account.protected ? 'active' : 'legacy'
  return accounts.setupRequired(session.owner) ? 'empty' : 'locked'
}

// The native panel writes through a separate SQLite connection. Recheck
// on every request, before a socket upgrade, and while a client is idle.
function syncAssistant(session) {
  if (!session) return
  if (session?.accountState && session.accountState !== assistantState(session)) {
    switchAssistant(session, null, true)
  } else if (session.owner) {
    const revision = accessFor(session).revision
    if (session.accessRevision !== undefined && session.accessRevision !== revision) {
      switchAssistant(session, session.assistant, true, true)
    }
    session.accessRevision = revision
  }
  return session
}

function switchAssistant(session, next, passive = false, permissionsOnly = false) {
  if (!permissionsOnly) {
    personalTasks?.logout(session.sessionStamp)
    modelOverrides.delete(session)
  }
  // A login may still own active streams, speech grants and callbacks for
  // the outgoing account. A new account never inherits any of those.
  delete session.voiceGrant
  session.omni?.stop('管家账号已切换，通话已结束。')
  session.remoteChat?.abort()
  session.ephemeral?.abort()
  memberAgents.get(session)?.abort()
  memberAgents.delete(session)
  delete session.remoteChat
  delete session.ephemeral
  session.suggestions?.clear()
  session.pendingActions?.clear()
  chatVoice.clear(session)
  session.cameraPlayback?.abort()
  delete session.cameraPlayback
  session.cameraStreams?.clear()
  deviceState.close(session)
  direct.cancel(session)
  water?.cancel(session)
  childActivity.cancel(session)
  cameraTools.cancel(session)
  tplinkCamera?.cancel(session)
  haimababi?.cancel(session)
  kudouding?.cancel(session)
  session.assistant = next
  session.accountState = assistantState(session)
  session.accessRevision = accessFor(session).revision
  session.sessionStamp = nonce()
  if (passive) streams.emit('account-changed', { sessionStamp: session.sessionStamp }, session)
  streams.close(session)
}

async function handleAccount(request, response, site, id, session) {
  if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
  const stamp = session.sessionStamp
  const secure = Boolean(site.secure || site.origin === origin)
  const view = () => accounts.view(session, secure)
  const check = () => checkAccountStamp(session, stamp)
  const input = request.method === 'POST' ? await body(request, 2048) : null
  check()
  if (['list', 'create', 'reset', 'delete'].includes(input?.action)) {
    return send(response, 403, { error: '账号管理仅限电脑控制后台的「管家配置 → 账号中心」。' })
  }
  // Locking only revokes access to this session. It must still work if HA
  // goes offline while somebody is handing the device to another person.
  if (input?.action !== 'lock') {
    const identity = await identifyMember(session)
    check()
    if (identity.unavailable || !session.owner) {
      if (request.method !== 'GET') return send(response, 503, { error: '暂时无法核实家庭成员身份。' })
      const account = accounts.resolve(session)
      return send(response, 200, { available: false, secure, sessionStamp: stamp,
        locked: Boolean(session.owner && !account), protected: Boolean(session.owner && account?.protected !== false),
        name: '', preferences: {} })
    }
  }
  if (request.method === 'GET') return send(response, 200, { ...view(), ...modelChoices(session) })
  if (input?.sessionStamp !== stamp) return send(response, 409, { error: '登录已变化，请刷新页面。' })
  const { action } = input
  const fields = { login: ['name', 'password'], lock: [],
    changePassword: ['oldPassword', 'password'], preferences: ['preferences'] }
  if (typeof action !== 'string' || !Object.hasOwn(fields, action) ||
      Object.keys(input).some(key => !['action', 'sessionStamp', ...fields[action]].includes(key))) {
    return send(response, 400, { error: '账号操作参数无效。' })
  }
  if (action === 'preferences') {
    accounts.preferences(session, input.preferences)
    return send(response, 200, view())
  }
  if ((!secure && action !== 'lock') || (site.remote && action === 'changePassword')) {
    return send(response, 403, { error: '请使用家中 HTTPS 看板或控制端修改密码，登录需使用 HTTPS 或控制端。' })
  }
  if (action === 'lock' && !accounts.resolve(session)?.protected) {
    return send(response, 409, { error: '请先为默认账号设置名称和密码。' })
  }
  if ((session.appSession || session.computer || session.phone) && action === 'lock') {
    phoneLogin.forget(session)
    personalTasks.logout(session.sessionStamp)
    response.setHeader('Set-Cookie', cookie(site, sessionCookie, '', 0))
    if (site.remote) remote.auth.computer.forget(request, response, session)
    await endSession(id, session)
    return send(response, 200, { locked: true, sessionStamp: nonce() })
  }
  if ((session.appSession || session.computer || session.phone) && action === 'login') {
    return send(response, 409, { error: '请先锁定当前账号，再登录其他账号。' })
  }
  const next = action === 'lock' ? null : await accounts.authenticate(session, input, check)
  // A password change invalidates the previous version immediately, including
  // in the delegated session's own guard. Only this request may advance it.
  if (action === 'changePassword') {
    // The password update revoked the old key in SQLite. Keep just this
    // password-confirmed session, without any persistent phone trust.
    delete session.phone
    delete session.phoneEnrollUntil
    if (session.appSession) session.assistant = next
  }
  if (action === 'lock') phoneLogin.forget(session)
  check()
  const newId = logins.rotate(id, session)
  switchAssistant(session, next)
  response.setHeader('Set-Cookie', cookie(site, sessionCookie, newId, Math.ceil((session.mustEndAt - Date.now()) / 1000)))
  if (site.remote && action === 'login') remote.auth.computer.unlocked(session, response)
  if (action === 'changePassword') {
    for (const [otherId, other] of sessions) {
      if (other === session || other.owner !== session.owner) continue
      if (other.assistant?.owner !== next.owner) continue
      if (other.appSession) void endSession(otherId, other).catch(() => {})
      else switchAssistant(other, null, true)
    }
  }
  return send(response, 200, view())
}

async function memberContext(session) {
  const stamp = session.sessionStamp
  const identity = await identifyMember(session)
  checkAccountStamp(session, stamp)
  const account = accounts.resolve(session)
  if (session.owner && !account) throw new HomeAssistantError('请先登录管家账号。', 423)
  if (identity.unavailable) {
    // An unverifiable login never inherits a household or personal transcript.
    if (accessFor(session).restricted) throw new HomeAssistantError('暂时无法核对账号的设备授权，请稍后重试。', 503)
    session.ephemeral ??= makeButler('guest', null, null)
    return { chat: session.ephemeral, memory: null }
  }
  const { owner } = account
  session.ephemeral = null
  const memory = memoryStore.manager.forMember(owner, identity.isAdmin)
  const readLanStatus = lanStatus.reader(session)
  if (session.consoleGrant !== readLanStatus?.wakeId) {
    session.remoteChat?.abort()
    delete session.remoteChat
    memberAgents.get(session)?.abort()
    memberAgents.delete(session)
    session.consoleGrant = readLanStatus?.wakeId
  }
  if (session.site.remote) {
    session.remoteChat ??= createResidentButler({
      getPersona: personas.current, sessionKey: owner, memoryStore, memberMemory: memory,
      toolCatalog: cameraTools.catalog, allowedTools: scopedRemoteTools(readLanStatus), readLanStatus, allowPatrol: false,
    })
    return { chat: session.remoteChat, memory, owner, isAdmin: false }
  }
  if (!memberAgents.has(session)) memberAgents.set(session, makeButler(owner, memory, memoryStore, session))
  return { chat: memberAgents.get(session), memory, owner, isAdmin: identity.isAdmin }
}

function scopedRemoteTools(reader) {
  return reader?.remote && reader.wake ? new Set([...remote.policy.tools, ps5Tool.name]) : remote.policy.tools
}

daemon = createHomeAssistantDaemon({
  memoryStore,
  project: water ? snapshot => withWater(projectHA(snapshot), water.cached()) : projectHA,
  ignorePhilips: Boolean(water),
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

function notifyOwner(owner, event, data = {}) {
  for (const session of sessions.values()) {
    if (personalTasks.privateSite(session.site) && accounts.resolve(session)?.owner === owner) {
      streams.emit(event, { ...data, sessionStamp: session.sessionStamp }, session)
    }
  }
}

function notifyTaskOwner(owner, resultId) {
  notifyOwner(owner, 'task_changed', { resultId })
}

personalTasks = createTaskService({
  memoryStore, settings: taskSettings(), trusted, daemon, getPersona: personas.current,
  scopeTaskDevices: (snapshot, access) => ({
    ...snapshot, devices: snapshot.devices.filter(device => water?.canReadDevice(device.id, access)),
  }),
  modelConfigured: () => agentStatus().agentConfigured, runAgent: runScheduledAgent,
  changed: notifyTaskOwner,
})

scheduler = createScheduler({
  personal: personalTasks,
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
  onScheduleChanged: (_task, owner) => owner ? notifyTaskOwner(owner) : broadcastEvent('schedule_updated', { changed: true }),
})
const { createMemberSchedule, scheduleView, handleScheduleCreate, handleScheduleAction } = createScheduleRoutes({
  memoryStore, scheduler, personalTasks, commandScope, memberContext, verifyMember, checkAccountStamp,
})

void pluginHost.loadAllEnabled().catch(() => {})
daemon.start()
water?.start()
scheduler.start()
updateReports()
const reportTimer = setInterval(updateReports, 5 * 60_000)
reportTimer.unref()

function updateReports(snapshot) {
  try { memoryStore.reports.tick(snapshot) }
  catch { console.warn('家庭简报暂时无法更新。') }
}

function getDevices(session, options) {
  return readInventory(session, water, () => getHADevices(session, options), options)
}

function dashboardDevices(session, options) {
  return readInventory(session, water, () => deviceState.read(session, options), options)
}

async function getHADevices(session, options) {
  const start = performance.now()
  const scope = session.site.remote
  try {
    const snapshot = await withHomeAssistant(session, async token => {
      const devices = await readDevices(token,
        { ...options, project: (snapshot, raw) => projectMemberDevices(snapshot, raw, session),
          visibleOnly: true, includeDiagnostics: !scope && Boolean(options?.includeDiagnostics) })
      requireSession(session)
      const visible = scope ? remote.policy.restrict(devices) : devices
      if (options?.groupCameras) applyCameraGroups(visible, await readCameraGroups(token, visible, options.signal))
      return visible
    })
    requireSession(session)
    metrics.record('ha_fresh', performance.now() - start)
    return snapshot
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
  // Explicit, user-selected video source for older clients, independent of chat.
  if (session.looking) throw new HomeAssistantError('管家正在看图，请稍后再试。', 409)
  const disconnected = new AbortController()
  response.once('close', () => disconnected.abort())
  session.cameraPlayback ??= new AbortController()
  const signal = AbortSignal.any([disconnected.signal, session.cameraPlayback.signal,
    AbortSignal.timeout(Math.max(0, session.mustEndAt - Date.now()))])
  let answer
  session.looking = true
  try {
    let image
    for await (const jpeg of visionFrames(session, entityId, signal)) {
      image = jpeg
      break
    }
    checkAccountStamp(session, input.sessionStamp)
    if (image) answer = await vision.ask(message, image, signal, () => checkAccountStamp(session, input.sessionStamp))
    checkAccountStamp(session, input.sessionStamp)
    if (!answer) throw new HomeAssistantError('未能获取摄像头画面。', 502)
  } catch (error) {
    if (signal.aborted && !disconnected.signal.aborted) throw new HomeAssistantError('登录或设备授权已变化。', 401)
    throw error
  } finally {
    session.looking = false
  }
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
  if (session.site.remote || accessFor(session).restricted) {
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
  const stamp = session.sessionStamp
  return {
    ...provider(session, approval),
    createPendingAction: input => {
      checkAccountStamp(session, stamp)
      const record = store.createPendingAction(input)
      if (!session.site.remote) notify(record)
      return record
    },
    recordAudit(entry) {
      const audit = memoryStore.recordActionAudit(entry)
      if (audit.outcomeStatus !== 'updated' || audit.source === 'schedule_approved' || member === null) return
      // Learning is optional. A failed observation must never cause a device retry.
      const record = memory => {
        if (stamp === session.sessionStamp && isCurrent(session)) memory?.observe(audit)
      }
      try {
        if (member) record(member)
        else void memberContext(session).then(({ memory }) => record(memory)).catch(() => {})
      } catch { console.warn('本次个人习惯学习未完成。') }
    },
  }
}

async function handleDeviceControl(request, response, session) {
  const stamp = session.sessionStamp
  const input = await body(request, 2048)
  if (!input || typeof input !== 'object' || Array.isArray(input)) return send(response, 400, { error: '无效的设备操作。' })
  if ((session.site.remote || input.sessionStamp !== undefined) && input.sessionStamp !== session.sessionStamp) {
    return send(response, 403, { error: '请刷新设备列表。' })
  }
  const { sessionStamp, operationId, ...command } = input
  if (['prepare_standby', 'standby'].includes(command.action)) {
    const reader = lanStatus.reader(session)
    const prepare = command.action === 'prepare_standby'
    if (!reader?.standby || reader.wakeId !== command.deviceId || sessionStamp !== stamp ||
        typeof operationId !== 'string' || !/^[A-Za-z0-9_-]{16,96}$/.test(operationId) ||
        Object.keys(command).length !== (prepare ? 2 : 3) || (!prepare && typeof command.confirmationId !== 'string')) {
      throw new HomeAssistantError('请在家庭看板的游戏中心核对待机权限并确认。', 403)
    }
    const result = prepare ? await reader.prepareStandby(operationId)
      : await reader.standby({ operationId, source: 'dashboard', confirmationId: command.confirmationId })
    return send(response, 200, result)
  }
  if (command.action === 'wake') {
    const reader = lanStatus.reader(session)
    if (!reader?.wake || reader.wakeId !== command.deviceId || sessionStamp !== stamp || !operationId ||
        Object.keys(command).length !== 2) {
      throw new HomeAssistantError('请核对 PS5 配对与当前登录权限，刷新看板后再试。', 403)
    }
    const result = await reader.wake({ operationId, source: 'dashboard' })
    return send(response, 200, result)
  }
  const philipsOnly = Boolean(water && (isWaterId(command.deviceId) || command.action === 'set_preset'))
  if (philipsOnly) {
    requireSession(session)
    if (!waterAccess(session) || !isWaterId(command.deviceId) || sessionStamp !== session.sessionStamp || !operationId) {
      throw new HomeAssistantError('请在本机或家庭 HTTPS 看板刷新净水器后再操作。', 403)
    }
  } else await verifyMember(session)
  const snapshot = philipsOnly ? await getDevices(session, { philipsOnly }) : await getHADevices(session)
  prepareDeviceControl(snapshot, command)
  checkAccountStamp(session, stamp)
  const scope = session.site.remote ? [session.owner, session.site.origin, session.sessionStamp] :
    philipsOnly ? [session.site.origin, session.sessionStamp] : commandScope(session)
  const result = await commands.submit(scope, command, operationId, () => {
    checkAccountStamp(session, stamp)
    return executeDeviceControl(snapshot, command, controlRuntime(session, philipsOnly ? null : undefined))
  })
  requireSession(session)
  return send(response, result.status === 'pending_confirmation' ? 202 : 200, result)
}

async function handleProactive(request, response, session) {
  const stamp = session.sessionStamp
  const post = request.method === 'POST'
  const input = post ? await body(request, 2048) : null
  if (post && input?.sessionStamp !== session.sessionStamp) {
    return send(response, 401, { error: '登录已切换，请刷新页面。' })
  }
  const { memory, owner } = await memberContext(session)
  checkAccountStamp(session, stamp)
  if (!memory) return send(response, 503, { error: '暂时无法确认家庭成员身份。' })
  const store = accessFor(session).restricted ? {
    getSchedule: memoryStore.getSchedule, commands,
    listActionAudit: () => [], listPatrolEvents: () => [], reports: { tick: () => ({}) },
  } : memoryStore
  const context = { session, owner, commandScope: commandScope(session), memory, store }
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
  try { snapshot = await dashboardDevices(session, { signal: AbortSignal.timeout(12_000) }) }
  catch (error) { if (error.status === 401) throw error }
  checkAccountStamp(session, stamp)
  return send(response, 200, memoryStore.proactive.list({ ...context, snapshot }))
}

async function respondToChat(request, response, session, site, url) {
  const stamp = session.sessionStamp
  const selected = modelOverrides.get(session)
  const input = await body(request)
  checkAccountStamp(session, stamp)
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
  const samePage = !url.search && (!request.headers['sec-fetch-site'] || request.headers['sec-fetch-site'] === 'same-origin')
  if (!samePage) return send(response, 403, { error: '请从家庭管家对话页发起请求。' })
  const offerTools = !mode && canUseCameraAgent(site) && input.sessionStamp === stamp
  const speak = input.speak === true && !mode && samePage && canUseVoice(site) &&
    speechOutput.configured && input.sessionStamp === session.sessionStamp
  const finalReply = result => speak && isCurrent(session) ? chatVoice.prepareReply(session, result) : result
  const thinking = input.thinking === true
  const stream = !mode && thinking && request.headers.accept?.split(',').some((part) => part.trim() === 'application/x-ndjson')
  const writeEvent = (event) => {
    if (response.destroyed || stamp !== session.sessionStamp) return
    if (!response.headersSent) {
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8' })
    }
    response.write(`${JSON.stringify(event)}\n`)
  }
  let turnTools
  const disconnected = new AbortController()
  const abort = () => disconnected.abort()
  response.once('close', abort)
  try {
    let snapshot
    const { chat, memory } = await memberContext(session)
    checkAccountStamp(session, stamp)
    if (selected !== modelOverrides.get(session)) throw new HomeAssistantError('对话模型刚刚切换，请重新发送。', 409)
    if (response.destroyed) return
    if (offerTools) turnTools = cameraTools.turn(session, session, message, disconnected.signal)
    const controls = controlRuntime(session, memory)
    const result = await chat.send({
      message,
      modelConfig: modelFor(session),
      thinking,
      mode,
      turnTools,
      onReasoning: stream ? (text) => writeEvent({ type: 'reasoning', text }) : undefined,
      getDevices: options => options?.philipsOnly && water ? getDevices(session, options)
        : (snapshot ??= getDevices(session, { includeDiagnostics: true, signal: options?.signal })),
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
    checkAccountStamp(session, stamp)
    if (result.historyChanged) stopOutdatedCalls()
    if (result.queued) {
      return send(response, 202, result)
    }
    if (!memory && !result.cameraLabel) result.memoryWarning = '暂时无法确认家庭成员身份，本次仅使用临时对话，未读取或写入记忆。'
    if (response.destroyed) return
    const reply = finalReply(result)
    if (stream) writeEvent({ type: 'result', ...reply })
    else send(response, 200, reply)
  } catch (error) {
    if (stamp !== session.sessionStamp && !response.headersSent) {
      return send(response, 409, { error: '管家账号已切换。' })
    }
    if (!response.headersSent) throw error
    writeEvent({ type: 'error', ...errorResponse(error) })
  } finally {
    response.off('close', abort)
    turnTools?.close()
    if (stream && response.headersSent && !response.destroyed) response.end()
  }
}

async function handlePluginAction(request, response, session) {
  const input = await body(request)
  if (accessFor(session).restricted) throw new HomeAssistantError('当前账号不能管理全屋插件。', 403)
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

function commandScope(session) {
  const account = accounts.resolve(session)
  const scope = [session.owner, session.site.origin]
  if (!account && session.owner) return [...scope, 'locked', session.sessionStamp]
  return account && account.owner !== session.owner ? [...scope, account.owner] : scope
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
  if (site.remote && !remote.policy.allows(method, url.pathname)) {
    return send(response, 404, { error: '这个页面不存在。' })
  }

  if (method === 'GET' || method === 'HEAD') {
    if (url.pathname.startsWith('/auth/app/')) {
      if (method !== 'GET' || site.origin !== origin || request.socket?.remoteAddress !== local.host ||
          Object.keys(request.headers).some(key => key === 'forwarded' || key === 'x-real-ip' || key.startsWith('x-forwarded-'))) {
        return send(response, 403, { error: '请在电脑控制后台发起授权。' })
      }
      if (url.pathname === '/auth/app/setup') {
        const appFlow = appGrant.consume(url.searchParams.get('ticket'))
        return redirect(response, oauth.begin(response, site, { appFlow }))
      }
      const success = url.pathname === '/auth/app/complete' && appGrant.status().owner
      response.writeHead(success ? 200 : 400, { 'Content-Type': 'text/plain; charset=utf-8' })
      return response.end(success ? '默认连接已授权。请回到电脑控制后台的账号中心，点击「刷新」。可以关闭此页。' :
        '默认连接未完成。请回到电脑控制后台的账号中心重新授权。')
    }
    if (site.remote && url.pathname === ANDROID_LINKS_PATH) {
      if (url.search) return send(response, 404, { error: '这个页面不存在。' })
      const content = remote.policy.android.assetLinks
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(content) })
      response.end(method === 'HEAD' ? undefined : content)
      return
    }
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
    if (await serveAsset(response, method, url.pathname, transfers.available(site))) return
  }

  if (method === 'POST' && url.pathname === '/api/task-feed' && !url.search) {
    return personalTasks.feed(request, response, site)
  }
  const browserCookies = cookies(request, site)
  const id = browserCookies.get(sessionCookie)
  const session = syncAssistant(sessionFor(id, site, method === 'POST'))
  if (session && !session.owner && deviceAccess.requiresIdentity() &&
      !['/api/logout', '/api/account'].includes(url.pathname)) {
    await identifyMember(session)
    syncAssistant(session)
  }
  if (session && ps5 && ['/api/session', '/api/devices', '/api/devices/control', '/api/chat', '/api/catalog',
      '/api/capabilities', '/api/ps5/center', '/api/ps5/cover'].includes(url.pathname)) {
    await ps5.refresh()
    requireSession(session)
  }
  if (url.pathname === '/api/app/login' && method === 'POST') {
    if (session || url.search) return send(response, 409, { error: '连接已变化，请刷新后重试。' })
    return appLogin.login(request, response, site)
  }
  if (session?.appSession && (url.pathname.startsWith('/api/remote/') || url.pathname.startsWith('/api/trusted/') ||
      url.pathname === '/api/catalog')) {
    return send(response, 403, { error: '默认连接不能用于管理设备授权。' })
  }
  const stamp = request.headers['x-dashboard-session']
  if (stamp && session && stamp !== session.sessionStamp) {
    return send(response, 401, { error: '登录已切换，请重新打开管家。' })
  }
  if (url.pathname === '/api/account' && ['GET', 'POST'].includes(method)) {
    return handleAccount(request, response, site, id, session)
  }
  if (url.pathname === '/api/transfers' || url.pathname.startsWith('/api/transfers/')) {
    requireSession(session)
    if (!session.owner && transfers.available(site) && (await identifyMember(session)).unavailable) {
      return send(response, 503, { error: '暂时无法核实家庭成员，请稍后重试。' })
    }
    return transfers.route(request, response, url, session)
  }
  if (method === 'POST' && url.pathname === '/api/task-push' && !url.search) {
    requireSession(session)
    if (!session.owner) await memberContext(session)
    return personalTasks.manage(request, response, session, site)
  }
  if (url.pathname.startsWith('/api/phone/')) return phoneLogin.route(request, response, site, url, session)
  if (url.pathname.startsWith('/api/trusted/')) return trusted.route(request, response, site, url, id, session)
  const catalogAvailable = runtimeMode === 'hybrid' && !site.remote && (site.secure || site.origin === origin)
  if ((catalogAvailable && url.pathname.startsWith('/api/direct/kudouding/')) ||
      (site.remote && kudouding && url.pathname === kudoudingPreviewPath)) {
    return kudouding.route(request, response, session, url)
  }
  if (catalogAvailable && url.pathname.startsWith('/api/direct/haimababi/')) {
    return haimababi.route(request, response, session, url)
  }
  if (catalogAvailable && url.pathname === '/api/direct/tplink/activity') {
    return childActivity.route(request, response, session, url)
  }
  if ((catalogAvailable && url.pathname.startsWith('/api/direct/tplink/')) ||
      (site.remote && tplinkCamera && dualPreviewPath.test(url.pathname))) {
    return tplinkCamera.route(request, response, session, url)
  }
  if (catalogAvailable && ['/api/catalog', '/api/direct'].includes(url.pathname)) {
    requireSession(session)
    if (accessFor(session).restricted) throw new HomeAssistantError('当前账号不能管理全屋设备目录。', 403)
    return direct.route(request, response, session, url)
  }
  if (url.pathname === '/api/camera-settings' && ['GET', 'POST'].includes(method)) {
    return handleCameraSettings(request, response, session, { site, origin, memberContext: adminContext,
      project: (snapshot, raw) => projectMemberDevices(snapshot, raw, session) })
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
    if (url.pathname === '/api/health') {
      if (site.origin === origin) {
        response.setHeader('X-Household-Transfers', transfers.available(site) ? '1' : '0')
        response.setHeader('X-Household-Android-Browser-Login', remote?.policy.browserLogin ? '1' : '0')
      }
      return send(response, 200, { service: 'household-dashboard', status: 'ok' })
    }
    if (url.pathname === '/auth/login') {
      const view = url.searchParams.get('view')
      const destination = ['capabilities', 'memory', 'account', 'tasks', 'transfers'].includes(view) ? '/#' + view : '/'
      return redirect(response, session ? destination : oauth.begin(response, site, { destination }))
    }
    if (url.pathname === '/auth/callback') return oauth.finishLogin(response, url.searchParams, browserCookies, site)
    if (url.pathname === '/api/session') {
      const access = session?.appSession ? { appSession: true } :
        site.remote ? { remote: true } : remote && site.setup ? { remoteSetup: true } : {}
      Object.assign(access, trusted.describe(site, id, session))
      Object.assign(access, phoneLogin.describe(request, site, session))
      if (site.remote) Object.assign(access, remote.auth.computer.describe(request, session))
      if (site.remote && remote?.policy.browserLogin && request.headers['user-agent']?.split(/\s+/).includes('HouseholdBrowserLogin/1')) {
        access.androidBrowserLogin = true
      }
      if (!session) {
        const app = request.headers['user-agent']?.includes('HouseholdAndroid/1') && appLogin.describe(site)
        return send(response, 200, { authenticated: false, ...app, ...access })
      }
      const { name, greeting } = personas.current()
      if (!session.owner && ((lanStatus.enabled && !site.remote && (site.setup || site.secure)) ||
          (catalogAvailable && (haimababiProvider.version() || kudoudingProvider.version())))) await identifyMember(session)
      const directCamera = site.remote ? tplinkCamera?.previewAuthorization(session)
        : catalogAvailable && tplinkCamera.authorization(session)
      const babyCamera = catalogAvailable && haimababi.authorization(session)
      const nurseryCamera = site.remote ? kudouding?.previewAuthorization(session)
        : catalogAvailable && kudouding.authorization(session)
      const tplinkPtz = Boolean(directCamera && !site.remote && cameras.ptz && tplinkCamera.authorization(session, 'control'))
      const tplinkVision = Boolean(directCamera && !site.remote && tplinkCamera.authorization(session, 'vision'))
      const kudoudingPtz = Boolean(nurseryCamera && !site.remote && cameras.kudoudingPtz && kudouding.authorization(session, 'control'))
      return send(response, 200, {
        authenticated: true,
        accounts: true,
        dashboardVersion: 3,
        ...(transfers.available(site) && (!session.owner || accounts.resolve(session)) && { transfers: true }),
        ...(lanStatus.reader(session) && { lanStatus: true }),
        ...(water && waterAccess(session) && water.visible?.(session) !== false && { philipsDirect: true }),
        ...(catalogAvailable && !session.appSession && !accessFor(session).restricted && { catalog: true }),
        ...((directCamera || babyCamera || nurseryCamera) && { cameraLayout: cameras.layout }),
        ...(nurseryCamera && { kudoudingCamera: true, kudoudingPtz,
          kudoudingVision: Boolean(!site.remote && kudouding.authorization(session, 'vision')),
          kudoudingCameraName: catalog.names.lookup('kudouding', nurseryCamera) }),
        ...(directCamera && { tplinkCamera: true, tplinkPtz, tplinkVision, tplinkAutoplay: cameras.tplinkAutoplay,
          tplinkCameraName: catalog.names.lookup('tplink', directCamera) }),
        ...(babyCamera && { haimababiCamera: true, haimababiVision: Boolean(haimababi.authorization(session, 'vision')),
          haimababiCameraName: catalog.names.lookup('haimababi', babyCamera) }),
        ...(tplinkVision && { childActivity: childActivity.describe(session) }),
        agentCamera: !canUseCameraAgent(site) ? 'off' :
          (tplinkPtz || kudoudingPtz) && cameras.agentCamera === 'ptz' ? 'ptz' : 'read',
        visionMinutes: canUseCameraAgent(site) && !site.remote ? cameras.visionMinutes : 0,
        ...access,
        persona: { name, greeting },
        sessionStamp: session.sessionStamp,
        ...modelStatus(session), ...modelChoices(session),
        voiceConfigured: (!site.remote || remote.policy.voice) && voiceInput.configured(),
        asrConfigured: canUseVoice(site) && pushInput.configured,
        ttsConfigured: canUseVoice(site) && speechOutput.configured,
        visionConfigured: canUseCameraAgent(site) && vision.configured,
        omniVoices,
        omniDefaultVoice: voiceCall.defaultVoice,
        ...(site.remote ? { pendingActionsCount: approvals(session).store.listPendingActions().length } : {
          butler: (memberAgents.get(session) || session.ephemeral || butler).status(),
          daemon: daemon.status(),
          plugins: pluginHost.status(),
          scheduler: scheduler.status(),
          skills: skillRegistry.status(),
          pendingActionsCount: approvals(session).store.listPendingActions().length,
        }),
      })
    }
    if (['/api/ps5/center', '/api/ps5/cover'].includes(url.pathname)) {
      if (!session) return send(response, 401, { error: '请先登录家庭管家。' })
      const reader = lanStatus.reader(session)
      if (!reader?.center || !stamp || stamp !== session.sessionStamp || url.searchParams.size !== 1 ||
          url.searchParams.get('deviceId') !== reader.centerId) {
        throw new HomeAssistantError('游戏中心仅供本机或家庭 HTTPS 入口的已登录成员使用。', 403)
      }
      if (url.pathname === '/api/ps5/center') {
        const result = await reader.center()
        reader.check()
        return send(response, 200, { ...result, sessionStamp: stamp })
      }
      const bytes = await reader.cover()
      reader.check()
      response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': bytes.length })
      return response.end(bytes)
    }
    if (url.pathname === '/api/devices' && session) {
      const currentStamp = session.sessionStamp
      const philipsOnly = Boolean(water && waterAccess(session) && url.searchParams.get('philips') === '1')
      const options = { force: url.searchParams.get('refresh') === '1', philipsOnly }
      const snapshot = await withLanStatus(async () => {
        const base = await dashboardDevices(session, options)
        if (!site.remote && !philipsOnly && !base.haUnavailable && !accessFor(session).restricted) updateReports(base)
        return base
      }, lanStatus.reader(session), options)
      checkAccountStamp(syncAssistant(session), currentStamp)
      return send(response, 200, { ...snapshot, sessionStamp: currentStamp })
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
      return send(response, 200, { events: accessFor(session).restricted ? [] : memoryStore.listPatrolEvents({ limit: 30 }), daemon: daemon.status() })
    }
    if (url.pathname === '/api/plugins' && session) {
      return send(response, 200, { plugins: accessFor(session).restricted ? [] : await pluginHost.listPlugins() })
    }
    if (url.pathname === '/api/capabilities' && session) {
      const scoped = accessFor(session).restricted
      const registered = (scoped ? (await memberContext(session)).chat : butler).listActiveTools()
      // A member agent already includes its allowed transfer and LAN tools.
      if (!scoped && transfers.reader(session)) {
        registered.push({ id: transferTool.name, name: transferTool.label, description: transferTool.description, source: 'builtin' })
      }
      const reader = !scoped && lanStatus.reader(session)
      if (reader) for (const tool of [!reader.remote && lanTool, reader.wake && ps5Tool,
        reader.center && gameTool, reader.requestStandby && standbyTool].filter(Boolean)) {
        registered.push({ id: tool.name, name: tool.label, description: tool.description, source: 'builtin' })
      }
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
      return send(response, 200, scheduleView(session))
    }
    if (url.pathname === '/api/actions/pending' && session) {
      if (site.remote) return send(response, 200, { pending: approvals(session).store.listPendingActions() })
      if (!session.owner) await memberContext(session)
      return send(response, 200, {
        pending: approvals(session).store.listPendingActions(),
        recentAudit: accessFor(session).restricted ? [] : memoryStore.listActionAudit(15),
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
    phoneLogin.forget(session)
    if (session) personalTasks.logout(session.sessionStamp)
    response.setHeader('Set-Cookie', cookie(site, sessionCookie, '', 0))
    if (site.remote) remote.auth.computer.forget(request, response, session)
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
  if (method === 'POST' && url.pathname === '/api/chat/model') return changeModel(request, response, session, url)
  if (method === 'POST' && url.pathname === '/api/chat' && session) return respondToChat(request, response, session, site, url)
  if (method === 'POST' && url.pathname === '/api/vision') {
    if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
    if (!site.secure && site.origin !== origin) return send(response, 403, { error: '请通过 HTTPS 或本机回环地址看图。' })
    if (url.search || (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin')) {
      return send(response, 403, { error: '请从家庭管家对话页查看画面。' })
    }
    if (!cameraAgentEnabled) return send(response, 403, { error: '管家摄像头权限已关闭。' })
    if (!vision.configured) return send(response, 503, { error: '请先配置阿里云百炼。' })
    return respondWithVision(request, response, session)
  }
  if (method === 'POST' && url.pathname === '/api/memories' && session) {
    const input = await body(request, 4 * 1024 * 1024)
    if (input?.sessionStamp !== session.sessionStamp) return send(response, 401, { error: '登录已切换，请刷新页面。' })
    const { memory, chat, owner } = await settingsContext(session)
    if (!memory) return send(response, 503, { error: '暂时无法确认家庭成员身份，请稍后再试。' })
    if (chat.status().busy) return send(response, 409, { error: '管家正在回答，请回答结束后再修改记忆。' })
    const result = memory.manage(input)
    if (input.action === 'settings' && (input.voiceMemory === false || input.autoRemember === false)) {
      for (const current of sessions.values()) {
        if (accounts.resolve(current)?.owner !== owner) continue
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
    await verifyVoiceAccess(session)
    return recognize ? chatVoice.recognize(session, request, response) : chatVoice.synthesize(session, input, response)
  }
  if (method === 'POST' && (url.pathname === '/api/voice/memory-access' || url.pathname === '/api/voice/access')) {
    if (!session) return send(response, 401, { error: '请先连接 Home Assistant。' })
    if (!site.secure && site.origin !== origin) return send(response, 403, { error: '请通过 HTTPS 或本机回环地址通话。' })
    const voice = voiceFor(session)
    if (!voice.configured) return send(response, 503, { error: '请配置文字管家和百炼语音服务。' })
    const input = await body(request, 512)
    if (input?.sessionStamp !== session.sessionStamp) return send(response, 401, { error: '登录已切换，请刷新页面。' })
    const personal = url.pathname === '/api/voice/memory-access'
    let memory = null
    if (personal && session.trusted) await verifyVoiceAccess(session)
    if (personal) memory = (await memberContext(session)).memory
    else await verifyVoiceAccess(session)
    checkAccountStamp(session, input.sessionStamp)
    if (voiceFor(session) !== voice) return send(response, 409, { error: '对话模型刚刚切换，请重新拨打。' })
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
    if (accessFor(session).restricted) throw new HomeAssistantError('当前账号不能处理全屋巡检。', 403)
    return send(response, 200, { ok: memoryStore.acknowledgePatrolEvent(input?.id) })
  }
  if (method === 'POST' && url.pathname === '/api/plugins/action' && session) {
    return handlePluginAction(request, response, session)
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
    if (status === 401 && site && request.url !== '/api/task-feed') {
      const id = cookies(request, site).get(sessionCookie)
      const session = sessionFor(id, site)
      // A late response to a retired cookie must not clear its replacement.
      if (session) {
        endSession(id, session).catch(() => {})
        response.setHeader('Set-Cookie', cookie(site, sessionCookie, '', 0))
      }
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
    access = voiceUpgrade(request, site, { origin, sessionFor: (...args) => syncAssistant(sessionFor(...args)),
      configured: session => voiceFor(session).configured, allowRemoteVoice: remote?.policy.voice })
  } catch {
    return reject('503 Service Unavailable')
  }
  if (access.rejected) return reject(access.rejected)
  const { personal, session, member, voice } = access
  const stamp = session.sessionStamp
  const owner = accounts.resolve(session)?.owner
  let memory
  try {
    memory = createVoiceMemory({
      manager: memoryStore.manager, member,
      active: () => isCurrent(session) && stamp === session.sessionStamp &&
        (!personal || accounts.resolve(session)?.owner === owner),
      onHistoryChanged() {
        if (!personal || !owner) return
        for (const current of sessions.values()) {
          if (accounts.resolve(current)?.owner !== owner) continue
          // Notify the owner's tabs only. Each tab reloads under its own login.
          streams.emit('chat-history', { sessionStamp: current.sessionStamp }, current)
        }
      },
    })
  } catch {
    return reject('503 Service Unavailable')
  }
  calls.handleUpgrade(request, socket, head, client => {
    const call = { personal, memory }
    const controls = controlRuntime(session, member)
    session.omni = call
    const canView = canUseCameraAgent(site) && vision.configured
    call.stop = voiceFor(session).start(client, {
      recordTiming: metrics.record,
      voice,
      memory,
      toolPolicy: site.remote ? scopedRemoteTools(lanStatus.reader(session)) : undefined,
      cameraFrames: canView ? (entityId, signal) => visionFrames(session, entityId, signal) : undefined,
      askFrame: canView ? async (question, jpeg, signal) => {
        const scene = await vision.scene({ jpeg }, question, signal, () => requireSession(session))
        return [scene.description, scene.answer].join(' ')
      } : undefined,
      createTurnTools: canUseCameraAgent(site)
        ? (text, signal) => cameraTools.turn(session, call, text, signal) : undefined,
      getDevices: options => getDevices(session, options),
      readLanStatus: lanStatus.reader(session),
      transferStatus: personal ? transfers.reader(session) : undefined,
      controls: {
        callService: controls.callService,
        setHumidity: controls.setHumidity,
        setWaterDispenserPreset: (device, preset, options) => controls.setWaterPreset(device.id, preset, options),
        createPendingAction: input => controls.createPendingAction({ ...input, source: 'omni' }),
        recordAudit: entry => controls.recordAudit({ ...entry, source: 'omni' }),
      },
      expiresAt: session.mustEndAt,
      onClose() {
        cameraTools.forget(call)
        if (session.omni === call) delete session.omni
      },
    })
  })
}

setInterval(() => {
  oauth.expire()
  void appGrant.drain().catch(() => {})
  for (const id of sessions.keys()) sessionFor(id)
  stopOutdatedCalls()
}, 30_000).unref()

const accountTimer = setInterval(() => {
  for (const [id, session] of sessions) {
    if ((!session.appSession && !session.computer && !session.phone) || sessionFor(id)) syncAssistant(session)
  }
}, 1000).unref()

let stopping = false
function stop() {
  if (stopping) return
  stopping = true
  clearInterval(accountTimer)
  clearInterval(reportTimer)
  monitor.stop()
  deviceState.close()
  lan.close()
  remote?.server.close()
  daemon.stop()
  scheduler.stop()
  personalTasks.close()
  childActivity.close()
  cameraTools.close()
  tplinkCamera?.close()
  haimababi?.close()
  kudouding?.close()
  streams.close()
  butler.abort()
  for (const agent of memberAgents.values()) agent.abort()
  Promise.allSettled([
    transfers.close(),
    direct.close(),
    water?.close(),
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
monitor.start()
try {
  const settings = remoteSettings(process.env)
  const config = remoteSite(settings, local)
  if (config) {
    const policy = createRemotePolicy(settings)
    const { createPasskeys } = await import('./auth/passkeys.mjs')
    const { createVault } = await import('./auth/vault.mjs')
    const keys = await createPasskeys({
      origin: config.origin, android: policy.android, browserLogin: policy.browserLogin, revoke,
      disconnect(grant) {
        remoteComputers.revokeKey(grant)
        trustedPhones.revokeKey(grant)
        return logins.disconnect(grant)
      },
      vault: createVault(settings.HOUSEHOLD_REMOTE_VAULT || undefined),
    })
    remoteComputers.reconcile(config.origin, keys.bindings())
    trustedPhones.reconcile(config.origin, keys.bindings())
    const auth = createRemoteAuth({ origin: config.origin, keys, oauth, ...logins, accounts, computers: remoteComputers })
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
