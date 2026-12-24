import { isDeepStrictEqual } from 'node:util'
import { androidApp, ANDROID_LINKS_PATH } from './auth/android-app.mjs'
import { prepareDeviceControl } from './dashboard-control.mjs'
import { HomeAssistantError } from './network/ha-client.mjs'
import { isRemoteAsset } from './network/assets.mjs'

export const cameraPath = /^\/api\/cameras\/(camera\.[a-z0-9_]+)\/stream\/(live\.mjpeg|master_playlist\.m3u8|playlist\.m3u8|init\.mp4|segment\/\d+(?:\.\d+)?\.m4s)$/
export const robotPath = /^\/api\/robot-video\/(vacuum\.[a-z0-9_]+)$/
export const dualPreviewPath = /^\/api\/direct\/tplink\/[12]\/live\.mjpeg$/
export const kudoudingPreviewPath = '/api/direct/kudouding/live.mjpeg'
const authentication = /^\/api\/remote\/(login|register)\/(options|verify)$/
const read = new Set(['/api/session', '/api/account', '/api/devices', '/api/events', '/api/chat/history', '/api/actions/pending'])
const post = new Set(['/api/logout', '/api/account', '/api/chat', '/api/devices/control', '/api/actions/decision'])
const phoneLogin = new Set(['/api/phone/options', '/api/phone/verify'])
const voicePost = new Set([
  '/api/voice/recognize', '/api/voice/synthesize',
  '/api/voice/access', '/api/voice/memory-access', '/api/voice/transcribe',
])

function parseList(value, pattern, key) {
  if (!value?.trim()) return new Set()
  const items = value.split(',').map(entry => entry.trim())
  if (items.some(entry => !pattern.test(entry))) throw new Error(`${key} 包含无效项目。`)
  return new Set(items)
}

export function createRemotePolicy(env) {
  let android = null
  try {
    android = androidApp(env.HOUSEHOLD_ANDROID_CERT_SHA256)
  } catch {
    console.warn('Android 签名证书指纹无效，已关闭 App 通行密钥关联。')
  }
  const browserLogin = Boolean(android) && env.HOUSEHOLD_ANDROID_BROWSER_LOGIN === '1'
  const controls = parseList(env.HOUSEHOLD_REMOTE_CONTROLS,
    /^(?:light|fan|switch|climate|humidifier|cover|media_player)\.[a-z0-9_]+$/, 'HOUSEHOLD_REMOTE_CONTROLS')
  const media = parseList(env.HOUSEHOLD_REMOTE_MEDIA, /^(?:voice|(?:camera|vacuum)\.[a-z0-9_]+)$/, 'HOUSEHOLD_REMOTE_MEDIA')
  const voice = media.has('voice')
  const vision = [...media].some(id => id.startsWith('camera.'))
  const tools = new Set(['read_home_device', 'list_home_overview', 'get_weather', 'get_current_time', 'calculate',
    'recall_household_memory', 'remember_household_fact'])
  if (controls.size) tools.add('control_home_device')
  if ([...controls].some(id => id.startsWith('humidifier.'))) tools.add('set_home_target_humidity')
  if (vision) for (const name of ['list_cameras', 'inspect_camera', 'inspect_cameras']) tools.add(name)

  function allows(method, path) {
    if (method === 'GET' || method === 'HEAD') {
      if (path === ANDROID_LINKS_PATH) return Boolean(android)
      if (isRemoteAsset(path) || (voice && path === '/api/voice/preview')) return true
      // This only admits the request to the authenticated account and camera checks.
      return method === 'GET' && (read.has(path) || dualPreviewPath.test(path) || path === kudoudingPreviewPath ||
        media.has(cameraPath.exec(path)?.[1]))
    }
    return method === 'POST' && (post.has(path) || authentication.test(path) || phoneLogin.has(path) || (voice && voicePost.has(path)) ||
      (vision && path === '/api/vision') || media.has(robotPath.exec(path)?.[1]))
  }

  function restrict(snapshot) {
    // HA registry metadata can include entities absent from this member's states.
    // Never offer controls, raw diagnostics, or other cameras as a fallback.
    const devices = []
    for (const device of snapshot.devices) {
      const entities = device.entities.filter(entity => entity.domain !== 'camera' || media.has(entity.id))
        .map(entity => controls.has(entity.id) ? entity : { ...entity, controls: [] })
      if (!entities.length) continue
      const item = { ...device, entities }
      delete item.diagnostics
      if (!media.has(item.robotVideo?.vacuumId)) delete item.robotVideo
      if (!entities.some(entity => entity.controls?.length)) item.controlBlocked = true
      devices.push(item)
    }
    return { updatedAt: snapshot.updatedAt, devices, scenes: [], scripts: [] }
  }

  // Compare the final HA service call to the dashboard capability derived from
  // a *new* member snapshot, including values, not just domain/service names.
  function checkWrite(snapshot, command, approved) {
    const { entityId, domain, service, data = {} } = command
    const device = snapshot.devices.find(d => d.entities.some(e => e.id === entityId))
    if (!device || !controls.has(entityId) || domain !== entityId.split('.')[0]) {
      throw new HomeAssistantError('此设备未开放远程控制。', 403)
    }
    const params = service === 'volume_set' ? { volume_pct: Math.round(data.volume_level * 100) } : data
    const { request, control } = prepareDeviceControl(snapshot, { deviceId: device.id, entityId, action: service, params })
    if (request.domain !== domain || request.service !== service || !isDeepStrictEqual(request.data, data) ||
        (control.confirm && !approved)) throw new HomeAssistantError('远程操作与当前设备能力或确认信息不符。', 403)
  }

  return { android, browserLogin, voice, vision, tools, allows, restrict, checkWrite, canControl: id => controls.has(id), canView: id => media.has(id) }
}

// Never persist a remote approval in the household queue. The only lookup
// key is the server session that originated the request, even for an admin.
export function remoteApprovals(session, policy, notify) {
  const queue = session.pendingActions ??= new Map()
  function expirePendingActions() {
    for (const [id, record] of queue) if (Date.parse(record.expiresAt) <= Date.now()) queue.delete(id)
  }
  return {
    expirePendingActions,
    createPendingAction(input) {
      expirePendingActions()
      if (session.ended || !input.actions?.length || input.actions.some(item => !policy.canControl(item.entityId))) {
        throw new HomeAssistantError('未授权这项远程操作。', 403)
      }
      if (queue.size >= 12) throw new HomeAssistantError('请先处理已有的待确认操作。', 429)
      const record = { ...input, status: 'pending', expiresAt: new Date(Date.now() + 300_000).toISOString() }
      queue.set(record.id, record)
      notify(record)
      return record
    },
    getPendingAction: id => queue.get(id),
    listPendingActions() { expirePendingActions(); return [...queue.values()] },
    decidePendingAction(id, { status, result }) {
      const record = queue.get(id)
      queue.delete(id)
      return { ...record, status, result }
    },
  }
}
