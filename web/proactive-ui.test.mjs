import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createProactive } from './public/proactive.js'

class Node extends EventTarget {
    children = []
    dataset = {}
    value = ''
    append(...nodes) { this.children.push(...nodes) }
    replaceChildren(...nodes) { this.children = nodes }
    getAttribute(name) { return this[name] }
    setAttribute(name, value) { this[name] = value }
    click() { this.dispatchEvent(new Event('click')) }
    showModal() { this.open = true }
    close() { this.open = false }
    find(text) {
        if (this.textContent === text) return this
        for (const child of this.children) {
            const found = child.find(text)
            if (found) return found
        }
    }
}

const sample = () => ({
    sessionStamp: 'current', frequency: 'normal', snapshotAvailable: true,
    suggestions: [
        { id: 'adjust', kind: 'preference', title: '亮度建议', detail: '当前亮度 80%', applyLabel: '亮度调至 65%', notify: true },
        { id: 'schedule', kind: 'automation', title: '晚间湿度', detail: '连续三天', applyLabel: '调整目标湿度',
            schedule: { days: [1, 2], time: '22:00' } },
    ],
    reports: {
        daily: { period: '今天', title: '家庭简报', summary: '状态摘要', lines: ['暂未发现异常'] },
        weekly: { period: '近七天', title: '使用情况', summary: '操作统计', lines: ['本周 3 次操作'] },
    },
})

function fixture(request) {
    const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8')
    const nodes = new Map()
    const byId = id => {
        assert.ok(html.includes('id="' + id + '"'), id)
        if (!nodes.has(id)) nodes.set(id, new Node())
        return nodes.get(id)
    }
    const get = id => byId('proactive-' + id)
    const data = sample()
    const actions = []
    let applied = 0
    let expired = 0
    const panel = createProactive({
        byId, element: (tag, className, textContent) => Object.assign(new Node(), { tag, className, textContent }),
        sessionStamp: () => 'current',
        onExpired() {
            expired++
            panel.reset()
        },
        onApplied: () => applied++,
        async jsonRequest(url, options) {
            assert.equal(url, '/api/proactive')
            if (request) return request(options)
            if (!options) return structuredClone(data)
            assert.equal(options.method, 'POST')
            assert.equal(options.headers['Content-Type'], 'application/json')
            const action = JSON.parse(options.body)
            actions.push(action)
            if (action.action === 'settings') data.frequency = action.frequency
            return { ok: true, message: '已更新。', sessionStamp: data.sessionStamp }
        },
    })
    return {
        ...panel, get, data, actions, applied: () => applied, expired: () => expired,
        async click(label) {
            const target = get('list').find(label)
            assert.ok(target, label)
            assert.equal(target.tag, 'button')
            target.click()
            await setImmediate()
        },
    }
}

test('suggestion badges, reports, offline and empty states can be read without launching an action', async () => {
    const ui = fixture()
    await ui.load()
    assert.equal(ui.get('count').textContent, '2')
    assert.equal(ui.get('preview').textContent, '亮度建议')
    assert.equal(ui.get('dot').hidden, false)
    ui.get('open').click()
    assert.equal(ui.get('dialog').open, true)
    assert.equal(ui.get('dot').hidden, true)
    ui.get('daily').click()
    assert.equal(ui.get('list').hidden, true)
    assert.ok(ui.get('report').find('暂未发现异常'))
    ui.get('weekly').click()
    assert.ok(ui.get('report').find('本周 3 次操作'))
    ui.get('suggestions').click()
    ui.data.suggestions = []
    await ui.load()
    assert.match(ui.get('hint').textContent, /暂无新建议/)
    ui.data.snapshotAvailable = false
    await ui.load()
    assert.match(ui.get('hint').textContent, /设备状态/)
    ui.get('close').click()
    assert.equal(ui.get('dialog').open, false)
    assert.deepEqual(ui.actions, [])
})

test('frequency and feedback only submit the scoped action and suggestions can be turned off independently of reports', async () => {
    const ui = fixture()
    await ui.load()
    for (const [index, label] of ['有用', '少提醒', '今天忽略'].entries()) {
        await ui.click(label)
        assert.deepEqual(ui.actions.at(-1), { sessionStamp: 'current', action: ['helpful', 'less', 'dismiss'][index], id: 'adjust' })
    }
    for (const frequency of ['less', 'off', 'normal']) {
        const field = ui.get('frequency')
        field.value = frequency
        field.dispatchEvent(new Event('change'))
        await setImmediate()
        assert.deepEqual(ui.actions.at(-1), { sessionStamp: 'current', action: 'settings', frequency })
        assert.equal(ui.get('list').children.length, frequency === 'off' ? 0 : 2)
        if (frequency === 'off') {
            assert.match(ui.get('hint').textContent, /已关闭建议/)
            ui.get('daily').click()
            assert.ok(ui.get('report').find('家庭简报'))
        }
    }
    assert.equal(ui.applied(), 0)
})

test('immediate operations require confirmation and never supply raw device parameters from the browser', async t => {
    const ui = fixture()
    await ui.load()
    const previous = globalThis.confirm
    t.after(() => { globalThis.confirm = previous })
    globalThis.confirm = t.mock.fn(() => false)
    await ui.click('亮度调至 65%')
    assert.equal(ui.applied(), 0)
    assert.equal(ui.actions.length, 0)
    assert.match(globalThis.confirm.mock.calls[0].arguments[0], /亮度调至 65%/)
    globalThis.confirm = () => true
    await ui.click('亮度调至 65%')
    assert.deepEqual(ui.actions, [{ sessionStamp: 'current', action: 'apply', id: 'adjust' }])
    assert.equal(ui.applied(), 1)
})

test('automation drafts survive refresh, reject empty days or invalid time and require confirmation of shared visibility', async t => {
    const ui = fixture()
    await ui.load()
    const previous = globalThis.confirm
    t.after(() => { globalThis.confirm = previous })
    globalThis.confirm = t.mock.fn(() => false)
    const list = ui.get('list')
    const input = list.find('北京时间').children[0]
    const editor = list.children[1].children.find(node => node.tag === 'details')
    assert.equal(list.find('调整目标湿度').tag, 'strong')
    editor.open = true
    input.value = '19:10'
    await ui.click('周一')
    await ui.click('周二')
    await ui.click('创建定时确认')
    assert.match(ui.get('error').textContent, /至少选择一天/)
    await ui.click('周日')
    ui.data.suggestions[1].notify = true
    await ui.load()
    assert.equal(list.find('北京时间').children[0].value, '19:10')
    assert.equal(list.find('周日').getAttribute('aria-pressed'), 'true')
    assert.equal(editor.open, true)
    input.value = '24:02'
    await ui.click('创建定时确认')
    assert.match(ui.get('error').textContent, /时分/)
    assert.equal(globalThis.confirm.mock.callCount(), 0)
    input.value = '19:10'
    await ui.click('创建定时确认')
    assert.match(globalThis.confirm.mock.calls[0].arguments[0], /全家可见.*\n周日 19:10.*\n调整目标湿度.*\n.*批准/)
    assert.equal(ui.actions.length, 0)
    globalThis.confirm = () => true
    await ui.click('创建定时确认')
    assert.deepEqual(ui.actions, [{ sessionStamp: 'current', action: 'schedule', id: 'schedule', days: [0], time: '19:10' }])
    assert.equal(ui.applied(), 0)
})

test('logout, a different login and failed requests clear private suggestions and invalidate outstanding responses', async () => {
    for (const reply of [new Error('offline'), { ...sample(), sessionStamp: 'other' }, Object.assign(new Error('login'), { status: 401 }), null]) {
        const pending = Promise.withResolvers()
        let first = true
        const ui = fixture(async () => {
            if (first) { first = false; return sample() }
            if (reply instanceof Error) throw reply
            return reply || pending.promise
        })
        await ui.load()
        ui.get('open').click()
        ui.get('daily').click()
        const refresh = ui.load()
        if (!reply) {
            ui.reset()
            pending.resolve(sample())
        }
        await refresh
        assert.equal(ui.get('list').children.length, 0)
        assert.equal(ui.get('report').children.length, 0)
        assert.equal(ui.get('dot').hidden, true)
        assert.doesNotMatch(ui.get('preview').textContent, /亮度/)
        if (reply instanceof Error && !reply.status) assert.equal(ui.get('error').textContent, 'offline')
        else assert.equal(ui.get('dialog').open, false)
    }
})

test('a refresh failure cannot obscure a completed device request or leave the action available for a retry', async t => {
    let reads = 0
    const ui = fixture(async options => {
        if (options) return { ok: true, message: '指令已提交。', sessionStamp: 'current' }
        if (reads++) throw new Error('offline')
        return sample()
    })
    const previous = globalThis.confirm
    t.after(() => { globalThis.confirm = previous })
    globalThis.confirm = () => true
    await ui.load()
    await ui.click('亮度调至 65%')
    assert.equal(ui.get('status').textContent, '指令已提交。')
    assert.equal(ui.get('error').textContent, 'offline')
    assert.equal(ui.get('list').children.length, 0)
    assert.equal(ui.applied(), 1)
})

test('a stale GET cannot override feedback and a late POST cannot revive a logged out member', async () => {
    const delayed = Promise.withResolvers()
    const saving = Promise.withResolvers()
    let reads = 0
    let writes = 0
    const ui = fixture(async options => {
        if (!options) return reads++ ? delayed.promise : sample()
        writes++
        return saving.promise
    })
    await ui.load()
    const refresh = ui.load()
    await ui.click('今天忽略')
    await ui.click('今天忽略')
    assert.equal(writes, 1)
    delayed.resolve({ ...sample(), sessionStamp: 'other' })
    await refresh
    assert.equal(ui.expired(), 0)
    ui.reset()
    saving.resolve({ sessionStamp: 'current', message: '已更新。' })
    await setImmediate()
    assert.equal(ui.get('list').children.length, 0)
    assert.equal(ui.get('open').hidden, true)
    assert.equal(reads, 2)
})
