import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createMemoryStore } from './memory-store.mjs'
import { createResidentButler } from './resident-butler.mjs'

const endpoint = 'http://127.0.0.1:19191'

function streamCompletion(delta, finishReason = 'stop') {
    const event = { choices: [{ index: 0, delta, finish_reason: finishReason }] }
    return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
    })
}

function withAgentEnv(t) {
    const original = {}
    for (const [key, value] of Object.entries({
        HOUSEHOLD_AGENT_BASE_URL: endpoint,
        HOUSEHOLD_AGENT_API_KEY: 'sk-resident-test',
        HOUSEHOLD_AGENT_PROVIDER: 'deepseek',
        HOUSEHOLD_AGENT_MODEL: 'deepseek-v4-flash',
    })) {
        original[key] = process.env[key]
        process.env[key] = value
    }
    t.after(() => {
        for (const [key, value] of Object.entries(original)) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
        }
    })
}

test('camera delegation finishes in one round and keeps observations out of the resident and memory', async t => {
    withAgentEnv(t)
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())
    const requests = []
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const body = JSON.parse(options.body)
        requests.push(body)
        if (requests.length > 1) return streamCompletion({ content: '你好' })
        return streamCompletion({ tool_calls: [{
            index: 0, id: 'inspect', type: 'function', function: { name: 'inspect_camera', arguments: '{}' },
        }] }, 'tool_calls')
    })
    const resident = createResidentButler({ memoryStore: store, cameraConfigured: true })
    const inspectCamera = t.mock.fn(async () => ({ answer: '画面中的猫', tools: ['inspect_camera'] }))
    const reply = await resident.send({ message: '帮我看看猫在干嘛', inspectCamera })
    assert.ok(requests[0].tools.some(tool => tool.function.name === 'inspect_camera'))
    assert.equal(requests.length, 1)
    assert.equal(inspectCamera.mock.callCount(), 1)
    assert.equal(reply.answer, '画面中的猫')
    assert.deepEqual(resident.history(), [])
    await resident.send({ message: '你好' })
    assert.doesNotMatch(JSON.stringify(requests[1]), /帮我看看猫|画面中的猫/)
})

test('memory store persists turns, memories, and patrol events across restarts', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'household-butler-'))
    const dbPath = join(dir, 'butler.sqlite')
    let store1 = null
    let store2 = null
    t.after(() => {
        store1?.close()
        store2?.close()
        rmSync(dir, { recursive: true, force: true })
    })

    store1 = createMemoryStore(dbPath)
    store1.appendTurn('household', { role: 'user', content: '主卧湿度多少？' })
    store1.appendTurn('household', { role: 'assistant', content: '主卧湿度 52%。', tools: ['read_home_device'] })
    store1.setMemory('quiet_hours', { category: 'preference', value: '主卧晚上22点后不提醒除湿', source: 'user' })
    const alert = store1.recordPatrolEvent({
        source: 'ha-daemon',
        severity: 'warning',
        title: '扫地机器人异常',
        summary: '客厅扫地机状态变为 unknown',
        evidence: { entityId: 'vacuum.living' },
    })
    assert.equal(alert.acknowledged, false)
    assert.equal(store1.acknowledgePatrolEvent(alert.id), true)
    store1.close()
    store1 = null

    store2 = createMemoryStore(dbPath)
    assert.equal(store2.recentTurns('household', 10).length, 2)
    assert.deepEqual(store2.recentTurns('household', 10)[1].tools, ['read_home_device'])
    assert.equal(store2.listMemories(10)[0].value, '主卧晚上22点后不提醒除湿')
    assert.equal(store2.listPatrolEvents({ unacknowledgedOnly: true }).length, 0)
    assert.equal(store2.listPatrolEvents({ limit: 5 })[0].acknowledged, true)
})

test('resident butler persists conversation, supports mid-flight steer, and enforces read-only patrol budget', async (t) => {
    withAgentEnv(t)
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())

    const requests = []
    const toolGate = Promise.withResolvers()
    const toolStarted = Promise.withResolvers()
    t.after(() => {
        toolGate.resolve()
        toolStarted.resolve()
    })

    t.mock.method(globalThis, 'fetch', async (url, options) => {
        assert.equal(url, `${endpoint}/chat/completions`)
        const body = JSON.parse(options.body)
        requests.push(body)
        switch (requests.length) {
            case 1:
                return streamCompletion({
                    tool_calls: [{
                        index: 0,
                        id: 'call_read',
                        type: 'function',
                        function: { name: 'read_home_device', arguments: '{"room":"主卧","device":"除湿机"}' },
                    }],
                }, 'tool_calls')
            case 2:
                return streamCompletion({ content: '已收到插话，改为查看客厅状态。' }, 'stop')
            case 3:
                return streamCompletion({ content: '诊断结论：扫地机器人近期无系统日志错误。' }, 'stop')
            default:
                return streamCompletion({ content: '收到。' }, 'stop')
        }
    })

    const butler = createResidentButler({
        memoryStore: store,
        maxAutonomousRunsPerHour: 1,
    })

    const firstTurn = butler.send({
        message: '查一下主卧除湿机',
        getDevices: async () => {
            toolStarted.resolve()
            await toolGate.promise
            return {
                updatedAt: new Date().toISOString(),
                devices: [{
                    id: 'dev-1',
                    name: '米家除湿机',
                    room: '主卧',
                    entities: [{ id: 'humidifier.bed', name: '除湿机', domain: 'humidifier', state: 'on', attributes: { current_humidity: 54 } }],
                }],
            }
        },
        getDiagnostics: async () => ({ homeAssistantLog: { status: 'ok', entries: [] }, vendorErrors: [] }),
    })

    await toolStarted.promise
    // Default concurrent send without mode still rejects with 409
    await assert.rejects(() => butler.send({ message: '并发消息' }), (err) => err.status === 409)

    // Mid-flight steer queues safely without 409
    const steered = await butler.send({ message: '算了顺便看客厅', mode: 'steer' })
    assert.equal(steered.queued, 'steer')

    toolGate.resolve()
    const reply = await firstTurn
    assert.equal(reply.answer, '已收到插话，改为查看客厅状态。')
    for (const request of requests.slice(0, 2)) {
        assert.match(request.messages[0].content, /小满/)
        assert.match(request.messages[0].content, /俏皮/)
        assert.match(request.messages[0].content, /小话痨/)
    }
    assert.ok(requests[1].messages.some((m) => m.role === 'user' && JSON.stringify(m.content).includes('算了顺便看客厅')))
    assert.ok(store.recentTurns('household', 10).length >= 2)

    // Background patrol must strictly omit write tools
    const patrol = await butler.runBackgroundDiagnosis({
        title: '客厅扫地机状态未知',
        contextText: 'vacuum.living -> unknown',
        getDevices: async () => ({ updatedAt: new Date().toISOString(), devices: [] }),
        getDiagnostics: async () => ({ homeAssistantLog: { status: 'ok', entries: [] }, vendorErrors: [] }),
    })
    assert.equal(patrol.status, 'ok')
    assert.match(requests[2].messages[0].content, /巡检口吻/)
    assert.doesNotMatch(requests[2].messages[0].content, /小话痨|俏皮|小满/)
    const patrolToolNames = requests[2].tools.map((item) => item.function.name)
    assert.ok(patrolToolNames.includes('read_home_device'))
    assert.ok(patrolToolNames.includes('diagnose_home_device'))
    assert.ok(!patrolToolNames.includes('set_home_target_humidity'))
    assert.ok(!patrolToolNames.includes('set_water_dispenser_preset'))

    // Second patrol within the same hour hits budget circuit breaker
    const throttled = await butler.runBackgroundDiagnosis({
        title: '重复告警',
        contextText: 'vacuum.living -> unknown',
        getDevices: async () => ({ updatedAt: new Date().toISOString(), devices: [] }),
        getDiagnostics: async () => ({ homeAssistantLog: { status: 'ok', entries: [] }, vendorErrors: [] }),
    })
    assert.equal(throttled.skipped, 'budget_exceeded')
})

test('a late reply about a deleted shared fact cannot reintroduce it into personal chat history', async t => {
    withAgentEnv(t)
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())
    const owner = 'member:someone'
    const memberMemory = store.manager.forMember(owner)
    const admin = store.manager.forMember('member:admin', true)
    admin.manage({ action: 'create', memory: { key: '台灯名称', value: '台灯叫晴天', scope: 'household' } })
    const [light] = admin.list().memories
    const butler = createResidentButler({ memoryStore: store, sessionKey: owner, memberMemory })
    let requests = 0
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        const { messages } = JSON.parse(options.body)
        if (++requests === 1) {
            assert.match(messages[0].content, /晴天/)
            admin.manage({ action: 'delete', id: light.id })
            return streamCompletion({ content: '台灯叫晴天。' })
        }
        assert.doesNotMatch(JSON.stringify(messages), /晴天/)
        return streamCompletion({ content: '未找到。' })
    })
    const late = await butler.send({ message: '台灯叫什么？' })
    assert.match(late.memoryWarning, /未保存/)
    assert.deepEqual(butler.history(), [])
    assert.equal((await butler.send({ message: '名字呢？' })).answer, '未找到。')
})

test('explicit memory tools use the same personal scope, do not persist credentials, and forget without a provider', async t => {
    withAgentEnv(t)
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())
    const owner = 'member:one'
    const memberMemory = store.manager.forMember(owner)
    const butler = createResidentButler({ memoryStore: store, sessionKey: owner, memberMemory })
    const requests = []
    const toolCall = (name, args) => streamCompletion({ tool_calls: [{
        index: 0, id: 'call_' + requests.length, type: 'function',
        function: { name, arguments: JSON.stringify(args) },
    }] }, 'tool_calls')
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        const { messages } = JSON.parse(options.body)
        requests.push(messages)
        switch (requests.length) {
            case 1: return toolCall('remember_household_fact', { key: 'water', value: '喜欢喝45度的水' })
            case 2:
                assert.equal(JSON.parse(messages.at(-1).content).status, 'saved')
                return streamCompletion({ content: '已记录。' })
            case 3: return toolCall('recall_household_memory', { query: '饮水' })
            case 4:
                assert.match(messages.at(-1).content, /45度/)
                return streamCompletion({ content: '你平时喜欢喝45度的水。' })
            default: return streamCompletion({ content: '知道了。' })
        }
    })
    await butler.send({ message: '请记住，我喜欢喝45度的水' })
    assert.equal(memberMemory.list().memories.length, 1)
    assert.equal(memberMemory.list().memories[0].source, 'chat')
    assert.equal(store.listMemories().length, 0)
    await butler.send({ message: '我的饮水偏好呢？' })
    assert.equal((await butler.send({ message: '忘掉我的饮水偏好' })).historyChanged, true)
    assert.equal(requests.length, 4)
    assert.equal(memberMemory.list().memories.length, 0)
    assert.doesNotMatch(JSON.stringify(butler.history()), /45度/)
    await butler.send({ message: '密码是测试字符，请记住' })
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /45度/)
    assert.doesNotMatch(JSON.stringify(butler.history()), /测试字符/)
    await butler.send({ message: '你好' })
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /测试字符|45度/)
})
