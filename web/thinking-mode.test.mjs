import assert from 'node:assert/strict'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { agentStatus } from './agent.mjs'

const dashboard = 'http://127.0.0.1:18765'
const provider = 'http://127.0.0.1:19876/chat/completions'
const ndjson = 'application/x-ndjson'

class DashboardResponse extends PassThrough {
    headers = new Headers()
    headersSent = false
    statusCode = 200

    setHeader(key, value) {
        this.headers.delete(key)
        for (const entry of Array.isArray(value) ? value : [value]) this.headers.append(key, entry)
    }

    writeHead(status, headers = {}) {
        this.statusCode = status
        for (const [key, value] of Object.entries(headers)) this.setHeader(key, value)
        this.flushHeaders()
        return this
    }

    flushHeaders() {
        this.headersSent = true
    }
}

async function dashboardRequests(t) {
    let serve
    const createServer = t.mock.method(http, 'createServer', (handler) => {
        serve = handler
        return Object.assign(new http.Server(), { listen() {} })
    })
    const signalListeners = ['SIGINT', 'SIGTERM'].map((signal) => [signal, new Set(process.listeners(signal))])
    syncBuiltinESMExports()
    try {
        await import('./server.mjs')
    } finally {
        createServer.mock.restore()
        syncBuiltinESMExports()
        for (const [signal, previous] of signalListeners) {
            for (const listener of process.listeners(signal)) {
                if (!previous.has(listener)) process.off(signal, listener)
            }
        }
    }

    return (url, { cookie, body, accept } = {}) => {
        const request = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
        request.url = url
        request.method = body ? 'POST' : 'GET'
        request.headers = { host: new URL(dashboard).host, origin: dashboard }
        if (cookie) request.headers.cookie = cookie
        if (body) request.headers['content-type'] = 'application/json'
        if (accept) request.headers.accept = accept

        const response = new DashboardResponse()
        const firstChunk = Promise.withResolvers()
        const complete = (async () => {
            let text = ''
            response.setEncoding('utf8')
            for await (const chunk of response) {
                text += chunk
                firstChunk.resolve(chunk)
            }
            firstChunk.resolve('')
            return { status: response.statusCode, headers: response.headers, text }
        })()
        serve(request, response)
        return { complete, firstChunk: firstChunk.promise }
    }
}

const registries = {
    get_states: [{ entity_id: 'humidifier.test', state: 'on', attributes: { current_humidity: 51 } }],
    'config/area_registry/list': [{ area_id: 'bedroom', name: '主卧' }],
    'config/device_registry/list': [{ id: 'test-device', name: '除湿机', area_id: 'bedroom' }],
    'config/entity_registry/list': [{ entity_id: 'humidifier.test', device_id: 'test-device' }],
}

class HomeAssistantSocket extends EventTarget {
    constructor(url) {
        super()
        assert.equal(url.href, 'ws://127.0.0.1:8123/api/websocket')
        this.queueMessage({ type: 'auth_required' })
    }

    queueMessage(message) {
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) })))
    }

    send(text) {
        const message = JSON.parse(text)
        if (message.type === 'auth') {
            assert.equal(message.access_token, 'mock-access')
            this.queueMessage({ type: 'auth_ok' })
            return
        }
        this.queueMessage({ type: 'result', id: message.id, success: true, result: registries[message.type] })
    }

    close() {}
}

function providerStream(initial, final = [], wait) {
    const encoder = new TextEncoder()
    const write = (controller, delta, finishReason = null) => {
        const event = { choices: [{ index: 0, delta, finish_reason: finishReason }] }
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
    }
    const stream = new ReadableStream({
        async start(controller) {
            for (const delta of initial) write(controller, delta)
            await wait
            if (final.length) write(controller, ...final)
            controller.enqueue(encoder.encode('data: [DONE]\n\n'))
            controller.close()
        },
    })
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
}

test('chat switches reasoning per message and streams it ahead of the device answer', { timeout: 10_000 }, async (t) => {
    const config = {
        HOUSEHOLD_PAGE_PORT: '18765',
        HOUSEHOLD_AGENT_BASE_URL: new URL(provider).origin,
        HOUSEHOLD_AGENT_API_KEY: 'sk-offline-reasoning',
        HOUSEHOLD_STATE_DB: ':memory:',
    }
    for (const [key, value] of Object.entries(config)) {
        const previous = process.env[key]
        process.env[key] = value
        t.after(() => {
            if (previous === undefined) delete process.env[key]
            else process.env[key] = previous
        })
    }
    assert.equal(agentStatus().agentConfigured, true)

    const requests = []
    const releaseToolCall = Promise.withResolvers()
    t.after(releaseToolCall.resolve)
    t.mock.method(globalThis, 'WebSocket', function mockSocket(url) {
        return new HomeAssistantSocket(url)
    })
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        if (url === 'http://127.0.0.1:8123/auth/token') {
            return Response.json({ access_token: 'mock-access', refresh_token: 'mock-refresh', expires_in: 3600 })
        }
        assert.equal(url, provider)
        requests.push(JSON.parse(options.body))
        switch (requests.length) {
            case 1:
                return providerStream([{ reasoning_content: '非思考模式不应展示' }], [{ content: '你好。' }, 'stop'])
            case 2:
                return providerStream([{ reasoning_content: '先查主卧' }, { reasoning_content: '的除湿机。' }], [{
                    tool_calls: [{ index: 0, id: 'call_device', type: 'function', function: {
                        name: 'read_home_device', arguments: '{"room":"主卧","device":"除湿机"}',
                    } }],
                }, 'tool_calls'], releaseToolCall.promise)
            case 3:
                return providerStream([{ reasoning_content: '设备返回了湿度。' }], [{ content: '主卧湿度 51%。' }, 'stop'])
            case 4:
                return providerStream([{ reasoning_content: '结合上一轮回答。' }], [{ content: '上一轮查询的是主卧。' }, 'stop'])
            case 5:
                return providerStream([{ reasoning_content: '关闭后不应展示' }], [{ content: '好的。' }, 'stop'])
            case 6:
                return providerStream([{ reasoning_content: '中途被截断。' }], [{}, 'length'])
            default:
                return Response.json({ error: { message: 'Mock provider unavailable' } }, { status: 401 })
        }
    })
    const send = await dashboardRequests(t)
    const login = await send('/auth/login').complete
    const state = new URL(login.headers.get('location')).searchParams.get('state')
    const attemptCookie = login.headers.getSetCookie()[0].split(';')[0]
    const callback = await send(`/auth/callback?state=${state}&code=stub`, { cookie: attemptCookie }).complete
    const cookie = callback.headers.getSetCookie().find((item) => item.startsWith('household_session=')).split(';')[0]
    const chat = (body, accept) => send('/api/chat', { cookie, body, accept })
    const events = ({ text }) => text.trim().split('\n').map((line) => JSON.parse(line))

    const ordinary = await chat({ message: '你好' }).complete
    assert.equal(ordinary.status, 200)
    assert.deepEqual(JSON.parse(ordinary.text), { answer: '你好。', tools: [] })

    const thinking = chat({ message: '主卧湿度多少？', thinking: true }, ndjson)
    const initialText = await thinking.firstChunk
    assert.match(initialText, /"type":"reasoning".*先查主卧/)
    assert.doesNotMatch(initialText, /"type":"result"/)
    const concurrent = await chat({ message: '另一条请求', thinking: false }).complete
    assert.equal(concurrent.status, 409)
    releaseToolCall.resolve()
    const streamed = await thinking.complete
    assert.equal(streamed.status, 200)
    assert.match(streamed.headers.get('content-type'), /^application\/x-ndjson/)
    const streamedEvents = events(streamed)
    assert.equal(streamedEvents.filter(({ type }) => type === 'reasoning').map(({ text }) => text).join(''),
        '先查主卧的除湿机。\n\n设备返回了湿度。')
    assert.deepEqual(streamedEvents.at(-1), { type: 'result', answer: '主卧湿度 51%。', tools: ['read_home_device'] })
    assert.equal(requests[2].messages.find(({ tool_calls }) => tool_calls?.length).reasoning_content, '先查主卧的除湿机。')
    const readback = JSON.parse(requests[2].messages.find(({ role }) => role === 'tool').content)
    assert.equal(readback.status, 'ok')
    assert.equal(readback.devices[0].entities[0].attributes.current_humidity, 51)

    const followup = events(await chat({ message: '刚才查的是哪个房间？', thinking: true }, ndjson).complete)
    assert.equal(followup.at(-1).answer, '上一轮查询的是主卧。')
    assert.ok(requests[3].messages.some(({ content }) => content?.includes('主卧湿度 51%。')))

    const off = await chat({ message: '关闭思考后继续', thinking: false }).complete
    assert.deepEqual(JSON.parse(off.text), { answer: '好的。', tools: [] })
    assert.deepEqual(requests.map(({ thinking }) => thinking.type), ['disabled', 'enabled', 'enabled', 'enabled', 'disabled'])

    const truncated = events(await chat({ message: '模拟中途截断', thinking: true }, ndjson).complete)
    assert.deepEqual(truncated[0], { type: 'reasoning', text: '中途被截断。' })
    assert.equal(truncated.at(-1).type, 'error')
    assert.equal(truncated.at(-1).status, 502)

    const failed = await chat({ message: '模拟模型授权错误', thinking: true }, ndjson).complete
    assert.equal(failed.status, 502)
    assert.equal(typeof JSON.parse(failed.text).error, 'string')
})
