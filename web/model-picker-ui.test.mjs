import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createModelPicker } from './public/model-picker.js'

const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8')
const app = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8')
const base = {
    agentProvider: 'deepseek', agentModel: 'saved-flash', agentConfigured: true,
    agentOverride: false, callModel: 'saved-flash', omniConfigured: true,
}
const switched = {
    agentProvider: 'openai', agentModel: 'gpt-test', agentConfigured: true,
    agentOverride: true, callModel: 'gpt-test', omniConfigured: true,
}

class Control extends EventTarget {
    dataset = {}
    classList = { toggle: (name, value) => { this[name] = value } }
    replaceChildren(...nodes) { this.options = nodes }
    change(value) {
        this.value = value
        this.dispatchEvent(new Event('change'))
    }
    focus() { this.focused = true }
    showModal() { this.open = true }
    close() { this.open = false; this.dispatchEvent(new Event('close')) }
    submit() { this.dispatchEvent(new Event('submit')) }
    click() { this.dispatchEvent(new Event('click')) }
}

function setup(request, extra) {
    const nodes = new Map()
    const byId = id => {
        assert.ok(html.includes('id="' + id + '"'), id)
        if (!nodes.has(id)) nodes.set(id, new Control())
        return nodes.get(id)
    }
    const session = {
        authenticated: true, sessionStamp: 'test-login', ...base, ...extra,
        agentDefault: { provider: 'deepseek', model: 'saved-flash' },
        agentChoices: [
            { id: 'deepseek', name: 'DeepSeek', configured: true, model: 'saved-flash', models: ['saved-flash', 'pro'] },
            { id: 'openai', name: 'OpenAI', configured: true, model: 'gpt-test', models: ['gpt-test', 'more'] },
            { id: 'custom', name: '自定义接口', configured: false, model: '', models: [] },
        ],
    }
    const state = { session, busy: false, expired: false }
    const panel = createModelPicker({
        byId, getSession: () => state.session, busy: () => state.busy, jsonRequest: request,
        element: (_tag, _class, textContent) => ({ textContent }),
        onChange: () => panel.render(), onExpired: () => { state.expired = true },
    })
    return { panel, state, session, settings: byId('chat-settings'), get: id => byId('model-' + id) }
}

test('chat header opens the provider and version directly on web and Android without making a selection', () => {
    for (const appSession of [false, true]) {
        const { get, settings, state, panel } = setup(() => assert.fail('unexpected request'), { appSession })
        assert.equal(get('open').hidden, false)
        settings.scrollTop = 500
        get('open').click()
        assert.equal(settings.open, true)
        assert.equal(settings.scrollTop, 0)
        assert.equal(get('picker').open, true)
        assert.equal(get('provider').focused, true)
        get('provider').change('openai')
        settings.close()
        assert.equal(get('picker').open, false)
        assert.equal(get('provider').value, 'deepseek')
        state.busy = true
        get('open').click()
        assert.equal(get('picker').open, true)
        assert.equal(get('provider').disabled, true)
        settings.close()
        state.session.remote = true
        panel.render()
        assert.equal(get('open').hidden, true)
        get('open').click()
        assert.equal(settings.open, false)
    }
})

test('browser and Android sessions select a configured provider, edit the version and restore the computer default', async () => {
    for (const appSession of [false, true]) {
        const requests = []
        const ui = setup(async (path, options) => {
            assert.equal(path, '/api/chat/model')
            assert.equal(options.method, 'POST')
            const body = JSON.parse(options.body)
            requests.push(body)
            return body.provider ? { ...switched, agentModel: body.model, callModel: body.model } : base
        }, { appSession })
        const { get, session } = ui
        assert.equal(get('current').textContent, 'DeepSeek · saved-flash')
        assert.equal(get('provider').options[2].disabled, true)
        assert.equal(get('setup').hidden, false)
        assert.equal(get('reset').disabled, true)
        get('provider').change('custom')
        get('form').submit()
        assert.equal(requests.length, 0)
        get('provider').change('openai')
        assert.deepEqual(get('version').options.map(row => row.value), ['gpt-test', 'more', ''])
        get('version').change('more')
        get('form').submit()
        await setImmediate()
        assert.equal(session.agentModel, 'more')
        assert.equal(get('current').textContent, 'OpenAI · more')
        get('version').change('')
        assert.equal(get('custom').focused, true)
        assert.equal(get('apply').disabled, true)
        get('custom').value = 'org/model-test:2'
        get('custom').dispatchEvent(new Event('input'))
        get('form').submit()
        await setImmediate()
        assert.equal(session.callModel, 'org/model-test:2')
        get('reset').click()
        await setImmediate()
        assert.equal(get('reset').disabled, true)
        assert.equal(session.agentModel, 'saved-flash')
        assert.deepEqual(requests, [
            { sessionStamp: 'test-login', provider: 'openai', model: 'more' },
            { sessionStamp: 'test-login', provider: 'openai', model: 'org/model-test:2' },
            { sessionStamp: 'test-login', provider: '', model: '' },
        ])
    }
})

test('busy dialog and duplicate clicks cannot change model, a rejected request preserves the live selection', async () => {
    const response = Promise.withResolvers()
    let calls = 0
    const { get, state, panel, session } = setup(() => { calls++; return response.promise })
    get('provider').change('openai')
    state.busy = true
    panel.render()
    get('form').submit()
    assert.equal(calls, 0)
    assert.equal(get('provider').disabled, true)
    state.busy = false
    panel.render()
    get('form').submit()
    get('form').submit()
    assert.equal(calls, 1)
    assert.equal(panel.saving, true)
    response.reject(Object.assign(new Error('模型 ID 无效'), { status: 400 }))
    await setImmediate()
    assert.equal(get('status').textContent, '模型 ID 无效')
    assert.equal(get('apply').disabled, false)
    assert.equal(session.agentProvider, 'deepseek')
})

test('resumed sessions and other tabs use server updates without accepting late responses from older views', async () => {
    const response = Promise.withResolvers()
    const { get, session, state, panel } = setup(() => response.promise, switched)
    assert.equal(get('current').textContent, 'OpenAI · gpt-test')
    const older = panel.revision
    assert.equal(panel.sync({ ...base, sessionStamp: 'other' }), undefined)
    assert.equal(panel.sync({ ...base, sessionStamp: 'test-login' }), true)
    assert.equal(panel.sync(switched, older), undefined)
    assert.equal(get('provider').value, 'deepseek')
    get('provider').change('openai')
    get('form').submit()
    state.session = { ...session, sessionStamp: 'second' }
    panel.render()
    response.resolve(switched)
    await setImmediate()
    assert.equal(get('picker').hidden, true)
    assert.equal(state.session.agentProvider, 'deepseek')
    assert.equal(session.agentProvider, 'deepseek')
})

test('an unconfigured default may switch to an available profile and reset without retaining its call model', async () => {
    const off = { agentProvider: undefined, agentModel: undefined, agentConfigured: false, agentOverride: false, omniConfigured: false }
    const replies = [switched, off]
    const { get, state } = setup(() => replies.shift(), off)
    assert.equal(get('current').textContent, '未配置')
    get('provider').change('openai')
    get('form').submit()
    await setImmediate()
    assert.equal(state.session.omniConfigured, true)
    assert.equal(state.session.agentModel, 'gpt-test')
    get('reset').click()
    await setImmediate()
    assert.equal(state.session.omniConfigured, false)
    assert.equal(state.session.callModel, undefined)
    assert.equal(get('current').textContent, '未配置')
})

test('session expiry and unconfirmed responses do not display a successful switch', async () => {
    for (const result of [null, { status: 401 }, { status: 423 }]) {
        const { state, get } = setup(async () => {
            if (result) throw result
            return null
        })
        get('provider').change('openai')
        get('form').submit()
        await setImmediate()
        assert.equal(state.expired, Boolean(result))
        assert.equal(state.session.agentModel, base.agentModel)
        if (!result) assert.match(get('status').textContent, /未能确认/)
    }
})

test('only signed-in local sessions granted a model list can load the picker, with server events bound to the login', () => {
    assert.match(app, /authenticated && !state\.session\.remote && state\.session\.agentChoices\?\.length/)
    assert.match(app, /session\.agentChoices = profile\.agentChoices/)
    assert.match(app, /'model-changed'[\s\S]*?update\?\.sessionStamp === getSessionStamp\(\)/)
    assert.match(html, /<details id="model-picker" hidden>/)
})
