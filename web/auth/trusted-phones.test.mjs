import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createAppGrant } from './app-grant.mjs'
import { createAssistantAccounts } from './assistant-accounts.mjs'
import { createPhoneLogin } from './phone-login.mjs'
import { trustDigest } from './device-trust.mjs'
import { createTrustedPhones, phonePublicKey } from './trusted-phones.mjs'
import { phoneHeaders, phoneKey } from './test-helpers.mjs'

const site = { origin: 'https://home.example:8766', lan: true, secure: true }
const parent = 'member:' + 'c'.repeat(64)
const account = { owner: parent, version: 1 }
const home = { scope: 'home', origin: site.origin, owner: parent, assistant: account,
    device: 'Android', binding: trustDigest('app-revision') }

function setup(db) {
    const accounts = createAssistantAccounts(db)
    createAppGrant(db)
    accounts.rememberMember(parent)
    db.exec('UPDATE assistant_parents SET protected=1')
    const insert = db.prepare("INSERT INTO assistant_accounts(parent,owner,name,salt,verifier) VALUES(?,?,?,x'00',x'00')")
    insert.run(parent, parent, '成员一')
    insert.run(parent, 'second', '成员二')
    return accounts
}

test('mobile trust survives a service restart and a year, stays scoped and can be revoked from a separate panel', t => {
    const directory = mkdtempSync(join(tmpdir(), 'household-phone-'))
    const path = join(directory, 'test.db')
    let db = new DatabaseSync(path), panel
    t.after(() => {
        panel?.close()
        if (db.isOpen) db.close()
        rmSync(directory, { recursive: true, force: true })
    })
    setup(db)
    const { publicKey } = phoneKey()
    let time = Date.now()
    const now = () => time
    const enrolled = createTrustedPhones(db, { now }).issue({ ...home, publicKey })
    db.close()
    time += 365 * 86400_000
    db = new DatabaseSync(path)
    panel = new DatabaseSync(path)
    const store = createTrustedPhones(db, { now }), other = createTrustedPhones(panel)
    assert.deepEqual(store.find(home.origin, 'home', publicKey), enrolled)
    assert.equal(store.find('https://home.example', 'home', publicKey), null)
    assert.equal(store.find(home.origin, 'remote', publicKey), null)
    assert.throws(() => store.issue({ ...home, publicKey }), { status: 403 })
    const next = store.rotate(enrolled)
    assert.equal(store.active(enrolled), false)
    assert.equal(store.active(next), true)
    assert.equal(other.hasHomePhone(next.id, parent), true)
    assert.equal(other.hasHomePhone(next.id, 'second'), false)
    const [entry] = other.list()
    assert.equal(entry.lastUsedAt, time)
    assert.deepEqual(Object.keys(entry).sort(), ['createdAt', 'device', 'id', 'lastUsedAt', 'name', 'scope'])
    assert.ok(other.revoke(entry.id))
    assert.equal(store.active(next), false)
    assert.equal(store.hasHomePhone(next.id, parent), false)
    assert.throws(() => store.rotate(next), { status: 403 })
})

test('changes to the underlying grant, account or origin revoke only the corresponding keys', t => {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    setup(db)
    const store = createTrustedPhones(db)
    const remote = { scope: 'remote', origin: 'https://away.example:8443', binding: trustDigest('passkey') }
    const issue = (options = {}) => store.issue({ ...home, ...options, publicKey: phoneKey().publicKey })
    const local = issue(), away = issue(remote)
    const sibling = issue({ ...remote, assistant: { owner: 'second', version: 1 } })
    assert.equal(store.hasHomePhone(away.id, parent), false)
    db.exec("UPDATE app_ha_grant SET revision='other'")
    assert.equal(store.active(local), false)
    assert.equal(store.active(away), true)
    db.prepare('UPDATE assistant_accounts SET version=2 WHERE owner=?').run(parent)
    assert.equal(store.active(away), false)
    assert.equal(store.active(sibling), true)
    assert.throws(() => issue(), { status: 403 })
    const replacement = issue({ ...remote, assistant: { owner: parent, version: 2 } })
    db.exec("DELETE FROM assistant_accounts WHERE owner='second'")
    assert.equal(store.active(sibling), false)
    const bindings = [{ owner: parent, credentialId: 'passkey' }]
    store.reconcile(remote.origin, bindings)
    assert.equal(store.active(replacement), true)
    store.reconcile('https://new.example', bindings)
    assert.equal(store.active(replacement), false)
    assert.throws(() => phonePublicKey('A'.repeat(122)), { status: 403 })
    assert.throws(() => issue({ origin: 'http://home.example' }), { status: 403 })
    assert.throws(() => issue({ device: 'bad\nname' }), { status: 403 })
    assert.deepEqual(store.list(), [])
})

function fixture(t) {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    const accounts = setup(db), store = createTrustedPhones(db)
    const key = phoneKey(), other = phoneKey()
    const record = store.issue({ ...home, publicKey: key.publicKey })
    let time = Date.now()
    const sessions = []
    const service = createPhoneLogin({
        store, accounts, now: () => time,
        logins: { add(session) { sessions.push(session); return 'test' } },
        async homeSession(site, grant) {
            await fixtureState.authorize()
            return { ...grant, site, mustEndAt: Date.now() + 60_000 }
        },
    })
    async function send(path, body, headers = {}, target = site) {
        const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
            method: 'POST', url: '/api/phone/' + path,
            headers: { 'content-type': 'application/json', origin: target.origin, ...phoneHeaders, ...headers },
        })
        const response = { writeHead(status) { this.status = status }, setHeader(k, v) { this[k] = v },
            end(data) { this.data = JSON.parse(data) } }
        await service.route(request, response, target, new URL(request.url, target.origin))
        return response
    }
    const input = { action: 'resume', publicKey: key.publicKey }
    const challenge = async () => (await send('options', input)).data.challenge
    const fixtureState = { store, record, key, other, sessions, send, input, challenge,
        verify: answer => send('verify', answer), advance: ms => { time += ms }, authorize() {} }
    return fixtureState
}

test('mobile login requires an exact same-origin request and fresh single-use proof for this key', async t => {
    const { key, other, send, input, challenge, verify, advance, sessions } = fixture(t)
    assert.equal((await send('options?x', input)).status, 404)
    assert.equal((await send('options', input, { 'user-agent': 'Browser' })).status, 404)
    await assert.rejects(send('options', input, { origin: 'https://other.example' }), { status: 403 })
    await assert.rejects(send('options', { ...input, account: 'other' }), { status: 400 })
    const first = await challenge()
    await assert.rejects(verify(other.answer(first)), { status: 403 })
    await assert.rejects(verify(key.answer(first)), { status: 410 })
    const second = key.answer(await challenge())
    await assert.rejects(send('verify', second, {}, { ...site, origin: 'https://other.example' }), { status: 410 })
    const third = key.answer(await challenge())
    advance(60_000)
    await assert.rejects(verify(third), { status: 410 })
    assert.equal(sessions.length, 0)
})

test('HA failure keeps the key, concurrent restores issue one session, and mid-flight revocation wins', async t => {
    const f = fixture(t)
    const { key, challenge, verify, store, record, sessions } = f
    f.authorize = () => { throw Object.assign(new Error('offline'), { status: 503 }) }
    await assert.rejects(verify(key.answer(await challenge())), { status: 503 })
    assert.equal(store.active(record), true)
    const delayed = async () => {
        const pending = Promise.withResolvers(), ready = Promise.withResolvers()
        f.authorize = () => { ready.resolve(); return pending.promise }
        const result = verify(key.answer(await challenge()))
        await ready.promise
        f.authorize = () => {}
        return { result, finish: pending.resolve }
    }
    const first = await delayed()
    const success = await verify(key.answer(await challenge()))
    assert.match(success['Set-Cookie'], /HttpOnly; SameSite=Lax; Max-Age=28800; Secure/)
    first.finish()
    await assert.rejects(first.result, { status: 409 })
    const last = await delayed()
    store.revoke(record.id)
    last.finish()
    await assert.rejects(last.result, { status: 403 })
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0].phone.active(), false)
})
