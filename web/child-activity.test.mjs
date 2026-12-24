import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { Readable } from 'node:stream'
import { createChildActivity } from './child-activity.mjs'
import { parseObservation } from './child-observation.mjs'
import { activitySettings } from './activity-settings.mjs'

test('observations are bounded, specific to availability and do not treat malformed text as absence', () => {
    const text = '{"activity":"搭积木","text":"小朋友坐在地上搭积木。"}'
    assert.deepEqual(parseObservation(text, [1, 2]), { key: '12/搭积木', text: '小朋友坐在地上搭积木。' })
    assert.match(parseObservation('```json\n' + text + '\n```', [2]).text, /仅收到通道 2/)
    assert.equal(parseObservation('{"activity":"未见","text":"已经离家"}', [1, 2]).text, '这次画面里没有看到小朋友。')
    assert.match(parseObservation('{"activity":"不清楚","text":"断言"}', [1]).text, /看不清/)
    for (const raw of ['', 'not json', 'null', '{"activity":"未知","text":"说话"}', '{"activity":"互动","text":"<script>"}',
        '{"activity":"坐着","text":""}', '{"activity":"站立","text":"https://example.com"}']) {
        assert.throws(() => parseObservation(raw, [1]))
    }
})

function fixture(t, mode = 'ask-auto', accessFor) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1_700_000_000_000 })
    const session = { site: { setup: true }, sessionStamp: 'actor', mustEndAt: Date.now() + 3_600_000 }
    const camera = {
        version: 'a',
        authorization() { return this.version },
        capture: t.mock.fn(async () => ({ jpeg: Buffer.from('fake'), channels: [1, 2] })),
    }
    const vision = {
        configured: true,
        observe: t.mock.fn(async (message, frame, signal, check) => {
            check()
            assert.equal(frame.jpeg.toString(), 'fake')
            return { key: '12/阅读', text: '小朋友在翻书。' }
        }),
    }
    const emit = t.mock.fn()
    const service = createChildActivity({ camera, vision, emit, accessFor, settings: { mode, minutes: 1 } })
    t.after(() => service.close())
    const on = { enabled: true, confirmed: true, sessionStamp: session.sessionStamp }
    const off = { enabled: false, sessionStamp: session.sessionStamp }
    async function request(input, actor = session, headers = {}) {
        const req = Object.assign(Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []),
            { method: input ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...headers } })
        const res = { writeHead(status) { this.status = status }, end(data) { this.json = JSON.parse(data) } }
        await service.route(req, res, actor, new URL('http://localhost/api/direct/tplink/activity'))
        return res
    }
    async function tick(ms = 60_000) {
        t.mock.timers.tick(ms)
        await setImmediate()
    }
    return { camera, vision, session, service, request, on, off, emit, tick }
}

test('manual-only mode rejects automatic reminders and never captures a frame', async t => {
    const { session, service, camera, vision, tick, emit, request, on } = fixture(t, 'manual')
    assert.equal((await request()).json.mode, 'manual')
    assert.equal((await request(on)).status, 403)
    await tick()
    assert.equal(camera.capture.mock.callCount(), 0)
    assert.equal(vision.observe.mock.callCount(), 0)
    assert.equal(service.describe(session).last, null)
    assert.equal(emit.mock.callCount(), 0)
})

test('settings default to available but never activated, support manual only, and reject illegal switches', async t => {
    assert.deepEqual(activitySettings({}), { mode: 'ask-auto', minutes: 5 })
    assert.deepEqual(activitySettings({ HOUSEHOLD_CHILD_ACTIVITY_MODE: 'invalid', HOUSEHOLD_CHILD_ACTIVITY_MINUTES: '99' }),
        { mode: 'off', minutes: 5 })
    const { session, service, request, on, camera } = fixture(t, 'off')
    assert.equal(service.describe(session), undefined)
    assert.equal((await request(on)).status, 403)
    assert.equal(camera.capture.mock.callCount(), 0)
})

test('automatic checks still require a same-site login, confirmation, valid camera configuration and stamp', async t => {
    const { camera, session, service, request, on, tick, vision } = fixture(t)
    assert.equal((await request({ ...on, confirmed: false })).status, 403)
    assert.equal((await request({ ...on, sessionStamp: 'another' })).status, 400)
    assert.equal((await request({ ...on, message: 'arbitrary' })).status, 400)
    assert.equal((await request(on, session, { 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await request(on, { ...session, site: { secure: false } })).status, 403)
    const remote = { ...session, site: { remote: true, secure: true }, isBound: () => true, idleUntil: session.mustEndAt }
    assert.equal(service.describe(remote), undefined)
    assert.equal((await request(on, remote)).status, 403)
    camera.version = null
    assert.equal((await request(on)).status, 403)
    assert.equal((await request()).status, 403)
    camera.version = 'next'
    vision.configured = false
    assert.equal((await request(on)).status, 503)
    await tick()
    assert.equal(camera.capture.mock.callCount(), 0)
})

test('immediate and periodic results are private and deduplicated, visibility changes and recovery notify again', async t => {
    const { camera, session, service, request, on, off, emit, tick, vision } = fixture(t)
    await tick()
    assert.equal(camera.capture.mock.callCount(), 0)
    assert.equal((await request(on)).json.enabled, true)
    await tick(0)
    assert.equal(vision.observe.mock.calls[0].arguments[0], '小朋友现在在做什么？')
    assert.equal(service.describe(session).last.text, '小朋友在翻书。')
    await request(on)
    await tick(0)
    assert.equal(camera.capture.mock.callCount(), 1)
    await tick()
    assert.equal(camera.capture.mock.callCount(), 2)
    assert.equal(emit.mock.calls.filter(c => c.arguments[1].last).length, 1)
    vision.observe.mock.mockImplementationOnce(async () => ({ key: '12/未见', text: '没有看到小朋友。' }))
    await tick()
    assert.equal((await request()).json.last.text, '没有看到小朋友。')
    await tick()
    assert.equal(service.describe(session).last.text, '小朋友在翻书。')
    assert.equal(service.describe({ ...session, sessionStamp: 'different' }).last, null)
    for (const { arguments: [name, status, recipient] } of emit.mock.calls) {
        assert.equal(name, 'child_activity')
        assert.equal(recipient, session)
        assert.equal(status.sessionStamp, 'actor')
        assert.doesNotMatch(JSON.stringify(status), /fake|jpeg|base64/)
    }
    assert.equal((await request(off)).json.enabled, false)
    assert.equal(service.describe(session).last, null)
    await tick()
    assert.equal(camera.capture.mock.callCount(), 4)
})

test('disable interrupts the request and discards even a late reply', async t => {
    const { service, session, request, on, off, vision, emit, tick } = fixture(t)
    const pending = Promise.withResolvers()
    vision.observe.mock.mockImplementation(async () => pending.promise)
    await request(on)
    await tick(0)
    const signal = vision.observe.mock.calls[0].arguments[2]
    await request(off)
    assert.equal(signal.aborted, true)
    pending.resolve({ key: 'late', text: 'old private answer' })
    await tick()
    assert.equal(service.describe(session).last, null)
    assert.equal(emit.mock.calls.some(c => c.arguments[1].last), false)
    assert.equal(vision.observe.mock.callCount(), 1)
})

test('three consecutive failures stop paid checks and cannot leak backend errors', async t => {
    const { service, session, request, on, vision, tick } = fixture(t)
    vision.observe.mock.mockImplementation(async () => { throw new Error('upstream private') })
    await request(on)
    await tick(0)
    assert.equal(service.describe(session).last.error, true)
    await tick()
    await tick()
    const status = service.describe(session)
    assert.equal(status.enabled, false)
    assert.match(status.last.text, /停止/)
    assert.doesNotMatch(status.last.text, /private/)
    await tick()
    assert.equal(vision.observe.mock.callCount(), 3)
})

test('changing cameras stops the previous watch until the user confirms again', async t => {
    const { camera, service, session, request, on, vision, tick, emit } = fixture(t)
    const pending = Promise.withResolvers()
    camera.capture.mock.mockImplementationOnce(() => pending.promise)
    await request(on)
    await tick(0)
    camera.version = 'different'
    pending.resolve({ jpeg: Buffer.from('old'), channels: [1] })
    await tick(3000)
    assert.equal(vision.observe.mock.callCount(), 0)
    assert.equal(service.describe(session).enabled, false)
    assert.deepEqual(emit.mock.calls.at(-1).arguments[1], service.describe(session))
    await tick()
    assert.equal(camera.capture.mock.callCount(), 1)
    assert.equal((await request(on)).json.enabled, true)
    await tick(0)
    assert.equal(service.describe(session).last.text, '小朋友在翻书。')
})

test('revoking only vision clears a watch and discards pending observations while preserving preview', async t => {
    const modules = new Set(['visible', 'preview', 'vision'])
    const { service, session, request, on, camera, vision, tick, emit } = fixture(t, 'ask-auto', () => ({
        allows: (source, version, name) => source === 'tplink' && version === 'a' && modules.has(name),
    }))
    assert.equal((await request(on)).status, 200)
    await tick(0)
    assert.ok(service.describe(session).last)
    const pending = Promise.withResolvers()
    camera.capture.mock.mockImplementationOnce(() => pending.promise)
    await tick()
    modules.delete('vision')
    pending.resolve({ jpeg: Buffer.from('late'), channels: [1, 2] })
    await tick(3000)
    assert.equal(vision.observe.mock.callCount(), 1)
    assert.equal(service.describe(session), undefined)
    assert.deepEqual(emit.mock.calls.at(-1).arguments[1], {
        sessionStamp: session.sessionStamp, enabled: false, last: null, tplinkVision: false,
    })
    assert.equal((await request()).status, 403)
    assert.equal((await request(on)).status, 403)
    modules.add('vision')
    assert.equal(service.describe(session).enabled, false)
    assert.equal(service.describe(session).last, null)
})

test('removing a camera clears the last observation for that login', async t => {
    const { camera, service, session, request, on, tick, emit } = fixture(t)
    await request(on)
    await tick(0)
    assert.ok(service.describe(session).last)
    camera.version = null
    await tick(3000)
    assert.equal(service.describe(session), undefined)
    assert.deepEqual(emit.mock.calls.at(-1).arguments[1], {
        sessionStamp: session.sessionStamp, enabled: false, last: null, tplinkCamera: false,
    })
})

test('login expiry, logout, and service stop do not resume an automatic watch', async t => {
    const { service, session, request, on, camera, tick } = fixture(t)
    await request(on)
    await tick(0)
    service.cancel(session)
    await tick()
    assert.equal(service.describe(session).enabled, false)
    session.mustEndAt = Date.now() + 1000
    await request(on)
    await tick(0)
    await tick(60_000)
    assert.equal(service.describe(session), undefined)
    assert.equal(camera.capture.mock.callCount(), 2)
    service.close()
})
