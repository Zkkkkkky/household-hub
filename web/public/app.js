import { createRobotVideo, jpegFrames } from './robot-video.js'
import { cameraChatAccess, createCameraPtz } from './camera-ptz.js'
import { createVoice } from './voice.js'
import { createPersona } from './persona.js'

const byId = (id) => document.getElementById(id)
// Only the Android shell handles this in-app action. No credentials or
// dashboard addresses pass through the link.
const androidShell = Boolean(globalThis.navigator?.userAgent?.includes('HouseholdAndroid/1'))
if (androidShell) {
    const brand = document.querySelector('a.brand')
    brand.href = 'household://connection'
    brand.setAttribute('aria-label', '家庭管家，切换连接')
    brand.querySelector('span:last-child').append(' ▾')
    const change = document.createElement('a')
    change.href = brand.href
    change.textContent = '切换连接'
    byId('remote-entry').querySelector('header').append(change)
    const accountConnection = change.cloneNode(true)
    accountConnection.className = 'button button-secondary'
    byId('account-actions')?.append(accountConnection)
}
const deviceGroups = byId('device-groups')
const deviceError = byId('device-error')
const deviceSearch = byId('device-search')
const snapshotTime = byId('snapshot-time')
const roomFilters = byId('room-filters')
const refreshButton = byId('refresh')
const connectionLabel = byId('connection-label')
const signIn = byId('sign-in')
const signOut = byId('sign-out')
const detailDialog = byId('device-dialog')
const detailRefresh = byId('detail-refresh')
const detailEntities = byId('detail-entities')
const controlDrafts = new Map()
const controlFeedback = new Map()
const submittingEntities = new Set()
const decidingActions = new Set()
const homeCamera = cameraControls('home-camera')
homeCamera.renderPtz = createCameraPtz({ byId, jsonRequest, camera: 'kudouding' })
const detailCamera = cameraControls('camera')
const haimababiCamera = cameraControls('haimababi-camera')
const cameraDeck = {
    tabs: byId('camera-tabs'),
    choices: { tplink: byId('tab-tplink'), home: byId('tab-home'), haimababi: byId('tab-haimababi'), all: byId('tab-all') },
}
const tplinkCamera = {
    manuallyStopped: false,
    section: byId('tplink-camera-view'), toggle: byId('tplink-camera-toggle'), live: byId('tplink-camera-live'),
    title: byId('tplink-camera-title'), grid: byId('tplink-lenses'),
    lenses: [1, 2].map(channel => ({ ...cameraControls('tplink-' + channel), channel })),
    renderPtz: createCameraPtz({ byId, jsonRequest, camera: 'tplink' }),
}
const robotVideo = createRobotVideo(byId, () => {
    if (homeCamera.feed) homeCameraAutoplay = true
    stopAllCameras()
}, refreshAfterControl, () => state.session?.sessionStamp)
const thread = byId('thread')
const agentWelcome = byId('agent-welcome')
const cameraPrompt = byId('camera-prompt')
const agentNotice = byId('agent-notice')
const thinkingMode = byId('thinking-mode')
const messageInput = byId('message')
const chatSettings = byId('chat-settings')
const autoSpeak = byId('voice-auto')
const stopSpeechButton = byId('speech-stop')
const callOpen = byId('call-open')
const callDialog = byId('call-dialog')
const callCaptions = byId('call-captions')
let omni
let voiceMemory
let personalCall = false
let speech
let picker
let playbackRevision = 0
const getSessionStamp = () => !state.signingOut && state.session?.sessionStamp
const voiceExpired = () => clearConnection('授权已失效，请重新连接。')

function stopSpeech() {
    playbackRevision++
    speech?.stop()
}

function stopChatAudio() {
    closeCall()
    voice.stop()
    picker?.stop()
    stopSpeech()
}

function enableSpeech() {
    if (autoSpeak.checked && !speech?.enableGesture()) autoSpeak.checked = false
}

const voice = createVoice({
    byId, jsonRequest, renderSession, getSessionStamp, onExpired: voiceExpired,
    beforeStart() {
        stopSpeech()
        picker?.stop()
    },
    onRelease: enableSpeech,
    onText: text => void sendMessage(text),
})

function renderCall() {
    if (!omni) return
    const session = state.session
    omni.render({
        enabled: Boolean(getSessionStamp() && session.omniConfigured), configured: session?.omniConfigured,
        sessionStamp: getSessionStamp(), remote: session?.remote, callModel: session?.callModel,
        memberAvailable: typeof voiceMemory === 'boolean', voiceMemory,
    })
    byId('call-title').textContent = !omni.active ? '实时通话'
        : omni.personal ? '个人通话 · 与文字共用记录' : '共享通话'
    byId('call-privacy').textContent = voiceMemory === undefined
        ? '暂时无法核实成员身份，个人通话不可用。'
        : !voiceMemory && session?.remote ? '个人通话需先在家中看板的记忆中心开启。'
            : '个人通话会保存双方的最终转写，与本账号的文字聊天共用上下文和记忆。可在记忆中心关闭。'
}

function setVoiceMemory(enabled) {
    voiceMemory = enabled
    renderCall()
}

function closeCall() {
    if (!callDialog.open && !omni?.active) return
    if (callDialog.open) callDialog.close()
    omni?.stop()
    callCaptions.replaceChildren()
}

function updateCall() {
    renderCall()
    if (omni.active) {
        personalCall = omni.personal
        return
    }
    callCaptions.replaceChildren()
    if (!omni.notice) callDialog.close()
    // The call captions are transient, including partial speech and shared
    // calls. Only display archived turns supplied by this member's server.
    if (personalCall && getSessionStamp() && !document.hidden) void refreshHistory()
    personalCall = false
}

function showCallTranscript({ role, id, text }) {
    const author = role === 'operation' ? '设备操作' : role === 'user' ? '你' : state.session.persona?.name || '家庭管家'
    const key = role + ':' + id
    let line = id && [...callCaptions.children].find(item => item.dataset.caption === key)
    if (!line) {
        line = element('p')
        line.dataset.caption = key
        line.append(element('strong', '', author), element('span'))
        callCaptions.append(line)
        if (callCaptions.childElementCount > 30) callCaptions.firstElementChild.remove()
    }
    line.lastElementChild.textContent = text
    callCaptions.scrollTop = callCaptions.scrollHeight
}

callOpen.addEventListener('click', () => {
    stopSpeech()
    picker?.stop()
    renderCall()
    callDialog.showModal()
    omni.prepare()
})
byId('call-close').addEventListener('click', closeCall)
callDialog.addEventListener('close', () => {
    if (!callDialog.open) closeCall()
})
callDialog.addEventListener('cancel', event => {
    event.preventDefault()
    closeCall()
})
const sendButton = byId('send-message')
const prompts = agentWelcome.querySelectorAll('.prompt')
const toolsToggle = byId('tools-toggle')
const patrolBox = byId('patrol-box')
const patrolSummary = byId('patrol-summary')
const patrolList = byId('patrol-list')
const pluginBox = byId('plugin-box')
const pluginSummary = byId('plugin-summary')
const pluginList = byId('plugin-list')
const pendingBox = byId('pending-box')
const pendingSummary = byId('pending-summary')
const pendingList = byId('pending-list')
const scheduleBox = byId('schedule-box')
const scheduleSummary = byId('schedule-summary')
const scheduleList = byId('schedule-list')
const skillBox = byId('skill-box')
const skillSummary = byId('skill-summary')
const skillList = byId('skill-list')
const reminderToast = byId('reminder-toast')
const reminderToastTitle = byId('reminder-toast-title')
const reminderToastBody = byId('reminder-toast-body')
const reminderToastClose = byId('reminder-toast-close')
const workspace = document.querySelector('.workspace')
const workbench = document.querySelector('.workbench')
const capabilityPanel = byId('capabilities')
let capabilities
const memoryPanel = byId('memory')
let memoryCenter
const transferPanel = byId('transfers')
let transfers
let proactive
let historyRevision = 0
let archiveRevision
let historyLoading = false
let historyRequested = false
let sendingQuestions = []
const historyError = byId('history-error')
const earlierButton = byId('history-earlier')
const accountEvents = typeof BroadcastChannel === 'function' ? new BroadcastChannel('household-login') : null
let account
let pendingStamp
const singlePanelLayout = window.matchMedia('(max-width: 900px)')
const deviceBoard = byId('devices')
const deviceTools = document.querySelector('.device-tools')

const state = {
    session: null,
    sessionError: '',
    snapshot: null,
    deviceError: '',
    refreshing: false,
    refreshQueued: false,
    sending: false,
    signingOut: false,
    detailId: null,
    room: '',
    media: '',
    generation: 0,
}
let remoteAccess
// A running dashboard can still serve new files before its route table is
// restarted. Only request the remote assets when the backend offers them.
function loadRemoteStyles() {
    const stylesheet = document.createElement('link')
    stylesheet.rel = 'stylesheet'
    stylesheet.href = '/remote.css'
    document.head.append(stylesheet)
}
async function loadRemoteAccess() {
    const { createRemoteAccess } = await import('./remote.js')
    loadRemoteStyles()
    remoteAccess = createRemoteAccess({
        byId, jsonRequest, signOut: disconnect,
        forgetPhone: () => state.phone?.forget(),
        sessionStamp: () => !state.signingOut && state.session?.sessionStamp,
        onExpired: () => clearConnection('登录状态已变化，请重新连接。'),
    })
}
const persona = createPersona({
    byId, jsonRequest,
    sessionStamp: () => !state.session?.remote && !state.signingOut && state.session?.sessionStamp,
    onExpired: () => clearConnection('登录状态已变化，请重新连接。'),
    onSaved(profile) {
        state.session.persona = profile
        accountEvents?.postMessage('check')
    },
})
let homeCameraAutoplay = true
let eventSource = null
let trustedAccess, systemPanel, deviceView, catalog
let deviceGeneration = 0
let initialReading = true
let resuming = false
let missedDeviceEvent
const resumeCheck = byId('resume-check')
const pagePositions = new Map()
function recordTiming(...args) { systemPanel?.recordTiming(...args) }

function liveDevices() {
    return Boolean(deviceView?.attachDeviceEvents && eventSource?.readyState === 1 && state.snapshot?.sourceStatus === 'live')
}

function operationId() {
    return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
}
let patrolEvents = []
let pluginRecords = []
let pendingActions = []
let scheduleRecords = []
let taskView
let scheduleRevision = 0
let pendingResultId
let skillRecords = []
let toastTimer = null
let followThread = true

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const calendar = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})
const reportCalendar = new Intl.DateTimeFormat('zh-CN', {
    year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
})
const values = new Map([
    ['on', '开启'], ['off', '关闭'], ['unavailable', '不可用'], ['unknown', '未知'],
    ['home', '在家'], ['not_home', '不在家'], ['idle', '空闲'], ['playing', '播放中'],
    ['paused', '已暂停'], ['standby', '待机'], ['drying', '除湿'], ['heating', '加热'],
    ['cooling', '制冷'], ['auto', '自动'], ['dry', '除湿模式'], ['heat', '制热模式'],
    ['cool', '制冷模式'], ['open', '打开'], ['closed', '关闭'],
    ['cleaning', '清扫中'], ['returning', '回充中'], ['docked', '已停靠'],
    ['error', '故障'], ['opening', '打开中'], ['closing', '关闭中'],
])
const deviceTypes = new Map([
    ['humidifier', { label: '湿', priority: 1 }], ['climate', { label: '温', priority: 2 }],
    ['media_player', { label: '屏', priority: 3 }], ['light', { label: '灯', priority: 4 }],
    ['fan', { label: '风', priority: 5 }], ['cover', { label: '帘', priority: 6 }],
    ['camera', { label: '视', priority: 7 }], ['vacuum', { label: '洁', priority: 8 }],
    ['switch', { label: '开', priority: 9 }], ['sensor', { label: '测', priority: 10 }],
    ['binary_sensor', { label: '测', priority: 11 }], ['device_tracker', { label: '网', priority: 12 }],
])
const deviceIcons = {
    humidifier: 'M12 3c-2 3-7 8-7 12a7 7 0 0 0 14 0c0-4-5-9-7-12ZM9 15a3 3 0 0 0 3 3',
    water: 'M5 3h14v18H5zM5 9h14m-7 0v3m-3 3 1 3h4l1-3M9 6h1',
    climate: 'M4 4h16a2 2 0 0 1 2 2v7H2V6a2 2 0 0 1 2-2ZM6 10h12M8 16l-2 3m6-3v4m4-4 2 3',
    media_player: 'M4 4h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM8 20h8m-4-3v3',
    light: 'M9 17c0-3-4-4-4-8a7 7 0 0 1 14 0c0 4-4 5-4 8ZM10 21h4M9 9a3 3 0 0 1 3-3',
    fan: 'M14 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM10 10C4 1 17-1 14 6l-1 4m1 1c10-4 9 9 3 5l-3-3m-3 1c-1 11-12 4-5 1l4-2',
    cover: 'M3 4h18M5 5v15h4l-1-7c2-2 3-5 3-8m8 0v15h-4l1-7c-2-2-3-5-3-8M5 13h3m8 0h3',
    camera: 'M4 6h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Zm12 4 6-3v10l-6-3',
    vacuum: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-7-3a2 2 0 1 1-4 0 2 2 0 0 1 4 0Zm-9 6q7 5 14 0',
    switch: 'M7 5a9 9 0 1 0 10 0m-5-3v9',
    sensor: 'M2 12h5l3-8 4 16 3-8h5',
    binary_sensor: 'M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14M8 8a6 6 0 0 0 0 8m8-8a6 6 0 0 1 0 8m-4-4h.01',
    device_tracker: 'M2 8q10-9 20 0M5 12q7-6 14 0M8 16q4-4 8 0m-4 4h.01',
    ps5: 'M7 6h10q3 0 4 6l1 5a2 2 0 0 1-3 2l-4-4H9l-4 4a2 2 0 0 1-3-2l1-5q1-6 4-6ZM5.5 10.5h4m-2-2v4m7-1h.1m2.5-2h.1',
    uu: 'M9 3 4 12h6l-1 9 11-12h-7l2-6Z',
    gateway: 'M3 13h18v7H3Zm2 0V4m14 9V4M6 16.5h.1m3 0h.1m3 0h.1M9 7q3-3 6 0m-4 3q1-1 2 0',
    home: 'M3 10 12 3l9 7v10h-6v-6H9v6H3Z',
}

function lineIcon(pathData) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('class', 'line-icon')
    svg.setAttribute('viewBox', '0 0 24 24')
    const path = document.createElementNS(svg.namespaceURI, 'path')
    path.setAttribute('d', pathData)
    svg.append(path)
    return svg
}

const visibleAttributes = [
    ['current_humidity', '当前湿度', '%'], ['humidity', '目标湿度', '%'],
    ['current_temperature', '当前温度', '°C'], ['temperature', '目标温度', '°C'],
    ['mode', '模式'], ['preset_mode', '预设模式'], ['hvac_action', '运行状态'],
    ['battery_level', '电量', '%'], ['current_position', '位置', '%'],
]

function element(tag, className, text) {
    const node = document.createElement(tag)
    if (className) node.className = className
    if (text !== undefined) node.textContent = text
    return node
}

function formatTime(value, formatter = clock) {
    if (!value) return null
    const time = new Date(value)
    return Number.isNaN(time.getTime()) ? null : formatter.format(time)
}

function isAvailable(entity) {
    return entity.state !== null && entity.state !== undefined && entity.state !== '' &&
        entity.state !== 'unavailable' && entity.state !== 'unknown'
}

function formattedValue(value, unit) {
    if (value === null || value === undefined || value === '') return '暂无数据'
    const raw = String(value)
    if (values.has(raw)) return values.get(raw)
    if (typeof value === 'boolean') return value ? '是' : '否'
    if (!unit) return raw
    return unit === '%' ? `${raw}%` : `${raw} ${unit}`
}

function formattedState(entity) {
    if (entity.domain === 'vacuum' && entity.state === 'docked' && entity.attributes?.charging === true) return '充电中'
    return formattedValue(entity.state, entity.unit)
}

function showNotice(node, message) {
    node.hidden = !message
    node.textContent = message || ''
}

async function request(path, options) {
    try {
        if (state.session?.sessionStamp && path !== '/api/session') {
            const headers = new Headers(options?.headers)
            headers.set('X-Dashboard-Session', state.session.sessionStamp)
            options = { ...options, headers }
        }
        return await fetch(path, { credentials: 'same-origin', ...options })
    } catch {
        throw new Error('无法连接家庭管家，请稍后重试。')
    }
}

function requestError(status, message) {
    return Object.assign(new Error(message || '请求未完成，请稍后重试。'), { status })
}

async function jsonResponse(response) {
    const data = await response.json().catch(() => null)
    if (response.ok) return data
    throw requestError(response.status, data?.error)
}

async function jsonRequest(path, options) {
    return jsonResponse(await request(path, options))
}

async function requestChat(message, thinking, speak, onReasoning) {
    const response = await request('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: thinking ? 'application/x-ndjson' : 'application/json' },
        body: JSON.stringify({ message, thinking, speak, sessionStamp: state.session?.sessionStamp }),
    })
    if (!response.ok || !response.headers.get('Content-Type')?.startsWith('application/x-ndjson')) {
        return jsonResponse(response)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    const interrupted = '对话连接已中断，请稍后重试。'
    let buffer = ''
    try {
        for (;;) {
            const { value, done } = await reader.read()
            const lines = (buffer + decoder.decode(value, { stream: !done })).split('\n')
            buffer = done ? '' : lines.pop()
            for (const line of lines) {
                if (!line.trim()) continue
                const event = JSON.parse(line)
                if (event.type === 'result') return event
                if (event.type === 'error') throw requestError(event.status, event.error)
                if (thinking && event.type === 'reasoning' && typeof event.text === 'string' && event.text) {
                    onReasoning(event.text)
                }
            }
            if (done) break
        }
    } catch (error) {
        if (Number.isInteger(error.status)) throw error
        throw new Error(interrupted)
    } finally {
        await reader.cancel().catch(() => {})
        reader.releaseLock()
    }
    throw new Error(interrupted)
}

function renderComposer(canChat) {
    const canSpeak = Boolean(canChat && state.session?.ttsConfigured && speech)
    const canCall = Boolean(canChat && state.session?.omniConfigured && omni)
    byId('reply-options').hidden = !canSpeak && !canCall
    byId('voice-reply-option').hidden = !canSpeak
    callOpen.hidden = !canCall
    callOpen.disabled = state.sending || voice.busy
    renderCall()
    autoSpeak.disabled = !canSpeak
    voice.render(canChat, state.session?.asrConfigured)
    byId('omni-choose').disabled = !canSpeak || voice.busy
    for (const prompt of prompts) prompt.disabled = !canChat || state.sending || voice.busy
    messageInput.disabled = !canChat
    sendButton.disabled = !canChat || voice.busy
    sendButton.title = state.sending ? '插话' : '发送'
    sendButton.setAttribute('aria-label', sendButton.title)
    sendButton.querySelector('svg').toggleAttribute('hidden', state.sending)
    sendButton.querySelector('span').hidden = !state.sending
    messageInput.placeholder = state.sending ? '继续补充…' : '发消息…'
}

function renderCameraChat() {
    const { read, ptzNames, minutes } = cameraChatAccess(!state.signingOut && state.session)
    byId('vision-notice').hidden = !read && !ptzNames.length
    byId('vision-basic-info').hidden = !read
    byId('vision-followup-info').hidden = !minutes
    byId('vision-minutes').textContent = minutes ? String(minutes) : ''
    byId('vision-once-info').hidden = !read || Boolean(minutes)
    byId('vision-ptz-info').hidden = !ptzNames.length
    byId('vision-ptz-info').textContent = ptzNames.length ? '你可以让管家小幅点动 ' + ptzNames.join('或') + '，不会自动巡航。' : ''
    const sources = []
    for (const [id, available] of [['home', homeCamera.direct ? directVision('kudouding') : homeCamera.canInspect],
        ['tplink', directVision('tplink')], ['haimababi', directVision('haimababi')]]) {
        const button = byId(id + '-camera-ask')
        button.hidden = !read || !available
        button.disabled = state.sending || voice.busy
        if (!button.hidden) sources.push(JSON.stringify(cameraName(id)))
    }
    cameraPrompt.hidden = !sources.length
    cameraPrompt.textContent = sources.length > 1 ? `对照一下${sources.slice(0, -1).join('、')}和${sources.at(-1)}的画面` :
        sources.length ? `${sources[0]}现在能看到什么？` : ''
}

function renderSession() {
    const authenticated = Boolean(state.session?.authenticated)
    renderCameraDeck()
    remoteAccess?.render(state.session, state.sessionError)
    connectionLabel.classList.toggle('connected', authenticated)
    if (!authenticated && state.sessionError) {
        connectionLabel.textContent = state.sessionError
    } else if (state.session?.remote) {
        connectionLabel.textContent = '远程访问'
    } else if (state.session) {
        connectionLabel.textContent = authenticated ? '管家已登录' : '管家未登录'
    } else {
        connectionLabel.textContent = '正在检查连接'
    }
    signIn.hidden = authenticated || !state.session || state.session.remote
    signOut.hidden = !authenticated
    signOut.disabled = state.signingOut
    byId('transfer-link').hidden = !transferStamp()
    byId('chat-sign-out').hidden = !authenticated
    byId('chat-settings-open').hidden = !authenticated
    byId('agent').classList.toggle('connected', authenticated)
    byId('device-toolbar').hidden = !authenticated
    refreshButton.disabled = !authenticated || state.refreshing
    detailRefresh.disabled = refreshButton.disabled
    byId('refresh-label').textContent = state.refreshing ? '刷新中…' : '刷新设备'
    deviceSearch.disabled = !authenticated || !state.snapshot

    const configured = state.session?.agentConfigured
    byId('voice-mic').hidden = state.session?.remote && !state.session.asrConfigured
    byId('speech-notice').hidden = state.session?.remote && !state.session.asrConfigured && !state.session.ttsConfigured
    let agentStatus = '正在连接管家'
    let notice = ''
    if (state.session) {
        if (!authenticated) {
            agentStatus = '等待设备授权'
            notice = state.sessionError || '连接 Home Assistant 后可查询家里的设备。'
        } else if (!configured) {
            agentStatus = '模型未配置'
            notice = state.session.remote ? '远程文字对话暂不可用。' : '请先在 Windows 管家配置中设置对话模型。'
        } else {
            agentStatus = state.modelPicker?.activeLabel() || state.session.agentModel || 'Agent 已就绪'
        }
    } else if (state.sessionError) {
        agentStatus = '服务不可用'
    }
    state.modelPicker?.render()
    const quickSwitch = !byId('model-open').hidden
    const thinking = configured && thinkingMode.checked ? '思考' : ''
    const identity = quickSwitch ? [account?.name, thinking].filter(Boolean).join(' · ') : ''
    byId('agent-account').hidden = !identity
    byId('agent-account').textContent = identity
    byId('agent-status').textContent = quickSwitch ? (state.session.agentModel || agentStatus) :
        [account?.name, agentStatus, thinking].filter(Boolean).join(' · ')
    byId('agent-status').title = agentStatus
    byId('model-open').title = quickSwitch ? '切换模型 · ' + agentStatus : ''
    showNotice(agentNotice, notice)

    const canChooseMode = authenticated && configured && !state.signingOut && !state.modelPicker?.saving
    thinkingMode.disabled = !canChooseMode
    renderComposer(canChooseMode)
    byId('system-open').hidden = !authenticated || !systemPanel || state.session.remote || state.session.appSession
    trustedAccess?.render()
}

function emptyDevices(title, message) {
    const empty = element('div', 'empty-state')
    const icon = element('span', 'empty-icon')
    icon.setAttribute('aria-hidden', 'true')
    icon.append(element('span', 'icon-grid'))
    empty.append(icon, element('h2', null, title))
    if (message) empty.append(element('p', null, message))
    if (!signIn.hidden) {
        icon.append(document.querySelector('.overview .home-schematic').cloneNode(true))
        const connect = element('a', 'button button-primary mobile-connect', signIn.textContent)
        connect.href = signIn.href
        empty.append(connect)
    }
    deviceGroups.replaceChildren(empty)
}

function roomOf(device) {
    return device.room?.trim() || '未分配房间'
}

function deviceMetadata(device) {
    return [device.manufacturer, device.model].filter(Boolean).filter((field, index, fields) => fields.indexOf(field) === index).join(' · ')
}

function labelOf(entity) {
    return entity.name || entity.id
}

function primaryEntity(device) {
    return device.entities.reduce((best, entity) => {
        if (!best) return entity
        const nextPriority = deviceTypes.get(entity.domain)?.priority ?? 99
        const bestPriority = deviceTypes.get(best.domain)?.priority ?? 99
        return nextPriority < bestPriority ? entity : best
    }, null)
}

function entityReading(entity, label = labelOf(entity), reported = null) {
    return [label, formattedState(entity), reported, entity]
}

// These measurements come from the household host. Signal strength refers
// to the Wi-Fi it can see, and a gateway reply only verifies the local link.
function lanReadings({ kind, status, latencyMs, signalPct }) {
    const label = kind === 'uu' ? 'Wi-Fi 热点' : kind === 'gateway' ? '响应状态' : '主机状态'
    const readings = [[label, status]]
    if (Number.isFinite(latencyMs)) readings.push(['局域网延迟', formattedValue(latencyMs, 'ms')])
    if (Number.isFinite(signalPct)) readings.push(['电脑接收信号', formattedValue(signalPct, '%')])
    return readings
}

function quickReadings(device, primary) {
    if (device.lanStatus) return lanReadings(device.lanStatus)
    if (!primary) return [['实体状态', '暂无状态']]
    const readings = []
    if (primary.domain !== 'sensor' && primary.domain !== 'binary_sensor') {
        readings.push(entityReading(primary, '状态'))
    }
    if (primary.domain === 'vacuum' && isAvailable(primary) && primary.attributes?.battery_level != null) {
        readings.push(['电量', formattedValue(primary.attributes.battery_level, '%')])
    }
    if (isAvailable(primary) && primary.attributes?.current_humidity != null) {
        readings.push(['当前湿度', formattedValue(primary.attributes.current_humidity, '%')])
    }
    const seen = new Set([primary.id])
    const temperature = device.entities.find((entity) => /^(°C|°F|℃|℉)$/.test(entity.unit))
    if (temperature && temperature !== primary) {
        readings.push(entityReading(temperature, '温度'))
        seen.add(temperature.id)
    }
    const availableSensors = device.entities.filter((entity) => entity.domain === 'sensor' && isAvailable(entity))
    for (const sensor of availableSensors) {
        if (readings.length >= 3) break
        if (sensor !== primary && seen.has(sensor.id)) continue
        readings.push(entityReading(sensor))
    }
    if (!readings.length) readings.push(entityReading(primary))
    return readings
}

function createCard(device) {
    const lan = device.lanStatus
    const primary = primaryEntity(device)
    const button = element('button', 'device-card')
    if (lan) button.classList.add('lan-card')
    const hasLiveView = homeCamera.deviceId === device.id
    button.type = 'button'
    if (!hasLiveView) button.setAttribute('aria-haspopup', 'dialog')
    button.addEventListener('click', () => {
        // A direct grant can replace the top preview without a new HA snapshot.
        if (homeCamera.deviceId !== device.id) return openDetails(device)
        if (homeCamera.section.hidden) selectCameraTab('home')
        homeCamera.title.focus()
    })
    const name = element('span', 'card-name', device.name)
    name.id = `card-name-${device.id}`
    const label = element('span', 'card-title')
    label.append(name)
    const metadata = deviceMetadata(device)
    if (metadata) label.append(element('span', 'card-subtitle', metadata))
    const glyph = element('span', 'device-glyph', device.philipsWater ? '水' : deviceTypes.get(primary?.domain)?.label || '家')
    glyph.setAttribute('aria-hidden', 'true')
    glyph.dataset.kind = device.philipsWater ? 'water' : lan?.kind ?? primary?.domain ?? ''
    glyph.append(lineIcon(deviceIcons[glyph.dataset.kind] || deviceIcons.home))
    const header = element('span', 'card-header')
    const arrow = element('span', 'card-arrow')
    arrow.setAttribute('aria-hidden', 'true')
    header.append(glyph, label, arrow)
    const waterSensors = device.philipsWater ? device.entities.filter((entity) => entity.domain === 'sensor') : []
    const hasDeviceMeasurements = waterSensors.some((entity) => entity.deviceMeasurement)
    const readings = waterSensors.length ? waterSensors.map((entity) => entityReading(
        entity, labelOf(entity) + (entity.stale ? '（上次读数）' : ''),
        entity.deviceMeasurement ? formatTime(entity.reportedAt, reportCalendar) || '上报时间未知' : null,
    )) : quickReadings(device, primary).slice(0, 3)
    const metrics = element('span', waterSensors.length ? 'card-readings water-readings' : 'card-readings')
    const measurements = element('span', 'card-measurements')
    for (const [name, value, reported, entity] of readings) {
        const reading = element('span', 'card-reading')
        if (entity && !isAvailable(entity)) reading.classList.add('unavailable')
        else if (['on', 'cool', 'heat', 'dry', 'cleaning', 'playing'].includes(entity?.state)) reading.classList.add('active')
        reading.append(element('span', 'reading-label', name), element('span', null, value))
        if (reported) reading.append(element('span', 'reading-time', reported))
        if (lan && !metrics.childElementCount) {
            reading.classList.add('card-state', lan.reachable === true ? 'active' : 'unavailable')
            metrics.append(reading)
        } else if (waterSensors.length) {
            metrics.append(reading)
        } else if (entity && entity === primary && !['sensor', 'binary_sensor'].includes(entity.domain)) {
            reading.classList.add('card-state')
            metrics.append(reading)
        } else {
            measurements.append(reading)
        }
    }
    if (measurements.childElementCount) metrics.append(measurements)
    const detail = lan ? '上次检测 ' + (formatTime(lan.checkedAt) || '时间未知') :
        device.philipsDirect ? '管家直连 · ' + device.waterStatus : hasLiveView ? '查看实时画面' : hasDeviceMeasurements
        ? '时间为设备最后上报' : `${device.entities.length} 个实体`
    const footer = element('span', 'device-detail-meta', detail)
    if (hasGameCenter(device)) footer.append(element('span', 'ps5-entry', '游戏中心'))
    if (hasDeviceMeasurements || hasLiveView || lan) footer.classList.add('card-note')
    if (!lan && !hasLiveView && device.entities.some((entity) => entity.controls?.length)) {
        footer.append(element('span', 'control-badge', '可控制'))
    }
    footer.id = `card-detail-${device.id}`
    metrics.id = `card-readings-${device.id}`
    button.setAttribute('aria-labelledby', name.id)
    button.setAttribute('aria-describedby', `${metrics.id} ${footer.id}`)
    button.append(header, metrics, footer)
    return button
}

function isMatch(device, query) {
    if (state.media && !device.entities.some(entity => deviceView.mediaCategory(entity) === state.media)) return false
    if (!query) return true
    const searchValues = [device.name, device.originalName, device.room, device.manufacturer, device.model,
        ...(device.philipsDirect ? ['净饮机', '饮水机', '净水机', '管家直连'] : []),
        ...device.entities.flatMap(entity => [entity.name, entity.id, ...(deviceView?.mediaNames(device, entity) ?? [])])]
    return searchValues.some((value) => typeof value === 'string' && value.toLocaleLowerCase().includes(query))
}

function renderRoomFilters(devices) {
    const rooms = [...new Set(devices.map(roomOf))]
    const media = deviceView?.mediaFilters(devices) ?? []
    roomFilters.hidden = rooms.length < 2 && !media.length
    if (rooms.length < 2 || !rooms.includes(state.room)) state.room = ''
    if (!media.some(([name]) => name === state.media)) state.media = ''
    const choices = [
        { label: '全部房间' },
        ...media.map(([name, count]) => ({ media: name, label: `${name} ${count} 台` })),
        ...(rooms.length > 1 ? rooms.map(room => ({ room, label: room })) : []),
    ]
    const buttons = [...roomFilters.children]
    if (buttons.length !== choices.length || buttons.some((button, index) =>
        button.dataset.room !== (choices[index].room ?? '') || button.dataset.media !== (choices[index].media ?? ''))) {
        roomFilters.replaceChildren(...choices.map(({ room = '', media = '' }) => {
            const button = element('button', 'room-filter')
            button.type = 'button'
            button.dataset.room = room
            button.dataset.media = media
            return button
        }))
    }
    choices.forEach(({ label }, index) => {
        const button = roomFilters.children[index]
        if (button.textContent !== label) button.textContent = label
        button.setAttribute('aria-pressed', String(button.dataset.room === state.room && button.dataset.media === state.media))
    })
}

function renderDevices(previous) {
    const all = state.snapshot?.devices ?? []
    const hasSnapshot = Boolean(state.snapshot)
    const rooms = new Set(all.map((device) => device.room?.trim()).filter(Boolean))
    byId('device-overview').hidden = !hasSnapshot
    byId('device-count').textContent = hasSnapshot ? all.length : '—'
    byId('room-count').textContent = hasSnapshot ? rooms.size : '—'
    byId('available-count').textContent = hasSnapshot ? all.filter((device) =>
        device.lanStatus ? device.lanStatus.reachable === true : device.entities.some(isAvailable)).length : '—'
    const updated = formatTime(state.snapshot?.syncedAt ?? state.snapshot?.updatedAt)
    const source = state.snapshot?.haUnavailable ? 'HA 暂不可用 · 仅显示直连设备' :
        liveDevices() ? '实时更新' : state.snapshot?.sourceStatus === 'disconnected' ? '等待重连' :
        state.snapshot?.sourceStatus === 'degraded' ? '订阅降级 · 定时刷新' : '最近同步'
    showNotice(snapshotTime, state.snapshot?.haUnavailable ? source : updated ? source + ' ' + updated : '')
    showNotice(deviceError, state.deviceError)
    const previousMedia = state.media
    renderRoomFilters(all)
    deviceGroups.setAttribute('aria-busy', String(state.refreshing && !hasSnapshot))

    if (!state.session) {
        return emptyDevices(state.sessionError ? '暂时无法读取设备' : '正在连接家庭设备', state.sessionError)
    }
    if (!state.session.authenticated) {
        return emptyDevices('还未连接设备', '连接 Home Assistant 后，即可查看各房间的设备和实时画面。')
    }
    if (!hasSnapshot) {
        if (state.deviceError && state.session.catalog) return emptyDevices('暂时无法读取 HA 设备', '可以使用上方的刷新按钮重试 HA 连接。')
        return emptyDevices(state.deviceError ? '暂时无法读取设备' : '正在读取设备', state.deviceError ? '可以使用上方的刷新按钮重试。' : '')
    }
    if (!all.length) {
        return emptyDevices('没有可展示的设备', '可以在 Home Assistant 添加设备或检查当前账号的访问权限。')
    }

    const query = deviceSearch.value.trim().toLocaleLowerCase()
    const groups = new Map()
    for (const device of all) {
        const room = roomOf(device)
        if ((state.room && room !== state.room) || !isMatch(device, query)) continue
        if (!groups.has(room)) groups.set(room, [])
        groups.get(room).push(device)
    }
    if (!groups.size) return emptyDevices('没有匹配的设备', '可以更换搜索词或选择其他房间。')

    // Preserve keyboard focus and scroll position when an update only
    // changes values. Rebuild the groups when devices or filters move.
    if (previous && previous.length === all.length && !query && previousMedia === state.media && previous.every((item, index) =>
        item.id === all[index].id && roomOf(item) === roomOf(all[index]) &&
        (!state.media || isMatch(item, query) === isMatch(all[index], query)))) {
        for (let index = 0; index < all.length; index++) {
            const device = all[index]
            if (device === previous[index] || (state.room && state.room !== roomOf(device)) || !isMatch(device, query)) continue
            const card = byId('card-name-' + device.id)?.closest('.device-card')
            if (!card) return renderDevices()
            const focused = card === document.activeElement
            const next = createCard(device)
            card.replaceWith(next)
            if (focused) next.focus({ preventScroll: true })
        }
        return
    }
    const fragment = document.createDocumentFragment()
    for (const [room, devices] of groups) {
        const section = element('section', 'room-group')
        const heading = element('header', 'room-header')
        heading.append(element('h3', null, room), element('span', null, `${devices.length} 台设备`))
        const grid = element('div', 'room-grid')
        grid.append(...devices.map(createCard))
        section.append(heading, grid)
        fragment.append(section)
    }
    deviceGroups.replaceChildren(fragment)
}

function cameraControls(prefix) {
    return {
        section: byId(`${prefix}-view`),
        title: byId(`${prefix}-title`),
        profile: byId(`${prefix}-profile`),
        profiles: byId(`${prefix}-profiles`),
        toggle: byId(`${prefix}-toggle`),
        live: byId(`${prefix}-live`),
        status: byId(`${prefix}-status`),
        frame: byId(`${prefix}-frame`),
        deviceId: null,
    }
}

function setCameraState(view, status, button, message = '') {
    view.section.dataset.state = status
    view.toggle.textContent = button
    showNotice(view.status, message)
    if (view.channel) {
        view.toggle.hidden = status !== 'error'
        updateLenses()
    } else {
        view.live.hidden = status !== 'playing'
        if (view === homeCamera) updateKudoudingPtz()
    }
}

function updateKudoudingPtz() {
    const playing = homeCamera.direct && homeCamera.feed && !homeCamera.section.hidden &&
        homeCamera.section.dataset.state === 'playing'
    homeCamera.renderPtz(playing && directAvailable('kudouding') && !state.session.remote && state.session.kudoudingPtz === true
        ? state.session.sessionStamp : null)
}

function updateLenses() {
    const { lenses, grid, toggle, live, renderPtz } = tplinkCamera
    const playing = lenses.filter(lens => lens.section.dataset.state === 'playing').length
    const running = lenses.some(lens => lens.feed)
    const failed = lenses.some(lens => lens.section.dataset.state === 'error')
    grid.hidden = !running && !failed
    live.hidden = !playing
    live.textContent = playing + '/2 直播中'
    toggle.textContent = running ? '停止双摄' : failed ? '重试双摄' : '播放双摄'
    renderPtz(playing && directAvailable('tplink') && !state.session.remote && state.session.tplinkPtz === true
        ? state.session.sessionStamp : null)
}

function stopDualCamera() {
    for (const lens of tplinkCamera.lenses) {
        if (lens.feed || lens.section.dataset.state === 'error') stopCamera(lens)
    }
}

function stopHaCameras() {
    if (homeCamera.feed && !homeCamera.direct) stopCamera(homeCamera)
    if (detailCamera.feed) stopCamera(detailCamera)
}

function stopDirectCameras() {
    stopDualCamera()
    if (haimababiCamera.feed) stopCamera(haimababiCamera)
    if (homeCamera.direct && homeCamera.feed) {
        homeCameraAutoplay = true
        stopCamera(homeCamera)
    }
}

function stopAllCameras() {
    stopDirectCameras()
    stopHaCameras()
}

function playDualCamera() {
    if (!directAvailable('tplink') || tplinkCamera.section.hidden || document.hidden) return
    tplinkCamera.manuallyStopped = false
    for (const lens of tplinkCamera.lenses) if (!lens.feed) void playCamera(lens)
}

function deviceBoardVisible() {
    return !workbench.hidden && !(singlePanelLayout.matches && workspace.dataset.page === 'agent')
}

// Only start on entry or return. Device refreshes must not undo Stop or retry a failed lens.
function autoplayDualCamera() {
    if (state.session?.tplinkAutoplay === false || tplinkCamera.manuallyStopped ||
        !deviceBoardVisible() || resumeCheck.open || detailDialog.open || robotVideo.active ||
        tplinkCamera.lenses.some(lens => lens.feed || lens.section.dataset.state === 'error')) return
    playDualCamera()
}

function directAvailable(name) {
    return state.session?.authenticated && !state.signingOut && (!state.session.remote || name === 'tplink' || name === 'kudouding') &&
        state.session[name + 'Camera'] === true && Boolean(state.session.sessionStamp)
}

function directVision(name) {
    return directAvailable(name) && !state.session.remote && state.session[name + 'Vision'] === true
}

function cameraName(id, fallback) {
    if (id === 'home') return homeCamera.direct ? cameraName('kudouding', '酷豆丁摄像头') : homeCamera.title.textContent
    const custom = directAvailable(id) && state.session[id + 'CameraName']
    if (typeof custom === 'string' && custom.trim()) return custom.trim()
    return fallback || (id === 'haimababi' ? '海马爸比智慧 SC-AI28' : 'TP-LINK 双摄')
}

function renderCameraDeck(devices) {
    // Direct previews are authorized by the session even when HA is unavailable.
    if (devices || homeCamera.direct || directAvailable('kudouding')) renderHomeSource(devices ?? [])
    renderCameraChat()
    tplinkCamera.activity?.render()
    const available = ['tplink', 'home', 'haimababi'].filter(name =>
        name === 'home' ? homeCamera.direct || homeCamera.deviceId : directAvailable(name))
    if (!available.length || (cameraDeck.choice !== 'all' && !available.includes(cameraDeck.choice))) cameraDeck.choice = null
    // Adding the dual camera later must not replace an active standalone preview.
    if (homeCamera.direct && homeCamera.feed && !cameraDeck.choice && state.session.cameraLayout !== 'all') cameraDeck.choice = 'home'
    const choice = cameraDeck.choice || (state.session?.cameraLayout === 'all' ? 'all' : available[0])
    cameraDeck.tabs.hidden = available.length < 2
    tplinkCamera.title.textContent = cameraName('tplink') + (state.session?.remote ? ' · 远程预览' : ' · 直连')
    haimababiCamera.title.textContent = cameraName('haimababi', '海马爸比智慧')
    for (const [name, button] of Object.entries(cameraDeck.choices)) {
        if (name !== 'all') {
            button.textContent = name === 'haimababi' ? cameraName(name, '海马爸比') : cameraName(name)
            button.title = button.textContent
        }
        button.hidden = name !== 'all' && !available.includes(name)
        button.setAttribute('aria-pressed', String(name === choice))
    }
    for (const [name, view] of Object.entries({ tplink: tplinkCamera, home: homeCamera, haimababi: haimababiCamera })) {
        view.section.hidden = !available.includes(name) || (choice !== 'all' && choice !== name)
        if (view.section.hidden && view.feed) stopCamera(view)
    }
    if (tplinkCamera.section.hidden) stopDualCamera()
    updateLenses()
    updateKudoudingPtz()
}

function selectCameraTab(choice) {
    if (!Object.hasOwn(cameraDeck.choices, choice) || cameraDeck.choices[choice].hidden || cameraDeck.tabs.hidden) return
    cameraDeck.choice = choice
    homeCameraAutoplay = false
    renderCameraDeck()
    if (!tplinkCamera.section.hidden) playDualCamera()
    if (!haimababiCamera.section.hidden && !haimababiCamera.feed) void playCamera(haimababiCamera)
    if (!homeCamera.section.hidden && !homeCamera.feed && !homeCamera.toggle.disabled) void playCamera(homeCamera)
}

function removeTplinkCamera() {
    if (!state.session) return
    state.session.tplinkCamera = false
    delete state.session.tplinkCameraName
    removeTplinkVision()
}

function removeTplinkVision() {
    if (!state.session) return
    state.session.tplinkVision = false
    delete state.session.childActivity
    renderCameraDeck()
}

function cameraTiming(name) {
    const start = Date.now()
    let finished = false
    let last = start
    return {
        name,
        stage(phase) {
            if (finished) return
            const now = Date.now()
            recordTiming(phase, now - last)
            last = now
        },
        finish(outcome = 'ok') {
            if (finished) return
            finished = true
            const elapsed = Date.now() - start
            recordTiming(this.name, elapsed, elapsed >= 15_000 ? 'timeout' : outcome)
        },
    }
}

function stopCamera(view, message = '', fallback = false) {
    if (!view) return
    if (view.feed) {
        const feed = view.feed
        view.feed = null
        if (!fallback) feed.timing.finish(message.includes('超时') ? 'timeout' : 'error')
        window.clearTimeout(feed.timeout)
        if (feed.canvas) {
            feed.controller.abort()
            feed.canvas.width = feed.canvas.height = 0
        } else {
            feed.hls?.destroy()
            feed.video.pause()
            feed.video.removeAttribute('src')
            feed.video.load()
        }
    }
    view.frame.replaceChildren()
    if (message) setCameraState(view, 'error', '重试', message)
    else if (view.toggle.disabled) setCameraState(view, 'unavailable', '播放', '摄像头当前不可用')
    else setCameraState(view, 'idle', '播放', '点击播放查看实时画面')
}

function startVideo(feed) {
    feed.video.play().catch((error) => {
        if (feed.view.feed !== feed || error.name !== 'NotAllowedError') return
        window.clearTimeout(feed.timeout)
        feed.needsTap = true
        setCameraState(feed.view, 'paused', '播放', '点击播放开始观看')
    })
}

const cameraFormatError = '无法解码当前画面，请尝试其他播放模式或浏览器。'
const cameraNetworkError = '摄像头视频连接已中断，请检查网络后重试。'

function cameraLoadError(data) {
    const code = data.response?.code ?? data.networkDetails?.status
    if (code === 401) return '登录已过期，请重新连接 Home Assistant。'
    if (code === 403) return '当前账号或访问地址无权播放摄像头视频。'
    if (code === 404) return '当前视频源不可用，请刷新设备后重试。'
    if (code >= 500 && code < 600) return 'Home Assistant 未能提供视频，请检查摄像头连接。'
    if (data.details?.endsWith('TimeOut')) return '获取摄像头视频超时，请检查网络后重试。'
    return cameraNetworkError
}

function mountCameraPlayer(view, deadline = Date.now() + 36_000, timing = cameraTiming('camera_hls_first')) {
    const video = element('video')
    video.controls = true
    video.playsInline = true
    video.autoplay = true
    video.defaultMuted = true
    video.muted = true
    video.setAttribute('aria-label', '摄像头实时画面')
    const feed = { view, video, deadline, hls: null, timeout: null, needsTap: false, timing }
    video.addEventListener('canplay', () => {
        if (view.feed === feed && video.paused) startVideo(feed)
    }, { once: true })
    video.addEventListener('playing', () => {
        if (view.feed !== feed) return
        if (feed.hasSegment) timing.stage('camera_hls_decode')
        timing.finish()
        window.clearTimeout(feed.timeout)
        feed.deadline = undefined
        feed.needsTap = false
        setCameraState(view, 'playing', '停止')
    })
    video.addEventListener('pause', () => {
        if (view.feed !== feed || view.section.dataset.state !== 'playing') return
        feed.needsTap = true
        setCameraState(view, 'paused', '继续播放')
    })
    video.addEventListener('error', () => {
        if (view.feed !== feed || feed.hls) return
        stopCamera(view, video.error?.code === 2 ? cameraNetworkError :
            view.direct ? '原画播放失败，请切换到流畅模式。' : cameraFormatError)
    })
    feed.timeout = window.setTimeout(() => {
        if (view.feed === feed) stopCamera(view, '连接摄像头超时')
    }, Math.max(0, deadline - Date.now()))
    view.feed = feed
    setCameraState(view, 'loading', '取消', '正在连接摄像头…')
    view.frame.replaceChildren(video)
    return feed
}

async function playCompatibleCamera(view, source) {
    const timing = cameraTiming('camera_mjpeg_first')
    const direct = view.channel || view === haimababiCamera || view.direct
    const canvas = element('canvas')
    const context = canvas.getContext('2d')
    if (!context || typeof createImageBitmap !== 'function') {
        timing.finish('error')
        stopCamera(view, direct ? '请更新浏览器后再播放。' : '当前浏览器不支持流畅模式，请切换到原画或更新浏览器。')
        return
    }
    canvas.setAttribute('aria-label', view === haimababiCamera ? '摄像头预览（无声音）' :
        view.channel ? `通道 ${view.channel} 实时画面（无声音）` : '摄像头实时画面（流畅模式，无声音）')
    if (direct) canvas.setAttribute('aria-describedby', view.channel ? 'tplink-camera-title' :
        view.direct ? 'home-camera-title' : 'haimababi-camera-title')
    const feed = { view, canvas, controller: new AbortController(), timeout: null, timing }
    function watchFrames(first) {
        window.clearTimeout(feed.timeout)
        feed.timeout = window.setTimeout(() => {
            if (view.feed === feed) stopCamera(view, first ? '连接摄像头超时' : '画面更新超时，请重试。')
        }, first ? 36_000 : 15_000)
    }
    view.feed = feed
    setCameraState(view, 'loading', '取消', direct ? '正在连接…' : '正在连接摄像头（流畅模式，无声音）…')
    view.frame.replaceChildren(canvas)
    watchFrames(true)
    try {
        const response = await fetch(source, {
            method: 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
            ...(direct && { headers: { 'X-Dashboard-Session': state.session.sessionStamp } }),
            cache: 'no-store', signal: feed.controller.signal,
        })
        if (view.feed !== feed) return
        if (response.status !== 200) {
            if (direct) {
                if (response.status === 401 && state.session?.remote) {
                    return clearConnection('登录状态已变化，请重新连接。')
                }
                if (response.status === 403 || response.status === 404) {
                    if (view.channel) return removeTplinkCamera()
                    const key = view.direct ? 'kudoudingCamera' : 'haimababiCamera'
                    state.session[key] = false
                    delete state.session[key + 'Name']
                    return renderCameraDeck()
                }
                stopCamera(view, response.status === 401 ? '登录已变化，请重新登录管家。' :
                    view === haimababiCamera ? '暂时没有画面，请检查视频源后重试。' : '这一路连接失败，请重试。')
                return
            }
            stopCamera(view, cameraLoadError({ response: { code: response.status } }))
            return
        }
        if (response.headers.get('X-Household-Reused') === '1') timing.name = 'camera_mjpeg_warm'
        if (!response.body || !/^multipart\/x-mixed-replace;\s*boundary="?frame"?$/i.test(response.headers.get('content-type'))) {
            stopCamera(view, '未收到视频流，请刷新页面。')
            return
        }
        for await (const jpeg of jpegFrames(response.body)) {
            if (view.feed !== feed) return
            const frame = await createImageBitmap(jpeg)
            try {
                if (view.feed !== feed) return
                if (canvas.width !== frame.width || canvas.height !== frame.height) {
                    canvas.width = frame.width
                    canvas.height = frame.height
                }
                context.drawImage(frame, 0, 0)
                timing.finish()
                if (view.section.dataset.state !== 'playing') setCameraState(view, 'playing', '停止')
                watchFrames(false)
            } finally {
                frame.close()
            }
        }
        if (view.feed === feed) stopCamera(view, '视频流已结束，请重试。')
    } catch {
        if (view.feed === feed) stopCamera(view, direct ? '这一路画面中断，请重试。' : '画面中断，请重试或切换到原画。')
    }
}

async function playCamera(view) {
    if (view === haimababiCamera) {
        if (!directAvailable('haimababi') || view.section.hidden || document.hidden || view.feed) return
        robotVideo.stop()
        return playCompatibleCamera(view, '/api/direct/haimababi/live.mjpeg')
    }
    if (view.channel) {
        if (!directAvailable('tplink') || tplinkCamera.section.hidden || document.hidden || ![1, 2].includes(view.channel)) return
        robotVideo.stop()
        if (view.feed) stopCamera(view)
        return playCompatibleCamera(view, `/api/direct/tplink/${view.channel}/live.mjpeg`)
    }
    const selection = view.profiles.value
    if (view === homeCamera && view.direct) {
        if (!directAvailable('kudouding') || document.hidden || view.section.hidden ||
            (selection !== 'smooth' && (state.session.remote || selection !== 'original'))) return
        robotVideo.stop()
        stopCamera(view)
        if (selection === 'smooth') return playCompatibleCamera(view, '/api/direct/kudouding/live.mjpeg')
        const feed = mountCameraPlayer(view)
        feed.video.crossOrigin = 'use-credentials'
        feed.video.setAttribute('aria-label', '摄像头原画（无声音）')
        feed.video.addEventListener('ended', () => {
            if (view.feed === feed) stopCamera(view, '原画已中断，请重试或切换到流畅模式。')
        })
        feed.video.src = '/api/direct/kudouding/original.mp4'
        return
    }
    const compatible = selection.startsWith('mjpeg:')
    const entityId = compatible ? selection.slice(6) : selection
    if (!/^camera\.[a-z0-9_]+$/.test(entityId)) return
    robotVideo.stop()
    stopHaCameras()
    if (compatible) return playCompatibleCamera(view, `/api/cameras/${encodeURIComponent(entityId)}/stream/live.mjpeg`)
    const feed = mountCameraPlayer(view)
    const source = `/api/cameras/${encodeURIComponent(entityId)}/stream/master_playlist.m3u8`

    function playNative(message = cameraFormatError) {
        if (view.feed !== feed) return
        if (!feed.video.canPlayType('application/vnd.apple.mpegurl')) return stopCamera(view, message)
        // A fresh element keeps late MSE events out of native playback. Both
        // attempts use the same selected source and share the startup deadline.
        if (feed.hls) {
            stopCamera(view, '', true)
            mountCameraPlayer(view, feed.deadline, feed.timing).video.src = source
        } else {
            feed.video.src = source
        }
    }

    // Some Android browsers return "maybe" for HLS but fail on fMP4 segments.
    // Prefer MSE and keep native HLS for browsers without it.
    try {
        const { default: Hls } = await import('/vendor/hls.js')
        if (view.feed !== feed) return
        if (!Hls.isSupported()) return playNative('当前浏览器不支持实时视频，请使用其他浏览器。')
        const policy = () => ({
            default: { maxTimeToFirstByteMs: 35_000, maxLoadTimeMs: 35_000, timeoutRetry: null, errorRetry: null },
        })
        const hls = new Hls({
            enableWorker: false, lowLatencyMode: false,
            manifestLoadPolicy: policy(), playlistLoadPolicy: policy(), fragLoadPolicy: policy(),
        })
        feed.hls = hls
        let recovered = false
        // Native HLS exposes only the final playback milestone. Do not invent
        // playlist or segment timing when the browser hides those requests.
        if (Hls.Events.MANIFEST_LOADED && Hls.Events.FRAG_LOADED) {
            hls.once(Hls.Events.MANIFEST_LOADED, () => {
                if (view.feed === feed) feed.timing.stage('camera_hls_playlist')
            })
            const segmentLoaded = (_event, data) => {
                if (view.feed !== feed || data.frag?.sn === 'initSegment' || data.frag?.type !== 'main') return
                feed.hasSegment = true
                feed.timing.stage('camera_hls_segment')
                hls.off(Hls.Events.FRAG_LOADED, segmentLoaded)
            }
            hls.on(Hls.Events.FRAG_LOADED, segmentLoaded)
        }
        hls.on(Hls.Events.ERROR, (_event, data) => {
            if (view.feed !== feed || !data.fatal) return
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) return stopCamera(view, cameraLoadError(data))
            // Reattaching the same decoder cannot add support for a missing codec.
            if (data.details === 'manifestIncompatibleCodecsError' || data.details === 'bufferIncompatibleCodecsError') {
                return playNative()
            }
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) {
                recovered = true
                try {
                    hls.recoverMediaError()
                    return
                } catch {
                    return playNative()
                }
            }
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR || data.type === Hls.ErrorTypes.MUX_ERROR) return playNative()
            stopCamera(view, '视频播放器出错，请刷新页面。')
        })
        hls.attachMedia(feed.video)
        if (view.feed === feed) hls.loadSource(source)
    } catch {
        playNative('未能加载视频播放器，请刷新页面。')
    }
}

function cameraProfileLabel(camera) {
    const label = labelOf(camera)
    const profile = /^PROFILE_(\d+)$/i.exec(label)
    return profile ? `视频源 ${Number(profile[1]) + 1}` : label
}

function renderCameraView(view, device) {
    const cameras = device?.entities.filter((entity) => entity.domain === 'camera') ?? []
    const selected = view.profiles.value
    const groups = device?.cameraSourceGroups ?? []
    const sources = new Map()
    for (const camera of cameras) {
        if (camera.state === 'off' || !isAvailable(camera)) continue
        // Only group confirmed aliases. Keep a selected alias when another one recovers.
        const group = camera.compatibleVideo === true && groups.find(ids => ids.includes(camera.id))
        const key = group || camera.id
        if (!sources.has(key) || selected === camera.id || selected === 'mjpeg:' + camera.id) {
            sources.set(key, camera)
        }
    }
    const profiles = [...sources.values()].flatMap(camera => {
        if (camera.compatibleVideo !== true) return [{ id: camera.id, label: cameraProfileLabel(camera) }]
        const prefix = sources.size > 1 ? cameraProfileLabel(camera) + ' · ' : ''
        return [
            { id: 'mjpeg:' + camera.id, label: prefix + '流畅' },
            { id: camera.id, label: prefix + '原画' },
        ]
    })
    view.section.hidden = cameras.length === 0
    view.deviceId = device?.id ?? null
    setCameraProfiles(view, profiles)
}

function setCameraProfiles(view, profiles) {
    const wasAvailable = !view.toggle.disabled
    const selected = view.profiles.value
    const keepSelection = profiles.some(profile => profile.id === selected)
    if (!keepSelection && view.feed) stopCamera(view)
    if (view.profiles.options.length !== profiles.length || profiles.some((profile, index) => {
        const option = view.profiles.options[index]
        return option.value !== profile.id || option.textContent !== profile.label
    })) {
        view.profiles.replaceChildren(...profiles.map((profile) => {
            const option = element('option', null, profile.label)
            option.value = profile.id
            return option
        }))
        if (keepSelection) view.profiles.value = selected
    }

    view.profile.hidden = profiles.length < 2
    view.toggle.disabled = profiles.length === 0
    if (view.toggle.disabled || !wasAvailable) {
        stopCamera(view)
    }
}

function renderHomeSource(devices) {
    if (directAvailable('kudouding')) {
        const remote = state.session.remote
        // A remote viewer chooses Play first. Only a previously running direct
        // preview can resume after returning and rechecking the session.
        if (!homeCamera.direct && remote) homeCameraAutoplay = false
        homeCamera.direct = true
        homeCamera.title.textContent = cameraName('home') + (remote ? ' · 远程预览' : '')
        homeCamera.deviceId = null
        homeCamera.canInspect = !remote
        const profiles = [{ id: 'smooth', label: '流畅' }]
        if (!remote) profiles.push({ id: 'original', label: '原画' })
        setCameraProfiles(homeCamera, profiles)
        return
    }
    // Revocation must not silently resume a different camera or an old HA alias.
    if (homeCamera.direct) homeCameraAutoplay = false
    homeCamera.direct = false
    const cameras = devices.filter((device) => device.entities.some((entity) => entity.domain === 'camera'))
    // A display name must never redirect the existing home preview or its autoplay.
    const device = cameras.length === 1 ? cameras[0] : cameras.find(item => (item.originalName ?? item.name)?.includes('酷豆丁')) ?? null
    renderCameraView(homeCamera, device)
    homeCamera.canInspect = Boolean(device?.entities.some(entity => entity.domain === 'camera' && entity.visionCamera === true &&
        ['idle', 'streaming', 'recording'].includes(entity.state)))
    homeCamera.title.textContent = device?.name || '家庭摄像头'
}

function autoplayHomeCamera(verified = false) {
    if (state.session?.remote ? !homeCamera.direct || !deviceBoardVisible() : workspace.dataset.page !== 'devices') return
    if ((resuming && !verified) || resumeCheck.open || !homeCameraAutoplay || document.hidden || state.signingOut ||
        detailDialog.open || homeCamera.section.hidden || homeCamera.feed || detailCamera.feed || robotVideo.active ||
        !homeCamera.profiles.value) return
    homeCameraAutoplay = false
    void playCamera(homeCamera)
}

function renderHomeCamera(devices) {
    renderCameraDeck(devices)
    // A device snapshot can be reset before the new login has been checked.
    if (!homeCamera.direct) autoplayHomeCamera()
}

function controlResult(result) {
    const fallback = {
        updated: '已读取到更新后的状态。',
        already_set: '当前已是目标状态。',
        submitted: '指令已提交，暂未确认状态变化。请稍后刷新。',
        pending_confirmation: '请在「待确认操作」中审批。',
        unconfirmed: '暂时无法确认执行结果，请刷新核对。',
        failed: '操作失败，请检查设备状态和控制权限。',
    }
    const observed = result?.observed
    const readings = []
    if (Number.isFinite(observed?.humidity)) readings.push(`目标湿度 ${observed.humidity}%`)
    if (Number.isFinite(observed?.observedTemperatureC)) readings.push(`预设水温 ${observed.observedTemperatureC} °C`)
    else if (observed?.observedTemperatureMode === 'ambient') readings.push('常温')
    else if (observed?.observedTemperatureMode === 'ice') readings.push('冰水')
    if (Number.isFinite(observed?.observedVolumeMl)) readings.push(`预设水量 ${observed.observedVolumeMl} mL`)
    const message = result?.error || result?.message || fallback[result?.status] || fallback.unconfirmed
    const detail = readings.length ? `回读到${readings.join('、')}。` : ''
    return {
        message: detail && result?.status === 'updated' ? detail : [message, detail].filter(Boolean).join(' '),
        error: result?.status === 'failed' || Boolean(result?.error),
        uncertain: !['updated', 'already_set', 'failed'].includes(result?.status),
    }
}

function refreshAfterControl() {
    if (state.snapshot?.devices.some(device => device.id === state.detailId && device.philipsDirect)) {
        void loadWater()
        return
    }
    if (state.refreshing) state.refreshQueued = true
    else void loadDevices(true)
}

function syncControlStatus() {
    for (const group of detailEntities.querySelectorAll('.entity-controls')) {
        const id = group.dataset.entity
        const pending = pendingActions.filter((item) => item.status === 'pending' &&
            item.actions?.length === 1 && item.actions[0].entityId === id &&
            (!item.actions[0].deviceId || item.actions[0].deviceId === state.detailId))
        const busy = submittingEntities.has(id)
        group.querySelector('fieldset').disabled = busy || pending.length > 0 || state.snapshot?.sourceStatus === 'disconnected'
        const status = group.querySelector('.control-status')
        const feedback = controlFeedback.get(id)
        status.classList.toggle('notice-error', Boolean(feedback?.error))
        status.classList.toggle('unconfirmed', Boolean(feedback?.uncertain))
        showNotice(status, busy ? '正在提交…' : feedback?.message)
        group.querySelector('.control-pending').replaceChildren(...pending.map(pendingCard))
    }
}

async function submitControl(entityId, control, value, draftKey) {
    if (submittingEntities.has(entityId) || !state.session?.authenticated || state.signingOut ||
        !state.snapshot || state.snapshot.sourceStatus === 'disconnected') return
    const generation = state.generation
    const water = state.snapshot.devices.find(device => device.id === state.detailId && device.philipsDirect)
    if (water?.controlBlocked) return
    function finish(feedback) {
        if (!water) {
            controlFeedback.set(entityId, feedback)
            refreshAfterControl()
            return
        }
        if (detailDialog.open && state.detailId === water.id) {
            const target = control.options?.find(option => option.value === value)
            if (feedback.uncertain && target) feedback.message = `请求设为 ${target.label}。${feedback.message}`
            controlFeedback.set(entityId, { ...feedback, waterSyncedAt: water.waterSyncedAt, target: value })
        }
        void loadWater()
    }
    const params = control.field ? { [control.field]: value } : {}
    submittingEntities.add(entityId)
    controlFeedback.delete(entityId)
    syncControlStatus()
    try {
        const data = await jsonRequest('/api/devices/control', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                deviceId: state.detailId, entityId, action: control.action, params,
                sessionStamp: state.session.sessionStamp,
                operationId: state.session.dashboardVersion === 3 ? operationId() : undefined,
            }),
        })
        if (generation !== state.generation) return
        if (!water || state.detailId === water.id) controlDrafts.delete(draftKey)
        if (data?.status === 'pending_confirmation' && data.replayed) void refreshPendingActions()
        if (data?.status === 'pending_confirmation' && data.action?.id) {
            pendingActions = [data.action, ...pendingActions.filter((item) => item.id !== data.action.id)]
            renderPendingActions()
            if (detailDialog.open && state.detailId === data.action.actions[0]?.deviceId) {
                const group = [...detailEntities.querySelectorAll('.entity-controls')].find((node) => node.dataset.entity === entityId)
                group?.querySelector('.control-pending')?.scrollIntoView({ block: 'nearest' })
            }
        } else {
            finish(controlResult(data))
        }
    } catch (error) {
        if (generation !== state.generation) return
        if (error.status === 401) return clearConnection('授权已失效，请重新连接。')
        finish(error.status ? { message: error.message, error: true } : controlResult())
    } finally {
        submittingEntities.delete(entityId)
        if (generation === state.generation) syncControlStatus()
    }
}

function controlSetting(entity, control) {
    const key = JSON.stringify([entity.id, control.action, control.field])
    const row = element('div', 'control-setting')
    const label = element('label')
    const title = element('span', null, control.label)
    const field = element(control.options ? 'select' : 'input')
    const caption = labelOf(entity) === control.label ? `设置${control.label}` : `设置${labelOf(entity)}的${control.label}`
    const value = controlDrafts.get(key) ?? control.value
    field.required = true
    if (control.options) {
        const placeholder = element('option', null, '请选择')
        placeholder.value = ''
        placeholder.disabled = true
        field.append(placeholder)
        for (const option of control.options) {
            const choice = element('option', null, option.label)
            choice.value = String(option.value)
            field.append(choice)
        }
        field.value = value == null ? '' : String(value)
    } else {
        field.type = 'number'
        field.min = control.min
        field.max = control.max
        field.step = control.step ?? 'any'
        field.value = value ?? ''
        title.append(element('small', null, `${control.min}–${control.max} ${control.unit || ''}`))
    }
    label.append(title, field)
    const apply = element('button', 'button button-primary', '设置')
    apply.type = 'button'
    apply.setAttribute('aria-label', caption)
    // Resolve the typed choice by value. A refreshed list can reorder the
    // numeric presets and the named modes independently.
    const selectedOption = () => control.options?.find(option => String(option.value) === field.value)
    const preset = control.action === 'set_preset'
    let displayedTarget
    function showTarget() {
        if (!preset) return
        const selected = selectedOption()
        displayedTarget = selected?.value
        apply.disabled = !selected
        apply.textContent = selected ? `设为 ${selected.label}` : '设置'
        apply.setAttribute('aria-label', selected ? `${caption}为 ${selected.label}` : caption)
    }
    function rememberDraft() {
        controlDrafts.set(key, field.value)
        showTarget()
    }
    field.addEventListener('input', rememberDraft)
    if (control.options) field.addEventListener('change', rememberDraft)
    showTarget()
    apply.addEventListener('click', () => {
        if (!field.isConnected || !field.reportValidity()) return
        const chosen = control.options ? selectedOption()?.value : field.valueAsNumber
        if (chosen === undefined) return
        // A WebView may restore a selection without firing input or change.
        // Do not send a preset different from the one shown on the button.
        if (preset && chosen !== displayedTarget) {
            rememberDraft()
            field.focus()
            return
        }
        void submitControl(entity.id, control, chosen, key)
    })
    row.append(label, apply)
    if (!control.options) {
        const slider = element('input', 'control-slider')
        slider.type = 'range'
        slider.setAttribute('aria-label', `${caption}（${control.unit || '数值'}）`)
        slider.min = field.min
        slider.max = field.max
        slider.step = field.step
        if (field.value !== '') slider.value = field.value
        slider.addEventListener('input', () => {
            field.value = slider.value
            controlDrafts.set(key, field.value)
        })
        field.addEventListener('input', () => {
            if (field.validity.valid) slider.value = field.value
        })
        row.append(slider)
    }
    return row
}

function entityControls(entity) {
    const group = element('div', 'entity-controls')
    group.dataset.entity = entity.id
    const fields = element('fieldset', 'control-fields')
    fields.setAttribute('aria-label', `控制${labelOf(entity)}`)
    const buttons = element('div', 'control-buttons')
    for (const control of entity.controls ?? []) {
        if (control.field) {
            fields.append(controlSetting(entity, control))
            continue
        }
        const button = element('button', 'button button-secondary', control.label)
        button.type = 'button'
        button.disabled = (control.action === 'turn_on' && entity.state === 'on') ||
            (control.action === 'turn_off' && entity.state === 'off')
        button.addEventListener('click', () => void submitControl(entity.id, control))
        buttons.append(button)
    }
    if (buttons.childElementCount) fields.prepend(buttons)
    if (entity.controls?.some((control) => control.confirm)) {
        fields.append(element('p', 'entity-time', '此操作需要再次确认。'))
    }
    const status = element('p', 'control-status')
    status.setAttribute('role', 'status')
    group.append(fields, status, element('div', 'control-pending'))
    return group
}

function remotePanel(keys) {
    const panel = element('article', 'entity')
    panel.append(element('h3', null, '电视遥控器'))
    const pad = element('div', 'remote-keys')
    const layout = ['主页', '向上', '菜单', '向左', '确定', '向右', '返回', '向下', '开机', '音量减', '暂停', '音量加', '播放']
    keys.sort((a, b) => layout.indexOf(a.controls[0].label) - layout.indexOf(b.controls[0].label))
    for (const key of keys) {
        const controls = entityControls(key)
        const button = controls.querySelector('button')
        const pressedAt = formatTime(key.state, calendar)
        if (pressedAt) button.title = `上次按键 ${pressedAt}`
        button.addEventListener('click', () => {
            for (const other of keys) controlFeedback.delete(other.id)
            syncControlStatus()
        })
        pad.append(controls)
    }
    panel.append(pad)
    return panel
}

function hasGameCenter(device) {
    return device?.lanStatus?.kind === 'ps5' && device.lanStatus.gameCenter === true &&
        state.session?.authenticated && !state.session.remote && state.session.sessionStamp && !state.signingOut
}

let gameCenter
function closeGameCenter() {
    gameCenter?.instance?.close()
    gameCenter?.host.replaceChildren()
    gameCenter = null
}

function gameCenterView(device) {
    const { sessionStamp } = state.session
    if (gameCenter?.device.id === device.id && gameCenter.sessionStamp === sessionStamp) {
        if (gameCenter.device !== device) {
            gameCenter.device = device
            gameCenter.instance?.update()
        }
        return gameCenter.host
    }
    closeGameCenter()
    const host = element('section', 'ps5-center')
    host.setAttribute('aria-label', 'PS5 游戏中心')
    host.append(element('p', 'ps5-note', '正在读取游戏中心…'))
    const view = gameCenter = { host, device, sessionStamp }
    function current() {
        if (gameCenter !== view || !detailDialog.open || state.detailId !== device.id ||
            sessionStamp !== state.session?.sessionStamp) return
        const latest = state.snapshot?.devices.find(item => item.id === device.id)
        if (hasGameCenter(latest)) return latest
    }
    void import('./ps5-center.js').then(({ createPs5Center }) => {
        if (!current()) return
        view.instance = createPs5Center({
            host, current, element, request, jsonRequest, operationId, sessionStamp, formatTime,
            refresh: refreshAfterControl, expired: () => clearConnection('授权已失效，请重新连接。'),
        })
        view.instance.update()
    }).catch(() => {
        if (!current()) return
        host.replaceChildren(element('p', 'ps5-note', '游戏中心暂时无法加载，请刷新后重试。'))
        view.instance?.close()
        gameCenter = null
    })
    return host
}

function canWakePs5(device) {
    return device?.lanStatus?.kind === 'ps5' && device.lanStatus.canWake === true &&
        state.session?.authenticated && state.session.sessionStamp && (!state.session.remote || state.session.lanStatus === true) && !state.signingOut
}

async function wakePs5(deviceId) {
    const current = () => state.snapshot?.devices.find(device => device.id === deviceId)
    const device = current()
    if (!detailDialog.open || state.detailId !== deviceId || !canWakePs5(device) ||
        controlFeedback.get(deviceId)?.blocked) return
    const { sessionStamp } = state.session
    const pending = { blocked: true, pending: true, message: '正在等待 PS5 开机，最多约 12 秒…' }
    controlFeedback.set(deviceId, pending)
    renderDetails(device)
    let result
    try {
        result = await jsonRequest('/api/devices/control', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId, action: 'wake', sessionStamp, operationId: operationId() }),
            signal: AbortSignal.timeout(20000),
        })
    } catch (error) {
        result = { status: error.status === 403 ? 'permission_denied' : 'unconfirmed',
            message: error.message, expired: error.status === 401 }
    }
    // Closing the dialog or changing members clears this exact pending entry.
    const latest = current()
    if (!detailDialog.open || state.detailId !== deviceId || sessionStamp !== state.session?.sessionStamp ||
        controlFeedback.get(deviceId) !== pending || !canWakePs5(latest)) return
    if (result?.expired) return clearConnection('授权已失效，请重新连接。')
    const confirmed = ['updated', 'already'].includes(result?.status)
    controlFeedback.set(deviceId, {
        blocked: confirmed || ['permission_denied', 'unpaired'].includes(result?.status),
        uncertain: !confirmed,
        message: result?.message || '暂时无法确认 PS5 是否开机，请刷新查看。',
    })
    renderDetails(latest)
    refreshAfterControl()
}

function renderPs5Wake(row, device) {
    const allowed = canWakePs5(device)
    const feedback = controlFeedback.get(device.id)
    if (!allowed && feedback?.pending) {
        controlFeedback.delete(device.id)
        return
    }
    if (allowed && (!feedback?.blocked || feedback.pending)) {
        const button = element('button', 'button button-primary ps5-wake', '唤醒 PS5')
        button.type = 'button'
        button.disabled = Boolean(feedback?.pending)
        button.addEventListener('click', () => void wakePs5(device.id))
        row.append(button)
    }
    if (feedback) {
        const status = element('p', feedback.uncertain ? 'control-status unconfirmed' : 'control-status', feedback.message)
        status.setAttribute('role', 'status')
        row.append(status)
    }
}

function renderDetails(device) {
    const lan = device.lanStatus
    const center = hasGameCenter(device)
    if (!center && gameCenter) closeGameCenter()
    byId('detail-title').textContent = center ? device.name + ' 游戏中心' : device.name
    byId('detail-room').textContent = roomOf(device)
    showNotice(byId('detail-model'), lan ? '管家检测 · ' + (formatTime(lan.checkedAt, calendar) || '时间未知') : deviceMetadata(device))
    showNotice(byId('detail-note'), lan?.detail ?? device.controlNote)
    showNotice(byId('detail-error'), state.deviceError)
    renderCameraView(detailCamera, device.id === homeCamera.deviceId ? null : device)
    robotVideo.render(device.robotVideo)
    if (lan) {
        const rows = lanReadings(lan).map(([label, value], index) => {
            const row = element('article', 'entity')
            row.append(element('h3', null, label), element('p', lan.reachable === true ? 'entity-reading' : 'entity-reading unavailable', value))
            if (lan.kind === 'ps5' && index === 0) renderPs5Wake(row, device)
            return row
        })
        if (center) rows.push(gameCenterView(device))
        detailEntities.replaceChildren(...rows)
        return
    }
    if (!device.entities.length) {
        detailEntities.replaceChildren(element('p', null, 'Home Assistant 暂未返回这台设备的实体。'))
        return
    }
    const isRemoteKey = (entity) => entity.domain === 'button' && entity.controls?.length === 1 &&
        entity.controls[0].action === 'press' && !entity.controls[0].confirm
    const remoteKeys = device.entities.filter(isRemoteKey)
    const priority = (entity) => entity.controls?.length ? deviceTypes.get(entity.domain)?.priority ?? 99 : 100
    const ordered = device.entities.filter((entity) => !isRemoteKey(entity)).sort((a, b) => priority(a) - priority(b))
    const rows = ordered.map((entity) => {
        const row = element('article', 'entity')
        const reading = formattedState(entity)
        row.append(element('h3', null, labelOf(entity)), element('p', isAvailable(entity) ? 'entity-reading' : 'entity-reading unavailable', reading))
        if (device.philipsDirect && entity.stale) row.append(element('p', 'entity-time', '上次读数，本次未能读取'))
        const lastReported = formatTime(entity.reportedAt, calendar)
        if (entity.deviceMeasurement) {
            row.append(element('p', 'entity-time', lastReported ? `设备最后上报 ${lastReported}` : '设备最后上报时间未知'))
        } else if (lastReported) {
            const time = element('p', 'entity-time')
            time.append(element('span', 'report-source', device.philipsDirect ? '管家直连 ' : 'Home Assistant '),
                (device.philipsDirect ? '读取于 ' : '报告于 ') + lastReported)
            row.append(time)
        }
        const details = element('dl', 'entity-details')
        for (const [key, label, unit] of visibleAttributes) {
            const value = entity.attributes?.[key]
            if (!isAvailable(entity) || value == null || typeof value === 'object') continue
            const item = element('div')
            item.append(element('dt', null, label), element('dd', null, formattedValue(value, unit)))
            details.append(item)
        }
        if (details.childElementCount) row.append(details)
        if (device.philipsDirect) {
            const feedback = controlFeedback.get(entity.id)
            // Only an independent, newer read may retire the uncertain receipt.
            // The device can still report a different value from the requested one.
            if (feedback && !device.controlBlocked && !entity.stale && isAvailable(entity) && device.waterSyncedAt &&
                Date.parse(device.waterSyncedAt) > Date.parse(feedback.waterSyncedAt) &&
                (feedback.uncertain || feedback.error || entity.controls?.[0]?.value !== feedback.target)) {
                controlFeedback.delete(entity.id)
            }
        }
        const blocked = device.philipsDirect && device.controlBlocked
        if ((!blocked && entity.controls?.length) || controlFeedback.has(entity.id) || submittingEntities.has(entity.id)) {
            row.append(entityControls(blocked ? { ...entity, controls: [] } : entity))
        }
        return row
    })
    if (remoteKeys.length) {
        const player = ordered.findIndex((entity) => entity.domain === 'media_player')
        rows.splice(player + 1, 0, remotePanel(remoteKeys))
    }
    detailEntities.replaceChildren(...rows)
    syncControlStatus()
}

function openDetails(device) {
    stopDirectCameras()
    stopCamera(detailCamera)
    state.detailId = device.id
    renderDetails(device)
    detailDialog.showModal()
    detailDialog.scrollTop = 0
}

function clearConnection(error = '', reload) {
    // Several streams can expire together. Only the first one owns cleanup.
    if (reload === undefined && state.session?.remote && !state.session.authenticated) return
    const phone = Boolean(state.phone && state.session?.trustedPhoneId)
    const expired = reload === undefined && !state.signingOut && (phone || (!androidShell && remoteAccess?.trustedComputer(state.session)))
        ? state.session.sessionStamp : null
    // A delegated App login ends both the private and device session.
    // Re-read the server's setup state before offering another login.
    reload ??= state.session?.appSession || (androidShell && state.session?.authenticated && !state.session.remote)
    if (reload || expired) byId('dashboard').hidden = true
    state.phone?.reset()
    account?.reset()
    account = pendingStamp = undefined
    picker?.reset()
    showNotice(byId('account-preference-error'), '')
    catalog?.clear()
    deviceGeneration++
    pagePositions.clear()
    systemPanel?.close()
    resumeCheck.close()
    missedDeviceEvent = null
    voiceMemory = undefined
    stopChatAudio()
    speech?.dispose()
    autoSpeak.checked = false
    state.generation += 1
    state.session = { authenticated: false, remote: state.session?.remote,
        androidBrowserLogin: state.session?.androidBrowserLogin, agentConfigured: state.session?.agentConfigured }
    state.sessionError = error
    state.snapshot = null
    state.deviceError = ''
    state.refreshing = false
    state.refreshQueued = false
    controlFeedback.clear()
    controlDrafts.clear()
    state.sending = false
    robotVideo.render(null)
    stopAllCameras()
    closeEventStream()
    patrolEvents = []
    pluginRecords = []
    pendingActions = []
    scheduleRecords = []
    taskView = undefined
    scheduleRevision++
    pendingResultId = undefined
    byId('task-form').reset()
    byId('task-feedback').textContent = ''
    byId('task-create').open = false
    reminderToastTitle.textContent = reminderToastBody.textContent = ''
    skillRecords = []
    capabilities?.reset(error)
    memoryCenter?.reset(error)
    transfers?.reset()
    if (!transferPanel.hidden) void showTransfers()
    proactive?.reset()
    persona.reset()
    chatSettings.close()
    byId('agent-tools').hidden = true
    toolsToggle.setAttribute('aria-expanded', 'false')
    reminderToast.hidden = true
    renderPatrol()
    renderPlugins()
    renderPendingActions()
    renderSchedules()
    renderSkills()
    renderHomeCamera([])
    if (detailDialog.open) detailDialog.close()
    historyRevision++
    historyLoading = historyRequested = false
    sendingQuestions = []
    historyError.hidden = true
    resetThread()
    thinkingMode.checked = false
    messageInput.value = ''
    deviceSearch.value = ''
    state.room = ''
    state.media = ''
    renderSession()
    renderDevices()
    if (reload) location.reload()
    else if (expired) void checkExpiredLogin(expired, phone)
}

// A 401 can come from a single device. Drop private data immediately, but
// only restart login when the server confirms expiry or a tab changed users.
async function checkExpiredLogin(stamp, phone) {
    const generation = state.generation
    try {
        const check = state.sessionCheck
        const current = await (check?.stamp === stamp ? check.request :
            jsonRequest('/api/session', { cache: 'no-store', signal: AbortSignal.timeout(15000) }))
        if (generation !== state.generation || state.signingOut || !current?.remote) return
        if ((current.authenticated === false && (phone ? current.phoneLogin : current.remoteResume) === true) ||
            (current.authenticated === true && current.sessionStamp && current.sessionStamp !== stamp)) location.reload()
    } catch { /* Keep the passkey login available. */ }
}

function resetDeviceView(message, reason) {
    // HA re-syncs may fail while direct devices still answer. Never keep a
    // network reading across a denial, even if the water grant still applies.
    if (reason === 'offline' || reason === 'denied') {
        const local = reason === 'offline' && state.session?.lanStatus
        const direct = state.snapshot?.devices.filter(device => device.philipsDirect || (local && device.lanStatus))
        if (direct?.length) {
            if (reason === 'denied' && state.session?.lanStatus) deviceGeneration++
            stopHaCameras()
            robotVideo.render(null)
            renderDeviceSnapshot({ devices: direct, haUnavailable: true, sourceStatus: 'direct', scenes: [], scripts: [] })
            return
        }
        if (state.refreshing && (state.session?.philipsDirect || local) && !state.snapshot) return
    }
    deviceGeneration++
    state.snapshot = null
    state.deviceError = message
    controlFeedback.clear()
    controlDrafts.clear()
    pendingActions = []
    renderPendingActions()
    robotVideo.render(null)
    // HA inventory resets do not revoke a separate direct preview.
    stopHaCameras()
    if (detailDialog.open) detailDialog.close()
    renderHomeCamera([])
    renderSession()
    renderDevices()
}

function renderDeviceSnapshot(snapshot) {
    const before = state.snapshot
    if (before && before.epoch === snapshot.epoch && before.revision > snapshot.revision) return
    state.deviceError = ''
    state.snapshot = snapshot
    if (before?.sourceStatus !== snapshot.sourceStatus && detailDialog.open) syncControlStatus()
    if (before?.devices !== snapshot.devices) {
        renderHomeCamera(snapshot.devices)
        if (detailDialog.open) {
            const device = snapshot.devices.find(item => item.id === state.detailId)
            const previous = before?.devices.find(item => item.id === state.detailId)
            const removed = previous?.entities.some(old => !device?.entities.some(item => item.id === old.id))
            // A failed probe may remove optional readings without revoking the device.
            if (!device || (removed && !(previous?.lanStatus && device.lanStatus))) detailDialog.close()
            else if (device.lanStatus && previous !== device) {
                // A later return to standby starts a new wake cycle.
                if (canWakePs5(device) && !canWakePs5(previous)) controlFeedback.delete(device.id)
                const active = document.activeElement
                const focused = detailEntities.contains(active)
                renderDetails(device)
                if (focused) {
                    if (detailEntities.contains(active)) active.focus({ preventScroll: true })
                    else if (active.matches('.ps5-wake')) detailEntities.querySelector('.ps5-wake')?.focus({ preventScroll: true })
                }
            } else if (device.philipsDirect && previous !== device) {
                // HA updates leave the same water object in place. A fresh water
                // sample must also update the dialog while its button has focus.
                const active = document.activeElement
                const group = detailEntities.contains(active) && active.closest('.entity-controls')
                renderDetails(device)
                if (group && !device.controlBlocked) {
                    const replacement = [...detailEntities.querySelectorAll('.entity-controls')]
                        .find(node => node.dataset.entity === group.dataset.entity)
                    replacement?.querySelector(active.tagName)?.focus({ preventScroll: true })
                }
            } else if (!device.philipsDirect && !detailEntities.contains(document.activeElement)) renderDetails(device)
            else if (previous?.name !== device.name) byId('detail-title').textContent = device.name
        }
        renderSession()
    }
    renderDevices(before?.devices)
}

let waterGeneration = 0
async function loadWater(force = false) {
    if (!state.session?.philipsDirect || state.signingOut || document.hidden) return
    const request = ++waterGeneration
    const stamp = state.session.sessionStamp
    try {
        const result = await jsonRequest('/api/devices?philips=1' + (force ? '&refresh=1' : ''))
        if (request !== waterGeneration || stamp !== state.session?.sessionStamp ||
            result.sessionStamp !== stamp || state.signingOut) return
        const current = state.snapshot
        const water = result.devices.filter(device => device.philipsDirect)
        if (!water.length && !current?.devices.some(device => device.philipsDirect)) return
        const others = current?.devices.filter(device => !device.philipsDirect) ?? []
        renderDeviceSnapshot({ ...(current ?? { scenes: [], scripts: [], sourceStatus: 'direct' }),
            devices: [...others, ...water] })
    } catch (error) {
        if (request !== waterGeneration || stamp !== state.session?.sessionStamp) return
        if (error.status === 401) clearConnection('登录已失效，请重新连接。')
        else if (force) showNotice(byId('detail-error'), error.message)
    }
}

async function loadDevices(force = false) {
    if (!state.session?.authenticated || state.refreshing || state.signingOut || byId('dashboard').hidden) return
    const generation = state.generation
    const version = deviceGeneration
    state.refreshing = true
    if (!state.snapshot && state.session?.philipsDirect) void loadWater()
    state.deviceError = ''
    renderSession()
    if (!state.snapshot) renderDevices()
    try {
        const snapshot = await jsonRequest(force === true ? '/api/devices?refresh=1' : '/api/devices')
        if (generation !== state.generation || version !== deviceGeneration) return
        if (!snapshot || !Array.isArray(snapshot.devices)) throw new Error('服务返回的设备数据无法识别。')
        if (state.session.dashboardVersion === 3 && snapshot.sessionStamp !== state.session.sessionStamp) {
            stopDirectCameras()
            resetDeviceView('登录已变化，请重新验证。')
            await verifySession()
            return
        }
        // A new HA event can arrive during the independent network probe.
        // Keep that event while applying only the freshly authorized LAN rows.
        const latest = state.snapshot
        if (latest?.epoch && latest.epoch === snapshot.epoch && latest.revision > snapshot.revision &&
            state.session.lanStatus) {
            renderDeviceSnapshot({ ...latest, devices: [
                ...latest.devices.filter(device => !device.lanStatus), ...snapshot.devices.filter(device => device.lanStatus),
            ] })
        } else renderDeviceSnapshot(snapshot)
        if (initialReading) {
            initialReading = false
            const elapsed = performance.now()
            recordTiming('first_devices', elapsed, elapsed >= 5000 ? 'timeout' : 'ok')
        }
    } catch (error) {
        if (generation !== state.generation || version !== deviceGeneration) return
        if (error.status === 401) return clearConnection('授权已失效，请重新连接。')
        if (initialReading) {
            initialReading = false
            recordTiming('first_devices', performance.now(), error.status === 504 ? 'timeout' : 'error')
        }
        resetDeviceView(error.message)
        if (error.status === 424) void verifySession()
    } finally {
        if (generation === state.generation) {
            state.refreshing = false
            renderSession()
            deviceGroups.setAttribute('aria-busy', 'false')
            const missed = missedDeviceEvent
            missedDeviceEvent = null
            if (state.refreshQueued) {
                state.refreshQueued = false
                void loadDevices(true)
            } else if (missed && (!state.snapshot || missed.epoch !== state.snapshot.epoch ||
                missed.revision > state.snapshot.revision)) {
                void loadDevices()
            }
        }
    }
}

function messageNode(role, content, author = role === 'user' ? '你' : state.session?.persona?.name || '家庭管家') {
    const item = element('article', `chat-message ${role}`)
    item.append(element('p', 'chat-role', author))
    const bubble = element('div', 'chat-content')
    bubble.append(element('p', 'chat-answer', content))
    item.append(bubble)
    return item
}

function appendMessage(role, content) {
    agentWelcome.remove()
    const item = messageNode(role, content)
    thread.append(item)
    followThread = true
    thread.scrollTop = thread.scrollHeight
    return item
}

function updateThread(update) {
    update()
    if (followThread) thread.scrollTop = thread.scrollHeight
}

// A hidden tab has no scroll height. Resume following only if the reader was at the end.
thread.addEventListener('scroll', () => {
    if (thread.clientHeight) followThread = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 32
})
new ResizeObserver(() => {
    if (followThread && thread.clientHeight) thread.scrollTop = thread.scrollHeight
}).observe(thread)

function showReasoning(item) {
    const details = element('details', 'chat-reasoning')
    const summary = element('summary', null, '思考中…')
    const content = element('p', 'chat-reasoning-text')
    const text = document.createTextNode('')
    details.setAttribute('aria-live', 'off')
    details.open = true
    content.append(text)
    details.append(summary, content)
    item.querySelector('.chat-content').before(details)
    return { summary, text }
}

function completeMessage(item, { answer, tools, cameraLabel, humidityReport, memoryWarning }) {
    const bubble = item.querySelector('.chat-content')
    bubble.querySelector('.chat-answer').textContent = answer
    if (memoryWarning) bubble.append(element('p', 'notice notice-error', memoryWarning))
    const checks = Array.isArray(humidityReport)
        ? humidityReport.filter((line) => typeof line === 'string' && line.trim())
        : []
    if (checks.length) {
        const details = element('details', 'chat-checks')
        details.open = true
        details.append(element('summary', '', '自动排查'))
        const evidence = element('ul')
        for (const line of checks) evidence.append(element('li', '', line))
        details.append(evidence)
        bubble.append(details)
    }
    if (typeof cameraLabel === 'string' && cameraLabel.trim()) {
        item.classList.add('camera-answer')
        const role = item.querySelector('.chat-role')
        role.replaceChildren(lineIcon(deviceIcons.camera), document.createTextNode(cameraLabel.trim()))
    }
    if (!state.session?.remote && Array.isArray(tools) && tools.length) {
        const labels = tools.map((tool) => ({
            list_cameras: '列出摄像头',
            inspect_camera: '查看摄像头',
            inspect_cameras: '对照多个摄像头',
            recall_observation: '回顾近期画面',
            control_ptz: '控制云台',
            list_home_overview: '全屋总览',
            read_home_device: '设备状态',
            diagnose_home_device: '只读排障',
            set_home_target_humidity: '设置目标湿度',
            set_water_dispenser_preset: '设置饮水机预设',
            control_home_device: '全屋设备控制',
            run_home_scene_or_script: '执行场景/脚本',
            get_weather: '天气查询',
            get_current_time: '日期与时间',
            calculate: '四则运算',
            read_transfer_status: '查看文件中转站状态',
            remember_household_fact: '记录家庭偏好',
            recall_household_memory: '读取家庭记忆',
            inspect_butler_runtime: '运行时自检',
            list_project_files: '查看项目文件',
            read_project_file: '只读源码',
            read_runtime_logs: '只读运行日志',
            list_skills: '技能目录',
            load_skill: '加载技能',
            create_schedule: '创建定时任务',
            list_schedules: '查看定时任务',
            read_task_results: '读取个人任务结果',
            update_schedule: '更新定时任务',
            delete_schedule: '删除定时任务',
            propose_plugin: '生成插件草稿',
        })[tool] || tool)
        item.append(element('p', 'chat-tools', `技能调用 · ${labels.join('、')}`))
    }
}

function closeEventStream() {
    if (eventSource) {
        eventSource.close()
        eventSource = null
    }
}

function updateDocumentBadge() {
    const alerts = patrolEvents.filter((item) => !item.acknowledged).length +
        (taskView?.results?.filter(item => !item.seen).length || 0)
    const drafts = pluginRecords.filter((item) => item.status === 'draft').length
    const unread = alerts + pendingActions.filter((item) => item.status === 'pending').length
    document.title = unread > 0 ? `(${unread}) 家庭管家` : '家庭管家'
    const badge = byId('nav-count')
    showNotice(badge, unread ? String(unread) : '')
    badge.setAttribute('aria-label', `${unread} 条提醒或待确认操作`)
    byId('tools-status').textContent = [alerts && `${alerts} 条未读`, drafts && `${drafts} 个待审核`].filter(Boolean).join(' · ')
}

function showReminderToast(title, body) {
    reminderToastTitle.textContent = title
    reminderToastBody.textContent = body
    reminderToast.hidden = false
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => {
        reminderToast.hidden = true
        toastTimer = null
    }, 15_000)
}

function renderPatrol() {
    const active = patrolEvents.filter((item) => !item.acknowledged)
    patrolBox.hidden = active.length === 0
    updateDocumentBadge()
    if (patrolBox.hidden) return
    patrolSummary.textContent = `巡检与主动提醒（${active.length} 条未读）`
    patrolList.replaceChildren(...active.map((item) => {
        const card = element('article', 'resident-item')
        const kindLabel = item.kind === 'reminder' ? '定时提醒' : '巡检'
        const head = element('div', 'resident-item-head')
        head.append(
            element('p', 'resident-item-title', `[${kindLabel}] ${item.title}`),
            element('span', 'resident-item-meta', formatTime(item.createdAt, reportCalendar) || ''),
        )
        const actions = element('div', 'resident-item-actions')
        const ackBtn = element('button', 'button button-secondary', '已知悉')
        ackBtn.type = 'button'
        ackBtn.addEventListener('click', async () => {
            ackBtn.disabled = true
            try {
                await jsonRequest('/api/patrol/ack', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ id: item.id }),
                })
                item.acknowledged = true
                renderPatrol()
            } catch {
                ackBtn.disabled = false
            }
        })
        actions.append(ackBtn)
        card.append(head, element('p', 'resident-item-body', item.summary), actions)
        return card
    }))
}

async function runPluginAction(id, action) {
    const data = await jsonRequest('/api/plugins/action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, action }),
    })
    pluginRecords = Array.isArray(data?.plugins) ? data.plugins : []
    renderPlugins()
}

function renderPlugins() {
    updateDocumentBadge()
    pluginBox.hidden = pluginRecords.length === 0
    if (pluginBox.hidden) return
    const drafts = pluginRecords.filter((item) => item.status === 'draft').length
    const enabled = pluginRecords.filter((item) => item.status === 'enabled').length
    pluginSummary.textContent = drafts
        ? `扩展插件（${drafts} 个待审核，${enabled} 个已启用）`
        : `扩展插件（${enabled} 个已启用）`
    if (drafts > 0) pluginBox.open = true
    pluginList.replaceChildren(...pluginRecords.map((item) => {
        const card = element('article', 'resident-item')
        const statusLabel = { draft: '待审核', enabled: '已启用', disabled: '已停用' }[item.status] || item.status
        const head = element('div', 'resident-item-head')
        head.append(
            element('p', 'resident-item-title', `${item.name}（${item.id}）`),
            element('span', 'resident-item-meta', `${item.kind} · ${statusLabel}`),
        )
        const caps = item.capabilities?.length ? `只读能力：${item.capabilities.join('、')}` : '无额外能力'
        const meta = element('p', 'resident-item-meta', caps)
        const desc = element('p', 'resident-item-body', item.description)
        card.append(head, meta, desc)
        if (item.meta?.checkOutput) {
            card.append(element('p', 'resident-item-meta', item.meta.checkOutput))
        }
        if (item.meta?.disabledReason) {
            card.append(element('p', 'resident-item-meta', `停用原因：${item.meta.disabledReason}`))
        }
        if (item.status === 'draft' && item.code) {
            card.append(element('pre', 'resident-item-code', item.code))
        }
        const actions = element('div', 'resident-item-actions')
        const addAction = (label, action, primary = false) => {
            const btn = element('button', primary ? 'button button-primary' : 'button button-secondary', label)
            btn.type = 'button'
            btn.addEventListener('click', async () => {
                btn.disabled = true
                try {
                    await runPluginAction(item.id, action)
                } catch (error) {
                    showNotice(agentNotice, error.message)
                    btn.disabled = false
                }
            })
            actions.append(btn)
        }
        if (item.status === 'draft') addAction('批准启用', 'approve', true)
        if (item.status === 'enabled') addAction('停用', 'disable')
        if (item.status === 'disabled') addAction('重新启用', 'enable')
        addAction('删除', 'delete')
        card.append(actions)
        return card
    }))
}

async function decideAction(item, decision) {
    if (decidingActions.has(item.id)) return
    const generation = state.generation
    decidingActions.add(item.id)
    renderPendingActions()
    try {
        const data = await jsonRequest('/api/actions/decision', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                id: item.id, decision,
                sessionStamp: state.session.sessionStamp,
            }),
        })
        if (generation !== state.generation) return
        if (!data?.action) throw new Error('暂未取得操作结果，请刷新核对。')
        pendingActions = data.pending ?? pendingActions.filter((record) => record.id !== item.id)
        const results = data.action.result?.results ?? []
        const messages = item.actions.map((action) => {
            const result = results.find((entry) => entry.entityId === action.entityId)
            const feedback = decision === 'reject' ? { message: '已取消操作。' } : controlResult(result)
            controlFeedback.set(action.entityId, feedback)
            return `${action.deviceName || action.entityId} · ${feedback.message}`
        })
        showReminderToast('操作结果', messages.join('\n'))
        if (decision === 'approve') refreshAfterControl()
    } catch (error) {
        if (generation !== state.generation) return
        if (error.status === 401) return clearConnection('授权已失效，请重新连接。')
        showReminderToast('未能确认操作结果', error.message)
        for (const action of item.actions) controlFeedback.set(action.entityId, { message: error.message, error: true })
        const latest = await jsonRequest('/api/actions/pending').catch(() => null)
        if (generation === state.generation && Array.isArray(latest?.pending)) pendingActions = latest.pending
    } finally {
        decidingActions.delete(item.id)
        if (generation === state.generation) renderPendingActions()
    }
}

function pendingCard(item) {
    const card = element('article', 'resident-item')
    const riskText = { batch: '批量控制', sensitive: '敏感开关', scheduled: '定时确认' }[item.riskLevel] || item.riskLevel
    const head = element('div', 'resident-item-head')
    head.append(
        element('p', 'resident-item-title', item.summary),
        element('span', 'resident-item-meta', `${riskText} · 截止 ${formatTime(item.expiresAt, clock) || ''}`),
    )
    const details = (item.actions || []).map((act) => `${act.room || ''}${act.deviceName || act.entityId} → ${act.domain}.${act.service}`).join('；')
    const actions = element('div', 'resident-item-actions')
    for (const [label, decision] of [['批准执行', 'approve'], ['取消', 'reject']]) {
        const btn = element('button', decision === 'approve' ? 'button button-primary' : 'button button-secondary', label)
        btn.type = 'button'
        btn.disabled = decidingActions.has(item.id)
        btn.addEventListener('click', () => void decideAction(item, decision))
        actions.append(btn)
    }
    card.append(head, element('p', 'resident-item-body', details), actions)
    return card
}

async function refreshPendingActions() {
    const generation = state.generation
    const latest = await jsonRequest('/api/actions/pending').catch(() => null)
    if (generation !== state.generation || !Array.isArray(latest?.pending)) return
    pendingActions = latest.pending
    renderPendingActions()
}

function renderPendingActions() {
    pendingActions = pendingActions.filter((item) => !item.expiresAt || Date.parse(item.expiresAt) > Date.now() || decidingActions.has(item.id))
    syncControlStatus()
    const open = pendingActions.filter((item) => item.status === 'pending')
    if (open.length && pendingBox.hidden) pendingBox.parentElement.scrollTop = 0
    pendingBox.hidden = open.length === 0
    updateDocumentBadge()
    if (pendingBox.hidden) return
    pendingSummary.textContent = `待确认操作（${open.length} 项待审批）`
    pendingBox.open = true
    pendingList.replaceChildren(...open.map(pendingCard))
}

function acceptSchedules(data) {
    if (!getSessionStamp() || data?.sessionStamp !== getSessionStamp() || !Array.isArray(data.schedules)) return
    scheduleRecords = data.schedules
    taskView = data.tasks
    renderSchedules()
    const result = pendingResultId && taskView?.results.find(item => item.id === pendingResultId)
    if (result) {
        pendingResultId = undefined
        showReminderToast(result.title, result.summary.slice(0, 140))
    }
}

async function refreshSchedules(resultId) {
    if (!getSessionStamp() || state.session.remote) return
    const revision = ++scheduleRevision
    if (resultId) pendingResultId = resultId
    const data = await jsonRequest('/api/schedules').catch(() => null)
    if (revision !== scheduleRevision || !data || data.sessionStamp !== getSessionStamp()) return
    acceptSchedules(data)
}

async function postTask(path, input) {
    const stamp = getSessionStamp()
    if (!stamp || state.session.remote) return
    const data = await jsonRequest(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...input, sessionStamp: stamp }),
    })
    if (data?.sessionStamp !== stamp || stamp !== getSessionStamp()) return
    if (data.schedules) {
        scheduleRevision++
        acceptSchedules(data)
    }
    else if (data.tasks) {
        taskView = data.tasks
        renderSchedules()
        void refreshSchedules()
    }
    return data
}

function taskFields() {
    const once = byId('task-repeat').value === 'once'
    byId('task-date-label').hidden = !once
    byId('task-date').required = once
    const agent = byId('task-kind').value === 'agent'
    byId('task-search-label').hidden = !agent || !taskView?.webSearch
    const options = ['天气与计算', taskView?.deviceRead && '只读设备查询', taskView?.webSearch && '可选网页检索'].filter(Boolean)
    byId('task-limits').textContent = agent ? '可用' + options.join('、') +
        '。每次会调用模型，全家每小时最多 ' + taskView?.hourlyLimit + ' 次。请勿填写敏感信息。' :
        '到点展示原文，不调用模型。也可以在对话里直接说明时间和目标。'
}

function renderTaskInbox() {
    const results = taskView?.results || []
    const unread = results.filter(item => !item.seen).length
    byId('task-inbox').hidden = !results.length
    byId('task-result-count').textContent = '我的任务结果' + (unread ? '（' + unread + ' 条未读）' : ' · 最近 7 天')
    byId('task-read').hidden = !unread
    byId('task-results').replaceChildren(...results.map(item => {
        const card = element('article', 'resident-item')
        if (!item.seen) card.dataset.unread = 'true'
        const status = { ok: '已完成', partial: '部分完成', error: '未完成', skipped: '已跳过' }[item.status] || '请核对'
        card.append(element('p', 'resident-item-title', item.title),
            element('p', 'resident-item-meta', [formatTime(item.createdAt, calendar), status,
                item.tools?.length && '调用了 ' + item.tools.length + ' 种工具'].filter(Boolean).join(' · ')),
            element('p', 'resident-item-body', item.summary))
        return card
    }))
    updateDocumentBadge()
    byId('task-options').hidden = !taskView
    if (!taskView) return
    const native = androidShell && navigator.userAgent.includes('HouseholdTaskPush/1')
    const canPush = taskView.pushEnabled && taskView.phoneSite && native
    byId('task-push-link').hidden = !canPush
    byId('task-unlink').hidden = !taskView.devices
    const enabled = taskView.agentEnabled && taskView.modelConfigured
    byId('task-kind').querySelector('option[value="agent"]').disabled = !enabled
    if (!enabled) byId('task-kind').value = 'reminder'
    const phone = !taskView.pushEnabled ? '手机通知已在电脑端关闭。' : [
        taskView.devices ? '已绑定 ' + taskView.devices + ' 台手机。' : '还没有绑定手机。',
        taskView.lastSeen && '最近连接于 ' + formatTime(taskView.lastSeen, calendar) + '。',
        canPush ? '手机锁屏时隐藏正文。' : '通过新版 Android App 的家庭 HTTPS 入口开启通知。',
    ].filter(Boolean).join('')
    byId('task-status').textContent = (enabled ? '' : '请先在电脑端开启自主任务并配置对话模型。') + phone
    taskFields()
}

function openTasks() {
    if (state.session?.remote || !getSessionStamp()) return
    byId('agent-tools').hidden = false
    toolsToggle.setAttribute('aria-expanded', 'true')
    byId('task-inbox').open = true
    scheduleBox.open = true
}

for (const id of ['task-kind', 'task-repeat']) byId(id).addEventListener('change', taskFields)
byId('task-form').addEventListener('submit', async event => {
    event.preventDefault()
    const message = byId('task-goal').value.trim()
    if (!message) return byId('task-goal').focus()
    const stamp = getSessionStamp()
    const btn = event.currentTarget.querySelector('button')
    const kind = byId('task-kind').value
    const repeat = byId('task-repeat').value
    const time = byId('task-time').value
    const [hour, minute] = time.split(':').map(Number)
    const once = repeat === 'once'
    const expression = once ? byId('task-date').value + 'T' + time + ':00+08:00' :
        [minute, hour, '*', '*', repeat === 'weekday' ? '1-5' : '*'].join(' ')
    btn.disabled = true
    try {
        const data = await postTask('/api/schedules', { title: message.slice(0, 32), message, taskType: kind,
            scheduleKind: once ? 'once' : 'cron', scheduleExpr: expression,
            webSearch: kind === 'agent' && taskView.webSearch && byId('task-search').checked })
        if (!data) return
        byId('task-goal').value = ''
        byId('task-search').checked = false
        byId('task-create').open = false
        byId('task-feedback').textContent = '已创建，下次执行时间为 ' + formatTime(data.schedule.nextRunAt, calendar)
    } catch (error) {
        if (getSessionStamp() === stamp) byId('task-feedback').textContent = error.message
    } finally { btn.disabled = false }
})
byId('task-read').addEventListener('click', () => {
    if (taskView?.results.length) void postTask('/api/task-push', { action: 'read', through: taskView.results[0].id })
        .catch(error => showNotice(agentNotice, error.message))
})
byId('task-unlink').addEventListener('click', () => {
    if (window.confirm('解绑此账号的全部手机？之后需要在手机上重新开启通知。')) {
        void postTask('/api/task-push', { action: 'revoke_all' }).catch(error => showNotice(agentNotice, error.message))
    }
})

function runScheduleAction(id, action) {
    return postTask('/api/schedules/action', { id, action })
}

function renderSchedules() {
    renderTaskInbox()
    scheduleBox.hidden = !taskView && scheduleRecords.length === 0
    if (scheduleBox.hidden) return scheduleList.replaceChildren()
    const activeCount = scheduleRecords.filter((item) => item.enabled).length
    scheduleSummary.textContent = `定时任务（${activeCount}/${scheduleRecords.length} 启用中）`
    scheduleList.replaceChildren(...scheduleRecords.map((item) => {
        const card = element('article', 'resident-item')
        const typeLabel = { agent: '自主任务', reminder: item.personal ? '个人提醒' : '家庭提醒',
            patrol: '家庭巡检', action_confirm: '定时确认' }[item.taskType] || item.taskType
        const finished = !item.enabled && !item.nextRunAt && item.scheduleKind === 'once'
        const stateText = item.lastStatus === 'running' ? '执行中' : finished ? '已结束' : item.enabled ? '启用中' : '已暂停'
        const head = element('div', 'resident-item-head')
        head.append(
            element('p', 'resident-item-title', item.title),
            element('span', 'resident-item-meta', `${typeLabel} · ${stateText}`),
        )
        const nextText = item.nextRunAt ? `下次：${formatTime(item.nextRunAt, calendar) || item.nextRunAt}` : '无后续计划'
        const exprText = item.scheduleKind === 'cron' ? `Cron: ${item.scheduleExpr} (${item.timezone})` : `一次性`
        const bodyText = item.payload?.message || item.payload?.prompt || ''
        const actions = element('div', 'resident-item-actions')
        const addBtn = (label, action) => {
            const btn = element('button', 'button button-secondary', label)
            btn.type = 'button'
            btn.addEventListener('click', async () => {
                btn.disabled = true
                try {
                    await runScheduleAction(item.id, action)
                } catch (error) {
                    showNotice(agentNotice, error.message)
                    btn.disabled = false
                }
            })
            actions.append(btn)
        }
        if (item.rebindRequired) {
            addBtn('管理员删除旧任务', 'delete')
            card.append(head, element('p', 'resident-item-body', item.lastError), actions)
            return card
        }
        if (!finished || item.lastStatus === 'running') addBtn(item.enabled || item.lastStatus === 'running' ? '暂停' : '启用',
            item.enabled || item.lastStatus === 'running' ? 'disable' : 'enable')
        if (item.lastStatus !== 'running') addBtn('立即执行', 'run_now')
        addBtn('删除', 'delete')
        card.append(
            head,
            element('p', 'resident-item-meta', `${exprText} · ${nextText}`),
            ...(bodyText ? [element('p', 'resident-item-body', bodyText)] : []),
            ...(item.payload?.webSearch ? [element('p', 'resident-item-meta', '已允许公开网页检索')] : []),
            ...(item.lastError ? [element('p', 'resident-item-body', item.lastError)] : []),
            actions,
        )
        return card
    }))
}

async function refreshProactive() {
    if (!state.session?.authenticated || state.session.remote || state.signingOut || document.hidden) return
    if (!proactive) {
        try {
            const { createProactive } = await import('./proactive.js')
            proactive ??= createProactive({
                byId, element, jsonRequest,
                sessionStamp: () => !state.signingOut && state.session?.sessionStamp,
                onExpired: () => clearConnection('登录状态已变化，请重新连接。'),
                onApplied: refreshAfterControl,
            })
        } catch {
            showNotice(agentNotice, '管家建议加载失败，请刷新页面。')
            return
        }
    }
    await proactive.load()
}

function transferStamp() {
    return state.session?.authenticated && !state.session.remote && state.session.transfers === true && getSessionStamp()
}

async function showTransfers() {
    if (transferPanel.hidden || state.session?.remote) return
    const notice = byId('transfer-unavailable')
    const stamp = transferStamp()
    const legacyApp = androidShell && !navigator.userAgent.includes('HouseholdTransfer/1')
    if (!stamp || legacyApp) {
        notice.hidden = false
        notice.textContent = !state.session?.authenticated ? state.sessionError || '请先连接家庭管家并登录管家账号。'
            : !stamp ? '请通过本机或家庭 HTTPS 看板登录管家账号，并确认「管家配置」已开启文件中转站。'
            : '请更新家庭管家 App，或在浏览器里打开家庭 HTTPS 看板传输文件。'
        return
    }
    try {
        if (!transfers) {
            const { createTransfers } = await import('./transfers.js')
            if (stamp !== transferStamp() || transferPanel.hidden) return
            transfers ??= createTransfers({
                byId, element, lineIcon, jsonRequest, sessionStamp: transferStamp, androidShell, onExpired: switchAccount,
            })
        }
        notice.hidden = true
        await transfers.load()
    } catch {
        if (stamp !== transferStamp()) return
        notice.hidden = false
        notice.textContent = '无法加载文件中转站，请刷新页面。'
    }
}

async function showMemory() {
    if (memoryPanel.hidden || state.session?.remote) return
    if (!memoryCenter) {
        try {
            const { createMemoryCenter } = await import('./memory.js')
            memoryCenter ??= createMemoryCenter({
                byId, element, jsonRequest,
                formatTime: value => formatTime(value, calendar),
                sessionStamp: () => state.session?.sessionStamp,
                onExpired: () => clearConnection('登录状态已变化，请重新连接。'),
                onChanged: () => void refreshHistory({ reset: true }),
                onVoiceMemory: setVoiceMemory,
            })
        } catch {
            byId('memory-status').textContent = '无法加载记忆中心，请刷新页面。'
            return
        }
    }
    if (state.session?.authenticated) await memoryCenter.load()
    else memoryCenter.reset(state.sessionError || (state.session ? '' : '正在检查连接…'))
}

async function showCapabilities() {
    if (capabilityPanel.hidden || state.session?.remote) return
    if (!capabilities) {
        try {
            const { createCapabilities } = await import('./capabilities.js')
            capabilities ??= createCapabilities({
                byId, element, lineIcon, jsonRequest, formatTime,
                agentConfigured: state.session?.agentConfigured,
                onExpired: () => clearConnection('授权已失效，请重新连接。'),
            })
        } catch {
            byId('capability-status').textContent = '无法加载能力清单，请刷新页面。'
            return
        }
    }
    if (state.session?.authenticated) {
        await capabilities.load()
    } else {
        capabilities.reset(state.sessionError || (state.session ? '' : '正在检查连接…'))
    }
}

function renderSkills() {
    skillBox.hidden = skillRecords.length === 0
    if (skillBox.hidden) return
    skillSummary.textContent = `已加载技能（${skillRecords.length} 个 SKILL）`
    skillList.replaceChildren(...skillRecords.map((item) => {
        const card = element('article', 'resident-item')
        const head = element('div', 'resident-item-head')
        head.append(
            element('p', 'resident-item-title', `${item.name}（${item.id}）`),
            element('span', 'resident-item-meta', item.source === 'local' ? '本机扩展' : '内置技能'),
        )
        card.append(head, element('p', 'resident-item-body', item.description))
        return card
    }))
}

function resetThread() {
    archiveRevision = undefined
    earlierButton.hidden = true
    thread.replaceChildren(earlierButton, agentWelcome)
    followThread = true
}

function storedMessage(turn) {
    const item = messageNode(turn.role, turn.content)
    if (turn.source === 'voice') {
        item.classList.add('voice-turn')
        item.querySelector('.chat-role').append(' · 实时通话')
    }
    item.dataset.turnId = turn.id
    if (turn.role === 'assistant' && (turn.tools?.length || turn.cameraLabel)) {
        completeMessage(item, { answer: turn.content, tools: turn.tools, cameraLabel: turn.cameraLabel })
    }
    return item
}

function renderHistory({ turns, hasMore, revision }, reply) {
    // Reuse live bubbles (including tool results) by database id. Repeated
    // questions can have identical text, so comparing the content loses turns.
    const current = Array.from(thread.children).filter(item => item !== earlierButton)
    // Keep the pages already read only when the latest page overlaps and
    // the server has not invalidated history (e.g. after forgetting a fact).
    const overlap = hasMore && turns.length && revision != null && revision === archiveRevision
        ? current.findIndex(item => item.dataset.turnId === String(turns[0].id)) : -1
    archiveRevision = revision
    if (overlap < 0) earlierButton.hidden = !hasMore || !turns.length
    const ids = new Set(turns.map(turn => String(turn.id)))
    const stored = new Map()
    const items = current.slice(0, Math.max(0, overlap))
    // Keep transient camera replies and errors next to the preceding turn.
    let group = items
    for (const item of current.slice(items.length)) {
        if (item === agentWelcome) continue
        const id = item.dataset.turnId
        if (!id) group.push(item)
        else if (ids.has(id)) {
            group = [item]
            stored.set(id, group)
        }
    }
    for (const turn of turns) {
        const previous = stored.get(String(turn.id))
        if (previous) items.push(...previous)
        else items.push(storedMessage(turn))
    }
    if (reply && !reply.turnIds?.length) {
        const item = messageNode('assistant', reply.answer)
        completeMessage(item, reply)
        items.push(item)
    }
    if (!items.length) items.push(agentWelcome)
    if (current.length === items.length && current.every((item, i) => item === items[i])) return
    updateThread(() => thread.replaceChildren(earlierButton, ...items))
}

async function readHistory(before) {
    const path = before ? '/api/chat/history?before=' + before : '/api/chat/history'
    const history = await jsonRequest(path, { signal: AbortSignal.timeout(15000) })
    if (!Array.isArray(history?.turns)) throw new Error('对话记录格式无效。')
    if (history.sessionStamp !== getSessionStamp()) throw requestError(401, '登录状态已变化，请重新连接。')
    if (history.memberAvailable === false) throw requestError(503, '暂时无法确认成员身份，当前仅支持临时对话。')
    return history
}

async function loadEarlierHistory() {
    const before = Number(thread.querySelector('[data-turn-id]')?.dataset.turnId)
    if (!getSessionStamp() || !before || earlierButton.disabled || earlierButton.hidden) return
    const revision = historyRevision
    earlierButton.disabled = true
    earlierButton.textContent = '正在加载…'
    try {
        const history = await readHistory(before)
        if (revision !== historyRevision) return
        if (history.revision !== archiveRevision) return refreshHistory({ reset: true })
        const earlier = history.turns.filter(turn => turn.id < before).map(storedMessage)
        // Preserve the visible bubble's position, including on the last page
        // where the button itself disappears.
        const anchor = earlierButton.nextElementSibling
        const top = anchor.getBoundingClientRect().top
        earlierButton.hidden = !history.hasMore || !earlier.length
        earlierButton.after(...earlier)
        thread.scrollTop += anchor.getBoundingClientRect().top - top
        earlierButton.textContent = '加载更早的消息'
    } catch (error) {
        if (revision !== historyRevision) return
        if (error.status === 401) return clearConnection('登录状态已变化，请重新连接。')
        earlierButton.textContent = '加载更早的消息失败，点击重试'
    } finally {
        if (revision === historyRevision) earlierButton.disabled = false
    }
}

async function refreshHistory({ reset = false, reply } = {}) {
    if (!getSessionStamp()) return
    if (reset) resetThread()
    if (state.sending && !reply) {
        historyRequested = true
        return
    }
    const generation = state.generation
    const revision = ++historyRevision
    historyLoading = true
    historyRequested = false
    earlierButton.disabled = true
    earlierButton.textContent = '加载更早的消息'
    byId('history-retry').disabled = true
    try {
        const history = await readHistory()
        if (generation !== state.generation || revision !== historyRevision) return
        setVoiceMemory(history.voiceMemory === true)
        renderHistory(history, reply)
        historyError.hidden = true
    } catch (error) {
        if (generation !== state.generation || revision !== historyRevision) return
        if (error.status === 401) return clearConnection('登录状态已变化，请重新连接。')
        if (error.status === 503) setVoiceMemory(undefined)
        if (reply) {
            const item = appendMessage('assistant', reply.answer)
            if (reply.turnIds?.length) item.dataset.turnId = reply.turnIds.at(-1)
            completeMessage(item, reply)
        }
        byId('history-status').textContent = error.status === 503 ? error.message : '聊天记录暂时加载失败。'
        historyError.hidden = false
    } finally {
        if (revision === historyRevision) {
            historyLoading = false
            earlierButton.disabled = false
            byId('history-retry').disabled = false
        }
    }
}

byId('history-retry').addEventListener('click', () => void refreshHistory())
earlierButton.addEventListener('click', loadEarlierHistory)

async function loadResidentState() {
    if (!state.session?.authenticated) return
    const generation = state.generation
    const revision = ++scheduleRevision
    void refreshHistory()
    const local = path => state.session.remote ? null : jsonRequest(path).catch(() => null)
    try {
        const [patrolData, pluginData, pendingData, scheduleData, skillData] = await Promise.all([
            local('/api/patrol'),
            local('/api/plugins'),
            jsonRequest('/api/actions/pending').catch(() => null),
            local('/api/schedules'),
            local('/api/skills'),
        ])
        if (generation !== state.generation) return
        if (Array.isArray(patrolData?.events)) {
            patrolEvents = patrolData.events
            renderPatrol()
        }
        if (Array.isArray(pluginData?.plugins)) {
            pluginRecords = pluginData.plugins
            renderPlugins()
        }
        if (Array.isArray(pendingData?.pending)) {
            pendingActions = pendingData.pending
            renderPendingActions()
        }
        if (revision === scheduleRevision) acceptSchedules(scheduleData)
        if (location.hash === '#tasks') openTasks()
        if (Array.isArray(skillData?.skills)) {
            skillRecords = skillData.skills
            renderSkills()
        }
        closeEventStream()
        if (typeof EventSource === 'function') {
            const stream = eventSource = new EventSource('/api/events')
            stream.addEventListener('account-changed', () => {
                if (stream === eventSource && generation === state.generation && !state.signingOut) switchAccount()
            })
            stream.addEventListener('chat-history', event => {
                if (stream !== eventSource || generation !== state.generation || !getSessionStamp()) return
                try {
                    if (JSON.parse(event.data)?.sessionStamp === getSessionStamp()) void refreshHistory()
                } catch { /* Ignore malformed notifications. */ }
            })
            if (state.session.philipsDirect) stream.addEventListener('water_changed', () => {
                if (stream === eventSource && generation === state.generation) void loadWater()
            })
            deviceView?.attachDeviceEvents(stream, {
                current: () => stream === eventSource && generation === state.generation && !state.signingOut,
                stamp: state.session.sessionStamp, read: () => state.snapshot,
                render: renderDeviceSnapshot, reset: resetDeviceView, verify: verifySession,
                reload: expected => {
                    if (state.refreshing) missedDeviceEvent = expected || {}
                    else void loadDevices()
                },
            })
            const handleAlertEvent = (event, showToast) => {
                try {
                    const record = JSON.parse(event.data)
                    patrolEvents = [record, ...patrolEvents.filter((item) => item.id !== record.id)].slice(0, 30)
                    renderPatrol()
                    if (showToast) showReminderToast(record.title, record.summary)
                } catch {
                    // Ignore malformed SSE payload
                }
            }
            eventSource.addEventListener('pending_action', async (event) => {
                try {
                    const record = JSON.parse(event.data)
                    if (record?.status === 'pending') {
                        showReminderToast('有待确认的设备操作', record.summary)
                    }
                } catch {
                    // Ignore malformed SSE payload
                }
                await refreshPendingActions()
            })
            if (state.session.remote) {
                if (!deviceView) eventSource.addEventListener('error', verifySession)
                return
            }
            stream.addEventListener('model-changed', event => {
                if (stream !== eventSource || generation !== state.generation || !getSessionStamp()) return
                try {
                    const update = JSON.parse(event.data)
                    if (update?.sessionStamp === getSessionStamp() && state.modelPicker?.sync(update)) renderModelChange()
                } catch { /* Reconcile on the next session refresh. */ }
            })
            if (tplinkCamera.activity) {
                stream.addEventListener('child_activity', event => {
                    if (stream !== eventSource || generation !== state.generation) return
                    try { tplinkCamera.activity.accept(JSON.parse(event.data)) } catch {}
                })
                stream.addEventListener('ready', () => {
                    if (stream === eventSource && generation === state.generation) void tplinkCamera.activity.refresh()
                })
            }
            eventSource.addEventListener('patrol', (event) => handleAlertEvent(event, false))
            eventSource.addEventListener('reminder', (event) => handleAlertEvent(event, true))
            stream.addEventListener('task_changed', event => {
                if (stream !== eventSource || generation !== state.generation) return
                try {
                    const change = JSON.parse(event.data)
                    if (change.sessionStamp === getSessionStamp()) void refreshSchedules(change.resultId)
                } catch { /* Reconcile on the next session refresh. */ }
            })
            stream.addEventListener('transfer_changed', event => {
                if (stream !== eventSource || generation !== state.generation || document.hidden || transferPanel.hidden) return
                try {
                    if (JSON.parse(event.data)?.sessionStamp === transferStamp()) void transfers?.load()
                } catch { /* Fall back to the periodic refresh. */ }
            })
            stream.addEventListener('schedule_updated', () => void refreshSchedules())
            stream.addEventListener('ready', () => { if (stream === eventSource) void refreshSchedules() })
            eventSource.addEventListener('plugins', async () => {
                if (state.session?.authenticated) void capabilities?.load()
                const latest = await jsonRequest('/api/plugins').catch(() => null)
                if (Array.isArray(latest?.plugins)) {
                    pluginRecords = latest.plugins
                    renderPlugins()
                }
            })
        }
    } catch {
        // Resident panels are non-blocking
    }
}

async function sendMessage(transcript) {
    const dictated = typeof transcript === 'string'
    const message = (dictated ? transcript : messageInput.value).trim()
    if (!message || sendButton.disabled || callDialog.open) return
    voice.stop()
    picker?.stop()
    if (!dictated) {
        messageInput.value = ''
        enableSpeech()
    }
    const generation = state.generation
    if (state.sending) {
        const extra = appendMessage('user', `（插话）${message}`)
        sendingQuestions.push(extra)
        try {
            await jsonRequest('/api/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message, mode: 'steer', sessionStamp: state.session?.sessionStamp }),
            })
        } catch (error) {
            if (generation !== state.generation) return
            if (error.status === 401) return clearConnection('登录状态已变化，请重新连接。')
            sendingQuestions = sendingQuestions.filter(item => item !== extra)
            showNotice(agentNotice, error.message)
        }
        return
    }
    const thinking = thinkingMode.checked
    stopSpeech()
    const revision = playbackRevision
    const speak = autoSpeak.checked && !autoSpeak.disabled
    state.sending = true
    if (historyLoading) {
        historyRevision++
        historyLoading = false
        historyRequested = true
    }
    sendingQuestions = [appendMessage('user', message)]
    const pending = appendMessage('assistant', thinking ? '正在思考…' : '正在查询…')
    let reasoning
    renderSession()
    try {
        const reply = await requestChat(message, thinking, speak, (text) => {
            if (generation !== state.generation) return
            updateThread(() => {
                reasoning ??= showReasoning(pending)
                if (!reasoning.text.length) pending.querySelector('.chat-answer').textContent = '等待回答…'
                reasoning.text.appendData(text)
            })
        })
        if (generation !== state.generation) return
        if (typeof reply?.answer !== 'string' || !reply.answer.trim()) throw new Error('家庭管家没有返回可展示的回答。')
        if (speak && revision === playbackRevision && autoSpeak.checked && !voice.busy && reply.speechId) {
            void speech.speak(reply.speechId)
        }
        if (reply.historyChanged || !thread.contains(pending) ||
            (reply.turnIds && reply.turnIds.length !== sendingQuestions.length + 1)) {
            await refreshHistory({ reset: true, reply })
            return
        }
        if (reply.turnIds?.length) {
            sendingQuestions.forEach((item, i) => { item.dataset.turnId = reply.turnIds[i] })
            if (sendingQuestions.length > 1) thread.append(pending)
            pending.dataset.turnId = reply.turnIds.at(-1)
        }
        updateThread(() => {
            if (reasoning) reasoning.summary.textContent = '思考过程'
            completeMessage(pending, reply)
        })
        if (!state.session.remote && Array.isArray(reply.tools) && reply.tools.includes('propose_plugin')) {
            const latest = await jsonRequest('/api/plugins').catch(() => null)
            if (Array.isArray(latest?.plugins)) {
                pluginRecords = latest.plugins
                renderPlugins()
            }
        }
        if (!state.session.remote && Array.isArray(reply.tools) && reply.tools.some((t) => ['create_schedule', 'update_schedule', 'delete_schedule'].includes(t))) {
            await refreshSchedules()
        }
        if (Array.isArray(reply.tools) && reply.tools.some((t) => ['control_home_device', 'run_home_scene_or_script', 'set_home_target_humidity', 'set_water_dispenser_preset'].includes(t))) {
            await refreshPendingActions()
            refreshAfterControl()
        }
    } catch (error) {
        if (generation !== state.generation) return
        if (error.status === 401) {
            clearConnection('授权已失效，请重新连接。')
            return
        }
        updateThread(() => {
            if (reasoning) reasoning.summary.textContent = '思考过程（未完成）'
            pending.classList.replace('assistant', 'error')
            completeMessage(pending, { answer: error.message })
        })
    } finally {
        if (generation === state.generation) {
            state.sending = false
            sendingQuestions = []
            renderSession()
            if (historyRequested) void refreshHistory()
            if (!memoryPanel.hidden) void memoryCenter?.load()
        }
    }
}

function switchAccount() {
    // Drop all in-flight UI state before loading data under the new cookie.
    clearConnection('', false)
    byId('dashboard').hidden = true
    accountEvents?.postMessage('check')
    location.reload()
}

// A different tab can replace the shared login cookie while this page is still open.
async function verifySession() {
    const stamp = pendingStamp || state.session?.sessionStamp
    if (!stamp || state.signingOut) return
    // Simultaneous focus, stream and cross-tab notifications share one check.
    if (state.sessionCheck?.stamp === stamp) return state.sessionCheck.result
    const check = { stamp, request: jsonRequest('/api/session') }
    state.sessionCheck = check
    try {
        check.result = applySessionCheck(check)
        return await check.result
    } finally {
        if (state.sessionCheck === check) state.sessionCheck = null
    }
}

async function applySessionCheck({ stamp, request }) {
    const previous = state.session?.persona
    const activity = state.session?.childActivity
    const modelRevision = state.modelPicker?.revision
    try {
        const current = await request
        if (state.signingOut || stamp !== (pendingStamp || state.session?.sessionStamp)) return
        if (pendingStamp) {
            if (stamp !== current?.sessionStamp) switchAccount()
            return
        }
        if (stamp === current?.sessionStamp) {
            if (state.session.transfers !== current.transfers) {
                state.session.transfers = current.transfers
                transfers?.reset()
                void showTransfers()
            }
            if (state.session.lanStatus && !current.lanStatus) {
                deviceGeneration++
                const snapshot = state.snapshot
                if (snapshot) renderDeviceSnapshot({ ...snapshot, devices: snapshot.devices.filter(device => !device.lanStatus) })
            }
            state.session.lanStatus = current.lanStatus
            state.session.trusted = current.trusted
            state.session.trustedComputerUntil = current.trustedComputerUntil
            state.session.trustedComputerId = current.trustedComputerId
            state.phone?.sync(current)
            state.session.tplinkPtz = current.tplinkPtz
            state.session.tplinkAutoplay = current.tplinkAutoplay
            state.session.kudoudingCamera = current.kudoudingCamera
            state.session.kudoudingPtz = current.kudoudingPtz
            state.session.kudoudingVision = current.kudoudingVision
            state.session.kudoudingCameraName = current.kudoudingCamera ? current.kudoudingCameraName : undefined
            state.session.haimababiCamera = current.haimababiCamera
            state.session.haimababiVision = current.haimababiVision
            state.session.haimababiCameraName = current.haimababiCamera ? current.haimababiCameraName : undefined
            state.session.cameraLayout = current.cameraLayout
            state.session.agentCamera = current.agentCamera
            if (state.modelPicker) {
                if (state.modelPicker.sync(current, modelRevision)) void loadOmni()
            } else {
                state.session.agentConfigured = current.agentConfigured
                state.session.agentModel = current.agentModel
            }
            state.session.visionConfigured = current.visionConfigured
            state.session.visionMinutes = current.visionMinutes
            if (!current.tplinkCamera || !current.tplinkVision || state.session.childActivity === activity) {
                state.session.tplinkCamera = current.tplinkCamera
                state.session.tplinkVision = current.tplinkVision
                state.session.tplinkCameraName = current.tplinkCamera ? current.tplinkCameraName : undefined
                state.session.childActivity = current.tplinkVision ? current.childActivity : undefined
            }
            renderSession()
            if (previous === state.session.persona) {
                state.session.persona = current.persona
                persona.render(current.persona)
            }
            return true
        }
        if (current?.authenticated) return switchAccount()
        clearConnection('登录状态已变化，请重新连接。')
    } catch {
        // A temporary network error does not prove a login change.
    }
}

// The shell marker selects the presentation. The server independently
// verifies the LAN listener, the default delegation and the password.
function appLoginMode(session) {
    if (!androidShell || session.authenticated || session.remote || !session.appLogin) return
    return window.isSecureContext ? session.appLogin : 'https'
}

async function start() {
    // A browser approval has its own screen, even when this browser already
    // has a session. Never open the dashboard or switch its member here.
    if (location.hash.startsWith('#app-login=')) {
        const fragment = location.hash
        history.replaceState(null, '', location.pathname)
        byId('dashboard').hidden = true
        loadRemoteStyles()
        const { showBrowserApproval } = await import('./remote.js')
        showBrowserApproval({ byId, jsonRequest, fragment })
        return
    }
    const params = new URLSearchParams(location.search)
    if (params.get('auth') === 'failed') state.sessionError = '连接失败，请重试。'
    if (params.get('auth') === 'denied') state.sessionError = '未完成授权，可以重新连接。'
    if (params.has('auth')) history.replaceState(null, '', location.pathname + location.hash)
    try {
        let session = await jsonRequest('/api/session')
        if (!session) throw new Error('服务返回的连接状态无法识别。')
        if (androidShell && session.phoneLogin === true && !location.hash.startsWith('#pair=')) {
            try {
                const { createPhoneLogin } = await import('./phone.js')
                state.phone = createPhoneLogin({ byId, jsonRequest, getSessionStamp, signOut: disconnect })
                if (state.phone) session = await state.phone.resume(session)
            } catch { /* Older WebViews retain the normal login flow. */ }
        }
        if (session.remote && !session.authenticated && session.remoteResume === true && !androidShell &&
            !location.hash.startsWith('#pair=')) {
            await loadRemoteAccess()
            session = await remoteAccess.resume(session)
        }
        const appLogin = appLoginMode(session)
        if (appLogin) {
            const { createAccount } = await import('./account.js')
            account = createAccount({
                byId, jsonRequest, session, onSwitch: switchAccount, phone: state.phone,
                profile: { locked: true, available: true, secure: appLogin === 'ready', appLogin },
            })
            account.open()
            byId('dashboard').hidden = true
            return
        }
        if (session.authenticated && session.accounts) {
            // Do not expose an authenticated session to dashboard loaders
            // until the active assistant account has been verified.
            pendingStamp = session.sessionStamp
            const { createAccount } = await import('./account.js')
            const profile = await jsonRequest('/api/account', {
                cache: 'no-store', headers: { 'X-Dashboard-Session': pendingStamp }, signal: AbortSignal.timeout(15000),
            }).catch(() => null)
            const verified = profile && profile.sessionStamp === pendingStamp && typeof profile.locked === 'boolean'
            account = createAccount({
                byId, jsonRequest, session, onSwitch: switchAccount, phone: state.phone,
                profile: verified ? profile : { locked: true, available: false },
                onPreferenceError: message => showNotice(byId('account-preference-error'), message),
            })
            if (account.locked) {
                byId('dashboard').hidden = true
                account.open()
                accountEvents?.postMessage('check')
                return
            }
            pendingStamp = undefined
            if (profile.agentChoices) {
                session.agentChoices = profile.agentChoices
                session.agentDefault = profile.agentDefault
            }
            thinkingMode.checked = account.preferences.thinking === true
            autoSpeak.checked = account.preferences.autoSpeak === true
        }
        state.session = session
        if (!remoteAccess && (state.session.remote || state.session.remoteSetup)) await loadRemoteAccess()
        accountEvents?.postMessage('check')
    } catch (error) {
        pendingStamp = undefined
        account?.reset()
        account = undefined
        state.session = null
        state.sessionError = error.message
    }
    if (state.session?.authenticated && !state.session.remote && state.session.agentChoices?.length) {
        const session = state.session
        try {
            const { createModelPicker } = await import('./model-picker.js')
            if (session === state.session) state.modelPicker = createModelPicker({
                byId, element, jsonRequest, getSession: () => !state.signingOut && state.session,
                busy: () => state.sending || voice.busy || callDialog.open || omni?.active,
                onChange: renderModelChange, onExpired: switchAccount,
            })
        } catch {
            byId('model-picker').hidden = true
            byId('model-load-error').hidden = false
        }
    }
    if (state.session?.trusted && !state.session.remote) {
        try {
            const { createTrustedAccess } = await import('./trusted.js')
            trustedAccess = createTrustedAccess({ byId, jsonRequest, session: () => state.session })
            if (params.get('auth') === 'trusted') void trustedAccess.open()
            if (params.get('auth') === 'trusted-failed') void trustedAccess.open('绑定未完成，请核对两次授权使用同一 HA 账号。')
        } catch {
            showNotice(agentNotice, '可信设备入口暂不可用，可继续使用原登录。')
        }
    }
    if (state.session?.dashboardVersion === 3) {
        const modules = await Promise.allSettled([import('./device-view.js'), !state.session.remote && import('./system.js'),
            state.session.catalog && !state.session.remote && import('./catalog.js'),
            !state.session.remote && import('./child-activity.js')])
        deviceView = modules[0].value
        const createSystem = modules[1].value?.createSystem
        const createCatalog = modules[2].value?.createCatalog
        const createChildActivity = modules[3].value?.createChildActivity
        if (createChildActivity) tplinkCamera.activity = createChildActivity({
            byId, jsonRequest, session: () => !state.signingOut && state.session,
            busy: () => state.sending || voice.busy,
            ask(message) {
                location.hash = '#agent'
                void sendMessage(message)
            },
            manage() {
                location.hash = '#devices'
                window.requestAnimationFrame(() => {
                    if (tplinkCamera.section.hidden) {
                        cameraDeck.choice = 'tplink'
                        renderCameraDeck()
                    }
                    tplinkCamera.section.scrollIntoView({ block: 'start' })
                    tplinkCamera.toggle.focus({ preventScroll: true })
                })
            },
            onUnavailable: removeTplinkCamera,
            onVisionDenied: removeTplinkVision,
            onExpired: () => clearConnection('登录状态已变化，请重新连接。'),
        })
        if (createCatalog) catalog = createCatalog({ byId, jsonRequest, session: () => !state.signingOut && state.session })
        if (createSystem) systemPanel = createSystem({ byId, jsonRequest, session: () => state.session, catalog })
        if (!state.session.remote && window.isSecureContext && 'serviceWorker' in navigator) {
            void navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => {})
        }
    }
    if (state.session?.remote) markNavigation()
    renderSession()
    if (byId('dashboard').hidden) return
    if (location.hash === '#account') openAccount()
    state.phone?.offer(state.session, account?.name)
    if (params.get('auth') === 'remote') remoteAccess?.open()
    if (params.get('auth') === 'remote-failed') remoteAccess?.open('授权未完成，请使用当前家庭成员的账号重试。')
    autoplayDualCamera()
    if (homeCamera.direct) autoplayHomeCamera()
    renderDevices()
    persona.render(state.session?.persona)
    void showCapabilities()
    void showMemory()
    void showTransfers()
    void refreshProactive()
    if (!document.hidden) void catalog?.load()
    const loading = Promise.all([!workbench.hidden && loadDevices(), loadResidentState()])
    if (state.session?.authenticated && state.session.ttsConfigured && !speech) {
        const stamp = getSessionStamp()
        try {
            const [{ createChatSpeech }, { createOmniPicker }] = await Promise.all([
                import('./chat-speech.js'), import('./omni-picker.js'),
            ])
            if (stamp && stamp === getSessionStamp() && !speech) {
                speech = createChatSpeech({
                    getVoice: () => picker?.voice, getSessionStamp, onExpired: voiceExpired,
                    onError: voice.notice, onChange: playing => { stopSpeechButton.hidden = !playing },
                })
                picker = createOmniPicker({
                    byId, voices: state.session.omniVoices, defaultVoice: state.session.omniDefaultVoice,
                    beforePreview: stopSpeech, onChange: renderSession,
                    accountVoice: account?.preferences.voice,
                    onSelect: account ? voice => account?.save({ voice }) : undefined,
                })
                renderSession()
            }
        } catch {
            voice.notice('语音回复加载失败，仍可使用文字对话。')
        }
    }
    await loadOmni()
    await loading
}

function renderModelChange() {
    renderSession()
    if (!state.modelPicker?.saving) void loadOmni()
}

async function loadOmni() {
    if (state.session?.authenticated && state.session.omniConfigured && !omni) {
        const stamp = getSessionStamp()
        try {
            const { createOmni } = await import('./omni.js')
            if (stamp && stamp === getSessionStamp() && state.session.omniConfigured && !omni) {
                omni = createOmni({
                    byId, picker, jsonRequest, beforeStart: stopSpeech, onExpired: voiceExpired,
                    onChange: updateCall, onTranscript: showCallTranscript, onEnableMemory: setVoiceMemory,
                    onControlResult(event) {
                        showCallTranscript({ role: 'operation', text: event.message })
                        void refreshPendingActions()
                        refreshAfterControl()
                    },
                })
                renderSession()
            }
        } catch {
            voice.notice('实时通话加载失败，仍可使用文字对话。')
        }
    }
}

async function disconnect() {
    if (state.signingOut) return
    stopChatAudio()
    state.signingOut = true
    transfers?.reset()
    robotVideo.stop()
    stopAllCameras()
    renderSession()
    try {
        await jsonRequest('/api/logout', { method: 'POST' })
        await state.phone?.forget()
        clearConnection()
    } catch (error) {
        if (error.status === 401 || error.status === 502) await state.phone?.forget()
        if (error.status === 401) clearConnection()
        else if (error.status === 502) clearConnection('无法确认 Home Assistant 是否已撤销授权，请重新连接。')
        else {
            state.deviceError = error.message
            renderDevices()
        }
    } finally {
        state.signingOut = false
        if (state.session?.authenticated) void showTransfers()
        if (!state.session?.authenticated) accountEvents?.postMessage('check')
        renderSession()
    }
}

function markNavigation() {
    const tasks = location.hash === '#tasks' && !state.session?.remote
    const route = tasks ? 'agent' : location.hash.slice(1)
    if (tasks) openTasks()
    const routes = state.session?.remote ? ['agent'] : ['agent', 'capabilities', 'memory', 'transfers']
    const page = routes.includes(route) ? route : 'devices'
    const standalone = page !== 'devices' && page !== 'agent'
    const previous = workspace.dataset.page
    if (previous && previous !== page) pagePositions.set(previous, window.scrollY)
    const leavingStandalone = previous && previous !== 'devices' && previous !== 'agent'
    const singlePanel = singlePanelLayout.matches
    if (singlePanel && snapshotTime.parentElement !== byId('device-overview')) {
        byId('device-overview').prepend(snapshotTime)
    } else if (!singlePanel && snapshotTime.parentElement !== deviceTools) {
        roomFilters.before(snapshotTime)
    }
    workspace.dataset.page = page
    signIn.href = tasks ? '/auth/login?view=tasks' : route === 'account' ? '/auth/login?view=account' : standalone ? '/auth/login?view=' + page : '/auth/login'
    workbench.hidden = standalone
    capabilityPanel.hidden = page !== 'capabilities'
    memoryPanel.hidden = page !== 'memory'
    transferPanel.hidden = page !== 'transfers'
    if (standalone || (singlePanel && page !== 'agent')) {
        proactive?.close()
        stopChatAudio()
    } else if (previous !== page) {
        void refreshProactive()
    }
    byId('workspace-title').textContent = page === 'memory' ? '记忆中心' : page === 'capabilities' ? '管家能力'
        : page === 'transfers' ? '文件中转站'
        : singlePanel && page === 'agent' ? '管家对话' : '全屋设备'
    for (const link of document.querySelectorAll('.nav-link')) {
        if (link.getAttribute('href') === `#${page}`) link.setAttribute('aria-current', singlePanel || standalone ? 'page' : 'location')
        else link.removeAttribute('aria-current')
    }
    if (previous !== page) {
        chatSettings.close()
        if (singlePanel || standalone || leavingStandalone) window.scrollTo(0, pagePositions.get(page) || 0)
        if (previous === 'memory') memoryCenter?.reset()
        if (previous === 'transfers') transfers?.closeDialog()
        if (page === 'agent' && state.session?.authenticated) void refreshHistory()
        if (page === 'transfers' && (state.session || state.sessionError)) void showTransfers()
        if (page === 'memory' && (state.session || state.sessionError)) void showMemory()
        if (page === 'capabilities' && (state.session || state.sessionError)) void showCapabilities()
        if (leavingStandalone && !standalone) void loadDevices()
    }
    if (!deviceBoardVisible()) {
        stopDirectCameras()
        if (homeCamera.feed) {
            homeCameraAutoplay = true
            stopCamera(homeCamera)
        }
    } else {
        autoplayDualCamera()
        autoplayHomeCamera()
    }
}

function filterDevices() {
    renderDevices()
    if (!singlePanelLayout.matches) return
    // Bring the first match below the sticky filters, including when the keyboard is open.
    deviceBoard.scrollTop += deviceGroups.getBoundingClientRect().top -
        deviceBoard.getBoundingClientRect().top - deviceTools.offsetHeight
}

// Some mobile keyboards resize only the visual viewport. Leave pinch zoom alone.
function fitViewport() {
    const viewport = window.visualViewport
    const style = document.documentElement.style
    if (singlePanelLayout.matches && viewport?.scale === 1 && viewport.height < window.innerHeight) {
        style.setProperty('--viewport-height', `${viewport.height}px`)
    } else {
        style.removeProperty('--viewport-height')
    }
}

window.visualViewport?.addEventListener('resize', fitViewport)
fitViewport()
deviceSearch.addEventListener('input', filterDevices)
deviceSearch.addEventListener('keydown', (event) => {
    if (singlePanelLayout.matches && event.key === 'Enter' && !event.isComposing) deviceSearch.blur()
})
roomFilters.addEventListener('click', (event) => {
    const button = event.target.closest('.room-filter')
    if (!button) return
    if (button.dataset.media) deviceSearch.value = ''
    state.room = button.dataset.room
    state.media = button.dataset.media
    filterDevices()
    if (singlePanelLayout.matches) {
        roomFilters.scrollLeft = button.offsetLeft - (roomFilters.clientWidth - button.offsetWidth) / 2
    } else if (state.media && deviceGroups.getBoundingClientRect().bottom > window.innerHeight) {
        deviceGroups.scrollIntoView({ block: 'center' })
    }
})
refreshButton.addEventListener('click', () => {
    // Direct camera permissions can change without a new HA snapshot.
    void verifySession()
    void catalog?.load()
    void loadDevices(true)
})
detailRefresh.addEventListener('click', () => state.snapshot?.devices.some(d => d.id === state.detailId && d.philipsDirect)
    ? loadWater(true) : loadDevices(true))
signOut.addEventListener('click', disconnect)
detailDialog.addEventListener('close', () => {
    closeGameCenter()
    stopCamera(detailCamera)
    controlDrafts.clear()
    controlFeedback.clear()
    state.detailId = null
    autoplayDualCamera()
    autoplayHomeCamera()
})
for (const view of [homeCamera, detailCamera]) {
    view.profiles.addEventListener('change', () => {
        if (view.feed || view.section.dataset.state === 'error') void playCamera(view)
        else stopCamera(view)
    })
    view.toggle.addEventListener('click', () => {
        if (view === homeCamera) homeCameraAutoplay = false
        if (!view.feed) void playCamera(view)
        else if (view.feed.needsTap) startVideo(view.feed)
        else stopCamera(view)
    })
}
for (const [name, tab] of Object.entries(cameraDeck.choices)) {
    tab.addEventListener('click', () => selectCameraTab(name))
}
haimababiCamera.toggle.addEventListener('click', () => {
    if (haimababiCamera.feed) return stopCamera(haimababiCamera)
    if (!haimababiCamera.section.hidden && cameraDeck.tabs.hidden && state.session?.cameraLayout !== 'all') {
        // Keep a manual selection if the HA inventory arrives during playback.
        cameraDeck.choice = 'haimababi'
    }
    void playCamera(haimababiCamera)
})
tplinkCamera.toggle.addEventListener('click', () => {
    if (!directAvailable('tplink')) return
    if (tplinkCamera.lenses.some(lens => lens.feed)) {
        tplinkCamera.manuallyStopped = true
        return stopDualCamera()
    }
    playDualCamera()
})
for (const lens of tplinkCamera.lenses) {
    lens.toggle.addEventListener('click', () => { if (!lens.feed) void playCamera(lens) })
}
document.addEventListener('visibilitychange', () => {
    if (document.hidden && androidShell) {
        stopChatAudio()
        if (homeCamera.feed) homeCameraAutoplay = true
        stopAllCameras()
        return
    }
    if (document.hidden) stopChatAudio()
    if (document.hidden) stopDirectCameras()
    if (document.hidden && singlePanelLayout.matches && homeCamera.feed) {
        homeCameraAutoplay = true
        stopCamera(homeCamera)
    }
})
window.addEventListener('pagehide', () => {
    stopChatAudio()
    if (homeCamera.feed) homeCameraAutoplay = true
    stopAllCameras()
})
window.addEventListener('pageshow', event => { if (event.persisted) void resumePage() })
function coverPage() {
    catalog?.clear()
    if (!state.session?.authenticated || resumeCheck.open) return
    byId('resume-status').textContent = '正在核对登录…'
    byId('resume-retry').hidden = true
    resumeCheck.showModal()
}
resumeCheck.addEventListener('cancel', event => event.preventDefault())
byId('resume-retry').addEventListener('click', () => void resumePage())
window.addEventListener('pagehide', coverPage)
window.addEventListener('offline', () => {
    catalog?.clear()
    stopDirectCameras()
    if (state.snapshot) resetDeviceView('网络已断开，连接恢复后将重新同步。')
})
async function resumePage() {
    if (document.hidden || resuming) return
    // A locked profile has a device session but no private dashboard yet.
    // Recheck its cookie after backgrounding without starting any data loaders.
    if (pendingStamp && account?.locked) return verifySession()
    if (!state.session?.authenticated) return
    resuming = true
    try {
        if (!await verifySession()) {
            if (state.session?.authenticated) {
                coverPage()
                byId('resume-status').textContent = '暂时无法核对登录。请检查网络后重试。'
                byId('resume-retry').hidden = false
            }
            return
        }
        if (document.hidden) return
        resumeCheck.close()
        if (!transferPanel.hidden) void transfers?.load()
        autoplayDualCamera()
        if (homeCamera.direct) autoplayHomeCamera(true)
        void refreshHistory()
        void catalog?.load()
        if (!workbench.hidden) await loadDevices()
        if (!document.hidden && state.session?.authenticated) {
            resuming = false
            autoplayHomeCamera()
            void refreshProactive()
            void refreshPendingActions()
        }
    } finally { resuming = false }
}
accountEvents?.addEventListener('message', verifySession)
window.addEventListener('online', () => {
    if (state.phone?.retryOnConnect() && !state.session?.authenticated && !pendingStamp &&
        !byId('account-name').value && !byId('account-password').value) return location.reload()
    void resumePage()
})
document.addEventListener('visibilitychange', () => {
    if (document.hidden) coverPage()
    else void resumePage()
})
// Camera shortcuts prepare an editable question. No camera access occurs until Send.
for (const id of ['home', 'tplink', 'haimababi']) {
    const button = byId(id + '-camera-ask')
    button.addEventListener('click', () => {
        if (button.hidden || button.disabled || messageInput.disabled) return
        const source = JSON.stringify(cameraName(id))
        if (!messageInput.value.trim()) messageInput.value = `请看看${source}现在的画面。`
        location.hash = '#agent'
        requestAnimationFrame(() => messageInput.focus())
    })
}
for (const prompt of prompts) {
    prompt.addEventListener('click', () => {
        messageInput.value = prompt.textContent
        messageInput.focus()
    })
}
autoSpeak.addEventListener('change', () => {
    if (autoSpeak.checked) enableSpeech()
    else stopSpeech()
    account?.save({ autoSpeak: autoSpeak.checked })
})
stopSpeechButton.addEventListener('click', stopSpeech)
byId('chat-settings-open').addEventListener('click', () => {
    state.modelPicker?.render()
    chatSettings.showModal()
})
byId('chat-settings-close').addEventListener('click', () => chatSettings.close())
byId('chat-sign-out').addEventListener('click', () => {
    chatSettings.close()
    void disconnect()
})
thinkingMode.addEventListener('change', () => {
    renderSession()
    account?.save({ thinking: thinkingMode.checked })
})
toolsToggle.addEventListener('click', () => {
    const tools = byId('agent-tools')
    tools.hidden = !tools.hidden
    if (!tools.hidden) void refreshSchedules()
    else if (location.hash === '#tasks') history.replaceState(null, '', '#agent')
    toolsToggle.setAttribute('aria-expanded', String(!tools.hidden))
})
reminderToastClose.addEventListener('click', () => {
    reminderToast.hidden = true
    if (toastTimer) {
        clearTimeout(toastTimer)
        toastTimer = null
    }
})
byId('composer').addEventListener('submit', (event) => {
    event.preventDefault()
    void sendMessage()
})
messageInput.addEventListener('keydown', (event) => {
    if (event.isComposing || event.key !== 'Enter' || (!event.metaKey && !event.ctrlKey)) return
    event.preventDefault()
    void sendMessage()
})
function openAccount() {
    if (!account) return markNavigation()
    if (account.locked) return
    history.replaceState(null, '', '#agent')
    markNavigation()
    account.open()
}
window.addEventListener('hashchange', () => {
    if (location.hash.startsWith('#pair=') || location.hash.startsWith('#app-login=')) location.reload()
    else if (location.hash === '#account') openAccount()
    else markNavigation()
})
singlePanelLayout.addEventListener('change', markNavigation)
window.setInterval(refreshProactive, 60_000)
window.setInterval(() => {
    if (pendingActions.some((item) => Date.parse(item.expiresAt) <= Date.now())) renderPendingActions()
    if (document.hidden) return
    // Recover missed private reminders if EventSource is unavailable. This
    // only reads the latest status. It never starts a new camera inspection.
    if (eventSource?.readyState !== 1) void tplinkCamera.activity?.refresh()
    if (!capabilityPanel.hidden) {
        if (state.session?.authenticated && !state.signingOut) void capabilities?.load()
    } else if (!memoryPanel.hidden) {
        if (state.session?.authenticated && !state.signingOut && !memoryPanel.contains(document.activeElement)) void memoryCenter?.load()
    } else if (state.session?.transfers && !transferPanel.hidden) {
        void transfers?.load()
    } else if (!liveDevices() || state.session?.lanStatus || state.snapshot.devices.some(device => device.lanStatus)) {
        // The HA event stream does not carry the local network measurements.
        void loadDevices()
    }
}, 30_000)
markNavigation()
void start()
