import { setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'
import { maxImageBytes } from './aliyun-omni.mjs'
import { openCompatibleCamera } from './camera-playback.mjs'
import { haOrigin, HomeAssistantError } from './home-assistant.mjs'
import { jpegFrames } from './public/robot-video.js'

const maxInputBytes = 4 * 1024 * 1024
const unavailable = () => new HomeAssistantError('未能读取摄像头画面，请检查连接和图像格式。')

// Drain the shared decoder continuously. While the model is busy, drop frames
// instead of replaying a backlog when the next image is requested.
function liveReader(body, signal) {
    let waiting
    let ended = false
    async function drain() {
        for await (const jpeg of jpegFrames(body.pipeThrough(new TransformStream(), { signal }))) {
            waiting?.resolve(jpeg)
            waiting = null
        }
    }
    function finish() {
        ended = true
        waiting?.resolve(null)
    }
    drain().then(finish, finish)
    return async () => {
        if (ended) throw unavailable()
        waiting = Promise.withResolvers()
        const jpeg = await waiting.promise
        if (!jpeg) throw unavailable()
        return Buffer.from(await jpeg.arrayBuffer())
    }
}

async function readSnapshot(token, entityId, signal) {
    const response = await fetch(haOrigin + '/api/camera_proxy/' + entityId, {
        headers: { Authorization: 'Bearer ' + token },
        signal, redirect: 'error', cache: 'no-store',
    })
    const length = response.headers.get('content-length')
    if (response.status !== 200 || !response.body ||
        !/^image\/jpeg(?:\s*;|$)/i.test(response.headers.get('content-type')) ||
        (length !== null && (!/^[1-9]\d{0,6}$/.test(length) || Number(length) > maxInputBytes))) {
        await response.body?.cancel()
        if ([401, 403, 404].includes(response.status)) {
            throw new HomeAssistantError('当前账号无法读取该摄像头画面。', response.status)
        }
        throw unavailable()
    }
    const bytes = Buffer.allocUnsafe(length === null ? maxInputBytes : Number(length))
    let size = 0
    for await (const chunk of response.body.pipeThrough(new TransformStream(), { signal })) {
        if (size + chunk.length > bytes.length) throw unavailable()
        bytes.set(chunk, size)
        size += chunk.length
    }
    if (length !== null && size !== bytes.length) throw unavailable()
    return bytes.subarray(0, size)
}

async function compressFrame(input, signal) {
    if (input.length < 4 || input.readUInt16BE(0) !== 0xffd8 || input.readUInt16BE(input.length - 2) !== 0xffd9) {
        throw unavailable()
    }
    // Re-encoding strips EXIF, thumbnails and other metadata by default.
    for (const [width, height, quality] of [[960, 720, 78], [720, 540, 64], [480, 360, 50]]) {
        signal.throwIfAborted()
        const jpeg = await sharp(input, { limitInputPixels: 16_777_216 })
            .autoOrient().resize({ width, height, fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality }).timeout({ seconds: 5 }).toBuffer()
        if (jpeg.length <= maxImageBytes) return jpeg
        input = jpeg
    }
    throw unavailable()
}

// Use the current member's HA session only. Returning from a for-await loop
// closes the upstream immediately, including when taking just one still.
export async function* cameraFrames(token, snapshot, entityId, signal) {
    const camera = typeof entityId === 'string' && /^camera\.[a-z0-9_]+$/.test(entityId) &&
        snapshot?.devices?.flatMap(device => device.entities).find(entity => entity.id === entityId)
    if (camera?.domain !== 'camera' || camera.visionCamera !== true ||
        !['idle', 'streaming', 'recording'].includes(camera.state)) {
        throw new HomeAssistantError('该摄像头不支持画面分析或暂不可用。', 404)
    }
    const stop = new AbortController()
    const active = AbortSignal.any([signal, stop.signal])
    const deadline = () => setTimeout(() => stop.abort(), 18_000).unref()
    let timer = deadline()
    try {
        active.throwIfAborted()
        const read = camera.compatibleVideo === true
            ? liveReader(await openCompatibleCamera(token, snapshot, entityId, active), active)
            : () => readSnapshot(token, entityId, active)
        let due = 0
        while (true) {
            const pause = Math.ceil(due - performance.now())
            if (pause > 0) await delay(pause, undefined, { signal: active })
            active.throwIfAborted()
            const frame = await compressFrame(await read(), active)
            active.throwIfAborted()
            clearTimeout(timer)
            timer = deadline()
            due = performance.now() + 1000
            yield frame
        }
    } catch (error) {
        if (signal.aborted) throw new DOMException('已停止读取摄像头画面。', 'AbortError')
        if (stop.signal.aborted) throw new HomeAssistantError('等待摄像头画面超时。', 504)
        if (error instanceof HomeAssistantError) throw error
        throw unavailable()
    } finally {
        clearTimeout(timer)
        stop.abort()
    }
}
