import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { haOrigin, HomeAssistantError, readRobotVideoBinding } from './home-assistant.mjs'

const videoUnavailable = '未收到机器人实时画面。请在 Home Assistant 核对视频授权和机型支持。'

async function request(token, path, signal, entityId) {
    const response = await fetch(haOrigin + path, {
        method: entityId ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${token}`, ...(entityId ? { 'Content-Type': 'application/json' } : {}) },
        body: entityId ? JSON.stringify({ entity_id: entityId }) : undefined,
        redirect: 'error', cache: 'no-store', signal,
    })
    if (!response.ok) {
        await response.body?.cancel()
        if ([401, 403].includes(response.status)) throw new HomeAssistantError('当前账号无权查看机器人视频。', response.status)
        throw new HomeAssistantError(videoUnavailable)
    }
    return response
}

async function press(token, buttonId, timeout) {
    // A cancelled browser request cannot cancel HA's in-flight button press.
    // Wait for it to settle so cleanup cannot overtake the start operation.
    const result = await request(token, '/api/services/button/press', AbortSignal.timeout(timeout), buttonId)
    await result.body?.cancel()
}

async function isLive(token, sensorId, signal) {
    const status = await request(token, '/api/states/' + sensorId, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
    const sensor = await status.json()
    if (sensor?.entity_id !== sensorId) return false
    const problem = sensor.attributes?.last_error
    if (sensor.state === 'error') {
        if (/^kvs_status=(?:[45][0-9]{2}|unknown)$/.test(problem)) {
            throw new HomeAssistantError('视频服务拒绝了连接请求。本次查看已结束，请先退出其他设备上的视频管家。')
        }
        if (['kvs_closed', 'kvs_go_away', 'kvs_reconnect'].includes(problem)) {
            throw new HomeAssistantError('视频服务断开了连接。本次查看已结束。')
        }
    }
    if (sensor.state === 'timeout_waiting_video') {
        if (problem === 'ping_rejected') {
            throw new HomeAssistantError('科沃斯未接受视频唤醒请求，请检查机器人是否在线或正在使用中。', 504)
        }
        if (problem === 'signaling=have-local-offer ice=new connection=new remote=0') {
            throw new HomeAssistantError('已连接视频服务，但没有收到机器人的视频应答。请确认科沃斯 App 已退出实时画面。', 504)
        }
        throw new HomeAssistantError('已连接视频服务，等待机器人画面超时。请在科沃斯 App 检查视频连接。', 504)
    }
    return sensor.state === 'video_received' && sensor.attributes?.streaming === true
}

// A single authenticated POST owns the video session. Never start from a GET,
// a background poll or an agent action. The HA camera can serve stale frames
// when idle, so check the companion sensor before and during playback.
export async function streamRobotVideo(token, vacuumId, response, signal, resolveBinding = readRobotVideoBinding) {
    const binding = await resolveBinding(token, vacuumId, signal)
    if (!binding || binding.vacuumId !== vacuumId || binding.status !== 'ready') {
        const busy = binding?.status === 'busy'
        throw new HomeAssistantError(busy ? '机器人正在工作或视频已在使用中。' : '机器人视频尚不可用，请检查 Home Assistant 中的 ECOVACS Live View。', 409)
    }
    const { cameraId, sensorId, startId, stopId } = binding
    const playback = new AbortController()
    const active = AbortSignal.any([signal, playback.signal])
    active.throwIfAborted()
    let startDenied = false
    try {
        await press(token, startId, 80_000).catch((error) => {
            startDenied = [401, 403].includes(error.status)
            throw error
        })
        active.throwIfAborted()
        if (!await isLive(token, sensorId, active)) throw new HomeAssistantError(videoUnavailable)
        const upstream = await request(token, '/api/camera_proxy_stream/' + cameraId, active)
        if (!upstream.body || !/^multipart\/x-mixed-replace;\s*boundary="?frame"?$/i.test(upstream.headers.get('content-type') ?? '')) {
            await upstream.body?.cancel()
            throw new HomeAssistantError('机器人返回了不支持的视频格式。')
        }
        response.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'Cache-Control': 'no-store',
            'X-Accel-Buffering': 'no',
        })
        const monitor = async () => {
            while (!active.aborted) {
                await delay(3000, undefined, { signal: active })
                if (!await isLive(token, sensorId, active)) {
                    playback.abort()
                    return
                }
            }
        }
        monitor().catch(() => playback.abort())
        await pipeline(upstream.body, response, { signal: active })
    } catch (error) {
        if (error instanceof HomeAssistantError) throw error
        throw new HomeAssistantError(videoUnavailable)
    } finally {
        playback.abort()
        if (!startDenied) {
            // HA closes signaling and then waits up to 10s for end_watch.
            await press(token, stopId, 16_000).catch(() => {
                console.warn('未确认机器人视频已停止，请在 Home Assistant 检查视频管家。')
            })
        }
    }
}
