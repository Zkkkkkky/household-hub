import assert from 'node:assert/strict'
import test from 'node:test'
import { createHabitEvents, memberKey } from './habit-events.mjs'
import { createMemoryStore } from './memory-store.mjs'

const actor = 'sample-ha-account'
const id = 'humidifier.bedroom'
const lamp = 'light.desk'
const at = date => `2026-12-${String(date).padStart(2, '0')}T22:15:00+08:00`
const snapshot = {
    devices: [
        { name: '除湿机', room: '主卧', entities: [{ id, domain: 'humidifier' }] },
        { name: '台灯', room: '书房', entities: [{ id: lamp, domain: 'light' }] },
    ],
}

function change(date, entity = id) {
    return {
        entity_id: entity,
        old_state: {
            entity_id: entity, state: 'on', context: { id: 'before-' + date },
            attributes: entity === id ? { humidity: 65 } : { brightness: 51 },
        },
        new_state: {
            entity_id: entity, state: 'on', last_updated: at(date),
            context: { id: 'after-' + date, user_id: actor, parent_id: null },
            attributes: entity === id ? { humidity: 55 } : { brightness: 204 },
        },
    }
}

function fixture(t) {
    const store = createMemoryStore(':memory:', { habitClock: () => new Date(at(11)) })
    t.after(() => store.close())
    const admin = store.manager.forMember(memberKey('sample-admin'), true)
    const member = store.manager.forMember(memberKey(actor))
    const events = createHabitEvents(store.manager)
    const observe = t.mock.method(store.manager, 'observeHousehold')
    const enable = enabled => admin.manage({ action: 'settings', householdLearning: enabled })
    const list = () => admin.list({ category: 'habit', scope: 'household' }).memories
    return { store, admin, member, events, observe, enable, list }
}

test('household learning is opt-in, then three days of direct HA changes become a single admin-only suggestion', t => {
    const { store, admin, member, events, observe, enable, list } = fixture(t)
    assert.equal(store.manager.householdLearning(), false)
    assert.throws(() => member.manage({ action: 'settings', householdLearning: true }), { status: 403 })
    for (const date of [7, 8, 9]) events.onStateChange(change(date), snapshot)
    assert.equal(observe.mock.callCount(), 0)
    enable(true)
    assert.equal(store.manager.householdLearning(), true)
    assert.deepEqual(list(), [])
    for (const date of [7, 8]) events.onStateChange(change(date), snapshot)
    assert.deepEqual(list(), [])
    events.onStateChange(change(9), snapshot)
    const [event, account] = observe.mock.calls.at(-1).arguments
    assert.equal(account, memberKey(actor))
    assert.equal(event.source, 'ha_manual')
    assert.equal(event.outcomeStatus, 'updated')
    assert.equal(event.service, 'set_humidity')
    assert.deepEqual(event.params, { humidity: 55 })
    const candidates = list()
    assert.equal(candidates.length, 1)
    const [pending] = candidates
    assert.equal(pending.status, 'pending')
    assert.equal(pending.evidenceCount, 3)
    assert.match(pending.value, /主卧除湿机湿度设为55%/)
    assert.doesNotMatch(JSON.stringify(pending), /sample-ha-account|member:|humidifier\.bedroom|22:15/)
    assert.deepEqual(member.list().memories, [])
    assert.deepEqual(store.listMemories(), [])
    assert.throws(() => member.manage({ action: 'confirm', id: pending.id }), { status: 403 })
    admin.manage({ action: 'confirm', id: pending.id })
    const [confirmed] = member.list().memories
    assert.equal(confirmed.status, 'confirmed')
    assert.equal(confirmed.editable, false)
    assert.equal(confirmed.scope, 'household')
    assert.match(store.manager.sharedVoiceContext(), /55%/)
})

test('a personal opt-out excludes that HA actor and disabling household learning clears the accumulated samples', t => {
    const { member, events, enable, list } = fixture(t)
    enable(true)
    member.manage({ action: 'settings', habitLearning: false })
    for (const date of [7, 8, 9]) events.onStateChange(change(date), snapshot)
    assert.deepEqual(list(), [])
    member.manage({ action: 'settings', habitLearning: true })
    for (const date of [7, 8]) events.onStateChange(change(date), snapshot)
    assert.deepEqual(list(), [])
    enable(false)
    enable(true)
    events.onStateChange(change(9), snapshot)
    assert.deepEqual(list(), [])
    for (const date of [10, 11]) events.onStateChange(change(date), snapshot)
    assert.equal(list()[0].evidenceCount, 3)
    enable(false)
    assert.deepEqual(list(), [])
})

test('the one-minute local command filter suppresses HA readback echoes only for the target entity', t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at(7)) })
    const { events, observe, enable, list } = fixture(t)
    enable(true)
    for (const date of [7, 8, 9]) {
        t.mock.timers.setTime(Date.parse(at(date)))
        events.noteCommand(id)
        events.onStateChange(change(date), snapshot)
        t.mock.timers.tick(59_999)
        events.onStateChange(change(date), snapshot)
        events.onStateChange(change(date, lamp), snapshot)
    }
    assert.deepEqual(observe.mock.calls.map(call => call.arguments[0].entityId), [lamp, lamp, lamp])
    const patterns = list()
    assert.equal(patterns.length, 1)
    assert.match(patterns[0].value, /书房台灯亮度设为80%/)
    t.mock.timers.tick(1)
    events.onStateChange(change(9), snapshot)
    assert.equal(observe.mock.calls.at(-1).arguments[0].entityId, id)
    for (const date of [10, 11]) events.onStateChange(change(date), snapshot)
    assert.ok(list().some(item => item.value.includes('主卧除湿机湿度设为55%')))
})

test('automations, unattributed changes, telemetry, stale states and unrecognized or blocked devices are never observed', t => {
    const { events, observe, enable, list } = fixture(t)
    enable(true)
    const blocked = structuredClone(snapshot)
    blocked.devices[0].controlBlocked = true
    for (const date of [7, 8, 9]) {
        const event = change(date)
        events.onStateChange(event, undefined)
        events.onStateChange(event, { devices: [] })
        events.onStateChange(event, blocked)
        events.onStateChange({ ...event, old_state: null }, snapshot)
        events.onStateChange({ ...event, new_state: null }, snapshot)
        events.onStateChange({ ...event, old_state: { ...event.old_state, state: 'unavailable' } }, snapshot)
        events.onStateChange({ ...event, old_state: { ...event.old_state, entity_id: lamp } }, snapshot)
        const context = event.new_state.context
        for (const update of [
            { context: null }, { context: { ...context, user_id: null } }, { context: { ...context, user_id: '  ' } },
            { context: { ...context, parent_id: 'automation-trigger' } },
            { context: { ...context, id: event.old_state.context.id } },
            { state: 'unknown' }, { entity_id: lamp },
            { attributes: { current_humidity: 52, humidity: 65 } },
            { attributes: { humidity: '55' } },
        ]) {
            events.onStateChange({ ...event, new_state: { ...event.new_state, ...update } }, snapshot)
        }
    }
    assert.equal(observe.mock.callCount(), 0)
    assert.deepEqual(list(), [])
})
