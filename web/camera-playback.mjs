import { pipeline } from 'node:stream/promises'
import { haOrigin, HomeAssistantError } from './home-assistant.mjs'

export function cameraIdleSeconds(env = process.env) {
    const value = env.HOUSEHOLD_CAMERA_IDLE_SECONDS?.trim()
    return /^(?:[1-9]|[1-5]\d|60)$/.test(value) ? Number(value) : 0
}

export async function openCompatibleCamera(token, snapshot, entityId, signal, { local = false, onReused } = {}) {
    const allowed = /^camera\.[a-z0-9_]+$/.test(entityId) && snapshot.devices.some(device =>
        device.entities.some(entity => entity.id === entityId && entity.domain === 'camera' &&
            entity.compatibleVideo === true && !['off', 'unknown', 'unavailable'].includes(entity.state)))
    if (!allowed) throw new HomeAssistantError('该视频源不支持兼容播放。', 404)
    signal.throwIfAborted()
    const error = '未能打开兼容视频，请检查摄像头连接。'
    let upstream
    try {
        // Only local dashboard playback may extend an admin-selected smart
        // decoder. Vision, remote views and robot feeds never request retention.
        const idle = local ? cameraIdleSeconds() : 0
        upstream = await fetch(haOrigin + '/api/household_camera/' + entityId + '/live.mjpeg', {
            headers: { Authorization: 'Bearer ' + token, ...(idle && { 'X-Household-Idle': String(idle) }) },
            signal, redirect: 'error', cache: 'no-store',
        })
    } catch {
        throw new HomeAssistantError(error)
    }
    if (!upstream.ok || !upstream.body ||
        !/^multipart\/x-mixed-replace;\s*boundary=frame$/i.test(upstream.headers.get('content-type'))) {
        await upstream.body?.cancel()
        throw new HomeAssistantError(error, [401, 403, 404].includes(upstream.status) ? upstream.status : 502)
    }
    onReused?.(upstream.headers.get('X-Household-Reused') === '1')
    return upstream.body
}

export async function streamCompatibleCamera(token, snapshot, entityId, response, signal, { local = false } = {}) {
    let reused = false
    const body = await openCompatibleCamera(token, snapshot, entityId, signal, {
        local, onReused: value => { reused = value },
    })
    response.writeHead(200, {
        'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cache-Control': 'no-store',
        ...(local && { 'X-Household-Reused': reused ? '1' : '0' }),
        'X-Accel-Buffering': 'no',
    })
    await pipeline(body, response, { signal })
}
