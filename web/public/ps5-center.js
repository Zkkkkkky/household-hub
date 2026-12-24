const statuses = {
    not_configured: '可在 Windows 游戏中心授权 PSN，查看账号游戏和奖杯。',
    disabled: 'PSN 查询已关闭。可在 Windows 游戏中心开启。',
    unavailable: '本次未能读取 PSN 信息。',
    ambiguous: '暂时无法确定账号当前的游戏。',
}
const states = { on: '开机', standby: '待机', unknown: '状态未知' }
const trophies = [['platinum', '白金'], ['gold', '金'], ['silver', '银'], ['bronze', '铜']]
const number = (value, unit = '') => Number.isFinite(value) && value >= 0 ? value + unit : '—'

function duration(value) {
    if (!Number.isFinite(value) || value < 0) return '—'
    const minutes = Math.floor(value)
    return minutes < 60 ? minutes + ' 分钟' : Math.floor(minutes / 60) + ' 小时' + (minutes % 60 ? ' ' + minutes % 60 + ' 分钟' : '')
}

// Samples use their actual timestamps. Missing samples leave gaps instead of
// implying that the console was online with zero latency.
function trend(history, end, element, formatTime) {
    const start = end - 3600_000
    const samples = history.filter(item => Date.parse(item.at) >= start && Date.parse(item.at) <= end)
    const measured = samples.filter(item => Number.isFinite(item.latencyMs) && item.latencyMs >= 0)
    if (!measured.length) return element('p', 'ps5-note', '近 60 分钟暂无有效延迟读数。')
    const peak = Math.max(...measured.map(item => item.latencyMs))
    const graph = element('figure', 'ps5-trend')
    const svg = (name) => graph.ownerDocument.createElementNS('http://www.w3.org/2000/svg', name)
    const plot = svg('svg')
    plot.setAttribute('viewBox', '0 0 300 54')
    plot.setAttribute('preserveAspectRatio', 'none')
    plot.setAttribute('aria-hidden', 'true')
    const paths = ['', '']
    for (const item of samples) {
        const x = 2 + (Date.parse(item.at) - start) / 3600_000 * 296
        if (Number.isFinite(item.latencyMs) && item.latencyMs >= 0) {
            paths[0] += 'M' + x + ' 45V' + (43 - 40 * item.latencyMs / Math.max(1, peak))
        }
        if (item.lossPct > 0) paths[1] += 'M' + x + ' 52v-2'
    }
    for (const d of paths) {
        const path = svg('path')
        path.setAttribute('d', d)
        plot.append(path)
    }
    const caption = element('figcaption')
    caption.append(element('span', null, '近 60 分钟'),
        element('span', null, '最高 ' + peak + ' ms'), element('span', null, formatTime(end)))
    graph.append(plot, caption)
    if (paths[1]) graph.append(element('p', 'ps5-note', '橙色标记表示该次采样有丢包。'))
    return graph
}

function monitorPanel(monitor, element, formatTime) {
    const panel = element('section', 'ps5-panel')
    panel.append(element('h3', null, '今日监测'))
    const note = text => element('p', 'ps5-note', text)
    if (!monitor || !monitor.enabled || monitor.paired === false) {
        panel.append(note(!monitor ? '暂时无法读取监测记录。' : !monitor.enabled ? '后台监测未开启。' :
            '请先在 Windows 游戏中心配对 PS5，再查看开机时长和网络记录。'))
        return panel
    }
    const history = (Array.isArray(monitor.history) ? monitor.history : [])
        .filter(item => Number.isFinite(Date.parse(item?.at))).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    const latest = history.at(-1)
    const end = Date.parse(monitor.checkedAt || latest?.at)
    const metrics = element('dl', 'ps5-metrics')
    for (const [label, value] of [
        ['开机估计', duration(monitor.uptimeMinutes)],
        ['最近延迟', number(latest?.latencyMs, ' ms')],
        ['最近丢包率', number(latest?.lossPct, '%')],
    ]) {
        const pair = element('div')
        pair.append(element('dt', null, label), element('dd', null, value))
        metrics.append(pair)
    }
    panel.append(metrics, note('今日已监测 ' + duration(monitor.coverageMinutes) + '。开机时长包括主机空闲时间。'))
    const heading = element('h4', null, '局域网延迟 · 管家电脑到 PS5')
    panel.append(heading, trend(history, end, element, formatTime))
    const hour = monitor.lastHour
    if (hour?.samples > 0) {
        const summary = [hour.samples + ' 次网络采样', '平均丢包 ' + number(hour.lossPct, '%')]
        if (hour.unknown > 0) summary.push('主机状态未知 ' + hour.unknown + ' 次')
        panel.append(note(summary.join(' · ')))
    }
    if (latest) {
        const list = element('details', 'ps5-history')
        list.append(element('summary', null, '最近采样记录'))
        const labels = element('div', 'ps5-note')
        for (const label of ['时间', '状态', '延迟', '丢包率']) labels.append(element('span', null, label))
        list.append(labels)
        for (const item of history.slice(-10).reverse()) {
            const row = element('div')
            for (const text of [formatTime(item.at), states[item.state] || states.unknown, number(item.latencyMs, ' ms'), number(item.lossPct, '%')]) {
                row.append(element('span', null, text))
            }
            list.append(row)
        }
        panel.append(list)
    }
    return panel
}

function networkPanel(network, element) {
    const panel = element('section', 'ps5-panel ps5-network')
    panel.append(element('h3', null, '家庭网络'))
    function row(name, status, value) {
        const line = element('div')
        line.append(element('span', null, name), element('span', null, [status, value].filter(Boolean).join(' · ') || '—'))
        panel.append(line)
    }
    const uu = network?.uu
    if (uu) row('网易 UU 加速盒', uu.status, Number.isFinite(uu.signalPct) ? '信号 ' + uu.signalPct + '%' : '')
    for (const gateway of network?.gateways ?? []) {
        if (gateway) row(gateway.name || '网关', gateway.status, Number.isFinite(gateway.latencyMs) ? gateway.latencyMs + ' ms' : '')
    }
    if (uu) panel.append(element('p', 'ps5-note', '热点信号由管家电脑测得，加速状态需在 UU 中确认。'))
    return panel
}

export function createPs5Center({ host, current, element, request, jsonRequest, operationId, sessionStamp, formatTime, refresh, expired }) {
    const controls = element('div', 'ps5-controls')
    const body = element('div', 'ps5-content')
    body.append(element('p', 'ps5-note', '正在读取游戏中心…'))
    host.replaceChildren(controls, body)
    const deviceId = current().id
    const url = action => '/api/ps5/' + action + '?deviceId=' + encodeURIComponent(deviceId)
    let read, closed = false, prompt, timer, writing, agentRequest = false, feedback, power, paired
    const valid = () => !closed && current()?.id === deviceId
    const allowed = () => valid() && current().lanStatus.canStandby === true && current().lanStatus.standbyEnabled === true &&
        (!power || (power.canStandby === true && power.standbyEnabled === true))

    function cancel() {
        clearTimeout(timer)
        prompt = null
    }

    function showControls() {
        const nodes = []
        const button = (label, style, action) => {
            const node = element('button', 'button ' + style)
            node.type = 'button'
            node.textContent = label
            node.addEventListener('click', action)
            return node
        }
        if (agentRequest && allowed() && !prompt && !writing) nodes.push(element('p', 'ps5-note', '管家请求待机，请核对主机状态。'))
        if (allowed() && prompt) {
            const token = prompt
            const warning = element('div', 'ps5-confirm')
            warning.setAttribute('role', 'group')
            warning.setAttribute('aria-label', '确认 PS5 待机')
            const back = button('取消', 'button-secondary', () => {
                if (prompt !== token) return
                cancel()
                agentRequest = false
                showControls()
            })
            warning.append(element('strong', null, '确认让 PS5 进入待机？'),
                element('p', null, '可能中断游戏或串流。请先保存进度，确认没有其他人正在使用。确认有效期为 60 秒。'),
                back, button('确认待机', 'button-primary', () => void submit(token)))
            nodes.push(warning)
        } else if (allowed() && !feedback?.blocked) {
            const start = button(writing ? '正在核对主机…' : '进入待机', 'button-secondary ps5-standby', () => void submit())
            start.disabled = Boolean(writing)
            nodes.push(start)
        } else if (paired && (power?.standbyEnabled === false || current().lanStatus.standbyEnabled === false)) {
            nodes.push(element('p', 'ps5-note', '开启待机权限请前往 Windows 管家配置 → 游戏与网络 → PS5 唤醒、待机与配对 → 添加待机权限。'))
        }
        if (feedback) {
            const status = element('p', feedback.confirmed ? 'control-status' : 'control-status unconfirmed', feedback.message)
            status.setAttribute('role', 'status')
            nodes.push(status)
        }
        controls.replaceChildren(...nodes)
        controls.hidden = !nodes.length
    }

    function expire(token) {
        if (prompt !== token || !valid()) return
        cancel()
        feedback = { message: '确认已过期，请重新发起待机。' }
        showControls()
    }

    async function submit(token) {
        if (!allowed() || writing || feedback?.blocked || (token ? prompt !== token : prompt)) return
        if (token && token.deadline <= Date.now()) return expire(token)
        cancel()
        const pending = writing = {}
        feedback = null
        showControls()
        let result
        try {
            result = await jsonRequest('/api/devices/control', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ deviceId, action: token ? 'standby' : 'prepare_standby',
                    sessionStamp, operationId: operationId(), ...(token && { confirmationId: token.id }) }),
                signal: AbortSignal.timeout(20000),
            })
        } catch (error) {
            if (writing !== pending || !valid()) return
            if (error.status === 401) return expired()
            result = { status: error.status === 403 ? 'permission_denied' : 'unconfirmed', message: error.message }
        }
        if (writing !== pending || !valid()) return
        writing = null
        if (!token && allowed() && typeof result?.confirmationId === 'string' && result.confirmationId) {
            const deadline = Math.min(Date.parse(result.expiresAt), Date.now() + 60_000)
            if (Number.isFinite(deadline) && deadline > Date.now()) {
                const next = prompt = { id: result.confirmationId, deadline }
                timer = setTimeout(() => expire(next), deadline - Date.now())
                showControls()
                controls.querySelector('.ps5-confirm button')?.focus({ preventScroll: true })
                return
            }
        }
        const confirmed = Boolean(token) && ['updated', 'already'].includes(result?.status)
        agentRequest = false
        feedback = { confirmed, blocked: confirmed || ['permission_denied', 'unpaired'].includes(result?.status),
            message: result?.message || (token ? '暂未确认 PS5 是否已待机，请刷新核对。' : '暂时无法发起待机，请刷新后重试。') }
        showControls()
        refresh()
    }

    // Fetch through the authenticated dashboard request. Never embed a session
    // identifier in the URL or expose a third-party cover address to the browser.
    async function cover(canvas, task) {
        try {
            const response = await request(url('cover'), { cache: 'no-store', signal: task.signal })
            if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'image/jpeg') return
            const bitmap = await createImageBitmap(await response.blob())
            try {
                if (task !== read || !valid()) return
                canvas.width = bitmap.width
                canvas.height = bitmap.height
                canvas.getContext('2d').drawImage(bitmap, 0, 0)
                canvas.hidden = false
            } finally { bitmap.close() }
        } catch { /* The title and trophies are useful even without a cover. */ }
    }

    function gamePanel(psn, task) {
        const panel = element('section', 'ps5-panel ps5-game')
        const title = element('div')
        title.append(element('h3', null, psn?.source === 'console' ? 'PS5 当前应用' : 'PSN 账号当前游戏'))
        if (psn?.gameTitle) title.append(element('p', 'ps5-title', psn.gameTitle))
        else if (psn?.status === 'ok') title.append(element('p', 'ps5-note', '暂无可见的游戏信息。'))
        if (psn?.hasCover === true) {
            const canvas = element('canvas', 'ps5-cover')
            canvas.hidden = true
            canvas.setAttribute('aria-hidden', 'true')
            panel.append(canvas)
            void cover(canvas, task)
        }
        panel.append(title)
        if (psn?.status !== 'ok') panel.append(element('p', 'ps5-note', statuses[psn?.status] || statuses.unavailable))
        if (psn?.trophies) {
            const counts = element('dl', 'ps5-trophies')
            for (const [key, label] of trophies) {
                const pair = element('div', 'ps5-' + key)
                pair.append(element('dt', null, label), element('dd', null, number(psn.trophies[key])))
                counts.append(pair)
            }
            panel.append(element('h4', null, 'PSN 账号奖杯总数'), counts)
        }
        return panel
    }

    function syncControls() {
        if (!allowed()) {
            cancel()
            writing = null
            if (feedback?.confirmed) feedback.blocked = false
        } else if (feedback?.confirmed && !feedback.blocked) feedback = null
        if (!prompt && !writing) showControls()
    }

    async function update() {
        if (!valid()) return
        syncControls()
        read?.abort()
        const task = read = new AbortController()
        const timeout = setTimeout(() => task.abort(), 20000)
        try {
            const result = await jsonRequest(url('center'), { cache: 'no-store', signal: task.signal })
            if (task !== read || !valid()) return
            if (!result || (result.sessionStamp !== undefined && result.sessionStamp !== sessionStamp)) {
                throw Object.assign(new Error(), { status: 403 })
            }
            power = result.power
            paired = result.monitor?.paired
            agentRequest = result.pendingStandby === true
            syncControls()
            const sections = [gamePanel(result.psn, task), monitorPanel(result.monitor, element, formatTime)]
            if (result.network?.uu || result.network?.gateways?.length) sections.push(networkPanel(result.network, element))
            const expanded = body.querySelector('.ps5-history')?.open
            body.replaceChildren(...sections)
            if (expanded) body.querySelector('.ps5-history')?.setAttribute('open', '')
        } catch (error) {
            if (task !== read || !valid()) return
            if (error.status === 401) return expired()
            agentRequest = false
            if (error.status === 403) {
                cancel()
                writing = null
                feedback = { message: '游戏中心访问权限已变化，请刷新。', blocked: true }
            }
            showControls()
            body.replaceChildren(element('p', 'ps5-note', '游戏中心数据暂时不可用，请稍后刷新。'))
        } finally { clearTimeout(timeout) }
    }

    function close() {
        closed = true
        cancel()
        read?.abort()
        host.replaceChildren()
    }

    return { update, close }
}
