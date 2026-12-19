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

test('the main agent reasons over private results, cannot save tool data, and releases per-turn tools', async t => {
    withAgentEnv(t)
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())
    const requests = []
    const call = (name, args) => streamCompletion({ tool_calls: [{
        index: 0, id: name, type: 'function', function: { name, arguments: JSON.stringify(args) },
    }] }, 'tool_calls')
    t.mock.method(globalThis, 'fetch', async (url, options) => {
        const body = JSON.parse(options.body)
        requests.push(body)
        body.runtimeToolNames = resident.listActiveToolNames()
        if (requests.length === 1) return call('inspect_camera', {})
        if (requests.length === 2) return call('remember_household_fact', { category: 'preference', key: '观察', value: '画面中的猫' })
        if (requests.length === 3) return streamCompletion({ content: '猫正在晒太阳。' })
        return streamCompletion({ content: '你好' })
    })
    const turnTools = {
        private: false, label: '酷豆丁', prompt: '本次专用说明', check() {}, finish: t.mock.fn(),
        tools: [{
            name: 'inspect_camera', label: '查看', description: '观察', parameters: { type: 'object', properties: {} },
            async execute() {
                turnTools.private = true
                return { content: [{ type: 'text', text: '画面中的猫' }], details: {} }
            },
        }],
    }
    const resident = createResidentButler({ memoryStore: store, toolCatalog: turnTools.tools })
    const reply = await resident.send({ message: '帮我看看猫在干嘛', turnTools })
    assert.ok(requests[0].tools.some(tool => tool.function.name === 'inspect_camera'))
    assert.match(JSON.stringify(requests[0]), /本次专用说明/)
    assert.match(JSON.stringify(requests[1].messages.at(-1)), /画面中的猫/)
    assert.match(JSON.stringify(requests[2].messages.at(-1)), /私密观察/)
    assert.equal(reply.answer, '猫正在晒太阳。')
    assert.equal(reply.cameraLabel, '酷豆丁')
    assert.equal(turnTools.finish.mock.callCount(), 1)
    assert.deepEqual(resident.history(), [])
    assert.deepEqual(store.listMemories(10), [])
    await resident.send({ message: '你好' })
    assert.doesNotMatch(JSON.stringify(requests[3]), /帮我看看猫|猫正在|画面中的猫|本次专用说明/)
    assert.ok(!requests[3].tools.some(tool => tool.function.name === 'inspect_camera'))
    for (const body of requests) {
        assert.deepEqual(new Set(body.runtimeToolNames), new Set(body.tools.map(tool => tool.function.name)))
    }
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
    assert.equal(reply.turnIds, undefined)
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

test('long chat automatically sends an older summary plus complete recent turns without extra model calls', async t => {
    withAgentEnv(t)
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())
    const sessionKey = 'member:summary'
    const login = () => createResidentButler({
        memoryStore: store, sessionKey, memberMemory: store.manager.forMember(sessionKey), maxContextChars: 4000,
    })
    const requests = []
    const longAnswer = '计划先画出草图。' + '接着上色。'.repeat(930) + '很长的回复结尾。'
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        requests.push(JSON.parse(options.body).messages)
        return streamCompletion({ content: requests.length === 1 ? longAnswer : '我们用浅蓝色吧。' })
    })
    const desktop = login()
    await desktop.send({ message: '我们决定给木船画一只海鸥。' })
    await desktop.send({ message: '先选一种颜色。' })
    await login().send({ message: '继续画刚才的图案。' })
    assert.equal(requests.length, 3)
    for (const messages of requests.slice(1)) {
        assert.equal(messages[0].role, 'system')
        assert.doesNotMatch(messages[0].content, /木船|海鸥/)
        assert.equal(messages[1].role, 'user')
        assert.match(JSON.stringify(messages[1]), /较早对话摘要.*海鸥.*画出草图/)
        assert.doesNotMatch(JSON.stringify(messages), /很长的回复结尾/)
        assert.ok(JSON.stringify(messages.slice(1)).length < 4000)
    }
    assert.match(JSON.stringify(requests[2].slice(2)), /先选一种颜色.*浅蓝色.*继续画刚才的图案/)
    assert.equal(desktop.historyPage().turns[1].content, longAnswer)
})

test('separate logins and a reopened database restore the latest member transcript and inject recalled facts', async t => {
    withAgentEnv(t)
    const dir = mkdtempSync(join(tmpdir(), 'household-resume-'))
    const file = join(dir, 'butler.sqlite')
    let store = createMemoryStore(file)
    t.after(() => {
        store.close()
        rmSync(dir, { recursive: true, force: true })
    })
    const login = (sessionKey = 'member:first') => createResidentButler({
        memoryStore: store, sessionKey, memberMemory: store.manager.forMember(sessionKey),
    })
    const requests = []
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        requests.push(JSON.parse(options.body).messages)
        return streamCompletion({ content: '第' + requests.length + '次答复。' })
    })
    const desktop = login()
    const phone = login()
    const first = await desktop.send({ message: '今天想聊折纸。' })
    assert.deepEqual(first.turnIds, desktop.history().map(turn => turn.id))
    assert.equal(first.turnIds.length, 2)
    await phone.send({ message: '先折一只小船。' })
    assert.match(JSON.stringify(requests.at(-1)), /今天想聊折纸.*第1次答复/)
    await login('member:second').send({ message: '另一个人的画板。' })
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /折纸|小船/)
    await desktop.send({ message: '继续刚才的话题。' })
    const resumed = JSON.stringify(requests.at(-1).slice(1))
    assert.match(resumed, /今天想聊折纸.*先折一只小船.*第2次答复.*继续刚才的话题/)
    assert.doesNotMatch(resumed, /另一个人的画板|第3次答复/)
    await phone.send({ message: '我平时喜欢喝45度的水。' })
    assert.match(JSON.stringify(requests.at(-1)), /第4次答复/)
    store.close()
    store = createMemoryStore(file)
    const restored = login()
    await restored.send({ message: '饮水温度有什么偏好？' })
    const afterRestart = requests.at(-1)
    assert.match(afterRestart[0].content, /45度/)
    assert.match(JSON.stringify(afterRestart.slice(1)), /折纸.*小船.*第5次答复/)
    assert.doesNotMatch(JSON.stringify(afterRestart), /另一个人的画板/)
    await login().send({ message: '忘掉我的饮水偏好' })
    await restored.send({ message: '我们改聊天气吧。' })
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /45度|小船|折纸/)
    assert.ok(restored.history().some(turn => turn.content.includes('小船')))
    store.close()
    store = createMemoryStore(file)
    await login().send({ message: '继续。' })
    assert.match(JSON.stringify(requests.at(-1)), /我们改聊天气/)
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /45度|小船|折纸/)
})

test('a simultaneous reply from another login is included in the next prompt, without reviving forgotten history', async t => {
    withAgentEnv(t)
    const memoryStore = createMemoryStore(':memory:')
    t.after(() => memoryStore.close())
    const sessionKey = 'member:one'
    const memberMemory = memoryStore.manager.forMember(sessionKey)
    const desktop = createResidentButler({ memoryStore, sessionKey, memberMemory })
    const phone = createResidentButler({ memoryStore, sessionKey, memberMemory })
    const requests = []
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        requests.push(JSON.parse(options.body).messages)
        if (requests.length === 1) {
            await phone.send({ message: '手机上说了纸船。' })
            return streamCompletion({ content: '电脑上收到。' })
        }
        if (requests.length === 4) {
            await phone.send({ message: '忘掉我的饮水偏好' })
            return streamCompletion({ content: '你喜欢喝45度的水。' })
        }
        return streamCompletion({ content: '好的。' })
    })
    const desktopReply = await desktop.send({ message: '电脑上问好。' })
    assert.equal(desktopReply.historyChanged, true)
    assert.deepEqual(desktopReply.turnIds, desktop.history().slice(-2).map(turn => turn.id))
    await desktop.send({ message: '我平时喜欢喝45度的水。' })
    assert.match(JSON.stringify(requests.at(-1)), /手机上说了纸船.*电脑上收到/)
    const late = await desktop.send({ message: '水温呢？' })
    assert.match(late.memoryWarning, /未保存/)
    assert.equal(late.turnIds, undefined)
    assert.doesNotMatch(JSON.stringify(desktop.history()), /45度/)
    await desktop.send({ message: '你好。' })
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /45度|纸船/)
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
    const privateReply = await butler.send({ message: '密码是测试字符，请记住' })
    assert.equal(privateReply.turnIds, undefined)
    assert.match(privateReply.memoryWarning, /未保存/)
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /45度/)
    assert.doesNotMatch(JSON.stringify(butler.history()), /测试字符/)
    await butler.send({ message: '你好' })
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /测试字符|45度/)
})
