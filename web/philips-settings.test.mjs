import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createVault } from './auth/vault.mjs'
import { invokePhilips, waterError, waterMessage, waterStore } from './devices/philips-cloud.mjs'
import { createPhilipsSettings } from './philips-settings.mjs'

const phone = '10000000000'
const code = '005721'
const token = 'fixture-token'
const sms = { op: 'sms', revision: '', phone }
const login = { ...sms, op: 'login', code }
const first = { fingerprint: createHash('sha256').update('test-id').digest('hex'), name: '测试饮水机', model: 'sample' }
const second = { ...first, fingerprint: 'b'.repeat(64) }
const loginReply = { token, devices: [first] }
const sample = {
    online: true,
    readings: {
        total_water: { value: 22.5 }, average_tds: { value: 0 }, preset_temperature: { value: '常温' },
        preset_volume: { value: 200 }, purified_tds: { value: 2 }, filter_life: { value: 95 },
    },
}

function publicReply(data) {
    const text = JSON.stringify(data)
    for (const secret of [phone, '"' + code + '"', token, 'private-detail']) {
        assert.equal(text.includes(secret), false, 'Panel response exposed private input')
    }
    return data
}

async function directory(t) {
    const root = await mkdtemp(join(tmpdir(), 'household water-'))
    t.after(() => rm(root, { force: true, recursive: true }))
    return root
}

// Keep test credentials in memory, with an opaque marker file so the actual
// store can detect revisions and forget the grant using its normal file paths.
async function fixture(t, { invoke, ready = () => true } = {}) {
    const root = await directory(t)
    const file = join(root, 'philips-water.dpapi')
    let saved
    const store = waterStore(root, {
        async save(data) {
            saved = structuredClone(data)
            await writeFile(file, data.revision)
        },
        async load() { return existsSync(file) ? structuredClone(saved) : null },
    })
    const vendor = t.mock.fn(invoke ?? (async ({ op }) => {
        if (op === 'sms') return { sent: true }
        if (op === 'login') return loginReply
        if (op === 'read') return sample
        throw new Error('Unexpected request')
    }))
    const dispatch = createPhilipsSettings({ store, invoke: vendor, ready })
    return { root, store, vendor, run: async request => publicReply(await dispatch(request)) }
}

test('panel opens without a grant and only sends an explicitly requested, valid SMS', async t => {
    const { run, vendor, root } = await fixture(t)
    const initial = await run({ op: 'status' })
    assert.equal(initial.configured, false)
    assert.equal(initial.revision, '')
    assert.equal(initial.status, '未登录')
    for (const [request, reason] of [
        [{ ...sms, phone: '123' }, 'invalid'],
        [{ ...login, phone: 10000000000 }, 'invalid'],
        [{ ...login, code: 123456 }, 'invalid_code'],
        [{ ...login, code: '12345６' }, 'invalid_code'],
        [{ ...login, code: '12345' }, 'invalid_code'],
        [{ ...sms, revision: 'stale' }, 'changed'],
    ]) assert.equal((await run(request)).error, waterMessage(reason))
    assert.equal(vendor.mock.callCount(), 0)
    assert.match((await run(sms)).message, /已发送/)
    assert.deepEqual(vendor.mock.calls.map(call => call.arguments[0]), [{ op: 'sms', phone }])
    vendor.mock.mockImplementationOnce(async () => ({ sent: false }))
    assert.equal((await run(sms)).error, waterMessage('sms_rejected'))
    assert.deepEqual(await readdir(root), [])
    const unavailable = await fixture(t, { ready: () => false })
    assert.equal((await unavailable.run({ op: 'status' })).status, waterMessage('dependency'))
    assert.equal((await unavailable.run(login)).error, waterMessage('dependency'))
    assert.equal(unavailable.vendor.mock.callCount(), 0)
})

test('panel distinguishes pending cloud targets from device reports without storing readings on disk', async t => {
    const { root, run, vendor } = await fixture(t)
    const { revision } = await run(login)
    const report = structuredClone(sample)
    report.readings.preset_temperature = { value: '冰水', options: ['冰水', '常温', 55], pending: '常温' }
    report.readings.preset_volume = { value: 200, options: [200, 300], pending: 999 }
    vendor.mock.mockImplementationOnce(async () => report)
    const checked = await run({ op: 'check', revision })
    assert.match(checked.status, /尚未同步/)
    assert.match(checked.message, /云端目标常温，设备上报冰水/)
    assert.match(checked.message, /预设水温 冰水/)
    assert.doesNotMatch(checked.message, /999/)
    const health = JSON.parse(await readFile(join(root, 'philips-water.status.json'), 'utf8'))
    assert.deepEqual(Object.keys(health).sort(), ['at', 'code', 'revision'])
    assert.equal(health.code, 'unsynced')
    assert.match((await run({ op: 'check', revision })).status, /直连正常/)
})

test('panel checks six readings, rotates credentials, preserves pause and rejects stale or competing edits', async t => {
    const { root, store, run, vendor } = await fixture(t)
    const granted = await run(login)
    assert.equal(granted.enabled, true)
    assert.equal(granted.fingerprint, first.fingerprint)
    assert.deepEqual(granted.devices, [first])
    assert.deepEqual(vendor.mock.calls[0].arguments[0], { op: 'login', phone, code })
    const { revision } = granted
    assert.ok(revision)
    const checked = await run({ op: 'check', revision })
    assert.deepEqual(vendor.mock.calls[1].arguments[0], { op: 'read', token, fingerprint: first.fingerprint })
    for (const value of ['22.5 L', '平均 TDS 0 ppm', '常温', '200 mL', '净水 TDS 2 ppm', '95 %']) {
        assert.ok(checked.message.includes(value))
    }
    const health = publicReply(JSON.parse(await readFile(join(root, 'philips-water.status.json'), 'utf8')))
    assert.deepEqual(Object.keys(health).sort(), ['at', 'code', 'revision'])
    assert.equal(health.code, 'online')
    assert.match((await run({ op: 'status' })).status, /直连正常/)
    assert.equal((await run({ op: 'toggle', revision, enabled: 'false' })).error, waterMessage('invalid'))
    const paused = await run({ op: 'toggle', revision, enabled: false })
    assert.equal(paused.enabled, false)
    assert.match(paused.status, /已暂停/)
    assert.notEqual(paused.revision, revision)
    assert.equal((await run({ op: 'forget', revision })).error, waterMessage('changed'))
    assert.equal((await run({ ...login, revision })).error, waterMessage('changed'))
    await store.exclusive(async () => {
        assert.equal((await run({ ...sms, revision: paused.revision })).error, waterMessage('busy'))
    })
    assert.equal(vendor.mock.callCount(), 2)
    vendor.mock.mockImplementationOnce(async () => ({ token: token + '-new', devices: [second, first] }))
    const renewed = await run({ ...login, revision: paused.revision })
    assert.equal(renewed.enabled, false)
    assert.equal(renewed.fingerprint, first.fingerprint)
    assert.equal((await store.load()).token, token + '-new')
    const active = await run({ op: 'toggle', revision: renewed.revision, enabled: true })
    assert.equal(active.enabled, true)
    assert.equal(await store.latest(active.revision), undefined)
    const forgotten = await run({ op: 'forget', revision: active.revision })
    assert.equal(forgotten.configured, false)
    assert.equal(await store.load(), null)
    assert.deepEqual(await readdir(root), [])
})

test('unreadable grants require explicit removal of the same file before re-login', async t => {
    let version = 'file-one'
    const forget = t.mock.fn(() => { version = '' })
    const run = createPhilipsSettings({
        ready: () => true,
        store: { version: () => version, exclusive: work => work(), forget,
            async load() { if (version) throw new Error('private-detail'); return null } },
        invoke: async () => assert.fail('no cloud calls before recovery'),
    })
    const bad = publicReply(await run({ op: 'status' }))
    assert.ok(bad.configured && !bad.enabled)
    assert.match(bad.status, /无法读取/)
    assert.ok((await run({ ...login, revision: bad.revision })).error)
    version = 'file-two'
    const conflict = await run({ op: 'forget', revision: bad.revision })
    assert.ok(conflict.error)
    assert.equal(forget.mock.callCount(), 0)
    assert.equal((await run({ op: 'forget', revision: conflict.revision })).configured, false)
    assert.equal(forget.mock.callCount(), 1)
})

test('selection uses exact fingerprints for identical labels and never silently replaces a missing device', async t => {
    const { run, vendor, store } = await fixture(t)
    vendor.mock.mockImplementationOnce(async () => ({ token, devices: [first, second] }))
    const { revision, enabled, fingerprint } = await run(login)
    assert.equal(enabled, false)
    assert.equal(fingerprint, '')
    assert.equal((await run({ op: 'check', revision })).error, waterMessage('select'))
    assert.equal((await run({ op: 'select', revision, fingerprint: first.name })).error, waterMessage('missing'))
    const selected = await run({ op: 'select', revision, fingerprint: second.fingerprint })
    assert.equal(selected.enabled, true)
    assert.equal(selected.fingerprint, second.fingerprint)
    for (const [result, reason] of [
        [{ token, devices: [] }, 'missing'],
        [{ token, devices: [first, first] }, 'ambiguous'],
        [{ ...loginReply, token: 'bad\ntoken' }, 'credentials'],
    ]) {
        vendor.mock.mockImplementationOnce(async () => result)
        assert.equal((await run({ ...login, revision: selected.revision })).error, waterMessage(reason))
        assert.equal((await store.load()).revision, selected.revision)
    }
    const replaced = await run({ ...login, revision: selected.revision })
    assert.equal(replaced.enabled, false)
    assert.equal(replaced.fingerprint, '')
    assert.equal(replaced.status, waterMessage('select'))
})

test('connection failures and expiry survive reopening without returning secrets or overwriting the grant', async t => {
    const { run, vendor, store } = await fixture(t)
    const { revision } = await run(login)
    for (const [result, state] of [
        [{ online: true, readings: { total_water: { value: 0 } } }, 'partial'],
        [{ ...sample, online: false }, 'offline'],
        [new Error('private-detail'), 'unavailable'],
        [waterError('credentials'), 'credentials'],
    ]) {
        vendor.mock.mockImplementationOnce(async () => {
            if (result instanceof Error) throw result
            return result
        })
        const checked = await run({ op: 'check', revision })
        const expected = state === 'credentials' ? '授权已失效，请重新登录' : waterMessage(state)
        assert.ok(checked.status.includes(expected))
        assert.ok((await run({ op: 'status' })).status.includes(expected))
    }
    vendor.mock.mockImplementationOnce(async () => { throw waterError('invalid_code') })
    assert.equal((await run({ ...login, revision })).error, waterMessage('invalid_code'))
    assert.equal((await store.load()).revision, revision)
    const renewed = await run({ ...login, revision })
    assert.notEqual(renewed.revision, revision)
    assert.ok(renewed.status.includes(waterMessage('pending')))
})

const python = spawnSync(process.platform === 'win32' ? 'python.exe' : 'python3', [
    '-I', '-B', '-X', 'utf8', '-c', 'import sys; assert sys.version_info >= (3,12); print(sys.executable)',
], { windowsHide: true, timeout: 4000, encoding: 'utf8' })

test('panel and isolated Python worker exchange SMS, login, read and combined preset messages over private pipes',
    { skip: python.status !== 0 }, async t => {
        const script = [
            'import json, sys',
            'sys.path.insert(0, sys.argv[1])',
            'from test_philips_water import WaterTests, worker',
            'async def run(request):',
            '    f = WaterTests()',
            '    f.setUp()',
            '    return await worker.execute(request, f.api, f.connect)',
            'worker.run = run',
            'print(json.dumps(worker.main()))',
        ].join('\n')
        const launches = []
        const invoke = request => invokePhilips(request, {
            execute(command, args, options, done) {
                launches.push({ command, args, options })
                return execFile(python.stdout.trim(), [...args.slice(0, -1), '-c', script, dirname(args.at(-1))], options, done)
            },
        })
        const { run } = await fixture(t, { invoke })
        assert.match((await run(sms)).message, /已发送/)
        const granted = await run(login)
        assert.deepEqual(granted.devices, [first])
        const sample = await run({ op: 'check', revision: granted.revision })
        assert.match(sample.message, /常温/)
        const result = await invoke({
            op: 'write', token, fingerprint: first.fingerprint, preset: { temperatureC: 45, volumeMl: 300 },
        })
        assert.equal(result.status, 'updated')
        assert.equal(result.readings.preset_temperature.value, 45)
        assert.equal(result.readings.preset_volume.value, 300)
        assert.equal(launches.length, 4)
        publicReply(launches)
        for (const { options, args } of launches) {
            assert.ok(options.windowsHide)
            assert.ok(Object.keys(options.env).every(key => key === 'SystemRoot'))
            assert.match(args.at(-1), /philips_water\.py$/)
        }
    })

test('Windows panel CLI reloads the same isolated DPAPI grant and removes it without altering dashboard.env',
    { skip: process.platform !== 'win32' }, async t => {
        const root = await directory(t)
        const runtime = join(root, 'runtime')
        const file = join(runtime, 'philips-water.dpapi')
        // The CLI resolves runtime relative to its own module. Copy only the
        // code into the fixture so even a failing test cannot read a live grant.
        for (const name of ['philips-settings.mjs', 'devices/philips-cloud.mjs', 'auth/vault.mjs']) {
            const dest = join(root, 'web', name)
            await mkdir(dirname(dest), { recursive: true })
            await copyFile(new URL(name, import.meta.url), dest)
        }
        await mkdir(runtime)
        const unrelated = 'HOUSEHOLD_RUNTIME_MODE=hybrid\r\n'
        await writeFile(join(runtime, 'dashboard.env'), unrelated)
        const dispatch = createPhilipsSettings({
            store: waterStore(runtime), invoke: async () => loginReply, ready: () => true,
        })
        const { revision } = publicReply(await dispatch(login))
        assert.ok(revision)
        const encrypted = await readFile(file)
        for (const secret of [token, first.fingerprint, first.name, phone, code]) assert.ok(!encrypted.includes(secret))
        await assert.rejects(createVault(file, { camera: true }).load(), /DPAPI/)
        const stored = await waterStore(runtime).load()
        assert.equal(stored.token, token)
        assert.equal(stored.fingerprint, first.fingerprint)
        assert.ok(!('phone' in stored || 'code' in stored))
        function cli(request) {
            const input = typeof request === 'string' ? request : '\uFEFF' + JSON.stringify(request)
            const child = spawnSync(process.execPath, [join(root, 'web', 'philips-settings.mjs')], {
                input, encoding: 'utf8', windowsHide: true, timeout: 40_000, cwd: root,
            })
            assert.equal(child.status, 0)
            assert.equal(child.stderr, '')
            return publicReply(JSON.parse(child.stdout))
        }
        assert.ok(cli('invalid-private-detail').error)
        assert.ok(cli(' '.repeat(4100)).error)
        const status = cli({ op: 'status' })
        assert.equal(status.revision, revision)
        assert.deepEqual(status.devices, [first])
        const paused = cli({ op: 'toggle', enabled: false, revision })
        assert.equal(paused.enabled, false)
        assert.equal((await waterStore(runtime).load()).enabled, false)
        assert.equal(cli({ op: 'forget', revision: paused.revision }).configured, false)
        assert.deepEqual(await readdir(runtime), ['dashboard.env'])
        assert.equal(await readFile(join(runtime, 'dashboard.env'), 'utf8'), unrelated)
    })
