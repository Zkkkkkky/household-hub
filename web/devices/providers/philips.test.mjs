import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createPhilipsProvider } from './philips.mjs'

const key = createHash('sha256').update('test-id').digest('hex')
const python = spawnSync(process.platform === 'win32' ? 'python.exe' : 'python3', [
    '-I', '-B', '-X', 'utf8', '-c', 'import sys; print(sys.executable)',
], { encoding: 'utf8', windowsHide: true, timeout: 4000 })

async function fixture(t, overrides = {}) {
    const directory = await mkdtemp(join(tmpdir(), 'fixture adapter '))
    const file = join(directory, 'private.token')
    await writeFile(file, 'fixture-key\r\n', { mode: 0o600 })
    const env = {
        HOUSEHOLD_PHILIPS_WATER_TOKEN_FILE: file,
        HOUSEHOLD_PHILIPS_WATER_PYTHON: python.stdout?.trim() || process.execPath,
        HOUSEHOLD_HA_DAEMON_TOKEN: 'unrelated-secret',
    }
    const provider = createPhilipsProvider({ env, ...overrides })
    t.after(async () => {
        await provider.close()
        await rm(directory, { recursive: true, force: true })
    })
    return { provider, file }
}

test('no implicit credentials, no malformed targets or unsupported input', async t => {
    const disabled = createPhilipsProvider({ env: {} })
    assert.equal(disabled.configured, false)
    await assert.rejects(disabled.discover(), { code: 'unavailable' })
    const execute = t.mock.fn()
    const { provider, file } = await fixture(t, { execute })
    assert.equal(provider.configured, true)
    await assert.rejects(provider.read('test-id'), { code: 'invalid' })
    for (const volume of [0, 10000, 300.5, '300', { temperatureC: 55 }]) {
        await assert.rejects(provider.write(key, volume), { code: 'invalid' })
    }
    await assert.rejects(provider.read(key, { signal: AbortSignal.abort() }), { code: 'cancelled' })
    if (process.getuid) {
        await chmod(file, 0o644)
        await assert.rejects(provider.discover(), { code: 'credentials' })
        await chmod(file, 0o600)
    }
    await writeFile(file, 'bad\nfile')
    await assert.rejects(provider.discover(), { code: 'credentials' })
    assert.equal(execute.mock.callCount(), 0)
})

test('Node and isolated Python worker discover, read and confirm one write without HA or network',
    { skip: python.status !== 0 }, async t => {
        const launches = []
        const script = [
            'import json, sys',
            'sys.path.insert(0, sys.argv[1])',
            'from test_philips import PhilipsTests, worker',
            'async def run(request, token):',
            '    assert token == "fixture-key"',
            '    f = PhilipsTests()',
            '    f.setUp()',
            '    f.shadow.async_read.side_effect = [f.before, f.after]',
            '    result = await worker.execute(request, token, f.api, f.connect)',
            '    if request["op"] == "write":',
            '        f.shadow.async_publish_preset.assert_awaited_once_with({"SetOutlet": 2})',
            '    else:',
            '        f.shadow.async_publish_preset.assert_not_awaited()',
            '    return result',
            'worker.run = run',
            'print(json.dumps(worker.main()))',
        ].join('\n')
        const { provider, file } = await fixture(t, {
            execute(command, args, options, done) {
                launches.push({ command, args, options })
                return execFile(command, [...args.slice(0, -1), '-c', script, dirname(args.at(-1))], options, done)
            },
        })
        assert.deepEqual(await provider.discover(), [{ fingerprint: key }])
        assert.deepEqual(await provider.read(key), { volumeMl: 200, options: [200, 300], reportedAt: null })
        await assert.rejects(provider.write(key, 300, { expectedOptions: [200] }), { code: 'unsupported' })
        assert.deepEqual(await provider.write(key, 300, { expectedOptions: [300, 200] }), {
            volumeMl: 300, options: [200, 300], reportedAt: '1970-01-01T00:01:41+00:00',
        })
        assert.equal(launches.length, 3)
        assert.doesNotMatch(JSON.stringify(launches), /fixture-key|unrelated-secret/)
        assert.equal(launches.some(({ args }) => args.includes(file)), false)
        assert.ok(launches.every(({ options }) => options.windowsHide && options.timeout <= 32_000))
    })

test('only approved fields and stable error codes cross the subprocess boundary', async t => {
    const replies = [
        { result: [{ fingerprint: key }, { fingerprint: key }] },
        { result: { volumeMl: 200, options: [300], reportedAt: null } },
        { result: { volumeMl: 200, options: [200], reportedAt: null, token: 'private' } },
        { result: { volumeMl: 200, options: [200, 300], reportedAt: null } },
        { error: 'private vendor error' },
    ]
    const { provider } = await fixture(t, {
        execute(_, args, options, done) {
            return execFile(process.execPath, ['-e',
                'process.stdin.resume(); process.stdin.on("end", () => console.log(process.argv[1]))',
                JSON.stringify(replies.shift())], options, done)
        },
    })
    await assert.rejects(provider.discover(), { code: 'ambiguous' })
    await assert.rejects(provider.read(key), { code: 'unavailable' })
    assert.deepEqual(await provider.read(key), { volumeMl: 200, options: [200], reportedAt: null })
    await assert.rejects(provider.write(key, 300), { code: 'unconfirmed' })
    await assert.rejects(provider.write(key, 300), error =>
        error.code === 'unconfirmed' && !error.message.includes('private'))
    assert.equal(replies.length, 0)
})

for (const cause of ['timeout', 'abort', 'close']) {
    test('interrupted publish never retries and worker exits on ' + cause, async t => {
        const { promise, resolve } = Promise.withResolvers()
        const execute = t.mock.fn((_, args, options, done) => {
            const child = execFile(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options, done)
            child.once('spawn', () => resolve(child))
            return child
        })
        const { provider } = await fixture(t, { execute, timeoutMs: cause === 'timeout' ? 100 : 4000 })
        const controller = new AbortController()
        const pending = assert.rejects(provider.write(key, 300, { signal: controller.signal }), { code: 'unconfirmed' })
        const child = await promise
        await assert.rejects(provider.read(key), { code: 'busy' })
        if (cause === 'abort') controller.abort()
        if (cause === 'close') await provider.close()
        await pending
        assert.equal(execute.mock.callCount(), 1)
        assert.equal(child.killed, true)
        await provider.close()
        await assert.rejects(provider.discover(), { code: 'unavailable' })
    })
}

test('opt-in read subscription shares polls, backs off, resets after recovery and releases timers', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const success = { result: { volumeMl: 300, options: [200, 300], reportedAt: null } }
    const replies = [success, ...Array(5).fill({ error: 'offline' }), success, success]
    const execute = t.mock.fn((_, args, options, done) => execFile(process.execPath, ['-e',
        'let body="";process.stdin.on("data", b => body += b).on("end", () => {' +
        'if (JSON.parse(body.split("\\n")[1]).op !== "read") process.exit(1); console.log(process.argv[1]) })',
        JSON.stringify(replies.shift())], options, done))
    const { provider } = await fixture(t, { execute })
    assert.equal(execute.mock.callCount(), 0)
    let next = Promise.withResolvers()
    const leave = provider.subscribe(key, result => next.resolve(result.volumeMl), {
        onError: error => next.resolve(error.code),
    })
    const controller = new AbortController()
    const other = t.mock.fn()
    provider.subscribe(key, other, { signal: controller.signal, onError: other })
    assert.equal(await next.promise, 300)
    assert.equal(other.mock.callCount(), 0)
    for (const [i, minutes] of [5, 10, 20, 40, 60, 60, 5].entries()) {
        next = Promise.withResolvers()
        t.mock.timers.tick(minutes * 60_000 - 1)
        assert.equal(execute.mock.callCount(), i + 1)
        t.mock.timers.tick(1)
        assert.equal(await next.promise, i < 5 ? 'offline' : 300)
        if (i === 2) controller.abort()
    }
    assert.equal(other.mock.callCount(), 3)
    leave()
    t.mock.timers.tick(60 * 60_000)
    assert.equal(execute.mock.callCount(), 8)
})
