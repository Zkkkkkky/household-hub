import assert from 'node:assert/strict'
import { Writable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { haOrigin, normalizeDevices } from './home-assistant.mjs'
import { streamRobotVideo } from './robot-video.mjs'

const binding = {
    vacuumId: 'vacuum.bot', status: 'ready', cameraId: 'camera.robot',
    startId: 'button.begin', stopId: 'button.end', sensorId: 'sensor.video',
}
const received = { entity_id: binding.sensorId, state: 'video_received', attributes: { streaming: true } }
const headers = { 'Content-Type': 'multipart/x-mixed-replace; boundary=frame' }
const packet = Buffer.concat([
    Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\n'),
    Buffer.from([0xff, 0xd8, 0xff, 0xd9, 13, 10]),
])
const requests = ['button.begin', 'sensor.video', 'camera.robot', 'button.end']

function fixture(t, replies = {}) {
    const controller = new AbortController()
    const chunks = []
    const output = new Writable({ write(chunk, encoding, done) { chunks.push(chunk); done() } })
    output.writeHead = t.mock.fn()
    const calls = []
    const mock = t.mock.method(globalThis, 'fetch', async (url, options) => {
        const id = options.body ? JSON.parse(options.body).entity_id : url.split('/').at(-1)
        calls.push(id)
        if (replies[id]) return replies[id](options.signal)
        if (id === binding.sensorId) return Response.json(received)
        if (id === binding.cameraId) return new Response(packet, { headers })
        return Response.json([])
    })
    const play = (target = binding) => streamRobotVideo(
        'test-token', binding.vacuumId, output, controller.signal, async () => target,
    )
    return { controller, chunks, output, calls, mock, play }
}

test('live MJPEG bytes flow only after confirmation, with authenticated HA calls and one final stop', async (t) => {
    const { play, calls, mock, chunks, output } = fixture(t)
    await play()
    assert.deepEqual(calls, requests)
    const paths = ['/api/services/button/press', '/api/states/sensor.video',
        '/api/camera_proxy_stream/camera.robot', '/api/services/button/press']
    for (const [index, call] of mock.mock.calls.entries()) {
        const [url, options] = call.arguments
        assert.equal(url, haOrigin + paths[index])
        assert.equal(options.headers.Authorization, 'Bearer test-token')
        assert.equal(options.redirect, 'error')
        assert.equal(options.cache, 'no-store')
        const button = calls[index].startsWith('button.')
        assert.equal(options.method, button ? 'POST' : 'GET')
        assert.equal(options.body, button ? JSON.stringify({ entity_id: calls[index] }) : undefined)
    }
    const [code, fields] = output.writeHead.mock.calls[0].arguments
    assert.equal(code, 200)
    assert.equal(fields['Content-Type'], 'application/octet-stream')
    assert.equal(fields['Cache-Control'], 'no-store')
    assert.equal(fields['Cross-Origin-Resource-Policy'], 'same-origin')
    assert.deepEqual(Buffer.concat(chunks), packet)
})

test('an unbound, busy, unavailable or different robot cannot start a session', async (t) => {
    const { play, calls } = fixture(t)
    for (const target of [null, { ...binding, vacuumId: 'vacuum.other' },
        ...['busy', 'setup', 'unmatched', 'unavailable'].map((status) => ({ ...binding, status }))]) {
        await assert.rejects(play(target), { status: 409 })
    }
    assert.deepEqual(calls, [])
})

test('only a denied start suppresses cleanup, later permission failures still stop the robot camera', async (t) => {
    for (const [index, status] of [[0, 401], [0, 403], [1, 403], [2, 401]]) {
        const { play, calls, output } = fixture(t, { [requests[index]]: () => new Response('private', { status }) })
        await assert.rejects(play(), { status })
        assert.deepEqual(calls, index === 0 ? [binding.startId] : [...requests.slice(0, index + 1), binding.stopId])
        assert.equal(output.writeHead.mock.callCount(), 0)
    }
})

test('unconfirmed or stale sessions never read the camera proxy', async (t) => {
    for (const change of [{ state: 'idle' }, { state: 'connecting' }, { entity_id: 'sensor.other' },
        { attributes: { streaming: false } }, { attributes: { streaming: 'true' } }, { attributes: {} }]) {
        const { play, calls, output } = fixture(t, { [binding.sensorId]: () => Response.json({ ...received, ...change }) })
        await assert.rejects(play(), { status: 502 })
        assert.deepEqual(calls, [binding.startId, binding.sensorId, binding.stopId])
        assert.equal(output.writeHead.mock.callCount(), 0)
    }
})

test('an expired connection reports a first-frame timeout without reporting credentials or sending stale video', async (t) => {
    const { play, calls } = fixture(t, { [binding.sensorId]: () => Response.json({
        ...received, state: 'timeout_waiting_video', attributes: { last_error: 'private' },
    }) })
    await assert.rejects(play(), (error) => {
        assert.equal(error.status, 504)
        assert.match(error.message, /等待机器人画面超时/)
        assert.doesNotMatch(error.message, /private/)
        return true
    })
    assert.deepEqual(calls, [binding.startId, binding.sensorId, binding.stopId])
})

test('a signaling timeout is distinguishable from an account or camera authorization error', async (t) => {
    const { play, calls } = fixture(t, { [binding.sensorId]: () => Response.json({
        ...received, state: 'timeout_waiting_video',
        attributes: { streaming: false, last_error: 'signaling=have-local-offer ice=new connection=new remote=0' },
    }) })
    await assert.rejects(play(), { status: 504, message: /没有收到机器人的视频应答/ })
    assert.deepEqual(calls, [binding.startId, binding.sensorId, binding.stopId])
})

test('failed signaling and wake-up diagnostics expose no raw server details and never trigger a retry', async (t) => {
    for (const [state, problem, message] of [
        ['error', 'kvs_status=403', /拒绝了连接/],
        ['error', 'kvs_closed', /断开了连接/],
        ['error', 'kvs_go_away', /断开了连接/],
        ['error', 'kvs_reconnect', /断开了连接/],
        ['timeout_waiting_video', 'ping_rejected', /未接受视频唤醒/],
        ['error', 'kvs_status=403 private', /未收到机器人实时画面/],
    ]) {
        const { play, calls } = fixture(t, { [binding.sensorId]: () => Response.json({
            entity_id: binding.sensorId, state, attributes: { streaming: false, last_error: problem },
        }) })
        await assert.rejects(play(), (error) => {
            assert.match(error.message, message)
            assert.doesNotMatch(error.message, /private|kvs_|403/)
            return true
        })
        assert.deepEqual(calls, [binding.startId, binding.sensorId, binding.stopId])
    }
})

test('unexpected stream format and empty streams fail before any response bytes are exposed', async (t) => {
    for (const reply of [new Response('private'), new Response(null, { headers }),
        new Response('private', { headers: { 'Content-Type': 'multipart/x-mixed-replace; boundary=other' } })]) {
        const { play, calls, output, chunks } = fixture(t, { [binding.cameraId]: () => reply })
        await assert.rejects(play(), { status: 502 })
        assert.deepEqual(calls, requests)
        assert.equal(output.writeHead.mock.callCount(), 0)
        assert.deepEqual(chunks, [])
    }
})

test('closing the browser during startup waits for start to settle before issuing one stop', async (t) => {
    const start = Promise.withResolvers()
    const { play, calls, controller, mock } = fixture(t, { [binding.startId]: () => start.promise })
    const playing = play()
    await setImmediate()
    controller.abort()
    await setImmediate()
    assert.deepEqual(calls, [binding.startId])
    assert.equal(mock.mock.calls[0].arguments[1].signal.aborted, false)
    start.resolve(Response.json([]))
    await assert.rejects(playing, { status: 502 })
    assert.deepEqual(calls, [binding.startId, binding.stopId])
    assert.equal(mock.mock.calls[1].arguments[1].signal.aborted, false)
})

test('uncertain start response is never retried and a failed stop does not expose upstream details', async (t) => {
    const warn = t.mock.method(console, 'warn', () => {})
    const fail = () => { throw new Error('private response with test-token') }
    const { play, calls } = fixture(t, { [binding.startId]: fail, [binding.stopId]: fail })
    await assert.rejects(play(), (error) => {
        assert.equal(error.status, 502)
        assert.doesNotMatch(error.message, /private|test-token/)
        return true
    })
    assert.deepEqual(calls, [binding.startId, binding.stopId])
    assert.equal(warn.mock.callCount(), 1)
    assert.doesNotMatch(warn.mock.calls[0].arguments.join(' '), /private|test-token/)
})

test('disconnecting during playback cancels the upstream request and stops the session', async (t) => {
    const { play, calls, controller, chunks } = fixture(t, {
        [binding.cameraId]: (signal) => new Response(new ReadableStream({
            start(source) {
                source.enqueue(packet)
                signal.addEventListener('abort', () => source.error(signal.reason), { once: true })
            },
        }), { headers }),
    })
    const playing = play()
    await setImmediate()
    assert.deepEqual(Buffer.concat(chunks), packet)
    controller.abort()
    await assert.rejects(playing, { status: 502 })
    assert.deepEqual(calls, requests)
})

test('dashboard exposes only video availability on the vacuum, retaining cleaning controls and ordinary cameras', () => {
    const serial = 'SERIAL_FOR_TEST_123456'
    const devices = [{ id: 'bot', model: serial }, { id: 'live', serial_number: serial }, { id: 'regular' }]
    const entities = [
        { entity_id: binding.vacuumId, device_id: 'bot', platform: 'household_ecovacs' },
        { entity_id: 'camera.door', device_id: 'regular', platform: 'onvif' },
        ...[[binding.cameraId, 'live_view_camera'], [binding.sensorId, 'live_view_status'],
            [binding.startId, 'start_live_view'], [binding.stopId, 'stop_live_view']].map(([entity_id, role]) => ({
            entity_id, device_id: 'live', platform: 'ecovacs_live', config_entry_id: 'account', unique_id: 'privateDID_' + role,
        })),
    ]
    const states = entities.map(({ entity_id }) => ({
        entity_id, state: entity_id.startsWith('button.') ? 'unknown' : 'idle',
        attributes: entity_id === binding.vacuumId ? { supported_features: 12316 } : { last_error: 'private' },
    }))
    const snapshot = normalizeDevices([states, devices, entities, []])
    assert.equal(snapshot.devices.length, 2)
    const robot = snapshot.devices.find((item) => item.id === 'bot')
    assert.deepEqual(robot.robotVideo, { vacuumId: binding.vacuumId, status: 'ready' })
    assert.deepEqual(robot.entities.map((entity) => entity.id), [binding.vacuumId])
    assert.deepEqual(robot.entities[0].controls.map((option) => option.action), ['start', 'return_to_base'])
    const camera = snapshot.devices.find((item) => item.id === 'regular')
    assert.equal(camera.entities[0].id, 'camera.door')
    assert.equal(camera.controlBlocked, true)
    const json = JSON.stringify(snapshot)
    for (const hidden of [...requests, serial, 'private', 'ecovacs_live', 'account']) assert.ok(!json.includes(hidden), hidden)
})
