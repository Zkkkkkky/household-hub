import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createPersona } from './public/persona.js'

const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8')
const defaults = {
    name: '小满', greeting: '小满在！今天先关心你，还是先关心家里的电器？', soul: '闲聊时健谈一些，办正事先说结果。',
}

class Node extends EventTarget {
    hidden = false
    value = ''
    focus() { this.focused = true }
    click() { this.dispatchEvent(new Event('click')) }
    input(value) {
        this.value = value
        this.dispatchEvent(new Event('input'))
    }
    showModal() { this.open = true }
    close() { this.open = false }
}

function fixture({ request, profile } = {}) {
    const nodes = new Map()
    const byId = id => {
        assert.ok(html.includes('id="' + id + '"'), id)
        if (!nodes.has(id)) nodes.set(id, new Node())
        return nodes.get(id)
    }
    const get = key => byId('persona-' + key)
    let stamp = 'session'
    const data = { sessionStamp: stamp, isAdmin: true, version: 'old', defaults, ...defaults, ...profile }
    const writes = []
    const saved = []
    const panel = createPersona({
        byId, sessionStamp: () => stamp,
        onExpired() { stamp = null; panel.reset() },
        onSaved(next) { saved.push(next) },
        async jsonRequest(url, options) {
            assert.equal(url, '/api/persona')
            if (options) {
                assert.equal(options.method, 'POST')
                assert.equal(options.headers['Content-Type'], 'application/json')
                writes.push(JSON.parse(options.body))
            }
            if (request) return request(data, options)
            return options ? { ...data, ...writes.at(-1), version: 'new' } : data
        },
    })
    panel.render(data)
    async function click(key) { get(key).click(); await setImmediate() }
    return { ...panel, data, byId, get, writes, saved, click, switchLogin() { stamp = 'changed'; panel.reset() } }
}

test('admin can preview, rename and save the current version without changing earlier messages', async () => {
    const ui = fixture()
    await ui.click('open')
    assert.equal(ui.get('dialog').open, true)
    assert.equal(ui.get('save').disabled, true)
    assert.equal(ui.get('soul').readOnly, false)
    ui.get('name').input('')
    ui.get('name').input('小淘')
    const greeting = '小淘' + defaults.greeting.slice(2)
    assert.equal(ui.get('preview-name').textContent, '小淘')
    assert.equal(ui.get('preview-greeting').textContent, greeting)
    assert.equal(ui.byId('agent-title').textContent, '小满')
    assert.equal(ui.writes.length, 0)
    await ui.click('save')
    assert.deepEqual(ui.writes, [{ sessionStamp: 'session', version: 'old', name: '小淘', greeting, soul: defaults.soul }])
    assert.deepEqual(ui.saved, [{ name: '小淘', greeting }])
    assert.equal(ui.byId('agent-intro').textContent, greeting)
    assert.equal(ui.get('save').disabled, true)
    ui.get('greeting').input('今天想聊什么？')
    ui.get('name').input('小米')
    assert.equal(ui.get('preview-greeting').textContent, '今天想聊什么？')
    await ui.click('save')
    assert.equal(ui.writes[1].version, 'new')
})

test('playful defaults are a draft until saved and cancelling leaves the current identity alone', async t => {
    const ui = fixture({ profile: { name: '大白', greeting: '你好', soul: '沉稳' } })
    await ui.click('open')
    await ui.click('defaults')
    assert.equal(ui.get('preview-name').textContent, '小满')
    assert.equal(ui.get('soul').value, defaults.soul)
    assert.match(ui.get('status').textContent, /保存后/)
    const prior = globalThis.confirm
    t.after(() => { globalThis.confirm = prior })
    globalThis.confirm = () => false
    ui.get('dialog').dispatchEvent(new Event('cancel', { cancelable: true }))
    assert.equal(ui.get('dialog').open, true)
    globalThis.confirm = () => true
    await ui.click('close')
    assert.equal(ui.get('dialog').open, false)
    assert.equal(ui.byId('agent-title').textContent, '大白')
    assert.deepEqual(ui.writes, [])
})

test('read-only users see warnings and literal previews but cannot save or restore', async () => {
    const ui = fixture({ profile: { isAdmin: false, warning: '检查文件', greeting: '<b>你好</b>' } })
    await ui.click('open')
    assert.equal(ui.get('preview-greeting').textContent, '<b>你好</b>')
    assert.equal(ui.get('actions').hidden, true)
    assert.equal(ui.get('warning').textContent, '检查文件')
    for (const key of ['name', 'greeting', 'soul']) assert.equal(ui.get(key).readOnly, true)
    ui.get('name').input('另一个名字')
    await ui.click('defaults')
    await ui.click('save')
    assert.deepEqual(ui.writes, [])
    await ui.click('frequency')
    assert.equal(ui.byId('proactive-frequency').focused, true)
})

test('validation, conflicts, reload and permission loss never silently overwrite edits', async t => {
    const prior = globalThis.confirm
    t.after(() => { globalThis.confirm = prior })
    globalThis.confirm = () => true
    let status = 409
    const ui = fixture({ request(data, options) {
        if (options) throw Object.assign(new Error('失去权限'), { status })
        return { ...data }
    } })
    await ui.click('open')
    for (const [key, text] of [['name', '·'], ['name', '长'.repeat(17)], ['greeting', '两\n行'], ['soul', ' ']]) {
        ui.get(key).input(text)
        await ui.click('save')
        assert.equal(ui.get('error').hidden, false)
        ui.get(key).input(defaults[key])
    }
    assert.equal(ui.writes.length, 0)
    ui.get('soul').input('多讲点故事')
    await ui.click('save')
    assert.equal(ui.get('soul').value, '多讲点故事')
    assert.match(ui.get('error').textContent, /别处更新/)
    assert.equal(ui.get('save').disabled, true)
    assert.equal(ui.get('reload').hidden, false)
    ui.data.soul = '更新后的口吻'
    await ui.click('reload')
    assert.equal(ui.get('soul').value, ui.data.soul)
    ui.get('soul').input('再试一次')
    status = 403
    await ui.click('save')
    assert.equal(ui.get('actions').hidden, true)
    assert.equal(ui.get('soul').readOnly, true)
})

test('mismatched, expired and delayed replies never render data into a switched account', async () => {
    for (const request of [data => ({ ...data, sessionStamp: 'different' }),
        () => { throw Object.assign(new Error(), { status: 401 }) }]) {
        const ui = fixture({ request })
        await ui.click('open')
        assert.equal(ui.get('dialog').open, false)
        assert.equal(ui.get('open').hidden, true)
        assert.equal(ui.get('soul').value, '')
    }
    const pending = Promise.withResolvers()
    const ui = fixture({ request: (data, options) => options ? pending.promise : data })
    await ui.click('open')
    ui.get('name').input('小淘')
    await ui.click('save')
    ui.switchLogin()
    pending.resolve(ui.data)
    await setImmediate()
    assert.equal(ui.get('dialog').open, false)
    assert.equal(ui.get('soul').value, '')
    assert.equal(ui.byId('agent-title').textContent, '管家对话')
    assert.deepEqual(ui.saved, [])
})
