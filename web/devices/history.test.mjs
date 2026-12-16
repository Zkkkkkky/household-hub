import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { createMemoryStore } from '../memory-store.mjs'
import { createCatalog } from './catalog.mjs'
import { createCommands } from './commands.mjs'
import { indexHistory, inspectHistory } from './history.mjs'

const first = { deviceId: 'd1', entityId: 'e1', haDeviceId: 'ha-1', haEntityId: 'light.study' }
const renamed = { ...first, haEntityId: 'light.study_new' }
const other = { deviceId: 'd2', entityId: 'e2', haDeviceId: 'ha-2', haEntityId: 'light.dining' }
const linkSet = [first, renamed, other, { ...first, entityId: 'e3', haEntityId: 'sensor.study' }]
const selected = db => db.prepare('SELECT * FROM catalog_history_refs ORDER BY source,source_id,ordinal').all()
const sha = value => createHash('sha256').update(value).digest('hex')

function setup(t) {
    const db = new DatabaseSync(':memory:')
    t.after(() => db.close())
    db.exec(`
        CREATE TABLE identity_links(owner TEXT PRIMARY KEY, member_id TEXT);
        INSERT INTO identity_links VALUES ('member:alice','m1'), ('member:bob','m2');
        CREATE TABLE conversation_turns(id INTEGER PRIMARY KEY, session_key TEXT, content TEXT, tools_json TEXT);
        CREATE TABLE habit_observations(id INTEGER PRIMARY KEY, owner TEXT, device TEXT);
        CREATE TABLE action_audit_log(id INTEGER PRIMARY KEY, domain TEXT, entity_id TEXT, params_json TEXT);
        CREATE TABLE pending_actions(id TEXT PRIMARY KEY, actions_json TEXT, status TEXT);
        CREATE TABLE scheduled_tasks(id INTEGER PRIMARY KEY, payload_json TEXT, task_type TEXT, enabled INTEGER);
    `)
    return db
}

test('read-only inspection and repeated private index preserve source rows, member ownership and aliases', t => {
    const db = setup(t)
    const add = db.prepare('INSERT INTO conversation_turns VALUES (?,?,?,?)')
    add.run(1, 'member:alice', 'Private', JSON.stringify([{ action: {
        data: { nested: [{ entity_id: [first.haEntityId, renamed.haEntityId] }] },
    } }]))
    add.run(2, 'member:bob', 'Private', JSON.stringify([{ deviceId: first.haDeviceId, entityId: first.haEntityId }]))
    add.run(3, 'household', 'Private', JSON.stringify([{ deviceName: 'study', room: 'study' }]))
    const habit = db.prepare('INSERT INTO habit_observations VALUES (?,?,?)')
    habit.run(1, 'member:alice', sha('light:light.study'))
    habit.run(2, 'member:bob', sha('household_philips_water:厨房饮水机'))
    db.exec("INSERT INTO action_audit_log VALUES (1,'household_philips_water','ha-2',NULL)")
    db.exec('PRAGMA query_only=ON')
    const before = inspectHistory(db, linkSet)
    assert.equal(before.references, 7)
    assert.equal(before.linked, 6)
    assert.equal(before.unresolved, 1)
    assert.equal(before.counts.conversation_turns, 3)
    assert.equal(before.owners, 2)
    assert.doesNotMatch(JSON.stringify(before), /alice|bob|Private|light\.|m1|ha-1/)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name LIKE 'catalog_history_%'").get().n, 0)
    db.exec('PRAGMA query_only=OFF')
    assert.deepEqual(indexHistory(db, linkSet), before)
    const total = () => db.prepare('SELECT total_changes() AS n').get().n
    const old = total()
    assert.deepEqual(indexHistory(db, [...linkSet, first]), before)
    assert.equal(total(), old)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM catalog_history_migrations').get().n, 1)
    const refs = selected(db)
    assert.equal(refs.length, before.references)
    assert.doesNotMatch(JSON.stringify(refs), /alice|bob|Private|light\.|厨房|ha-1/)
    assert.ok(refs.filter(r => r.member_id === 'm1').every(r => r.entity_id === 'e1' && r.device_id === 'd1'))
    assert.equal(refs.filter(r => r.member_id === 'm1').length, 3)
    assert.equal(refs.filter(r => r.member_id === 'm2').length, 3)
    assert.equal(refs[0].device_id, 'd2')
    assert.equal(refs[0].member_id, null)
    db.exec("UPDATE conversation_turns SET session_key='member:bob' WHERE id=1")
    assert.notEqual(inspectHistory(db, linkSet).fingerprint, before.fingerprint)
    db.exec('DELETE FROM conversation_turns WHERE id=1')
    indexHistory(db, linkSet)
    assert.equal(selected(db).filter(r => r.member_id === 'm1').length, 1)
})

test('conflicting replacements, mismatched pairs, malformed JSON and unknown sources never get a target', t => {
    const db = setup(t)
    const add = db.prepare('INSERT INTO pending_actions VALUES (?,? ,?)')
    add.run('1', '[{"entityId":"light.study"}]', 'pending')
    add.run('2', '[{"entityId":"light.dining","deviceId":"ha-1"}]', 'pending')
    add.run('3', '[{"entityId":"light.study"', 'failed')
    add.run('4', '[{"entityId":"unknown.sensor"}]', 'expired')
    add.run('5', '[{"entityId":null}]', 'pending')
    const result = indexHistory(db, [...linkSet, { ...other, haEntityId: first.haEntityId }])
    assert.equal(result.ambiguous, 3)
    assert.equal(result.unresolved, 1)
    assert.equal(result.invalid, 2)
    assert.equal(result.conflicts, 6)
    assert.equal(result.pendingApprovals, 3)
    assert.ok(selected(db).every(r => r.device_id === null && r.entity_id === null))
    assert.equal(indexHistory(db, linkSet).linked, 1)
})

test('real registry rename keeps the historical device, alias reuse by a replacement is quarantined', t => {
    const db = setup(t)
    const catalog = createCatalog(db)
    function sync(entity, device, registry) {
        catalog.sync([
            [{ entity_id: entity, state: 'on', attributes: {} }],
            [{ id: device, name: 'Same' }],
            [{ id: registry, device_id: device, entity_id: entity, platform: 'example', name: 'Same' }],
            [], {},
        ])
    }
    db.exec("INSERT INTO action_audit_log VALUES (1,'light','light.study',NULL)")
    sync('light.study', 'old', 'row-1')
    assert.equal(indexHistory(db, catalog.links()).linked, 1)
    const original = selected(db)
    sync('light.renamed', 'old', 'row-1')
    indexHistory(db, catalog.links())
    assert.deepEqual(selected(db), original)
    sync('light.study', 'new', 'row-2')
    assert.equal(indexHistory(db, catalog.links()).ambiguous, 1)
    assert.equal(selected(db)[0].device_id, null)
    assert.equal(db.prepare('SELECT entity_id FROM action_audit_log').get().entity_id, 'light.study')
})

test('indexing never creates approval rights, issues commands or rewrites legacy schedules', t => {
    const db = setup(t)
    const commands = createCommands(db)
    const scope = ['member:alice', 'private']
    const actions = [{ deviceId: first.haDeviceId, entityId: first.haEntityId, service: 'turn_on' }]
    const item = { id: 1, payload: { actions }, taskType: 'action_confirm' }
    const pending = { id: 'legacy', source: 'schedule', actions }
    const add = db.prepare('INSERT INTO scheduled_tasks VALUES (?, ?, ?, ?)')
    for (const id of [1, 2]) add.run(id, JSON.stringify(item.payload), item.taskType, 1)
    db.prepare("INSERT INTO pending_actions VALUES ('legacy',?,'pending')").run(JSON.stringify(actions))
    commands.saveSchedule(scope, item)
    const summary = indexHistory(db, linkSet)
    assert.equal(summary.linked, 6)
    assert.equal(summary.legacySchedules, 1)
    assert.equal(commands.scheduleState(scope, item), 'own')
    assert.equal(commands.scheduleState(scope, { ...item, id: 2 }), 'unbound')
    assert.equal(commands.ownsApproval(scope, pending), false)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM command_receipts').get().n, 0)
    assert.equal(inspectHistory(db).linked, 0)
    db.exec('BEGIN')
    db.exec("CREATE TRIGGER reject BEFORE INSERT ON catalog_history_refs BEGIN SELECT RAISE(ABORT,'reject'); END")
    assert.throws(() => indexHistory(db, []), /reject/)
    assert.ok(selected(db).every(r => r.status === 'linked'))
    db.exec('ROLLBACK')
    db.exec('INSERT INTO catalog_history_migrations VALUES (999,0)')
    assert.throws(() => indexHistory(db, []), /索引版本/)
})

test('CLI rehearses a committed WAL on a disposable copy and leaves source schema and ownership untouched', t => {
    const folder = mkdtempSync(join(tmpdir(), 'household-history-'))
    const path = join(folder, 'test sqlite.db')
    const store = createMemoryStore(path)
    const db = new DatabaseSync(path)
    t.after(() => { db.close(); store.close(); rmSync(folder, { recursive: true }) })
    db.exec("INSERT INTO catalog_links VALUES ('d1','e1','ha-1','light.study')")
    store.appendTurn('member:alice', { role: 'user', content: 'Private' })
    store.recordPatrolEvent({ source: 'testing', evidence: { entityId: first.haEntityId } })
    const command = fileURLToPath(new URL('./history-check.mjs', import.meta.url))
    const invoke = (...args) => spawnSync(process.execPath, [command, '--db', path, ...args],
        { encoding: 'utf8', windowsHide: true, timeout: 10000 })
    const baseline = inspectHistory(db, [first])
    assert.equal(baseline.linked, 1)
    for (const trial of [false, true]) {
        const result = invoke(...(trial ? ['--trial'] : []))
        assert.equal(result.status, 0, result.stderr)
        assert.deepEqual(JSON.parse(result.stdout), { ...baseline, trial, ...(trial ? { verified: true } : {}) })
        assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_schema WHERE name LIKE 'catalog_history_%'").get().n, 0)
        assert.deepEqual(inspectHistory(db, [first]), baseline)
    }
    assert.equal(invoke('--write').status, 2)
    assert.deepEqual(store.indexDeviceHistory(), baseline)
    assert.equal(selected(db)[0].entity_id, 'e1')
    const repeated = invoke('--trial')
    assert.equal(repeated.status, 0, repeated.stderr)
    assert.deepEqual(JSON.parse(repeated.stdout), { ...baseline, trial: true, verified: true })
    for (const [kind, data] of [
        ['device', { devices: [{ id: 'mock', name: 'Private fixture' }] }],
        ['entity', { entities: [{ entity_id: 'light.study', device_id: 'mock', id: 'unique-entry', platform: 'fake' }] }],
        ['area', { areas: [] }],
    ]) writeFileSync(join(folder, 'core.' + kind + '_registry'), JSON.stringify({ data }))
    db.exec('DELETE FROM catalog_links')
    const trial = invoke('--trial', '--registry', folder)
    assert.equal(trial.status, 0, trial.stderr)
    const output = JSON.parse(trial.stdout)
    assert.equal(output.linked, 1)
    assert.equal(output.mappedDevices, 1)
    assert.doesNotMatch(trial.stdout, /Private|unique-entry|light\.study/)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM catalog_links').get().n, 0)
})
