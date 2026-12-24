import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as turn } from 'node:timers/promises'
import { scopeDevices } from './device-scope.mjs'
import { createDeviceState } from './state.mjs'
import { mergeHomeEvent } from './state-channel.mjs'
import { createEventStreams } from '../network/streams.mjs'
import { createRemotePolicy } from '../remote-policy.mjs'
import { memberKey } from '../habit-events.mjs'

function session(user = 'one', remote = false) {
  return {
    site: { remote }, owner: memberKey(user), accessToken: user,
    sessionStamp: user, mustEndAt: Date.now() + 600_000,
    idleUntil: Date.now() + 600_000, isBound: () => true,
    accessExpiresAt: Date.now() + 300_000,
  }
}

function state(id, value, us = '000001') {
  return { entity_id: id, state: value, attributes: {}, last_updated: '2026-01-01T00:00:00.' + us + 'Z' }
}

function inventory(user = 'one') {
  const states = [
    state('light.test', 'off'), state('sensor.number', '1'),
    state('camera.secret', 'idle'), state('scene.home', 'scening'),
  ]
  const registry = [...states, state('sensor.no_access', 'private')]
  return {
    'auth/current_user': { id: user, is_active: true },
    'get_config': {},
    'get_states': states,
    'config/device_registry/list': registry.map(e => ({ name: e.entity_id, id: e.entity_id, area_id: 'room' })),
    'config/entity_registry/list': registry.map(e => ({ entity_id: e.entity_id, device_id: e.entity_id })),
    'config/area_registry/list': [{ area_id: 'room', name: '房间' }],
  }
}

function event(next, id = next?.entity_id) {
  return { event_type: 'state_changed', time_fired: '2026-01-01T00:00:01Z', data: { entity_id: id, new_state: next } }
}

function mockHome(t, config = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() })
  const sockets = [], frames = []
  const fake = {
    data: inventory(), sockets, frames,
    async tick(ms) { t.mock.timers.tick(ms); await turn() },
    diff() { return frames.filter(f => f.name === 'devices_changed').map(f => f.payload) },
  }
  class Socket extends EventTarget {
    sent = []
    constructor() {
      super()
      sockets.push(this)
      this.emit({ type: 'auth_required' })
    }
    emit(message) {
      const data = JSON.stringify(message)
      queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', { data })))
    }
    notify(event) { this.emit({ type: 'event', event }) }
    send(value) {
      const cmd = JSON.parse(value)
      this.sent.push(cmd)
      const { type, id } = cmd
      if (type === 'auth') return this.emit({ type: 'auth_ok' })
      if (type === 'ping') return this.emit({ type: 'pong', id })
      if (type === 'subscribe_events') {
        if (fake.hold && cmd.event_type === 'state_changed') return
        return this.emit({ type: 'result', id, success: !fake.reject, result: null })
      }
      if (!fake.stall) this.emit({ type: 'result', id, success: true, result: fake.data[type] })
    }
    close() {
      this.closed = true
      this.dispatchEvent(new Event('close'))
    }
  }
  t.mock.method(globalThis, 'WebSocket', function () { return new Socket() })
  fake.service = createDeviceState({
    mode: 'events', restrict: createRemotePolicy({}).restrict,
    emit: (name, payload, recipient) => frames.push({ name, payload, recipient }), ...config,
  })
  t.after(() => fake.service.close())
  return fake
}

test('poll coalesces concurrent readers only within one login, caller cancellation never closes another reader', async t => {
  const home = mockHome(t, { mode: 'poll' })
  const alice = session()
  home.service.watch(alice, new EventEmitter())
  const bob = session('two')
  const ac = new AbortController()
  const first = home.service.read(alice, { signal: ac.signal })
  const second = home.service.read(alice)
  ac.abort()
  await assert.rejects(first, { status: 408 })
  const snapshot = await second
  assert.equal(snapshot.sourceStatus, 'poll')
  assert.equal(home.sockets.length, 1)
  assert.ok(home.sockets[0].closed)
  assert.equal(home.service.status().coalesced, 1)
  assert.doesNotMatch(JSON.stringify(snapshot), /sensor.no_access/)
  await home.tick(500)
  const cached = await home.service.read(alice)
  assert.equal(cached.syncedAt, snapshot.syncedAt)
  assert.equal(home.sockets.length, 1)
  await home.tick(501)
  const next = await home.service.read(alice)
  assert.equal(next.revision, snapshot.revision)
  assert.equal(home.sockets.length, 2)
  assert.equal(home.frames.length, 0)
  await assert.rejects(home.service.read(bob), { status: 403 })
  assert.equal(home.service.status().fullReads, 3)
  assert.equal(home.service.status().pollReads, 3)
  assert.doesNotMatch(JSON.stringify(home.service.status()), /light|sensor\.|member:|one|two/)
})

test('poll burst reuse is bypassed by manual refresh and by a command', async t => {
  const home = mockHome(t, { mode: 'poll' })
  const user = session()
  await home.service.read(user)
  await home.service.read(user, { force: true })
  home.service.invalidate(user)
  await home.service.read(user)
  assert.equal(home.service.status().fullReads, 3)
  assert.equal(home.service.status().cacheHits, 0)
})

test('all subscription acks precede snapshot, events during bootstrap replay, stale and duplicate events are ignored', async t => {
  const home = mockHome(t)
  const user = session()
  home.service.watch(user, new EventEmitter())
  home.hold = true
  const request = home.service.read(user)
  await turn()
  const channel = home.sockets[0]
  assert.ok(!channel.sent.some(cmd => cmd.type === 'get_states'))
  const on = event(state('light.test', 'on', '000002'))
  channel.notify(on)
  channel.emit({ type: 'result', id: 1, success: true })
  const first = await request
  assert.equal(first.sourceStatus, 'live')
  assert.equal(first.devices.find(d => d.id === 'light.test').entities[0].state, 'on')
  assert.equal(home.sockets.length, 1)
  assert.equal((await home.service.read(user)).syncedAt, first.syncedAt)
  channel.notify(on)
  channel.notify(event(state('light.test', 'off')))
  await turn()
  await home.tick(30)
  assert.equal(home.diff().length, 0)
  channel.notify(event(state('light.test', 'off', '000003')))
  channel.notify(event(null, 'sensor.number'))
  await turn()
  await home.tick(30)
  assert.equal(home.diff().length, 1)
  const delta = home.diff()[0]
  assert.equal(delta.epoch, first.epoch)
  assert.equal(delta.previousRevision, first.revision)
  assert.equal(delta.revision, first.revision + 1)
  assert.deepEqual(delta.removed, ['sensor.number'])
  assert.deepEqual(delta.upserts.map(d => d.id), ['light.test'])
  assert.equal((await home.service.read(user)).revision, delta.revision)
  assert.ok(home.frames.every(entry => entry.recipient === user))
  assert.equal((await home.service.read(user, { force: true })).revision, delta.revision + 1)
  assert.equal(home.service.status().fullReads, 2)
})

test('remote deltas and cache omit blocked media, scripts, unseen entities and non-authorized controls', async t => {
  const home = mockHome(t)
  const user = session('one', true)
  home.service.watch(user, new EventEmitter())
  const snapshot = await home.service.read(user)
  assert.deepEqual(snapshot.scenes, [])
  assert.ok(snapshot.devices.every(device => device.entities.every(entity => !entity.controls.length)))
  const channel = home.sockets[0]
  channel.notify(event(state('camera.secret', 'streaming', '000002')))
  channel.notify(event(state('sensor.no_access', 'private', '000002')))
  await turn()
  await home.tick(30)
  assert.equal(home.diff().length, 0)
  channel.notify(event(state('light.test', 'on', '000002')))
  await turn()
  await home.tick(30)
  assert.equal(home.diff().length, 1)
  assert.deepEqual(home.diff()[0].upserts[0].entities[0].controls, [])
  assert.doesNotMatch(JSON.stringify([snapshot, home.frames.map(f => f.payload)]), /camera.secret|scene.home|no_access|private/)
  user.isBound = () => false
  channel.notify(event(state('light.test', 'off', '000003')))
  await turn()
  await home.tick(30)
  assert.equal(home.diff().length, 1)
  await assert.rejects(home.service.read(user), { status: 401 })
})

function addCameraProfiles(home) {
  home.data.get_config = { components: ['household_camera'] }
  home.data['config/device_registry/list'].push({ id: 'camera-device', name: '已改名' })
  for (const id of ['camera.first', 'camera.third', 'camera.other']) {
    home.data.get_states.push(state(id, 'idle'))
    home.data['config/entity_registry/list'].push({ entity_id: id, device_id: 'camera-device', platform: 'onvif' })
  }
}

test('live views reapply account grants on cache hits and invalidate revoked video and vision without an HA change', async t => {
  const reasons = []
  const home = mockHome(t, {
    projectionVersion: user => user.grants,
    project: (snapshot, raw, user) => scopeDevices(snapshot, {
      restricted: true,
      allows: (source, id, module) => !user.grants.has(id + '.' + module),
    }),
    onInvalidate: (user, reason) => reasons.push(reason),
  })
  addCameraProfiles(home)
  t.mock.method(globalThis, 'fetch', async () => Response.json({ groups: [['camera.first', 'camera.third']] }))
  const user = session()
  user.grants = new Set(['sensor.number.visible'])
  home.service.watch(user, new EventEmitter())
  const first = await home.service.read(user)
  assert.doesNotMatch(JSON.stringify(first), /sensor\.number|scene\.home/)
  user.grants = new Set([...user.grants, 'camera-device.vision', 'light.test.control'])
  const second = await home.service.read(user)
  const camera = second.devices.find(device => device.id === 'camera-device')
  assert.ok(camera.entities.every(entity => entity.compatibleVideo && !entity.visionCamera))
  assert.deepEqual(home.diff().at(-1).upserts.find(device => device.id === 'light.test').entities[0].controls, [])
  assert.deepEqual(reasons, ['visibility'])
  user.grants = new Set([...user.grants, 'camera-device.preview'])
  const last = await home.service.read(user)
  assert.equal(last.devices.some(device => device.id === 'camera-device'), false)
  assert.deepEqual(home.diff().at(-1).removed, ['camera-device'])
  assert.deepEqual(reasons, ['visibility', 'visibility'])
  assert.equal(home.service.status().fullReads, 1)
  home.sockets[0].notify(event(state('sensor.number', 'private', '000002')))
  await turn()
  await home.tick(30)
  assert.equal(home.diff().length, 2)
  assert.doesNotMatch(JSON.stringify(home.diff()), /sensor\.number|private/)
})

test('camera groups follow the member and remote allowlist across refreshes, events and permission changes', async t => {
  const restrict = createRemotePolicy({ HOUSEHOLD_REMOTE_MEDIA: 'camera.first,camera.third' }).restrict
  const home = mockHome(t, { restrict })
  addCameraProfiles(home)
  const groups = [['camera.first', 'camera.third']]
  const lookup = t.mock.method(globalThis, 'fetch', async () => Response.json({ groups, extra: 'private' }))
  const user = session('one', true)
  home.service.watch(user, new EventEmitter())
  const snapshot = await home.service.read(user)
  const device = snapshot.devices.find(d => d.id === 'camera-device')
  assert.deepEqual(device.cameraSourceGroups, groups)
  assert.deepEqual(device.entities.map(e => e.id), groups[0])
  const [url, init] = lookup.mock.calls[0].arguments
  assert.equal(url, 'http://127.0.0.1:8123/api/household_camera/source_groups')
  assert.equal(init.headers.Authorization, 'Bearer one')
  assert.deepEqual(JSON.parse(init.body), { entityIds: groups[0] })
  assert.doesNotMatch(JSON.stringify(snapshot), /camera\.other|private/)
  home.sockets[0].notify(event(state('camera.first', 'streaming', '000002')))
  await turn()
  await home.tick(30)
  assert.deepEqual(home.diff().at(-1).upserts[0].cameraSourceGroups, groups)
  home.data.get_states = home.data.get_states.filter(s => s.entity_id !== 'camera.first')
  await home.tick(20_000)
  const updated = home.diff().at(-1).upserts[0]
  assert.deepEqual(updated.entities.map(e => e.id), ['camera.third'])
  assert.equal(updated.cameraSourceGroups, undefined)
  await home.service.read(user, { force: true })
  assert.equal(lookup.mock.callCount(), 1)
})

test('older, failing or malformed camera grouping responses cannot hide independent profiles', async t => {
  const home = mockHome(t)
  addCameraProfiles(home)
  const user = session()
  const lookup = t.mock.method(globalThis, 'fetch')
  for (const reply of [
    () => new Response(null, { status: 404 }), () => { throw new Error('timeout') },
    () => Response.json({ groups: [['camera.first', 'camera.secret']] }),
    () => Response.json({ groups: [['camera.first', 'camera.first']] }),
    () => Response.json({ groups: [] }),
  ]) {
    lookup.mock.mockImplementation(reply)
    const snapshot = await home.service.read(user, { force: true })
    const device = snapshot.devices.find(d => d.id === 'camera-device')
    assert.equal(device.cameraSourceGroups, undefined)
    assert.equal(device.entities.length, 3)
  }
})

test('a catalog event reloads room names, a permission probe rechecks only identity and visible states', async t => {
  const reasons = []
  const home = mockHome(t, { onInvalidate(_session, reason) { reasons.push(reason) } })
  const user = session()
  home.service.watch(user, new EventEmitter())
  const first = await home.service.read(user)
  home.data['config/area_registry/list'][0].name = '新房间'
  home.sockets[0].notify({ event_type: 'area_registry_updated', data: {} })
  await turn()
  await home.tick(30)
  assert.equal(home.diff()[0].upserts[0].room, '新房间')
  assert.equal(home.service.status().fullReads, 2)
  home.data.get_states = home.data.get_states.filter(s => s.entity_id !== 'light.test')
  await home.tick(20_000)
  assert.equal(home.service.status().permissionChecks, 1)
  assert.deepEqual(home.sockets.at(-1).sent.map(c => c.type), ['auth', 'auth/current_user', 'get_states'])
  assert.deepEqual(home.diff().at(-1).removed, ['light.test'])
  assert.deepEqual(reasons, ['visibility'])
  assert.notEqual(first.syncedAt, (await home.service.read(user)).syncedAt)
  home.data['auth/current_user'].id = 'someoneElse'
  await home.tick(20_000)
  assert.ok(home.frames.some(f => f.name === 'devices_reset' && f.payload.reason === 'denied'))
  assert.deepEqual(reasons, ['visibility', 'denied'])
  assert.equal(home.service.status().liveViews, 0)
  assert.ok(home.sockets[0].closed)
})

test('timed out permission recheck clears data by deadline even without events', async t => {
  const home = mockHome(t)
  const user = session()
  home.service.watch(user, new EventEmitter())
  await home.service.read(user)
  home.stall = true
  await home.tick(20_000)
  await home.tick(10_000)
  assert.ok(home.frames.some(f => f.name === 'devices_reset'))
  assert.equal(home.service.status().liveViews, 0)
})

test('subscription denial degrades to ordinary reads then reconnects with a full baseline after disconnect', async t => {
  const home = mockHome(t, { retryDelay: () => 2_000 })
  const user = session()
  const tab = new EventEmitter()
  home.service.watch(user, tab)
  home.reject = true
  const initial = await home.service.read(user)
  assert.equal(initial.sourceStatus, 'degraded')
  assert.equal(home.service.status().pollReads, 1)
  home.reject = false
  await home.tick(2_000)
  assert.equal(home.service.status().liveViews, 1)
  assert.equal(home.service.status().reconnects, 1)
  const old = home.sockets.at(-1)
  old.close()
  assert.ok(home.frames.some(f => f.name === 'devices_reset'))
  await home.tick(2_000)
  const fresh = await home.service.read(user)
  assert.notEqual(fresh.epoch, initial.epoch)
  assert.equal(fresh.sourceStatus, 'live')
  tab.emit('close')
  await home.tick(60_001)
  assert.equal(home.service.status().activeViews, 0)
})

test('a command invalidates the next read, and grant revocation drops data without losing the SSE watcher', async t => {
  const home = mockHome(t)
  const user = session()
  home.service.watch(user, new EventEmitter())
  const before = await home.service.read(user)
  home.data.get_states[0] = state('light.test', 'on', '000002')
  home.service.invalidate(user)
  const current = await home.service.read(user)
  assert.equal(current.revision, before.revision + 1)
  assert.equal(home.service.status().fullReads, 2)
  user.permissionVersion = 1
  user.invalidateDevices()
  assert.ok(home.sockets[0].closed)
  assert.ok(home.frames.some(f => f.name === 'devices_reset' && f.payload.reason === 'denied'))
  assert.equal(home.service.status().watchers, 1)
  const repaired = await home.service.read(user)
  assert.notEqual(repaired.epoch, before.epoch)
  assert.equal(repaired.revision, 1)
  home.service.close(user)
  assert.equal(user.invalidateDevices, undefined)
})

test('a suspended HA grant is terminal for device reads, without signing out of the dashboard', async t => {
  const home = mockHome(t)
  const user = session()
  user.trusted = { authorize() { throw Object.assign(new Error('grant unavailable'), { status: 424 }) } }
  home.service.watch(user, new EventEmitter())
  await assert.rejects(home.service.read(user), { status: 424 })
  await home.tick(61_000)
  assert.equal(home.service.status().reconnects, 0)
  assert.equal(home.sockets.length, 0)
  assert.equal(home.frames.at(-1).payload.sourceStatus, 'denied')
  assert.ok(!user.ended)
})

test('an aborted or replaced permission scope cannot publish a late initial response', async t => {
  const home = mockHome(t)
  const user = session()
  home.hold = true
  const old = home.service.read(user)
  await turn()
  user.permissionVersion = 2
  home.hold = false
  const current = await home.service.read(user)
  await assert.rejects(old)
  assert.ok(home.sockets[0].closed)
  assert.equal(current.sourceStatus, 'live')
  home.service.close(user)
  assert.equal(home.service.status().activeViews, 0)
})

test('timestamp ties need a fresh authorized query and malformed IDs cannot patch the snapshot', () => {
  const previous = state('sensor.number', '1')
  const entries = new Map([[previous.entity_id, previous]])
  assert.equal(mergeHomeEvent(entries, event(state('sensor.number', '2'))), 'refresh')
  assert.equal(mergeHomeEvent(entries, event(state('camera.fake', 'on'), 'sensor.number')), 'refresh')
  assert.equal(entries.get(previous.entity_id), previous)
})

test('only addressed streams receive device updates and a slow client resynchronizes after draining', () => {
  const streams = createEventStreams()
  class Response extends EventEmitter {
    frames = []
    writeHead() {}
    write(frame) { this.frames.push(frame); return !this.blocked }
    end() { this.writableEnded = true; this.emit('close') }
  }
  const one = session(), other = session()
  const a = new Response(), b = new Response()
  streams.subscribe(a, one, {})
  streams.subscribe(b, other, {})
  const c = new Response(), remote = session('three', true)
  streams.subscribe(c, remote, { daemon: 'forbidden' })
  assert.match(c.frames[0], /"sessionStamp":"three"/)
  assert.doesNotMatch(c.frames[0], /daemon/)
  a.blocked = true
  streams.emit('devices_changed', { revision: 2 }, one)
  streams.emit('devices_changed', { revision: 3 }, one)
  streams.emit('devices_changed', { revision: 4 })
  assert.equal(b.frames.length, 1)
  assert.equal(a.frames.length, 2)
  a.blocked = false
  a.emit('drain')
  assert.match(a.frames.at(-1), /devices_reset/)
  assert.doesNotMatch(a.frames.join(''), /"revision":3/)
  one.ended = true
  streams.emit('devices_changed', { revision: 5 }, one)
  assert.equal(a.writableEnded, true)
  streams.close()
})

// Exercise the real routing code with in-memory storage, no port bindings,
// no real HA credentials and no connections to external services.
test('dashboard login, state request, per-session SSE and logout integrate without a daemon grant', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'butler-state-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  t.mock.property(process, 'env', {
    HOUSEHOLD_PAGE_PORT: '29765', HOUSEHOLD_STATE_DB: ':memory:',
    HOUSEHOLD_SKILLS_DIR: join(dir, 'skills'), HOUSEHOLD_PLUGINS_DIR: join(dir, 'plugins'),
    HOUSEHOLD_RUNTIME_MODE: 'hybrid',
  })
  const home = mockHome(t)
  t.mock.method(globalThis, 'fetch', async url => {
    assert.match(url, /^http:\/\/127\.0\.0\.1:8123\/auth\/(token|revoke)$/)
    return Response.json({ access_token: 'one', refresh_token: 'sample', expires_in: 3600 })
  })
  let dashboard
  t.mock.method(http.Server.prototype, 'listen', function () { dashboard = this; return this })
  const prev = ['SIGINT', 'SIGTERM'].map(name => [name, process.listeners(name)])
  t.after(() => {
    for (const [name, listeners] of prev) {
      for (const fn of process.listeners(name)) if (!listeners.includes(fn)) process.off(name, fn)
    }
  })
  await import('../server.mjs?state-test')
  function request(url, cookie, method = 'GET') {
    const req = new http.IncomingMessage({ localAddress: '127.0.0.1', remoteAddress: '127.0.0.1' })
    req.url = url
    req.method = method
    req.headers = { host: '127.0.0.1:29765', origin: 'http://127.0.0.1:29765', cookie }
    const res = new http.ServerResponse(req)
    const frames = []
    const ready = Promise.withResolvers()
    res.write = frame => {
      frames.push(frame)
      ready.resolve({ frames, res })
      return true
    }
    res.end = text => {
      ready.resolve({ res, data: text && JSON.parse(text), status: res.statusCode })
      res.emit('close')
    }
    dashboard.emit('request', req, res)
    return ready.promise
  }
  const denied = await request('/api/devices')
  assert.equal(denied.status, 401)
  const login = await request('/auth/login')
  const query = new URL(login.res.getHeader('Location')).searchParams
  const proof = login.res.getHeader('set-cookie')[0].split(';')[0]
  const callback = await request('/auth/callback?state=' + query.get('state') + '&code=ok', proof)
  const cookie = callback.res.getHeader('set-cookie').find(s => s.startsWith('household_session=')).split(';')[0]
  const { data: status } = await request('/api/session', cookie)
  const source = await request('/api/events', cookie)
  assert.ok(source.frames[0].includes(status.sessionStamp))
  const { data: first } = await request('/api/devices', cookie)
  assert.equal(first.sourceStatus, 'live')
  assert.equal((await request('/api/devices', cookie)).data.revision, first.revision)
  const channel = home.sockets.find(ws => ws.sent.some(cmd => cmd.type === 'subscribe_events'))
  channel.notify(event(state('light.test', 'on', '000002')))
  await turn()
  await home.tick(30)
  const delta = source.frames.find(f => f.startsWith('event: devices_changed'))
  assert.ok(delta?.includes(first.epoch))
  assert.equal((await request('/api/devices', cookie)).data.revision, first.revision + 1)
  const forced = await request('/api/devices?refresh=1', cookie)
  assert.equal(forced.data.revision, first.revision + 2)
  await request('/api/logout', cookie, 'POST')
  assert.equal(channel.closed, true)
  assert.equal((await request('/api/devices', cookie)).status, 401)
})
