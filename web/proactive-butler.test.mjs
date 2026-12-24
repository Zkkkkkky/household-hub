import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createMemoryStore } from './memory-store.mjs'
import { reviewControl } from './proactive-butler.mjs'

const hour = 3600_000
const day = 24 * hour
const base = Date.parse('2026-12-09T10:00:00+08:00')

function home(target = 60) {
    return { devices: [{ id: 'test', room: '主卧', name: '除湿机', entities: [{
        id: 'humidifier.test', domain: 'humidifier', state: 'on',
        attributes: { humidity: target, current_humidity: 68 },
        controls: [{ action: 'set_humidity', label: '目标湿度', field: 'humidity',
            value: target, min: 30, max: 70, step: 1, unit: '%' }],
    }] }] }
}

function fixture(t, { persistent = false, start = base } = {}) {
    t.mock.timers.enable({ apis: ['Date'], now: start })
    const folder = persistent && mkdtempSync(join(tmpdir(), 'household-proactive-'))
    const path = folder ? join(folder, 'store.sqlite') : ':memory:'
    let store = createMemoryStore(path)
    t.after(() => {
        store.close()
        if (folder) rmSync(folder, { recursive: true, force: true })
    })
    function client(owner, assistantOwner) {
        const session = { owner, sessionStamp: owner + '-stamp', mustEndAt: Date.now() + 40 * day }
        const memory = store.manager.forMember(assistantOwner ?? owner)
        const context = { session, store, memory, owner: assistantOwner, snapshot: home(), getSnapshot: async () => home(), apply: t.mock.fn() }
        const list = () => store.proactive.list(context)
        const send = (action, id) => store.proactive.respond(context, action === 'settings' ? { action, frequency: id } : { action, id })
        return { list, send, memory, context }
    }
    store.setMemory('主卧湿度', { value: '我喜欢把主卧湿度调到55%' })
    return {
        client, advance: ms => t.mock.timers.tick(ms),
        reopen() { store.close(); store = createMemoryStore(path) },
    }
}

test('accounts sharing one HA login have separate suggestion IDs, notifications, feedback and saved settings', async t => {
    const { client, reopen } = fixture(t, { persistent: true })
    const alice = client('member:ha', 'member:alice')
    const bob = client('member:ha', 'member:bob')
    const a = alice.list().suggestions[0]
    const b = bob.list().suggestions[0]
    assert.equal(a.notify, true)
    assert.equal(b.notify, true)
    assert.notEqual(a.id, b.id)
    await assert.rejects(bob.send('apply', a.id), { status: 409 })
    assert.equal(bob.context.apply.mock.callCount(), 0)
    await alice.send('less', a.id)
    assert.equal(bob.list().suggestions[0].id, b.id)
    await bob.send('settings', 'off')
    reopen()
    const again = client('member:ha', 'member:alice').list()
    assert.equal(again.frequency, 'normal')
    assert.deepEqual(again.suggestions, [])
    assert.equal(client('member:ha', 'member:bob').list().frequency, 'off')
    assert.equal(client('member:ha').list().suggestions[0].notify, true)
})

test('a scheduled action suppresses only the matching assistant account’s automation proposal', async t => {
    const { client } = fixture(t)
    const alice = client('member:ha', 'member:alice')
    const bob = client('member:ha', 'member:bob')
    const { store } = alice.context
    store.deleteMemory('主卧湿度')
    for (const { memory, context } of [alice, bob]) {
        context.commandScope = ['member:ha', 'home', context.owner]
        for (const prior of [2, 1, 0]) memory.observe({
            source: 'dashboard', outcomeStatus: 'updated', entityId: 'humidifier.test', room: '主卧',
            deviceName: '除湿机', domain: 'humidifier', service: 'set_humidity', params: { humidity: 55 },
            createdAt: new Date(base - prior * day).toISOString(),
        })
        const [habit] = memory.list().memories
        memory.manage({ action: 'confirm', id: habit.id })
    }
    alice.context.scheduler = { createSchedule(input) {
        store.commands.saveSchedule(alice.context.commandScope, store.createSchedule(input))
    } }
    const automation = user => user.list().suggestions.find(card => card.kind === 'automation')
    const card = automation(alice)
    await store.proactive.respond(alice.context, { id: card.id, action: 'schedule', ...card.schedule })
    assert.equal(automation(alice), undefined)
    assert.ok(automation(bob))
})

test('an account switch during a device check invalidates all pending suggestion decisions', async t => {
    const { client } = fixture(t)
    const { list, send, context } = client('member:ha', 'member:alice')
    const { store, session } = context
    const [{ id }] = list().suggestions
    const before = session.sessionStamp
    const snapshot = Promise.withResolvers()
    context.getSnapshot = () => snapshot.promise
    const apply = send('apply', id)
    const dismiss = send('less', id)
    session.sessionStamp = 'new-login'
    snapshot.resolve(home())
    await assert.rejects(apply, { status: 409 })
    await assert.rejects(dismiss, { status: 409 })
    await assert.rejects(store.proactive.respond(context, {
        action: 'settings', frequency: 'off', sessionStamp: before,
    }), { status: 409 })
    assert.equal(context.apply.mock.callCount(), 0)
    assert.equal(list().suggestions.length, 1)
    assert.equal(client('member:ha', 'member:bob').list().suggestions.length, 1)
})

test('quiet hours and feedback apply to the member across restarts, not to other household members', async t => {
    const { client, reopen, advance } = fixture(t, { persistent: true, start: base - 3 * hour })
    const alice = client('member:alice')
    const bob = client('member:bob')
    assert.equal(alice.list().suggestions[0].notify, false)
    advance(hour)
    const [{ id, notify }] = alice.list().suggestions
    assert.equal(notify, true)
    assert.equal(alice.list().suggestions[0].notify, false)
    await alice.send('less', id)
    assert.deepEqual(alice.list().suggestions, [])
    assert.equal(bob.list().suggestions[0].notify, true)
    await bob.send('settings', 'off')
    assert.deepEqual(bob.list().suggestions, [])
    assert.ok(bob.list().reports.daily)
    reopen()
    const current = client('member:alice')
    assert.equal(client('member:bob').list().frequency, 'off')
    advance(7 * day - 1)
    assert.deepEqual(current.list().suggestions, [])
    advance(1)
    assert.equal(current.list().suggestions[0].notify, true)
    assert.match((await current.send('less', id)).message, /14 天/)
    advance(13 * day)
    assert.deepEqual(current.list().suggestions, [])
    advance(day)
    assert.equal(current.list().suggestions[0].notify, true)
})

test('dismissal lasts until Shanghai midnight and helpful feedback shortens the next interval', async t => {
    const { client, advance } = fixture(t, { start: base + 10 * hour })
    const alice = client('member:alice')
    const bob = client('member:bob')
    for (const [member, action] of [[alice, 'dismiss'], [bob, 'helpful']]) {
        const [{ id }] = member.list().suggestions
        await member.send(action, id)
        await assert.rejects(member.send(action, id), { status: 409 })
    }
    advance(4 * hour - 1)
    assert.deepEqual(alice.list().suggestions, [])
    advance(1)
    assert.equal(alice.list().suggestions[0].notify, false)
    advance(8 * hour)
    assert.equal(alice.list().suggestions[0].notify, false)
    assert.equal(bob.list().suggestions[0].notify, true)
    await alice.send('settings', 'less')
    advance(day)
    assert.equal(alice.list().suggestions[0].notify, false)
    advance(2 * day)
    assert.equal(alice.list().suggestions[0].notify, true)
    await assert.rejects(alice.send('settings', 'more'), { status: 400 })
})

test('stale, satisfied, missing and revoked targets cannot receive a command', async t => {
    const { client, advance } = fixture(t)
    const { list, send, context } = client('member:alex')
    const [{ id }] = list().suggestions
    advance(600_000)
    await assert.rejects(send('apply', id), { status: 409 })
    list()
    context.getSnapshot = async () => home(55)
    await assert.rejects(send('apply', id), { status: 409 })
    context.snapshot = null
    const absent = list()
    assert.equal(absent.snapshotAvailable, false)
    assert.deepEqual(absent.suggestions, [])
    assert.ok(absent.reports.weekly)
    context.snapshot = home()
    list()
    context.getSnapshot = async () => {
        context.session.ended = true
        return home()
    }
    await assert.rejects(send('apply', id), { status: 401 })
    assert.equal(context.apply.mock.callCount(), 0)
})

test('a deleted memory invalidates outstanding suggestions and removes its feedback', async t => {
    const { client } = fixture(t)
    const alice = client('member:alice')
    const bob = client('member:bob')
    const [{ id }] = bob.list().suggestions
    await alice.send('less', alice.list().suggestions[0].id)
    alice.context.store.deleteMemory('主卧湿度')
    await assert.rejects(bob.send('apply', id), { status: 409 })
    assert.deepEqual(bob.list().suggestions, [])
    alice.context.store.setMemory('主卧湿度', { value: '我喜欢把主卧湿度调到55%' })
    assert.equal(alice.list().suggestions.length, 1)
})

test('scheduled controls must still pass dashboard capability, scope and sensitivity checks when approved', () => {
    const input = { deviceId: 'test', entityId: 'humidifier.test', action: 'set_humidity', params: { humidity: 55 } }
    for (const mutate of [
        (d, e) => { d.controlBlocked = true },
        (d, e) => { e.controls[0].confirm = true },
        (d, e) => { e.controls[0].max = 50 },
        (d, e) => { e.domain = 'switch' },
        (d, e) => { e.state = 'unavailable' },
        (d, e) => { d.name = '监控摄像头' },
    ]) {
        const snapshot = home()
        const [device] = snapshot.devices
        mutate(device, device.entities[0])
        assert.throws(() => reviewControl(snapshot, input, true))
    }
})
