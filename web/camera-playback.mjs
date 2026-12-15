import { pipeline } from 'node:stream/promises'
import { haOrigin, HomeAssistantError } from './home-assistant.mjs'

export async function openCompatibleCamera(token, snapshot, entityId, signal) {
    const allowed = /^camera\.[a-z0-9_]+$/.test(entityId) && snapshot.devices.some(device =>
        device.entities.some(entity => entity.id === entityId && entity.domain === 'camera' &&
            entity.compatibleVideo === true && !['off', 'unknown', 'unavailable'].includes(entity.state)))
    if (!allowed) throw new HomeAssistantError('该视频源不支持兼容播放。', 404)
    signal.throwIfAborted()
    const error = '未能打开兼容视频，请检查摄像头连接。'
    let upstream
    try {
        upstream = await fetch(haOrigin + '/api/household_camera/' + entityId + '/live.mjpeg', {
            headers: { Authorization: 'Bearer ' + token },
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
    return upstream.body
}

export async function streamCompatibleCamera(token, snapshot, entityId, response, signal) {
    const body = await openCompatibleCamera(token, snapshot, entityId, signal)
    response.writeHead(200, {
        'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
    })
    await pipeline(body, response, { signal })
}
