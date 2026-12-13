const kinds = { preference: '设备设置', fault: '故障预警', routine: '习惯变化', automation: '定时建议' }
const daysOfWeek = [1, 2, 3, 4, 5, 6, 0]
const weekday = day => '周' + '日一二三四五六'[day]
const views = ['suggestions', 'daily', 'weekly']

export function createProactive({ byId, element, jsonRequest, sessionStamp, onExpired, onApplied }) {
    const get = name => byId('proactive-' + name)
    const dialog = get('dialog')
    const trigger = get('open')
    const frequency = get('frequency')
    const list = get('list')
    const report = get('report')
    const refresh = get('refresh')
    let view = 'suggestions'
    let data
    let revision = 0
    let loading = false
    let saving = false
    let previewId
    let cards = new Map()

    function notice(key, message = '') {
        const target = get(key)
        if (target.textContent !== message) target.textContent = message
        target.hidden = !message
    }

    function preview(item) {
        previewId = item?.id
        get('dot').hidden = !item
        trigger.dataset.new = String(Boolean(item))
        notice('preview', item?.title || '今日简报 · 每周使用')
    }

    function close() {
        if (dialog.open) dialog.close()
    }

    function clear() {
        data = null
        cards.clear()
        list.replaceChildren()
        report.replaceChildren()
        frequency.disabled = true
        frequency.value = ''
        preview()
        for (const key of ['count', 'hint', 'status', 'error']) notice(key)
    }

    function reset() {
        revision++
        loading = saving = false
        close()
        clear()
        trigger.hidden = true
        view = 'suggestions'
        get('content').inert = refresh.disabled = false
    }

    function button(label, onClick, className) {
        const node = element('button', className, label)
        node.type = 'button'
        node.addEventListener('click', onClick)
        return node
    }

    function scheduleEditor(item) {
        const editor = element('details', 'proactive-editor')
        const time = element('input')
        time.type = 'time'
        time.value = item.schedule.time
        const label = element('label', 'proactive-time', '北京时间')
        label.append(time)
        const days = element('div', 'proactive-days')
        days.setAttribute('role', 'group')
        days.setAttribute('aria-label', '重复时间')
        const choices = daysOfWeek.map(day => {
            const node = button(weekday(day), () => {
                node.setAttribute('aria-pressed', String(node.getAttribute('aria-pressed') !== 'true'))
            })
            node.setAttribute('aria-pressed', String(item.schedule.days.includes(day)))
            days.append(node)
            return node
        })
        const create = button('创建定时确认', () => {
            const selected = daysOfWeek.filter((day, i) => choices[i].getAttribute('aria-pressed') === 'true')
            if (!selected.length) return notice('error', '请至少选择一天。')
            if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time.value)) return notice('error', '请选择有效的时分。')
            const when = selected.map(weekday).join('、') + ' ' + time.value + '（北京时间）'
            if (!confirm('创建全家可见的定时确认？\n' + when + '\n' + item.applyLabel +
                '\n到时只会发起待确认操作，经批准后才执行。')) return
            void save({ action: 'schedule', id: item.id, time: time.value, days: selected })
        }, 'button button-primary')
        editor.append(element('summary', null, '设置定时确认'), element('strong', null, item.applyLabel), label, days,
            element('p', null, '全家可见。每次到点都会发起待确认操作，需有人批准才会执行。'), create)
        return editor
    }

    function card(item) {
        const node = element('article', 'proactive-card')
        node.append(element('span', 'proactive-kind', kinds[item.kind] || '建议'),
            element('h3', null, item.title), element('p', null, item.detail))
        if (item.schedule && item.applyLabel) {
            node.append(scheduleEditor(item))
        } else if (!item.schedule && item.kind !== 'automation' && item.applyLabel) {
            node.append(button(item.applyLabel, () => {
                if (confirm('确认现在执行这项设备操作？\n' + item.applyLabel)) void save({ action: 'apply', id: item.id })
            }, 'button button-primary'))
        }
        const actions = element('div', 'proactive-feedback')
        for (const [action, label, hint] of [
            ['helpful', '有用', '今天收起，以后优先提醒'],
            ['less', '少提醒', '至少一周内不再显示这条建议'],
            ['dismiss', '今天忽略', '按北京时间忽略至明天'],
        ]) {
            const choice = button(label, () => void save({ action, id: item.id }))
            choice.title = hint
            actions.append(choice)
        }
        node.append(actions)
        return node
    }

    function renderCards(items) {
        const next = new Map()
        // Keep a user's open time picker and weekday choices across background refreshes.
        for (const item of items) {
            const key = JSON.stringify([item.id, item.kind, item.title, item.detail, item.applyLabel, item.schedule])
            next.set(key, cards.get(key) || card(item))
        }
        const nodes = [...next.values()]
        if (list.children.length !== nodes.length || nodes.some((node, i) => list.children[i] !== node)) {
            list.replaceChildren(...nodes)
        }
        cards = next
    }

    function renderView() {
        const suggestions = view === 'suggestions'
        for (const key of views) get(key).setAttribute('aria-pressed', String(key === view))
        list.hidden = !suggestions
        report.hidden = suggestions
        if (!data) return
        if (suggestions) {
            const hint = data.frequency === 'off' ? '已关闭建议，仍可查看家庭简报和每周使用情况。'
                : !data.snapshotAvailable ? '暂时无法读取设备状态，部分建议不可用。'
                    : !data.suggestions.length ? '暂无新建议。管家会根据已确认的偏好、习惯和设备状态提供建议。' : ''
            notice('hint', hint)
            return
        }
        const entry = data.reports?.[view]
        notice('hint', entry ? '' : '本期报告尚未生成。')
        report.replaceChildren()
        if (!entry) return
        const lines = element('ul')
        for (const line of entry.lines) lines.append(element('li', null, line))
        report.append(element('span', 'proactive-kind', entry.period), element('h3', null, entry.title),
            element('p', null, entry.summary), lines)
    }

    function show(result) {
        data = result
        const items = data.frequency === 'off' ? [] : data.suggestions
        frequency.value = data.frequency
        frequency.disabled = false
        get('content').inert = false
        notice('count', String(items.length))
        preview(!dialog.open && (items.find(item => item.notify) || items.find(item => item.id === previewId)))
        renderCards(items)
        renderView()
    }

    async function load(resultMessage = '') {
        const stamp = sessionStamp()
        if (!stamp || saving || loading) return
        const current = ++revision
        trigger.hidden = false
        loading = refresh.disabled = true
        if (!data) notice('status', '正在读取建议和家庭报告…')
        try {
            const result = await jsonRequest('/api/proactive')
            if (current !== revision || stamp !== sessionStamp()) return
            if (result?.sessionStamp !== stamp) return onExpired()
            if (!Array.isArray(result.suggestions)) throw new Error('建议数据不完整，请刷新。')
            if (!data) notice('status')
            notice('error')
            show(result)
        } catch (error) {
            if (current !== revision || stamp !== sessionStamp()) return
            if (error.status === 401) return onExpired()
            clear()
            // Losing the refresh must not make a submitted control look unsent.
            if (resultMessage) notice('status', resultMessage)
            notice('error', error.message)
            notice('preview', '暂时不可用，点击重试')
        } finally {
            if (current === revision) loading = refresh.disabled = false
        }
    }

    async function save(payload) {
        const stamp = sessionStamp()
        if (!data || saving || !stamp || stamp !== data.sessionStamp) return
        const current = ++revision
        loading = false
        saving = get('content').inert = frequency.disabled = refresh.disabled = true
        notice('error')
        notice('status', '正在处理…')
        let resultMessage
        try {
            const result = await jsonRequest('/api/proactive', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...payload, sessionStamp: stamp }),
            })
            if (current !== revision || stamp !== sessionStamp()) return
            if (result?.sessionStamp !== stamp) return onExpired()
            resultMessage = result.message || '已更新。'
            notice('status', resultMessage)
            if (payload.action === 'apply') onApplied()
        } catch (error) {
            if (current !== revision || stamp !== sessionStamp()) return
            if (error.status === 401) return onExpired()
            frequency.value = data.frequency
            notice('status')
            notice('error', error.message)
        } finally {
            if (current === revision) {
                saving = refresh.disabled = false
                if (!resultMessage) get('content').inert = frequency.disabled = false
            }
        }
        if (resultMessage) await load(resultMessage)
    }

    for (const key of views) get(key).addEventListener('click', () => {
        view = key
        renderView()
        get('content').scrollTop = 0
    })
    trigger.addEventListener('click', () => {
        if (!sessionStamp()) return
        view = 'suggestions'
        preview()
        renderView()
        get('content').scrollTop = 0
        if (!saving && data) notice('status')
        dialog.showModal()
        if (!data) void load()
    })
    frequency.addEventListener('change', () => void save({ action: 'settings', frequency: frequency.value }))
    refresh.addEventListener('click', () => void load())
    get('close').addEventListener('click', close)
    return { load, reset, close }
}
