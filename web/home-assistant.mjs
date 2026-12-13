import { collectDeviceDiagnostics, summarizeSystemLog } from './diagnostics.mjs'
import { addControlOptions, isProtectedEntry } from './control-options.mjs'
import { robotVideoBindings } from './robot-video-binding.mjs'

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

const registryQueries = [
  'get_states',
  'config/device_registry/list',
  'config/entity_registry/list',
  'config/area_registry/list',
]

function readHomeAssistant(accessToken, queries, failureMessage, { signal } = {}) {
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

const displayAttributes = [
  'action', 'battery_level', 'brightness', 'color_temp_kelvin', 'current_humidity',
  'current_position', 'current_temperature', 'device_class', 'fan_mode', 'humidity',
  'hvac_action', 'max_humidity', 'max_temp', 'min_humidity', 'min_temp', 'mode',
  'percentage', 'preset_mode', 'temperature', 'target_temperature_high',
  'target_temperature_low', 'volume_level', 'is_volume_muted', 'effect', 'source',
]
const credentialName = /password|passphrase|access.?token|api.?key|密码|密钥/i
const deviceReportTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u
const philipsDeviceMeasurements = new Set(['preset_temperature', 'preset_volume', 'purified_tds', 'filter_life'])

function visibleAttributes(raw) {
  const attributes = {}
  for (const key of displayAttributes) {
    const value = raw?.attributes?.[key]
    if (['string', 'number', 'boolean'].includes(typeof value)) attributes[key] = value
  }
  if (raw?.entity_id?.startsWith('vacuum.') && raw.state === 'docked' && raw.attributes?.charging === true) {
    attributes.charging = true
  }
  return attributes
}

export function normalizeDevices([states, deviceRegistry, entityRegistry, areaRegistry, config], includeDiagnostics = false) {
  const compatibleCamera = config?.components?.includes('household_camera') === true
  const disabledDevices = new Set(deviceRegistry.filter((device) => device.disabled_by).map((device) => device.id))
  const robotVideos = robotVideoBindings([states, deviceRegistry, entityRegistry, areaRegistry])
  const liveDevices = new Set()
  const statesById = new Map(states.map((state) => [state.entity_id, state]))
  const registryById = new Map(entityRegistry.map((entry) => [entry.entity_id, entry]))
  const areaNames = new Map(areaRegistry.map((area) => [area.area_id, area.name]))
  const devices = new Map()
  for (const device of deviceRegistry) {
    if (device.entry_type === 'service') continue
    // Open Platform can supply a serial in place of a model. Use it only for pairing.
    const robot = robotVideos.has(device.id)
    const serial = robot && (device.serial_number || device.model)
    const model = device.model === serial ? null : device.model || null
    const name = device.name_by_user || device.name || model
    devices.set(device.id, {
      id: device.id,
      name: robot && (!name || name === serial) ? '扫地机器人' : name || '未命名设备',
      room: areaNames.get(device.area_id) || null,
      manufacturer: device.manufacturer || null,
      model,
      entities: [],
      ...(includeDiagnostics ? { diagnostics: { integrations: [], ecovacsEntries: [], vendorErrors: [] } } : {}),
    })
  }

  for (const entry of entityRegistry) {
    const device = devices.get(entry.device_id)
    if (!device) continue
    // Live View has its own on-demand session. Keep its buttons and MJPEG camera
    // out of the generic device controls, agent tools and HLS autoplay.
    if (entry.platform === 'ecovacs_live') {
      liveDevices.add(device.id)
      continue
    }
    const domain = entry.entity_id.split('.')[0]
    // Protect auxiliary switches as well, even if the main camera or lock is disabled.
    if (isProtectedEntry(entry, statesById.get(entry.entity_id))) device.controlBlocked = true
    if (entry.disabled_by) continue
    const raw = statesById.get(entry.entity_id)
    const name = entry.name || entry.original_name || raw?.attributes?.friendly_name || entry.entity_id
    if (credentialName.test(`${entry.entity_id} ${name}`)) continue
    if (includeDiagnostics) collectDeviceDiagnostics(device.diagnostics, entry, raw)
    const philipsWater = entry.platform === 'household_philips_water'
    if (philipsWater) device.philipsWater = true
    const deviceMeasurement = philipsWater && domain === 'sensor' &&
      (raw?.attributes?.device_measurement === true || philipsDeviceMeasurements.has(entry.translation_key))
    const deviceTime = raw?.attributes?.device_reported_at
    const validDeviceTime = typeof deviceTime === 'string' && deviceReportTimestamp.test(deviceTime) && Number.isFinite(Date.parse(deviceTime))
      ? deviceTime : null
    const reportedAt = deviceMeasurement ? validDeviceTime : raw?.last_reported ?? raw?.last_updated ?? raw?.last_changed ?? null
    const room = areaNames.get(entry.area_id) || device.room
    const onvifCamera = entry.platform === 'onvif' && domain === 'camera' && !disabledDevices.has(device.id)
    device.entities.push({
      id: entry.entity_id,
      name,
      room,
      domain,
      ...(onvifCamera ? { visionCamera: true } : {}),
      ...(compatibleCamera && onvifCamera ? { compatibleVideo: true } : {}),
      state: raw?.state ?? 'unavailable',
      unit: raw?.attributes?.unit_of_measurement ?? null,
      reportedAt,
      ...(deviceMeasurement ? { deviceMeasurement: true } : {}),
      attributes: visibleAttributes(raw),
    })
  }

  for (const id of liveDevices) {
    if (!devices.get(id).entities.length) devices.delete(id)
  }
  for (const device of devices.values()) {
    const video = robotVideos.get(device.id)
    if (video && device.entities.some((entity) => entity.id === video.vacuumId)) {
      device.robotVideo = { vacuumId: video.vacuumId, status: video.status }
    }
    addControlOptions(device, registryById, statesById)
  }

  const scenes = []
  const scripts = []
  for (const raw of states) {
    const entityId = raw?.entity_id
    if (typeof entityId !== 'string') continue
    if (entityId.startsWith('scene.')) {
      scenes.push({
        id: entityId,
        name: raw.attributes?.friendly_name || entityId.slice(6),
        state: raw.state ?? 'unknown',
        reportedAt: raw.last_updated ?? null,
      })
    } else if (entityId.startsWith('script.')) {
      scripts.push({
        id: entityId,
        name: raw.attributes?.friendly_name || entityId.slice(7),
        state: raw.state ?? 'off',
        reportedAt: raw.last_updated ?? null,
      })
    }
  }

  return {
    updatedAt: new Date().toISOString(),
    devices: [...devices.values()].map((device) => ({
      ...device,
      room: device.room || device.entities.find((entity) => entity.room)?.room || '未分配房间',
      entities: device.entities.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    })).sort((a, b) => a.room.localeCompare(b.room, 'zh-CN') || a.name.localeCompare(b.name, 'zh-CN')),
    scenes: scenes.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    scripts: scripts.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
  }
}

export async function readCurrentMember(accessToken) {
  const [user] = await readHomeAssistant(accessToken, [{ type: 'auth/current_user' }], '无法确认家庭成员身份。')
  if (typeof user?.id !== 'string' || !user.id.trim() || user.is_active === false) {
    throw new HomeAssistantError('无法确认家庭成员身份。')
  }
  return { id: user.id, isAdmin: user.is_admin === true || user.is_owner === true }
}

export async function readDevices(accessToken, { includeDiagnostics = false, signal } = {}) {
  const registries = await readHomeAssistant(accessToken, [...registryQueries, { type: 'get_config' }], 'Home Assistant 暂时无法提供完整的设备清单。', { signal })
  return normalizeDevices(registries, includeDiagnostics)
}

export async function readRobotVideoBinding(accessToken, vacuumId, signal) {
  const registries = await readHomeAssistant(accessToken, registryQueries, '无法核对扫地机器人与镜头。', { signal })
  const matches = [...robotVideoBindings(registries).values()].filter((item) => item.vacuumId === vacuumId)
  return matches.length === 1 ? matches[0] : null
}

export async function openCameraStream(accessToken, entityId, { signal } = {}) {
  const [result] = await readHomeAssistant(accessToken, [{
    type: 'camera/stream', entity_id: entityId, format: 'hls',
  }], 'Home Assistant 暂时无法打开实时画面。', { signal })
  const path = /^(\/api\/hls\/[a-f0-9]+\/)master_playlist\.m3u8$/.exec(result?.url)
  if (!path) throw new HomeAssistantError('Home Assistant 返回了无法识别的视频地址。')
  return path[1]
}

function humidityRequestSignal(signal) {
  const timeout = AbortSignal.timeout(8000)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function readTargetHumidity(headers, entityId, signal) {
  if (signal?.aborted) return null
  try {
    const response = await fetch(`${haOrigin}/api/states/${entityId}`, {
      headers,
      cache: 'no-store',
      redirect: 'error',
      signal: humidityRequestSignal(signal),
    })
    if (!response.ok) {
      response.body?.cancel().catch(() => {})
      return null
    }
    const state = await response.json()
    if (state?.entity_id !== entityId || !['on', 'off'].includes(state.state)) return null
    const observed = state.attributes?.humidity
    return Number.isFinite(observed) && observed >= 0 && observed <= 100 ? observed : null
  } catch {
    return null
  }
}

export async function setTargetHumidity(accessToken, entityId, humidity, { signal } = {}) {
  if (typeof entityId !== 'string' || !/^humidifier\.[a-z0-9_]+$/.test(entityId) ||
      !Number.isInteger(humidity) || humidity < 0 || humidity > 100) {
    throw new HomeAssistantError('请指定一个加湿器或除湿机实体及 0 到 100 之间的整数湿度。', 400)
  }
  if (signal?.aborted) throw new HomeAssistantError('湿度设置请求已取消。', 408)

  const headers = { Authorization: `Bearer ${accessToken}` }
  let response
  try {
    response = await fetch(`${haOrigin}/api/services/humidifier/set_humidity`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ entity_id: entityId, humidity }),
      redirect: 'error',
      signal: humidityRequestSignal(signal),
    })
  } catch {
    // A network failure can occur after Home Assistant has received the command.
  }
  response?.body?.cancel().catch(() => {})
  if (response?.status === 401) throw new HomeAssistantError('Home Assistant 授权已失效，请重新连接。', 401)

  const observedHumidity = signal?.aborted ? undefined : await readTargetHumidity(headers, entityId, signal)
  if (response?.ok) return observedHumidity ?? null

  let error
  if (!response || response.status === 408 || response.status >= 500) {
    error = new HomeAssistantError('未能确认 Home Assistant 是否执行了湿度设置。', 504)
  } else if (response.status === 403) {
    error = new HomeAssistantError('当前 Home Assistant 账号无权设置这台设备的湿度。', 403)
  } else {
    error = new HomeAssistantError('Home Assistant 拒绝了这次湿度设置。')
  }
  if (response) error.homeAssistantStatus = response.status
  if (observedHumidity !== undefined) error.observedHumidity = observedHumidity
  throw error
}

export async function setWaterDispenserPreset(accessToken, deviceId, { temperatureC, temperatureMode, volumeMl }, { signal } = {}) {
  if (typeof deviceId !== 'string' || !/^[a-f0-9]{32}$/.test(deviceId) ||
      (temperatureC === undefined && temperatureMode === undefined && volumeMl === undefined) ||
      (temperatureC !== undefined && temperatureMode !== undefined) ||
      (temperatureC !== undefined && (!Number.isInteger(temperatureC) || temperatureC < 0 || temperatureC > 100)) ||
      (temperatureMode !== undefined && !['ambient', 'ice'].includes(temperatureMode)) ||
      (volumeMl !== undefined && (!Number.isInteger(volumeMl) || volumeMl < 1 || volumeMl > 9999))) {
    throw new HomeAssistantError('请指定饮水机及有效的水温或水量预设。', 400)
  }
  if (signal?.aborted) throw new HomeAssistantError('饮水机请求已取消。', 408)

  const timeout = AbortSignal.timeout(45_000)
  let response
  try {
    response = await fetch(`${haOrigin}/api/services/household_philips_water/set_preset?return_response`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        device_id: deviceId, temperature_c: temperatureC, temperature_mode: temperatureMode, volume_ml: volumeMl,
      }),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
  } catch {
    return { status: 'unconfirmed' }
  }

  if (!response.ok) {
    response.body?.cancel().catch(() => {})
    if (response.status === 401) throw new HomeAssistantError('Home Assistant 授权已失效，请重新连接。', 401)
    if (response.status === 403) return { status: 'permission_denied' }
    if (response.status === 400 || response.status === 404) return { status: 'unavailable' }
    return { status: 'unconfirmed' }
  }
  try {
    const { service_response: result } = await response.json()
    return result && typeof result.status === 'string' ? result : { status: 'unconfirmed' }
  } catch {
    return { status: 'unconfirmed' }
  }
}

const forbiddenServiceDomains = new Set([
  'lock', 'alarm_control_panel', 'camera', 'homeassistant', 'hassio',
  'supervisor', 'system_log', 'recorder', 'persistent_notification',
])

export async function readEntityState(accessToken, entityId, { signal } = {}) {
  if (typeof entityId !== 'string' || !/^[a-z0-9_]+\.[a-z0-9_]+$/.test(entityId)) return null
  if (signal?.aborted) return null
  try {
    const response = await fetch(`${haOrigin}/api/states/${entityId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
      redirect: 'error',
      signal: humidityRequestSignal(signal),
    })
    if (!response.ok) {
      response.body?.cancel().catch(() => {})
      return null
    }
    const raw = await response.json()
    if (raw?.entity_id !== entityId) return null
    return {
      entityId,
      state: raw.state ?? 'unknown',
      attributes: visibleAttributes(raw),
      lastUpdated: raw.last_updated ?? null,
    }
  } catch {
    return null
  }
}

export async function callHomeAssistantService(accessToken, { domain, service, entityId, data = {}, readbackDelayMs = 300 }, { signal } = {}) {
  if (typeof domain !== 'string' || !/^[a-z0-9_]+$/.test(domain) ||
      typeof service !== 'string' || !/^[a-z0-9_]+$/.test(service)) {
    throw new HomeAssistantError('无效的 Home Assistant 服务调用参数。', 400)
  }
  if (forbiddenServiceDomains.has(domain) || service === 'toggle' || service === 'reload') {
    throw new HomeAssistantError(`安全策略禁止调用 ${domain}.${service}。`, 403)
  }
  if (entityId !== undefined && (typeof entityId !== 'string' || !/^[a-z0-9_]+\.[a-z0-9_]+$/.test(entityId))) {
    throw new HomeAssistantError('无效的实体 ID。', 400)
  }
  if (signal?.aborted) throw new HomeAssistantError('设备控制请求已取消。', 408)

  const payload = { ...(data && typeof data === 'object' ? data : {}), ...(entityId ? { entity_id: entityId } : {}) }
  let response
  try {
    response = await fetch(`${haOrigin}/api/services/${domain}/${service}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: domain === 'vacuum' ? AbortSignal.any([AbortSignal.timeout(45_000), ...(signal ? [signal] : [])]) : humidityRequestSignal(signal),
    })
  } catch {
    throw new HomeAssistantError('未能确认 Home Assistant 是否执行了设备控制。', 504)
  }
  response?.body?.cancel().catch(() => {})
  if (response.status === 401) throw new HomeAssistantError('Home Assistant 授权已失效，请重新连接。', 401)
  if (response.status === 403) throw new HomeAssistantError('当前 Home Assistant 账号无权执行该操作。', 403)
  if (!response.ok) throw new HomeAssistantError('Home Assistant 拒绝了这次设备控制。', response.status >= 500 ? 504 : 400)

  if (entityId && readbackDelayMs > 0 && !signal?.aborted) {
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, readbackDelayMs)
      timer.unref()
    })
  }
  const observed = entityId ? await readEntityState(accessToken, entityId, { signal }) : null
  return { ok: true, status: response.status, observed }
}

export async function readDeviceDiagnostics(accessToken, device, { signal } = {}) {
  const diagnostics = device?.diagnostics
  const vendorErrors = diagnostics?.vendorErrors ?? []
  if (!diagnostics?.integrations.length) {
    return { homeAssistantLog: { status: 'unavailable', entries: [] }, vendorErrors }
  }

  let homeAssistantLog
  try {
    const [records] = await readHomeAssistant(accessToken, ['system_log/list'], 'Home Assistant 暂时无法提供系统日志。', { signal })
    homeAssistantLog = { status: 'ok', entries: summarizeSystemLog(records, diagnostics) }
  } catch (error) {
    if (error instanceof HomeAssistantError && error.status === 401) throw error
    homeAssistantLog = { status: error?.status === 403 ? 'permission_denied' : 'unavailable', entries: [] }
  }
  return { homeAssistantLog, vendorErrors }
}
