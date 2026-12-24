import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { appGrantCipher, psnGrantCipher } from '../auth/vault.mjs'
import { coverAddress, createPsnDirect } from './psn-direct.mjs'

const npsso = 'Synthetic_Only-0'.repeat(4)
const coverUrl = 'https://image.api.playstation.com/vulcan/example.png'
const game = { launchPlatform: 'PS5', format: 'ps4', titleName: 'Example', conceptIconUrl: coverUrl }
const counts = { platinum: 0, gold: 1, silver: 3, bronze: 10 }
const expected = { status: 'ok', gameTitle: 'Example', trophies: counts, coverUrl }
const empty = { status: 'not_configured', gameTitle: null, trophies: null, coverUrl: null }
const privateData = /Synthetic_|test-access|test-refresh|test-code|test-id|test-account/
const tokenSet = index => ({ accessToken: 'test-access-' + index, refreshToken: 'test-refresh-' + index,
    idToken: 'test-id', expiresIn: 3600 })
const status = { op: 'status' }
const connect = (revision = 'none') => ({ op: 'connect', npsso, revision })
const remove = revision => ({ op: 'remove', revision })
const never = () => new Promise(() => {})
const broken = async () => { throw new Error(npsso + ':test-account:test-access-0') }
const basicPresence = { primaryPlatformInfo: { platform: 'PS5', onlineStatus: 'online' },
    gameTitleInfoList: [game] }

async function temporary(t) {
    const tmp = fileURLToPath(new URL('../../tmp/', import.meta.url))
    await mkdir(tmp, { recursive: true })
    const root = await mkdtemp(join(tmp, 'psn-direct-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    return root
}

async function fixture(t) {
    const root = await temporary(t)
    const storage = join(root, 'test.dpapi')
    let time = 1000, index = 0
    const calls = [], records = new Map()
    const cipher = {
        async seal(record) {
            const id = randomUUID()
            records.set(id, record)
            return Buffer.from(id)
        },
        async open(envelope) { return records.get(envelope.toString()) },
    }
    const api = {
        async exchangeNpssoForAccessCode(value) {
            calls.push(['authorize', value])
            return 'test-code'
        },
        async exchangeAccessCodeForAuthTokens(code) {
            calls.push(['exchange', code])
            return tokenSet(++index)
        },
        async exchangeRefreshTokenForAuthTokens(refresh) {
            calls.push(['refresh', refresh])
            return tokenSet(++index)
        },
        async getBasicPresence(...args) {
            calls.push(['presence', ...args])
            return { basicPresence, accountId: 'test-account' }
        },
        async getUserTrophyProfileSummary(...args) {
            calls.push(['trophies', ...args])
            return { earnedTrophies: { ...counts, extra: 'test-id' }, accountId: 'test-account' }
        },
    }
    const instance = options => createPsnDirect({ storage, api, cipher, now: () => time, ...options })
    const panel = instance()
    return { root, storage, records, cipher, calls, api, panel, instance, advance(ms) { time += ms } }
}

test('private settings keep only a renewable grant and reject malformed, stale or failed changes', async t => {
    const { panel, storage, records, api, calls, root } = await fixture(t)
    assert.equal(panel.revision(), 'none')
    assert.equal((await panel.settings(status)).connected, false)
    assert.deepEqual(await panel.read(), empty)
    for (const invalid of [null, {}, { op: 'toString' }, { op: 'status', npsso }, { ...connect(), accountId: 'me' },
        { ...connect(), npsso: 'short' }, { ...connect(), npsso: npsso.slice(1) + '\n' }, connect('changed')]) {
        assert.ok((await panel.settings(invalid)).error)
    }
    assert.equal(calls.length, 0)
    const bound = await panel.settings(connect())
    assert.equal(bound.connected, true)
    assert.deepEqual(Object.keys(bound).sort(), ['connected', 'message', 'revision'])
    assert.equal(bound.revision, panel.revision())
    assert.deepEqual(calls, [['authorize', npsso], ['exchange', 'test-code']])
    assert.deepEqual([...records.values()], [{ revision: bound.revision, refreshToken: 'test-refresh-1' }])
    assert.doesNotMatch(JSON.stringify(bound) + await readFile(storage, 'utf8'), privateData)
    api.exchangeAccessCodeForAuthTokens = broken
    const failed = await panel.settings(connect(bound.revision))
    assert.ok(failed.error)
    assert.doesNotMatch(JSON.stringify(failed), privateData)
    assert.ok((await panel.settings(remove('none'))).error)
    assert.equal(panel.revision(), bound.revision)
    assert.deepEqual(await panel.read(), expected)
    const removed = await panel.settings(remove(bound.revision))
    assert.equal(removed.connected, false)
    assert.deepEqual(await panel.read(), empty)
    assert.deepEqual(await readdir(root), ['test.dpapi'])
    assert.deepEqual(JSON.parse(await readFile(storage, 'utf8')), { revision: removed.revision })
})

test('direct me queries are coalesced and cached for 30 s, rotation never changes the binding revision', async t => {
    const { panel, instance, calls, advance, records } = await fixture(t)
    const { revision } = await panel.settings(connect())
    const service = instance()
    const [one, two] = await Promise.all([service.read(), service.read()])
    assert.deepEqual(one, expected)
    one.trophies.gold = 500
    assert.deepEqual(two, expected)
    assert.deepEqual(calls.slice(2), [
        ['refresh', 'test-refresh-1'], ['presence', { accessToken: 'test-access-2' }, 'me'],
        ['trophies', { accessToken: 'test-access-2' }, 'me'],
    ])
    assert.equal(service.revision(), revision)
    assert.equal((await panel.settings(status)).revision, revision)
    advance(29_999)
    assert.deepEqual(await service.read(), expected)
    assert.equal(calls.length, 5)
    advance(1)
    assert.deepEqual(await service.read(), expected)
    assert.equal(calls.length, 7)
    advance(3_600_000)
    assert.deepEqual(await service.read(), expected)
    assert.deepEqual(calls[7], ['refresh', 'test-refresh-2'])
    assert.deepEqual([...records.values()].at(-1), { revision, refreshToken: 'test-refresh-3' })
    assert.equal(service.revision(), revision)
})

test('only an online PS5 game can supply a title or a cover and incomplete trophy counts are withheld', async t => {
    const { panel, api, advance } = await fixture(t)
    await panel.settings(connect())
    for (const variant of [
        { primaryPlatformInfo: { platform: 'PS5', onlineStatus: 'offline' } },
        { primaryPlatformInfo: { platform: 'ps4', onlineStatus: 'online' } },
        { onlineStatus: 'offline' },
        { gameTitleInfoList: [{ ...game, launchPlatform: 'ps4' }] },
        { gameTitleInfoList: [] },
    ]) {
        api.getBasicPresence = async () => ({ basicPresence: { ...basicPresence, ...variant } })
        assert.deepEqual(await panel.read(), { ...empty, status: 'ok', trophies: counts })
        advance(30_000)
    }
    api.getBasicPresence = async () => ({ basicPresence: { ...basicPresence, gameTitleInfoList: [
        { ...game, launchPlatform: 'ps4', titleName: 'Wrong' },
        { ...game, titleName: '   Exa\u200bmple\n', conceptIconUrl: 'https://bad.invalid/u', npTitleIconUrl: coverUrl },
    ] } })
    for (const bad of [-1, '4', null, 4.5, undefined, Number.MAX_SAFE_INTEGER + 1]) {
        api.getUserTrophyProfileSummary = async () => ({ earnedTrophies: { ...counts, gold: bad } })
        assert.deepEqual(await panel.read(), { ...expected, gameTitle: 'Exa mple', trophies: null })
        advance(30_000)
    }
})

test('cover images allow only absolute HTTPS URLs on exact PlayStation hosts', () => {
    for (const host of ['image.api.playstation.com', 'image.playstation.com', 'images.playstation.net',
        'store.playstation.com', 'psnobj.prod.dl.playstation.net']) {
        const url = 'https://' + host + '/cover.png'
        assert.equal(coverAddress(url), url)
    }
    for (const value of [null, 1, 'invalid', '/cover.png', 'http://image.api.playstation.com/image.png',
        'https://user:pass@image.api.playstation.com/test', 'https://image.api.playstation.com.evil.invalid/test',
        'https://image.api.playstation.com:8080/test', 'https://127.0.0.1/test', 'https://[::1]/',
        coverUrl + '?accountId=example', coverUrl + '#data', coverUrl + 'x'.repeat(2048)]) {
        assert.equal(coverAddress(value), null)
    }
})

test('the common deadline retains a completed endpoint, drops errors and does not complete a late connection', async t => {
    const { panel, instance, api, advance } = await fixture(t)
    const { revision } = await panel.settings(connect())
    const service = instance({ timeoutMs: 500 })
    const presence = api.getBasicPresence
    api.getBasicPresence = never
    assert.deepEqual(await service.read(), { ...empty, status: 'ok', trophies: counts })
    advance(30_000)
    api.getBasicPresence = presence
    api.getUserTrophyProfileSummary = broken
    assert.deepEqual(await service.read(), { ...expected, trophies: null })
    advance(30_000)
    api.getBasicPresence = broken
    assert.deepEqual(await service.read(), { ...empty, status: 'unavailable' })
    const late = Promise.withResolvers()
    api.exchangeAccessCodeForAuthTokens = () => late.promise
    assert.ok((await service.settings(connect(revision))).error)
    late.resolve(tokenSet(90))
    assert.equal(service.revision(), revision)
})

test('removal or replacement wins over a concurrent refresh even from a different service instance', async t => {
    for (const change of [remove, connect]) {
        const { panel, instance, api, records } = await fixture(t)
        const bound = await panel.settings(connect())
        const started = Promise.withResolvers(), gate = Promise.withResolvers()
        api.exchangeRefreshTokenForAuthTokens = () => {
            started.resolve()
            return gate.promise
        }
        const service = instance()
        const pending = service.read()
        await started.promise
        const edited = await panel.settings(change(bound.revision))
        assert.notEqual(edited.revision, bound.revision)
        gate.resolve(tokenSet(123))
        const stale = await pending
        assert.deepEqual(stale, { ...empty, status: change === remove ? 'not_configured' : 'unavailable' })
        assert.equal(service.revision(), edited.revision)
        assert.equal((await panel.settings(status)).connected, change === connect)
        assert.equal([...records.values()].filter(item => item.revision === edited.revision).length, change === connect ? 1 : 0)
    }
})

test('removing a new connection also blocks another first-time login started before it', async t => {
    const { panel, instance, api, storage } = await fixture(t)
    const started = Promise.withResolvers(), gate = Promise.withResolvers()
    const slow = instance({ api: { ...api, exchangeAccessCodeForAuthTokens() {
        started.resolve()
        return gate.promise
    } } })
    const stale = slow.settings(connect())
    await started.promise
    const connected = await panel.settings(connect())
    const removed = await panel.settings(remove(connected.revision))
    gate.resolve(tokenSet(123))
    assert.ok((await stale).error)
    assert.notEqual(removed.revision, 'none')
    assert.deepEqual(JSON.parse(await readFile(storage, 'utf8')), { revision: removed.revision })
    assert.deepEqual(await slow.read(), empty)
    assert.equal((await slow.settings(status)).connected, false)
    assert.equal((await panel.settings(connect(removed.revision))).connected, true)
})

test('account switches and removals invalidate in-flight game data and private caches', async t => {
    const { panel, instance, api, advance } = await fixture(t)
    const { revision } = await panel.settings(connect())
    const service = instance()
    assert.deepEqual(await service.read(), expected)
    advance(30_000)
    const started = Promise.withResolvers(), gate = Promise.withResolvers()
    api.getBasicPresence = () => {
        started.resolve()
        return gate.promise
    }
    const pending = service.read()
    await started.promise
    const changed = await panel.settings(connect(revision))
    gate.resolve({ basicPresence })
    assert.deepEqual(await pending, { ...empty, status: 'unavailable' })
    api.getBasicPresence = broken
    assert.deepEqual(await service.read(), { ...empty, status: 'ok', trophies: counts })
    await panel.settings(remove(changed.revision))
    assert.deepEqual(await service.read(), empty)
})

test('a failed renewal or unreadable grant cannot silently turn into a new binding', async t => {
    const { panel, storage, instance, api } = await fixture(t)
    const { revision } = await panel.settings(connect())
    api.exchangeRefreshTokenForAuthTokens = broken
    assert.deepEqual(await instance().read(), { ...empty, status: 'unavailable' })
    assert.equal(panel.revision(), revision)
    await writeFile(storage, 'broken test file')
    const state = await panel.settings(status)
    assert.match(state.message, /无法读取/)
    assert.deepEqual(await panel.read(), { ...empty, status: 'unavailable' })
    assert.ok((await panel.settings(remove(revision))).error)
    assert.equal((await panel.settings(remove(state.revision))).connected, false)
})

test('Windows CLI uses private pipes, a dedicated DPAPI purpose and isolated SDK workers', {
    skip: process.platform !== 'win32',
}, async t => {
    // Disposable directory, self-contained mock SDK. No real PSN, configuration or account.
    const root = await temporary(t)
    const web = join(root, 'web')
    const sdk = join(web, 'node_modules', 'psn-api')
    await mkdir(sdk, { recursive: true })
    await mkdir(join(web, 'devices'))
    await mkdir(join(web, 'auth'))
    for (const path of ['psn-settings.mjs', 'devices/psn-direct.mjs', 'auth/vault.mjs']) {
        await copyFile(new URL('../' + path, import.meta.url), join(web, path))
    }
    await writeFile(join(sdk, 'package.json'), JSON.stringify({ type: 'module', exports: './index.mjs' }))
    await writeFile(join(sdk, 'index.mjs'), [
        'export async function exchangeNpssoForAccessCode(input) { console.error(input); return "test-code" }',
        'export async function exchangeAccessCodeForAuthTokens() { return ' + JSON.stringify(tokenSet(9)) + ' }',
    ].join('\n'))
    const invoke = (request, exit = 0) => {
        const { SystemRoot, USERPROFILE, TEMP } = process.env
        const output = spawnSync(process.execPath, [join(web, 'psn-settings.mjs')], {
            cwd: root, env: { SystemRoot, TEMP, USERPROFILE }, input: JSON.stringify(request),
            windowsHide: true, encoding: 'utf8', timeout: 25_000,
        })
        assert.equal(output.status, exit)
        assert.equal(output.stderr, '')
        assert.doesNotMatch(output.stdout, privateData)
        return JSON.parse(output.stdout)
    }
    assert.ok(invoke({ ...connect(), npsso: npsso.repeat(30) }, 1).error)
    assert.equal(invoke(status).connected, false)
    const state = invoke(connect())
    assert.equal(state.connected, true)
    assert.equal(invoke(status).revision, state.revision)
    const path = join(root, 'runtime', 'psn-direct.dpapi')
    const stored = await readFile(path, 'utf8')
    assert.doesNotMatch(stored, privateData)
    const envelope = Buffer.from(JSON.parse(stored).envelope, 'base64')
    assert.deepEqual(await psnGrantCipher.open(envelope), { revision: state.revision, refreshToken: 'test-refresh-9' })
    await assert.rejects(appGrantCipher.open(envelope))
    const removed = invoke(remove(state.revision))
    assert.equal(removed.connected, false)
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { revision: removed.revision })
    assert.equal(invoke(status).connected, false)
})
