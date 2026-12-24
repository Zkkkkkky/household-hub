import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAssistantAccounts } from './assistant-accounts.mjs'
import { createRemoteComputers } from './remote-computers.mjs'
import { createComputerLogin } from './remote-computer-login.mjs'

const parent = 'member:' + 'a'.repeat(64)
const origin = 'https://remote.example:8443'
const access = { origin, owner: parent, credentialId: 'mock-passkey', device: 'Edge · Windows' }
const day = 86_400_000

function fixture(t) {
    const folder = mkdtempSync(join(tmpdir(), 'remote-computers-'))
    const file = join(folder, 'trial.db')
    const db = new DatabaseSync(file)
    const accounts = createAssistantAccounts(db)
    accounts.rememberMember(parent)
    let time = Date.now()
    const now = () => time
    const store = createRemoteComputers(db, { now })
    const other = new DatabaseSync(file)
    const panel = createRemoteComputers(other, { now })
    t.after(() => {
        other.close()
        db.close()
        rmSync(folder, { recursive: true, force: true })
    })
    return { db, store, panel, accounts, advance: amount => { time += amount } }
}

test('computer trust survives a new connection, expires exactly 30 days after enrollment and never slides', t => {
    const { panel, store, advance, db } = fixture(t)
    const first = store.issue(access)
    const [entry] = panel.list()
    assert.equal(entry.expiresAt - entry.createdAt, 30 * day)
    assert.equal(entry.name, '家庭成员')
    assert.equal(first.id, entry.id)
    assert.notEqual(first.token, entry.id)
    const persisted = JSON.stringify(db.prepare('SELECT * FROM remote_computers').all())
    assert.equal(persisted.includes(first.token), false)
    assert.equal(persisted.includes(access.credentialId), false)
    assert.equal(panel.find(first.token, 'https://remote.example'), null)
    assert.equal(panel.find(entry.id, origin), null)
    assert.equal(panel.find(first.token + '=', origin), null)
    advance(29 * day)
    const grant = panel.find(first.token, origin)
    const replacement = panel.rotate(first.token, origin, grant)
    assert.notEqual(replacement.token, first.token)
    assert.equal(store.active(first), false)
    assert.equal(store.active(replacement), true)
    assert.equal(store.find(first.token, origin), null)
    assert.throws(() => store.rotate(first.token, origin, grant), { status: 403 })
    assert.equal(replacement.expiresAt, first.expiresAt)
    advance(day - 1)
    assert.equal(store.active(replacement), true)
    advance(1)
    assert.equal(store.active(replacement), false)
    assert.equal(store.find(replacement.token, origin), null)
    assert.throws(() => store.rotate(replacement.token, origin, replacement), { status: 403 })
    assert.deepEqual(panel.list(), [])
})

test('one browser can be revoked mid-restore without changing its sibling, and removing the passkey clears all its browsers', t => {
    const { panel, store } = fixture(t)
    const a = store.issue(access)
    const b = store.issue(access)
    const c = store.issue({ ...access, credentialId: 'different' })
    const restoring = store.find(a.token, origin)
    assert.equal(panel.revoke(a.id), true)
    assert.throws(() => store.rotate(a.token, origin, restoring), { status: 403 })
    assert.equal(store.active(b), true)
    assert.equal(store.active(c), true)
    store.revokeKey(access)
    assert.equal(store.active(b), false)
    assert.equal(store.active(c), true)
    store.issue(access)
    store.reconcile(origin, [{ owner: parent, credentialId: 'different' }])
    assert.deepEqual(panel.list().map(row => row.id), [c.id])
    store.reconcile('https://other.example', [{ owner: parent, credentialId: 'different' }])
    assert.deepEqual(panel.list(), [])
})

test('account setup, password change and deletion invalidate old browser trust without switching identities', async t => {
    const { store, accounts, db } = fixture(t)
    const before = store.issue(access)
    const create = name => accounts.provision(parent, { name, password: 'only-for-testing' })
    const sibling = await create('甲')
    const assistant = await create('乙')
    assert.equal(store.active(before), false)
    assert.throws(() => store.issue(access), { status: 403 })
    assert.throws(() => store.issue({ ...access, assistant, owner: 'member:' + 'b'.repeat(64) }), { status: 403 })
    const retained = store.issue({ ...access, assistant: sibling })
    const remembered = store.issue({ ...access, assistant })
    const account = store.find(remembered.token, origin).assistant
    assert.equal(accounts.resolve({ owner: parent, assistant: account }).name, '乙')
    await accounts.authenticate({ owner: parent, assistant: account }, {
        action: 'changePassword', oldPassword: 'only-for-testing', password: 'updated-test-password',
    }, () => {})
    assert.equal(store.active(remembered), false)
    assert.equal(store.active(retained), true)
    assert.throws(() => store.issue({ ...access, assistant }), { status: 403 })
    db.prepare('DELETE FROM assistant_accounts WHERE owner=?').run(sibling.owner)
    assert.equal(store.active(retained), false)
    assert.deepEqual(store.list(), [])
})

test('only desktop browsers receive a resume hint, and no browser token is exposed to the page', async t => {
    const { store, accounts } = fixture(t)
    const record = store.issue(access)
    const service = createComputerLogin({ computers: store, accounts, origin, keys: {} })
    const browser = agent => ({ headers: { 'user-agent': agent, cookie: '__Host-remote-computer=' + record.token } })
    for (const agent of ['', 'Android WebView', 'iPhone', 'HouseholdBrowserLogin/1', 'Tablet', 'Mobile Safari']) {
        assert.deepEqual(service.describe(browser(agent)), {})
        assert.throws(() => service.requestTrust(browser(agent)), { status: 403 })
        await assert.rejects(service.restore(browser(agent)), { status: 403 })
    }
    const request = browser('Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Edg/130.0')
    assert.equal(service.requestTrust(request), 'Edge · Windows')
    assert.deepEqual(service.describe(request), { remoteResume: true })
    assert.deepEqual(service.describe(request, { computer: record }), {
        trustedComputerUntil: record.expiresAt, trustedComputerId: record.id.slice(0, 8),
    })
    const headers = []
    service.forget(request, { appendHeader: (name, value) => headers.push([name, value]) })
    assert.match(headers[0][1], /^__Host-remote-computer=; .*Max-Age=0$/)
    assert.equal(store.active(record), false)
})
