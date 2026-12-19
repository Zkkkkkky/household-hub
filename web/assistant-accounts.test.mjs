import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { memberKey } from './habit-events.mjs'
import { createMemoryStore } from './memory-store.mjs'

const parent = memberKey('test-ha')
const secondParent = memberKey('another-ha')
const password = 'test-only-account-password-93'
const defaults = { thinking: false, autoSpeak: false, voice: '' }
const session = (owner = parent) => ({ owner, sessionStamp: 'mock-stamp' })
const run = (accounts, login, input) => {
    if (input.action !== 'create') return accounts.authenticate(login, input, () => {})
    accounts.rememberMember(login.owner)
    return accounts.provision(login.owner, input)
}
const create = (name, pass = password) => ({ action: 'create', name, password: pass })
const unlock = (name, pass = password) => ({ action: 'login', name, password: pass })

function fixture(t, persistent = false) {
    const folder = persistent && mkdtempSync(join(tmpdir(), 'assistant-accounts-'))
    const path = folder ? join(folder, 'butler.sqlite') : ':memory:'
    let store = createMemoryStore(path)
    t.after(() => {
        store.close()
        if (folder) rmSync(folder, { recursive: true, force: true })
    })
    return {
        store, path,
        reopen() {
            store.close()
            store = createMemoryStore(path)
            return store
        },
    }
}

test('first assistant account keeps the existing chat, memory and preferences, with a separate unlock on every new login', async t => {
    const { store, reopen } = fixture(t, true)
    const { accounts } = store
    const phone = session()
    assert.deepEqual(accounts.resolve(phone), { owner: parent, protected: false, name: '' })
    assert.deepEqual(accounts.view(phone, true).preferences, defaults)
    assert.equal(accounts.resolve({}), null)
    assert.throws(() => accounts.preferences({}, { thinking: true }), { status: 423 })
    const original = store.manager.forMember(parent)
    original.manage({ action: 'settings', voiceMemory: true, habitLearning: false })
    original.manage({ action: 'create', memory: { key: '饮品', value: '喜欢桂花茶' } })
    store.appendExchange(parent, ['周末画什么？'], '画兰花吧。')
    accounts.preferences(phone, { thinking: true, voice: 'Sunny' })
    phone.assistant = await run(accounts, phone, create('  Ａlice  '))
    assert.equal(phone.assistant.first, true)
    assert.deepEqual(accounts.resolve(phone), { owner: parent, protected: true, name: 'Alice' })
    const restored = reopen()
    const desktop = { ...session(), trusted: {} }
    assert.equal(restored.accounts.resolve(desktop), null)
    const locked = restored.accounts.view(desktop, true)
    assert.equal(locked.locked, true)
    assert.equal(locked.name, '')
    assert.deepEqual(locked.preferences, defaults)
    assert.throws(() => restored.accounts.preferences(desktop, { thinking: false }), { status: 423 })
    desktop.assistant = await run(restored.accounts, desktop, unlock('aLICE'))
    const { owner } = restored.accounts.resolve(desktop)
    assert.equal(owner, parent)
    assert.deepEqual(restored.historyPage(owner).turns.map(row => row.content), ['周末画什么？', '画兰花吧。'])
    const current = restored.manager.forMember(owner)
    assert.match(current.context('饮品'), /桂花茶/)
    assert.equal(current.preferences().voiceMemory, true)
    assert.equal(current.preferences().habitLearning, false)
    const view = restored.accounts.view(desktop, true)
    assert.deepEqual(view.preferences, { ...defaults, thinking: true, voice: 'Sunny' })
    for (const key of ['parent', 'owner', 'verifier', 'salt', 'version', 'password']) assert.ok(!(key in view))
})

test('each assistant account has a fresh salt and verifier, with no plaintext in SQLite or its journal', async t => {
    const { store: { accounts }, path } = fixture(t, true)
    const login = session()
    login.assistant = await run(accounts, login, create('甲'))
    const second = await run(accounts, login, create('乙'))
    assert.notEqual(second.owner, parent)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
        const rows = db.prepare('SELECT salt, verifier FROM assistant_accounts').all()
        assert.equal(rows.length, 2)
        for (const row of rows) {
            assert.ok(row.salt instanceof Uint8Array && row.salt.length >= 16)
            assert.ok(row.verifier instanceof Uint8Array && row.verifier.length >= 32)
        }
        assert.notDeepEqual(rows[0].salt, rows[1].salt)
        assert.notDeepEqual(rows[0].verifier, rows[1].verifier)
    } finally {
        db.close()
    }
    for (const file of [path, path + '-wal', path + '-journal']) {
        if (existsSync(file)) assert.equal(readFileSync(file).includes(password), false)
    }
})

test('a shared HA identity can switch assistant accounts without inheriting another profile or choosing its owner key', async t => {
    const { store } = fixture(t)
    const { accounts } = store
    const alice = session()
    alice.assistant = await run(accounts, alice, create('Alice'))
    accounts.preferences(alice, { autoSpeak: true })
    store.appendExchange(parent, ['私人对话'], '只给本人。')
    store.manager.forMember(parent).manage({ action: 'settings', autoRemember: false, voiceMemory: true })
    const bob = session()
    bob.assistant = await run(accounts, bob, { ...create('小明', 'different-pass'), owner: parent, parent: secondParent })
    const { owner } = accounts.resolve(bob)
    assert.notEqual(owner, parent)
    assert.notEqual(owner, secondParent)
    assert.deepEqual(store.historyPage(owner).turns, [])
    assert.equal(store.manager.forMember(owner).preferences().autoRemember, true)
    assert.equal(store.manager.forMember(owner).preferences().voiceMemory, false)
    assert.deepEqual(accounts.view(bob, true).preferences, defaults)
    accounts.preferences(bob, { voice: 'Cherry' })
    accounts.preferences(bob, { thinking: true })
    assert.deepEqual(accounts.view(bob, true).preferences, { ...defaults, voice: 'Cherry', thinking: true })
    assert.deepEqual(accounts.view(alice, true).preferences, { ...defaults, autoSpeak: true })
    const otherDevice = session()
    otherDevice.assistant = await run(accounts, otherDevice, { ...unlock('小明', 'different-pass'), owner: parent })
    assert.equal(accounts.resolve(otherDevice).owner, owner)
    assert.deepEqual(accounts.view(otherDevice, true).preferences, accounts.view(bob, true).preferences)
    await assert.rejects(run(accounts, otherDevice, create('ＡＬＩＣＥ')), { status: 409 })
})

test('the same account name under another HA identity has an independent password and cannot reuse another session', async t => {
    const { store: { accounts } } = fixture(t)
    const alice = session()
    alice.assistant = await run(accounts, alice, create('家庭成员'))
    const bob = session(secondParent)
    bob.assistant = await run(accounts, bob, create('家庭成员', 'another-password'))
    assert.equal(accounts.resolve(bob).owner, secondParent)
    assert.equal(accounts.resolve({ ...bob, assistant: alice.assistant }), null)
    await assert.rejects(run(accounts, bob, { ...unlock('家庭成员'), parent, owner: parent }), { status: 403 })
    await assert.rejects(run(accounts, bob, unlock('不存在的名字')), { status: 403 })
    assert.equal(accounts.resolve(bob).owner, secondParent)
})

test('changing a password requires the old password and revokes all prior versions for that account', async t => {
    const { store: { accounts } } = fixture(t)
    const a = session()
    const change = { action: 'changePassword', oldPassword: password, password: 'new-test-only-password' }
    await assert.rejects(run(accounts, a, change), { status: 423 })
    a.assistant = await run(accounts, a, create('甲'))
    const b = { ...session(), assistant: await run(accounts, a, create('乙')) }
    const previous = { ...session(), assistant: await run(accounts, session(), unlock('甲')) }
    await assert.rejects(run(accounts, a, { ...change, oldPassword: 'incorrect-password' }), { status: 403 })
    assert.ok(accounts.resolve(previous))
    a.assistant = await run(accounts, a, change)
    assert.equal(a.assistant.version, previous.assistant.version + 1)
    assert.equal(accounts.resolve(previous), null)
    assert.throws(() => accounts.preferences(previous, { autoSpeak: true }), { status: 423 })
    await assert.rejects(run(accounts, previous, change), { status: 423 })
    await assert.rejects(run(accounts, session(), unlock('甲')), { status: 403 })
    assert.deepEqual(await run(accounts, session(), unlock('甲', change.password)), a.assistant)
    assert.equal(accounts.resolve(b).name, '乙')
})

test('invalid names, credential lengths and preference patches are rejected without partial writes', async t => {
    const { store: { accounts } } = fixture(t)
    const login = session()
    for (const input of [create(''), create('   '), create('姓名/名字'), create('名'.repeat(25)), create(null),
        create('甲', '短'.repeat(7)), create('甲', ' '.repeat(8)), create('甲', '🪴'.repeat(129)),
        create('甲', 12345678), { action: 'reset' }]) {
        await assert.rejects(run(accounts, login, input), { status: 400 })
    }
    for (const patch of [null, [], {}, 'yes', { owner: secondParent, thinking: true }, { autoSpeak: 1 },
        { thinking: 'true' }, { voice: 'unknown' }, { voice: ['Cherry'] }, { autoRemember: true }]) {
        assert.throws(() => accounts.preferences(login, patch), { status: 400 })
    }
    assert.deepEqual(accounts.view(login, false).preferences, defaults)
    accounts.preferences(login, { voice: 'Sunny' })
    accounts.preferences(login, { voice: '' })
    assert.deepEqual(accounts.view(login, true).preferences, defaults)
})

test('concurrent first claims cannot both inherit old records and stale authorizations cannot commit', async t => {
    const { store: { accounts } } = fixture(t)
    const login = session()
    const denied = new Error('stale grant')
    accounts.rememberMember(login.owner)
    await assert.rejects(accounts.provision(login.owner, create('中止'), () => { throw denied }), denied)
    assert.equal(accounts.resolve(login).protected, false)
    const results = await Promise.allSettled(['甲', '乙'].map(name => run(accounts, session(), create(name))))
    const granted = results.filter(r => r.status === 'fulfilled')
    assert.equal(granted.length, 1)
    assert.equal(granted[0].value.owner, parent)
    assert.equal(results.find(r => r.status === 'rejected').reason.status, 409)
    login.assistant = granted[0].value
    const { name } = accounts.resolve(login)
    const changes = await Promise.allSettled(['new-password-a', 'new-password-b'].map(pass =>
        run(accounts, login, { action: 'changePassword', password: pass, oldPassword: password })))
    assert.equal(changes.filter(r => r.status === 'fulfilled').length, 1)
    assert.equal(changes.find(r => r.status === 'rejected').reason.status, 409)
    assert.equal(accounts.resolve(login), null)
    const accepted = changes[0].status === 'fulfilled' ? 'new-password-a' : 'new-password-b'
    assert.equal((await run(accounts, session(), unlock(name, accepted))).version, 2)
})

test('failed unlocks share a quota across sessions of the same HA identity, and the quota expires', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
    const { store: { accounts } } = fixture(t)
    const attempt = login => run(accounts, login, unlock('未注册'))
    for (let i = 0; i < 8; i++) await assert.rejects(attempt(session()), { status: 403 })
    await assert.rejects(attempt(session()), { status: 429 })
    await assert.rejects(attempt(session(secondParent)), { status: 403 })
    t.mock.timers.tick(60_001)
    await assert.rejects(attempt(session()), { status: 403 })
})
