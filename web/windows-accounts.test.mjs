import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { memberKey } from './habit-events.mjs'
import { createAppGrant } from './auth/app-grant.mjs'
import { createAssistantAccounts } from './auth/assistant-accounts.mjs'
import { createDeviceAccess } from './auth/device-access.mjs'
import { createRemoteComputers } from './auth/remote-computers.mjs'
import { createTrustedPhones } from './auth/trusted-phones.mjs'
import { deviceNameKey } from './devices/names.mjs'
import { createMemoryStore } from './memory-store.mjs'
import { panelAccounts } from './windows-accounts.mjs'

const script = fileURLToPath(new URL('./windows-accounts.mjs', import.meta.url))
const parent = memberKey('ha-test-one')
const other = memberKey('ha-test-two')
const password = 'local-test-密码-one'
const changed = 'local-test-密码-two'
const create = { op: 'create', parent, name: '小禾', password }
const list = { op: 'list' }
const unlinked = { owner: '', label: '', pending: false }
const target = ({ owner, version }) => ({ owner, version })

function addTransfer(store, owner) {
    const now = Date.now()
    const id = store.transfers.reserve(owner, 'private-transfer.txt', 100, { maxFiles: 5, quotaBytes: 1024 }, now)
    return store.transfers.publish(owner, id, 24, now)
}

function fixture(t) {
    const directory = mkdtempSync(join(tmpdir(), 'butler accounts-'))
    const path = resolve(directory, '控制台.sqlite')
    const store = createMemoryStore(path)
    const db = new DatabaseSync(path)
    t.after(() => {
        db.close()
        store.close()
        rmSync(directory, { recursive: true, force: true })
    })
    function cli(request, status = 0) {
        // Match the panel's stdin protocol. Never read the real dashboard.env
        // or use the real account database, even for malformed requests.
        const child = spawnSync(process.execPath, [script], {
            cwd: directory, env: { HOUSEHOLD_STATE_DB: path, SystemRoot: process.env.SystemRoot },
            input: typeof request === 'string' ? request : JSON.stringify(request),
            encoding: 'utf8', windowsHide: true, timeout: 15_000,
        })
        assert.ifError(child.error)
        assert.doesNotMatch(child.stdout + child.stderr, /local-test-密码|private-chat|private-memory|private-transfer|salt|verifier|password/i)
        assert.equal(child.status, status, child.stdout)
        const value = JSON.parse(child.stdout)
        if (status) assert.deepEqual(Object.keys(value), ['error'])
        return value
    }
    async function login(name = create.name, pass = password, owner = parent) {
        const session = { owner }
        session.assistant = await store.accounts.authenticate(session,
            { action: 'login', name, password: pass }, () => {})
        return session
    }
    return { store, db, cli, login, panel: input => panelAccounts(db, input) }
}

test('the native list discovers separate historical HA identities and discloses only account metadata', async t => {
    const { store, cli, panel, login } = fixture(t)
    assert.deepEqual(cli(list), { accounts: [], parents: [], app: unlinked, message: '' })
    store.appendExchange(parent, ['private-chat'], '原有回复')
    store.manager.forMember(other).manage({ action: 'create', memory: { key: '喜好', value: 'private-memory' } })
    store.setMemory('家庭规则', { value: 'private-memory' })
    store.appendExchange('member:assistant_abcdef', ['private-chat'], '不属于 HA 用户')
    store.appendExchange('member:' + 'z'.repeat(64), ['private-chat'], '不合法的用户标识')
    const found = cli(list)
    assert.deepEqual(found.parents.map(item => item.parent).sort(), [parent, other].sort())
    assert.ok(found.parents.every(item => !item.protected))
    assert.deepEqual(found.accounts, [])
    store.accounts.rememberMember(parent, '同名成员')
    store.accounts.rememberMember(other, '同名成员')
    const first = cli(create)
    assert.match(first.message, /保留/)
    assert.deepEqual(first.accounts, [{ parent, owner: parent, version: 1, name: create.name }])
    assert.equal(store.accounts.resolve({ owner: parent }), null)
    const phone = await login()
    assert.equal(store.historyPage(store.accounts.resolve(phone).owner).turns[0].content, 'private-chat')
    await panel({ ...create, parent: other, password: changed })
    await assert.rejects(login(create.name, password, other), { status: 403 })
    const second = await login(create.name, changed, other)
    assert.match(store.manager.forMember(store.accounts.resolve(second).owner).context('喜好'), /private-memory/)
    const result = cli(list)
    assert.deepEqual(Object.keys(result).sort(), ['accounts', 'app', 'message', 'parents'])
    assert.deepEqual(result.accounts.map(row => row.owner).sort(), [parent, other].sort())
    for (const row of result.accounts) assert.deepEqual(Object.keys(row).sort(), ['name', 'owner', 'parent', 'version'])
    for (const row of result.parents) {
        assert.deepEqual(Object.keys(row).sort(), ['label', 'parent', 'protected'])
        assert.equal(row.protected, true)
        assert.match(row.label, /^同名成员/)
    }
    assert.notEqual(result.parents[0].label, result.parents[1].label)
})

test('the Windows panel lists active trust records without credentials and revokes only the selected browser', async t => {
    const { store, db, cli, panel } = fixture(t)
    const listComputers = { op: 'listComputers' }
    assert.deepEqual(cli(listComputers), { computers: [], message: '' })
    store.accounts.rememberMember(parent)
    store.accounts.rememberMember(other)
    const [account] = cli(create).accounts
    const origin = 'https://example.test'
    const start = Date.now() - 60_000
    const lifetime = 30 * 24 * 60 * 60 * 1000
    let time = start
    const trust = createRemoteComputers(db, { now: () => time })
    const first = trust.issue({ owner: parent, assistant: target(account), origin,
        credentialId: 'test-key', device: 'Chrome · Windows' })
    const second = trust.issue({ owner: other, origin, credentialId: 'other-key', device: 'Safari · macOS' })
    time += 20_000
    const restored = trust.rotate(first.token, origin, first)
    const member = { id: second.id, name: '家庭成员', device: 'Safari · macOS',
        createdAt: start, lastUsedAt: start, expiresAt: start + lifetime }
    assert.deepEqual(cli(listComputers), { computers: [
        { id: first.id, name: create.name, device: 'Chrome · Windows',
            createdAt: start, lastUsedAt: time, expiresAt: start + lifetime },
        member,
    ], message: '' })
    const revoke = { op: 'revokeComputer', id: first.id }
    for (const id of [null, [], 'f'.repeat(31), 'A'.repeat(32), 'g'.repeat(32), restored.token]) {
        await assert.rejects(panel({ ...revoke, id }), { status: 400 })
    }
    cli({ ...revoke, owner: account.owner }, 1)
    cli({ ...listComputers, id: first.id }, 1)
    assert.equal(trust.active(restored), true)
    const result = cli(revoke)
    assert.match(result.message, /立即断开/)
    assert.deepEqual(result.computers, [member])
    assert.equal(trust.active(restored), false)
    assert.equal(trust.find(restored.token, origin), null)
    assert.match(cli(revoke).message, /已失效或已撤销/)
    assert.equal(trust.active(second), true)
    assert.deepEqual(cli(listComputers).computers, [member])
    assert.deepEqual(cli({ ...revoke, id: second.id }).computers, [])
    assert.deepEqual(cli(list).accounts, [account])
})

test('trusted phones are listed without keys and revoked by exact record, independently of other entrances and browsers', async t => {
    const { store, db, cli, panel } = fixture(t)
    const query = { op: 'listPhones' }
    assert.deepEqual(cli(query), { phones: [], message: '' })
    store.accounts.rememberMember(parent)
    const [account] = cli(create).accounts
    const assistant = target(account)
    const created = Date.now() - 60_000
    const phones = createTrustedPhones(db, { now: () => created })
    const origin = 'https://example.test:8443'
    const device = '测试手机'
    const issue = scope => phones.issue({
        scope, origin: scope === 'home' ? 'https://192.168.50.100:8766' : origin,
        owner: parent, assistant, device, binding: 'a'.repeat(64),
        publicKey: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    })
    const home = issue('home')
    const remote = issue('remote')
    const browser = createRemoteComputers(db).issue({ owner: parent, assistant, origin, credentialId: 'key', device: 'Chrome · Windows' })
    const result = cli(query)
    assert.equal(result.phones.length, 2)
    assert.equal(result.message, '')
    for (const [scope, record] of [['home', home], ['remote', remote]]) {
        const row = result.phones.find(item => item.id === record.id)
        assert.deepEqual(row, { id: record.id, name: create.name, scope, device, createdAt: created, lastUsedAt: created })
    }
    const revoke = { op: 'revokePhone', id: remote.id }
    for (const id of [null, [], remote.id.slice(0, 8), 'A'.repeat(32), 'g'.repeat(32), 'a'.repeat(64)]) {
        await assert.rejects(panel({ ...revoke, id }), { status: 400 })
    }
    cli({ ...revoke, owner: account.owner }, 1)
    cli({ ...query, id: home.id }, 1)
    assert.deepEqual(cli({ ...revoke, id: browser.id }).phones, result.phones)
    assert.deepEqual(cli(query), result)
    assert.equal(phones.active(remote), true)
    const revoked = cli(revoke)
    assert.match(revoked.message, /已撤销信任.*立即断开/)
    assert.deepEqual(revoked.phones, result.phones.filter(row => row.id === home.id))
    assert.equal(phones.active(remote), false)
    assert.equal(phones.active(home), true)
    assert.match(cli(revoke).message, /已失效或已撤销/)
    assert.deepEqual(cli(query).phones, revoked.phones)
    assert.equal(cli({ op: 'listComputers' }).computers[0].id, browser.id)
    assert.deepEqual(cli({ ...revoke, id: home.id }).phones, [])
    assert.deepEqual(cli(list).accounts, [account])
})

test('device permissions isolate sibling accounts and entrances, apply live and reject stale or impossible grants', async t => {
    const { store, db, panel } = fixture(t)
    store.accounts.rememberMember(parent)
    const [first] = (await panel(create)).accounts
    const second = (await panel({ ...create, name: '小满' })).accounts.find(row => row.owner !== first.owner)
    const access = createDeviceAccess(db)
    const camera = deviceNameKey('tplink', 'pairing-a')
    const nursery = deviceNameKey('kudouding', 'pairing-b')
    const lamp = deviceNameKey('ha', 'lamp')
    const preview = ['visible', 'preview']
    const all = ['visible', 'control', 'preview', 'vision']
    const inventory = scope => ({
        devices: [
            { id: camera, directCamera: true, originalName: '双摄', room: '餐厅',
                capabilities: scope === 'home' ? all : preview, defaults: scope === 'home' ? all : [] },
            { id: nursery, directCamera: true, originalName: '酷豆丁', room: '卧室',
                capabilities: scope === 'home' ? all : preview, defaults: scope === 'home' ? all : [] },
            { id: lamp, originalName: '灯', room: '书房', capabilities: ['visible'], defaults: ['visible'] },
        ], warning: '',
    })
    const read = { op: 'deviceAccess', ...target(first), scope: 'remote' }
    const save = { ...read, op: 'saveDeviceAccess', revision: 0, changes: { [camera]: preview, [lamp]: [] } }
    const run = request => panelAccounts(db, request, inventory)
    const pick = result => result.devices.find(device => device.id === camera)
    assert.deepEqual(pick(await run(read)).granted, [])
    assert.equal(access.forOwner(first.owner, 'remote').allows('tplink', 'pairing-a', 'preview'), false)
    const canPreview = (account, scope, version = 'pairing-b') =>
        access.forOwner(account.owner, scope).allows('kudouding', version, 'preview')
    assert.equal(canPreview(first, 'remote'), false)
    assert.equal(canPreview(first, 'home'), true)
    for (const invalid of [{ ...read, scope: 'all' }, { ...read, capabilities: all },
        { ...save, changes: { [nursery]: all } }, { ...save, changes: { [nursery]: ['preview'] } },
        { ...save, changes: { [camera]: all } }, { ...save, changes: { [camera]: ['visible'] } },
        { ...save, changes: { [camera]: preview, [lamp]: ['visible', 'control'] } }]) {
        await assert.rejects(run(invalid), { status: 400 })
    }
    assert.equal((await run(read)).revision, 0)
    const saved = await run(save)
    assert.equal(saved.revision, 1)
    assert.equal(pick(saved).inherited, false)
    assert.deepEqual(pick(saved).granted, preview)
    assert.equal(access.forOwner(first.owner, 'remote').allows('tplink', 'pairing-a', 'preview'), true)
    assert.equal(canPreview(first, 'remote'), false)
    assert.equal(access.forOwner(first.owner, 'remote').allows('ha', 'lamp', 'visible'), false)
    assert.deepEqual(pick(await run({ ...read, scope: 'home' })).granted, all)
    assert.deepEqual(pick(await run({ ...read, ...target(second) })).granted, [])
    await assert.rejects(run(save), { status: 409 })
    const grant = await run({ ...save, revision: 1, changes: { [nursery]: preview } })
    assert.deepEqual(grant.devices.find(d => d.id === nursery).granted, preview)
    assert.equal(canPreview(first, 'remote'), true)
    assert.equal(canPreview(first, 'remote', 'replacement'), false)
    assert.equal(canPreview(second, 'remote'), false)
    for (const module of ['control', 'vision']) {
        assert.equal(access.forOwner(first.owner, 'remote').allows('kudouding', 'pairing-b', module), false)
    }
    const restore = { ...save, revision: 2, changes: { [camera]: null, [nursery]: null } }
    await assert.rejects(panelAccounts(db, restore, () => ({ devices: [], warning: '' })), { status: 409 })
    assert.equal(pick(await run(restore)).inherited, true)
    assert.equal(canPreview(first, 'remote'), false)
    assert.equal(canPreview(first, 'home'), true)
    assert.equal(access.forOwner(first.owner, 'remote').allows('tplink', 'pairing-a', 'preview'), false)
    assert.equal(access.forOwner(first.owner, 'remote').allows('ha', 'lamp', 'visible'), false)
    await assert.rejects(panelAccounts(db, { ...save, revision: 3 }, async scope => {
        await panel({ op: 'reset', ...target(first), password: changed })
        return inventory(scope)
    }), /账号已变更/)
    await assert.rejects(run(read), /账号已变更/)
    assert.equal((await run({ ...read, version: 2 })).revision, 3)
    await panel({ op: 'delete', owner: first.owner, version: 2 })
    assert.equal(access.read(first.owner, 'remote').revision, 0)
})

test('invalid permissions stop existing readers without affecting another entrance or account', async t => {
    const { store, db, panel } = fixture(t)
    store.accounts.rememberMember(parent)
    const [first] = (await panel(create)).accounts
    const second = (await panel({ ...create, name: '小满' })).accounts.find(row => row.owner !== first.owner)
    const { deviceAccess } = store
    const canRead = (account, scope) => deviceAccess.forOwner(account.owner, scope).allows('ha', 'lamp', 'visible')
    assert.equal(canRead(first, 'home'), true)
    db.prepare('INSERT INTO assistant_device_access VALUES (?,?,?,?)').run(first.owner, 'home', 1, '{')
    assert.equal(canRead(first, 'home'), false)
    assert.equal(canRead(first, 'remote'), true)
    assert.equal(canRead(second, 'home'), true)
    assert.throws(() => deviceAccess.read(first.owner, 'home'), { status: 403 })
    db.prepare('UPDATE assistant_device_access SET revision=2, rules=? WHERE owner=?').run('{}', first.owner)
    assert.equal(canRead(first, 'home'), true)
})

test('App authorization registers the first HA member without a dashboard login and keeps credentials private', async t => {
    const { db, cli } = fixture(t)
    const accounts = createAssistantAccounts(db)
    const grant = createAppGrant(db, { cipher: { seal: () => Buffer.from('fake-encrypted-grant') } })
    const authorize = { op: 'authorize' }
    const disconnect = { op: 'disconnect' }
    const pending = cli(authorize)
    assert.match(pending.ticket, /^[A-Za-z0-9_-]{43}$/)
    assert.deepEqual(pending.app, { ...unlinked, pending: true })
    assert.equal(cli(list).ticket, undefined)
    const renewed = cli(authorize)
    assert.throws(() => grant.consume(pending.ticket))
    assert.deepEqual(cli(disconnect).app, unlinked)
    assert.throws(() => grant.consume(renewed.ticket))
    const { ticket } = cli(authorize)
    const flow = grant.consume(ticket)
    assert.equal(cli(list).app.pending, true)
    await grant.install(flow, { refreshToken: 'test-delegation' },
        { id: 'ha-test-one', name: '家庭成员甲' }, accounts)
    const connected = cli(list)
    assert.deepEqual(connected.app, { owner: parent, label: '家庭成员甲', pending: false })
    assert.equal(connected.parents[0].parent, parent)
    assert.equal(connected.ticket, undefined)
    assert.doesNotMatch(JSON.stringify(connected), /test-delegation|fake-encrypted-grant|revision|ticket|envelope/)
    assert.match(cli(authorize, 1).error, /先解除/)
    const created = cli(create)
    assert.deepEqual(created.app, connected.app)
    assert.equal(created.accounts[0].parent, parent)
    const removed = cli(disconnect)
    assert.deepEqual(removed.app, unlinked)
    assert.deepEqual(removed.accounts, created.accounts)
    assert.deepEqual(removed.parents, created.parents)
    assert.deepEqual(cli(list).app, unlinked)
})

test('native reset revokes old logins, preserves private data and rejects stale reset or deletion', async t => {
    const { store, cli, panel, login } = fixture(t)
    store.accounts.rememberMember(parent)
    const [first] = (await panel(create)).accounts
    const phone = await login()
    const tablet = await login()
    store.appendExchange(first.owner, ['private-chat'], '你好')
    store.accounts.preferences(phone, { autoSpeak: true })
    const second = cli({ ...create, name: '小满' }).accounts.find(row => row.name === '小满')
    const family = await login(second.name)
    const file = addTransfer(store, first.owner)
    const otherFile = addTransfer(store, second.owner)
    const reset = cli({ op: 'reset', ...target(first), password: changed })
    const current = reset.accounts.find(row => row.owner === first.owner)
    assert.equal(current.version, first.version + 1)
    for (const stale of [phone, tablet]) assert.equal(store.accounts.resolve(stale), null)
    assert.equal(store.accounts.resolve(family).owner, second.owner)
    await assert.rejects(login(), { status: 403 })
    const next = await login(first.name, changed)
    assert.equal(store.accounts.view(next, true).preferences.autoSpeak, true)
    assert.equal(store.historyPage(first.owner).turns.length, 2)
    assert.match(cli({ op: 'delete', ...target(first) }, 1).error, /刷新/)
    await assert.rejects(panel({ op: 'reset', ...target(first), password }), /刷新/)
    assert.equal(store.accounts.resolve(next).owner, first.owner)
    assert.deepEqual(store.transfers.list(first.owner, Date.now()), [file])
    assert.deepEqual(store.transfers.collect(Date.now()), [])
    cli({ op: 'delete', ...target(current) })
    assert.deepEqual(store.transfers.list(first.owner, Date.now()), [])
    assert.deepEqual(store.transfers.list(second.owner, Date.now()), [otherFile])
    assert.deepEqual(store.transfers.collect(Date.now()), [file.id])
    assert.equal(store.accounts.resolve(next), null)
    assert.equal(store.accounts.resolve(family).owner, second.owner)
    assert.equal(store.accounts.setupRequired(parent), false)
    assert.equal(store.historyPage(first.owner).turns.length, 0)
    const restored = cli(create).accounts.find(row => row.name === first.name)
    assert.notEqual(restored.owner, first.owner)
    assert.equal(store.accounts.view(await login(), true).preferences.autoSpeak, false)
    assert.match(cli({ op: 'delete', ...target(first) }, 1).error, /刷新/)
})

test('deleting every account keeps the HA identity locked and never reuses the removed owners', async t => {
    const { store, cli, panel, login } = fixture(t)
    store.accounts.rememberMember(parent)
    const owners = new Set()
    for (let i = 0; i < 2; i++) {
        const [account] = (await panel(create)).accounts
        const session = await login()
        assert.equal(owners.has(account.owner), false)
        owners.add(account.owner)
        assert.equal(store.accounts.setupRequired(parent), false)
        store.appendExchange(account.owner, ['private-chat'], '你好')
        assert.deepEqual(cli({ op: 'delete', ...target(account) }).accounts, [])
        assert.equal(store.accounts.resolve(session), null)
        assert.equal(store.accounts.resolve({ owner: parent }), null)
        assert.equal(store.accounts.view(session, true).setupRequired, true)
        assert.equal(store.accounts.view(session, true).locked, true)
        assert.equal(cli(list).parents[0].protected, true)
        assert.equal(store.historyPage(account.owner).turns.length, 0)
        await assert.rejects(login(), { status: 403 })
    }
})

test('an interrupted private-data removal rolls back the login deletion too', async t => {
    const { store, db, cli, login } = fixture(t)
    store.accounts.rememberMember(parent)
    const [account] = cli(create).accounts
    const session = await login()
    store.appendExchange(account.owner, ['private-chat'], '你好')
    const file = addTransfer(store, account.owner)
    db.exec(`CREATE TRIGGER block_delete BEFORE DELETE ON conversation_turns BEGIN
        SELECT RAISE(ABORT, 'private-chat'); END`)
    assert.ok(cli({ op: 'delete', ...target(account) }, 1).error)
    assert.equal(store.accounts.resolve(session).owner, account.owner)
    assert.deepEqual(store.transfers.list(account.owner, Date.now()), [file])
    assert.deepEqual(store.transfers.collect(Date.now()), [])
    assert.equal(store.historyPage(account.owner).turns.length, 2)
})

test('panel rejects unrecognized HA parents, malformed requests and unsupported operations', async t => {
    const { store, cli, panel } = fixture(t)
    await assert.rejects(panel(create), /Home Assistant/)
    store.accounts.rememberMember(parent)
    for (const input of [null, [], { op: 'constructor' }, { ...list, password }, { ...create, name: '<script>' },
        { op: 'authorize', parent }, { op: 'disconnect', owner: parent },
        { ...create, password: '短' }, { ...create, parent: 'household' }, { ...create, owner: parent },
        { op: 'delete', owner: parent }, { op: 'reset', owner: parent, version: '1', password },
        { op: 'delete', owner: 'household', version: 1 }]) {
        await assert.rejects(panel(input), { status: 400 })
    }
    for (const input of ['{', 'x'.repeat(8193)]) assert.ok(cli(input, 1).error)
    assert.deepEqual(cli(list).accounts, [])
})
