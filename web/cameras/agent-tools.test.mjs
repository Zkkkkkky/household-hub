import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import test from 'node:test'
import sharp from 'sharp'
import { createHaimababiCamera } from '../devices/haimababi-camera.mjs'
import { createKudoudingCamera } from '../devices/kudouding-camera.mjs'
import { createMemoryStore } from '../memory-store.mjs'
import { createResidentButler } from '../resident-butler.mjs'
import { createCameraTools } from './agent-tools.mjs'

function fixture(t, { shared = false, configured = true, provider, nurseryProvider, lookupName, accessFor, ...config } = {}) {
    let time = Date.now()
    const session = { sessionStamp: 'A', site: { setup: true }, mustEndAt: time + 600_000 }
    const controller = new AbortController()
    const entity = { id: 'camera.nursery', name: 'PROFILE_000', domain: 'camera', state: 'idle', visionCamera: true }
    const devices = [{ room: '儿童房', name: '酷豆丁', entities: [entity] }]
    const getDevices = t.mock.fn(async () => ({ devices }))
    const camera = {
        authorization: () => 'device-key',
        capture: t.mock.fn(async () => ({ jpeg: Buffer.from('private dual'), channels: [1, 2] })),
        ptz: t.mock.fn(async (_, action) => action === 'status' ? { supported: true, axes: ['pan', 'tilt'] } : { ok: true }),
        ptzGeneration: () => 0,
    }
    const haimababi = provider ? createHaimababiCamera({ provider, memberAllowed: member => member === session }) : shared ? {
        authorization: t.mock.fn(() => 'shared-device-key'),
        capture: t.mock.fn(async () => ({ jpeg: Buffer.from('private app frame') })),
    } : undefined
    if (provider) t.after(() => haimababi.close())
    const kudouding = nurseryProvider && createKudoudingCamera({ provider: nurseryProvider, memberAllowed: member => member === session })
    if (kudouding) t.after(() => kudouding.close())
    const released = t.mock.fn()
    async function* frames(owner, id, signal) {
        try {
            assert.equal(owner, session)
            assert.equal(id, entity.id)
            signal.throwIfAborted()
            yield Buffer.from('private single')
        } finally { released() }
    }
    const vision = {
        configured,
        scene: t.mock.fn(async (frame, text, signal, guard) => {
            guard()
            signal.throwIfAborted()
            return { presence: '有人', description: frame.channels ? '两路观察' : '单帧观察', answer: '可见积木', jpeg: frame.jpeg }
        }),
    }
    const options = { agentCamera: 'ptz', ptz: true, visionMinutes: 5, ...config }
    const service = createCameraTools({
        camera, haimababi, kudouding, vision, options, getDevices, frames, lookupName, accessFor, now: () => time,
        canViewRemote: id => id === 'camera.nursery',
    })
    t.after(service.close)
    function open(context = session) {
        const turn = service.turn(session, context, '这边的进展如何？', controller.signal)
        if (!turn) return
        const names = turn.tools.map(tool => tool.name)
        async function use(name, args = {}) {
            const tool = turn.tools.find(tool => tool.name === name)
            assert.ok(tool, name)
            const result = await tool.execute('call', args, new AbortController().signal)
            assert.doesNotMatch(JSON.stringify(result), /private|device-key|password|jpeg|base64/)
            return JSON.parse(result.content[0].text)
        }
        const move = action => use('control_ptz', { action, camera: 'tplink' })
        return { turn, names, use, move }
    }
    return { session, entity, devices, open, camera, haimababi, kudouding, getDevices, service, vision, released, controller, advance(ms) { time += ms } }
}

test('酷豆丁 and the TP-LINK pair are independently selectable and comparable, with only one frame upload per source', async t => {
    const { open, vision, camera, released, entity, getDevices } = fixture(t)
    const { use, turn } = open()
    const list = await use('list_cameras')
    assert.equal(list.cameras.length, 2)
    assert.equal(list.cameras[0].ptz, true)
    assert.equal(list.cameras[1].ptz, false)
    assert.match(list.cameras[1].label, /儿童房.*酷豆丁/)
    assert.match(list.cameras[1].label, /视频源 1/)
    assert.equal(vision.scene.mock.callCount(), 0)
    const single = await use('inspect_camera', { camera: entity.id })
    assert.equal(single.description, '单帧观察')
    assert.ok(single.localTime)
    assert.equal(released.mock.callCount(), 1)
    assert.equal(camera.capture.mock.callCount(), 0)
    const both = await use('inspect_cameras', { cameras: ['tplink', entity.id] })
    assert.equal(both.status, 'ok')
    assert.deepEqual(both.results.map(item => item.description), ['两路观察', '单帧观察'])
    assert.deepEqual(both.results[0].channels, [1, 2])
    assert.equal(vision.scene.mock.callCount(), 3)
    assert.equal(camera.capture.mock.callCount(), 1)
    assert.equal(getDevices.mock.callCount(), 3)
    assert.equal(turn.private, true)
    assert.match(turn.label, /酷豆丁/)
    assert.match(turn.label, /TP-LINK/)
    assert.equal((await use('control_ptz', { camera: entity.id, action: 'down' })).status, 'invalid')
    assert.equal(camera.ptz.mock.callCount(), 0)
})

test('account modules scope the camera catalog, PTZ targets, observations and recall independently', async t => {
    const modules = {
        tplink: new Set(['visible', 'preview', 'control']),
        kudouding: new Set(['visible', 'preview']),
        haimababi: new Set(['visible', 'preview', 'vision']),
    }
    const accessFor = () => ({ allows: (id, grant, name) => modules[id]?.has(name) })
    const { open, camera, haimababi, vision } = fixture(t, { shared: true, accessFor,
        nurseryProvider: { version: () => 'nursery', ptz: async () => ({ ok: true }) }, kudoudingPtz: true })
    const first = open()
    assert.deepEqual(first.turn.tools.find(tool => tool.name === 'control_ptz').parameters.properties.camera.enum, ['tplink'])
    const { cameras } = await first.use('list_cameras')
    assert.equal(cameras.find(source => source.id === 'tplink').available, false)
    assert.ok(!cameras.some(source => source.id === 'kudouding'))
    assert.equal((await first.use('inspect_camera', { camera: 'tplink' })).status, 'unavailable')
    assert.equal((await first.move('left')).status, 'acknowledged')
    assert.equal((await first.use('inspect_camera', { camera: 'haimababi' })).status, 'ok')
    assert.equal(camera.capture.mock.callCount(), 0)
    assert.equal(haimababi.capture.mock.callCount(), 1)
    first.turn.finish('已检查。')
    first.turn.close()
    modules.haimababi.delete('vision')
    modules.tplink.delete('control')
    modules.tplink.add('vision')
    const second = open()
    assert.ok(!second.names.includes('recall_observation'))
    assert.ok(!second.names.includes('control_ptz'))
    assert.equal((await second.use('inspect_camera', { camera: 'haimababi' })).status, 'unavailable')
    const pending = Promise.withResolvers()
    camera.capture.mock.mockImplementationOnce(() => pending.promise)
    const attempt = second.use('inspect_camera', { camera: 'tplink' })
    modules.tplink.delete('vision')
    pending.resolve({ jpeg: Buffer.alloc(1), channels: [1, 2] })
    await assert.rejects(attempt, { status: 403 })
    assert.equal(vision.scene.mock.callCount(), 1)
    assert.throws(() => second.turn.finish('迟到的回答'), { status: 403 })
})

test('one confirmed ONVIF view is listed and inspected once, without replacing a revoked or hidden ID', async t => {
    const { open, devices, entity, vision, getDevices } = fixture(t)
    const alias = { ...entity, name: 'PROFILE_002', id: 'camera.secondary' }
    devices[0].entities.push(alias)
    devices[0].cameraSourceGroups = [[entity.id, alias.id]]
    const { use } = open()
    const { cameras } = await use('list_cameras')
    assert.deepEqual(cameras.map(c => c.id), ['tplink', entity.id])
    assert.doesNotMatch(cameras[1].label, /视频源/)
    assert.equal(getDevices.mock.calls[0].arguments[1].groupCameras, true)
    assert.equal((await use('inspect_camera', { camera: cameras[1].id })).status, 'ok')
    devices[0].entities = [alias]
    delete devices[0].cameraSourceGroups
    assert.equal((await use('inspect_camera', { camera: cameras[1].id })).status, 'unavailable')
    assert.equal((await use('list_cameras')).cameras[1].id, alias.id)
    assert.equal(vision.scene.mock.callCount(), 1)
})

test('direct camera labels follow the authorized pairing without changing capture targets', async t => {
    const names = new Map([['tplink:device-key', '沙发边'], ['haimababi:shared-device-key', '摇篮']])
    const lookupName = t.mock.fn((id, version) => names.get(id + ':' + version))
    const { open, session, camera, haimababi } = fixture(t, { shared: true, lookupName })
    const { use } = open()
    const [dual, baby] = (await use('list_cameras')).cameras
    assert.deepEqual([dual.label, baby.label], ['沙发边', '摇篮'])
    assert.ok(dual.aliases.includes('TP-LINK 双摄'))
    assert.ok(baby.aliases.includes('海马芭比'))
    assert.equal((await use('inspect_camera', { camera: baby.id })).label, '摇篮')
    assert.equal(haimababi.capture.mock.callCount(), 1)
    assert.equal(camera.capture.mock.callCount(), 0)
    session.site = { secure: true, remote: true }
    session.idleUntil = session.mustEndAt
    session.isBound = () => true
    const remote = await open({}).use('list_cameras')
    assert.deepEqual(remote.cameras.map(item => item.id), ['camera.nursery'])
    assert.equal(lookupName.mock.callCount(), 2)
})

test('a clarification before any capture can be recalled, and the device choice is checked again', async t => {
    const { open, devices, camera, vision } = fixture(t)
    const first = open()
    const inventory = await first.use('list_cameras')
    assert.match(inventory.cameras[1].label, /酷豆丁/)
    first.turn.finish('要看双摄，还是儿童房的酷豆丁？')
    first.turn.close()
    const second = open()
    const previous = await second.use('recall_observation')
    assert.deepEqual(previous.observations, [])
    assert.match(previous.turns[0].answer, /酷豆丁/)
    assert.equal(vision.scene.mock.callCount(), 0)
    second.turn.close()
    devices.length = 0
    assert.equal((await open().use('recall_observation')).status, 'unavailable')
    assert.equal(camera.capture.mock.callCount(), 0)
})

test('海马爸比 is its own read-only source even beside an HA camera with the same manufacturer', async t => {
    const { open, devices, entity, haimababi, session, camera, vision } = fixture(t, { shared: true })
    session.site = { secure: true }
    devices[0].name = 'HAIMABABI'
    const { use, move, turn } = open()
    const { cameras } = await use('list_cameras')
    assert.deepEqual(cameras.map(source => source.id), ['tplink', 'haimababi', entity.id])
    const [, shared, ha] = cameras
    assert.equal(shared.label, '海马爸比智慧 SC-AI28')
    assert.deepEqual(shared.aliases, ['海马芭比'])
    assert.equal(shared.ptz, false)
    assert.equal(shared.online, null)
    assert.doesNotMatch(JSON.stringify(ha), /酷豆丁|海马芭比|SC-AI28/)
    assert.equal(ha.source, 'Home Assistant')
    assert.equal(haimababi.capture.mock.callCount(), 0)
    assert.equal((await use('control_ptz', { action: 'left', camera: shared.id })).status, 'invalid')
    assert.equal((await move('left')).status, 'acknowledged')
    const viewed = await use('inspect_camera', { camera: shared.id })
    assert.equal(viewed.realtimeVerified, false)
    assert.equal(viewed.presence, '有人')
    assert.match(viewed.limitation, /延迟.*停滞.*取图时间/)
    assert.match(turn.prompt, /不能据此确认实时情况/)
    assert.equal((await move('up')).status, 'verify')
    assert.equal(camera.ptz.mock.callCount(), 1)
    const all = await use('inspect_cameras', { cameras: [shared.id, ha.id, 'tplink'] })
    assert.equal(all.status, 'ok')
    assert.deepEqual(all.results.map(result => result.camera), [shared.id, ha.id, 'tplink'])
    assert.equal((await use('inspect_camera', { camera: shared.id })).status, 'limit')
    assert.equal(haimababi.capture.mock.callCount(), 2)
    assert.ok(haimababi.capture.mock.calls.every(call => call.arguments[0] === session))
    assert.deepEqual(vision.scene.mock.calls.map(call => call.arguments[0].jpeg.toString()),
        ['private app frame', 'private app frame', 'private single', 'private dual'])
    assert.equal(turn.private, true)
    assert.match(turn.label, /海马爸比智慧 SC-AI28/)
})

for (const nursery of [false, true]) test('the resident agent discovers ' + (nursery ? '酷豆丁直连' : '海马爸比') + ' and answers using its actual tool result without persisting the turn',
    { timeout: 10_000 }, async t => {
        const original = process.env
        t.after(() => { process.env = original })
        process.env = { ...original, HOUSEHOLD_AGENT_BASE_URL: 'http://127.0.0.1:19191',
            HOUSEHOLD_AGENT_API_KEY: 'offline-key', HOUSEHOLD_AGENT_PROVIDER: 'deepseek', HOUSEHOLD_AGENT_MODEL: 'deepseek-v4-flash' }
        const jpeg = await sharp({ create: { width: 80, height: 60, channels: 3, background: 'blue' } }).jpeg().toBuffer()
        const packet = Buffer.concat([Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' +
            jpeg.length + '\r\n\r\n'), jpeg, Buffer.from('\r\n')])
        const stream = t.mock.fn(async () => Object.assign(new EventEmitter(), { stdout: Readable.from([packet]), kill() {} }))
        const ptz = t.mock.fn(async () => ({ ok: true }))
        const { service, session, controller, vision, camera, getDevices } = fixture(t, {
            kudoudingPtz: true,
            [nursery ? 'nurseryProvider' : 'provider']: { version: () => 'sample', stream, ptz },
        })
        if (nursery) getDevices.mock.mockImplementation(async () => { throw new Error('HA offline') })
        vision.scene.mock.mockImplementation(async (frame, text, signal, guard) => {
            guard()
            const { dominant } = await sharp(frame.jpeg).stats()
            return { description: '测试色块', answer: dominant.b > 200 ? '画面以蓝色为主' : '其他颜色' }
        })
        const memoryStore = createMemoryStore(':memory:')
        t.after(() => memoryStore.close())
        const resident = createResidentButler({ memoryStore, toolCatalog: service.catalog })
        const message = nursery ? '把酷豆丁往右挪一点，再帮我瞅瞅那边。' : '海马芭比那边能看到什么？'
        const turnTools = service.turn(session, session, message, controller.signal)
        t.after(() => turnTools.close())
        const calls = []
        t.mock.method(globalThis, 'fetch', async (_, { body }) => {
            const { messages, tools } = JSON.parse(body)
            const last = messages.at(-1)
            const result = last.role === 'tool' ? JSON.parse(last.content) : null
            const call = (name, args) => {
                assert.ok(tools.some(tool => tool.function.name === name))
                calls.push(name)
                return { tool_calls: [{ index: 0, id: name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }
            }
            let delta
            if (!result) delta = call('list_cameras', {})
            else if (result.cameras) {
                const source = result.cameras.find(item => nursery ? item.label.includes('酷豆丁') : item.aliases?.includes('海马芭比'))
                delta = source.ptz ? call('control_ptz', { camera: source.id, action: 'right' }) :
                    call('inspect_camera', { camera: source.id })
            } else if (result.status === 'acknowledged') delta = call('inspect_camera', { camera: result.camera })
            else delta = { content: result.detail + '。' + (result.limitation ?? '') }
            const event = { choices: [{ index: 0, delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] }
            return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
        })
        const reply = await resident.send({ message, turnTools })
        assert.deepEqual(calls, nursery ? ['list_cameras', 'control_ptz', 'inspect_camera'] : ['list_cameras', 'inspect_camera'])
        assert.deepEqual(ptz.mock.calls.map(c => c.arguments.slice(0, 2)), nursery ? [['right', 'sample']] : [])
        assert.equal(camera.ptz.mock.callCount(), 0)
        assert.equal(stream.mock.callCount(), 1)
        assert.equal(camera.capture.mock.callCount(), 0)
        assert.match(reply.answer, nursery ? /^画面以蓝色为主。$/ : /画面以蓝色为主.*不能据此确认实时情况/)
        assert.equal(reply.cameraLabel, nursery ? '酷豆丁摄像头' : '海马爸比智慧 SC-AI28')
        assert.equal(getDevices.mock.callCount(), 1)
        assert.deepEqual(resident.history(), [])
        assert.deepEqual(memoryStore.listMemories(10), [])
    })

test('酷豆丁 observations recheck pairing, session and local scope independently of HA', async t => {
    let version = 'current'
    const jpeg = await sharp({ create: { width: 32, height: 48, channels: 3, background: 'red' } }).jpeg().toBuffer()
    const packet = Buffer.concat([Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' +
        jpeg.length + '\r\n\r\n'), jpeg, Buffer.from('\r\n')])
    const stream = t.mock.fn(async () => Object.assign(new EventEmitter(), { stdout: Readable.from([packet]), kill() {} }))
    const { open, getDevices, session, vision, camera } = fixture(t, {
        nurseryProvider: { version: () => version, stream },
        lookupName: id => id === 'kudouding' ? '床边' : null,
    })
    const first = open()
    const result = await first.use('inspect_cameras', { cameras: ['kudouding', 'tplink'] })
    assert.equal(result.status, 'ok')
    assert.equal(result.results[0].label, '床边')
    first.turn.finish('刚才看到两个视角。')
    first.turn.close()
    const next = open()
    assert.equal((await next.use('recall_observation')).observations[0].camera, 'kudouding')
    next.turn.close()
    version = 'replaced'
    assert.ok(!open().names.includes('recall_observation'))
    assert.equal(getDevices.mock.callCount(), 0)
    Object.assign(session, { site: { remote: true, secure: true }, idleUntil: session.mustEndAt, isBound: () => true })
    const remote = open()
    assert.equal((await remote.use('inspect_camera', { camera: 'kudouding' })).status, 'unavailable')
    assert.equal((await remote.use('list_cameras')).cameras.some(c => c.id === 'kudouding'), false)
    assert.equal(stream.mock.callCount(), 1)
    assert.equal(vision.scene.mock.callCount(), 2)
    assert.equal(camera.capture.mock.callCount(), 1)
})

test('an unavailable bridge or HA inventory leaves other named sources usable without substituting a camera', async t => {
    const { open, haimababi, camera, entity, getDevices, released } = fixture(t, { shared: true })
    camera.authorization = () => null
    const { use } = open()
    assert.equal((await use('inspect_camera')).status, 'choose')
    haimababi.capture.mock.mockImplementationOnce(async () => { throw Error('private password') })
    const compared = await use('inspect_cameras', { cameras: ['haimababi', entity.id] })
    assert.equal(compared.status, 'partial')
    assert.deepEqual(compared.results.map(source => source.status), ['unavailable', 'ok'])
    assert.equal(released.mock.callCount(), 1)
    getDevices.mock.mockImplementation(async () => { throw Error('private HA error') })
    const inventory = await use('list_cameras')
    assert.equal(inventory.status, 'partial')
    assert.deepEqual(inventory.cameras.map(source => source.id), ['haimababi'])
    const again = await use('inspect_cameras', { cameras: [entity.id, 'haimababi'] })
    assert.equal(again.status, 'partial')
    assert.deepEqual(again.results.map(source => source.status), ['unavailable', 'ok'])
    assert.equal(camera.capture.mock.callCount(), 0)
})

test('remote, insecure, unconfigured and unauthorized sessions cannot discover or sample the shared source', async t => {
    assert.equal(fixture(t, { shared: true, agentCamera: 'off' }).open(), undefined)
    const noVision = fixture(t, { shared: true, configured: false })
    const ptz = noVision.open()
    assert.ok(!ptz.names.includes('inspect_camera'))
    assert.doesNotMatch(JSON.stringify(await ptz.use('list_cameras')), /haimababi/)
    assert.equal(noVision.haimababi.authorization.mock.callCount(), 0)
    const { session, open, haimababi, camera, vision, released } = fixture(t, { shared: true })
    session.site = { secure: false }
    assert.equal(open(), undefined)
    Object.assign(session, { site: { remote: true, secure: true }, idleUntil: session.mustEndAt, isBound: () => true })
    for (const remote of [true, false]) {
        if (!remote) {
            assert.equal(haimababi.authorization.mock.callCount(), 0)
            haimababi.authorization = () => null
            session.site = { setup: true }
        }
        const { use, turn } = open()
        assert.doesNotMatch(turn.prompt + JSON.stringify(await use('list_cameras')), /海马爸比|haimababi|SC-AI28/)
        assert.equal((await use('inspect_camera', { camera: 'haimababi' })).status, 'unavailable')
    }
    assert.equal(haimababi.capture.mock.callCount(), 0)
    assert.equal(camera.capture.mock.callCount(), 0)
    assert.equal(vision.scene.mock.callCount(), 0)
    assert.equal(released.mock.callCount(), 0)
})

test('a shared frame is private to its session and call, expires and never survives a replacement source', async t => {
    for (const change of [x => x.advance(200_001), x => x.haimababi.authorization = () => 'replacement',
        x => x.haimababi.authorization = () => null, x => x.session.sessionStamp = 'B', x => x.service.cancel(x.session)]) {
        const x = fixture(t, { shared: true })
        const first = x.open()
        await first.use('inspect_camera', { camera: 'haimababi' })
        first.turn.finish('只能确认取图时收到的画面。')
        first.turn.close()
        assert.ok(!x.open({}).names.includes('recall_observation'))
        x.advance(100_000)
        const next = x.open()
        const recalled = await next.use('recall_observation')
        assert.equal(recalled.status, 'historical')
        assert.equal(recalled.observations[0].realtimeVerified, false)
        assert.equal(x.getDevices.mock.callCount(), 0)
        assert.equal(x.haimababi.capture.mock.callCount(), 1)
        next.turn.finish('刚才的画面。')
        next.turn.close()
        change(x)
        assert.ok(!x.open().names.includes('recall_observation'))
    }
})

test('late frames and the upload guard reject lost authorization, cancellation and account changes', async t => {
    for (const change of [
        x => x.service.cancel(x.session), x => x.session.sessionStamp = 'B', x => x.session.ended = true,
        x => x.controller.abort(), x => x.haimababi.authorization = () => 'replacement', x => x.session.site = {},
    ]) {
        const x = fixture(t, { shared: true })
        const { use, turn } = x.open()
        const pending = Promise.withResolvers()
        x.haimababi.capture.mock.mockImplementation(() => pending.promise)
        const job = use('inspect_camera', { camera: 'haimababi' })
        assert.equal(x.haimababi.capture.mock.callCount(), 1)
        change(x)
        pending.resolve({ jpeg: Buffer.from('private late') })
        await assert.rejects(job)
        assert.equal(x.vision.scene.mock.callCount(), 0)
        assert.throws(() => turn.finish('迟到的回复'))
        turn.close()
    }
    const x = fixture(t, { shared: true })
    const upload = t.mock.fn()
    x.vision.scene.mock.mockImplementation(async (_, text, signal, guard) => {
        x.haimababi.authorization = () => null
        guard()
        upload()
    })
    await assert.rejects(x.open().use('inspect_camera', { camera: 'haimababi' }))
    assert.equal(upload.mock.callCount(), 0)
})

test('unavailable or unauthorized sources never fall back to another room or drive a different camera', async t => {
    const { open, vision, entity, camera } = fixture(t)
    const { use } = open()
    await use('list_cameras')
    for (const args of [{ camera: '../x' }, { camera: 'rtsp://example' }, { camera: 'tplink', amount: 100 }, { camera: null }]) {
        assert.equal((await use('inspect_camera', args)).status, 'invalid')
    }
    assert.equal((await use('inspect_cameras', { cameras: ['tplink', 'tplink'] })).status, 'invalid')
    for (const fields of [{ state: 'unavailable' }, { state: 'idle', visionCamera: false }, { visionCamera: true, domain: 'switch' }]) {
        Object.assign(entity, fields)
        assert.equal((await use('inspect_camera', { camera: entity.id })).status, 'unavailable')
    }
    assert.equal(camera.capture.mock.callCount(), 0)
    assert.equal(vision.scene.mock.callCount(), 0)
    camera.capture.mock.mockImplementation(async () => ({ jpeg: Buffer.alloc(1), channels: [2] }))
    const result = await use('inspect_cameras', { cameras: [entity.id, 'tplink'] })
    assert.equal(result.status, 'partial')
    assert.equal(result.results[1].partial, true)
    assert.deepEqual(result.results[1].channels, [2])
})

test('recent evidence is session scoped, expires without renewal, and is reauthorized for 酷豆丁', async t => {
    const { open, entity, advance, vision } = fixture(t)
    const first = open()
    await first.use('inspect_camera', { camera: entity.id })
    first.turn.finish('一次观察。')
    first.turn.close()
    assert.ok(!open({}).names.includes('recall_observation'))
    advance(250_000)
    const second = open()
    const result = await second.use('recall_observation')
    assert.equal(result.status, 'historical')
    assert.deepEqual(result.turns.map(item => item.answer), ['一次观察。'])
    assert.equal(vision.scene.mock.callCount(), 1)
    second.turn.finish('对刚才的追问')
    second.turn.close()
    entity.visionCamera = false
    const third = open()
    assert.equal((await third.use('recall_observation')).status, 'unavailable')
    advance(51_000)
    assert.equal((await third.use('recall_observation')).status, 'expired')
    assert.ok(!open().names.includes('recall_observation'))
})

test('permissions, explicit legacy opt-out, remote allowlists, and no-memory mode fail closed', async t => {
    assert.equal(fixture(t, { agentCamera: 'off' }).open(), undefined)
    assert.equal(fixture(t, { agentCamera: 'bogus' }).open(), undefined)
    const read = fixture(t, { agentCamera: 'read', visionMinutes: 0 })
    const one = read.open()
    assert.ok(!one.names.includes('control_ptz'))
    await one.use('inspect_camera')
    one.turn.finish('完成')
    one.turn.close()
    assert.ok(!read.open().names.includes('recall_observation'))
    assert.ok(!fixture(t, { ptz: false }).open().names.includes('control_ptz'))
    const { session, devices, open, camera } = fixture(t)
    session.site = { setup: false, secure: false }
    assert.equal(open(), undefined)
    Object.assign(session, { site: { remote: true, secure: true }, idleUntil: session.mustEndAt, isBound: () => true })
    devices[0].entities.push({ ...devices[0].entities[0], id: 'camera.hidden' })
    const remote = open()
    assert.deepEqual(remote.names, ['list_cameras', 'inspect_camera', 'inspect_cameras'])
    assert.deepEqual((await remote.use('list_cameras')).cameras.map(item => item.id), ['camera.nursery'])
    for (const id of ['tplink', 'camera.hidden']) assert.equal((await remote.use('inspect_camera', { camera: id })).status, 'unavailable')
    assert.equal((await remote.use('inspect_camera')).camera, 'camera.nursery')
    assert.equal(camera.capture.mock.callCount(), 0)
})

test('酷豆丁 and 双摄 each require their own fresh observation and respond to their own stop', async t => {
    const jpeg = await sharp({ create: { width: 32, height: 48, channels: 3, background: 'green' } }).jpeg().toBuffer()
    const packet = Buffer.concat([Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' +
        jpeg.length + '\r\n\r\n'), jpeg, Buffer.from('\r\n')])
    const stream = async () => Object.assign(new EventEmitter(), { stdout: Readable.from([packet]), kill() {} })
    const ptz = t.mock.fn(async () => ({ ok: true }))
    const { open, camera, session, kudouding } = fixture(t, {
        kudoudingPtz: true, nurseryProvider: { version: () => 'sample', stream, ptz },
    })
    const { turn, use, move } = open()
    const adjust = action => use('control_ptz', { camera: 'kudouding', action })
    assert.deepEqual(turn.tools.find(tool => tool.name === 'control_ptz').parameters.properties.camera.enum, ['tplink', 'kudouding'])
    assert.equal((await adjust('up')).status, 'acknowledged')
    assert.match(turn.label, /酷豆丁/)
    assert.equal((await use('inspect_camera', { camera: 'tplink' })).status, 'ok')
    assert.equal((await adjust('right')).status, 'verify')
    assert.equal((await move('left')).status, 'acknowledged')
    assert.equal((await use('inspect_camera', { camera: 'kudouding' })).status, 'ok')
    assert.equal((await move('down')).status, 'verify')
    await new Promise(resolve => setTimeout(resolve, 310))
    assert.equal((await adjust('down')).status, 'acknowledged')
    assert.equal((await move('down')).status, 'limit')
    const next = open()
    await kudouding.ptz(session, 'stop', { version: 'sample', stamp: 'A' })
    assert.equal((await next.use('control_ptz', { camera: 'kudouding', action: 'left' })).status, 'stopped')
    assert.equal((await next.move('right')).status, 'acknowledged')
    assert.deepEqual(ptz.mock.calls.map(c => c.arguments[0]), ['up', 'down', 'stop'])
    assert.deepEqual(camera.ptz.mock.calls.map(c => c.arguments[1]), ['left', 'right'])
})

test('酷豆丁 PTZ respects each switch, local scope and re-pairing even without a vision model', async t => {
    let version = 'current'
    const ptz = t.mock.fn(async () => ({ supported: true, axes: ['pan', 'tilt'], method: 'continuous' }))
    const nurseryProvider = { version: () => version, ptz }
    const options = { nurseryProvider, ptz: false, kudoudingPtz: true }
    for (const change of [{ agentCamera: 'read' }, { kudoudingPtz: false }]) {
        const disabled = fixture(t, { ...options, ...change }).open()
        assert.ok(!disabled.names.includes('control_ptz'))
        assert.equal((await disabled.use('list_cameras')).cameras.find(item => item.id === 'kudouding').ptz, false)
    }
    const { session, open } = fixture(t, { ...options, configured: false })
    const { turn, use, move, names } = open()
    assert.deepEqual(names, ['list_cameras', 'control_ptz'])
    assert.deepEqual(turn.tools[1].parameters.properties.camera.enum, ['kudouding'])
    assert.deepEqual((await use('list_cameras')).cameras.map(c => c.id), ['kudouding'])
    assert.equal((await move('up')).status, 'invalid')
    const status = await use('control_ptz', { camera: 'kudouding', action: 'status' })
    assert.equal(status.supported, true)
    version = 'changed'
    await assert.rejects(use('control_ptz', { camera: 'kudouding', action: 'left' }), /权限/)
    assert.equal(ptz.mock.callCount(), 1)
    Object.assign(session, { site: { remote: true, secure: true }, idleUntil: session.mustEndAt, isBound: () => true })
    assert.equal(open(), undefined)
})

test('PTZ uses bounded single steps, fresh verification between moves and stop overrides the model', async t => {
    const { open, camera } = fixture(t)
    const { move, use } = open()
    assert.equal((await move('status')).supported, true)
    assert.equal((await move('left')).status, 'acknowledged')
    assert.equal((await move('up')).status, 'verify')
    for (const action of ['right', 'down']) {
        await use('inspect_camera')
        assert.equal((await move(action)).status, 'acknowledged')
    }
    assert.equal((await move('left')).status, 'limit')
    assert.equal((await move('stop')).status, 'acknowledged')
    assert.equal((await move('up')).status, 'stopped')
    const next = open()
    camera.ptzGeneration = () => 1
    assert.equal((await next.move('up')).status, 'stopped')
    assert.deepEqual(camera.ptz.mock.calls.map(call => call.arguments[1]), ['status', 'left', 'right', 'down', 'stop'])
    assert.equal(camera.ptz.mock.calls[0].arguments[2].stamp, 'A')
})

test('an ambiguous physical result stops automatic retries and raw transport details cannot leak', async t => {
    const { open, camera } = fixture(t)
    camera.ptz.mock.mockImplementation(async () => { throw Error('password') })
    const { move } = open()
    assert.equal((await move('right')).status, 'unconfirmed')
    assert.equal((await move('right')).status, 'stopped')
    assert.equal(camera.ptz.mock.callCount(), 1)
})

test('one missing channel cannot verify another move and a concurrent stop remains available', async t => {
    const { open, session, camera } = fixture(t)
    const { move, use } = open()
    camera.capture.mock.mockImplementation(async () => ({ jpeg: Buffer.alloc(1), channels: [1] }))
    assert.equal((await move('left')).status, 'acknowledged')
    for (let n = 0; n < 4; n++) assert.equal((await use('inspect_camera')).partial, true)
    assert.equal((await use('inspect_camera')).status, 'limit')
    assert.equal((await move('right')).status, 'verify')
    session.looking = true
    assert.equal((await move('stop')).status, 'acknowledged')
    assert.equal(session.looking, true)
})

test('logout, account change, disconnect and re-pairing cancel late captures before upload', async t => {
    for (const change of [
        x => x.service.cancel(x.session), x => x.session.sessionStamp = 'B',
        x => x.controller.abort(), x => x.camera.authorization = () => 'different',
    ]) {
        const x = fixture(t)
        const { use, turn } = x.open()
        const pending = Promise.withResolvers()
        x.camera.capture.mock.mockImplementation(() => pending.promise)
        const job = use('inspect_camera')
        change(x)
        pending.resolve({ jpeg: Buffer.alloc(1), channels: [1, 2] })
        await assert.rejects(job)
        assert.equal(x.vision.scene.mock.callCount(), 0)
        assert.throws(() => turn.finish('迟到的回复'))
        turn.close()
    }
})
