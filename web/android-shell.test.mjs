import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { createRemotePolicy } from './remote-policy.mjs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
const app = read('./public/app.js')
const android = 'Mobile HouseholdAndroid/1'

test('only the Android shell offers a connection selector in the dashboard and both login screens', () => {
    const setup = app.slice(app.indexOf('const byId ='), app.indexOf('const deviceGroups ='))
    for (const userAgent of [android, 'Browser']) {
        const links = []
        const parent = { append: link => links.push(link) }
        const brand = { href: '#devices', setAttribute() {}, querySelector: () => ({ append() {} }) }
        const document = {
            querySelector: () => brand,
            createElement: () => ({ cloneNode() { return { href: this.href, textContent: this.textContent } } }),
            getElementById: id => id === 'remote-entry' ? { querySelector: () => parent } :
                id === 'account-actions' ? parent : null,
        }
        runInNewContext(setup, { navigator: { userAgent }, document })
        assert.equal(brand.href, userAgent === android ? 'household://connection' : '#devices')
        assert.equal(links.length, userAgent === android ? 2 : 0)
        for (const link of links) assert.equal(link.href, 'household://connection')
    }
})

test('only an anonymous LAN app uses direct login, and an insecure screen never asks for a password', () => {
    const source = app.slice(app.indexOf('function appLoginMode('), app.indexOf('async function start()'))
    const decide = (session, androidShell = true, isSecureContext = true) =>
        runInNewContext(source + '\nappLoginMode(session)', { session, androidShell, window: { isSecureContext } })
    for (const appLogin of ['ready','setup','empty','https']) {
        const session = { authenticated: false, appLogin }
        assert.equal(decide(session), appLogin)
        assert.equal(decide(session, true, false), 'https')
        assert.equal(decide(session, false), undefined)
        assert.equal(decide({ ...session, remote: true }), undefined)
        assert.equal(decide({ ...session, authenticated: true }), undefined)
    }
    assert.equal(decide({ authenticated: false }), undefined, 'an older dashboard retains its existing sign-in')
})

test('a resumed locked account rechecks its session without reading private history', async () => {
    const verify = app.slice(app.indexOf('async function verifySession()'), app.indexOf('async function start()'))
    const resume = app.slice(app.indexOf('async function resumePage()'), app.indexOf("accountEvents?.addEventListener('message'"))
    for (const state of ['same', 'changed', 'expired', 'offline']) {
        const requests = []
        let switches = 0
        const context = {
            document: { hidden: false }, resuming: false, state: { session: null },
            account: { locked: true }, pendingStamp: 'original',
            async jsonRequest(path) {
                requests.push(path)
                if (state === 'offline') throw new Error('offline')
                return { sessionStamp: { same: 'original', changed: 'new' }[state] }
            },
            switchAccount() { switches++ },
        }
        await runInNewContext(verify + '\n' + resume + '\nresumePage()', context)
        assert.deepEqual(requests, ['/api/session'])
        assert.equal(switches, Number(state === 'changed' || state === 'expired'))
    }
})

test('the remote gateway can serve the account form and only the intended account methods', () => {
    const gateway = read('../gateway/Caddyfile')
    const policy = createRemotePolicy({})
    for (const [matcher, path] of [['asset', '/account.js'], ['read', '/api/account'], ['write', '/api/account']]) {
        const block = gateway.split('@' + matcher + ' {')[1].split('}')[0]
        const paths = block.match(/\bpath\s+([^\r\n]+)/)?.[1].split(' ')
        if (matcher === 'write') {
            assert.match(gateway, /@write\s*\{[^]*?header Origin https:[^\n]+\s+path [^\n]*\/api\/account\b/)
        } else assert.ok(paths?.includes(path))
    }
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
        assert.equal(policy.allows(method, '/api/account', new Map()), ['GET', 'POST'].includes(method))
        assert.equal(policy.allows(method, '/api/app/login', new Map()), false)
    }
    assert.doesNotMatch(gateway, /\/api\/app\/login\b/)
})
