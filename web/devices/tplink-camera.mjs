import { createCameraFeeds } from './camera-feeds.mjs'
import { cameraAllowed } from './camera-access.mjs'
import { isCurrent, requireSession } from '../auth/sessions.mjs'
import { HomeAssistantError } from '../network/ha-client.mjs'
import { send } from '../network/http.mjs'
import { createTplinkProvider } from './providers/tplink.mjs'
import { captureTplinkFrames } from './tplink-frames.mjs'
import { createCameraPtz } from './camera-ptz.mjs'

const preview = /^\/api\/direct\/tplink\/([12])\/live\.mjpeg$/
const localOnly = '请用已授权的账号在本机或家庭 HTTPS 看板控制双摄。'
const ptzDisabled = '请在管家配置中开启双摄云台控制。'
const deny = response => send(response, 403, { error: '当前入口或账号未获授权，请核对双摄权限。' })

// Remote access is limited to a member-authorized preview. Local tools and
// controls never inherit a grant from a remote viewer of the same decoder.
export function createTplinkCamera({ provider = createTplinkProvider(), timeout = 15_000, ptz = true, accessFor } = {}) {
    const cancelled = new WeakMap()
    const feeds = createCameraFeeds(provider, allowed, timeout, '双摄暂时无法出图，请检查设备连接。')
    const motion = ptz ? createCameraPtz(provider, session => authorization(session, 'control')) : null
    let closed = false

    function active(session) {
        return !closed && session?.site && session.sessionStamp && (session.site.secure || session.site.setup) &&
            cancelled.get(session) !== session.sessionStamp && isCurrent(session)
    }

    function allowed(session, version, capability) {
        return active(session) && cameraAllowed(accessFor, session, 'tplink', version, capability)
    }

    function authorization(session, capability = 'preview') {
        if (!active(session) || session.site.remote) return null
        const version = provider.version()
        return cameraAllowed(accessFor, session, 'tplink', version, capability) ? version : null
    }

    function previewAuthorization(session) {
        if (!active(session)) return null
        const version = provider.version()
        return cameraAllowed(accessFor, session, 'tplink', version, 'preview') ? version : null
    }

    function describe(session) {
        return previewAuthorization(session) ? { tplinkCamera: true } : {}
    }

    async function capture(session, signal) {
        const stamp = session?.sessionStamp
        const version = authorization(session, 'vision')
        function check() {
            signal.throwIfAborted()
            requireSession(session)
            if (!version || stamp !== session.sessionStamp || version !== authorization(session, 'vision')) {
                throw new HomeAssistantError('双摄配置或访问权限已变化，请刷新看板。', 403)
            }
        }
        check()
        return captureTplinkFrames((channel, receive, end) => feeds.subscribe(session, channel, version, receive, end), signal, check)
    }

    async function controlPtz(session, action, options) {
        if (session && (!session.site || session.site.remote)) throw new HomeAssistantError(localOnly, 403)
        requireSession(session)
        if (!active(session) || (accessFor && !authorization(session, 'control'))) throw new HomeAssistantError(localOnly, 403)
        if (!motion) throw new HomeAssistantError(ptzDisabled, 403)
        return motion.execute(session, action, options)
    }

    async function route(request, response, session, url) {
        requireSession(session)
        const site = request.headers['sec-fetch-site']
        const origin = request.headers.origin
        if (!active(session) || url.search || (site && site !== 'same-origin') || (origin && origin !== session.site.origin) ||
            request.headers['x-dashboard-session'] !== session.sessionStamp) return deny(response)
        if (url.pathname === '/api/direct/tplink/ptz') {
            if (session.site.remote || (!origin && site !== 'same-origin')) return deny(response)
            if (!motion) return send(response, 403, { error: ptzDisabled })
            if (accessFor && !authorization(session, 'control')) return deny(response)
            return motion.route(request, response, session)
        }
        const match = preview.exec(url.pathname)
        if (!match || request.method !== 'GET') return deny(response)
        if (session.site.remote && ((!origin && site !== 'same-origin') || url.href !== url.origin + url.pathname ||
            (request.url != null && request.url !== url.pathname))) return deny(response)
        const version = provider.version()
        if (!version && !session.site.remote) return send(response, 404, { error: '双摄尚未配置。' })
        if (!cameraAllowed(accessFor, session, 'tplink', version, 'preview')) return deny(response)
        if (!response.destroyed) feeds.play(response, session, Number(match[1]), version)
    }

    function cancel(session) {
        cancelled.set(session, session.sessionStamp)
        motion?.cancel(session)
        feeds.cancel(session)
    }

    return { describe, authorization, previewAuthorization, capture, ptz: controlPtz, ptzGeneration: motion?.generation, route, cancel, close() {
        closed = true
        motion?.cancel()
        feeds.close()
    } }
}
