import { createCameraFeeds } from './camera-feeds.mjs'
import { isCurrent, requireSession } from '../auth/sessions.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { send } from '../network/http.mjs'
import { createTplinkProvider } from './providers/tplink.mjs'
import { captureTplinkFrames } from './tplink-frames.mjs'
import { createCameraPtz } from './tplink-ptz.mjs'

const preview = /^\/api\/direct\/tplink\/([12])\/live\.mjpeg$/
const localOnly = '请通过已登录的本机或家庭 HTTPS 看板查看双摄。'
const ptzDisabled = '请在管家配置中开启双摄云台控制。'
const deny = response => send(response, 403, { error: localOnly })

// The dashboard login covers local playback. The configuration version
// binds each stream and observation to the camera that it started with.
export function createTplinkCamera({ provider = createTplinkProvider(), timeout = 15_000, ptz = true } = {}) {
    const cancelled = new WeakSet()
    const feeds = createCameraFeeds(provider, allowed, timeout, '双摄暂时无法出图，请检查设备连接。')
    const motion = ptz ? createCameraPtz(provider, authorization) : null
    let closed = false

    function allowed(session) {
        return !closed && session?.site && !session.site.remote && (session.site.secure || session.site.setup) &&
            !cancelled.has(session) && isCurrent(session)
    }

    function authorization(session) {
        return allowed(session) ? provider.version() : null
    }

    function describe(session) {
        return authorization(session) ? { tplinkCamera: true } : {}
    }

    async function capture(session, signal) {
        const version = authorization(session)
        function check() {
            signal.throwIfAborted()
            requireSession(session)
            if (!version || version !== authorization(session)) {
                throw new HomeAssistantError('双摄配置或访问权限已变化，请刷新看板。', 403)
            }
        }
        check()
        return captureTplinkFrames((channel, receive, end) => feeds.subscribe(session, channel, version, receive, end), signal, check)
    }

    async function controlPtz(session, action, options) {
        if (session && (!session.site || session.site.remote)) throw new HomeAssistantError(localOnly, 403)
        requireSession(session)
        if (!allowed(session)) throw new HomeAssistantError(localOnly, 403)
        if (!motion) throw new HomeAssistantError(ptzDisabled, 403)
        return motion.execute(session, action, options)
    }

    async function route(request, response, session, url) {
        requireSession(session)
        const site = request.headers['sec-fetch-site']
        if (!allowed(session) || url.search || (site && site !== 'same-origin') || !session.sessionStamp ||
            request.headers['x-dashboard-session'] !== session.sessionStamp) return deny(response)
        if (url.pathname === '/api/direct/tplink/ptz') {
            if (!motion) return send(response, 403, { error: ptzDisabled })
            const origin = request.headers.origin
            if ((origin && origin !== session.site.origin) || (!origin && site !== 'same-origin')) return deny(response)
            return motion.route(request, response, session)
        }
        const match = preview.exec(url.pathname)
        if (!match || request.method !== 'GET') return deny(response)
        const version = provider.version()
        if (!version) return send(response, 404, { error: '双摄尚未配置。' })
        if (!response.destroyed) feeds.play(response, session, Number(match[1]), version)
    }

    function cancel(session) {
        cancelled.add(session)
        motion?.cancel(session)
        feeds.cancel(session)
    }

    return { describe, authorization, capture, ptz: controlPtz, ptzGeneration: motion?.generation, route, cancel, close() {
        closed = true
        motion?.cancel()
        feeds.close()
    } }
}
