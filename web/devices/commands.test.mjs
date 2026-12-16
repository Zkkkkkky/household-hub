import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCommands } from './commands.mjs'
import { applyChanges, attachDeviceEvents } from '../public/device-view.js'

const id = 'e9341a6371b14152'
const scope = ['test-member', 'private']
const command = { entityId: 'light.mock', data: { brightness_pct: 33 }, service: 'turn_on' }
const submitted = () => ({ status: 'updated', observed: { state: 'on' } })
const conflict = { status: 409 }

function fixture(t) {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    return { db, commands: createCommands(db) }
}

test('parallel retries share one result, reject substitutions and survive database reopen', async t => {
    const folder = mkdtempSync(join(tmpdir(), 'household-test-'))
    const file = join(folder, 'test.sqlite')
    let db = new DatabaseSync(file)
    t.after(() => { db.close(); rmSync(folder, { recursive: true }) })
    let commands = createCommands(db)
    let writes = 0
    const run = () => { writes++; return submitted() }
    const result = await Promise.all(Array.from({ length: 30 }, () => commands.submit(scope, command, id, run)))
    assert.equal(writes, 1)
    assert.ok(result.every(r => r.status === 'updated'))
    await commands.stop()
    db.close()
    db = new DatabaseSync(file)
    commands = createCommands(db)
    const replay = await commands.submit(scope, { data: command.data, entityId: command.entityId, service: command.service }, id, run)
    assert.equal(replay.replayed, true)
    assert.equal(replay.observed, undefined)
    await assert.rejects(commands.submit(['other', 'private'], command, id, run), conflict)
    await assert.rejects(commands.submit(['test-member', 'public'], command, id, run), conflict)
    await assert.rejects(commands.submit(scope, { ...command, data: {} }, id, run), conflict)
    assert.throws(() => commands.submit(scope, command, 'x', run), { status: 400 })
    assert.equal(writes, 1)
    const rows = db.prepare('SELECT * FROM command_receipts').all()
    assert.equal(rows.length, 1)
    assert.doesNotMatch(JSON.stringify(rows), /test-member|light.mock|brightness_pct|e9341a6371b14152/)
})

test('a crash, ambiguous timeout or approved retry never resends a service request', async t => {
    const { db, commands } = fixture(t)
    let writes = 0
    const timeout = () => { writes++; throw Object.assign(new Error('timeout'), { status: 504 }) }
    await assert.rejects(commands.submit(scope, command, id, timeout), { status: 504 })
    assert.equal((await commands.submit(scope, command, id, timeout)).status, 'unconfirmed')
    db.exec("UPDATE command_receipts SET status='started'")
    const restarted = createCommands(db)
    assert.equal(restarted.status().unfinishedAtStartup, 1)
    await assert.rejects(restarted.submit(scope, command, id, timeout), conflict)
    await restarted.dispatch(scope, command, 'approval-1', () => { writes++; return submitted() })
    await createCommands(db).dispatch(scope, command, 'approval-1', timeout)
    await assert.rejects(restarted.dispatch(scope, { ...command, data: {} }, 'approval-1', timeout), conflict)
    assert.equal(writes, 2)
})

test('a private approval is bound to the original member, origin, action and summary', t => {
    const { db, commands } = fixture(t)
    db.exec('CREATE TABLE pending_actions (id TEXT PRIMARY KEY)')
    const item = { id: 'p1', source: 'chat', actions: [command], summary: 'Test' }
    commands.saveApproval(scope, item)
    assert.equal(commands.ownsApproval(scope, item), true)
    for (const changed of [['other', 'private'], ['test-member', 'remote']]) {
        assert.equal(commands.ownsApproval(changed, item), false)
    }
    assert.equal(commands.ownsApproval(scope, { ...item, actions: [] }), false)
    assert.equal(commands.ownsApproval(scope, { ...item, summary: 'Test2' }), false)
    assert.equal(commands.ownsApproval(scope, { ...item, id: 'old' }), false)
    const task = { id: 2, taskType: 'action_confirm', payload: { actions: [command] } }
    assert.equal(commands.scheduleState(scope, task), 'unbound')
    assert.equal(commands.canIssueApproval(task), false)
    commands.saveSchedule(scope, task)
    assert.equal(commands.canIssueApproval(task), true)
    assert.equal(commands.scheduleState(scope, task), 'own')
    assert.equal(commands.scheduleState(['another', 'private'], task), 'other')
    assert.equal(commands.canIssueApproval({ ...task, payload: { actions: [] } }), false)
    assert.equal(commands.ownsApproval(scope, { ...item, source: 'schedule' }), false)
})

test('independent controls serialize by entity, exclusive video rejects conflicts and stop drains', async t => {
    const { commands } = fixture(t)
    const release = Promise.withResolvers()
    const order = []
    const first = commands.serial('light', async () => { order.push(1); await release.promise; order.push(2) })
    const second = commands.serial('light', () => order.push(3))
    await commands.serial('fan', () => {})
    assert.deepEqual(order, [1])
    await assert.rejects(commands.serial('light', assert.fail, true), conflict)
    release.resolve()
    await Promise.all([first, second])
    assert.deepEqual(order, [1, 2, 3])
    const video = commands.serial('vacuum', () => {}, true)
    await assert.rejects(commands.serial('vacuum', assert.fail), conflict)
    await video
    await commands.stop()
    await assert.rejects(commands.serial('light', assert.fail), { status: 503 })
})

test('SSE advances a filtered view only for contiguous changes and its own session', async () => {
    let snapshot = { epoch: 'a', revision: 1, devices: [{ id: 'old', entities: [] }] }
    const delta = { epoch: 'a', revision: 2, previousRevision: 1, removed: ['old'], upserts: [{ id: 'new', entities: [] }] }
    assert.equal(applyChanges(snapshot, { ...delta, epoch: 'b' }), null)
    assert.equal(applyChanges(snapshot, { ...delta, revision: 4 }), null)
    const stream = new EventTarget()
    const events = []
    stream.close = () => events.push('close')
    attachDeviceEvents(stream, {
        current: () => true, stamp: 'login1', read: () => snapshot, render: data => { snapshot = data },
        reset: () => events.push('reset'), reload: () => events.push('reload'), verify: () => events.push('verify'),
    })
    const send = (name, data) => stream.dispatchEvent(new MessageEvent(name, { data: JSON.stringify(data) }))
    send('devices_changed', delta)
    assert.equal(snapshot.revision, 1)
    send('ready', { sessionStamp: 'login1' })
    send('devices_changed', delta)
    assert.equal(snapshot.devices[0].id, 'new')
    assert.equal(applyChanges(snapshot, delta), snapshot)
    send('devices_changed', { ...delta, revision: 4 })
    send('devices_reset', { reason: 'denied' })
    send('ready', { sessionStamp: 'login2' })
    assert.deepEqual(events, ['reload', 'reset', 'verify', 'close', 'reset', 'verify'])
})
