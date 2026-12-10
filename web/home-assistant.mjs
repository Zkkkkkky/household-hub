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

const queries = [
  'get_states',
  'config/device_registry/list',
  'config/entity_registry/list',
  'config/area_registry/list',
]

function readRegistries(accessToken) {
  return new Promise((resolve, reject) => {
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
        queries.forEach((type, index) => socket.send(JSON.stringify({ id: index + 1, type })))
      } else if (message.type === 'result') {
        if (!Number.isInteger(message.id) || message.id < 1 || message.id > queries.length) return
        if (!message.success || !Array.isArray(message.result)) {
          finish(new HomeAssistantError('Home Assistant 暂时无法提供完整的设备清单。'))
          return
        }
        responses.set(message.id, message.result)
        if (responses.size === queries.length) finish()
      }
    })
    function disconnected() {
      finish(new HomeAssistantError('暂时连不上 Home Assistant，请检查它是否在运行。'))
    }
    socket.addEventListener('error', disconnected)
    socket.addEventListener('close', disconnected)
  })
}

const displayAttributes = [
  'action', 'battery_level', 'brightness', 'color_temp_kelvin', 'current_humidity',
  'current_temperature', 'device_class', 'fan_mode', 'humidity', 'hvac_action',
  'max_humidity', 'min_humidity', 'mode', 'percentage', 'preset_mode', 'temperature',
  'target_temperature_high', 'target_temperature_low', 'volume_level', 'is_volume_muted',
]
const credentialName = /password|passphrase|access.?token|api.?key|密码|密钥/i

function normalize([states, deviceRegistry, entityRegistry, areaRegistry]) {
  const statesById = new Map(states.map((state) => [state.entity_id, state]))
  const areaNames = new Map(areaRegistry.map((area) => [area.area_id, area.name]))
  const devices = new Map(deviceRegistry.filter((device) => device.entry_type !== 'service').map((device) => [device.id, {
    id: device.id,
    name: device.name_by_user || device.name || device.model || '未命名设备',
    room: areaNames.get(device.area_id) || null,
    manufacturer: device.manufacturer || null,
    model: device.model || null,
    entities: [],
  }]))

  for (const entry of entityRegistry) {
    const device = devices.get(entry.device_id)
    if (!device || entry.disabled_by) continue
    const raw = statesById.get(entry.entity_id)
    const name = entry.name || entry.original_name || raw?.attributes?.friendly_name || entry.entity_id
    if (credentialName.test(`${entry.entity_id} ${name}`)) continue
    const domain = entry.entity_id.split('.')[0]
    const attributes = {}
    for (const key of displayAttributes) {
      const value = raw?.attributes?.[key]
      if (['string', 'number', 'boolean'].includes(typeof value)) attributes[key] = value
    }
    const room = areaNames.get(entry.area_id) || device.room
    device.entities.push({
      id: entry.entity_id,
      name,
      room,
      domain,
      state: raw?.state ?? 'unavailable',
      unit: raw?.attributes?.unit_of_measurement ?? null,
      reportedAt: raw?.last_reported ?? raw?.last_updated ?? raw?.last_changed ?? null,
      attributes,
    })
  }

  return {
    updatedAt: new Date().toISOString(),
    devices: [...devices.values()].map((device) => ({
      ...device,
      room: device.room || device.entities.find((entity) => entity.room)?.room || '未分配房间',
      entities: device.entities.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    })).sort((a, b) => a.room.localeCompare(b.room, 'zh-CN') || a.name.localeCompare(b.name, 'zh-CN')),
  }
}

export async function readDevices(accessToken) {
  return normalize(await readRegistries(accessToken))
}
