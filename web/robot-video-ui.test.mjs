import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { createRobotVideo } from './public/robot-video.js'

const ready = { vacuumId: 'vacuum.robot', status: 'ready' }
const header = (length) => Buffer.from('--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ' + length + '\r\n\r\n')
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
const packet = Buffer.concat([header(jpeg.length), jpeg, Buffer.from('\r\n')])

function fixture(t, reply) {
    const page = new EventTarget()
    page.defaultView = new EventTarget()
    const nodes = new Map()
    function node(id) {
        if (!nodes.has(id)) nodes.set(id, new EventTarget())
        return nodes.get(id)
    }
    const dialog = Object.assign(node('device-dialog'), { open: true, ownerDocument: page })
    dialog.close = () => {
        dialog.open = false
        dialog.dispatchEvent(new Event('close'))
    }
    const toggle = node('robot-video-toggle')
    const canvas = node('robot-video-frame')
    const drawImage = t.mock.fn()
    canvas.getContext = () => ({ drawImage })
    const close = t.mock.fn()
    const bitmap = { width: 640, height: 480, close }
    const decode = t.mock.fn(async () => bitmap)
    const previous = globalThis.createImageBitmap
    globalThis.createImageBitmap = decode
    t.after(() => {
        if (previous === undefined) delete globalThis.createImageBitmap
        else globalThis.createImageBitmap = previous
    })
    let source
    const request = t.mock.method(globalThis, 'fetch', reply ?? ((url, options) => {
        const body = new ReadableStream({ start(controller) {
            source = controller
            options.signal.addEventListener('abort', () => controller.error(options.signal.reason))
        } })
        return new Response(body, { headers: { 'content-type': 'application/octet-stream' } })
    }))
    const beforePlay = t.mock.fn()
    const refresh = t.mock.fn()
    const player = createRobotVideo(node, beforePlay, refresh)
    t.after(() => player.stop())
    return {
        player, page, dialog, toggle, canvas, drawImage, decode, bitmap, close, request, beforePlay, refresh,
        live: node('robot-video-live'), section: node('robot-video'), status: node('robot-video-status'),
        setup: node('robot-video-setup'),
        click: () => toggle.dispatchEvent(new Event('click')),
        send: (chunk) => source.enqueue(chunk),
        signal: () => request.mock.calls[0].arguments[1].signal,
    }
}

test('only the robot detail view offers manual playback, with no request during setup or refresh', (t) => {
    const ui = fixture(t)
    ui.page.location = { hostname: 'home.example.ts.net' }
    ui.player.render({ ...ready, status: 'setup' })
    assert.equal(ui.setup.hidden, true)
    ui.page.location.hostname = '127.0.0.1'
    ui.player.render()
    assert.ok(ui.section.hidden)
    ui.player.render({ ...ready, vacuumId: 'camera.other' })
    assert.ok(ui.section.hidden)
    for (const status of ['setup', 'busy', 'unmatched', 'unavailable', 'ready']) {
        ui.player.render({ ...ready, status })
        assert.equal(ui.section.hidden, false)
        assert.equal(ui.toggle.hidden, status !== 'ready')
        assert.equal(ui.setup.hidden, status !== 'setup')
        assert.ok(ui.live.hidden)
        if (status === 'setup') assert.match(ui.status.textContent, /Home Assistant.*ECOVACS Live View.*PIN/)
        if (ui.toggle.hidden) ui.click()
    }
    assert.equal(ui.request.mock.callCount(), 0)
    assert.equal(ui.beforePlay.mock.callCount(), 0)
})

test('a single POST handles split and combined MJPEG frames, including busy refreshes and stopping', async (t) => {
    const ui = fixture(t)
    ui.player.render(ready)
    ui.click()
    const [url, options] = ui.request.mock.calls[0].arguments
    assert.equal(url, '/api/robot-video/vacuum.robot')
    assert.equal(options.method, 'POST')
    assert.equal(options.credentials, 'same-origin')
    assert.equal(options.redirect, 'error')
    assert.equal(options.body, undefined)
    assert.equal(ui.beforePlay.mock.callCount(), 1)
    for (const byte of packet.subarray(0, -1)) ui.send(Uint8Array.of(byte))
    await setImmediate()
    assert.ok(ui.live.hidden)
    ui.send(Buffer.concat([packet.subarray(-1), packet, packet]))
    await setImmediate()
    assert.equal(ui.drawImage.mock.callCount(), 3)
    assert.equal(ui.close.mock.callCount(), 3)
    assert.deepEqual(Buffer.from(await ui.decode.mock.calls[0].arguments[0].arrayBuffer()), jpeg)
    assert.equal(ui.live.hidden, false)
    assert.equal(ui.canvas.width, 640)
    ui.player.render({ ...ready, status: 'busy' })
    assert.ok(ui.player.active)
    ui.click()
    assert.ok(ui.signal().aborted)
    assert.ok(ui.canvas.hidden && ui.live.hidden)
    assert.equal(ui.canvas.width, 0)
    assert.equal(ui.request.mock.callCount(), 1)
})

test('reopening a stale busy detail rechecks the device list and never restarts the camera', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const ui = fixture(t)
    const busy = { ...ready, status: 'busy' }
    ui.player.render(ready)
    ui.click()
    ui.player.render(busy)
    ui.dialog.close()
    assert.ok(ui.signal().aborted)
    ui.player.render(busy)
    ui.dialog.open = true
    t.mock.timers.tick(0)
    assert.equal(ui.refresh.mock.callCount(), 1)
    assert.ok(ui.toggle.hidden)
    ui.player.render(busy)
    t.mock.timers.tick(1000)
    assert.equal(ui.refresh.mock.callCount(), 2)
    ui.player.render(ready)
    t.mock.timers.tick(30_000)
    assert.equal(ui.refresh.mock.callCount(), 2)
    assert.ok(!ui.toggle.hidden && !ui.player.active)
    assert.equal(ui.request.mock.callCount(), 1)
    ui.click()
    assert.equal(ui.request.mock.callCount(), 2)
})

test('busy refresh is bounded, cancelled on exit and limited to the previously viewed robot', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const ui = fixture(t)
    const busy = { ...ready, status: 'busy' }
    ui.player.render(busy)
    t.mock.timers.tick(30_000)
    ui.player.render(ready)
    ui.click()
    ui.click()
    ui.player.render(busy)
    ui.dialog.close()
    t.mock.timers.tick(30_000)
    ui.dialog.open = true
    ui.player.render({ ...busy, vacuumId: 'vacuum.other' })
    t.mock.timers.tick(30_000)
    assert.equal(ui.refresh.mock.callCount(), 0)
    for (let i = 0; i < 8; i++) {
        ui.player.render(busy)
        t.mock.timers.tick(5000)
    }
    assert.equal(ui.refresh.mock.callCount(), 4)
    assert.ok(ui.toggle.hidden)
    assert.equal(ui.request.mock.callCount(), 1)
})

test('switching to the agent ends robot playback and closes only robot details', (t) => {
    const ui = fixture(t)
    ui.page.location = { hash: '#agent' }
    ui.page.defaultView.dispatchEvent(new Event('hashchange'))
    assert.ok(ui.dialog.open)
    ui.player.render(ready)
    ui.click()
    ui.page.location.hash = '#devices'
    ui.page.defaultView.dispatchEvent(new Event('hashchange'))
    assert.ok(ui.player.active)
    ui.page.location.hash = '#agent'
    ui.page.defaultView.dispatchEvent(new Event('hashchange'))
    assert.ok(ui.signal().aborted)
    assert.ok(!ui.dialog.open && !ui.player.active && ui.section.hidden)
    assert.equal(ui.request.mock.callCount(), 1)
})

test('cancel, close, hidden tab, page exit, and device change discard even a late decoded frame', async (t) => {
    for (const stop of [
        (ui) => ui.click(),
        (ui) => ui.dialog.dispatchEvent(new Event('close')),
        (ui) => { ui.page.hidden = true; ui.page.dispatchEvent(new Event('visibilitychange')) },
        (ui) => ui.page.defaultView.dispatchEvent(new Event('pagehide')),
        (ui) => ui.player.render({ ...ready, vacuumId: 'vacuum.other' }),
        (ui) => ui.player.render(null),
    ]) {
        const ui = fixture(t)
        const pending = Promise.withResolvers()
        ui.decode.mock.mockImplementation(() => pending.promise)
        ui.player.render(ready)
        ui.click()
        ui.send(packet)
        await setImmediate()
        assert.equal(ui.decode.mock.callCount(), 1)
        stop(ui)
        pending.resolve(ui.bitmap)
        await setImmediate()
        assert.ok(ui.signal().aborted)
        assert.equal(ui.drawImage.mock.callCount(), 0)
        assert.equal(ui.close.mock.callCount(), 1)
        assert.equal(ui.request.mock.callCount(), 1)
    }
})

test('invalid or oversized packets are rejected before decoding', async (t) => {
    for (const chunk of [header(4194305), Buffer.alloc(257), Buffer.concat([header(1), Buffer.from('abc')])]) {
        const ui = fixture(t)
        ui.player.render(ready)
        ui.click()
        ui.send(chunk)
        await setImmediate()
        assert.ok(ui.signal().aborted)
        assert.equal(ui.decode.mock.callCount(), 0)
        assert.ok(ui.live.hidden)
    }
})

test('a failed start shows the server message and never retries automatically', async (t) => {
    const ui = fixture(t, async () => Response.json({ error: '摄像头正忙' }, { status: 409 }))
    ui.player.render(ready)
    ui.click()
    await setImmediate()
    assert.equal(ui.status.textContent, '摄像头正忙')
    assert.ok(ui.live.hidden && !ui.player.active)
    assert.equal(ui.request.mock.callCount(), 1)
})

test('timeouts abort the POST during connection, stalled playback and after five minutes', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const ui = fixture(t)
    ui.player.render(ready)
    ui.click()
    t.mock.timers.tick(90_000)
    assert.ok(ui.signal().aborted)
    ui.click()
    ui.send(packet)
    await setImmediate()
    t.mock.timers.tick(20_000)
    assert.ok(ui.request.mock.calls[1].arguments[1].signal.aborted)
    ui.click()
    for (let i = 0; i < 30; i++) {
        ui.send(packet)
        await setImmediate()
        assert.ok(ui.player.active)
        t.mock.timers.tick(10_000)
    }
    assert.ok(ui.request.mock.calls[2].arguments[1].signal.aborted)
    assert.ok(ui.live.hidden && ui.canvas.hidden)
})
