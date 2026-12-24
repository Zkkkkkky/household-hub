import assert from 'node:assert/strict'
import test from 'node:test'
import { buildHomeOverview, classifyControlTargets, createHouseholdTools, sanitizeControlParams } from './agent.mjs'
import { createMemoryStore } from './memory-store.mjs'

const sampleSnapshot = {
    updatedAt: '2026-12-12T04:00:00.000Z',
    devices: [
        {
            id: 'dev-light-1',
            name: '客厅主灯',
            room: '客厅',
            model: 'Yeelight',
            entities: [
                { id: 'light.living_main', name: '客厅主灯', room: '客厅', domain: 'light', state: 'off', reportedAt: '2026-12-12T03:50:00.000Z', attributes: {} },
            ],
        },
        {
            id: 'dev-light-2',
            name: '卧室台灯',
            room: '主卧',
            model: 'Mijia Lamp',
            entities: [
                { id: 'light.bedroom_lamp', name: '卧室台灯', room: '主卧', domain: 'light', state: 'on', reportedAt: '2026-12-12T03:55:00.000Z', attributes: {} },
            ],
        },
        {
            id: 'dev-router',
            name: '客厅路由器插座',
            room: '客厅',
            model: 'Plug',
            entities: [
                { id: 'switch.living_router', name: '路由器电源', room: '客厅', domain: 'switch', state: 'on', reportedAt: '2026-12-12T03:55:00.000Z', attributes: {} },
            ],
        },
        {
            id: 'dev-lock',
            name: '入户门锁',
            room: '玄关',
            model: 'SmartLock',
            entities: [
                { id: 'lock.front_door', name: '入户门锁', room: '玄关', domain: 'lock', state: 'locked', reportedAt: '2026-12-12T03:55:00.000Z', attributes: {} },
            ],
        },
        {
            id: 'dev-sensor',
            name: '厨房饮水机',
            room: '厨房',
            model: 'Philips',
            entities: [
                { id: 'sensor.water_filter', name: '滤芯寿命', room: '厨房', domain: 'sensor', state: '80', unit: '%', reportedAt: '2026-10-18T12:00:00.000Z', attributes: {} },
                { id: 'sensor.water_broken', name: '异常探头', room: '厨房', domain: 'sensor', state: 'unavailable', reportedAt: '2026-12-12T03:00:00.000Z', attributes: {} },
            ],
        },
    ],
    scenes: [{ id: 'scene.goodnight', name: '晚安模式', state: 'scening' }],
    scripts: [{ id: 'script.ventilation', name: '通风脚本', state: 'off' }],
}

test('buildHomeOverview summarizes rooms, anomalies, stale entities, scenes, and scripts', () => {
    const overview = buildHomeOverview(sampleSnapshot, {
        staleHours: 24,
        now: Date.parse('2026-12-12T04:00:00.000Z'),
    })
    assert.equal(overview.status, 'ok')
    assert.equal(overview.summary.deviceCount, 5)
    assert.equal(overview.summary.anomalyCount, 1)
    assert.equal(overview.anomalies[0].entityId, 'sensor.water_broken')
    assert.equal(overview.staleEntities[0].entityId, 'sensor.water_filter')
    assert.equal(overview.scenes[0].id, 'scene.goodnight')
    assert.equal(overview.scripts[0].id, 'script.ventilation')
})

test('read_home_device reports charging only when explicitly signalled by a docked vacuum', async () => {
    const vacuum = { domain: 'vacuum', state: 'docked', attributes: { battery_level: 64, charging: true } }
    const read = createHouseholdTools({
        recordTool: () => {},
        getDevices: async () => ({ devices: [{ name: '测试设备', entities: [vacuum] }] }),
    }).find((tool) => tool.name === 'read_home_device')
    const attributes = async () => {
        const result = await read.execute('read', { device: '扫地机器人' })
        return JSON.parse(result.content[0].text).devices[0].entities[0].attributes
    }
    assert.deepEqual(await attributes(), { battery_level: 64, charging: true })
    vacuum.state = 'returning'
    assert.deepEqual(await attributes(), { battery_level: 64 })
    vacuum.state = 'unknown'
    assert.deepEqual(await attributes(), {})
})

function mediaDevices() {
    const player = (id, deviceClass, state) => ({
        id: 'media_player.' + id, name: '播放器', domain: 'media_player', state,
        attributes: { device_class: deviceClass }, controls: [{ action: 'turn_off' }],
    })
    return [
        {
            id: 'living', name: '小米电视', room: '客厅', manufacturer: '小米', model: 'xiaomi.tv.sample',
            entities: [
                { id: 'switch.led', name: '指示灯', domain: 'switch', state: 'on', controls: [{ action: 'turn_off' }] },
                player('living', 'tv', 'playing'),
            ],
        },
        {
            id: 'bedroom', name: '大屏', room: '主卧', manufacturer: '小米', model: 'xiaomi.tv.sample',
            entities: [player('bedroom', 'tv', 'paused')],
        },
        {
            id: 'sound', name: '小米音箱', room: '主卧', manufacturer: '小米', model: 'xiaomi.speaker.sample',
            entities: [player('sound', 'speaker', 'playing')],
        },
    ]
}

test('read_home_device disambiguates Xiaomi TVs and keeps only authorized devices even when offline', async () => {
    const [living, bedroom, speaker] = mediaDevices()
    let devices = [living, bedroom, speaker]
    const overview = buildHomeOverview({ devices })
    const players = overview.rooms.flatMap(room => room.devices.map(device => device.primaryEntity))
    assert.deepEqual(players.map(player => player.deviceClass), ['tv', 'tv', 'speaker'])
    const tool = createHouseholdTools({
        recordTool: () => {},
        getDevices: async () => ({ devices }),
    }).find(item => item.name === 'read_home_device')
    const read = async args => JSON.parse((await tool.execute('read', args)).content[0].text)
    for (const device of ['小米电视', '米家电视', '电视']) {
        const choices = await read({ device })
        assert.equal(choices.status, 'ambiguous')
        assert.deepEqual(choices.candidates.map(item => item.room).sort(), ['主卧', '客厅'])
        const room = choices.candidates.find(item => item.name === bedroom.name).room
        const detail = await read({ device, room })
        assert.equal(detail.status, 'ok')
        assert.deepEqual(detail.devices.map(item => item.name), [bedroom.name])
        assert.equal(detail.devices[0].entities[0].state, 'paused')
    }

    devices = [bedroom, speaker]
    bedroom.entities[0].state = 'unavailable'
    delete bedroom.entities[0].controls
    const offline = await read({ device: '小米电视' })
    assert.equal(offline.status, 'ok')
    assert.deepEqual(offline.devices.map(item => item.name), [bedroom.name])
    assert.equal(offline.devices[0].entities[0].available, false)
    assert.equal(offline.devices[0].entities[0].state, 'unavailable')
    assert.equal((await read({ device: '电视', room: living.room })).status, 'not_found')
})

test('TV power requests distinguish two players from their auxiliary switches and speakers', () => {
    const devices = mediaDevices()
    const speaker = devices.find(item => item.id === 'sound')
    for (const device of ['小米电视', '电视']) {
        const query = { device, action: 'turn_off' }
        const result = classifyControlTargets({ devices }, query)
        assert.equal(result.status, 'ambiguous')
        assert.deepEqual(result.candidates.map(item => item.entityId).sort(), ['media_player.bedroom', 'media_player.living'])
        for (const [room, id] of [['主卧', 'media_player.bedroom'], ['客厅', 'media_player.living']]) {
            const narrowed = classifyControlTargets({ devices }, { ...query, room })
            assert.equal(narrowed.status, 'ready')
            assert.deepEqual(narrowed.targets.map(item => item.entityId), [id])
        }
        assert.equal(classifyControlTargets({ devices: [speaker] }, query).status, 'not_found')
    }
    devices[0].name = '大屏一号'
    speaker.entities[0].id = 'media_player.tv_speaker'
    const power = device => classifyControlTargets({ devices }, { device, action: 'turn_off' })
    assert.deepEqual(power('大屏一号').targets.map(item => item.entityId), ['media_player.living'])
    assert.deepEqual(power('tv').candidates.map(item => item.entityId), ['media_player.living', 'media_player.bedroom'])
    assert.deepEqual(power('音箱').targets.map(item => item.entityId), ['media_player.tv_speaker'])
})

test('classifyControlTargets enforces Tier 1/2/3 boundaries and blocks toggle and negations', () => {
    assert.equal(
        classifyControlTargets(sampleSnapshot, { room: '客厅', device: '主灯', action: 'turn_on' }, '打开客厅主灯').tier,
        'tier1_direct',
    )
    assert.equal(
        classifyControlTargets(sampleSnapshot, { room: '客厅', device: '主灯', action: 'toggle' }, '切换客厅主灯').status,
        'forbidden',
    )
    assert.equal(
        classifyControlTargets(sampleSnapshot, { room: '客厅', device: '主灯', action: 'turn_on' }, '不要打开客厅主灯').status,
        'not_requested',
    )
    assert.equal(
        classifyControlTargets(sampleSnapshot, { room: '玄关', device: '门锁', action: 'unlock' }, '打开门锁').status,
        'forbidden',
    )
    assert.equal(
        classifyControlTargets(sampleSnapshot, { room: '客厅', device: '路由器', action: 'turn_off' }, '关闭路由器插座').tier,
        'tier2_sensitive',
    )
    assert.equal(
        classifyControlTargets(sampleSnapshot, { device: '灯', action: 'turn_off', batch: true }, '关闭全屋的灯').tier,
        'tier2_batch',
    )
    assert.equal(
        classifyControlTargets(sampleSnapshot, { device: '灯', action: 'turn_off', batch: false }, '关灯').status,
        'ambiguous',
    )
    assert.deepEqual(sanitizeControlParams('light', 'turn_on', { brightness_pct: 60.4 }), { brightness_pct: 60 })
    assert.throws(() => sanitizeControlParams('climate', 'set_temperature', { temperature: 50 }), /10 到 35/)
})

test('power commands without a domain resolve the correct humidity appliance and exclude its accessories', () => {
    const dry = {
        name: '智能除湿机', room: '客厅',
        entities: [
            { id: 'switch.buzzer', domain: 'switch', name: '提示音' },
            { id: 'switch.child_lock', domain: 'switch', name: '童锁' },
            { id: 'light.led', domain: 'light', name: '指示灯' },
            { id: 'humidifier.dry', domain: 'humidifier', name: '电源', attributes: { device_class: 'dehumidifier' } },
        ],
    }
    const wet = {
        name: '加湿器', room: '客厅',
        entities: [{ id: 'humidifier.wet', domain: 'humidifier', name: '电源', attributes: { device_class: 'humidifier' } }],
    }
    const resolve = (device, action) => classifyControlTargets({ devices: [dry, wet] }, { device, action })
    for (const action of ['turn_on', 'turn_off']) {
        for (const name of ['除湿机', '抽湿机', '智能除湿机']) {
            assert.deepEqual(resolve(name, action).targets.map(target => target.entityId), ['humidifier.dry'])
        }
        assert.deepEqual(resolve('加湿器', action).targets.map(target => target.entityId), ['humidifier.wet'])
    }
    delete dry.entities.at(-1).attributes
    assert.equal(resolve('除湿机', 'turn_off').targets[0].entityId, 'humidifier.dry')
    dry.entities.pop()
    assert.equal(resolve('除湿机', 'turn_off').status, 'not_found')
    assert.equal(resolve('童锁', 'turn_off').tier, 'tier2_sensitive')
})

test('control_home_device executes Tier 1 with audit, queues Tier 2 for confirmation, and runs scenes', async (t) => {
    const store = createMemoryStore(':memory:')
    t.after(() => store.close())

    const serviceCalls = []
    let currentMsg = '把客厅主灯打开'
    const runtime = {
        state: { humidityWriteAttempted: false, waterPresetWriteAttempted: false },
        currentMessage: () => currentMsg,
        recordTool: () => {},
        getDevices: async () => sampleSnapshot,
        getDiagnostics: async () => ({ homeAssistantLog: { status: 'ok', entries: [] }, vendorErrors: [] }),
        callService: async (req) => {
            serviceCalls.push(req)
            return { ok: true, status: 200, observed: { entityId: req.entityId, state: 'on', attributes: {} } }
        },
        createPendingAction: (input) => store.createPendingAction(input),
        recordAudit: (entry) => store.recordActionAudit(entry),
    }

    const tools = createHouseholdTools(runtime)
    const control = tools.find((item) => item.name === 'control_home_device')
    const runScene = tools.find((item) => item.name === 'run_home_scene_or_script')

    // Tier 1 direct execution
    const res1 = JSON.parse((await control.execute('c1', { room: '客厅', device: '客厅主灯', action: 'turn_on' })).content[0].text)
    assert.equal(res1.status, 'updated')
    assert.equal(serviceCalls.length, 1)
    assert.equal(store.listActionAudit(10).length, 1)

    // Tier 2 sensitive switch must NOT call service directly
    currentMsg = '把客厅路由器插座关掉'
    const res2 = JSON.parse((await control.execute('c2', { room: '客厅', device: '路由器', action: 'turn_off' })).content[0].text)
    assert.equal(res2.status, 'pending_confirmation')
    assert.equal(res2.riskLevel, 'sensitive')
    assert.equal(serviceCalls.length, 1)
    assert.equal(store.listPendingActions().length, 1)

    // Scene execution
    currentMsg = '执行晚安模式'
    const res3 = JSON.parse((await runScene.execute('c3', { name: '晚安模式' })).content[0].text)
    assert.equal(res3.status, 'submitted')
    assert.equal(serviceCalls.at(-1).domain, 'scene')
    assert.equal(serviceCalls.at(-1).entityId, 'scene.goodnight')
    const duplicate = JSON.parse((await runScene.execute('c4', { name: '晚安模式' })).content[0].text)
    assert.equal(duplicate.status, 'requires_confirmation')
    assert.equal(serviceCalls.length, 2)
})
