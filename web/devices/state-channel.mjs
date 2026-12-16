import { haOrigin, HomeAssistantError } from '../network/ha-client.mjs'

// Read-only: one authenticated socket per principal. Never use the household
// patrol channel as a source of device data for an interactive login.
export const registryEvents = [
  'state_changed', 'area_registry_updated', 'device_registry_updated',
  'entity_registry_updated', 'core_config_updated',
]

export function subscribeHomeState(token, {
  events = registryEvents, signal, onEvent, onDisconnect, onAuthenticated, timeoutMs = 5_000,
} = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL('/api/websocket', haOrigin)
    url.protocol = 'ws:'
    const socket = new WebSocket(url)
    let closed = false
    let ready = false
    let authed = false
    let seq = 0
    const awaiting = new Map()
    const subscriptions = new Map()
    const timeout = () => new HomeAssistantError('设备状态订阅超时。')
    const dropped = () => new HomeAssistantError('设备状态连接已中断。')
    const timer = setTimeout(() => finish(timeout()), timeoutMs)
    let heartbeat
    let pingId

    function finish(error, expected = false) {
      if (closed) return
      closed = true
      clearTimeout(timer)
      clearInterval(heartbeat)
      signal?.removeEventListener('abort', close)
      for (const job of awaiting.values()) job.reject(error)
      awaiting.clear()
      try { socket.close() } catch {}
      if (!ready) reject(error)
      else if (!expected) onDisconnect?.(error)
    }

    function close() {
      finish(new HomeAssistantError('设备订阅已取消。', 408), true)
    }

    function request(command) {
      return new Promise((accept, fail) => {
        if (closed) return fail(dropped())
        const id = ++seq
        if (command.type === 'subscribe_events') subscriptions.set(id, command.event_type)
        awaiting.set(id, { resolve: accept, reject: fail })
        try { socket.send(JSON.stringify({ ...command, id })) }
        catch { finish(dropped()) }
      })
    }

    async function read(queries) {
      const deadline = setTimeout(() => finish(timeout()), 8_000)
      try {
        const results = await Promise.all(queries.map(q => request(typeof q === 'string' ? { type: q } : q)))
        if (results.some((result, i) => typeof queries[i] === 'string' && !Array.isArray(result))) {
          throw new HomeAssistantError('设备同步响应无效。')
        }
        return results
      } finally {
        clearTimeout(deadline)
      }
    }

    async function subscribe() {
      authed = true
      onAuthenticated?.()
      try {
        await read(events.map(event_type => ({ type: 'subscribe_events', event_type })))
        if (closed) return
        clearTimeout(timer)
        ready = true
        heartbeat = setInterval(() => {
          if (pingId) return finish(dropped())
          pingId = ++seq
          try { socket.send(JSON.stringify({ type: 'ping', id: pingId })) }
          catch { finish(dropped()) }
        }, 20_000).unref()
        resolve({ read, close })
      } catch (error) { finish(error) }
    }

    socket.addEventListener('message', ({ data }) => {
      if (closed) return
      try {
        const message = JSON.parse(data)
        if (!authed && message.type === 'auth_required') {
          socket.send(JSON.stringify({ type: 'auth', access_token: token }))
        } else if (message.type === 'auth_invalid') {
          finish(new HomeAssistantError('设备授权已失效。', 401))
        } else if (!authed && message.type === 'auth_ok') {
          void subscribe()
        } else if (message.type === 'pong' && message.id === pingId) {
          pingId = null
        } else if (message.type === 'result') {
          const job = awaiting.get(message.id)
          if (!job) return
          awaiting.delete(message.id)
          if (message.success === true) job.resolve(message.result)
          else job.reject(new HomeAssistantError('设备订阅或读取被拒绝。'))
        } else if (authed && message.type === 'event') {
          const type = message.event?.event_type
          if (events.includes(type) && (message.id == null || subscriptions.get(message.id) === type)) onEvent(message.event)
        }
      } catch { finish(new HomeAssistantError('设备订阅数据无效。')) }
    })
    socket.addEventListener('close', () => finish(dropped()))
    socket.addEventListener('error', () => finish(dropped()))
    signal?.addEventListener('abort', close, { once: true })
    if (signal?.aborted) close()
  })
}

// Compare HA timestamps with microsecond precision. Date.parse alone would
// turn two updates in the same millisecond into a non-deterministic tie.
function timestamp(time) {
  if (typeof time !== 'string') return null
  const ms = Date.parse(time)
  if (!Number.isFinite(ms)) return null
  const fraction = time.match(/\.(\d+)/)?.[1] || ''
  return BigInt(ms) * 1000n + BigInt(fraction.padEnd(6, '0').slice(3, 6))
}

export function mergeHomeEvent(states, event) {
  if (event.event_type !== 'state_changed') return 'registry'
  const { entity_id: id, new_state: next, old_state: old } = event.data ?? {}
  // A state_changed event is not proof that an entity is visible. For a
  // previously unseen ID, get an authorized snapshot before publishing.
  if (typeof id !== 'string' || (next && next.entity_id !== id)) return 'refresh'
  const previous = states.get(id)
  if (!previous) return next ? 'refresh' : 'ignore'
  const previousTime = timestamp(previous.last_updated ?? previous.last_changed)
  const nextTime = timestamp(next ? next.last_updated ?? next.last_changed : event.time_fired)
  if (previousTime === null || nextTime === null) {
    if (!old?.context?.id || old.context.id !== previous.context?.id || old.state !== previous.state) return 'refresh'
  } else {
    if (nextTime < previousTime) return 'ignore'
    if (nextTime === previousTime) {
      if (next?.state === previous.state && JSON.stringify(previous.attributes) === JSON.stringify(next.attributes)) return 'ignore'
      return 'refresh'
    }
  }
  if (next === null) states.delete(id)
  else if (next && typeof next.state === 'string') states.set(id, next)
  else return 'refresh'
  return 'apply'
}

export function reconnectDelay(attempt, minimum = 2_000, maximum = 60_000) {
  return Math.min(maximum, Math.ceil(minimum * 2 ** Math.min(16, attempt) * (1 + Math.random() / 4)))
}
