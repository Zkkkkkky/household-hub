import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createCatalog } from './devices/catalog.mjs'
import { deviceNameKey } from './devices/names.mjs'
import { saveKudoudingBinding } from './devices/kudouding-binding.mjs'
import { createKudoudingProvider } from './devices/providers/kudouding.mjs'
import { createDeviceState } from './devices/state.mjs'
import { lanDirectory, readLanSettings } from './lan-settings.mjs'
import { panelDevices, panelInventory } from './windows-devices.mjs'

function fixture(t) {
    const runtime = mkdtempSync(join(tmpdir(), 'household-names-'))
    const storage = join(runtime, 'config', '.storage')
    mkdirSync(storage, { recursive: true })
    const devices = [
        { id: 'lamp-1', area_id: 'room', name: '灯', name_by_user: '床头灯', serial_number: 'secret-serial' },
        { id: 'lamp-2', name: '床头灯' }, { id: 'private', name: 'hidden', disabled_by: 'user' },
        { id: 'svc', entry_type: 'service' }, { id: 'credentials' }, { id: 'old-water' },
    ]
    const entities = ['light.left', 'light.right', 'switch.private', 'sensor.service', 'sensor.password', 'sensor.water']
        .map((entity_id, index) => ({ entity_id, device_id: devices[index].id, area_id: 'room',
            platform: index === 5 ? 'household_philips_water' : 'sample' }))
    const areas = [{ id: 'room', name: '卧室' }]
    const save = (type, data) => writeFileSync(join(storage, 'core.' + type + '_registry'), JSON.stringify({ data }))
    save('device', { devices })
    save('entity', { entities })
    save('area', { areas })
    const path = join(runtime, 'names.sqlite')
    const db = new DatabaseSync(path)
    const service = new DatabaseSync(path)
    const catalog = createCatalog(service)
    t.after(() => {
        service.close()
        db.close()
        rmSync(runtime, { recursive: true, force: true })
    })
    const raw = [[{ entity_id: 'light.left', state: 'on' }], devices, entities, [{ area_id: 'room', name: '卧室' }]]
    return { runtime, catalog, raw, save, storage, panel: (request, inventory) => panelDevices(db, request, inventory) }
}

const ref = ({ id, version }) => ({ id, version })
const list = { op: 'list' }
const remoteEnv = {
    HOUSEHOLD_REMOTE_ORIGIN: 'https://hub.example.com:8443', HOUSEHOLD_REMOTE_SECRET: 'ac'.repeat(32),
    HOUSEHOLD_REMOTE_CONTROLS: 'light.left', HOUSEHOLD_REMOTE_MEDIA: 'camera.backup',
}

test('account directory respects the current entrance, source switches, aliases and paired camera identity', async t => {
    const { runtime, panel } = fixture(t)
    const dual = join(runtime, 'tplink-camera.dpapi')
    const single = join(runtime, 'kudouding.dpapi')
    writeFileSync(dual, 'private-pairing')
    writeFileSync(single, 'private-kudouding')
    writeFileSync(join(runtime, 'haimababi.dpapi'), 'private-nursery')
    const env = { ...remoteEnv, HOUSEHOLD_LAN_UU_SSID: 'private-wifi' }
    const read = options => panelInventory(runtime, { hybrid: true, env, ...options })
    const byId = (inventory, id) => inventory.devices.find(device => device.id === id)
    const target = panel(list, await read()).devices.find(device => device.originalName === 'TP-LINK 双摄')
    panel({ op: 'rename', ...ref(target), name: '书房双摄' }, await read())
    const home = await read({ scope: 'home' })
    const remote = await read({ scope: 'remote' })
    assert.equal(remote.warning, '')
    assert.deepEqual(byId(home, target.id).capabilities, ['visible', 'control', 'preview', 'vision'])
    assert.deepEqual(byId(remote, target.id).capabilities, ['visible', 'preview'])
    assert.equal(byId(remote, target.id).directCamera, true)
    assert.deepEqual(byId(remote, target.id).defaults, [])
    assert.equal(byId(panel(list, remote), target.id).name, '书房双摄')
    const nursery = home.devices.find(device => device.originalName === '酷豆丁摄像头')
    assert.deepEqual(nursery.capabilities, ['visible', 'control', 'preview', 'vision'])
    assert.deepEqual(byId(remote, nursery.id).capabilities, ['visible', 'preview'])
    assert.equal(byId(remote, nursery.id).directCamera, true)
    assert.deepEqual(byId(remote, nursery.id).defaults, [])
    assert.equal(byId(await read({ scope: 'remote', hybrid: false }), nursery.id), undefined)
    assert.deepEqual(byId(remote, deviceNameKey('ha', 'lamp-1')).capabilities, ['visible', 'control'])
    assert.deepEqual(byId(remote, deviceNameKey('ha', 'lamp-2')).capabilities, ['visible'])
    assert.deepEqual(byId(home, deviceNameKey('ha', 'lamp-2')).capabilities, ['visible', 'control'])
    const other = home.devices.find(device => device.originalName.startsWith('海马爸比'))
    assert.deepEqual(other.capabilities, ['visible', 'preview', 'vision'])
    assert.deepEqual(byId(remote, other.id).capabilities, [])
    assert.deepEqual(byId(remote, deviceNameKey('lan', 'uu:private-wifi')).capabilities, [])
    const limited = await read({ scope: 'home', env: { ...env, HOUSEHOLD_AGENT_CAMERA: 'off', HOUSEHOLD_TPLINK_PTZ: '0' } })
    assert.deepEqual(byId(limited, target.id).capabilities, ['visible', 'preview'])
    for (const broken of [{}, { ...env, HOUSEHOLD_REMOTE_SECRET: '' }, { ...env, HOUSEHOLD_REMOTE_MEDIA: '*' }]) {
        const unavailable = await read({ scope: 'remote', env: broken })
        assert.match(unavailable.warning, /公网/)
        assert.ok(unavailable.devices.every(device => !device.capabilities.length))
    }
    const output = JSON.stringify([home, remote])
    assert.doesNotMatch(output, /private-wifi|private-pairing|private-kudouding|private-nursery|light\.left|acacacac|example\.com/)
    writeFileSync(single, 'replacement')
    const changed = await read({ scope: 'remote' })
    assert.equal(byId(changed, nursery.id), undefined)
    assert.deepEqual(changed.devices.find(d => d.originalName === nursery.originalName).defaults, [])
    assert.deepEqual(byId(changed, target.id), byId(remote, target.id))
    writeFileSync(dual, 'different-pairing')
    assert.equal(byId(await read({ scope: 'remote' }), target.id), undefined)
})

test('LAN names follow the configured source, never expose network identifiers and survive a failed HA inventory', async t => {
    const { runtime, catalog, panel, save } = fixture(t)
    const path = join(runtime, 'dashboard.env')
    const env = { HOUSEHOLD_LAN_PS5: '1', HOUSEHOLD_LAN_UU_SSID: 'private-network-name',
        HOUSEHOLD_LAN_GATEWAYS: '192.168.50.1,192.168.50.2' }
    writeFileSync(path, Object.entries(env).map(([k, v]) => k + '=' + v).join('\n'))
    save('device', {})
    const inventory = await panelInventory(runtime)
    const { devices, warning } = panel(list, inventory)
    assert.match(warning, /Home Assistant/)
    assert.equal(devices.length, 4)
    assert.ok(devices.every(d => d.source === '局域网检测' && d.room === '游戏与网络'))
    const target = lanDirectory(readLanSettings(env)).find(d => d.kind === 'gateway' && d.index === 1)
    const child = devices.find(d => d.id === deviceNameKey('lan', target.identity))
    const request = { op: 'rename', ...ref(child), name: '书房网关' }
    const renamed = panel(request, inventory)
    assert.equal(catalog.names.lookup('lan', target.identity), '书房网关')
    assert.doesNotMatch(JSON.stringify(renamed), /192\.168\.|private-network-name|identity/)
    const replaced = await panelInventory(runtime, { env: { ...env, HOUSEHOLD_LAN_GATEWAYS: '192.168.50.1,192.168.50.3' } })
    assert.ok(!panel(list, replaced).devices.some(d => d.custom))
    assert.throws(() => panel(request, replaced), { status: 409 })
    assert.match((await panelInventory(runtime, { env: { HOUSEHOLD_LAN_GATEWAYS: '8.8.8.8' } })).warning, /局域网/)
})

test('panel names survive catalog sync and refresh only devices in the current member view', async t => {
    const { runtime, catalog, panel, raw, storage } = fixture(t)
    const registry = join(storage, 'core.device_registry')
    const before = readFileSync(registry)
    const inventory = await panelInventory(runtime)
    const directory = panel(list, inventory)
    assert.equal(directory.warning, '')
    assert.deepEqual(directory.devices.map(d => [d.name, d.room]), [['床头灯', '卧室'], ['床头灯', '卧室']])
    assert.doesNotMatch(JSON.stringify(directory), /secret-serial|lamp-1|hidden|password|light\.left/)
    const [first, second] = directory.devices
    const frames = []
    const state = createDeviceState({
        mode: 'events', project: catalog.names.project, projectionVersion: catalog.names.externalVersion,
        subscribe: async () => ({ read: async () => [{ id: 'one' }, ...raw], close() {} }),
        emit(name, data) { if (name === 'devices_changed') frames.push(data) },
    })
    t.after(() => state.close())
    const session = { site: {}, accessToken: 'test', sessionStamp: 'a', mustEndAt: Date.now() + 60_000,
        accessExpiresAt: Date.now() + 120_000 }
    state.watch(session, new EventEmitter())
    const initial = await state.read(session)
    assert.deepEqual(initial.devices.map(d => d.name), ['床头灯'])
    panel({ op: 'rename', ...ref(second), name: '另一成员的灯' }, inventory)
    assert.deepEqual(await state.read(session), initial)
    assert.equal(frames.length, 0)
    const result = panel({ op: 'rename', ...ref(first), name: '  阅读灯  ' }, inventory)
    const renamed = result.devices.find(d => d.id === first.id)
    assert.equal(renamed.custom, true)
    const updated = await state.read(session)
    assert.deepEqual(updated.devices, [{ ...initial.devices[0], originalName: '床头灯', name: '阅读灯' }])
    assert.deepEqual(frames[0].upserts, updated.devices)
    assert.equal(state.status().fullReads, 1)
    assert.equal(catalog.sync(raw).report[0].name, '阅读灯')
    assert.equal(panel(list, inventory).devices.find(d => d.id === first.id).name, '阅读灯')
    assert.throws(() => panel({ op: 'reset', ...ref(first) }, inventory), { status: 409 })
    panel({ op: 'reset', ...ref(renamed) }, inventory)
    assert.deepEqual((await state.read(session)).devices, initial.devices)
    assert.equal(frames.length, 2)
    assert.deepEqual(readFileSync(registry), before)
})

test('homes without an area registry can still name unassigned devices', async t => {
    const { runtime, storage, panel } = fixture(t)
    rmSync(join(storage, 'core.area_registry'))
    const inventory = await panelInventory(runtime)
    const [device] = panel(list, inventory).devices
    assert.equal(device.room, '未分配房间')
    const result = panel({ op: 'rename', ...ref(device), name: '台灯' }, inventory)
    assert.equal(result.devices.find(d => d.id === device.id).name, '台灯')
})

test('invalid input, changed source names and removed devices cannot overwrite a saved name', async t => {
    const { runtime, panel, save, raw } = fixture(t)
    const inventory = await panelInventory(runtime)
    const target = ref(panel(list, inventory).devices[0])
    const rename = { op: 'rename', ...target, name: '灯'.repeat(48) }
    for (const name of ['', '  ', '...', null, '灯'.repeat(49), '灯\n具', '灯\u202e具', '灯\0', '\ud800灯']) {
        assert.throws(() => panel({ ...rename, name }, inventory), { status: 400 })
    }
    for (const request of [null, { op: 'toString' }, { ...rename, room: '客厅' }, { ...rename, op: 'reset' }]) {
        assert.throws(() => panel(request, inventory), { status: 400 })
    }
    assert.throws(() => panel({ ...rename, id: 'fake' }, inventory), { status: 409 })
    const current = panel(rename, inventory).devices.find(d => d.id === target.id)
    const reset = { op: 'reset', ...ref(current) }
    save('device', { devices: [] })
    const empty = await panelInventory(runtime)
    assert.throws(() => panel(reset, empty), { status: 409 })
    raw[1][0].name_by_user = '新原名'
    save('device', { devices: raw[1] })
    const next = await panelInventory(runtime)
    assert.throws(() => panel(reset, next), { status: 409 })
    const latest = panel(list, next).devices.find(d => d.id === target.id)
    assert.equal(latest.name, rename.name)
    const restored = panel({ op: 'reset', ...ref(latest) }, next).devices.find(d => d.id === target.id)
    assert.equal(restored.name, '新原名')
    assert.equal(restored.custom, false)
})

test('paired sources work independently of HA and keep credentials and provider identities private', async t => {
    const { runtime, panel, catalog, save } = fixture(t)
    save('device', {})
    for (const file of ['tplink-camera.dpapi', 'haimababi.dpapi', 'kudouding.dpapi']) writeFileSync(join(runtime, file), 'no-decryption')
    const fingerprint = 'b'.repeat(64)
    const water = { version: () => 'key', load: async () => ({
        token: 'secret-token', fingerprint, devices: [{ fingerprint, name: '厨房' }],
    }) }
    const inventory = await panelInventory(runtime, { hybrid: true, water })
    const response = panel(list, inventory)
    assert.match(response.warning, /Home Assistant/)
    assert.equal(response.devices.length, 4)
    assert.ok(response.devices.some(device => device.name === '酷豆丁摄像头' && device.source === '摄像头直连'))
    assert.doesNotMatch(JSON.stringify(response), /secret-token|b{64}|no-decryption/)
    const appliance = response.devices.find(d => d.id === deviceNameKey('philips', fingerprint))
    panel({ op: 'rename', ...ref(appliance), name: '小水滴' }, inventory)
    assert.equal(catalog.names.lookup('philips', fingerprint), '小水滴')
    const camera = response.devices.find(d => d.originalName.startsWith('TP-LINK'))
    const change = { op: 'rename', ...ref(camera), name: '阳台' }
    panel(change, inventory)
    writeFileSync(join(runtime, 'tplink-camera.dpapi'), 'replacement-camera')
    water.load = async () => { throw new Error('secret-token') }
    const next = await panelInventory(runtime, { hybrid: true, water })
    assert.match(next.warning, /净水器/)
    assert.doesNotMatch(JSON.stringify(panel(list, next)), /阳台|小水滴|secret-token/)
    assert.throws(() => panel(change, next), { status: 409 })
    assert.deepEqual((await panelInventory(runtime)).devices, [])
})

test('Kudouding uses a direct name only for the paired HA device and keeps identical names independent', async t => {
    const { runtime, save, panel, catalog } = fixture(t)
    const devices = ['backup', 'other'].map(id => ({ id, name: '酷豆丁摄像头' }))
    const entities = devices.map(({ id }) => ({ device_id: id, entity_id: 'camera.' + id, platform: 'onvif' }))
    save('device', { devices })
    save('entity', { entities })
    const storage = join(runtime, 'kudouding.dpapi')
    writeFileSync(storage, 'opaque')
    const version = createKudoudingProvider({ storage }).version()
    const direct = deviceNameKey('kudouding', version)
    const backup = deviceNameKey('ha', 'backup')
    const other = deviceNameKey('ha', 'other')
    saveKudoudingBinding(runtime, version, { deviceId: 'backup', entityIds: ['camera.backup'] })
    const inventory = await panelInventory(runtime, { hybrid: true })
    const result = panel(list, inventory)
    assert.deepEqual(new Set(result.devices.map(item => item.id)), new Set([direct, other]))
    const target = result.devices.find(item => item.id === direct)
    const rename = { op: 'rename', ...ref(target), name: '书房' }
    panel(rename, inventory)
    assert.equal(catalog.names.lookup('kudouding', version), '书房')
    assert.equal(catalog.names.lookup('ha', 'backup'), undefined)
    assert.equal(catalog.names.lookup('ha', 'other'), undefined)
    const byScope = async scope => (await panelInventory(runtime, { hybrid: true, env: remoteEnv, scope })).devices
    const remote = await byScope('remote')
    assert.deepEqual(remote.find(item => item.id === backup).capabilities, ['visible', 'preview', 'vision'])
    assert.deepEqual(remote.find(item => item.id === direct).capabilities, ['visible', 'preview'])
    assert.deepEqual(remote.find(item => item.id === direct).defaults, [])
    assert.deepEqual(remote.find(item => item.id === other).capabilities, [])
    assert.ok(!(await byScope('home')).some(item => item.id === backup))
    save('entity', { entities: [...entities, { device_id: 'backup', entity_id: 'sensor.battery', platform: 'onvif' }] })
    assert.deepEqual((await byScope('home')).find(item => item.id === backup).capabilities, ['visible'])
    assert.deepEqual((await panelInventory(runtime, { hybrid: false })).devices.map(item => item.id), [backup, other])
    writeFileSync(storage, 'different-pairing')
    const next = await panelInventory(runtime, { hybrid: true })
    assert.equal(next.devices.length, 3)
    assert.ok(next.devices.some(item => item.id === backup))
    assert.doesNotMatch(JSON.stringify(panel(list, next)), /书房|different-pairing/)
    assert.throws(() => panel(rename, next), { status: 409 })
})
