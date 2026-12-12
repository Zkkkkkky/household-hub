import assert from 'node:assert/strict'
import { Writable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { haOrigin, normalizeDevices } from './home-assistant.mjs'
import { streamCompatibleCamera } from './camera-playback.mjs'

const id = 'camera.onvif_test'
const type = 'multipart/x-mixed-replace; boundary=frame'
function snapshot(platform = 'onvif', state = 'idle', loaded = true) {
    return normalizeDevices([
        [{ entity_id: id, state, attributes: {} }],
        [{ id: 'camera-device', name: 'Test' }],
        [{ device_id: 'camera-device', entity_id: id, platform }],
        [],
        { components: loaded ? ['household_camera'] : [], private: 'hidden' },
    ])
}

function client(t, reply) {
    const chunks = []
    const response = new Writable({ write(chunk, encoding, next) { chunks.push(chunk); next() } })
    response.writeHead = t.mock.fn()
    const fetch = t.mock.method(globalThis, 'fetch', reply)
    const abort = new AbortController()
    const play = (state = snapshot(), entity = id) =>
        streamCompatibleCamera('test-token', state, entity, response, abort.signal)
    return { chunks, response, fetch, abort, play }
}

test('only enabled ONVIF cameras on an HA instance with the component loaded can use this route', async t => {
    const { play, fetch } = client(t, () => assert.fail('Should not fetch media'))
    for (const state of [snapshot('other'), snapshot('ecovacs_live'), snapshot('onvif', 'idle', false),
        snapshot('onvif', 'unavailable'), snapshot('onvif', 'off')]) {
        await assert.rejects(play(state), { status: 404 })
    }
    await assert.rejects(play(snapshot(), 'camera.unrelated'), { status: 404 })
    assert.equal(fetch.mock.callCount(), 0)
    assert.doesNotMatch(JSON.stringify(snapshot()), /hidden/)
})

test('the proxy delivers only MJPEG over a same-origin authenticated session and cancels on disconnect', async t => {
    const chunk = Buffer.from('synthetic test payload')
    const { play, chunks, response, abort } = client(t, (url, options) => {
        assert.equal(url, haOrigin + '/api/household_camera/' + id + '/live.mjpeg')
        assert.equal(options.headers.Authorization, 'Bearer test-token')
        assert.equal(options.redirect, 'error')
        return new Response(new ReadableStream({
            start(controller) {
                controller.enqueue(chunk)
                options.signal.addEventListener('abort', () => controller.error(options.signal.reason))
            },
        }), { headers: { 'Content-Type': type } })
    })
    const playing = play()
    await setImmediate()
    const [status, headers] = response.writeHead.mock.calls[0].arguments
    assert.equal(status, 200)
    assert.equal(headers['Content-Type'], type)
    assert.equal(headers['Cache-Control'], 'no-store')
    assert.equal(headers['Cross-Origin-Resource-Policy'], 'same-origin')
    assert.deepEqual(Buffer.concat(chunks), chunk)
    abort.abort()
    await assert.rejects(playing, { name: 'AbortError' })
})

test('invalid payloads and upstream errors never leak to the client', async t => {
    for (const status of [200, 403, 502]) {
        const { play, response, chunks } = client(t, () => new Response('private', { status }))
        await assert.rejects(play(), error => {
            assert.equal(error.status, status === 403 ? 403 : 502)
            assert.doesNotMatch(error.message, /private/)
            return true
        })
        assert.equal(response.writeHead.mock.callCount(), 0)
        assert.equal(chunks.length, 0)
    }
})
