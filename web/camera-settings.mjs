import { cameraIdleSeconds } from './camera-playback.mjs'
import { requireSession, withHomeAssistant } from './auth/sessions.mjs'
import { haOrigin, HomeAssistantError, readDevices } from './home-assistant.mjs'
import { body, send } from './network/http.mjs'

const policies = new Set(['eco', 'smart', 'resident'])
const unavailable = () => new HomeAssistantError('请检查家庭摄像头兼容组件是否已更新至 0.2.0 并重启 Home Assistant。', 503)

async function queryCameraPolicies(token, input, signal) {
    const post = Boolean(input)
    let response
    try {
        response = await fetch(haOrigin + '/api/household_camera/policies', {
            signal, method: post ? 'POST' : 'GET', cache: 'no-store', redirect: 'error',
            headers: { Authorization: 'Bearer ' + token, ...(post && { 'Content-Type': 'application/json' }) },
            ...(post && { body: JSON.stringify(input) }),
        })
    } catch { throw unavailable() }
    if (!response.ok) {
        await response.body?.cancel()
        if ([401, 403].includes(response.status)) throw new HomeAssistantError('需要当前管理员的摄像头权限。', response.status)
        if (response.status === 409) throw new HomeAssistantError('空闲解码器已达上限，请先将其他常驻镜头改为节能。', 409)
        throw unavailable()
    }
    const data = await response.json().catch(() => null)
    if (!Array.isArray(data?.cameras) || !Number.isSafeInteger(data.limit)) throw unavailable()
    return data
}

export async function handleCameraSettings(request, response, session, { site, origin, memberContext, project }) {
    requireSession(session)
    if (site.remote || session.site !== site || (!site.secure && site.origin !== origin) ||
        (request.headers['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin') ||
        (request.method === 'POST' && request.headers.origin !== site.origin)) {
        throw new HomeAssistantError('请从家庭 HTTPS 或本机管理页面设置摄像头。', 403)
    }
    const post = request.method === 'POST'
    const input = post ? await body(request, 512) : null
    const idleSeconds = cameraIdleSeconds()
    if (post && (input?.sessionStamp !== session.sessionStamp ||
        !policies.has(input.mode) || (input.mode === 'smart' && !idleSeconds) ||
        typeof input.entityId !== 'string' || !/^camera\.[a-z0-9_]{1,248}$/.test(input.entityId))) {
        throw new HomeAssistantError('请刷新页面并核对摄像头和保留策略。', 400)
    }
    if (!(await memberContext(session)).isAdmin) throw new HomeAssistantError('需要家庭管理员权限。', 403)
    const signal = AbortSignal.timeout(12_000)
    const snapshot = await withHomeAssistant(session, token => readDevices(token, { visibleOnly: true, signal, project }))
    requireSession(session)
    const cameras = snapshot.devices.flatMap(device => device.entities
        .filter(entity => entity.compatibleVideo && entity.visionCamera && entity.domain === 'camera')
        .map(entity => ({ entityId: entity.id, label: [device.name, entity.name].filter(Boolean).join(' · ') })))
    if (post && !cameras.some(item => item.entityId === input.entityId)) {
        throw new HomeAssistantError('镜头不可用或没有权限，请刷新。', 403)
    }
    if (!cameras.length) return send(response, 200, { cameras: [], idleSeconds })
    const data = await withHomeAssistant(session, token => queryCameraPolicies(token,
        post ? { entityId: input.entityId, mode: input.mode } : null, signal))
    requireSession(session)
    for (const camera of cameras) {
        const row = data.cameras.find(item => item?.entityId === camera.entityId)
        camera.mode = policies.has(row?.mode) ? row.mode : 'eco'
        camera.degraded = camera.mode !== 'eco' && (row.effective !== camera.mode || (camera.mode === 'smart' && !idleSeconds))
        camera.decoding = row?.decoding === true
        camera.viewers = Number.isSafeInteger(row?.viewers) ? row.viewers : 0
    }
    return send(response, 200, { cameras, limit: data.limit, idleSeconds })
}
