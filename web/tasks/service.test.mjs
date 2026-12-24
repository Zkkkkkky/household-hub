import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { createMemoryStore } from '../memory-store.mjs'
import { createScheduler } from '../scheduler.mjs'
import { taskSettings } from '../task-settings.mjs'
import { erasePrivateAccountData } from '../account-erasure.mjs'
import { createTaskService } from './service.mjs'

const site = { origin: 'https://home.invalid', secure: true, lan: true }
const first = 'member:' + 'a'.repeat(64)
const second = 'member:' + 'b'.repeat(64)
function session(owner = first, sessionStamp = 's1') {
    return { owner, site, sessionStamp, mustEndAt: Date.now() + 120_000 }
}
function request(input, token) {
    const req = Readable.from([Buffer.from(JSON.stringify(input))])
    req.headers = { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) }
    return req
}
function response() {
    return Object.assign(new EventEmitter(), {
        writeHead(status) { this.status = status },
        end(text) { this.data = JSON.parse(text) },
    })
}
const reminder = { taskType: 'reminder', scheduleKind: 'once', delayMinutes: 2, title: '待办', message: '归还图书' }
const daily = { ...reminder, taskType: 'agent', scheduleKind: 'cron', scheduleExpr: '0 8 * * *', message: '查天气' }

function setup(t, overrides = {}, path = ':memory:') {
    const store = createMemoryStore(path)
    const settings = taskSettings({})
    const changed = t.mock.fn()
    const service = createTaskService({ memoryStore: store, settings, trusted: { allowed: () => true },
        modelConfigured: () => true, changed, waitMs: 1500, ...overrides })
    const scheduler = createScheduler({ memoryStore: store, personal: service })
    const grant = service.grantFor(session())
    const act = async (who, action = 'subscribe', extra = {}) => {
        const res = response()
        await service.manage(request({ action, sessionStamp: who.sessionStamp, ...extra }), res, who, who.site)
        return res.data
    }
    const fetch = async (sub, input = {}, current = site, res = response()) => {
        await service.feed(request({ after: sub.after, wait: false, ...input }, sub.token), res, current)
        return res.data
    }
    let closed = false
    function close() {
        if (closed) return
        closed = true
        service.close()
        store.close()
    }
    t.after(close)
    return { settings, scheduler, grant, store, service, act, fetch, changed, close }
}

test('an open phone request wakes on delivery, cursors recover missed results and old subscriptions cannot be reused', async t => {
    const { service, scheduler, grant, store, act, fetch, changed } = setup(t)
    const create = () => scheduler.createSchedule({ ...reminder, grant })
    await scheduler.runNow(create().id)
    const phone = await act(session())
    assert.match(phone.token, /^[\w-]{43}$/)
    assert.ok(phone.after > 0)
    assert.deepEqual(await fetch(phone, { after: 0 }), { items: [] }, 'never replay reports from before pairing')
    const other = await act(session(second, 's2'))
    const res = response()
    const ready = once(res, 'newListener')
    const awaited = fetch(phone, { wait: true }, site, res)
    await ready
    await assert.rejects(fetch(phone, { wait: true }), { status: 409 })
    await scheduler.runNow(create().id)
    const { items } = await awaited
    assert.equal(items.length, 1)
    assert.equal(items[0].summary, reminder.message)
    assert.deepEqual(Object.keys(items[0]).sort(), ['createdAt', 'id', 'summary', 'title'])
    assert.deepEqual(changed.mock.calls.at(-1).arguments, [first, items[0].id])
    assert.deepEqual((await fetch(other)).items, [])
    assert.deepEqual(await fetch(phone), { items }, 'offline retry does not lose unread data')
    assert.deepEqual((await fetch(phone, { after: items[0].id })).items, [])
    assert.deepEqual(store.listPatrolEvents({}), [])
    assert.deepEqual(store.recentTurns(first, 5), [])
    await assert.rejects(fetch(phone, {}, { ...site, remote: true }), { status: 403 })
    await assert.rejects(fetch(phone, {}, { ...site, secure: false }), { status: 403 })
    await assert.rejects(fetch(phone, {}, { ...site, origin: 'https://other.invalid' }), { status: 401 })
    await assert.rejects(fetch(phone, { after: -1 }), { status: 400 })
    await assert.rejects(act(session(), 'subscribe', { sessionStamp: 'stale' }), { status: 409 })
    const replacement = await act(session())
    await assert.rejects(fetch(phone), { status: 401 })
    const refresh = response()
    const registered = once(refresh, 'newListener')
    const pending = fetch(replacement, { wait: true }, site, refresh)
    await registered
    service.logout('s1')
    await assert.rejects(pending, { status: 401 })
    assert.deepEqual((await fetch(other, { action: 'revoke' })), { ok: true })
    await assert.rejects(fetch(other), { status: 401 })
})

test('renewing a login preserves notifications only for the same member and moves the logout binding', async t => {
    const { service, act, fetch } = setup(t)
    const phone = await act(session())
    async function check(who) {
        const res = response()
        await service.manage(request({ action: 'check', sessionStamp: who.sessionStamp }, phone.token), res, who, site)
        return res.data
    }
    await assert.rejects(check(session(second, 'other')), { status: 403 })
    assert.deepEqual(await check(session(first, 'new')), { ok: true })
    service.logout('s1')
    assert.deepEqual(await fetch(phone), { items: [] })
    service.logout('new')
    await assert.rejects(fetch(phone), { status: 401 })
})

test('revoking a trusted phone stops its task delivery across logins without stopping tasks or other receivers', async t => {
    const { service, act, fetch, store, scheduler } = setup(t)
    const { accounts, trustedPhones, appGrant, tasks } = store
    accounts.rememberMember(first)
    const assistant = await accounts.provision(first, { name: '测试', password: 'task-notices' })
    t.mock.method(appGrant, 'binding', () => ({ owner: first, revision: 'home' }))
    t.mock.method(appGrant, 'active', (owner, revision) => owner === first && revision === 'home')
    const issue = () => trustedPhones.issue({
        origin: site.origin, scope: 'home', owner: first, assistant, device: '测试手机', binding: 'a'.repeat(64),
        publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey
            .export({ type: 'spki', format: 'der' }).toString('base64url'),
    })
    const login = (stamp, record) => ({
        ...session(first, stamp), assistant, appSession: true,
        phone: record && { id: record.id, active: () => trustedPhones.active(record) },
    })
    const check = (who, sub) => service.manage(request({ action: 'check', sessionStamp: who.sessionStamp }, sub.token),
        response(), who, site)
    const existing = await act(login('before'))
    const independent = await act(login('independent'))
    const phone = issue()
    const other = issue()
    service.bindPhone(login('before', phone))
    assert.equal(tasks.subscription(existing.token, site.origin).grant.phoneId, phone.id)
    assert.equal(tasks.subscription(independent.token, site.origin).grant.phoneId, undefined)
    const otherSub = await act(login('other', other))
    const renewed = login('after', trustedPhones.rotate(phone))
    await check(renewed, existing)
    service.logout('before')
    assert.deepEqual(await fetch(existing), { items: [] })
    await assert.rejects(check(renewed, otherSub), { status: 403 })
    const checked = await act(login('old'))
    await check(renewed, checked)
    assert.equal(tasks.subscription(checked.token, site.origin).grant.phoneId, phone.id)
    const grant = service.grantFor(renewed)
    const task = scheduler.createSchedule({ ...reminder, grant })
    assert.equal(tasks.grant(task.id).phoneId, undefined)
    assert.equal(service.view(grant, site).devices, 4)
    const res = response()
    const ready = once(res, 'newListener')
    const pending = fetch(existing, { wait: true }, site, res)
    await ready
    assert.equal(trustedPhones.revoke(phone.id), true)
    const denied = assert.rejects(pending, { status: 401 })
    assert.equal((await scheduler.runNow(task.id)).status, 'ok')
    await denied
    assert.equal(res.data, undefined)
    await assert.rejects(fetch(checked), { status: 401 })
    await assert.rejects(check(login('replacement', other), checked), { status: 403 })
    assert.equal(service.view(grant, site).devices, 2)
    for (const sub of [otherSub, independent]) assert.equal((await fetch(sub)).items[0].summary, reminder.message)
    assert.equal(trustedPhones.revoke(other.id), true)
    await assert.rejects(fetch(otherSub), { status: 401 })
    assert.equal(service.view(grant, site).devices, 1)
})

test('schedules, phone cursors, and hourly budget persist through restart, reset and erasure', async t => {
    const root = mkdtempSync(join(tmpdir(), 'task-store-'))
    const path = join(root, 'state.sqlite')
    const opts = { runAgent: async () => ({ status: 'ok', summary: '请带伞。' }),
        settings: { ...taskSettings({}), hourlyLimit: 1 } }
    const before = setup(t, opts, path)
    const phone = await before.act(session())
    const task = before.scheduler.createSchedule({ ...daily, grant: before.grant })
    await before.scheduler.runNow(task.id)
    before.close()
    const after = setup(t, opts, path)
    const { store, scheduler, fetch } = after
    assert.equal(store.getSchedule(task.id).taskType, 'agent')
    assert.equal((await scheduler.runNow(task.id)).status, 'skipped')
    assert.deepEqual((await fetch(phone)).items.map(item => item.summary), ['请带伞。', '本小时自主任务次数已达上限，已跳过本次执行。'])
    assert.equal(store.tasks.subscription(phone.token, site.origin, Date.parse(phone.expiresAt)), undefined)
    const db = new DatabaseSync(path)
    t.after(() => db.close())
    t.after(() => rmSync(root, { recursive: true, force: true }))
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM task_subscriptions').all()).includes(phone.token))
    assert.equal(db.prepare('SELECT count(*) n FROM task_run_budget').get().n, 1)
    erasePrivateAccountData(db, first)
    assert.equal(store.getSchedule(task.id), null)
    assert.deepEqual(store.tasks.inbox(first), [])
    await assert.rejects(fetch(phone), { status: 401 })
    assert.equal(db.prepare('SELECT count(*) n FROM task_run_budget').get().n, 0)
})

test('shutdown makes a long poll retry without clearing the phone binding', async t => {
    const { service, act, fetch, store } = setup(t)
    const phone = await act(session())
    const res = response()
    const ready = once(res, 'newListener')
    const result = fetch(phone, { wait: true }, site, res)
    await ready
    service.close()
    await assert.rejects(result, { status: 503 })
    assert.equal(store.tasks.subscription(phone.token, site.origin).owner, first)
})

test('interrupted one-shot work gets a single failure report across restarts without another model call', async t => {
    const root = mkdtempSync(join(tmpdir(), 'task-interruption-'))
    const path = join(root, 'state.sqlite')
    const runAgent = t.mock.fn(() => new Promise(() => {}))
    const before = setup(t, { runAgent }, path)
    const task = before.scheduler.createSchedule({ ...reminder, taskType: 'agent', grant: before.grant })
    const running = before.scheduler.runNow(task.id)
    before.service.close()
    assert.equal((await running).status, 'interrupted')
    before.close()
    const recovered = setup(t, { runAgent }, path)
    assert.equal(recovered.store.getSchedule(task.id).lastStatus, 'error')
    assert.match(recovered.store.tasks.inbox(first)[0].summary, /中断/)
    recovered.close()
    const last = setup(t, { runAgent }, path)
    t.after(() => rmSync(root, { recursive: true, force: true }))
    await last.scheduler.tick(new Date(Date.now() + 300_000))
    assert.equal(runAgent.mock.callCount(), 1)
    assert.equal(last.store.tasks.inbox(first).length, 1)
})

test('recheck membership on delivery and discard a late model answer after pause, deletion or lost permission', async t => {
    let allowed = true
    let resolve
    const runAgent = t.mock.fn(() => new Promise(done => { resolve = done }))
    const { scheduler, service, grant, store, act, fetch } = setup(t, { runAgent, trusted: { allowed: () => allowed } })
    const phone = await act(session())
    const task = scheduler.createSchedule({ ...daily, grant })
    const running = scheduler.runNow(task.id)
    await assert.rejects(scheduler.runNow(task.id), /正在执行/)
    scheduler.toggleSchedule(task.id, false, new Date(), grant)
    assert.equal((await running).status, 'cancelled')
    assert.equal(runAgent.mock.calls[0].arguments[0].signal.aborted, true)
    const again = scheduler.runNow(task.id)
    allowed = false
    resolve({ status: 'ok', summary: '不能投递' })
    assert.equal((await again).status, 'skipped')
    await assert.rejects(fetch(phone), { status: 401 })
    assert.throws(() => service.grantFor(session()))
    allowed = true
    const last = scheduler.runNow(task.id)
    scheduler.deleteSchedule(task.id)
    assert.equal((await last).status, 'cancelled')
    assert.deepEqual(store.tasks.inbox(first), [])
})

test('model tools cannot view or mutate another account’s tasks and disabled capabilities fail closed', async t => {
    const { scheduler, grant, store, service, settings, act, fetch } = setup(t)
    const task = scheduler.createSchedule({ ...daily, grant })
    const phone = await act(session())
    const tools = scheduler.createScheduleTools(() => {}, () => service.grantFor(session(second, 's2')))
    for (const name of ['delete_schedule', 'update_schedule', 'list_schedules', 'read_task_results']) {
        const tool = tools.find(item => item.name === name)
        const result = JSON.parse((await tool.execute('probe', { id: task.id, message: '更改' })).content[0].text)
        if (name === 'list_schedules') assert.deepEqual(result.schedules, [])
        else if (name === 'read_task_results') assert.deepEqual(result.results, [])
        else assert.equal(result.status, 'not_found')
    }
    assert.equal(store.getSchedule(task.id).payload.message, daily.message)
    assert.throws(() => scheduler.createSchedule({ ...daily, grant, payload: { message: '查资料', webSearch: true } }), /网页检索/)
    assert.throws(() => scheduler.createSchedule({ ...daily, grant, message: '密码是…' }), /敏感/)
    settings.agentEnabled = settings.pushEnabled = false
    assert.throws(() => scheduler.createSchedule({ ...daily, grant }), /启用自主任务/)
    await assert.rejects(act(session()), { status: 403 })
    await assert.rejects(fetch(phone), { status: 403 })
    assert.equal((await scheduler.runNow(task.id)).status, 'skipped')
})

test('timeout creates a clear report and cannot publish a later model reply', async t => {
    const { scheduler, grant, store } = setup(t, {
        runAgent: () => new Promise(() => {}), settings: { ...taskSettings({}), timeoutSeconds: 0.01 },
    })
    const task = scheduler.createSchedule({ ...daily, grant })
    assert.equal((await scheduler.runNow(task.id)).status, 'error')
    assert.match(store.tasks.inbox(first)[0].summary, /超时/)
})

test('the task reader checks HA diagnostics and passes only direct appliances to the water grant checker', async t => {
    const sensor = { id: 'sensor' }, hidden = { id: 'hidden' }, water = { id: 'unit', philipsDirect: true }
    const daemon = {
        status: () => ({ configured: true }),
        getSnapshot: async () => ({ devices: [hidden, sensor, water], scenes: [{ name: 'private' }] }),
        getDiagnostics: t.mock.fn(async () => ({ vendorErrors: [] })),
    }
    const scopeTaskDevices = t.mock.fn((snapshot, access) => ({
        devices: snapshot.devices.filter(device => access.allows('philips', device.id, 'visible')),
    }))
    let sample, denied
    const { scheduler, grant, store } = setup(t, {
        daemon, scopeTaskDevices,
        async runAgent({ daemon: reader }) {
            sample = await reader.getSnapshot()
            try { await reader.getDiagnostics(hidden) } catch (error) { denied = error.status }
            await reader.getDiagnostics(sensor)
            return { status: 'ok', summary: '完成' }
        },
    })
    const access = {
        revision: 2, restricted: true,
        allows: (source, id, module) => module === 'visible' && (source === 'ha' ? id === 'sensor' : id === 'unit'),
    }
    const lookup = t.mock.method(store.deviceAccess, 'forOwner', () => access)
    const task = scheduler.createSchedule({ ...daily, grant })
    assert.equal((await scheduler.runNow(task.id)).status, 'ok')
    assert.ok(lookup.mock.calls.every(call => call.arguments[0] === first && call.arguments[1] === 'home'))
    assert.deepEqual(scopeTaskDevices.mock.calls[0].arguments, [{ devices: [water] }, access])
    assert.deepEqual(sample.devices, [sensor, water])
    assert.equal(sample.scenes, undefined)
    assert.equal(denied, 403)
    assert.deepEqual(daemon.getDiagnostics.mock.calls.map(call => call.arguments[0]), [sensor])
})

test('a home permission revision stops an in-flight task and suppresses stale replies without pausing future runs', async t => {
    t.mock.timers.enable({ apis: ['setInterval'] })
    const runAgent = t.mock.fn(() => new Promise(() => {}))
    const { scheduler, grant, store, changed } = setup(t, { runAgent })
    let revision = 1
    t.mock.method(store.deviceAccess, 'forOwner', () => ({ revision }))
    const task = scheduler.createSchedule({ ...daily, grant })
    const pending = scheduler.runNow(task.id)
    const { signal, authorize } = runAgent.mock.calls[0].arguments[0]
    assert.equal(authorize(), true)
    revision++
    assert.equal(authorize(), false)
    t.mock.timers.tick(1000)
    assert.equal(signal.aborted, true)
    assert.equal((await pending).status, 'skipped')
    runAgent.mock.mockImplementation(async () => {
        revision++
        return { status: 'ok', summary: '旧授权下的结果' }
    })
    assert.equal((await scheduler.runNow(task.id)).status, 'skipped')
    assert.deepEqual(store.tasks.inbox(first), [])
    assert.equal(changed.mock.callCount(), 0)
    assert.equal(store.getSchedule(task.id).enabled, true)
    runAgent.mock.mockImplementation(async () => ({ status: 'ok', summary: '已按新授权查询' }))
    assert.equal((await scheduler.runNow(task.id)).status, 'ok')
    assert.deepEqual(store.tasks.inbox(first).map(row => row.summary), ['已按新授权查询'])
})
