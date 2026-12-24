import { isCurrent } from '../auth/sessions.mjs'

const deviceEvents = new Set(['devices_changed', 'devices_reset', 'source_status'])

// Separate per-login streams from broadcasts for the private dashboard.
export function createEventStreams({ allowBroadcast = () => true } = {}) {
  const clients = new Map()
  const blocked = new Map()

  function write(response, session, frame, canReset = false) {
    if (response.destroyed || response.writableEnded) return
    if (!isCurrent(session)) return response.end()
    const job = blocked.get(response)
    if (job) {
      // Don't accumulate sensitive deltas on a slow connection. If ordinary
      // notifications would be lost, force a clean EventSource reconnect.
      if (canReset) job.reset = true
      else response.destroy()
      return
    }
    try {
      if (response.write(frame) !== false) return
      const timer = setTimeout(() => response.destroy(), 15_000).unref()
      const pending = { timer, reset: false }
      blocked.set(response, pending)
      response.once('drain', () => {
        clearTimeout(timer)
        blocked.delete(response)
        if (pending.reset && clients.has(response)) {
          write(response, session, 'event: devices_reset\ndata: {"reason":"backpressure"}\n\n')
        }
      })
    } catch { response.destroy() }
  }

  function emit(eventName, payload, recipient) {
    if (deviceEvents.has(eventName) && !recipient) return
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`
    for (const [response, session] of clients) {
      if (recipient ? recipient !== session : session.site.remote || !allowBroadcast(session)) continue
      write(response, session, frame, deviceEvents.has(eventName))
    }
  }

  function subscribe(response, session, ready) {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
    })
    clients.set(response, session)
    const heartbeat = setInterval(() => {
      write(response, session, ': keepalive\n\n')
    }, 25_000)
    heartbeat.unref()
    response.once('close', () => {
      clearInterval(heartbeat)
      clearTimeout(blocked.get(response)?.timer)
      blocked.delete(response)
      clients.delete(response)
    })
    const initial = { ...(session.site.remote ? {} : ready), sessionStamp: session.sessionStamp }
    write(response, session, `event: ready\ndata: ${JSON.stringify(initial)}\n\n`)
  }

  function close(session) {
    for (const [response, owner] of clients) {
      if (!session || owner === session) response.end()
    }
  }

  return { emit, subscribe, close }
}
