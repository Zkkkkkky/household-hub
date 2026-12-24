import { createCameraSettings } from './camera-settings.js'

const titles = {
    first_devices: '首屏设备', session: '登录检查', device_read: '设备清单', ha_fresh: 'HA 实时核验', control: '设备操作',
    camera_mjpeg_first: '流畅播放首帧', camera_mjpeg_warm: '短时返回首帧',
    camera_hls_first: '原画首帧', camera_hls_playlist: '播放列表', camera_hls_segment: '首段视频', camera_hls_decode: '原画解码',
}
const modes = { enabled: '已开启', disabled: '未开启', invalidDays: '请检查天数', domainRequired: '需要家庭 HTTPS 域名',
    platformUnsupported: '当前环境不支持', unavailable: '授权存储异常' }

function node(tag, text) {
    const item = document.createElement(tag)
    if (text != null) item.textContent = text
    return item
}

export function createSystem({ byId, jsonRequest, session, catalog }) {
    const dialog = byId('system-dialog')
    const panel = byId('system-panel')
    const status = byId('system-notice')
    const camera = createCameraSettings({ root: byId('camera-settings'), jsonRequest, sessionStamp: () => session()?.sessionStamp })
    let version = 0
    let queue = []
    let timer
    function recordTiming(name, ms, outcome = 'ok') {
        const sessionStamp = session()?.sessionStamp
        if (!sessionStamp || session().remote || !Object.hasOwn(titles, name)) return
        queue.push({ name, ms: Math.round(ms), outcome })
        if (timer) return
        timer = setTimeout(() => {
            const samples = queue.slice(-12)
            queue = []
            timer = null
            if (session()?.sessionStamp !== sessionStamp) return
            void jsonRequest('/api/system/timings', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ samples, sessionStamp }) }).catch(() => {})
        }, 600)
    }
    function draw({ mode, batch, started, cpuPercent, rssMiB, login, devices, controls, timings, patrol, voice, events, rules }) {
        const info = node('dl')
        const rows = [
            ['服务模式', mode === 'hybrid' ? '混合运行' : '兼容运行'],
            ['本次登录的设备同步', ({ live: '实时更新', degraded: '降级刷新', offline: '暂不可用', denied: '需核对权限',
                poll: '定时刷新', idle: '尚未读取' })[devices.source] || '正在检查'],
            ['实时订阅 / 活动视图', devices.liveViews + ' / ' + devices.activeViews],
            ['上次核对', devices.lastSyncedAt ? new Date(devices.lastSyncedAt).toLocaleString('zh-CN') : '尚未同步'],
            ['运行时长', Math.max(0, Math.floor((Date.now() - Date.parse(started)) / 60_000)) + ' 分钟'],
            ['后台巡检', patrol.configured ? (patrol.state === 'connected' ? '已连接' : '正在恢复或未授权') : '未配置'],
            ['可信设备', modes[login.mode] || '未开启'],
            ['读取合并 / 缓存命中', devices.coalesced + ' / ' + devices.cacheHits],
            ['全量读取 / 权限复核', devices.fullReads + ' / ' + devices.permissionChecks],
            ['订阅失败 / 重连', devices.subscriptionFailures + ' / ' + devices.reconnects],
            ['无 Cookie / 入口变化', login.noCookie + ' / ' + login.otherOrigin],
            ['会话到期 / 重启或未知', login.expired + login.idle + ' / ' + login.unknownOrRestart],
            ['登录恢复 / 委托拒绝', login.resumed + ' / ' + login.haRejected],
            ['重复请求 / 待核实', controls.duplicates + ' / ' + (controls.uncertain + controls.unfinishedAtStartup)],
            ['进程内存 / CPU', rssMiB + ' MB · ' + cpuPercent + '%'],
            ['启动时间 · ' + batch, new Date(started).toLocaleString('zh-CN')],
        ]
        if (voice) rows.push(
            ['语音识别', voice.configured ? voice.recognition : '未配置'],
            ['语音合成', voice.ttsConfigured ? voice.playback : '未配置'],
        )
        const inventory = devices.inventory
        if (inventory) rows.push(
            ['本账号设备 / 实体', inventory.devices + ' / ' + inventory.entities],
            ['可控 / 不可用实体', inventory.controllable + ' / ' + inventory.unavailable],
            ['摄像头实体', inventory.cameras],
            ['HA 脚本 / 场景', inventory.scripts + ' / ' + inventory.scenes],
        )
        if (rules) rows.push(
            ['管家启用任务 / 定时控制', rules.schedules + ' / ' + rules.confirmations],
            ['需重新创建的旧定时控制', rules.unbound],
            ['保留的操作记录 / 涉及目标', rules.audits + ' / ' + rules.used],
        )
        for (const [key, value] of rows) {
            const group = node('div')
            group.append(node('dt', key), node('dd', value))
            info.append(group)
        }
        const table = node('table')
        function row(values, tag) {
            const tr = node('tr')
            tr.append(...values.map(v => node(tag, v ?? '—')))
            table.append(tr)
        }
        row(['耗时 · 毫秒', '次数', '中位数', 'P95', '失败'], 'th')
        for (const [name, t] of Object.entries(timings)) {
            if (Object.hasOwn(titles, name)) row([titles[name], t.samples, t.p50, t.p95, t.failed], 'td')
        }
        const details = node('details')
        details.append(node('summary', '最近的访问记录'))
        for (const event of events) details.append(node('p', [event.id, titles[event.name], event.entry, event.status, event.elapsed + ' ms'].join(' · ')))
        panel.replaceChildren(info, node('h3', '连接与加载'), table,
            node('p', '每项统计最近 100 次。耗时只计成功样本，失败次数含超时。费用以服务商账单为准。'), details)
    }
    function clear() {
        version++
        panel.replaceChildren()
        camera.clear()
        catalog?.clearAdmin()
        status.textContent = ''
    }
    async function load() {
        clear()
        const expected = version
        const stamp = session()?.sessionStamp
        if (!stamp || session().remote) return
        status.textContent = '正在核验管理员权限…'
        try {
            const data = await jsonRequest('/api/system/status')
            if (expected !== version || !dialog.open || stamp !== session()?.sessionStamp) return
            status.textContent = ''
            draw(data)
            catalog?.loadAdmin()
            void camera.load()
        } catch (error) {
            if (expected === version) status.textContent = error.message
        }
    }
    dialog.addEventListener('close', clear)
    byId('system-open').addEventListener('click', () => {
        byId('chat-settings').close()
        dialog.showModal()
        void load()
    })
    byId('system-refresh').addEventListener('click', load)
    return {
        recordTiming,
        close() {
            clearTimeout(timer)
            timer = null
            queue = []
            clear()
            dialog.close()
        },
    }
}
