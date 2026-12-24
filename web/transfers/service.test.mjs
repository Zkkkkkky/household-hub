import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { erasePrivateAccountData } from '../account-erasure.mjs'
import { createMemoryStore } from '../memory-store.mjs'
import { errorResponse, requestUrl, send } from '../network/http.mjs'
import { createVoiceAgent } from '../voice-agent.mjs'
import { createTransferService } from './service.mjs'

const mb = 1024 ** 2
const first = 'member:' + 'a'.repeat(64)
const second = 'member:' + 'b'.repeat(64)
const headers = name => ({ 'X-File-Name': encodeURIComponent(name), 'Content-Type': 'application/octet-stream' })

async function fixture(t) {
    const folder = mkdtempSync(join(tmpdir(), 'household-transfer-test-'))
    const dbPath = join(folder, 'butler.sqlite')
    let time = Date.now()
    let memoryStore, service
    const settings = { enabled: true, maxFileMB: 1, quotaMB: 1, retentionHours: 2 }
    async function start(overrides) {
        await service?.close()
        memoryStore?.close()
        memoryStore = createMemoryStore(dbPath)
        service = createTransferService({ memoryStore, settings: { ...settings, ...overrides }, now: () => time })
    }
    await start()
    const site = { secure: true }
    const login = (owner, sessionStamp) => ({ site, owner, sessionStamp, mustEndAt: Infinity })
    const desktop = login(first, 'desktop')
    const mobile = login(first, 'mobile')
    const other = login(second, 'other')
    const server = createServer(async (request, response) => {
        try {
            const session = { desktop, mobile, other }[request.headers.cookie]
            await service.route(request, response, requestUrl(request, response, site), session)
        } catch (err) {
            if (!response.headersSent && !response.destroyed) {
                const { status, error } = errorResponse(err)
                send(response, status, { error })
            }
        }
    })
    t.after(async () => {
        server.close()
        server.closeAllConnections()
        await service.close()
        memoryStore.close()
        rmSync(folder, { recursive: true, force: true })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    site.origin = 'http://127.0.0.1:' + server.address().port
    const url = site.origin + '/api/transfers'
    function request(cookie, suffix = '', method = 'GET', body, extra) {
        return fetch(url + suffix, { method, body,
            headers: { cookie, origin: site.origin, 'X-Dashboard-Session': cookie, ...extra } })
    }
    return {
        start, dbPath, desktop, site, request, url, advance(ms) { time += ms },
        get accounts() { return memoryStore.accounts },
        get service() { return service },
        upload: (name, body, cookie = 'desktop') => request(cookie, '', 'POST', body, headers(name)),
        list: async (cookie = 'desktop') => (await request(cookie)).json(),
        disk: () => readdirSync(dbPath + '.transfers'),
    }
}

test('stream binary and empty files across logins, preserve duplicates and ownership after restart', async t => {
    const f = await fixture(t)
    const name = "下周计划 + (1)'%.html"
    const body = Buffer.alloc(300001, Buffer.from([0, 255, 3, 8, 2]))
    const response = await f.upload(name, body)
    assert.equal(response.status, 201)
    const { file } = await response.json()
    assert.equal(file.name, name)
    assert.equal(file.size, body.length)
    assert.equal(Date.parse(file.expiresAt) - Date.parse(file.createdAt), 2 * 3600000)
    const { file: empty } = await (await f.upload(name, Buffer.alloc(0))).json()
    assert.notEqual(empty.id, file.id)
    await f.start({ retentionHours: 24 })
    const list = await f.list('mobile')
    assert.equal(list.sessionStamp, 'mobile')
    assert.equal(list.usedBytes, body.length)
    assert.deepEqual(list.files, [empty, file])
    assert.deepEqual((await f.list('other')).files, [])
    assert.equal((await f.request('other', '/' + file.id)).status, 404)
    assert.equal((await f.request('other', '/' + file.id + '/delete', 'POST')).status, 404)
    // Browser downloads carry the session cookie, never a key in the URL.
    const download = await fetch(f.url + '/' + file.id, { headers: { cookie: 'mobile' } })
    assert.equal(download.headers.get('content-type'), 'application/octet-stream')
    assert.equal(download.headers.get('cache-control'), 'no-store')
    assert.equal(download.headers.get('x-content-type-options'), 'nosniff')
    const disposition = download.headers.get('content-disposition')
    assert.match(disposition, /^attachment;/)
    assert.equal(decodeURIComponent(disposition.split("UTF-8''")[1]), name)
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), body)
    assert.equal((await f.request('mobile', '/' + empty.id)).headers.get('content-length'), '0')
    assert.equal((await f.request('mobile', '/' + file.id + '/delete', 'POST')).status, 200)
    assert.equal((await f.request('desktop', '/' + file.id)).status, 404)
    assert.deepEqual(f.disk(), [empty.id + '.bin'])
    assert.equal((await f.list()).usedBytes, 0)
})

test('reject unsafe names, cross-origin writes, stale sessions, oversized and over-quota requests', async t => {
    const f = await fixture(t)
    assert.equal((await fetch(f.url)).status, 401)
    for (const name of ['.', '..', '..\\private', 'a/b', 'A\r\nSet-Cookie: bad', 'a\u202Etxt.exe', 'COM1.txt', '字'.repeat(86)]) {
        assert.equal((await f.upload(name, 'x')).status, 400)
    }
    assert.equal((await f.request('desktop', '', 'POST', 'x', { ...headers('a'), origin: 'https://foo.test' })).status, 403)
    assert.equal((await f.request('desktop', '', 'GET', undefined, { 'X-Dashboard-Session': 'old' })).status, 409)
    assert.equal((await f.request('desktop', '', 'POST', 'x')).status, 415)
    assert.equal((await f.upload('large', Buffer.alloc(mb + 1))).status, 413)
    assert.equal((await f.upload('ok', Buffer.alloc(mb))).status, 201)
    assert.equal((await f.upload('no room', 'x', 'mobile')).status, 413)
    assert.equal((await f.upload('separate', 'x', 'other')).status, 201)
    assert.equal((await f.list()).usedBytes, mb)
    assert.equal(f.disk().length, 2)
})

test('the HA login unlocks only the selected assistant account and a lock also revokes direct downloads', async t => {
    const f = await fixture(t)
    const { accounts, desktop } = f
    accounts.rememberMember(first)
    const password = 'test-members-only'
    const alice = await accounts.provision(first, { name: '甲', password })
    const bob = await accounts.provision(first, { name: '乙', password })
    assert.equal((await f.request('desktop')).status, 423)
    assert.equal(f.service.reader(desktop), undefined)
    desktop.assistant = alice
    const { file } = await (await f.upload('personal', 'sample')).json()
    const reader = f.service.reader(desktop)
    for (const next of [bob, null, { ...alice, version: 2 }]) {
        desktop.assistant = next
        assert.throws(reader.verify, { status: 409 })
        assert.equal((await f.request('desktop', '/' + file.id)).status, next === bob ? 404 : 423)
    }
    desktop.assistant = alice
    assert.deepEqual((await f.list()).files, [file])
    desktop.site = { secure: true, remote: true }
    desktop.idleUntil = Infinity
    desktop.isBound = () => true
    assert.equal(f.service.reader(desktop), undefined)
    assert.equal((await f.request('desktop', '/' + file.id)).status, 403)
})

test('voice status is private, does not share file names, and restricts the next model step to local reads', async t => {
    const f = await fixture(t)
    await f.upload('secret-name.txt', 'secret-body')
    const onPrivateLookup = t.mock.fn()
    const agent = createVoiceAgent({
        env: { HOUSEHOLD_AGENT_API_KEY: 'fixture' },
        async *stream(model, { messages }) {
            const last = messages.at(-1)
            const lookup = last.role === 'user'
            const names = messages[0].toolsAdded.map(tool => tool.name)
            assert.ok(names.includes('read_transfer_status'))
            if (!lookup) {
                assert.deepEqual(names.sort(), ['calculate', 'get_current_time', 'read_transfer_status'])
                assert.doesNotMatch(last.content[0].text, /secret-|\.bin|\.txt/)
            }
            const content = lookup ? [{ type: 'toolCall', id: 'status', name: 'read_transfer_status', arguments: {} }] :
                [{ type: 'text', text: JSON.parse(last.content[0].text).count + ' 个文件' }]
            yield { type: 'done', message: { role: 'assistant', stopReason: lookup ? 'toolUse' : 'stop', content } }
        },
    })
    const answer = await agent.answer({ text: '我刚传了几个文件？', history: [], check() {}, send() {}, onPrivateLookup,
        transferStatus: f.service.reader(f.desktop) })
    assert.equal(answer, '1 个文件')
    assert.equal(onPrivateLookup.mock.callCount(), 1)
})

test('pending files are invisible, count against quota and are discarded on interruption or account change', async t => {
    const f = await fixture(t)
    async function partial(midway) {
        const req = {
            method: 'POST', headers: { 'content-type': 'application/octet-stream', 'content-length': String(mb),
                'x-dashboard-session': f.desktop.sessionStamp, 'x-file-name': 'partial.bin' },
            async *[Symbol.asyncIterator]() {
                yield Buffer.alloc(8)
                await midway()
                yield Buffer.alloc(mb - 8)
            },
        }
        return f.service.route(req, {}, new URL(f.url), f.desktop)
    }
    await assert.rejects(partial(async () => {
        assert.deepEqual((await f.list()).files, [])
        assert.equal((await f.upload('racing', 'x', 'mobile')).status, 413)
        throw new Error('disconnect')
    }), /disconnect/)
    assert.deepEqual(f.disk(), [])
    const reader = f.service.reader(f.desktop)
    await assert.rejects(partial(() => { f.desktop.sessionStamp = 'changed' }), { status: 409 })
    assert.throws(reader.read, { status: 409 })
    assert.deepEqual(f.disk(), [])
    assert.equal((await f.upload('fits', Buffer.alloc(mb), 'mobile')).status, 201)
})

test('expiration is enforced before cleanup, including when disabled and after account erasure', async t => {
    const f = await fixture(t)
    const { file } = await (await f.upload('erase', 'a')).json()
    const { file: other } = await (await f.upload('retain', 'b', 'other')).json()
    const db = new DatabaseSync(f.dbPath)
    try { erasePrivateAccountData(db, first) } finally { db.close() }
    assert.equal((await f.request('desktop', '/' + file.id)).status, 404)
    await f.service.sweep()
    assert.deepEqual(f.disk(), [other.id + '.bin'])
    f.advance(2 * 3600000)
    assert.deepEqual((await f.list('other')).files, [])
    assert.equal((await f.request('other', '/' + other.id)).status, 404)
    await f.start({ enabled: false })
    assert.equal(f.service.reader(f.desktop), undefined)
    assert.equal((await f.request('desktop')).status, 403)
    await f.service.sweep()
    assert.deepEqual(f.disk(), [])
})
