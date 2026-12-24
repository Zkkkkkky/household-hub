import sharp from 'sharp'
import { maxImageBytes } from '../aliyun-omni.mjs'
import { isCurrent, requireSession } from '../auth/sessions.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { send } from '../network/http.mjs'
import { createCameraFeeds } from './camera-feeds.mjs'
import { cameraAllowed } from './camera-access.mjs'

// Decode and re-encode the next sample. Drop metadata and never upload the
// provider's original bytes, diagnostic text, or a previous viewer's frame.
async function sample(pixels) {
    if (!pixels || pixels.length < 4 || pixels.readUInt16BE(0) !== 0xffd8 ||
        pixels.readUInt16BE(pixels.length - 2) !== 0xffd9) return
    for (const [size, quality] of [[1024, 80], [640, 65], [480, 50]]) {
        const jpeg = await sharp(pixels, { limitInputPixels: 1920 * 1080 })
            .resize(size, size, { fit: 'inside', withoutEnlargement: true })
            .jpeg({ quality }).timeout({ seconds: 3 }).toBuffer()
        if (jpeg.length <= maxImageBytes) return { jpeg }
    }
}

export function createSingleCamera({ provider, memberAllowed, accessFor, timeout = 15_000 }, id, label) {
    const unavailable = '暂时收不到' + label + '画面，请在电脑的管家配置中检查视频源。'
    const denied = '请用已授权的账号在本机或家庭 HTTPS 看板查看' + label + '。'
    const feeds = createCameraFeeds(provider, allowed, timeout, unavailable)
    let closed = false

    function active(session) {
        return !closed && session?.site && (session.site.secure || session.site.setup) &&
            session.sessionStamp && isCurrent(session) && memberAllowed(session)
    }

    function allowed(session, version, capability) {
        return active(session) && cameraAllowed(accessFor, session, id, version, capability)
    }

    function authorizedVersion(session, capability) {
        if (!active(session)) return null
        const version = provider.version()
        return cameraAllowed(accessFor, session, id, version, capability) ? version : null
    }

    // Original video, PTZ and agent observations share the household-only gate.
    // Only the MJPEG player can use an explicit remote preview grant.
    function authorization(session, capability = 'preview') {
        return session?.site?.remote ? null : authorizedVersion(session, capability)
    }

    function previewAuthorization(session) {
        return authorizedVersion(session, 'preview')
    }

    async function capture(session, signal) {
        requireSession(session)
        const stamp = session.sessionStamp
        const version = authorization(session, 'vision')
        function check() {
            signal.throwIfAborted()
            requireSession(session)
            if (!version || stamp !== session.sessionStamp || version !== authorization(session, 'vision')) {
                throw new HomeAssistantError(denied, 403)
            }
        }
        check()
        const next = Promise.withResolvers()
        const stop = feeds.subscribe(session, 1, version, next.resolve, () => next.resolve())
        const abort = () => next.resolve()
        signal.addEventListener('abort', abort, { once: true })
        let pixels
        try {
            pixels = await next.promise
        } finally {
            signal.removeEventListener('abort', abort)
            stop()
        }
        check()
        const frame = await sample(pixels).catch(() => null)
        check()
        if (!frame) throw new HomeAssistantError(unavailable, 503)
        return frame
    }

    function route(request, response, session, url) {
        requireSession(session)
        const headers = request.headers
        const site = headers['sec-fetch-site']
        const remote = session.site.remote
        const reject = () => send(response, 403, { error: remote ? '当前入口或账号未获授权，请核对摄像头预览权限。' : denied })
        if (!active(session) || request.method !== 'GET' || url.pathname !== '/api/direct/' + id + '/live.mjpeg' ||
            url.search || (headers.origin && headers.origin !== session.site.origin) ||
            (site && site !== 'same-origin') || headers['x-dashboard-session'] !== session.sessionStamp) return reject()
        if (remote && ((!headers.origin && site !== 'same-origin') || url.href !== url.origin + url.pathname ||
            (request.url != null && request.url !== url.pathname))) return reject()
        const version = provider.version()
        if (!version && !remote) return send(response, 404, { error: unavailable })
        if (!cameraAllowed(accessFor, session, id, version, 'preview')) return reject()
        if (!response.destroyed) feeds.play(response, session, 1, version)
    }

    return { authorization, previewAuthorization, capture, route, cancel: feeds.cancel, close() {
        closed = true
        feeds.close()
    } }
}
