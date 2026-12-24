import assert from 'node:assert/strict'
import test from 'node:test'
import { createMemoryStore } from '../memory-store.mjs'
import { createResidentButler } from '../resident-butler.mjs'
import { createScheduler } from '../scheduler.mjs'
import { deviceNameKey } from '../devices/names.mjs'
import { taskSettings } from '../task-settings.mjs'
import { runScheduledAgent } from './agent.mjs'
import { createTaskService } from './service.mjs'

function stream(delta) {
    const event = { choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] }
    return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n', {
        headers: { 'Content-Type': 'text/event-stream' },
    })
}

function call(name, args) {
    return stream({ tool_calls: [{ index: 0, id: 'call_' + name, type: 'function',
        function: { name, arguments: JSON.stringify(args) } }] })
}

function plain({ content }) {
    return typeof content === 'string' ? content : content.map(part => part.text).join('')
}

test('the resident schedules a contextual request despite stale denials, then retrieves the private autonomous report', async t => {
    const env = {
        HOUSEHOLD_AGENT_PROVIDER: 'deepseek', HOUSEHOLD_AGENT_API: 'openai-completions',
        HOUSEHOLD_AGENT_API_KEY: 'test-resident-model-key', HOUSEHOLD_AGENT_BASE_URL: 'http://127.0.0.1:19191',
    }
    for (const [key, value] of Object.entries(env)) {
        const original = process.env[key]
        process.env[key] = value
        t.after(() => {
            if (original === undefined) delete process.env[key]
            else process.env[key] = original
        })
    }
    const memoryStore = createMemoryStore(':memory:')
    const owner = 'member:' + 'a'.repeat(64)
    memoryStore.accounts.rememberMember(owner, '测试成员')
    const account = await memoryStore.accounts.provision(owner, { name: '测试', password: 'test-account-only' })
    const grant = { parent: owner, owner, version: account.version }
    const idFor = name => deviceNameKey('ha', name)
    memoryStore.deviceAccess.save(owner, 'home', 0, {
        [idFor('private')]: [], [idFor('sensor')]: ['visible'],
    }, ['private', 'sensor'].map(name => ({ id: idFor(name), capabilities: ['visible'] })))
    const changed = t.mock.fn()
    const daemon = {
        status: () => ({ configured: true }),
        getSnapshot: t.mock.fn(async () => ({
            devices: [{ id: 'private', name: '未授权温湿度计', room: '书房', entities: [
                { name: '湿度', domain: 'sensor', state: '98.23', unit: '%' },
            ] }, { id: 'sensor', name: '温湿度计', room: '书房', entities: [
                { name: '湿度', domain: 'sensor', state: '61.75', unit: '%' },
            ] }],
        })),
    }
    const personal = createTaskService({
        memoryStore, settings: taskSettings({}), daemon, changed,
        trusted: { allowed: parent => parent === owner }, modelConfigured: () => true, runAgent: runScheduledAgent,
    })
    const scheduler = createScheduler({ memoryStore, personal, pollIntervalMs: 0 })
    t.after(() => {
        scheduler.stop()
        personal.close()
        memoryStore.close()
    })
    const memberMemory = memoryStore.manager.forMember(owner, false)
    const chat = createResidentButler({
        memoryStore, memberMemory, sessionKey: owner,
        getScheduleTools: record => scheduler.createScheduleTools(record, () => grant),
    })
    const phone = memoryStore.tasks.subscribe(grant, 'https://home.invalid', 'test-phone')
    const oldAnswer = '抱歉，我只能发固定提醒，没法到点再查询并计算。'
    const initialGoal = '等会儿帮我看看书房湿度，比 45% 高多少？'
    memoryStore.appendExchange(owner, [initialGoal], oldAnswer, [])
    const request = '那就五分钟后替我查一下，算好了再告诉我。'
    const followUp = '刚才请你办的那件事，结果怎么样？'
    const requests = []
    let created
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
        const body = JSON.parse(options.body)
        requests.push(body)
        const last = body.messages.at(-1)
        const data = last.role === 'tool' && JSON.parse(last.content)
        switch (requests.length) {
            case 1:
                return call('create_schedule', {
                    taskType: 'agent', scheduleKind: 'once', delayMinutes: 5, title: '书房湿度比较',
                    message: '读取书房当前湿度，算一下比 45% 高多少个百分点，报告差值。',
                })
            case 2:
                created = data
                return call('list_schedules', {})
            case 3: {
                const row = data.schedules.find(item => item.id === created.schedule.id)
                return stream({ content: '已经设好，任务编号为 ' + row.id + '，执行时间为 ' + row.nextRunAt })
            }
            case 4:
                return call('read_home_device', { room: '书房' })
            case 5:
                return call('calculate', { expression: data.devices[0].entities[0].state + '-45' })
            case 6:
                return stream({ content: '书房湿度比 45% 高 ' + data.result + ' 个百分点。' })
            case 7:
                return call('read_task_results', { id: created.schedule.id })
            case 8:
                return stream({ content: '刚刚的结果是' + data.results[0].summary })
            default:
                throw new Error('Unexpected extra model turn')
        }
    })

    const accepted = await chat.send({ message: request })
    const first = requests[0].messages.map(plain)
    const authority = first.findIndex(text => text.includes('本轮实际权限'))
    assert.ok(first.includes(initialGoal) && first.includes(oldAnswer))
    assert.ok(first.indexOf(oldAnswer) < authority && authority < first.indexOf(request))
    const create = requests[0].tools.find(tool => tool.function.name === 'create_schedule').function
    assert.match(create.description, /家庭设备只读查询/)
    const schema = create.parameters
    assert.ok(schema.properties.taskType.enum.includes('agent'))
    assert.equal(schema.properties.webSearch, undefined)
    assert.deepEqual(accepted.tools, ['create_schedule', 'list_schedules'])
    assert.equal(created.status, 'created')
    assert.deepEqual(created.delivery, { personalInbox: true, subscribedPhones: 1 })
    assert.ok(accepted.answer.includes(created.schedule.nextRunAt))
    const { id, nextRunAt } = created.schedule
    const due = Date.parse(nextRunAt)
    assert.equal(memoryStore.tasks.ownerOf(id), owner)
    assert.deepEqual(await scheduler.tick(new Date(due - 1)), [])
    assert.equal(daemon.getSnapshot.mock.callCount(), 0)
    const [finished] = await scheduler.tick(new Date(due))
    assert.equal(finished.status, 'ok')
    assert.equal(finished.task.enabled, false)
    assert.deepEqual(await scheduler.tick(new Date(due + 1)), [])
    assert.equal(daemon.getSnapshot.mock.callCount(), 1)
    assert.equal(requests.length, 6)
    assert.ok(!requests[3].tools.some(tool => tool.function.name === 'create_schedule'))
    assert.doesNotMatch(JSON.stringify(requests.slice(3)), /只能发固定提醒|那就五分钟后|未授权温湿度计|98\.23/)
    assert.match(requests[4].messages.at(-1).content, /61\.75/)
    assert.match(requests[5].messages.at(-1).content, /16\.75/)

    const [report] = memoryStore.tasks.inbox(owner)
    assert.equal(report.scheduleId, id)
    assert.deepEqual(report.tools, ['read_home_device', 'calculate'])
    assert.match(report.summary, /16\.75/)
    assert.equal(changed.mock.callCount(), 1)
    assert.deepEqual(changed.mock.calls[0].arguments, [owner, report.id])
    assert.equal(memoryStore.tasks.feed(owner, phone.after)[0].summary, report.summary)
    assert.deepEqual(memoryStore.tasks.inbox('member:other'), [])
    assert.deepEqual(memoryStore.listPatrolEvents({}), [])
    assert.doesNotMatch(JSON.stringify(memoryStore.recentTurns(owner, 10)), /16\.75/)
    const reply = await chat.send({ message: followUp })
    assert.equal(plain(requests[6].messages.at(-1)), followUp)
    assert.deepEqual(reply.tools, ['read_task_results'])
    assert.equal(JSON.parse(requests[7].messages.at(-1).content).results[0].summary, report.summary)
    assert.ok(reply.answer.includes(report.summary))
    assert.doesNotMatch(JSON.stringify(requests), new RegExp(owner + '|' + phone.token))
})
