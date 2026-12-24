import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createChildActivity } from './public/child-activity.js'

const markup = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8')
const observed = { at: '2026-01-01T12:34:00.000Z', text: '小朋友在搭积木。', error: false }

function ui(options = {}) {
    const nodes = new Map()
    function byId(id) {
        assert.ok(markup.includes('id="' + id + '"'), 'missing ' + id)
        if (!nodes.has(id)) nodes.set(id, Object.assign(new EventTarget(), {
            hidden: true, textContent: '', toggleAttribute() {}, focus() {},
        }))
        return nodes.get(id)
    }
    const requests = [], asks = []
    const app = {
        login: {
            authenticated: true, sessionStamp: 'local', tplinkCamera: true, tplinkVision: true,
            agentConfigured: true, agentCamera: 'read', visionConfigured: true,
            childActivity: {
                sessionStamp: 'local', mode: 'ask-auto', minutes: 5,
                configured: true, enabled: false, last: null, ...options,
            },
        },
        busy: false, asks, requests, managed: 0, expired: 0,
        node: name => byId('child-' + name),
        click(name) { this.node(name).dispatchEvent(new Event('click')) },
    }
    const panel = createChildActivity({
        byId, session: () => app.login, busy: () => app.busy,
        ask: message => asks.push(message), manage: () => app.managed++,
        onUnavailable() { app.login.tplinkCamera = false; delete app.login.childActivity; panel.render() },
        onVisionDenied() { app.login.tplinkVision = false; delete app.login.childActivity; panel.render() },
        onExpired() { app.expired++ },
        jsonRequest(path, options) {
            assert.equal(path, '/api/direct/tplink/activity')
            const input = options && JSON.parse(options.body)
            requests.push({ method: options?.method || 'GET', input })
            if (app.response) return app.response()
            return { ...app.login.childActivity, enabled: input?.enabled ?? false, last: null }
        },
    })
    panel.render()
    return Object.assign(app, panel)
}

test('manual inspection works directly for a current local login and sends one ordinary chat question', () => {
    const app = ui({ mode: 'manual' })
    assert.equal(app.node('toggle').hidden, true)
    assert.match(app.node('privacy').textContent, /千问.*观察文字.*对话模型.*计费/)
    app.click('ask')
    app.busy = true
    app.click('ask')
    app.busy = false
    app.click('manage')
    assert.equal(app.managed, 1)
    assert.equal(app.node('activity').hidden, false)
    assert.match(app.node('chat-text').textContent, /对照摄像头.*千问/)
    app.login.tplinkCamera = false
    app.render()
    assert.equal(app.node('activity').hidden, true)
    app.click('ask')
    app.login.remote = true
    app.login.tplinkCamera = true
    app.render()
    app.click('ask')
    assert.equal(app.node('chat').hidden, true)
    assert.deepEqual(app.asks, ['请看看 TP-LINK 双摄，小朋友在做什么？'])
    assert.deepEqual(app.requests, [])
})

test('manual camera follow-ups show the session duration without changing the automatic watch', () => {
    const app = ui({ minutes: 7 })
    app.login.visionMinutes = 3
    app.render()
    assert.match(app.node('privacy').textContent, /千问.*观察文字.*当前对话模型.*计费.*不保存图片.*会话.*内存.*3 分钟.*追问/)
    assert.match(app.node('chat-text').textContent, /对照摄像头.*3 分钟.*追问/)
    app.click('toggle')
    assert.match(app.node('consent-copy').textContent, /每 7 分钟/)
    assert.doesNotMatch(app.node('consent-copy').textContent, /3 分钟|对话模型/)
    assert.deepEqual(app.requests, [])
    app.click('cancel')
    for (const minutes of [undefined, 0, -1, 2.5, '3']) {
        app.login.visionMinutes = minutes
        app.render()
        assert.match(app.node('privacy').textContent, /对话模型.*不保留观察摘要/)
        assert.doesNotMatch(app.node('chat-text').textContent, /追问/)
        assert.equal(app.node('ask').disabled, false)
    }
    app.login.visionMinutes = 3
    app.login.remote = true
    app.render()
    assert.equal(app.node('chat-text').textContent, '')
    assert.equal(app.node('activity').hidden, true)
})

test('camera tool and model permissions gate chat while existing reminders remain independent', () => {
    for (const overrides of [{ agentConfigured: false }, { visionConfigured: false }, { agentCamera: 'off' }, { agentCamera: 'unknown' }]) {
        const app = ui({ enabled: true, last: observed })
        Object.assign(app.login, overrides)
        app.render()
        app.click('ask')
        assert.deepEqual(app.asks, [])
        assert.equal(app.node('ask').disabled, true)
        assert.equal(app.node('chat').hidden, false)
        assert.equal(app.node('stop').disabled, false)
        assert.match(app.node('chat-text').textContent, /搭积木/)
    }
})

test('automatic monitoring requires specific consent, shows the interval, and can be stopped from chat', async () => {
    const app = ui({ minutes: 7 })
    app.click('confirm')
    app.click('toggle')
    assert.equal(app.node('consent').hidden, false)
    assert.match(app.node('consent-copy').textContent, /7 分钟.*千问.*计费.*关闭页面.*登录过期/)
    app.click('cancel')
    app.click('confirm')
    assert.deepEqual(app.requests, [])
    app.click('toggle')
    app.click('confirm')
    app.click('confirm')
    await setImmediate()
    assert.deepEqual(app.requests, [
        { method: 'POST', input: { sessionStamp: 'local', enabled: true, confirmed: true } },
    ])
    assert.equal(app.node('stop').hidden, false)
    assert.match(app.node('frequency').textContent, /7 分钟/)
    app.accept({ ...app.login.childActivity, last: observed })
    for (const id of ['latest', 'chat-text']) assert.match(app.node(id).textContent, /\d\d:\d\d.*搭积木/)
    app.click('stop')
    await setImmediate()
    assert.equal(app.requests[1].input.enabled, false)
    assert.equal(app.node('stop').hidden, true)
    assert.equal(app.node('latest').textContent, '')
})

test('wrong-session events and delayed refreshes cannot overwrite a newer alert or a removed camera', async () => {
    const app = ui({ enabled: true })
    const current = app.login.childActivity
    const deferred = Promise.withResolvers()
    app.response = () => deferred.promise
    const reading = app.refresh()
    app.accept({ ...current, last: observed })
    app.accept({ ...current, sessionStamp: 'other', last: null })
    deferred.resolve(current)
    await reading
    assert.match(app.node('chat-text').textContent, /搭积木/)
    app.accept({ ...current, tplinkCamera: false })
    app.accept({ ...current, last: observed })
    assert.equal(app.node('latest').textContent, '')
    assert.doesNotMatch(app.node('chat-text').textContent, /搭积木/)
    assert.equal(app.login.childActivity, undefined)
    app.login = null
    app.render()
    assert.equal(app.node('chat-text').textContent, '')
    assert.equal(app.node('chat').hidden, true)
})

test('automatic failure remains visible after stop, while failed authorization clears the local summary', async () => {
    const app = ui({ last: { ...observed, text: '检查失败，提醒已停止。', error: true } })
    assert.match(app.node('chat-text').textContent, /识别提示.*已停止/)
    app.response = async () => { throw Object.assign(new Error(), { status: 403 }) }
    await app.refresh()
    assert.equal(app.login.tplinkCamera, true)
    assert.equal(app.login.tplinkVision, false)
    assert.equal(app.node('latest').textContent, '')
})

test('a vision revocation hides the watch, drops private results and keeps the preview grant', async () => {
    const app = ui({ enabled: true, last: observed })
    const previous = app.login.childActivity
    app.accept({ sessionStamp: app.login.sessionStamp, tplinkVision: false })
    app.accept(previous)
    app.click('ask')
    await app.refresh()
    assert.equal(app.login.tplinkCamera, true)
    assert.equal(app.node('activity').hidden, true)
    assert.equal(app.node('latest').textContent, '')
    assert.equal(app.node('chat-text').textContent, '')
    assert.deepEqual(app.requests, [])
    assert.deepEqual(app.asks, [])
})

test('a status read begun before confirmation cannot mask the outcome when the event stream is offline', async () => {
    const app = ui()
    const previous = app.login.childActivity
    const read = Promise.withResolvers()
    const write = Promise.withResolvers()
    app.response = () => read.promise
    const pending = app.refresh()
    app.response = () => write.promise
    app.click('toggle')
    app.click('confirm')
    read.resolve({ ...previous })
    await pending
    write.resolve({ ...previous, enabled: true })
    await setImmediate()
    assert.equal(app.node('stop').hidden, false)
    assert.match(app.node('toggle').textContent, /停止/)
})
