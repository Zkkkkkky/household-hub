export const haOrigin = 'http://127.0.0.1:8123'

export class HomeAssistantError extends Error {
  constructor(message, status = 502) {
    super(message)
    this.status = status
  }
}

export async function haForm(path, fields) {
  let response
  try {
    response = await fetch(`${haOrigin}${path}`, {
      method: 'POST',
      body: new URLSearchParams(fields),
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
  } catch {
    throw new HomeAssistantError('暂时连不上 Home Assistant，请检查它是否在运行。')
  }
  if (!response.ok) {
    const rejected = response.status === 400 || response.status === 401 || response.status === 403
    throw new HomeAssistantError(rejected ? 'Home Assistant 授权已失效，请重新连接。' : 'Home Assistant 授权服务暂不可用。', rejected ? 401 : 502)
  }
  if (path === '/auth/token') return response.json()
}

export const registryQueries = [
  'get_states',
  'config/device_registry/list',
  'config/entity_registry/list',
  'config/area_registry/list',
]

export function readHomeAssistant(accessToken, queries, failureMessage, { signal } = {}) {
  return new Promise((resolve, reject) => {
    const cancelledError = () => new HomeAssistantError('Home Assistant 读取已取消。', 408)
    if (signal?.aborted) {
      reject(cancelledError())
      return
    }
    const socketUrl = new URL('/api/websocket', haOrigin)
    socketUrl.protocol = 'ws:'
    const socket = new WebSocket(socketUrl)
    const responses = new Map()
    let settled = false
    const timer = setTimeout(() => finish(new HomeAssistantError('Home Assistant 读取超时，请稍后刷新。')), 8000)

    function finish(error) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      socket.close()
      if (error) reject(error)
      else resolve(queries.map((_, index) => responses.get(index + 1)))
    }

    socket.addEventListener('message', ({ data }) => {
      let message
      try {
        message = JSON.parse(data)
      } catch {
        finish(new HomeAssistantError('Home Assistant 返回了无法识别的数据。'))
        return
      }
      if (settled) return
      if (message.type === 'auth_required') {
        socket.send(JSON.stringify({ type: 'auth', access_token: accessToken }))
      } else if (message.type === 'auth_invalid') {
        finish(new HomeAssistantError('Home Assistant 授权已失效，请重新连接。', 401))
      } else if (message.type === 'auth_ok') {
        queries.forEach((query, index) => {
          const command = typeof query === 'string' ? { type: query } : query
          socket.send(JSON.stringify({ ...command, id: index + 1 }))
        })
      } else if (message.type === 'result') {
        if (!Number.isInteger(message.id) || message.id < 1 || message.id > queries.length) return
        const query = queries[message.id - 1]
        if (!message.success || (typeof query === 'string' && !Array.isArray(message.result))) {
          const status = query === 'system_log/list' && message.error?.code === 'unauthorized' ? 403 : 502
          finish(new HomeAssistantError(failureMessage, status))
          return
        }
        responses.set(message.id, message.result)
        if (responses.size === queries.length) finish()
      }
    })
    function disconnected() {
      finish(new HomeAssistantError('暂时连不上 Home Assistant，请检查它是否在运行。'))
    }
    function abort() {
      finish(cancelledError())
    }
    socket.addEventListener('error', disconnected)
    socket.addEventListener('close', disconnected)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}
