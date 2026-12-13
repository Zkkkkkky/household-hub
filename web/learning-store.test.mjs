import assert from 'node:assert/strict'
import test from 'node:test'
import { createMemoryStore } from './memory-store.mjs'

function fixture(t) {
    let clock = new Date('2026-12-09T23:00:00+08:00')
    const store = createMemoryStore(':memory:', { habitClock: () => clock })
    t.after(() => store.close())
    const admin = store.manager.forMember('member:admin', true)
    const member = store.manager.forMember('member:second')
    const household = { observe: event => store.manager.observeHousehold(event, 'member:second') }
    function record(target, days = [7, 8, 9], humidity = 55, override = {}) {
        for (const date of days) {
            target.observe({
                source: target === household ? 'ha_manual' : 'dashboard',
                room: '主卧', deviceName: '除湿机', entityId: 'humidifier.bedroom',
                domain: 'humidifier', service: 'set_humidity', params: { humidity },
                outcomeStatus: 'updated',
                createdAt: `2026-12-${String(date).padStart(2, '0')}T22:15:00+08:00`,
                ...override,
            })
        }
    }
    return {
        store, member, admin, household, record,
        advance(days) { clock = new Date(clock.getTime() + days * 86400_000) },
    }
}

const habits = user => user.list({ category: 'habit' }).memories
const change = (user, flags) => user.manage({ action: 'settings', ...flags })

test('memory settings are independent per member and only admins can opt in the household', t => {
    const { admin, member, store } = fixture(t)
    assert.deepEqual(admin.preferences(), {
        autoRemember: true, habitLearning: true, voiceMemory: false, householdLearning: false,
    })
    assert.equal('householdLearning' in member.preferences(), false)
    assert.throws(() => change(member, { householdLearning: true, voiceMemory: true }), { status: 403 })
    assert.throws(() => change(admin, { habitLearning: 'off' }), { status: 400 })
    assert.throws(() => change(admin, { voiceMemory: 1, autoRemember: false }), { status: 400 })
    assert.equal(admin.preferences().autoRemember, true)
    change(admin, { voiceMemory: true })
    change(admin, { householdLearning: true })
    change(admin, { habitLearning: false })
    change(admin, { autoRemember: false })
    assert.deepEqual(admin.preferences(), {
        autoRemember: false, habitLearning: false, voiceMemory: true, householdLearning: true,
    })
    assert.deepEqual(member.preferences(), { autoRemember: true, habitLearning: true, voiceMemory: false })
    const reconnected = store.manager.forMember('member:admin', true)
    assert.deepEqual(reconnected.preferences(), admin.preferences())
    change(member, { autoRemember: false, voiceMemory: true })
    assert.deepEqual(member.preferences(), { autoRemember: false, habitLearning: true, voiceMemory: true })
    assert.ok(store.manager.householdLearning())
})

test('personal observations are pending until explicitly confirmed and new parameters require separate approval', t => {
    const { admin, member, store, record, advance } = fixture(t)
    change(member, { autoRemember: false })
    record(member, [7, 8], 55)
    for (const outcomeStatus of ['failed', 'unconfirmed', 'submitted', 'already_set', undefined]) {
        record(member, [9], 55, { outcomeStatus })
    }
    assert.deepEqual(habits(member), [])
    record(member, [9], 55, { source: 'omni' })
    const [pending] = habits(member)
    assert.equal(pending.status, 'pending')
    assert.equal(pending.scope, 'personal')
    assert.equal(pending.source, 'habit')
    assert.equal(pending.evidenceCount, 3)
    assert.equal(pending.lastSeenAt, '2026-12-09T14:00:00.000Z')
    assert.equal(habits(member)[0].id, pending.id)
    assert.equal(member.context('卧室湿度'), '')
    assert.equal(member.voiceContext('湿度'), '')
    assert.deepEqual(member.recall(), [])
    assert.deepEqual(habits(admin), [])
    assert.throws(() => admin.manage({ action: 'confirm', id: pending.id }), { status: 404 })
    member.manage({ action: 'confirm', id: pending.id })
    assert.equal(habits(member).length, 1)
    assert.equal(habits(member)[0].confidence, 1)
    assert.match(member.context('湿度'), /55%/)
    assert.equal(store.listMemories().length, 0)
    advance(7)
    record(member, [10, 11, 14], 60, { source: 'chat_tier1' })
    const correction = habits(member).find(item => item.status === 'pending')
    assert.equal(correction.key, pending.key)
    assert.match(correction.value, /60%/)
    assert.doesNotMatch(member.context('湿度'), /60%/)
    assert.match(member.context('湿度'), /55%/)
    member.manage({ action: 'confirm', id: correction.id })
    assert.equal(habits(member).length, 1)
    assert.doesNotMatch(member.context('湿度'), /55%/)
    assert.match(member.context('湿度'), /60%/)
    change(member, { habitLearning: false })
    assert.match(member.context('湿度'), /60%/)
    member.manage({ action: 'delete', id: correction.id })
    change(member, { habitLearning: true })
    assert.deepEqual(habits(member), [])
    assert.deepEqual(member.recall(), [])
})

test('only manually attributed HA events can reach household review, and other members see only confirmed patterns', t => {
    const { admin, member, household, store, record } = fixture(t)
    record(household)
    change(admin, { householdLearning: true, habitLearning: false })
    for (const source of ['dashboard', 'omni', 'chat', 'automation', 'unknown']) record(household, undefined, 55, { source })
    record(admin)
    change(member, { habitLearning: false })
    record(household)
    assert.deepEqual(habits(admin), [])
    change(member, { habitLearning: true })
    record(household)
    const [pending] = habits(admin)
    assert.equal(pending.scope, 'household')
    assert.equal(pending.editable, true)
    assert.deepEqual(habits(member), [])
    assert.deepEqual(store.listMemories(), [])
    assert.equal(store.manager.sharedVoiceContext(), '')
    assert.throws(() => member.manage({ action: 'confirm', id: pending.id }), { status: 403 })
    admin.manage({ action: 'confirm', id: pending.id })
    assert.equal(habits(member)[0].editable, false)
    assert.match(store.manager.sharedVoiceContext(), /55%/)
    assert.match(member.context('湿度'), /55%/)
    assert.throws(() => member.manage({ action: 'delete', id: pending.id }), { status: 403 })
    admin.manage({ action: 'delete', id: pending.id })
    assert.equal(store.manager.sharedVoiceContext(), '')
    assert.deepEqual(habits(admin), [])
    assert.deepEqual(habits(member), [])
})

test('ignoring, disabling, deleting and editing suggestions do not repopulate them from old evidence', t => {
    const { admin, member, household, record, advance } = fixture(t)
    change(admin, { householdLearning: true })
    for (const target of [admin, member, household]) record(target)
    const personal = habits(admin).find(item => item.scope === 'personal')
    assert.equal(habits(admin).length, 2)
    admin.manage({ action: 'ignore', id: personal.id })
    assert.equal(habits(admin).length, 1)
    assert.equal(habits(admin)[0].scope, 'household')
    change(admin, { householdLearning: false })
    change(admin, { householdLearning: true })
    assert.deepEqual(habits(admin), [])
    advance(7)
    record(admin, [10, 11, 14])
    assert.deepEqual(habits(admin), [])
    const [candidate] = habits(member)
    member.manage({ action: 'delete', id: candidate.id })
    assert.deepEqual(habits(member), [])
    record(member, [10, 11])
    assert.deepEqual(habits(member), [])
    record(member, [14])
    const [fresh] = habits(member)
    assert.notEqual(fresh.id, candidate.id)
    change(member, { habitLearning: false })
    record(member, [14, 15, 16])
    change(member, { habitLearning: true })
    assert.deepEqual(habits(member), [])
    record(member, [14, 15, 16])
    const [toEdit] = habits(member)
    member.manage({ action: 'update', id: toEdit.id, memory: { key: '我的除湿偏好', value: '睡前 50%' } })
    assert.equal(habits(member).length, 1)
    assert.equal(habits(member)[0].source, 'manual')
    assert.equal(habits(member)[0].evidenceCount, undefined)
    member.manage({ action: 'confirm', id: toEdit.id })
    assert.match(member.context('除湿'), /50%/)
})

test('review confidence ages and inconsistent evidence or an expired pattern removes the pending row', t => {
    const { admin, member, record, advance } = fixture(t)
    record(admin)
    record(member)
    const [original] = habits(member)
    advance(7)
    const [aged] = habits(member)
    assert.equal(aged.id, original.id)
    assert.ok(aged.confidence < original.confidence)
    record(member, [10, 11], 63)
    assert.deepEqual(habits(member), [])
    assert.equal(habits(admin).length, 1)
    advance(24)
    assert.deepEqual(habits(admin), [])
    assert.deepEqual(admin.recall(), [])
})

test('a stale review cannot silently confirm a pattern that has since expired', t => {
    const { admin, record, advance } = fixture(t)
    record(admin)
    const [original] = habits(admin)
    advance(31)
    assert.throws(() => admin.manage({ action: 'confirm', id: original.id }), { status: 409 })
    assert.deepEqual(admin.recall(), [])
    assert.deepEqual(habits(admin), [])
})

test('changed evidence invalidates an open review and never overwrites a manual value without confirmation', t => {
    const { member, record, advance } = fixture(t)
    record(member)
    const [pending] = habits(member)
    member.manage({ action: 'create', memory: { key: pending.key, value: '主卧湿度 51%', pinned: true } })
    advance(8)
    record(member, [10, 11, 14, 15, 16, 17], 60)
    // A different setpoint now dominates, but the review screen is still showing 55%.
    assert.throws(() => member.manage({ action: 'confirm', id: pending.id }), { status: 409 })
    const refreshed = habits(member).find(item => item.status === 'pending')
    assert.notEqual(refreshed.id, pending.id)
    assert.match(refreshed.value, /60%/)
    assert.throws(() => member.manage({ action: 'confirm', id: pending.id }), { status: 404 })
    assert.match(member.context('主卧湿度'), /51%/)
    assert.doesNotMatch(member.context('主卧湿度'), /55%|60%/)
})

test('forgetting an exact habit title clears both the approved fact and the evidence that suggested it', t => {
    const { member, admin, record } = fixture(t)
    record(member)
    record(admin)
    const [pending] = habits(member)
    member.manage({ action: 'confirm', id: pending.id })
    assert.equal(member.forget('忘掉我的' + pending.key).historyChanged, true)
    assert.deepEqual(habits(member), [])
    assert.deepEqual(member.recall({ query: '主卧湿度' }), [])
    assert.equal(habits(admin).length, 1)
})
