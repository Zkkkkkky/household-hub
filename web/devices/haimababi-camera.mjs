import sharp from 'sharp'
import { maxImageBytes } from '../aliyun-omni.mjs'
import { isCurrent, requireSession } from '../auth/sessions.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { send } from '../network/http.mjs'
import { createCameraFeeds } from './camera-feeds.mjs'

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

export function createHaimababiCamera(options) {
    return createSingleCamera(options, 'haimababi', '海马爸比')
}

export function createSingleCamera({ provider, memberAllowed, timeout = 15_000 }, id, label) {
    const unavailable = '暂时收不到' + label + '画面，请在电脑的管家配置中检查视频源。'
    const denied = '请用已授权的账号在本机或家庭 HTTPS 看板查看' + label + '。'
    const feeds = createCameraFeeds(provider, allowed, timeout, unavailable)
    let closed = false

    function allowed(session) {
        return !closed && session?.site && !session.site.remote && (session.site.secure || session.site.setup) &&
            session.sessionStamp && isCurrent(session) && memberAllowed(session)
    }

    function authorization(session) {
        return allowed(session) ? provider.version() : null
    }

    async function capture(session, signal) {
        requireSession(session)
        const stamp = session.sessionStamp
        const version = authorization(session)
        function check() {
            signal.throwIfAborted()
            requireSession(session)
            if (!version || stamp !== session.sessionStamp || version !== authorization(session)) {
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
        if (!allowed(session) || request.method !== 'GET' || url.pathname !== '/api/direct/' + id + '/live.mjpeg' ||
            url.search || (headers.origin && headers.origin !== session.site.origin) ||
            (headers['sec-fetch-site'] && headers['sec-fetch-site'] !== 'same-origin') ||
            headers['x-dashboard-session'] !== session.sessionStamp) return send(response, 403, { error: denied })
        const version = authorization(session)
        if (!version) return send(response, 404, { error: unavailable })
        if (!response.destroyed) feeds.play(response, session, 1, version)
    }

    return { authorization, capture, route, cancel: feeds.cancel, close() {
        closed = true
        feeds.close()
    } }
}
