import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { bindingRef, openMembers } from '../auth/members.mjs'
import { memberKey } from '../habit-events.mjs'
import { createCatalog } from './catalog.mjs'
import { createCommands } from './commands.mjs'
import { createDirectService } from './direct.mjs'

const platform = 'household_philips_water'
const conflict = { status: 409 }
const denied = { status: 403 }

async function pilot(t, { persisted = false } = {}) {
    const folder = persisted && mkdtempSync(join(tmpdir(), 'household-recovery-'))
    const path = persisted ? join(folder, 'trial.sqlite') : ':memory:'
    const db = new DatabaseSync(path)
    const catalog = createCatalog(db)
    const commands = createCommands(db, catalog.routeTag)
    const members = persisted && openMembers(path, true)
    const session = {
        site: { secure: true, origin: 'https://private.example' },
        owner: memberKey('test-owner'), memberId: 'test-member', credentialId: 'test-key', isBound: () => true,
        mustEndAt: Date.now() + 60_000, trusted: { state: () => 'verified', expiresAt: Date.now() + 60_000 },
    }
    if (members) {
        members.register(session.owner, session.credentialId, Date.now(), 1)
        const record = members.get(session.owner, bindingRef(session.credentialId))
        session.memberId = record.member_id
        session.trusted.state = () => record.status === 'reconnect' ? 'reconnect' : 'verified'
        session.isBound = () => record.status !== 'revoked'
    }
    const device = { id: 'appliance', identifiers: [[platform, 'vendor-id']] }
    const sensor = { device_id: device.id, entity_id: 'sensor.volume', platform, translation_key: 'preset_volume', id: 'row-1' }
    const state = { entity_id: sensor.entity_id, state: '200', attributes: { available_volume_ml: [200, 400] } }
    const raw = [[state], [device], [sensor], [], {}]
    const provider = {
        configured: true,
        read: async () => ({ volumeMl: 200, options: [200, 400], reportedAt: null }),
        write: t.mock.fn(async () => { throw new Error('simulated timeout') }),
        close() {},
    }
    const service = createDirectService({ catalog, commands, provider, readInventory: async () => raw,
        recordAudit() {}, history: () => ({}) })
    t.after(async () => {
        service.close()
        await commands.stop()
        if (members) members.close()
        db.close()
        if (folder) rmSync(folder, { recursive: true })
    })
    const report = async () => (await service.report(session)).devices.map(d => d.pilot).filter(Boolean)
    const manage = ({ id, version }, action) => service.manage(session, { id, version, action, confirmed: true })
    const write = ({ id, version }, operationId) => service.write(session,
        { id, version, operationId, volumeMl: 400, confirmed: true })
    const list = () => service.list(session).devices
    const [candidate] = await report()
    await manage(candidate, 'compare')
    await manage(candidate, 'activate')
    const [active] = await report()
    await manage(active, 'grant')
    assert.equal(list().length, 1)
    return { db, members, catalog, session, provider, report, manage, list, active, raw, write }
}

test('repairing the same HA delegation never restores a direct grant removed on reconnect', async t => {
    const { members, catalog, active, session, list, manage } = await pilot(t, { persisted: true })
    const ref = bindingRef(session.credentialId)
    const other = memberKey('another-member')
    members.register(other, 'second-key', Date.now(), 1)
    const otherId = members.memberId(other)
    const secondRef = bindingRef('second-key')
    const second = () => catalog.allowed(otherId, secondRef, session.site.origin)
    catalog.grant(catalog.route(active.id), otherId, secondRef, session.site.origin, Date.now() + 60_000, other)
    members.update(ref, 'reconnect')
    assert.deepEqual(catalog.allowed(session.memberId, ref, session.site.origin), [])
    assert.equal(second().length, 1)
    members.update(ref, 'active')
    assert.deepEqual(list(), [])
    await manage(active, 'grant')
    assert.equal(list().length, 1)
    members.update(ref, 'revoked')
    assert.deepEqual(catalog.allowed(session.memberId, ref, session.site.origin), [])
    assert.equal(second().length, 1)
    members.setEnabled(otherId, false)
    members.setEnabled(otherId, true)
    assert.deepEqual(second(), [])
})

test('operator review consumes a version and cannot clear a second uncertain write', async t => {
    const { active, report, manage, write, provider, list } = await pilot(t)
    assert.equal((await write(active, 'first-operation-001')).status, 'unconfirmed')
    await manage(active, 'reconcile')
    const [current] = await report()
    assert.ok(current.version > active.version)
    assert.equal(current.unresolved, false)
    assert.equal(current.granted, false)
    assert.deepEqual(list(), [])
    await assert.rejects(write(current, 'without-new-grant'), denied)
    await manage(current, 'grant')
    assert.equal((await write(current, 'second-operation-002')).status, 'unconfirmed')
    await assert.rejects(manage(active, 'reconcile'), conflict)
    assert.equal((await report())[0].unresolved, true)
    assert.equal(list()[0].canWrite, false)
    assert.equal(provider.write.mock.callCount(), 2)
})

test('a second vendor match in a multi-identifier row cancels access even after the collision disappears', async t => {
    const { raw, report, list, manage, active, provider } = await pilot(t)
    raw[1].push({ id: 'other', identifiers: [[platform, 'vendor-id'], [platform, 'other-vendor-id']] })
    const [detached] = await report()
    assert.equal(detached.id, active.id)
    assert.equal(detached.mode, 'frozen')
    assert.equal(detached.configured, false)
    assert.deepEqual(list(), [])
    raw[1].pop()
    const [restored] = await report()
    assert.equal(restored.mode, 'frozen')
    assert.deepEqual(list(), [])
    await manage(restored, 'rollback')
    const [ha] = await report()
    await manage(ha, 'compare')
    await manage(ha, 'activate')
    assert.deepEqual(list(), [])
    await manage((await report())[0], 'grant')
    assert.equal(list().length, 1)
    assert.equal(provider.write.mock.callCount(), 0)
})

test('duplicate registry IDs and hidden volume entities invalidate existing routes', async t => {
    for (const hidden of [true, false]) {
        const { raw, report, list, catalog, active } = await pilot(t)
        raw[2].push(hidden ? { ...raw[2][0], id: 'row-2', entity_id: 'sensor.old', disabled_by: 'user' }
            : { ...raw[2][0] })
        if (hidden) await report()
        else await assert.rejects(report(), conflict)
        assert.equal(catalog.route(active.id).mode, 'frozen')
        assert.deepEqual(list(), [])
    }
})

test('replacement cannot activate until frozen predecessor is explicitly retired, then needs its own grant', async t => {
    const { raw, active, report, manage, list, write } = await pilot(t)
    raw[2][0].id = 'replacement'
    const pilots = await report()
    const previous = pilots.find(row => row.id === active.id)
    const next = pilots.find(row => row.id !== active.id)
    assert.equal(previous.mode, 'frozen')
    assert.equal(next.mode, 'ha')
    await manage(next, 'compare')
    assert.equal((await report()).find(row => row.id === next.id).canActivate, false)
    await assert.rejects(manage(next, 'activate'), conflict)
    await manage(previous, 'rollback')
    assert.equal((await report()).length, 1)
    await manage(next, 'compare')
    await manage(next, 'activate')
    assert.deepEqual(list(), [])
    await assert.rejects(write(active, 'previous-route-001'), denied)
    await manage((await report())[0], 'grant')
    assert.deepEqual(list().map(row => row.id), [next.id])
})

test('loss of mapping aborts a pending vendor write and keeps rollback blocked until checked', async t => {
    const { db, active, raw, write, provider, report, manage, list } = await pilot(t)
    const started = Promise.withResolvers()
    const finish = Promise.withResolvers()
    provider.write = async (_key, _volume, { signal }) => {
        started.resolve(signal)
        return finish.promise
    }
    const pending = assert.rejects(write(active, 'interrupted-write-001'), denied)
    const signal = await started.promise
    raw[2].pop()
    const [retired] = await report()
    finish.resolve({ volumeMl: 400, options: [200, 400], reportedAt: null })
    await pending
    assert.equal(signal.aborted, true)
    assert.equal(db.prepare('SELECT status FROM command_receipts').get().status, 'unconfirmed')
    assert.equal(retired.unresolved, true)
    assert.equal(retired.mode, 'frozen')
    assert.deepEqual(list(), [])
    await assert.rejects(manage(retired, 'rollback'), conflict)
    await manage(retired, 'reconcile')
    await manage((await report())[0], 'rollback')
    assert.deepEqual(await report(), [])
})
