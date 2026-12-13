import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'
import { cameraFrames } from './camera-frames.mjs'
import { haOrigin, normalizeDevices } from './home-assistant.mjs'

const id = 'camera.onvif_test'
const multipart = 'multipart/x-mixed-replace; boundary=frame'
const solid = background => sharp({ create: { width: 64, height: 48, channels: 3, background } }).jpeg().toBuffer()
const packet = jpeg => Buffer.concat([
    Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + jpeg.length + '\r\n\r\n'),
    jpeg, Buffer.from('\r\n'),
])

function snapshot({ platform = 'onvif', state = 'idle', live = true, disabled, deviceDisabled } = {}) {
    return normalizeDevices([
        [{ entity_id: id, state, attributes: {} }],
        [{ id: 'device', disabled_by: deviceDisabled }],
        [{ device_id: 'device', entity_id: id, disabled_by: disabled, platform }],
        [], { components: live ? ['household_camera'] : [] },
    ])
}

function fixture(t, reply) {
    const fetch = t.mock.method(globalThis, 'fetch', reply)
    const abort = new AbortController()
    const frames = (options, entity = id) => cameraFrames('test-token', snapshot(options), entity, abort.signal)
    t.after(() => abort.abort())
    return { frames, fetch, abort }
}

function checkRequest(call, path) {
    const [url, options] = call.arguments
    assert.equal(url, haOrigin + path)
    assert.equal(options.headers.Authorization, 'Bearer test-token')
    assert.equal(options.redirect, 'error')
    assert.equal(options.cache, 'no-store')
    return options.signal
}

test('only enabled ONVIF cameras in a usable state allow image analysis', async t => {
    const { frames, fetch } = fixture(t, () => assert.fail('No upstream request expected'))
    for (const options of [{ platform: 'ecovacs_live' }, { platform: 'other' }, { disabled: 'user' },
        { deviceDisabled: 'integration' }, { state: 'unavailable' }, { state: 'unknown' }, { state: 'off' }]) {
        await assert.rejects(frames(options).next(), { status: 404 })
    }
    for (const entity of [id + '?token=x', 'camera.unrelated', [id]]) {
        await assert.rejects(frames({}, entity).next(), { status: 404 })
    }
    assert.equal(fetch.mock.callCount(), 0)
})

test('one frame from the authorized MJPEG feed accepts split packets and immediately closes upstream', async t => {
    const bytes = packet(await solid('red'))
    const cancel = t.mock.fn()
    const { frames, fetch } = fixture(t, () => new Response(new ReadableStream({
        start(controller) {
            controller.enqueue(bytes.subarray(0, 7))
            controller.enqueue(bytes.subarray(7, 80))
            controller.enqueue(bytes.subarray(80))
        }, cancel,
    }), { headers: { 'content-type': multipart } }))
    let frame
    for await (const jpeg of frames()) {
        frame = jpeg
        break
    }
    assert.ok(Buffer.isBuffer(frame))
    assert.equal((await sharp(frame).metadata()).width, 64)
    assert.equal(fetch.mock.callCount(), 1)
    assert.ok(checkRequest(fetch.mock.calls[0], '/api/household_camera/' + id + '/live.mjpeg').aborted)
    assert.equal(cancel.mock.callCount(), 1)
})

test('an active MJPEG session drops intervening frames and never yields faster than once a second', async t => {
    let source
    const { frames, fetch } = fixture(t, () => new Response(new ReadableStream({
        start(controller) { source = controller },
    }), { headers: { 'content-type': multipart } }))
    const stream = frames({ state: 'streaming' })
    const red = packet(await solid('red'))
    const blue = packet(await solid('blue'))
    const first = stream.next()
    source.enqueue(Buffer.concat([red, red]))
    await first
    const then = performance.now()
    source.enqueue(red)
    await delay(1050)
    const second = stream.next()
    source.enqueue(blue)
    const jpeg = (await second).value
    assert.ok(performance.now() - then >= 1000)
    const { channels } = await sharp(jpeg).stats()
    assert.ok(channels[2].mean > 240 && channels[0].mean < 10)
    const pending = stream.next()
    source.enqueue(red)
    await delay(1050)
    source.enqueue(blue)
    assert.deepEqual((await pending).value, jpeg)
    await stream.return()
    assert.equal(fetch.mock.callCount(), 1)
})

test('without household_camera, refetch a bounded JPEG with HA credentials and strip EXIF in memory', async t => {
    const width = 1440
    const height = 1080
    const input = await sharp(randomBytes(width * height * 3), { raw: { width, height, channels: 3 } })
        .withMetadata().jpeg({ quality: 95 }).toBuffer()
    assert.ok(input.length > 190 * 1024 && (await sharp(input).metadata()).exif)
    const { frames, fetch } = fixture(t, () => new Response(input, {
        headers: { 'content-type': 'image/jpeg', 'content-length': String(input.length) },
    }))
    const stream = frames({ live: false, state: 'recording' })
    const { value } = await stream.next()
    assert.ok(Buffer.isBuffer(value) && value.length <= 190 * 1024)
    const meta = await sharp(value).metadata()
    assert.equal(meta.format, 'jpeg')
    assert.equal(meta.exif, undefined)
    assert.equal(meta.icc, undefined)
    assert.ok(meta.width <= 960 && meta.height <= 720)
    const next = stream.next()
    await setImmediate()
    assert.equal(fetch.mock.callCount(), 1)
    await next
    await stream.return()
    assert.equal(fetch.mock.callCount(), 2)
    for (const call of fetch.mock.calls) {
        assert.ok(checkRequest(call, '/api/camera_proxy/' + id).aborted)
    }
})

test('bad status, type, length, payload and transport failures are sanitized and never trigger a second source', async t => {
    const { frames, fetch } = fixture(t, () => {})
    const jpeg = await solid('blue')
    const invalid = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9])
    const cases = [
        [true, () => new Response('private', { status: 403 }), 403],
        [true, () => new Response('private', { headers: { 'content-type': multipart } })],
        [true, () => new Response(packet(invalid), { headers: { 'content-type': multipart } })],
        [false, () => new Response('private', { status: 401 }), 401],
        [false, () => new Response(jpeg, { headers: { 'content-type': 'image/png' } })],
        [false, () => new Response('private', { headers: { 'content-type': 'image/jpeg' } })],
        [false, () => new Response(jpeg, { headers: { 'content-type': 'image/jpeg', 'content-length': '4194305' } })],
        [false, () => new Response(Buffer.alloc(4194305), { headers: { 'content-type': 'image/jpeg' } })],
        [false, () => { throw new Error('private') }],
    ]
    for (const [live, reply, status = 502] of cases) {
        fetch.mock.mockImplementation(reply)
        await assert.rejects(frames({ live }).next(), error => {
            assert.equal(error.status, status)
            assert.doesNotMatch(error.message, /private|test-token|camera\.onvif_test|sharp/)
            return true
        })
    }
    assert.equal(fetch.mock.callCount(), cases.length)
})

for (const live of [true, false]) {
    for (const timeout of [true, false]) {
        test((live ? 'MJPEG' : 'snapshot') + (timeout ? ' timeout' : ' cancellation') + ' releases a stalled body', async t => {
            t.mock.timers.enable({ apis: ['setTimeout'] })
            const cancel = t.mock.fn()
            const { frames, fetch, abort } = fixture(t, () => new Response(new ReadableStream({ cancel }),
                { headers: { 'content-type': live ? multipart : 'image/jpeg' } }))
            const pending = frames({ live }).next()
            await setImmediate()
            if (timeout) t.mock.timers.tick(18_000)
            else abort.abort(new Error('private'))
            await assert.rejects(pending, timeout ? { status: 504 } : { name: 'AbortError' })
            assert.ok(fetch.mock.calls[0].arguments[1].signal.aborted)
            assert.equal(cancel.mock.callCount(), 1)
        })
    }
}
