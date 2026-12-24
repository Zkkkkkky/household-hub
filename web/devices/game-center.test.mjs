import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import { createGameCenter } from './game-center.mjs'
import { createLanStatus } from './lan-status.mjs'
import { createHouseholdTools } from '../agent.mjs'
import { createVoiceAgent } from '../voice-agent.mjs'

function setup(t, params = {}) {
    let time = Date.now()
    let binding = { revision: 'sample', id: 'fixture', remote: true, standby: true }
    const session = { site: { secure: true }, owner: 'local', sessionStamp: 'page', mustEndAt: time + 3600_000 }
    const standby = t.mock.fn(async () => ({ status: 'updated' }))
    const monitor = { snapshot: () => ({ history: [{ state: 'on', latencyMs: 3 }], uptimeMinutes: 5 }) }
    const find = async () => ({ id: 'fixture', code: '200', title: 'Test Title' })
    const gameCenter = createGameCenter({ monitor, find, now: () => time, ...params })
    const probe = async () => [
        { kind: 'ps5', index: 0, status: '已开机', reachable: true },
        { kind: 'uu', index: 0, status: '热点可见', signalPct: 52 },
        { kind: 'gateway', index: 0, status: '部分响应', latencyMs: 3 },
    ]
    const lan = createLanStatus({ config: { ps5: true, uuSsid: 'hidden', gateways: ['10.0.0.1'] },
        probe, member: s => s.owner, ps5: { current: () => binding, standby }, gameCenter,
        dispatchPower: async (_s, _id, options, run) => {
            assert.equal(options.action, 'standby')
            return run()
        } })
    const reader = (s = session) => lan.reader(s)
    return { session, reader, standby, change() { binding = { ...binding, standby: false } },
        expire() { time += 60_001 } }
}

test('scoped game data stays out of device snapshots and ordinary LAN tools, survives partial failures', async t => {
    const { reader, session, change } = setup(t, { psn: { revision: () => 'test', read: async () => { throw Error('secret') } } })
    const local = reader()
    const rows = await local()
    assert.equal(rows[0].lanStatus.canStandby, true)
    assert.doesNotMatch(JSON.stringify(rows), /Test Title|hidden|secret/)
    const result = await local.center()
    assert.equal(result.psn.source, 'console')
    assert.equal(result.psn.gameTitle, 'Test Title')
    assert.equal(result.psn.status, 'unavailable')
    assert.equal(result.network.uu.signalPct, 52)
    assert.equal(result.network.gateways[0].latencyMs, 3)
    const remote = reader({ ...session, site: { secure: true, remote: true }, isBound: () => true,
        idleUntil: Date.now() + 30_000 })
    assert.ok(remote.wake && !remote.center && !remote.standby && !remote.requestStandby)
    assert.equal((await remote())[0].lanStatus.gameCenter, undefined)
    const app = reader({ ...session, appSession: true, trusted: {}, isBound: () => true })
    assert.equal((await app.center()).monitor.uptimeMinutes, 5)
    change()
    await assert.rejects(local.center(), { status: 403 })
    assert.equal(reader().standby, undefined)
    assert.equal((await reader()())[0].lanStatus.standbyEnabled, false)
})

test('a standby tool can only request manual confirmation, scoped to a login and used once', async t => {
    const { session, reader, standby, expire } = setup(t)
    const runtime = { readLanStatus: reader(), recordTool() {}, currentMessage: () => '我玩完了，让主机休息吧', state: {} }
    const tools = createHouseholdTools(runtime)
    const call = async (name, args = {}) => JSON.parse((await tools.find(item => item.name === name).execute('t', args)).content[0].text)
    assert.equal((await call('request_ps5_standby', { host: 'x' })).status, 'invalid_params')
    const request = await call('request_ps5_standby')
    assert.equal(request.status, 'pending_confirmation')
    assert.equal(request.confirmationId, undefined)
    assert.equal((await call('request_ps5_standby')).status, 'already_requested')
    const summary = await call('read_ps5_center')
    assert.equal(summary.pendingStandby, true)
    assert.equal(summary.monitor.history, undefined)
    assert.equal(summary.monitor.latest.latencyMs, 3)
    await assert.rejects(reader().standby({}), { status: 409 })
    const old = await reader().prepareStandby('one')
    assert.equal((await reader().center()).pendingStandby, false)
    expire()
    await assert.rejects(reader().standby({ ...old, operationId: 'two' }), { status: 409 })
    const fresh = await reader().prepareStandby('three')
    const options = { confirmationId: fresh.confirmationId, operationId: 'four' }
    await assert.rejects(reader({ ...session }).standby(options), { status: 409 })
    await assert.rejects(reader().standby({ ...options, operationId: 'three' }), { status: 409 })
    assert.equal(standby.mock.callCount(), 0)
    assert.equal((await reader().standby(options)).status, 'updated')
    await assert.rejects(reader().standby(options), { status: 409 })
    assert.equal(standby.mock.callCount(), 1)
    const changed = await reader().prepareStandby('five')
    session.permissionVersion = 2
    await assert.rejects(reader().standby({ ...changed, operationId: 'six' }), { status: 409 })
})

test('only a verified, same-session cover is proxied with no token, metadata or arbitrary destinations', async t => {
    let revision = '1'
    const coverUrl = 'https://image.api.playstation.com/vulcan/a.png'
    const cloud = { status: 'ok', gameTitle: 'Online Title', coverUrl, trophies: { platinum: 0 }, accountId: 'secret' }
    const psn = { revision: () => revision, read: async () => cloud }
    const bytes = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#111' } })
        .withMetadata().png().toBuffer()
    const request = t.mock.fn(async (url, options) => {
        assert.equal(url, coverUrl)
        assert.equal(options.redirect, 'error')
        assert.equal(options.headers.Authorization, undefined)
        return new Response(bytes, { headers: { 'content-type': 'image/png' } })
    })
    const { reader, session } = setup(t, { psn, request, find: async () => ({ id: 'other', code: '200', title: 'secret' }) })
    await assert.rejects(reader().cover(), { status: 403 })
    const result = await reader().center()
    const guard = reader().gameGuard()
    guard()
    assert.equal(result.psn.source, 'psn')
    assert.equal(result.psn.hasCover, true)
    assert.doesNotMatch(JSON.stringify(result), /https|secret|accountId/)
    await assert.rejects(reader({ ...session }).cover(), { status: 403 })
    const image = await sharp(await reader().cover()).metadata()
    assert.equal(image.format, 'jpeg')
    assert.equal(image.width, 512)
    assert.equal(image.exif, undefined)
    revision = '2'
    assert.throws(guard, { status: 403 })
    await assert.rejects(reader().cover(), { status: 403 })
    cloud.coverUrl = 'http://127.0.0.1:8123/api/'
    assert.equal((await reader().center()).psn.hasCover, false)
    assert.equal(request.mock.callCount(), 1)
})

test('member or PSN changes while awaiting a cloud response revoke access before delivery', async t => {
    for (const changeLogin of [true, false]) {
        const gate = Promise.withResolvers()
        let revision = '1'
        const { reader, session } = setup(t, { psn: { revision: () => revision, read: () => gate.promise } })
        const result = reader().center()
        if (changeLogin) session.sessionStamp = 'new'
        else revision = '2'
        gate.resolve({ status: 'ok', gameTitle: 'not shown' })
        await assert.rejects(result, { status: 403 })
    }
})

test('voice uses the center as a private read and cannot remember the response', async t => {
    const { reader } = setup(t)
    const onPrivateLookup = t.mock.fn()
    const agent = createVoiceAgent({
        env: { HOUSEHOLD_AGENT_API_KEY: 'fixture' },
        async *stream(model, { messages }) {
            const last = messages.at(-1)
            const needsTool = last.role === 'user'
            const content = needsTool ? [{ type: 'toolCall', id: 'game', name: 'read_ps5_center', arguments: {} }] :
                [{ type: 'text', text: JSON.parse(last.content[0].text).psn.gameTitle }]
            yield { type: 'done', message: { role: 'assistant', stopReason: needsTool ? 'toolUse' : 'stop', content } }
        },
    })
    assert.equal(await agent.answer({ text: '主机正玩什么呢？', history: [], readLanStatus: reader(),
        check() {}, send() {}, onPrivateLookup }), 'Test Title')
    assert.equal(onPrivateLookup.mock.callCount(), 1)
})
