const byId = (id) => document.getElementById(id)
const deviceGroups = byId('device-groups')
const deviceError = byId('device-error')
const deviceSearch = byId('device-search')
const snapshotTime = byId('snapshot-time')
const refreshButton = byId('refresh')
const connectionLabel = byId('connection-label')
const signIn = byId('sign-in')
const signOut = byId('sign-out')
const detailDialog = byId('device-dialog')
const thread = byId('thread')
const agentWelcome = byId('agent-welcome')
const agentNotice = byId('agent-notice')
const messageInput = byId('message')
const sendButton = byId('send-message')
const samplePrompt = byId('sample-prompt')

const state = {
    session: null,
    sessionError: '',
    snapshot: null,
    deviceError: '',
    refreshing: false,
    sending: false,
    signingOut: false,
    detailId: null,
    generation: 0,
}

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const calendar = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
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

async function jsonRequest(path, options) {
    let response
    try {
        response = await fetch(path, { credentials: 'same-origin', ...options })
    } catch {
        throw new Error('无法连接家庭管家，请稍后重试。')
    }
    const data = await response.json().catch(() => null)
    if (response.ok) return data
    const error = new Error(data?.error || '请求未完成，请稍后重试。')
    error.status = response.status
    throw error
}

function renderSession() {
    const authenticated = Boolean(state.session?.authenticated)
    byId('rail-connection').classList.toggle('connected', authenticated)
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
    refreshButton.disabled = !authenticated || state.refreshing
    refreshButton.textContent = state.refreshing ? '刷新中…' : '刷新'
    deviceSearch.disabled = !authenticated || !state.snapshot

    const configured = state.session?.agentConfigured
    let agentStatus = '正在检查 Agent'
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
        }
    } else if (state.sessionError) {
        agentStatus = '服务不可用'
    }
    byId('agent-status').textContent = agentStatus
    showNotice(agentNotice, notice)

    const canChat = authenticated && configured && !state.signingOut && !state.sending
    samplePrompt.disabled = !canChat
    messageInput.disabled = !canChat
    sendButton.disabled = !canChat
    sendButton.textContent = state.sending ? '查询中…' : '发送'
}

function emptyDevices(title, message, allowConnect = false) {
    const empty = element('div', 'empty-state')
    const icon = element('span', 'empty-icon')
    icon.setAttribute('aria-hidden', 'true')
    icon.append(element('span', 'icon-grid'))
    empty.append(icon, element('h2', null, title))
    if (message) empty.append(element('p', null, message))
    if (allowConnect) {
        const link = element('a', 'button button-primary', '连接 Home Assistant')
        link.href = '/auth/login'
        empty.append(link)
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
    button.type = 'button'
    button.setAttribute('aria-label', `查看${device.name}的详情`)
    button.setAttribute('aria-haspopup', 'dialog')
    button.addEventListener('click', () => openDetails(device))
    const label = element('span')
    label.append(element('span', 'card-name', device.name))
    const metadata = deviceMetadata(device)
    if (metadata) label.append(element('span', 'card-subtitle', metadata))
    const glyph = element('span', 'device-glyph', deviceTypes.get(primary?.domain)?.label || '家')
    glyph.setAttribute('aria-hidden', 'true')
    const header = element('span', 'card-header')
    header.append(glyph, label)
    const metrics = element('span', 'card-readings')
    for (const [name, value] of quickReadings(device, primary).slice(0, 3)) {
        const reading = element('span', 'card-reading')
        reading.append(element('span', 'reading-label', name), element('span', null, value))
        metrics.append(reading)
    }
    button.append(header, metrics, element('span', 'device-detail-meta', `${device.entities.length} 个实体`))
    return button
}

function isMatch(device, query) {
    if (!query) return true
    const searchValues = [device.name, device.room, device.manufacturer, device.model,
        ...device.entities.flatMap((entity) => [entity.name, entity.id])]
    return searchValues.some((value) => typeof value === 'string' && value.toLocaleLowerCase().includes(query))
}

function renderDevices() {
    const all = state.snapshot?.devices ?? []
    const hasSnapshot = Boolean(state.snapshot)
    const rooms = new Set(all.map((device) => device.room?.trim()).filter(Boolean))
    byId('device-count').textContent = hasSnapshot ? all.length : '—'
    byId('room-count').textContent = hasSnapshot ? rooms.size : '—'
    byId('available-count').textContent = hasSnapshot ? all.filter((device) => device.entities.some(isAvailable)).length : '—'
    const updated = formatTime(state.snapshot?.updatedAt)
    showNotice(snapshotTime, updated ? `${state.deviceError ? '上次成功读取' : '最近读取'} ${updated}` : '')
    showNotice(deviceError, state.deviceError)
    deviceGroups.setAttribute('aria-busy', String(state.refreshing && !hasSnapshot))

    if (!state.session) {
        return emptyDevices(state.sessionError ? '暂时无法读取设备' : '正在连接家庭设备', state.sessionError)
    }
    if (!state.session.authenticated) {
        return emptyDevices('还未连接设备', '授权后可按房间查看在 Home Assistant 中接入的设备和状态。', true)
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
        if (!isMatch(device, query)) continue
        const room = roomOf(device)
        if (!groups.has(room)) groups.set(room, [])
        groups.get(room).push(device)
    }
    if (!groups.size) return emptyDevices('没有匹配的设备', '试试房间名称、设备名称或实体名称。')

    const fragment = document.createDocumentFragment()
    for (const [room, devices] of groups) {
        const section = element('section', 'room-group')
        const heading = element('header', 'room-header')
        heading.append(element('h2', null, room), element('span', null, `${devices.length} 台设备`))
        const grid = element('div', 'room-grid')
        grid.append(...devices.map(createCard))
        section.append(heading, grid)
        fragment.append(section)
    }
    deviceGroups.replaceChildren(fragment)
}

function renderDetails(device) {
    byId('detail-title').textContent = device.name
    byId('detail-room').textContent = roomOf(device)
    showNotice(byId('detail-model'), deviceMetadata(device))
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
        if (lastReported) row.append(element('p', 'entity-time', `Home Assistant 报告于 ${lastReported}`))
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
    if (detailDialog.open) detailDialog.close()
    if (agentWelcome) thread.replaceChildren(agentWelcome)
    messageInput.value = ''
    deviceSearch.value = ''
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

function appendMessage(role, content, tools = []) {
    agentWelcome.remove()
    const item = element('article', `chat-message ${role}`)
    const author = role === 'user' ? '你' : '家庭管家'
    item.append(element('p', 'chat-role', author))
    item.append(element('p', 'chat-content', content))
    if (Array.isArray(tools) && tools.length) item.append(element('p', 'chat-tools', `技能调用 · ${tools.join('、')}`))
    thread.append(item)
    thread.scrollTop = thread.scrollHeight
    return item
}

async function sendMessage() {
    const message = messageInput.value.trim()
    if (!message || state.sending || sendButton.disabled) return
    const generation = state.generation
    state.sending = true
    messageInput.value = ''
    appendMessage('user', message)
    const pending = appendMessage('assistant', '正在查询…')
    renderSession()
    try {
        const reply = await jsonRequest('/api/chat', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message }),
        })
        if (generation !== state.generation) return
        if (typeof reply?.answer !== 'string' || !reply.answer.trim()) throw new Error('家庭管家没有返回可展示的回答。')
        pending.remove()
        appendMessage('assistant', reply.answer, reply.tools)
    } catch (error) {
        if (generation !== state.generation) return
        pending.remove()
        if (error.status === 401) {
            clearConnection('授权已失效，请重新连接。')
            return
        }
        appendMessage('error', error.message)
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
    await loadDevices()
}

async function disconnect() {
    if (state.signingOut) return
    state.signingOut = true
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
    const target = location.hash === '#agent' ? '#agent' : '#devices'
    for (const link of document.querySelectorAll('.nav-link')) {
        if (link.getAttribute('href') === target) link.setAttribute('aria-current', 'location')
        else link.removeAttribute('aria-current')
    }
}

deviceSearch.addEventListener('input', renderDevices)
refreshButton.addEventListener('click', loadDevices)
signOut.addEventListener('click', disconnect)
detailDialog.addEventListener('close', () => { state.detailId = null })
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
window.setInterval(() => {
    if (!document.hidden) void loadDevices()
}, 30_000)
markNavigation()
void start()
