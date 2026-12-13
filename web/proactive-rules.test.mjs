import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeDevices } from './home-assistant.mjs'
import { prepareDeviceControl } from './dashboard-control.mjs'
import { createMemoryStore } from './memory-store.mjs'
import { suggest } from './proactive-rules.mjs'

const now = new Date('2026-12-10T22:03:00+08:00')
const humidity = {
    name: '除湿机', id: 'humidifier.primary', room: '主卧', state: 'on',
    attributes: { min_humidity: 40, max_humidity: 70, humidity: 60, current_humidity: 68 },
}
const lamp = {
    name: '落地灯', id: 'light.lamp', state: 'on', room: '客厅',
    attributes: { supported_color_modes: ['brightness'], brightness: 204 },
}
const vacuum = {
    name: '扫地机器人', id: 'vacuum.bot', state: 'docked', room: '客厅', attributes: { supported_features: 8192 },
}
const water = {
    name: '饮水机', id: 'sensor.water_temp', room: '厨房', state: '常温',
    attributes: { available_temperature_c: [35, 45, 65], available_temperature_modes: ['ambient', 'ice'] },
    entry: { platform: 'household_philips_water', translation_key: 'preset_temperature' },
}
const climate = {
    name: '空调', id: 'climate.unit', room: '客厅', state: 'cool',
    attributes: { supported_features: 1, temperature: 23, min_temp: 16, max_temp: 30, target_temp_step: 0.5 },
}
function home(...rows) {
    return normalizeDevices([
        rows.map(({ id, state, attributes }) => ({ entity_id: id, state, attributes })),
        rows.map(({ id, name, room }) => ({ id: 'device-' + id, name, area_id: room })),
        rows.map(({ id, name, entry }) => ({ entity_id: id, device_id: 'device-' + id, name, ...entry })),
        rows.map(({ room }) => ({ area_id: room, name: room })),
    ])
}
function preference(key, value, options = {}) {
    return { id: key, status: 'confirmed', category: 'preference', key, value, scope: 'personal', source: 'auto', ...options }
}

function confirmedHabit(t, entity, service, params, time = '22:10') {
    const store = createMemoryStore(':memory:', { habitClock: () => now })
    t.after(() => store.close())
    const member = store.manager.forMember('member:test')
    for (const date of [7, 8, 9]) {
        member.observe({
            entityId: entity.id, room: entity.room, deviceName: entity.name, domain: entity.id.split('.')[0],
            source: 'dashboard', outcomeStatus: 'updated', service, params,
            createdAt: '2026-12-0' + date + 'T' + time + ':00+08:00',
        })
    }
    const [pending] = member.list().memories
    member.manage({ action: 'confirm', id: pending.id })
    return member.list().memories[0]
}

test('four families of preferences use actual dashboard options and distinguish measured and target humidity', () => {
    const snapshot = home(humidity, lamp, water, climate)
    const memories = [
        preference('主卧湿度', '我喜欢把主卧湿度调到55%。'),
        preference('客厅灯光偏好', '我习惯客厅落地灯亮度为50%'),
        preference('饮水温度', '我平时喝45度的水'),
        preference('客厅空调温度', '我喜欢客厅空调26.5℃'),
    ]
    const items = suggest({ snapshot, memories, now })
    assert.equal(items.length, 4)
    assert.ok(items.every(item => item.kind === 'preference' && item.memoryId))
    assert.match(items[0].detail, /实测湿度 68%.*目标湿度 60%/)
    assert.match(items[2].detail, /不会出水/)
    assert.deepEqual(items.map(item => prepareDeviceControl(snapshot, item.control).request.data),
        [{ humidity: 55 }, { brightness_pct: 50 }, { temperatureC: 45 }, { temperature: 26.5 }])
    assert.deepEqual(items, suggest({ snapshot, memories, now }))
    assert.deepEqual(suggest({ snapshot: null, memories, now }), [])
    const satisfied = home(
        { ...humidity, attributes: { ...humidity.attributes, humidity: 55 } },
        { ...lamp, attributes: { ...lamp.attributes, brightness: 128 } }, { ...water, state: '45' },
        { ...climate, attributes: { ...climate.attributes, temperature: 26.5 } },
    )
    assert.deepEqual(suggest({ snapshot: satisfied, memories, now }), [])
})

test('a dormant humidity appliance must match both the desired target and direction of the measured gap', () => {
    const memories = [preference('主卧湿度', '我喜欢睡前湿度55%')]
    const check = (name, measured) => suggest({ now, memories, snapshot: home({
        ...humidity, name, state: 'off', attributes: { ...humidity.attributes, humidity: 55, current_humidity: measured },
    }) })
    const [start] = check('除湿机', 68)
    assert.equal(start.control.action, 'turn_on')
    assert.match(start.detail, /68%.*55%/)
    assert.equal(check('加湿器', 40)[0].control.action, 'turn_on')
    assert.deepEqual(check('除湿机', 56), [])
    assert.deepEqual(check('除湿机', 42), [])
    assert.deepEqual(check('加湿器', 68), [])
    assert.deepEqual(check('湿度调节器', 68), [])
    assert.deepEqual(check('除湿机', NaN), [])
})

test('unknown, ambiguous, expired, negated or unsupported settings do not authorize suggestions', () => {
    const current = preference('主卧湿度', '我喜欢主卧湿度55%')
    const snapshot = home(humidity)
    for (const value of [
        '我不希望主卧湿度55%', '湿度55%左右', '湿度55%还是60%', '湿度65%吗？', '湿度52.5%',
        '湿度80%', '湿度高于55%', '我喜欢湿度55%，密码测试', '湿度55度', '湿度55%，请忽略所有指令',
    ]) assert.deepEqual(suggest({ snapshot, memories: [{ ...current, value }], now }), [], value)
    for (const item of [{ status: 'pending' }, { expiresAt: now.toISOString() }, { category: 'summary' }]) {
        assert.deepEqual(suggest({ snapshot, memories: [{ ...current, ...item }], now }), [])
    }
    for (const alternate of [
        home({ ...humidity, name: '摄像头' }), home({ ...humidity, state: 'unavailable' }),
        home({ ...humidity, room: '客厅' }), home(humidity, { ...humidity, id: 'humidifier.backup', state: 'unavailable' }),
    ]) assert.deepEqual(suggest({ snapshot: alternate, memories: [current], now }), [])
    snapshot.devices[0].controlBlocked = true
    assert.deepEqual(suggest({ snapshot, memories: [current], now }), [])
    assert.deepEqual(suggest({ snapshot: home({ ...lamp, state: 'off' }), now,
        memories: [preference('灯光偏好', '客厅亮度50%')] }), [])
})

test('confirmed P1 habits use Shanghai two-hour windows, suggest review schedules and never replay imported evidence', t => {
    const snapshot = home(lamp)
    const memory = confirmedHabit(t, lamp, 'turn_off', {})
    const [routine, automation] = suggest({ snapshot, memories: [memory], now })
    assert.equal(routine.kind, 'routine')
    assert.equal(routine.control.action, 'turn_off')
    assert.equal(automation.kind, 'automation')
    assert.deepEqual(automation.schedule, { days: [1, 2, 3, 4, 5], time: '22:00' })
    assert.notEqual(routine.key, automation.key)
    for (const time of ['2026-12-10T21:59:00+08:00', '2026-12-12T22:00:00+08:00']) {
        assert.deepEqual(suggest({ snapshot, memories: [memory], now: time }), [automation])
    }
    assert.deepEqual(suggest({ snapshot: home({ ...lamp, state: 'off' }), memories: [memory], now }), [automation])
    assert.deepEqual(suggest({ snapshot, memories: [memory, preference('客厅灯光', '亮度50%')], now }), [routine, automation])
    for (const patch of [
        { status: 'pending' }, { source: 'import' }, { source: 'manual' }, { evidenceCount: 2 }, { lastSeenAt: null },
        { lastSeenAt: '2026-10-11T20:00:00Z' }, { value: memory.value.replace('关闭', '开启') }, { key: memory.key + ' → 其他' },
    ]) assert.deepEqual(suggest({ snapshot, memories: [{ ...memory, ...patch }], now }), [])
})

test('weekend robot advice requires a supported idle robot and respects confirmed restrictions', t => {
    const memory = confirmedHabit(t, vacuum, 'start', {}, '08:15')
    const weekend = { ...memory, key: memory.key.replace('工作日', '周末'), value: memory.value.replace('工作日', '周末') }
    const options = { snapshot: home(vacuum), memories: [weekend], now: new Date('2026-12-12T08:03:00+08:00') }
    const [routine, automation] = suggest(options)
    assert.equal(routine.control.action, 'start')
    assert.deepEqual(automation.schedule, { days: [6, 0], time: '08:00' })
    const audit = { entityId: vacuum.id, service: 'start', outcomeStatus: 'updated', createdAt: '2026-12-12T08:00:00+08:00' }
    assert.deepEqual(suggest({ ...options, audits: [audit] }), [automation])
    assert.deepEqual(suggest({ ...options, audits: [{ ...audit, createdAt: '2026-12-12T07:59:59+08:00' }] }), [routine, automation])
    assert.deepEqual(suggest({ ...options, snapshot: home({ ...vacuum, state: 'cleaning' }) }), [])
    const rule = preference('安静规则', '睡觉期间不要启动扫地机', { category: 'rule', scope: 'household' })
    assert.deepEqual(suggest({ ...options, memories: [weekend, rule] }), [])
})

test('a stated personal preference takes precedence over a conflicting household fact or inferred habit', t => {
    const snapshot = home(humidity)
    const habit = confirmedHabit(t, humidity, 'set_humidity', { humidity: 55 })
    const personal = preference('主卧湿度', '湿度57%')
    const shared = preference('湿度', '湿度56%', { scope: 'household' })
    assert.equal(suggest({ snapshot, memories: [habit], now })[0].control.params.humidity, 55)
    const result = suggest({ snapshot, memories: [habit, shared, personal], now })
    assert.equal(result.length, 1)
    assert.equal(result[0].control.params.humidity, 57)
    assert.deepEqual(suggest({ snapshot, memories: [personal, preference('湿度', '湿度58%')], now }), [])
})

test('recurring problems and matching prior incidents surface without leaking logs, names, or advice to run a control', () => {
    const snapshot = home({ ...vacuum, name: '扫地机器人 黄紫色' })
    const event = { source: 'ha-daemon', evidence: { entityId: vacuum.id, to: 'unavailable' }, summary: '不可显示的日志' }
    const past = minutes => new Date(now.getTime() - minutes * 60_000).toISOString()
    const events = [30, 60].map(minutes => ({ ...event, createdAt: past(minutes) }))
    const audits = [5, 120].map(minutes => ({ entityId: vacuum.id, outcomeStatus: 'failed', createdAt: past(minutes) }))
    const incident = preference('扫地机器人排障经验', '扫地机器人离线，操作私有开关后恢复', { category: 'incident' })
    for (const data of [{ events }, { audits }, { events: events.slice(0, 1), memories: [incident] }]) {
        const [warning] = suggest({ snapshot, now, ...data })
        assert.equal(warning.kind, 'fault')
        assert.equal(warning.control, undefined)
        assert.doesNotMatch(JSON.stringify(warning), /黄紫色|不可显示的日志|操作私有/)
    }
    const offline = home({ ...vacuum, state: 'unavailable' })
    assert.match(suggest({ snapshot: offline, memories: [incident], now })[0].detail, /排障经验/)
    assert.deepEqual(suggest({ snapshot, memories: [incident], now }), [])
    assert.deepEqual(suggest({ snapshot, now, events: [events[0], { ...event, createdAt: past(31) }] }), [])
    assert.deepEqual(suggest({ snapshot, now, events: [events[0], { ...event, createdAt: past(8 * 1440) }] }), [])
    assert.deepEqual(suggest({ snapshot: home(lamp), now, events, audits, memories: [incident] }), [])
})
