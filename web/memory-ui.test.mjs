import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createMemoryCenter } from './public/memory.js'
import { createMemoryStore } from './memory-store.mjs'

class Node extends EventTarget {
    children = []
    parts = new Map()
    value = ''
    append(...nodes) { this.children.push(...nodes) }
    replaceChildren(...nodes) { this.children = nodes }
    querySelector(selector) {
        if (!this.parts.has(selector)) this.parts.set(selector, new Node())
        return this.parts.get(selector)
    }
    setAttribute(name, value) { this[name] = value }
    click() { this.dispatchEvent(new Event('click')) }
    reset() {}
    focus() {}
    showModal() { this.open = true }
    close() { this.open = false }
}

function fixture(jsonRequest) {
    const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8')
    const root = new Node()
    const byId = id => {
        assert.ok(html.includes('id="' + id + '"'), id)
        return root.querySelector(id)
    }
    const get = key => byId('memory-' + key)
    const tabs = ['all', 'pending', 'pinned'].map(filter => Object.assign(new Node(), { dataset: { filter } }))
    get('tabs').querySelectorAll = () => tabs
    let changes = 0
    let voiceMemory = false
    const center = createMemoryCenter({
        byId, jsonRequest, formatTime: value => value, sessionStamp: () => 'current',
        element: (tag, className, textContent) => Object.assign(new Node(), { tag, className, textContent }),
        onExpired: () => center.reset('重新登录'), onChanged: () => changes++,
        onVoiceMemory: enabled => { voiceMemory = enabled },
    })
    return {
        ...center, get, tabs, changes: () => changes,
        voiceMemory: () => voiceMemory,
        list: get('list'),
        input(key, value) {
            get(key).value = value
            get(key).dispatchEvent(new Event('input'))
        },
        async action(text) {
            const button = get('list').children[0].children.at(-1).children.find(item => item.textContent === text)
            assert.ok(button, 'missing button ' + text)
            button.click()
            await setImmediate()
        },
    }
}

function live(t, options) {
    const store = createMemoryStore(':memory:', options)
    t.after(() => store.close())
    const owner = store.manager.forMember('member:first')
    const ui = fixture(async (path, options) => {
        assert.equal(path, '/api/memories')
        if (!options) return { ...owner.list(), sessionStamp: 'current' }
        const payload = JSON.parse(options.body)
        assert.equal(options.method, 'POST')
        assert.equal(payload.sessionStamp, 'current')
        return owner.manage(payload)
    })
    return { ui, owner, store }
}

test('an empty memory center explains natural learning and shows manual guidance only when disabled', async t => {
    const { ui, owner } = live(t)
    const detail = ui.get('empty').querySelector('p')
    const status = ui.get('status')
    await ui.load()
    assert.equal(ui.tabs[1].hidden, true)
    assert.match(detail.textContent, /我平时喜欢喝温水.*不用逐条确认/)
    assert.doesNotMatch(detail.textContent, /添加记忆|请记住/)
    assert.match(status.textContent, /自动记住.*文字.*按住说话/)
    assert.doesNotMatch(status.textContent, /通话/)

    assert.match(ui.get('settings-summary').textContent, /个人通话已关闭/)
    owner.manage({ action: 'settings', voiceMemory: true })
    await ui.load()
    assert.match(status.textContent, /个人通话/)
    assert.match(ui.get('settings-summary').textContent, /个人通话共用聊天记录/)
    owner.manage({ action: 'settings', autoRemember: false })
    await ui.load()
    assert.match(detail.textContent, /添加记忆/)
    assert.match(status.textContent, /已关闭自动记忆/)
})

test('memory center scopes filters, separates candidates from confirmed facts, and only offers edits within the member’s access', async t => {
    const { ui, owner, store } = live(t)
    store.setMemory('共享', { value: '客厅照明' })
    owner.manage({ action: 'import', memories: [
        { key: '饮水', value: '45 度', status: 'pending' },
        { key: '书房', value: '桌面灯', category: 'device_note' },
    ] })
    await ui.load()
    assert.deepEqual(ui.tabs.map(tab => tab.querySelector('span').textContent), [3, 1, 0])
    assert.equal(ui.tabs[1].hidden, false)
    ui.input('scope', 'household')
    assert.equal(ui.list.children.length, 1)
    assert.equal(ui.list.children[0].children.at(-1).className, 'memory-meta')
    ui.input('scope', 'personal')
    ui.input('search', '桌面')
    assert.equal(ui.list.children.length, 1)
    ui.input('category', 'family')
    assert.equal(ui.get('empty').hidden, false)
    ui.input('category', '')
    ui.input('search', '')
    ui.tabs[1].click()
    await ui.action('确认')
    assert.equal(ui.tabs[1].hidden, true)
    assert.equal(ui.tabs[0]['aria-pressed'], 'true')
    assert.equal(ui.list.children.length, 2)
    assert.equal(owner.list().memories.find(entry => entry.key === '饮水').status, 'confirmed')
    ui.input('search', '饮水')
    await ui.action('固定')
    ui.tabs[2].click()
    assert.equal(ui.list.children.length, 1)
    assert.equal(ui.changes(), 1)
})

test('memory editor posts validated member changes, preserves rejected drafts, and persists the auto-memory switch', async t => {
    const { ui, owner } = live(t)
    await ui.load()
    ui.get('add').click()
    assert.equal(ui.get('visibility').disabled, true)
    ui.get('key').value = '夜间温度'
    ui.get('value').value = '22℃'
    ui.get('form').dispatchEvent(new Event('submit'))
    await setImmediate()
    assert.equal(owner.list().memories[0].value, '22℃')
    await ui.action('编辑')
    ui.get('value').value = '密码 test'
    ui.get('form').dispatchEvent(new Event('submit'))
    await setImmediate()
    assert.equal(ui.get('editor').open, true)
    assert.equal(ui.get('form-error').hidden, false)
    assert.equal(owner.list().memories[0].value, '22℃')
    ui.get('value').value = '20℃'
    ui.get('form').dispatchEvent(new Event('submit'))
    await setImmediate()
    assert.equal(owner.list().memories[0].value, '20℃')
    assert.equal(ui.changes(), 1)
    ui.get('auto').checked = false
    ui.get('auto').dispatchEvent(new Event('change'))
    await setImmediate()
    assert.equal(owner.list().autoRemember, false)
})

test('logout, failed refresh, a different login, and lack of member identity cannot leave private data displayed', async () => {
    const current = { sessionStamp: 'current', memberAvailable: true, memories: [{ key: '仅自己可见', value: 'test' }] }
    const delayed = Promise.withResolvers()
    const replies = [
        current, new Error('offline'), current, { ...current, memberAvailable: false }, current,
        { ...current, sessionStamp: 'different' }, current, delayed.promise,
    ]
    const ui = fixture(async () => {
        const result = replies.shift()
        if (result instanceof Error) throw result
        return result
    })
    for (let i = 0; i < 4; i++) {
        await ui.load()
        assert.equal(ui.list.children.length, 1)
        const pending = ui.load()
        if (i === 3) {
            ui.reset('已退出')
            delayed.resolve(current)
        }
        await pending
        assert.equal(ui.list.children.length, 0)
        assert.equal(ui.get('controls').hidden, true)
        if (i === 0) assert.equal(ui.get('error').hidden, false)
        if (i === 2) assert.equal(ui.get('empty').querySelector('p').textContent, '重新登录')
    }
})

test('personal voice access is opt-in and disabling device learning requires confirmation', async t => {
    const data = {
        sessionStamp: 'current', memberAvailable: true, autoRemember: true, voiceMemory: false,
        habitLearning: true, householdLearning: false, isAdmin: false, memories: [],
    }
    const decisions = [false, true]
    globalThis.confirm = () => decisions.shift()
    t.after(() => { delete globalThis.confirm })
    const writes = []
    const ui = fixture(async (_url, options) => {
        if (!options) return { ...data }
        const body = JSON.parse(options.body)
        writes.push(body)
        const { action, sessionStamp, ...settings } = body
        assert.equal(action, 'settings')
        assert.equal(sessionStamp, 'current')
        assert.equal(Object.keys(settings).length, 1)
        if (settings.householdLearning) throw new Error('没有权限。')
        Object.assign(data, settings)
        return { ok: true }
    })
    await ui.load()
    const change = async (name, checked) => {
        ui.get(name).checked = checked
        ui.get(name).dispatchEvent(new Event('change'))
        await setImmediate()
    }
    assert.equal(ui.get('family-settings').hidden, true)
    assert.equal(ui.get('household').disabled, true)
    assert.equal(ui.get('habits').checked, true)
    assert.equal(ui.voiceMemory(), false)
    await change('voice', true)
    assert.equal(ui.voiceMemory(), true)
    assert.deepEqual(writes, [{ action: 'settings', sessionStamp: 'current', voiceMemory: true }])
    await change('habits', false)
    assert.equal(ui.get('habits').checked, true)
    assert.equal(writes.length, 1)
    await change('habits', false)
    assert.equal(data.habitLearning, false)
    assert.equal(ui.get('habits').checked, false)
    assert.equal(data.autoRemember, true)
    data.isAdmin = true
    await ui.load()
    assert.equal(ui.get('family-settings').hidden, false)
    assert.equal(ui.get('household').disabled, false)
    await change('household', true)
    assert.equal(ui.get('error').textContent, '没有权限。')
    assert.equal(ui.get('household').checked, false)
    ui.reset()
    assert.equal(ui.get('family-settings').hidden, true)
    assert.equal(ui.get('voice').checked, false)
    assert.equal(ui.get('settings-summary').textContent, '')
})

test('only admins see daemon readiness and household learning stays selectable while the daemon is unavailable', async () => {
    const data = {
        sessionStamp: 'current', memberAvailable: true, isAdmin: true, memories: [],
        householdLearning: false, householdLearningConfigured: false, householdLearningReady: false,
    }
    const ui = fixture(async (_url, options) => {
        if (!options) return { ...data }
        assert.deepEqual(JSON.parse(options.body), { action: 'settings', sessionStamp: 'current', householdLearning: true })
        data.householdLearning = true
        return { ok: true }
    })
    const summary = ui.get('settings-summary')
    const status = ui.get('household-status')
    const toggle = ui.get('household')
    await ui.load()
    assert.match(summary.textContent, /家庭习惯已关闭/)
    assert.match(status.textContent, /HOUSEHOLD_HA_DAEMON_TOKEN.*重启看板/)
    assert.equal(toggle.disabled, false)
    toggle.checked = true
    toggle.dispatchEvent(new Event('change'))
    await setImmediate()
    assert.equal(toggle.checked, true)
    assert.match(summary.textContent, /家庭习惯待配置/)

    data.householdLearningConfigured = true
    await ui.load()
    assert.match(status.textContent, /等待后台连接或设备快照/)
    assert.doesNotMatch(summary.textContent, /家庭习惯学习中/)
    assert.equal(toggle.disabled, false)
    data.householdLearningReady = true
    await ui.load()
    assert.match(status.textContent, /后台巡检已就绪/)
    assert.match(summary.textContent, /家庭习惯学习中/)

    data.isAdmin = false
    await ui.load()
    assert.equal(status.textContent, '')
    assert.doesNotMatch(summary.textContent, /家庭习惯/)
    assert.equal(ui.get('family-settings').hidden, true)
})

test('habit candidates show observation count, latest time and confidence, and confirmation shares only on approval', async t => {
    const habit = {
        id: 'h1', key: '睡前湿度', value: '工作日睡前常设为 55%', source: 'habit',
        scope: 'household', category: 'habit', status: 'pending', editable: true, importance: 3,
        evidenceCount: 5, lastSeenAt: '周五 21:00', confidence: 0.83, createdAt: '周三 21:00',
    }
    const voice = { ...habit, id: 'v1', key: '水温', source: 'voice', category: 'preference', scope: 'personal' }
    const decisions = [false, true]
    globalThis.confirm = () => decisions.shift()
    t.after(() => { delete globalThis.confirm })
    const writes = []
    const ui = fixture(async (_url, options) => {
        if (!options) return { sessionStamp: 'current', memberAvailable: true, isAdmin: true, memories: [voice, habit] }
        writes.push(JSON.parse(options.body))
        habit.status = 'confirmed'
        return { ok: true }
    })
    await ui.load()
    ui.input('category', 'habit')
    assert.equal(ui.list.children.length, 1)
    const metadata = ui.list.children[0].children[3].children.map(child => child.textContent)
    for (const text of ['习惯学习', '已观察 5 次', '最近一次 周五 21:00', '可信度 83%']) assert.ok(metadata.includes(text))
    await ui.action('确认')
    assert.equal(writes.length, 0)
    await ui.action('确认')
    assert.deepEqual(writes, [{ action: 'confirm', id: 'h1', sessionStamp: 'current' }])
    ui.input('category', '')
    ui.input('search', '实时通话')
    assert.equal(ui.list.children.length, 1)
    assert.equal(ui.list.children[0].children[1].textContent, '水温')
})

test('ignored habits stay dismissed and version 1 backups restore only portable candidate fields', async t => {
    const { ui, owner } = live(t, { habitClock: () => new Date('2026-12-09T23:00:00+08:00') })
    globalThis.confirm = () => true
    t.after(() => { delete globalThis.confirm })
    for (const day of ['07', '08', '09']) {
        owner.observe({
            source: 'dashboard', room: '书房', deviceName: '除湿机', entityId: 'humidifier.study',
            domain: 'humidifier', service: 'set_humidity', params: { humidity: 55 },
            outcomeStatus: 'updated', createdAt: '2026-12-' + day + 'T22:15:00+08:00',
        })
    }
    await ui.load()
    ui.tabs[1].click()
    ui.input('category', 'habit')
    const [habit] = owner.list().memories
    assert.equal(habit.evidenceCount, 3)
    await ui.action('忽略')
    assert.equal(ui.list.children.length, 0)
    assert.equal(ui.tabs[1].hidden, true)
    assert.equal(owner.list().memories.length, 0)

    const backup = JSON.stringify({ version: 1, voiceMemory: true, memories: [habit] })
    ui.get('file').files = [{ size: backup.length, text: async () => backup }]
    ui.get('file').dispatchEvent(new Event('change'))
    await setImmediate()
    const [restored] = owner.list().memories
    assert.equal(ui.tabs[1].hidden, false)
    assert.equal(restored.category, 'habit')
    assert.equal(restored.status, 'pending')
    assert.equal(restored.source, 'import')
    assert.equal(restored.evidenceCount, undefined)
    assert.notEqual(restored.id, habit.id)
    assert.equal(ui.voiceMemory(), false)
})
