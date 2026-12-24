import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isCurrent, requireSession, withHomeAssistant } from '../auth/sessions.mjs'
import { applyCameraGroups, readCameraGroups } from '../cameras/source-groups.mjs'
import { memberKey } from '../habit-events.mjs'
import { currentMember, deviceQueries, normalizeDevices } from '../home-assistant.mjs'
import { HomeAssistantError, readHomeAssistant } from '../network/ha-client.mjs'
import { mergeHomeEvent, reconnectDelay, subscribeHomeState } from './state-channel.mjs'

const fullQueries = [{ type: 'auth/current_user' }, ...deviceQueries]
const permissionQueries = [{ type: 'auth/current_user' }, 'get_states']
const refused = () => new HomeAssistantError('无法验证该成员的设备访问权限。', 403)
const interrupted = () => new HomeAssistantError('设备读取已取消。', 408)

// Cancelling a waiter must not cancel another page's copy of a shared read.
function waitFor(work, signal) {
  if (!signal) return work
  return new Promise((resolve, reject) => {
    const cancel = () => reject(interrupted())
    signal.addEventListener('abort', cancel, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
    if (signal.aborted) cancel()
  })
}

function changes(before, after) {
  const previous = new Map(before.devices.map(device => [device.id, device]))
  const upserts = []
  for (const device of after.devices) {
    if (!isDeepStrictEqual(device, previous.get(device.id))) upserts.push(device)
    previous.delete(device.id)
  }
  const patch = { upserts, removed: [...previous.keys()] }
  if (!isDeepStrictEqual(before.scenes, after.scenes)) patch.scenes = after.scenes
  if (!isDeepStrictEqual(before.scripts, after.scripts)) patch.scripts = after.scripts
  return upserts.length || previous.size || patch.scenes || patch.scripts ? patch : null
}

function lostVisibility(before, after) {
  const current = new Map(after.devices.map(device => [device.id, device]))
  return before.devices.some(device => {
    const next = current.get(device.id)
    if (!next || (device.robotVideo && device.robotVideo.vacuumId !== next.robotVideo?.vacuumId)) return true
    const entities = new Map(next.entities.map(entity => [entity.id, entity]))
    return device.entities.some(entity => !entities.has(entity.id) ||
      (entity.visionCamera && !entities.get(entity.id).visionCamera))
  })
}

// For member-facing GETs only. Controls, approvals, tools and media opening
// each require a separate fresh check using the requesting member's grant.
export function createDeviceState({
  emit, restrict, onInvalidate, project = value => value, projectionVersion, mode = process.env.HOUSEHOLD_DEVICE_SYNC ?? 'poll',
  read = readHomeAssistant, subscribe = subscribeHomeState,
  permissionMs = 30_000, calibrationMs = 15 * 60_000, idleMs = 60_000,
  retryDelay = reconnectDelay,
} = {}) {
  if (!['events', 'poll'].includes(mode)) throw new Error('HOUSEHOLD_DEVICE_SYNC 只支持 poll 或 events。')
  permissionMs = Math.min(permissionMs, 30_000)
  const views = new Map()
  const counters = {
    requests: 0, coalesced: 0, cacheHits: 0, fullReads: 0, permissionChecks: 0, pollReads: 0,
    subscriptions: 0, subscriptionFailures: 0, reconnects: 0, failures: 0, events: 0,
    ignored: 0, changes: 0, resets: 0,
  }

  function valid(view) {
    const { session } = view
    return views.get(session) === view && isCurrent(session) && session.site === view.site &&
      session.sessionStamp === view.stamp && session.permissionVersion === view.permissions &&
      (!view.owner || ((!session.owner || session.owner === view.owner) &&
        (!session.memberAllowed || session.memberAllowed(view.owner))))
  }

  function notify(view, name, data) {
    if (view.watchers.size && valid(view)) emit?.(name, data, view.session)
  }

  function info(view) {
    return { epoch: view.epoch, revision: view.revision, syncedAt: view.syncedAt, sourceStatus: view.sourceStatus }
  }

  function visibleSnapshot(view, raw) {
    const visible = project(normalizeDevices(raw, false, true), raw, view.session)
    return view.site.remote ? restrict(visible) : visible
  }

  function publish(view, { announce = false, localOnly = false } = {}) {
    if (!valid(view) || Date.now() >= view.expiresAt) throw refused()
    const version = projectionVersion?.(view.session)
    const next = visibleSnapshot(view, view.raw)
    if (localOnly) next.updatedAt = view.snapshot.updatedAt
    applyCameraGroups(next, view.cameraGroups)
    const patch = view.snapshot && changes(view.snapshot, next)
    if (patch && onInvalidate && lostVisibility(view.snapshot, next)) onInvalidate(view.session, 'visibility')
    const previousRevision = view.revision
    if (patch || !view.snapshot) view.revision++
    // A permission probe with no visible change must not advance the UI's
    // device revision or manufacture a state-change event for a hidden entity.
    view.snapshot = { ...next, ...info(view) }
    view.projectionVersion = version
    if (patch && mode === 'events') {
      counters.changes++
      notify(view, 'devices_changed', {
        ...info(view), previousRevision, updatedAt: next.updatedAt, ...patch,
      })
    }
    if (announce && mode === 'events') notify(view, 'source_status', info(view))
  }

  function clearView(view, sourceStatus) {
    const hadData = Boolean(view.snapshot)
    view.epoch = randomUUID()
    view.revision = 0
    view.syncedAt = null
    view.expiresAt = 0
    view.snapshot = view.raw = view.states = null
    view.cameraGroups = null
    view.sourceStatus = sourceStatus
    clearTimeout(view.renew)
    clearTimeout(view.expire)
    clearTimeout(view.flush)
    view.flush = null
    view.queue = []
    view.dirty = false
    if (hadData) {
      counters.resets++
      onInvalidate?.(view.session, sourceStatus)
      notify(view, 'devices_reset', { reason: sourceStatus })
    }
    notify(view, 'source_status', info(view))
  }

  function close(session) {
    if (!session) {
      for (const key of views.keys()) close(key)
      return
    }
    const view = views.get(session)
    if (!view) return
    views.delete(session)
    delete session.invalidateDevices
    view.abort.abort()
    view.channel?.close()
    for (const timer of [view.idle, view.retry, view.expire, view.renew, view.flush]) clearTimeout(timer)
    for (const [response, listener] of view.watchers) response.off('close', listener)
    view.watchers.clear()
  }

  // HA delegation repair/revocation can leave the dashboard session alive.
  // Keep its same SSE connections but retire all data and all outstanding
  // work under the previous permission generation.
  function discard(view) {
    const { session } = view
    if (views.get(session) !== view) return
    const responses = [...view.watchers.keys()]
    close(session)
    if (!isCurrent(session)) return
    counters.resets++
    onInvalidate?.(session, 'denied')
    emit?.('devices_reset', { reason: 'denied' }, session)
    for (const response of responses) watch(session, response)
  }

  function invalidate(session) {
    const view = views.get(session)
    if (!view || !valid(view)) return
    // A service invocation may finish before HA delivers its state event.
    // Do not answer the following dashboard read from a pre-command copy.
    view.writeVersion++
    view.dirty = true
    if (view.channel) scheduleFlush(view)
  }

  function markActive(view) {
    clearTimeout(view.idle)
    if (!view.watchers.size) view.idle = setTimeout(() => close(view.session), idleMs).unref()
  }

  function getView(session) {
    requireSession(session)
    let view = views.get(session)
    if (view && !valid(view)) {
      discard(view)
      view = views.get(session)
    }
    if (!view) {
      view = {
        session, site: session.site, stamp: session.sessionStamp, owner: session.owner,
        permissions: session.permissionVersion, abort: new AbortController(), watchers: new Map(),
        epoch: randomUUID(), revision: 0, attempts: 0, retryAt: 0, queue: [], writeVersion: 0,
      }
      views.set(session, view)
      session.invalidateDevices = () => discard(view)
    }
    markActive(view)
    return view
  }

  function watch(session, response) {
    if (response.destroyed || response.writableEnded) return
    const view = getView(session)
    const release = () => {
      view.watchers.delete(response)
      if (views.get(session) === view) markActive(view)
    }
    view.watchers.set(response, release)
    response.once('close', release)
    markActive(view)
    if (mode === 'events' && view.snapshot && view.expiresAt > Date.now()) notify(view, 'source_status', info(view))
  }

  function retry(view) {
    if (view.retry || mode !== 'events' || !valid(view)) return
    const delay = retryDelay(view.attempts++)
    view.retryAt = Date.now() + delay
    view.retry = setTimeout(() => {
      view.retry = null
      if (!valid(view)) return
      // A slow fallback read may outlive this reconnect timer.
      if (view.pending) return retry(view)
      counters.reconnects++
      synchronize(view).catch(() => {})
    }, delay).unref()
  }

  function failure(view, error) {
    if (views.get(view.session) !== view) return
    if (!valid(view)) return discard(view)
    counters.failures++
    view.channel?.close()
    view.channel = null
    const denied = [401, 403, 424].includes(error.status)
    if (denied) {
      clearTimeout(view.retry)
      view.retry = null
    }
    clearView(view, denied ? 'denied' : 'offline')
    if (!denied) retry(view)
  }

  function drain(view) {
    const queue = view.queue
    view.queue = []
    let changed = false
    for (const event of queue) {
      const result = mergeHomeEvent(view.states, event)
      if (result === 'apply') changed = true
      else if (result === 'ignore') counters.ignored++
      else view.dirty = true
    }
    if (changed) view.raw[0] = [...view.states.values()]
    return changed
  }

  function scheduleFlush(view) {
    if (view.flush || view.pending || (!view.queue.length && !view.dirty)) return
    view.flush = setTimeout(() => {
      view.flush = null
      if (view.pending || !valid(view)) return
      if (!view.raw || Date.now() >= view.expiresAt) return failure(view, refused())
      try {
        const changed = drain(view)
        if (view.dirty) synchronize(view).catch(() => {})
        else if (changed) publish(view)
      } catch (error) { failure(view, error) }
    }, 25).unref()
  }

  function receive(view, event) {
    if (!valid(view)) return
    counters.events++
    // Never keep an unbounded backlog while bootstrapping a busy home.
    if (view.queue.length >= 512) {
      view.dirty = true
      view.queue = []
    }
    view.queue.push(event)
    scheduleFlush(view)
  }

  async function connect(view, token) {
    counters.subscriptions++
    try {
      const channel = await subscribe(token, {
        signal: view.abort.signal, onEvent: event => receive(view, event),
        onDisconnect: error => {
          counters.subscriptionFailures++
          failure(view, error)
        },
      })
      if (!valid(view)) {
        channel.close()
        throw refused()
      }
      view.channel = channel
      view.attempts = view.retryAt = 0
      clearTimeout(view.retry)
      view.retry = null
    } catch (error) {
      if (!valid(view) || error.status === 401 || error.status === 403) throw error
      counters.subscriptionFailures++
      view.queue = []
      retry(view)
    }
  }

  function renew(view) {
    clearTimeout(view.renew)
    clearTimeout(view.expire)
    if (!view.channel) return
    // Start early, but fail closed at the original deadline even if HA hangs.
    const remaining = view.expiresAt - Date.now()
    view.renew = setTimeout(() => {
      if (valid(view)) synchronize(view, true).catch(() => {})
      else discard(view)
    }, Math.max(0, remaining - Math.min(10_000, permissionMs / 3))).unref()
    view.expire = setTimeout(() => {
      if (valid(view) && Date.now() >= view.expiresAt) clearView(view, 'offline')
    }, remaining).unref()
  }

  async function update(view, permissionOnly, afterWrite = false) {
    const { session } = view
    const writeVersion = view.writeVersion
    view.dirty = false
    const full = !permissionOnly || !view.raw || Date.now() - view.lastFull >= calibrationMs
    const queries = full ? fullQueries : permissionQueries
    const checkedAt = Date.now()
    const { owner, result, cameraGroups } = await withHomeAssistant(session, async token => {
      if (!valid(view)) throw refused()
      const first = !view.channel && mode === 'events' && Date.now() >= view.retryAt
      if (first) await connect(view, token)
      if (!valid(view)) throw refused()
      if (full) counters.fullReads++
      else counters.permissionChecks++
      if (!view.channel) counters.pollReads++
      // A fresh grant check also detects revocation while the long-running
      // event socket may still carry its original set of permissions.
      const [user, ...result] = first && view.channel ? await view.channel.read(queries)
        : await read(token, queries, '暂时无法同步该成员的设备。', { signal: view.abort.signal })
      const owner = memberKey(currentMember(user).id)
      if (!valid(view) || (session.owner && session.owner !== owner) || (view.owner && view.owner !== owner)) throw refused()
      const cameraGroups = full && result[4]?.components?.includes('household_camera')
        ? await readCameraGroups(token, visibleSnapshot(view, result), view.abort.signal) : null
      return { owner, result, cameraGroups }
    })
    if (!valid(view)) throw refused()
    if (view.writeVersion !== writeVersion) {
      if (afterWrite) throw new HomeAssistantError('设备正在变化，请稍后刷新。', 503)
      return update(view, false, true)
    }
    if ((session.owner && session.owner !== owner) || (view.owner && view.owner !== owner)) throw refused()
    view.owner = owner
    if (full) {
      view.cameraGroups = cameraGroups
      view.raw = result
      view.lastFull = checkedAt
    } else {
      if (!view.raw) throw refused()
      view.raw[0] = result[0]
    }
    view.states = new Map(result[0].map(state => [state.entity_id, state]))
    drain(view)
    view.sourceStatus = view.channel ? 'live' : mode === 'poll' ? 'poll' : 'degraded'
    view.syncedAt = new Date().toISOString()
    // The first render and its suggestions can be separated by a dynamic
    // module import / member check. Let this short burst share one poll.
    view.reuseUntil = Date.now() + 1_000
    view.expiresAt = checkedAt + permissionMs
    publish(view, { announce: true })
    renew(view)
    return view.snapshot
  }

  function synchronize(view, permissionOnly = false) {
    if (view.pending) {
      counters.coalesced++
      return view.pending
    }
    view.pending = update(view, permissionOnly).catch(error => {
      failure(view, error)
      throw error
    }).finally(() => {
      view.pending = null
      if (valid(view)) scheduleFlush(view)
    })
    return view.pending
  }

  async function snapshot(session, { signal, force = false } = {}) {
    if (signal?.aborted) throw interrupted()
    const view = getView(session)
    counters.requests++
    if (!force && !view.pending && !view.dirty && view.snapshot && view.expiresAt > Date.now() &&
        (view.channel || view.reuseUntil > Date.now())) {
      counters.cacheHits++
      // Reapply account grants and local names to this member's still-valid registry.
      // This does not extend its permission deadline or require an HA fetch.
      if (view.projectionVersion !== projectionVersion?.(session)) publish(view, { localOnly: true })
      return view.snapshot
    }
    const result = await waitFor(synchronize(view), signal)
    if (!valid(view) || result.epoch !== view.epoch) throw refused()
    return result
  }

  function status(session) {
    const active = [...views.values()]
    const view = session && views.get(session)
    const snapshot = view && valid(view) && Date.now() < view.expiresAt ? view.snapshot : null
    let inventory
    if (snapshot) {
      const entities = snapshot.devices.flatMap(device => device.entities)
      inventory = {
        devices: snapshot.devices.length, entities: entities.length,
        unavailable: entities.filter(entity => entity.state === 'unavailable').length,
        controllable: entities.filter(entity => entity.controls?.length).length,
        cameras: entities.filter(entity => entity.domain === 'camera').length,
        scripts: snapshot.scripts.length, scenes: snapshot.scenes.length,
      }
    }
    return {
      mode, ...counters, ...(session && { inventory, source: view?.sourceStatus || 'idle' }), activeViews: active.length, liveViews: active.filter(v => v.sourceStatus === 'live').length,
      watchers: active.reduce((count, v) => count + v.watchers.size, 0),
      lastSyncedAt: active.map(v => v.syncedAt).filter(Boolean).sort().at(-1) ?? null,
    }
  }

  return { read: snapshot, watch, invalidate, close, status }
}
