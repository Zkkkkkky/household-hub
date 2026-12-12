const byId = (id) => document.getElementById(id)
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
const homeCamera = cameraControls('home-camera')
const detailCamera = cameraControls('camera')
const thread = byId('thread')
const agentWelcome = byId('agent-welcome')
const agentNotice = byId('agent-notice')
const thinkingMode = byId('thinking-mode')
const messageInput = byId('message')
const sendButton = byId('send-message')
const samplePrompt = byId('sample-prompt')
const patrolBox = byId('patrol-box')
const patrolSummary = byId('patrol-summary')
const patrolList = byId('patrol-list')
const pluginBox = byId('plugin-box')
const pluginSummary = byId('plugin-summary')
const pluginList = byId('plugin-list')
const workspace = document.querySelector('.workspace')
const singlePanelLayout = window.matchMedia('(max-width: 900px)')

const state = {
    session: null,
    sessionError: '',
    snapshot: null,
    deviceError: '',
    refreshing: false,
    sending: false,
    signingOut: false,
    detailId: null,
    room: '',
    generation: 0,
}
let cameraFeed = null
let homeCameraAutoplay = true
let eventSource = null
let patrolEvents = []
let pluginRecords = []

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
])
const deviceTypes = new Map([
    ['humidifier', { label: '湿', priority: 1 }], ['climate', { label: '温', priority: 2 }],
    ['media_player', { label: '屏', priority: 3 }], ['light', { label: '灯', priority: 4 }],
    ['fan', { label: '风', priority: 5 }], ['cover', { label: '帘', priority: 6 }],
    ['camera', { label: '视', priority: 7 }], ['vacuum', { label: '洁', priority: 8 }],
    ['switch', { label: '开', priority: 9 }], ['sensor', { label: '测', priority: 10 }],
    ['binary_sensor', { label: '测', priority: 11 }], ['device_tracker', { label: '网', priority: 12 }],
])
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

function showNotice(node, message) {
    node.hidden = !message
    node.textContent = message || ''
}

async function request(path, options) {
    try {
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

async function requestChat(message, thinking, onReasoning) {
    const response = await request('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: thinking ? 'application/x-ndjson' : 'application/json' },
        body: JSON.stringify({ message, thinking }),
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

function renderSession() {
    const authenticated = Boolean(state.session?.authenticated)
    connectionLabel.classList.toggle('connected', authenticated)
    if (authenticated) {
        connectionLabel.textContent = 'Home Assistant 已连接'
    } else if (state.sessionError) {
        connectionLabel.textContent = state.sessionError
    } else {
        connectionLabel.textContent = state.session ? 'Home Assistant 未连接' : '正在检查连接'
    }
    signIn.hidden = authenticated || !state.session
    signOut.hidden = !authenticated
    signOut.disabled = state.signingOut
    byId('device-toolbar').hidden = !authenticated
    refreshButton.disabled = !authenticated || state.refreshing
    refreshButton.textContent = state.refreshing ? '刷新中…' : '刷新设备'
    deviceSearch.disabled = !authenticated || !state.snapshot

    const configured = state.session?.agentConfigured
    let agentStatus = '正在连接管家'
    let notice = ''
    if (state.session) {
        if (!authenticated) {
            agentStatus = '等待设备授权'
            notice = '连接 Home Assistant 后可查询家里的设备。'
        } else if (!configured) {
            agentStatus = '模型未配置'
            notice = '在本机服务配置 Agent 模型后即可对话。配置方法见项目 README。'
        } else {
            agentStatus = state.session.agentModel || 'Agent 已就绪'
            notice = '排障时，设备状态、相关日志摘要和厂商错误码会发送给已配置的模型。'
        }
    } else if (state.sessionError) {
        agentStatus = '服务不可用'
    }
    byId('agent-status').textContent = agentStatus
    showNotice(agentNotice, notice)

    const canChooseMode = authenticated && configured && !state.signingOut
    thinkingMode.disabled = !canChooseMode
    const canChat = canChooseMode
    samplePrompt.disabled = !canChat || state.sending
    messageInput.disabled = !canChat
    sendButton.disabled = !canChat
    sendButton.textContent = state.sending ? '插话' : '发送'
    messageInput.placeholder = state.sending ? '管家正在处理，可直接输入插话纠偏…' : '问问家里的设备状态…'
}

function emptyDevices(title, message) {
    const empty = element('div', 'empty-state')
    const icon = element('span', 'empty-icon')
    icon.setAttribute('aria-hidden', 'true')
    icon.append(element('span', 'icon-grid'))
    empty.append(icon, element('h2', null, title))
    if (message) empty.append(element('p', null, message))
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

function quickReadings(device, primary) {
    if (!primary) return [['实体状态', '暂无状态']]
    const readings = []
    if (primary.domain !== 'sensor' && primary.domain !== 'binary_sensor') {
        readings.push(['状态', formattedValue(primary.state, primary.unit)])
    }
    if (isAvailable(primary) && primary.attributes?.current_humidity != null) {
        readings.push(['当前湿度', formattedValue(primary.attributes.current_humidity, '%')])
    }
    const seen = new Set([primary.id])
    const temperature = device.entities.find((entity) => /^(°C|°F|℃|℉)$/.test(entity.unit))
    if (temperature && temperature !== primary) {
        readings.push(['温度', formattedValue(temperature.state, temperature.unit)])
        seen.add(temperature.id)
    }
    const availableSensors = device.entities.filter((entity) => entity.domain === 'sensor' && isAvailable(entity))
    for (const sensor of availableSensors) {
        if (readings.length >= 3) break
        if (sensor !== primary && seen.has(sensor.id)) continue
        readings.push([labelOf(sensor), formattedValue(sensor.state, sensor.unit)])
    }
    if (!readings.length) readings.push([labelOf(primary), formattedValue(primary.state, primary.unit)])
    return readings
}

function createCard(device) {
    const primary = primaryEntity(device)
    const button = element('button', 'device-card')
    const hasLiveView = homeCamera.deviceId === device.id
    button.type = 'button'
    if (hasLiveView) {
        button.addEventListener('click', () => homeCamera.title.focus())
    } else {
        button.setAttribute('aria-haspopup', 'dialog')
        button.addEventListener('click', () => openDetails(device))
    }
    const name = element('span', 'card-name', device.name)
    name.id = `card-name-${device.id}`
    const label = element('span')
    label.append(name)
    const metadata = deviceMetadata(device)
    if (metadata) label.append(element('span', 'card-subtitle', metadata))
    const glyph = element('span', 'device-glyph', device.philipsWater ? '水' : deviceTypes.get(primary?.domain)?.label || '家')
    glyph.setAttribute('aria-hidden', 'true')
    glyph.dataset.kind = device.philipsWater ? 'water' : primary?.domain ?? ''
    const header = element('span', 'card-header')
    const arrow = element('span', 'card-arrow')
    arrow.setAttribute('aria-hidden', 'true')
    header.append(glyph, label, arrow)
    const waterSensors = device.philipsWater ? device.entities.filter((entity) => entity.domain === 'sensor') : []
    const hasDeviceMeasurements = waterSensors.some((entity) => entity.deviceMeasurement)
    const readings = waterSensors.length ? waterSensors.map((entity) => [
        labelOf(entity), formattedValue(entity.state, entity.unit),
        entity.deviceMeasurement ? formatTime(entity.reportedAt, reportCalendar) || '上报时间未知' : null,
    ]) : quickReadings(device, primary).slice(0, 3)
    const metrics = element('span', waterSensors.length ? 'card-readings water-readings' : 'card-readings')
    for (const [name, value, reported] of readings) {
        const reading = element('span', 'card-reading')
        reading.append(element('span', 'reading-label', name), element('span', null, value))
        if (reported) reading.append(element('span', 'reading-time', reported))
        metrics.append(reading)
    }
    const detail = hasLiveView ? '查看实时画面' : hasDeviceMeasurements
        ? '时间为设备最后上报' : `${device.entities.length} 个实体`
    const footer = element('span', 'device-detail-meta', detail)
    footer.id = `card-detail-${device.id}`
    metrics.id = `card-readings-${device.id}`
    button.setAttribute('aria-labelledby', name.id)
    button.setAttribute('aria-describedby', `${metrics.id} ${footer.id}`)
    button.append(header, metrics, footer)
    return button
}

function isMatch(device, query) {
    if (!query) return true
    const searchValues = [device.name, device.room, device.manufacturer, device.model,
        ...device.entities.flatMap((entity) => [entity.name, entity.id])]
    return searchValues.some((value) => typeof value === 'string' && value.toLocaleLowerCase().includes(query))
}

function renderRoomFilters(devices) {
    const rooms = [...new Set(devices.map(roomOf))]
    roomFilters.hidden = rooms.length < 2
    if (roomFilters.hidden || !rooms.includes(state.room)) state.room = ''
    const choices = ['', ...rooms]
    const buttons = [...roomFilters.children]
    if (buttons.length !== choices.length || buttons.some((button, index) => button.dataset.room !== choices[index])) {
        roomFilters.replaceChildren(...choices.map((room) => {
            const button = element('button', 'room-filter', room || '全部房间')
            button.type = 'button'
            button.dataset.room = room
            return button
        }))
    }
    for (const button of roomFilters.children) {
        button.setAttribute('aria-pressed', String(button.dataset.room === state.room))
    }
}

function renderDevices() {
    const all = state.snapshot?.devices ?? []
    const hasSnapshot = Boolean(state.snapshot)
    const rooms = new Set(all.map((device) => device.room?.trim()).filter(Boolean))
    byId('device-overview').hidden = !hasSnapshot
    byId('device-count').textContent = hasSnapshot ? all.length : '—'
    byId('room-count').textContent = hasSnapshot ? rooms.size : '—'
    byId('available-count').textContent = hasSnapshot ? all.filter((device) => device.entities.some(isAvailable)).length : '—'
    const updated = formatTime(state.snapshot?.updatedAt)
    showNotice(snapshotTime, updated ? `${state.deviceError ? '上次成功读取' : '最近读取'} ${updated}` : '')
    showNotice(deviceError, state.deviceError)
    renderRoomFilters(all)
    deviceGroups.setAttribute('aria-busy', String(state.refreshing && !hasSnapshot))

    if (!state.session) {
        return emptyDevices(state.sessionError ? '暂时无法读取设备' : '正在连接家庭设备', state.sessionError)
    }
    if (!state.session.authenticated) {
        return emptyDevices('还未连接设备', '连接 Home Assistant 后，即可查看各房间的设备和实时画面。')
    }
    if (!hasSnapshot) {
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
    view.live.hidden = status !== 'playing'
    view.toggle.textContent = button
    showNotice(view.status, message)
}

function stopCamera(view, message = '') {
    if (!view) return
    if (cameraFeed?.view === view) {
        const feed = cameraFeed
        cameraFeed = null
        window.clearTimeout(feed.timeout)
        feed.hls?.destroy()
        feed.video.pause()
        feed.video.removeAttribute('src')
        feed.video.load()
    }
    view.frame.replaceChildren()
    if (message) setCameraState(view, 'error', '重试', message)
    else if (view.toggle.disabled) setCameraState(view, 'unavailable', '播放', '摄像头当前不可用')
    else setCameraState(view, 'idle', '播放', '点击播放查看实时画面')
}

function startVideo(feed) {
    feed.video.play().catch((error) => {
        if (cameraFeed !== feed || error.name !== 'NotAllowedError') return
        window.clearTimeout(feed.timeout)
        feed.needsTap = true
        setCameraState(feed.view, 'paused', '播放', '点击播放开始观看')
    })
}

async function playCamera(view) {
    const entityId = view.profiles.value
    if (!entityId) return
    stopCamera(cameraFeed?.view)

    const video = element('video')
    video.controls = true
    video.playsInline = true
    video.autoplay = true
    video.defaultMuted = true
    video.muted = true
    video.setAttribute('aria-label', '摄像头实时画面')
    const feed = { view, video, hls: null, timeout: null, needsTap: false }
    function playbackFailed(message = '暂时无法播放，请重试。') {
        if (cameraFeed === feed) stopCamera(view, message)
    }
    video.addEventListener('canplay', () => {
        if (cameraFeed === feed && video.paused) startVideo(feed)
    }, { once: true })
    video.addEventListener('playing', () => {
        if (cameraFeed !== feed) return
        window.clearTimeout(feed.timeout)
        feed.needsTap = false
        setCameraState(view, 'playing', '停止')
    })
    video.addEventListener('pause', () => {
        if (cameraFeed !== feed || view.section.dataset.state !== 'playing') return
        feed.needsTap = true
        setCameraState(view, 'paused', '继续播放')
    })
    video.addEventListener('error', () => {
        if (!feed.hls) playbackFailed()
    })
    feed.timeout = window.setTimeout(() => {
        if (cameraFeed === feed) stopCamera(view, '连接摄像头超时')
    }, 25_000)
    cameraFeed = feed
    setCameraState(view, 'loading', '取消', '正在连接摄像头…')
    view.frame.replaceChildren(video)

    const source = `/api/cameras/${encodeURIComponent(entityId)}/stream/master_playlist.m3u8`
    if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = source
        return
    }
    try {
        const { default: Hls } = await import('/vendor/hls.js')
        if (cameraFeed !== feed) return
        if (Hls.isSupported()) {
            let recovered = false
            const hls = new Hls({ enableWorker: false, lowLatencyMode: false })
            feed.hls = hls
            hls.on(Hls.Events.ERROR, (_event, data) => {
                if (!data.fatal || cameraFeed !== feed) return
                if (data.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) {
                    recovered = true
                    hls.recoverMediaError()
                    return
                }
                playbackFailed(data.type === Hls.ErrorTypes.NETWORK_ERROR
                    ? '摄像头视频连接已中断，请重试。' : '暂时无法播放，请重试。')
            })
            hls.loadSource(source)
            hls.attachMedia(video)
            return
        }
    } catch {
        if (cameraFeed !== feed) return
        feed.hls?.destroy()
        feed.hls = null
    }
    playbackFailed('当前浏览器暂时无法播放实时画面。')
}

function cameraProfileLabel(camera) {
    const label = labelOf(camera)
    const profile = /^PROFILE_(\d+)$/i.exec(label)
    return profile ? `视频源 ${Number(profile[1]) + 1}` : label
}

function renderCameraView(view, device) {
    const cameras = device?.entities.filter((entity) => entity.domain === 'camera') ?? []
    const available = cameras.filter((camera) => camera.state !== 'off' && isAvailable(camera))
    const selected = view.profiles.value
    const wasAvailable = !view.toggle.disabled
    view.section.hidden = cameras.length === 0
    view.deviceId = device?.id ?? null

    const keepSelection = available.some((camera) => camera.id === selected)
    if (!keepSelection && cameraFeed?.view === view) stopCamera(view)
    if (view.profiles.options.length !== available.length || available.some((camera, index) => {
        const option = view.profiles.options[index]
        return option.value !== camera.id || option.textContent !== cameraProfileLabel(camera)
    })) {
        view.profiles.replaceChildren(...available.map((camera) => {
            const option = element('option', null, cameraProfileLabel(camera))
            option.value = camera.id
            return option
        }))
        if (keepSelection) view.profiles.value = selected
    }

    view.profile.hidden = available.length < 2
    view.toggle.disabled = available.length === 0
    if (view.toggle.disabled || !wasAvailable) {
        stopCamera(view)
    }
}

function autoplayHomeCamera() {
    if (!homeCameraAutoplay || document.hidden || state.signingOut || detailDialog.open || cameraFeed ||
        !homeCamera.profiles.value || workspace.dataset.page !== 'devices') return
    homeCameraAutoplay = false
    void playCamera(homeCamera)
}

function renderHomeCamera(devices) {
    const cameras = devices.filter((device) => device.entities.some((entity) => entity.domain === 'camera'))
    const device = cameras.length === 1 ? cameras[0] : null
    renderCameraView(homeCamera, device)
    if (device) homeCamera.title.textContent = device.name
    autoplayHomeCamera()
}

function renderDetails(device) {
    byId('detail-title').textContent = device.name
    byId('detail-room').textContent = roomOf(device)
    showNotice(byId('detail-model'), deviceMetadata(device))
    renderCameraView(detailCamera, device.id === homeCamera.deviceId ? null : device)
    const entityList = byId('detail-entities')
    if (!device.entities.length) {
        entityList.replaceChildren(element('p', null, 'Home Assistant 暂未返回这台设备的实体。'))
        return
    }
    const rows = device.entities.map((entity) => {
        const row = element('article', 'entity')
        const reading = formattedValue(entity.state, entity.unit)
        row.append(element('h3', null, labelOf(entity)), element('p', isAvailable(entity) ? 'entity-reading' : 'entity-reading unavailable', reading))
        const lastReported = formatTime(entity.reportedAt, calendar)
        if (entity.deviceMeasurement) {
            row.append(element('p', 'entity-time', lastReported ? `设备最后上报 ${lastReported}` : '设备最后上报时间未知'))
        } else if (lastReported) {
            row.append(element('p', 'entity-time', `Home Assistant 报告于 ${lastReported}`))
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
        return row
    })
    entityList.replaceChildren(...rows)
}

function openDetails(device) {
    stopCamera(detailCamera)
    state.detailId = device.id
    renderDetails(device)
    detailDialog.showModal()
}

function clearConnection(error = '') {
    state.generation += 1
    state.session = { authenticated: false, agentConfigured: state.session?.agentConfigured }
    state.sessionError = error
    state.snapshot = null
    state.deviceError = ''
    state.refreshing = false
    state.sending = false
    stopCamera(cameraFeed?.view)
    closeEventStream()
    patrolEvents = []
    pluginRecords = []
    renderPatrol()
    renderPlugins()
    renderHomeCamera([])
    if (detailDialog.open) detailDialog.close()
    if (agentWelcome) thread.replaceChildren(agentWelcome)
    thinkingMode.checked = false
    messageInput.value = ''
    deviceSearch.value = ''
    state.room = ''
    renderSession()
    renderDevices()
}

async function loadDevices() {
    if (!state.session?.authenticated || state.refreshing || state.signingOut) return
    const generation = state.generation
    state.refreshing = true
    state.deviceError = ''
    renderSession()
    if (!state.snapshot) renderDevices()
    try {
        const snapshot = await jsonRequest('/api/devices')
        if (generation !== state.generation) return
        if (!snapshot || !Array.isArray(snapshot.devices)) throw new Error('服务返回的设备数据无法识别。')
        state.snapshot = snapshot
        renderHomeCamera(snapshot.devices)
        if (detailDialog.open) {
            const device = state.snapshot.devices.find((item) => item.id === state.detailId)
            if (device) renderDetails(device)
            else detailDialog.close()
        }
    } catch (error) {
        if (generation !== state.generation) return
        if (error.status === 401) {
            clearConnection('授权已失效，请重新连接。')
            return
        }
        state.deviceError = error.message
    } finally {
        if (generation === state.generation) {
            state.refreshing = false
            renderSession()
            renderDevices()
        }
    }
}

function appendMessage(role, content) {
    agentWelcome.remove()
    const item = element('article', `chat-message ${role}`)
    const author = role === 'user' ? '你' : '家庭管家'
    item.append(element('p', 'chat-role', author))
    const bubble = element('div', 'chat-content')
    bubble.append(element('p', 'chat-answer', content))
    item.append(bubble)
    thread.append(item)
    thread.scrollTop = thread.scrollHeight
    return item
}

function updateThread(update) {
    const following = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 32
    update()
    if (following) thread.scrollTop = thread.scrollHeight
}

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

function completeMessage(item, { answer, tools, humidityReport }) {
    const bubble = item.querySelector('.chat-content')
    bubble.querySelector('.chat-answer').textContent = answer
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
    if (Array.isArray(tools) && tools.length) {
        const labels = tools.map((tool) => ({
            read_home_device: '设备状态',
            diagnose_home_device: '只读排障',
            set_home_target_humidity: '设置目标湿度',
            set_water_dispenser_preset: '设置饮水机预设',
            remember_household_fact: '记录家庭偏好',
            recall_household_memory: '读取家庭记忆',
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

function renderPatrol() {
    const active = patrolEvents.filter((item) => !item.acknowledged)
    patrolBox.hidden = active.length === 0
    if (patrolBox.hidden) return
    patrolSummary.textContent = `后台巡检提醒（${active.length} 条未读）`
    patrolList.replaceChildren(...active.map((item) => {
        const card = element('article', 'resident-item')
        const head = element('div', 'resident-item-head')
        head.append(
            element('p', 'resident-item-title', item.title),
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

async function loadResidentState() {
    if (!state.session?.authenticated) return
    const generation = state.generation
    try {
        const [historyData, patrolData, pluginData] = await Promise.all([
            jsonRequest('/api/chat/history').catch(() => null),
            jsonRequest('/api/patrol').catch(() => null),
            jsonRequest('/api/plugins').catch(() => null),
        ])
        if (generation !== state.generation) return
        if (Array.isArray(historyData?.turns) && historyData.turns.length && thread.contains(agentWelcome)) {
            for (const turn of historyData.turns) {
                const item = appendMessage(turn.role, turn.content)
                if (turn.role === 'assistant' && Array.isArray(turn.tools) && turn.tools.length) {
                    completeMessage(item, { answer: turn.content, tools: turn.tools })
                }
            }
        }
        if (Array.isArray(patrolData?.events)) {
            patrolEvents = patrolData.events
            renderPatrol()
        }
        if (Array.isArray(pluginData?.plugins)) {
            pluginRecords = pluginData.plugins
            renderPlugins()
        }
        closeEventStream()
        if (typeof EventSource === 'function') {
            eventSource = new EventSource('/api/events')
            eventSource.addEventListener('patrol', (event) => {
                try {
                    const record = JSON.parse(event.data)
                    patrolEvents = [record, ...patrolEvents.filter((item) => item.id !== record.id)].slice(0, 30)
                    renderPatrol()
                } catch {
                    // Ignore malformed SSE payload
                }
            })
            eventSource.addEventListener('plugins', async () => {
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

async function sendMessage() {
    const message = messageInput.value.trim()
    if (!message || sendButton.disabled) return
    const generation = state.generation
    if (state.sending) {
        messageInput.value = ''
        appendMessage('user', `（插话）${message}`)
        try {
            await jsonRequest('/api/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message, mode: 'steer' }),
            })
        } catch (error) {
            if (generation === state.generation) showNotice(agentNotice, error.message)
        }
        return
    }
    const thinking = thinkingMode.checked
    state.sending = true
    messageInput.value = ''
    appendMessage('user', message)
    const pending = appendMessage('assistant', thinking ? '正在思考…' : '正在查询…')
    let reasoning
    renderSession()
    try {
        const reply = await requestChat(message, thinking, (text) => {
            if (generation !== state.generation) return
            updateThread(() => {
                reasoning ??= showReasoning(pending)
                if (!reasoning.text.length) pending.querySelector('.chat-answer').textContent = '等待回答…'
                reasoning.text.appendData(text)
            })
        })
        if (generation !== state.generation) return
        if (typeof reply?.answer !== 'string' || !reply.answer.trim()) throw new Error('家庭管家没有返回可展示的回答。')
        updateThread(() => {
            if (reasoning) reasoning.summary.textContent = '思考过程'
            completeMessage(pending, reply)
        })
        if (Array.isArray(reply.tools) && reply.tools.includes('propose_plugin')) {
            const latest = await jsonRequest('/api/plugins').catch(() => null)
            if (Array.isArray(latest?.plugins)) {
                pluginRecords = latest.plugins
                renderPlugins()
            }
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
            renderSession()
        }
    }
}

async function start() {
    const params = new URLSearchParams(location.search)
    if (params.get('auth') === 'failed') state.sessionError = '连接失败，请重试。'
    if (params.get('auth') === 'denied') state.sessionError = '未完成授权，可以重新连接。'
    if (params.has('auth')) history.replaceState(null, '', location.pathname + location.hash)
    try {
        state.session = await jsonRequest('/api/session')
        if (!state.session) throw new Error('服务返回的连接状态无法识别。')
    } catch (error) {
        state.sessionError = error.message
    }
    renderSession()
    renderDevices()
    await Promise.all([loadDevices(), loadResidentState()])
}

async function disconnect() {
    if (state.signingOut) return
    state.signingOut = true
    stopCamera(cameraFeed?.view)
    renderSession()
    try {
        await jsonRequest('/api/logout', { method: 'POST' })
        clearConnection()
    } catch (error) {
        if (error.status === 401) clearConnection()
        else {
            state.deviceError = error.message
            renderDevices()
        }
    } finally {
        state.signingOut = false
        renderSession()
    }
}

function markNavigation() {
    const page = location.hash === '#agent' ? 'agent' : 'devices'
    const previous = workspace.dataset.page
    const singlePanel = singlePanelLayout.matches
    workspace.dataset.page = page
    byId('workspace-title').textContent = singlePanel && page === 'agent' ? '管家对话' : '全屋设备'
    for (const link of document.querySelectorAll('.nav-link')) {
        if (link.getAttribute('href') === `#${page}`) link.setAttribute('aria-current', singlePanel ? 'page' : 'location')
        else link.removeAttribute('aria-current')
    }
    if (singlePanel && previous !== page) {
        window.scrollTo(0, 0)
        if (page === 'devices') homeCameraAutoplay = true
    }
    if (singlePanel && page === 'agent' && cameraFeed?.view === homeCamera) stopCamera(homeCamera)
    autoplayHomeCamera()
}

deviceSearch.addEventListener('input', renderDevices)
roomFilters.addEventListener('click', (event) => {
    const button = event.target.closest('.room-filter')
    if (!button || state.room === button.dataset.room) return
    state.room = button.dataset.room
    renderDevices()
})
refreshButton.addEventListener('click', loadDevices)
signOut.addEventListener('click', disconnect)
detailDialog.addEventListener('close', () => {
    stopCamera(detailCamera)
    state.detailId = null
    autoplayHomeCamera()
})
for (const view of [homeCamera, detailCamera]) {
    view.profiles.addEventListener('change', () => {
        if (cameraFeed?.view === view) void playCamera(view)
        else stopCamera(view)
    })
    view.toggle.addEventListener('click', () => {
        if (view === homeCamera) homeCameraAutoplay = false
        if (cameraFeed?.view !== view) void playCamera(view)
        else if (cameraFeed.needsTap) startVideo(cameraFeed)
        else stopCamera(view)
    })
}
document.addEventListener('visibilitychange', () => {
    if (document.hidden && singlePanelLayout.matches && cameraFeed?.view === homeCamera) {
        homeCameraAutoplay = true
        stopCamera(homeCamera)
    } else if (!document.hidden) {
        autoplayHomeCamera()
    }
})
window.addEventListener('pagehide', () => {
    if (cameraFeed?.view === homeCamera) homeCameraAutoplay = true
    stopCamera(cameraFeed?.view)
})
window.addEventListener('pageshow', (event) => {
    if (event.persisted) autoplayHomeCamera()
})
samplePrompt.addEventListener('click', () => {
    messageInput.value = samplePrompt.textContent
    messageInput.focus()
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
window.addEventListener('hashchange', markNavigation)
singlePanelLayout.addEventListener('change', markNavigation)
window.setInterval(() => {
    if (!document.hidden) void loadDevices()
}, 30_000)
markNavigation()
void start()
