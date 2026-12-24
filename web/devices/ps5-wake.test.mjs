import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createVault } from '../auth/vault.mjs'
import { createPs5Wake } from './ps5-wake.mjs'

const host = '10.80.2.45'
const id = '02abcdef1234'
const awake = { id, code: '200', localBindAddress: '10.80.2.9' }
const standby = { ...awake, code: '620' }
const credential = '91827364501'
const registration = { 'PS5-RegistKey': 'ab'.repeat(16), 'RP-Key': 'cd'.repeat(16) }
const pair = { op: 'pair', host, accountId: '123456789012345', pin: '00123456', remote: false, revision: 'none' }
const upgrade = { op: 'upgrade', revision: 'saved', accountId: pair.accountId, pin: pair.pin }
const status = { op: 'status' }
const check = signal => signal?.throwIfAborted()
const privateFields = /10\.80\.2|02abcdef1234|91827364501|123456789012345|00123456|OTAAAAAAAAA=|(?:ab|cd){16}|RegistKey|RP-Key/

function fixture(paired = true) {
    const state = {
        revision: paired ? 'saved' : 'none', now: 0, probes: [], actions: [],
        record: paired ? { host, id, remote: false, credential } : null,
        answers: paired ? [standby, awake] : [awake],
        run: async request => request.op === 'pair'
            ? { credential, ...(request.standby && { registration }) } : { status: 'updated' },
    }
    const service = createPs5Wake({
        vault: {
            load: async () => state.record,
            async save(record) { state.record = record; state.revision = 'saved' },
        },
        revision: () => state.revision,
        async remove() { state.record = null; state.revision = 'none' },
        now: () => state.now,
        wait: async () => {},
        async find(address) {
            state.probes.push(address)
            const result = state.answers.shift()
            if (result instanceof Error) throw result
            return result
        },
        async run(request, options) { state.actions.push(request); return state.run(request, options) },
    })
    return { state, ...service }
}

test('local pairing validates the panel request and saves only the authenticated wake binding', async () => {
    const { state, settings, current } = fixture(false)
    const initial = await settings(status, true)
    assert.equal(initial.paired, false)
    assert.equal(initial.revision, 'none')
    assert.ok((await settings(pair, false)).error)
    for (const change of [{ host: '8.8.8.8' }, { op: 'wake' }, { pin: 12345678 }, { pin: '1234' },
        { accountId: 'nickname' }, { remote: 'false' }, { standby: 'false' }, { revision: 'stale' }, { extra: 'other' }]) {
        assert.ok((await settings({ ...pair, ...change }, true)).error)
    }
    assert.equal(state.probes.length, 0)
    const result = await settings({ ...pair, remote: true }, true)
    assert.ok(result.paired && result.remote)
    assert.deepEqual(state.probes, [host])
    assert.deepEqual(state.actions, [{ op: 'pair', host, id, localBindAddress: awake.localBindAddress,
        accountId: pair.accountId, pin: pair.pin }])
    assert.deepEqual(state.record, { host, id, remote: true, credential })
    const binding = current()
    assert.ok(Object.isFrozen(binding))
    assert.deepEqual(binding, { id, host, remote: true, standby: false, revision: result.revision })
    assert.doesNotMatch(JSON.stringify([result, await settings(status, false)]), privateFields)
    assert.ok((await settings({ ...pair, revision: result.revision }, true)).error)
    assert.ok((await settings({ op: 'remove', revision: 'stale' }, false)).error)
    assert.equal(current(), binding)
    const removed = await settings({ op: 'remove', revision: result.revision }, false)
    assert.equal(removed.paired, false)
    assert.equal(state.record, null)
    assert.equal(current(), null)
})

test('old wake-only records refuse standby until explicit upgrade, revocation keeps the original remote policy', async () => {
    const { state, settings, current, refresh, wake, standby: sleep } = fixture()
    state.record.remote = true
    const old = await refresh()
    assert.equal(old.standby, false)
    assert.equal((await sleep(old, check)).status, 'permission_denied')
    assert.ok((await settings(upgrade, false)).error)
    for (const change of [{ revision: 'stale' }, { host }, { remote: true }, { pin: '0' }, { extra: true }]) {
        assert.ok((await settings({ ...upgrade, ...change }, true)).error)
    }
    assert.equal(state.probes.length, 0)
    state.answers = [awake]
    state.run = async () => ({ credential, registration: { ...registration, 'AP-Name': 'private', pin: pair.pin }, accountId: pair.accountId })
    const enabled = await settings(upgrade, true)
    assert.ok(enabled.verified && enabled.remote && enabled.standby)
    assert.deepEqual(state.record, { host, id, remote: true, credential, registration })
    assert.doesNotMatch(JSON.stringify([enabled, await settings(status, true)]), privateFields)
    assert.equal((await sleep(old, check)).status, 'unpaired')
    const binding = current()
    assert.ok(binding.standby && binding.remote && Object.isFrozen(binding))
    assert.ok((await settings(upgrade, true)).error)
    assert.ok((await settings({ op: 'disableStandby', revision: 'stale' }, false)).error)
    const disabled = await settings({ op: 'disableStandby', revision: enabled.revision }, false)
    assert.ok(disabled.verified && disabled.remote && !disabled.standby)
    assert.deepEqual(state.record, { host, id, remote: true, credential })
    assert.equal((await sleep(binding, check)).status, 'unpaired')
    state.answers = [standby, awake]
    assert.equal((await wake(current(), check)).status, 'updated')
})

test('a refused or incomplete upgrade, changed target, or revision race never replaces a wake-only record', async () => {
    const { state, settings, current, refresh } = fixture()
    const original = structuredClone(state.record)
    const binding = await refresh()
    state.answers = [standby, { ...awake, id: '020000000001' }, awake, awake, awake]
    for (let i = 0; i < 2; i++) assert.ok((await settings(upgrade, true)).error)
    assert.equal(state.actions.length, 0)
    for (const run of [
        async () => { throw new Error(pair.pin) },
        async () => ({ credential, registration: {} }),
        async () => { state.revision = 'changed'; return { credential, registration } },
    ]) {
        assert.equal(current(), binding)
        state.run = run
        const failure = await settings(upgrade, true)
        assert.ok(failure.error)
        assert.doesNotMatch(JSON.stringify(failure), privateFields)
        assert.deepEqual(state.record, original)
    }
})

test('standby is opt-in at pairing, independently verified, and shares cooldown and mutual exclusion with wake', async () => {
    const { state, settings, current, wake, standby: sleep } = fixture(false)
    const result = await settings({ ...pair, standby: true }, true)
    assert.equal(result.standby, true)
    assert.doesNotMatch(JSON.stringify(result), privateFields)
    assert.deepEqual(state.record, { host, id, remote: false, credential, registration })
    const binding = current()
    state.answers = [standby, awake, standby, standby, awake]
    assert.equal((await sleep(binding, check)).status, 'already')
    assert.equal(state.actions.length, 1)
    const action = sleep(binding, check)
    assert.equal((await wake(binding, check)).status, 'busy')
    assert.equal((await sleep(binding, check)).status, 'busy')
    const done = await action
    assert.equal(done.status, 'updated')
    assert.match(done.message, /已进入待机/)
    assert.doesNotMatch(JSON.stringify(done), privateFields)
    assert.deepEqual(state.actions[1], { op: 'standby', host, id, registration, localBindAddress: awake.localBindAddress })
    state.now += 19_999
    assert.equal((await wake(binding, check)).status, 'busy')
    state.now++
    assert.equal((await wake(binding, check)).status, 'updated')
    assert.deepEqual(state.actions[2], { op: 'wake', host, id, credential, localBindAddress: awake.localBindAddress })
})

test('delayed standby is verified without sending a second control or following a replacement console', async () => {
    for (const [after, status] of [[awake, 'updated'], [{ ...awake, id: '020000000001' }, 'unconfirmed']]) {
        const { state, refresh, standby: sleep } = fixture()
        state.record.registration = registration
        state.answers = [awake, after, null, standby]
        assert.equal((await sleep(await refresh(), check)).status, status)
        assert.equal(state.actions.length, 1)
        assert.equal(state.probes.length, status === 'updated' ? 4 : 2)
    }
})

test('standby fails closed on lost permission, mismatched consoles, and missing readback', async () => {
    const { state, refresh, standby: sleep } = fixture()
    state.record.registration = registration
    const binding = await refresh()
    await assert.rejects(sleep(binding, () => { throw new Error('denied') }), /denied/)
    state.answers = [null, { ...awake, id: '020000000001' }, awake, awake, null]
    assert.equal((await sleep(binding, check)).status, 'offline')
    assert.equal((await sleep(binding, check)).status, 'unpaired')
    delete state.record.registration
    assert.equal((await sleep(binding, check)).status, 'unpaired')
    assert.equal(state.actions.length, 0)
    state.record.registration = registration
    const failed = await sleep(binding, check)
    assert.equal(failed.status, 'unconfirmed')
    assert.match(failed.message, /待机/)
    assert.equal(state.actions.length, 1)
})

test('registration requires an awake host, a valid result and an unchanged pairing revision', async () => {
    const { settings, state } = fixture(false)
    state.answers = [null, standby, awake, awake, awake]
    for (let i = 0; i < 2; i++) assert.ok((await settings(pair, true)).error)
    assert.equal(state.actions.length, 0)
    for (const run of [
        async () => { throw new Error(pair.pin) },
        async () => ({ credential: 'invalid' }),
        async () => { state.revision = 'changed'; return { credential } },
    ]) {
        state.run = run
        const failure = await settings(pair, true)
        assert.ok(failure.error)
        assert.doesNotMatch(JSON.stringify(failure), privateFields)
        assert.equal(state.record, null)
    }
})

test('wake sends once, checks the paired PS5 independently and enforces a 20-second cooldown', async () => {
    const { state, refresh, wake } = fixture()
    const target = await refresh()
    const first = wake(target, check)
    assert.equal((await wake(target, check)).status, 'busy')
    const result = await first
    assert.equal(result.status, 'updated')
    assert.doesNotMatch(JSON.stringify(result), privateFields)
    state.now = 19_999
    assert.equal((await wake(target, check)).status, 'busy')
    assert.deepEqual(state.probes, [host, host])
    assert.deepEqual(state.actions, [{ op: 'wake', host, id, credential, localBindAddress: standby.localBindAddress }])
    state.now++
    state.answers = [awake]
    assert.equal((await wake(target, check)).status, 'already')
    assert.equal(state.actions.length, 1)
})

test('unknown state, foreign consoles, stale bindings and mismatched vault entries never receive a wake', async () => {
    const { state, refresh, wake } = fixture()
    const target = await refresh()
    assert.equal((await wake({ ...target }, check)).status, 'unpaired')
    for (const response of [null, { ...standby, code: '500' }, { ...standby, id: '021111111111' }]) {
        state.answers = [response]
        assert.equal((await wake(target, check)).status, response?.id && response.id !== id ? 'unpaired' : 'offline')
    }
    const original = state.record
    for (const change of [{ host: '10.80.2.46' }, { id: '021111111111' }, { remote: true }, { credential: '' }]) {
        state.record = { ...original, ...change }
        state.answers = [standby]
        assert.equal((await wake(target, check)).status, 'unpaired')
    }
    assert.equal(state.actions.length, 0)
})

test('missing, standby, wrong-console or failed readback never confirms a wake, even if the worker succeeded', async () => {
    for (const answer of [null, standby, { ...awake, id: '021111111111' }, new Error('private')]) {
        const { state, refresh, wake } = fixture()
        state.answers[1] = answer
        const result = await wake(await refresh(), check)
        assert.equal(result.status, 'unconfirmed')
        assert.equal(state.actions.length, 1)
        assert.deepEqual(state.probes, [host, host])
    }
})

test('worker timeouts trigger one independent readback, without automatic retries or error leakage', async () => {
    const { state, refresh, wake } = fixture()
    state.run = async () => { throw new Error('timeout ' + credential) }
    state.answers[1] = null
    const target = await refresh()
    const result = await wake(target, check)
    assert.equal(result.status, 'unconfirmed')
    assert.doesNotMatch(JSON.stringify(result), privateFields)
    assert.equal((await wake(target, check)).status, 'busy')
    assert.equal(state.actions.length, 1)
    assert.deepEqual(state.probes, [host, host])
})

test('revocation before sending or during final discovery invalidates the binding', async () => {
    for (const index of [0, 1]) {
        const { state, refresh, wake, current } = fixture()
        const pending = Promise.withResolvers()
        state.answers[index] = pending.promise
        const action = wake(await refresh(), check)
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(state.probes.length, index + 1)
        state.revision = 'none'
        pending.resolve(index ? awake : standby)
        assert.equal((await action).status, 'unpaired')
        assert.equal(current(), null)
        assert.equal(state.actions.length, index)
    }
})

test('loss of membership and request cancellation interrupt the worker and suppress follow-up probes', { timeout: 5000 }, async () => {
    for (const cancel of [false, true]) {
        const { state, refresh, wake } = fixture()
        const started = Promise.withResolvers()
        const controller = new AbortController()
        let allowed = true
        state.run = async (_, { signal }) => new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            started.resolve()
        })
        const action = wake(await refresh(), signal => {
            if (!allowed) throw new Error('revoked')
            check(signal)
        }, controller.signal)
        await started.promise
        if (cancel) controller.abort()
        else allowed = false
        await assert.rejects(action, cancel ? { name: 'AbortError' } : /revoked/)
        assert.equal(state.actions.length, 1)
        assert.deepEqual(state.probes, [host])
    }
})

test('Windows panel CLI keeps the PS5 DPAPI file separate and revocable, including an unreadable binding', {
    skip: process.platform !== 'win32',
}, async t => {
    // Run a standalone copy so even the default runtime paths point to this
    // disposable fixture. No network or PlayStation libraries are installed in it.
    const tmp = fileURLToPath(new URL('../../tmp/', import.meta.url))
    await mkdir(tmp, { recursive: true })
    const root = await mkdtemp(join(tmp, 'ps5-wake-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const web = join(root, 'web')
    const runtime = join(root, 'runtime')
    await mkdir(join(web, 'devices'), { recursive: true })
    await mkdir(join(web, 'auth'))
    await mkdir(runtime)
    for (const file of ['ps5-settings.mjs', 'dashboard-env.mjs', 'lan-settings.mjs', 'auth/vault.mjs', 'devices/ps5-wake.mjs']) {
        await copyFile(new URL('../' + file, import.meta.url), join(web, file))
    }
    await copyFile(new URL('./ps5-playactor.mjs', import.meta.url), join(web, 'devices', 'validation.mjs'))
    await writeFile(join(web, 'devices', 'lan-probes.mjs'),
        'export function localNetworks() { return [] }\nexport async function findConsole() { return ' + JSON.stringify(awake) + ' }')
    await writeFile(join(web, 'devices', 'ps5-playactor.mjs'),
        'export { standbyKeys } from "./validation.mjs"\nexport async function runPlayStation() { return ' +
        JSON.stringify({ credential, registration }) + ' }')
    function invoke(request, exit = 0) {
        const { SystemRoot, TEMP, USERPROFILE } = process.env
        const result = spawnSync(process.execPath, [join(web, 'ps5-settings.mjs')], {
            cwd: root, env: { SystemRoot, TEMP, USERPROFILE }, input: JSON.stringify(request),
            windowsHide: true, encoding: 'utf8', timeout: 35_000,
        })
        assert.doesNotMatch(result.stdout + result.stderr, privateFields)
        assert.equal(result.stderr, '')
        assert.equal(result.status, exit)
        return JSON.parse(result.stdout)
    }
    assert.ok(invoke({ ...pair, accountId: pair.accountId.repeat(100) }, 1).error)
    assert.ok(invoke(pair).error)
    assert.equal(invoke(status).paired, false)
    const env = 'HOUSEHOLD_LAN_PS5=1\n'
    const config = join(runtime, 'dashboard.env')
    await writeFile(config, env)
    const storage = join(runtime, 'ps5-wake.dpapi')
    await writeFile(storage + '.lock', 'other editor', { flag: 'wx' })
    assert.ok(invoke(pair).error)
    assert.equal(await readFile(storage + '.lock', 'utf8'), 'other editor')
    await rm(storage + '.lock')
    const result = invoke({ ...pair, accountId: 'OTAAAAAAAAA=' })
    assert.ok(result.paired && result.verified && !result.remote)
    const saved = invoke(status)
    assert.equal(saved.verified, true)
    assert.equal(saved.revision, result.revision)
    assert.doesNotMatch((await readFile(storage)).toString('utf8'), privateFields)
    assert.deepEqual(await createVault(storage, { ps5: true }).load(), { host, id, credential, remote: false })
    await assert.rejects(createVault(storage).load())
    const upgraded = invoke({ ...upgrade, revision: saved.revision })
    assert.ok(upgraded.verified && upgraded.standby)
    assert.doesNotMatch((await readFile(storage)).toString('utf8'), privateFields)
    assert.deepEqual(await createVault(storage, { ps5: true }).load(), { host, id, credential, remote: false, registration })
    const downgraded = invoke({ op: 'disableStandby', revision: upgraded.revision })
    assert.ok(downgraded.verified && !downgraded.standby)
    assert.deepEqual(await createVault(storage, { ps5: true }).load(), { host, id, credential, remote: false })
    await writeFile(storage, 'unreadable fixture')
    const damaged = invoke(status)
    assert.ok(damaged.paired && !damaged.remote)
    assert.equal(damaged.verified, false)
    assert.match(damaged.message, /停用/)
    assert.ok(invoke({ op: 'remove', revision: saved.revision }).error)
    assert.equal(invoke({ op: 'remove', revision: damaged.revision }).paired, false)
    assert.deepEqual(await readdir(runtime), ['dashboard.env'])
    assert.equal(await readFile(config, 'utf8'), env)
})
