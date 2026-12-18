import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { handleCameraSettings } from './camera-settings.mjs'

const site = { origin: 'https://dashboard.test', secure: true }
const session = { site, sessionStamp: 'synthetic', mustEndAt: Date.now() + 60_000, accessToken: 'fake', accessExpiresAt: Date.now() + 100_000 }
const entityId = 'camera.test'
const input = { sessionStamp: session.sessionStamp, entityId, mode: 'resident' }

function fixture(t) {
    let registryReads = 0
    const data = {
        get_states: [{ entity_id: entityId, state: 'idle' }],
        'config/device_registry/list': [{ id: 'camera-device', name: 'Demo' }],
        'config/entity_registry/list': [{ device_id: 'camera-device', entity_id: entityId, platform: 'onvif' }],
        'config/area_registry/list': [],
        get_config: { components: ['household_camera'] },
    }
    class Registry extends EventTarget {
        constructor() {
            super()
            registryReads++
            this.receive({ type: 'auth_required' })
        }
        receive(value) {
            queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })))
        }
        send(message) {
            const { type, id } = JSON.parse(message)
            this.receive(type === 'auth' ? { type: 'auth_ok' } : { type: 'result', id, result: data[type], success: true })
        }
        close() {}
    }
    t.mock.property(globalThis, 'WebSocket', Registry)
    t.mock.property(process, 'env', { HOUSEHOLD_CAMERA_IDLE_SECONDS: '60' })
    const request = t.mock.method(globalThis, 'fetch', async () => Response.json({
        cameras: [
            { entityId, mode: 'resident', effective: 'eco', decoding: false, viewers: 0, admin: 'private' },
            { entityId: 'camera.private', mode: 'resident' },
        ],
        limit: 2,
    }))
    async function run(value, { origin = site.origin, admin = true, entry = site } = {}) {
        const req = Readable.from(value ? [Buffer.from(JSON.stringify(value))] : [])
        req.method = value ? 'POST' : 'GET'
        req.headers = { origin, 'content-type': 'application/json' }
        let result
        const response = { writeHead(status) { assert.equal(status, 200) }, end(text) { result = JSON.parse(text) } }
        await handleCameraSettings(req, response, { ...session, site: entry, idleUntil: session.mustEndAt, isBound: () => true }, {
            site: entry, origin: 'http://127.0.0.1:8765', memberContext: async () => ({ isAdmin: admin }),
        })
        return result
    }
    return { request, run, reads: () => registryReads }
}

test('camera settings use fresh HA visibility, check membership and never reveal inaccessible profiles or HA fields', async t => {
    const { run, request, reads } = fixture(t)
    for (const opts of [{ admin: false }, { origin: 'https://other.test' }, { entry: { ...site, secure: false } },
        { entry: { ...site, remote: true } }]) {
        await assert.rejects(run(input, opts), { status: 403 })
    }
    await assert.rejects(run({ ...input, sessionStamp: 'changed' }), { status: 400 })
    await assert.rejects(run({ ...input, mode: 'all' }), { status: 400 })
    assert.equal(reads(), 0)
    await assert.rejects(run({ ...input, entityId: 'camera.private' }), { status: 403 })
    assert.equal(request.mock.callCount(), 0)
    const data = await run()
    assert.equal(data.limit, 2)
    assert.equal(data.idleSeconds, 60)
    assert.equal(data.cameras.length, 1)
    assert.equal(data.cameras[0].degraded, true)
    assert.doesNotMatch(JSON.stringify(data), /private|fake|admin/)
    await run(input)
    assert.equal(reads(), 3)
    const [url, opts] = request.mock.calls[1].arguments
    assert.equal(url, 'http://127.0.0.1:8123/api/household_camera/policies')
    assert.equal(opts.redirect, 'error')
    assert.deepEqual(JSON.parse(opts.body), { entityId, mode: 'resident' })
})

test('smart retention requires opt-in and server-side resource failures do not leak raw response bodies', async t => {
    const { run, request } = fixture(t)
    process.env.HOUSEHOLD_CAMERA_IDLE_SECONDS = '0'
    await assert.rejects(run({ ...input, mode: 'smart' }), { status: 400 })
    request.mock.mockImplementation(async () => new Response('private', { status: 409 }))
    await assert.rejects(run(input), e => e.status === 409 && !e.message.includes('private'))
    request.mock.mockImplementation(async () => new Response('private', { status: 404 }))
    await assert.rejects(run(input), e => e.status === 503 && !e.message.includes('private'))
})
