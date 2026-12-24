import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { createAccount } from './public/account.js'
import { createPhoneLogin } from './public/phone.js'

const publicKey = 'A'.repeat(122)
const challenge = 'household-phone-v1.' + 'b'.repeat(43)
const signature = 'C'.repeat(95)
const stamp = 'active-session'
const id = '1234abcd'
const guest = { authenticated: false, phoneLogin: true, remote: true }
const login = { ...guest, authenticated: true, accounts: true, sessionStamp: stamp, phoneEnroll: true }
const remembered = { ...login, phoneEnroll: false, trustedPhoneId: id, trustedPhonePublicKey: publicKey }
const failure = status => Object.assign(new Error('private details'), { status })

class Element {
    hidden = true
    events = {}
    addEventListener(type, handler) { this.events[type] = handler }
    click(isTrusted = true) { return this.events.click({ isTrusted }) }
    setAttribute(name, value) { this[name] = value }
    showModal() { this.open = true }
    reset() {}
    focus() {}
    close() { this.open = false }
}

function fixture({ site = {}, trusted = false, native, request, remote = true } = {}) {
    const calls = [], messages = [], elements = new Map(), storage = new Map()
    const byId = name => {
        if (!elements.has(name)) elements.set(name, new Element())
        return elements.get(name)
    }
    const page = {
        isSecureContext: true, location: { protocol: 'https:', pathname: '/', hash: '#account' },
        navigator: { userAgent: 'Mobile HouseholdAndroid/1 HouseholdPhone/1' },
        crypto: { randomUUID }, setTimeout, clearTimeout,
        sessionStorage: {
            getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
            removeItem: key => storage.delete(key),
        },
        HouseholdPhone: {
            postMessage(data) {
                const { id, op, ...args } = JSON.parse(data)
                messages.push({ op, ...args })
                const reply = response => this.onmessage({ data: JSON.stringify(response) })
                reply({ id: 'other', ok: false })
                const value = native?.(op, args)
                if (value === false) return reply({ id, ok: false })
                const defaults = {
                    prepare: { publicKey, device: 'Test Phone' }, sign: { signature },
                    status: { trusted, ...(trusted && { publicKey }) },
                }
                reply({ id, ok: true, ...(value ?? defaults[op]) })
            },
        },
        ...site,
    }
    page.top ??= page
    let active, exits = 0
    const params = {
        page, byId, signOut: () => exits++, getSessionStamp: () => active?.sessionStamp,
        async jsonRequest(path, options) {
            const input = options.body && JSON.parse(options.body)
            calls.push({ path, input, options })
            if (request) {
                const response = await request(path, input)
                if (response !== undefined) return response
            }
            if (path === '/api/session') return { ...remembered, remote }
            if (path === '/api/phone/options') return { challenge }
            if (path === '/api/phone/verify') return { ok: true, trustedPhoneId: id }
            throw new Error(path)
        },
    }
    const phone = createPhoneLogin(params)
    return {
        phone, params, calls, messages, storage, byId, get exits() { return exits },
        get: name => byId('phone-' + name),
        offer(session = login) { active = { ...session, remote }; return phone.offer(active, '测试账号') },
        expire() { active = null; phone.reset() },
    }
}

test('phone login ignores desktop, older or insecure shells, subframes and pairing URLs', () => {
    for (const site of [
        { top: {} }, { isSecureContext: false }, { HouseholdPhone: null },
        { navigator: { userAgent: 'HouseholdAndroid/1' } },
        { location: { protocol: 'http:', pathname: '/' } },
        ...['#pair=opaque', '#app-login=opaque'].map(hash => ({ location: { protocol: 'https:', pathname: '/', hash } })),
    ]) {
        const app = fixture({ site })
        assert.equal(app.phone, undefined)
        assert.deepEqual(app.messages, [])
    }
})

test('the prompt asks once per login, starts no exchange until user consent, and can be reopened', async () => {
    const app = fixture()
    assert.equal(await app.phone.resume(guest), guest)
    app.offer()
    assert.equal(app.get('dialog').open, true)
    assert.match(app.get('account').textContent, /测试账号.*公网入口/)
    await app.get('accept').click(false)
    app.get('skip').click()
    app.offer()
    assert.equal(app.get('dialog').open, false)
    assert.deepEqual(app.messages, [{ op: 'status' }])
    assert.deepEqual(app.calls, [])
    assert.deepEqual([...app.storage.values()], ['1'])
    app.get('open').click()
    assert.ok(app.get('dialog').open)
    app.phone.sync({ ...login, phoneEnroll: false })
    assert.equal(app.get('dialog').open, false)
    assert.ok(app.get('open').hidden)
    await app.phone.forget()
    assert.equal(app.storage.size, 0)
    assert.deepEqual(app.messages.at(-1), { op: 'forget' })
})

for (const remote of [false, true]) {
    test((remote ? 'remote' : 'home') + ' enrollment signs one challenge, binds the session and exposes only its short number', async () => {
        const app = fixture({ remote })
        app.offer()
        await Promise.all([app.get('accept').click(), app.get('accept').click()])
        assert.deepEqual(app.messages, [{ op: 'prepare' }, { op: 'sign', publicKey, challenge }, { op: 'commit', publicKey }])
        assert.deepEqual(app.calls.map(call => call.input), [
            { action: 'enroll', publicKey, device: 'Test Phone', sessionStamp: stamp },
            { challenge, signature, sessionStamp: stamp },
        ])
        for (const { options } of app.calls) {
            assert.equal(options.method, 'POST')
            assert.equal(options.headers['X-Dashboard-Session'], stamp)
            assert.equal(options.redirect, 'error')
            assert.equal(options.credentials, 'same-origin')
        }
        assert.equal(app.get('dialog').open, false)
        assert.equal(app.get('exit').hidden, false)
        assert.match(app.get('status').textContent, remote ? /公网入口.*1234abcd/ : /家庭入口.*1234abcd/)
        app.get('exit').click()
        assert.equal(app.exits, 1)
        app.expire()
        assert.equal(app.get('status').textContent, '')
        assert.equal(app.get('account').textContent, '')
    })

    test((remote ? 'remote' : 'home') + ' anonymous startup restores the cookie and requires a new matching server session', async () => {
        const app = fixture({ trusted: true, remote })
        const session = await app.phone.resume({ ...guest, remote })
        assert.equal(session.sessionStamp, stamp)
        assert.deepEqual(app.calls.map(call => call.input), [
            { action: 'resume', publicKey }, { challenge, signature }, undefined,
        ])
        assert.deepEqual(app.messages, [{ op: 'status' }, { op: 'sign', publicKey, challenge }])
        assert.equal(app.calls[0].options.headers['X-Dashboard-Session'], undefined)
        assert.equal(await app.phone.resume(guest), guest)
        await app.offer(session)
        assert.deepEqual(app.messages.at(-1), { op: 'commit', publicKey })
        assert.ok(!app.get('dialog').open)
        assert.ok(app.get('open').hidden)
        assert.equal(app.calls.length, 3)
        assert.equal(app.storage.size, 0)
    })
}

test('resume handles revocation, race with another login, malformed challenges and temporary failures', async () => {
    for (const status of [403, 409, 503, 0, 'badChallenge']) {
        const app = fixture({ trusted: true, request(path) {
            if (!path.endsWith('/options')) return
            if (status === 'badChallenge') return { challenge: 'third-party-data' }
            throw failure(status)
        } })
        const result = await app.phone.resume(guest)
        assert.equal(result.authenticated, status === 409)
        assert.equal(app.phone.retryOnConnect(), ![403, 409].includes(status))
        assert.deepEqual(app.messages.slice(1), status === 403 ? [{ op: 'forget', publicKey }] : [])
    }
    for (const fresh of [guest, { ...remembered, remote: false }, { ...remembered, trustedPhoneId: '00000000' },
        { ...remembered, trustedPhonePublicKey: 'F'.repeat(122) }]) {
        const app = fixture({ trusted: true, request: path => path === '/api/session' ? fresh : undefined })
        assert.equal(await app.phone.resume(guest), guest)
    }
})

test('a timed-out challenge is renewed only once, without discarding authorization', async () => {
    for (const recover of [true, false]) {
        let count = 0
        const app = fixture({ trusted: true, request(path) {
            if (path.endsWith('/verify') && (++count === 1 || !recover)) throw failure(410)
        } })
        assert.equal((await app.phone.resume(guest)).authenticated, recover)
        assert.equal(count, 2)
        assert.deepEqual(app.messages.map(message => message.op), ['status', 'sign', 'sign'])
    }
})

test('account lock, logout and switching users forget the prior key before navigation, failed requests preserve it', async () => {
    for (const action of ['lock', 'logout', 'login']) {
        for (const offline of [true, false]) {
            const app = fixture({ trusted: true })
            const timeline = []
            const account = createAccount({
                byId: app.byId, session: remembered,
                profile: { name: '测试账号', locked: action !== 'lock', secure: true, available: true, protected: true },
                phone: app.phone, onSwitch() { timeline.push(app.messages.at(-1)?.op, 'switch') },
                async jsonRequest(path, options) {
                    timeline.push(path === '/api/logout' ? 'logout' : JSON.parse(options.body).action)
                    if (offline) throw failure(503)
                    return { ok: true, sessionStamp: 'other' }
                },
            })
            account.open()
            if (action === 'login') {
                app.byId('account-name').value = '另一账号'
                app.byId('account-password').value = 'test-only'
                app.byId('account-form').events.submit({ preventDefault() {} })
            } else app.byId(action === 'lock' ? 'account-lock' : 'account-exit').click()
            await setImmediate()
            assert.deepEqual(timeline, offline ? [action] : [action, 'forget', 'switch'])
            assert.equal(app.messages.length, offline ? 0 : 1)
        }
    }
})

test('an authenticated restart completes interrupted enrollment once and reports a missing key', async () => {
    for (const outcome of ['pending', 'lost-ack', 'missing', 'wrong-key']) {
        const app = fixture({ native(op) {
            if (op === 'commit' && outcome !== 'pending') return false
            if (op === 'status' && outcome === 'wrong-key') return { trusted: true, publicKey: 'D'.repeat(122) }
        }, trusted: outcome === 'lost-ack' })
        await app.offer(remembered)
        await app.phone.sync(remembered)
        await app.offer(remembered)
        assert.equal(app.calls.length, 0)
        assert.deepEqual(app.messages.filter(msg => msg.op === 'commit'), [{ op: 'commit', publicKey }])
        const missing = ['missing', 'wrong-key'].includes(outcome)
        const label = app.get('status').textContent
        assert.match(label, missing ? /未能确认本机密钥.*退出后重新登录/ : /已保持登录/)
        assert.match(label, /编号 1234abcd/)
        assert.ok(!label.includes(publicKey))
        assert.ok(app.get('open').hidden)
        assert.ok(!app.get('exit').hidden)
        app.get('exit').click()
        assert.equal(app.exits, 1)
    }
})

test('a poll can recover a lost verification once and a lock cancels background reconciliation', async () => {
    const app = fixture()
    app.offer()
    await app.phone.sync(remembered)
    await app.phone.sync(remembered)
    assert.deepEqual(app.messages, [{ op: 'commit', publicKey }])
    assert.match(app.get('status').textContent, /已保持登录/)
    assert.equal(app.get('dialog').open, false)

    const document = new EventTarget()
    document.hidden = true
    const stopped = fixture({ site: { document } })
    const pending = stopped.offer(remembered)
    assert.deepEqual(stopped.messages, [])
    stopped.expire()
    document.hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    await pending
    assert.deepEqual(stopped.messages, [])
    assert.equal(stopped.get('status').textContent, '')
})

test('background expiration waits for the Android Activity to become visible before requesting signatures', async () => {
    const document = new EventTarget()
    document.hidden = true
    const app = fixture({ trusted: true, site: { document } })
    const attempt = app.phone.resume(guest)
    await setImmediate()
    assert.deepEqual(app.messages, [])
    document.hidden = false
    document.dispatchEvent(new Event('visibilitychange'))
    assert.equal((await attempt).sessionStamp, stamp)
    assert.deepEqual(app.messages.map(message => message.op), ['status', 'sign'])
})

test('a late challenge after logout never signs, and a failed commit can retry without a second server grant', async () => {
    const wait = Promise.withResolvers()
    const stale = fixture({ request: () => wait.promise })
    stale.offer()
    const attempt = stale.get('accept').click()
    await setImmediate()
    stale.expire()
    wait.resolve({ challenge })
    await attempt
    assert.deepEqual(stale.messages, [{ op: 'prepare' }])
    assert.equal(stale.get('status').textContent, '')

    let failed = true
    const app = fixture({ native: op => op === 'commit' && failed ? false : undefined })
    app.offer()
    await app.get('accept').click()
    assert.match(app.get('error').textContent, /未能保存/)
    assert.ok(app.get('dialog').open)
    failed = false
    await app.get('accept').click()
    assert.equal(app.calls.length, 2)
    assert.match(app.get('status').textContent, /编号 1234abcd/)
    assert.equal(app.get('dialog').open, false)
})

test('a dropped enrollment response only activates the key after checking the original login and public key', async () => {
    for (const changes of [null, { sessionStamp: 'other' }, { trustedPhonePublicKey: 'E'.repeat(122) }]) {
        const app = fixture({ request(path) {
            if (path.endsWith('/verify')) throw failure(503)
            if (path === '/api/session') return { ...remembered, ...changes }
        } })
        app.offer()
        await app.get('accept').click()
        assert.equal(app.messages.some(msg => msg.op === 'commit'), !changes)
        assert.equal(app.get('dialog').open, !!changes)
        assert.doesNotMatch(app.get('error').textContent || '', /private/)
    }
})

test('startup checks the restored account before exposing private data, and ignores the phone during pairing', async () => {
    const app = readFileSync(new URL('./public/app.js', import.meta.url), 'utf8')
    const startup = app.slice(app.indexOf('function appLoginMode('),
        app.indexOf('    if (state.session?.authenticated && !state.session.remote && state.session.agentChoices'))
        .replaceAll("await import('./account.js')", 'accountModule')
        .replaceAll("await import('./phone.js')", 'phoneModule')
    for (const mode of ['normal', 'locked', 'stale', 'pair']) {
        const ui = fixture({ trusted: true })
        const context = {
            state: {}, URLSearchParams, AbortSignal, location: { hash: mode === 'pair' ? '#pair=single-use' : '' },
            androidShell: true, accountEvents: null, thinkingMode: {}, autoSpeak: {}, remoteAccess: {},
            byId: ui.byId, switchAccount() {}, disconnect() {}, getSessionStamp() {},
            accountModule: { createAccount: ({ profile }) => ({ ...profile, preferences: {}, open() {} }) },
            phoneModule: { createPhoneLogin: () => ui.phone },
            async jsonRequest(path, options) {
                if (path === '/api/session') return guest
                assert.equal(path, '/api/account')
                assert.equal(options.headers['X-Dashboard-Session'], stamp)
                return { sessionStamp: mode === 'stale' ? 'different' : stamp, locked: mode === 'locked' }
            },
        }
        await runInNewContext('let account, pendingStamp;\n' + startup + '\n}\nstart()', context)
        assert.equal(context.state.sessionError, undefined)
        assert.equal(ui.calls.length, mode === 'pair' ? 0 : 3)
        if (mode === 'normal') assert.equal(context.state.session.sessionStamp, stamp)
        else if (mode === 'pair') assert.equal(context.state.session, guest)
        else assert.equal(context.state.session, undefined)
    }
})
