import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createHouseholdReports } from './household-reports.mjs'

function fixture(t, path = ':memory:') {
    const db = new DatabaseSync(path)
    t.after(() => db.close())
    db.exec(`
        CREATE TABLE action_audit_log (
            domain TEXT, outcome_status TEXT, created_at TEXT, device_name TEXT DEFAULT 'private-test',
            params_json TEXT DEFAULT '{"password":"secret"}'
        );
        CREATE TABLE patrol_events (
            kind TEXT, source TEXT, created_at TEXT, title TEXT DEFAULT 'private-test'
        );
    `)
    let current = new Date('2026-12-14T08:30:00+08:00')
    const now = () => current
    const audit = db.prepare('INSERT INTO action_audit_log(domain,outcome_status,created_at) VALUES(?,?,?)')
    const patrol = db.prepare('INSERT INTO patrol_events(kind,source,created_at) VALUES(?,?,?)')
    return {
        db, now,
        start: (daemonConfigured = false) => createHouseholdReports(db, { now, daemonConfigured }),
        set: date => { current = new Date(date) },
        add: (when, domain = 'light', status = 'updated') => audit.run(domain, status, when),
        alert: (when, kind = 'patrol', source = 'ha-daemon') => patrol.run(kind, source, when),
    }
}

const monday = '2026-12-13T16:00:00.000Z'
const sunday = '2026-12-13T15:59:59.999Z'

test('the daily and previous-week cutoffs are midnight in Shanghai even when a week straddles months', t => {
    const { add, alert, start, set } = fixture(t)
    add('2026-12-06T15:59:59.999Z')
    add('2026-12-06T16:00:00.000Z', 'vacuum')
    add(sunday)
    add(monday, 'humidifier')
    alert(sunday)
    alert(monday)
    const reports = start()
    const { daily, weekly } = reports.list()
    assert.equal(daily.period, '2026-12-14')
    assert.match(daily.lines.join(''), /今日有 1 次.*湿度调节 1 次.*1 条设备告警/)
    assert.equal(weekly.period, '2026-12-07 至 2026-12-13')
    assert.match(weekly.summary, /2 天.*2 次/)
    for (const expected of ['照明 1 次', '扫地机器人 1 次', '1 条设备告警']) assert.ok(weekly.lines.join('').includes(expected))
    set('2026-12-27T15:59:59.999Z')
    assert.equal(reports.list().weekly.period, '2026-12-14 至 2026-12-20')
    set('2027-01-04T00:00:00+08:00')
    assert.equal(reports.list().weekly.period, '2026-12-28 至 2027-01-03')
})

test('only verified supported changes and actual device alerts are counted, never private payloads', t => {
    const { db, add, alert, start } = fixture(t)
    const reports = start(true)
    for (const status of ['updated', 'unconfirmed', 'submitted', 'failed', 'permission_denied', 'already_set']) {
        add(monday, 'fan', status)
    }
    for (const domain of ['private-test', 'camera', 'lock', 'automation']) add(monday, domain)
    add('not a date')
    alert(monday, 'reminder')
    alert(monday, 'action')
    alert(monday, 'patrol', 'schedule:23')
    alert(monday, 'patrol', 'plugin-host')
    alert(monday)
    const { daily } = reports.tick({
        updatedAt: monday, devices: [{ name: 'private-test', entities: [{ id: 'sensor.secret', state: 'on' }] }],
    })
    assert.match(daily.lines.join(''), /今日有 1 次.*风扇 1 次.*1 次操作失败，2 次未核实.*1 条设备告警/)
    assert.doesNotMatch(daily.lines.join(''), /未配置/)
    for (const table of ['household_report_counts', 'household_report_snapshot', 'household_reports']) {
        assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM ' + table).all()), /private-test|secret|password/)
    }
})

test('missing, partial, out-of-order and stale snapshots never masquerade as live device status', t => {
    const { start, now, set } = fixture(t)
    const reports = start()
    const { daily, weekly } = reports.list()
    assert.match(daily.summary, /暂无设备状态/)
    assert.match(daily.lines.join(''), /后台巡检未配置/)
    assert.match(weekly.summary, /没有可统计/)
    const snapshot = {
        updatedAt: now().toISOString(),
        devices: [
            { entities: [{ state: 'unavailable' }, { state: 'off' }] },
            { entities: [{ state: 'unknown' }] },
            { entities: [] },
        ],
    }
    const first = reports.tick(snapshot)
    assert.match(first.daily.summary, /3 台设备，1 台有可读状态，2 台暂无可读状态/)
    set('2026-12-14T08:59:59+08:00')
    assert.deepEqual(reports.tick({ updatedAt: monday, devices: [] }), first)
    assert.deepEqual(reports.tick({ updatedAt: '2026-12-15T00:00:00Z', devices: [] }), first)
    set('2026-12-14T09:00:00+08:00')
    const expired = reports.list()
    assert.match(expired.daily.summary, /08:30.*已过期/)
    assert.doesNotMatch(expired.daily.summary, /台有可读状态/)
    assert.notEqual(expired.daily.updatedAt, first.daily.updatedAt)
})

test('reopening keeps aggregates after both source logs rotate and ticks remain idempotent', t => {
    const dir = mkdtempSync(join(tmpdir(), 'report-test-'))
    const path = join(dir, 'test.sqlite')
    const { db, add, alert, now, start, set } = fixture(t, path)
    let reopened
    t.after(() => {
        reopened?.close()
        rmSync(dir, { recursive: true, force: true })
    })
    add(sunday)
    const reports = start()
    db.exec('BEGIN')
    for (let i = 0; i < 520; i++) add(sunday)
    for (let i = 0; i < 220; i++) alert(sunday)
    db.exec('DELETE FROM action_audit_log; DELETE FROM patrol_events; COMMIT')
    const before = reports.tick()
    assert.match(before.weekly.summary, /521 次/)
    assert.match(before.weekly.lines.join(''), /220 条设备告警/)
    reopened = new DatabaseSync(path)
    const next = createHouseholdReports(reopened, { now, daemonConfigured: false })
    set('2026-12-14T22:00:00+08:00')
    assert.deepEqual(next.list(), before)
    assert.equal(db.prepare('SELECT count(*) AS n FROM household_reports').get().n, 2)
    add(sunday)
    assert.match(next.list().weekly.summary, /522 次/)
    set('2027-01-14T00:00:00+08:00')
    next.tick()
    assert.equal(db.prepare('SELECT count(*) AS n FROM household_reports').get().n, 2)
    assert.equal(db.prepare('SELECT count(*) AS n FROM household_report_counts').get().n, 0)
})
