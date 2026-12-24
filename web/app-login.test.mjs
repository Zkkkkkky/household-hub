import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { testAccountPanel } from './account-test-helpers.mjs'
import { appGrantCipher } from './auth/vault.mjs'
import { phoneHeaders, phoneKey } from './auth/test-helpers.mjs'

// Exercise the real dashboard, OAuth, HA member checks, account store and
// session invalidation. Only sockets, the HA responses and DPAPI are fixtures.
test('one PC authorization lets the app log in by account and revokes device access with that account', async t => {
    const root = mkdtempSync(join(tmpdir(), 'app-login-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    t.mock.property(process, 'env', {
        HOUSEHOLD_STATE_DB: ':memory:', HOUSEHOLD_PLUGINS_DIR: join(root, 'plugins'),
        HOUSEHOLD_SKILLS_DIR: join(root, 'skills'), HOUSEHOLD_DEVICE_SYNC: 'poll', HOUSEHOLD_TASK_PUSH_ENABLED: '1',
    })
    const panel = testAccountPanel(t)
    const grants = new Map()
    t.mock.method(appGrantCipher, 'seal', async data => {
        grants.set(data.revision, data)
        return Buffer.from(data.revision)
    })
    const unseal = t.mock.method(appGrantCipher, 'open', async data => grants.get(Buffer.from(data).toString()))
    const refreshes = []
    const revocations = []
    t.mock.method(globalThis, 'fetch', async (url, { body }) => {
        if (url === 'http://127.0.0.1:8123/auth/revoke') {
            revocations.push(body.get('token'))
            return new Response()
        }
        assert.equal(url, 'http://127.0.0.1:8123/auth/token')
        if (body.get('grant_type') === 'refresh_token') refreshes.push(body.get('refresh_token'))
        else assert.equal(body.get('code'), 'setup')
        return Response.json({ access_token: 'example-runtime', expires_in: 3600, refresh_token: 'example-grant' })
    })
    let user = 'default-member'
    class HA extends EventTarget {
        constructor() { super(); this.reply({ type: 'auth_required' }) }
        reply(value) {
            queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })))
        }
        send(data) {
            const { id, type, access_token } = JSON.parse(data)
            if (type === 'auth') {
                assert.equal(access_token, 'example-runtime')
                return this.reply({ type: 'auth_ok' })
            }
            const result = type === 'auth/current_user' ? { id: user, name: '示例家庭', is_admin: true } :
                type === 'get_config' ? { components: [] } : []
            this.reply({ type: 'result', id, success: true, result })
        }
        close() {}
    }
    t.mock.property(globalThis, 'WebSocket', HA)
    let desktop
    t.mock.method(http.Server.prototype, 'listen', function () { desktop = this; return this })
    const stub = 'data:text/javascript,' + encodeURIComponent(`
        export let serve
        export function startLanAccess(address, port, handle) { serve = handle }
    `)
    const hook = registerHooks({ resolve(specifier, context, next) {
        if (specifier === '../lan-access.mjs' && context.parentURL.endsWith('/network/sites.mjs')) {
            return { url: stub, shortCircuit: true }
        }
        return next(specifier, context)
    } })
    try { await import('./server.mjs?app-session') } finally { hook.deregister() }
    const { serve } = await import(stub)
    const pc = { origin: 'http://127.0.0.1:8765' }
    const phone = { origin: 'https://192.168.1.30:8766', lan: true, setup: true, secure: true, cookiePrefix: '__Host-' }
    const httpPhone = { origin: 'http://192.168.1.30:8765', lan: true, secure: false }
    const send = (site, url, cookie, body, extra) => new Promise(resolve => {
        const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
        Object.assign(req, { method: body ? 'POST' : 'GET', url,
            socket: { remoteAddress: site === pc ? '127.0.0.1' : '192.168.1.32' },
            headers: { host: new URL(site.origin).host, origin: site.origin, 'content-type': 'application/json',
                cookie, 'user-agent': 'Mobile HouseholdAndroid/1', ...extra },
        })
        const res = new http.ServerResponse(req)
        res.end = text => {
            const headers = res.getHeaders()
            const cookies = [headers['set-cookie'] || []].flat().map(line => line.split(';')[0])
            resolve({ status: res.statusCode, headers, cookies, text,
                data: headers['content-type']?.startsWith('application/json') && JSON.parse(text) })
        }
        if (site === pc) desktop.emit('request', req, res)
        else serve(req, res, site)
    })
    const profile = async cookie => (await send(phone, '/api/session', cookie)).data
    const setup = async () => {
        const { ticket } = await panel({ op: 'authorize' })
        const link = '/auth/app/setup?ticket=' + ticket
        assert.equal((await send(phone, link)).status, 403)
        assert.equal((await send(pc, link, '', null, { forwarded: 'for=127.0.0.1' })).status, 403)
        const start = await send(pc, link)
        assert.equal(start.status, 303)
        assert.equal((await send(pc, link)).status, 403)
        const state = new URL(start.headers.location).searchParams.get('state')
        const result = await send(pc, '/auth/callback?code=setup&state=' + state, start.cookies[0])
        assert.equal(result.headers.location, '/auth/app/complete')
        assert.equal(result.cookies.some(c => c.includes('household_session=')), false)
        assert.equal((await panel()).app.label, '示例家庭')
    }
    assert.equal((await profile()).appLogin, 'setup')
    assert.equal((await send(httpPhone, '/api/session')).data.appLogin, 'https')
    assert.equal((await send(phone, '/api/session', '', null, { 'user-agent': 'Browser' })).data.appLogin, undefined)
    await setup()
    assert.equal((await profile()).appLogin, 'empty')
    const first = { name: '小麦', password: 'account-secret' }
    const second = { name: '小杏', password: 'another-secret' }
    const path = '/api/app/login'
    const login = async data => {
        const result = await send(phone, path, '', data)
        assert.equal(result.status, 200, result.text)
        assert.deepEqual(result.data, { ok: true })
        assert.match(result.headers['set-cookie'], /^__Host-household_session=.*HttpOnly.*Secure/)
        return result.cookies[0]
    }
    await panel({ op: 'create', ...first })
    await panel({ op: 'create', ...second })
    assert.equal((await profile()).appLogin, 'ready')
    for (const site of [pc, httpPhone]) assert.equal((await send(site, path, '', first)).status, 403)
    assert.equal((await send(phone, path, '', first, { origin: pc.origin })).status, 403)
    assert.equal((await send(phone, path, '', { ...first, owner: 'fake' })).status, 400)
    assert.equal((await send(phone, path, '', { ...first, password: second.password })).status, 403)
    assert.equal(unseal.mock.callCount(), 0)
    const a = await login(first)
    const b = await login(second)
    const session = await profile(a)
    assert.ok(session.authenticated && session.appSession && !session.remoteSetup)
    assert.doesNotMatch(JSON.stringify(session), /example-runtime|example-grant|account-secret/)
    assert.deepEqual(refreshes, ['example-grant', 'example-grant'])
    assert.equal((await send(phone, '/api/devices', a)).status, 200)
    assert.equal((await send(phone, '/api/system/status', a)).status, 403)
    assert.equal((await send(phone, '/api/catalog', a)).status, 403)
    assert.equal((await send(phone, '/api/remote/bindings', a)).status, 403)
    assert.equal((await send(phone, '/api/account', a)).data.name, first.name)
    assert.equal((await send(phone, '/api/account', b)).data.name, second.name)
    const lock = await send(phone, '/api/account', a, { action: 'lock', sessionStamp: session.sessionStamp })
    assert.equal(lock.data.locked, true)
    assert.equal((await send(phone, '/api/devices', a)).status, 401)
    assert.equal((await profile(b)).authenticated, true)
    await t.test('LAN phone restores the same account, revocation and lock cut off access, password changes clear trust', async () => {
        const list = async () => (await panel({ op: 'listPhones' })).phones
        const profileFor = async cookie => (await send(phone, '/api/session', cookie, null, phoneHeaders)).data
        assert.equal((await profileFor()).phoneLogin, true)
        assert.equal((await send(httpPhone, '/api/session', '', null, phoneHeaders)).data.phoneLogin, undefined)
        assert.equal((await profileFor(b)).phoneEnroll, undefined, 'pre-existing logins cannot be upgraded')
        const options = '/api/phone/options', verify = '/api/phone/verify'
        async function enroll(subscribe = false) {
            const key = phoneKey()
            const cookie = (await send(phone, path, '', first, phoneHeaders)).cookies[0]
            const state = await profileFor(cookie)
            assert.ok(state.phoneEnroll && !state.trustedPhoneId)
            const sessionStamp = state.sessionStamp
            const headers = { ...phoneHeaders, 'x-dashboard-session': sessionStamp }
            const token = subscribe && (await send(phone, '/api/task-push', cookie,
                { action: 'subscribe', sessionStamp }, headers)).data.token
            if (subscribe) assert.ok(token)
            const input = { sessionStamp, action: 'enroll', publicKey: key.publicKey, device: '测试手机' }
            assert.equal((await send(phone, options, cookie, input, phoneHeaders)).status, 403)
            const prompt = await send(phone, options, cookie, input, headers)
            assert.equal(prompt.status, 200)
            const result = await send(phone, verify, cookie, { ...key.answer(prompt.data.challenge), sessionStamp }, headers)
            assert.equal(result.status, 200)
            assert.equal((await profileFor(cookie)).trustedPhoneId, result.data.trustedPhoneId)
            assert.equal((await profileFor(cookie)).trustedPhonePublicKey, key.publicKey)
            assert.equal((await profile(cookie)).trustedPhonePublicKey, undefined)
            const [record] = await list()
            assert.equal(record.scope, 'home')
            assert.equal(record.name, first.name)
            assert.equal(record.id.slice(0, 8), result.data.trustedPhoneId)
            return { key, cookie, record, token }
        }
        const start = key => send(phone, options, '', { action: 'resume', publicKey: key.publicKey }, phoneHeaders)
        const { key, cookie, record, token } = await enroll(true)
        const feed = () => send(phone, '/api/task-feed', '', { after: 0, wait: false }, { authorization: 'Bearer ' + token })
        const challenge = (await start(key)).data.challenge
        const restored = await send(phone, verify, '', key.answer(challenge), phoneHeaders)
        assert.equal(restored.status, 200)
        assert.equal((await profileFor(cookie)).authenticated, false)
        assert.equal((await profileFor(restored.cookies[0])).appSession, true)
        assert.equal((await send(phone, '/api/account', restored.cookies[0])).data.name, first.name)
        assert.equal((await feed()).status, 200)
        await panel({ op: 'revokePhone', id: record.id })
        assert.equal((await feed()).status, 401)
        assert.equal((await start(key)).status, 403)
        assert.equal((await profileFor(restored.cookies[0])).authenticated, false)
        assert.equal((await profile(b)).authenticated, true)
        const next = await enroll()
        const lock = await send(phone, '/api/account', next.cookie, {
            action: 'lock', sessionStamp: (await profileFor(next.cookie)).sessionStamp,
        }, phoneHeaders)
        assert.equal(lock.data.locked, true)
        assert.deepEqual(await list(), [])
        await enroll()
    })
    const a2 = await login(first)
    const { owner, version } = (await panel()).accounts.find(row => row.name === first.name)
    await panel({ op: 'reset', owner, version, password: 'reset-password' })
    assert.deepEqual((await panel({ op: 'listPhones' })).phones, [])
    assert.equal((await send(phone, '/api/devices', a2)).status, 401)
    assert.equal((await send(phone, path, '', first)).status, 403)
    const a3 = await login({ ...first, password: 'reset-password' })
    const changed = await send(phone, '/api/account', a3, {
        action: 'changePassword', oldPassword: 'reset-password', password: 'new-password',
        sessionStamp: (await profile(a3)).sessionStamp,
    })
    assert.equal(changed.status, 200)
    assert.equal((await profile(changed.cookies[0])).authenticated, true)
    await panel({ op: 'delete', owner, version: version + 2 })
    assert.equal((await send(phone, '/api/devices', changed.cookies[0])).status, 401)
    assert.equal((await profile(b)).authenticated, true)
    assert.deepEqual(revocations, [])
    await panel({ op: 'disconnect' })
    assert.equal((await send(phone, '/api/devices', b)).status, 401)
    assert.equal((await profile()).appLogin, 'setup')
    await setup()
    user = 'different-user'
    assert.equal((await send(phone, path, '', second)).status, 409)
    assert.equal((await profile()).appLogin, 'setup')
})
