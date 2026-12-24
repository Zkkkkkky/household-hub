const capabilities = [
    ['read', '读取'], ['control', '控制'], ['video', '视频'], ['diagnostics', '诊断'], ['automation', '自动化'],
    ['game_center', '游戏中心'], ['wake', '待机唤醒'], ['standby', '确认后待机'],
]
const sources = { ha: 'HA', direct: '直连', mixed: 'HA 与直连', partial: '部分冻结', frozen: '已冻结', none: '未映射' }
const comparisons = { matched: '一致', unstable: 'HA 读数变化', value: '水量不同',
    options: '档位不同', time: '上报时间不符', read_failed: '直连读取失败' }
const routes = { ha: 'HA', direct: '直连', frozen: '已冻结' }
const actions = {
    compare: ['只读对照', '读取厂商与 HA 的预设水量并对照，不修改预设。'],
    activate: ['切换到直连', '预设水量将只由直连通道写入。切换后需单独授权。'],
    freeze: ['冻结写入', '暂停预设水量的写入。请先核对在途操作，再决定是否退回。'],
    rollback: ['退回 HA', '将预设水量的控制交还 HA。请核对读数后再恢复相关自动化。'],
    reconcile: ['确认已核对实机', '我已单独核对设备上的预设水量和最后一次操作结果。解除待核实标记，不重发指令。'],
    grant: ['授权本人直连', '允许本人的这条通行密钥独立读取和修改预设水量，最长 7 天，随绑定到期。HA 离线时仍可使用。'],
    revoke: ['撤销全部授权', '撤销所有成员对这台设备预设水量的直连权限。'],
}

function node(tag, text, className) {
    const el = document.createElement(tag)
    if (text != null) el.textContent = text
    if (className) el.className = className
    return el
}

function button(text, click, primary = false) {
    const el = node('button', text, primary ? 'button button-primary' : 'button button-secondary')
    el.type = 'button'
    el.onclick = () => { if (!el.disabled) return click() }
    return el
}

function notice(text) {
    const status = node('p', text)
    status.setAttribute('role', 'status')
    return status
}

function time(value) {
    return value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN') : '未提供'
}

function title(device) {
    return [device.room, device.name, device.shortId].filter(Boolean).join(' · ')
}

// A display label is never the route key. If two labels coincide, show the
// same short capability ID in both panels and in the confirmation prompt.
function distinguish(devices) {
    const seen = new Set()
    const repeated = new Set()
    for (const device of devices) {
        const label = title(device)
        if (seen.has(label)) repeated.add(label)
        seen.add(label)
    }
    return devices.map(device => repeated.has(title(device))
        ? { ...device, shortId: (device.pilot?.id ?? device.id).slice(0, 8) } : device)
}

function historyReport(data) {
    const details = node('details')
    details.append(node('summary', '历史引用预检 · ' + (data.conflicts ? data.conflicts + ' 项待处理' : '无冲突')),
        node('p', `核对 ${data.owners} 位成员的 ${data.rows} 条记录。已关联 ${data.linked} / ${data.references} 个设备或实体引用。`),
        node('p', `未找到 ${data.unresolved} · 多个候选 ${data.ambiguous} · 格式异常 ${data.invalid}`),
        node('p', `待审批 ${data.pendingApprovals} · 需重建的旧定时控制 ${data.legacySchedules}`))
    return details
}

function pilotPanel(pilot, submit) {
    const panel = node('div', null, 'pilot')
    const { mode, configured, canActivate, matched, mismatched, lastCheckedAt, unresolved } = pilot
    panel.append(node('strong', '飞利浦预设水量 · ' + (routes[mode] ?? '待核实')),
        node('p', `版本 ${pilot.version} · 一致 ${matched} 次 · 不一致 ${mismatched} 次`),
        node('p', lastCheckedAt ? '最近对照 ' + time(lastCheckedAt) : '尚无对照样本。'))
    if (pilot.entity) panel.append(node('p', 'HA 实体 ' + pilot.entity))
    if (pilot.last) {
        const { haMl, directMl, outcome } = pilot.last
        const ml = value => Number.isInteger(value) ? value + ' 毫升' : '未读到'
        panel.append(node('p', [comparisons[outcome], 'HA ' + ml(haMl), '直连 ' + ml(directMl)].join(' · ')))
    }
    if (pilot.detached) panel.append(node('p', '旧注册关系已失效。核对实机后解除旧映射，新设备需重新确认并授权。'))
    else if (!configured) panel.append(node('p', '请先在主机配置厂商连接并核实设备标识。'))
    if (pilot.unavailable) panel.append(node('p', 'HA 暂时读不到预设，恢复后才能对照、授权或交回 HA。'))
    if (mode === 'ha' && configured) {
        panel.append(node('p', '一次对照只核对当前档位和预设，仍需验证设备映射、状态变化、断网恢复和凭据更新。'))
        if (pilot.eligible === false) panel.append(node('p', '切换前请先用本人的通行密钥登录。'))
        else if (!canActivate) panel.append(node('p', '切换前请核实设备，再做一次只读对照。'))
    }
    if (unresolved) panel.append(node('p', '上次写入结果未知。请在设备上核实预设水量，不要重复发送。'))
    const controls = node('div', null, 'catalog-actions')
    function add(action, check) {
        const control = button(actions[action][0], () => {
            if (!check || check.checked) return submit(action)
        })
        if (check) {
            control.disabled = true
            check.onchange = () => { control.disabled = !check.checked }
        }
        controls.append(control)
    }
    if (configured && !pilot.unavailable) add('compare')
    if (unresolved) add('reconcile')
    if (!unresolved && !pilot.unavailable && ((mode === 'ha' && configured && canActivate) || mode === 'frozen')) {
        const check = node('input')
        check.type = 'checkbox'
        const label = node('label')
        label.append(check, node('span', mode === 'ha'
            ? '我已确认设备映射和对照记录，停用其他写入入口，核实 HA 自动化、脚本与直连写入无冲突。'
            : '我已核对最后操作与设备读数，确认直连写入已停止，HA 可以接管。'))
        panel.append(label)
        add(mode === 'ha' ? 'activate' : 'rollback', check)
    }
    if (mode === 'direct') {
        add('freeze')
        if (configured && pilot.eligible && !unresolved && !pilot.unavailable) add('grant')
        if (!pilot.eligible) panel.append(node('p', '请使用本人的通行密钥登录后核对直连授权。'))
    }
    if (pilot.granted) add('revoke')
    panel.append(controls)
    return panel
}

function deviceReport(device, change, opened) {
    const row = node('details')
    const { pilot } = device
    row.open = opened
    const suffix = pilot ? ' · 预设水量 ' + (routes[pilot.mode] ?? '待核实') : ''
    row.append(node('summary', title(device) + suffix), node('p', '管家编号 ' + device.id),
        node('p', device.native ? '管家直连 · 在 Windows 管家配置中管理授权' : 'HA 编号 ' + device.haDeviceId))
    const list = node('dl')
    for (const [kind, label] of capabilities) {
        const item = device.capabilities.find(c => c.kind === kind)
        if (!item && ['wake', 'standby', 'game_center'].includes(kind)) continue
        const pair = node('div')
        const value = item ? (sources[item.source] ?? '待核实') + ' · ' + item.entityCount + ' 个实体' : '未接入'
        pair.append(node('dt', label), node('dd', value))
        list.append(pair)
    }
    row.append(list)
    if (pilot) row.append(pilotPanel(pilot, action => change(device, action)))
    return row
}

function directCard(device, job, lostAccess) {
    const card = node('article')
    const heading = node('div', null, 'catalog-actions')
    const name = node('h3', title(device))
    const status = notice('飞利浦直连 · 仅调整预设，不会出水。')
    const setting = node('div', null, 'catalog-actions')
    const read = button('读取预设', refresh)
    const { id, version } = device
    // Each explicit read authorizes at most one confirmation on this card.
    let generation = 0
    heading.append(name, read)
    card.append(heading, status, setting)
    async function refresh() {
        if (!job.current() || read.disabled) return
        const expected = ++generation
        read.disabled = true
        setting.replaceChildren()
        status.textContent = '正在读取直连预设…'
        try {
            const data = await job.request('/api/direct?id=' + encodeURIComponent(id))
            if (!job.current()) return
            const valid = value => Number.isInteger(value) && value > 0 && value <= 9999
            if (!valid(data.volumeMl)) throw new Error('尚未读到预设水量。')
            status.textContent = `直连预设 ${data.volumeMl} 毫升 · 核对 ${time(data.syncedAt)} · 设备上报 ${time(data.reportedAt)}`
            read.textContent = '重新读取'
            if (!device.canWrite) {
                setting.append(node('p', '当前只读。'))
                return
            }
            const select = node('select')
            select.setAttribute('aria-label', title(device) + '的预设水量')
            const options = [...new Set(data.options.filter(valid))]
            for (const volume of options) {
                const item = node('option', volume + ' 毫升')
                item.value = String(volume)
                item.selected = volume === data.volumeMl
                select.append(item)
            }
            if (!options.includes(data.volumeMl) || !globalThis.crypto?.randomUUID) {
                setting.append(node('p', '请核对设备档位和家庭 HTTPS 入口后再设置。'))
                return
            }
            const apply = button('修改预设', async () => {
                const volumeMl = Number(select.value)
                if (!job.current() || generation !== expected || !options.includes(volumeMl) || volumeMl === data.volumeMl) return
                if (!window.confirm(`${title(device)}\n将预设水量改为 ${volumeMl} 毫升？只改预设，不会出水。`)) return
                if (!job.current() || generation !== expected) return
                generation++
                read.disabled = true
                setting.replaceChildren()
                status.textContent = '正在提交并回读预设…'
                try {
                    const result = await job.request('/api/direct', {
                        id, version, volumeMl, operationId: crypto.randomUUID(), confirmed: true,
                    })
                    if (job.current()) status.textContent = result.message || '请重新读取预设，核对设备状态。'
                } catch (error) {
                    if (error.status === 401 || error.status === 403) return lostAccess(job)
                    if (job.current()) status.textContent = (error.message || '未收到确认。') + ' 请先核对设备，不要重复发送。'
                } finally {
                    if (job.current()) read.disabled = false
                }
            }, true)
            apply.disabled = true
            select.onchange = () => { apply.disabled = Number(select.value) === data.volumeMl }
            setting.append(select, apply)
        } catch (error) {
            if (error.status === 401 || error.status === 403) return lostAccess(job)
            if (job.current()) status.textContent = error.message || '无法读取预设，请稍后重试。'
        } finally {
            if (job.current()) read.disabled = false
        }
    }
    return card
}

export function createCatalog({ byId, jsonRequest, session }) {
    const direct = byId('direct-devices')
    const admin = byId('device-catalog')
    const style = node('link')
    style.rel = 'stylesheet'
    style.href = '/catalog.css'
    document.head.append(style)
    let board, report
    function stamp() {
        const s = session()
        return !document.hidden && s?.authenticated && !s.remote && s.catalog === true && s.sessionStamp
    }
    function start() {
        const sessionStamp = stamp()
        if (!sessionStamp) return
        const controller = new AbortController()
        const current = () => {
            if (controller.signal.aborted) return false
            if (sessionStamp === stamp()) return true
            clear()
            return false
        }
        return {
            current,
            cancel: () => controller.abort(),
            request(path, data) {
                if (!current()) throw new Error('登录已变化。')
                return jsonRequest(path, {
                    signal: controller.signal, cache: 'no-store', redirect: 'error',
                    ...(data && { method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ ...data, sessionStamp }) }),
                })
            },
        }
    }
    function hide(root) {
        root.hidden = true
        root.replaceChildren()
    }
    function clearDirect() {
        board?.cancel()
        clearTimeout(board?.refresh)
        clearTimeout(board?.expire)
        board = null
        hide(direct)
    }
    function clearAdmin() {
        report?.cancel()
        report = null
        hide(admin)
    }
    function clear() {
        clearDirect()
        clearAdmin()
    }
    function lostAccess(job) {
        if (job !== board) return
        clearDirect()
        if (!stamp()) return
        direct.hidden = false
        direct.append(notice('暂时无法核对直连权限。'), button('重新检查', load))
    }
    function showDevices(devices) {
        clearDirect()
        if (!devices.length || !stamp()) return
        board = start()
        board.signature = JSON.stringify(devices)
        direct.hidden = false
        direct.append(node('h2', '直连设备'), ...distinguish(devices).map(device => directCard(device, board, lostAccess)))
        renew(board)
    }
    // This endpoint checks only grants and route versions. A vendor read
    // always needs a separate press on the corresponding device card.
    function renew(job) {
        clearTimeout(job.expire)
        job.expire = setTimeout(() => lostAccess(job), 30_000)
        job.refresh = setTimeout(async () => {
            if (!job.current() || document.hidden) return
            try {
                const { devices } = await job.request('/api/direct')
                if (!job.current()) return
                if (JSON.stringify(devices) !== job.signature) showDevices(devices)
                else renew(job)
            } catch {
                lostAccess(job)
            }
        }, 25_000)
    }
    async function load() {
        clearDirect()
        if (session()?.philipsDirect) return
        const job = board = start()
        if (!job) return
        try {
            const { devices } = await job.request('/api/direct')
            if (job.current()) showDevices(devices)
        } catch {
            lostAccess(job)
        }
    }
    function loadAdmin() {
        clearAdmin()
        const job = report = start()
        if (!job) return
        admin.hidden = false
        admin.append(node('h3', '设备来源与迁移'), button('打开设备目录', () => {
            if (job.current()) return inspect()
        }))
    }
    async function inspect(target, message = '') {
        clearAdmin()
        const job = report = start()
        if (!job) return
        admin.hidden = false
        const status = notice(message + ' 正在核对设备目录…')
        admin.append(node('h3', '设备来源与迁移'), status)
        let submitting = false
        async function change(device, action) {
            if (submitting || !job.current()) return
            const { id, version } = device.pilot
            if (!window.confirm(`${title(device)} · 预设水量\n${actions[action][1]}\n确认${actions[action][0]}？`)) return
            if (!job.current()) return
            submitting = true
            admin.replaceChildren(status)
            status.textContent = '正在处理…'
            try {
                const result = await job.request('/api/catalog', { action, id, version, confirmed: true })
                if (!job.current()) return
                if (action !== 'compare') void load()
                await inspect(device.id, result.message)
            } catch (error) {
                if (job.current()) {
                    if (action !== 'compare') void load()
                    status.textContent = error.message || '未收到确认，请重新核对目录。'
                    admin.append(button('重新核对目录', () => { if (job.current()) return inspect(device.id) }))
                }
            }
        }
        try {
            const { devices, history } = await job.request('/api/catalog')
            if (!job.current()) return
            status.textContent = [message, `共 ${devices.length} 台设备。展开查看每项能力的来源。`].filter(Boolean).join(' ')
            if (history) admin.append(historyReport(history))
            for (const device of distinguish(devices)) admin.append(deviceReport(device, change, target === device.id))
            if (target) admin.querySelector?.('details[open] .pilot')?.scrollIntoView({ block: 'nearest' })
        } catch (error) {
            if (job.current()) {
                status.textContent = [message, error.message || '暂时无法读取目录。'].filter(Boolean).join(' ')
                admin.append(button('重新核对目录', () => { if (job.current()) return inspect(target) }))
            }
        }
    }
    return { load, clear, loadAdmin, clearAdmin }
}
